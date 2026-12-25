import { useEffect, useState } from "react";
import { create } from "zustand";
import { useEditor } from "../store/editor";
import { useT, type MessageKey } from "../i18n";
import { useContextMenu } from "./ContextMenu";
import { Modal, Segmented, Slider } from "./ui";
import { isAndroid } from "../lib/phone";
import { Icon } from "./Icon";
import { api, downloadModel, errorMessage, type SeparateEngine, type SeparateEnv } from "../lib/api";
import {
  autoBoost,
  autoColor,
  findSilences,
  markBeats,
  modelsDirPref,
  selectedMediaClips,
  separateClips,
  splitAtBeats,
  splitScenes,
  syncByAudio,
  type AutoColor,
  type SeparateKeep,
} from "../lib/smarttools";
import { shortTime } from "../lib/util";

type Dialog = null | "silence" | "scenes" | "separate";
export const useSmart = create<{ dialog: Dialog; busy: boolean; set: (p: Partial<{ dialog: Dialog; busy: boolean }>) => void }>((set) => ({
  dialog: null,
  busy: false,
  set: (p) => set(p),
}));

type Tr = (k: MessageKey, v?: Record<string, string | number>) => string;

async function busy<T>(tr: Tr, label: MessageKey, fn: () => Promise<T>): Promise<T | undefined> {
  const s = useEditor.getState();
  useSmart.getState().set({ busy: true });
  s.toast("info", tr(label));
  try {
    return await fn();
  } catch (e) {
    s.toast("error", `${tr("smart.failed")}: ${errorMessage(e)}`);
    return undefined;
  } finally {
    useSmart.getState().set({ busy: false });
  }
}

export async function runAutoColor(tr: Tr, mode: AutoColor) {
  const s = useEditor.getState();
  const ids = s.project.tracks.flatMap((t) => t.clips).filter((c) => s.selected.includes(c.id) && (c.kind === "media" || c.kind === "effect")).map((c) => c.id);
  if (!ids.length) return s.toast("info", tr("smart.needVideo"));
  let ok = 0;
  for (const id of ids) if (await autoColor(id, mode).catch(() => false)) ok++;
  s.toast(ok ? "success" : "info", ok ? tr("smart.colorDone") : tr("smart.colorNoFrame"));
}

/** The "Tools" menu of the timeline toolbar. */
export function openSmartMenu(x: number, y: number, tr: Tr) {
  const s = useEditor.getState();
  const hasAudio = selectedMediaClips({ audio: true }).length > 0;
  const hasVideo = selectedMediaClips({ video: true }).length > 0;
  const beatMarkers = s.project.markers.some((m) => m.label === "♪");
  useContextMenu.getState().show(x, y, [
    { label: tr("smart.silence"), icon: "mute", disabled: !hasAudio, onSelect: () => useSmart.getState().set({ dialog: "silence" }) },
    { label: tr("smart.scenes"), icon: "split", disabled: !hasVideo, onSelect: () => useSmart.getState().set({ dialog: "scenes" }) },
    { label: tr("smart.separate"), icon: "music", disabled: !hasAudio, onSelect: () => useSmart.getState().set({ dialog: "separate" }) },
    {
      label: tr("smart.boost"),
      icon: "volume",
      disabled: !hasAudio,
      onSelect: () =>
        void busy(tr, "smart.working", async () => {
          let n = 0;
          for (const c of selectedMediaClips({ audio: true })) if ((await autoBoost(c)) !== null) n++;
          useEditor.getState().toast(n ? "success" : "info", n ? tr("smart.boostDone", { count: n }) : tr("audio.boostSilent"));
        }),
    },
    "sep",
    {
      label: tr("smart.beats"),
      icon: "music",
      disabled: !hasAudio,
      onSelect: () =>
        void busy(tr, "smart.working", async () => {
          let total = 0;
          let bpm = 0;
          for (const c of selectedMediaClips({ audio: true })) {
            const r = await markBeats(c);
            total += r.count;
            bpm = r.bpm || bpm;
          }
          useEditor.getState().toast(total ? "success" : "info", total ? tr("smart.beatsDone", { count: total, bpm: Math.round(bpm) }) : tr("smart.beatsNone"));
        }),
    },
    {
      label: tr("smart.splitBeats"),
      icon: "split",
      disabled: !beatMarkers || !hasVideo,
      onSelect: () => {
        const n = splitAtBeats(selectedMediaClips({ video: true }));
        useEditor.getState().toast(n ? "success" : "info", tr("smart.splitDone", { count: n }));
      },
    },
    {
      label: tr("smart.clearBeats"),
      icon: "trash",
      disabled: !beatMarkers,
      onSelect: () => useEditor.getState().commit((p) => void (p.markers = p.markers.filter((m) => m.label !== "♪"))),
    },
    "sep",
    {
      label: tr("smart.sync"),
      icon: "join",
      disabled: s.selected.length < 2,
      onSelect: () => {
        const shift = syncByAudio();
        useEditor.getState().toast(shift === null ? "info" : "success", shift === null ? tr("smart.syncNeed") : tr("smart.syncDone", { shift: shift.toFixed(2) }));
      },
    },
    "sep",
    { label: tr("smart.color.magic"), icon: "sparkle", disabled: !s.selected.length, onSelect: () => void runAutoColor(tr, "magic") },
    { label: tr("smart.color.contrast"), icon: "fit", disabled: !s.selected.length, onSelect: () => void runAutoColor(tr, "contrast") },
    { label: tr("smart.color.saturation"), icon: "palette", disabled: !s.selected.length, onSelect: () => void runAutoColor(tr, "saturation") },
    { label: tr("smart.color.whiteBalance"), icon: "target", disabled: !s.selected.length, onSelect: () => void runAutoColor(tr, "whiteBalance") },
  ]);
}

/** Parameter dialogs for the silence and scene tools. */
export function SmartDialogs() {
  const dialog = useSmart((s) => s.dialog);
  if (dialog === "silence") return <SilenceDialog />;
  if (dialog === "scenes") return <ScenesDialog />;
  if (dialog === "separate") return <SeparateDialog />;
  return null;
}

function SilenceDialog() {
  const tr = useT();
  const close = () => useSmart.getState().set({ dialog: null });
  const busyNow = useSmart((s) => s.busy);
  const [noiseDb, setDb] = useState(-35);
  const [minSilence, setMin] = useState(0.6);
  const [padding, setPad] = useState(0.12);
  const [found, setFound] = useState<[number, number][] | null>(null);

  const analyse = () =>
    busy(tr, "smart.working", async () => {
      const r = await findSilences(selectedMediaClips({ audio: true }), { noiseDb, minSilence, padding });
      setFound(r);
    });
  const apply = () => {
    if (!found?.length) return;
    const removed = useEditor.getState().removeRanges(found);
    useEditor.getState().toast("success", tr("smart.silenceDone", { count: found.length, time: shortTime(removed) }));
    close();
  };
  const total = found?.reduce((s, [a, b]) => s + b - a, 0) ?? 0;

  return (
    <Modal title={tr("smart.silence")} onClose={close} width={460}>
      <p className="field-hint">{tr("smart.silenceHint")}</p>
      <Slider label={tr("smart.threshold")} value={noiseDb} min={-60} max={-15} step={1} defaultValue={-35} unit="dB" onChange={(v) => (setDb(v), setFound(null))} format={(v) => String(v)} />
      <Slider label={tr("smart.minSilence")} value={minSilence} min={0.2} max={3} step={0.05} defaultValue={0.6} unit={tr("common.seconds")} onChange={(v) => (setMin(v), setFound(null))} format={(v) => v.toFixed(2)} />
      <Slider label={tr("smart.padding")} value={padding} min={0} max={0.5} step={0.01} defaultValue={0.12} unit={tr("common.seconds")} onChange={(v) => (setPad(v), setFound(null))} format={(v) => v.toFixed(2)} />
      {found && (
        <p className="smart-result">
          <Icon name={found.length ? "check" : "info"} size={15} />
          {found.length ? tr("smart.silenceFound", { count: found.length, time: shortTime(total) }) : tr("smart.silenceNone")}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="btn" onClick={close}>
          {tr("common.cancel")}
        </button>
        <button type="button" className="btn" disabled={busyNow} onClick={() => void analyse()}>
          <Icon name="target" size={15} />
          {tr("smart.analyse")}
        </button>
        <button type="button" className="btn primary" disabled={!found?.length} onClick={apply}>
          <Icon name="ripple" size={15} />
          {tr("smart.removeThem")}
        </button>
      </div>
    </Modal>
  );
}

function ScenesDialog() {
  const tr = useT();
  const close = () => useSmart.getState().set({ dialog: null });
  const busyNow = useSmart((s) => s.busy);
  const [threshold, setTh] = useState(0.3);
  const [minScene, setMin] = useState(1);
  const run = () =>
    busy(tr, "smart.working", async () => {
      const n = await splitScenes(selectedMediaClips({ video: true }), threshold, minScene);
      useEditor.getState().toast(n ? "success" : "info", n ? tr("smart.scenesDone", { count: n + 1 }) : tr("smart.scenesNone"));
      close();
    });
  return (
    <Modal title={tr("smart.scenes")} onClose={close} width={460}>
      <p className="field-hint">{tr("smart.scenesHint")}</p>
      <Slider label={tr("smart.sensitivity")} value={1 - threshold} min={0.3} max={0.9} step={0.01} defaultValue={0.7} onChange={(v) => setTh(Math.round((1 - v) * 100) / 100)} format={(v) => `${Math.round(v * 100)}%`} />
      <Slider label={tr("smart.minScene")} value={minScene} min={0.3} max={10} step={0.1} defaultValue={1} unit={tr("common.seconds")} onChange={setMin} format={(v) => v.toFixed(1)} />
      <div className="modal-actions">
        <button type="button" className="btn" onClick={close}>
          {tr("common.cancel")}
        </button>
        <button type="button" className="btn primary" disabled={busyNow} onClick={() => void run()}>
          <Icon name="split" size={15} />
          {tr("smart.splitScenes")}
        </button>
      </div>
    </Modal>
  );
}

function SeparateDialog() {
  const tr = useT();
  const [env, setEnv] = useState<SeparateEnv | null | undefined>(undefined);
  const [keep, setKeep] = useState<SeparateKeep>("music");
  const [stage, setStage] = useState<{ text: string; progress: number } | null>(null);
  const running = stage !== null;
  const close = () => {
    if (running) {
      void api.modelDownloadCancel();
      void api.separateCancel();
    }
    useSmart.getState().set({ dialog: null });
  };
  useEffect(() => {
    api.separateStatus(modelsDirPref()).then(setEnv).catch(() => setEnv(null));
  }, []);
  const ready = !!env?.model;

  const run = async (engine: SeparateEngine) => {
    const clips = selectedMediaClips({ audio: true });
    if (!clips.length) return;
    const s = useEditor.getState();
    try {
      if (engine !== "basic" && !ready) {
        setStage({ text: tr("smart.sepDownloading", { got: 0, total: env?.downloadMb ?? 64 }), progress: 0 });
        const path = await downloadModel("separator", (p) =>
          setStage({ text: tr("smart.sepDownloading", { got: Math.round(p.receivedMb), total: Math.round(p.totalMb) }), progress: p.progress }),
        );
        setEnv((e) => ({ downloadMb: e?.downloadMb ?? 64, model: path }));
      }
      setStage({ text: tr("smart.sepWorking", { pct: 0 }), progress: 0 });
      const used = await separateClips(clips, keep, engine, { music: tr("smart.sepMusic"), vocals: tr("smart.sepVocals") }, (p) =>
        setStage({ text: tr("smart.sepWorking", { pct: Math.round(p * 100) }), progress: p }),
      );
      const how = used?.device === "gpu" ? tr("smart.sepOnGpu") : used?.device === "cpu" ? tr("smart.sepOnCpu") : "";
      useEditor.getState().toast("success", used?.engine === "ai" ? `${tr("smart.sepDone")}${how ? ` (${how})` : ""}` : tr("smart.sepDoneBasic"));
      useSmart.getState().set({ dialog: null });
    } catch (e) {
      const msg = errorMessage(e);
      if (msg !== "cancelled") s.toast("error", `${tr("smart.failed")}: ${msg.startsWith("mono") ? tr("smart.sepMono") : msg.startsWith("download") ? tr("smart.sepNoNet") : msg}`);
    } finally {
      setStage(null);
    }
  };

  return (
    <Modal title={tr("smart.separate")} onClose={close} width={480}>
      <p className="field-hint">{tr("smart.sepHint")}</p>
      <Segmented<SeparateKeep>
        value={keep}
        onChange={setKeep}
        options={[
          { value: "music", label: tr("smart.sepKeepMusic") },
          { value: "vocals", label: tr("smart.sepKeepVocals") },
          { value: "both", label: tr("smart.sepKeepBoth") },
        ]}
      />
      {!isAndroid && <p className="smart-result">
        <Icon name={env === undefined ? "info" : ready ? "sparkle" : "export"} size={15} />
        {env === undefined ? tr("smart.sepChecking") : ready ? tr("smart.sepReady") : tr("smart.sepWillDownload", { mb: env?.downloadMb ?? 64 })}
      </p>}
      {stage && (
        <div className="subs-progress" role="status">
          <div className="bar">
            <i style={{ width: `${Math.round(stage.progress * 100)}%` }} />
          </div>
          <span>{stage.text}</span>
        </div>
      )}
      <div className="modal-actions">
        <button type="button" className="btn" onClick={close}>
          {tr("common.cancel")}
        </button>
        <button type="button" className="btn" disabled={running} title={tr("smart.sepBasicHint")} onClick={() => void run("basic")}>
          {tr("smart.sepRunBasic")}
        </button>
        {/* The AI model does not run on Android yet; the quick method does. */}
        {!isAndroid && <button type="button" className="btn primary" disabled={running || env === undefined} onClick={() => void run("auto")}>
          <Icon name="music" size={15} />
          {tr("smart.sepRun")}
        </button>}
      </div>
    </Modal>
  );
}

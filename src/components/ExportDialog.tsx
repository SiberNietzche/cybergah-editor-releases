import { useEffect, useMemo, useRef, useState } from "react";
import { useEditor } from "../store/editor";
import { useT, type MessageKey } from "../i18n";
import { Modal, Segmented } from "./ui";
import { Icon } from "./Icon";
import { keepAwake } from "../lib/awake";
import { usePhone } from "../lib/phone";
import { AUDIO_FORMATS, SOFT_SUB_FORMATS, api, discardEmpty, errorMessage, type ExportDone, type ExportFormat, type ExportProgress, type ExportSettings } from "../lib/api";
import { exportFcpxml, startExport, type SubtitleMode } from "../lib/actions";
import { clipFramePath } from "../lib/frames";
import { fileUrl } from "../lib/api";
import { shortTime } from "../lib/util";
import { clipEnd, projectDuration } from "../types/project";

type Phase =
  | { kind: "setup" }
  | { kind: "running"; path: string; p: ExportProgress | null; prep?: { done: number; total: number } }
  | { kind: "done"; result: ExportDone };

const HEIGHTS = [2160, 1440, 1080, 720, 480];

/** Ready-made targets: platform / device → size, frame rate, format, quality. */
const PRESETS: { id: string; icon: string; w: number; h: number; fps: number; format: ExportFormat; quality: ExportSettings["quality"] }[] = [
  { id: "youtube", icon: "video", w: 1920, h: 1080, fps: 30, format: "mp4", quality: "high" },
  { id: "youtube4k", icon: "video", w: 3840, h: 2160, fps: 30, format: "mp4", quality: "high" },
  { id: "shorts", icon: "video", w: 1080, h: 1920, fps: 30, format: "mp4", quality: "high" },
  { id: "square", icon: "image", w: 1080, h: 1080, fps: 30, format: "mp4", quality: "high" },
  { id: "portrait45", icon: "image", w: 1080, h: 1350, fps: 30, format: "mp4", quality: "high" },
  { id: "vimeo", icon: "video", w: 1920, h: 1080, fps: 30, format: "mp4", quality: "high" },
  { id: "x", icon: "globe", w: 1280, h: 720, fps: 30, format: "mp4", quality: "medium" },
  { id: "whatsapp", icon: "globe", w: 1280, h: 720, fps: 30, format: "mp4", quality: "low" },
  { id: "tv4k", icon: "fullscreen", w: 3840, h: 2160, fps: 30, format: "mkv", quality: "high" },
  { id: "gif", icon: "image", w: 640, h: 360, fps: 15, format: "gif", quality: "medium" },
];

/** Loudness targets (LUFS) and where each is used. */
const LOUDNESS: { v: number | null; key: MessageKey }[] = [
  { v: null, key: "export.loud.off" },
  { v: -14, key: "export.loud.14" },
  { v: -16, key: "export.loud.16" },
  { v: -23, key: "export.loud.23" },
  { v: -24, key: "export.loud.24" },
];

const pref = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
const setPref = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
};

type RangeMode = "all" | "selection" | "markers" | "playhead";

const FORMATS: [ExportFormat, string, MessageKey | string][] = [
  ["mp4", "MP4", "H.264"],
  ["mkv", "MKV", "H.264"],
  ["webm", "WebM", "VP9"],
  ["mov", "MOV", "ProRes"],
  ["avi", "AVI", "MPEG-4"],
  ["gif", "GIF", "Anim."],
  ["mp3", "MP3", "export.audioFile"],
  ["wav", "WAV", "PCM"],
  ["flac", "FLAC", "Lossless"],
  ["ogg", "OGG", "Vorbis"],
];

export function ExportDialog() {
  const tr = useT();
  const project = useEditor((s) => s.project);
  const ffmpeg = useEditor((s) => s.ffmpeg);
  const close = () => useEditor.getState().openDialog(null);
  const duration = projectDuration(project);

  // FFmpeg's status may still be unknown (e.g. a startup check that failed): ask again.
  useEffect(() => {
    if (ffmpeg?.available) return;
    api.ffmpegStatus().then((s) => useEditor.getState().setFfmpeg(s)).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const { width: pw, height: ph, fps: pfps } = project.settings;

  const [format, setFormat] = useState<ExportFormat>("mp4");
  // The resolution picker works on the short side: for a portrait project that is
  // the width, so starting from the height upscaled 1080×1920 to 1920×3414.
  const [height, setHeight] = useState<number>(Math.min(pw, ph));
  const [fps, setFps] = useState<number>(pfps);
  const [quality, setQuality] = useState<ExportSettings["quality"]>("high");
  const [encoder, setEncoder] = useState("auto");
  const [phase, setPhase] = useState<Phase>({ kind: "setup" });
  /** The preparation under way; a new export gets its own, so a cancelled one stays cancelled. */
  const prepRun = useRef({ cancelled: false });
  const [preset, setPreset] = useState<string>("project");
  const [subMode, setSubMode] = useState<SubtitleMode>("burn");
  const [loudness, setLoudnessRaw] = useState<number | null>(() => {
    const v = pref("kurgu.export.loudness", "");
    return v ? Number(v) : null;
  });
  const setLoudness = (v: number | null) => {
    setLoudnessRaw(v);
    setPref("kurgu.export.loudness", v === null ? "" : String(v));
  };
  const [fill, setFill] = useState(true);
  const [focus, setFocus] = useState({ x: 0.5, y: 0.5 });
  const [range, setRange] = useState<RangeMode>("all");
  const selection = useEditor((s) => s.selected);
  const playhead = useEditor((s) => s.playhead);
  // Export range: whole edit, the selected clips, between the first two markers, or from the playhead.
  const ranges = useMemo(() => {
    const out: Partial<Record<RangeMode, [number, number]>> = { all: [0, duration] };
    const sel = project.tracks.flatMap((t) => t.clips).filter((c) => selection.includes(c.id));
    if (sel.length) out.selection = [Math.min(...sel.map((c) => c.start)), Math.max(...sel.map(clipEnd))];
    const marks = [...project.markers].map((m) => m.time).sort((a, b) => a - b);
    if (marks.length >= 2 && marks[1] - marks[0] > 0.05) out.markers = [marks[0], Math.min(duration, marks[1])];
    if (playhead > 0.05 && playhead < duration - 0.05) out.playhead = [playhead, duration];
    return out;
  }, [project, selection, playhead, duration]);
  const span = ranges[range] ?? ranges.all!;
  const hasSubs = project.tracks.some((t) => t.kind === "text" && t.subtitle && t.clips.length);
  const chosen = PRESETS.find((p) => p.id === preset);
  const pickPreset = (id: string) => {
    setPreset(id);
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setFormat(p.format);
    setFps(p.fps);
    setQuality(p.quality);
  };
  const aspectMismatch = !!chosen && Math.abs(chosen.w / chosen.h - pw / ph) > 0.01;

  // Output size keeps the project aspect ratio, based on its short side.
  const size = useMemo(() => {
    const portrait = ph > pw;
    const short = height;
    const ratio = portrait ? ph / pw : pw / ph;
    const long = Math.round((short * ratio) / 2) * 2;
    return portrait ? { w: short, h: long } : { w: long, h: short };
  }, [height, pw, ph]);
  const shortSide = Math.min(pw, ph);

  useEffect(() => {
    const unsubs = [
      api.onExportProgress((p) => setPhase((ph) => (ph.kind === "running" ? { ...ph, p, prep: undefined } : ph))),
      api.onExportFallback(() => {
        setPhase((ph) => (ph.kind === "running" ? { ...ph, p: null } : ph));
        useEditor.getState().toast("info", tr("export.fallback"));
      }),
      api.onExportDone((result) => {
        if (!result.ok) discardEmpty(result.outputPath);
        setPhase({ kind: "done", result });
        const st = useEditor.getState();
        if (result.ok) st.toast("success", tr("export.done"));
        else if (result.cancelled) st.toast("info", tr("export.cancelled"));
      }),
    ];
    return () => unsubs.forEach((u) => u.then((f) => f()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const audioOnly = AUDIO_FORMATS.includes(format);
  const outW = chosen ? chosen.w : height === shortSide ? pw : size.w;
  const outH = chosen ? chosen.h : height === shortSide ? ph : size.h;
  const softOk = SOFT_SUB_FORMATS.includes(format);

  const outAspectDiffers = Math.abs(outW / outH - pw / ph) > 0.01;
  const go = async () => {
    if (phase.kind !== "setup") return;
    const run = { cancelled: false };
    prepRun.current = run;
    try {
      const whole = range === "all" || !ranges[range];
      const path = await startExport(
        {
          format,
          width: outW,
          height: outH,
          fps,
          quality,
          encoder: format === "mp4" || format === "mkv" ? encoder : "auto",
          loudness,
          reframe: !audioOnly && outAspectDiffers && fill ? focus : null,
          rangeStart: whole ? null : span[0],
          rangeEnd: whole ? null : span[1],
        },
        hasSubs ? (subMode === "soft" && !softOk ? "file" : subMode) : "burn",
        {
          // Show the progress view as soon as the destination is chosen: drawing
          // animated text can take a while before FFmpeg reports anything.
          onPreparing: (p, done, total) => !run.cancelled && setPhase({ kind: "running", path: p, p: null, prep: { done, total } }),
          cancelled: () => run.cancelled,
        },
      );
      // Cancelled just as FFmpeg was being started: stop it; its "done" event follows.
      if (path && run.cancelled) void api.exportCancel();
      if (path) setPhase((ph) => (ph.kind === "running" ? { kind: "running", path, p: ph.p } : { kind: "running", path, p: null }));
      else setPhase((ph) => (ph.kind === "running" && !ph.p ? { kind: "setup" } : ph));
    } catch (e) {
      setPhase((ph) => (ph.kind === "running" && !ph.p ? { kind: "setup" } : ph));
      useEditor.getState().toast("error", `${tr("export.failed")}: ${errorMessage(e)}`);
    }
  };

  const running = phase.kind === "running";
  useEffect(() => {
    keepAwake("export", running);
    return () => keepAwake("export", false);
  }, [running]);
  // Phones start with the choices most people make; the rest is one tap away.
  const phone = usePhone();
  const [more, setMore] = useState(false);
  const full = !phone || more;
  const pct = !running ? 0 : phase.p ? Math.round(phase.p.progress * 100) : phase.prep?.total ? Math.floor((phase.prep.done / phase.prep.total) * 100) : 0;

  return (
    <Modal title={tr("export.title")} onClose={running ? () => {} : close} width={520}>
      {phase.kind === "setup" && (
        <div className="export-form">
          <div className="field">
            <label>{tr("export.target")}</label>
            <div className="preset-chips">
              <button type="button" className={`chip ${preset === "project" ? "on" : ""}`} onClick={() => setPreset("project")}>
                {tr("export.preset.project")}
              </button>
              {PRESETS.map((p) => (
                <button key={p.id} type="button" className={`chip ${preset === p.id ? "on" : ""}`} onClick={() => pickPreset(p.id)} title={`${p.w}×${p.h} · ${p.fps} fps · ${p.format.toUpperCase()}`}>
                  <Icon name={p.icon} size={12} /> {tr(`export.preset.${p.id}` as MessageKey)}
                </button>
              ))}
            </div>
            {aspectMismatch && !audioOnly && (
              <>
                <Segmented
                  value={fill ? "fill" : "fit"}
                  onChange={(v) => setFill(v === "fill")}
                  options={[
                    { value: "fill", label: tr("export.reframe.fill") },
                    { value: "fit", label: tr("export.reframe.fit") },
                  ]}
                />
                {fill ? (
                  <>
                    <ReframePicker projectW={pw} projectH={ph} outW={outW} outH={outH} focus={focus} onChange={setFocus} />
                    <p className="field-hint">{tr("export.reframe.hint")}</p>
                  </>
                ) : (
                  <p className="field-hint">{tr("export.aspectHint")}</p>
                )}
              </>
            )}
          </div>
          {full && <div className="field">
            <label>{tr("export.format")}</label>
            <div className="format-grid">
              {FORMATS.map(([id, name, sub]) => (
                <button key={id} type="button" className={`format ${format === id ? "on" : ""}`} onClick={() => setFormat(id)}>
                  <strong>{name}</strong>
                  <small>{sub.startsWith("export.") ? tr(sub as MessageKey) : sub}</small>
                </button>
              ))}
            </div>
          </div>}
          {hasSubs && !audioOnly && (
            <div className="field">
              <label>{tr("export.subtitles")}</label>
              <Segmented
                value={subMode}
                onChange={setSubMode}
                options={[
                  { value: "burn", label: tr("export.subs.burn") },
                  { value: "soft", label: tr("export.subs.soft") },
                  { value: "file", label: tr("export.subs.file") },
                ]}
              />
              {subMode === "soft" && !softOk && <p className="field-hint">{tr("export.subs.softUnsupported")}</p>}
            </div>
          )}
          {!audioOnly && !chosen && (
            <>
              <div className="field">
                <label>{tr("export.resolution")}</label>
                <select value={height} onChange={(e) => setHeight(Number(e.target.value))}>
                  <option value={shortSide}>
                    {tr("export.project")} ({pw}×{ph})
                  </option>
                  {HEIGHTS.filter((h) => h !== shortSide).map((h) => (
                    <option key={h} value={h}>
                      {h >= 2160 ? "4K" : h >= 1440 ? "2K" : `${h}p`}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>{tr("export.fps")}</label>
                <Segmented
                  value={String(fps)}
                  onChange={(v) => setFps(Number(v))}
                  options={[...new Set([24, 25, 30, 50, 60, pfps])].sort((a, b) => a - b).map((f) => ({ value: String(f), label: String(f) }))}
                />
              </div>
            </>
          )}
          {full && Object.keys(ranges).length > 1 && (
            <div className="field">
              <label>{tr("export.range")}</label>
              <select value={range} onChange={(e) => setRange(e.target.value as RangeMode)}>
                {(["all", "selection", "markers", "playhead"] as const)
                  .filter((k) => ranges[k])
                  .map((k) => (
                    <option key={k} value={k}>
                      {tr(`export.range.${k}` as MessageKey)} ({shortTime(ranges[k]![0])} – {shortTime(ranges[k]![1])})
                    </option>
                  ))}
              </select>
            </div>
          )}
          {full && format !== "gif" && (
            <div className="field">
              <label>{tr("export.loudness")}</label>
              <select value={loudness === null ? "" : String(loudness)} onChange={(e) => setLoudness(e.target.value ? Number(e.target.value) : null)}>
                {LOUDNESS.map((l) => (
                  <option key={l.key} value={l.v === null ? "" : String(l.v)}>
                    {tr(l.key)}
                  </option>
                ))}
              </select>
              {loudness !== null && <p className="field-hint">{tr("export.loud.hint")}</p>}
            </div>
          )}
          <div className="field">
            <label>{tr("export.quality")}</label>
            <Segmented
              value={quality}
              onChange={setQuality}
              options={[
                { value: "high", label: tr("export.quality.high") },
                { value: "medium", label: tr("export.quality.medium") },
                { value: "low", label: tr("export.quality.low") },
              ]}
            />
          </div>
          {full && (format === "mp4" || format === "mkv") && (
            <div className="field">
              <label>{tr("export.encoder")}</label>
              <select value={encoder} onChange={(e) => setEncoder(e.target.value)}>
                <option value="auto">{tr("export.encoder.auto")}</option>
                <option value="libx264">{tr("export.encoder.cpu")}</option>
                {ffmpeg?.hardwareEncoders.map((h) => (
                  <option key={h} value={h}>
                    {h.replace("h264_", "").toUpperCase()} (GPU)
                  </option>
                ))}
              </select>
            </div>
          )}
          {phone && (
            <button type="button" className="btn wide export-more" aria-expanded={more} onClick={() => setMore(!more)}>
              {tr(more ? "m.lessSettings" : "m.moreSettings")}
            </button>
          )}
          <div className="export-summary">
            <span>
              {tr("export.duration")}: <b>{shortTime(span[1] - span[0])}</b>
            </span>
            {!audioOnly && (
              <span>
                {outW}×{outH} · {fps}fps
              </span>
            )}
          </div>
          <div className="modal-actions">
            {full && <button type="button" className="btn ghost" title={tr("export.fcpxmlHint")} onClick={() => void exportFcpxml()} disabled={duration <= 0}>
              FCPXML
            </button>}
            <button type="button" className="btn" onClick={close}>
              {tr("common.cancel")}
            </button>
            <button type="button" className="btn primary" onClick={go} disabled={ffmpeg?.available === false || duration <= 0}>
              <Icon name="export" size={16} />
              {tr("export.start")}
            </button>
          </div>
        </div>
      )}

      {running && (
        <div className="export-progress">
          <p>
            {phase.prep
              ? phase.prep.total > 0
                ? tr("export.preparingText", { done: Math.min(phase.prep.total, Math.floor(phase.prep.done) + 1), total: phase.prep.total })
                : tr("export.preparing")
              : phase.p?.measuring
                ? tr("export.measuring")
                : tr("export.running")}
          </p>
          <div className="progress">
            <div style={{ width: `${pct}%` }} />
          </div>
          <div className="progress-meta">
            <span>{pct}%</span>
            {phase.p && <span>{tr("export.eta", { done: shortTime(phase.p.secondsDone), total: shortTime(phase.p.totalSeconds) })}</span>}
            {phase.p?.speed && <span>{tr("export.speed", { speed: phase.p.speed })}</span>}
          </div>
          {!phase.path.startsWith("content://") && <p className="path">{phase.path}</p>}
          <div className="modal-actions">
            <button
              type="button"
              className="btn danger"
              onClick={() => {
                if (phase.prep) {
                  prepRun.current.cancelled = true;
                  setPhase({ kind: "setup" });
                } else void api.exportCancel();
              }}
            >
              {tr("export.cancel")}
            </button>
          </div>
        </div>
      )}

      {phase.kind === "done" && (
        <div className={`export-result ${phase.result.ok ? "ok" : "fail"}`}>
          <Icon name={phase.result.ok ? "check" : "alert"} size={40} />
          <h3>{phase.result.ok ? tr("export.done") : phase.result.cancelled ? tr("export.cancelled") : tr("export.failed")}</h3>
          {phase.result.ok && !phase.result.outputPath.startsWith("content://") && <p className="path">{phase.result.outputPath}</p>}
          {phase.result.error && <pre className="error-log">{phase.result.error}</pre>}
          <div className="modal-actions">
            {/* A content:// destination (Android) has no folder to open. */}
            {phase.result.ok && !phase.result.outputPath.startsWith("content://") && (
              <button type="button" className="btn" onClick={() => api.reveal(phase.result.outputPath)}>
                <Icon name="folder" size={16} />
                {tr("export.reveal")}
              </button>
            )}
            <button type="button" className="btn primary" onClick={phase.result.ok ? close : () => setPhase({ kind: "setup" })}>
              {phase.result.ok ? tr("common.close") : tr("common.ok")}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/**
 * Where the other shape cuts the picture: the project frame (current preview
 * frame behind it) with the output's window, dragged to pick what stays in.
 */
function ReframePicker({ projectW, projectH, outW, outH, focus, onChange }: { projectW: number; projectH: number; outW: number; outH: number; focus: { x: number; y: number }; onChange: (f: { x: number; y: number }) => void }) {
  const [bg] = useState<string | null>(() => {
    // The preview canvas as it is now; else the filmstrip frame under the playhead.
    const canvas = document.querySelector<HTMLCanvasElement>(".preview-stage canvas");
    try {
      if (canvas && canvas.width > 0) return canvas.toDataURL("image/jpeg", 0.7);
    } catch {
      /* tainted canvas */
    }
    const p = clipFramePath(useEditor.getState(), undefined);
    return p ? fileUrl(p) : null;
  });
  // Window size as a fraction of the frame (the output fills one side).
  const pa = projectW / projectH;
  const oa = outW / outH;
  const w = oa < pa ? oa / pa : 1;
  const h = oa < pa ? 1 : pa / oa;
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    const set = (cx: number, cy: number) => {
      const fx = w >= 1 ? 0.5 : Math.min(1, Math.max(0, ((cx - r.left) / r.width - w / 2) / (1 - w)));
      const fy = h >= 1 ? 0.5 : Math.min(1, Math.max(0, ((cy - r.top) / r.height - h / 2) / (1 - h)));
      onChange({ x: fx, y: fy });
    };
    set(e.clientX, e.clientY);
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => set(ev.clientX, ev.clientY);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return (
    <div className="reframe-pick" style={{ aspectRatio: `${projectW} / ${projectH}`, backgroundImage: bg ? `url("${bg}")` : undefined }} onPointerDown={drag}>
      <div className="rf-box" style={{ left: `${(1 - w) * focus.x * 100}%`, top: `${(1 - h) * focus.y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` }} />
    </div>
  );
}

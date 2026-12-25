import { useEffect, useMemo, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useEditor } from "../store/editor";
import { useT, type MessageKey } from "../i18n";
import { Icon } from "./Icon";
import { downloadModel, api, errorMessage, isTauri, type SpokenLang, type SubLang, type SubtitleEnv } from "../lib/api";
import {
  CAPTION_LOOKS,
  SUB_LANGS,
  audibleClips,
  currentLook,
  generateSubtitles,
  parseSubtitleFile,
  restyleSubtitleClips,
  toSrt,
  wrap,
  type CaptionLook,
  type CaptionPlace,
} from "../lib/subtitles";
import { isAndroid } from "../lib/phone";
import { shortTime } from "../lib/util";
import { clipEnd, type Clip } from "../types/project";

/** Download sizes (MB) of the speech models, as listed in `models.rs`. */
const MODEL_MB = { whisper: 547, kurmanji: 1031, translate: 870 } as const;

const DIR_KEY = "kurgu.modelsDir";
const readDir = () => {
  try {
    return localStorage.getItem(DIR_KEY);
  } catch {
    return null;
  }
};

type Stage = { text: string; progress: number } | null;

/**
 * Speech-to-text subtitles (Türkçe / Kurmancî / English) made on this computer,
 * optional offline translation, and an editor for the resulting lines.
 */
export function SubtitlesTab() {
  const tr = useT();
  const [env, setEnv] = useState<SubtitleEnv | null>(null);
  const [modelsDir, setModelsDir] = useState<string | null>(readDir);
  const [spoken, setSpoken] = useState<SpokenLang | "detect">("detect");
  const [targets, setTargets] = useState<SubLang[]>([]);
  const [onlySelected, setOnlySelected] = useState(false);
  const [stage, setStage] = useState<Stage>(null);
  const [dl, setDl] = useState<{ got: number; total: number; progress: number } | null>(null);
  const hasSel = useEditor((s) => s.selected.length > 0);
  const audible = useEditor((s) => audibleClips(s.project, null).length);

  useEffect(() => {
    if (!isTauri()) return;
    api.subtitleStatus(modelsDir).then(setEnv).catch(() => setEnv(null));
  }, [modelsDir]);

  const langName = (l: SpokenLang) => tr(`subs.lang.${l}` as MessageKey);
  const canSpeak = (l: SpokenLang | "detect") => !!env && (l === "kmr" ? !!(env.kurmanjiModel || env.generalModel) : l === "detect" ? !!(env.generalModel || env.kurmanjiModel) : !!env.generalModel);
  const canTranslate = !!env?.nllbModel;
  const needsTranslation = targets.length > 0;

  const chooseDir = async () => {
    const d = await open({ directory: true, title: tr("subs.pickDir") });
    if (typeof d !== "string") return;
    try {
      localStorage.setItem(DIR_KEY, d);
    } catch {
      /* storage unavailable */
    }
    setModelsDir(d);
  };

  const getModel = async (id: keyof typeof MODEL_MB) => {
    const s = useEditor.getState();
    setDl({ got: 0, total: MODEL_MB[id], progress: 0 });
    try {
      await downloadModel(id, (p) => setDl({ got: Math.round(p.receivedMb), total: Math.round(p.totalMb), progress: p.progress }));
      setEnv(await api.subtitleStatus(modelsDir));
      s.toast("success", tr("subs.modelReady"));
    } catch (e) {
      const msg = errorMessage(e);
      if (msg !== "cancelled") s.toast("error", `${tr("subs.failed")}: ${msg}`);
    } finally {
      setDl(null);
    }
  };

  const [importLang, setImportLang] = useState<SubLang>("tr");
  const importFile = async () => {
    const path = await open({ multiple: false, filters: [{ name: tr("subs.files"), extensions: ["srt", "vtt", "ass", "ssa"] }] });
    if (typeof path !== "string") return;
    const s = useEditor.getState();
    try {
      const cues = parseSubtitleFile(await api.readTextFile(path), path);
      if (!cues.length) return s.toast("info", tr("subs.importEmpty"));
      s.setSubtitleTracks({ [importLang]: cues.map((c) => ({ ...c, text: c.text.includes("\n") ? c.text : wrap(c.text) })) });
      s.toast("success", tr("subs.imported", { count: cues.length }));
    } catch (e) {
      s.toast("error", `${tr("subs.failed")}: ${errorMessage(e)}`);
    }
  };

  const run = async () => {
    const s = useEditor.getState();
    s.setPlaying(false);
    setStage({ text: tr("subs.starting"), progress: 0 });
    try {
      const r = await generateSubtitles({
        spoken,
        targets,
        clipIds: onlySelected ? s.selected : null,
        modelsDir,
        onStage: (st) =>
          setStage(
            st.kind === "detect"
              ? { text: tr("subs.detecting", { index: st.index + 1, total: st.total }), progress: st.index / st.total }
              : st.kind === "transcribe"
                ? {
                    text: tr("subs.listeningIn", { index: st.index + 1, total: st.total, lang: langName(st.lang ?? "auto") }),
                    progress: (st.index + (st.progress ?? 0)) / st.total,
                  }
                : { text: tr("subs.translating", { lang: langName(st.lang!) }), progress: 1 },
          ),
      });
      s.toast(r.count ? "success" : "info", r.count ? tr("subs.doneIn", { count: r.count, langs: r.langs.map(langName).join(", ") }) : tr("subs.nothing"));
    } catch (e) {
      s.toast("error", `${tr("subs.failed")}: ${errorMessage(e)}`);
    } finally {
      setStage(null);
    }
  };

  return (
    <div className="library-tab subs-tab">
      <h2 className="panel-heading">{tr("tab.subtitles")}</h2>
      <p className={isAndroid ? "lib-hint keep" : "lib-hint"}>{tr(isAndroid ? "m.subsHint" : "subs.hint")}</p>

      {/* Speech recognition is not part of the Android build. */}
      {!isAndroid && <>
      <div className="subs-card">
        <div className="subs-status">
          <Status ok={!!env?.generalModel} label={tr("subs.model.general")} />
          <Status ok={!!env?.kurmanjiModel} label={tr("subs.model.kurmanji")} />
          <Status ok={canTranslate} label={tr("subs.model.translate")} />
        </div>
        <div className="subs-dir" title={env?.modelsDir ?? ""}>
          <Icon name="folder" size={13} />
          <span>{env?.modelsDir ?? tr("subs.noModels")}</span>
          <button type="button" className="link-btn" onClick={chooseDir}>
            {tr("subs.pickDir")}
          </button>
        </div>
        {env && !env.generalModel && !dl && (
          <div className="subs-download">
            <p className="field-hint">{tr("subs.downloadHint")}</p>
            <button type="button" className="btn primary" onClick={() => void getModel("whisper")}>
              <Icon name="export" size={14} />
              {tr("subs.download", { mb: MODEL_MB.whisper })}
            </button>
          </div>
        )}
        {env && !env.kurmanjiModel && !dl && (
          <div className="subs-download">
            <p className="field-hint">{tr("subs.downloadKurmanjiHint")}</p>
            <button type="button" className="btn" onClick={() => void getModel("kurmanji")}>
              <Icon name="export" size={14} />
              {tr("subs.downloadKurmanji", { mb: MODEL_MB.kurmanji })}
            </button>
          </div>
        )}
        {env && !env.nllbModel && !dl && (
          <div className="subs-download">
            <p className="field-hint">{tr("subs.downloadTranslateHint")}</p>
            <button type="button" className="btn" onClick={() => void getModel("translate")}>
              <Icon name="export" size={14} />
              {tr("subs.downloadTranslate", { mb: MODEL_MB.translate })}
            </button>
          </div>
        )}
        {dl && (
          <div className="subs-progress" role="status">
            <div className="bar">
              <i style={{ width: `${Math.round(dl.progress * 100)}%` }} />
            </div>
            <span>
              {tr("subs.downloading", { got: dl.got, total: dl.total })}{" "}
              <button type="button" className="link-btn" onClick={() => void api.modelDownloadCancel()}>
                {tr("common.cancel")}
              </button>
            </span>
          </div>
        )}
      </div>

      <label className="subs-field">
        <span>{tr("subs.spoken")}</span>
        <select value={spoken} onChange={(e) => setSpoken(e.target.value as SpokenLang | "detect")}>
          <option value="detect">{tr("subs.detect")}</option>
          {SUB_LANGS.map((l) => (
            <option key={l} value={l} disabled={!!env && !canSpeak(l)}>
              {langName(l)}
            </option>
          ))}
          <option value="auto">{tr("subs.lang.auto")}</option>
        </select>
      </label>
      <p className="field-hint">{spoken === "detect" ? tr("subs.detectHint") : tr("subs.asHeardHint")}</p>
      {env && !env.kurmanjiModel && (spoken === "detect" || spoken === "kmr") && <p className="field-hint">{tr("subs.noKurmanji")}</p>}

      {canTranslate && (
        <div className="subs-field">
          <span>{tr("subs.alsoTranslate")}</span>
          <div className="chips">
            {SUB_LANGS.map((l) => {
              const on = targets.includes(l);
              const disabled = l === spoken || !canTranslate;
              return (
                <button
                  key={l}
                  type="button"
                  className={on ? "chip on" : "chip"}
                  disabled={disabled}
                  title={disabled ? tr("subs.noTranslate") : undefined}
                  onClick={() => setTargets(on ? targets.filter((x) => x !== l) : [...targets, l])}
                >
                  {on && <Icon name="check" size={12} />} {langName(l)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <label className="subs-check">
        <input type="checkbox" checked={onlySelected} disabled={!hasSel} onChange={(e) => setOnlySelected(e.target.checked)} />
        {tr("subs.onlySelected")}
      </label>

      <button
        type="button"
        className="btn primary wide"
        disabled={!!stage || !env || !canSpeak(spoken) || (needsTranslation && !canTranslate) || !audible}
        onClick={run}
      >
        <Icon name="cc" size={16} />
        {tr("subs.generate")}
      </button>
      {!audible && <p className="field-hint">{tr("subs.noAudio")}</p>}
      {stage && (
        <div className="subs-progress" role="status">
          <div className="bar">
            <i style={{ width: `${Math.round(stage.progress * 100)}%` }} />
          </div>
          <span>{stage.text}</span>
        </div>
      )}

      </>}

      <div className="subs-import">
        <h3 className="panel-subtitle">{tr("subs.import")}</h3>
        <p className="field-hint">{tr("subs.importHint")}</p>
        <div className="subs-actions">
          <select value={importLang} onChange={(e) => setImportLang(e.target.value as SubLang)} aria-label={tr("subs.importLang")}>
            {SUB_LANGS.map((l) => (
              <option key={l} value={l}>
                {langName(l)}
              </option>
            ))}
          </select>
          <button type="button" className="btn" onClick={importFile}>
            <Icon name="folder" size={14} />
            {tr("subs.importBtn")}
          </button>
        </div>
      </div>

      <SubtitleEditor />
    </div>
  );
}

function Status({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`subs-led ${ok ? "ok" : ""}`}>
      <i />
      {label}
    </span>
  );
}

/** Lists the lines of a subtitle track; every field edits the clip directly. */
function SubtitleEditor() {
  const tr = useT();
  const tracks = useEditor((s) => s.project.tracks);
  const subTracks = useMemo(() => tracks.filter((t) => t.kind === "text" && t.subtitle), [tracks]);
  const [lang, setLang] = useState<string | null>(null);
  const track = subTracks.find((t) => t.subtitle === lang) ?? subTracks[0];
  const playhead = useEditor((s) => s.playhead);
  const listRef = useRef<HTMLDivElement>(null);
  const cues = useMemo(() => (track ? [...track.clips].sort((a, b) => a.start - b.start) : []), [track]);
  const current = cues.find((c) => playhead >= c.start && playhead < clipEnd(c))?.id;

  // Keep the line being played in view.
  useEffect(() => {
    const list = listRef.current;
    const row = current && list?.querySelector<HTMLElement>(`[data-cue="${current}"]`);
    if (!list || !row) return;
    // Scroll only the list (scrollIntoView would also scroll the whole panel).
    const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight;
  }, [current]);

  if (!track) return null;
  const st = useEditor.getState();
  const up = (c: Clip, fn: (x: Clip) => void, key: string) => st.updateClip(c.id, fn, `${key}-${c.id}`);
  const first = cues[0];

  const exportSrt = async () => {
    const path = await save({ defaultPath: `${st.project.name}.${track.subtitle}.srt`, filters: [{ name: "SubRip", extensions: ["srt"] }] });
    if (!path) return;
    await api.writeTextFile(path.startsWith("content://") || /\.srt$/i.test(path) ? path : `${path}.srt`, toSrt(track));
    st.toast("success", tr("subs.saved"));
  };

  return (
    <div className="subs-editor">
      <h3 className="panel-subtitle">{tr("subs.edit")}</h3>
      <div className="chips">
        {subTracks.map((t) => (
          <button key={t.id} type="button" className={t === track ? "chip on" : "chip"} onClick={() => setLang(t.subtitle!)}>
            {tr(`subs.lang.${t.subtitle}` as MessageKey)} <small>({t.clips.length})</small>
          </button>
        ))}
      </div>

      {first?.text && (
        <ShortCaptionLooks
          look={currentLook(cues)}
          place={placeOf(first.transform.y / st.project.settings.height)}
          apply={(look, place) =>
            st.commit((p) => {
              const t = p.tracks.find((x) => x.id === track.id)!;
              t.clips = restyleSubtitleClips(t.clips, look, place, p.settings, t.subtitle ?? "en");
            })
          }
        />
      )}

      {first?.text && (
        <div className="subs-style">
          <label>
            <span>{tr("text.size")}</span>
            <input
              type="range"
              min={20}
              max={140}
              value={first.text.fontSize}
              onChange={(e) => {
                const v = Number(e.target.value);
                st.commit((p) => {
                  for (const c of p.tracks.find((x) => x.id === track.id)!.clips) if (c.text) c.text.fontSize = v;
                }, `subsize-${track.id}`);
              }}
            />
          </label>
          <label>
            <span>{tr("subs.position")}</span>
            <input
              type="range"
              min={-0.48}
              max={0.48}
              step={0.01}
              value={first.transform.y / st.project.settings.height}
              onChange={(e) => {
                const y = Number(e.target.value) * st.project.settings.height;
                st.commit((p) => {
                  for (const c of p.tracks.find((x) => x.id === track.id)!.clips) c.transform.y = y;
                }, `subpos-${track.id}`);
              }}
            />
          </label>
          <label className="subs-check">
            <input
              type="checkbox"
              checked={!!first.text.background}
              onChange={(e) =>
                st.commit((p) => {
                  for (const c of p.tracks.find((x) => x.id === track.id)!.clips) if (c.text) c.text.background = e.target.checked ? "#000000a8" : null;
                })
              }
            />
            {tr("text.background")}
          </label>
        </div>
      )}

      <div className="subs-list" ref={listRef}>
        {cues.map((c, i) => (
          <div
            key={c.id}
            data-cue={c.id}
            className={`subs-row ${c.id === current ? "now" : ""}`}
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("textarea, input, button")) return;
              st.setPlaying(false);
              st.setPlayhead(c.start + 0.001);
              st.select([c.id]);
            }}
          >
            <div className="subs-row-head">
              <span className="subs-no">{i + 1}</span>
              <TimeInput value={c.start} onChange={(v) => up(c, (x) => {
                const end = clipEnd(x);
                x.start = Math.max(0, Math.min(v, end - 0.2));
                x.duration = end - x.start;
              }, "cs")} />
              <span className="subs-arrow">→</span>
              <TimeInput value={clipEnd(c)} onChange={(v) => up(c, (x) => void (x.duration = Math.max(0.2, v - x.start)), "ce")} />
              <button type="button" className="subs-del" title={tr("timeline.delete")} onClick={() => st.commit((p) => {
                const t = p.tracks.find((x) => x.id === track.id)!;
                t.clips = t.clips.filter((x) => x.id !== c.id);
              })}>
                <Icon name="trash" size={13} />
              </button>
            </div>
            <textarea
              rows={2}
              value={c.text?.content ?? ""}
              spellCheck={false}
              onChange={(e) => up(c, (x) => void (x.text!.content = e.target.value), "ct")}
              onBlur={(e) => {
                const v = e.target.value;
                if (!v.includes("\n") && v.length > 42) up(c, (x) => void (x.text!.content = wrap(v)), "ct");
              }}
            />
          </div>
        ))}
      </div>

      <div className="subs-actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            const ph = st.playhead;
            st.commit((p) => {
              const t = p.tracks.find((x) => x.id === track.id)!;
              const tpl = t.clips[0];
              const next = [...t.clips].sort((a, b) => a.start - b.start).find((x) => x.start > ph);
              const dur = Math.max(0.5, Math.min(2.5, (next?.start ?? ph + 2.5) - ph));
              t.clips.push({
                ...structuredClone(tpl),
                id: `c-${Date.now().toString(36)}`,
                start: ph,
                duration: dur,
                text: { ...tpl.text!, content: "…" },
              });
            });
          }}
        >
          <Icon name="plus" size={14} />
          {tr("subs.addLine")}
        </button>
        <button type="button" className="btn" onClick={exportSrt}>
          <Icon name="save" size={14} />
          {tr("subs.exportSrt")}
        </button>
      </div>
    </div>
  );
}

const placeOf = (fy: number): CaptionPlace => (fy < -0.15 ? "top" : fy > 0.15 ? "bottom" : "center");

/** Short-video caption looks: classic lines, short pages, one word at a time, coloured box. */
function ShortCaptionLooks({ look, place, apply }: { look: CaptionLook; place: CaptionPlace; apply: (look: CaptionLook, place: CaptionPlace) => void }) {
  const tr = useT();
  return (
    <div className="caption-looks">
      <span className="caption-looks-label">{tr("subs.look")}</span>
      <div className="caption-look-grid">
        {CAPTION_LOOKS.map((l) => (
          <button key={l} type="button" className={`caption-look ${l} ${l === look ? "on" : ""}`} onClick={() => apply(l, place)} title={tr(`subs.look.${l}.hint` as MessageKey)}>
            <span className="caption-look-sample">{tr(`subs.look.${l}.sample` as MessageKey)}</span>
            <span className="caption-look-name">{tr(`subs.look.${l}` as MessageKey)}</span>
          </button>
        ))}
      </div>
      <div className="chips">
        {(["top", "center", "bottom"] as CaptionPlace[]).map((p) => (
          <button key={p} type="button" className={p === place ? "chip on" : "chip"} onClick={() => apply(look, p)}>
            {tr(`subs.place.${p}` as MessageKey)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** mm:ss.s editable time field. */
function TimeInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? fmt(value);
  return (
    <input
      className="subs-time"
      value={shown}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== null) {
          const v = parse(draft);
          if (v !== null) onChange(v);
        }
        setDraft(null);
      }}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      title={shortTime(value)}
    />
  );
}

const fmt = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
function parse(s: string): number | null {
  const m = s.trim().match(/^(?:(\d+):)?(\d+(?:[.,]\d+)?)$/);
  if (!m) return null;
  return (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2].replace(",", "."));
}

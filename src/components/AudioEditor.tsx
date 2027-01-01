import { useEffect, useRef, useState } from "react";
import { localAt, srcAt } from "../engine/speed";
import { useEditor, editTargets } from "../store/editor";
import { useT, type MessageKey } from "../i18n";
import { Icon } from "./Icon";
import { readNumber, Section, Slider } from "./ui";
import { shortTime } from "../lib/util";
import { errorMessage } from "../lib/api";
import { addVolumeRange, autoBoost } from "../lib/smarttools";
import { rangeGainAt } from "../engine/audio";
import { clipEnd, DEFAULT_AUDIO_FX, type AudioFx, type Clip } from "../types/project";

/** Ready-made sound treatments (all of them map to plain AudioFx values). */
export const AUDIO_PRESETS: { id: string; fx: Partial<AudioFx>; denoise?: boolean }[] = [
  { id: "default", fx: {} },
  { id: "voice", fx: { lowCut: 80, mid: 2, treble: 3, compress: true }, denoise: true },
  { id: "podcast", fx: { lowCut: 80, bass: 2, treble: 2, compress: true, normalize: true }, denoise: true },
  { id: "phone", fx: { lowCut: 300, highCut: 3400, mid: 4 } },
  { id: "radio", fx: { lowCut: 200, highCut: 5000, mid: 6, compress: true } },
  { id: "bass", fx: { bass: 9, treble: 1 } },
  { id: "far", fx: { highCut: 5000, bass: -4, echo: 0.35 } },
  { id: "hall", fx: { echo: 0.7, treble: -2 } },
  { id: "room", fx: { reverb: 0.35 } },
  { id: "cathedral", fx: { reverb: 0.9, echo: 0.3, treble: -3 } },
  { id: "stadium", fx: { reverb: 0.6, echo: 0.45, lowCut: 120, mid: 3 } },
  { id: "megaphone", fx: { lowCut: 500, highCut: 4000, mid: 8, distortion: 0.3, compress: true } },
  { id: "underwater", fx: { highCut: 500, bass: 6, vibrato: 0.25, reverb: 0.3 } },
  { id: "lofi", fx: { lowCut: 200, highCut: 3500, distortion: 0.12, mono: true, compress: true } },
  { id: "walkie", fx: { lowCut: 700, highCut: 2800, mid: 6, distortion: 0.45, mono: true } },
];

const LOW_CUTS = [0, 80, 120, 200, 300];
const HIGH_CUTS = [0, 12000, 8000, 5000, 3400, 1500, 800];

/** Voice changer presets (only the voice fields; other settings stay). */
const VOICES: { id: string; fx: Partial<AudioFx> }[] = [
  { id: "normal", fx: { pitch: 0, robot: false, vibrato: 0, flanger: false, distortion: 0 } },
  { id: "high", fx: { pitch: 5 } },
  { id: "veryHigh", fx: { pitch: 9 } },
  { id: "low", fx: { pitch: -5 } },
  { id: "veryLow", fx: { pitch: -9 } },
  { id: "robot", fx: { robot: true } },
  { id: "vibrato", fx: { vibrato: 0.6 } },
  { id: "flanger", fx: { flanger: true } },
  { id: "overdrive", fx: { distortion: 0.5 } },
  { id: "muffle", fx: { highCut: 800, bass: 3 } },
];
const VOICE_KEYS: (keyof AudioFx)[] = ["pitch", "robot", "vibrato", "flanger", "distortion"];

function samePreset(c: Clip, p: (typeof AUDIO_PRESETS)[number]) {
  const a = { ...DEFAULT_AUDIO_FX, ...c.audio };
  const b = { ...DEFAULT_AUDIO_FX, ...p.fx };
  return (Object.keys(a) as (keyof AudioFx)[]).every((k) => a[k] === b[k]) && !!c.denoise === !!p.denoise;
}

/**
 * Floating sound editor window: listen while you adjust; every control edits
 * the clip directly (undoable) and is heard live in the preview.
 */
export function AudioEditor() {
  const tr = useT();
  const id = useEditor((s) => s.audioEditor);
  useEditor((s) => s.selected); // the "· N clips" note follows the selection
  const clip = useEditor((s) => s.project.tracks.flatMap((t) => t.clips).find((c) => c.id === id));
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip?.mediaId));
  const playing = useEditor((s) => s.playing);
  const canReattach = useEditor((s) => {
    const tr = s.project.tracks.find((t) => t.clips.some((c) => c.id === id));
    if (!clip || tr?.kind !== "audio") return false;
    return s.project.tracks.some(
      (t) =>
        t.kind !== "audio" &&
        t.clips.some((c) => c.mediaId === clip.mediaId && c.volume <= 0 && Math.abs(c.start - clip.start) < 0.05 && Math.abs(c.inPoint - clip.inPoint) < 0.05),
    );
  });
  const [pos, setPos] = useState(() => ({ x: Math.max(16, window.innerWidth - 470), y: 80 }));
  /** Waveform selection, source seconds. */
  const [sel, setSel] = useState<[number, number] | null>(null);
  const [measuring, setMeasuring] = useState(false);
  useEffect(() => setSel(null), [id]);
  const close = () => useEditor.getState().openAudioEditor(null);

  // Close when the clip disappears (deleted / undone).
  useEffect(() => {
    if (id && !clip) close();
  }, [id, clip]);
  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !(e.target as HTMLElement).closest("input, textarea, select") && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id]);

  if (!id || !clip) return null;
  const a: AudioFx = { ...DEFAULT_AUDIO_FX, ...clip.audio };
  const st = useEditor.getState();
  const setFx = (patch: Partial<AudioFx>, key: string) =>
    st.updateClip(editTargets(clip, true), (c) => void (c.audio = { ...DEFAULT_AUDIO_FX, ...c.audio, ...patch }), `afx-${key}-${clip.id}`);
  const up = (fn: (c: Clip) => void, key: string) => st.updateClip(editTargets(clip, true), fn, `a-${key}-${clip.id}`);
  const db = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;

  const drag = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const sx = e.clientX - pos.x;
    const sy = e.clientY - pos.y;
    const move = (ev: PointerEvent) =>
      setPos({ x: Math.min(window.innerWidth - 120, Math.max(0, ev.clientX - sx)), y: Math.min(window.innerHeight - 60, Math.max(0, ev.clientY - sy)) });
    const upH = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", upH);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", upH);
  };

  const listen = () => {
    const s = useEditor.getState();
    if (s.playing) return s.setPlaying(false);
    if (s.playhead < clip.start || s.playhead >= clipEnd(clip) - 0.05) s.setPlayhead(clip.start);
    s.setPlaying(true);
  };

  return (
    <div className="float-win audio-editor" style={{ left: pos.x, top: pos.y }} role="dialog" aria-label={tr("audio.title")}>
      <header onPointerDown={drag}>
        <Icon name="music" size={16} />
        <div className="fw-title">
          <strong>{tr("audio.title")}</strong>
          <small>
            {clip.name || media?.name} · {shortTime(clip.duration)}
            {editTargets(clip, true).length > 1 && <> · {tr("audio.multi", { count: editTargets(clip, true).length })}</>}
          </small>
        </div>
        <button type="button" className="fw-close" onClick={close} title={tr("common.close")}>
          <Icon name="close" size={15} />
        </button>
      </header>

      <div className="fw-body">
        <WaveView clip={clip} sel={sel} onSel={setSel} />
        <div className="ae-transport">
          <button type="button" className="btn primary" onClick={listen}>
            <Icon name={playing ? "pause" : "play"} size={15} />
            {playing ? tr("btn.pause") : tr("audio.listen")}
          </button>
          <span className="field-hint">{tr("audio.liveHint")}</span>
        </div>

        <div className="chips ae-presets">
          {AUDIO_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={samePreset(clip, p) ? "chip on" : "chip"}
              onClick={() =>
                st.updateClip(clip.id, (c) => {
                  c.audio = p.id === "default" ? null : { ...DEFAULT_AUDIO_FX, ...p.fx };
                  c.denoise = !!p.denoise;
                })
              }
            >
              {tr(`audio.preset.${p.id}` as MessageKey)}
            </button>
          ))}
        </div>

        <Section title={tr("audio.section.level")}>
          <Slider label={tr("inspector.volume")} value={clip.volume} min={0} max={2} step={0.01} defaultValue={1} onChange={(v) => up((c) => void (c.volume = v), "vol")} format={(v) => `${Math.round(v * 100)}%`} />
          <Slider
            label={tr("audio.pan")}
            value={a.pan}
            min={-1}
            max={1}
            step={0.05}
            defaultValue={0}
            onChange={(v) => setFx({ pan: v }, "pan")}
            parse={(t) => {
              // "-30" or "Sol 30" = left, "30" or "Sağ 30" = right, a word alone = centre.
              const n = readNumber(t);
              if (n === null) return t.trim() ? 0 : null;
              const left = n < 0 || t.toLocaleLowerCase().includes(tr("audio.left").toLocaleLowerCase());
              return (left ? -Math.abs(n) : Math.abs(n)) / 100;
            }}
            format={(v) => (Math.abs(v) < 0.025 ? tr("audio.center") : `${v < 0 ? tr("audio.left") : tr("audio.right")} ${Math.round(Math.abs(v) * 100)}`)}
          />
          <Slider label={tr("inspector.fadeIn")} value={clip.fadeIn} min={0} max={Math.max(0.05, clip.duration)} step={0.05} defaultValue={0} unit={tr("common.seconds")} onChange={(v) => up((c) => void (c.fadeIn = v), "fin")} format={(v) => v.toFixed(2)} onOver={() => useEditor.getState().toast("info", tr("inspector.fadeMax", { sec: clip.duration.toFixed(1) }))} />
          <Slider label={tr("inspector.fadeOut")} value={clip.fadeOut} min={0} max={Math.max(0.05, clip.duration)} step={0.05} defaultValue={0} unit={tr("common.seconds")} onChange={(v) => up((c) => void (c.fadeOut = v), "fout")} format={(v) => v.toFixed(2)} onOver={() => useEditor.getState().toast("info", tr("inspector.fadeMax", { sec: clip.duration.toFixed(1) }))} />
        </Section>

        <Section title={tr("audio.section.ranges")}>
          <p className="field-hint">{sel ? tr("audio.rangeSel", { from: shortTime(toTl(clip, sel[0])), to: shortTime(toTl(clip, sel[1])) }) : tr("audio.rangeHint")}</p>
          <div className="chips ae-presets">
            {RANGE_ACTIONS.map((r) => (
              <button
                key={r.id}
                type="button"
                className="chip"
                disabled={!sel}
                onClick={() => {
                  if (!sel) return;
                  addVolumeRange(clip.id, sel[0], sel[1], r.gain);
                  setSel(null);
                }}
              >
                {tr(`audio.range.${r.id}` as MessageKey)}
              </button>
            ))}
          </div>
          {(clip.volumeRanges ?? []).map((r, i) => (
            <div className="ae-range" key={`${r.start}-${i}`}>
              <button type="button" className="ae-range-time" title={tr("audio.rangeGo")} onClick={() => st.setPlayhead(toTl(clip, r.start))}>
                {shortTime(toTl(clip, r.start))}–{shortTime(toTl(clip, r.end))}
              </button>
              <Slider
                label=""
                value={r.gain}
                min={0}
                max={4}
                step={0.05}
                defaultValue={1}
                onChange={(v) => st.updateClip(clip.id, (c) => void (c.volumeRanges = (c.volumeRanges ?? []).map((x, j) => (j === i ? { ...x, gain: v } : x))), `a-vr${i}-${clip.id}`)}
                format={(v) => `${Math.round(v * 100)}%`}
              />
              <button
                type="button"
                className="icon-btn"
                title={tr("audio.rangeRemove")}
                onClick={() => st.updateClip(clip.id, (c) => void (c.volumeRanges = (c.volumeRanges ?? []).filter((_, j) => j !== i)))}
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
        </Section>

        <Section title={tr("audio.section.boost")}>
          <p className="field-hint">{tr("audio.boostHint")}</p>
          <Slider label={tr("audio.boost")} value={a.boost} min={0} max={24} step={0.5} defaultValue={0} onChange={(v) => setFx({ boost: v }, "boost")} format={(v) => `+${v.toFixed(1)} dB`} />
          <button
            type="button"
            className="btn"
            disabled={measuring}
            onClick={async () => {
              setMeasuring(true);
              try {
                const b = await autoBoost(clip);
                st.toast(b === null ? "info" : "success", b === null ? tr("audio.boostSilent") : b > 0 ? tr("audio.boostDone", { db: b.toFixed(1) }) : tr("audio.boostLoud"));
              } catch (e) {
                st.toast("error", errorMessage(e));
              } finally {
                setMeasuring(false);
              }
            }}
          >
            <Icon name="sparkle" size={14} />
            {measuring ? tr("smart.working") : tr("audio.boostAuto")}
          </button>
        </Section>

        <Section title={tr("audio.section.eq")}>
          <Slider label={tr("audio.bass")} value={a.bass} min={-12} max={12} step={0.5} defaultValue={0} onChange={(v) => setFx({ bass: v }, "bass")} format={db} />
          <Slider label={tr("audio.mid")} value={a.mid} min={-12} max={12} step={0.5} defaultValue={0} onChange={(v) => setFx({ mid: v }, "mid")} format={db} />
          <Slider label={tr("audio.treble")} value={a.treble} min={-12} max={12} step={0.5} defaultValue={0} onChange={(v) => setFx({ treble: v }, "treble")} format={db} />
          <div className="field row">
            <label>{tr("audio.lowCut")}</label>
            <select value={a.lowCut} onChange={(e) => setFx({ lowCut: Number(e.target.value) }, "lc")}>
              {LOW_CUTS.map((f) => (
                <option key={f} value={f}>
                  {f ? `${f} Hz` : tr("common.off")}
                </option>
              ))}
            </select>
          </div>
          <div className="field row">
            <label>{tr("audio.highCut")}</label>
            <select value={a.highCut} onChange={(e) => setFx({ highCut: Number(e.target.value) }, "hc")}>
              {HIGH_CUTS.map((f) => (
                <option key={f} value={f}>
                  {f ? `${f >= 1000 ? `${f / 1000} kHz` : `${f} Hz`}` : tr("common.off")}
                </option>
              ))}
            </select>
          </div>
        </Section>

        <Section title={tr("audio.section.voice")}>
          <div className="chips ae-presets">
            {VOICES.map((v) => {
              const on =
                v.id === "normal"
                  ? VOICE_KEYS.every((k) => !a[k])
                  : (Object.keys(v.fx) as (keyof AudioFx)[]).every((k) => a[k] === v.fx[k]);
              return (
                <button
                  key={v.id}
                  type="button"
                  className={on ? "chip on" : "chip"}
                  onClick={() => setFx(v.id === "normal" ? v.fx : { pitch: 0, robot: false, vibrato: 0, flanger: false, distortion: 0, ...v.fx }, "voice")}
                >
                  {tr(`audio.voice.${v.id}` as MessageKey)}
                </button>
              );
            })}
          </div>
          <Slider label={tr("audio.pitch")} value={a.pitch} min={-12} max={12} step={0.5} defaultValue={0} onChange={(v) => setFx({ pitch: v }, "pitch")} format={(v) => `${v > 0 ? "+" : ""}${v} ${tr("audio.semitones")}`} />
          <Slider label={tr("audio.vibrato")} value={a.vibrato} min={0} max={1} step={0.01} defaultValue={0} onChange={(v) => setFx({ vibrato: v }, "vib")} format={(v) => `${Math.round(v * 100)}%`} />
          <Slider label={tr("audio.distortion")} value={a.distortion} min={0} max={1} step={0.01} defaultValue={0} onChange={(v) => setFx({ distortion: v }, "dist")} format={(v) => `${Math.round(v * 100)}%`} />
          <label className="ae-toggle">
            <input type="checkbox" checked={a.robot} onChange={(e) => setFx({ robot: e.target.checked }, "robot")} />
            <span>
              <b>{tr("audio.voice.robot")}</b>
            </span>
          </label>
          <label className="ae-toggle">
            <input type="checkbox" checked={a.flanger} onChange={(e) => setFx({ flanger: e.target.checked }, "flanger")} />
            <span>
              <b>{tr("audio.voice.flanger")}</b>
            </span>
          </label>
          <label className="ae-toggle">
            <input type="checkbox" checked={a.mono} onChange={(e) => setFx({ mono: e.target.checked }, "mono")} />
            <span>
              <b>{tr("audio.mono")}</b>
              <small>{tr("audio.monoHint")}</small>
            </span>
          </label>
        </Section>

        <Section title={tr("audio.section.dynamics")}>
          <label className="ae-toggle">
            <input type="checkbox" checked={a.compress} onChange={(e) => setFx({ compress: e.target.checked }, "comp")} />
            <span>
              <b>{tr("audio.compress")}</b>
              <small>{tr("audio.compressHint")}</small>
            </span>
          </label>
          <Slider label={tr("audio.echo")} value={a.echo} min={0} max={1} step={0.01} defaultValue={0} onChange={(v) => setFx({ echo: v }, "echo")} format={(v) => `${Math.round(v * 100)}%`} />
          <Slider label={tr("audio.reverb")} value={a.reverb ?? 0} min={0} max={1} step={0.01} defaultValue={0} onChange={(v) => setFx({ reverb: v }, "reverb")} format={(v) => `${Math.round(v * 100)}%`} />
        </Section>

        <Section title={tr("audio.section.clean")}>
          <label className="ae-toggle">
            <input type="checkbox" checked={!!clip.denoise} onChange={(e) => up((c) => void (c.denoise = e.target.checked), "dn")} />
            <span>
              <b>{tr("inspector.denoise")}</b>
              <small>{tr("inspector.denoiseHint")}</small>
            </span>
          </label>
          <label className="ae-toggle">
            <input type="checkbox" checked={a.gate} onChange={(e) => setFx({ gate: e.target.checked }, "gate")} />
            <span>
              <b>{tr("audio.gate")}</b>
              <small>{tr("audio.gateHint")}</small>
            </span>
          </label>
          <label className="ae-toggle">
            <input type="checkbox" checked={a.normalize} onChange={(e) => setFx({ normalize: e.target.checked }, "norm")} />
            <span>
              <b>{tr("audio.normalize")}</b>
              <small>{tr("audio.normalizeHint")}</small>
            </span>
          </label>
        </Section>
      </div>

      <footer>
        <button
          type="button"
          className="btn"
          onClick={() =>
            st.updateClip(clip.id, (c) => {
              c.audio = null;
              c.denoise = false;
              c.volume = 1;
              c.fadeIn = 0;
              c.fadeOut = 0;
              c.volumeRanges = [];
            })
          }
        >
          <Icon name="reset" size={14} />
          {tr("inspector.reset")}
        </button>
        {canReattach && (
          <button
            type="button"
            className="btn"
            title={tr("audio.reattachHint")}
            onClick={() => {
              if (st.reattachAudio(clip.id)) st.toast("success", tr("audio.reattached"));
            }}
          >
            <Icon name="join" size={14} />
            {tr("audio.reattach")}
          </button>
        )}
        <button type="button" className="btn primary" onClick={close}>
          {tr("common.close")}
        </button>
      </footer>
    </div>
  );
}

const RANGE_ACTIONS = [
  { id: "up", gain: 2 },
  { id: "upMore", gain: 3 },
  { id: "down", gain: 0.5 },
  { id: "downMore", gain: 0.2 },
  { id: "mute", gain: 0 },
];

/** Source time → timeline time of the clip. */
const toTl = (c: Clip, src: number) => c.start + localAt(c, src);

/**
 * Waveform of the clip's span with its fades, volume ranges and the playhead.
 * Click to seek; drag to select a stretch (reported in source seconds).
 */
function WaveView({ clip, sel, onSel }: { clip: Clip; sel: [number, number] | null; onSel: (s: [number, number] | null) => void }) {
  const peaks = useEditor((s) => (clip.mediaId ? s.waveforms[clip.mediaId] : undefined));
  const playhead = useEditor((s) => s.playhead);
  const ref = useRef<HTMLCanvasElement>(null);
  const W = 400;
  const H = 86;

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = W * dpr;
    c.height = H * dpr;
    const g = c.getContext("2d")!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, W, H);
    const css = getComputedStyle(c);
    const col = css.getPropertyValue("--data").trim() || "#5fd8ec";
    if (peaks?.length) {
      const pps = 50;
      const vol = Math.min(2, clip.volume);
      for (let x = 0; x < W; x++) {
        const tl = (x / W) * clip.duration; // timeline seconds into the clip
        const t0 = srcAt(clip, tl);
        const t1 = srcAt(clip, ((x + 1) / W) * clip.duration);
        let p = 0;
        for (let i = Math.floor(t0 * pps); i <= Math.floor(t1 * pps) && i < peaks.length; i++) p = Math.max(p, peaks[i] ?? 0);
        // Show the fades in the drawing too.
        let f = rangeGainAt(clip.volumeRanges, (t0 + t1) / 2);
        if (clip.fadeIn > 0 && tl < clip.fadeIn) f *= tl / clip.fadeIn;
        if (clip.fadeOut > 0 && clip.duration - tl < clip.fadeOut) f *= ((clip.duration - tl) / clip.fadeOut) ** 2;
        const h = Math.max(1, Math.min(1, p * vol * f) * (H - 8));
        g.fillStyle = p * vol * f > 1 ? "#ff6b5f" : col;
        g.globalAlpha = 0.85;
        g.fillRect(x, (H - h) / 2, 1, h);
      }
    } else {
      g.fillStyle = "rgba(255,255,255,0.25)";
      g.fillRect(0, H / 2, W, 1);
    }
    // Volume ranges: tinted bands (warm = louder, cool = quieter).
    for (const r of clip.volumeRanges ?? []) {
      const x0 = (localAt(clip, r.start) / clip.duration) * W;
      const x1 = (localAt(clip, r.end) / clip.duration) * W;
      g.globalAlpha = 0.18;
      g.fillStyle = r.gain >= 1 ? "#ffb02e" : "#6aa8ff";
      g.fillRect(x0, 0, x1 - x0, H);
    }
    g.globalAlpha = 1;
  }, [peaks, clip.inPoint, clip.duration, clip.speed, clip.ramp, clip.volume, clip.fadeIn, clip.fadeOut, clip.volumeRanges]);

  const inside = playhead >= clip.start && playhead <= clipEnd(clip);
  return (
    <div
      className="ae-wave"
      onPointerDown={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const frac = (x: number) => Math.min(1, Math.max(0, (x - r.left) / r.width));
        const src = (f: number) => srcAt(clip, f * clip.duration);
        const x0 = e.clientX;
        let dragged = false;
        const move = (ev: PointerEvent) => {
          if (!dragged && Math.abs(ev.clientX - x0) < 4) return;
          dragged = true;
          const a = frac(x0);
          const b = frac(ev.clientX);
          onSel([src(Math.min(a, b)), src(Math.max(a, b))]);
        };
        const upH = (ev: PointerEvent) => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", upH);
          if (!dragged) {
            onSel(null);
            useEditor.getState().setPlayhead(clip.start + frac(ev.clientX) * clip.duration);
          }
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", upH);
      }}
    >
      <canvas ref={ref} style={{ width: "100%", height: H }} />
      {sel && (
        <span
          className="ae-sel"
          style={{
            left: `${(localAt(clip, sel[0]) / clip.duration) * 100}%`,
            width: `${((localAt(clip, sel[1]) - localAt(clip, sel[0])) / clip.duration) * 100}%`,
          }}
        />
      )}
      {inside && <span className="ae-head" style={{ left: `${((playhead - clip.start) / clip.duration) * 100}%` }} />}
    </div>
  );
}

import { localAt, srcSpan } from "../engine/speed";
import { api, fileUrl, type SeparateEngine, type SeparateResult } from "./api";
import { useEditor, newTrack, overlaps } from "../store/editor";
import { importPaths } from "./actions";
import { clipFramePath } from "./frames";
import { contain } from "../engine/render";
import {
  clipEnd,
  projectDuration,
  DEFAULT_AUDIO_FX,
  DEFAULT_FILTERS,
  DEFAULT_TRANSFORM,
  type Clip,
  type Filters,
  type MediaItem,
  type Project,
  type VolumeRange,
} from "../types/project";
import { uid } from "./util";

const st = () => useEditor.getState();

function mediaOf(p: Project, c: Clip): MediaItem | undefined {
  return p.media.find((m) => m.id === c.mediaId);
}

/** Selected media clips (optionally only ones with sound / pictures). */
export function selectedMediaClips(opts: { audio?: boolean; video?: boolean } = {}): Clip[] {
  const s = st();
  const out: Clip[] = [];
  for (const tr of s.project.tracks) {
    for (const c of tr.clips) {
      if (!s.selected.includes(c.id) || c.kind !== "media") continue;
      const m = mediaOf(s.project, c);
      if (!m) continue;
      if (opts.audio && !m.hasAudio) continue;
      if (opts.video && m.kind !== "video") continue;
      out.push(c);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Silence removal
// ---------------------------------------------------------------------------

export interface SilenceOptions {
  /** Quieter than this (dB) counts as silence. */
  noiseDb: number;
  /** Shortest pause that is removed (s). */
  minSilence: number;
  /** Breathing room kept on each side of a pause (s). */
  padding: number;
}

/** Timeline ranges of silence inside the given clips. */
export async function findSilences(clips: Clip[], o: SilenceOptions): Promise<[number, number][]> {
  const p = st().project;
  const out: [number, number][] = [];
  for (const c of clips) {
    const m = mediaOf(p, c);
    if (!m) continue;
    const spans = await api.detectSilence(m.path, c.inPoint, srcSpan(c), o.noiseDb, o.minSilence);
    for (const [a, b] of spans) {
      const s = c.start + localAt(c, c.inPoint + a) + o.padding;
      const e = Math.min(clipEnd(c), c.start + localAt(c, c.inPoint + b)) - o.padding;
      if (e - s > 0.05) out.push([s, e]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scene detection
// ---------------------------------------------------------------------------

export async function splitScenes(clips: Clip[], threshold: number, minScene: number): Promise<number> {
  const p = st().project;
  let n = 0;
  for (const c of clips) {
    const m = mediaOf(p, c);
    if (!m || m.kind !== "video") continue;
    const cuts = await api.detectScenes(m.path, c.inPoint, srcSpan(c), threshold);
    // Timeline times, keeping scenes at least `minScene` long.
    const times: number[] = [];
    let last = c.start;
    for (const x of cuts) {
      const tl = c.start + localAt(c, c.inPoint + x);
      if (tl - last >= minScene && clipEnd(c) - tl >= minScene) {
        times.push(tl);
        last = tl;
      }
    }
    n += st().splitClipAt(c.id, times);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Beats
// ---------------------------------------------------------------------------

export const BEAT_COLOR = "#ff4fa3";

export async function markBeats(c: Clip): Promise<{ bpm: number; count: number }> {
  const m = mediaOf(st().project, c);
  if (!m) return { bpm: 0, count: 0 };
  const r = await api.detectBeats(m.path, c.inPoint, srcSpan(c));
  const times = r.beats.map((b) => c.start + localAt(c, c.inPoint + b)).filter((x) => x < clipEnd(c));
  st().addMarkers(times, BEAT_COLOR, "♪");
  return { bpm: r.bpm, count: times.length };
}

/** Splits the selected clips at the beat markers inside them. */
export function splitAtBeats(clips: Clip[]): number {
  const beats = st().project.markers.filter((m) => m.color === BEAT_COLOR).map((m) => m.time);
  let n = 0;
  for (const c of clips) n += st().splitClipAt(c.id, beats);
  return n;
}

// ---------------------------------------------------------------------------
// Clean boost of quiet sound
// ---------------------------------------------------------------------------

/** Loudness the automatic boost aims for (typical for online video). */
export const TARGET_LUFS = -14;

/**
 * Measures the clip's sound and sets the clean boost (gain + limiter) that brings
 * it to TARGET_LUFS. Returns the boost in dB, or null when the clip is silent.
 */
export async function autoBoost(c: Clip): Promise<number | null> {
  const m = mediaOf(st().project, c);
  if (!m) return null;
  const r = await api.measureLoudness(m.path, c.inPoint, srcSpan(c));
  if (r.lufs <= -69) return null;
  // The clip volume already changes the level; boost only what is missing.
  const volDb = c.volume > 0 ? 20 * Math.log10(c.volume) : 0;
  const boost = Math.round(Math.min(24, Math.max(0, TARGET_LUFS - r.lufs - volDb)) * 2) / 2;
  st().updateClip(c.id, (x) => void (x.audio = { ...DEFAULT_AUDIO_FX, ...x.audio, boost }));
  return boost;
}

/** Adds a louder/quieter range (source seconds), replacing the overlapped parts of older ones. */
export function addVolumeRange(clipId: string, start: number, end: number, gain: number) {
  st().updateClip(clipId, (c) => {
    const out: VolumeRange[] = [];
    for (const r of c.volumeRanges ?? []) {
      if (r.end <= start || r.start >= end) out.push(r);
      else {
        if (r.start < start - 0.02) out.push({ ...r, end: start });
        if (r.end > end + 0.02) out.push({ ...r, start: end });
      }
    }
    out.push({ start, end, gain });
    out.sort((a, b) => a.start - b.start);
    c.volumeRanges = out;
  });
}

// ---------------------------------------------------------------------------
// Vocal / music separation
// ---------------------------------------------------------------------------

export type SeparateKeep = "music" | "vocals" | "both";

/** Models folder chosen in the subtitles tab (shared with speech-to-text). */
export function modelsDirPref(): string | null {
  try {
    return localStorage.getItem("kurgu.modelsDir");
  } catch {
    return null;
  }
}

/**
 * Splits the sound of the given clips into vocals and background music and
 * places the kept part(s) on audio tracks, in sync, muting the originals.
 * `onProgress` gets 0..1 over all clips. Returns the engine used.
 */
export async function separateClips(
  clips: Clip[],
  keep: SeparateKeep,
  engine: SeparateEngine,
  labels: { music: string; vocals: string },
  onProgress: (p: number) => void,
): Promise<{ engine: SeparateResult["engine"]; device: SeparateResult["device"] } | null> {
  const p = st().project;
  // Each source file is separated once, even when several clips use it.
  const sources = [...new Set(clips.map((c) => c.mediaId!))].map((id) => p.media.find((m) => m.id === id)).filter((m): m is MediaItem => !!m);
  const stems = new Map<string, { music: MediaItem; vocals: MediaItem }>();
  let engineUsed: SeparateResult["engine"] | null = null;
  let device: SeparateResult["device"] = null;
  for (const [i, m] of sources.entries()) {
    const job = uid("sep");
    const off = await api.onSeparateProgress((e) => e.job === job && onProgress((i + e.progress) / sources.length));
    try {
      const r = await api.separateAudio(job, m.path, engine, modelsDirPref());
      engineUsed = r.engine;
      device = r.device ?? device;
      const [music, vocals] = await importPaths([r.music, r.vocals]);
      if (!music || !vocals) throw new Error("import failed");
      stems.set(m.id, { music: { ...music, name: `${labels.music} · ${m.name}` }, vocals: { ...vocals, name: `${labels.vocals} · ${m.name}` } });
    } finally {
      off();
    }
  }
  const used = engineUsed ? { engine: engineUsed, device } : null;
  if (!stems.size) return used;

  const parts: ("music" | "vocals")[] = keep === "both" ? ["vocals", "music"] : [keep];
  const added: string[] = [];
  st().commit((d) => {
    for (const { music, vocals } of stems.values()) {
      for (const item of [music, vocals]) {
        const mi = d.media.find((x) => x.id === item.id);
        if (mi) mi.name = item.name;
      }
    }
    for (const part of parts) {
      const name = labels[part];
      for (const c0 of clips) {
        const tr = d.tracks.find((t) => t.clips.some((c) => c.id === c0.id));
        const c = tr?.clips.find((x) => x.id === c0.id);
        const st2 = c && stems.get(c.mediaId!);
        if (!c || !st2) continue;
        const a: Clip = {
          ...structuredClone(c),
          id: uid("c"),
          mediaId: st2[part].id,
          name: `${name} · ${c.name ?? st2[part].name}`,
          volume: c.volume > 0 ? c.volume : 1,
          transitionIn: null,
          effect: null,
          filters: { ...DEFAULT_FILTERS },
          transform: { ...DEFAULT_TRANSFORM },
          crop: null,
          mask: null,
          bgFill: null,
          animOut: null,
        };
        let at = d.tracks.find((x) => x.kind === "audio" && !x.locked && x.name === name && !overlaps(x, a.start, a.duration));
        if (!at) {
          at = newTrack("audio", name);
          d.tracks.push(at);
        }
        at.clips.push(a);
        c.volume = 0;
        added.push(a.id);
      }
    }
  });
  if (added.length) st().select(added);
  return used;
}

// ---------------------------------------------------------------------------
// Sync two clips by their sound (cross-correlation of the waveform envelopes)
// ---------------------------------------------------------------------------

const PPS = 50; // waveform peaks per second

/** Onset-like envelope: positive change of the peaks, mean removed. */
function envelope(peaks: number[], step: number): Float32Array {
  const n = Math.floor(peaks.length / step);
  const e = new Float32Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let j = 0; j < step; j++) v = Math.max(v, peaks[i * step + j] ?? 0);
    e[i] = Math.max(0, v - prev) + v * 0.25;
    prev = v;
  }
  const mean = e.reduce((s, x) => s + x, 0) / Math.max(1, n);
  for (let i = 0; i < n; i++) e[i] -= mean;
  return e;
}

/** Best lag d (in samples) with b[i] ≈ a[i + d], searched within [lo, hi]. */
function bestLag(a: Float32Array, b: Float32Array, lo: number, hi: number): number {
  let best = 0;
  let bestScore = -Infinity;
  for (let d = lo; d <= hi; d++) {
    let s = 0;
    let cnt = 0;
    for (let i = Math.max(0, -d); i < b.length && i + d < a.length; i++) {
      s += a[i + d] * b[i];
      cnt++;
    }
    if (cnt < 20) continue;
    const score = s / Math.sqrt(cnt);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/**
 * Moves the second selected clip so its sound lines up with the first.
 * Returns the shift in seconds, or null when it cannot sync.
 */
export function syncByAudio(): number | null {
  const s = st();
  const all = s.project.tracks.flatMap((t) => t.clips.map((c) => ({ t, c })));
  const sel = s.selected.map((id) => all.find((x) => x.c.id === id)).filter((x): x is NonNullable<typeof x> => !!x && x.c.kind === "media");
  if (sel.length < 2 || sel[0].t.id === sel[1].t.id) return null;
  const [A, B] = [sel[0].c, sel[1].c];
  const pa = s.waveforms[A.mediaId!];
  const pb = s.waveforms[B.mediaId!];
  if (!pa?.length || !pb?.length) return null;
  // Coarse search at 10 per second over the whole media, then refine at 50/s.
  const coarse = 5;
  const ea = envelope(pa, coarse);
  const eb = envelope(pb, coarse);
  const d0 = bestLag(ea, eb, -eb.length + 20, ea.length - 20) * coarse;
  const fa = envelope(pa, 1);
  const fb = envelope(pb, 1);
  const d = bestLag(fa, fb, d0 - coarse * 2, d0 + coarse * 2);
  const lag = d / PPS; // media B time t ≈ media A time t + lag
  const newStart = A.start - A.inPoint / A.speed + lag + B.inPoint;
  const shift = newStart - B.start;
  s.moveClip(B.id, Math.max(0, newStart), sel[1].t.id);
  return shift;
}

// ---------------------------------------------------------------------------
// Automatic colour correction (from the clip's frame at the playhead)
// ---------------------------------------------------------------------------

export type AutoColor = "contrast" | "saturation" | "whiteBalance" | "magic";

async function frameStats(path: string) {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = fileUrl(path);
  await img.decode();
  const c = document.createElement("canvas");
  const sc = 160 / Math.max(img.naturalWidth, img.naturalHeight);
  c.width = Math.max(8, Math.round(img.naturalWidth * sc));
  c.height = Math.max(8, Math.round(img.naturalHeight * sc));
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const lum: number[] = [];
  let r = 0;
  let gg = 0;
  let b = 0;
  let sat = 0;
  const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i] / 255;
    const G = d[i + 1] / 255;
    const B = d[i + 2] / 255;
    r += R;
    gg += G;
    b += B;
    const mx = Math.max(R, G, B);
    const mn = Math.min(R, G, B);
    sat += mx === 0 ? 0 : (mx - mn) / mx;
    lum.push(0.2126 * R + 0.7152 * G + 0.0722 * B);
  }
  lum.sort((x, y) => x - y);
  const pct = (q: number) => lum[Math.min(lum.length - 1, Math.floor(q * lum.length))];
  return { r: r / n, g: gg / n, b: b / n, sat: sat / n, lo: pct(0.02), hi: pct(0.98), mean: lum.reduce((s, x) => s + x, 0) / n };
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Computes and applies an automatic correction to the given clip. */
export async function autoColor(clipId: string, mode: AutoColor): Promise<boolean> {
  const s = st();
  const clip = s.project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
  if (!clip) return false;
  const path = clipFramePath(s, clip);
  if (!path) return false;
  const k = await frameStats(path);
  const patch: Partial<Filters> = {};
  if (mode === "contrast" || mode === "magic") {
    // Stretch the 2–98 % luminance range and centre the mean.
    patch.contrast = r3(clamp(0.85 / Math.max(0.05, k.hi - k.lo), 0.85, 1.6));
    patch.brightness = r3(clamp(0.5 / Math.max(0.05, k.mean), 0.85, 1.3));
  }
  if (mode === "saturation" || mode === "magic") patch.saturation = r3(clamp(0.38 / Math.max(0.05, k.sat), 0.9, 1.6));
  if (mode === "whiteBalance" || mode === "magic") {
    // Grey-world: equalise the channel averages.
    const avg = (k.r + k.g + k.b) / 3;
    patch.rGain = r3(clamp(avg / Math.max(0.02, k.r), 0.8, 1.25));
    patch.gGain = r3(clamp(avg / Math.max(0.02, k.g), 0.8, 1.25));
    patch.bGain = r3(clamp(avg / Math.max(0.02, k.b), 0.8, 1.25));
  }
  s.updateClip(clip.id, (c) => void (c.filters = { ...c.filters, ...patch }));
  return true;
}

// ---------------------------------------------------------------------------
// Layouts (picture-in-picture, side by side) and logo
// ---------------------------------------------------------------------------

export const LAYOUTS = ["full", "pip-br", "pip-bl", "pip-tr", "pip-tl", "left", "right", "top", "bottom", "third-l", "third-c", "third-r"] as const;
export type Layout = (typeof LAYOUTS)[number];

/** Box of a layout in project pixels: centre (cx, cy) and size (w, h); `cover` = fill by cropping. */
function layoutBox(l: Layout, W: number, H: number): { cx: number; cy: number; w: number; h: number; cover: boolean } {
  const m = Math.min(W, H) * 0.04;
  const pw = W * 0.3;
  const ph = H * 0.3;
  switch (l) {
    case "full":
      return { cx: 0, cy: 0, w: W, h: H, cover: false };
    case "pip-br":
      return { cx: W / 2 - m - pw / 2, cy: H / 2 - m - ph / 2, w: pw, h: ph, cover: false };
    case "pip-bl":
      return { cx: -W / 2 + m + pw / 2, cy: H / 2 - m - ph / 2, w: pw, h: ph, cover: false };
    case "pip-tr":
      return { cx: W / 2 - m - pw / 2, cy: -H / 2 + m + ph / 2, w: pw, h: ph, cover: false };
    case "pip-tl":
      return { cx: -W / 2 + m + pw / 2, cy: -H / 2 + m + ph / 2, w: pw, h: ph, cover: false };
    case "left":
      return { cx: -W / 4, cy: 0, w: W / 2, h: H, cover: true };
    case "right":
      return { cx: W / 4, cy: 0, w: W / 2, h: H, cover: true };
    case "top":
      return { cx: 0, cy: -H / 4, w: W, h: H / 2, cover: true };
    case "bottom":
      return { cx: 0, cy: H / 4, w: W, h: H / 2, cover: true };
    case "third-l":
      return { cx: -W / 3, cy: 0, w: W / 3, h: H, cover: true };
    case "third-c":
      return { cx: 0, cy: 0, w: W / 3, h: H, cover: true };
    case "third-r":
      return { cx: W / 3, cy: 0, w: W / 3, h: H, cover: true };
  }
}

/** Places a picture clip in a layout: sets crop (to fill), scale and position. */
export function applyLayout(clipId: string, l: Layout) {
  const s = st();
  const { width: W, height: H } = s.project.settings;
  const clip = s.project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
  if (!clip) return;
  const m = clip.kind === "media" ? mediaOf(s.project, clip) : undefined;
  const box = layoutBox(l, W, H);
  s.updateClip(clipId, (c) => {
    let mw = m?.width || W;
    let mh = m?.height || H;
    c.crop = null;
    if (box.cover && m) {
      // Crop the source to the box's aspect so it fills it completely.
      const ba = box.w / box.h;
      const ma = mw / mh;
      if (ma > ba) {
        const keep = ba / ma;
        c.crop = { l: (1 - keep) / 2, r: (1 - keep) / 2, t: 0, b: 0 };
        mw *= keep;
      } else {
        const keep = ma / ba;
        c.crop = { l: 0, r: 0, t: (1 - keep) / 2, b: (1 - keep) / 2 };
        mh *= keep;
      }
    }
    const fit = c.kind === "media" ? contain(mw, mh, W, H) : { w: W, h: H };
    const scale = Math.min(box.w / fit.w, box.h / fit.h);
    c.transform = { ...c.transform, x: Math.round(box.cx), y: Math.round(box.cy), scale: Math.round(scale * 1000) / 1000, rotation: 0, sx: undefined, sy: undefined };
  });
}

/** Puts an image on top of everything, small, in the top-right corner, for the whole video. */
export function addLogo(mediaId: string) {
  const s = st();
  const m = s.project.media.find((x) => x.id === mediaId);
  if (!m) return;
  const { width: W, height: H } = s.project.settings;
  const dur = Math.max(5, projectDuration(s.project));
  const fit = contain(m.width || 1, m.height || 1, W, H);
  // Longest side of the logo = 16% of the frame's short side.
  const lw = Math.min(W, H) * 0.16;
  const scale = lw / Math.max(fit.w, fit.h);
  const w = fit.w * scale;
  const h = fit.h * scale;
  const mg = Math.min(W, H) * 0.035;
  const id = uid("c");
  s.commit((p) => {
    const tr = newTrack("video", `Logo`);
    tr.clips.push({
      id,
      kind: "media",
      mediaId,
      start: 0,
      duration: dur,
      inPoint: 0,
      speed: 1,
      volume: 0,
      fadeIn: 0,
      fadeOut: 0,
      transform: { ...DEFAULT_TRANSFORM, x: Math.round(W / 2 - mg - w / 2), y: Math.round(-H / 2 + mg + h / 2), scale: Math.round(scale * 1000) / 1000, opacity: 0.85 },
      filters: { ...DEFAULT_FILTERS },
      name: m.name,
      transitionIn: null,
      effect: null,
    });
    // Above every other picture track.
    const i = p.tracks.findIndex((x) => x.kind === "video" || x.kind === "effect");
    p.tracks.splice(i >= 0 ? i : p.tracks.length, 0, tr);
  });
  s.select([id]);
}

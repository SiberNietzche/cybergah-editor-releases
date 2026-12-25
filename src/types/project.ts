// Project model. Must stay in sync with src-tauri/src/project.rs —
// the serialized form of `Project` is the `.kurgu` file format.

export type MediaKind = "video" | "audio" | "image";
export type TrackKind = "video" | "audio" | "text" | "effect";
/** "effect" = adjustment layer: its effect / filters apply to the picture below it. */
export type ClipKind = "media" | "text" | "color" | "effect";

export interface ProjectSettings {
  width: number;
  height: number;
  fps: number;
  background: string;
}

export interface MediaItem {
  id: string;
  name: string;
  path: string;
  kind: MediaKind;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  hasVideo: boolean;
  size: number;
}

export interface Transform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  /** Stretch to the sides / up and down, on top of `scale` (missing = 1). Not keyframed. */
  sx?: number;
  sy?: number;
}

export interface Filters {
  brightness: number;
  contrast: number;
  saturation: number;
  blur: number;
  hue: number;
  grayscale: number;
  sepia: number;
  /** Per-channel gains (white balance), 1 = neutral. */
  rGain?: number;
  gGain?: number;
  bGain?: number;
  /** Tone: lift / pull the shadows and highlights, -1..1 (0 = off). */
  shadows?: number;
  highlights?: number;
  /** Split toning: tint hue (degrees) and amount 0..1 for shadows and highlights. */
  shadowHue?: number;
  shadowTint?: number;
  highlightHue?: number;
  highlightTint?: number;
  /** Keying: 0 off, 1 green screen, 2 blue screen, 3 remove black, 4 remove white. */
  keyMode?: number;
  /** Keying strength 0..1. */
  keyStrength?: number;
}

/** Crop, as fractions of the source picture. */
export interface Crop {
  l: number;
  t: number;
  r: number;
  b: number;
}

export type MaskMode = "blur" | "pixel" | "black" | "highlight";

/** Region conceal / highlight; x/y centre and w/h size as fractions of the layer. */
export interface Mask {
  mode: MaskMode;
  shape: "rect" | "ellipse";
  x: number;
  y: number;
  w: number;
  h: number;
  amount: number;
  /** Seconds into the clip where the mask starts / stops (null = clip start / end). */
  start?: number | null;
  end?: number | null;
}

/** True when the mask is active at clip-local time `local` (seconds). */
export function maskActive(m: Mask, local: number): boolean {
  return local >= (m.start ?? 0) - 1e-6 && (m.end == null || local < m.end);
}

/** Exit animations. The first six are the original ones (export.rs `Out`); the rest run through engine/motion.ts. */
export const OUT_ANIMS = [
  "fade", "zoom", "slide-left", "slide-right", "slide-up", "slide-down",
  "shrink", "grow", "pop-out", "rise-out", "drop-out", "spin-out", "rotate-out", "whirl-out",
  "flip-x-out", "flip-y-out", "swing-out", "roll-out", "tilt-out", "jelly-out", "shake-out", "blink-out",
] as const;
export type OutAnim = (typeof OUT_ANIMS)[number];

/** Entry animations of a layer (engine/motion.ts). */
export const IN_ANIMS = [
  "fade", "zoom-in", "zoom-out", "slide-left", "slide-right", "slide-up", "slide-down",
  "pop", "bounce", "rise", "drop", "spin", "rotate", "whirl", "flip-x", "flip-y",
  "swing", "roll", "tilt", "jelly", "shake", "impact", "blink",
] as const;
export type InAnim = (typeof IN_ANIMS)[number];

/** Looping ("combo") animations over the whole layer (engine/motion.ts). */
export const LOOP_ANIMS = [
  "pendulum", "sway", "spin", "bounce", "pulse", "heartbeat", "shake", "float", "wiggle",
  "jelly", "flip", "orbit", "breathe", "blink", "rock", "disco", "quake", "tilt",
] as const;
export type LoopAnim = (typeof LOOP_ANIMS)[number];

export interface LoopAnimSpec {
  type: LoopAnim;
  /** Speed multiplier (1 = the preset's pace). */
  speed: number;
  /** 0..1 */
  intensity: number;
}

/** Per-letter / per-word text animations (engine/textanim.ts). */
export const TEXT_IN_ANIMS = [
  "typewriter", "letters-fade", "letters-pop", "letters-drop", "letters-rise", "letters-spin", "letters-zoom",
  "letters-blur", "letters-slide", "words-pop", "words-rise", "words-fade", "decode",
] as const;
export type TextInAnim = (typeof TEXT_IN_ANIMS)[number];
export const TEXT_OUT_ANIMS = [
  "typewriter", "letters-fade", "letters-pop", "letters-drop", "letters-rise", "letters-spin", "letters-zoom",
  "letters-blur", "letters-slide", "words-pop", "words-fade", "decode",
] as const;
export type TextOutAnim = (typeof TEXT_OUT_ANIMS)[number];
export const TEXT_LOOP_ANIMS = [
  "marquee-left", "marquee-right", "marquee-up",
  "wave", "bounce", "jitter", "rainbow", "glow-pulse", "flicker", "swing", "karaoke", "word-by-word", "highlight",
] as const;
/** Scrolling text: the whole block crosses the frame at an even pace (textanim.ts `marqueeShift`). */
export const MARQUEE_ANIMS: ReadonlySet<string> = new Set(["marquee-left", "marquee-right", "marquee-up"]);
export type TextLoopAnim = (typeof TEXT_LOOP_ANIMS)[number];

export interface TextAnim {
  in?: { type: TextInAnim; duration: number } | null;
  out?: { type: TextOutAnim; duration: number } | null;
  loop?: { type: TextLoopAnim; speed: number } | null;
  /** Highlight colour (karaoke / highlight). */
  color?: string | null;
}

/** Easing from one keyframe to the next. */
export const KEY_EASES = ["linear", "in", "out", "inOut", "back", "bounce", "elastic", "hold"] as const;
export type KeyEase = (typeof KEY_EASES)[number];

/** Callout drawn by the text renderer (arrow, box, ellipse…). */
export interface Shape {
  kind: ShapeKind;
  /** Size in project pixels. */
  w: number;
  h: number;
  color: string;
  /** Line width in project pixels. */
  stroke: number;
}

export const SHAPE_KINDS = ["arrow", "arrow2", "curve", "rect", "round", "ellipse", "highlight", "check", "cross", "underline", "bracket", "star"] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];

export interface TextStyle {
  content: string;
  fontFamily: string;
  fontSize: number;
  color: string;
  bold: boolean;
  italic: boolean;
  align: "left" | "center" | "right";
  strokeColor: string;
  strokeWidth: number;
  background: string | null;
  shadow: boolean;
  /** Second colour: vertical gradient from `color` to `color2`. */
  color2?: string | null;
  /** Coloured glow around the letters. */
  glow?: string | null;
  /** Extra letter spacing in project pixels. */
  letterSpacing?: number;
  /** Callout shape drawn at the layer position (text, if any, on top). */
  shape?: Shape | null;
}

export const TRANSITION_TYPES = [
  "fade",
  "dip",
  "slide-left",
  "slide-right",
  "slide-up",
  "slide-down",
  "wipe-left",
  "wipe-right",
  "zoom",
  "circle",
  "wipe-up",
  "wipe-down",
  "diamond",
  "blinds",
  "clock",
  "zoom-out",
  "flash",
  "push-left",
  "push-right",
  "push-up",
  "push-down",
  "whip-left",
  "whip-right",
  "zoom-through",
  "doors",
  "barn",
  "blinds-h",
  "checker",
  "box",
  "blur-dissolve",
  // Shape reveals (a mask expression shared with the export: engine/masks.ts).
  "heart",
  "star",
  "spiral",
  "wave",
  "zigzag",
  "dissolve",
  "mosaic",
  "diagonal",
  "cross",
  "ripple",
  "slices",
  "split",
  // Motion transitions (the incoming clip moves: engine/motion.ts).
  "spin",
  "spin-zoom",
  "shake",
  "pull",
  "bounce",
  "flip",
  "glitch",
  "swing",
] as const;
export type TransitionType = (typeof TRANSITION_TYPES)[number];

/** Entry transition of a clip. When the previous clip on the same track touches
 *  this one, that clip keeps rendering underneath for `duration` (its "tail"). */
export interface Transition {
  type: TransitionType;
  duration: number;
  /** Export only: shape-reveal mask expression (engine/masks.ts). Never saved. */
  expr?: string;
}

export const EFFECT_TYPES = [
  "zoom-in",
  "zoom-out",
  "pan-left",
  "pan-right",
  "pulse",
  "shake",
  "wobble",
  "flash",
  "vignette",
  "letterbox",
  "frame",
  "mirror",
  "invert",
  "pixelate",
  "rgb-split",
  "glow",
  "grain",
  "strobe",
  "blur",
  "vhs",
  "old-film",
  "flicker",
  "posterize",
  "sharpen",
  "duotone",
  "impact",
  "split4",
  "symmetry",
] as const;
export type EffectType = (typeof EFFECT_TYPES)[number];

/** Video effect. `intensity` is 0..1; previews and the export share the maths. */
export interface Effect {
  type: EffectType;
  intensity: number;
}

export interface Clip {
  id: string;
  kind: ClipKind;
  mediaId?: string | null;
  start: number;
  duration: number;
  inPoint: number;
  speed: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  transform: Transform;
  filters: Filters;
  text?: TextStyle | null;
  color?: string | null;
  name?: string | null;
  transitionIn?: Transition | null;
  effect?: Effect | null;
  /** Audio noise reduction, applied on export. */
  denoise?: boolean;
  /** Sound editing. */
  audio?: AudioFx | null;
  crop?: Crop | null;
  /** Behind the clip: "blur" = a blurred copy of it fills the frame, "color" = `bgColor`. */
  bgFill?: "blur" | "color" | null;
  /** Colour of the "color" background fill. */
  bgColor?: string | null;
  /** How a photo / video fills the frame (default "contain"). Mirrors `fit` in project.rs. */
  fit?: FitMode | null;
  /**
   * Render-only fields of engine/transitions.ts `centerTransitions` (never saved):
   * the picture starts `vLead` s before the clip (the first half of its centred
   * entry transition), holding its first frame for `vHold` s when the source has
   * nothing earlier; `vTrim` s were cut off its end for the next clip's
   * transition; `vIn` is the original in point. The sound keeps the timeline cut.
   */
  vLead?: number;
  vTrim?: number;
  vHold?: number;
  vIn?: number;
  mask?: Mask | null;
  /** Exit animation (mirror of `transitionIn`). */
  animOut?: { type: OutAnim; duration: number } | null;
  /** Entry animation (engine/motion.ts). */
  animIn?: { type: InAnim; duration: number } | null;
  /** Looping animation over the whole clip (engine/motion.ts). */
  animLoop?: LoopAnimSpec | null;
  /** Per-letter / per-word text animation (text clips; engine/textanim.ts). */
  textAnim?: TextAnim | null;
  /** Louder / quieter stretches (source seconds), on top of `volume`. Mirrors project.rs. */
  volumeRanges?: VolumeRange[];
  /** Repeat the source when the clip is longer than it (animated stickers). Mirrors project.rs. */
  loop?: boolean;
  /** Position keyframes (clip-local seconds). Mirrors `pos_keys` in project.rs. */
  posKeys?: PosKey[];
  /** Speed ramp over the source (see engine/speed.ts). Mirrors project.rs. */
  ramp?: SpeedRamp | null;
  /** Zoom move (push in / pull out). Mirrors project.rs. */
  zoom?: ZoomMove | null;
  /** Colour label shown on the timeline (one of CLIP_LABELS). */
  label?: string | null;
}

/**
 * Speed over the clip's footage (source seconds): `startSpeed` until `inFrom`,
 * eased to the clip's `speed` by `inTo`, eased out to `endSpeed` between
 * `outFrom` and `outTo`.
 */
export interface SpeedRamp {
  inFrom: number;
  inTo: number;
  outFrom: number;
  outTo: number;
  startSpeed: number;
  endSpeed: number;
}

export const ZOOM_MODES = ["in", "out", "inOut"] as const;
export type ZoomMode = (typeof ZOOM_MODES)[number];

/**
 * A zoom over the clip (idea from Editroom's ZoomMove, MIT): between the
 * normal framing and `scale`× toward the point (`fx`, `fy`; -0.5..0.5 of the
 * layer from its centre). "in" eases in over the first `inLen` seconds and
 * holds, "out" holds and eases back over the last `outLen`, "inOut" does both.
 */
export interface ZoomMove {
  mode: ZoomMode;
  scale: number;
  inLen: number;
  outLen: number;
  fx: number;
  fy: number;
  /** Ease at both ends of each move (else an even pace). */
  smooth: boolean;
}

/** How far into the zoom (0 = normal framing, 1 = `scale`) at clip-local `local`. */
export function zoomAmount(z: ZoomMove, local: number, duration: number): number {
  const ramp = (u: number, a: number, b: number) => {
    if (b - a < 1e-6) return u >= a ? 1 : 0;
    const k = Math.min(1, Math.max(0, (u - a) / (b - a)));
    return z.smooth ? k * k * (3 - 2 * k) : k;
  };
  const { i, o } = zoomLens(z, duration);
  switch (z.mode) {
    case "in":
      return ramp(local, 0, i);
    case "out":
      return 1 - ramp(local, duration - o, duration);
    case "inOut":
      return local < duration - o ? ramp(local, 0, i) : 1 - ramp(local, duration - o, duration);
  }
}

/** Move lengths that fit the clip (in + out never longer than the clip). */
export function zoomLens(z: ZoomMove, duration: number): { i: number; o: number } {
  let i = z.mode === "out" ? 0 : Math.max(0, z.inLen);
  let o = z.mode === "in" ? 0 : Math.max(0, z.outLen);
  if (i + o > duration && i + o > 0) {
    const k = duration / (i + o);
    i *= k;
    o *= k;
  }
  return { i, o };
}

/** Scale factor of the zoom move at clip-local `local` (1 without one). */
export function zoomFactor(c: Clip, local: number): number {
  const z = c.zoom;
  if (!z) return 1;
  return 1 + (Math.max(0.1, z.scale) - 1) * zoomAmount(z, local, c.duration);
}

/**
 * How a photo / video is sized to the frame: "contain" fits it whole (bars
 * around a different shape), "cover" fills the frame (cropping the overflow),
 * "stretch" fills it exactly (distorted), "stretchX" / "stretchY" stretch only
 * the width / height to the frame's.
 */
export const FIT_MODES = ["contain", "cover", "stretch", "stretchX", "stretchY"] as const;
export type FitMode = (typeof FIT_MODES)[number];

/** Size (project px) of a `w`×`h` picture in a `cw`×`ch` frame. Mirrors `fit_size` in export.rs. */
export function fitSize(mode: FitMode | null | undefined, w: number, h: number, cw: number, ch: number): { w: number; h: number } {
  if (!w || !h) return { w: cw, h: ch };
  const r = Math.min(cw / w, ch / h);
  switch (mode) {
    case "cover": {
      const k = Math.max(cw / w, ch / h);
      return { w: w * k, h: h * k };
    }
    case "stretch":
      return { w: cw, h: ch };
    case "stretchX":
      return { w: cw, h: h * r };
    case "stretchY":
      return { w: w * r, h: ch };
    default:
      return { w: w * r, h: h * r };
  }
}

/** Timeline colour labels. */
export const CLIP_LABELS = ["#e5484d", "#f76b15", "#ffc53d", "#46a758", "#00a2c7", "#3e63dd", "#8e4ec6", "#d6409f"] as const;

/** Layer position (project pixels, like `transform.x/y`) at clip-local time `t`. */
export interface PosKey {
  t: number;
  x: number;
  y: number;
  /** Scale, rotation (degrees) and opacity at this key; missing = the clip's transform. */
  s?: number;
  r?: number;
  o?: number;
  /** Easing towards the next key (default linear). */
  e?: KeyEase;
}

/** Everything a keyframe animates, at one moment. */
export interface KeyState {
  x: number;
  y: number;
  s: number;
  r: number;
  o: number;
}

/** Keyframes closer than this (seconds) are the same key. */
export const KEY_SNAP = 1 / 60;

/** Shaping of 0..1 progress for each keyframe ease. Mirrors `keyEaseExpr` in engine/motion.ts. */
export function keyEase(e: KeyEase | undefined, p: number): number {
  const u = Math.min(1, Math.max(0, p));
  switch (e) {
    case "in":
      return u * u * u;
    case "out":
      return 1 - (1 - u) ** 3;
    case "inOut":
      return u * u * (3 - 2 * u);
    case "back":
      return 1 + 2.70158 * (u - 1) ** 3 + 1.70158 * (u - 1) ** 2;
    case "bounce":
      return bounceOut(u);
    case "elastic":
      return u <= 0 ? 0 : 2 ** (-10 * u) * Math.sin(((u * 10 - 0.75) * 2 * Math.PI) / 3) + 1;
    case "hold":
      return u >= 1 ? 1 : 0;
    default:
      return u;
  }
}

export function bounceOut(u: number): number {
  const n = 7.5625;
  const d = 2.75;
  if (u < 1 / d) return n * u * u;
  if (u < 2 / d) return n * (u - 1.5 / d) ** 2 + 0.75;
  if (u < 2.5 / d) return n * (u - 2.25 / d) ** 2 + 0.9375;
  return n * (u - 2.625 / d) ** 2 + 0.984375;
}

/** A key's full state (missing values come from the clip's transform). */
export function keyState(clip: Clip, k: PosKey): KeyState {
  return { x: k.x, y: k.y, s: k.s ?? clip.transform.scale, r: k.r ?? clip.transform.rotation, o: k.o ?? clip.transform.opacity };
}

/** True when any key animates more than the position. */
export function keysAnimateMore(clip: Clip): boolean {
  return !!clip.posKeys?.some((k) => k.s !== undefined || k.r !== undefined || k.o !== undefined);
}

/** Keyframed state of `clip` at clip-local `local` (the transform without keys). Eased between keys. */
export function clipKeyed(clip: Clip, local: number): KeyState {
  const tr = clip.transform;
  const k = clip.posKeys;
  if (!k || k.length === 0) return { x: tr.x, y: tr.y, s: tr.scale, r: tr.rotation, o: tr.opacity };
  const s = [...k].sort((a, b) => a.t - b.t);
  if (local <= s[0].t) return keyState(clip, s[0]);
  for (let i = 0; i < s.length - 1; i++) {
    const a = s[i];
    const b = s[i + 1];
    if (local < b.t) {
      const p = keyEase(a.e, b.t - a.t < 1e-6 ? 1 : (local - a.t) / (b.t - a.t));
      const A = keyState(clip, a);
      const B = keyState(clip, b);
      return { x: A.x + (B.x - A.x) * p, y: A.y + (B.y - A.y) * p, s: A.s + (B.s - A.s) * p, r: A.r + (B.r - A.r) * p, o: A.o + (B.o - A.o) * p };
    }
  }
  return keyState(clip, s[s.length - 1]);
}

/** Position of `clip` at clip-local time `local`: keyframes win over `transform`. */
export function clipPos(clip: Clip, local: number): { x: number; y: number } {
  const k = clipKeyed(clip, local);
  return { x: k.x, y: k.y };
}

/**
 * Sets the position of `clip` (a draft) at clip-local time `local`. With keyframes
 * this adds or moves the key there; without them it changes `transform`.
 */
export function setClipPos(clip: Clip, local: number, x: number, y: number) {
  setClipKeyed(clip, local, { x, y });
}

/**
 * Sets keyframed values of `clip` (a draft) at clip-local `local`. Without keys
 * this changes `transform`; with keys it edits (or adds) the key there.
 */
export function setClipKeyed(clip: Clip, local: number, patch: Partial<KeyState>) {
  const tr = clip.transform;
  if (!clip.posKeys || clip.posKeys.length === 0) {
    if (patch.x !== undefined) tr.x = patch.x;
    if (patch.y !== undefined) tr.y = patch.y;
    if (patch.s !== undefined) tr.scale = patch.s;
    if (patch.r !== undefined) tr.rotation = patch.r;
    if (patch.o !== undefined) tr.opacity = patch.o;
    return;
  }
  const t = Math.min(clip.duration, Math.max(0, local));
  let hit = clip.posKeys.find((k) => Math.abs(k.t - t) < KEY_SNAP);
  if (!hit) {
    const now = clipKeyed(clip, t);
    hit = { t, x: now.x, y: now.y };
    if (keysAnimateMore(clip)) Object.assign(hit, { s: now.s, r: now.r, o: now.o });
    clip.posKeys.push(hit);
    clip.posKeys.sort((a, b) => a.t - b.t);
  }
  if (patch.x !== undefined) hit.x = patch.x;
  if (patch.y !== undefined) hit.y = patch.y;
  // The first scale / rotation / opacity edit on a key gives every key that value's base.
  for (const f of ["s", "r", "o"] as const) {
    if (patch[f] === undefined) continue;
    for (const k of clip.posKeys) if (k[f] === undefined) k[f] = f === "s" ? tr.scale : f === "r" ? tr.rotation : tr.opacity;
    hit[f] = patch[f];
  }
}

/** A stretch of the source whose level is multiplied by `gain` (0..4). */
export interface VolumeRange {
  start: number;
  end: number;
  gain: number;
}

/** Sound settings. Mirrors `AudioFx` in project.rs / `audio_fx_filters` in export.rs. */
export interface AudioFx {
  /** -1 (left) … 1 (right). */
  pan: number;
  /** dB: bass shelf @100 Hz, mid peak @1 kHz, treble shelf @3 kHz. */
  bass: number;
  mid: number;
  treble: number;
  /** High-pass / low-pass cut-offs in Hz (0 = off). */
  lowCut: number;
  highCut: number;
  compress: boolean;
  /** Echo amount 0..1. */
  echo: number;
  /** Loudness normalisation (applied when exporting). */
  normalize: boolean;
  /** Semitones, -12..12. */
  pitch: number;
  robot: boolean;
  vibrato: number;
  flanger: boolean;
  distortion: number;
  /** Noise gate (applied when exporting). */
  gate: boolean;
  mono: boolean;
  /** Clean boost in dB (0..24) followed by a peak limiter: louder without distortion. */
  boost: number;
  /** Room reverb amount 0..1 (six early reflections; export: aecho with the same taps). */
  reverb?: number;
}

export const DEFAULT_AUDIO_FX: AudioFx = {
  pan: 0,
  bass: 0,
  mid: 0,
  treble: 0,
  lowCut: 0,
  highCut: 0,
  compress: false,
  echo: 0,
  normalize: false,
  pitch: 0,
  robot: false,
  vibrato: 0,
  flanger: false,
  distortion: 0,
  gate: false,
  mono: false,
  boost: 0,
};

export const DEFAULT_MASK: Mask = { mode: "blur", shape: "rect", x: 0.5, y: 0.5, w: 0.3, h: 0.3, amount: 0.6 };

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  clips: Clip[];
  /** Set on text tracks made by speech-to-text: the subtitle language. */
  subtitle?: "tr" | "kmr" | "en" | "auto" | null;
}

export interface Marker {
  id: string;
  time: number;
  label: string;
  color: string;
}

export interface Project {
  version: number;
  id: string;
  name: string;
  settings: ProjectSettings;
  media: MediaItem[];
  tracks: Track[];
  markers: Marker[];
  /** Cover (thumbnail) frame, timeline seconds; embedded in the exported video. */
  cover?: number | null;
  /** A picture file as the cover instead (wins over `cover`). Mirrors `cover_image` in project.rs. */
  coverImage?: string | null;
}

export const DEFAULT_TRANSFORM: Transform = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 };
export const DEFAULT_FILTERS: Filters = {
  brightness: 1,
  contrast: 1,
  saturation: 1,
  blur: 0,
  hue: 0,
  grayscale: 0,
  sepia: 0,
};

export const DEFAULT_TEXT: TextStyle = {
  content: "",
  fontFamily: "Inter, Segoe UI, Arial, sans-serif",
  fontSize: 96,
  color: "#ffffff",
  bold: true,
  italic: false,
  align: "center",
  strokeColor: "#000000",
  strokeWidth: 0,
  background: null,
  shadow: true,
};

export const clipEnd = (c: Clip) => c.start + c.duration;

export function projectDuration(p: Project): number {
  let d = 0;
  for (const t of p.tracks) for (const c of t.clips) d = Math.max(d, clipEnd(c));
  return d;
}

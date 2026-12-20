import type { Clip, Project, TransitionType } from "../types/project";
import { clipEnd } from "../types/project";
import { MASK_EXPR, maskPath } from "./masks";
import { srcAt } from "./speed";

/** Ease-out quadratic. Mirrors `ease()` in src-tauri/src/export.rs. */
export const easeOut = (p: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, p)), 2);

export const DEFAULT_TRANSITION_DURATION = 0.6;

export function transitionDuration(c: Clip): number {
  if (!c.transitionIn) return 0;
  return Math.min(Math.max(0.05, c.transitionIn.duration), Math.max(0.05, c.duration));
}

export interface Tail {
  /** Extra seconds the clip keeps rendering under the next clip. */
  tail: number;
  /** Dip-to-black: the tail fades out over its first half. */
  dip: boolean;
  /** Fade/wipe transitions shade the outgoing picture (so the change is visible even when
   *  both sides show the same footage, e.g. two halves of one split clip). */
  shade: boolean;
  /** The incoming clip's transition (the tail's own motion depends on it). */
  type: TransitionType;
}

/** Blur of the whip transition, as a fraction of min(frame w, h). Mirrors WHIP_BLUR in export.rs. */
export const WHIP_BLUR = 0.02;

const SLIDE_DIR: Partial<Record<TransitionType, [number, number]>> = {
  "slide-left": [1, 0], "slide-right": [-1, 0], "slide-up": [0, 1], "slide-down": [0, -1],
  "push-left": [1, 0], "push-right": [-1, 0], "push-up": [0, 1], "push-down": [0, -1],
  "whip-left": [1, 0], "whip-right": [-1, 0],
};

/** Motion of the outgoing tail at `overshoot` seconds past its clip end (push, whip, zoom-through). */
export function tailMotion(tail: Tail, overshoot: number): { dx: number; dy: number; scale: number; alpha: number; blur: number } {
  const p = easeOut(overshoot / Math.max(0.05, tail.tail));
  const t = tail.type;
  if (t.startsWith("push-") || t.startsWith("whip-")) {
    const [x, y] = SLIDE_DIR[t] ?? [0, 0];
    return { dx: -x * p, dy: -y * p, scale: 1, alpha: 1, blur: t.startsWith("whip-") ? WHIP_BLUR : 0 };
  }
  if (t === "blur-dissolve") return { dx: 0, dy: 0, scale: 1, alpha: 1, blur: WHIP_BLUR };
  if (t === "zoom-through") {
    return { dx: 0, dy: 0, scale: 1 + 0.5 * p, alpha: Math.max(0, 1 - overshoot / Math.max(0.05, tail.tail)), blur: 0 };
  }
  return { dx: 0, dy: 0, scale: 1, alpha: 1, blur: 0 };
}

/** Darkness the outgoing tail reaches at the end of a shaded transition. Mirrors TAIL_SHADE in export.rs. */
export const TAIL_SHADE = 0.4;
/** Fraction of the transition over which the shade ramps in (then it holds). */
export const TAIL_SHADE_RAMP = 0.3;

const SHADED: ReadonlySet<TransitionType> = new Set<TransitionType>([
  "fade", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "circle", "diamond", "blinds", "clock",
  "doors", "barn", "blinds-h", "checker", "box", "blur-dissolve",
  "heart", "star", "spiral", "wave", "zigzag", "dissolve", "mosaic", "diagonal", "cross", "ripple", "slices", "split",
]);

/** Black overlay opacity on a tail at `overshoot` seconds past the clip end. */
export function tailShade(tail: Tail, overshoot: number): number {
  if (!tail.shade || tail.tail <= 0) return 0;
  return TAIL_SHADE * Math.min(1, Math.max(0, overshoot / (tail.tail * TAIL_SHADE_RAMP)));
}

const centered = new WeakMap<Project, Project>();
const derived = new WeakSet<Project>();

/**
 * The project as it is drawn: every entry transition straddles its cut, half
 * before and half after it (CapCut-style). The incoming clip's picture starts
 * half a transition early (from earlier footage, or holding its first frame
 * when the source has none) and the outgoing clip hands over half a transition
 * early, its tail running half a transition past the cut. Only the picture
 * moves: the sound keeps the timeline cut (`vLead` / `vTrim` / `vIn` tell the
 * player and the export where it was). The export receives the derived
 * project (export.rs: `picture_src_at` for the held first frame, `sound_view`
 * for the sound). Cached per project; idempotent.
 * The incoming clip's own fade-in / in-animation / text entrance start when
 * its picture appears (the transition's start), as in CapCut; effects that
 * span the clip span the slightly longer picture.
 */
export function centerTransitions(p: Project): Project {
  if (derived.has(p)) return p;
  const hit = centered.get(p);
  if (hit) return hit;
  let changed = false;
  const tracks = p.tracks.map((tr) => {
    if (tr.kind === "audio") return tr;
    const sorted = [...tr.clips].sort((a, b) => a.start - b.start);
    const copies = new Map<string, Clip>();
    const copy = (c: Clip) => {
      let x = copies.get(c.id);
      if (!x) copies.set(c.id, (x = { ...c }));
      return x;
    };
    for (let i = 0; i < sorted.length - 1; i++) {
      const a0 = sorted[i];
      const b0 = sorted[i + 1];
      if (!b0.transitionIn || Math.abs(b0.start - clipEnd(a0)) >= 1e-3) continue;
      // Half the transition, but never more than half of the outgoing clip.
      const L = Math.min(transitionDuration(b0) / 2, a0.duration / 2);
      if (L < 1 / 240) continue;
      const media = b0.kind === "media" ? p.media.find((m) => m.id === b0.mediaId) : undefined;
      let inPoint = b0.inPoint;
      let hold = 0;
      if (media && media.kind !== "image") {
        if (b0.loop && media.duration > 0.1) {
          const len = media.duration;
          inPoint = (((b0.inPoint - L * b0.speed) % len) + len) % len;
        } else {
          const want = srcAt(b0, -L);
          if (want >= 0) inPoint = want;
          else {
            // Not enough footage before the cut: show what there is, after holding the first frame.
            const rate = (b0.inPoint - want) / L;
            inPoint = 0;
            hold = Math.max(0, L - (rate > 0 ? b0.inPoint / rate : 0));
          }
        }
      }
      const a = copy(a0);
      a.duration -= L;
      a.vTrim = (a.vTrim ?? 0) + L;
      const b = copy(b0);
      b.start -= L;
      b.duration += L;
      b.vLead = L;
      b.vIn = b0.inPoint;
      b.inPoint = inPoint;
      if (hold > 1e-6) b.vHold = hold;
      // Keyframes and a timed mask stay where they were on the timeline.
      if (b0.posKeys?.length) b.posKeys = b0.posKeys.map((k) => ({ ...k, t: k.t + L }));
      if (b0.mask && (b0.mask.start != null || b0.mask.end != null)) {
        b.mask = { ...b0.mask, start: (b0.mask.start ?? 0) + L, end: b0.mask.end != null ? b0.mask.end + L : null };
      }
      changed = true;
    }
    return copies.size ? { ...tr, clips: tr.clips.map((c) => copies.get(c.id) ?? c) } : tr;
  });
  const out = changed ? { ...p, tracks } : p;
  derived.add(out);
  centered.set(p, out);
  return out;
}

/** The sound's own timing of a clip drawn by `centerTransitions` (the timeline's). */
export function soundClip(c: Clip): Clip {
  if (!c.vLead && !c.vTrim) return c;
  const lead = c.vLead ?? 0;
  return { ...c, start: c.start + lead, duration: c.duration - lead + (c.vTrim ?? 0), inPoint: c.vIn ?? c.inPoint, vLead: 0, vTrim: 0, vHold: 0 };
}

/** For every clip followed (back-to-back) by a clip with an entry transition, how long it keeps drawing. */
export function computeTails(project: Project): Map<string, Tail> {
  const out = new Map<string, Tail>();
  for (const track of project.tracks) {
    const sorted = [...track.clips].sort((a, b) => a.start - b.start);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (b.transitionIn && Math.abs(b.start - clipEnd(a)) < 1e-3) {
        out.set(a.id, { tail: transitionDuration(b), dip: b.transitionIn.type === "dip", shade: SHADED.has(b.transitionIn.type), type: b.transitionIn.type });
      }
    }
  }
  return out;
}

/** State of a clip's entry transition at timeline time `t`. */
export interface TransitionState {
  alpha: number; // multiplier
  dx: number; // fraction of canvas width
  dy: number; // fraction of canvas height
  scale: number; // multiplier
  clip: null | { kind: RevealKind; p: number } | { kind: "expr"; type: TransitionType; p: number };
  /** White wash amount 0..1 (flash transition). */
  white: number;
  /** Extra blur (fraction of min(frame w, h)) — whip transition. */
  blur: number;
}

type RevealKind = "wipe-left" | "wipe-right" | "circle" | "wipe-up" | "wipe-down" | "diamond" | "blinds" | "clock" | "doors" | "barn" | "blinds-h" | "checker" | "box";

const IDENTITY: TransitionState = { alpha: 1, dx: 0, dy: 0, scale: 1, clip: null, white: 0, blur: 0 };

export function transitionState(c: Clip, t: number): TransitionState {
  if (!c.transitionIn) return IDENTITY;
  const d = transitionDuration(c);
  const local = t - c.start;
  if (local >= d || local < 0) return IDENTITY;
  const raw = local / d;
  const e = easeOut(raw);
  const type: TransitionType = c.transitionIn.type;
  switch (type) {
    case "fade":
      return { ...IDENTITY, alpha: raw };
    case "dip":
      return { ...IDENTITY, alpha: Math.max(0, (raw - 0.5) * 2) };
    case "slide-left":
    case "slide-right":
    case "slide-up":
    case "slide-down":
    case "push-left":
    case "push-right":
    case "push-up":
    case "push-down":
    case "whip-left":
    case "whip-right": {
      const [x, y] = SLIDE_DIR[type] ?? [0, 0];
      return { ...IDENTITY, dx: x * (1 - e), dy: y * (1 - e), blur: type.startsWith("whip-") ? WHIP_BLUR : 0 };
    }
    case "zoom":
      return { ...IDENTITY, scale: 0.6 + 0.4 * e, alpha: Math.min(1, raw / 0.6) };
    case "zoom-out":
    case "zoom-through":
      return { ...IDENTITY, scale: 1.4 - 0.4 * e, alpha: Math.min(1, raw / 0.6) };
    case "flash":
      return { ...IDENTITY, alpha: Math.min(1, raw / 0.25), white: 1 - raw };
    case "blur-dissolve":
      return { ...IDENTITY, alpha: raw, blur: WHIP_BLUR };
    case "doors":
    case "barn":
    case "blinds-h":
    case "checker":
    case "box":
    case "wipe-left":
    case "wipe-right":
    case "circle":
    case "wipe-up":
    case "wipe-down":
    case "diamond":
    case "blinds":
    case "clock":
      return { ...IDENTITY, clip: { kind: type, p: e } };
  }
  // Shape reveals (masks.ts); motion transitions move the clip in motion.ts.
  if (MASK_EXPR[type]) return { ...IDENTITY, clip: { kind: "expr", type, p: e } };
  return IDENTITY;
}

/** Exit animation at timeline time `t` (ease-in). Mirrors `Out` in export.rs. */
export function exitState(c: Clip, t: number): { alpha: number; dx: number; dy: number; scale: number } {
  const a = c.animOut;
  if (!a) return { alpha: 1, dx: 0, dy: 0, scale: 1 };
  const d = Math.min(Math.max(0.05, a.duration), Math.max(0.05, c.duration));
  const p = Math.min(1, Math.max(0, (t - c.start - (c.duration - d)) / d)) ** 2;
  switch (a.type) {
    case "fade":
      return { alpha: 1 - p, dx: 0, dy: 0, scale: 1 };
    case "zoom":
      return { alpha: 1 - p, dx: 0, dy: 0, scale: 1 - 0.4 * p };
    case "slide-left":
      return { alpha: 1, dx: -p, dy: 0, scale: 1 };
    case "slide-right":
      return { alpha: 1, dx: p, dy: 0, scale: 1 };
    case "slide-up":
      return { alpha: 1, dx: 0, dy: -p, scale: 1 };
    case "slide-down":
      return { alpha: 1, dx: 0, dy: p, scale: 1 };
  }
  // The other exits are layer motion (motion.ts).
  return { alpha: 1, dx: 0, dy: 0, scale: 1 };
}

/** Opacity of a clip's tail (time past its end) — 1 normally, fading for dip. */
export function tailAlpha(tail: Tail, overshoot: number): number {
  if (!tail.dip) return 1;
  return Math.max(0, 1 - overshoot / (tail.tail / 2));
}

/** Applies a wipe/circle reveal as a clip path over the layer box (x, y, w, h) —
 *  the same box FFmpeg's `geq` mask sees, so preview and export match. */
export function applyRevealClip(ctx: CanvasRenderingContext2D, st: TransitionState, x: number, y: number, w: number, h: number) {
  if (!st.clip) return;
  if (st.clip.kind === "expr") {
    const unit = maskPath(st.clip.type, st.clip.p, w, h);
    if (!unit) return;
    const path = new Path2D();
    path.addPath(unit, new DOMMatrix([w, 0, 0, h, x, y]));
    ctx.clip(path);
    return;
  }
  ctx.beginPath();
  const { kind, p } = st.clip;
  const cx = x + w / 2;
  const cy = y + h / 2;
  switch (kind) {
    case "wipe-left":
      ctx.rect(x, y, w * p, h);
      break;
    case "wipe-right":
      ctx.rect(x + w * (1 - p), y, w * p, h);
      break;
    case "wipe-up":
      ctx.rect(x, y + h * (1 - p), w, h * p);
      break;
    case "wipe-down":
      ctx.rect(x, y, w, h * p);
      break;
    case "circle":
      ctx.arc(cx, cy, (Math.hypot(w, h) / 2) * p, 0, Math.PI * 2);
      break;
    case "diamond":
      // |dx|/w + |dy|/h < p
      ctx.moveTo(cx, cy - h * p);
      ctx.lineTo(cx + w * p, cy);
      ctx.lineTo(cx, cy + h * p);
      ctx.lineTo(cx - w * p, cy);
      ctx.closePath();
      break;
    case "blinds":
      for (let i = 0; i < 8; i++) ctx.rect(x + (w / 8) * i, y, (w / 8) * p, h);
      break;
    case "clock":
      // Clockwise from 12 o'clock, like atan2(X-W/2, H/2-Y) in the export.
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, Math.hypot(w, h), -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p);
      ctx.closePath();
      break;
    case "doors":
      // |X - W/2| < W/2 · p : opens from the middle sideways.
      ctx.rect(cx - (w / 2) * p, y, w * p, h);
      break;
    case "barn":
      ctx.rect(x, cy - (h / 2) * p, w, h * p);
      break;
    case "blinds-h":
      for (let i = 0; i < 8; i++) ctx.rect(x, y + (h / 8) * i, w, (h / 8) * p);
      break;
    case "box":
      ctx.rect(cx - (w / 2) * p, cy - (h / 2) * p, w * p, h * p);
      break;
    case "checker": {
      // 8×6 cells; even cells fill in the first half, odd ones in the second.
      const cwid = w / 8;
      const chei = h / 6;
      for (let j = 0; j < 6; j++)
        for (let i = 0; i < 8; i++) {
          const q = (i + j) % 2 === 0 ? Math.min(1, 2 * p) : Math.max(0, 2 * p - 1);
          if (q > 0) ctx.rect(x + cwid * i, y + chei * j, cwid * q, chei);
        }
      break;
    }
  }
  ctx.clip();
}

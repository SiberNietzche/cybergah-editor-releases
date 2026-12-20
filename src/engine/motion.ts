/**
 * Layer motion: entry / exit / looping animations, motion transitions and
 * eased keyframes (position, scale, rotation, opacity).
 *
 * Every animation is written once, as FFmpeg expressions of the clip-local
 * time `L` (seconds). The export puts these strings into the filter graph
 * (export.rs: overlay x/y, rotate, scale eval=frame, geq alpha); the preview
 * evaluates the same strings with engine/expr.ts. The project only stores the
 * structured choice ({ type, duration } …); expressions are derived from it.
 */
import type { Clip, InAnim, KeyEase, LoopAnim, OutAnim, Project, TransitionType } from "../types/project";
import { keyState } from "../types/project";
import { compile, num } from "./expr";

/** Channels of a layer's motion. Offsets in project pixels, rotation in degrees. */
export interface MotionState {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
  rot: number;
  alpha: number;
}

export const NO_MOTION: MotionState = { dx: 0, dy: 0, sx: 1, sy: 1, rot: 0, alpha: 1 };

/** Expression terms per channel: dx/dy/rot add up, sx/sy/alpha multiply. */
export interface MotionTerms {
  dx: string[];
  dy: string[];
  sx: string[];
  sy: string[];
  rot: string[];
  alpha: string[];
  /** Clip-local windows where `alpha` may differ from 1 (the export only runs its per-pixel pass there). */
  alphaSpans: [number, number][];
}

/** What the export receives (mirrors `Motion` in project.rs). Empty string = channel unused. */
export interface MotionExport {
  dx: string;
  dy: string;
  sx: string;
  sy: string;
  rot: string;
  alpha: string;
  alphaSpans: [number, number][];
  /** Position keyframes are part of dx/dy (the export then skips its own). */
  keys: boolean;
}

// ---------------------------------------------------------------------------
// Easing (expression builders; `u` is a 0..1 expression)
// ---------------------------------------------------------------------------

const eOut = (u: string) => `(1-pow(1-${u},3))`;
const eIn = (u: string) => `pow(${u},3)`;
const eInOut = (u: string) => `(${u}*${u}*(3-2*${u}))`;
const eBack = (u: string) => `(1+2.70158*pow(${u}-1,3)+1.70158*pow(${u}-1,2))`;
const eBounce = (u: string) =>
  `if(lt(${u},0.363636),7.5625*${u}*${u},if(lt(${u},0.727273),7.5625*pow(${u}-0.545455,2)+0.75,if(lt(${u},0.909091),7.5625*pow(${u}-0.818182,2)+0.9375,7.5625*pow(${u}-0.954545,2)+0.984375)))`;
const eElastic = (u: string) => `if(lte(${u},0),0,pow(2,-10*${u})*sin((${u}*10-0.75)*2*PI/3)+1)`;

/** Keyframe ease as an expression. Mirrors `keyEase` in types/project.ts. */
export function keyEaseExpr(e: KeyEase | undefined, u: string): string {
  switch (e) {
    case "in":
      return eIn(u);
    case "out":
      return eOut(u);
    case "inOut":
      return eInOut(u);
    case "back":
      return eBack(u);
    case "bounce":
      return eBounce(u);
    case "elastic":
      return eElastic(u);
    case "hold":
      return `gte(${u},1)`;
    default:
      return u;
  }
}

const clamp01 = (x: string) => `clip(${x},0,1)`;

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

type Ch = Partial<Record<"dx" | "dy" | "sx" | "sy" | "s" | "rot" | "alpha", string>>;
interface Ctx {
  W: number;
  H: number;
}

/** Entry animation channels; `u` = progress 0..1 through the animation. */
function inChannels(type: InAnim | MotionTransition, u: string, { W, H }: Ctx): Ch {
  const e = eOut(u);
  const r = `(1-${e})`; // remaining distance
  const w = num(W);
  const h = num(H);
  switch (type) {
    case "fade":
      return { alpha: u };
    case "zoom-in":
      return { s: `(0.5+0.5*${e})`, alpha: clamp01(`${u}*2`) };
    case "zoom-out":
      return { s: `(1.6-0.6*${e})`, alpha: clamp01(`${u}*2`) };
    case "slide-left":
      return { dx: `${w}*${r}` };
    case "slide-right":
      return { dx: `-${w}*${r}` };
    case "slide-up":
      return { dy: `${h}*${r}` };
    case "slide-down":
      return { dy: `-${h}*${r}` };
    case "pop":
      return { s: `max(${eBack(u)},0.01)`, alpha: clamp01(`${u}*3`) };
    case "bounce":
      return { s: `max(${eElastic(u)},0.01)`, alpha: clamp01(`${u}*4`) };
    case "rise":
      return { dy: `${num(H * 0.18)}*${r}`, alpha: u };
    case "drop":
      return { dy: `-${num(H * 0.7)}*(1-${eBounce(u)})`, alpha: clamp01(`${u}*4`) };
    case "spin":
      return { rot: `-360*${r}`, s: `(0.1+0.9*${e})` };
    case "rotate":
      return { rot: `-90*${r}`, s: `(0.6+0.4*${e})`, alpha: u };
    case "whirl":
      return { rot: `540*${r}`, s: `(0.05+0.95*${e})`, alpha: clamp01(`${u}*2`) };
    case "flip-x":
      return { sx: `max(sin(${e}*PI/2),0.01)`, alpha: clamp01(`${u}*3`) };
    case "flip-y":
      return { sy: `max(sin(${e}*PI/2),0.01)`, alpha: clamp01(`${u}*3`) };
    case "swing":
      return { rot: `35*pow(1-${u},2)*cos(${u}*3.5*PI)`, alpha: clamp01(`${u}*3`) };
    case "roll":
      return { dx: `-${num(W * 0.6)}*${r}`, rot: `-360*${r}`, alpha: clamp01(`${u}*2`) };
    case "tilt":
      return { dx: `-${num(W * 0.25)}*${r}`, dy: `${num(H * 0.25)}*${r}`, rot: `-25*${r}`, alpha: u };
    case "jelly":
      return {
        sx: `(1+0.4*pow(1-${u},2)*cos(3*PI*${u}))`,
        sy: `max(1-0.4*pow(1-${u},2)*cos(3*PI*${u}),0.01)`,
        alpha: clamp01(`${u}*4`),
      };
    case "shake":
      return { dx: `${num(W * 0.05)}*(1-${u})*sin(L*70)`, dy: `${num(H * 0.03)}*(1-${u})*sin(L*53+1)`, alpha: clamp01(`${u}*4`) };
    case "impact":
      return { s: `(1+1.2*pow(1-${u},4))`, dx: `${num(W * 0.015)}*(1-${u})*sin(L*80)`, alpha: clamp01(`${u}*3`) };
    case "blink":
      return { alpha: `if(lt(${u},1),gte(mod(${u}*4,1),0.5),1)` };
    // Motion transitions (the incoming clip of a cut).
    case "spin-zoom":
      return { rot: `180*${r}`, s: `(2-${e})`, alpha: clamp01(`${u}*2`) };
    case "pull":
      return { s: `(3-2*${e})`, alpha: clamp01(`${u}*2`) };
    case "flip":
      return { sx: `max(sin(${e}*PI/2),0.01)`, alpha: clamp01(`${u}*3`) };
    case "glitch":
      return {
        dx: `${num(W * 0.04)}*(1-${u})*sgn(sin(L*97))`,
        dy: `${num(H * 0.01)}*(1-${u})*sgn(sin(L*61))`,
        alpha: `if(lt(${u},1),gte(mod(floor(L*24)*0.618,1),0.4*(1-${u})),1)`,
      };
  }
  return {};
}

/** Exit animation channels; `q` = progress 0..1 through the exit. */
function outChannels(type: OutAnim, q: string, { W, H }: Ctx): Ch {
  const e = eIn(q);
  const left = `(1-${q})`;
  switch (type) {
    case "shrink":
      return { s: `(1-0.99*${e})` };
    case "grow":
      return { s: `(1+0.8*${e})`, alpha: left };
    case "pop-out":
      return { s: `max((1-${e})*(1+0.3*sin(${q}*PI)),0.01)`, alpha: clamp01(`${left}*3`) };
    case "rise-out":
      return { dy: `-${num(H * 0.2)}*${e}`, alpha: left };
    case "drop-out":
      return { dy: `${num(H * 1.1)}*${e}`, rot: `20*${e}` };
    case "spin-out":
      return { rot: `360*${e}`, s: `(1-0.9*${e})` };
    case "rotate-out":
      return { rot: `90*${e}`, s: `(1-0.4*${e})`, alpha: left };
    case "whirl-out":
      return { rot: `-540*${e}`, s: `(1-0.95*${e})`, alpha: clamp01(`${left}*2`) };
    case "flip-x-out":
      return { sx: `max(cos(${e}*PI/2),0.01)` };
    case "flip-y-out":
      return { sy: `max(cos(${e}*PI/2),0.01)` };
    case "swing-out":
      return { rot: `35*pow(${q},2)*cos(${left}*3.5*PI)`, alpha: clamp01(`${left}*3`) };
    case "roll-out":
      return { dx: `${num(W * 0.6)}*${e}`, rot: `360*${e}`, alpha: clamp01(`${left}*2`) };
    case "tilt-out":
      return { dx: `${num(W * 0.25)}*${e}`, dy: `-${num(H * 0.25)}*${e}`, rot: `25*${e}`, alpha: left };
    case "jelly-out":
      return {
        sx: `(1+0.4*pow(${q},2)*cos(3*PI*${left}))`,
        sy: `max(1-0.4*pow(${q},2)*cos(3*PI*${left}),0.01)`,
        alpha: clamp01(`${left}*4`),
      };
    case "shake-out":
      return { dx: `${num(W * 0.05)}*${q}*sin(L*70)`, dy: `${num(H * 0.03)}*${q}*sin(L*53+1)`, alpha: clamp01(`${left}*4`) };
    case "blink-out":
      return { alpha: `if(gt(${q},0),lt(mod(${q}*4,1),0.5),1)` };
  }
  // The six original exits (fade / zoom / slide-*) are drawn by transitions.ts + export.rs `Out`.
  return {};
}

/** Base period (seconds) of each loop. */
export const LOOP_PERIOD: Record<LoopAnim, number> = {
  pendulum: 1.6, sway: 2.4, spin: 3, bounce: 0.8, pulse: 1, heartbeat: 1.1, shake: 1, float: 3, wiggle: 0.5,
  jelly: 0.9, flip: 2, orbit: 2.5, breathe: 2, blink: 1, rock: 2.2, disco: 1.2, quake: 1, tilt: 2.6,
};

/** Loop channels; `i` = intensity 0..1, `sp` = speed multiplier. */
function loopChannels(type: LoopAnim, i: number, sp: number, { W, H }: Ctx): Ch {
  const T = num(LOOP_PERIOD[type] / Math.max(0.05, sp));
  const ph = `(2*PI*L/${T})`;
  const I = (k: number) => num(k * i);
  switch (type) {
    case "pendulum":
      return { rot: `${I(15)}*sin(${ph})` };
    case "sway":
      return { dx: `${num(W * 0.03 * i)}*sin(${ph})`, rot: `${I(3)}*sin(${ph})` };
    case "spin":
      return { rot: `360*L/${T}` };
    case "bounce":
      return { dy: `-${num(H * 0.08 * i)}*abs(sin(PI*L/${T}))` };
    case "pulse":
      return { s: `(1+${I(0.1)}*(0.5-0.5*cos(${ph})))` };
    case "heartbeat": {
      const m = `mod(L,${T})`;
      return { s: `(1+${I(0.12)}*(exp(-pow(${m}/0.07,2))+0.7*exp(-pow((${m}-0.28)/0.07,2))))` };
    }
    case "shake":
      return {
        dx: `${num(W * 0.012 * i)}*sin(L*${num(47 * sp)})`,
        dy: `${num(H * 0.012 * i)}*sin(L*${num(37 * sp)}+1.3)`,
        rot: `${I(1.5)}*sin(L*${num(29 * sp)})`,
      };
    case "float":
      return { dy: `${num(H * 0.03 * i)}*sin(${ph})`, rot: `${I(2)}*sin(${ph}/2)` };
    case "wiggle":
      return { rot: `${I(8)}*sin(${ph})` };
    case "jelly":
      return { sx: `(1+${I(0.1)}*sin(${ph}))`, sy: `(1-${I(0.1)}*sin(${ph}))` };
    case "flip":
      return { sx: `max(abs(cos(PI*L/${T})),0.02)` };
    case "orbit":
      return { dx: `${num(W * 0.05 * i)}*(cos(${ph})-1)`, dy: `${num(H * 0.05 * i)}*sin(${ph})` };
    case "breathe":
      return { alpha: `(1-${I(0.6)}*(0.5-0.5*cos(${ph})))` };
    case "blink":
      return { alpha: `if(lt(mod(L,${T}),${num((LOOP_PERIOD.blink / Math.max(0.05, sp)) * 0.15)}),${num(1 - i)},1)` };
    case "rock":
      return { s: `(1+${I(0.12)}*(0.5-0.5*cos(${ph})))`, rot: `${I(2.5)}*sin(${ph})` };
    case "disco":
      return { rot: `${I(10)}*sin(${ph})`, s: `(1+${I(0.06)}*sin(2*${ph}))` };
    case "quake":
      return {
        dx: `${num(W * 0.03 * i)}*sin(L*${num(61 * sp)})*sin(L*7)`,
        dy: `${num(H * 0.03 * i)}*sin(L*${num(53 * sp)}+2)`,
        rot: `${I(3)}*sin(L*${num(31 * sp)})`,
      };
    case "tilt":
      return { rot: `${I(6)}*sin(${ph})`, dy: `${num(H * 0.015 * i)}*cos(${ph})` };
  }
}

/** Transitions whose incoming clip moves (handled here, not by a mask). */
export const MOTION_TRANSITIONS = ["spin", "spin-zoom", "shake", "pull", "bounce", "flip", "glitch", "swing"] as const;
export type MotionTransition = (typeof MOTION_TRANSITIONS)[number];
export const isMotionTransition = (t: TransitionType): t is MotionTransition => (MOTION_TRANSITIONS as readonly string[]).includes(t);

/** Motion transition → entry channels (some reuse an entry animation). */
function transitionChannels(type: MotionTransition, u: string, ctx: Ctx): Ch {
  switch (type) {
    case "spin":
      return { ...inChannels("spin", u, ctx), alpha: clamp01(`${u}*2`) };
    case "shake":
      return inChannels("shake", u, ctx);
    case "bounce":
      return { dy: `${num(ctx.H * 0.9)}*(1-${eBounce(u)})` };
    case "swing":
      return { ...inChannels("swing", u, ctx), dy: `-${num(ctx.H * 0.2)}*(1-${eOut(u)})` };
    default:
      return inChannels(type, u, ctx);
  }
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function emptyTerms(): MotionTerms {
  return { dx: [], dy: [], sx: [], sy: [], rot: [], alpha: [], alphaSpans: [] };
}

function addCh(t: MotionTerms, ch: Ch, span: [number, number]) {
  if (ch.dx) t.dx.push(ch.dx);
  if (ch.dy) t.dy.push(ch.dy);
  if (ch.s) {
    t.sx.push(ch.s);
    t.sy.push(ch.s);
  }
  if (ch.sx) t.sx.push(ch.sx);
  if (ch.sy) t.sy.push(ch.sy);
  if (ch.rot) t.rot.push(ch.rot);
  if (ch.alpha) {
    t.alpha.push(ch.alpha);
    t.alphaSpans.push(span);
  }
}

/** Piecewise eased keyframe value: v0 + Σ (v[i+1] − v[i]) · ease(clamp((L − t[i]) / dt)). */
function keyedExpr(keys: { t: number; v: number; e?: KeyEase }[], minus: number, div: number, neutral: number): string {
  let e = num(keys[0].v);
  let changes = false;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    const dv = b.v - a.v;
    if (Math.abs(dv) < 1e-6) continue;
    changes = true;
    const dt = b.t - a.t;
    const u = dt < 1e-6 ? `gte(L,${num(a.t)})` : `clip((L-${num(a.t)})/${num(dt)},0,1)`;
    e += `+${num(dv)}*${dt < 1e-6 ? u : keyEaseExpr(a.e, u)}`;
  }
  // A constant that equals the neutral value (offset 0 / factor 1) needs no term.
  if (!changes && Math.abs((keys[0].v - minus) / div - neutral) < 1e-6) return "";
  const base = minus !== 0 ? `(${e})-${num(minus)}` : `(${e})`;
  return div !== 1 ? `(${base})/${num(div)}` : base;
}

/** All motion terms of a clip (W×H = project size). Cached per clip object. */
export function motionTerms(clip: Clip, W: number, H: number): MotionTerms {
  const key = `${W}x${H}`;
  const hit = termCache.get(clip);
  if (hit && hit.key === key) return hit.terms;
  const terms = buildTerms(clip, W, H);
  termCache.set(clip, { key, terms });
  return terms;
}
const termCache = new WeakMap<Clip, { key: string; terms: MotionTerms }>();

function buildTerms(clip: Clip, W: number, H: number): MotionTerms {
  const t = emptyTerms();
  if (clip.kind === "effect") return t;
  const ctx = { W, H };
  const D = Math.max(0.05, clip.duration);
  if (clip.animIn) {
    const d = Math.min(Math.max(0.05, clip.animIn.duration), D);
    addCh(t, inChannels(clip.animIn.type, `clip(L/${num(d)},0,1)`, ctx), [0, d]);
  }
  if (clip.animOut) {
    const d = Math.min(Math.max(0.05, clip.animOut.duration), D);
    addCh(t, outChannels(clip.animOut.type, `clip((L-${num(D - d)})/${num(d)},0,1)`, ctx), [D - d, D]);
  }
  if (clip.animLoop) {
    const i = Math.min(1, Math.max(0, clip.animLoop.intensity));
    addCh(t, loopChannels(clip.animLoop.type, i, clip.animLoop.speed || 1, ctx), [0, D]);
  }
  const tr = clip.transitionIn;
  if (tr && isMotionTransition(tr.type)) {
    const d = Math.min(Math.max(0.05, tr.duration), D);
    addCh(t, transitionChannels(tr.type, `clip(L/${num(d)},0,1)`, ctx), [0, d]);
  }
  const keys = [...(clip.posKeys ?? [])].sort((a, b) => a.t - b.t);
  if (keys.length) {
    const base = clip.transform;
    const states = keys.map((k) => ({ ...keyState(clip, k), t: k.t, e: k.e }));
    const ch = (get: (s: (typeof states)[number]) => number) => states.map((s) => ({ t: s.t, v: get(s), e: s.e }));
    const dx = keyedExpr(ch((s) => s.x), base.x, 1, 0);
    const dy = keyedExpr(ch((s) => s.y), base.y, 1, 0);
    if (dx) t.dx.push(dx);
    if (dy) t.dy.push(dy);
    if (keys.some((k) => k.s !== undefined)) {
      const s = keyedExpr(ch((s) => s.s), 0, Math.max(0.01, base.scale), 1);
      if (s) {
        t.sx.push(`max(${s},0.005)`);
        t.sy.push(`max(${s},0.005)`);
      }
    }
    if (keys.some((k) => k.r !== undefined)) {
      const r = keyedExpr(ch((s) => s.r), base.rotation, 1, 0);
      if (r) t.rot.push(r);
    }
    if (keys.some((k) => k.o !== undefined)) {
      const o = keyedExpr(ch((s) => s.o), 0, Math.max(0.01, base.opacity), 1);
      if (o) {
        t.alpha.push(o);
        t.alphaSpans.push([0, D]);
      }
    }
  }
  return t;
}

const join = (xs: string[], op: string) => (xs.length === 0 ? "" : xs.length === 1 ? xs[0] : xs.map((x) => `(${x})`).join(op));

/**
 * Export form of a term: clip time is read from register 0 (`ld(0)`), which the
 * export sets once per expression with `st(0, <clip time>)`, and frozen at the
 * clip's end (the tail under the next clip's transition holds the last pose, as
 * in the preview). `L` is only the generators' own placeholder.
 */
function holdEnd(e: string, D: number): string {
  return e ? e.replace(/\bL\b/g, `min(ld(0),${num(D - 1e-4)})`) : "";
}

/** True when the clip has any motion. */
export function hasMotion(clip: Clip, W = 1920, H = 1080): boolean {
  const t = motionTerms(clip, W, H);
  return !!(t.dx.length || t.dy.length || t.sx.length || t.sy.length || t.rot.length || t.alpha.length);
}

/** Motion for the export (null = none). */
export function motionExport(clip: Clip, W: number, H: number): MotionExport | null {
  if (!hasMotion(clip, W, H)) return null;
  const t = motionTerms(clip, W, H);
  const D = Math.max(0.05, clip.duration);
  const alpha = holdEnd(join(t.alpha, "*"), D);
  return {
    dx: holdEnd(join(t.dx, "+"), D),
    dy: holdEnd(join(t.dy, "+"), D),
    sx: holdEnd(join(t.sx, "*"), D),
    sy: holdEnd(join(t.sy, "*"), D),
    rot: holdEnd(join(t.rot, "+"), D),
    alpha: alpha ? `clip(${alpha},0,1)` : "",
    alphaSpans: mergeSpans(t.alphaSpans),
    keys: !!clip.posKeys?.length,
  };
}

function mergeSpans(spans: [number, number][]): [number, number][] {
  const s = [...spans].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1e-3) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Motion of `clip` at clip-local `local` (preview). */
export function motionAt(clip: Clip, local: number, W: number, H: number): MotionState {
  const t = motionTerms(clip, W, H);
  if (!t.dx.length && !t.dy.length && !t.sx.length && !t.sy.length && !t.rot.length && !t.alpha.length) return NO_MOTION;
  const L = Math.min(Math.max(0, local), Math.max(0.05, clip.duration) - 1e-4);
  const v = { L };
  const sum = (xs: string[]) => xs.reduce((a, x) => a + compile(x)(v), 0);
  const prod = (xs: string[]) => xs.reduce((a, x) => a * compile(x)(v), 1);
  const ok = (x: number, d: number) => (Number.isFinite(x) ? x : d);
  return {
    dx: ok(sum(t.dx), 0),
    dy: ok(sum(t.dy), 0),
    sx: Math.max(0, ok(prod(t.sx), 1)),
    sy: Math.max(0, ok(prod(t.sy), 1)),
    rot: ok(sum(t.rot), 0),
    alpha: Math.min(1, Math.max(0, ok(prod(t.alpha), 1))),
  };
}

/** Motion of every visual clip, for the export request (clip id → motion). */
export function projectMotion(project: Project): Record<string, MotionExport> {
  const out: Record<string, MotionExport> = {};
  const { width: W, height: H } = project.settings;
  for (const tr of project.tracks) for (const c of tr.clips) {
    const m = motionExport(c, W, H);
    if (m) out[c.id] = m;
  }
  return out;
}

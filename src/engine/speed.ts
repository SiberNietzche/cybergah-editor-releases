import type { Clip, SpeedRamp } from "../types/project";

/**
 * Speed ramps (idea from Editroom's SpeedRamp.swift, MIT). A ramp is laid over
 * the clip's *source*: before `inFrom` the footage plays at `startSpeed`, it
 * eases into the clip's own speed by `inTo`, holds, eases out to `endSpeed`
 * between `outFrom` and `outTo`, then holds that. Being tied to the footage,
 * a trim or a split just shows another part of the same curve.
 *
 * The curve is used in steps of constant speed (RAMP_STEPS per ease), the same
 * steps the export uses (export.rs `ramp_pieces`), so preview and file agree
 * frame for frame. Mirrors `SpeedRamp` in project.rs.
 */
export const RAMP_STEPS = 12;
const MIN_SPEED = 0.1;
const MAX_SPEED = 16;

const clampSpeed = (v: number) => Math.min(MAX_SPEED, Math.max(MIN_SPEED, v || 1));

/** Eased in log speed, so 100% → 400% feels as even as 400% → 100%. */
function blend(a: number, b: number, u: number): number {
  const e = u * u * (3 - 2 * u);
  return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * e);
}

/** A stretch of source [a, b) played at speed v (a / b may be ±Infinity). */
export interface Piece {
  a: number;
  b: number;
  v: number;
}

/** The ramp as constant-speed pieces covering the whole source axis. */
export function rampPieces(r: SpeedRamp, mid: number): Piece[] {
  const m = clampSpeed(mid);
  const s0 = clampSpeed(r.startSpeed);
  const s1 = clampSpeed(r.endSpeed);
  const inFrom = r.inFrom;
  const inTo = Math.max(inFrom, r.inTo);
  const outFrom = Math.max(inTo, r.outFrom);
  const outTo = Math.max(outFrom, r.outTo);
  const out: Piece[] = [{ a: -Infinity, b: inFrom, v: s0 }];
  const ease = (from: number, to: number, va: number, vb: number) => {
    if (to - from < 1e-6) return;
    const step = (to - from) / RAMP_STEPS;
    for (let k = 0; k < RAMP_STEPS; k++) out.push({ a: from + k * step, b: k === RAMP_STEPS - 1 ? to : from + (k + 1) * step, v: blend(va, vb, (k + 0.5) / RAMP_STEPS) });
  };
  ease(inFrom, inTo, s0, m);
  if (outFrom > inTo) out.push({ a: inTo, b: outFrom, v: m });
  ease(outFrom, outTo, m, s1);
  out.push({ a: outTo, b: Infinity, v: s1 });
  return out;
}

function piecesOf(c: Clip): Piece[] {
  return c.ramp ? rampPieces(c.ramp, c.speed) : [{ a: -Infinity, b: Infinity, v: clampSpeed(c.speed) }];
}

/** Timeline seconds needed to play source `s0` → `s1` (s1 >= s0). */
export function spanOf(c: Clip, s0: number, s1: number): number {
  if (!c.ramp) return (s1 - s0) / clampSpeed(c.speed);
  let t = 0;
  for (const p of piecesOf(c)) {
    const a = Math.max(p.a, s0);
    const b = Math.min(p.b, s1);
    if (b > a) t += (b - a) / p.v;
  }
  return t;
}

/** Source seconds reached `local` timeline seconds after the clip's start (no looping). */
export function srcAt(c: Clip, local: number): number {
  if (!c.ramp) return c.inPoint + local * clampSpeed(c.speed);
  if (local <= 0) return c.inPoint + local * speedAtSrc(c, c.inPoint);
  let left = local;
  let s = c.inPoint;
  for (const p of piecesOf(c)) {
    if (p.b <= s) continue;
    const len = p.b - s;
    const time = len / p.v;
    if (time >= left || !Number.isFinite(p.b)) return s + left * p.v;
    left -= time;
    s = p.b;
  }
  return s;
}

/** Timeline seconds (clip-local) at which source time `src` plays. */
export function localAt(c: Clip, src: number): number {
  return src >= c.inPoint ? spanOf(c, c.inPoint, src) : -spanOf(c, src, c.inPoint);
}

/** Playback speed at source time `src`. */
export function speedAtSrc(c: Clip, src: number): number {
  if (!c.ramp) return clampSpeed(c.speed);
  for (const p of piecesOf(c)) if (src >= p.a && src < p.b) return p.v;
  return clampSpeed(c.ramp.endSpeed);
}

/** Speed at clip-local timeline time `local`. */
export const speedAt = (c: Clip, local: number) => speedAtSrc(c, srcAt(c, local));

/** Source seconds the whole clip uses. */
export const srcSpan = (c: Clip) => srcAt(c, c.duration) - c.inPoint;

/** Clip duration that plays `span` source seconds from its in point. */
export const durationForSpan = (c: Clip, span: number) => spanOf(c, c.inPoint, c.inPoint + span);

/** Ready-made ramps (CapCut-style curves), laid over the clip's current footage. */
export const RAMP_PRESETS = ["slowStart", "slowEnd", "bullet", "speedUp", "rushIn", "rushOut", "montage"] as const;
export type RampPreset = (typeof RAMP_PRESETS)[number];

/**
 * Applies a preset to `c` (a draft): sets the ramp and the clip's own speed,
 * and keeps the clip's footage span (the duration follows).
 */
export function applyRampPreset(c: Clip, preset: RampPreset | null) {
  const s0 = c.inPoint;
  const span = Math.max(0.05, srcSpan(c));
  const s1 = s0 + span;
  const at = (f: number) => s0 + span * f;
  if (!preset) {
    c.ramp = null;
  } else {
    const base = { inFrom: s0, inTo: s0, outFrom: s1, outTo: s1, startSpeed: 1, endSpeed: 1 };
    let mid = 1;
    switch (preset) {
      case "slowStart": // slow motion that eases up to normal
        c.ramp = { ...base, inTo: at(0.35), startSpeed: 0.3 };
        break;
      case "slowEnd": // normal, easing down into slow motion
        c.ramp = { ...base, outFrom: at(0.65), endSpeed: 0.3 };
        break;
      case "bullet": // normal → slow motion in the middle → normal
        mid = 0.25;
        c.ramp = { ...base, inFrom: at(0.2), inTo: at(0.4), outFrom: at(0.6), outTo: at(0.8) };
        break;
      case "speedUp": // starts normal, ends fast
        c.ramp = { ...base, outFrom: at(0.3), outTo: at(0.7), endSpeed: 3 };
        break;
      case "rushIn": // fast start, settles to normal
        c.ramp = { ...base, inTo: at(0.4), startSpeed: 4 };
        break;
      case "rushOut": // normal, then rushes out
        c.ramp = { ...base, outFrom: at(0.6), endSpeed: 4 };
        break;
      case "montage": // fast → slow middle → fast
        mid = 0.5;
        c.ramp = { ...base, inFrom: at(0.1), inTo: at(0.35), outFrom: at(0.65), outTo: at(0.9), startSpeed: 3, endSpeed: 3 };
        break;
    }
    c.speed = mid;
  }
  c.duration = durationForSpan(c, span);
}

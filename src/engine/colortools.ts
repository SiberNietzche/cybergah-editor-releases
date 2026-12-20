import type { Filters } from "../types/project";

/**
 * Colour tools: tone (shadows / highlights), split toning and keying.
 * The tone tables are built here and in `tone_tables` in export.rs with the
 * same formula; the preview applies them as an SVG table transfer and the
 * export as `lutrgb` with the same piecewise-linear points, so both match.
 */
export const TONE_POINTS = 17;

const ws = (x: number) => 6.75 * x * (1 - x) * (1 - x); // peaks (1) at x = 1/3
const wh = (x: number) => 6.75 * x * x * (1 - x); // peaks (1) at x = 2/3

/** RGB (each -0.5..0.5) of a fully saturated hue, centred on grey. */
function hueVec(deg: number): [number, number, number] {
  const h = (((deg % 360) + 360) % 360) / 60;
  const c = 1;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return [r - 0.5, g - 0.5, b - 0.5];
}

export function toneActive(f: Filters): boolean {
  return Math.abs(f.shadows ?? 0) > 1e-3 || Math.abs(f.highlights ?? 0) > 1e-3 || (f.shadowTint ?? 0) > 1e-3 || (f.highlightTint ?? 0) > 1e-3;
}

/** Per-channel tables (TONE_POINTS values each, 0..1). */
export function toneTables(f: Filters): [number[], number[], number[]] {
  const sh = Math.max(-1, Math.min(1, f.shadows ?? 0));
  const hi = Math.max(-1, Math.min(1, f.highlights ?? 0));
  const st = Math.max(0, Math.min(1, f.shadowTint ?? 0));
  const ht = Math.max(0, Math.min(1, f.highlightTint ?? 0));
  const sv = hueVec(f.shadowHue ?? 200);
  const hv = hueVec(f.highlightHue ?? 30);
  const out: [number[], number[], number[]] = [[], [], []];
  for (let i = 0; i < TONE_POINTS; i++) {
    const x = i / (TONE_POINTS - 1);
    const base = x + 0.3 * sh * ws(x) + 0.3 * hi * wh(x);
    for (let c = 0; c < 3; c++) {
      const y = base + 0.3 * st * sv[c] * ws(x) + 0.3 * ht * hv[c] * wh(x);
      out[c].push(Math.round(Math.max(0, Math.min(1, y)) * 10000) / 10000);
    }
  }
  return out;
}

/**
 * Keying. alpha = clamp(·, 0, 1) × existing alpha, with
 *   green: 1 − K·(g − max(r, b) − T)     blue: 1 − K·(b − max(r, g) − T)
 *   black: K·(luma − T)                  white: K·((1 − T) − luma)
 * Same formula as the `geq` in export.rs.
 */
export interface KeySpec {
  mode: 1 | 2 | 3 | 4;
  K: number;
  T: number;
}

export function keySpec(f: Filters): KeySpec | null {
  const mode = Math.round(f.keyMode ?? 0);
  if (mode < 1 || mode > 4) return null;
  const s = Math.max(0, Math.min(1, f.keyStrength ?? 0.5));
  return mode <= 2 ? { mode: mode as 1 | 2, K: 8, T: 0.25 - 0.2 * s } : { mode: mode as 3 | 4, K: 6, T: 0.04 + 0.3 * s };
}

/** Applies the key to RGBA pixels in place. */
export function applyKey(px: Uint8ClampedArray, k: KeySpec) {
  const { mode, K, T } = k;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255;
    const g = px[i + 1] / 255;
    const b = px[i + 2] / 255;
    let a: number;
    if (mode === 1) a = 1 - K * (g - Math.max(r, b) - T);
    else if (mode === 2) a = 1 - K * (b - Math.max(r, g) - T);
    else {
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      a = mode === 3 ? K * (l - T) : K * (1 - T - l);
    }
    if (a < 1) px[i + 3] = Math.round(px[i + 3] * Math.max(0, a));
  }
}

/** Linear fallback (SVG colour matrix) for pictures whose pixels cannot be read. */
export function keyRow(f: Filters): [number, number, number, number] | null {
  const mode = Math.round(f.keyMode ?? 0);
  const s = Math.max(0, Math.min(1, f.keyStrength ?? 0.5));
  switch (mode) {
    case 1:
    case 2: {
      // alpha = 1 - K * (key - other/2 - other/2 - T)
      const K = 8;
      const T = 0.25 - 0.2 * s;
      const off = Math.round((1 + K * T) * 10000) / 10000;
      return mode === 1 ? [K / 2, -K, K / 2, off] : [K / 2, K / 2, -K, off];
    }
    case 3: {
      // alpha = K * (luma - T)
      const K = 6;
      const T = 0.04 + 0.3 * s;
      return [K * 0.2126, K * 0.7152, K * 0.0722, Math.round(-K * T * 10000) / 10000];
    }
    case 4: {
      // alpha = K * ((1 - T) - luma)
      const K = 6;
      const T = 0.04 + 0.3 * s;
      return [-K * 0.2126, -K * 0.7152, -K * 0.0722, Math.round(K * (1 - T) * 10000) / 10000];
    }
    default:
      return null;
  }
}

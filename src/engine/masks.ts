/**
 * Shape-reveal transitions (heart, star, spiral…). Each one is a single FFmpeg
 * expression over the layer pixel (X, Y), its size (W, H) and the eased
 * progress Q (0 → 1). The export runs it in `geq` on the incoming clip's alpha
 * (export.rs `Tr::Custom`); the preview samples the same expression on a grid
 * and clips the layer to the covered cells (cached per progress step).
 */
import type { TransitionType } from "../types/project";
import { compile } from "./expr";

/** Pseudo-random 0..1 from two numbers (same formula in JS and in FFmpeg). */
const hash = (a: string, b: string) => `mod(sin((${a})*12.9898+(${b})*78.233)*43758.5453,1)`;

const CX = "(X-W/2)";
const CY = "(Y-H/2)";
const M = "min(W,H)";

export const MASK_EXPR: Partial<Record<TransitionType, string>> = {
  heart: (() => {
    const s = `(${M}*0.5*(0.0001+3.4*Q))`;
    const x = `(${CX}/${s})`;
    const y = `(-${CY}/${s}+0.25)`;
    return `lt(pow(${x}*${x}+${y}*${y}-1,3)-${x}*${x}*pow(${y},3),0)`;
  })(),
  star: `lt(hypot(${CX},${CY})/${M},Q*5.5*(0.4+0.2*cos(5*(atan2(${CY},${CX})+PI/2))))`,
  spiral: `lt(mod(atan2(${CY},${CX})/(2*PI)+0.5+hypot(${CX},${CY})/${M}*2,1),Q)`,
  wave: `lt(X/W,Q*1.2-0.1+0.05*sin(Y/H*6*PI))`,
  zigzag: `lt(X/W,Q*1.2-0.1+0.1*(abs(mod(Y/H*8,1)-0.5)*2-0.5))`,
  dissolve: `lt(${hash("floor(X/W*100)", "floor(Y/W*100)")},Q)`,
  mosaic: `lt(${hash("floor(X/W*12)", "floor(Y/H*8)+3")},Q)`,
  diagonal: `lt((X/W+Y/H)/2,Q*1.2-0.1)`,
  cross: `lt(min(abs(X/W-0.5),abs(Y/H-0.5)),Q*0.5)`,
  ripple: `lt(hypot(${CX},${CY})/hypot(W,H)*2,Q*1.15-0.08+0.06*sin(atan2(${CY},${CX})*10))`,
  slices: `lt(${hash("floor(Y/H*24)", "7")},Q)`,
  split: `if(mod(floor(Y/H*10),2),gt(X/W,1-Q),lt(X/W,Q))`,
};

export const isMaskTransition = (t: TransitionType) => t in MASK_EXPR;

/** Cells sampled per frame (the preview's mask resolution). */
const CELLS = 14000;
const cache = new Map<string, Path2D>();

/**
 * The covered area as a path in unit coordinates (0..1 × 0..1 of the layer box),
 * built from horizontal runs of covered grid cells.
 */
export function maskPath(type: TransitionType, q: number, w: number, h: number): Path2D | null {
  const src = MASK_EXPR[type];
  if (!src) return null;
  const aspect = w / Math.max(1, h);
  const step = Math.round(Math.min(1, Math.max(0, q)) * 90);
  const key = `${type}|${aspect.toFixed(3)}|${step}`;
  let p = cache.get(key);
  if (p) return p;
  const f = compile(src);
  const cols = Math.max(8, Math.round(Math.sqrt(CELLS * aspect)));
  const rows = Math.max(8, Math.round(CELLS / cols));
  // Unit-free size keeps the ratios the expression sees (X/W, min(W,H)…) right.
  const W = aspect >= 1 ? 1000 * aspect : 1000;
  const H = aspect >= 1 ? 1000 : 1000 / aspect;
  const v = { X: 0, Y: 0, W, H, Q: step / 90 };
  p = new Path2D();
  for (let j = 0; j < rows; j++) {
    v.Y = ((j + 0.5) / rows) * H;
    let run = -1;
    for (let i = 0; i <= cols; i++) {
      let on = false;
      if (i < cols) {
        v.X = ((i + 0.5) / cols) * W;
        on = f(v) !== 0;
      }
      if (on && run < 0) run = i;
      if (!on && run >= 0) {
        // A hair of overlap hides the seams between rows.
        p.rect(run / cols, j / rows, (i - run) / cols, 1 / rows + 0.0005);
        run = -1;
      }
    }
  }
  if (cache.size > 3000) cache.clear();
  cache.set(key, p);
  return p;
}

/** Export form of a mask: progress is read from register 1 (`ld(1)`), set by the export with `st(1, <progress>)`. */
export function maskExportExpr(type: string): string | undefined {
  const e = (MASK_EXPR as Record<string, string | undefined>)[type];
  return e?.replace(/\bQ\b/g, "ld(1)");
}

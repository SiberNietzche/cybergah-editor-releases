import type { Clip, Crop, Filters, Mask } from "../types/project";
import { DEFAULT_FILTERS } from "../types/project";
import { svgFilter } from "./render";
import { applyKey, type KeySpec } from "./colortools";

/**
 * Video effects. Every formula here has a twin in src-tauri/src/export.rs
 * (`effect_*`), so what the preview shows is what the export renders.
 * `lt` = seconds since the clip start, `r` = lt / duration clamped to 0..1.
 */
export const DEFAULT_EFFECT_INTENSITY = 0.6;

export interface EffectState {
  /** Extra scale factor around the clip centre. */
  scale: number;
  /** Offset as a fraction of the frame size. */
  dx: number;
  dy: number;
  /** Horizontal pan as a fraction of the drawn clip width. */
  pan: number;
  /** Extra rotation in degrees. */
  rot: number;
  /** White flash amount 0..1. */
  flash: number;
  /** Vignette angle in radians (0 = off). */
  vignette: number;
  /** Black bar height as a fraction of the clip height (0 = off). */
  letterbox: number;
  /** White border as a fraction of min(w, h) (0 = off). */
  frame: number;
  /** Horizontal flip. */
  mirror: boolean;
  /** Colour negative. */
  invert: boolean;
  /** Pixel block size as a fraction of min(frame w, h) (0 = off). */
  pixel: number;
  /** Red/blue channel offset as a fraction of min(frame w, h). */
  rgb: number;
  /** Glow: blur radius (fraction of min(frame w, h)) and screen opacity. */
  glowBlur: number;
  glowAlpha: number;
  /** Film grain strength 0..1. */
  grain: number;
  /** Strobe: white frame showing right now. */
  strobe: boolean;
  /** Gaussian blur sigma as a fraction of min(frame w, h). */
  blur: number;
  /** Extra CSS / SVG filter appended to the colour filters ("" = none). */
  css: string;
  /** Scan lines: line spacing as a fraction of min(frame w, h) (0 = off), and darkness. */
  scan: number;
  scanAlpha: number;
  /** 2×2 copies of the picture. */
  split4: boolean;
  /** Left half mirrored onto the right. */
  symmetry: boolean;
}

const NONE: EffectState = {
  scale: 1,
  dx: 0,
  dy: 0,
  pan: 0,
  rot: 0,
  flash: 0,
  vignette: 0,
  letterbox: 0,
  frame: 0,
  mirror: false,
  invert: false,
  pixel: 0,
  rgb: 0,
  glowBlur: 0,
  glowAlpha: 0,
  grain: 0,
  strobe: false,
  blur: 0,
  css: "",
  scan: 0,
  scanAlpha: 0,
  split4: false,
  symmetry: false,
};

/** Brightness flicker of old film / flicker (multiplier around 1). Mirrors `flicker_expr` in export.rs. */
export const flickerAt = (lt: number, amp: number) => 1 + amp * Math.sin(37 * lt) * Math.sin(13 * lt + 0.7);

/** Duotone colours (dark → light), 0..1. Mirrors DUOTONE in export.rs. */
export const DUOTONE: [[number, number, number], [number, number, number]] = [
  [0.1, 0.04, 0.2],
  [1, 0.42, 0.45],
];

const posterizeCss = (levels: number) => {
  const v = Array.from({ length: levels }, (_, k) => (k / (levels - 1)).toFixed(4)).join(" ");
  const fn = { type: "discrete", tableValues: v };
  return `url(#${svgFilter(`poster_${levels}`, [["feComponentTransfer", {}, [["feFuncR", fn], ["feFuncG", fn], ["feFuncB", fn]]]])})`;
};
const sharpenCss = (a: number) => {
  const k = `0 ${-a} 0 ${-a} ${1 + 4 * a} ${-a} 0 ${-a} 0`;
  return `url(#${svgFilter(`sharp_${a}`, [["feConvolveMatrix", { order: 3, kernelMatrix: k, divisor: 1, preserveAlpha: "true", edgeMode: "duplicate" }]])})`;
};
/** Duotone mixed with the original by `i`: one colour matrix (out = (1-i)·rgb + i·(c1 + (c2-c1)·luma)). */
export function duotoneMatrix(i: number): number[][] {
  const L = [0.2126, 0.7152, 0.0722];
  return [0, 1, 2].map((c) => {
    const d = (DUOTONE[1][c] - DUOTONE[0][c]) * i;
    return [0, 1, 2].map((k) => Math.round(((k === c ? 1 - i : 0) + d * L[k]) * 10000) / 10000).concat(Math.round(i * DUOTONE[0][c] * 10000) / 10000);
  });
}
const duotoneCss = (i: number) => {
  const m = duotoneMatrix(i);
  const values = `${m[0].slice(0, 3).join(" ")} 0 ${m[0][3]}  ${m[1].slice(0, 3).join(" ")} 0 ${m[1][3]}  ${m[2].slice(0, 3).join(" ")} 0 ${m[2][3]}  0 0 0 1 0`;
  return `url(#${svgFilter(`duo_${i.toFixed(3)}`, [["feColorMatrix", { type: "matrix", values }]])})`;
};
/** Posterize levels / sharpen amount for an intensity (shared with export.rs). */
export const posterLevels = (i: number) => Math.max(2, Math.round(8 - 5 * i));
export const sharpenAmount = (i: number) => Math.round((0.3 + 1.2 * i) * 100) / 100;

export const flashDuration = (i: number) => 0.2 + 0.5 * i;
export const panScale = (i: number) => 1 + 0.25 * i;

export function effectState(clip: Clip, t: number): EffectState {
  const fx = clip.effect;
  if (!fx) return NONE;
  const i = Math.max(0, Math.min(1, fx.intensity));
  const lt = t - clip.start;
  const r = Math.max(0, Math.min(1, lt / Math.max(0.01, clip.duration)));
  switch (fx.type) {
    case "zoom-in":
      return { ...NONE, scale: 1 + 0.3 * i * r };
    case "zoom-out":
      return { ...NONE, scale: 1 + 0.3 * i * (1 - r) };
    case "pan-left":
    case "pan-right": {
      const s = panScale(i);
      const k = (s - 1) / (2 * s);
      return { ...NONE, scale: s, pan: (fx.type === "pan-left" ? 1 : -1) * k * (1 - 2 * r) };
    }
    case "pulse":
      return { ...NONE, scale: 1 + 0.12 * i * Math.sin(Math.PI * lt) ** 2 };
    case "shake":
      return { ...NONE, scale: 1 + 0.06 * i, dx: 0.025 * i * Math.sin(43 * lt), dy: 0.025 * i * Math.sin(31 * lt + 1.3) };
    case "wobble":
      return { ...NONE, rot: 4 * i * Math.sin(2 * Math.PI * 0.7 * lt) };
    case "flash":
      return { ...NONE, flash: Math.max(0, 1 - Math.max(0, lt) / flashDuration(i)) };
    case "vignette":
      return { ...NONE, vignette: (Math.PI / 5) * (0.5 + i) };
    case "letterbox":
      return { ...NONE, letterbox: 0.06 + 0.1 * i };
    case "frame":
      return { ...NONE, frame: 0.02 + 0.04 * i };
    case "mirror":
      return { ...NONE, mirror: true };
    case "invert":
      return { ...NONE, invert: true };
    case "pixelate":
      return { ...NONE, pixel: 0.01 + 0.05 * i };
    case "rgb-split":
      return { ...NONE, rgb: 0.004 + 0.012 * i };
    case "glow":
      return { ...NONE, glowBlur: 0.012 * (1 + i), glowAlpha: 0.35 + 0.4 * i };
    case "grain":
      return { ...NONE, grain: 0.1 + 0.25 * i };
    case "strobe": {
      const p = 0.3 - 0.15 * i;
      return { ...NONE, strobe: ((lt % p) + p) % p < p / 2 };
    }
    case "blur":
      return { ...NONE, blur: 0.004 + 0.016 * i };
    case "vhs":
      return {
        ...NONE,
        css: `saturate(${(1.2 + 0.4 * i).toFixed(3)}) contrast(1.05)`,
        rgb: 0.002 + 0.006 * i,
        grain: 0.08 + 0.12 * i,
        scan: 0.006,
        scanAlpha: 0.12 + 0.2 * i,
        blur: 0.0008,
      };
    case "old-film":
      return {
        ...NONE,
        css: `sepia(${(0.4 + 0.5 * i).toFixed(3)}) brightness(${flickerAt(lt, 0.04 + 0.04 * i).toFixed(4)})`,
        grain: 0.12 + 0.2 * i,
        vignette: (Math.PI / 5) * (0.6 + 0.6 * i),
      };
    case "flicker":
      return { ...NONE, css: `brightness(${flickerAt(lt, 0.08 + 0.17 * i).toFixed(4)})` };
    case "posterize":
      return { ...NONE, css: posterizeCss(posterLevels(i)) };
    case "sharpen":
      return { ...NONE, css: sharpenCss(sharpenAmount(i)) };
    case "duotone":
      return { ...NONE, css: duotoneCss(Math.round((0.5 + 0.5 * i) * 1000) / 1000) };
    case "impact": {
      const k = Math.exp(-6 * Math.max(0, lt));
      return { ...NONE, scale: 1 + 0.2 * i * k, dx: 0.03 * i * k * Math.sin(50 * lt), dy: 0.03 * i * k * Math.sin(37 * lt + 0.9) };
    }
    case "split4":
      return { ...NONE, split4: true };
    case "symmetry":
      return { ...NONE, symmetry: true };
    default:
      return NONE;
  }
}

/** Effects that only make sense on pictures (not on text layers). */
export const TEXT_SAFE_EFFECTS = new Set(["zoom-in", "zoom-out", "pan-left", "pan-right", "pulse", "shake", "wobble", "mirror", "blur", "impact"]);

// ---------------------------------------------------------------------------
// Picture drawing with effects (clips and effect layers share this).
// ---------------------------------------------------------------------------

const scratches: Record<string, HTMLCanvasElement> = {};
let noise: HTMLCanvasElement | null = null;

function scratch(which: "a" | "b" | "c" | "crop" | "mask" | "mask2" | "key", w: number, h: number) {
  let c = scratches[which];
  if (!c) {
    c = document.createElement("canvas");
    scratches[which] = c;
  }
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  } else {
    c.getContext("2d")!.clearRect(0, 0, w, h);
  }
  return c;
}

function noiseTile() {
  if (noise) return noise;
  noise = document.createElement("canvas");
  noise.width = noise.height = 192;
  const g = noise.getContext("2d")!;
  const img = g.createImageData(192, 192);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.random() * 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return noise;
}

/** Pixelate / RGB-split need the picture on its own surface first. */
function processed(src: CanvasImageSource, w: number, h: number, fx: EffectState, unitPx: number): CanvasImageSource {
  let out = src;
  if (fx.pixel > 0) {
    const block = Math.max(2, fx.pixel * unitPx);
    const small = scratch("a", w / block, h / block);
    const g = small.getContext("2d")!;
    g.imageSmoothingEnabled = true;
    g.drawImage(out, 0, 0, small.width, small.height);
    const big = scratch("b", w, h);
    const bg = big.getContext("2d")!;
    bg.imageSmoothingEnabled = false;
    bg.drawImage(small, 0, 0, big.width, big.height);
    out = big;
  }
  if (fx.rgb > 0) {
    const d = Math.max(1, fx.rgb * unitPx);
    const base = scratch("a", w, h);
    base.getContext("2d")!.drawImage(out, 0, 0, base.width, base.height);
    const res = scratch("b", w, h);
    const g = res.getContext("2d")!;
    g.fillStyle = "#000";
    g.fillRect(0, 0, res.width, res.height);
    // Additively recombine the three channels, red shifted right and blue left.
    const channel = (color: string, dx: number) => {
      const tmp = scratch("c", res.width, res.height); // reused: no new canvas per frame
      const tg = tmp.getContext("2d")!;
      tg.globalCompositeOperation = "source-over";
      tg.drawImage(base, 0, 0);
      tg.globalCompositeOperation = "multiply";
      tg.fillStyle = color;
      tg.fillRect(0, 0, tmp.width, tmp.height);
      g.globalCompositeOperation = "lighter";
      g.drawImage(tmp, dx, 0);
      // Fill the uncovered strip with the edge column (FFmpeg's "smear" edges).
      if (dx > 0) g.drawImage(tmp, 0, 0, 1, tmp.height, 0, 0, dx, tmp.height);
      if (dx < 0) g.drawImage(tmp, tmp.width - 1, 0, 1, tmp.height, tmp.width + dx, 0, -dx, tmp.height);
    };
    channel("#ff0000", d);
    channel("#00ff00", 0);
    channel("#0000ff", -d);
    g.globalCompositeOperation = "source-over";
    out = res;
  }
  if (fx.split4 || fx.symmetry) {
    const base = scratch("a", w, h);
    base.getContext("2d")!.drawImage(out, 0, 0, base.width, base.height);
    const res = scratch("b", w, h);
    const g = res.getContext("2d")!;
    const W = res.width;
    const H = res.height;
    if (fx.split4) {
      const hw = Math.floor(W / 2);
      const hh = Math.floor(H / 2);
      for (const [x, y] of [[0, 0], [hw, 0], [0, hh], [hw, hh]]) g.drawImage(base, x, y, hw, hh);
    } else {
      const hw = Math.floor(W / 2);
      g.drawImage(base, 0, 0);
      g.save();
      g.translate(W, 0);
      g.scale(-1, 1);
      g.drawImage(base, 0, 0, hw, H, 0, 0, hw, H);
      g.restore();
    }
    out = res;
  }
  return out;
}

export interface DrawOpts {
  /** CSS filter for the colour adjustments ("none" when unused). */
  css: string;
  /** min(canvas width, height) in device pixels — effect sizes scale with it. */
  unitPx: number;
  /** Layer opacity. */
  alpha: number;
  /** Called after the transform, before painting (e.g. a transition clip path). */
  clip?: () => void;
  /** Source crop (fractions). */
  crop?: Crop | null;
  /** Region conceal / highlight. */
  mask?: Mask | null;
  /** Keying (applied per pixel after the colour filters). */
  key?: KeySpec | null;
  /** Same colour filters with the linear key matrix: used when pixels cannot be read. */
  keyCss?: string;
}

let keyTainted = false;

/** Picture with the colour filters and the key applied, at w×h (null = fall back). */
function keyed(src: CanvasImageSource, w: number, h: number, filter: string, key: KeySpec): HTMLCanvasElement | null {
  if (keyTainted) return null;
  const c = scratch("key", w, h);
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.filter = filter;
  g.drawImage(src, 0, 0, c.width, c.height);
  g.filter = "none";
  try {
    const img = g.getImageData(0, 0, c.width, c.height);
    applyKey(img.data, key);
    g.putImageData(img, 0, 0);
    return c;
  } catch {
    keyTainted = true; // cross-origin picture: use the linear SVG key from now on
    return null;
  }
}

/** Draws the cropped part of `src` into a scratch canvas of w×h. */
function cropped(src: CanvasImageSource, crop: Crop, w: number, h: number): CanvasImageSource {
  const s = src as { videoWidth?: number; videoHeight?: number; naturalWidth?: number; naturalHeight?: number; width: number; height: number };
  const nw = s.videoWidth || s.naturalWidth || s.width;
  const nh = s.videoHeight || s.naturalHeight || s.height;
  if (!nw || !nh) return src;
  const c = scratch("crop", w, h);
  const kw = Math.max(0.05, 1 - crop.l - crop.r);
  const kh = Math.max(0.05, 1 - crop.t - crop.b);
  c.getContext("2d")!.drawImage(src, crop.l * nw, crop.t * nh, kw * nw, kh * nh, 0, 0, c.width, c.height);
  return c;
}

/** Mask region path in layer coordinates (layer box x, y, w, h). */
function maskPath(ctx: CanvasRenderingContext2D, m: Mask, x: number, y: number, w: number, h: number) {
  const mw = Math.max(0.02, Math.min(1, m.w)) * w;
  const mh = Math.max(0.02, Math.min(1, m.h)) * h;
  const x0 = x + Math.max(0, Math.min(1 - Math.abs(mw / w), m.x - m.w / 2)) * w;
  const y0 = y + Math.max(0, Math.min(1 - Math.abs(mh / h), m.y - m.h / 2)) * h;
  if (m.shape === "ellipse") ctx.ellipse(x0 + mw / 2, y0 + mh / 2, Math.abs(mw / 2), Math.abs(mh / 2), 0, 0, Math.PI * 2);
  else ctx.rect(x0, y0, mw, mh);
}

/** Conceal (blur / pixelate / black) or highlight a region — mirrors `mask_filters` in export.rs. */
function drawMask(ctx: CanvasRenderingContext2D, pic: CanvasImageSource | null, m: Mask, x: number, y: number, w: number, h: number, unitPx: number, alpha: number) {
  const a = Math.max(0, Math.min(1, m.amount));
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.filter = "none";
  if (m.mode === "highlight") {
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    maskPath(ctx, m, x, y, w, h);
    ctx.fillStyle = `rgba(0,0,0,${(0.3 + 0.5 * a).toFixed(3)})`;
    ctx.fill("evenodd");
    ctx.restore();
    return;
  }
  ctx.beginPath();
  maskPath(ctx, m, x, y, w, h);
  ctx.clip();
  if (m.mode === "black" || !pic) {
    ctx.fillStyle = "#000";
    if (m.mode === "black") ctx.fillRect(x, y, w, h);
  } else if (m.mode === "pixel") {
    const block = Math.max(2, unitPx * (0.01 + 0.05 * a));
    const small = scratch("mask", Math.abs(w) / block, Math.abs(h) / block);
    const g = small.getContext("2d")!;
    g.imageSmoothingEnabled = true;
    g.drawImage(pic, 0, 0, small.width, small.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, x, y, w, h);
    ctx.imageSmoothingEnabled = true;
  } else {
    ctx.filter = `blur(${(unitPx * (0.008 + 0.03 * a)).toFixed(2)}px)`;
    ctx.drawImage(pic, x, y, w, h);
  }
  ctx.restore();
}

/**
 * Paints a picture of size w×h centred on the current origin with its effect.
 * `src` null = flat colour `color`. The context is restored afterwards.
 */
export function drawFx(ctx: CanvasRenderingContext2D, src: CanvasImageSource | null, color: string | null, w: number, h: number, fx: EffectState, o: DrawOpts) {
  const x = -w / 2;
  const y = -h / 2;
  const blur = (fx.blur > 0 ? ` blur(${(fx.blur * o.unitPx).toFixed(2)}px)` : "") + (fx.css ? ` ${fx.css}` : "");
  ctx.save();
  if (fx.mirror) ctx.scale(-1, 1);
  o.clip?.();
  ctx.globalAlpha = o.alpha;
  ctx.filter = o.css === "none" && !blur ? "none" : `${o.css === "none" ? "" : o.css}${blur}`.trim();
  let pic: CanvasImageSource | null = null;
  if (src) {
    if (o.crop) src = cropped(src, o.crop, Math.abs(w), Math.abs(h));
    pic = fx.pixel > 0 || fx.rgb > 0 || fx.split4 || fx.symmetry ? processed(src, Math.abs(w), Math.abs(h), fx, o.unitPx) : src;
    const k = o.key ? keyed(pic, Math.abs(w), Math.abs(h), ctx.filter, o.key) : null;
    if (k) {
      ctx.filter = "none";
      ctx.drawImage(k, x, y, w, h);
    } else {
      if (o.key && o.keyCss) ctx.filter = `${o.keyCss === "none" ? "" : o.keyCss}${blur}`.trim() || "none";
      ctx.drawImage(pic, x, y, w, h);
    }
  } else {
    ctx.fillStyle = color ?? "#000";
    ctx.fillRect(x, y, w, h);
  }
  if (pic && fx.glowAlpha > 0) {
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = o.alpha * fx.glowAlpha;
    ctx.filter = `${o.css === "none" ? "" : o.css} blur(${(fx.glowBlur * o.unitPx).toFixed(2)}px)`.trim();
    ctx.drawImage(pic, x, y, w, h);
    ctx.restore();
  }
  ctx.filter = "none";
  if (fx.invert) {
    ctx.save();
    ctx.globalCompositeOperation = "difference";
    ctx.fillStyle = "#fff";
    ctx.fillRect(x, y, w, h);
    ctx.restore();
  }
  if (fx.grain > 0) {
    ctx.save();
    ctx.globalCompositeOperation = "overlay";
    ctx.globalAlpha = o.alpha * fx.grain;
    const pat = ctx.createPattern(noiseTile(), "repeat")!;
    pat.setTransform(new DOMMatrix().translate(Math.random() * 192, Math.random() * 192));
    ctx.fillStyle = pat;
    ctx.fillRect(x, y, w, h);
    ctx.restore();
  }
  if (fx.scan > 0 && fx.scanAlpha > 0) {
    // Scan lines: a 1-unit dark line every `scan` of the frame (export: drawgrid).
    // Same integers as export.rs: step = max(4, round(scan·unit)), line = max(1, round(step/3)).
    const step = Math.max(4, Math.round(fx.scan * o.unitPx));
    const lh = Math.max(1, Math.round(step / 3));
    ctx.save();
    ctx.globalAlpha = o.alpha * fx.scanAlpha;
    ctx.fillStyle = "#000";
    for (let yy = y; yy < y + Math.abs(h); yy += step) ctx.fillRect(x, yy, w, lh);
    ctx.restore();
  }
  if (fx.vignette > 0) drawVignette(ctx, fx.vignette, x, y, w, h);
  if (fx.letterbox > 0) {
    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, w, h * fx.letterbox);
    ctx.fillRect(x, -y - h * fx.letterbox, w, h * fx.letterbox);
  }
  if (fx.frame > 0) {
    const b = Math.min(Math.abs(w), Math.abs(h)) * fx.frame;
    ctx.fillStyle = "#fff";
    ctx.fillRect(x, y, w, b);
    ctx.fillRect(x, -y - b, w, b);
    ctx.fillRect(x, y, b, h);
    ctx.fillRect(-x - b, y, b, h);
  }
  if (o.mask) {
    // The export masks after the colour filters: mask the filtered picture.
    let masked: CanvasImageSource | null = pic;
    if (pic && o.css !== "none") {
      const fc = scratch("mask2", Math.abs(w), Math.abs(h));
      const g = fc.getContext("2d")!;
      g.filter = o.css;
      g.drawImage(pic, 0, 0, fc.width, fc.height);
      g.filter = "none";
      masked = fc;
    }
    // Drawn inside the mirrored space: flip the region so it lands where the export puts it.
    drawMask(ctx, masked, fx.mirror ? { ...o.mask, x: 1 - o.mask.x } : o.mask, x, y, w, h, o.unitPx, o.alpha);
  }
  if (fx.flash > 0.001 || fx.strobe) {
    ctx.globalAlpha = o.alpha * (fx.strobe ? 0.85 : fx.flash);
    ctx.fillStyle = "#fff";
    ctx.fillRect(x, y, w, h);
  }
  ctx.restore();
}

/** Darkens the edges of the rect like FFmpeg's `vignette` filter (cos⁴ fall-off). */
export function drawVignette(ctx: CanvasRenderingContext2D, angle: number, x: number, y: number, w: number, h: number) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const R = Math.hypot(w / 2, h / 2);
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
  for (let k = 0; k <= 10; k++) {
    const d = k / 10;
    const f = Math.cos(Math.min(Math.PI / 2, angle * d)) ** 4;
    g.addColorStop(d, `rgba(0,0,0,${(1 - f).toFixed(3)})`);
  }
  ctx.save();
  ctx.filter = "none";
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);
  ctx.restore();
}

/** Colour looks: one click sets the clip's filter values. */
export type LookCategory = "basic" | "cinema" | "retro" | "bw" | "vivid" | "soft" | "cyber";
export const LOOK_CATEGORIES: LookCategory[] = ["basic", "cinema", "retro", "bw", "vivid", "soft", "cyber"];

export interface FilterPreset {
  id: string;
  cat: LookCategory;
  filters: Filters;
}

const f = (p: Partial<Filters>): Filters => ({ ...DEFAULT_FILTERS, ...p });

// Every value maps to the same canvas filter (preview) and FFmpeg filter (export):
// brightness / contrast / saturation / hue / grayscale / sepia / blur and RGB gains.
export const FILTER_PRESETS: FilterPreset[] = [
  // Basic
  { id: "original", cat: "basic", filters: f({}) },
  { id: "warm", cat: "basic", filters: f({ sepia: 0.25, saturation: 1.25, brightness: 1.04 }) },
  { id: "cool", cat: "basic", filters: f({ hue: 12, saturation: 0.9, contrast: 1.05 }) },
  { id: "bright", cat: "basic", filters: f({ brightness: 1.15, contrast: 1.05, saturation: 1.05 }) },
  { id: "darker", cat: "basic", filters: f({ brightness: 0.85, contrast: 1.1 }) },
  { id: "clear", cat: "basic", filters: f({ contrast: 1.15, saturation: 1.1, brightness: 1.02 }) },
  // Cinema
  { id: "cinematic", cat: "cinema", filters: f({ contrast: 1.2, saturation: 1.1, hue: -6, rGain: 1.06, bGain: 0.94 }) },
  { id: "teal", cat: "cinema", filters: f({ hue: -18, saturation: 1.3, contrast: 1.1 }) },
  { id: "blockbuster", cat: "cinema", filters: f({ contrast: 1.3, saturation: 0.9, brightness: 0.95, rGain: 1.04, bGain: 1.08 }) },
  { id: "moody", cat: "cinema", filters: f({ brightness: 0.85, contrast: 1.2, saturation: 0.75, bGain: 1.08 }) },
  { id: "matte", cat: "cinema", filters: f({ contrast: 0.85, saturation: 0.85, sepia: 0.12, brightness: 1.03 }) },
  { id: "golden", cat: "cinema", filters: f({ saturation: 1.15, brightness: 1.05, rGain: 1.12, gGain: 1.04, bGain: 0.85 }) },
  { id: "sunset", cat: "cinema", filters: f({ saturation: 1.25, hue: -8, rGain: 1.15, gGain: 0.95, bGain: 0.85 }) },
  { id: "night", cat: "cinema", filters: f({ brightness: 0.8, contrast: 1.15, saturation: 0.7, rGain: 0.9, bGain: 1.2 }) },
  { id: "tealorange", cat: "cinema", filters: f({ contrast: 1.1, saturation: 1.1, shadowHue: 190, shadowTint: 0.7, highlightHue: 30, highlightTint: 0.7 }) },
  { id: "bleach", cat: "cinema", filters: f({ contrast: 1.3, saturation: 0.55, highlights: 0.4, shadows: -0.3 }) },
  // Retro
  { id: "vintage", cat: "retro", filters: f({ sepia: 0.55, contrast: 1.1, saturation: 0.8, brightness: 1.05 }) },
  { id: "faded", cat: "retro", filters: f({ contrast: 0.78, saturation: 0.7, brightness: 1.1 }) },
  { id: "polaroid", cat: "retro", filters: f({ contrast: 0.9, saturation: 0.85, brightness: 1.08, sepia: 0.1, rGain: 1.05, gGain: 1.03, bGain: 0.92 }) },
  { id: "seventies", cat: "retro", filters: f({ sepia: 0.3, saturation: 1.2, contrast: 1.05, rGain: 1.06 }) },
  { id: "eighties", cat: "retro", filters: f({ saturation: 1.35, contrast: 1.1, rGain: 1.1, gGain: 0.9, bGain: 1.1 }) },
  { id: "lomo", cat: "retro", filters: f({ contrast: 1.4, saturation: 1.4, brightness: 0.95, gGain: 1.05 }) },
  { id: "sepia", cat: "retro", filters: f({ sepia: 0.9, contrast: 1.05 }) },
  { id: "oldphoto", cat: "retro", filters: f({ sepia: 0.7, contrast: 0.85, brightness: 1.05, saturation: 0.6 }) },
  { id: "filmfade", cat: "retro", filters: f({ shadows: 0.8, highlights: -0.4, saturation: 0.85, shadowHue: 220, shadowTint: 0.3 }) },
  { id: "vaporwave", cat: "retro", filters: f({ saturation: 1.3, shadowHue: 280, shadowTint: 0.8, highlightHue: 180, highlightTint: 0.6, contrast: 1.05 }) },
  // Black & white
  { id: "bw", cat: "bw", filters: f({ grayscale: 1, contrast: 1.1 }) },
  { id: "noir", cat: "bw", filters: f({ grayscale: 1, contrast: 1.5, brightness: 0.9 }) },
  { id: "silver", cat: "bw", filters: f({ grayscale: 1, brightness: 1.08, contrast: 0.95 }) },
  { id: "highkey", cat: "bw", filters: f({ grayscale: 1, brightness: 1.25, contrast: 1.2 }) },
  { id: "lowkey", cat: "bw", filters: f({ grayscale: 1, brightness: 0.8, contrast: 1.6 }) },
  { id: "cyanotype", cat: "bw", filters: f({ grayscale: 1, rGain: 0.75, gGain: 0.95, bGain: 1.25 }) },
  // Vivid
  { id: "vivid", cat: "vivid", filters: f({ saturation: 1.6, contrast: 1.15 }) },
  { id: "punch", cat: "vivid", filters: f({ contrast: 1.35, saturation: 1.25, brightness: 0.97 }) },
  { id: "fresh", cat: "vivid", filters: f({ saturation: 1.3, brightness: 1.06, gGain: 1.04 }) },
  { id: "nature", cat: "vivid", filters: f({ saturation: 1.3, hue: -4, gGain: 1.1 }) },
  { id: "ocean", cat: "vivid", filters: f({ saturation: 1.25, hue: 6, gGain: 1.04, bGain: 1.12 }) },
  { id: "candy", cat: "vivid", filters: f({ saturation: 1.7, brightness: 1.08, contrast: 0.95, rGain: 1.04, bGain: 1.05 }) },
  { id: "pop", cat: "vivid", filters: f({ saturation: 1.9, contrast: 1.3 }) },
  // Soft / portrait
  { id: "dream", cat: "soft", filters: f({ blur: 1.5, brightness: 1.12, saturation: 1.15 }) },
  { id: "portrait", cat: "soft", filters: f({ brightness: 1.06, contrast: 0.95, saturation: 1.05, blur: 0.3, rGain: 1.04, gGain: 1.01 }) },
  { id: "pastel", cat: "soft", filters: f({ saturation: 0.65, brightness: 1.15, contrast: 0.85 }) },
  { id: "rose", cat: "soft", filters: f({ brightness: 1.05, saturation: 1.05, rGain: 1.1, gGain: 0.96, bGain: 1.04 }) },
  { id: "soft", cat: "soft", filters: f({ blur: 0.8, brightness: 1.08, contrast: 0.9 }) },
  // Cyber
  { id: "cyber", cat: "cyber", filters: f({ contrast: 1.25, saturation: 1.4, rGain: 1.15, gGain: 0.85, bGain: 1.2 }) },
  { id: "matrix", cat: "cyber", filters: f({ contrast: 1.2, saturation: 0.9, rGain: 0.8, gGain: 1.25, bGain: 0.8 }) },
  { id: "redalert", cat: "cyber", filters: f({ contrast: 1.2, grayscale: 0.3, rGain: 1.3, gGain: 0.75, bGain: 0.75 }) },
  { id: "thermal", cat: "cyber", filters: f({ hue: 180, saturation: 1.4, contrast: 1.1 }) },
  { id: "ice", cat: "cyber", filters: f({ brightness: 1.08, saturation: 0.85, rGain: 0.9, gGain: 1.08, bGain: 1.2 }) },
];

export function filtersEqual(a: Filters, b: Filters) {
  const DEF: Partial<Record<keyof Filters, number>> = { shadowHue: 200, highlightHue: 30, keyStrength: 0.5 };
  const one = (v: number | undefined, k: keyof Filters) => v ?? DEF[k] ?? (k.endsWith("Gain") ? 1 : 0);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Filters>;
  return [...keys].every((k) => Math.abs(one(a[k], k) - one(b[k], k)) < 1e-3);
}

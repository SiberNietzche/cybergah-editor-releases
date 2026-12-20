/**
 * Text colours that read well on the picture behind a text layer: the frame
 * at the playhead is drawn without the text, the area under it is measured,
 * and colours are proposed by their contrast (WCAG ratio) against it.
 */
import type { Clip, Project } from "../types/project";
import { clipKeyed } from "../types/project";

export type RGB = [number, number, number];

/** What the picture under the text looks like. */
export interface Backdrop {
  /** Mean colour (0..255). */
  avg: RGB;
  /** Relative luminance of the mean colour (0..1). */
  lum: number;
  /** Darkest / brightest 10% of the area (relative luminance): a busy picture spans a wide range. */
  lo: number;
  hi: number;
}

export interface ColorPick {
  color: string;
  /** Contrast ratio against the backdrop's mean colour (1..21). */
  ratio: number;
  /** Also give the text an outline in this colour (busy backgrounds). */
  stroke?: string;
  key: "best" | "complement" | "triad1" | "triad2" | "yellow" | "tint";
}

const lin = (c: number) => {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of an sRGB colour. */
export function luminance([r, g, b]: RGB): number {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio of two luminances (1..21). */
export function contrast(l1: number, l2: number): number {
  const [a, b] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (a + 0.05) / (b + 0.05);
}

export function hexToRgb(hex: string): RGB {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
  const n = parseInt(full, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]: RGB): string {
  return `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;
}

function rgbToHsl([r, g, b]: RGB): [number, number, number] {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  h *= 60;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): RGB {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/** A colour of hue `h` and saturation `s` whose lightness gives the most contrast against `bgLum`. */
function readableHue(h: number, s: number, bgLum: number): { rgb: RGB; ratio: number } {
  let best = { rgb: hslToRgb(h, s, 0.5), ratio: 0 };
  // Prefer a lightness that is not black / white (still colourful), unless nothing else reads.
  for (let l = 0.12; l <= 0.9; l += 0.02) {
    const rgb = hslToRgb(h, s, l);
    const ratio = contrast(luminance(rgb), bgLum);
    const score = ratio >= 4.5 ? 100 - Math.abs(l - 0.55) * 40 : ratio;
    const bestScore = best.ratio >= 4.5 ? 100 - Math.abs(rgbToHsl(best.rgb)[2] - 0.55) * 40 : best.ratio;
    if (score > bestScore) best = { rgb, ratio };
  }
  return best;
}

/** Measures a rectangle (canvas pixels) of `canvas`. */
export function measureBackdrop(canvas: HTMLCanvasElement, x: number, y: number, w: number, h: number): Backdrop | null {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(canvas.width, Math.ceil(x + w));
  const y1 = Math.min(canvas.height, Math.ceil(y + h));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  const data = canvas.getContext("2d", { willReadFrequently: true })!.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  let r = 0;
  let g = 0;
  let b = 0;
  const lums: number[] = [];
  const stride = Math.max(1, Math.floor(Math.sqrt((data.length / 4) / 4000))); // ~4000 samples
  let n = 0;
  for (let yy = 0; yy < y1 - y0; yy += stride) {
    for (let xx = 0; xx < x1 - x0; xx += stride) {
      const i = (yy * (x1 - x0) + xx) * 4;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      lums.push(luminance([data[i], data[i + 1], data[i + 2]]));
      n++;
    }
  }
  if (!n) return null;
  lums.sort((a, c) => a - c);
  const avg: RGB = [r / n, g / n, b / n];
  return { avg, lum: luminance(avg), lo: lums[Math.floor(n * 0.1)], hi: lums[Math.min(n - 1, Math.floor(n * 0.9))] };
}

/** True when the picture under the text has both dark and bright parts (an outline helps). */
export const isBusy = (b: Backdrop) => contrast(b.hi, b.lo) > 4;

/** Proposed text colours, most readable first. */
export function suggestColors(b: Backdrop): ColorPick[] {
  const out: ColorPick[] = [];
  const white = contrast(1, b.lum);
  const black = contrast(0, b.lum);
  const best = white >= black ? "#ffffff" : "#000000";
  const opposite = best === "#ffffff" ? "#000000" : "#ffffff";
  const busy = isBusy(b);
  out.push({ key: "best", color: best, ratio: Math.max(white, black), stroke: busy ? opposite : undefined });
  const [h, s] = rgbToHsl(b.avg);
  const sat = Math.max(0.75, s);
  const comp = readableHue((h + 180) % 360, sat, b.lum);
  out.push({ key: "complement", color: rgbToHex(comp.rgb), ratio: comp.ratio, stroke: busy ? opposite : undefined });
  const t1 = readableHue((h + 120) % 360, sat, b.lum);
  out.push({ key: "triad1", color: rgbToHex(t1.rgb), ratio: t1.ratio });
  const t2 = readableHue((h + 240) % 360, sat, b.lum);
  out.push({ key: "triad2", color: rgbToHex(t2.rgb), ratio: t2.ratio });
  // Classic caption yellow reads on dark pictures; on bright ones a deep navy does.
  const yellow = b.lum < 0.45 ? "#ffd400" : "#1b2a6b";
  out.push({ key: "yellow", color: yellow, ratio: contrast(luminance(hexToRgb(yellow)), b.lum), stroke: busy ? opposite : undefined });
  // The picture's own hue, made light or dark enough to read (a calm, matching look).
  const tint = readableHue(h, Math.min(0.6, Math.max(0.35, s)), b.lum);
  out.push({ key: "tint", color: rgbToHex(tint.rgb), ratio: tint.ratio });
  return out;
}

/** Readability of a text colour on the backdrop: "good" (≥4.5), "fair" (≥3) or "poor". */
export function readability(color: string, b: Backdrop): { ratio: number; level: "good" | "fair" | "poor" } {
  const ratio = contrast(luminance(hexToRgb(color)), b.lum);
  return { ratio, level: ratio >= 4.5 ? "good" : ratio >= 3 ? "fair" : "poor" };
}

/**
 * Where a text layer sits at clip-local `local`, in project pixels (an
 * estimate from the font metrics; the layer's own box, padded a little).
 */
export function textBox(project: Project, clip: Clip, local: number): { x: number; y: number; w: number; h: number } | null {
  const st = clip.text;
  if (!st) return null;
  const { width: W, height: H } = project.settings;
  const k = clipKeyed(clip, local);
  const g = document.createElement("canvas").getContext("2d")!;
  g.font = `${st.italic ? "italic " : ""}${st.bold ? 700 : 400} ${st.fontSize}px ${st.fontFamily}`;
  const lines = (st.content || " ").split("\n");
  let w = Math.max(...lines.map((l) => g.measureText(l).width), st.shape?.w ?? 0, st.fontSize);
  let h = Math.max(st.fontSize * 1.2 * lines.length, st.shape?.h ?? 0);
  w = w * k.s + st.fontSize * 0.5;
  h = h * k.s + st.fontSize * 0.3;
  return { x: W / 2 + k.x - w / 2, y: H / 2 + k.y - h / 2, w, h };
}

/**
 * Per-letter / per-word text animations (typewriter, letter pops, wave,
 * karaoke, word-by-word captions…). Drawn by `drawText` in render.ts; the
 * export renders animated text clips frame by frame with the same code
 * (lib/actions.ts → export.rs image sequence), so both match exactly.
 */
import type { Clip, TextAnim, TextStyle } from "../types/project";
import { MARQUEE_ANIMS, bounceOut } from "../types/project";

/** State of one glyph. Offsets / blur are in canvas pixels. */
export interface GlyphState {
  alpha: number;
  dx: number;
  dy: number;
  s: number;
  rot: number;
  blur: number;
  hidden: boolean;
  /** Replacement fill colour (rainbow, karaoke). */
  color?: string;
  /** Replacement character (decode). */
  glyph?: string;
  /** Glow strength multiplier (glow pulse). */
  glow?: number;
  /** Draw a highlight box behind this glyph's word. */
  box?: boolean;
}

const BASE: GlyphState = { alpha: 1, dx: 0, dy: 0, s: 1, rot: 0, blur: 0, hidden: false };

const c01 = (x: number) => Math.min(1, Math.max(0, x));
const eOut = (u: number) => 1 - (1 - c01(u)) ** 3;
const eIn = (u: number) => c01(u) ** 3;
const back = (u: number) => 1 + 2.70158 * (c01(u) - 1) ** 3 + 1.70158 * (c01(u) - 1) ** 2;
/** Stable pseudo-random 0..1. */
export const rand = (a: number, b: number) => {
  const x = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return x - Math.floor(x);
};
const DECODE = "ABCDEFGHIJKLMNOPRSTUVYZ0123456789#$%&*+=?";

/** Stagger: progress of item `i` of `n` when the whole animation is at `p`. */
function stagger(p: number, i: number, n: number, g = 0.6): number {
  if (n <= 1) return c01(p);
  return c01((p - (g * i) / (n - 1)) / (1 - g));
}

/** True when the clip has a text animation (the export draws it frame by frame). */
export const hasTextAnim = (clip: Clip) => !!(clip.textAnim && (clip.textAnim.in || clip.textAnim.out || clip.textAnim.loop));

/** True when the clip draws per glyph (scrolling alone moves the whole block). */
export const hasGlyphAnim = (clip: Clip) =>
  !!(clip.textAnim && (clip.textAnim.in || clip.textAnim.out || (clip.textAnim.loop && !MARQUEE_ANIMS.has(clip.textAnim.loop.type))));

/**
 * Scrolling text: where the block's centre is (canvas px, frame coordinates) at
 * clip-local `local`. One pass across the frame per clip length at speed 1,
 * entering just outside one edge and leaving past the other, at an even pace.
 * `bw`/`bh` = the block's size on the canvas. Null when the clip doesn't scroll.
 */
export function marqueeShift(clip: Clip, local: number, cw: number, ch: number, bw: number, bh: number): { x?: number; y?: number } | null {
  const loop = clip.textAnim?.loop;
  if (!loop || !MARQUEE_ANIMS.has(loop.type)) return null;
  const D = Math.max(0.05, clip.duration);
  const L = Math.min(Math.max(0, local), D);
  const passes = Math.max(0.05, loop.speed || 1);
  const u = (L / D) * passes;
  // The very end stays past the far edge (no jump back to the start on the last frame).
  const p = L >= D - 1e-9 ? 1 : u - Math.floor(u);
  switch (loop.type) {
    case "marquee-left":
      return { x: cw + bw / 2 - p * (cw + bw) };
    case "marquee-right":
      return { x: -bw / 2 + p * (cw + bw) };
    default:
      return { y: ch + bh / 2 - p * (ch + bh) };
  }
}

/**
 * Glyph state at clip-local `local`. `i`/`n` = glyph index / count (spaces excluded),
 * `w`/`nw` = word index / count, `size` = font size in canvas px.
 */
export function glyphState(a: TextAnim, D: number, local: number, i: number, n: number, w: number, nw: number, size: number): GlyphState {
  const st: GlyphState = { ...BASE };
  const L = Math.min(Math.max(0, local), D);
  if (a.in) {
    const d = Math.min(Math.max(0.05, a.in.duration), D);
    const p = L / d;
    if (p < 1) applyIn(st, a.in.type, p, i, n, w, nw, size, L);
  }
  if (a.out) {
    const d = Math.min(Math.max(0.05, a.out.duration), D);
    const q = (L - (D - d)) / d;
    if (q > 0) applyOut(st, a.out.type, q, i, n, w, nw, size, L);
  }
  if (a.loop) applyLoop(st, a, L, D, i, w, nw, size);
  return st;
}

function applyIn(st: GlyphState, type: NonNullable<TextAnim["in"]>["type"], p: number, i: number, n: number, w: number, nw: number, size: number, L: number) {
  const byWord = type.startsWith("words-");
  const c = byWord ? stagger(p, w, nw, 0.7) : stagger(p, i, n);
  switch (type) {
    case "typewriter":
      st.hidden = i >= Math.floor(c01(p) * n + 1e-9);
      return;
    case "letters-fade":
    case "words-fade":
      st.alpha *= eOut(c);
      return;
    case "letters-pop":
    case "words-pop":
      st.s *= Math.max(0, back(c));
      st.alpha *= c01(c * 3);
      return;
    case "letters-drop":
      st.dy -= 1.2 * size * (1 - bounceOut(c));
      st.alpha *= c01(c * 4);
      return;
    case "letters-rise":
    case "words-rise":
      st.dy += 0.6 * size * (1 - eOut(c));
      st.alpha *= c;
      return;
    case "letters-spin":
      st.rot -= 180 * (1 - eOut(c));
      st.s *= eOut(c);
      st.alpha *= c;
      return;
    case "letters-zoom":
      st.s *= 3 - 2 * eOut(c);
      st.alpha *= c;
      return;
    case "letters-blur":
      st.blur += 0.25 * size * (1 - c);
      st.alpha *= c;
      return;
    case "letters-slide":
      st.dx += 0.8 * size * (1 - eOut(c));
      st.alpha *= c;
      return;
    case "decode": {
      const cc = stagger(p, i, n, 0.8);
      if (cc < 1) st.glyph = DECODE[Math.floor(rand(i, Math.floor(L * 20)) * DECODE.length)];
      st.alpha *= c01(cc * 5);
      return;
    }
  }
}

function applyOut(st: GlyphState, type: NonNullable<TextAnim["out"]>["type"], q: number, i: number, n: number, w: number, nw: number, size: number, L: number) {
  const byWord = type.startsWith("words-");
  const c = byWord ? stagger(q, w, nw, 0.7) : stagger(q, i, n);
  switch (type) {
    case "typewriter":
      // Deletes from the end.
      if (i >= n - Math.floor(c01(q) * n + 1e-9)) st.hidden = true;
      return;
    case "letters-fade":
    case "words-fade":
      st.alpha *= 1 - c;
      return;
    case "letters-pop":
    case "words-pop":
      st.s *= Math.max(0, 1 - eIn(c)) * (1 + 0.3 * Math.sin(c * Math.PI));
      st.alpha *= c01((1 - c) * 3);
      return;
    case "letters-drop":
      st.dy += 1.2 * size * eIn(c);
      st.alpha *= 1 - c;
      return;
    case "letters-rise":
      st.dy -= 0.6 * size * eIn(c);
      st.alpha *= 1 - c;
      return;
    case "letters-spin":
      st.rot += 180 * eIn(c);
      st.s *= 1 - eIn(c);
      return;
    case "letters-zoom":
      st.s *= 1 + 2 * eIn(c);
      st.alpha *= 1 - c;
      return;
    case "letters-blur":
      st.blur += 0.25 * size * c;
      st.alpha *= 1 - c;
      return;
    case "letters-slide":
      st.dx -= 0.8 * size * eIn(c);
      st.alpha *= 1 - c;
      return;
    case "decode": {
      const cc = stagger(q, i, n, 0.8);
      if (cc > 0) st.glyph = DECODE[Math.floor(rand(i + 7, Math.floor(L * 20)) * DECODE.length)];
      st.alpha *= c01((1 - cc) * 5);
      return;
    }
  }
}

/** Index of the word being spoken at `L` when words share the clip evenly. */
export function currentWord(L: number, D: number, nw: number): number {
  return Math.min(nw - 1, Math.max(0, Math.floor((L / Math.max(0.05, D)) * nw)));
}

function applyLoop(st: GlyphState, a: TextAnim, L: number, D: number, i: number, w: number, nw: number, size: number) {
  const loop = a.loop!;
  const sp = loop.speed || 1;
  const tau = 2 * Math.PI;
  switch (loop.type) {
    case "wave":
      st.dy -= 0.12 * size * Math.sin(tau * ((L * sp) / 1.2 - i / 8));
      return;
    case "bounce":
      st.dy -= 0.18 * size * Math.abs(Math.sin(Math.PI * ((L * sp) / 0.8 - i / 10)));
      return;
    case "jitter": {
      const f = Math.floor(L * 12 * sp);
      st.dx += 0.06 * size * (rand(i, f) - 0.5);
      st.dy += 0.06 * size * (rand(i + 31, f) - 0.5);
      return;
    }
    case "rainbow":
      st.color = `hsl(${Math.round((((i * 25 + L * 120 * sp) % 360) + 360) % 360)}, 90%, 62%)`;
      return;
    case "glow-pulse":
      st.glow = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin((tau * L * sp) / 1.2));
      return;
    case "flicker":
      if (rand(i, Math.floor(L * 10 * sp)) < 0.15) st.alpha *= 0.25;
      return;
    case "swing":
      st.rot += 12 * Math.sin(tau * ((L * sp) / 1.4 - i / 10));
      return;
    case "karaoke":
      if (w <= currentWord(L, D, nw)) st.color = a.color || "#ffd400";
      return;
    case "highlight":
      if (w === currentWord(L, D, nw)) st.box = true;
      return;
    case "word-by-word": {
      const cur = currentWord(L, D, nw);
      if (w !== cur) {
        st.hidden = true;
        return;
      }
      const t0 = (cur / nw) * D;
      st.s *= Math.max(0, back(c01((L - t0) / 0.15)));
      return;
    }
  }
}

/** Glyph layout of a text style at a given font size (cached). */
export interface Layout {
  lines: { chars: { ch: string; x: number; w: number; word: number; idx: number }[]; width: number }[];
  glyphs: number;
  words: number;
}

const layoutCache = new WeakMap<TextStyle, Map<string, Layout>>();

/** Lays out the glyphs (x = left edge relative to the line start) with the font already set on `ctx`. */
export function layoutText(ctx: CanvasRenderingContext2D, st: TextStyle, content: string, key: string): Layout {
  let m = layoutCache.get(st);
  if (!m) layoutCache.set(st, (m = new Map()));
  const k = `${key}|${content}`;
  const hit = m.get(k);
  if (hit) return hit;
  let idx = 0;
  let word = -1;
  let inWord = false;
  const lines = content.split("\n").map((line) => {
    const chars = Array.from(line);
    let prefix = "";
    const out: Layout["lines"][number]["chars"] = [];
    let x0 = 0;
    for (const ch of chars) {
      const x1 = ctx.measureText(prefix + ch).width;
      const space = /\s/.test(ch);
      if (!space && !inWord) word++;
      inWord = !space;
      out.push({ ch, x: x0, w: x1 - x0, word: space ? -1 : word, idx: space ? -1 : idx++ });
      prefix += ch;
      x0 = x1;
    }
    inWord = false;
    return { chars: out, width: ctx.measureText(line).width };
  });
  const lay = { lines, glyphs: idx, words: word + 1 };
  if (m.size > 30) m.clear();
  m.set(k, lay);
  return lay;
}

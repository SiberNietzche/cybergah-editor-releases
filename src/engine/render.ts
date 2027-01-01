import type { Clip, Filters, Mask, MediaItem, Project, Shape } from "../types/project";
import { clipEnd, fitSize, maskActive, zoomFactor } from "../types/project";
import { applyRevealClip, centerTransitions, computeTails, exitState, tailAlpha, tailMotion, tailShade, transitionState } from "./transitions";
import { stretchX, stretchY } from "../lib/clipsize";
import { drawFx, effectState, type EffectState } from "./effects";
import { keyRow, keySpec, toneActive, toneTables } from "./colortools";
import { motionAt, NO_MOTION, type MotionState } from "./motion";
import { currentWord, glyphState, hasGlyphAnim, layoutText, marqueeShift, type GlyphState } from "./textanim";

/** Fits w×h inside cw×ch (contain). */
export function contain(w: number, h: number, cw: number, ch: number) {
  if (!w || !h) return { w: cw, h: ch };
  const r = Math.min(cw / w, ch / h);
  return { w: w * r, h: h * r };
}

/** CSS filter string equivalent to the FFmpeg chain built in export.rs. */
export function cssFilter(f: Filters, pxScale: number, keyLinear = false): string {
  const parts: string[] = [];
  // White balance gains first (export: colorchannelmixer ahead of the rest).
  const gr = f.rGain ?? 1;
  const gg = f.gGain ?? 1;
  const gb = f.bGain ?? 1;
  if (Math.abs(gr - 1) > 1e-3 || Math.abs(gg - 1) > 1e-3 || Math.abs(gb - 1) > 1e-3) parts.push(`url(#${gainFilter(gr, gg, gb)})`);
  if (Math.abs(f.brightness - 1) > 1e-3) parts.push(`brightness(${f.brightness})`);
  if (Math.abs(f.contrast - 1) > 1e-3) parts.push(`contrast(${f.contrast})`);
  if (Math.abs(f.saturation - 1) > 1e-3) parts.push(`saturate(${f.saturation})`);
  if (Math.abs(f.hue) > 0.01) parts.push(`hue-rotate(${f.hue}deg)`);
  if (f.grayscale > 0.001) parts.push(`grayscale(${f.grayscale})`);
  if (f.sepia > 0.001) parts.push(`sepia(${f.sepia})`);
  if (f.blur > 0.05) parts.push(`blur(${f.blur * pxScale}px)`);
  // Colour tools come last, as in the export (lutrgb, then the key matrix).
  if (toneActive(f)) parts.push(`url(#${toneFilter(f)})`);
  const key = keyLinear ? keyRow(f) : null;
  if (key) parts.push(`url(#${svgFilter(`key_${key.join("_")}`, [["feColorMatrix", { type: "matrix", values: `1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  ${key.join(" ")} 0` }]])})`);
  return parts.length ? parts.join(" ") : "none";
}

function toneFilter(f: Filters): string {
  const [r, g, b] = toneTables(f);
  const fn = (t: number[]) => ({ type: "table", tableValues: t.join(" ") });
  return svgFilter(`tone_${r.join(",")}|${g.join(",")}|${b.join(",")}`, [["feComponentTransfer", {}, [["feFuncR", fn(r)], ["feFuncG", fn(g)], ["feFuncB", fn(b)]]]]);
}

type SvgNode = [string, Record<string, string | number>, SvgNode[]?];

/** A cached SVG filter (by `key`) in the hidden <svg>; returns its id. */
export function svgFilter(key: string, nodes: SvgNode[]): string {
  let id = gainIds.get(key);
  if (id) return id;
  id = `ksvg-${gainIds.size}`;
  const svg = filterHost();
  const ns = "http://www.w3.org/2000/svg";
  const f = document.createElementNS(ns, "filter");
  f.id = id;
  f.setAttribute("color-interpolation-filters", "sRGB");
  f.setAttribute("x", "0");
  f.setAttribute("y", "0");
  f.setAttribute("width", "1");
  f.setAttribute("height", "1");
  const add = (parent: Element, [tag, attrs, kids]: SvgNode) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    for (const kid of kids ?? []) add(el, kid);
    parent.appendChild(el);
  };
  for (const n of nodes) add(f, n);
  svg.appendChild(f);
  gainIds.set(key, id);
  return id;
}

function filterHost(): SVGSVGElement {
  let svg = document.getElementById("kurgu-svg-filters") as SVGSVGElement | null;
  if (!svg) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    el.id = "kurgu-svg-filters";
    el.setAttribute("width", "0");
    el.setAttribute("height", "0");
    el.style.position = "absolute";
    document.body.appendChild(el);
    svg = el;
  }
  return svg;
}

/**
 * Per-channel gains as an SVG colour-matrix filter (canvas `filter: url(#…)`).
 * Created once per distinct value and kept in a hidden <svg>.
 */
const gainIds = new Map<string, string>();
function gainFilter(r: number, g: number, b: number): string {
  const key = `${r.toFixed(3)}_${g.toFixed(3)}_${b.toFixed(3)}`;
  let id = gainIds.get(key);
  if (id) return id;
  id = `kgain-${gainIds.size}`;
  let svg = document.getElementById("kurgu-svg-filters") as SVGSVGElement | null;
  if (!svg) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    el.id = "kurgu-svg-filters";
    el.setAttribute("width", "0");
    el.setAttribute("height", "0");
    el.style.position = "absolute";
    document.body.appendChild(el);
    svg = el;
  }
  const f = document.createElementNS("http://www.w3.org/2000/svg", "filter");
  f.id = id;
  f.setAttribute("color-interpolation-filters", "sRGB");
  const m = document.createElementNS("http://www.w3.org/2000/svg", "feColorMatrix");
  m.setAttribute("type", "matrix");
  m.setAttribute("values", `${r} 0 0 0 0  0 ${g} 0 0 0  0 0 ${b} 0 0  0 0 0 1 0`);
  f.appendChild(m);
  svg.appendChild(f);
  gainIds.set(key, id);
  return id;
}

/** Natural pixel size of a canvas image source. */
function naturalSize(src: CanvasImageSource): { w: number; h: number } {
  if (src instanceof HTMLVideoElement) return { w: src.videoWidth, h: src.videoHeight };
  if (src instanceof HTMLImageElement) return { w: src.naturalWidth, h: src.naturalHeight };
  const s = src as { width: number; height: number };
  return { w: s.width, h: s.height };
}

/** Opacity multiplier from the clip's fade in/out at timeline time `t`. */
export function fadeAlpha(c: Clip, t: number): number {
  const local = t - c.start;
  let a = 1;
  if (c.fadeIn > 0 && local < c.fadeIn) a = Math.min(a, local / c.fadeIn);
  const rem = clipEnd(c) - t;
  if (c.fadeOut > 0 && rem < c.fadeOut) a = Math.min(a, rem / c.fadeOut);
  return Math.max(0, Math.min(1, a));
}

/**
 * Loudness multiplier from the clip's fades. The fade-out is squared (`afade` curve "qua" in
 * the export): a straight line sounds unchanged for most of its length, then drops at the end.
 */
export function fadeGain(c: Clip, t: number): number {
  const local = t - c.start;
  const rem = clipEnd(c) - t;
  let a = 1;
  if (c.fadeIn > 0 && local < c.fadeIn) a = Math.min(a, local / c.fadeIn);
  a = Math.max(0, a);
  if (c.fadeOut > 0 && rem < c.fadeOut) a *= (Math.max(0, rem) / c.fadeOut) ** 2;
  return a;
}

export const isActive = (c: Clip, t: number) => t >= c.start && t < clipEnd(c);

/** Callout shapes (arrows, boxes…) centred on the origin; sizes in project px × k. */
export function drawShape(ctx: CanvasRenderingContext2D, sh: Shape, k: number, shadow: boolean) {
  const w = sh.w * k;
  const h = sh.h * k;
  const lw = Math.max(1, sh.stroke * k);
  ctx.save();
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = sh.color;
  ctx.fillStyle = sh.color;
  if (shadow) {
    ctx.shadowColor = "rgba(0,0,0,0.45)";
    ctx.shadowBlur = lw * 1.5;
    ctx.shadowOffsetY = lw * 0.4;
  }
  const head = (x: number, y: number, ang: number) => {
    const s = Math.min(h * 0.5, Math.max(lw * 3, w * 0.18));
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(ang + Math.PI * 0.82) * s, y + Math.sin(ang + Math.PI * 0.82) * s);
    ctx.lineTo(x, y);
    ctx.lineTo(x + Math.cos(ang - Math.PI * 0.82) * s, y + Math.sin(ang - Math.PI * 0.82) * s);
    ctx.stroke();
  };
  const x0 = -w / 2;
  const x1 = w / 2;
  ctx.beginPath();
  switch (sh.kind) {
    case "arrow":
      ctx.moveTo(x0, 0);
      ctx.lineTo(x1, 0);
      ctx.stroke();
      head(x1, 0, 0);
      break;
    case "arrow2":
      ctx.moveTo(x0, 0);
      ctx.lineTo(x1, 0);
      ctx.stroke();
      head(x1, 0, 0);
      head(x0, 0, Math.PI);
      break;
    case "curve": {
      ctx.moveTo(x0, h / 2 - lw);
      ctx.quadraticCurveTo(0, -h / 2, x1, h / 2 - lw);
      ctx.stroke();
      // Tangent at the end of the quadratic: direction from control point to end.
      head(x1, h / 2 - lw, Math.atan2(h / 2 - lw + h / 2, x1));
      break;
    }
    case "rect":
      ctx.strokeRect(x0, -h / 2, w, h);
      break;
    case "round":
      ctx.roundRect(x0, -h / 2, w, h, Math.min(w, h) * 0.22);
      ctx.stroke();
      break;
    case "ellipse":
      ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case "highlight":
      ctx.globalAlpha *= 0.38;
      ctx.roundRect(x0, -h / 2, w, h, Math.min(w, h) * 0.12);
      ctx.fill();
      break;
    case "check":
      ctx.moveTo(x0, 0);
      ctx.lineTo(x0 + w * 0.35, h / 2);
      ctx.lineTo(x1, -h / 2);
      ctx.stroke();
      break;
    case "cross":
      ctx.moveTo(x0, -h / 2);
      ctx.lineTo(x1, h / 2);
      ctx.moveTo(x1, -h / 2);
      ctx.lineTo(x0, h / 2);
      ctx.stroke();
      break;
    case "underline": {
      // Hand-drawn swoosh.
      ctx.moveTo(x0, 0);
      ctx.bezierCurveTo(x0 + w * 0.3, -h / 2, x0 + w * 0.6, h / 2, x1, -h * 0.1);
      ctx.stroke();
      break;
    }
    case "bracket":
      ctx.moveTo(x0 + w * 0.25, -h / 2);
      ctx.lineTo(x0, -h / 2);
      ctx.lineTo(x0, h / 2);
      ctx.lineTo(x0 + w * 0.25, h / 2);
      ctx.moveTo(x1 - w * 0.25, -h / 2);
      ctx.lineTo(x1, -h / 2);
      ctx.lineTo(x1, h / 2);
      ctx.lineTo(x1 - w * 0.25, h / 2);
      ctx.stroke();
      break;
    case "star": {
      const R = Math.min(w, h) / 2;
      for (let i = 0; i < 10; i++) {
        const r = i % 2 ? R * 0.45 : R;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      ctx.closePath();
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/** Optional animation state for `drawText`. */
export interface TextDrawAnim {
  /** Layer motion (motion.ts), applied around the text's own position. */
  motion?: MotionState;
  /** Clip-local time for per-letter animations (textanim.ts). */
  local?: number;
}

/**
 * Draws a text clip. `k` converts project pixels to canvas pixels.
 * Used by the live preview and to rasterize text layers for export, so the
 * exported text is pixel-identical to the preview.
 */
export function drawText(ctx: CanvasRenderingContext2D, clip: Clip, canvasW: number, canvasH: number, k: number, anim?: TextDrawAnim) {
  const st = clip.text;
  if (!st || (!st.content && !st.shape)) return;
  const tr = clip.transform;
  const m = anim?.motion ?? NO_MOTION;
  const size = st.fontSize * k;
  ctx.save();
  let cx = canvasW / 2 + (tr.x + m.dx) * k;
  let cy = canvasH / 2 + (tr.y + m.dy) * k;
  if (anim?.local !== undefined && clip.textAnim?.loop) {
    // Scrolling text: the block crosses the frame at an even pace (its own x / y is replaced).
    ctx.font = `${st.italic ? "italic " : ""}${st.bold ? 700 : 400} ${size}px ${st.fontFamily}`;
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(st.letterSpacing ?? 0) * k}px`;
    const ls = st.content ? st.content.split("\n") : [];
    const pad = st.background ? size * 0.6 : 0;
    let bw = Math.max(1, ...ls.map((l) => ctx.measureText(l).width)) + pad;
    let bh = size * 1.2 * Math.max(1, ls.length) + pad;
    if (st.shape) {
      bw = Math.max(bw, st.shape.w * k);
      bh = Math.max(bh, st.shape.h * k);
    }
    const sh = marqueeShift(clip, anim.local, canvasW, canvasH, bw * tr.scale * stretchX(tr) * m.sx, bh * tr.scale * stretchY(tr) * m.sy);
    if (sh?.x !== undefined) cx = sh.x;
    if (sh?.y !== undefined) cy = sh.y;
  }
  ctx.translate(cx, cy);
  ctx.rotate(((tr.rotation + m.rot) * Math.PI) / 180);
  ctx.scale(tr.scale * stretchX(tr) * m.sx, tr.scale * stretchY(tr) * m.sy);
  if (m.alpha < 1) ctx.globalAlpha *= m.alpha;
  if (st.shape) drawShape(ctx, st.shape, k, st.shadow);
  if (!st.content) {
    ctx.restore();
    return;
  }
  const ta = anim?.local !== undefined && hasGlyphAnim(clip) ? clip.textAnim! : null;
  let content = st.content;
  // Word-by-word captions show one word at a time, centred.
  let soloWord = -1;
  let wordCount = 0;
  if (ta?.loop?.type === "word-by-word") {
    const words = st.content.split(/\s+/).filter(Boolean);
    wordCount = words.length;
    if (words.length) {
      soloWord = currentWord(Math.min(Math.max(0, anim!.local!), clip.duration), clip.duration, words.length);
      content = words[soloWord];
    }
  }
  ctx.font = `${st.italic ? "italic " : ""}${st.bold ? 700 : 400} ${size}px ${st.fontFamily}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = ta ? "left" : st.align;
  // Canvas letter spacing is in device pixels; scale it with the text.
  (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(st.letterSpacing ?? 0) * k}px`;
  const lines = content.split("\n");
  const lineH = size * 1.2;
  const widths = lines.map((l) => ctx.measureText(l).width);
  const blockW = Math.max(...widths, 1);
  const blockH = lineH * lines.length;
  const xFor = () => (st.align === "left" ? -blockW / 2 : st.align === "right" ? blockW / 2 : 0);

  if (st.background) {
    const pad = size * 0.3;
    ctx.fillStyle = st.background;
    const r = size * 0.18;
    const x = -blockW / 2 - pad;
    const y = -blockH / 2 - pad * 0.6;
    const w = blockW + pad * 2;
    const h = blockH + pad * 1.2;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }

  const gradient = (dy: number): string | CanvasGradient => {
    if (!st.color2) return st.color;
    const g = ctx.createLinearGradient(0, -blockH / 2 - dy, 0, blockH / 2 - dy);
    g.addColorStop(0.15, st.color);
    g.addColorStop(0.9, st.color2);
    return g;
  };

  if (ta) {
    drawGlyphs(ctx, clip, st, ta, content, widths, blockW, blockH, lineH, size, k, anim!.local!, soloWord, wordCount, gradient);
    ctx.restore();
    return;
  }

  const fill = gradient(0);
  lines.forEach((line, i) => {
    const y = -blockH / 2 + lineH * (i + 0.5);
    const x = xFor();
    if (st.glow) {
      // Two blurred passes give a soft neon halo.
      ctx.shadowOffsetY = 0;
      ctx.shadowColor = st.glow;
      ctx.fillStyle = st.glow;
      for (const blur of [size * 0.45, size * 0.18]) {
        ctx.shadowBlur = blur;
        ctx.fillText(line, x, y);
      }
      ctx.shadowColor = "transparent";
    } else if (st.shadow) {
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = size * 0.12;
      ctx.shadowOffsetY = size * 0.04;
    }
    if (st.strokeWidth > 0) {
      ctx.lineJoin = "round";
      ctx.miterLimit = 2;
      ctx.lineWidth = st.strokeWidth * k * 2;
      ctx.strokeStyle = st.strokeColor;
      ctx.strokeText(line, x, y);
      ctx.shadowColor = "transparent";
    }
    ctx.fillStyle = fill;
    ctx.fillText(line, x, y);
    ctx.shadowColor = "transparent";
  });
  ctx.restore();
}

/** Per-glyph drawing for animated text (same look as the line drawing above). */
function drawGlyphs(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  st: NonNullable<Clip["text"]>,
  ta: NonNullable<Clip["textAnim"]>,
  content: string,
  widths: number[],
  blockW: number,
  blockH: number,
  lineH: number,
  size: number,
  k: number,
  local: number,
  soloWord: number,
  wordCount: number,
  gradient: (dy: number) => string | CanvasGradient,
) {
  const lay = layoutText(ctx, st, content, `${size.toFixed(2)}|${k.toFixed(4)}|${ctx.font}`);
  const D = Math.max(0.05, clip.duration);
  type G = { ch: string; x: number; y: number; w: number; s: GlyphState; word: number };
  const gl: G[] = [];
  lay.lines.forEach((ln, li) => {
    const lw = widths[li];
    const x0 = st.align === "left" ? -blockW / 2 : st.align === "right" ? blockW / 2 - lw : -lw / 2;
    const y = -blockH / 2 + lineH * (li + 0.5);
    for (const c of ln.chars) {
      if (c.idx < 0) continue;
      const word = soloWord >= 0 ? soloWord : c.word;
      const nw = soloWord >= 0 ? wordCount : lay.words;
      const s = glyphState(ta, D, local, c.idx, lay.glyphs, word, nw, size);
      if (s.hidden || s.alpha <= 0.002 || s.s <= 0.001) continue;
      gl.push({ ch: s.glyph ?? c.ch, x: x0 + c.x, y, w: c.w, s, word: c.word });
    }
  });
  const base = ctx.globalAlpha;
  const each = (fn: (g: G) => void) => {
    for (const g of gl) {
      ctx.save();
      ctx.globalAlpha = base * g.s.alpha;
      ctx.translate(g.x + g.w / 2 + g.s.dx, g.y + g.s.dy);
      if (g.s.rot) ctx.rotate((g.s.rot * Math.PI) / 180);
      if (g.s.s !== 1) ctx.scale(g.s.s, g.s.s);
      if (g.s.blur > 0.3) ctx.filter = `blur(${g.s.blur.toFixed(1)}px)`;
      fn(g);
      ctx.restore();
    }
  };
  // Highlight box behind the current word (one box per word).
  const boxed = new Map<number, { x0: number; x1: number; y: number }>();
  for (const g of gl) {
    if (!g.s.box) continue;
    const b = boxed.get(g.word);
    if (b) b.x1 = Math.max(b.x1, g.x + g.w);
    else boxed.set(g.word, { x0: g.x, x1: g.x + g.w, y: g.y });
  }
  for (const b of boxed.values()) {
    const pad = size * 0.14;
    ctx.save();
    ctx.fillStyle = ta.color || "#ffd400";
    ctx.beginPath();
    ctx.roundRect(b.x0 - pad, b.y - size * 0.62, b.x1 - b.x0 + pad * 2, size * 1.24, size * 0.2);
    ctx.fill();
    ctx.restore();
  }
  // Glow, then stroke, then fill — as the line drawing does.
  const glowCol = st.glow ?? (gl.some((g) => g.s.glow !== undefined) ? st.color : null);
  if (glowCol) {
    each((g) => {
      const amt = g.s.glow ?? 1;
      ctx.shadowOffsetY = 0;
      ctx.shadowColor = glowCol;
      ctx.fillStyle = glowCol;
      for (const blur of [size * 0.45 * amt, size * 0.18 * amt]) {
        ctx.shadowBlur = blur;
        ctx.fillText(g.ch, -g.w / 2, 0);
      }
    });
  }
  const shadow = !st.glow && st.shadow;
  const setShadow = () => {
    ctx.shadowColor = "rgba(0,0,0,0.55)";
    ctx.shadowBlur = size * 0.12;
    ctx.shadowOffsetY = size * 0.04;
  };
  if (st.strokeWidth > 0) {
    each((g) => {
      if (shadow) setShadow();
      ctx.lineJoin = "round";
      ctx.miterLimit = 2;
      ctx.lineWidth = st.strokeWidth * k * 2;
      ctx.strokeStyle = st.strokeColor;
      ctx.strokeText(g.ch, -g.w / 2, 0);
    });
  }
  each((g) => {
    if (shadow && st.strokeWidth <= 0) setShadow();
    ctx.fillStyle = g.s.color ?? gradient(g.y + g.s.dy);
    ctx.fillText(g.ch, -g.w / 2, 0);
  });
}

export type SourceLookup = (clip: Clip, media?: MediaItem) => CanvasImageSource | null;

/** Composites the frame at time `t` onto `ctx` (canvas size = ctx.canvas). */
export function renderFrame(ctx: CanvasRenderingContext2D, input: Project, t: number, source: SourceLookup) {
  // Entry transitions straddle the cut (half before, half after it).
  const project = centerTransitions(input);
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  const k = cw / project.settings.width;
  ctx.save();
  // Layers are usually drawn much smaller than their source (a 512 px sticker,
  // a 4K photo in a ~700 px preview): the default "low" smoothing skips pixels and
  // leaves jagged edges. "high" filters them properly; it runs on the GPU.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.globalAlpha = 1;
  ctx.filter = "none";
  ctx.fillStyle = project.settings.background || "#000";
  ctx.fillRect(0, 0, cw, ch);

  const tails = computeTails(project);

  for (let ti = project.tracks.length - 1; ti >= 0; ti--) {
    const track = project.tracks[ti];
    if (track.hidden || track.kind === "audio") continue;
    // Later clips draw over earlier ones, so an incoming transition covers the outgoing tail.
    const ordered = [...track.clips].sort((a, b) => a.start - b.start);
    for (const clip of ordered) {
      const tail = tails.get(clip.id);
      const end = clipEnd(clip);
      const inTail = !!tail && t >= end && t < end + tail.tail;
      if (!isActive(clip, t) && !inTail) continue;
      const tr0 = transitionState(clip, t);
      const ex = exitState(clip, Math.min(t, end - 1e-6));
      // The outgoing tail's own motion (push / whip / zoom-through) folds into the transition state.
      const tm = inTail && tail ? tailMotion(tail, t - end) : null;
      const tr = tm
        ? { ...tr0, dx: tr0.dx + tm.dx, dy: tr0.dy + tm.dy, scale: tr0.scale * tm.scale, alpha: tr0.alpha * tm.alpha, blur: tr0.blur + tm.blur }
        : tr0;
      const local = Math.min(t, end - 1e-6) - clip.start;
      // Entry / exit / loop animations and keyframes (motion.ts; the export runs the same expressions).
      const mo = clip.kind === "effect" ? NO_MOTION : motionAt(clip, local, project.settings.width, project.settings.height);
      const alpha =
        clip.transform.opacity *
        fadeAlpha(clip, Math.min(t, end - 1e-6)) *
        tr.alpha *
        ex.alpha *
        mo.alpha *
        (inTail && tail ? tailAlpha(tail, t - end) : 1);
      // A clip with a fade-out is fully transparent once it ends (matches the export).
      if (inTail && clip.fadeOut > 0) continue;
      if (alpha <= 0.001) continue;
      ctx.globalAlpha = alpha;
      const fx0 = effectState(clip, t);
      const fx = tr.blur > 0 ? { ...fx0, blur: fx0.blur + tr.blur } : fx0;
      const unitPx = Math.min(cw, ch);

      if (clip.kind === "effect") {
        drawEffectLayer(ctx, clip, fx, alpha, cssFilter(clip.filters, k, true), unitPx, activeMask(clip, t));
        continue;
      }

      // Motion offsets include the position keyframes (offset from the base transform).
      // Text draws its motion itself, around its own position.
      const isText = clip.kind === "text";
      let offX = tr.dx * cw + fx.dx * cw + ex.dx * cw + (isText ? 0 : mo.dx * k);
      let offY = tr.dy * ch + fx.dy * ch + ex.dy * ch + (isText ? 0 : mo.dy * k);
      // Zoom move: scales toward its focus point (export: same terms on the overlay).
      const zf = zoomFactor(clip, Math.min(t, end - 1e-6) - clip.start);
      const zoomShift = (lw: number, lh: number) => {
        if (!clip.zoom || Math.abs(zf - 1) < 1e-6) return;
        offX -= clip.zoom.fx * lw * (1 - 1 / zf);
        offY -= clip.zoom.fy * lh * (1 - 1 / zf);
      };

      if (clip.kind === "text") {
        // Export composites text as a full-frame layer: transitions and motion
        // effects act on the whole frame.
        const fs = tr.scale * fx.scale * ex.scale * zf;
        zoomShift(cw * fs, ch * fs);
        ctx.save();
        ctx.filter = fx.blur > 0 ? `blur(${(fx.blur * unitPx).toFixed(2)}px)` : "none";
        ctx.translate(cw / 2 + offX + fx.pan * cw * fs, ch / 2 + offY);
        ctx.rotate((fx.rot * Math.PI) / 180);
        ctx.scale(fx.mirror ? -fs : fs, fs);
        ctx.translate(-cw / 2, -ch / 2);
        applyRevealClip(ctx, tr, 0, 0, cw, ch);
        drawText(ctx, clip, cw, ch, k, { motion: mo, local });
        ctx.restore();
        continue;
      }

      const s = clip.transform.scale * tr.scale * fx.scale * ex.scale * zf;
      const media = clip.kind === "media" ? project.media.find((m) => m.id === clip.mediaId) : undefined;
      const crop = clip.kind === "media" && clip.crop && clip.crop.l + clip.crop.t + clip.crop.r + clip.crop.b > 1e-4 ? clip.crop : null;
      const kx = s * stretchX(clip.transform) * mo.sx;
      const ky = s * stretchY(clip.transform) * mo.sy;
      let w = cw * kx;
      let h = ch * ky;
      if (clip.kind === "media") {
        const kw = crop ? Math.max(0.05, 1 - crop.l - crop.r) : 1;
        const kh = crop ? Math.max(0.05, 1 - crop.t - crop.b) : 1;
        const box = fitSize(clip.fit, (media?.width ?? 0) * kw, (media?.height ?? 0) * kh, project.settings.width, project.settings.height);
        w = box.w * k * kx;
        h = box.h * k * ky;
      }
      zoomShift(w, h);
      let src: CanvasImageSource | null = null;
      if (clip.kind === "media") {
        src = media ? source(clip, media) : null;
        if (!src) continue;
      }

      // A colour filling the frame behind the clip.
      if (clip.bgFill === "color") {
        ctx.save();
        ctx.globalAlpha = clip.transform.opacity * fadeAlpha(clip, Math.min(t, end - 1e-6));
        ctx.fillStyle = clip.bgColor || "#000000";
        ctx.fillRect(0, 0, cw, ch);
        ctx.restore();
        ctx.globalAlpha = alpha;
      }
      // Blurred copy of the clip filling the frame behind it.
      if (src && clip.bgFill === "blur") {
        const nat = naturalSize(src);
        if (nat.w && nat.h) {
          const r = Math.max(cw / nat.w, ch / nat.h);
          ctx.save();
          ctx.globalAlpha = clip.transform.opacity * fadeAlpha(clip, Math.min(t, end - 1e-6));
          ctx.filter = `blur(${(unitPx * 0.035).toFixed(2)}px)`;
          try {
            ctx.drawImage(src, (cw - nat.w * r) / 2, (ch - nat.h * r) / 2, nat.w * r, nat.h * r);
          } catch {
            /* not ready */
          }
          ctx.restore();
          ctx.globalAlpha = alpha;
        }
      }

      ctx.save();
      ctx.translate(cw / 2 + clip.transform.x * k + offX + fx.pan * w, ch / 2 + clip.transform.y * k + offY);
      ctx.rotate(((clip.transform.rotation + fx.rot + mo.rot) * Math.PI) / 180);
      if (w < 0.5 || h < 0.5) {
        ctx.restore();
        continue;
      }
      try {
        drawFx(ctx, src, clip.color ?? "#000", w, h, { ...fx, flash: Math.max(fx.flash, tr.white) }, {
          css: cssFilter(clip.filters, k),
          unitPx,
          alpha,
          clip: () => applyRevealClip(ctx, tr, -w / 2, -h / 2, w, h),
          crop,
          mask: activeMask(clip, t),
          key: keySpec(clip.filters),
          keyCss: cssFilter(clip.filters, k, true),
        });
      } catch {
        /* source not ready yet */
      }
      const shade = inTail && tail ? tailShade(tail, t - end) : 0;
      if (shade > 0) {
        ctx.globalAlpha = alpha * shade;
        ctx.fillStyle = "#000";
        ctx.fillRect(-w / 2, -h / 2, w, h);
      }
      ctx.restore();
    }
  }
  ctx.restore();
}

/**
 * Effect layer: re-draws the picture composed so far through the effect,
 * on top of itself (the export splits the stream and overlays the result).
 */
function drawEffectLayer(ctx: CanvasRenderingContext2D, clip: Clip, fx: EffectState, alpha: number, css: string, unitPx: number, mask: Mask | null) {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  if (css === "none" && !clip.effect && !mask) return;
  const copy = layerCopy(cw, ch);
  const g = copy.getContext("2d")!;
  g.clearRect(0, 0, cw, ch);
  g.drawImage(ctx.canvas, 0, 0);
  const i = clip.effect?.intensity ?? 0;
  // Wobble zooms in a little so the rotated corners stay covered (as in the export).
  const s = clip.effect?.type === "wobble" ? 1 + 0.1 * i : fx.scale;
  const w = cw * s;
  const h = ch * s;
  ctx.save();
  ctx.translate(cw / 2 + fx.dx * cw + fx.pan * w, ch / 2 + fx.dy * ch);
  ctx.rotate((fx.rot * Math.PI) / 180);
  if (fx.rot) {
    ctx.fillStyle = "#000";
    ctx.globalAlpha = alpha;
    ctx.fillRect(-cw / 2, -ch / 2, cw, ch);
  }
  drawFx(ctx, copy, null, w, h, fx, { css, unitPx, alpha, mask });
  ctx.restore();
}

/** The clip's mask if it is switched on at time 	 (masks can cover part of a clip). */
function activeMask(clip: Clip, t: number): Mask | null {
  return clip.mask && maskActive(clip.mask, t - clip.start) ? clip.mask : null;
}

let layerCanvas: HTMLCanvasElement | null = null;
function layerCopy(w: number, h: number) {
  if (!layerCanvas) layerCanvas = document.createElement("canvas");
  if (layerCanvas.width !== w || layerCanvas.height !== h) {
    layerCanvas.width = w;
    layerCanvas.height = h;
  }
  return layerCanvas;
}

/** Rasterizes a text clip to a full-frame transparent PNG (base64, no prefix). */
export async function rasterizeText(project: Project, clip: Clip): Promise<string> {
  const { loadBundledFonts } = await import("../lib/fonts");
  await loadBundledFonts();
  if (clip.text) {
    try {
      await document.fonts.load(`${clip.text.italic ? "italic " : ""}${clip.text.bold ? 700 : 400} 48px ${clip.text.fontFamily}`, clip.text.content || "A");
    } catch {
      /* falls back like the preview */
    }
  }
  await document.fonts.ready;
  const canvas = document.createElement("canvas");
  canvas.width = project.settings.width;
  canvas.height = project.settings.height;
  const ctx = canvas.getContext("2d")!;
  drawText(ctx, clip, canvas.width, canvas.height, 1);
  return canvas.toDataURL("image/png").split(",")[1];
}

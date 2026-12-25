/** Sizes of clips in project px, measured the way `engine/render.ts` draws them. */
import { fitSize, type Clip, type MediaItem, type ProjectSettings, type TextStyle, type Transform } from "../types/project";

let measureCtx: CanvasRenderingContext2D | null = null;

/** Size of a text block (with its background box and shape) at scale 1. */
export function textExtent(st: TextStyle): { w: number; h: number } {
  let w = st.shape?.w ?? 0;
  let h = st.shape?.h ?? 0;
  if (!st.content) return { w, h };
  const lines = st.content.split("\n");
  const g = (measureCtx ??= document.createElement("canvas").getContext("2d")) as (CanvasRenderingContext2D & { letterSpacing: string }) | null;
  let tw: number;
  if (g) {
    g.font = `${st.italic ? "italic " : ""}${st.bold ? 700 : 400} ${st.fontSize}px ${st.fontFamily}`;
    g.letterSpacing = `${st.letterSpacing ?? 0}px`;
    tw = Math.max(...lines.map((l) => g.measureText(l).width), 1);
  } else tw = Math.max(...lines.map((l) => l.length)) * st.fontSize * 0.58;
  // The box behind the text reaches 0.3 em to the sides and 0.18 em up and down.
  const pad = st.background ? st.fontSize * 0.3 : (st.strokeWidth ?? 0) + st.fontSize * 0.06;
  w = Math.max(w, tw + pad * 2);
  h = Math.max(h, st.fontSize * 1.2 * lines.length + (st.background ? st.fontSize * 0.36 : 0));
  return { w, h };
}

/** Shrinks a text (as a whole) until it is at most `maxW` wide. */
export function fitTextWidth<T extends TextStyle>(st: T, maxW: number): T {
  const w = textExtent(st).w;
  if (!st.content || w <= maxW) return st;
  const f = maxW / w;
  const r = (v: number) => Math.floor(v * f * 100) / 100;
  return { ...st, fontSize: r(st.fontSize), letterSpacing: r(st.letterSpacing ?? 0), strokeWidth: r(st.strokeWidth ?? 0) };
}

/** Size of a visual clip at scale 1, without its stretch. */
export function clipSize(clip: Clip, media: MediaItem | undefined, settings: ProjectSettings): { w: number; h: number } {
  if (clip.kind === "media" && media) {
    const cr = clip.crop;
    const mw = (media.width || settings.width) * (cr ? Math.max(0.05, 1 - cr.l - cr.r) : 1);
    const mh = (media.height || settings.height) * (cr ? Math.max(0.05, 1 - cr.t - cr.b) : 1);
    return fitSize(clip.fit, mw, mh, settings.width, settings.height);
  }
  if (clip.kind === "text" && clip.text) return textExtent(clip.text);
  return { w: settings.width, h: settings.height };
}

/** Only a drawn shape (arrow, box…): it is resized itself, so its line keeps its thickness. */
export const shapeOnly = (c: Clip) => c.kind === "text" && !!c.text?.shape && !c.text.content;

/** Largest total scale per axis: text is drawn into the frame, pictures are really enlarged by the export. */
export const maxAxis = (c: Clip) => (c.kind === "text" ? 60 : 10);

/** Largest uniform scale of a (stretched) clip. */
export function maxScale(c: Clip): number {
  return Math.min(10, maxAxis(c) / Math.max(1, stretchX(c.transform), stretchY(c.transform)));
}

export const stretchX = (t: Transform) => t.sx ?? 1;
export const stretchY = (t: Transform) => t.sy ?? 1;

/** Gives a clip (a draft) the size w×h (project px) while its uniform scale is `s`. */
export function setClipBox(c: Clip, base: { w: number; h: number }, s: number, w: number | null, h: number | null) {
  const max = maxAxis(c);
  const axis = (v: number, b: number) => Math.round((Math.min(max, Math.max(0.02, v / Math.max(1, b))) / s) * 10000) / 10000;
  if (shapeOnly(c)) {
    const sh = c.text!.shape!;
    c.text!.shape = {
      ...sh,
      ...(w === null ? {} : { w: Math.max(4, Math.round(w / (s * stretchX(c.transform)))) }),
      ...(h === null ? {} : { h: Math.max(4, Math.round(h / (s * stretchY(c.transform)))) }),
    };
    return;
  }
  if (w !== null) c.transform.sx = axis(w, base.w);
  if (h !== null) c.transform.sy = axis(h, base.h);
}

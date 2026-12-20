/**
 * Turns animated elements and Lottie files into looping WebM stickers:
 * frames are drawn here, encoded by FFmpeg (VP9 with alpha), then added to
 * the timeline like the bundled animated stickers.
 */
import { api, isTauri } from "./api";
import { renderFrameSet } from "./frameset";
import { addStickerVideo } from "./actions";
import { ELEMENTS, ELEMENT_FPS, ELEMENT_SIZE, paintElement, type ElementOpts } from "../engine/elements";

/** Longest Lottie animation we render (seconds). */
const LOTTIE_MAX_SECONDS = 30;
/** Longest side of a rendered Lottie frame. */
const LOTTIE_MAX_SIDE = 720;

export async function addAnimatedElement(id: string, o: ElementOpts, onProgress?: (p: number) => void): Promise<boolean> {
  const el = ELEMENTS.find((e) => e.id === id);
  if (!el || !isTauri()) return false;
  const count = Math.round(el.duration * ELEMENT_FPS);
  const set = await renderFrameSet({
    tag: `el${id.replace(/[^a-z0-9]/gi, "")}`,
    width: ELEMENT_SIZE,
    height: ELEMENT_SIZE,
    count,
    draw: (ctx, i) => paintElement(ctx, el, ELEMENT_SIZE, i / count, o),
    onProgress: (d, n) => onProgress?.(d / n),
  });
  const path = await api.framesEncode(set, ELEMENT_FPS, `${id}-${o.color.replace("#", "")}-${Date.now().toString(36)}`);
  return addStickerVideo(path);
}

interface LottieData {
  w: number;
  h: number;
  fr: number;
  ip: number;
  op: number;
  nm?: string;
}

/** Renders a Lottie (Bodymovin JSON) file and adds it as a sticker. */
export async function addLottie(file: File, onProgress?: (p: number) => void): Promise<boolean> {
  if (!isTauri()) return false;
  const data = JSON.parse(await file.text()) as LottieData;
  if (!(data.w > 0 && data.h > 0 && data.fr > 0 && data.op > data.ip)) throw new Error("not a Lottie animation");
  // The light canvas player: no expressions (no eval), smallest build.
  const { default: lottie } = await import("lottie-web/build/player/lottie_light_canvas");
  const k = Math.min(1, LOTTIE_MAX_SIDE / Math.max(data.w, data.h));
  const width = Math.max(2, Math.round((data.w * k) / 2) * 2);
  const height = Math.max(2, Math.round((data.h * k) / 2) * 2);
  const fps = Math.min(60, data.fr);
  const frames = Math.min(Math.ceil(((data.op - data.ip) / data.fr) * fps), LOTTIE_MAX_SECONDS * fps);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const lctx = canvas.getContext("2d")!;
  const anim = lottie.loadAnimation({
    renderer: "canvas",
    loop: false,
    autoplay: false,
    animationData: data,
    rendererSettings: { context: lctx, clearCanvas: true, preserveAspectRatio: "xMidYMid meet" },
  } as Parameters<typeof lottie.loadAnimation>[0]);
  try {
    await new Promise<void>((resolve, reject) => {
      if (anim.isLoaded) return resolve();
      const timer = setTimeout(() => reject(new Error("Lottie load timed out")), 15000);
      anim.addEventListener("DOMLoaded", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    // No resize(): it resets the canvas state behind the player's style cache (shapes turn black).
    const set = await renderFrameSet({
      tag: "lottie",
      width,
      height,
      count: frames,
      draw: (ctx, i) => {
        anim.goToAndStop(data.ip + (i / fps) * data.fr, true);
        ctx.drawImage(canvas, 0, 0);
      },
      onProgress: (d, n) => onProgress?.(d / n),
    });
    const base = (data.nm || file.name.replace(/\.json$/i, "") || "lottie").replace(/[^a-z0-9-]/gi, "_").slice(0, 40);
    const path = await api.framesEncode(set, fps, `${base}-${Date.now().toString(36)}`);
    return await addStickerVideo(path);
  } finally {
    anim.destroy();
  }
}

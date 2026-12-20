/**
 * Frame sets: PNG frames drawn here and written to the app cache (Rust
 * `frames.rs`). Used for per-letter text animations in the export (an image
 * sequence input) and for animated elements turned into WebM stickers.
 */
import { api } from "./api";

export interface FrameJob {
  tag: string;
  width: number;
  height: number;
  count: number;
  /** Draws frame `i` (the canvas is cleared before). */
  draw: (ctx: CanvasRenderingContext2D, i: number) => void;
  /** Same key as the previous frame = same picture: its bytes are reused (no PNG encode). */
  key?: (i: number) => string | null;
  onProgress?: (done: number, total: number) => void;
}

/** Renders and stores the frames; returns the frame set id. */
export async function renderFrameSet(job: FrameJob): Promise<string> {
  const id = await api.framesBegin(job.tag);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = job.width;
    canvas.height = job.height;
    const ctx = canvas.getContext("2d")!;
    let lastKey: string | null = null;
    let lastBytes: Uint8Array | null = null;
    for (let i = 0; i < job.count; i++) {
      const key = job.key?.(i) ?? null;
      let bytes: Uint8Array;
      if (key !== null && key === lastKey && lastBytes) {
        bytes = lastBytes;
      } else {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.filter = "none";
        ctx.clearRect(0, 0, job.width, job.height);
        job.draw(ctx, i);
        bytes = await pngBytes(canvas);
      }
      await api.framesWrite(id, i, bytes);
      lastKey = key;
      lastBytes = bytes;
      if (i % 5 === 0) job.onProgress?.(i, job.count);
    }
    job.onProgress?.(job.count, job.count);
    return id;
  } catch (e) {
    void api.framesClear(id).catch(() => {});
    throw e;
  }
}

function pngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? b.arrayBuffer().then((a) => resolve(new Uint8Array(a)), reject) : reject(new Error("toBlob failed"))), "image/png"),
  );
}

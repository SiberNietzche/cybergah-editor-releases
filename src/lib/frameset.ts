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
  /** True once the user gave up: the work stops, its frames go and the call fails. */
  cancelled?: () => boolean;
}

/** Frames being compressed and written at the same time (drawing is the quick part). */
const IN_FLIGHT = 4;

/** Renders and stores the frames; returns the frame set id. */
export async function renderFrameSet(job: FrameJob): Promise<string> {
  const id = await api.framesBegin(job.tag);
  const busy = new Set<Promise<void>>();
  let failed: unknown = null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = job.width;
    canvas.height = job.height;
    const ctx = canvas.getContext("2d")!;
    let lastKey: string | null = null;
    let last: Promise<Uint8Array> | null = null;
    for (let i = 0; i < job.count; i++) {
      while (busy.size >= IN_FLIGHT) await Promise.race(busy);
      if (failed) throw failed;
      if (job.cancelled?.()) throw new Error("cancelled");
      const key = job.key?.(i) ?? null;
      if (key === null || key !== lastKey || !last) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.filter = "none";
        ctx.clearRect(0, 0, job.width, job.height);
        job.draw(ctx, i);
        // toBlob takes the picture as it is now: the canvas is free for the next frame.
        last = pngBytes(canvas);
      }
      lastKey = key;
      const write: Promise<void> = last
        .then((bytes) => api.framesWrite(id, i, bytes))
        .catch((e) => void (failed ??= e))
        .finally(() => void busy.delete(write));
      busy.add(write);
      if (i % 5 === 0) job.onProgress?.(i, job.count);
    }
    await Promise.all(busy);
    if (failed) throw failed;
    job.onProgress?.(job.count, job.count);
    return id;
  } catch (e) {
    await Promise.all(busy);
    void api.framesClear(id).catch(() => {});
    throw e;
  }
}

function pngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? b.arrayBuffer().then((a) => resolve(new Uint8Array(a)), reject) : reject(new Error("toBlob failed"))), "image/png"),
  );
}

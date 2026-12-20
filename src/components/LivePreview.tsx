import { useEffect, useRef, useState } from "react";
import type { MediaItem, Project } from "../types/project";
import { projectDuration } from "../types/project";
import { renderFrame, type SourceLookup } from "../engine/render";
import { useEditor } from "../store/editor";
import { fileUrl } from "../lib/api";

const NO_SOURCE: SourceLookup = () => null;

/**
 * Renders a tiny project with the real compositor. Shows a representative still
 * frame; while `playing` it loops the whole thing — the same pixels the editor
 * and the export produce.
 */
export function LivePreview({
  project,
  playing,
  stillAt,
  width = 160,
  source = NO_SOURCE,
}: {
  project: Project;
  playing: boolean;
  /** Time of the still frame when not playing (defaults to 70% of the duration). */
  stillAt?: number;
  width?: number;
  /** Supplies pictures for media clips (e.g. frames of the user's own video). */
  source?: SourceLookup;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const height = Math.round((width * project.settings.height) / project.settings.width);

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    const ctx = c.getContext("2d", { alpha: false });
    if (!ctx) return;
    const total = Math.max(0.1, projectDuration(project));
    const draw = (t: number) => renderFrame(ctx, project, t, source);

    if (!playing) {
      draw(stillAt ?? total * 0.7);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const loop = (now: number) => {
      // Loop with a short hold on the last frame so the end state is readable.
      const t = ((now - t0) / 1000) % (total + 0.6);
      draw(Math.min(t, total - 0.01));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [project, playing, stillAt, width, height, source]);

  // `width` sets the backing resolution; on screen the canvas fills its card.
  return <canvas ref={ref} style={{ width: "100%", height: "auto", aspectRatio: `${width} / ${height}`, display: "block" }} />;
}

/** Two frames of the user's footage used as library thumbnails ("A" and "B" shots). */
export interface ReferenceFrames {
  media: MediaItem;
  a: HTMLImageElement;
  b: HTMLImageElement;
}

function pickReference(): { media: MediaItem; a: string; b: string } | null {
  const s = useEditor.getState();
  const visual = (m?: MediaItem) => !!m && (m.kind === "video" || m.kind === "image") && (s.thumbs[m.id]?.length ?? 0) > 0;
  const sel = s.project.tracks.flatMap((t) => t.clips).find((c) => s.selected.includes(c.id) && c.kind === "media");
  const candidates = [
    s.project.media.find((m) => m.id === sel?.mediaId),
    s.project.media.find((m) => m.id === s.selectedMedia),
    ...s.project.media.filter((m) => m.kind === "video"),
    ...s.project.media.filter((m) => m.kind === "image"),
  ];
  const media = candidates.find(visual);
  if (!media) return null;
  const thumbs = s.thumbs[media.id]!;
  if (media.kind === "image") {
    // Pair the image with another picture when there is one.
    const other = s.project.media.find((m) => m.id !== media.id && visual(m));
    const ot = other ? s.thumbs[other.id]! : thumbs;
    return { media, a: thumbs[0], b: ot[Math.floor(ot.length * 0.6)] ?? ot[0] };
  }
  return { media, a: thumbs[Math.floor(thumbs.length * 0.2)], b: thumbs[Math.floor(thumbs.length * 0.75)] };
}

/**
 * Loads two frames of the selected (or first) video so effect and transition
 * cards preview on the user's own footage. Null until loaded / without media.
 */
export function useReferenceFrames(): ReferenceFrames | null {
  // The selector re-runs on every store change; a string keeps re-renders rare.
  const key = useEditor(() => {
    const r = pickReference();
    return r ? `${r.media.id}|${r.a}|${r.b}` : "";
  });
  const [frames, setFrames] = useState<ReferenceFrames | null>(null);

  useEffect(() => {
    const r = pickReference();
    if (!r) {
      setFrames(null);
      return;
    }
    let alive = true;
    const load = (p: string) =>
      new Promise<HTMLImageElement>((res, rej) => {
        const img = new Image();
        img.onload = () => res(img);
        img.onerror = rej;
        img.src = fileUrl(p);
      });
    Promise.all([load(r.a), load(r.b)])
      .then(([a, b]) => alive && setFrames({ media: r.media, a, b }))
      .catch(() => alive && setFrames(null));
    return () => {
      alive = false;
    };
  }, [key]);

  return frames;
}

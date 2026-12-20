import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { fileUrl, isTauri } from "../lib/api";
import type { MediaItem } from "../types/project";

/**
 * Scrub frames (see src-tauri/src/scrub.rs): small JPEGs of each video, a few
 * per second, made once in the background. While the playhead is dragged, or a
 * <video> element is still seeking, the preview draws the nearest of these at
 * once instead of waiting for the decoder — the exact frame replaces it as soon
 * as the element has it. Idea from Editroom's ScrubCache (MIT).
 */
interface Strip {
  dir: string;
  fps: number;
  count: number;
  done: boolean;
  sep: string;
}

const strips = new Map<string, Strip>(); // mediaId → frames
const byPath = new Map<string, string[]>(); // source path → mediaIds
const requested = new Set<string>();
/** Loaded (or loading) frames, oldest first (LRU). */
const cache = new Map<string, HTMLImageElement>();
/** Frames that failed to load (not written yet): retry after this time. */
const missing = new Map<string, number>();
const CACHE_MAX = 360;
const NEIGHBOURS = 6;

let onReady: (() => void) | null = null;
let listening = false;

/** Called whenever a frame finishes loading (the preview redraws). */
export function onScrubFrame(cb: () => void) {
  onReady = cb;
}

async function listenDone() {
  if (listening || !isTauri()) return;
  listening = true;
  await listen<{ path: string; ok: boolean }>("scrub://done", (e) => {
    for (const id of byPath.get(e.payload.path) ?? []) {
      const s = strips.get(id);
      if (s) s.done = e.payload.ok;
      if (!e.payload.ok) strips.delete(id);
    }
    missing.clear();
  });
}

/** Starts (or finds) the scrub frames of a video. */
export function requestScrub(m: MediaItem) {
  if (!isTauri() || m.kind !== "video" || !m.hasVideo || m.duration <= 0 || requested.has(m.id)) return;
  try {
    // Switch for comparisons / trouble: localStorage "kurgu.scrub" = "off".
    if (localStorage.getItem("kurgu.scrub") === "off") return;
  } catch {
    /* storage unavailable */
  }
  requested.add(m.id);
  void listenDone();
  byPath.set(m.path, [...(byPath.get(m.path) ?? []), m.id]);
  invoke<{ dir: string; fps: number; count: number; done: boolean }>("scrub_frames", { path: m.path, duration: m.duration })
    .then((r) => strips.set(m.id, { ...r, sep: r.dir.includes("\\") ? "\\" : "/" }))
    .catch(() => {
      /* no frames for this one (transparent sticker, unreadable): the element alone */
    });
}

/** Forget a video's frames (relinked to another file). */
export function forgetScrub(mediaId: string) {
  strips.delete(mediaId);
  requested.delete(mediaId);
}

export const hasScrub = (mediaId: string) => strips.has(mediaId);

function load(key: string, url: string): HTMLImageElement | null {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key); // most recently used goes last
    cache.set(key, hit);
    return hit.complete && hit.naturalWidth ? hit : null;
  }
  const retry = missing.get(key);
  if (retry && performance.now() < retry) return null;
  const img = new Image();
  // CORS like the video elements: a tainted preview canvas would break every
  // tool that reads its pixels (auto colour, snapshots).
  img.crossOrigin = "anonymous";
  img.decoding = "async";
  img.onload = () => onReady?.();
  img.onerror = () => {
    cache.delete(key);
    missing.set(key, performance.now() + 1500);
  };
  img.src = url;
  cache.set(key, img);
  while (cache.size > CACHE_MAX) {
    const [k, old] = cache.entries().next().value as [string, HTMLImageElement];
    old.onload = old.onerror = null;
    old.src = "";
    cache.delete(k);
  }
  return null;
}

/**
 * The scrub frame nearest to source time `src` of `mediaId`, if one is loaded
 * (a close neighbour stands in while the exact one loads). Null otherwise.
 */
export function scrubFrame(mediaId: string, src: number): HTMLImageElement | null {
  const s = strips.get(mediaId);
  if (!s) return null;
  const last = s.count - 1;
  const i = Math.max(0, Math.min(last, Math.round(src * s.fps)));
  const url = (k: number) => fileUrl(`${s.dir}${s.sep}${String(k).padStart(6, "0")}.jpg`);
  const exact = load(`${mediaId}:${i}`, url(i));
  if (exact) return exact;
  for (let d = 1; d <= NEIGHBOURS; d++) {
    for (const k of [i - d, i + d]) {
      if (k < 0 || k > last) continue;
      const img = cache.get(`${mediaId}:${k}`);
      if (img?.complete && img.naturalWidth) return img;
    }
  }
  return null;
}

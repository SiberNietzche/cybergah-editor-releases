export const uid = (prefix = "") =>
  prefix + (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/-/g, "").slice(0, 12);

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** HH:MM:SS:FF timecode. */
export function timecode(seconds: number, fps: number): string {
  const s = Math.max(0, seconds);
  const total = Math.floor(s * fps + 1e-6);
  const f = total % Math.round(fps);
  const sec = Math.floor(s) % 60;
  const min = Math.floor(s / 60) % 60;
  const h = Math.floor(s / 3600);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(h)}:${p(min)}:${p(sec)}:${p(f)}`;
}

/** Compact 0:05 / 1:02:03 for ruler labels and durations. */
export function shortTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

export const snapToFrame = (t: number, fps: number) => Math.round(t * fps) / fps;

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

export const VIDEO_EXT = ["mp4", "mov", "mkv", "webm", "avi", "m4v", "mts", "m2ts", "wmv", "flv", "3gp", "gif"];
export const AUDIO_EXT = ["mp3", "wav", "aac", "m4a", "flac", "ogg", "opus", "wma", "aiff"];
export const IMAGE_EXT = ["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"];
export const MEDIA_EXT = [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT];

export const isMediaPath = (p: string) => MEDIA_EXT.includes((p.split(".").pop() ?? "").toLowerCase());

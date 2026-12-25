import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../lib/api";
import { isAndroid } from "../lib/phone";

/**
 * Preview colour fix. WebView2's video decoder ignores a file's colour flags:
 * every video is decoded as TV range with the BT.601 matrix. Full-range videos
 * (yuvj420p — many phone and screen recordings) came out too dark with crushed
 * blacks, and BT.709 videos with slightly shifted colours, while the export
 * (FFmpeg) reads them correctly.
 *
 * For such a video the preview takes the decoded frame's raw YUV planes
 * (WebCodecs `VideoFrame.copyTo`) and wraps them in a new frame labelled with
 * the file's real range and matrix, which the browser then converts correctly.
 * Whether a fix is needed is decided per platform from what the decoder itself
 * reports, so a decoder that honours the flags (Android) is left alone.
 */
interface FileColor {
  fullRange: boolean;
  matrix: "bt709" | "bt601" | "other";
}

const known = new Map<string, FileColor | null>(); // path → colour (null = unknown / no fix)
const asked = new Set<string>();
/** Per path: the decoder was checked against the file and needs (true) or doesn't need (false) a fix. */
const verdict = new Map<string, boolean>();
let onKnown: (() => void) | null = null;

/** Called when a file's colour info arrives (the preview redraws). */
export function onColorInfo(cb: () => void) {
  onKnown = cb;
}

const disabled = () => {
  // Android decodes with the right colours; reading every frame back would make the picture lag its sound.
  if (isAndroid) return true;
  try {
    return localStorage.getItem("kurgu.colorFix") === "off";
  } catch {
    return false;
  }
};

/** Starts reading a video's colour flags (once). */
function ask(path: string) {
  if (asked.has(path) || !isTauri()) return;
  asked.add(path);
  invoke<FileColor>("video_color", { path })
    .then((c) => {
      known.set(path, c.matrix === "other" ? null : c);
      onKnown?.();
    })
    .catch(() => known.set(path, null));
}

/**
 * Cheap check before reading a frame: false when `path` surely needs no fix
 * (or its flags are still being read — the preview redraws when they arrive).
 */
export function mayNeedFix(path: string): boolean {
  if (disabled() || typeof VideoFrame === "undefined") return false;
  if (!known.has(path)) {
    ask(path);
    return false;
  }
  return known.get(path) !== null && verdict.get(path) !== false;
}

/** Largest picture whose matrix-only fix (BT.709) is worth the copy during playback. */
const MATRIX_FIX_MAX_PIXELS = 1920 * 1088;

/**
 * The colour space to relabel `frame` (decoded from `path`) with, or null when
 * the frame can be drawn as it is. Undefined while the file's flags are unknown.
 */
export function colorFixFor(path: string, frame: VideoFrame): VideoColorSpaceInit | null | undefined {
  if (disabled() || typeof VideoFrame === "undefined") return null;
  if (!known.has(path)) {
    ask(path);
    return undefined;
  }
  const file = known.get(path);
  if (!file) return null;
  const v = verdict.get(path);
  if (v === false) return null;
  if (v === undefined) {
    // What the decoder believes, against the file.
    const cs = frame.colorSpace;
    const decMatrix = cs.matrix === "bt709" ? "bt709" : "bt601";
    const wrongRange = !!cs.fullRange !== file.fullRange;
    const wrongMatrix = decMatrix !== file.matrix && frame.codedWidth * frame.codedHeight <= MATRIX_FIX_MAX_PIXELS;
    verdict.set(path, wrongRange || wrongMatrix);
    if (!wrongRange && !wrongMatrix) return null;
  }
  return {
    fullRange: file.fullRange,
    matrix: file.matrix === "bt709" ? "bt709" : "smpte170m",
    // sRGB-like primaries / transfer: no gamut conversion (the export does none either).
    primaries: "bt709",
    transfer: "bt709",
  };
}

/** The fix failed on this platform (e.g. frames can't be read back): stop trying for `path`. */
export function colorFixBroken(path: string) {
  verdict.set(path, false);
}

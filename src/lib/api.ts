import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MediaKind, Project } from "../types/project";
import { isAndroid } from "./phone";

function toBase64(bytes: Uint8Array): string {
  let s = "";
  // In pieces: one call with every byte overflows the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export interface FfmpegStatus {
  available: boolean;
  version: string | null;
  path: string | null;
  hardwareEncoders: string[];
}

export interface MediaInfo {
  path: string;
  name: string;
  kind: MediaKind;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  hasVideo: boolean;
  size: number;
  videoCodec: string | null;
  audioCodec: string | null;
}

export type ExportFormat = "mp4" | "webm" | "mov" | "gif" | "mp3" | "wav" | "mkv" | "avi" | "flac" | "ogg";
export const AUDIO_FORMATS: ExportFormat[] = ["mp3", "wav", "flac", "ogg"];
/** Containers that can carry selectable (soft) subtitle tracks. */
export const SOFT_SUB_FORMATS: ExportFormat[] = ["mp4", "mov", "mkv", "webm"];

export interface ExportSettings {
  format: ExportFormat;
  width: number;
  height: number;
  fps: number;
  quality: "high" | "medium" | "low";
  encoder: string;
  rangeStart?: number | null;
  rangeEnd?: number | null;
  subtitles?: { path: string; lang: string }[];
  /** Loudness target of the mix, LUFS (null = as mixed). */
  loudness?: number | null;
  /** Another shape than the project: fill it around this point (0..1) instead of black bars. */
  reframe?: { x: number; y: number } | null;
}

export interface ExportProgress {
  progress: number;
  secondsDone: number;
  totalSeconds: number;
  speed: string | null;
  /** First loudness pass (measuring the sound) rather than the export itself. */
  measuring?: boolean;
}

export interface ExportDone {
  outputPath: string;
  ok: boolean;
  cancelled: boolean;
  error: string | null;
  elapsedSeconds: number;
}

export interface AppErrorPayload {
  code: string;
  message: string;
}

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as AppErrorPayload).message);
  return String(e);
}

export const api = {
  ffmpegStatus: () => invoke<FfmpegStatus>("ffmpeg_status"),
  /** Bundled animated sticker packs (absolute paths of transparent WebM files). */
  stickerPacks: () => invoke<{ id: string; files: string[] }[]>("sticker_packs"),
  probe: (path: string) => invoke<MediaInfo>("probe_media", { path }),
  thumbnails: (path: string, duration: number, count: number, height = 270) =>
    invoke<string[]>("media_thumbnails", { path, duration, count, height }),
  /** One frame of a video saved as a PNG (freeze frame); returns its path. */
  grabFrame: (path: string, time: number) => invoke<string>("grab_frame", { path, time }),
  waveform: (path: string, peaksPerSecond = 50) => invoke<number[]>("media_waveform", { path, peaksPerSecond }),
  saveProject: (path: string, project: Project) => invoke<void>("save_project", { path, project }),
  loadProject: (path: string) => invoke<Project>("load_project", { path }),
  autosaveWrite: (project: Project) => invoke<void>("autosave_write", { project }),
  autosaveRead: () => invoke<Project | null>("autosave_read"),
  pathExists: (path: string) => invoke<boolean>("path_exists", { path }),
  /** The .kurgu file the app was opened with (Explorer double-click). */
  startupFile: () => invoke<string | null>("startup_file"),
  /** A path FFmpeg can open (Android: copies a picked content:// URI into app data). */
  localizeMedia: (path: string) => invoke<string>("localize_media", { path }),
  reveal: (path: string) => invoke<void>("reveal_in_folder", { path }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  exportStart: (request: {
    project: Project;
    outputPath: string;
    settings: ExportSettings;
    overlays: ({ clipId: string; pngBase64: string } | { clipId: string; frames: string })[];
  }) => invoke<void>("export_start", { request }),
  exportCancel: () => invoke<void>("export_cancel"),
  onExportProgress: (cb: (p: ExportProgress) => void): Promise<UnlistenFn> =>
    listen<ExportProgress>("export://progress", (e) => cb(e.payload)),
  onExportDone: (cb: (p: ExportDone) => void): Promise<UnlistenFn> =>
    listen<ExportDone>("export://done", (e) => cb(e.payload)),
  /** Fired when a GPU encoder failed and the export restarts on the CPU encoder. */
  onExportFallback: (cb: (encoder: string) => void): Promise<UnlistenFn> =>
    listen<string>("export://fallback", (e) => cb(e.payload)),

  // ---- subtitles (speech-to-text + translation, all on this computer) ----
  subtitleStatus: (modelsDir?: string | null) => invoke<SubtitleEnv>("subtitle_status", { modelsDir: modelsDir || null }),
  transcribe: (a: { job: string; path: string; start: number; duration: number; lang: SpokenLang; modelsDir?: string | null }) =>
    invoke<Segment[]>("subtitle_transcribe", { ...a, modelsDir: a.modelsDir || null }),
  /** Spoken language of a source span (Kurmancî included, which whisper cannot detect alone). */
  detectLanguage: (job: string, path: string, start: number, duration: number, modelsDir?: string | null) =>
    invoke<SpokenLang>("subtitle_detect", { job, path, start, duration, modelsDir: modelsDir || null }),
  translate: (texts: string[], from: SubLang, to: SubLang, modelsDir?: string | null) =>
    invoke<string[]>("subtitle_translate", { texts, from, to, modelsDir: modelsDir || null }),
  onSubtitleProgress: (cb: (p: { job: string; progress: number }) => void): Promise<UnlistenFn> =>
    listen<{ job: string; progress: number }>("subtitle://progress", (e) => cb(e.payload)),
  writeTextFile: (path: string, content: string) => invoke<void>("write_text_file", { path, content }),
  writeTempText: (name: string, content: string) => invoke<string>("write_temp_text", { name, content }),

  // ---- frame sets (animated text for the export, animated elements) ----
  framesBegin: (tag: string) => invoke<string>("frames_begin", { tag }),
  framesWrite: (id: string, index: number, png: Uint8Array) =>
    // Tauri cannot send raw bytes on Android: base64 there.
    invoke<void>("frames_write", isAndroid ? { png: toBase64(png) } : png, { headers: { "x-id": id, "x-index": String(index) } }),
  framesClear: (id: string) => invoke<void>("frames_clear", { id }),
  /** Encodes a frame set into a looping WebM sticker (VP9 + alpha); returns its path. */
  framesEncode: (id: string, fps: number, name: string) => invoke<string>("frames_encode", { id, fps, name }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),

  // ---- smart tools ----
  detectSilence: (path: string, start: number, duration: number, noiseDb: number, minSilence: number) =>
    invoke<[number, number][]>("detect_silence", { path, start, duration, noiseDb, minSilence }),
  detectScenes: (path: string, start: number, duration: number, threshold: number) =>
    invoke<number[]>("detect_scenes", { path, start, duration, threshold }),
  detectBeats: (path: string, start: number, duration: number) => invoke<{ bpm: number; beats: number[] }>("detect_beats", { path, start, duration }),

  /** EBU R128 loudness (LUFS) and true peak (dBFS) of a source span. */
  measureLoudness: (path: string, start: number, duration: number) => invoke<{ lufs: number; peak: number }>("measure_loudness", { path, start, duration }),

  // ---- vocal / music separation ----
  separateStatus: (modelsDir?: string | null) => invoke<SeparateEnv>("separate_status", { modelsDir: modelsDir || null }),
  /** Splits the whole source file; results are cached on disk. */
  separateAudio: (job: string, path: string, engine: SeparateEngine, modelsDir?: string | null) =>
    invoke<SeparateResult>("separate_audio", { job, path, engine, modelsDir: modelsDir || null }),
  separateCancel: () => invoke<void>("separate_cancel"),

  // ---- AI models, downloaded on first use ----
  modelDownload: (job: string, id: ModelId) => invoke<string>("model_download", { job, id }),
  modelDownloadCancel: () => invoke<void>("model_download_cancel"),
  onModelProgress: (cb: (p: ModelProgress) => void): Promise<UnlistenFn> => listen<ModelProgress>("models://progress", (e) => cb(e.payload)),
  onSeparateProgress: (cb: (p: { job: string; progress: number }) => void): Promise<UnlistenFn> =>
    listen<{ job: string; progress: number }>("separate://progress", (e) => cb(e.payload)),
};

/** "auto" = the AI model when it is on this computer, otherwise the FFmpeg method. */
export type SeparateEngine = "auto" | "ai" | "basic";

export interface SeparateEnv {
  /** Model file, null = not downloaded yet. */
  model: string | null;
  downloadMb: number;
}

export interface SeparateResult {
  vocals: string;
  music: string;
  engine: "ai" | "basic";
  /** Which processor ran the model (null when the result came from the cache). */
  device: "gpu" | "cpu" | null;
}

export type ModelId = "separator" | "whisper" | "kurmanji" | "translate";

export interface ModelProgress {
  job: string;
  progress: number;
  receivedMb: number;
  totalMb: number;
}

/** Downloads a model, reporting progress; resolves to its path. */
export async function downloadModel(id: ModelId, onProgress: (p: ModelProgress) => void): Promise<string> {
  const job = `dl-${id}-${Date.now()}`;
  const off = await api.onModelProgress((p) => p.job === job && onProgress(p));
  try {
    return await api.modelDownload(job, id);
  } finally {
    off();
  }
}

export type SubLang = "tr" | "kmr" | "en";
/** A spoken language: one of ours, or "auto" = any other language whisper knows. */
export type SpokenLang = SubLang | "auto";

export interface SubtitleEnv {
  modelsDir: string | null;
  generalModel: string | null;
  kurmanjiModel: string | null;
  nllbModel: string | null;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
}

/**
 * Loopback HTTP media server (see mediaserver.rs): smooth seeking and playback
 * of several videos at once. Null = fall back to Tauri's asset protocol.
 */
let mediaBase: string | null = null;

/** Resolves the media server address; call once before the first render. */
export async function initMediaServer(): Promise<void> {
  if (!isTauri()) return;
  try {
    // Dev switch to compare with the asset protocol: localStorage "kurgu.mediaServer" = "off".
    if (localStorage.getItem("kurgu.mediaServer") === "off") return;
  } catch {
    /* storage unavailable */
  }
  try {
    mediaBase = (await invoke<string | null>("media_base_url")) ?? null;
  } catch {
    mediaBase = null;
  }
}

/** URL usable in <video>/<img>/<audio> for a local file. */
export const fileUrl = (path: string) => {
  if (!isTauri()) return path;
  if (mediaBase) return mediaBase + encodeURIComponent(path);
  return convertFileSrc(path);
};

/** The file name to show for a picked path; asks the phone for a content:// address ("" when unknown). */
export function pickedName(path: string): string {
  if (!path.startsWith("content://")) return path.split(/[\\/]/).pop() ?? path;
  const host = (window as { KurguHost?: { displayName?: (uri: string) => string } }).KurguHost;
  return host?.displayName?.(path)?.trim() ?? "";
}

/** Android creates the chosen file at once: takes an export's still empty file away when nothing came of it. */
export function discardEmpty(path: string) {
  if (path.startsWith("content://")) (window as { KurguHost?: { discardEmpty?: (uri: string) => void } }).KurguHost?.discardEmpty?.(path);
}

/** Opens a web page in the user's browser (a new tab when running in a browser). */
export async function openUrl(url: string): Promise<void> {
  const host = (window as { KurguHost?: { openUrl?: (url: string) => boolean } }).KurguHost;
  if (host?.openUrl) {
    if (!host.openUrl(url)) throw new Error(url);
    return;
  }
  if (isTauri()) return api.openUrl(url);
  window.open(url, "_blank", "noopener,noreferrer");
}

import { open, save } from "@tauri-apps/plugin-dialog";
import { confirmDialog } from "./confirm";
import { AUDIO_FORMATS, api, discardEmpty, errorMessage, pickedName, type ExportSettings } from "./api";
import { toSrt } from "./subtitles";
import { toFcpxml } from "./fcpxml";
import { AUDIO_EXT, IMAGE_EXT, MEDIA_EXT, VIDEO_EXT, uid } from "./util";
import { DEFAULT_STILL_DURATION, createProject, mainTrack, overlaps, useEditor } from "../store/editor";
import { t } from "../i18n";
import type { MediaItem, Project, ProjectSettings } from "../types/project";
import { projectDuration } from "../types/project";
import { drawText, rasterizeText } from "../engine/render";
import { motionAt, motionExport } from "../engine/motion";
import { maskExportExpr } from "../engine/masks";
import { centerTransitions, computeTails } from "../engine/transitions";
import { hasTextAnim } from "../engine/textanim";
import { hasMotion } from "../engine/motion";
import { renderFrameSet, type FrameJob } from "./frameset";
import type { Clip } from "../types/project";
import { forgetScrub, requestScrub } from "../engine/scrub";
import { srcAt } from "../engine/speed";
import { mediaUnderPlayhead } from "./frames";

const PROJECT_FILTER = [{ name: "CYBERGAH EDİTÖR", extensions: ["kurgu"] }];

/**
 * Unsaved changes: asks (in the app's own dialog) whether to save first.
 * Resolves true when it is fine to continue (saved or discarded), false to stay.
 * `closing` words the buttons for quitting the app.
 */
export async function confirmDiscard(closing = false): Promise<boolean> {
  if (!useEditor.getState().dirty) return true;
  const choice = await confirmDialog({
    title: t(closing ? "unsaved.titleClose" : "unsaved.title"),
    message: t("unsaved.message", { name: useEditor.getState().project.name }),
    detail: t("unsaved.detail"),
    icon: "warning",
    buttons: [
      { id: "cancel", label: t("common.cancel") },
      { id: "discard", label: t(closing ? "unsaved.discardClose" : "unsaved.discard"), tone: "danger" },
      { id: "save", label: t(closing ? "unsaved.saveClose" : "unsaved.save"), tone: "primary" },
    ],
    cancelId: "cancel",
  });
  if (choice === "save") return saveProject();
  return choice === "discard";
}

/** Generates filmstrip thumbnails and waveforms in the background. */
export function loadMediaAssets(media: MediaItem[]) {
  const st = useEditor.getState();
  for (const m of media) {
    if (m.kind === "image") {
      st.setThumbs(m.id, [m.path]);
    } else if (m.kind === "video" && !st.thumbs[m.id]) {
      const count = Math.max(4, Math.min(30, Math.ceil(m.duration / 4)));
      api.thumbnails(m.path, m.duration, count).then((p) => useEditor.getState().setThumbs(m.id, p)).catch(() => {});
    }
    // Scrub frames for an instant picture while dragging the playhead.
    if (m.kind === "video") requestScrub(m);
    if (m.hasAudio && !st.waveforms[m.id]) {
      api.waveform(m.path, 50).then((p) => useEditor.getState().setWaveform(m.id, p)).catch(() => {});
    }
  }
}

export async function importPaths(paths: string[]): Promise<MediaItem[]> {
  const st = useEditor.getState();
  // Android pickers return content:// URIs (often without a file name): copy them
  // to a local file first so FFmpeg can read them and the extension is known.
  // The copy is named by a code: remember what the user calls the file.
  const names = new Map<string, string>();
  paths = await Promise.all(
    paths.map(async (p) => {
      if (!p.startsWith("content://")) return p;
      const local = await api.localizeMedia(p).catch(() => p);
      const name = pickedName(p);
      if (name) names.set(local, name);
      return local;
    }),
  );
  const files = paths.filter((p) => MEDIA_EXT.includes((p.split(".").pop() ?? "").toLowerCase()));
  if (files.length < paths.length) st.toast("error", t("media.unsupported", { count: paths.length - files.length }));
  if (!files.length) return [];
  if (files.length > 1) st.toast("info", t("media.importing", { count: files.length }));
  const items: MediaItem[] = [];
  await Promise.all(
    files.map(async (path) => {
      const existing = useEditor.getState().project.media.find((m) => m.path === path);
      if (existing) {
        items.push(existing);
        return;
      }
      try {
        const info = await api.probe(path);
        items.push({
          id: uid("m"),
          name: names.get(path) ?? info.name,
          path: info.path,
          kind: info.kind,
          duration: info.duration,
          width: info.width,
          height: info.height,
          fps: info.fps,
          hasAudio: info.hasAudio,
          hasVideo: info.hasVideo,
          size: info.size,
        });
      } catch (e) {
        useEditor.getState().toast("error", `${t("media.failed", { name: names.get(path) ?? path.split(/[\\/]/).pop() ?? path })}: ${errorMessage(e)}`);
      }
    }),
  );
  // Keep the user's selection order.
  items.sort((a, b) => files.indexOf(a.path) - files.indexOf(b.path));
  const fresh = items.filter((m) => !useEditor.getState().project.media.some((x) => x.id === m.id));
  if (fresh.length) useEditor.getState().addMedia(fresh);
  loadMediaAssets(fresh);
  return items;
}

/**
 * Places a bundled animated sticker (transparent WebM) as an overlay at `at`
 * (default: playhead). It lands on its own video track above the footage.
 */
export async function addStickerVideo(path: string, at?: number): Promise<boolean> {
  const [m] = await importPaths([path]);
  if (!m) return false;
  // Square stickers fit the frame's short edge at scale 1; 0.4 ≈ 40% of it.
  useEditor.getState().applyTemplate(
    [
      {
        track: "video",
        kind: "media",
        mediaId: m.id,
        start: 0,
        duration: m.duration > 0 ? m.duration : 3,
        name: m.name,
        transform: { scale: 0.4 },
        transition: { type: "zoom", duration: 0.25 },
        // Stretching the sticker on the timeline repeats its animation.
        loop: true,
      },
    ],
    at,
  );
  return true;
}

/** Saves the edit as FCPXML (DaVinci Resolve / Final Cut Pro). */
export async function exportFcpxml(): Promise<boolean> {
  const st = useEditor.getState();
  const path = await save({
    defaultPath: `${st.project.name.replace(/\.kurgu$/i, "")}.fcpxml`,
    filters: [{ name: "FCPXML", extensions: ["fcpxml"] }],
  });
  if (!path) return false;
  try {
    const out = path.startsWith("content://") || /\.fcpxml$/i.test(path) ? path : `${path}.fcpxml`;
    await api.writeTextFile(out, toFcpxml(st.project));
    st.toast("success", t("export.fcpxmlDone"));
    return true;
  } catch (e) {
    st.toast("error", errorMessage(e));
    return false;
  }
}

/** Length of a freeze frame, seconds. */
export const FREEZE_LENGTH = 2;

/**
 * Freeze frame: the picture at the playhead held for FREEZE_LENGTH seconds,
 * on `clipId` (else the selected / topmost video under the playhead).
 */
export async function freezeFrame(clipId?: string): Promise<boolean> {
  const s = useEditor.getState();
  const at = s.playhead;
  const all = s.project.tracks.flatMap((t) => t.clips);
  const isVideoAt = (c: (typeof all)[number] | undefined) =>
    !!c && c.kind === "media" && at >= c.start && at <= c.start + c.duration && s.project.media.find((m) => m.id === c.mediaId)?.kind === "video";
  let clip = all.find((c) => c.id === clipId);
  if (!isVideoAt(clip)) clip = all.find((c) => s.selected.includes(c.id) && isVideoAt(c));
  if (!isVideoAt(clip)) clip = mediaUnderPlayhead(s) ?? undefined;
  const media = clip && s.project.media.find((m) => m.id === clip!.mediaId);
  if (!clip || !media || media.kind !== "video") {
    s.toast("info", t("freeze.none"));
    return false;
  }
  try {
    const src = Math.min(Math.max(0, media.duration - 0.04), srcAt(clip, at - clip.start));
    const png = await api.grabFrame(media.path, src);
    const [img] = await importPaths([png]);
    if (!img) return false;
    const ok = useEditor.getState().insertFreeze(clip.id, at, img.id, FREEZE_LENGTH);
    if (ok) useEditor.getState().toast("success", t("freeze.done"));
    return ok;
  } catch (e) {
    useEditor.getState().toast("error", errorMessage(e));
    return false;
  }
}

export async function importDialog() {
  const res = await open({
    multiple: true,
    directory: false,
    filters: [{ name: t("media.title"), extensions: MEDIA_EXT }],
  });
  if (!res) return;
  await importPaths(Array.isArray(res) ? res : [res]);
}

/**
 * Phone: picks from the gallery (or, for `sound`, the files) and puts the result
 * on the timeline at once. Footage goes to the end of the main track; `overlay`
 * and sounds go at the playhead on a layer that is free there. Returns the new clips.
 */
export async function pickToTimeline(what: "footage" | "overlay" | "sound", onBusy?: (busy: boolean) => void): Promise<string[]> {
  const res = await open({
    multiple: true,
    directory: false,
    ...(what === "sound" ? { filters: [{ name: t("track.audio"), extensions: AUDIO_EXT }] } : { pickerMode: "media" as const, filters: [{ name: t("media.title"), extensions: [...VIDEO_EXT, ...IMAGE_EXT] }] }),
  }).catch(() => null);
  if (!res) return [];
  onBusy?.(true);
  try {
    return placeMedia(await importPaths(Array.isArray(res) ? res : [res]), what);
  } finally {
    onBusy?.(false);
  }
}

/** Puts imported media on the timeline the way `pickToTimeline` describes. */
export function placeMedia(items: MediaItem[], what: "footage" | "overlay" | "sound"): string[] {
  const st = useEditor.getState();
  const ids: string[] = [];
  if (!items.length) return ids;
  // The first footage decides the frame: a phone video held upright makes an upright project.
  const first = items.find((m) => m.kind !== "audio" && m.width > 0 && m.height > 0);
  if (first && what === "footage" && projectDuration(st.project) <= 0) {
    const { width, height } = frameFor(first.width, first.height);
    st.commit((p) => void (p.settings = { ...p.settings, width, height }));
  }
  let at = useEditor.getState().playhead;
  for (const m of items) {
    const s = useEditor.getState();
    if (what === "footage" && m.kind !== "audio") {
      const id = s.addMediaClip(m.id, mainTrack(s.project)?.id);
      if (id) ids.push(id);
      continue;
    }
    const kind = m.kind === "audio" ? "audio" : "video";
    const len = m.kind === "image" ? DEFAULT_STILL_DURATION : m.duration;
    const main = mainTrack(s.project)?.id;
    let track = s.project.tracks.find((x) => x.kind === kind && !x.locked && x.id !== main && !overlaps(x, at, len));
    if (!track) {
      const had = new Set(s.project.tracks.map((x) => x.id));
      s.addTrack(kind);
      track = useEditor.getState().project.tracks.find((x) => !had.has(x.id));
    }
    const id = useEditor.getState().addMediaClip(m.id, track?.id, at);
    if (!id) continue;
    // An overlay starts smaller than the frame, so the picture under it shows.
    if (kind === "video") useEditor.getState().updateClip(id, (c) => void (c.transform.scale = 0.5));
    ids.push(id);
    if (m.kind === "audio") at += len;
  }
  if (ids.length) useEditor.getState().select([ids[ids.length - 1]]);
  useEditor.getState().goToClips(ids);
  return ids;
}

/** Project size for footage of w×h: the nearest common shape, 1080 px on the short side. */
export function frameFor(w: number, h: number): { width: number; height: number } {
  const shapes = [16 / 9, 9 / 16, 1, 4 / 5, 4 / 3, 3 / 4];
  const a = w / h;
  const near = shapes.reduce((b, x) => (Math.abs(Math.log(x / a)) < Math.abs(Math.log(b / a)) ? x : b));
  const even = (v: number) => Math.round(v / 2) * 2;
  return near >= 1 ? { width: even(1080 * near), height: 1080 } : { width: 1080, height: even(1080 / near) };
}

/**
 * "Photo layer": picks images and puts each on its own track above the video,
 * at the playhead. Duration, position, size, animation… are then edited like any clip.
 */
export async function addPhotoLayerDialog() {
  const res = await open({
    multiple: true,
    directory: false,
    filters: [{ name: t("photo.files"), extensions: IMAGE_EXT }],
  });
  if (!res) return;
  const items = (await importPaths(Array.isArray(res) ? res : [res])).filter((m) => m.kind === "image");
  const st = useEditor.getState();
  if (!items.length) return st.toast("info", t("photo.none"));
  const ids = st.addPhotoLayers(items.map((m) => m.id));
  if (ids.length) st.toast("success", t("photo.added", { count: ids.length }));
}

/** Picks a picture file as the project's cover (embedded in exported MP4 / MOV / MKV). */
export async function pickCoverImage() {
  const res = await open({
    multiple: false,
    directory: false,
    filters: [{ name: t("photo.files"), extensions: IMAGE_EXT }],
  });
  let path = Array.isArray(res) ? res[0] : res;
  if (!path) return;
  const st = useEditor.getState();
  const name = pickedName(path);
  // Android: the picker's address stops working later and FFmpeg can't read it; keep a copy.
  if (path.startsWith("content://")) {
    try {
      path = await api.localizeMedia(path);
    } catch (e) {
      return st.toast("error", errorMessage(e));
    }
  }
  st.setCoverImage(path);
  st.toast("success", t("cover.imageSet", { name: name || (path.split(/[\\/]/).pop() ?? path) }));
}

export async function newProject(name: string, settings: Partial<ProjectSettings>) {
  if (!(await confirmDiscard())) return false;
  useEditor.getState().loadProject(createProject(name, settings), null);
  return true;
}

export async function applyLoadedProject(project: Project, path: string | null) {
  const st = useEditor.getState();
  st.loadProject(project, path);
  await checkMissingMedia(true);
  loadMediaAssets(project.media.filter((m) => !useEditor.getState().missing.includes(m.id)));
}

/** Finds media whose file is gone; `ask` opens the relink window when there are any. */
export async function checkMissingMedia(ask = false): Promise<number> {
  const media = useEditor.getState().project.media;
  const exists = await Promise.all(media.map((m) => (m.path.startsWith("content://") ? true : api.pathExists(m.path).catch(() => true))));
  const missing = media.filter((_, i) => !exists[i]).map((m) => m.id);
  useEditor.setState({ missing });
  if (missing.length && ask) useEditor.getState().openDialog("relink");
  return missing.length;
}

const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, "");
const baseOf = (p: string) => p.split(/[\\/]/).pop() ?? p;

/**
 * Points a missing media item at a new file (keeps its id, so every clip
 * follows). Other missing files with the same name in the new folder are
 * relinked too. Returns how many items were relinked.
 */
export async function relinkMedia(mediaId: string, newPath: string): Promise<number> {
  const st = useEditor.getState();
  const targets: { id: string; path: string }[] = [{ id: mediaId, path: newPath }];
  const dir = dirOf(newPath);
  const sep = newPath.includes("\\") ? "\\" : "/";
  for (const m of st.project.media) {
    if (m.id === mediaId || !st.missing.includes(m.id)) continue;
    const guess = `${dir}${sep}${baseOf(m.path)}`;
    if (await api.pathExists(guess).catch(() => false)) targets.push({ id: m.id, path: guess });
  }
  const infos = await Promise.all(
    targets.map(async (x) => {
      try {
        return { ...x, info: await api.probe(x.path) };
      } catch (e) {
        if (x.id === mediaId) throw e;
        return null;
      }
    }),
  );
  const ok = infos.filter((x): x is NonNullable<typeof x> => !!x);
  st.commit((p) => {
    for (const { id, info } of ok) {
      const m = p.media.find((x) => x.id === id);
      if (!m) continue;
      Object.assign(m, { path: info.path, name: info.name, duration: info.duration, width: info.width, height: info.height, fps: info.fps, hasAudio: info.hasAudio, hasVideo: info.hasVideo, size: info.size });
    }
  });
  const ids = new Set(ok.map((x) => x.id));
  useEditor.setState((s) => {
    const thumbs = { ...s.thumbs };
    const waveforms = { ...s.waveforms };
    for (const id of ids) {
      delete thumbs[id];
      delete waveforms[id];
      forgetScrub(id);
    }
    return { missing: s.missing.filter((id) => !ids.has(id)), thumbs, waveforms };
  });
  loadMediaAssets(useEditor.getState().project.media.filter((m) => ids.has(m.id)));
  return ok.length;
}

/** Asks for the new location of one missing media item. */
export async function pickRelink(mediaId: string): Promise<number> {
  const m = useEditor.getState().project.media.find((x) => x.id === mediaId);
  const res = await open({
    multiple: false,
    directory: false,
    title: m ? t("relink.pickTitle", { name: m.name }) : undefined,
    filters: [{ name: t("media.title"), extensions: MEDIA_EXT }],
  });
  if (!res || Array.isArray(res)) return 0;
  try {
    const path = res.startsWith("content://") ? await api.localizeMedia(res) : res;
    return await relinkMedia(mediaId, path);
  } catch (e) {
    useEditor.getState().toast("error", errorMessage(e));
    return 0;
  }
}

/** Opens a project file by path (menu, or a .kurgu double-clicked in Explorer). */
export async function openProjectPath(path: string) {
  try {
    const p = await api.loadProject(path);
    await applyLoadedProject(p, path);
    useEditor.getState().toast("success", t("project.loaded"));
    return true;
  } catch (e) {
    useEditor.getState().toast("error", errorMessage(e));
    return false;
  }
}

export async function openProject() {
  if (!(await confirmDiscard())) return;
  const path = await open({ multiple: false, filters: PROJECT_FILTER });
  if (!path || Array.isArray(path)) return;
  await openProjectPath(path);
}

export async function saveProject(saveAs = false) {
  const st = useEditor.getState();
  let path = st.filePath;
  const picking = !path || saveAs;
  if (!path || saveAs) {
    // Android: the address has no name in it; offer the one the opened file has.
    const known = path?.startsWith("content://") ? pickedName(path).replace(/\.(kurgu|json)$/i, "") : "";
    path = await save({ defaultPath: `${known || st.project.name}.kurgu`, filters: PROJECT_FILTER });
    if (!path) return false;
    // The backend writes projects only as .kurgu / .json files.
    if (!path.startsWith("content://") && !/\.(kurgu|json)$/i.test(path)) path = `${path}.kurgu`;
  }
  try {
    await api.saveProject(path, st.project);
    useEditor.getState().markSaved(path);
    useEditor.getState().toast("success", t("project.saved"));
    return true;
  } catch (e) {
    // Android lets the app only read a file picked with "open", and forgets a chosen
    // place after a restart: ask where to save instead of failing.
    if (!picking && path.startsWith("content://")) {
      useEditor.getState().toast("info", t("project.pickPlace"));
      return saveProject(true);
    }
    useEditor.getState().toast("error", errorMessage(e));
    return false;
  }
}

const EXT: Record<ExportSettings["format"], string> = {
  mp4: "mp4",
  webm: "webm",
  mov: "mov",
  gif: "gif",
  mp3: "mp3",
  wav: "wav",
  mkv: "mkv",
  avi: "avi",
  flac: "flac",
  ogg: "ogg",
};

/**
 * The chosen export file always gets the format's extension. A name typed as
 * "deneme.kurgu" (or any other extension) became a video file named like a
 * project — and could overwrite the project itself.
 */
export function exportPath(path: string, ext: string): string {
  if (path.startsWith("content://")) return path; // the Android picker owns the name
  const m = /\.([^.\\/]+)$/.exec(path);
  const cur = m?.[1].toLowerCase();
  if (cur === ext) return path;
  if (cur === "kurgu" || (cur && EXPORT_EXTS.includes(cur))) return path.slice(0, -m![0].length) + "." + ext;
  return `${path}.${ext}`;
}

const EXPORT_EXTS = ["mp4", "webm", "mov", "gif", "mp3", "wav", "mkv", "avi", "flac", "ogg", "m4a", "aac"];

/**
 * Subtitle tracks on export:
 *  - "burn": drawn into the picture (default, works everywhere)
 *  - "soft": muxed as selectable subtitle tracks (MP4/MOV/MKV/WebM)
 *  - "file": burned-in picture stays clean; .srt files are saved next to the video
 */
export type SubtitleMode = "burn" | "soft" | "file";

/** Feedback while the export is prepared in the page (text frames), before FFmpeg starts. */
export type ExportPrep = {
  /** Called once the destination is chosen, then while texts are drawn: done (with a fraction) of total. */
  onPreparing?: (path: string, done: number, total: number) => void;
  /** True once the user cancelled: preparation stops and nothing is exported. */
  cancelled?: () => boolean;
};

export async function startExport(settings: ExportSettings, subMode: SubtitleMode = "burn", prep: ExportPrep = {}): Promise<string | null> {
  let { project } = useEditor.getState();
  if (projectDuration(project) <= 0) {
    useEditor.getState().toast("error", t("export.empty"));
    return null;
  }
  const audioOnly = AUDIO_FORMATS.includes(settings.format);
  const picked = await save({
    defaultPath: `${project.name.replace(/\.kurgu$/i, "")}.${EXT[settings.format]}`,
    filters: [{ name: t(audioOnly ? "export.audioFile" : "export.videoFile"), extensions: [EXT[settings.format]] }],
  });
  if (!picked) return null;
  const outputPath = exportPath(picked, EXT[settings.format]);
  // Exporting over a video the project uses would destroy that video.
  const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();
  const clash = project.media.find((m) => norm(m.path) === norm(outputPath));
  if (clash) {
    useEditor.getState().toast("error", t("export.overwritesSource", { name: clash.name }));
    return null;
  }

  prep.onPreparing?.(outputPath, 0, 0);

  // Subtitle tracks that are not burned in are left out of the picture.
  const subTracks = project.tracks.filter((x) => x.kind === "text" && x.subtitle && !x.hidden && x.clips.length);
  if (subMode !== "burn" && subTracks.length && !audioOnly) {
    const ids = new Set(subTracks.map((x) => x.id));
    project = { ...project, tracks: project.tracks.map((x) => (ids.has(x.id) ? { ...x, hidden: true } : x)) };
    const subs: { path: string; lang: string }[] = [];
    const range: [number, number] | undefined =
      settings.rangeStart != null || settings.rangeEnd != null ? [settings.rangeStart ?? 0, settings.rangeEnd ?? Infinity] : undefined;
    for (const st of subTracks) {
      const srt = toSrt(st, range);
      if (!srt.trim()) continue; // nothing of this track inside the exported range
      // A content:// destination (Android) has no folder to put a sidecar file in.
      if (subMode === "file" && outputPath.startsWith("content://")) {
        continue;
      } else if (subMode === "file") {
        await api.writeTextFile(outputPath.replace(/\.[^.\\/]+$/, "") + `.${st.subtitle}.srt`, srt);
      } else {
        subs.push({ path: await api.writeTempText(`${project.id}-${st.subtitle}.srt`, srt), lang: st.subtitle! });
      }
    }
    if (subMode === "soft") settings = { ...settings, subtitles: subs };
  }

  // The picture as the preview draws it: entry transitions straddle their cuts.
  project = centerTransitions(project);
  const overlays: ({ clipId: string; pngBase64: string } | { clipId: string; frames: string })[] = [];
  const frameSets: string[] = [];
  const fps = settings.fps > 0 ? settings.fps : project.settings.fps || 30;
  try {
    if (!audioOnly) {
      const tails = computeTails(project);
      const texts = project.tracks.filter((x) => !x.hidden).flatMap((x) => x.clips.filter((c) => c.kind === "text"));
      let done = 0;
      prep.onPreparing?.(outputPath, 0, texts.length);
      for (const tr of project.tracks) {
        if (tr.hidden) continue;
        for (const c of tr.clips) {
          if (c.kind !== "text") continue;
          if (prep.cancelled?.()) {
            for (const id of frameSets) void api.framesClear(id).catch(() => {});
            discardEmpty(outputPath);
            return null;
          }
          const at = done++;
          prep.onPreparing?.(outputPath, at, texts.length);
          if (textFramed(c, project.settings)) {
            const id = await renderTextFrames(project, c, fps, tails.get(c.id)?.tail ?? 0, {
              onProgress: (n, of) => prep.onPreparing?.(outputPath, at + n / of, texts.length),
              cancelled: prep.cancelled,
            });
            frameSets.push(id);
            overlays.push({ clipId: c.id, frames: id });
          } else overlays.push({ clipId: c.id, pngBase64: await rasterizeText(project, c) });
        }
      }
    }
    if (prep.cancelled?.()) {
      for (const id of frameSets) void api.framesClear(id).catch(() => {});
      discardEmpty(outputPath);
      return null;
    }
    await api.exportStart({ project: withMotion(project), outputPath, settings, overlays });
  } catch (e) {
    for (const id of frameSets) void api.framesClear(id).catch(() => {});
    discardEmpty(outputPath);
    if (prep.cancelled?.()) return null;
    throw e;
  }
  return outputPath;
}

/**
 * The project as the export needs it: every animated clip carries its motion
 * expressions (engine/motion.ts) and shape-reveal transitions their mask.
 * Text rendered frame by frame already contains its motion.
 */
function withMotion(project: Project): Project {
  const { width: W, height: H } = project.settings;
  return {
    ...project,
    tracks: project.tracks.map((tr) => ({
      ...tr,
      clips: tr.clips.map((c) => {
        const out: Clip & { motion?: unknown } = { ...c };
        // Expressions only ever come from our generators, never from the project file.
        delete out.motion;
        if (c.transitionIn) {
          const { expr: _ignored, ...rest } = c.transitionIn;
          out.transitionIn = rest;
        }
        const framed = c.kind === "text" && textFramed(c, project.settings);
        const m = framed ? null : motionExport(c, W, H);
        if (m) out.motion = m;
        const mask = c.transitionIn ? maskExportExpr(c.transitionIn.type) : undefined;
        if (out.transitionIn && mask) out.transitionIn = { ...out.transitionIn, expr: mask };
        return out;
      }),
    })),
  };
}

/**
 * Text drawn frame by frame for the export: per-letter animations, and any text
 * that moves (keyframes, entry / exit / loop animations, scrolling). FFmpeg
 * places an overlay on whole pixels only, so a slowly moving text stepped
 * unevenly (3, 3, 4 px…) and looked jerky; the canvas draws between pixels,
 * exactly like the preview.
 */
function textFramed(c: Clip, s: ProjectSettings): boolean {
  return hasTextAnim(c) || hasMotion(c, s.width, s.height);
}

/** Frames of an animated text clip at the export rate, from clip-local 0 (plus the tail under a following transition). */
async function renderTextFrames(project: Project, clip: Clip, fps: number, tail: number, job: Pick<FrameJob, "onProgress" | "cancelled">): Promise<string> {
  const { loadBundledFonts } = await import("./fonts");
  await loadBundledFonts();
  if (clip.text) {
    try {
      await document.fonts.load(`${clip.text.italic ? "italic " : ""}${clip.text.bold ? 700 : 400} 48px ${clip.text.fontFamily}`, clip.text.content || "A");
    } catch {
      /* falls back like the preview */
    }
  }
  await document.fonts.ready;
  const { width: W, height: H } = project.settings;
  const D = Math.max(0.05, clip.duration);
  const count = Math.ceil((D + tail) * fps) + 2;
  const a = clip.textAnim ?? {};
  // Stretches where nothing moves reuse the previous frame's PNG.
  const busy = (local: number) => {
    if (a.loop || clip.animLoop || (clip.posKeys?.length ?? 0) > 1) return true;
    const inEnd = Math.max(a.in?.duration ?? 0, clip.animIn?.duration ?? 0, clip.transitionIn ? clip.transitionIn.duration : 0) + (clip.vLead ?? 0);
    const outLen = Math.max(a.out?.duration ?? 0, clip.animOut?.duration ?? 0);
    return local <= inEnd + 1e-6 || local >= D - outLen - 1e-6;
  };
  const toast = useEditor.getState().toast;
  toast("info", t("export.textFrames"));
  return renderFrameSet({
    ...job,
    tag: "text",
    width: W,
    height: H,
    count,
    key: (i) => (busy(Math.min(i / fps, D)) ? null : "still"),
    draw: (ctx, i) => {
      const local = Math.min(i / fps, D - 1e-4);
      drawText(ctx, clip, W, H, 1, { motion: motionAt(clip, local, W, H), local });
    },
  });
}

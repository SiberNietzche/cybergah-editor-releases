import { create } from "zustand";
import { localAt, srcAt } from "../engine/speed";
import {
  DEFAULT_FILTERS,
  DEFAULT_TEXT,
  DEFAULT_TRANSFORM,
  clipEnd,
  projectDuration,
  type Clip,
  type Effect,
  type Filters,
  type MediaItem,
  type Project,
  type ProjectSettings,
  type TextStyle,
  type Track,
  type TrackKind,
  type Transition,
  type Transform,
  clipPos,
  KEY_SNAP,
} from "../types/project";

/** One layer of a template, placed relative to the insertion point. */
export interface TemplateItem {
  track: "video" | "text";
  /** Separate lanes of the same kind go on separate tracks. */
  lane?: number;
  kind: "text" | "color" | "media";
  /** For kind "media": an item already in project.media (animated stickers). */
  mediaId?: string;
  start: number;
  duration: number;
  text?: Partial<TextStyle>;
  color?: string;
  name?: string;
  transform?: Partial<Transform>;
  transition?: Transition;
  effect?: Effect;
  fadeOut?: number;
  /** Repeat the source when stretched longer than it (animated stickers). */
  loop?: boolean;
}
import { clamp, uid } from "../lib/util";
import { cueClips } from "../lib/subtitles";
import { fitTextWidth } from "../lib/clipsize";
import type { FfmpegStatus } from "../lib/api";
import { t } from "../i18n";

const HISTORY_LIMIT = 200;
const MERGE_WINDOW_MS = 1200;
export const MIN_CLIP = 1 / 30;
export const DEFAULT_STILL_DURATION = 5;

export interface Toast {
  id: string;
  kind: "info" | "success" | "error";
  text: string;
}

export function createProject(name?: string, settings?: Partial<ProjectSettings>): Project {
  return {
    version: 1,
    id: uid("p"),
    name: name || t("project.untitled"),
    settings: { width: 1920, height: 1080, fps: 30, background: "#000000", ...settings },
    media: [],
    tracks: [
      newTrack("text", t("track.text") + " 1"),
      newTrack("video", t("track.video") + " 1"),
      newTrack("audio", t("track.audio") + " 1"),
    ],
    markers: [],
  };
}

export function newTrack(kind: TrackKind, name: string): Track {
  return { id: uid("t"), kind, name, muted: false, hidden: false, locked: false, clips: [] };
}

function baseClip(partial: Partial<Clip> & Pick<Clip, "kind" | "start" | "duration">): Clip {
  return {
    id: uid("c"),
    mediaId: null,
    inPoint: 0,
    speed: 1,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    transform: { ...DEFAULT_TRANSFORM },
    filters: { ...DEFAULT_FILTERS },
    text: null,
    color: null,
    name: null,
    transitionIn: null,
    effect: null,
    ...partial,
  };
}

/** Which track kind accepts a clip. Images and video live on video tracks. */
export function trackKindFor(clip: Clip, media?: MediaItem): TrackKind {
  if (clip.kind === "text") return "text";
  if (clip.kind === "effect") return "effect";
  if (clip.kind === "color") return "video";
  return media?.kind === "audio" ? "audio" : "video";
}

export function canPlaceOn(track: Track, clip: Clip, media?: MediaItem): boolean {
  const want = trackKindFor(clip, media);
  if (want === track.kind) return true;
  // A video's sound alone may live on an audio track (detached audio).
  if (track.kind === "audio" && clip.kind === "media" && media?.kind === "video" && media.hasAudio) return true;
  // Text and colour layers may also sit on video tracks (overlay layers).
  return track.kind === "video" && (clip.kind === "text" || clip.kind === "color");
}

/**
 * Two touching clips can be merged back into one when the second simply
 * continues the first: same source picked up where the first ended, same
 * speed — i.e. the two halves of a split (or a colour / text clip cut in two).
 */
export function canJoin(a: Clip, b: Clip): boolean {
  // A transition on that cut disappears with the cut itself.
  if (a.kind !== b.kind || Math.abs(clipEnd(a) - b.start) > 1e-3) return false;
  switch (a.kind) {
    case "media":
      return (
        a.mediaId === b.mediaId &&
        Math.abs(a.speed - b.speed) < 1e-6 &&
        JSON.stringify(a.ramp ?? null) === JSON.stringify(b.ramp ?? null) &&
        Math.abs(srcAt(a, a.duration) - b.inPoint) < 0.05
      );
    case "color":
      return a.color === b.color;
    case "text":
      return a.text?.content === b.text?.content;
    case "effect":
      return JSON.stringify(a.effect) === JSON.stringify(b.effect) && JSON.stringify(a.filters) === JSON.stringify(b.filters);
  }
}

/** Returns the earliest start >= `desired` where a clip of `duration` fits in `track`. */
export function findFreeStart(track: Track, desired: number, duration: number, ignoreId?: string): number {
  const others = track.clips.filter((c) => c.id !== ignoreId).sort((a, b) => a.start - b.start);
  let start = Math.max(0, desired);
  for (const c of others) {
    if (start + duration <= c.start + 1e-6) break;
    if (start < clipEnd(c) - 1e-6) start = clipEnd(c);
  }
  return start;
}

export function overlaps(track: Track, start: number, duration: number, ignoreId?: string) {
  return track.clips.some((c) => c.id !== ignoreId && start < clipEnd(c) - 1e-6 && start + duration > c.start + 1e-6);
}

export function maxDurationFor(clip: Clip, media?: MediaItem): number {
  if (clip.kind !== "media" || !media || media.kind === "image" || clip.loop) return Infinity;
  return Math.max(MIN_CLIP, localAt(clip, media.duration));
}

/** Bundled animated stickers (…/stickers/<pack>/x.webm) repeat when stretched. */
export function isStickerPath(path: string): boolean {
  return /[\\/]stickers[\\/][^\\/]+[\\/][^\\/]+\.webm$/i.test(path);
}

/**
 * Moves clips `ids` by `dt` seconds. With every moved clip on one track,
 * `destTrackId` may send them to another track. Clips dropped on top of
 * others take their place: they go in front of the clip under the pointer
 * (or after it, past its middle), the clips behind move right and, on the
 * same track, the hole they left closes — so clips can pass each other.
 */
export function applyMove(p: Project, ids: Set<string>, dtIn: number, destTrackId: string | null, pointerTime: number) {
  const moving: { clip: Clip; from: Track }[] = [];
  for (const tr of p.tracks) {
    if (tr.locked) continue;
    for (const c of tr.clips) if (ids.has(c.id)) moving.push({ clip: c, from: tr });
  }
  if (!moving.length) return;
  const dt = Math.max(dtIn, -Math.min(...moving.map((m) => m.clip.start)));
  const singleTrack = new Set(moving.map((m) => m.from.id)).size === 1;
  const target = destTrackId ? p.tracks.find((x) => x.id === destTrackId) : undefined;
  const mediaOf = (c: Clip) => p.media.find((m) => m.id === c.mediaId);
  const useTarget =
    singleTrack && !!target && !target.locked && moving.every((m) => m.from.id === target.id || canPlaceOn(target, m.clip, mediaOf(m.clip)));

  const groups = new Map<Track, { clip: Clip; from: Track; orig: number }[]>();
  for (const m of moving) {
    const dest = useTarget ? target! : m.from;
    if (!groups.has(dest)) groups.set(dest, []);
    groups.get(dest)!.push({ ...m, orig: m.clip.start });
    m.from.clips = m.from.clips.filter((c) => c.id !== m.clip.id);
  }

  for (const [dest, group] of groups) {
    for (const g of group) g.clip.start = g.orig + dt;
    const stationary = dest.clips;
    const hits = stationary.filter((s) => group.some((g) => g.clip.start < clipEnd(s) - 1e-6 && clipEnd(g.clip) > s.start + 1e-6));
    if (hits.length) {
      const blockStart = Math.min(...group.map((g) => g.clip.start));
      const blockEnd = Math.max(...group.map((g) => clipEnd(g.clip)));
      const T = stationary.find((s) => pointerTime >= s.start && pointerTime < clipEnd(s)) ?? hits.sort((a, b) => a.start - b.start)[0];
      const before = pointerTime < T.start + T.duration / 2;
      // Same track: close the hole the moved clips left behind.
      if (group.every((g) => g.from === dest)) {
        const o0 = Math.min(...group.map((g) => g.orig));
        const o1 = Math.max(...group.map((g) => g.orig + g.clip.duration));
        const inside = stationary.some((s) => s.start < o1 - 1e-6 && clipEnd(s) > o0 + 1e-6);
        if (!inside && stationary.some((s) => Math.abs(s.start - o1) < 1e-3)) {
          for (const s of stationary) if (s.start >= o1 - 1e-6) s.start -= o1 - o0;
        }
      }
      const at = before ? T.start : clipEnd(T);
      const following = stationary.filter((s) => s.start >= at - 1e-6);
      if (following.length) {
        const need = at + (blockEnd - blockStart) - Math.min(...following.map((s) => s.start));
        if (need > 1e-6) for (const s of following) s.start += need;
      }
      for (const g of group) g.clip.start = at + (g.clip.start - blockStart);
    }
    dest.clips.push(...group.map((g) => g.clip));
  }
}

/** Where a drop would insert (for the drag indicator), or null for a free placement. */
export function dropInsertPoint(track: Track, ids: Set<string>, start: number, end: number, pointerTime: number): number | null {
  const stationary = track.clips.filter((c) => !ids.has(c.id));
  const hits = stationary.filter((s) => start < clipEnd(s) - 1e-6 && end > s.start + 1e-6);
  if (!hits.length) return null;
  const T = stationary.find((s) => pointerTime >= s.start && pointerTime < clipEnd(s)) ?? hits.sort((a, b) => a.start - b.start)[0];
  return pointerTime < T.start + T.duration / 2 ? T.start : clipEnd(T);
}

/** Sorted, non-overlapping union of time ranges. */
function mergeRanges(input: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...input].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1e-6) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

const AUTO_RIPPLE_KEY = "kurgu.autoRipple";
function loadAutoRipple(): boolean {
  try {
    return localStorage.getItem(AUTO_RIPPLE_KEY) !== "off";
  } catch {
    return true;
  }
}

function findClip(p: Project, id: string): { track: Track; clip: Clip; index: number } | null {
  for (const track of p.tracks) {
    const index = track.clips.findIndex((c) => c.id === id);
    if (index >= 0) return { track, clip: track.clips[index], index };
  }
  return null;
}

export interface EditorState {
  project: Project;
  filePath: string | null;
  dirty: boolean;
  past: Project[];
  future: Project[];
  lastMergeKey: string | null;
  lastMergeAt: number;

  selected: string[];
  selectedMedia: string | null;
  playhead: number;
  playing: boolean;
  zoom: number; // pixels per second
  /** Lowest zoom: the whole project fits the timeline (set by the timeline). */
  minZoom: number;
  setMinZoom: (z: number) => void;
  snapping: boolean;
  /** Playback stops here (transition preview); cleared by any play / pause. */
  playUntil: number | null;
  /** Plays [from, to] once (e.g. a transition that was just added). */
  previewRange: (from: number, to: number) => void;
  /** Sets (or with null removes) the cover frame. */
  setCover: (time: number | null) => void;

  ffmpeg: FfmpegStatus | null;
  toasts: Toast[];
  thumbs: Record<string, string[]>; // mediaId -> thumbnail paths
  waveforms: Record<string, number[]>; // mediaId -> peaks
  dialog: null | "export" | "newProject" | "projectSettings" | "shortcuts" | "about" | "prefs" | "guide" | "relink";
  /** Media ids whose files could not be found (relink window). */
  missing: string[];

  // history-aware mutation
  commit: (mutate: (draft: Project) => void, mergeKey?: string) => void;
  undo: () => void;
  redo: () => void;

  // project lifecycle
  loadProject: (p: Project, path: string | null) => void;
  markSaved: (path: string) => void;

  // media
  addMedia: (items: MediaItem[]) => void;
  removeMedia: (id: string) => void;
  setThumbs: (mediaId: string, paths: string[]) => void;
  setWaveform: (mediaId: string, peaks: number[]) => void;

  // clips
  addMediaClip: (mediaId: string, trackId?: string, start?: number) => string | null;
  addTextClip: (style?: Partial<TextStyle>, name?: string) => void;
  addColorClip: (color: string) => void;
  /** Adds an effect layer (applies to everything below it) at `at` (default playhead). */
  addEffectLayer: (patch: { effect?: Effect | null; filters?: Filters; name?: string }, at?: number, trackId?: string) => void;
  /** Hover preview: renders `apply(clip)` for `ids` without touching the project. */
  /** `apply` gets the seconds since the hover started (`animate` re-renders every frame). */
  preview: { ids: string[]; apply: (c: Clip, phase: number) => Clip; animate?: boolean; since: number } | null;
  setPreview: (p: EditorState["preview"]) => void;
  /** Changes one clip, or several (multi-selection edits: one undo step; locked tracks skipped). */
  updateClip: (id: string | string[], patch: Partial<Clip> | ((c: Clip) => void), mergeKey?: string) => void;
  moveClip: (id: string, start: number, trackId: string, mergeKey?: string) => void;
  /** Moves several clips together (one undo step); see applyMove. */
  /** `gapless`: a track without gaps before the move has none after it either. */
  moveClips: (ids: string[], dt: number, destTrackId: string | null, pointerTime: number, gapless?: string) => void;
  trimClip: (id: string, side: "left" | "right", time: number, mergeKey?: string) => void;
  /**
   * Touch trimming on the main track: the edge moves by `delta` s from where it is in
   * `base`, and everything after the clip moves with its end (no gap, nothing blocked).
   * With `push` (the other layers) the clip is trimmed in place and first grows into the
   * free space; only then the clips behind it on its own track make room.
   */
  rippleTrim: (base: Project, id: string, side: "left" | "right", delta: number, mergeKey?: string, push?: boolean) => void;
  splitAt: (time?: number) => void;
  /**
   * Deletes the selection. With `ripple` (default: `autoRipple`) the hole closes:
   * later clips on that track move left, and so do later clips on every other
   * track that has nothing in the removed stretch (layers stay in step).
   */
  deleteSelected: (ripple?: boolean) => void;
  /** Delete closes the gap by itself (saved in localStorage). */
  autoRipple: boolean;
  setAutoRipple: (on: boolean) => void;
  /** Sets (or with null removes) a picture file as the cover. */
  setCoverImage: (path: string | null) => void;
  duplicateSelected: () => void;
  setTransition: (clipIds: string[], transition: Transition | null) => void;
  setEffect: (clipIds: string[], effect: Effect | null) => void;
  setFilters: (clipIds: string[], filters: Filters) => void;
  /** Applies `fn` to every selected clip on an unlocked track (one undo step). */
  updateSelected: (fn: (c: Clip, track: Track, media?: MediaItem) => void) => number;
  /**
   * Re-joins split pieces: merges `ids` (or the selection) with their touching
   * neighbours when they continue the same source. Returns how many joins happened.
   */
  joinClips: (ids?: string[]) => number;
  /**
   * Different media: puts the selected clips back to back (in timeline order)
   * on the first one's track, with no gaps. Returns how many clips moved.
   */
  stitchClips: () => number;
  /** Moves the sound of the selected video clips onto an audio track (video gets muted). */
  detachAudio: () => number;
  /**
   * Removes timeline ranges from every unlocked track and closes the gaps
   * (everything later moves left), keeping all tracks in sync.
   */
  removeRanges: (ranges: [number, number][]) => number;
  /** Splits one clip at several timeline times (one undo step). */
  splitClipAt: (clipId: string, times: number[]) => number;
  addMarkers: (times: number[], color: string, label: string) => void;
  /** Clip open in the floating sound editor window. */
  audioEditor: string | null;
  openAudioEditor: (clipId: string | null) => void;
  /** Puts a detached sound back into its video clip (removes the audio clip). */
  reattachAudio: (audioClipId: string) => boolean;
  /** Creates / replaces one subtitle text track per language (one undo step). */
  setSubtitleTracks: (byLang: Partial<Record<"tr" | "kmr" | "en" | "auto", { start: number; end: number; text: string }[]>>) => void;
  copySelected: () => number;
  paste: (at?: number) => void;
  trimToPlayhead: (side: "left" | "right") => void;
  /** Splits `clipId` at `at` and puts a still (`imageId`, `length` s) in between; later clips on that track move right. */
  insertFreeze: (clipId: string, at: number, imageId: string, length: number) => boolean;
  applyTemplate: (items: TemplateItem[], at?: number) => void;
  clipboard: { trackKind: TrackKind; clip: Clip }[];

  // tracks
  addTrack: (kind: TrackKind) => void;
  /** Puts each image on its own new overlay track (above the video tracks) at the playhead. */
  addPhotoLayers: (mediaIds: string[], duration?: number) => string[];
  updateTrack: (id: string, patch: Partial<Track>) => void;
  deleteTrack: (id: string) => void;
  addMarker: () => void;

  // ui
  select: (ids: string[]) => void;
  setPlayhead: (t: number) => void;
  /**
   * Shows what was just added: the playhead goes to the start of the earliest of `ids`.
   * `stay`: only when the playhead is not on one of them already.
   */
  goToClips: (ids: string[], stay?: boolean) => void;
  setPlaying: (p: boolean) => void;
  setZoom: (z: number) => void;
  setSnapping: (s: boolean) => void;
  setFfmpeg: (s: FfmpegStatus) => void;
  openDialog: (d: EditorState["dialog"]) => void;
  toast: (kind: Toast["kind"], text: string) => void;
  dismissToast: (id: string) => void;
}

export const useEditor = create<EditorState>((set, get) => ({
  project: createProject(),
  filePath: null,
  dirty: false,
  past: [],
  future: [],
  lastMergeKey: null,
  lastMergeAt: 0,

  selected: [],
  selectedMedia: null,
  playhead: 0,
  playing: false,
  zoom: 60,
  minZoom: 4,
  setMinZoom: (minZoom) => {
    const s = get();
    if (Math.abs(minZoom - s.minZoom) < 1e-6) return;
    set({ minZoom, zoom: Math.max(s.zoom, Math.min(4, minZoom)) });
  },
  snapping: true,
  playUntil: null,
  previewRange: (from, to) => set({ playhead: Math.max(0, from), playing: true, playUntil: to }),
  setCover: (time) =>
    get().commit((p) => {
      p.cover = time === null ? null : Math.max(0, Math.min(time, Math.max(0, projectDuration(p) - 1e-3)));
    }, "cover"),

  autoRipple: loadAutoRipple(),
  setAutoRipple: (on) => {
    try {
      localStorage.setItem(AUTO_RIPPLE_KEY, on ? "on" : "off");
    } catch {
      /* private mode */
    }
    set({ autoRipple: on });
  },
  setCoverImage: (path) =>
    get().commit((p) => {
      p.coverImage = path;
    }, "cover"),

  ffmpeg: null,
  toasts: [],
  thumbs: {},
  waveforms: {},
  dialog: null,
  missing: [],

  commit: (mutate, mergeKey) => {
    const s = get();
    const draft = structuredClone(s.project);
    mutate(draft);
    const now = Date.now();
    const merge = !!mergeKey && mergeKey === s.lastMergeKey && now - s.lastMergeAt < MERGE_WINDOW_MS;
    set({
      project: draft,
      past: merge ? s.past : [...s.past, s.project].slice(-HISTORY_LIMIT),
      future: [],
      dirty: true,
      lastMergeKey: mergeKey ?? null,
      lastMergeAt: now,
    });
  },

  undo: () => {
    const s = get();
    const prev = s.past[s.past.length - 1];
    if (!prev) return;
    set({ project: prev, past: s.past.slice(0, -1), future: [s.project, ...s.future], dirty: true, lastMergeKey: null });
  },

  redo: () => {
    const s = get();
    const next = s.future[0];
    if (!next) return;
    set({ project: next, future: s.future.slice(1), past: [...s.past, s.project], dirty: true, lastMergeKey: null });
  },

  loadProject: (p, path) => {
    // Stickers placed before looping existed: let them stretch too.
    for (const tr of p.tracks)
      for (const c of tr.clips) {
        const m = c.kind === "media" ? p.media.find((x) => x.id === c.mediaId) : undefined;
        if (m && m.kind === "video" && isStickerPath(m.path) && c.loop === undefined) c.loop = true;
        // Export-only expressions are generated at export time, never kept from a file.
        delete (c as { motion?: unknown }).motion;
        if (c.transitionIn) delete c.transitionIn.expr;
      }
    set({
      project: p,
      filePath: path,
      dirty: false,
      past: [],
      future: [],
      selected: [],
      selectedMedia: null,
      playhead: 0,
      playing: false,
    });
  },

  markSaved: (path) => set({ filePath: path, dirty: false }),

  addMedia: (items) =>
    get().commit((p) => {
      for (const m of items) if (!p.media.some((x) => x.path === m.path)) p.media.push(m);
    }),

  removeMedia: (id) =>
    get().commit((p) => {
      p.media = p.media.filter((m) => m.id !== id);
      for (const tr of p.tracks) tr.clips = tr.clips.filter((c) => c.mediaId !== id);
    }),

  setThumbs: (mediaId, paths) => set((s) => ({ thumbs: { ...s.thumbs, [mediaId]: paths } })),
  setWaveform: (mediaId, peaks) => set((s) => ({ waveforms: { ...s.waveforms, [mediaId]: peaks } })),

  addMediaClip: (mediaId, trackId, start) => {
    const s = get();
    const media = s.project.media.find((m) => m.id === mediaId);
    if (!media) return null;
    const duration = media.kind === "image" ? DEFAULT_STILL_DURATION : Math.max(MIN_CLIP, media.duration);
    const clip = baseClip({ kind: "media", mediaId, start: 0, duration, name: media.name });
    let id: string | null = null;
    s.commit((p) => {
      let track = trackId ? p.tracks.find((x) => x.id === trackId) : undefined;
      if (!track || !canPlaceOn(track, clip, media) || track.locked) {
        const kind = trackKindFor(clip, media);
        track = p.tracks.find((x) => x.kind === kind && !x.locked);
        if (!track) {
          track = newTrack(kind, `${t(kind === "audio" ? "track.audio" : "track.video")} ${p.tracks.filter((x) => x.kind === kind).length + 1}`);
          if (kind === "audio") p.tracks.push(track);
          else p.tracks.splice(p.tracks.findIndex((x) => x.kind === "video") >= 0 ? p.tracks.findIndex((x) => x.kind === "video") : 0, 0, track);
        }
      }
      const desired = start ?? track.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
      clip.start = findFreeStart(track, desired, duration);
      track.clips.push(clip);
      id = clip.id;
    });
    set({ selected: id ? [id] : [] });
    if (id) get().goToClips([id]);
    return id;
  },

  addTextClip: (style, name) => {
    const s = get();
    const clip = baseClip({
      kind: "text",
      start: s.playhead,
      duration: 4,
      // A big style in a narrow frame starts small enough to be read whole.
      text: fitTextWidth({ ...DEFAULT_TEXT, content: t("text.default"), ...style }, s.project.settings.width * 0.92),
      name: name ?? null,
    });
    s.commit((p) => {
      let track = p.tracks.find((x) => x.kind === "text" && !x.locked && !overlaps(x, clip.start, clip.duration));
      if (!track) {
        track = newTrack("text", `${t("track.text")} ${p.tracks.filter((x) => x.kind === "text").length + 1}`);
        p.tracks.unshift(track);
      }
      clip.start = findFreeStart(track, clip.start, clip.duration);
      track.clips.push(clip);
    });
    set({ selected: [clip.id] });
    get().goToClips([clip.id]);
  },

  addColorClip: (color) => {
    const s = get();
    const clip = baseClip({ kind: "color", start: s.playhead, duration: DEFAULT_STILL_DURATION, color, name: color });
    s.commit((p) => {
      let track = p.tracks.find((x) => x.kind === "video" && !x.locked && !overlaps(x, clip.start, clip.duration));
      if (!track) {
        track = newTrack("video", `${t("track.video")} ${p.tracks.filter((x) => x.kind === "video").length + 1}`);
        const i = p.tracks.findIndex((x) => x.kind === "video");
        p.tracks.splice(i >= 0 ? i + 1 : p.tracks.length, 0, track);
      }
      clip.start = findFreeStart(track, clip.start, clip.duration);
      track.clips.push(clip);
    });
    set({ selected: [clip.id] });
    get().goToClips([clip.id]);
  },

  addEffectLayer: ({ effect, filters, name }, at, trackId) => {
    const s = get();
    const clip = baseClip({
      kind: "effect",
      start: at ?? s.playhead,
      duration: 3,
      effect: effect ?? null,
      filters: filters ? { ...filters } : { ...DEFAULT_FILTERS },
      name: name ?? null,
    });
    s.commit((p) => {
      let track = p.tracks.find((x) => x.id === trackId && x.kind === "effect" && !x.locked);
      if (!track) track = p.tracks.find((x) => x.kind === "effect" && !x.locked && !overlaps(x, clip.start, clip.duration));
      if (!track) {
        track = newTrack("effect", `${t("track.effect")} ${p.tracks.filter((x) => x.kind === "effect").length + 1}`);
        p.tracks.unshift(track); // on top: applies to every track below
      }
      clip.start = findFreeStart(track, clip.start, clip.duration);
      track.clips.push(clip);
    });
    set({ selected: [clip.id] });
    get().goToClips([clip.id]);
  },

  preview: null,
  setPreview: (preview) => set({ preview }),

  updateClip: (id, patch, mergeKey) =>
    get().commit((p) => {
      const ids = Array.isArray(id) ? id : [id];
      for (const one of ids) {
        const f = findClip(p, one);
        if (!f || (ids.length > 1 && f.track.locked)) continue;
        if (typeof patch === "function") {
          if (ids.length === 1) patch(f.clip);
          else {
            // One clip of a mixed selection may lack what the edit touches (no text…): skip just that one.
            try {
              patch(f.clip);
            } catch {
              continue;
            }
          }
        } else Object.assign(f.clip, patch);
        const media = p.media.find((m) => m.id === f.clip.mediaId);
        f.clip.speed = clamp(f.clip.speed, 0.1, 16);
        f.clip.duration = clamp(f.clip.duration, MIN_CLIP, maxDurationFor(f.clip, media));
        // A longer clip stops at the next clip on its track (no overlaps).
        const next = f.track.clips.filter((x) => x.id !== f.clip.id && x.start >= f.clip.start - 1e-6).reduce((m, x) => Math.min(m, x.start), Infinity);
        if (f.clip.start + f.clip.duration > next + 1e-6) f.clip.duration = Math.max(MIN_CLIP, next - f.clip.start);
        f.clip.fadeIn = clamp(f.clip.fadeIn, 0, f.clip.duration);
        f.clip.fadeOut = clamp(f.clip.fadeOut, 0, f.clip.duration - f.clip.fadeIn);
      }
    }, mergeKey),

  moveClip: (id, start, trackId, mergeKey) =>
    get().commit((p) => {
      const f = findClip(p, id);
      if (!f) return;
      const target = p.tracks.find((x) => x.id === trackId) ?? f.track;
      const media = p.media.find((m) => m.id === f.clip.mediaId);
      const dest = target.locked || !canPlaceOn(target, f.clip, media) ? f.track : target;
      const s0 = Math.max(0, start);
      if (overlaps(dest, s0, f.clip.duration, id)) return; // keep last valid position
      f.track.clips.splice(f.index, 1);
      f.clip.start = s0;
      dest.clips.push(f.clip);
    }, mergeKey),

  moveClips: (ids, dt, destTrackId, pointerTime, gapless) => {
    const want = new Set(ids);
    get().commit((p) => {
      const tr = p.tracks.find((t) => t.id === gapless);
      const packed = !!tr && !gaps(tr);
      applyMove(p, want, dt, destTrackId, pointerTime);
      if (!tr || !packed) return;
      let at = 0;
      for (const c of [...tr.clips].sort((x, y) => x.start - y.start)) {
        c.start = at;
        at = clipEnd(c);
      }
    });
  },

  trimClip: (id, side, time, mergeKey) =>
    get().commit((p) => {
      const f = findClip(p, id);
      if (!f) return;
      const c = f.clip;
      const media = p.media.find((m) => m.id === c.mediaId);
      const others = f.track.clips.filter((x) => x.id !== id);
      if (side === "left") {
        const prevEnd = others.filter((x) => clipEnd(x) <= c.start + 1e-6).reduce((m, x) => Math.max(m, clipEnd(x)), 0);
        let minStart = prevEnd;
        // A looping clip (sticker) can grow to the left too: the source wraps around.
        const looping = !!c.loop && c.kind === "media" && !!media && media.kind === "video" && media.duration > 0.1;
        if (c.kind === "media" && media && media.kind !== "image" && !looping) minStart = Math.max(minStart, c.start + localAt(c, 0));
        const newStart = clamp(time, minStart, clipEnd(c) - MIN_CLIP);
        const d = newStart - c.start;
        c.start = newStart;
        c.duration -= d;
        // Keyframes stay at the same timeline moment.
        if (c.posKeys?.length) c.posKeys = c.posKeys.map((k) => ({ ...k, t: k.t - d }));
        if (looping) {
          const len = media!.duration;
          c.inPoint = (((c.inPoint + d * c.speed) % len) + len) % len;
        } else if (c.kind === "media") c.inPoint = Math.max(0, srcAt(c, d));
      } else {
        const nextStart = others.filter((x) => x.start >= clipEnd(c) - 1e-6).reduce((m, x) => Math.min(m, x.start), Infinity);
        const maxEnd = Math.min(nextStart, c.start + maxDurationFor(c, media));
        c.duration = clamp(time, c.start + MIN_CLIP, maxEnd) - c.start;
      }
      c.fadeIn = Math.min(c.fadeIn, c.duration);
      c.fadeOut = Math.min(c.fadeOut, c.duration - c.fadeIn);
    }, mergeKey),

  rippleTrim: (base, id, side, delta, mergeKey, push) =>
    get().commit((p) => {
      p.tracks = structuredClone(base.tracks);
      const f = findClip(p, id);
      if (!f || f.track.locked) return;
      const c = f.clip;
      const media = p.media.find((m) => m.id === c.mediaId);
      const end0 = clipEnd(c);
      const len0 = c.duration;
      if (side === "right") {
        c.duration = clamp(len0 + delta, MIN_CLIP, maxDurationFor(c, media));
      } else {
        // The clip keeps its place; its start moves inside the source.
        const timed = c.kind === "media" && !!media && media.kind !== "image";
        const lo = !timed ? -Infinity : c.loop ? -Infinity : localAt(c, 0);
        const d = clamp(delta, lo, len0 - MIN_CLIP);
        c.duration = len0 - d;
        if (c.posKeys?.length) c.posKeys = c.posKeys.map((k) => ({ ...k, t: k.t - d }));
        if (timed && c.loop) c.inPoint = (((c.inPoint + d * c.speed) % media!.duration) + media!.duration) % media!.duration;
        else if (timed) c.inPoint = Math.max(0, srcAt(c, d));
      }
      c.fadeIn = Math.min(c.fadeIn, c.duration);
      c.fadeOut = Math.min(c.fadeOut, c.duration - c.fadeIn);
      const shift = c.duration - len0;
      if (push) {
        const own = f.track.clips.filter((x) => x.id !== id).sort((a, b) => a.start - b.start);
        if (side === "left") c.start = Math.max(own.filter((x) => x.start < c.start - 1e-6).reduce((m, x) => Math.max(m, clipEnd(x)), 0), c.start - shift);
        let at = clipEnd(c);
        for (const x of own) {
          if (x.start < end0 - 1e-6) continue;
          if (x.start >= at - 1e-6) break;
          x.start = at;
          at = clipEnd(x);
        }
        return;
      }
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        const after = tr.clips.filter((x) => x.id !== id && x.start >= end0 - 1e-6);
        // Like deleting: a layer with something inside the removed stretch stays put.
        if (shift < 0 && tr.id !== f.track.id && tr.clips.some((x) => x.start < end0 - 1e-6 && clipEnd(x) > end0 + shift + 1e-6)) continue;
        for (const x of after) x.start = Math.max(0, x.start + shift);
      }
    }, mergeKey),

  splitAt: (time) => {
    const s = get();
    const at = time ?? s.playhead;
    const newSel: string[] = [];
    s.commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of [...tr.clips]) {
          const inSel = s.selected.length === 0 || s.selected.includes(c.id);
          if (!inSel || at <= c.start + MIN_CLIP || at >= clipEnd(c) - MIN_CLIP) continue;
          const left = at - c.start;
          const right = structuredClone(c);
          right.id = uid("c");
          right.start = at;
          right.duration = c.duration - left;
          if (c.kind === "media") right.inPoint = srcAt(c, left);
          right.fadeIn = 0;
          // The cut itself has no transition until the user adds one; a
          // one-shot flash belongs to the original head only.
          right.transitionIn = null;
          if (right.effect?.type === "flash") right.effect = null;
          c.duration = left;
          c.fadeOut = 0;
          // Position keyframes: both halves keep the motion where it was on the timeline.
          if (c.posKeys?.length) {
            const mid = clipPos(c, left);
            c.posKeys = [...c.posKeys.filter((k) => k.t < left - KEY_SNAP), { t: left, ...mid }];
            right.posKeys = [{ t: 0, ...mid }, ...right.posKeys!.filter((k) => k.t > left + KEY_SNAP).map((k) => ({ ...k, t: k.t - left }))];
          }
          tr.clips.push(right);
          newSel.push(right.id);
        }
      }
    });
    if (newSel.length) set({ selected: newSel });
  },

  deleteSelected: (rippleIn) => {
    const s = get();
    if (!s.selected.length) return;
    const ripple = rippleIn ?? s.autoRipple;
    let kept = 0;
    s.commit((p) => {
      const emptied = new Set<string>();
      const gaps: [number, number][] = [];
      const removedOn = new Map<string, Clip[]>();
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        const removed = tr.clips.filter((c) => s.selected.includes(c.id));
        if (!removed.length) continue;
        removedOn.set(tr.id, removed);
        tr.clips = tr.clips.filter((c) => !s.selected.includes(c.id));
        if (!tr.clips.length) emptied.add(tr.id);
        for (const r of removed) gaps.push([r.start, clipEnd(r)]);
      }
      if (ripple && gaps.length) {
        // Every layer moves by the same removed stretches (latest first), so the
        // layers stay in step: everything after a stretch moves left with it on
        // every track that has nothing inside it. A track whose own clip went but
        // which still has something else in the stretch closes just its own hole.
        const merged = mergeRanges(gaps);
        const keptIds = new Set<string>();
        for (const [a, b] of [...merged].reverse()) {
          for (const tr of p.tracks) {
            if (tr.locked) continue;
            const after = tr.clips.filter((c) => c.start >= b - 1e-6);
            if (!tr.clips.some((c) => c.start < b - 1e-6 && clipEnd(c) > a + 1e-6)) {
              for (const c of after) c.start -= b - a;
              continue;
            }
            const own = (removedOn.get(tr.id) ?? []).filter((r) => r.start >= a - 1e-6 && clipEnd(r) <= b + 1e-6);
            for (const r of own.sort((x, y) => y.start - x.start)) {
              for (const c of tr.clips) if (c.start >= clipEnd(r) - 1e-6) c.start -= r.duration;
            }
            if (!own.length && after.length) keptIds.add(tr.id);
          }
          for (const m of p.markers) if (m.time >= b - 1e-6) m.time -= b - a;
          if (p.cover != null && p.cover >= b - 1e-6) p.cover -= b - a;
        }
        kept = keptIds.size;
      }
      // A track (layer) whose last clip was just deleted goes too — except the
      // last remaining video and audio track, so there is always a place to drop media.
      for (const id of emptied) {
        const tr = p.tracks.find((x) => x.id === id)!;
        const sameKind = p.tracks.filter((x) => x.kind === tr.kind).length;
        if ((tr.kind === "video" || tr.kind === "audio") && sameKind <= 1) continue;
        p.tracks = p.tracks.filter((x) => x.id !== id);
      }
    });
    set({ selected: [] });
    // A layer that has something in the removed stretch stays put: say so.
    if (kept) s.toast("info", t("timeline.rippleKept", { count: kept }));
  },

  removeRanges: (input) => {
    // Merge, sort and drop tiny ranges.
    const ranges = [...input].filter(([a, b]) => b - a > 0.02).sort((x, y) => x[0] - y[0]);
    const merged: [number, number][] = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    if (!merged.length) return 0;
    let total = 0;
    get().commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        const out: Clip[] = [];
        for (const c of tr.clips) {
          // Cut the clip into the parts that survive.
          let pieces: Clip[] = [c];
          for (const [a, b] of merged) {
            const next: Clip[] = [];
            for (const pc of pieces) {
              const s = pc.start;
              const e = clipEnd(pc);
              if (b <= s || a >= e) {
                next.push(pc);
                continue;
              }
              if (a > s) {
                const left = { ...structuredClone(pc), duration: a - s, fadeOut: 0 };
                next.push(left);
              }
              if (b < e) {
                const right = structuredClone(pc);
                right.id = uid("c");
                right.start = b;
                right.duration = e - b;
                if (pc.kind === "media") right.inPoint = srcAt(pc, b - s);
                right.fadeIn = 0;
                right.transitionIn = null;
                next.push(right);
              }
            }
            pieces = next;
          }
          // Shift every surviving piece left by the removed time before it.
          for (const pc of pieces) {
            const before = merged.reduce((sum, [a, b]) => sum + (b <= pc.start + 1e-6 ? b - a : 0), 0);
            pc.start -= before;
            if (pc.duration > MIN_CLIP / 2) out.push(pc);
          }
        }
        // Keep ids unique (the first piece keeps the original id).
        const seen = new Set<string>();
        for (const c of out) {
          if (seen.has(c.id)) c.id = uid("c");
          seen.add(c.id);
        }
        tr.clips = out;
      }
      for (const m of p.markers) {
        const before = merged.reduce((sum, [a, b]) => sum + (b <= m.time + 1e-6 ? b - a : 0), 0);
        m.time = Math.max(0, m.time - before);
      }
      total = merged.reduce((s, [a, b]) => s + b - a, 0);
    });
    set({ selected: [] });
    return total;
  },

  splitClipAt: (clipId, times) => {
    let n = 0;
    get().commit((p) => {
      for (const tr of p.tracks) {
        const c = tr.clips.find((x) => x.id === clipId);
        if (!c || tr.locked) continue;
        const cuts = [...new Set(times.map((x) => Math.round(x * 1000) / 1000))]
          .filter((x) => x > c.start + MIN_CLIP && x < clipEnd(c) - MIN_CLIP)
          .sort((a, b) => b - a); // from the end so earlier cuts stay valid
        for (const at of cuts) {
          const left = at - c.start;
          const right = structuredClone(c);
          right.id = uid("c");
          right.start = at;
          right.duration = c.duration - left;
          if (c.kind === "media") right.inPoint = srcAt(c, left);
          right.fadeIn = 0;
          right.transitionIn = null;
          if (right.effect?.type === "flash") right.effect = null;
          c.duration = left;
          c.fadeOut = 0;
          tr.clips.push(right);
          n++;
        }
      }
    });
    return n;
  },

  addMarkers: (times, color, label) =>
    get().commit((p) => {
      for (const time of times) {
        if (!p.markers.some((m) => Math.abs(m.time - time) < 0.01)) p.markers.push({ id: uid("m"), time, label, color });
      }
    }),

  audioEditor: null,
  openAudioEditor: (clipId) => set({ audioEditor: clipId, ...(clipId ? { selected: [clipId] } : {}) }),

  reattachAudio: (audioClipId) => {
    const s = get();
    const all = s.project.tracks.flatMap((tr) => tr.clips.map((c) => ({ tr, c })));
    const a = all.find((x) => x.c.id === audioClipId);
    if (!a || a.tr.kind !== "audio") return false;
    // The video it came from: same source, same placement, silenced.
    const v = all.find(
      (x) =>
        x.tr.kind !== "audio" &&
        x.c.kind === "media" &&
        x.c.mediaId === a.c.mediaId &&
        x.c.volume <= 0 &&
        Math.abs(x.c.start - a.c.start) < 0.05 &&
        Math.abs(x.c.inPoint - a.c.inPoint) < 0.05,
    );
    if (!v) return false;
    s.commit((p) => {
      for (const tr of p.tracks) {
        const vc = tr.clips.find((c) => c.id === v.c.id);
        if (vc) {
          vc.volume = a.c.volume;
          vc.fadeIn = a.c.fadeIn;
          vc.fadeOut = a.c.fadeOut;
          vc.denoise = a.c.denoise;
          vc.audio = a.c.audio ?? null;
        }
        tr.clips = tr.clips.filter((c) => c.id !== audioClipId);
      }
      // Drop the audio track if that was its only clip (keep one audio track).
      const t = p.tracks.find((x) => x.id === a.tr.id);
      if (t && !t.clips.length && p.tracks.filter((x) => x.kind === "audio").length > 1) p.tracks = p.tracks.filter((x) => x.id !== t.id);
    });
    set({ selected: [v.c.id], audioEditor: s.audioEditor === audioClipId ? null : s.audioEditor });
    return true;
  },

  setSubtitleTracks: (byLang) =>
    get().commit((p) => {
      for (const [lang, cues] of Object.entries(byLang) as ["tr" | "kmr" | "en" | "auto", { start: number; end: number; text: string }[]][]) {
        let tr = p.tracks.find((x) => x.kind === "text" && x.subtitle === lang);
        // Keep the look (size, position, box) the user gave the previous version.
        const template = tr?.clips[0];
        if (!tr) {
          tr = newTrack("text", `${t("subs.track")} · ${t(`subs.lang.${lang}`)}`);
          tr.subtitle = lang;
          p.tracks.unshift(tr);
        }
        tr.clips = cueClips(cues, p.settings, template);
      }
    }),

  stitchClips: () => {
    const s = get();
    const all = s.project.tracks.flatMap((tr) => tr.clips.map((c) => ({ tr, c })));
    const picked = all.filter((x) => s.selected.includes(x.c.id) && !x.tr.locked).sort((a, b) => a.c.start - b.c.start);
    if (picked.length < 2) return 0;
    const target = picked[0].tr;
    const media = (c: Clip) => s.project.media.find((m) => m.id === c.mediaId);
    const fits = picked.filter((x) => x.tr.id === target.id || canPlaceOn(target, x.c, media(x.c)));
    if (fits.length < 2) return 0;
    const ids = new Set(fits.map((x) => x.c.id));
    const seqStart = fits[0].c.start;
    const total = fits.reduce((d, x) => d + x.c.duration, 0);
    s.commit((p) => {
      const moving: Clip[] = [];
      for (const tr of p.tracks) {
        moving.push(...tr.clips.filter((c) => ids.has(c.id)));
        tr.clips = tr.clips.filter((c) => !ids.has(c.id));
      }
      moving.sort((a, b) => a.start - b.start);
      const tt = p.tracks.find((x) => x.id === target.id)!;
      // Make room: clips after the sequence start move right, keeping their spacing.
      const after = tt.clips.filter((c) => c.start >= seqStart - 1e-6);
      const shift = after.length ? Math.max(0, seqStart + total - Math.min(...after.map((c) => c.start))) : 0;
      for (const c of after) c.start += shift;
      let at = seqStart;
      for (const c of moving) {
        c.start = at;
        at += c.duration;
        tt.clips.push(c);
      }
    });
    return fits.length - 1;
  },

  detachAudio: () => {
    const s = get();
    let n = 0;
    const added: string[] = [];
    s.commit((p) => {
      for (const tr of [...p.tracks]) {
        if (tr.locked || tr.kind === "audio") continue;
        for (const c of tr.clips) {
          if (!s.selected.includes(c.id) || c.kind !== "media" || c.volume <= 0) continue;
          const m = p.media.find((x) => x.id === c.mediaId);
          if (!m || m.kind !== "video" || !m.hasAudio) continue;
          // Same source span, on an audio track; the video keeps its picture only.
          const a: Clip = { ...structuredClone(c), id: uid("c"), transitionIn: null, effect: null, filters: { ...DEFAULT_FILTERS }, transform: { ...DEFAULT_TRANSFORM } };
          let at = p.tracks.find((x) => x.kind === "audio" && !x.locked && !overlaps(x, a.start, a.duration));
          if (!at) {
            at = newTrack("audio", `${t("track.audio")} ${p.tracks.filter((x) => x.kind === "audio").length + 1}`);
            p.tracks.push(at);
          }
          at.clips.push(a);
          c.volume = 0;
          added.push(a.id);
          n++;
        }
      }
    });
    if (n) set({ selected: added });
    return n;
  },

  duplicateSelected: () => {
    const s = get();
    const ids: string[] = [];
    s.commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of tr.clips.filter((x) => s.selected.includes(x.id))) {
          const copy = structuredClone(c);
          copy.id = uid("c");
          copy.start = findFreeStart(tr, clipEnd(c), c.duration);
          tr.clips.push(copy);
          ids.push(copy.id);
        }
      }
    });
    if (ids.length) set({ selected: ids });
    get().goToClips(ids);
  },

  clipboard: [],

  setTransition: (clipIds, transition) => {
    // A new or different transition: jump there and play it once, so the user sees what was added.
    let show: Clip | null = null;
    get().commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of tr.clips) {
          if (!clipIds.includes(c.id)) continue;
          const changed = !!transition && c.transitionIn?.type !== transition.type;
          c.transitionIn = transition ? { ...transition, duration: clamp(transition.duration, 0.1, Math.max(0.1, c.duration)) } : null;
          if (changed && (!show || c.start < show.start)) show = c;
        }
      }
    }, `transition-${clipIds.join(",")}`);
    const c = show as Clip | null;
    if (c?.transitionIn) {
      // The transition straddles the cut (engine/transitions.ts centerTransitions).
      const d = Math.min(c.transitionIn.duration, c.duration);
      get().previewRange(Math.max(0, c.start - d / 2 - 0.6), Math.min(clipEnd(c), c.start + d / 2 + 0.6));
    }
  },

  setEffect: (clipIds, effect) => {
    get().commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of tr.clips) {
          if (!clipIds.includes(c.id) || (c.kind === "media" && tr.kind === "audio")) continue;
          c.effect = effect ? { ...effect, intensity: clamp(effect.intensity, 0, 1) } : null;
        }
      }
    }, `effect-${clipIds.join(",")}`);
    if (effect) get().goToClips(clipIds, true);
  },

  joinClips: (ids) => {
    const s = get();
    const want = new Set(ids ?? s.selected);
    if (!want.size) return 0;
    let joins = 0;
    const merged = new Set<string>();
    const draft = structuredClone(s.project);
    for (const tr of draft.tracks) {
      if (tr.locked) continue;
      const sorted = [...tr.clips].sort((a, b) => a.start - b.start);
      const picked = sorted.filter((c) => want.has(c.id));
      // One clip picked: join it with whichever neighbour continues it.
      const single = picked.length === 1 && want.size === 1;
      const removed = new Set<string>();
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i];
        const b = sorted[i + 1];
        if (removed.has(a.id)) continue;
        const inScope = single ? a.id === picked[0].id || b.id === picked[0].id : want.has(a.id) && want.has(b.id);
        if (!inScope || !canJoin(a, b)) continue;
        a.duration += b.duration;
        a.fadeOut = b.fadeOut;
        merged.add(a.id);
        removed.add(b.id);
        sorted.splice(i + 1, 1);
        i--; // the grown clip may join the next piece too
        joins++;
        if (single) break;
      }
      if (removed.size) tr.clips = tr.clips.filter((c) => !removed.has(c.id));
    }
    if (!joins) return 0;
    s.commit((p) => void (p.tracks = draft.tracks));
    const alive = new Set(get().project.tracks.flatMap((t) => t.clips.map((c) => c.id)));
    set({ selected: [...new Set([...s.selected.filter((id) => alive.has(id)), ...merged])] });
    return joins;
  },

  updateSelected: (fn) => {
    const s = get();
    let n = 0;
    if (!s.selected.length) return 0;
    s.commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of tr.clips) {
          if (!s.selected.includes(c.id)) continue;
          fn(c, tr, p.media.find((m) => m.id === c.mediaId));
          n++;
        }
      }
    });
    return n;
  },

  setFilters: (clipIds, filters) => {
    get().commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of tr.clips) if (clipIds.includes(c.id) && c.kind !== "text") c.filters = { ...filters };
      }
    });
    get().goToClips(clipIds, true);
  },

  copySelected: () => {
    const s = get();
    const items: EditorState["clipboard"] = [];
    for (const tr of s.project.tracks) for (const c of tr.clips) if (s.selected.includes(c.id)) items.push({ trackKind: tr.kind, clip: structuredClone(c) });
    if (items.length) set({ clipboard: items });
    return items.length;
  },

  paste: (at) => {
    const s = get();
    if (!s.clipboard.length) return;
    const origin = Math.min(...s.clipboard.map((x) => x.clip.start));
    const base = at ?? s.playhead;
    const ids: string[] = [];
    s.commit((p) => {
      for (const item of s.clipboard) {
        const clip = structuredClone(item.clip);
        clip.id = uid("c");
        const media = p.media.find((m) => m.id === clip.mediaId);
        if (clip.kind === "media" && !media) continue;
        let track = p.tracks.find((x) => x.kind === item.trackKind && !x.locked && !overlaps(x, base + clip.start - origin, clip.duration));
        if (!track) {
          track = newTrack(item.trackKind, `${t(item.trackKind === "audio" ? "track.audio" : item.trackKind === "text" ? "track.text" : "track.video")} ${p.tracks.filter((x) => x.kind === item.trackKind).length + 1}`);
          if (item.trackKind === "audio") p.tracks.push(track);
          else p.tracks.unshift(track);
        }
        clip.start = findFreeStart(track, base + clip.start - origin, clip.duration);
        track.clips.push(clip);
        ids.push(clip.id);
      }
    });
    if (ids.length) set({ selected: ids });
    get().goToClips(ids);
  },

  insertFreeze: (clipId, at, imageId, length) => {
    let ok = false;
    get().commit((p) => {
      const f = findClip(p, clipId);
      if (!f || f.track.locked) return;
      const c = f.clip;
      if (at < c.start - 1e-6 || at > clipEnd(c) + 1e-6) return;
      // Everything from the freeze point on moves right to make room.
      for (const x of f.track.clips) if (x.id !== c.id && x.start >= at - 1e-6) x.start += length;
      if (at > c.start + MIN_CLIP && at < clipEnd(c) - MIN_CLIP) {
        const left = at - c.start;
        const right = structuredClone(c);
        right.id = uid("c");
        right.start = at + length;
        right.duration = c.duration - left;
        right.inPoint = srcAt(c, left);
        right.fadeIn = 0;
        right.transitionIn = null;
        right.posKeys = undefined;
        if (right.effect?.type === "flash") right.effect = null;
        c.duration = left;
        c.fadeOut = 0;
        f.track.clips.push(right);
      } else if (at <= c.start + MIN_CLIP) {
        at = c.start;
        c.start += length;
      } else {
        at = clipEnd(c);
      }
      // The still looks like the frame it was taken from (same place, size, colours).
      const still = baseClip({
        kind: "media",
        mediaId: imageId,
        start: at,
        duration: length,
        name: `${c.name ?? ""}`.trim() || null,
        transform: { ...c.transform },
        filters: { ...c.filters },
        crop: c.crop ? { ...c.crop } : null,
        bgFill: c.bgFill ?? null,
        volume: 0,
      });
      f.track.clips.push(still);
      ok = true;
    });
    return ok;
  },

  trimToPlayhead: (side) => {
    const s = get();
    const at = s.playhead;
    s.commit((p) => {
      for (const tr of p.tracks) {
        if (tr.locked) continue;
        for (const c of tr.clips) {
          const targeted = s.selected.length ? s.selected.includes(c.id) : true;
          if (!targeted || at <= c.start + MIN_CLIP || at >= clipEnd(c) - MIN_CLIP) continue;
          if (side === "left") {
            const d = at - c.start;
            c.start = at;
            c.duration -= d;
            if (c.kind === "media") c.inPoint = srcAt(c, d);
            c.fadeIn = Math.min(c.fadeIn, c.duration);
          } else {
            c.duration = at - c.start;
            c.fadeOut = Math.min(c.fadeOut, c.duration);
          }
        }
      }
    });
  },

  applyTemplate: (items, at) => {
    const s = get();
    const base = at ?? s.playhead;
    const ids: string[] = [];
    s.commit((p) => {
      // One fresh track per kind+lane keeps template layers together and editable.
      const lanes = new Map<string, Track>();
      for (const item of items) {
        const key = `${item.track}:${item.lane ?? 0}`;
        let track = lanes.get(key);
        if (!track) {
          track = p.tracks.find((x) => x.kind === item.track && !x.locked && !overlaps(x, base + item.start, item.duration) && ![...lanes.values()].includes(x));
          if (!track) {
            track = newTrack(item.track, `${t(item.track === "text" ? "track.text" : "track.video")} ${p.tracks.filter((x) => x.kind === item.track).length + 1}`);
            if (item.track === "text") p.tracks.unshift(track);
            else {
              const i = p.tracks.findIndex((x) => x.kind === "video");
              p.tracks.splice(i >= 0 ? i : 0, 0, track);
            }
          }
          lanes.set(key, track);
        }
        const clip = baseClip({
          kind: item.kind,
          mediaId: item.mediaId ?? null,
          start: base + item.start,
          duration: item.duration,
          text: item.text ? { ...DEFAULT_TEXT, ...item.text } : null,
          color: item.color ?? null,
          name: item.name ?? null,
          transitionIn: item.transition ?? null,
          effect: item.effect ?? null,
          fadeOut: item.fadeOut ?? 0,
          ...(item.loop ? { loop: true } : {}),
        });
        if (item.transform) Object.assign(clip.transform, item.transform);
        clip.start = findFreeStart(track, clip.start, clip.duration);
        track.clips.push(clip);
        ids.push(clip.id);
      }
    });
    set({ selected: ids.slice(-1) });
    get().goToClips(ids);
  },

  addTrack: (kind) =>
    get().commit((p) => {
      const count = p.tracks.filter((x) => x.kind === kind).length + 1;
      const label = t(kind === "audio" ? "track.audio" : kind === "text" ? "track.text" : kind === "effect" ? "track.effect" : "track.video");
      const tr = newTrack(kind, `${label} ${count}`);
      if (kind === "audio") p.tracks.push(tr);
      else if (kind === "text" || kind === "effect") p.tracks.unshift(tr);
      else {
        const i = p.tracks.findIndex((x) => x.kind === "video");
        p.tracks.splice(i >= 0 ? i : p.tracks.length, 0, tr);
      }
    }),

  addPhotoLayers: (mediaIds, duration = DEFAULT_STILL_DURATION) => {
    const s = get();
    const ids: string[] = [];
    s.commit((p) => {
      // Above the topmost video track, so the photo sits on top of the picture.
      let at = p.tracks.findIndex((x) => x.kind === "video");
      if (at < 0) at = p.tracks.findIndex((x) => x.kind === "audio");
      if (at < 0) at = p.tracks.length;
      for (const mediaId of mediaIds) {
        const media = p.media.find((m) => m.id === mediaId);
        if (!media || media.kind !== "image") continue;
        const n = p.tracks.filter((x) => x.kind === "video").length + 1;
        const track = newTrack("video", `${t("track.photo")} ${n}`);
        const clip = baseClip({ kind: "media", mediaId, start: s.playhead, duration: Math.max(MIN_CLIP, duration), name: media.name });
        track.clips.push(clip);
        // Next one goes below: the picks keep their order from top to bottom.
        p.tracks.splice(at++, 0, track);
        ids.push(clip.id);
      }
    });
    if (ids.length) set({ selected: ids.slice(-1) });
    get().goToClips(ids);
    return ids;
  },

  updateTrack: (id, patch) =>
    get().commit((p) => {
      const tr = p.tracks.find((x) => x.id === id);
      if (tr) Object.assign(tr, patch);
    }),

  deleteTrack: (id) =>
    get().commit((p) => {
      p.tracks = p.tracks.filter((x) => x.id !== id);
    }),

  addMarker: () => {
    const s = get();
    s.commit((p) => {
      p.markers.push({ id: uid("m"), time: s.playhead, label: "", color: "#ffb020" });
    });
  },

  select: (ids) => set({ selected: ids }),
  setPlayhead: (time) => set({ playhead: Math.max(0, time) }),
  goToClips: (ids, stay = false) => {
    const s = get();
    const clips = s.project.tracks.flatMap((x) => x.clips).filter((c) => ids.includes(c.id));
    if (!clips.length || (stay && clips.some((c) => s.playhead >= c.start && s.playhead < clipEnd(c)))) return;
    set({ playhead: Math.min(...clips.map((c) => c.start)), playing: false, playUntil: null });
  },
  setPlaying: (playing) => {
    const s = get();
    if (playing && s.playhead >= projectDuration(s.project) - 1e-3) set({ playhead: 0 });
    set({ playing, playUntil: null });
  },
  setZoom: (z) => set({ zoom: clamp(z, Math.min(4, get().minZoom), 800) }),
  setSnapping: (snapping) => set({ snapping }),
  setFfmpeg: (ffmpeg) => set({ ffmpeg }),
  openDialog: (dialog) => set({ dialog }),
  toast: (kind, text) => {
    const id = uid("toast");
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, text }] }));
    setTimeout(() => get().dismissToast(id), kind === "error" ? 8000 : 3500);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })),
}));

/** Whether a track starts late or has an empty stretch between its clips. */
function gaps(t: Track): boolean {
  let at = 0;
  for (const c of [...t.clips].sort((x, y) => x.start - y.start)) {
    if (c.start > at + 1e-3) return true;
    at = clipEnd(c);
  }
  return false;
}

/** The clip the Inspector shows: the last one picked (also with several selected). */
/**
 * The track the edit is built on: the video track with the most footage (the
 * lowest one when level). Overlays, stickers and backgrounds sit on the others.
 */
export function mainTrack(p: Project): Track | undefined {
  let best: Track | undefined;
  let most = -1;
  for (const tr of p.tracks) {
    if (tr.kind !== "video") continue;
    const len = tr.clips.reduce((n, c) => n + (c.kind === "media" && !c.loop ? c.duration : 0), 0);
    if (len >= most) (best = tr), (most = len);
  }
  return best;
}

export const primaryClip = (s: EditorState): Clip | null => {
  const id = s.selected[s.selected.length - 1];
  if (!id) return null;
  for (const tr of s.project.tracks) for (const c of tr.clips) if (c.id === id) return c;
  return null;
};

/**
 * Where an edit of `clip` goes: just `clip`, or with a multi-selection every
 * selected clip of the same kind (sound clips: every selected clip with sound).
 */
export function editTargets(clip: Clip, sound = false): string[] {
  const s = useEditor.getState();
  const kindOf = (c: Clip) => (c.kind === "media" ? `media:${s.project.media.find((m) => m.id === c.mediaId)?.kind ?? "?"}` : c.kind);
  if (s.selected.length < 2 || !s.selected.includes(clip.id)) return [clip.id];
  const out: string[] = [];
  for (const t of s.project.tracks) {
    if (t.locked) continue;
    for (const c of t.clips) {
      if (!s.selected.includes(c.id)) continue;
      const hasSound = c.kind === "media" && !!s.project.media.find((m) => m.id === c.mediaId)?.hasAudio;
      // "Same kind" tells photos, videos and sounds apart (all three are media clips).
      if (sound ? hasSound : kindOf(c) === kindOf(clip)) out.push(c.id);
    }
  }
  return out.includes(clip.id) ? out : [clip.id, ...out];
}

export const selectedClip = (s: EditorState): Clip | null => {
  if (s.selected.length !== 1) return null;
  for (const tr of s.project.tracks) for (const c of tr.clips) if (c.id === s.selected[0]) return c;
  return null;
};

import type { Clip, MediaItem, Project } from "../types/project";
import { projectDuration } from "../types/project";
import { fileUrl, isTauri } from "../lib/api";
import { applyAudio, clipRangeGain, resumeAudio } from "./audio";
import { useEditor } from "../store/editor";
import { fadeAlpha, isActive, renderFrame } from "./render";
import { centerTransitions, computeTails, soundClip } from "./transitions";
import { speedAtSrc, srcAt } from "./speed";
import { hasScrub, onScrubFrame, scrubFrame } from "./scrub";
import { colorFixBroken, colorFixFor, mayNeedFix, onColorInfo } from "./color";

/**
 * Real-time preview engine. Keeps one media element per active clip, keeps it
 * in sync with the master clock (the playhead) and composites every frame
 * onto a canvas with the same rules the FFmpeg export uses.
 */
/** Source position for timeline time `t`; looping clips wrap around the source. */
export function sourceTime(clip: Clip, media: MediaItem, t: number, maxT = Math.max(0, media.duration - 0.04)): number {
  // A centred transition may hold the first frame for `vHold` s (transitions.ts).
  const local = clip.vHold ? Math.max(0, t - clip.start - clip.vHold) : t - clip.start;
  const raw = clip.ramp ? srcAt(clip, local) : clip.inPoint + local * clip.speed;
  if (clip.loop && media.duration > 0.1 && raw > media.duration) {
    return Math.min(raw % media.duration, maxT);
  }
  return Math.min(raw, maxT);
}

/** Last copied frame of an element; `ready` once something was drawn into it. */
interface Still {
  canvas: HTMLCanvasElement;
  time: number;
  ready?: boolean;
}

export class PreviewEngine {
  private ctx: CanvasRenderingContext2D | null = null;
  private elements = new Map<string, HTMLVideoElement | HTMLAudioElement>();
  private images = new Map<string, HTMLImageElement>();
  private raf = 0;
  private lastTick = 0;
  private dirty = true;
  private unsub: (() => void) | null = null;
  /** Playback clock (seconds) and the last value published to the store. */
  private clock = 0;
  private written = -1;
  private lastPush = 0;
  /** Last decoded frame per element: shown while that element seeks or loads (no black flash). */
  private stills = new Map<string, Still>();
  /** Time and play state of the frame being drawn (for the scrub frames). */
  private frameT = 0;
  private framePlaying = false;
  /** Last user move of the playhead while paused (dragging = moved very recently). */
  private movedAt = 0;
  private lastPlayhead = -1;

  /** The engine of the visible preview (for colour sampling). */
  static current: PreviewEngine | null = null;

  /**
   * The frame at the playhead drawn without the clips `hide`, `width` px wide
   * (e.g. the picture behind a text layer). Null before the preview is attached.
   */
  snapshot(hide: string[], width = 480): HTMLCanvasElement | null {
    if (!this.ctx) return null;
    const st = useEditor.getState();
    const p = st.project;
    const without: Project = { ...p, tracks: p.tracks.map((tr) => ({ ...tr, clips: tr.clips.filter((c) => !hide.includes(c.id)) })) };
    const c = document.createElement("canvas");
    c.width = width;
    c.height = Math.max(1, Math.round((width * p.settings.height) / p.settings.width));
    const g = c.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    renderFrame(g, without, st.playhead, (clip, media) => this.source(clip, media));
    return c;
  }

  attach(canvas: HTMLCanvasElement) {
    PreviewEngine.current = this;
    this.ctx = canvas.getContext("2d", { alpha: false });
    onScrubFrame(() => this.invalidate());
    onColorInfo(() => {
      // Colour flags arrived: copy the current frames again, corrected.
      for (const s of this.stills.values()) s.time = -1;
      this.invalidate();
    });
    this.unsub = useEditor.subscribe((s, prev) => {
      if (s.project !== prev.project || s.playhead !== prev.playhead || s.preview !== prev.preview) this.dirty = true;
      if (s.playing !== prev.playing) {
        this.lastTick = performance.now();
        if (!s.playing) this.pauseAll();
        this.dirty = true;
      }
    });
    // Bundled fonts arrive after the first frames: redraw text once they load.
    document.fonts.addEventListener("loadingdone", () => (this.dirty = true));
    this.lastTick = performance.now();
    const loop = (now: number) => {
      this.tick(now);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  detach() {
    if (PreviewEngine.current === this) PreviewEngine.current = null;
    cancelAnimationFrame(this.raf);
    this.unsub?.();
    this.pauseAll();
    for (const el of this.elements.values()) {
      el.removeAttribute("src");
      el.load();
    }
    this.elements.clear();
    this.ctx = null;
  }

  invalidate() {
    this.dirty = true;
  }

  private pauseAll() {
    for (const el of this.elements.values()) if (!el.paused) el.pause();
  }

  private tick(now: number) {
    const st = useEditor.getState();
    const { project } = st;
    let t = st.playhead;

    if (st.playing) {
      // The engine keeps its own clock and publishes it ~30×/s: every store
      // update re-renders the timeline and panels, which made playback stutter
      // at high refresh rates. A playhead value we did not write is a user seek.
      if (st.playhead !== this.written) this.clock = st.playhead;
      const dt = Math.min(0.25, (now - this.lastTick) / 1000);
      t = this.clock + dt;
      this.clock = t;
      const end = Math.min(projectDuration(project), st.playUntil ?? Infinity);
      if (t >= end) {
        t = end;
        this.written = end;
        useEditor.setState({ playhead: end, playing: false, playUntil: null });
      } else if (now - this.lastPush >= 33) {
        this.lastPush = now;
        this.written = t;
        useEditor.setState({ playhead: t });
      }
      this.dirty = true;
    }
    this.lastTick = now;
    if (!st.playing && st.playhead !== this.lastPlayhead) this.movedAt = now;
    this.lastPlayhead = st.playhead;

    this.syncMedia(project, t, st.playing, now);
    this.frameT = t;
    this.framePlaying = st.playing;
    if (this.dirty && this.ctx) {
      this.dirty = st.playing; // keep drawing while playing (previewed() may re-arm it)
      renderFrame(this.ctx, this.previewed(project, st.preview), t, (clip, media) => this.source(clip, media));
    }
  }

  private cache: { project: Project; preview: unknown; out: Project } | null = null;

  /** The project with a hover preview (look / effect / style) applied, cached. */
  private previewed(project: Project, preview: ReturnType<typeof useEditor.getState>["preview"]): Project {
    if (!preview) return project;
    if (!preview.animate && this.cache && this.cache.project === project && this.cache.preview === preview) return this.cache.out;
    const phase = (performance.now() - preview.since) / 1000;
    const out: Project = {
      ...project,
      tracks: project.tracks.map((tr) => ({ ...tr, clips: tr.clips.map((c) => (preview.ids.includes(c.id) ? preview.apply(c, phase) : c)) })),
    };
    this.cache = { project, preview, out };
    if (preview.animate) this.dirty = true; // keep animating while hovered
    return out;
  }

  static corsBroken = false;

  /** clip id → media element key (contiguous cuts of one source share an element). */
  private keyOf = new Map<string, string>();

  private source(clip: Clip, media?: MediaItem): CanvasImageSource | null {
    if (!media) return null;
    if (media.kind === "image") {
      let img = this.images.get(media.id);
      if (!img) {
        img = new Image();
        img.decoding = "async";
        img.src = fileUrl(media.path);
        img.onload = () => this.invalidate();
        this.images.set(media.id, img);
      }
      return img.complete && img.naturalWidth ? img : null;
    }
    const key = this.keyOf.get(clip.id) ?? clip.id;
    const el = this.elements.get(key);
    // Scrub frame: shown while the element has not got the exact frame yet
    // (a drag, a jump, a clip just loading), replaced as soon as it has.
    const scrub = () => {
      if (!hasScrub(media.id)) return null;
      return scrubFrame(media.id, sourceTime(clip, media, this.frameT));
    };
    if (!(el instanceof HTMLVideoElement)) return scrub();
    // The compositor always gets a canvas copy of the frame, never the <video>:
    // WebView2 draws a video with a transform / opacity / filter / clip on a slow
    // path (~10 ms per draw, measured), while the same draw from a canvas takes
    // ~0.6 ms. The copy also holds the last frame while the element seeks or
    // loads, so a cut or transition never flashes black.
    if (el.readyState >= 2 && !el.seeking) this.remember(key, el, media.path);
    const got = this.stills.get(key);
    const still = got?.ready ? got : undefined;
    if (!still || (!this.framePlaying && Math.abs(still.time - sourceTime(clip, media, this.frameT)) > 1.5 / (media.fps || 30))) {
      const img = scrub();
      // The element's "seeked" / frame callbacks redraw once the exact frame is there.
      if (img) return img;
    }
    return still?.canvas ?? null;
  }

  /** Copies the element's current frame into its still (only when the frame changed). */
  /** Colour-corrected copies in flight (one per element) and their reusable buffers. */
  private fixing = new Set<string>();
  private fixBuf = new Map<string, Uint8Array>();

  private remember(key: string, el: HTMLVideoElement, path: string) {
    if (!el.videoWidth) return;
    let s = this.stills.get(key);
    if (s && Math.abs(s.time - el.currentTime) < 1e-4) return;
    if (!s) {
      s = { canvas: document.createElement("canvas"), time: -1 };
      this.stills.set(key, s);
    }
    if (mayNeedFix(path) && this.rememberFixed(key, el, path, s)) return;
    // Native size, capped at the largest preview canvas (1920 wide).
    const k = Math.min(1, 1920 / el.videoWidth);
    const w = Math.max(1, Math.round(el.videoWidth * k));
    const h = Math.max(1, Math.round(el.videoHeight * k));
    if (s.canvas.width !== w || s.canvas.height !== h) {
      s.canvas.width = w;
      s.canvas.height = h;
    }
    try {
      // Clear first: a transparent sticker frame drawn over the previous one
      // would leave its old pixels showing (a moving cursor smeared into a trail).
      const g = s.canvas.getContext("2d")!;
      g.clearRect(0, 0, w, h);
      g.drawImage(el, 0, 0, w, h);
      s.time = el.currentTime;
      s.ready = true;
    } catch {
      /* frame not available */
    }
  }

  /**
   * Copies the frame with its colours corrected (see color.ts), asynchronously:
   * the still keeps the previous picture until the corrected one is ready.
   * Returns false when this video needs no correction (copy it the normal way).
   */
  private rememberFixed(key: string, el: HTMLVideoElement, path: string, s: Still): boolean {
    if (this.fixing.has(key)) return true;
    let vf: VideoFrame;
    try {
      vf = new VideoFrame(el);
    } catch {
      return false;
    }
    const fix = colorFixFor(path, vf);
    if (!fix) {
      vf.close();
      // Flags still unknown: draw it as it is meanwhile (redrawn once they arrive).
      return false;
    }
    const time = el.currentTime;
    const rect = vf.visibleRect!;
    const size = vf.allocationSize({ rect });
    let buf = this.fixBuf.get(key);
    if (!buf || buf.byteLength < size) {
      buf = new Uint8Array(size);
      this.fixBuf.set(key, buf);
    }
    const data = buf;
    this.fixing.add(key);
    vf.copyTo(data, { rect })
      .then((layout) => {
        const fixed = new VideoFrame(data, {
          format: vf.format!,
          codedWidth: rect.width,
          codedHeight: rect.height,
          displayWidth: vf.displayWidth,
          displayHeight: vf.displayHeight,
          timestamp: vf.timestamp,
          layout,
          colorSpace: fix,
        });
        const k = Math.min(1, 1920 / el.videoWidth);
        const w = Math.max(1, Math.round(el.videoWidth * k));
        const h = Math.max(1, Math.round(el.videoHeight * k));
        if (s.canvas.width !== w || s.canvas.height !== h) {
          s.canvas.width = w;
          s.canvas.height = h;
        }
        const g = s.canvas.getContext("2d")!;
        g.clearRect(0, 0, w, h);
        g.drawImage(fixed, 0, 0, w, h);
        fixed.close();
        s.time = time;
        s.ready = true;
        this.invalidate();
      })
      .catch(() => {
        // Frames can't be read back here: fall back to the plain copy for good.
        colorFixBroken(path);
        s.time = -1;
        this.invalidate();
      })
      .finally(() => {
        vf.close();
        this.fixing.delete(key);
      });
    return true;
  }

  private element(key: string, media: MediaItem) {
    let el = this.elements.get(key);
    if (!el) {
      el = media.kind === "video" ? document.createElement("video") : document.createElement("audio");
      el.preload = "auto";
      if (el instanceof HTMLVideoElement) el.playsInline = true;
      // CORS-enabled loading lets Web Audio process the sound (Tauri's asset
      // protocol sends Access-Control-Allow-Origin). If it ever fails, fall
      // back to plain loading for good.
      if (isTauri() && !PreviewEngine.corsBroken) {
        el.crossOrigin = "anonymous";
        const created = el;
        el.addEventListener("error", () => {
          if (!created.crossOrigin || PreviewEngine.corsBroken) return;
          PreviewEngine.corsBroken = true;
          this.elements.delete(key); // recreated without CORS on the next tick
          this.invalidate();
        });
      }
      el.src = fileUrl(media.path);
      el.addEventListener("seeked", () => this.invalidate());
      el.addEventListener("loadeddata", () => this.invalidate());
      // "seeked" can fire before the new frame is decoded: the copy then holds the
      // old picture until something else changes. Re-copy whenever a frame is presented.
      if (el instanceof HTMLVideoElement && "requestVideoFrameCallback" in el) {
        const video = el;
        const onFrame = () => {
          if (this.elements.get(key) !== video) return;
          const still = this.stills.get(key);
          if (still) still.time = -1;
          this.invalidate();
          video.requestVideoFrameCallback(onFrame);
        };
        video.requestVideoFrameCallback(onFrame);
      }
      this.elements.set(key, el);
    }
    return el;
  }

  /**
   * Groups clips that continue each other without a transition (the two halves
   * of a split): one element plays straight through the cut, so there is no
   * seek, no decoder restart and therefore no freeze at the edit point.
   */
  private chains(project: Project): Map<string, Clip[]> {
    const groups = new Map<string, Clip[]>();
    this.keyOf.clear();
    for (const track of project.tracks) {
      const ordered = track.clips.filter((c) => c.kind === "media").sort((a, b) => a.start - b.start);
      let prev: Clip | null = null;
      for (const clip of ordered) {
        let key = clip.id;
        if (
          prev &&
          prev.mediaId === clip.mediaId &&
          !clip.transitionIn &&
          Math.abs(prev.start + prev.duration - clip.start) < 1e-3 &&
          Math.abs(prev.speed - clip.speed) < 1e-6 &&
          JSON.stringify(prev.ramp ?? null) === JSON.stringify(clip.ramp ?? null) &&
          Math.abs(srcAt(prev, prev.duration) - clip.inPoint) < 0.05
        ) {
          key = this.keyOf.get(prev.id)!;
        }
        this.keyOf.set(clip.id, key);
        const g = groups.get(key);
        if (g) g.push(clip);
        else groups.set(key, [clip]);
        prev = clip;
      }
    }
    return groups;
  }

  private syncMedia(input: Project, t: number, playing: boolean, now: number) {
    // The picture's timing (centred transitions); the sound keeps the timeline cut.
    const project = centerTransitions(input);
    const live = new Set<string>();
    const fps = project.settings.fps || 30;
    const tails = computeTails(project);
    const trackOf = new Map<string, Project["tracks"][number]>();
    for (const tr of project.tracks) for (const c of tr.clips) trackOf.set(c.id, tr);

    for (const [key, group] of this.chains(project)) {
      // The clip that currently drives this element: the first one not yet finished.
      const clip = group.find((c) => t < c.start + c.duration + (tails.get(c.id)?.tail ?? 0));
      if (!clip) continue;
      const track = trackOf.get(clip.id)!;
      const media = project.media.find((m) => m.id === clip.mediaId);
      if (!media || media.kind === "image") continue;
      // Keep elements warm slightly before they become active to avoid a black frame.
      if (t < clip.start - 1.5) continue;
      live.add(key);
      const el = this.element(key, media);
      const inTail = t >= clip.start + clip.duration;
      // While a centred transition holds the first frame, the element waits paused on it.
      const holding = !!clip.vHold && t < clip.start + clip.vHold;
      const active = (isActive(clip, t) && !holding) || inTail;
      const sound = soundClip(clip);
      const maxT = Math.max(0, media.duration - 0.04);
      // Past the source end the element simply holds its last frame (= export's frozen tail).
      const want = sourceTime(clip, media, t, maxT);
      // A speed ramp changes the rate as it plays (tape-style pitch, like the export).
      const rate = clip.ramp ? speedAtSrc(clip, want) : clip.speed;
      el.preservesPitch = !clip.ramp;
      el.loop = !!clip.loop;
      // Pre-roll: start decoding just before the cut so the next shot is already
      // running when it appears (only possible when there is source before inPoint).
      const preroll = playing && !active && !holding && !clip.vHold && clip.start - t < 0.5 && want >= 0;
      // Sound only between the timeline cuts (a tail or a centred transition's lead is picture only).
      const audible = t >= sound.start && t < sound.start + sound.duration;
      const silent = track.muted || clip.volume <= 0 || !audible || preroll;
      const level = silent ? 0 : clip.volume * fadeAlpha(sound, t) * clipRangeGain(sound, t);
      // Sound settings (EQ, echo, pan, >100% volume) go through Web Audio.
      if (!(isTauri() && !PreviewEngine.corsBroken && applyAudio(el, clip, level))) {
        el.muted = silent;
        el.volume = Math.max(0, Math.min(1, level));
      }

      if ((active || preroll) && playing) {
        if (el.paused) {
          // At the source end hold the last frame; play() on an ended element would restart it.
          if (want >= maxT && (el.ended || el.currentTime >= maxT - 0.05)) continue;
          if (Math.abs(el.currentTime - want) > 0.12) el.currentTime = Math.max(0, want);
          el.playbackRate = rate;
          resumeAudio();
          void el.play().catch(() => {});
        } else {
          const drift = el.currentTime - want;
          if (Math.abs(drift) > 0.5 && want < maxT) {
            el.currentTime = want;
            el.playbackRate = rate;
          } else if (Math.abs(drift) > 0.03) {
            // Nudge the rate instead of seeking: seeks stall the decoder.
            el.playbackRate = rate * Math.max(0.9, Math.min(1.1, 1 - drift * 0.8));
          } else if (Math.abs(el.playbackRate - rate) > 1e-3) {
            el.playbackRate = rate;
          }
        }
      } else {
        if (!el.paused) el.pause();
        if (Math.abs(el.playbackRate - rate) > 1e-3) el.playbackRate = rate;
        // A hair past the frame start: an exact k/fps can round to the previous frame.
        const target = Math.min(maxT, (active ? want : clip.inPoint) + 0.001);
        // While the playhead is being dragged the scrub frames show the picture:
        // seek only once it rests, instead of piling up seeks the decoder can't keep up with.
        const dragging = now - this.movedAt < 90 && hasScrub(media.id);
        if (Math.abs(el.currentTime - target) > 0.25 / fps && !el.seeking && !dragging) el.currentTime = target;
      }
    }
    // Release elements for clips that are far from the playhead.
    for (const [id, el] of this.elements) {
      if (!live.has(id)) {
        el.pause();
        el.removeAttribute("src");
        el.load();
        this.elements.delete(id);
        this.stills.delete(id);
        this.fixBuf.delete(id);
      }
    }
  }
}

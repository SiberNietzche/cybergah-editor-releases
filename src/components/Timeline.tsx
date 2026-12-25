import { memo, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { useContextMenu, type MenuSwatches } from "./ContextMenu";
import { addPhotoLayerDialog, addStickerVideo, freezeFrame, pickCoverImage } from "../lib/actions";
import { DRAG_EFFECT, DRAG_FILTER, DRAG_ITEMS, DRAG_STICKER, DRAG_TEMPLATE, DRAG_TRANSITION, filterById, templateById } from "./LibraryTabs";
import { buildTemplate } from "../templates";
import { DEFAULT_TRANSITION_DURATION } from "../engine/transitions";
import { DEFAULT_EFFECT_INTENSITY } from "../engine/effects";
import { durationForSpan, srcAt, srcSpan } from "../engine/speed";
import { translate, useI18n, type MessageKey } from "../i18n";
import { CLIP_LABELS, DEFAULT_AUDIO_FX, TRANSITION_TYPES, type EffectType, type TransitionType } from "../types/project";
import { AUDIO_PRESETS } from "./AudioEditor";
import { openSmartMenu } from "./SmartTools";
import { useEditor, canPlaceOn, canJoin, dropInsertPoint, editTargets, type TemplateItem } from "../store/editor";
import { useT } from "../i18n";
import { IconButton } from "./ui";
import { Icon } from "./Icon";
import { fileUrl } from "../lib/api";
import { clamp, shortTime } from "../lib/util";
import { clipEnd, projectDuration, type Clip, type MediaItem, type Track } from "../types/project";

// Track header width.
const HEAD_W = 216;
const RULER_H = 28;
const SNAP_PX = 8;
const TRACK_H: Record<Track["kind"], number> = { video: 64, audio: 52, text: 40, effect: 36 };

/** Cover menu: this frame, a picture file, or none. */
export function openCoverMenu(x: number, y: number, tr: ReturnType<typeof useT>) {
  const s = useEditor.getState();
  const hasCover = s.project.cover != null || !!s.project.coverImage;
  useContextMenu.getState().show(x, y, [
    {
      label: tr("cover.fromFrame"),
      icon: "video",
      onSelect: () => {
        const st = useEditor.getState();
        if (projectDuration(st.project) <= 0) return st.toast("info", tr("cover.empty"));
        st.commit((p) => {
          p.coverImage = null;
          p.cover = Math.max(0, Math.min(st.playhead, Math.max(0, projectDuration(p) - 1e-3)));
        }, "cover");
        st.toast("success", tr("cover.set", { time: shortTime(useEditor.getState().project.cover ?? 0) }));
      },
    },
    { label: tr("cover.fromImage"), icon: "image", onSelect: () => void pickCoverImage() },
    "sep",
    {
      label: tr("cover.remove"),
      icon: "trash",
      danger: true,
      disabled: !hasCover,
      onSelect: () => {
        const st = useEditor.getState();
        st.commit((p) => {
          p.cover = null;
          p.coverImage = null;
        }, "cover");
        st.toast("info", tr("cover.removed"));
      },
    },
  ]);
}

function snapCandidates(except: string | null | Set<string>): number[] {
  const { project, playhead } = useEditor.getState();
  const c = [0, playhead, ...project.markers.map((m) => m.time)];
  const skip = (id: string) => (except instanceof Set ? except.has(id) : id === except);
  for (const tr of project.tracks) for (const x of tr.clips) if (!skip(x.id)) c.push(x.start, clipEnd(x));
  return c;
}

function snap(time: number, zoom: number, exceptId: string | null | Set<string>, length = 0): number {
  if (!useEditor.getState().snapping) return time;
  let best = time;
  let bestD = SNAP_PX / zoom;
  for (const c of snapCandidates(exceptId)) {
    const d1 = Math.abs(time - c);
    if (d1 < bestD) (bestD = d1), (best = c);
    if (length) {
      const d2 = Math.abs(time + length - c);
      if (d2 < bestD) (bestD = d2), (best = c - length);
    }
  }
  return best;
}

/**
 * Clips being dragged: drawn shifted by `dt` seconds (and `dy` px onto another
 * track) until the drop, which is one move in the project.
 */
interface DragState {
  ids: string[];
  dt: number;
  dy: number;
  /** Track the clips would land on (single-track drags). */
  destTrackId: string | null;
  /** Insertion line when the drop would push clips aside. */
  insert: { trackId: string; time: number } | null;
  /** Latest end of the dragged clips (widens the timeline while dragging right). */
  maxEnd: number;
}
const NO_DRAG: DragState = { ids: [], dt: 0, dy: 0, destTrackId: null, insert: null, maxEnd: 0 };
const useDrag = create<DragState>(() => NO_DRAG);

/** Edge auto-scroll speed for a pointer at `x` (px per frame, signed); faster further out. */
function edgeSpeed(x: number, r: DOMRect, zone: number, el?: HTMLElement): number {
  const left = r.left + HEAD_W;
  // The visible right edge: without the vertical scrollbar.
  // Never past the window: if the timeline is wider than the window, the zone would be unreachable.
  const right = Math.min(el ? r.left + el.clientWidth : r.right, window.innerWidth);
  if (x > right - zone) return Math.min(2.5, (x - (right - zone)) / zone) * 18;
  if (x < left + zone) return -Math.min(2.5, (left + zone - x) / zone) * 18;
  return 0;
}

export function Timeline() {
  const tr = useT();
  const tracks = useEditor((s) => s.project.tracks);
  const zoom = useEditor((s) => s.zoom);
  const snapping = useEditor((s) => s.snapping);
  const duration = useEditor((s) => projectDuration(s.project));
  const hasSel = useEditor((s) => s.selected.length > 0);
  const markers = useEditor((s) => s.project.markers);
  const cover = useEditor((s) => s.project.cover ?? null);
  const coverImage = useEditor((s) => s.project.coverImage ?? null);
  const autoRipple = useEditor((s) => s.autoRipple);
  const minZoom = useEditor((s) => s.minZoom);
  const dragEnd = useDrag((s) => s.maxEnd);
  const scrollRef = useRef<HTMLDivElement>(null);
  const st = useEditor.getState();

  const contentW = Math.max((Math.max(duration, dragEnd) + 30) * zoom, 1200);

  // Furthest zoom-out = the whole project fits, so its end is always reachable.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const visW = el.clientWidth - HEAD_W - 40;
      const d = projectDuration(useEditor.getState().project);
      useEditor.getState().setMinZoom(d > 0 && visW > 0 ? Math.min(4, visW / d) : 4);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [duration]);

  const zoomTo = (z: number) => {
    const el = scrollRef.current;
    const s = useEditor.getState();
    const lo = Math.min(4, s.minZoom);
    const nz = clamp(z, lo, 800);
    if (!el) return s.setZoom(nz);
    // Keep the playhead where it is on screen; at the furthest zoom show everything.
    const visW = el.clientWidth - HEAD_W;
    const phX = s.playhead * s.zoom - el.scrollLeft;
    const anchor = phX >= 0 && phX <= visW ? phX : visW / 2;
    const time = (el.scrollLeft + anchor) / s.zoom;
    s.setZoom(nz);
    requestAnimationFrame(() => {
      el.scrollLeft = nz <= lo + 1e-6 ? 0 : Math.max(0, time * nz - anchor);
    });
  };

  // The clip being edited stays visible in the preview: when one clip is
  // selected (or changed) and the playhead is outside it, the playhead moves into it.
  useEffect(
    () =>
      useEditor.subscribe((s, prev) => {
        if (s.playing || s.selected.length !== 1) return;
        const id = s.selected[0];
        const selChanged = s.selected !== prev.selected;
        if (!selChanged && s.project === prev.project) return;
        let clip: Clip | undefined;
        for (const t of s.project.tracks) for (const c of t.clips) if (c.id === id) clip = c;
        if (!clip) return;
        if (!selChanged) {
          let before: Clip | undefined;
          for (const t of prev.project.tracks) for (const c of t.clips) if (c.id === id) before = c;
          if (before && JSON.stringify(before) === JSON.stringify(clip)) return;
        }
        const end = clipEnd(clip);
        if (s.playhead >= clip.start && s.playhead < end) return;
        const frame = 1 / (s.project.settings.fps || 30);
        s.setPlayhead(clamp(s.playhead, clip.start, Math.max(clip.start, end - frame)));
      }),
    [],
  );

  // Ctrl/Alt + wheel zooms around the pointer; Shift + wheel scrolls horizontally.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        el.scrollLeft += e.deltaY || e.deltaX;
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
      e.preventDefault();
      const s = useEditor.getState();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left - HEAD_W + el.scrollLeft;
      const time = px / s.zoom;
      const nz = clamp(s.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), Math.min(4, s.minZoom), 800);
      s.setZoom(nz);
      requestAnimationFrame(() => (el.scrollLeft = time * nz - (e.clientX - rect.left - HEAD_W)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Keep the playhead in view: during playback, while scrubbing, and when it
  // jumps (keys, double-click, Home/End). While dragging, the edge auto-scroll
  // in scrubFrom handles it smoothly.
  useEffect(
    () =>
      useEditor.subscribe((s, prev) => {
        const el = scrollRef.current;
        if (!el || s.playhead === prev.playhead || scrubbing) return;
        const x = s.playhead * s.zoom;
        const visW = el.clientWidth - HEAD_W;
        if (x > el.scrollLeft + visW - 40 || x < el.scrollLeft + 10) {
          el.scrollLeft = Math.max(0, s.playing ? x - 80 : x - visW / 2);
        }
      }),
    [],
  );

  const fit = () => {
    const el = scrollRef.current;
    if (!el || duration <= 0) return;
    st.setZoom((el.clientWidth - HEAD_W - 40) / duration);
    el.scrollLeft = 0;
  };
  const zoomOutKey = useEditor((s) => s.zoom <= Math.min(4, s.minZoom) + 1e-6);

  return (
    <section className="timeline" aria-label="Timeline">
      <div
        className="tl-toolbar"
        onWheel={(e) => {
          // In a narrow window the toolbar scrolls sideways; let the wheel do it.
          const el = e.currentTarget;
          if (el.scrollWidth > el.clientWidth && !e.shiftKey) el.scrollLeft += e.deltaY || e.deltaX;
        }}
      >
        <div className="group key-group">
          <IconButton icon="split" label={tr("btn.split")} title={`${tr("timeline.split")} (S)`} onClick={() => st.splitAt()} />
          <IconButton icon="join" label={tr("btn.join")} title={`${tr("timeline.join")} (Ctrl+J)`} onClick={() => runJoin(tr)} disabled={!hasSel} />
          <IconButton
            icon="trash"
            label={tr("btn.delete")}
            title={`${tr(autoRipple ? "timeline.deleteClose" : "timeline.delete")} (Del)`}
            onClick={() => st.deleteSelected()}
            disabled={!hasSel}
          />
          <IconButton
            icon="ripple"
            label={tr("btn.autoRipple")}
            title={tr(autoRipple ? "timeline.autoRippleOn" : "timeline.autoRippleOff")}
            active={autoRipple}
            onClick={() => {
              st.setAutoRipple(!autoRipple);
              st.toast("info", tr(!autoRipple ? "timeline.autoRippleOn" : "timeline.autoRippleOff"));
            }}
          />
          <IconButton icon="copy" label={tr("btn.duplicate")} title={`${tr("timeline.duplicate")} (Ctrl+D)`} onClick={() => st.duplicateSelected()} disabled={!hasSel} />
          <IconButton icon="marker" label={tr("btn.marker")} title={`${tr("timeline.marker")} (M)`} onClick={() => st.addMarker()} />
          <IconButton
            icon="image"
            label={tr("btn.cover")}
            title={coverImage ? tr("cover.imageTitle", { name: coverImage.split(/[\\/]/).pop() ?? "" }) : cover !== null ? tr("cover.titleSet", { time: shortTime(cover) }) : tr("cover.title")}
            active={cover !== null || !!coverImage}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openCoverMenu(r.left, r.bottom + 4, tr);
            }}
          />
        </div>
        <QuickTools hasSel={hasSel} />
        <div className="group key-group">
          <IconButton
            icon="tools"
            label={tr("btn.tools")}
            title={tr("smart.title")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openSmartMenu(r.left, r.bottom + 4, tr);
            }}
          />
        </div>
        <div className="group">
          <IconButton icon="magnet" label={tr("btn.snap")} title={tr("timeline.snap")} active={snapping} onClick={() => st.setSnapping(!snapping)} />
          <span className="sep" />
          <label className="add-track">
            <Icon name="plus" size={15} />
            <select
              value=""
              aria-label={tr("track.add")}
              onChange={(e) => {
                const v = e.target.value;
                e.target.value = "";
                if (v === "photo") void addPhotoLayerDialog();
                else if (v) st.addTrack(v as Track["kind"]);
              }}
            >
              <option value="">{tr("track.add")}</option>
              <option value="video">{tr("track.video")}</option>
              <option value="photo">{tr("track.photo")}</option>
              <option value="audio">{tr("track.audio")}</option>
              <option value="text">{tr("track.text")}</option>
              <option value="effect">{tr("track.effect")}</option>
            </select>
          </label>
        </div>
        <div className="group zoom">
          <IconButton icon="zoomOut" label={tr("btn.zoomOut")} title={`${tr("timeline.zoomOut")} (-)`} disabled={zoomOutKey} onClick={() => zoomTo(zoom / 1.4)} />
          <input
            type="range"
            min={Math.log(Math.min(4, minZoom))}
            max={Math.log(800)}
            step={0.01}
            value={Math.log(zoom)}
            onChange={(e) => zoomTo(Math.exp(Number(e.target.value)))}
            aria-label="Zoom"
          />
          <IconButton icon="zoomIn" label={tr("btn.zoomIn")} title={`${tr("timeline.zoomIn")} (+)`} onClick={() => zoomTo(zoom * 1.4)} />
          <IconButton icon="fit" label={tr("btn.fit")} title={tr("timeline.fit")} onClick={fit} />
        </div>
      </div>

      <div
        className="tl-scroll"
        ref={scrollRef}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("application/x-kurgu-media")) e.preventDefault();
        }}
        onDrop={(e) => {
          const id = e.dataTransfer.getData("application/x-kurgu-media");
          if (id && !(e.target as HTMLElement).closest("[data-track-id]")) st.addMediaClip(id);
        }}
      >
        <div className="tl-grid" style={{ width: contentW + HEAD_W, gridTemplateColumns: `${HEAD_W}px 1fr` }}>
          <div className="tl-corner" style={{ height: RULER_H, width: HEAD_W }} />
          <Ruler width={contentW} zoom={zoom} />
          {tracks.map((t) => (
            <TrackRow key={t.id} track={t} zoom={zoom} width={contentW} />
          ))}
          {tracks.every((t) => t.clips.length === 0) && (
            <div className="tl-empty" style={{ left: HEAD_W }}>
              <Icon name="video" size={20} /> {tr("timeline.empty")}
            </div>
          )}
          {cover !== null && <CoverMarker time={cover} zoom={zoom} />}
          {markers.map((m) => (
            <div
              key={m.id}
              className="marker"
              style={{ left: HEAD_W + m.time * zoom, background: m.color }}
              title={shortTime(m.time)}
              onDoubleClick={() => st.commit((p) => void (p.markers = p.markers.filter((x) => x.id !== m.id)))}
            />
          ))}
          <Playhead />
        </div>
      </div>
    </section>
  );
}

/** Whether `clip` touches a neighbour it can be merged with. */
export function joinable(track: Track, clip: Clip): boolean {
  const sorted = [...track.clips].sort((a, b) => a.start - b.start);
  const i = sorted.findIndex((c) => c.id === clip.id);
  return (i > 0 && canJoin(sorted[i - 1], clip)) || (i >= 0 && i < sorted.length - 1 && canJoin(clip, sorted[i + 1]));
}

/** Joins the selected split pieces (toolbar, menu, Ctrl+J). */
export function runJoin(tr: ReturnType<typeof useT>) {
  const s = useEditor.getState();
  // Pieces of one video melt back into one clip; different media are put back to back.
  const n = s.joinClips();
  if (n) return s.toast("success", tr("join.done", { count: n }));
  const m = s.stitchClips();
  s.toast(m ? "success" : "info", m ? tr("join.stitched", { count: m + 1 }) : tr("join.none"));
}

/**
 * The two delete commands of the context menus: Del does what the "close gaps"
 * setting says, Shift+Del the other one.
 */
export function deleteItems(tr: ReturnType<typeof useT>, disabled: boolean) {
  const auto = useEditor.getState().autoRipple;
  const close = { label: tr("timeline.deleteClose"), icon: "ripple" as const, danger: true, disabled, onSelect: () => useEditor.getState().deleteSelected(true) };
  const gap = { label: tr("timeline.deleteLeaveGap"), icon: "trash" as const, danger: true, disabled, onSelect: () => useEditor.getState().deleteSelected(false) };
  return auto ? [{ ...close, shortcut: "Del" }, { ...gap, shortcut: "Shift+Del" }] : [{ ...gap, shortcut: "Del" }, { ...close, shortcut: "Shift+Del" }];
}

/** One-click clip tools: rotate, fill the frame, slow motion, mute. */
function QuickTools({ hasSel }: { hasSel: boolean }) {
  const tr = useT();
  const run = (fn: Parameters<ReturnType<typeof useEditor.getState>["updateSelected"]>[0]) => {
    if (!useEditor.getState().updateSelected(fn)) useEditor.getState().toast("info", tr("transition.needClip"));
  };
  return (
    <div className="group key-group">
      <IconButton
        icon="rotate"
        label={tr("btn.rotate")}
        title={tr("tool.rotate")}
        disabled={!hasSel}
        onClick={() =>
          run((c, t, m) => {
            if (t.kind === "audio" || m?.kind === "audio") return;
            c.transform.rotation = (((Math.round(c.transform.rotation / 90) * 90 + 90) % 360) + 360) % 360;
          })
        }
      />
      <IconButton
        icon="fill"
        label={tr("btn.fill")}
        title={tr("tool.fill")}
        disabled={!hasSel}
        onClick={() =>
          run((c, _t, m) => {
            if (c.kind !== "media" || !m?.width || !m.height) return;
            // Toggles "fill the frame" (no black bars), centred at its normal size.
            c.fit = c.fit === "cover" ? null : "cover";
            c.transform.scale = 1;
            c.transform.sx = c.transform.sy = undefined;
            c.transform.x = 0;
            c.transform.y = 0;
          })
        }
      />
      <IconButton
        icon="slowmo"
        label={tr("btn.slowmo")}
        title={tr("tool.slowmo")}
        disabled={!hasSel}
        onClick={() =>
          run((c, _t, m) => {
            if (c.kind !== "media" || m?.kind === "image") return;
            const span = srcSpan(c);
            c.speed = Math.abs(c.speed - 0.5) < 1e-3 ? 1 : 0.5;
            c.duration = durationForSpan(c, span);
            c.fadeIn = Math.min(c.fadeIn, c.duration);
            c.fadeOut = Math.min(c.fadeOut, c.duration);
          })
        }
      />
      <IconButton
        icon="mute"
        label={tr("btn.mute")}
        title={tr("tool.muteClip")}
        disabled={!hasSel}
        onClick={() =>
          run((c, _t, m) => {
            if (c.kind !== "media" || !m?.hasAudio) return;
            c.volume = c.volume > 0 ? 0 : 1;
          })
        }
      />
      <IconButton icon="detach" label={tr("btn.detach")} title={`${tr("tool.detach")} (Ctrl+Shift+D)`} disabled={!hasSel} onClick={() => runDetach(tr)} />
      <IconButton
        icon="music"
        label={tr("btn.audio")}
        title={tr("audio.open")}
        disabled={!hasSel}
        onClick={() => {
          const s = useEditor.getState();
          const c = s.project.tracks.flatMap((t) => t.clips).find((x) => s.selected.includes(x.id) && x.kind === "media" && s.project.media.find((m) => m.id === x.mediaId)?.hasAudio);
          if (c) s.openAudioEditor(c.id);
          else s.toast("info", tr("detach.none"));
        }}
      />
    </div>
  );
}

/** Splits the sound of the selected video clips onto an audio track. */
export function runDetach(tr: ReturnType<typeof useT>) {
  const s = useEditor.getState();
  const n = s.detachAudio();
  s.toast(n ? "success" : "info", n ? tr("detach.done", { count: n }) : tr("detach.none"));
}

/** The cover frame: a flag on the ruler. Drag to move, click to view, double-click to remove. */
function CoverMarker({ time, zoom }: { time: number; zoom: number }) {
  const tr = useT();
  return (
    <div
      className="cover-marker"
      style={{ left: HEAD_W + time * zoom }}
      title={`${tr("cover.marker", { time: shortTime(time) })}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const ruler = (e.currentTarget.closest(".tl-grid") as HTMLElement | null)?.querySelector<HTMLElement>(".ruler");
        if (!ruler) return;
        const sx = e.clientX;
        let moved = false;
        const key = `cover-${Date.now()}`;
        const move = (ev: PointerEvent) => {
          if (!moved && Math.abs(ev.clientX - sx) < 3) return;
          moved = true;
          const s = useEditor.getState();
          const t = Math.max(0, (ev.clientX - ruler.getBoundingClientRect().left) / s.zoom);
          const fps = s.project.settings.fps || 30;
          const at = Math.round(t * fps) / fps;
          s.commit((p) => void (p.cover = Math.min(at, Math.max(0, projectDuration(p) - 1 / fps))), key);
          s.setPlayhead(useEditor.getState().project.cover ?? at);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          if (!moved) useEditor.getState().setPlayhead(time);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
      onDoubleClick={() => {
        useEditor.getState().setCover(null);
        useEditor.getState().toast("info", tr("cover.removed"));
      }}
    >
      <Icon name="image" size={11} />
    </div>
  );
}

function Playhead() {
  const playhead = useEditor((s) => s.playhead);
  const zoom = useEditor((s) => s.zoom);
  return (
    <div className="playhead" style={{ transform: `translateX(${HEAD_W + playhead * zoom}px)` }}>
      <div
        className="playhead-knob"
        onPointerDown={(e) => {
          // Drag the knob itself; positions are measured against the ruler.
          const ruler = (e.currentTarget.closest(".tl-grid") as HTMLElement | null)?.querySelector<HTMLElement>(".ruler");
          if (ruler) {
            e.preventDefault();
            scrubFrom(e, ruler);
          }
        }}
      />
    </div>
  );
}

/** True while the user drags the playhead (the follow logic then lets the edge scroll lead). */
let scrubbing = false;

function scrubFrom(e: React.PointerEvent, el: HTMLElement) {
  const st = useEditor.getState();
  st.setPlaying(false);
  const scroller = el.closest<HTMLElement>(".tl-scroll");
  let lastX = e.clientX;
  let raf = 0;
  scrubbing = true;
  const at = (x: number) => {
    // Re-measure every time: the lane moves when the timeline scrolls.
    const left = el.getBoundingClientRect().left;
    const z = useEditor.getState().zoom;
    const t = Math.max(0, (x - left) / z);
    const fps = useEditor.getState().project.settings.fps;
    useEditor.getState().setPlayhead(Math.round(t * fps) / fps);
  };
  // Keep getting moves when the pointer leaves the window (past the right edge).
  const target = e.currentTarget as HTMLElement;
  try {
    target.setPointerCapture(e.pointerId);
  } catch {
    /* not capturable */
  }
  // Near the left/right edge the timeline scrolls on its own and the playhead follows.
  // Same zones on both sides; the right zone ends at the scrollbar, not the window.
  const edge = () => {
    raf = 0;
    if (!scroller) return;
    const v = edgeSpeed(lastX, scroller.getBoundingClientRect(), 64, scroller);
    if (v === 0) return;
    scroller.scrollLeft += v;
    at(Math.min(lastX, scroller.getBoundingClientRect().left + scroller.clientWidth - 2, window.innerWidth - 2));
    raf = requestAnimationFrame(edge);
  };
  at(e.clientX);
  const move = (ev: PointerEvent) => {
    // The release was lost (another window took the mouse mid-drag): stop instead of
    // letting the playhead chase a mouse whose button is up.
    if (ev.pointerType === "mouse" && ev.buttons === 0) return up();
    lastX = ev.clientX;
    at(ev.clientX);
    if (!raf) raf = requestAnimationFrame(edge);
  };
  const up = () => {
    scrubbing = false;
    cancelAnimationFrame(raf);
    raf = 0;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    window.removeEventListener("blur", up);
    target.removeEventListener("lostpointercapture", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  window.addEventListener("blur", up);
  target.addEventListener("lostpointercapture", up);
}

const Ruler = memo(function Ruler({ width, zoom }: { width: number; zoom: number }) {
  const ref = useRef<HTMLDivElement>(null);
  // Choose a tick step that keeps labels ~80px apart.
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200];
  const step = steps.find((s) => s * zoom >= 80) ?? 7200;
  const minor = step / 5;
  const ticks = useMemo(() => {
    const out: { x: number; label?: string }[] = [];
    const n = Math.ceil(width / zoom / minor);
    for (let i = 0; i <= n && i < 20000; i++) {
      const t = i * minor;
      const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      out.push({ x: t * zoom, label: major ? (step < 1 ? t.toFixed(step < 0.5 ? 2 : 1) + "s" : shortTime(t)) : undefined });
    }
    return out;
  }, [width, zoom, step, minor]);
  return (
    <div className="ruler" ref={ref} style={{ width, height: RULER_H }} onPointerDown={(e) => ref.current && scrubFrom(e, ref.current)}>
      {ticks.map((t, i) => (
        <div key={i} className={t.label ? "tick major" : "tick"} style={{ left: t.x }}>
          {t.label && <span>{t.label}</span>}
        </div>
      ))}
    </div>
  );
});

function TrackRow({ track, zoom, width }: { track: Track; zoom: number; width: number }) {
  const tr = useT();
  const st = useEditor.getState();
  const laneRef = useRef<HTMLDivElement>(null);
  const dropHere = useDrag((s) => s.ids.length > 0 && s.destTrackId === track.id);
  const h = TRACK_H[track.kind];
  const icon = track.kind === "audio" ? "music" : track.kind === "text" ? "text" : track.kind === "effect" ? "sparkle" : "video";

  return (
    <>
      <div className={`track-head ${track.kind}`} style={{ height: h, width: HEAD_W }}>
        <Icon name={icon} size={15} className="kind" />
        <input
          className="track-name"
          value={track.name}
          onChange={(e) => st.updateTrack(track.id, { name: e.target.value })}
          aria-label="Track name"
          spellCheck={false}
        />
        {/* Three fixed slots (sound, eye, lock) so the buttons line up on every track; delete shows on hover. */}
        <div className="track-btns">
          {track.kind !== "text" && track.kind !== "effect" ? (
            <IconButton size={14} icon={track.muted ? "mute" : "volume"} title={track.muted ? tr("track.unmute") : tr("track.mute")} active={track.muted} onClick={() => st.updateTrack(track.id, { muted: !track.muted })} />
          ) : (
            <span className="tb-slot" />
          )}
          {track.kind !== "audio" ? (
            <IconButton size={14} icon={track.hidden ? "eyeOff" : "eye"} title={track.hidden ? tr("track.show") : tr("track.hide")} active={track.hidden} onClick={() => st.updateTrack(track.id, { hidden: !track.hidden })} />
          ) : (
            <span className="tb-slot" />
          )}
          <IconButton size={14} icon={track.locked ? "lock" : "unlock"} title={track.locked ? tr("track.unlock") : tr("track.lock")} active={track.locked} onClick={() => st.updateTrack(track.id, { locked: !track.locked })} />
          <IconButton size={14} icon="trash" title={tr("track.delete")} className="del" onClick={() => st.deleteTrack(track.id)} />
        </div>
      </div>
      <div
        ref={laneRef}
        className={`lane ${track.kind} ${track.locked ? "locked" : ""} ${track.hidden ? "hidden-track" : ""} ${dropHere ? "drag-dest" : ""}`}
        data-track-id={track.id}
        style={{ height: h, width }}
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget || e.button !== 0) return;
          // Ctrl / Shift + drag on empty space: box-select clips (added to the selection).
          if (e.ctrlKey || e.metaKey || e.shiftKey) return boxSelect(e);
          st.select([]);
          if (laneRef.current) scrubFrom(e, laneRef.current);
        }}
        onDragOver={(e) => {
          const types = e.dataTransfer.types;
          if (
            types.includes("application/x-kurgu-media") ||
            types.includes(DRAG_TEMPLATE) ||
            types.includes(DRAG_ITEMS) ||
            types.includes(DRAG_STICKER) ||
            types.includes(DRAG_EFFECT) ||
            types.includes(DRAG_FILTER)
          ) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
          }
        }}
        onDrop={(e) => {
          if (!laneRef.current) return;
          const rect = laneRef.current.getBoundingClientRect();
          const time = snap(Math.max(0, (e.clientX - rect.left) / zoom), zoom, null);
          const tpl = templateById(e.dataTransfer.getData(DRAG_TEMPLATE));
          if (tpl) {
            e.preventDefault();
            e.stopPropagation();
            const s = useEditor.getState();
            s.applyTemplate(buildTemplate(tpl, s.project.settings, (k) => translate(useI18n.getState().locale, k)), time);
            s.toast("success", tr("template.added", { name: tr(tpl.name) }));
            return;
          }
          // Effect / filter dropped on empty timeline space: an effect layer there.
          const fxType = e.dataTransfer.getData(DRAG_EFFECT) as EffectType;
          const look = filterById(e.dataTransfer.getData(DRAG_FILTER));
          if (fxType || look) {
            e.preventDefault();
            e.stopPropagation();
            const s = useEditor.getState();
            s.addEffectLayer(
              fxType
                ? { effect: { type: fxType, intensity: DEFAULT_EFFECT_INTENSITY } }
                : { filters: look!.filters, name: tr(`filter.${look!.id}` as MessageKey) },
              time,
              track.kind === "effect" ? track.id : undefined,
            );
            s.toast("success", tr("effect.layerAdded"));
            return;
          }
          const sticker = e.dataTransfer.getData(DRAG_STICKER);
          if (sticker) {
            e.preventDefault();
            e.stopPropagation();
            void addStickerVideo(sticker, time).then((ok) => ok && useEditor.getState().toast("success", tr("sticker.added")));
            return;
          }
          const raw = e.dataTransfer.getData(DRAG_ITEMS);
          if (raw) {
            e.preventDefault();
            e.stopPropagation();
            try {
              useEditor.getState().applyTemplate(JSON.parse(raw) as TemplateItem[], time);
              useEditor.getState().toast("success", tr("sticker.added"));
            } catch {
              /* malformed drag payload */
            }
            return;
          }
          const id = e.dataTransfer.getData("application/x-kurgu-media");
          if (!id) return;
          e.preventDefault();
          st.addMediaClip(id, track.id, time);
        }}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget || !laneRef.current) return;
          e.preventDefault();
          const time = Math.max(0, (e.clientX - laneRef.current.getBoundingClientRect().left) / zoom);
          const s = useEditor.getState();
          useContextMenu.getState().show(e.clientX, e.clientY, [
            { label: tr("ctx.paste"), icon: "paste", shortcut: "Ctrl+V", disabled: !s.clipboard.length, onSelect: () => useEditor.getState().paste(time) },
            { label: tr("ctx.goto"), icon: "target", onSelect: () => useEditor.getState().setPlayhead(time) },
            ...(track.kind === "video"
              ? [{ label: tr("photo.addHere"), icon: "image", onSelect: () => (useEditor.getState().setPlayhead(time), void addPhotoLayerDialog()) }]
              : []),
          ]);
        }}
      >
        {track.clips.map((c) => (
          <ClipView key={c.id} clip={c} track={track} zoom={zoom} height={h} />
        ))}
        <InsertLine trackId={track.id} zoom={zoom} />
        {track.kind !== "audio" && track.kind !== "effect" && <Junctions track={track} zoom={zoom} />}
      </div>
    </>
  );
}

/**
 * Rubber-band selection: a box drawn from the pointer; every clip it touches is
 * added to the selection the drag started with (Ctrl/Shift + drag on empty space).
 */
function boxSelect(e: React.PointerEvent) {
  e.preventDefault();
  const grid = (e.currentTarget as HTMLElement).closest<HTMLElement>(".tl-grid");
  if (!grid) return;
  const scroller = scrollParent(grid);
  const base = useEditor.getState().selected;
  const box = document.createElement("div");
  box.className = "tl-marquee";
  grid.appendChild(box);
  // The start corner is kept in grid coordinates, so it stays put while the view scrolls.
  const g0 = grid.getBoundingClientRect();
  const sx = e.clientX - g0.left;
  const sy = e.clientY - g0.top;
  let raf = 0;
  let lx = e.clientX;
  let ly = e.clientY;
  const update = () => {
    raf = 0;
    // Near an edge of the visible timeline: scroll that way (faster closer to the edge).
    let scrolled = false;
    if (scroller) {
      const r0 = scroller.getBoundingClientRect();
      // The track headers (left) and the ruler (top) stay put over the scroller: the lanes start after them.
      const v = { left: r0.left + HEAD_W, top: r0.top + RULER_H, right: r0.right, bottom: r0.bottom };
      const step = (d: number) => Math.ceil(((EDGE - d) / EDGE) * 18);
      const before = [scroller.scrollLeft, scroller.scrollTop];
      if (lx < v.left + EDGE) scroller.scrollLeft -= step(Math.max(0, lx - v.left));
      else if (lx > v.right - EDGE) scroller.scrollLeft += step(Math.max(0, v.right - lx));
      if (ly < v.top + EDGE) scroller.scrollTop -= step(Math.max(0, ly - v.top));
      else if (ly > v.bottom - EDGE) scroller.scrollTop += step(Math.max(0, v.bottom - ly));
      scrolled = scroller.scrollLeft !== before[0] || scroller.scrollTop !== before[1];
    }
    const g = grid.getBoundingClientRect();
    const x = lx - g.left;
    const y = ly - g.top;
    const l = Math.min(sx, x);
    const t = Math.min(sy, y);
    const r = Math.max(sx, x);
    const b = Math.max(sy, y);
    Object.assign(box.style, { left: `${l}px`, top: `${t}px`, width: `${r - l}px`, height: `${b - t}px` });
    const hits: string[] = [];
    grid.querySelectorAll<HTMLElement>(".clip[data-clip-id]").forEach((el) => {
      const c = el.getBoundingClientRect();
      if (c.right - g.left > l && c.left - g.left < r && c.bottom - g.top > t && c.top - g.top < b) hits.push(el.dataset.clipId!);
    });
    useEditor.getState().select([...new Set([...base, ...hits])]);
    // Keep scrolling while the pointer rests at the edge.
    if (scrolled) raf = requestAnimationFrame(update);
  };
  const move = (ev: PointerEvent) => {
    lx = ev.clientX;
    ly = ev.clientY;
    if (!raf) raf = requestAnimationFrame(update);
  };
  const up = () => {
    cancelAnimationFrame(raf);
    box.remove();
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

/** Distance from the timeline's edge where a box selection starts scrolling (px). */
const EDGE = 36;

/** Nearest ancestor that scrolls. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const st = getComputedStyle(p);
    if (/(auto|scroll)/.test(st.overflowX + st.overflowY) && (p.scrollWidth > p.clientWidth || p.scrollHeight > p.clientHeight)) return p;
  }
  return null;
}

/** Where dragged clips would be inserted (the clips behind them move right). */
function InsertLine({ trackId, zoom }: { trackId: string; zoom: number }) {
  const at = useDrag((s) => (s.insert?.trackId === trackId ? s.insert.time : null));
  if (at === null) return null;
  return <div className="insert-line" style={{ left: at * zoom }} />;
}

/**
 * A button on every cut where two clips touch: click it to choose the
 * transition between them, or drop a transition card on it.
 */
function Junctions({ track, zoom }: { track: Track; zoom: number }) {
  const tr = useT();
  const cuts = useMemo(() => {
    const sorted = [...track.clips].sort((a, b) => a.start - b.start);
    const out: Clip[] = [];
    for (let i = 1; i < sorted.length; i++) if (Math.abs(clipEnd(sorted[i - 1]) - sorted[i].start) < 1e-3) out.push(sorted[i]);
    return out;
  }, [track.clips]);
  const [hot, setHot] = useState<string | null>(null);

  const setTr = (clipId: string, type: TransitionType | null) => {
    const s = useEditor.getState();
    const cur = s.project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)?.transitionIn;
    s.setTransition([clipId], type ? { type, duration: cur?.duration ?? DEFAULT_TRANSITION_DURATION } : null);
    if (type) s.toast("success", tr("transition.applied", { name: tr(`transition.${type}` as MessageKey) }));
  };

  const open = (e: React.MouseEvent, next: Clip) => {
    e.preventDefault();
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const cur = next.transitionIn?.type ?? null;
    const prev = [...track.clips].sort((a, b) => a.start - b.start).find((c) => Math.abs(clipEnd(c) - next.start) < 1e-3);
    useContextMenu.getState().show(r.left, r.bottom + 4, [
      {
        label: tr("timeline.join"),
        icon: "join",
        shortcut: "Ctrl+J",
        disabled: !prev || !canJoin(prev, next),
        onSelect: () => {
          const s = useEditor.getState();
          if (prev && s.joinClips([prev.id, next.id])) {
            s.select([prev.id]);
            s.toast("success", tr("join.done", { count: 1 }));
          }
        },
      },
      "sep",
      { label: tr("transition.none"), icon: "close", checked: cur === null, onSelect: () => setTr(next.id, null) },
      "sep",
      ...TRANSITION_TYPES.map((type) => ({
        label: tr(`transition.${type}` as MessageKey),
        icon: "transition",
        checked: cur === type,
        onSelect: () => setTr(next.id, type),
      })),
    ]);
  };

  return (
    <>
      {cuts.map((next) => (
        <button
          key={next.id}
          type="button"
          className={`junction ${next.transitionIn ? "has" : ""} ${hot === next.id ? "hot" : ""}`}
          style={{ left: next.start * zoom }}
          disabled={track.locked}
          title={`${tr("junction.title")}${next.transitionIn ? `: ${tr(`transition.${next.transitionIn.type}` as MessageKey)}` : ""}`}
          aria-label={tr("junction.title")}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => open(e, next)}
          onContextMenu={(e) => open(e, next)}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes(DRAG_TRANSITION)) return;
            e.preventDefault();
            e.stopPropagation();
            setHot(next.id);
          }}
          onDragLeave={() => setHot(null)}
          onDrop={(e) => {
            setHot(null);
            const type = e.dataTransfer.getData(DRAG_TRANSITION) as TransitionType;
            if (!type) return;
            e.preventDefault();
            e.stopPropagation();
            setTr(next.id, type);
          }}
        >
          <Icon name={next.transitionIn ? "transition" : "plus"} size={11} />
        </button>
      ))}
    </>
  );
}

/** Colour label row of the clip menu (applies to every selected clip). */
export function labelSwatches(clip: Clip, tr: ReturnType<typeof useT>): MenuSwatches {
  return {
    label: tr("ctx.label"),
    swatches: [null, ...CLIP_LABELS],
    current: clip.label ?? null,
    onPick: (color) => {
      const s = useEditor.getState();
      const ids = s.selected.includes(clip.id) ? s.selected : [clip.id];
      s.commit((p) => {
        for (const t of p.tracks) for (const c of t.clips) if (ids.includes(c.id)) c.label = color;
      });
    },
  };
}

const ClipView = memo(function ClipView({ clip, track, zoom, height }: { clip: Clip; track: Track; zoom: number; height: number }) {
  const tr = useT();
  const selected = useEditor((s) => s.selected.includes(clip.id));
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip.mediaId));
  const dragDt = useDrag((s) => (s.ids.includes(clip.id) ? s.dt : null));
  const dragDy = useDrag((s) => (s.ids.includes(clip.id) ? s.dy : 0));
  const [dropHint, setDropHint] = useState(false);
  const left = clip.start * zoom;
  const width = Math.max(4, clip.duration * zoom);

  const timeAt = (clientX: number, el: HTMLElement) => {
    const lane = el.closest(".lane")!.getBoundingClientRect();
    return Math.max(0, (clientX - lane.left) / useEditor.getState().zoom);
  };

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const s = useEditor.getState();
    if (!s.selected.includes(clip.id)) s.select([clip.id]);
    const at = timeAt(e.clientX, e.currentTarget as HTMLElement);
    const ph = s.playhead;
    const underPlayhead = ph > clip.start && ph < clip.start + clip.duration;
    const ed = () => useEditor.getState();
    const lock = track.locked;
    const hasSound = clip.kind === "media" && !!media?.hasAudio;

    // Sound clips (detached audio, music, voice): a menu about sound editing.
    if (track.kind === "audio" && clip.kind === "media") {
      // With several clips selected, the sound edits go to all of them.
      const upd = (fn: (c: Clip) => void) => ed().updateClip(editTargets(clip, true), fn);
      const fx = clip.audio;
      const reattachable = ed().project.tracks.some(
        (t) => t.kind !== "audio" && t.clips.some((c) => c.mediaId === clip.mediaId && c.volume <= 0 && Math.abs(c.start - clip.start) < 0.05 && Math.abs(c.inPoint - clip.inPoint) < 0.05),
      );
      useContextMenu.getState().show(e.clientX, e.clientY, [
        { label: tr("audio.open"), icon: "music", shortcut: tr("audio.dblclick"), disabled: lock, onSelect: () => ed().openAudioEditor(clip.id) },
        { label: clip.volume > 0 ? tr("audio.mute") : tr("audio.unmute"), icon: clip.volume > 0 ? "mute" : "volume", disabled: lock, onSelect: () => upd((c) => void (c.volume = c.volume > 0 ? 0 : 1)) },
        { label: tr("audio.louder"), icon: "volume", disabled: lock || clip.volume >= 2, onSelect: () => upd((c) => void (c.volume = Math.min(2, Math.round((c.volume + 0.25) * 100) / 100))) },
        { label: tr("audio.quieter"), icon: "volume", disabled: lock || clip.volume <= 0, onSelect: () => upd((c) => void (c.volume = Math.max(0, Math.round((c.volume - 0.25) * 100) / 100))) },
        "sep",
        { label: tr("audio.fadeIn"), icon: "trimLeft", checked: clip.fadeIn > 0, disabled: lock, onSelect: () => upd((c) => void (c.fadeIn = c.fadeIn > 0 ? 0 : Math.min(1, c.duration / 3))) },
        { label: tr("audio.fadeOut"), icon: "trimRight", checked: clip.fadeOut > 0, disabled: lock, onSelect: () => upd((c) => void (c.fadeOut = c.fadeOut > 0 ? 0 : Math.min(1, c.duration / 3))) },
        { label: tr("inspector.denoise"), icon: "sparkle", checked: !!clip.denoise, disabled: lock, onSelect: () => upd((c) => void (c.denoise = !c.denoise)) },
        { label: tr("audio.normalize"), icon: "fit", checked: !!fx?.normalize, disabled: lock, onSelect: () => upd((c) => void (c.audio = { ...DEFAULT_AUDIO_FX, ...c.audio, normalize: !c.audio?.normalize })) },
        { label: tr("audio.preset.voice"), icon: "text", checked: !!fx?.compress && fx.lowCut === 80, disabled: lock, onSelect: () => upd((c) => {
          c.audio = { ...DEFAULT_AUDIO_FX, ...AUDIO_PRESETS.find((p) => p.id === "voice")!.fx };
          c.denoise = true;
        }) },
        "sep",
        { label: tr("timeline.split"), icon: "split", shortcut: "S", disabled: lock || !underPlayhead, onSelect: () => ed().splitAt() },
        { label: tr("ctx.trimLeft"), icon: "trimLeft", shortcut: "Q", disabled: lock || !underPlayhead, onSelect: () => ed().trimToPlayhead("left") },
        { label: tr("ctx.trimRight"), icon: "trimRight", shortcut: "W", disabled: lock || !underPlayhead, onSelect: () => ed().trimToPlayhead("right") },
        { label: tr("timeline.join"), icon: "join", shortcut: "Ctrl+J", disabled: lock || (!joinable(track, clip) && ed().selected.length < 2), onSelect: () => runJoin(tr) },
        ...(reattachable
          ? [{ label: tr("audio.reattach"), icon: "join", disabled: lock, onSelect: () => ed().reattachAudio(clip.id) && ed().toast("success", tr("audio.reattached")) }]
          : []),
        "sep",
        { label: tr("ctx.copy"), icon: "copy", shortcut: "Ctrl+C", onSelect: () => ed().toast("info", tr("ctx.copied", { count: ed().copySelected() })) },
        { label: tr("timeline.duplicate"), icon: "copy", shortcut: "Ctrl+D", disabled: lock, onSelect: () => ed().duplicateSelected() },
        { label: tr("ctx.goto"), icon: "target", onSelect: () => ed().setPlayhead(at) },
        labelSwatches(clip, tr),
        "sep",
        ...deleteItems(tr, lock),
      ]);
      return;
    }

    useContextMenu.getState().show(e.clientX, e.clientY, [
      ...(hasSound && clip.volume > 0
        ? [{ label: tr("audio.open"), icon: "music", disabled: lock, onSelect: () => ed().openAudioEditor(clip.id) }, "sep" as const]
        : []),
      { label: tr("timeline.split"), icon: "split", shortcut: "S", disabled: track.locked || !underPlayhead, onSelect: () => ed().splitAt() },
      { label: tr("ctx.trimLeft"), icon: "trimLeft", shortcut: "Q", disabled: track.locked || !underPlayhead, onSelect: () => ed().trimToPlayhead("left") },
      { label: tr("ctx.trimRight"), icon: "trimRight", shortcut: "W", disabled: track.locked || !underPlayhead, onSelect: () => ed().trimToPlayhead("right") },
      {
        label: tr("timeline.join"),
        icon: "join",
        shortcut: "Ctrl+J",
        disabled: track.locked || (!joinable(track, clip) && useEditor.getState().selected.length < 2),
        onSelect: () => runJoin(tr),
      },
      {
        label: tr("tool.detach"),
        icon: "detach",
        shortcut: "Ctrl+Shift+D",
        disabled: track.locked || track.kind === "audio" || clip.kind !== "media" || media?.kind !== "video" || !media.hasAudio || clip.volume <= 0,
        onSelect: () => runDetach(tr),
      },
      "sep",
      { label: tr("ctx.copy"), icon: "copy", shortcut: "Ctrl+C", onSelect: () => ed().toast("info", tr("ctx.copied", { count: ed().copySelected() })) },
      { label: tr("ctx.paste"), icon: "paste", shortcut: "Ctrl+V", disabled: !s.clipboard.length, onSelect: () => ed().paste() },
      { label: tr("timeline.duplicate"), icon: "copy", shortcut: "Ctrl+D", disabled: track.locked, onSelect: () => ed().duplicateSelected() },
      "sep",
      clip.kind === "effect"
        ? { label: tr("ctx.addTransition"), icon: "transition", disabled: true, onSelect: () => {} }
        : clip.transitionIn
        ? { label: tr("transition.remove"), icon: "transition", disabled: track.locked, onSelect: () => ed().setTransition(ed().selected, null) }
        : { label: tr("ctx.addTransition"), icon: "transition", disabled: track.locked, onSelect: () => ed().setTransition(ed().selected, { type: "fade", duration: DEFAULT_TRANSITION_DURATION }) },
      ...(clip.effect ? [{ label: tr("effect.remove"), icon: "sparkle", disabled: track.locked, onSelect: () => ed().setEffect(ed().selected, null) }] : []),
      ...(clip.kind === "media" && media?.kind === "video"
        ? [{ label: tr("ctx.freeze"), icon: "image", disabled: track.locked || !underPlayhead, onSelect: () => void freezeFrame(clip.id) }]
        : []),
      { label: tr("ctx.goto"), icon: "target", onSelect: () => ed().setPlayhead(at) },
      labelSwatches(clip, tr),
      "sep",
      ...deleteItems(tr, track.locked),
    ]);
  };

  const onPointerDown = (e: React.PointerEvent, mode: "move" | "left" | "right") => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const st = useEditor.getState();
    let ids: string[];
    // Ctrl/Shift + click on a selected clip removes it — but only on release
    // without a drag: holding Ctrl and dragging moves the whole selection.
    let toggleOff = false;
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      // Ctrl/Shift + click adds or removes the clip; the whole selection can then be dragged.
      if (selected) {
        if (mode !== "move") return;
        ids = st.selected;
        toggleOff = true;
      } else {
        ids = [...st.selected, clip.id];
        st.select(ids);
        if (mode !== "move") return;
      }
    } else {
      ids = selected ? st.selected : [clip.id];
      if (!selected) st.select([clip.id]);
    }
    if (track.locked) {
      if (toggleOff) st.select(st.selected.filter((x) => x !== clip.id));
      return;
    }
    st.setPlaying(false);

    const target = e.currentTarget as HTMLElement;
    try {
      target.setPointerCapture(e.pointerId); // keep receiving moves outside the window
    } catch {
      /* not capturable */
    }
    const sx = e.clientX;
    const sy = e.clientY;
    const key = `${mode}-${clip.id}-${Date.now()}`;
    const laneEl = target.closest<HTMLElement>(".lane")!;
    const scroller = laneEl.closest<HTMLElement>(".tl-scroll");
    const scroll0 = scroller?.scrollLeft ?? 0;
    let moved = false;
    let lastX = sx;
    let lastY = sy;
    let raf = 0;

    // Clips that move together: the selection on unlocked tracks.
    const project0 = useEditor.getState().project;
    const group: Clip[] = [];
    const trackOfClip = new Map<string, Track>();
    for (const t of project0.tracks) {
      for (const c of t.clips) {
        trackOfClip.set(c.id, t);
        if (!t.locked && ids.includes(c.id)) group.push(c);
      }
    }
    const groupIds = new Set(group.map((c) => c.id));
    const minStart = Math.min(...group.map((c) => c.start));
    const singleTrack = new Set(group.map((c) => trackOfClip.get(c.id)!.id)).size === 1;
    let plan = { dt: 0, destTrackId: null as string | null, pointerTime: clip.start };

    const apply = (cx: number, cy: number) => {
      const s = useEditor.getState();
      const z = s.zoom;
      if (mode === "move") {
        // The timeline may have scrolled under the pointer since the drag began.
        const scrolled = (scroller?.scrollLeft ?? 0) - scroll0;
        const raw = Math.max(0, clip.start + (cx - sx + scrolled) / z);
        const t = Math.max(0, snap(raw, z, groupIds, clip.duration));
        const dt = Math.max(t - clip.start, -minStart);
        const laneLeft = laneEl.getBoundingClientRect().left;
        const pointerTime = Math.max(0, (cx - laneLeft) / z);
        // Another track under the pointer (only when every dragged clip is on one track).
        let destTrackId: string | null = null;
        let dy = 0;
        if (singleTrack) {
          const under = document.elementFromPoint(cx, cy)?.closest("[data-track-id]") as HTMLElement | null;
          const dest = under?.dataset.trackId ? s.project.tracks.find((x) => x.id === under.dataset.trackId) : undefined;
          const toAudio = dest?.kind === "audio" && media?.kind === "video" && track.kind !== "audio";
          const fits = dest && !dest.locked && !toAudio && group.every((c) => canPlaceOn(dest, c, s.project.media.find((m) => m.id === c.mediaId)));
          destTrackId = fits ? dest!.id : track.id;
          if (fits && under) dy = under.getBoundingClientRect().top - laneEl.getBoundingClientRect().top;
        }
        plan = { dt, destTrackId, pointerTime };
        // Insertion indicator: the block's place on the destination track.
        const insTrack = s.project.tracks.find((x) => x.id === (destTrackId ?? track.id));
        const bStart = minStart + dt;
        const bEnd = Math.max(...group.map((c) => clipEnd(c))) + dt;
        let insert: DragState["insert"] = null;
        if (insTrack && (singleTrack || insTrack.id === track.id)) {
          const at = dropInsertPoint(insTrack, groupIds, bStart, bEnd, pointerTime);
          if (at !== null) insert = { trackId: insTrack.id, time: at };
        }
        useDrag.setState({ ids: [...groupIds], dt, dy, destTrackId: singleTrack ? destTrackId : null, insert, maxEnd: bEnd });
      } else {
        // Re-measure: the lane moves when the timeline scrolls.
        const laneLeft = laneEl.getBoundingClientRect().left;
        const t = snap(Math.max(0, (cx - laneLeft) / z), z, clip.id);
        s.trimClip(clip.id, mode, t, key);
      }
    };

    // Holding a dragged clip or trim edge near (or past) the left/right edge scrolls
    // the timeline on its own and keeps moving/trimming with it.
    const edge = () => {
      raf = 0;
      if (!scroller || !moved) return;
      const v = edgeSpeed(lastX, scroller.getBoundingClientRect(), 64, scroller);
      if (v === 0) return;
      const before = scroller.scrollLeft;
      scroller.scrollLeft += v;
      if (scroller.scrollLeft !== before) apply(lastX, lastY);
      raf = requestAnimationFrame(edge);
    };

    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - sx) < 3 && Math.abs(ev.clientY - sy) < 3) return;
      moved = true;
      lastX = ev.clientX;
      lastY = ev.clientY;
      apply(lastX, lastY);
      if (!raf) raf = requestAnimationFrame(edge);
    };
    const up = (ev: PointerEvent) => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      try {
        target.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      if (mode !== "move") return;
      useDrag.setState(NO_DRAG);
      const s = useEditor.getState();
      if (moved && ev.type === "pointerup") {
        if (Math.abs(plan.dt) > 1e-6 || (plan.destTrackId && plan.destTrackId !== track.id)) {
          s.moveClips([...groupIds], plan.dt, plan.destTrackId, plan.pointerTime);
        }
      } else if (!moved && toggleOff) {
        s.select(s.selected.filter((x) => x !== clip.id));
      } else if (!moved && !(e.shiftKey || e.ctrlKey || e.metaKey) && s.selected.length > 1) {
        // A plain click inside a multi-selection picks just that clip.
        s.select([clip.id]);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const label =
    clip.kind === "text"
      ? clip.text?.content || "T"
      : clip.kind === "effect"
        ? clip.name || (clip.effect ? tr(`effect.${clip.effect.type}` as MessageKey) : tr("track.effect"))
        : clip.name || media?.name || clip.color || "";

  return (
    <div
      data-clip-id={clip.id}
      className={`clip ${clip.kind} ${media?.kind ?? ""} ${selected ? "selected" : ""} ${dropHint ? "drop-target" : ""} ${dragDt !== null ? "dragging" : ""}`}
      style={{
        left,
        width,
        height: height - 6,
        background: clip.kind === "color" ? clip.color ?? undefined : undefined,
        transform: dragDt !== null ? `translate(${dragDt * zoom}px, ${dragDy}px)` : undefined,
      }}
      onPointerDown={(e) => onPointerDown(e, "move")}
      onContextMenu={openMenu}
      onDoubleClick={(e) => {
        // Sound clips open the sound editor; others move the playhead there.
        if (track.kind === "audio" && clip.kind === "media" && !track.locked) useEditor.getState().openAudioEditor(clip.id);
        else useEditor.getState().setPlayhead(timeAt(e.clientX, e.currentTarget));
      }}
      onDragOver={(e) => {
        const types = e.dataTransfer.types;
        const visual = track.kind !== "audio";
        const ok = types.includes(DRAG_TRANSITION) || (visual && types.includes(DRAG_EFFECT)) || (visual && clip.kind !== "text" && types.includes(DRAG_FILTER));
        if (!ok || track.locked) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        setDropHint(true);
      }}
      onDragLeave={() => setDropHint(false)}
      onDrop={(e) => {
        setDropHint(false);
        const s = useEditor.getState();
        const type = e.dataTransfer.getData(DRAG_TRANSITION) as TransitionType;
        const fx = e.dataTransfer.getData(DRAG_EFFECT) as EffectType;
        const preset = filterById(e.dataTransfer.getData(DRAG_FILTER));
        if (!type && !fx && !preset) return;
        e.preventDefault();
        e.stopPropagation();
        if (type) {
          s.setTransition([clip.id], { type, duration: DEFAULT_TRANSITION_DURATION });
          s.toast("success", tr("transition.applied", { name: tr(`transition.${type}` as MessageKey) }));
        } else if (fx) {
          s.setEffect([clip.id], { type: fx, intensity: DEFAULT_EFFECT_INTENSITY });
          s.toast("success", tr("effect.applied", { name: tr(`effect.${fx}` as MessageKey) }));
        } else if (preset) {
          s.setFilters([clip.id], preset.filters);
          s.toast("success", tr("filter.applied", { name: tr(`filter.${preset.id}` as MessageKey) }));
        }
        s.select([clip.id]);
      }}
      title={label}
    >
      {clip.label && <span className="clip-tag" style={{ background: clip.label }} />}
      {clip.transitionIn && (
        <div
          className="tr-badge"
          // Against a clip, the transition straddles the cut: half of it plays on this side.
          style={{
            width: Math.max(
              14,
              Math.min(clip.transitionIn.duration, clip.duration) * (track.clips.some((c) => Math.abs(clipEnd(c) - clip.start) < 1e-3) ? 0.5 : 1) * zoom,
            ),
          }}
          title={tr(`transition.${clip.transitionIn.type}` as MessageKey)}
        >
          <Icon name="transition" size={11} />
        </div>
      )}
      {clip.kind === "media" && track.kind !== "audio" && (media?.kind === "video" || media?.kind === "image") && (
        <Filmstrip clip={clip} media={media} width={width} height={height - 6} zoom={zoom} />
      )}
      {clip.kind === "media" && media?.hasAudio && <Waveform clip={clip} media={media} width={width} compact={media.kind === "video" && track.kind !== "audio"} />}
      <div className="clip-label">
        {clip.kind === "text" && <Icon name="text" size={12} />}
        {clip.effect && clip.kind !== "effect" && (
          <span className="fx-badge" title={tr(`effect.${clip.effect.type}` as MessageKey)}>
            <Icon name="sparkle" size={11} />
          </span>
        )}
        <span>{label}</span>
        {clip.ramp ? <em title={tr("ramp.title")}>⤴ {clip.speed.toFixed(2)}×</em> : clip.speed !== 1 && <em>{clip.speed.toFixed(2)}×</em>}
        {clip.zoom && <em title={tr("zoom.title")}>🔍</em>}
      </div>
      {clip.fadeIn > 0 && <div className="fade in" style={{ width: clip.fadeIn * zoom }} />}
      {clip.fadeOut > 0 && <div className="fade out" style={{ width: clip.fadeOut * zoom }} />}
      {clip.posKeys
        ?.filter((k) => k.t >= 0 && k.t <= clip.duration)
        .map((k, i) => <span key={i} className="kf-tick" style={{ left: k.t * zoom }} />)}
      <div className="trim left" onPointerDown={(e) => onPointerDown(e, "left")} />
      <div className="trim right" onPointerDown={(e) => onPointerDown(e, "right")} />
    </div>
  );
});

function Filmstrip({ clip, media, width, height, zoom }: { clip: Clip; media: MediaItem; width: number; height: number; zoom: number }) {
  const thumbs = useEditor((s) => s.thumbs[media.id]);
  if (!thumbs?.length) return null;
  const aspect = media.width && media.height ? media.width / media.height : 16 / 9;
  const tw = Math.max(24, height * aspect);
  const slots = Math.min(200, Math.ceil(width / tw));
  const items = [];
  for (let i = 0; i < slots; i++) {
    let idx = 0;
    if (media.kind === "video" && media.duration > 0) {
      let src = srcAt(clip, (i * tw + tw / 2) / zoom);
      if (clip.loop) src %= media.duration;
      idx = clamp(Math.floor((src / media.duration) * thumbs.length), 0, thumbs.length - 1);
    }
    items.push(<img key={i} src={fileUrl(thumbs[idx])} style={{ width: tw, height }} alt="" draggable={false} />);
  }
  return <div className="filmstrip">{items}</div>;
}

export function Waveform({ clip, media, width, compact }: { clip: Clip; media: MediaItem; width: number; compact: boolean }) {
  const peaks = useEditor((s) => s.waveforms[media.id]);
  const ref = useRef<HTMLCanvasElement>(null);
  const w = Math.min(Math.ceil(width), 8000);
  useEffect(() => {
    const c = ref.current;
    if (!c || !peaks?.length) return;
    const h = c.height;
    c.width = w;
    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = compact ? "rgba(255,255,255,0.55)" : "rgba(120, 230, 190, 0.9)";
    const pps = 50;
    const vol = Math.min(2, clip.volume);
    for (let x = 0; x < w; x++) {
      const t0 = srcAt(clip, (x / w) * clip.duration);
      const t1 = srcAt(clip, ((x + 1) / w) * clip.duration);
      let p = 0;
      for (let i = Math.floor(t0 * pps); i <= Math.floor(t1 * pps) && i < peaks.length; i++) p = Math.max(p, peaks[i] ?? 0);
      const bh = Math.max(1, Math.min(1, p * vol) * h);
      if (compact) ctx.fillRect(x, h - bh, 1, bh);
      else ctx.fillRect(x, (h - bh) / 2, 1, bh);
    }
  }, [peaks, w, clip.inPoint, clip.duration, clip.speed, clip.ramp, clip.volume, compact]);
  if (!peaks?.length) return null;
  return <canvas ref={ref} className={`waveform ${compact ? "compact" : ""}`} height={compact ? 18 : 40} style={{ width }} />;
}

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { canPlaceOn, dropInsertPoint, mainTrack, useEditor } from "../../store/editor";
import { t as translate, useT, type MessageKey } from "../../i18n";
import { fileUrl } from "../../lib/api";
import { clamp, shortTime } from "../../lib/util";
import { srcAt } from "../../engine/speed";
import { clipEnd, projectDuration, type Clip, type MediaItem, type Project, type Track } from "../../types/project";
import { useContextMenu } from "../ContextMenu";
import { Icon } from "../Icon";
import { Waveform } from "../Timeline";
import { useMobile } from "./state";

/**
 * Touch timeline. The playhead stays in the middle and the tracks scroll under
 * it: scrolling is seeking. Tap selects, hold and drag moves, the selected clip's
 * handles trim, two fingers zoom.
 */
const ROW: Record<Track["kind"], number> = { video: 46, audio: 38, text: 32, effect: 32 };
const MAIN_ROW = 60;
const RULER = 24;
const HOLD_MS = 330;
const EDGE = 44;
const MAX_ZOOM = 400;

interface Drag {
  ids: string[];
  dt: number;
  dy: number;
  dest: string | null;
  insert: { trackId: string; time: number } | null;
}
const NONE: Drag = { ids: [], dt: 0, dy: 0, dest: null, insert: null };
const useDrag = create<Drag>(() => NONE);

/**
 * Snapping against the project as it was when the gesture began.
 */
function snapper(except: Set<string>) {
  const { project, playhead, snapping } = useEditor.getState();
  const at = [0, playhead, ...project.markers.map((m) => m.time)];
  for (const t of project.tracks) for (const c of t.clips) if (!except.has(c.id)) at.push(c.start, clipEnd(c));
  return (time: number, zoom: number, length = 0) => {
    if (!snapping) return time;
    let best = time;
    let gap = 9 / zoom;
    for (const p of at)
      for (const q of length ? [p, p - length] : [p])
        if (Math.abs(time - q) < gap) (gap = Math.abs(time - q)), (best = q);
    return best;
  };
}

/** A finger is moving or trimming a clip: the page must not scroll and the playhead must not follow. */
let busy = false;

export function MobileTimeline() {
  const tr = useT();
  const tracks = useEditor((s) => s.project.tracks);
  const markers = useEditor((s) => s.project.markers);
  const cover = useEditor((s) => s.project.cover ?? null);
  const duration = useEditor((s) => projectDuration(s.project));
  const main = useEditor((s) => mainTrack(s.project)?.id);
  const zoom = useEditor((s) => s.zoom);
  const ref = useRef<HTMLDivElement>(null);
  const [half, setHalf] = useState(180);
  /** Which screenful is showing: pictures and ruler labels are only drawn around it. */
  const [page, setPage] = useState(0);
  /** The last scroll position set from here; any other value came from a finger. */
  const placed = useRef(0);

  const place = () => {
    const el = ref.current;
    if (!el || busy) return;
    const s = useEditor.getState();
    const x = s.playhead * s.zoom;
    if (Math.abs(el.scrollLeft - x) > 0.4) el.scrollLeft = x;
    placed.current = el.scrollLeft;
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const size = () => {
      setHalf(el.clientWidth / 2);
      const d = projectDuration(useEditor.getState().project);
      useEditor.getState().setMinZoom(d > 0 ? Math.min(4, (el.clientWidth * 0.8) / d) : 4);
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(el);
    return () => ro.disconnect();
  }, [duration]);

  useLayoutEffect(place, [zoom, half, duration]);
  useEffect(() => useEditor.subscribe((s, p) => void (s.playhead !== p.playhead && place())), []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      setPage(Math.floor(el.scrollLeft / Math.max(1, el.clientWidth)));
      if (busy || Math.abs(el.scrollLeft - placed.current) < 1.5) return;
      placed.current = el.scrollLeft;
      const s = useEditor.getState();
      if (s.playing) s.setPlaying(false);
      const fps = s.project.settings.fps || 30;
      const t = Math.min(projectDuration(s.project), Math.round((el.scrollLeft / s.zoom) * fps) / fps);
      if (Math.abs(t - s.playhead) > 1e-6) useEditor.setState({ playhead: t });
    };
    // Two fingers zoom around the playhead.
    let d0 = 0;
    let z0 = 0;
    const gap = (e: TouchEvent) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    const start = (e: TouchEvent) => {
      const s = useEditor.getState();
      if (s.playing) s.setPlaying(false);
      if (e.touches.length === 2) {
        d0 = gap(e);
        z0 = s.zoom;
      }
    };
    const move = (e: TouchEvent) => {
      if ((busy || e.touches.length > 1) && e.cancelable) e.preventDefault();
      if (busy || e.touches.length !== 2 || d0 < 1) return;
      const s = useEditor.getState();
      s.setZoom(clamp(z0 * (gap(e) / d0), Math.min(4, s.minZoom), MAX_ZOOM));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
    };
  }, []);

  const shown = tracks.filter((t) => t.clips.length);
  const from = ((page - 1) * half * 2) / zoom;
  const to = ((page + 2) * half * 2) / zoom;
  return (
    <div className="mt">
      <div className="mt-scroll" ref={ref} onClick={(e) => !(e.target as HTMLElement).closest(".mt-clip, button") && useEditor.getState().select([])}>
        <div className="mt-content" style={{ width: duration * zoom + half * 2 }}>
          <Ruler half={half} zoom={zoom} from={Math.max(0, from - half / zoom)} to={Math.min(duration + half / zoom, to)} />
          {shown.map((t) => (
            <Row key={t.id} track={t} main={t.id === main} zoom={zoom} half={half} from={from} to={to} />
          ))}
          {markers.map((m) => (
            <i key={m.id} className="mt-marker" style={{ left: half + m.time * zoom, background: m.color }} />
          ))}
          {cover !== null && (
            <button type="button" className="mt-cover" style={{ left: half + cover * zoom }} aria-label={tr("btn.cover")} onClick={() => useEditor.getState().setPlayhead(cover)}>
              <Icon name="image" size={11} />
            </button>
          )}
        </div>
      </div>
      <div className="mt-playhead" aria-hidden="true" />
    </div>
  );
}

const STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];

const Ruler = memo(function Ruler({ half, zoom, from, to }: { half: number; zoom: number; from: number; to: number }) {
  const step = STEPS.find((s) => s * zoom >= 64) ?? 7200;
  const out = [];
  for (let i = Math.floor(from / step); i * step <= to; i++) {
    const t = i * step;
    out.push(
      <span key={i} style={{ left: half + t * zoom }}>
        {step < 1 ? `${t.toFixed(step < 0.5 ? 2 : 1)}s` : shortTime(t)}
      </span>,
    );
  }
  return (
    <div className="mt-ruler" style={{ height: RULER }}>
      {out}
    </div>
  );
});

function Row({ track, main, zoom, half, from, to }: { track: Track; main: boolean; zoom: number; half: number; from: number; to: number }) {
  const tr = useT();
  const h = main ? MAIN_ROW : ROW[track.kind];
  const dest = useDrag((s) => s.ids.length > 0 && s.dest === track.id);
  const insert = useDrag((s) => (s.insert?.trackId === track.id ? s.insert.time : null));
  const off = track.muted || track.hidden || track.locked;
  const icon = track.locked ? "lock" : track.hidden ? "eyeOff" : track.muted ? "mute" : track.kind === "audio" ? "music" : track.kind === "text" ? "text" : track.kind === "effect" ? "sparkle" : main ? "video" : "image";

  const menu = () => {
    const st = useEditor.getState();
    useContextMenu.getState().show(0, 0, [
      ...(track.kind === "video" || track.kind === "audio"
        ? [{ label: tr(track.muted ? "track.unmute" : "track.mute"), icon: track.muted ? "volume" : "mute", onSelect: () => st.updateTrack(track.id, { muted: !track.muted }) }]
        : []),
      ...(track.kind !== "audio" ? [{ label: tr(track.hidden ? "track.show" : "track.hide"), icon: track.hidden ? "eye" : "eyeOff", onSelect: () => st.updateTrack(track.id, { hidden: !track.hidden }) }] : []),
      { label: tr(track.locked ? "track.unlock" : "track.lock"), icon: track.locked ? "unlock" : "lock", onSelect: () => st.updateTrack(track.id, { locked: !track.locked }) },
      { label: tr("m.selectTrack"), icon: "check", onSelect: () => st.select(track.clips.map((c) => c.id)) },
      "sep",
      { label: tr("track.delete"), icon: "trash", danger: true, onSelect: () => st.deleteTrack(track.id) },
    ]);
  };

  const cuts = useMemo(() => {
    if (track.kind === "audio" || track.kind === "effect") return [];
    const s = [...track.clips].sort((a, b) => a.start - b.start);
    return s.filter((c, i) => i > 0 && Math.abs(clipEnd(s[i - 1]) - c.start) < 1e-3);
  }, [track]);

  return (
    <div className={`mt-row ${track.kind} ${main ? "main" : ""} ${dest ? "dest" : ""} ${track.hidden ? "off" : ""}`} data-track-id={track.id} style={{ height: h }}>
      <button type="button" className={`mt-head ${off ? "set" : ""}`} onClick={menu} aria-label={track.name}>
        <Icon name={icon} size={14} />
      </button>
      <div className="mt-lane" style={{ left: half }}>
        {track.clips.map((c) => (
          <ClipView key={c.id} clip={c} track={track} main={main} zoom={zoom} height={h - 4} from={clipEnd(c) > from && c.start < to ? from : null} to={clipEnd(c) > from && c.start < to ? to : null} />
        ))}
        {insert !== null && <i className="mt-insert" style={{ left: insert * zoom }} />}
        {zoom > 12 &&
          cuts.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`mt-cut ${c.transitionIn ? "has" : ""}`}
              style={{ left: c.start * zoom }}
              disabled={track.locked}
              aria-label={`${tr("junction.title")}${c.transitionIn ? `: ${tr(`transition.${c.transitionIn.type}` as MessageKey)}` : ""}`}
              onClick={() => {
                useEditor.getState().select([c.id]);
                useMobile.getState().open({ kind: "edit", parts: ["transition"], title: "tab.transitions" });
              }}
            >
              <span>
                <Icon name={c.transitionIn ? "transition" : "plus"} size={12} />
              </span>
            </button>
          ))}
      </div>
    </div>
  );
}

const ClipView = memo(function ClipView({ clip, track, main, zoom, height, from, to }: { clip: Clip; track: Track; main: boolean; zoom: number; height: number; from: number | null; to: number | null }) {
  const tr = useT();
  const selected = useEditor((s) => s.selected.includes(clip.id));
  const single = useEditor((s) => s.selected.length === 1);
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip.mediaId));
  const dt = useDrag((s) => (s.ids.includes(clip.id) ? s.dt : null));
  const dy = useDrag((s) => (s.ids.includes(clip.id) ? s.dy : 0));
  const el = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  const width = Math.max(6, clip.duration * zoom);

  const tap = () => {
    if (held.current) return void (held.current = false);
    const s = useEditor.getState();
    if (useMobile.getState().multi) s.select(s.selected.includes(clip.id) ? s.selected.filter((x) => x !== clip.id) : [...s.selected, clip.id]);
    else s.select([clip.id]);
  };

  /** Hold, then drag: the clip (or the selection it is part of) moves. */
  const down = (e: React.PointerEvent) => {
    held.current = false;
    if (e.button !== 0 || track.locked) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const cancel = () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", far);
      window.removeEventListener("pointerup", cancel);
      window.removeEventListener("pointercancel", cancel);
    };
    const far = (ev: PointerEvent) => void (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8 && cancel());
    const timer = window.setTimeout(() => {
      cancel();
      if (busy) return;
      held.current = true;
      navigator.vibrate?.(12);
      const s = useEditor.getState();
      s.setPlaying(false);
      if (!s.selected.includes(clip.id)) s.select([clip.id]);
      if (el.current) moveClips(el.current, clip, track, sx, sy);
    }, HOLD_MS);
    window.addEventListener("pointermove", far);
    window.addEventListener("pointerup", cancel);
    window.addEventListener("pointercancel", cancel);
  };

  const label =
    clip.kind === "text"
      ? clip.text?.content || "T"
      : clip.kind === "effect"
        ? clip.name || (clip.effect ? tr(`effect.${clip.effect.type}` as MessageKey) : tr("track.effect"))
        : track.kind === "audio" || clip.kind === "color"
          ? clip.name || media?.name || ""
          : "";
  const trim = selected && single && !track.locked;

  return (
    <div
      ref={el}
      data-clip-id={clip.id}
      className={`mt-clip ${clip.kind} ${track.kind === "audio" ? "sound" : ""} ${selected ? "selected" : ""} ${dt !== null ? "dragging" : ""}`}
      style={{
        left: clip.start * zoom,
        width,
        height,
        background: clip.kind === "color" ? (clip.color ?? undefined) : undefined,
        transform: dt !== null ? `translate(${dt * zoom}px, ${dy}px)` : undefined,
      }}
      onPointerDown={down}
      onClick={tap}
    >
      <div className="mt-body">
        {from !== null && to !== null && clip.kind === "media" && track.kind !== "audio" && media && <Strip clip={clip} media={media} height={height} zoom={zoom} from={from} to={to} />}
        {clip.kind === "media" && track.kind === "audio" && media?.hasAudio && <Waveform clip={clip} media={media} width={width} compact={false} />}
        {clip.label && <i className="mt-tag" style={{ background: clip.label }} />}
        {label && <span className="mt-label">{label}</span>}
        <span className="mt-flags">
          {clip.speed !== 1 || clip.ramp ? <em>{clip.speed.toFixed(1)}×</em> : null}
          {clip.effect && clip.kind !== "effect" && <Icon name="sparkle" size={11} />}
          {clip.kind === "media" && media?.kind === "video" && track.kind === "video" && media.hasAudio && clip.volume <= 0 && <Icon name="mute" size={11} />}
          {selected && <em>{clip.duration.toFixed(1)}s</em>}
        </span>
        {clip.posKeys?.filter((k) => k.t >= 0 && k.t <= clip.duration).map((k, i) => <i key={i} className="mt-key" style={{ left: k.t * zoom }} />)}
      </div>
      {trim && (
        <>
          <b className="mt-trim left" onPointerDown={(e) => el.current && trimClip(e, el.current, clip, track, main, "left")} />
          <b className="mt-trim right" onPointerDown={(e) => el.current && trimClip(e, el.current, clip, track, main, "right")} />
        </>
      )}
    </div>
  );
});

/** Pictures along a clip, only those near the screen. */
function Strip({ clip, media, height, zoom, from, to }: { clip: Clip; media: MediaItem; height: number; zoom: number; from: number; to: number }) {
  const thumbs = useEditor((s) => s.thumbs[media.id]);
  if (!thumbs?.length) return null;
  const w = clamp(height * (media.width && media.height ? media.width / media.height : 16 / 9), 24, 110);
  const first = Math.max(0, Math.floor(((from - clip.start) * zoom) / w));
  const last = Math.min(Math.ceil((clip.duration * zoom) / w), Math.ceil(((to - clip.start) * zoom) / w));
  const out = [];
  for (let i = first; i < last; i++) {
    let k = 0;
    if (media.kind === "video" && media.duration > 0) {
      let src = srcAt(clip, (i * w + w / 2) / zoom);
      if (clip.loop) src %= media.duration;
      k = clamp(Math.floor((src / media.duration) * thumbs.length), 0, thumbs.length - 1);
    }
    out.push(<img key={i} src={fileUrl(thumbs[k])} style={{ left: i * w, width: w + 0.5, height }} alt="" draggable={false} />);
  }
  return <div className="mt-strip">{out}</div>;
}

/** Scrolls while the finger rests near the left / right end. Returns the stop function. */
function edgeScroll(scroller: HTMLElement, x: () => number, step: () => void) {
  let raf = 0;
  const tick = () => {
    const r = scroller.getBoundingClientRect();
    const p = x();
    const v = p < r.left + EDGE ? p - r.left - EDGE : p > r.right - EDGE ? p - r.right + EDGE : 0;
    if (v) {
      const was = scroller.scrollLeft;
      scroller.scrollLeft += clamp(v / 4, -11, 11);
      if (scroller.scrollLeft !== was) step();
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(raf);
}

/** Follows the finger until it lifts; `end(true)` means the gesture was taken over by the system. */
function followFinger(move: (e: PointerEvent) => void, end: (lost: boolean) => void) {
  busy = true;
  const up = (e: Event) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    end(e.type === "pointercancel");
    busy = false;
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

function moveClips(el: HTMLElement, clip: Clip, track: Track, sx: number, sy: number) {
  const scroller = el.closest<HTMLElement>(".mt-scroll")!;
  const rows = [...scroller.querySelectorAll<HTMLElement>("[data-track-id]")];
  const own = el.closest<HTMLElement>("[data-track-id]")!;
  const s0 = useEditor.getState();
  const group = s0.project.tracks.filter((t) => !t.locked).flatMap((t) => t.clips.filter((c) => s0.selected.includes(c.id)).map((c) => ({ c, t })));
  const ids = new Set(group.map((g) => g.c.id));
  const one = new Set(group.map((g) => g.t.id)).size === 1;
  const min = Math.min(...group.map((g) => g.c.start));
  const end = Math.max(...group.map((g) => clipEnd(g.c)));
  const scroll0 = scroller.scrollLeft;
  const lane0 = own.querySelector(".mt-lane")!.getBoundingClientRect().left;
  const snap = snapper(ids);
  let x = sx;
  let y = sy;
  let plan = { dt: 0, dest: null as string | null, at: clip.start };
  const apply = () => {
    const s = useEditor.getState();
    const scrolled = scroller.scrollLeft - scroll0;
    const start = snap(Math.max(0, clip.start + (x - sx + scrolled) / s.zoom), s.zoom, clip.duration);
    const dt = Math.max(start - clip.start, -min);
    const at = Math.max(0, (x - lane0 + scrolled) / s.zoom);
    let dest: string | null = null;
    let dy = 0;
    if (one) {
      dest = track.id;
      const over = rows.find((r) => y >= r.getBoundingClientRect().top && y < r.getBoundingClientRect().bottom);
      const t = s.project.tracks.find((q) => q.id === over?.dataset.trackId);
      const media = (c: Clip) => s.project.media.find((m) => m.id === c.mediaId);
      if (over && t && !t.locked && !(t.kind === "audio" && track.kind !== "audio") && group.every((g) => canPlaceOn(t, g.c, media(g.c)))) {
        dest = t.id;
        dy = over.getBoundingClientRect().top - own.getBoundingClientRect().top;
      }
    }
    plan = { dt, dest, at };
    const t = s.project.tracks.find((q) => q.id === (dest ?? track.id));
    const ins = t ? dropInsertPoint(t, ids, min + dt, end + dt, at) : null;
    useDrag.setState({ ids: [...ids], dt, dy, dest, insert: ins !== null && t ? { trackId: t.id, time: ins } : null });
  };
  apply();
  const stop = edgeScroll(scroller, () => x, apply);
  followFinger(
    (e) => {
      x = e.clientX;
      y = e.clientY;
      apply();
    },
    (lost) => {
      stop();
      useDrag.setState(NONE);
      const s = useEditor.getState();
      if (!lost && (Math.abs(plan.dt) > 1e-6 || (plan.dest && plan.dest !== track.id))) s.moveClips([...ids], plan.dt, plan.dest, plan.at, s.autoRipple ? mainTrack(s.project)?.id : undefined);
      // The playhead is where the timeline was left.
      settle(scroller);
    },
  );
}

/** After a gesture: the time in the middle of the screen becomes the playhead. */
function settle(scroller: HTMLElement, to?: number) {
  queueMicrotask(() => {
    const s = useEditor.getState();
    const t = clamp(to ?? scroller.scrollLeft / s.zoom, 0, projectDuration(s.project));
    useEditor.setState({ playhead: t });
    scroller.scrollLeft = t * s.zoom;
  });
}

/**
 * Trims with a finger. Both ends always follow it: a neighbour never blocks a clip
 * (the two halves of a split touch), only the end of the footage does.
 */
function trimClip(e: React.PointerEvent, el: HTMLElement, clip: Clip, track: Track, main: boolean, side: "left" | "right") {
  e.stopPropagation();
  e.preventDefault();
  if (busy) return;
  const st = useEditor.getState();
  st.setPlaying(false);
  const scroller = el.closest<HTMLElement>(".mt-scroll")!;
  const content = scroller.querySelector<HTMLElement>(".mt-content")!;
  const base: Project = st.project;
  const key = `trim-${side}-${clip.id}-${Date.now()}`;
  // On the main track everything behind follows the cut; other layers are trimmed in place
  // and push the clips behind them only when they need the room.
  const ripple = main && st.autoRipple;
  const left = side === "left";
  const scroll0 = scroller.scrollLeft;
  const frame = 1 / (base.settings.fps || 30);
  const edge = left ? clip.start : clipEnd(clip);
  const media = base.media.find((m) => m.id === clip.mediaId);
  const limited = clip.kind === "media" && !!media && media.kind !== "image" && !clip.loop;
  const snap = trimSnapper(base, clip, track, ripple, left);
  // A shorter project must not make the timeline scroll back under the finger.
  content.style.minWidth = `${content.offsetWidth}px`;
  const sx = e.clientX;
  let x = sx;
  /** Pixels added while the finger rests at the side of the screen (left edge only; the right one scrolls). */
  let extra = 0;
  let moved = false;
  let told = false;
  const now = () => useEditor.getState().project.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id);
  /** Returns false when the clip cannot follow the finger any further. */
  const apply = () => {
    const s = useEditor.getState();
    const raw = (x - sx + (left ? extra : scroller.scrollLeft - scroll0)) / s.zoom;
    const delta = snap(edge + raw, s.zoom) - edge;
    s.rippleTrim(base, clip.id, side, delta, key, !ripple);
    const c = now();
    if (!c) return false;
    const grown = c.duration - clip.duration;
    // What the start could not move in time, the picture slides: the handle keeps under the finger.
    if (left) content.style.transform = `translateX(${-(grown + c.start - clip.start) * s.zoom - extra}px)`;
    // The preview shows the frame at the edge being trimmed.
    useEditor.setState({ playhead: left ? c.start : Math.max(c.start, clipEnd(c) - frame) });
    const short = Math.abs((left ? -delta : delta) - grown) * s.zoom;
    if (limited && !told && (left ? delta < 0 : delta > 0) && short > 14) {
      told = true;
      navigator.vibrate?.(12);
      s.toast("info", translate(left ? "m.footageStart" : "m.footageEnd"));
    }
    return short < 1;
  };
  let raf = 0;
  /** Where the finger was when the clip could not grow any further: no use trying again from there. */
  let stuck: number | null = null;
  const hold = () => {
    const r = scroller.getBoundingClientRect();
    const v = x < r.left + EDGE ? x - r.left - EDGE : x > r.right - EDGE ? x - r.right + EDGE : 0;
    if (v && moved && x !== stuck) {
      const was = extra;
      extra += clamp(v / 4, -11, 11);
      if (!apply()) {
        extra = was;
        stuck = x;
        apply();
      }
    }
    raf = requestAnimationFrame(hold);
  };
  if (left) raf = requestAnimationFrame(hold);
  const stop = left ? () => cancelAnimationFrame(raf) : edgeScroll(scroller, () => x, () => moved && apply());
  followFinger(
    (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      if (!moved && Math.abs(ev.clientX - sx) < 3) return;
      moved = true;
      x = ev.clientX;
      apply();
    },
    () => {
      stop();
      content.style.transform = "";
      content.style.minWidth = "";
      const c = now();
      if (!moved || !c) return;
      // One drag is one undo step, however long the finger rested; none when nothing changed.
      if (Math.abs(c.duration - clip.duration) < 1e-6 && Math.abs(c.start - clip.start) < 1e-6) useEditor.setState({ project: base, past: st.past, future: st.future, dirty: st.dirty });
      else useEditor.setState((s) => ({ past: [...st.past, base].slice(-Math.max(st.past.length, s.past.length)) }));
      settle(scroller, left ? c.start : Math.max(c.start, clipEnd(c) - frame));
    },
  );
}

/**
 * Snap points for a trimmed edge: only what stays where it is. The edge's own place (after a
 * split also the playhead and the other half) would hold it back at the start of the drag.
 */
function trimSnapper(p: Project, clip: Clip, track: Track, ripple: boolean, left: boolean) {
  const { playhead, snapping } = useEditor.getState();
  const edge = left ? clip.start : clipEnd(clip);
  const end = clipEnd(clip);
  // After a trim the playhead rests on the last frame, just before the edge: that is the edge too.
  const at = p.markers.map((m) => m.time);
  if (Math.abs(playhead - edge) > 2 / (p.settings.fps || 30)) at.push(playhead);
  for (const t of p.tracks)
    for (const c of t.clips) {
      if (c.id === clip.id) continue;
      // These move along with the edge.
      if (c.start >= end - 1e-3 && (ripple ? !t.locked : t.id === track.id && !left && c.start < end + 1e-3)) continue;
      at.push(c.start, clipEnd(c));
    }
  // On the main track the start stays in place, so nothing before it can be reached.
  const before = track.clips.filter((c) => c.id !== clip.id && c.start < clip.start - 1e-6).reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const floor = !left ? -Infinity : ripple ? edge : before;
  const points = at.filter((t) => Math.abs(t - edge) > 1e-3 && t >= floor - 1e-6);
  return (time: number, zoom: number) => {
    if (!snapping) return time;
    let best = time;
    let gap = 9 / zoom;
    for (const t of points) if (Math.abs(time - t) < gap) (gap = Math.abs(time - t)), (best = t);
    return best;
  };
}

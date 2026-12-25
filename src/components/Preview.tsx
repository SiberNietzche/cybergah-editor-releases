import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEditor, selectedClip } from "../store/editor";
import { PreviewEngine } from "../engine/player";
import { useT } from "../i18n";
import { IconButton } from "./ui";
import { timecode } from "../lib/util";
import { clipSize, maxScale, setClipBox, stretchX, stretchY } from "../lib/clipsize";
import { clipKeyed, maskActive, projectDuration, setClipKeyed, setClipPos, } from "../types/project";
import { toHex, useEyedrop } from "../lib/eyedrop";

/** `bare`: only the picture (the phone layout has its own controls). */
export function Preview({ bare = false }: { bare?: boolean } = {}) {
  const tr = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const settings = useEditor((s) => s.project.settings);
  const playing = useEditor((s) => s.playing);
  const playhead = useEditor((s) => s.playhead);
  const duration = useEditor((s) => projectDuration(s.project));
  const [box, setBox] = useState({ w: 640, h: 360, roomX: 0, roomY: 0 });
  // Full screen: the stage fills the screen (a sharper canvas) and gets its own controls.
  const [fs, setFs] = useState(false);
  useEffect(() => {
    const on = () => setFs(!!stageRef.current && document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);

  useEffect(() => {
    const engine = new PreviewEngine();
    engineRef.current = engine;
    if (import.meta.env.DEV) (window as unknown as { __kurguEngine: PreviewEngine }).__kurguEngine = engine;
    if (canvasRef.current) engine.attach(canvasRef.current);
    return () => engine.detach();
  }, []);

  // Fit the stage to the available area while keeping the project aspect ratio.
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const fit = () => {
      const r = fs ? { width: window.innerWidth + 24, height: window.innerHeight + 24 } : el.getBoundingClientRect();
      const aspect = settings.width / settings.height;
      const pad = bare ? 0 : 24;
      let w = r.width - pad;
      let h = w / aspect;
      if (h > r.height - pad) {
        h = r.height - pad;
        w = h * aspect;
      }
      // Free space around the picture: handles may sit there.
      setBox({ w: Math.max(80, Math.floor(w)), h: Math.max(45, Math.floor(h)), roomX: Math.max(0, (r.width - w) / 2), roomY: Math.max(0, (r.height - h) / 2) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener("resize", fit);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [settings.width, settings.height, fs, bare]);

  // Canvas backing store: display size × DPR, capped at project resolution.
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    // Phones have 3 pixels per point; two are plenty and keep playback smooth.
    const dpr = Math.min(bare ? 2 : 8, window.devicePixelRatio || 1);
    const w = Math.min(settings.width, Math.round(box.w * dpr));
    c.width = w;
    c.height = Math.round((w * settings.height) / settings.width);
    engineRef.current?.invalidate();
  }, [box, settings.width, settings.height, bare]);

  const touch = useStageTouch(stageRef, box.w / settings.width, bare);
  const { setPlaying, setPlayhead } = useEditor.getState();
  const fps = settings.fps || 30;

  return (
    <section className="preview">
      <div className="preview-stage-wrap" ref={wrapRef}>
        <div className="preview-stage" ref={stageRef} style={{ width: box.w, height: box.h }} {...touch}>
          <canvas ref={canvasRef} style={{ width: box.w, height: box.h }} />
          <TransformOverlay scale={box.w / settings.width} roomX={fs ? 0 : box.roomX} roomY={fs ? 0 : box.roomY} />
          <EyedropOverlay />
          {fs && <FullscreenControls />}
        </div>
      </div>
      {!bare && <div className="transport">
        <div className="lcd" aria-live="off">
          <span className="now">{timecode(playhead, fps)}</span>
          <span className="dur">{timecode(duration, fps)}</span>
        </div>
        <div className="transport-buttons">
          <IconButton icon="prev" label={tr("btn.start")} title={`${tr("player.start")} (Home)`} onClick={() => setPlayhead(0)} />
          <IconButton icon="stepBack" label={tr("btn.back")} title={`${tr("player.prevFrame")} (←)`} onClick={() => setPlayhead(playhead - 1 / fps)} />
          <div className="play-wrap">
            <button
              type="button"
              className={`play-btn ${playing ? "playing" : ""}`}
              title={`${playing ? tr("player.pause") : tr("player.play")} (Space)`}
              aria-label={playing ? tr("player.pause") : tr("player.play")}
              onClick={() => setPlaying(!playing)}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
                <path d={playing ? "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" : "M8 5v14l11-7z"} />
              </svg>
            </button>
            <span className="btn-label">{playing ? tr("btn.pause") : tr("btn.play")}</span>
          </div>
          <IconButton icon="stepFwd" label={tr("btn.forward")} title={`${tr("player.nextFrame")} (→)`} onClick={() => setPlayhead(playhead + 1 / fps)} />
          <IconButton icon="next" label={tr("btn.end")} title={`${tr("player.end")} (End)`} onClick={() => setPlayhead(duration)} />
        </div>
        <div className="transport-right">
          <span className="res">
            {settings.width}×{settings.height}
          </span>
          <span className="res">{fps} fps</span>
          <IconButton
            icon="fullscreen"
            label={tr("btn.fullscreen")}
            title={tr("player.fullscreen")}
            onClick={() => {
              const el = stageRef.current;
              if (document.fullscreenElement) void document.exitFullscreen();
              else void el?.requestFullscreen();
            }}
          />
        </div>
      </div>}
    </section>
  );
}

const SKIP_SECONDS = 5;

/**
 * Player controls over the full-screen preview: seek bar, start / end, 5 s
 * back / forward, frame steps, play / pause, exit. They fade out while
 * playing and the mouse rests; any movement brings them back.
 */
function FullscreenControls() {
  const tr = useT();
  const playing = useEditor((s) => s.playing);
  const playhead = useEditor((s) => s.playhead);
  const duration = useEditor((s) => projectDuration(s.project));
  const fps = useEditor((s) => s.project.settings.fps) || 30;
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    let timer = 0;
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 2500);
    };
    wake();
    window.addEventListener("pointermove", wake);
    window.addEventListener("keydown", wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("keydown", wake);
    };
  }, []);
  const s = () => useEditor.getState();
  const seek = (t: number) => s().setPlayhead(Math.min(duration, Math.max(0, t)));
  const step = (frames: number) => {
    s().setPlaying(false);
    seek(s().playhead + frames / fps);
  };
  const btn = (label: string, path: string, onClick: () => void, big = false) => (
    <button type="button" className={`fs-btn${big ? " big" : ""}`} title={label} aria-label={label} onClick={onClick}>
      <svg width={big ? 26 : 20} height={big ? 26 : 20} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d={path} />
      </svg>
    </button>
  );
  return (
    <div className={`fs-controls${idle && playing ? " idle" : ""}`} onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <div className="fs-seek">
        <span className="fs-time">{timecode(playhead, fps)}</span>
        <input
          type="range"
          min={0}
          max={Math.max(0.01, duration)}
          step={1 / fps}
          value={Math.min(playhead, duration)}
          aria-label={tr("player.seek")}
          onChange={(e) => seek(Number(e.target.value))}
          style={{ ["--p" as string]: `${duration > 0 ? (Math.min(playhead, duration) / duration) * 100 : 0}%` }}
        />
        <span className="fs-time">{timecode(duration, fps)}</span>
      </div>
      <div className="fs-buttons">
        {btn(`${tr("player.start")} (Home)`, "M6 5h2v14H6zM20 5v14L9 12z", () => seek(0))}
        {btn(tr("player.back5"), "M11 6v12L3 12zM21 6v12l-8-6z", () => seek(s().playhead - SKIP_SECONDS))}
        {btn(`${tr("player.prevFrame")} (←)`, "M7 5h2v14H7zM19 5v14L10 12z", () => step(-1))}
        {btn(
          `${playing ? tr("player.pause") : tr("player.play")} (Space)`,
          playing ? "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" : "M8 5v14l11-7z",
          () => s().setPlaying(!s().playing),
          true,
        )}
        {btn(`${tr("player.nextFrame")} (→)`, "M15 5h2v14h-2zM5 5v14l9-7z", () => step(1))}
        {btn(tr("player.fwd5"), "M13 6v12l8-6zM3 6v12l8-6z", () => seek(s().playhead + SKIP_SECONDS))}
        {btn(`${tr("player.end")} (End)`, "M16 5h2v14h-2zM4 5v14l11-7z", () => seek(duration))}
        <span className="fs-gap" />
        {btn(`${tr("player.exitFullscreen")} (Esc)`, "M9 4v5H4v2h7V4zM15 4v7h7V9h-5V4zM4 13v2h5v5h2v-7zM13 13v7h2v-5h5v-2z", () => void document.exitFullscreen())}
      </div>
    </div>
  );
}

/** The topmost visible clip at project point (x, y) of the frame at the playhead. */
function clipAt(x: number, y: number): string | null {
  const { project, playhead } = useEditor.getState();
  for (const tr of project.tracks) {
    if (tr.hidden || tr.locked || tr.kind === "audio" || tr.kind === "effect") continue;
    for (const c of tr.clips) {
      if (playhead < c.start || playhead >= c.start + c.duration) continue;
      const k = clipKeyed(c, playhead - c.start);
      const s = clipSize(c, project.media.find((m) => m.id === c.mediaId), project.settings);
      const dx = x - project.settings.width / 2 - k.x;
      const dy = y - project.settings.height / 2 - k.y;
      const a = (-k.r * Math.PI) / 180;
      const px = Math.abs(dx * Math.cos(a) - dy * Math.sin(a));
      const py = Math.abs(dx * Math.sin(a) + dy * Math.cos(a));
      // At least a finger wide.
      if (px <= Math.max((s.w * k.s * stretchX(c.transform)) / 2, 40) && py <= Math.max((s.h * k.s * stretchY(c.transform)) / 2, 40)) return c.id;
    }
  }
  return null;
}

/**
 * Touch on the phone's preview: a tap selects what is under the finger, two
 * fingers resize and turn the selected clip.
 */
function useStageTouch(stage: React.RefObject<HTMLDivElement | null>, scale: number, on: boolean) {
  const g = useRef<{ x: number; y: number; at: number; moved: boolean; pinch: null | { d: number; a: number; s: number; r: number; max: number; id: string; key: string } } | null>(null);
  if (!on) return {};
  const two = (e: React.TouchEvent) => {
    const [a, b] = [e.touches[0], e.touches[1]];
    return { d: Math.max(8, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)), a: (Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) * 180) / Math.PI };
  };
  return {
    onTouchStart: (e: React.TouchEvent) => {
      const st = useEditor.getState();
      if (e.touches.length === 1) {
        g.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, at: Date.now(), moved: false, pinch: null };
      } else if (e.touches.length === 2 && g.current) {
        const clip = selectedClip(st);
        g.current.moved = true;
        if (!clip || clip.kind === "effect" || useEyedrop.getState().active) return;
        const k = clipKeyed(clip, st.playhead - clip.start);
        pinching = true;
        g.current.pinch = { ...two(e), s: k.s, r: k.r, max: maxScale(clip), id: clip.id, key: `pinch-${clip.id}-${Date.now()}` };
      }
    },
    onTouchMove: (e: React.TouchEvent) => {
      const c = g.current;
      if (!c) return;
      if (Math.hypot(e.touches[0].clientX - c.x, e.touches[0].clientY - c.y) > 8) c.moved = true;
      const p = c.pinch;
      if (!p || e.touches.length < 2) return;
      const now = two(e);
      let s = Math.min(p.max, Math.max(0.02, p.s * (now.d / p.d)));
      if (Math.abs(s - 1) < 0.03) s = 1;
      // Turning needs a clear twist, and rests on quarter turns.
      let turn = ((now.a - p.a + 540) % 360) - 180;
      turn = Math.abs(turn) < 8 ? 0 : turn - Math.sign(turn) * 8;
      let r = p.r + turn;
      if (Math.abs(r - Math.round(r / 90) * 90) < 4) r = Math.round(r / 90) * 90;
      useEditor.getState().updateClip(p.id, (x) => setClipKeyed(x, useEditor.getState().playhead - x.start, { s: Math.round(s * 1000) / 1000, r: Math.round(r) }), p.key);
    },
    onTouchEnd: (e: React.TouchEvent) => {
      const c = g.current;
      if (e.touches.length) return;
      pinching = false;
      g.current = null;
      if (!c || c.moved || Date.now() - c.at > 400 || useEyedrop.getState().active) return;
      const r = stage.current?.getBoundingClientRect();
      if (!r) return;
      const id = clipAt((c.x - r.left) / scale, (c.y - r.top) / scale);
      useEditor.getState().select(id ? [id] : []);
    },
  };
}

/** Two fingers are resizing: the one-finger move must not run at the same time. */
let pinching = false;

/** Drag the selected visual clip directly in the preview to move it. */
function TransformOverlay({ scale, roomX, roomY }: { scale: number; roomX: number; roomY: number }) {
  const clip = useEditor(selectedClip);
  const playhead = useEditor((s) => s.playhead);
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip?.mediaId));
  const settings = useEditor((s) => s.project.settings);
  if (!clip || playhead < clip.start || playhead >= clip.start + clip.duration) return null;
  if (clip.kind === "media" && media?.kind === "audio") return null;

  const base = clipSize(clip, media, settings);
  // With keyframes the box follows the animated position, size and angle.
  const local = playhead - clip.start;
  const pos = clipKeyed(clip, local);
  const w = base.w * pos.s * stretchX(clip.transform) * scale;
  const h = base.h * pos.s * stretchY(clip.transform) * scale;
  const cx = (settings.width / 2 + pos.x) * scale;
  const cy = (settings.height / 2 + pos.y) * scale;

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    if (clip.kind === "effect") return; // covers the whole picture
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* not capturable */
    }
    let lx = e.clientX;
    let ly = e.clientY;
    // Unrounded position: fine (Shift) steps add up instead of rounding away.
    let fx = pos.x;
    let fy = pos.y;
    const key = `move-${clip.id}-${Date.now()}`;
    // A finger is never quite still: a tap must not shift the clip.
    let slack = e.pointerType === "touch" ? 6 : 0;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId || pinching) return;
      if (slack) {
        if (Math.hypot(ev.clientX - lx, ev.clientY - ly) < slack) return;
        slack = 0;
        lx = ev.clientX;
        ly = ev.clientY;
      }
      // Shift: a quarter of the pointer movement, for fine placement.
      const k = ev.shiftKey ? 0.25 : 1;
      fx += ((ev.clientX - lx) * k) / scale;
      fy += ((ev.clientY - ly) * k) / scale;
      lx = ev.clientX;
      ly = ev.clientY;
      let nx = fx;
      let ny = fy;
      // Snap to the centre lines within 6 screen px; Alt or Shift turns it off.
      if (!ev.altKey && !ev.shiftKey) {
        if (Math.abs(nx) < 6 / scale) nx = 0;
        if (Math.abs(ny) < 6 / scale) ny = 0;
      }
      useEditor.getState().updateClip(clip.id, (c) => setClipPos(c, local, Math.round(nx), Math.round(ny)), key);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  /** Corner handles: scale uniformly around the clip centre by pointer distance. */
  const onHandleDown = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const stage = (e.currentTarget as HTMLElement).closest(".preview-stage")?.getBoundingClientRect();
    if (!stage) return;
    const ccx = stage.left + cx;
    const ccy = stage.top + cy;
    const d0 = Math.max(4, Math.hypot(e.clientX - ccx, e.clientY - ccy));
    const s0 = pos.s;
    const top = maxScale(clip);
    const key = `scale-${clip.id}-${Date.now()}`;
    let lastD = d0;
    let fs = s0;
    const move = (ev: PointerEvent) => {
      const d = Math.hypot(ev.clientX - ccx, ev.clientY - ccy);
      // Shift: a quarter of the change, for fine sizing.
      const k = ev.shiftKey ? 0.25 : 1;
      fs = Math.min(top, Math.max(0.02, fs * (1 + ((d - lastD) / Math.max(4, lastD)) * k)));
      lastD = d;
      let ns = fs;
      // Snap to 100% (not with Alt / Shift).
      if (!ev.altKey && !ev.shiftKey && Math.abs(ns - 1) < 0.015) ns = 1;
      useEditor.getState().updateClip(clip.id, (c) => setClipKeyed(c, local, { s: Math.round(ns * 1000) / 1000 }), key);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointercancel", up);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /**
   * Side handles: only the width (`ax` = ±1) or only the height (`ay` = ±1) changes and the
   * opposite edge stays where it is. With keyframes the layer grows from its centre, so
   * that no position key is written. The edge catches on the frame's edge.
   */
  const onSideDown = (e: React.PointerEvent, ax: number, ay: number) => {
    e.preventDefault();
    e.stopPropagation();
    const keyed = !!clip.posKeys?.length;
    const a = (pos.r * Math.PI) / 180;
    // Outward direction of the handle in the frame.
    const ux = ax * Math.cos(a) - ay * Math.sin(a);
    const uy = ax * Math.sin(a) + ay * Math.cos(a);
    const size0 = (ax ? w : h) / scale;
    const edge = (Math.abs(ux) > 0.999 ? settings.width : settings.height) / 2;
    const straight = Math.abs(ux) > 0.999 || Math.abs(uy) > 0.999;
    const at0 = (Math.abs(ux) > 0.999 ? pos.x * Math.sign(ux) : pos.y * Math.sign(uy)) + size0 / 2;
    const key = `stretch-${clip.id}-${Date.now()}`;
    let lx = e.clientX;
    let ly = e.clientY;
    let d = 0;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId || pinching) return;
      // Shift: a quarter of the pointer movement, for fine sizing.
      d += (((ev.clientX - lx) * ux + (ev.clientY - ly) * uy) * (ev.shiftKey ? 0.25 : 1)) / scale;
      lx = ev.clientX;
      ly = ev.clientY;
      let by = d;
      if (straight && !ev.altKey && !ev.shiftKey && Math.abs(at0 + by - edge) < 8 / scale) by = edge - at0;
      const size = Math.max(8, size0 + by * (keyed ? 2 : 1));
      useEditor.getState().updateClip(
        clip.id,
        (c) => {
          setClipBox(c, base, pos.s, ax ? size : null, ay ? size : null);
          if (keyed) return;
          // What the clip really became (limits, whole pixels) decides how far its centre moves.
          const now = clipSize(c, media, settings);
          const real = pos.s * (ax ? now.w * stretchX(c.transform) : now.h * stretchY(c.transform));
          const half = (real - size0) / 2;
          c.transform.x = Math.round((pos.x + ux * half) * 10) / 10;
          c.transform.y = Math.round((pos.y + uy * half) * 10) / 10;
        },
        key,
      );
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // Handles sit on the box. Of a layer as big as the frame (or bigger) they stay inside the
  // picture, where they can be seen and caught; around a small one they move outward, so
  // that the middle is free for moving it.
  const span = (c: number, size: number, frame: number, room: number): [number, number] => {
    const lo = c - size / 2;
    const hi = c + size / 2;
    const out = size < 44 ? Math.max(8, (44 - size) / 2) : clip.kind === "text" ? 8 : 0;
    // How near a handle's centre may come to the edge of what is visible.
    const near = 9 - room;
    if (Math.abs(pos.r % 180) > 0.01 || hi < 24 || lo > frame - 24) return [-out, size + out];
    const a = Math.max(lo - out, Math.min(near, hi - 24));
    const b = Math.min(hi + out, Math.max(frame - near, lo + 24));
    const flip = Math.abs(Math.round(pos.r / 180)) % 2 === 1;
    return flip ? [hi - b, hi - a] : [a - lo, b - lo];
  };
  const [hx0, hx1] = span(cx, w, settings.width * scale, roomX);
  const [hy0, hy1] = span(cy, h, settings.height * scale, roomY);
  const mx = (hx0 + hx1) / 2;
  const my = (hy0 + hy1) / 2;
  const corners = [["tl", hx0, hy0], ["tr", hx1, hy0], ["bl", hx0, hy1], ["br", hx1, hy1]] as const;
  const sides = [["l", hx0, my, -1, 0], ["r", hx1, my, 1, 0], ["t", mx, hy0, 0, -1], ["b", mx, hy1, 0, 1]] as const;

  return (
    <div
      className="transform-box"
      onPointerDown={onPointerDown}
      style={{
        left: cx - w / 2,
        top: cy - h / 2,
        width: w,
        height: h,
        transform: `rotate(${pos.r}deg)`,
      }}
    >
      {clip.kind !== "effect" && (
        <>
          {sides.map(([id, left, top, ax, ay]) => (
            <span key={id} className={`h side ${id}`} style={{ left, top }} onPointerDown={(e) => onSideDown(e, ax, ay)} />
          ))}
          {corners.map(([id, left, top]) => (
            <span key={id} className={`h ${id}`} style={{ left, top }} onPointerDown={onHandleDown} />
          ))}
        </>
      )}
      {clip.mask && <MaskBox clip={clip} boxW={w} boxH={h} on={maskActive(clip.mask, playhead - clip.start)} />}
    </div>
  );
}

/** Dashed mask region inside the selected clip: drag to move, corner to resize. */
function MaskBox({ clip, boxW, boxH, on }: { clip: ReturnType<typeof selectedClip> & object; boxW: number; boxH: number; on: boolean }) {
  const m = clip.mask!;
  const start = (e: React.PointerEvent, mode: "move" | "size") => {
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX;
    const sy = e.clientY;
    const m0 = { ...m };
    const key = `mask-${clip.id}-${Date.now()}`;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / boxW;
      const dy = (ev.clientY - sy) / boxH;
      useEditor.getState().updateClip(
        clip.id,
        (c) => {
          if (!c.mask) return;
          if (mode === "move") {
            c.mask.x = Math.min(1, Math.max(0, m0.x + dx));
            c.mask.y = Math.min(1, Math.max(0, m0.y + dy));
          } else {
            c.mask.w = Math.min(1, Math.max(0.02, m0.w + dx * 2));
            c.mask.h = Math.min(1, Math.max(0.02, m0.h + dy * 2));
          }
        },
        key,
      );
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      className={`mask-box ${m.shape}${on ? "" : " off"}`}
      style={{ left: `${(m.x - m.w / 2) * 100}%`, top: `${(m.y - m.h / 2) * 100}%`, width: `${m.w * 100}%`, height: `${m.h * 100}%` }}
      onPointerDown={(e) => start(e, "move")}
    >
      <span className="mask-size" onPointerDown={(e) => start(e, "size")} />
    </div>
  );
}

/**
 * The in-app eyedropper: while active, the stage shows a loupe and a click
 * picks the colour under it from the current frame (without the `hide` clips).
 */
function EyedropOverlay() {
  const tr = useT();
  const req = useEyedrop((s) => s.active);
  const ref = useRef<HTMLDivElement>(null);
  const [img, setImg] = useState<ImageData | null>(null);
  const [at, setAt] = useState<{ x: number; y: number; hex: string } | null>(null);
  // Sample the paused frame once, at up to 1280 px wide.
  useEffect(() => {
    setImg(null);
    setAt(null);
    if (!req) return;
    const st = useEditor.getState();
    if (st.playing) st.setPlaying(false);
    const t = window.setTimeout(() => {
      const w = Math.min(1280, st.project.settings.width);
      const snap = PreviewEngine.current?.snapshot(req.hide, w);
      try {
        const g = snap?.getContext("2d", { willReadFrequently: true });
        if (snap && g) setImg(g.getImageData(0, 0, snap.width, snap.height));
      } catch {
        useEditor.getState().toast("error", tr("eyedrop.failed"));
        useEyedrop.getState().cancel();
      }
    }, 60);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        useEyedrop.getState().cancel();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("keydown", key, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req]);
  if (!req) return null;
  const sample = (e: React.PointerEvent) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || !img) return null;
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const px = Math.floor((x / r.width) * img.width);
    const py = Math.floor((y / r.height) * img.height);
    // Average a 3×3 patch: steadier on noisy video.
    let R = 0, G = 0, B = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const qx = px + dx, qy = py + dy;
        if (qx < 0 || qy < 0 || qx >= img.width || qy >= img.height) continue;
        const i = (qy * img.width + qx) * 4;
        R += img.data[i]; G += img.data[i + 1]; B += img.data[i + 2]; n++;
      }
    if (!n) return null;
    return { x, y, hex: toHex(R / n, G / n, B / n) };
  };
  const pick = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.button === 2) return useEyedrop.getState().cancel();
    const s = sample(e);
    if (!s) return;
    useEyedrop.getState().cancel();
    req.onPick(s.hex);
  };
  return (
    <div
      ref={ref}
      className="eyedrop-layer"
      onPointerMove={(e) => setAt(sample(e))}
      onPointerLeave={() => setAt(null)}
      onPointerDown={pick}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="eyedrop-hint">{img ? tr("eyedrop.hint") : tr("eyedrop.loading")}</div>
      {at && (
        <div className="eyedrop-loupe" style={{ left: at.x, top: at.y }}>
          <span className="eyedrop-swatch" style={{ background: at.hex }} />
          <span className="eyedrop-hex">{at.hex.toUpperCase()}</span>
        </div>
      )}
    </div>
  );
}

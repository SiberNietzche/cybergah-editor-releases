import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEditor, selectedClip } from "../store/editor";
import { PreviewEngine } from "../engine/player";
import { useT } from "../i18n";
import { IconButton } from "./ui";
import { timecode } from "../lib/util";
import { clipPos, fitSize, maskActive, projectDuration, setClipPos } from "../types/project";
import { toHex, useEyedrop } from "../lib/eyedrop";

export function Preview() {
  const tr = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const settings = useEditor((s) => s.project.settings);
  const playing = useEditor((s) => s.playing);
  const playhead = useEditor((s) => s.playhead);
  const duration = useEditor((s) => projectDuration(s.project));
  const [box, setBox] = useState({ w: 640, h: 360 });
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
      let w = r.width - 24;
      let h = w / aspect;
      if (h > r.height - 24) {
        h = r.height - 24;
        w = h * aspect;
      }
      setBox({ w: Math.max(80, Math.floor(w)), h: Math.max(45, Math.floor(h)) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener("resize", fit);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [settings.width, settings.height, fs]);

  // Canvas backing store: display size × DPR, capped at project resolution.
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.min(settings.width, Math.round(box.w * dpr));
    c.width = w;
    c.height = Math.round((w * settings.height) / settings.width);
    engineRef.current?.invalidate();
  }, [box, settings.width, settings.height]);

  const { setPlaying, setPlayhead } = useEditor.getState();
  const fps = settings.fps || 30;

  return (
    <section className="preview">
      <div className="preview-stage-wrap" ref={wrapRef}>
        <div className="preview-stage" ref={stageRef} style={{ width: box.w, height: box.h }}>
          <canvas ref={canvasRef} style={{ width: box.w, height: box.h }} />
          <TransformOverlay scale={box.w / settings.width} />
          <EyedropOverlay />
          {fs && <FullscreenControls />}
        </div>
      </div>
      <div className="transport">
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
      </div>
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

/** Drag the selected visual clip directly in the preview to move it. */
function TransformOverlay({ scale }: { scale: number }) {
  const clip = useEditor(selectedClip);
  const playhead = useEditor((s) => s.playhead);
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip?.mediaId));
  const settings = useEditor((s) => s.project.settings);
  if (!clip || playhead < clip.start || playhead >= clip.start + clip.duration) return null;
  if (clip.kind === "media" && media?.kind === "audio") return null;

  let w = settings.width;
  let h = settings.height;
  if (clip.kind === "media" && media) {
    const cr = clip.crop;
    const mw = (media.width || settings.width) * (cr ? Math.max(0.05, 1 - cr.l - cr.r) : 1);
    const mh = (media.height || settings.height) * (cr ? Math.max(0.05, 1 - cr.t - cr.b) : 1);
    const fitted = fitSize(clip.fit, mw, mh, settings.width, settings.height);
    w = fitted.w;
    h = fitted.h;
  } else if (clip.kind === "text" && clip.text?.shape && !clip.text.content) {
    w = clip.text.shape.w;
    h = clip.text.shape.h;
  } else if (clip.kind === "text" && clip.text) {
    const lines = clip.text.content.split("\n");
    h = clip.text.fontSize * 1.2 * lines.length + clip.text.fontSize * 0.4;
    w = Math.max(...lines.map((l) => l.length)) * clip.text.fontSize * 0.58 + clip.text.fontSize * 0.6;
  }
  w *= clip.transform.scale * scale;
  h *= clip.transform.scale * scale;
  // With position keyframes the box follows the animated position.
  const local = playhead - clip.start;
  const pos = clipPos(clip, local);
  const cx = (settings.width / 2 + pos.x) * scale;
  const cy = (settings.height / 2 + pos.y) * scale;

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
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
    const move = (ev: PointerEvent) => {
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
    const s0 = clip.transform.scale;
    const key = `scale-${clip.id}-${Date.now()}`;
    let lastD = d0;
    let fs = s0;
    const move = (ev: PointerEvent) => {
      const d = Math.hypot(ev.clientX - ccx, ev.clientY - ccy);
      // Shift: a quarter of the change, for fine sizing.
      const k = ev.shiftKey ? 0.25 : 1;
      fs = Math.min(10, Math.max(0.02, fs * (1 + ((d - lastD) / Math.max(4, lastD)) * k)));
      lastD = d;
      let ns = fs;
      // Snap to 100% (not with Alt / Shift).
      if (!ev.altKey && !ev.shiftKey && Math.abs(ns - 1) < 0.015) ns = 1;
      useEditor.getState().updateClip(clip.id, (c) => {
        c.transform.scale = Math.round(ns * 1000) / 1000;
      }, key);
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

  return (
    <div
      className="transform-box"
      onPointerDown={onPointerDown}
      style={{
        left: cx - w / 2,
        top: cy - h / 2,
        width: w,
        height: h,
        transform: `rotate(${clip.transform.rotation}deg)`,
      }}
    >
      <span className="h tl" onPointerDown={onHandleDown} />
      <span className="h tr" onPointerDown={onHandleDown} />
      <span className="h bl" onPointerDown={onHandleDown} />
      <span className="h br" onPointerDown={onHandleDown} />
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

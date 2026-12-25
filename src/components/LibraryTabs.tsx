import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatedElementsSection } from "./AnimatedElements";
import { hoverEffectPreview, hoverPreview } from "../lib/frames";
import { useEditor, createProject, newTrack, type TemplateItem } from "../store/editor";
import { useI18n, useT, translate, type MessageKey } from "../i18n";
import { Icon } from "./Icon";
import { LivePreview, useReferenceFrames } from "./LivePreview";
import { EMOJI_FONT, TEMPLATE_CATEGORIES, TEMPLATES, buildTemplate, type TemplateCategory, type TemplateDef } from "../templates";
import {
  DEFAULT_FILTERS,
  DEFAULT_TEXT,
  DEFAULT_TRANSFORM,
  EFFECT_TYPES,
  SHAPE_KINDS,
  TRANSITION_TYPES,
  type Shape,
  type ShapeKind,
  type Clip,
  type EffectType,
  type MediaItem,
  type Project,
  type ProjectSettings,
  type TransitionType,
} from "../types/project";
import { DEFAULT_TRANSITION_DURATION } from "../engine/transitions";
import { DEFAULT_EFFECT_INTENSITY, FILTER_PRESETS, LOOK_CATEGORIES, TEXT_SAFE_EFFECTS, filtersEqual, type FilterPreset, type LookCategory } from "../engine/effects";
import type { SourceLookup } from "../engine/render";
import { uid } from "../lib/util";
import { api, fileUrl, isTauri } from "../lib/api";
import { addStickerVideo } from "../lib/actions";

export const DRAG_TRANSITION = "application/x-kurgu-transition";
export const DRAG_TEMPLATE = "application/x-kurgu-template";
export const DRAG_EFFECT = "application/x-kurgu-effect";
export const DRAG_FILTER = "application/x-kurgu-filter";
/** JSON TemplateItem[] (stickers). */
export const DRAG_ITEMS = "application/x-kurgu-items";
/** Absolute path of a bundled animated sticker (WebM). */
export const DRAG_STICKER = "application/x-kurgu-sticker";

let packsCache: Promise<{ id: string; files: string[] }[]> | null = null;
// A failed load (e.g. during Android's startup) is not cached, so the next visit retries.
const loadPacks = () =>
  (packsCache ??= isTauri()
    ? api.stickerPacks().catch(() => {
        packsCache = null;
        return [];
      })
    : Promise.resolve([]));

/** Animated sticker packs shipped with the app (CYBERGAH…). Plays on hover. */
function StickerPacks({ onAdd }: { onAdd: (path: string) => void }) {
  const tr = useT();
  const [packs, setPacks] = useState<{ id: string; files: string[] }[]>([]);
  useEffect(() => {
    let live = true;
    void loadPacks().then((p) => live && setPacks(p));
    return () => {
      live = false;
    };
  }, []);
  if (!packs.length) return null;
  return (
    <>
      {packs.map((p) => (
        <section key={p.id}>
          <h3 className="panel-subtitle">{p.id.toUpperCase()}</h3>
          <div className="anim-sticker-grid">
            {p.files.map((f, i) => (
              <button
                key={f}
                type="button"
                className="anim-sticker"
                title={`${tr("sticker.animated")} ${i + 1}`}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(DRAG_STICKER, f);
                  e.dataTransfer.effectAllowed = "copy";
                }}
                onClick={() => onAdd(f)}
              >
                <StickerThumb path={f} />
              </button>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

/** Backing size of a sticker card picture (cards are ~60–90 CSS px, up to 2× DPR). */
const THUMB_PX = 192;
/** path → PNG blob URL of the sticker's frame at 0.4 s, downscaled with high quality. */
const thumbCache = new Map<string, Promise<string | null>>();
/** Frame grabs run a few at a time (each one decodes a video). */
let thumbSlots = 3;
const thumbQueue: (() => void)[] = [];
function inThumbSlot<T>(job: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      thumbSlots--;
      job()
        .then(resolve, reject)
        .finally(() => {
          thumbSlots++;
          thumbQueue.shift()?.();
        });
    };
    if (thumbSlots > 0) run();
    else thumbQueue.push(run);
  });
}

/** Draws a video's current frame "contain"-fitted into `g`, filtered properly (no jagged edges). */
function drawContain(g: CanvasRenderingContext2D, v: HTMLVideoElement) {
  const { width: cw, height: ch } = g.canvas;
  const k = Math.min(cw / v.videoWidth, ch / v.videoHeight);
  const w = v.videoWidth * k;
  const h = v.videoHeight * k;
  g.clearRect(0, 0, cw, ch);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(v, (cw - w) / 2, (ch - h) / 2, w, h);
}

function stickerThumb(path: string): Promise<string | null> {
  let p = thumbCache.get(path);
  if (!p) {
    p = inThumbSlot(
      () =>
        new Promise<string | null>((resolve) => {
          const v = document.createElement("video");
          v.muted = true;
          v.playsInline = true;
          v.preload = "auto";
          // The media server allows CORS: the canvas stays readable (toBlob).
          if (isTauri()) v.crossOrigin = "anonymous";
          const done = (url: string | null) => {
            v.removeAttribute("src");
            v.load();
            resolve(url);
          };
          const timer = setTimeout(() => done(null), 8000);
          v.onloadeddata = () => {
            v.currentTime = Math.min(0.4, Math.max(0, (v.duration || 1) - 0.05));
          };
          v.onseeked = () => {
            clearTimeout(timer);
            const c = document.createElement("canvas");
            c.width = c.height = THUMB_PX;
            try {
              drawContain(c.getContext("2d")!, v);
              c.toBlob((b) => done(b ? URL.createObjectURL(b) : null), "image/png");
            } catch {
              done(null);
            }
          };
          v.onerror = () => {
            clearTimeout(timer);
            done(null);
          };
          v.src = fileUrl(path);
        }),
    );
    // A failed grab is retried on the next visit.
    void p.then((u) => u === null && thumbCache.delete(path));
    thumbCache.set(path, p);
  }
  return p;
}

/**
 * Sticker card picture: a still frame (sharp, and no live video per card), and
 * while hovered the animation, drawn into a canvas with the same filtering.
 */
function StickerThumb({ path }: { path: string }) {
  /** undefined = still loading; null = no still (plain video fallback). */
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  const [hover, setHover] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const host = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let live = true;
    void stickerThumb(path).then((u) => live && setSrc(u));
    return () => {
      live = false;
    };
  }, [path]);

  // Hover events come from the card (the button around us).
  useEffect(() => {
    const card = host.current?.parentElement;
    if (!card) return;
    const on = () => setHover(true);
    const off = () => setHover(false);
    card.addEventListener("pointerenter", on);
    card.addEventListener("pointerleave", off);
    card.addEventListener("focus", on);
    card.addEventListener("blur", off);
    return () => {
      card.removeEventListener("pointerenter", on);
      card.removeEventListener("pointerleave", off);
      card.removeEventListener("focus", on);
      card.removeEventListener("blur", off);
    };
  }, []);

  useEffect(() => {
    const c = canvas.current;
    if (!hover || !c || !src) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const size = Math.max(32, Math.min(THUMB_PX, Math.round(c.clientWidth * dpr)));
    c.width = c.height = size;
    const g = c.getContext("2d")!;
    const v = document.createElement("video");
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    let stop = false;
    let first = true;
    const frame = () => {
      if (stop) return;
      if (v.videoWidth) {
        try {
          drawContain(g, v);
        } catch {
          return;
        }
        if (first) (first = false), setDrawn(true);
      }
      if ("requestVideoFrameCallback" in v) v.requestVideoFrameCallback(frame);
      else requestAnimationFrame(frame);
    };
    if (isTauri()) v.crossOrigin = "anonymous";
    v.src = fileUrl(path);
    v.play().then(frame, () => {});
    return () => {
      stop = true;
      setDrawn(false);
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [hover, path, src]);

  if (src === null) {
    // No still could be made: the card shows the video itself, as before.
    return (
      <span className="sticker-thumb" ref={host}>
        <video src={`${fileUrl(path)}#t=0.4`} muted loop playsInline preload="metadata" />
      </span>
    );
  }
  return (
    <span className="sticker-thumb" ref={host}>
      {src && <img src={src} alt="" draggable={false} style={{ visibility: drawn ? "hidden" : undefined }} />}
      {hover && <canvas ref={canvas} />}
    </span>
  );
}

export function previewClip(partial: Partial<Clip> & Pick<Clip, "kind" | "start" | "duration">): Clip {
  return {
    id: uid("pv"),
    inPoint: 0,
    speed: 1,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    transform: { ...DEFAULT_TRANSFORM },
    filters: { ...DEFAULT_FILTERS },
    ...partial,
  };
}

// ---------------------------------------------------------------------------
// Preview footage: two frames of the user's video, or a drawn sample scene.
// ---------------------------------------------------------------------------

type Picture = CanvasImageSource & { width: number; height: number };
export interface Footage {
  a: Picture;
  b: Picture;
  own: boolean;
}

let sample: Footage | null = null;
function sampleFootage(): Footage {
  if (sample) return sample;
  const scene = (sky: [string, string], sun: string, hills: string[]) => {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = 360;
    const g = c.getContext("2d")!;
    const grad = g.createLinearGradient(0, 0, 0, 360);
    grad.addColorStop(0, sky[0]);
    grad.addColorStop(1, sky[1]);
    g.fillStyle = grad;
    g.fillRect(0, 0, 640, 360);
    g.fillStyle = sun;
    g.beginPath();
    g.arc(460, 130, 52, 0, Math.PI * 2);
    g.fill();
    hills.forEach((col, i) => {
      g.fillStyle = col;
      g.beginPath();
      g.moveTo(0, 360);
      for (let x = 0; x <= 640; x += 16) g.lineTo(x, 230 + i * 40 + Math.sin(x / (70 + i * 30) + i * 2) * (34 - i * 8));
      g.lineTo(640, 360);
      g.fill();
    });
    return c;
  };
  sample = {
    a: scene(["#3b7dd8", "#a9d4ff"], "#fff3b0", ["#3f7d4f", "#2c5e3a", "#1d4029"]),
    b: scene(["#3a1c5c", "#ff8a5c"], "#ffd27a", ["#5a2d4a", "#3b1d36", "#221024"]),
    own: false,
  };
  return sample;
}

export function useFootage(): Footage {
  const ref = useReferenceFrames();
  return useMemo(() => (ref ? { a: ref.a, b: ref.b, own: true } : sampleFootage()), [ref]);
}

const PREVIEW_W = 640;
const PREVIEW_H = 360;

export function pictureMedia(id: string, p: Picture): MediaItem {
  return { id, name: id, path: "", kind: "image", duration: 0, width: p.width, height: p.height, fps: 0, hasAudio: false, hasVideo: true, size: 0 };
}

export function footageSource(f: Footage): SourceLookup {
  return (clip) => (clip.mediaId === "ref-b" ? f.b : f.a);
}

export function footageProject(f: Footage, clips: Clip[]): Project {
  const p = createProject("preview", { width: PREVIEW_W, height: PREVIEW_H, background: "#000000" });
  p.media = [pictureMedia("ref-a", f.a), pictureMedia("ref-b", f.b)];
  const video = newTrack("video", "v");
  video.clips = clips;
  p.tracks = [video];
  return p;
}

/** Shot A → shot B of the user's footage joined by the given transition. */
export function transitionDemo(type: TransitionType, f: Footage): Project {
  const tr = { type, duration: 0.8 };
  return footageProject(f, [
    previewClip({ kind: "media", mediaId: "ref-a", start: 0, duration: 1.3 }),
    previewClip({ kind: "media", mediaId: "ref-b", start: 1.3, duration: 1.3, transitionIn: tr }),
  ]);
}

export const EFFECT_STILL: Record<EffectType, number> = {
  "zoom-in": 2.2,
  "zoom-out": 0.2,
  "pan-left": 0.3,
  "pan-right": 0.3,
  pulse: 0.5,
  shake: 0.31,
  wobble: 0.36,
  flash: 0.12,
  vignette: 1,
  letterbox: 1,
  frame: 1,
  mirror: 1,
  invert: 1,
  pixelate: 1,
  "rgb-split": 1,
  glow: 1,
  grain: 1,
  strobe: 0.05,
  blur: 1,
  vhs: 1,
  "old-film": 1,
  flicker: 0.3,
  posterize: 1,
  sharpen: 1,
  duotone: 1,
  impact: 0.05,
  split4: 1,
  symmetry: 1,
};

export function effectDemo(type: EffectType, f: Footage): Project {
  return footageProject(f, [previewClip({ kind: "media", mediaId: "ref-a", start: 0, duration: 2.5, effect: { type, intensity: 0.85 } })]);
}

function filterDemo(preset: FilterPreset, f: Footage): Project {
  return footageProject(f, [previewClip({ kind: "media", mediaId: "ref-a", start: 0, duration: 1, filters: { ...preset.filters } })]);
}

function templateDemo(def: TemplateDef, settings: ProjectSettings, t: (k: MessageKey) => string): Project {
  // Render at a small size so hover previews stay cheap.
  const k = 360 / Math.min(settings.width, settings.height);
  const small = { ...settings, width: Math.round(settings.width * k), height: Math.round(settings.height * k), background: "#14171c" };
  const p = createProject("preview", small);
  const tracks = new Map<string, ReturnType<typeof newTrack>>();
  for (const item of buildTemplate(def, small, t)) {
    const key = `${item.track}:${item.lane ?? 0}`;
    let tr = tracks.get(key);
    if (!tr) {
      tr = newTrack(item.track, key);
      tracks.set(key, tr);
    }
    tr.clips.push(
      previewClip({
        kind: item.kind,
        start: item.start,
        duration: item.duration,
        text: item.text ? { ...DEFAULT_TEXT, ...item.text } : null,
        color: item.color ?? null,
        transform: { ...DEFAULT_TRANSFORM, ...item.transform },
        transitionIn: item.transition ?? null,
        effect: item.effect ?? null,
        fadeOut: item.fadeOut ?? 0,
      }),
    );
  }
  const all = [...tracks.values()];
  p.tracks = [...all.filter((x) => x.kind === "text").reverse(), ...all.filter((x) => x.kind !== "text")];
  return p;
}

/** Ids of selected clips that can take a visual effect. */
function visualSelection(): string[] {
  const s = useEditor.getState();
  const out: string[] = [];
  for (const tr of s.project.tracks) {
    if (tr.kind === "audio") continue;
    for (const c of tr.clips) if (s.selected.includes(c.id)) out.push(c.id);
  }
  return out;
}

function FootageNote({ own }: { own: boolean }) {
  const tr = useT();
  if (own) return null;
  return (
    <p className="lib-note">
      <Icon name="video" size={13} /> {tr("preview.sample")}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

export function TransitionsTab() {
  const tr = useT();
  const [hover, setHover] = useState<TransitionType | null>(null);
  const hasSelection = useEditor((s) => s.selected.length > 0);
  const current = useEditor((s) => {
    const c = s.project.tracks.flatMap((t) => t.clips).find((x) => x.id === s.selected[0]);
    return c?.transitionIn?.type ?? null;
  });
  const footage = useFootage();
  const source = useMemo(() => footageSource(footage), [footage]);
  const demos = useMemo(
    () => Object.fromEntries(TRANSITION_TYPES.map((x) => [x, transitionDemo(x, footage)])) as Record<TransitionType, Project>,
    [footage],
  );

  const apply = (type: TransitionType) => {
    const s = useEditor.getState();
    if (!s.selected.length) return s.toast("info", tr("transition.needClip"));
    s.setTransition(s.selected, { type, duration: DEFAULT_TRANSITION_DURATION });
    s.toast("success", tr("transition.applied", { name: tr(`transition.${type}` as MessageKey) }));
  };

  return (
    <div className="library-tab">
      <h2 className="panel-heading">{tr("tab.transitions")}</h2>
      <p className={`lib-hint ${hasSelection ? "ready" : ""}`}>{tr("transition.hint")}</p>
      <FootageNote own={footage.own} />
      <div className="lib-grid">
        {TRANSITION_TYPES.map((type) => (
          <button
            key={type}
            type="button"
            className={`lib-card ${current === type ? "on" : ""}`}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_TRANSITION, type);
              e.dataTransfer.effectAllowed = "copy";
            }}
            onMouseEnter={() => setHover(type)}
            onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(type)}
            onBlur={() => setHover(null)}
            onClick={() => apply(type)}
          >
            <span className="lib-thumb">
              <LivePreview project={demos[type]} playing={hover === type} stillAt={1.3 + 0.35} width={160} source={source} />
            </span>
            <span className="lib-name">{tr(`transition.${type}` as MessageKey)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Effects & filters
// ---------------------------------------------------------------------------

export function EffectsTab() {
  const tr = useT();
  const [hover, setHover] = useState<string | null>(null);
  const hasSelection = useEditor((s) => s.selected.length > 0);
  const selClip = useEditor((s) => s.project.tracks.flatMap((t) => t.clips).find((x) => x.id === s.selected[0]));
  const footage = useFootage();
  const source = useMemo(() => footageSource(footage), [footage]);
  const effectDemos = useMemo(
    () => Object.fromEntries(EFFECT_TYPES.map((x) => [x, effectDemo(x, footage)])) as Record<EffectType, Project>,
    [footage],
  );

  useEffect(() => () => hoverPreview(null), []);

  // Click: apply to the selected clips, or — with nothing selected — add an
  // effect layer at the playhead (it then covers whatever is below it).
  const addLayer = (patch: Parameters<ReturnType<typeof useEditor.getState>["addEffectLayer"]>[0]) => {
    const s = useEditor.getState();
    hoverPreview(null);
    s.addEffectLayer(patch);
    s.toast("success", tr("effect.layerAdded"));
  };
  const applyEffect = (type: EffectType) => {
    const s = useEditor.getState();
    const ids = visualSelection().filter((id) => {
      const c = s.project.tracks.flatMap((t) => t.clips).find((x) => x.id === id);
      return c && (c.kind !== "text" || TEXT_SAFE_EFFECTS.has(type));
    });
    hoverPreview(null);
    if (!ids.length) return addLayer({ effect: { type, intensity: DEFAULT_EFFECT_INTENSITY } });
    s.setEffect(ids, { type, intensity: DEFAULT_EFFECT_INTENSITY });
    s.toast("success", tr("effect.applied", { name: tr(`effect.${type}` as MessageKey) }));
  };
  const layerButton = (onAdd: () => void) => (
    <span
      role="button"
      tabIndex={-1}
      className="lib-layer"
      title={tr("effect.asLayer")}
      onClick={(e) => {
        e.stopPropagation();
        onAdd();
      }}
    >
      <Icon name="plus" size={11} />
    </span>
  );

  return (
    <div className="library-tab">
      <h2 className="panel-heading">{tr("tab.effects")}</h2>
      <p className={`lib-hint ${hasSelection ? "ready" : ""}`}>{tr("effect.hint")}</p>
      <FootageNote own={footage.own} />
      <div className="lib-grid">
          {EFFECT_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              className={`lib-card ${selClip?.effect?.type === type ? "on" : ""}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_EFFECT, type);
                e.dataTransfer.effectAllowed = "copy";
              }}
              onMouseEnter={() => (setHover(type), hoverEffectPreview({ type, intensity: DEFAULT_EFFECT_INTENSITY }))}
              onMouseLeave={() => (setHover(null), hoverPreview(null))}
              onFocus={() => setHover(type)}
              onBlur={() => setHover(null)}
              onClick={() => applyEffect(type)}
            >
              <span className="lib-thumb">
                <LivePreview project={effectDemos[type]} playing={hover === type} stillAt={EFFECT_STILL[type]} width={160} source={source} />
                <span className="lib-play" aria-hidden="true">
                  <Icon name="play" size={12} />
                </span>
                {layerButton(() => addLayer({ effect: { type, intensity: DEFAULT_EFFECT_INTENSITY } }))}
              </span>
              <span className="lib-name">{tr(`effect.${type}` as MessageKey)}</span>
            </button>
          ))}
      </div>
    </div>
  );
}

/**
 * Colour looks, by category. Click applies to the selected clips (or adds a
 * look layer at the playhead); hover previews; cards can be dragged onto clips.
 */
export function LooksTab() {
  const tr = useT();
  const [cat, setCat] = useState<LookCategory | "all">("all");
  const hasSelection = useEditor((s) => s.selected.length > 0);
  const selClip = useEditor((s) => s.project.tracks.flatMap((t) => t.clips).find((x) => x.id === s.selected[0]));
  const footage = useFootage();
  const source = useMemo(() => footageSource(footage), [footage]);
  const demos = useMemo(() => Object.fromEntries(FILTER_PRESETS.map((p) => [p.id, filterDemo(p, footage)])) as Record<string, Project>, [footage]);
  useEffect(() => () => hoverPreview(null), []);

  const name = (p: FilterPreset) => tr(`filter.${p.id}` as MessageKey);
  const addLayer = (p: FilterPreset) => {
    const s = useEditor.getState();
    hoverPreview(null);
    s.addEffectLayer({ filters: p.filters, name: name(p) });
    s.toast("success", tr("effect.layerAdded"));
  };
  const apply = (p: FilterPreset) => {
    const s = useEditor.getState();
    const ids = visualSelection().filter((id) => s.project.tracks.flatMap((t) => t.clips).find((x) => x.id === id)?.kind !== "text");
    hoverPreview(null);
    if (!ids.length) return addLayer(p);
    s.setFilters(ids, p.filters);
    s.toast("success", tr("filter.applied", { name: name(p) }));
  };
  const shown = cat === "all" ? FILTER_PRESETS : FILTER_PRESETS.filter((p) => p.cat === cat);

  return (
    <div className="library-tab">
      <h2 className="panel-heading">
        {tr("tab.looks")} <small className="count">{FILTER_PRESETS.length}</small>
      </h2>
      <div className="chips">
        {(["all", ...LOOK_CATEGORIES] as const).map((x) => (
          <button key={x} type="button" className={cat === x ? "chip on" : "chip"} onClick={() => setCat(x)}>
            {tr(x === "all" ? "looks.all" : (`looks.cat.${x}` as MessageKey))}
          </button>
        ))}
      </div>
      <p className={`lib-hint ${hasSelection ? "ready" : ""}`}>{tr("looks.hint")}</p>
      <FootageNote own={footage.own} />
      <div className="lib-grid three">
        {shown.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`lib-card ${selClip && selClip.kind !== "text" && filtersEqual(selClip.filters, p.filters) ? "on" : ""}`}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_FILTER, p.id);
              e.dataTransfer.effectAllowed = "copy";
            }}
            onClick={() => apply(p)}
            onMouseEnter={() => hoverPreview((c) => (c.kind === "text" ? c : { ...c, filters: { ...p.filters } }))}
            onMouseLeave={() => hoverPreview(null)}
          >
            <span className="lib-thumb">
              <LivePreview project={demos[p.id]} playing={false} stillAt={0.5} width={120} source={source} />
              <span
                role="button"
                tabIndex={-1}
                className="lib-layer"
                title={tr("effect.asLayer")}
                onClick={(e) => {
                  e.stopPropagation();
                  addLayer(p);
                }}
              >
                <Icon name="plus" size={11} />
              </span>
            </span>
            <span className="lib-name">{name(p)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export const filterById = (id: string) => FILTER_PRESETS.find((p) => p.id === id);

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export function TemplatesTab() {
  const tr = useT();
  const locale = useI18n((s) => s.locale);
  const settings = useEditor((s) => s.project.settings);
  const [cat, setCat] = useState<TemplateCategory | "all">("all");
  const [hover, setHover] = useState<string | null>(null);
  const portrait = settings.height > settings.width;

  const demos = useMemo(() => {
    const t = (k: MessageKey) => translate(locale, k);
    return Object.fromEntries(TEMPLATES.map((d) => [d.id, templateDemo(d, settings, t)])) as Record<string, Project>;
  }, [locale, settings]);

  const add = (def: TemplateDef, at?: number) => {
    const s = useEditor.getState();
    s.applyTemplate(buildTemplate(def, s.project.settings, (k) => translate(locale, k)), at);
    s.toast("success", tr("template.added", { name: tr(def.name) }));
  };

  const shown = cat === "all" ? TEMPLATES : TEMPLATES.filter((d) => d.category === cat);

  return (
    <div className="library-tab">
      <h2 className="panel-heading">{tr("tab.templates")}</h2>
      <div className="chips">
        {(["all", ...TEMPLATE_CATEGORIES] as const).map((c) => (
          <button key={c} type="button" className={cat === c ? "chip on" : "chip"} onClick={() => setCat(c)}>
            {tr(`tpl.cat.${c}` as MessageKey)}
          </button>
        ))}
      </div>
      <p className="lib-hint">{tr("template.hint")}</p>
      <div className={`lib-grid ${portrait ? "portrait" : ""}`}>
        {shown.map((def) => (
          <button
            key={def.id}
            type="button"
            className="lib-card template"
            style={{ ["--card-accent" as string]: def.accent }}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_TEMPLATE, def.id);
              e.dataTransfer.effectAllowed = "copy";
            }}
            onMouseEnter={() => setHover(def.id)}
            onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(def.id)}
            onBlur={() => setHover(null)}
            onClick={() => add(def)}
          >
            <span className="lib-thumb">
              <LivePreview project={demos[def.id]} playing={hover === def.id} width={portrait ? 96 : 160} />
              <span className="lib-play" aria-hidden="true">
                <Icon name="play" size={12} />
              </span>
            </span>
            <span className="lib-name">{tr(def.name)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function templateById(id: string) {
  return TEMPLATES.find((d) => d.id === id);
}

// ---------------------------------------------------------------------------
// Stickers (emoji, shapes, labels) — text layers with a pop-in entrance.
// ---------------------------------------------------------------------------

const EMOJI = ["😀", "😂", "😍", "🥳", "😮", "😎", "🤔", "😢", "👍", "👏", "🙌", "👉", "🔥", "💯", "❤️", "⭐", "✨", "🎉", "🎵", "📍", "⚡", "💡", "✅", "❌", "⏰", "🎬", "📢", "🚀"];
const SHAPES = ["★", "♥", "●", "■", "▲", "◆", "➜", "⬅", "⬆", "⬇", "✔", "✖", "✚", "☀", "☁", "♪", "❝", "⊙"];
const SHAPE_COLORS = ["#ffffff", "#ffd23f", "#ff7a1a", "#e8364f", "#ff4fa3", "#7c4dff", "#1e88e5", "#2ec27e", "#111111"];
const BADGES: { key: MessageKey; bg: string; fg: string }[] = [
  { key: "sticker.badge.new", bg: "#2ec27e", fg: "#ffffff" },
  { key: "sticker.badge.live", bg: "#e8364f", fg: "#ffffff" },
  { key: "sticker.badge.sale", bg: "#ffd23f", fg: "#1a1d23" },
  { key: "sticker.badge.free", bg: "#1e88e5", fg: "#ffffff" },
  { key: "sticker.badge.important", bg: "#ff7a1a", fg: "#ffffff" },
  { key: "sticker.badge.watch", bg: "#ffffff", fg: "#e8364f" },
  { key: "sticker.badge.tip", bg: "#7c4dff", fg: "#ffffff" },
  { key: "sticker.badge.wow", bg: "#ff4fa3", fg: "#ffffff" },
];
const SYMBOL_FONT = '"Segoe UI Symbol", "Segoe UI", sans-serif';

function stickerItems(kind: "emoji" | "shape" | "badge", content: string, color: string, bg?: string): TemplateItem[] {
  const s = useEditor.getState().project.settings;
  const u = Math.min(s.width, s.height) / 1080;
  const text =
    kind === "emoji"
      ? { content, fontSize: 220 * u, fontFamily: EMOJI_FONT, shadow: false, bold: false }
      : kind === "shape"
        ? { content, fontSize: 200 * u, fontFamily: SYMBOL_FONT, color, shadow: true, bold: false }
        : { content, fontSize: 64 * u, bold: true, color, background: bg ?? null, shadow: false };
  return [{ track: "text", kind: "text", start: 0, duration: 3, text, name: content, transition: { type: "zoom", duration: 0.35 } }];
}

/** Default size of a callout shape (project px) relative to the frame. */
function calloutShape(kind: ShapeKind, color: string, u: number): Shape {
  const wide = ["arrow", "arrow2", "curve", "underline"].includes(kind);
  const square = ["check", "cross", "star"].includes(kind);
  return {
    kind,
    w: (wide ? 420 : square ? 220 : 460) * u,
    h: (wide ? 120 : square ? 220 : 260) * u,
    color: kind === "highlight" && color.toLowerCase() === "#ffffff" ? "#ffd23f" : color,
    stroke: 14 * u,
  };
}

/** Arrows "draw" in (wipe), boxes and marks pop in. */
function calloutItems(kind: ShapeKind, color: string): TemplateItem[] {
  const s = useEditor.getState().project.settings;
  const u = Math.min(s.width, s.height) / 1080;
  const drawn = ["arrow", "arrow2", "curve", "underline", "check", "bracket"].includes(kind);
  return [
    {
      track: "text",
      kind: "text",
      start: 0,
      duration: 3,
      text: { content: "", shape: calloutShape(kind, color, u), shadow: true },
      name: kind,
      transition: drawn ? { type: "wipe-left", duration: 0.45 } : { type: "zoom", duration: 0.3 },
    },
  ];
}

function calloutDemo(kind: ShapeKind, color: string): Project {
  const p = createProject("preview", { width: 480, height: 270, background: "#1b2029" });
  const t = newTrack("text", "t");
  t.clips = [previewClip({ kind: "text", start: 0, duration: 1, text: { ...DEFAULT_TEXT, content: "", shape: calloutShape(kind, color, 0.55), shadow: true } })];
  p.tracks = [t];
  return p;
}

export function StickersTab() {
  const tr = useT();
  const [color, setColor] = useState(SHAPE_COLORS[1]);

  const add = (items: TemplateItem[]) => {
    const s = useEditor.getState();
    s.applyTemplate(items);
    s.toast("success", tr("sticker.added"));
  };
  const drag = (items: TemplateItem[]) => (e: React.DragEvent) => {
    e.dataTransfer.setData(DRAG_ITEMS, JSON.stringify(items));
    e.dataTransfer.effectAllowed = "copy";
  };

  return (
    <div className="library-tab stickers-tab">
      <h2 className="panel-heading">{tr("tab.elements")}</h2>
      <p className="lib-hint">{tr("sticker.hint")}</p>

      <StickerPacks
        onAdd={(path) =>
          void addStickerVideo(path).then((ok) => ok && useEditor.getState().toast("success", tr("sticker.added")))
        }
      />

      <AnimatedElementsSection color={color} />

      <h3 className="panel-subtitle">{tr("sticker.emoji")}</h3>
      <div className="sticker-grid">
        {EMOJI.map((e) => (
          <button key={e} type="button" className="sticker" draggable onDragStart={drag(stickerItems("emoji", e, "#fff"))} onClick={() => add(stickerItems("emoji", e, "#fff"))}>
            <span style={{ fontFamily: EMOJI_FONT }}>{e}</span>
          </button>
        ))}
      </div>

      <h3 className="panel-subtitle">{tr("sticker.shapes")}</h3>
      <div className="shape-colors" role="radiogroup" aria-label={tr("sticker.color")}>
        {SHAPE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={color === c}
            className={`dot ${color === c ? "on" : ""}`}
            style={{ background: c }}
            title={c}
            onClick={() => setColor(c)}
          />
        ))}
      </div>
      <div className="sticker-grid">
        {SHAPES.map((sh) => (
          <button key={sh} type="button" className="sticker" draggable onDragStart={drag(stickerItems("shape", sh, color))} onClick={() => add(stickerItems("shape", sh, color))}>
            <span style={{ fontFamily: SYMBOL_FONT, color }}>{sh}</span>
          </button>
        ))}
      </div>

      <h3 className="panel-subtitle">{tr("sticker.callouts")}</h3>
      <p className="lib-hint">{tr("sticker.calloutsHint")}</p>
      <div className="lib-grid three">
        {SHAPE_KINDS.map((k) => {
          const items = () => calloutItems(k, color);
          return (
            <button key={k} type="button" className="lib-card" title={tr(`shape.${k}` as MessageKey)} draggable onDragStart={drag(items())} onClick={() => add(items())}>
              <span className="lib-thumb">
                <LivePreview project={calloutDemo(k, color)} playing={false} stillAt={0.5} width={120} />
              </span>
              <span className="lib-name">{tr(`shape.${k}` as MessageKey)}</span>
            </button>
          );
        })}
      </div>

      <h3 className="panel-subtitle">{tr("sticker.badges")}</h3>
      <div className="badge-grid">
        {BADGES.map((b) => {
          const items = () => stickerItems("badge", tr(b.key), b.fg, b.bg);
          return (
            <button key={b.key} type="button" className="badge-sticker" draggable onDragStart={(e) => drag(items())(e)} onClick={() => add(items())}>
              <span style={{ background: b.bg, color: b.fg }}>{tr(b.key)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

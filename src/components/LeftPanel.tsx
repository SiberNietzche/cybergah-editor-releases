import { useEffect, useMemo, useRef, useState } from "react";
import { askYesNo } from "../lib/confirm";
import { createProject, newTrack, useEditor } from "../store/editor";
import { translate, useI18n, useT } from "../i18n";
import { LivePreview } from "./LivePreview";
import { hoverPreview } from "../lib/frames";
import { SubtitlesTab } from "./SubtitlesTab";
import { addLogo } from "../lib/smarttools";
import { DEFAULT_FILTERS, DEFAULT_TEXT, DEFAULT_TRANSFORM, type Project } from "../types/project";
import { Icon } from "./Icon";
import { fileUrl } from "../lib/api";
import { importDialog, pickRelink } from "../lib/actions";
import { formatBytes, shortTime } from "../lib/util";
import type { MediaItem, MediaKind, TextStyle } from "../types/project";
import type { MessageKey } from "../i18n";
import { EffectsTab, LooksTab, StickersTab, TemplatesTab, TransitionsTab } from "./LibraryTabs";

export type Tab = "media" | "templates" | "text" | "subtitles" | "transitions" | "effects" | "looks" | "elements" | "colors";

export const PANEL_TABS: { id: Tab; icon: string; label: MessageKey }[] = [
  { id: "media", icon: "video", label: "tab.media" },
  { id: "templates", icon: "templates", label: "tab.templates" },
  { id: "text", icon: "text", label: "tab.text" },
  { id: "subtitles", icon: "cc", label: "tab.subtitles" },
  { id: "transitions", icon: "transition", label: "tab.transitions" },
  { id: "effects", icon: "sparkle", label: "tab.effects" },
  { id: "looks", icon: "looks", label: "tab.looks" },
  { id: "elements", icon: "sticker", label: "tab.elements" },
  { id: "colors", icon: "palette", label: "tab.colors" },
];

/** The content of one library tab (shared by the side panel and the phone sheet). */
export function PanelBody({ tab }: { tab: Tab }) {
  return (
    <>
      {tab === "media" && <MediaTab />}
      {tab === "templates" && <TemplatesTab />}
      {tab === "text" && <TextTab />}
      {tab === "subtitles" && <SubtitlesTab />}
      {tab === "transitions" && <TransitionsTab />}
      {tab === "effects" && <EffectsTab />}
      {tab === "looks" && <LooksTab />}
      {tab === "elements" && <StickersTab />}
      {tab === "colors" && <ColorsTab />}
    </>
  );
}

export function LeftPanel() {
  const tr = useT();
  // Dev-only: `?tab=templates` opens a tab directly (for UI review).
  const [tab, setTab] = useState<Tab>(() => (import.meta.env.DEV ? (new URLSearchParams(location.search).get("tab") as Tab | null) : null) ?? "media");
  return (
    <aside className="left-panel">
      <PanelResizer />
      <div className="rail" role="tablist">
        {PANEL_TABS.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            aria-selected={tab === x.id}
            className={tab === x.id ? "on" : ""}
            onClick={() => setTab(x.id)}
          >
            <Icon name={x.icon} size={20} />
            <span>{tr(x.label)}</span>
          </button>
        ))}
      </div>
      <div className="panel-content">
        <PanelBody tab={tab} />
      </div>
    </aside>
  );
}

const WIDTH_KEY = "kurgu.leftPanelWidth";
const MIN_W = 300;

function readWidth(): number | null {
  const q = import.meta.env.DEV ? Number(new URLSearchParams(location.search).get("leftw")) : 0;
  if (q >= MIN_W) return q;
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    return v >= MIN_W ? v : null;
  } catch {
    return null;
  }
}

/**
 * Drag handle on the right edge of the library: widens the panel toward the
 * preview (more media / cards per row). Double-click restores the default.
 */
function PanelResizer() {
  const tr = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(readWidth);
  const [active, setActive] = useState(false);

  useEffect(() => {
    const ws = ref.current?.closest<HTMLElement>(".workspace");
    if (!ws) return;
    if (width) ws.style.setProperty("--left-w", `${width}px`);
    else ws.style.removeProperty("--left-w");
    try {
      if (width) localStorage.setItem(WIDTH_KEY, String(width));
      else localStorage.removeItem(WIDTH_KEY);
    } catch {
      /* storage unavailable */
    }
  }, [width]);

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    const panel = ref.current?.parentElement;
    if (!panel) return;
    const sx = e.clientX;
    const w0 = panel.getBoundingClientRect().width;
    // Leave room for a usable preview (~500px) and the inspector.
    const max = Math.max(MIN_W, window.innerWidth - 316 - 500 - 24);
    setActive(true);
    document.body.classList.add("col-resizing");
    const move = (ev: PointerEvent) => setWidth(Math.round(Math.min(max, Math.max(MIN_W, w0 + ev.clientX - sx))));
    const up = () => {
      setActive(false);
      document.body.classList.remove("col-resizing");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div
      ref={ref}
      className={`panel-resizer ${active ? "active" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={tr("panel.resize")}
      title={tr("panel.resize")}
      onPointerDown={onPointerDown}
      onDoubleClick={() => setWidth(null)}
    />
  );
}

const COLOR_GROUPS: { key: MessageKey; colors: string[] }[] = [
  { key: "colors.basic", colors: ["#000000", "#ffffff", "#1f2937", "#e8364f", "#ff7a1a", "#ffd23f", "#2ec27e", "#1e88e5", "#7c4dff", "#ff4fa3"] },
  { key: "colors.pastel", colors: ["#ffd6e0", "#ffe5b4", "#fff5ba", "#d4f8d4", "#c9f1ff", "#d9d4ff", "#f3d1ff", "#e8e8e8"] },
  { key: "colors.deep", colors: ["#0f1a2e", "#1d1430", "#0b2a2a", "#2a1708", "#3a0d18", "#102a12", "#14161c", "#2b2b2b"] },
];

/** Solid colour clips (backgrounds, title cards, blank frames). */
function ColorsTab() {
  const tr = useT();
  const [custom, setCustom] = useState("#3a7bd5");
  const { addColorClip } = useEditor.getState();
  return (
    <div className="elements-tab">
      <h2 className="panel-heading">{tr("tab.colors")}</h2>
      <p className="lib-hint">{tr("colors.hint")}</p>
      {COLOR_GROUPS.map((g) => (
        <div key={g.key}>
          <h3 className="panel-subtitle">{tr(g.key)}</h3>
          <div className="swatches">
            {g.colors.map((c) => (
              <button key={c} type="button" className="swatch" style={{ background: c }} title={`${tr("elements.addColor")} ${c}`} onClick={() => addColorClip(c)} />
            ))}
          </div>
        </div>
      ))}
      <h3 className="panel-subtitle">{tr("colors.custom")}</h3>
      <div className="custom-color">
        <input type="color" value={custom} onChange={(e) => setCustom(e.target.value)} aria-label={tr("colors.custom")} />
        <button type="button" className="btn" onClick={() => addColorClip(custom)}>
          <Icon name="plus" size={14} />
          {tr("elements.addColor")}
        </button>
      </div>
    </div>
  );
}

function MediaTab() {
  const tr = useT();
  const media = useEditor((s) => s.project.media);
  const [filter, setFilter] = useState<MediaKind | "all">("all");
  const shown = filter === "all" ? media : media.filter((m) => m.kind === filter);
  return (
    <div className="media-tab">
      <h2 className="panel-heading">{tr("media.title")}</h2>
      <button type="button" className="btn primary wide" onClick={importDialog}>
        <Icon name="plus" size={16} />
        {tr("media.import")}
      </button>
      {shown.filter((m) => m.kind !== "audio").length > 1 && (
        <button
          type="button"
          className="btn wide"
          title={tr("media.addAllHint")}
          onClick={() => {
            // Appends every shown picture/video to the timeline, one after another.
            const s = useEditor.getState();
            const ids = shown.filter((m) => m.kind !== "audio").map((m) => s.addMediaClip(m.id));
            s.goToClips(ids.filter((x): x is string => !!x));
            s.toast("success", tr("media.addedAll", { count: shown.filter((m) => m.kind !== "audio").length }));
          }}
        >
          <Icon name="join" size={15} />
          {tr("media.addAll")}
        </button>
      )}
      <div className="chips">
        {(["all", "video", "audio", "image"] as const).map((f) => (
          <button key={f} type="button" className={filter === f ? "chip on" : "chip"} onClick={() => setFilter(f)}>
            {tr(`media.filter.${f}` as MessageKey)}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <div className="empty-hint">
          <Icon name="video" size={34} />
          <p>{tr("media.empty")}</p>
        </div>
      ) : (
        <div className="media-grid">
          {shown.map((m) => (
            <MediaCard key={m.id} media={m} />
          ))}
        </div>
      )}
    </div>
  );
}

function MediaCard({ media }: { media: MediaItem }) {
  const tr = useT();
  const thumbs = useEditor((s) => s.thumbs[media.id]);
  // Skimming: moving the pointer across the card scrubs through the filmstrip.
  const [skim, setSkim] = useState<number | null>(null);
  const canSkim = media.kind === "video" && (thumbs?.length ?? 0) > 1;
  const thumb = thumbs?.[canSkim && skim !== null ? Math.min(thumbs.length - 1, Math.floor(skim * thumbs.length)) : Math.floor((thumbs?.length ?? 1) / 3)];
  const selected = useEditor((s) => s.selectedMedia === media.id);
  const used = useEditor((s) => s.project.tracks.some((t) => t.clips.some((c) => c.mediaId === media.id)));
  const missing = useEditor((s) => s.missing.includes(media.id));
  const { addMediaClip, removeMedia } = useEditor.getState();

  return (
    <div
      className={`media-card ${selected ? "selected" : ""} ${missing ? "missing" : ""}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-kurgu-media", media.id);
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={() => useEditor.setState({ selectedMedia: media.id })}
      onDoubleClick={() => addMediaClip(media.id)}
      title={`${media.name}\n${media.width ? `${media.width}×${media.height} · ` : ""}${formatBytes(media.size)}`}
    >
      <div
        className="thumb"
        onMouseMove={(e) => {
          if (!canSkim) return;
          const r = e.currentTarget.getBoundingClientRect();
          setSkim(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
        }}
        onMouseLeave={() => setSkim(null)}
      >
        {canSkim && skim !== null && (
          <>
            <span className="skim-line" style={{ left: `${skim * 100}%` }} />
            <span className="skim-time">{shortTime(skim * media.duration)}</span>
          </>
        )}
        {thumb ? (
          <img src={fileUrl(thumb)} alt="" loading="lazy" draggable={false} />
        ) : (
          <Icon name={media.kind === "audio" ? "music" : media.kind === "image" ? "image" : "video"} size={28} />
        )}
        {media.kind !== "image" && <span className="badge">{shortTime(media.duration)}</span>}
        <span className="kind-badge">
          <Icon name={media.kind === "audio" ? "music" : media.kind === "image" ? "image" : "video"} size={12} />
        </span>
        {used && <span className="used-dot" />}
        {missing && (
          <button
            type="button"
            className="missing-badge"
            title={tr("relink.button")}
            onClick={(e) => {
              e.stopPropagation();
              void pickRelink(media.id).then((n) => n && useEditor.getState().toast("success", tr("relink.done", { count: n })));
            }}
          >
            <Icon name="alert" size={13} /> {tr("relink.button")}
          </button>
        )}
        <div className="card-actions">
          <button type="button" title={tr("media.addToTimeline")} onClick={(e) => (e.stopPropagation(), addMediaClip(media.id))}>
            <Icon name="plus" size={14} />
          </button>
          {media.kind === "image" && (
            <button
              type="button"
              title={tr("media.addLogo")}
              onClick={(e) => {
                e.stopPropagation();
                addLogo(media.id);
                useEditor.getState().toast("success", tr("media.logoAdded"));
              }}
            >
              <Icon name="badge" size={14} />
            </button>
          )}
          <button
            type="button"
            title={tr("media.remove")}
            onClick={async (e) => {
              e.stopPropagation();
              if (used) {
                if (!(await askYesNo(tr("media.remove"), tr("media.inUse"), tr("common.yes"), tr("common.no"), true))) return;
              }
              removeMedia(media.id);
            }}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      </div>
      <div className="name">{media.name}</div>
      <div className="meta">
        {media.width ? `${media.width}×${media.height}` : formatBytes(media.size)}
        {media.kind === "video" && media.fps ? ` · ${Math.round(media.fps)} fps` : ""}
      </div>
    </div>
  );
}

const TEXT_PRESETS: { key: MessageKey; style: Partial<TextStyle>; y: number }[] = [
  { key: "text.preset.title", style: { fontSize: 140, bold: true, shadow: true }, y: 0 },
  { key: "text.preset.subtitle", style: { fontSize: 72, bold: false, color: "#e8e8e8" }, y: 120 },
  { key: "text.preset.caption", style: { fontSize: 56, bold: true, strokeWidth: 3, strokeColor: "#000000", shadow: false }, y: 400 },
  { key: "text.preset.lowerThird", style: { fontSize: 54, bold: true, background: "#e8364fdd", align: "left", shadow: false }, y: 360 },
];

const IMPACT = "Impact, Haettenschweiler, 'Arial Black', sans-serif";

/** Title looks: each one only uses TextStyle fields, so export matches exactly. */
const TEXT_STYLES: { id: string; style: Partial<TextStyle> }[] = [
  { id: "classic", style: { bold: true, shadow: true } },
  { id: "outline", style: { bold: true, shadow: false, strokeColor: "#000000", strokeWidth: 6 } },
  { id: "caption", style: { bold: true, color: "#ffd23f", strokeColor: "#000000", strokeWidth: 5, shadow: false } },
  { id: "box", style: { bold: true, background: "#e8364fe6", shadow: false } },
  { id: "neonPink", style: { bold: true, color: "#fff4fb", glow: "#ff3cac", shadow: false } },
  { id: "neonCyan", style: { bold: true, color: "#effdff", glow: "#21d4fd", shadow: false } },
  { id: "sunset", style: { bold: true, color: "#ffe259", color2: "#ff4e50", shadow: true } },
  { id: "ocean", style: { bold: true, color: "#7af0ff", color2: "#3a5bff", shadow: true } },
  { id: "retro", style: { fontFamily: IMPACT, bold: false, color: "#ffe066", strokeColor: "#d7263d", strokeWidth: 7, letterSpacing: 6, shadow: true } },
  { id: "minimal", style: { fontFamily: "'Segoe UI Light', 'Segoe UI', sans-serif", bold: false, letterSpacing: 22, shadow: false } },
  { id: "elegant", style: { fontFamily: "Georgia, 'Times New Roman', serif", italic: true, bold: false, color: "#fff3c4", color2: "#c99a3b", shadow: true } },
  { id: "typewriter", style: { fontFamily: "'Courier New', monospace", bold: true, color: "#f2f2f2", background: "#111111d0", shadow: false } },
  { id: "comic", style: { fontFamily: IMPACT, bold: false, color: "#ffffff", strokeColor: "#1b1b1b", strokeWidth: 8, letterSpacing: 2, shadow: false } },
  { id: "chrome", style: { bold: true, color: "#ffffff", color2: "#7d8799", strokeColor: "#1b1f26", strokeWidth: 3, shadow: true } },
  { id: "gold", style: { bold: true, color: "#fff4c2", color2: "#c8902e", strokeColor: "#4a2f08", strokeWidth: 2, shadow: true } },
  { id: "fire", style: { bold: true, color: "#fff27a", color2: "#ff3d00", glow: "#ff6a00", shadow: false } },
  { id: "ice", style: { bold: true, color: "#ffffff", color2: "#8fe3ff", strokeColor: "#0b3a5a", strokeWidth: 3, shadow: true } },
  { id: "vapor", style: { bold: true, color: "#ff71ce", color2: "#01cdfe", letterSpacing: 4, shadow: false, glow: "#b967ff" } },
  { id: "sticker", style: { bold: true, color: "#ff4fa3", strokeColor: "#ffffff", strokeWidth: 9, shadow: true } },
  { id: "highlight", style: { bold: true, color: "#111111", background: "#ffe066f2", shadow: false } },
  { id: "news", style: { bold: true, color: "#ffffff", background: "#c8102ef0", letterSpacing: 2, shadow: false } },
  { id: "handwritten", style: { fontFamily: "'Segoe Script', 'Brush Script MT', cursive", bold: false, color: "#ffffff", shadow: true } },
  { id: "stencil", style: { fontFamily: IMPACT, bold: false, color: "#e8e1c9", letterSpacing: 14, shadow: false } },
  { id: "mint", style: { bold: true, color: "#d9fff1", color2: "#2ec4b6", strokeColor: "#063b35", strokeWidth: 2, shadow: false } },
  { id: "shadow3d", style: { fontFamily: IMPACT, bold: false, color: "#ffd23f", strokeColor: "#7a2e00", strokeWidth: 5, shadow: true, letterSpacing: 3 } },
  { id: "glass", style: { bold: false, color: "#ffffff", background: "#ffffff33", letterSpacing: 6, shadow: false } },
];

/** Applies a title style but keeps the clip's words, size and alignment. */
function restyle(text: TextStyle, style: Partial<TextStyle>): TextStyle {
  const base: TextStyle = { ...DEFAULT_TEXT, color2: null, glow: null, letterSpacing: 0, background: null, strokeWidth: 0 };
  return { ...base, ...style, content: text.content, fontSize: text.fontSize, align: text.align };
}

function styleDemo(style: Partial<TextStyle>, content: string): Project {
  const p = createProject("preview", { width: 520, height: 260, background: "#161a20" });
  const track = newTrack("text", "t");
  track.clips = [
    {
      id: "s",
      kind: "text",
      start: 0,
      duration: 1,
      inPoint: 0,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      transform: { ...DEFAULT_TRANSFORM },
      filters: { ...DEFAULT_FILTERS },
      text: { ...DEFAULT_TEXT, ...style, fontSize: content.length > 8 ? 92 : 118, letterSpacing: (style.letterSpacing ?? 0) * 1.5, content },
    },
  ];
  p.tracks = [track];
  return p;
}

function TextTab() {
  const tr = useT();
  const { addTextClip, updateClip } = useEditor.getState();
  const locale = useI18n((s) => s.locale);
  const demos = useMemo(
    () => Object.fromEntries(TEXT_STYLES.map((x) => [x.id, styleDemo(x.style, translate(locale, `textstyle.${x.id}` as MessageKey))])) as Record<string, Project>,
    [locale],
  );
  return (
    <div className="text-tab">
      <h2 className="panel-heading">{tr("tab.text")}</h2>
      <button type="button" className="btn primary wide" onClick={() => addTextClip()}>
        <Icon name="plus" size={16} />
        {tr("text.add")}
      </button>

      <h3 className="panel-subtitle">{tr("text.styles")}</h3>
      <div className="lib-grid">
        {TEXT_STYLES.map((x) => (
          <button
            key={x.id}
            type="button"
            className="lib-card"
            title={tr(`textstyle.${x.id}` as MessageKey)}
            // With a text clip selected: hover previews the look on it, click restyles it.
            onMouseEnter={() => hoverPreview((c) => (c.kind === "text" && c.text ? { ...c, text: restyle(c.text, x.style) } : c), { allowText: true })}
            onMouseLeave={() => hoverPreview(null)}
            onClick={() => {
              hoverPreview(null);
              const s = useEditor.getState();
              const texts = s.project.tracks.flatMap((t) => t.clips).filter((c) => c.kind === "text" && s.selected.includes(c.id));
              if (texts.length) {
                s.updateSelected((c) => {
                  if (c.kind === "text" && c.text) c.text = restyle(c.text, x.style);
                });
              } else {
                addTextClip({ ...x.style, fontSize: 120 }, tr(`textstyle.${x.id}` as MessageKey));
              }
            }}
          >
            <span className="lib-thumb">
              <LivePreview project={demos[x.id]} playing={false} stillAt={0.5} width={160} />
            </span>
          </button>
        ))}
      </div>

      <h3 className="panel-subtitle">{tr("text.presets")}</h3>
      <div className="preset-grid">
        {TEXT_PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            className="text-preset"
            onClick={() => {
              addTextClip({ ...p.style, content: tr(p.key) }, tr(p.key));
              const id = useEditor.getState().selected[0];
              const h = useEditor.getState().project.settings.height;
              if (id) updateClip(id, (c) => void (c.transform.y = (p.y / 1080) * h));
            }}
          >
            <span
              style={{
                fontWeight: p.style.bold ? 700 : 400,
                fontSize: Math.max(13, (p.style.fontSize ?? 96) / 6),
                background: p.style.background ?? undefined,
                WebkitTextStroke: p.style.strokeWidth ? "1px #000" : undefined,
                padding: p.style.background ? "2px 6px" : undefined,
                borderRadius: 3,
              }}
            >
              {tr(p.key)}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}


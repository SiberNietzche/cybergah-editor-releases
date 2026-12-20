/**
 * Preview grids for the inspector: every transition, effect and animation is a
 * small card rendered by the real compositor (LivePreview) on the user's own
 * footage, playing while hovered — instead of a plain list of names.
 */
import { memo, useMemo, useState, type ReactNode } from "react";
import { useT } from "../i18n";
import { LivePreview } from "./LivePreview";
import { createProject, newTrack } from "../store/editor";
import { footageSource, pictureMedia, previewClip, useFootage, type Footage } from "./LibraryTabs";
import { DEFAULT_FILTERS, DEFAULT_TEXT, type Clip, type Project } from "../types/project";
import type { SourceLookup } from "../engine/render";

export interface FxItem<T extends string> {
  value: T;
  label: string;
}

/** The card list; `demo` builds the tiny project a card plays. */
export function FxGrid<T extends string>({
  items,
  value,
  onPick,
  demo,
  stillAt,
  none,
  tall,
}: {
  items: FxItem<T>[];
  value: T | null;
  onPick: (v: T | null) => void;
  demo: (v: T, f: Footage) => Project;
  stillAt?: (v: T) => number | undefined;
  /** Label of the "none" card (omit to hide it). */
  none?: string;
  /** Taller scrolling area (long lists). */
  tall?: boolean;
}) {
  const footage = useFootage();
  const source = useMemo(() => footageSource(footage), [footage]);
  const [hover, setHover] = useState<T | null>(null);
  return (
    <div className={`fx-grid${tall ? " tall" : ""}`} role="listbox">
      {none !== undefined && (
        <button type="button" role="option" aria-selected={value === null} className={`fx-tile none ${value === null ? "on" : ""}`} onClick={() => onPick(null)}>
          <span className="fx-thumb fx-none">⌀</span>
          <span className="fx-name">{none}</span>
        </button>
      )}
      {items.map((it) => (
        <FxTile
          key={it.value}
          item={it}
          on={value === it.value}
          playing={hover === it.value}
          footage={footage}
          source={source}
          demo={demo}
          stillAt={stillAt?.(it.value)}
          onHover={(h) => setHover(h ? it.value : null)}
          onPick={() => onPick(it.value)}
        />
      ))}
    </div>
  );
}

function FxTileInner<T extends string>({
  item,
  on,
  playing,
  footage,
  source,
  demo,
  stillAt,
  onHover,
  onPick,
}: {
  item: FxItem<T>;
  on: boolean;
  playing: boolean;
  footage: Footage;
  source: SourceLookup;
  demo: (v: T, f: Footage) => Project;
  stillAt?: number;
  onHover: (h: boolean) => void;
  onPick: () => void;
}) {
  const project = useMemo(() => demo(item.value, footage), [demo, item.value, footage]);
  return (
    <button
      type="button"
      role="option"
      aria-selected={on}
      className={`fx-tile ${on ? "on" : ""}`}
      title={item.label}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onFocus={() => onHover(true)}
      onBlur={() => onHover(false)}
      onClick={onPick}
    >
      <span className="fx-thumb">
        <LivePreview project={project} playing={playing} stillAt={stillAt} width={112} source={source} />
      </span>
      <span className="fx-name">{item.label}</span>
    </button>
  );
}
const FxTile = memo(FxTileInner) as typeof FxTileInner;

// ---------------------------------------------------------------------------
// Demo scenes
// ---------------------------------------------------------------------------

const W = 640;
const H = 360;

/** Shot A as the background, shot B as a smaller animated layer on top. */
export function layerDemo(f: Footage, patch: Partial<Clip>, duration: number): Project {
  const p = createProject("preview", { width: W, height: H, background: "#000000" });
  p.media = [pictureMedia("ref-a", f.a), pictureMedia("ref-b", f.b)];
  const bg = newTrack("video", "bg");
  bg.clips = [previewClip({ kind: "media", mediaId: "ref-a", start: 0, duration, filters: { ...DEFAULT_FILTERS, brightness: 0.55 } })];
  const top = newTrack("video", "top");
  top.clips = [previewClip({ kind: "media", mediaId: "ref-b", start: 0, duration, transform: { x: 0, y: 0, scale: 0.55, rotation: 0, opacity: 1 }, ...patch })];
  p.tracks = [top, bg];
  return p;
}

/** A caption over shot A. */
export function textDemo(f: Footage, sample: string, patch: Partial<Clip>, duration: number): Project {
  const p = createProject("preview", { width: W, height: H, background: "#000000" });
  p.media = [pictureMedia("ref-a", f.a)];
  const bg = newTrack("video", "bg");
  bg.clips = [previewClip({ kind: "media", mediaId: "ref-a", start: 0, duration, filters: { ...DEFAULT_FILTERS, brightness: 0.45 } })];
  const tt = newTrack("text", "tx");
  tt.clips = [
    previewClip({
      kind: "text",
      start: 0,
      duration,
      text: { ...DEFAULT_TEXT, content: sample, fontSize: 70, bold: true, color: "#ffffff", strokeColor: "#000000", strokeWidth: 3 },
      ...patch,
    }),
  ];
  p.tracks = [tt, bg];
  return p;
}

/** Small labelled row above a grid (duration / speed controls). */
export function FxControls({ children }: { children: ReactNode }) {
  return <div className="fx-controls">{children}</div>;
}

/** Translated items for a list of values. */
export function useItems<T extends string>(values: readonly T[], prefix: string): FxItem<T>[] {
  const tr = useT();
  return useMemo(() => values.map((v) => ({ value: v, label: tr(`${prefix}.${v}` as never) })), [values, prefix, tr]);
}

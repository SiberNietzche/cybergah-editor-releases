// Built-in templates. Each one is a small stack of text / colour layers with
// entry transitions, sized relative to the project so it works for landscape,
// portrait and square canvases. Copy is localized when the template is applied.
import type { MessageKey } from "./i18n";
import { DEFAULT_TEXT, type ProjectSettings } from "./types/project";
import { fitTextWidth, textExtent } from "./lib/clipsize";
import type { TemplateItem } from "./store/editor";

export type TemplateCategory = "intro" | "social" | "info" | "family" | "business" | "education";
export const TEMPLATE_CATEGORIES: TemplateCategory[] = ["intro", "social", "info", "family", "business", "education"];

export interface TemplateDef {
  id: string;
  name: MessageKey;
  category: TemplateCategory;
  /** Accent used for the card and the template's colour layers. */
  accent: string;
  build: (s: ProjectSettings, t: (k: MessageKey) => string) => TemplateItem[];
}

/**
 * A template's layers for this frame. The designs are drawn for a landscape
 * picture: in a narrower one a wide text is made smaller and moved inside, so
 * that no letter is cut off at the edge.
 */
export function buildTemplate(def: TemplateDef, s: ProjectSettings, t: (k: MessageKey) => string): TemplateItem[] {
  const edge = Math.min(s.width, s.height) * 0.045;
  const near = 60 * unit(s);
  const items = def.build(s, t);
  /** Left-aligned rows that had to move; the rows that belong to them move along. */
  const moved: number[] = [];
  const out = items.map((it) => {
    if (it.kind !== "text" || !it.text) return it;
    const k = it.transform?.scale ?? 1;
    const text = fitTextWidth({ ...DEFAULT_TEXT, ...it.text }, (s.width - edge * 2) / k);
    const box = textExtent(text);
    const keep = (v: number, size: number, frame: number) => {
      const room = Math.max(0, frame / 2 - edge - (size * k) / 2);
      return Math.min(room, Math.max(-room, v));
    };
    const x0 = it.transform?.x ?? 0;
    const x = keep(x0, box.w, s.width);
    if (text.align === "left" && x > x0 + 0.5) moved.push(x0);
    return { ...it, text, transform: { ...it.transform, x, y: keep(it.transform?.y ?? 0, box.h, s.height) } };
  });
  return out.map((it, i) => {
    const x0 = items[i].transform?.x ?? 0;
    if (it.kind !== "text" || it.text?.align !== "left" || !moved.some((m) => Math.abs(m - x0) <= near)) return it;
    const w = textExtent({ ...DEFAULT_TEXT, ...it.text }).w * (it.transform?.scale ?? 1);
    return { ...it, transform: { ...it.transform, x: -s.width / 2 + edge + w / 2 } };
  });
}

const unit = (s: ProjectSettings) => Math.min(s.width, s.height) / 1080;

/** Rough rendered width of a bold single-line label — text layers are centred on
 *  their position, so left-aligned rows shift by half of it. */
function approxWidth(text: string, fontSize: number): number {
  if (typeof document !== "undefined") {
    const g = document.createElement("canvas").getContext("2d");
    if (g) {
      g.font = `bold ${fontSize}px Inter, "Segoe UI", Arial, sans-serif`; // DEFAULT_TEXT font
      return g.measureText(text).width;
    }
  }
  return text.length * fontSize * 0.55;
}

export const EMOJI_FONT = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';

export const TEMPLATES: TemplateDef[] = [
  {
    id: "intro-title",
    name: "tpl.introTitle",
    category: "intro",
    accent: "#2f6fd6",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4, color: "#0f1a2e", transition: { type: "fade", duration: 0.6 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 3.7, text: { content: t("tpl.text.title"), fontSize: 150 * u, bold: true }, transform: { y: -30 * u }, transition: { type: "zoom", duration: 0.7 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.8, duration: 3.2, text: { content: t("tpl.text.subtitle"), fontSize: 58 * u, bold: false, color: "#9fc3ff", shadow: false }, transform: { y: 100 * u }, transition: { type: "slide-up", duration: 0.6 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "countdown",
    name: "tpl.countdown",
    category: "intro",
    accent: "#ffb547",
    build: (s) => {
      const u = unit(s);
      const digit = (n: number, i: number): TemplateItem => ({
        track: "text", lane: 0, kind: "text", start: i, duration: 1,
        text: { content: String(n), fontSize: 420 * u, bold: true, color: "#ffb547" },
        transition: { type: "zoom", duration: 0.45 },
      });
      return [
        { track: "video", kind: "color", start: 0, duration: 3, color: "#0d0f14" },
        digit(3, 0),
        digit(2, 1),
        digit(1, 2),
      ];
    },
  },
  {
    id: "lower-third",
    name: "tpl.lowerThird",
    category: "business",
    accent: "#e8364f",
    build: (s, t) => {
      const u = unit(s);
      const x = -s.width * 0.22;
      const y = s.height * 0.3;
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 5, text: { content: t("tpl.text.name"), fontSize: 64 * u, bold: true, background: "#e8364fee", align: "left", shadow: false }, transform: { x, y }, transition: { type: "slide-right", duration: 0.5 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.25, duration: 4.75, text: { content: t("tpl.text.role"), fontSize: 40 * u, bold: false, background: "#111418dd", align: "left", shadow: false }, transform: { x, y: y + 82 * u }, transition: { type: "slide-right", duration: 0.5 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "chapter",
    name: "tpl.chapter",
    category: "education",
    accent: "#7c4bb0",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 3.5, color: "#1d1430", transition: { type: "dip", duration: 0.8 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.4, duration: 3.1, text: { content: t("tpl.text.chapter"), fontSize: 48 * u, bold: false, color: "#c69cf2", shadow: false }, transform: { y: -70 * u }, transition: { type: "wipe-left", duration: 0.6 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.7, duration: 2.8, text: { content: t("tpl.text.chapterTitle"), fontSize: 120 * u, bold: true }, transform: { y: 30 * u }, transition: { type: "circle", duration: 0.7 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "subscribe",
    name: "tpl.subscribe",
    category: "social",
    accent: "#ff4d4d",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4, text: { content: t("tpl.text.subscribe"), fontSize: 84 * u, bold: true, background: "#ff3b3bf0", shadow: true }, transform: { y: s.height * 0.3 }, transition: { type: "circle", duration: 0.5 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "hook",
    name: "tpl.hook",
    category: "social",
    accent: "#3ad08a",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 3, text: { content: t("tpl.text.hook"), fontSize: 96 * u, bold: true, color: "#ffffff", strokeColor: "#000000", strokeWidth: 6 * u, shadow: false }, transform: { y: -s.height * 0.32 }, transition: { type: "slide-down", duration: 0.45 } },
      ];
    },
  },
  {
    id: "quote",
    name: "tpl.quote",
    category: "info",
    accent: "#d9a35b",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 5, color: "#2a2233", transition: { type: "fade", duration: 0.8 }, fadeOut: 0.6 },
        { track: "text", lane: 0, kind: "text", start: 0.5, duration: 4.5, text: { content: t("tpl.text.quote"), fontSize: 82 * u, italic: true, bold: false, fontFamily: "Georgia, serif", color: "#f4e3c6" }, transform: { y: -20 * u }, transition: { type: "fade", duration: 1 }, fadeOut: 0.6 },
        { track: "text", lane: 1, kind: "text", start: 1.3, duration: 3.7, text: { content: t("tpl.text.author"), fontSize: 40 * u, bold: false, color: "#d9a35b", shadow: false }, transform: { y: 90 * u }, transition: { type: "wipe-left", duration: 0.6 }, fadeOut: 0.6 },
      ];
    },
  },
  {
    id: "outro",
    name: "tpl.outro",
    category: "intro",
    accent: "#5fd8ec",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4, color: "#06090d", transition: { type: "dip", duration: 1 } },
        { track: "text", lane: 0, kind: "text", start: 0.6, duration: 3.4, text: { content: t("tpl.text.thanks"), fontSize: 110 * u, bold: true, color: "#5fd8ec" }, transition: { type: "zoom", duration: 0.8 }, fadeOut: 0.8 },
      ];
    },
  },
  {
    id: "breaking",
    name: "tpl.breaking",
    category: "info",
    accent: "#e53935",
    build: (s, t) => {
      const u = unit(s);
      const x = -s.width * 0.18;
      const y = s.height * 0.32;
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 5, text: { content: t("tpl.text.breaking"), fontSize: 46 * u, bold: true, background: "#e53935f2", align: "left", shadow: false }, transform: { x: x - 40 * u, y: y - 78 * u }, transition: { type: "wipe-left", duration: 0.35 }, effect: { type: "pulse", intensity: 0.4 }, fadeOut: 0.3 },
        { track: "text", lane: 1, kind: "text", start: 0.2, duration: 4.8, text: { content: t("tpl.text.breakingLine"), fontSize: 56 * u, bold: true, background: "#0d1117ee", align: "left", shadow: false }, transform: { x, y }, transition: { type: "slide-right", duration: 0.45 }, fadeOut: 0.3 },
      ];
    },
  },
  {
    id: "handle",
    name: "tpl.handle",
    category: "social",
    accent: "#a46bff",
    build: (s, t) => {
      const u = unit(s);
      const y = s.height * 0.3;
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4, text: { content: t("tpl.text.handle"), fontSize: 70 * u, bold: true, background: "#7c4dffee", shadow: false }, transform: { y }, transition: { type: "zoom", duration: 0.4 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.35, duration: 3.65, text: { content: t("tpl.text.follow"), fontSize: 40 * u, bold: false, color: "#e7dcff" }, transform: { y: y + 90 * u }, transition: { type: "slide-up", duration: 0.4 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "like-share",
    name: "tpl.likeShare",
    category: "social",
    accent: "#ff6b8a",
    build: (s, t) => {
      const u = unit(s);
      const y = s.height * 0.28;
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 3.5, text: { content: "👍", fontSize: 150 * u, fontFamily: EMOJI_FONT, shadow: false }, transform: { y: y - 120 * u }, transition: { type: "zoom", duration: 0.35 }, effect: { type: "pulse", intensity: 0.8 }, fadeOut: 0.3 },
        { track: "text", lane: 1, kind: "text", start: 0.25, duration: 3.25, text: { content: t("tpl.text.likeShare"), fontSize: 56 * u, bold: true, background: "#ffffffee", color: "#1a1d23", shadow: false }, transform: { y }, transition: { type: "slide-up", duration: 0.4 }, fadeOut: 0.3 },
      ];
    },
  },
  {
    id: "stat",
    name: "tpl.stat",
    category: "business",
    accent: "#3ad0c0",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4, color: "#0b2a2a", transition: { type: "fade", duration: 0.5 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 3.7, text: { content: t("tpl.text.stat"), fontSize: 300 * u, bold: true, color: "#3ad0c0" }, transform: { y: -40 * u }, transition: { type: "zoom", duration: 0.6 }, effect: { type: "zoom-in", intensity: 0.5 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.8, duration: 3.2, text: { content: t("tpl.text.statLabel"), fontSize: 52 * u, bold: false, color: "#d8f5f1", shadow: false }, transform: { y: 140 * u }, transition: { type: "wipe-left", duration: 0.5 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "split-title",
    name: "tpl.splitTitle",
    category: "intro",
    accent: "#ffd23f",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 3.5, color: "#141414", transition: { type: "fade", duration: 0.3 }, fadeOut: 0.4 },
        { track: "text", lane: 0, kind: "text", start: 0.2, duration: 3.3, text: { content: t("tpl.text.split1"), fontSize: 170 * u, bold: true, color: "#ffd23f", shadow: false }, transform: { y: -80 * u }, transition: { type: "slide-right", duration: 0.5 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.45, duration: 3.05, text: { content: t("tpl.text.split2"), fontSize: 170 * u, bold: true, color: "#ffffff", shadow: false }, transform: { y: 90 * u }, transition: { type: "slide-left", duration: 0.5 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "subtitles",
    name: "tpl.subtitles",
    category: "info",
    accent: "#9aa4b2",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4, text: { content: t("tpl.text.subtitleLine"), fontSize: 54 * u, bold: true, background: "#000000b8", shadow: false }, transform: { y: s.height * 0.38 }, transition: { type: "fade", duration: 0.2 } },
      ];
    },
  },
  {
    id: "vlog",
    name: "tpl.vlog",
    category: "intro",
    accent: "#ff8a3d",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4, text: { content: t("tpl.text.vlog"), fontSize: 160 * u, bold: true, color: "#ffffff", strokeColor: "#ff8a3d", strokeWidth: 5 * u }, transform: { y: -50 * u }, transition: { type: "zoom", duration: 0.5 }, effect: { type: "shake", intensity: 0.25 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.5, duration: 3.5, text: { content: t("tpl.text.vlogLine"), fontSize: 60 * u, bold: false, italic: true, background: "#ff8a3de6", shadow: false }, transform: { y: 90 * u }, transition: { type: "wipe-right", duration: 0.5 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "question",
    name: "tpl.question",
    category: "social",
    accent: "#4fa3ff",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4, text: { content: t("tpl.text.question"), fontSize: 84 * u, bold: true, background: "#1e88e5f0", shadow: true }, transform: { y: -s.height * 0.28 }, transition: { type: "slide-down", duration: 0.45 }, effect: { type: "wobble", intensity: 0.4 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.6, duration: 3.4, text: { content: t("tpl.text.questionHint"), fontSize: 50 * u, bold: true, color: "#ffffff", strokeColor: "#000000", strokeWidth: 4 * u, shadow: false }, transform: { y: s.height * 0.3 }, transition: { type: "fade", duration: 0.4 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "birthday",
    name: "tpl.birthday",
    category: "family",
    accent: "#ff6fb5",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4.5, color: "#2b1030", transition: { type: "circle", duration: 0.7 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.2, duration: 4.3, text: { content: "🎂🎉", fontSize: 150 * u, fontFamily: EMOJI_FONT, shadow: false }, transform: { y: -150 * u }, transition: { type: "zoom", duration: 0.4 }, effect: { type: "pulse", intensity: 0.7 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.5, duration: 4, text: { content: t("tpl.text.birthday"), fontSize: 120 * u, bold: true, color: "#ffe1f1", color2: "#ff6fb5", glow: "#ff3c9e" }, transform: { y: 40 * u }, transition: { type: "zoom", duration: 0.6 }, fadeOut: 0.5 },
        { track: "text", lane: 2, kind: "text", start: 1, duration: 3.5, text: { content: t("tpl.text.birthdayName"), fontSize: 64 * u, italic: true, bold: false, fontFamily: "Georgia, serif", color: "#fff3c4" }, transform: { y: 170 * u }, transition: { type: "fade", duration: 0.6 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "holiday",
    name: "tpl.holiday",
    category: "family",
    accent: "#f2c14e",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4.5, color: "#0e2a24", transition: { type: "fade", duration: 0.8 }, fadeOut: 0.6 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 4.2, text: { content: "✨", fontSize: 130 * u, fontFamily: EMOJI_FONT, shadow: false }, transform: { y: -160 * u }, transition: { type: "zoom", duration: 0.5 }, effect: { type: "wobble", intensity: 0.5 }, fadeOut: 0.6 },
        { track: "text", lane: 1, kind: "text", start: 0.6, duration: 3.9, text: { content: t("tpl.text.holiday"), fontSize: 110 * u, bold: false, italic: true, fontFamily: "Georgia, serif", color: "#fff3c4", color2: "#d9a440", shadow: true }, transform: { y: 20 * u }, transition: { type: "wipe-left", duration: 0.8 }, fadeOut: 0.6 },
        { track: "text", lane: 2, kind: "text", start: 1.2, duration: 3.3, text: { content: t("tpl.text.holidayLine"), fontSize: 46 * u, bold: false, color: "#cfe9df", letterSpacing: 6 * u, shadow: false }, transform: { y: 140 * u }, transition: { type: "fade", duration: 0.6 }, fadeOut: 0.6 },
      ];
    },
  },
  {
    id: "travel",
    name: "tpl.travel",
    category: "family",
    accent: "#2ec4b6",
    build: (s, t) => {
      const u = unit(s);
      const x = -s.width * 0.2;
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4.5, text: { content: t("tpl.text.travel"), fontSize: 130 * u, bold: true, color: "#ffffff", letterSpacing: 14 * u, shadow: true, align: "left" }, transform: { x, y: s.height * 0.22 }, transition: { type: "slide-up", duration: 0.6 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.4, duration: 4.1, text: { content: `📍 ${t("tpl.text.travelPlace")}`, fontSize: 48 * u, bold: true, background: "#2ec4b6e6", align: "left", shadow: false }, transform: { x, y: s.height * 0.22 + 110 * u }, transition: { type: "wipe-left", duration: 0.5 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "lesson",
    name: "tpl.lesson",
    category: "education",
    accent: "#4f86f7",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4, color: "#f4f1e8", transition: { type: "wipe-right", duration: 0.6 }, fadeOut: 0.4 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 3.7, text: { content: t("tpl.text.lessonNo"), fontSize: 44 * u, bold: true, color: "#ffffff", background: "#4f86f7f0", shadow: false }, transform: { y: -110 * u }, transition: { type: "slide-down", duration: 0.4 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.6, duration: 3.4, text: { content: t("tpl.text.lessonTitle"), fontSize: 104 * u, bold: true, color: "#1d2433", shadow: false }, transform: { y: 20 * u }, transition: { type: "fade", duration: 0.5 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "steps",
    name: "tpl.steps",
    category: "education",
    accent: "#ffb547",
    build: (s, t) => {
      const u = unit(s);
      const x = -s.width * 0.25;
      const step = (n: number, i: number): TemplateItem => ({
        track: "text", lane: i, kind: "text", start: i * 0.6, duration: 4.5 - i * 0.6,
        text: { content: `${n}  ${t(`tpl.text.step${n}` as MessageKey)}`, fontSize: 60 * u, bold: true, background: "#111418dd", align: "left", shadow: false },
        transform: { x, y: (i - 1) * 100 * u }, transition: { type: "slide-right", duration: 0.4 }, fadeOut: 0.4,
      });
      return [step(1, 0), step(2, 1), step(3, 2)];
    },
  },
  {
    id: "corporate",
    name: "tpl.corporate",
    category: "business",
    accent: "#8aa4c8",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4, color: "#101722", transition: { type: "fade", duration: 0.5 }, effect: { type: "vignette", intensity: 0.7 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 3.7, text: { content: t("tpl.text.company"), fontSize: 120 * u, bold: true, color: "#ffffff", color2: "#9fb3cf", letterSpacing: 10 * u, shadow: false }, transform: { y: -20 * u }, transition: { type: "zoom", duration: 0.7 }, effect: { type: "zoom-in", intensity: 0.3 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 0.9, duration: 3.1, text: { content: t("tpl.text.slogan"), fontSize: 42 * u, bold: false, color: "#8aa4c8", letterSpacing: 8 * u, shadow: false }, transform: { y: 100 * u }, transition: { type: "fade", duration: 0.6 }, fadeOut: 0.5 },
      ];
    },
  },
  // ---- Motion-graphics ideas adapted from open-source Remotion templates (MIT, reactvideoeditor/remotion-templates),
  // rebuilt from Kurgu's own layers so preview and export stay identical. ----
  {
    id: "cinematic",
    name: "tpl.cinematic",
    category: "intro",
    accent: "#e0b15a",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 5, color: "#0b0b0e", transition: { type: "fade", duration: 0.8 }, effect: { type: "letterbox", intensity: 0.8 }, fadeOut: 0.7 },
        { track: "text", lane: 0, kind: "text", start: 0.4, duration: 4.6, text: { content: t("tpl.text.cinematic"), fontSize: 124 * u, bold: true, color: "#f5ecd9", letterSpacing: 22 * u, shadow: false }, transform: { y: -20 * u }, transition: { type: "zoom-out", duration: 1.2 }, effect: { type: "zoom-in", intensity: 0.25 }, fadeOut: 0.7 },
        { track: "text", lane: 1, kind: "text", start: 1.1, duration: 3.9, text: { content: "", shape: { kind: "underline", w: 560 * u, h: 40 * u, color: "#e0b15a", stroke: 8 * u } }, transform: { y: 70 * u }, transition: { type: "wipe-left", duration: 0.8 }, fadeOut: 0.7 },
        { track: "text", lane: 2, kind: "text", start: 1.6, duration: 3.4, text: { content: t("tpl.text.cinematicLine"), fontSize: 40 * u, bold: false, color: "#c9b48a", letterSpacing: 10 * u, shadow: false }, transform: { y: 140 * u }, transition: { type: "fade", duration: 0.8 }, fadeOut: 0.7 },
      ];
    },
  },
  {
    id: "notifications",
    name: "tpl.notifications",
    category: "social",
    accent: "#4fc3f7",
    build: (s, t) => {
      const u = unit(s);
      const chip = (i: number): TemplateItem => ({
        track: "text", lane: i, kind: "text", start: i * 0.55, duration: 4.5 - i * 0.55,
        text: { content: t(`tpl.text.notif${i + 1}` as MessageKey), fontSize: 44 * u, bold: true, color: "#1a1d23", background: "#ffffffee", align: "left", shadow: true },
        transform: { y: -s.height * 0.3 + i * 100 * u },
        transition: { type: "push-down", duration: 0.4 }, fadeOut: 0.4,
      });
      return [chip(0), chip(1), chip(2)];
    },
  },
  {
    id: "typewriter",
    name: "tpl.typewriter",
    category: "education",
    accent: "#7ee787",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4.5, color: "#0d1117", transition: { type: "fade", duration: 0.4 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 4.2, text: { content: t("tpl.text.typewriter"), fontSize: 84 * u, bold: true, fontFamily: "Consolas, 'Cascadia Mono', monospace", color: "#7ee787", shadow: false }, transition: { type: "wipe-left", duration: 1.8 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 2.1, duration: 2.4, text: { content: t("tpl.text.typewriterLine"), fontSize: 40 * u, bold: false, fontFamily: "Consolas, 'Cascadia Mono', monospace", color: "#8b949e", shadow: false }, transform: { y: 100 * u }, transition: { type: "fade", duration: 0.5 }, fadeOut: 0.5 },
      ];
    },
  },
  {
    id: "end-card",
    name: "tpl.endCard",
    category: "social",
    accent: "#ff5c5c",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 6, color: "#14161c", transition: { type: "zoom-through", duration: 0.8 }, effect: { type: "vignette", intensity: 0.6 }, fadeOut: 0.6 },
        { track: "text", lane: 0, kind: "text", start: 0.4, duration: 5.6, text: { content: t("tpl.text.endCard"), fontSize: 90 * u, bold: true, color: "#ffffff" }, transform: { y: -s.height * 0.25 }, transition: { type: "slide-down", duration: 0.5 }, fadeOut: 0.6 },
        { track: "text", lane: 1, kind: "text", start: 0.9, duration: 5.1, text: { content: "", shape: { kind: "round", w: s.width * 0.3, h: s.height * 0.3, color: "#ffffff", stroke: 6 * u } }, transform: { x: -s.width * 0.2, y: 40 * u }, transition: { type: "push-right", duration: 0.5 }, fadeOut: 0.6 },
        { track: "text", lane: 2, kind: "text", start: 1.1, duration: 4.9, text: { content: t("tpl.text.nextVideo"), fontSize: 40 * u, bold: true, color: "#ffffff", shadow: true }, transform: { x: -s.width * 0.2, y: 40 * u + s.height * 0.2 }, transition: { type: "fade", duration: 0.4 }, fadeOut: 0.6 },
        { track: "text", lane: 3, kind: "text", start: 1.3, duration: 4.7, text: { content: t("tpl.text.subscribe"), fontSize: 64 * u, bold: true, background: "#ff3b3bf0", shadow: true }, transform: { x: s.width * 0.2, y: 40 * u }, transition: { type: "push-left", duration: 0.5 }, effect: { type: "pulse", intensity: 0.4 }, fadeOut: 0.6 },
      ];
    },
  },
  {
    id: "highlight",
    name: "tpl.highlight",
    category: "education",
    accent: "#ffd23f",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4, text: { content: t("tpl.text.highlightLead"), fontSize: 64 * u, bold: true, color: "#ffffff", strokeColor: "#000000", strokeWidth: 4 * u, shadow: false }, transform: { y: -60 * u }, transition: { type: "fade", duration: 0.4 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.5, duration: 3.5, text: { content: t("tpl.text.highlightWord"), fontSize: 92 * u, bold: true, color: "#1a1d23", background: "#ffd23ff2", shadow: false }, transform: { y: 50 * u }, transition: { type: "wipe-left", duration: 0.6 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    id: "checklist",
    name: "tpl.checklist",
    category: "education",
    accent: "#3ad08a",
    build: (s, t) => {
      const u = unit(s);
      const x = -s.width * 0.2;
      const label = (i: number) => t(`tpl.text.check${i + 1}` as MessageKey);
      const items: TemplateItem[] = [];
      for (let i = 0; i < 3; i++) {
        const y = (i - 1) * 110 * u;
        const at = 0.3 + i * 0.7;
        items.push(
          { track: "text", lane: i * 2, kind: "text", start: at, duration: 5 - at, text: { content: "", shape: { kind: "check", w: 70 * u, h: 70 * u, color: "#3ad08a", stroke: 12 * u } }, transform: { x: x - 70 * u, y }, transition: { type: "zoom", duration: 0.35 }, fadeOut: 0.4 },
          { track: "text", lane: i * 2 + 1, kind: "text", start: at + 0.15, duration: 4.85 - at, text: { content: label(i), fontSize: 58 * u, bold: true, color: "#ffffff", align: "left", shadow: true }, transform: { x: x + 10 * u + approxWidth(label(i), 58 * u) / 2, y }, transition: { type: "whip-left", duration: 0.35 }, fadeOut: 0.4 },
        );
      }
      return [{ track: "video", kind: "color", start: 0, duration: 5, color: "#102018", transition: { type: "fade", duration: 0.4 }, fadeOut: 0.4 }, ...items];
    },
  },
  {
    id: "before-after",
    name: "tpl.beforeAfter",
    category: "business",
    accent: "#ff8a3d",
    build: (s, t) => {
      const u = unit(s);
      const y = -s.height * 0.36;
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 5, text: { content: t("tpl.text.before"), fontSize: 56 * u, bold: true, background: "#1a1d23e6", shadow: false }, transform: { x: -s.width * 0.25, y }, transition: { type: "push-right", duration: 0.45 }, fadeOut: 0.4 },
        { track: "text", lane: 1, kind: "text", start: 0.3, duration: 4.7, text: { content: t("tpl.text.after"), fontSize: 56 * u, bold: true, background: "#ff8a3df0", shadow: false }, transform: { x: s.width * 0.25, y }, transition: { type: "push-left", duration: 0.45 }, fadeOut: 0.4 },
        { track: "text", lane: 2, kind: "text", start: 0.6, duration: 4.4, text: { content: "", shape: { kind: "rect", w: 6 * u, h: s.height * 0.8, color: "#ffffff", stroke: 6 * u } }, transition: { type: "wipe-down", duration: 0.6 }, fadeOut: 0.4 },
      ];
    },
  },
  {
    // Short-video layout (idea from gyoridavid/short-video-maker, MIT): hook on top,
    // big uppercase caption pages in the middle.
    id: "shorts-captions",
    name: "tpl.shortsCaptions",
    category: "social",
    accent: "#2563eb",
    build: (s, t) => {
      const u = unit(s);
      const font = '"Bahnschrift Condensed", "Arial Narrow", Impact, sans-serif';
      const pages = [t("tpl.text.shorts1"), t("tpl.text.shorts2"), t("tpl.text.shorts3")];
      return [
        { track: "text", lane: 0, kind: "text", start: 0, duration: 4.5, text: { content: t("tpl.text.shortsHook"), fontFamily: font, fontSize: 72 * u, bold: true, color: "#ffffff", background: "#2563ebf0", shadow: false }, transform: { y: -s.height * 0.32 }, transition: { type: "push-down", duration: 0.35 }, fadeOut: 0.3 },
        ...pages.map((p, i): TemplateItem => ({
          track: "text", lane: 1, kind: "text", start: 0.3 + i * 1.4, duration: 1.4,
          text: { content: p, fontFamily: font, fontSize: 104 * u, bold: true, color: i === 1 ? "#ffe14d" : "#ffffff", strokeColor: "#000000", strokeWidth: 6 * u, shadow: true },
        })),
      ];
    },
  },
  {
    id: "logo-reveal",
    name: "tpl.logoReveal",
    category: "business",
    accent: "#b388ff",
    build: (s, t) => {
      const u = unit(s);
      return [
        { track: "video", kind: "color", start: 0, duration: 4.5, color: "#120d1f", transition: { type: "fade", duration: 0.5 }, effect: { type: "vignette", intensity: 0.8 }, fadeOut: 0.5 },
        { track: "text", lane: 0, kind: "text", start: 0.3, duration: 4.2, text: { content: t("tpl.text.company"), fontSize: 150 * u, bold: true, color: "#ffffff", color2: "#b388ff", glow: "#7c4dff", letterSpacing: 12 * u }, transform: { y: -30 * u }, transition: { type: "zoom-through", duration: 0.9 }, effect: { type: "zoom-in", intensity: 0.3 }, fadeOut: 0.5 },
        { track: "text", lane: 1, kind: "text", start: 1.1, duration: 3.4, text: { content: t("tpl.text.slogan"), fontSize: 44 * u, bold: false, color: "#d1c4e9", letterSpacing: 8 * u, shadow: false }, transform: { y: 110 * u }, transition: { type: "whip-right", duration: 0.4 }, fadeOut: 0.5 },
      ];
    },
  },
];

export const templateDuration = (items: TemplateItem[]) => Math.max(...items.map((i) => i.start + i.duration));

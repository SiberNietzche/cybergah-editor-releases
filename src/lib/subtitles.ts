import { localAt, srcSpan } from "../engine/speed";
import { api, type Segment, type SpokenLang, type SubLang } from "./api";
import { tidyLines } from "./subtidy";
import { useEditor } from "../store/editor";
import { uid } from "./util";
import { clipEnd, DEFAULT_FILTERS, DEFAULT_TEXT, DEFAULT_TRANSFORM, type Clip, type Project, type Track } from "../types/project";

export const SUB_LANGS: SubLang[] = ["tr", "kmr", "en"];

/** A subtitle line on the timeline (seconds). */
export interface Cue {
  start: number;
  end: number;
  text: string;
}

const MAX_CHARS = 84; // two lines of ~42 characters
const LINE = 42;

/** Splits long recognised segments into readable cues (time shared by length). */
export function splitCue(c: Cue): Cue[] {
  const words = c.text.replace(/\s+/g, " ").trim().split(" ");
  const chunks: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    // Prefer to break after sentence punctuation once a line is reasonably full.
    if (next.length > MAX_CHARS || (cur.length > 40 && /[.!?…]$/.test(cur))) {
      if (cur) chunks.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) chunks.push(cur);
  const total = chunks.reduce((n, s) => n + s.length, 0) || 1;
  const out: Cue[] = [];
  let t = c.start;
  for (const s of chunks) {
    const d = ((c.end - c.start) * s.length) / total;
    out.push({ start: t, end: t + d, text: wrap(s) });
    t += d;
  }
  return out;
}

/** Breaks a cue into two balanced lines when it is long. */
export function wrap(s: string): string {
  s = s.replace(/\n/g, " ");
  if (s.length <= LINE) return s;
  const mid = s.length / 2;
  let best = -1;
  for (let i = 0; i < s.length; i++) if (s[i] === " " && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
  return best < 0 ? s : `${s.slice(0, best)}\n${s.slice(best + 1)}`;
}

/** Clips whose sound should be transcribed (selected ones, or everything audible). */
export function audibleClips(p: Project, selectedOnly: string[] | null): Clip[] {
  const out: Clip[] = [];
  for (const tr of p.tracks) {
    if (tr.muted) continue;
    for (const c of tr.clips) {
      if (c.kind !== "media" || c.volume <= 0) continue;
      if (selectedOnly && !selectedOnly.includes(c.id)) continue;
      const m = p.media.find((x) => x.id === c.mediaId);
      if (m?.hasAudio) out.push(c);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface GenerateOptions {
  /** Spoken language; "auto" detects it per source file (Kurmancî included). */
  spoken: SpokenLang | "detect";
  /** Extra translations ([] = only the spoken language, written as heard). */
  targets: SubLang[];
  clipIds: string[] | null;
  modelsDir: string | null;
  onStage: (stage: { kind: "detect" | "transcribe" | "translate"; index: number; total: number; lang?: SpokenLang; progress?: number }) => void;
}

const byStart = (a: Cue, b: Cue) => a.start - b.start;

/** One track's cues: sorted, no overlaps. */
function settle(cues: Cue[]): Cue[] {
  cues.sort(byStart);
  for (let i = 0; i < cues.length - 1; i++) cues[i].end = Math.min(cues[i].end, cues[i + 1].start);
  return cues.filter((c) => c.end - c.start > 0.05);
}

/**
 * Writes down what is said, in the language it is said in (one subtitle track
 * per language heard), optionally adding translations.
 * Returns the number of lines and the languages heard.
 */
export async function generateSubtitles(o: GenerateOptions): Promise<{ count: number; langs: SpokenLang[] }> {
  const p = useEditor.getState().project;
  const clips = audibleClips(p, o.clipIds);
  if (!clips.length) return { count: 0, langs: [] };
  const groups = new Map<SpokenLang, Cue[]>();
  const heard = new Map<string, SpokenLang>(); // media id → detected language
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const m = p.media.find((x) => x.id === c.mediaId)!;
    const span = srcSpan(c);
    let lang: SpokenLang;
    if (o.spoken === "detect") {
      const known = heard.get(m.id);
      if (known) lang = known;
      else {
        o.onStage({ kind: "detect", index: i, total: clips.length });
        lang = await api.detectLanguage(uid("lid"), m.path, c.inPoint, span, o.modelsDir);
        heard.set(m.id, lang);
      }
    } else lang = o.spoken;
    const job = uid("stt");
    o.onStage({ kind: "transcribe", index: i, total: clips.length, lang, progress: 0 });
    const un = await api.onSubtitleProgress((e) => e.job === job && o.onStage({ kind: "transcribe", index: i, total: clips.length, lang, progress: e.progress }));
    let segs: Segment[] = [];
    try {
      segs = await api.transcribe({ job, path: m.path, start: c.inPoint, duration: span, lang, modelsDir: o.modelsDir });
    } finally {
      un();
    }
    const raw = segs
      .map((s) => ({ start: c.start + localAt(c, c.inPoint + s.start), end: Math.min(clipEnd(c), c.start + localAt(c, c.inPoint + s.end)), text: s.text }))
      .filter((s) => s.end - s.start > 0.05);
    const lines = tidyLines(raw, lang).map((l) => ({ ...l, end: Math.min(l.end, clipEnd(c)) }));
    const list = groups.get(lang) ?? [];
    for (const l of lines) list.push(...splitCue(l));
    groups.set(lang, list);
  }
  const byLang: Partial<Record<SpokenLang, Cue[]>> = {};
  let count = 0;
  for (const [lang, cues] of groups) {
    const done = settle(cues);
    if (!done.length) continue;
    byLang[lang] = done;
    count += done.length;
  }
  const langs = Object.keys(byLang) as SpokenLang[];
  if (!count) return { count: 0, langs: [] };

  // Optional translations of what was heard (other languages cannot be translated).
  for (let i = 0; i < o.targets.length; i++) {
    const to = o.targets[i];
    const merged: Cue[] = [...(byLang[to] ?? [])];
    for (const from of langs) {
      if (from === to || from === "auto") continue;
      o.onStage({ kind: "translate", index: i, total: o.targets.length, lang: to });
      const src = byLang[from]!;
      const texts = await api.translate(src.map((c) => c.text.replace(/\n/g, " ")), from, to, o.modelsDir);
      merged.push(...src.map((c, k) => ({ ...c, text: wrap(texts[k] ?? c.text) })));
    }
    if (merged.length) byLang[to] = settle(merged);
  }
  useEditor.getState().setSubtitleTracks(byLang);
  return { count, langs };
}

/** Builds the text clips of a subtitle track. */
export function cueClips(cues: Cue[], settings: Project["settings"], template?: Clip): Clip[] {
  const u = Math.min(settings.width, settings.height) / 1080;
  return cues.map((c) => ({
    id: uid("c"),
    kind: "text" as const,
    start: c.start,
    duration: Math.max(0.2, c.end - c.start),
    inPoint: 0,
    speed: 1,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    transform: template ? { ...template.transform } : { ...DEFAULT_TRANSFORM, y: settings.height * 0.36 },
    filters: { ...DEFAULT_FILTERS },
    text: template?.text
      ? { ...template.text, content: c.text }
      : { ...DEFAULT_TEXT, content: c.text, fontSize: 50 * u, bold: true, background: "#000000a8", shadow: false },
    transitionIn: null,
    effect: null,
  }));
}

// ---------------------------------------------------------------------------
// Short-video caption looks (idea from gyoridavid/short-video-maker, MIT):
// short uppercase pages or one word at a time, big condensed type.
// ---------------------------------------------------------------------------

export type CaptionLook = "classic" | "pages" | "words" | "box";
export const CAPTION_LOOKS: CaptionLook[] = ["classic", "pages", "words", "box"];
export type CaptionPlace = "top" | "center" | "bottom";

/** Re-splits cues into pages of at most `maxChars` (or `maxWords`) — time shared by length. */
export function pageCues(cues: Cue[], maxChars: number, maxWords = Infinity): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    const words = c.text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
    const pages: string[] = [];
    let cur: string[] = [];
    for (const w of words) {
      const next = [...cur, w].join(" ");
      if (cur.length && (next.length > maxChars || cur.length >= maxWords)) {
        pages.push(cur.join(" "));
        cur = [w];
      } else cur.push(w);
    }
    if (cur.length) pages.push(cur.join(" "));
    // Weight by characters, with a floor so one-letter words still get a readable moment.
    const weight = (s: string) => Math.max(3, s.length);
    const total = pages.reduce((n, s) => n + weight(s), 0) || 1;
    let t = c.start;
    for (const s of pages) {
      const d = ((c.end - c.start) * weight(s)) / total;
      out.push({ start: t, end: t + d, text: s });
      t += d;
    }
  }
  return out;
}

/** Joins back-to-back short pages into normal two-line cues (for returning to the classic look). */
export function mergeCues(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    const last = out[out.length - 1];
    const text = c.text.replace(/\s+/g, " ").trim();
    // A capitalised page starts a new sentence (original casing is kept in clip names), so it starts a new line too.
    const sentenceStart = /^[\p{Lu}]/u.test(text);
    if (last && !sentenceStart && c.start - last.end < 0.05 && last.text.length + 1 + text.length <= MAX_CHARS && !/[.!?…]$/.test(last.text)) {
      last.text = `${last.text} ${text}`;
      last.end = c.end;
    } else out.push({ start: c.start, end: c.end, text });
  }
  return out.map((c) => ({ ...c, text: wrap(c.text) }));
}

const CONDENSED = '"Bahnschrift Condensed", "Arial Narrow", Impact, sans-serif';

/** Rebuilds a subtitle track's clips in the chosen look and place. */
export function restyleSubtitleClips(clips: Clip[], look: CaptionLook, place: CaptionPlace, settings: Project["settings"], lang: string): Clip[] {
  const locale = lang === "tr" ? "tr" : "en"; // Turkish i → İ; Kurmanji and English i → I
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  // Upper-cased pages keep their original casing in `name` (unless the text was edited since).
  const original = (c: Clip) => {
    const content = c.text?.content ?? "";
    return c.name && c.name.toLocaleUpperCase(locale) === content ? c.name : content;
  };
  // Join earlier pages / words back into sentences first, so any look can follow any other.
  const cues: Cue[] = mergeCues(sorted.map((c) => ({ start: c.start, end: clipEnd(c), text: original(c).replace(/\n/g, " ") }))).map((c) => ({
    ...c,
    text: c.text.replace(/\n/g, " "),
  }));
  const u = Math.min(settings.width, settings.height) / 1080;
  const y = place === "top" ? -settings.height * 0.32 : place === "center" ? 0 : settings.height * 0.33;
  const base = sorted[0];
  const keep = { ...DEFAULT_TEXT, ...(base?.text ?? {}) };
  let next: Cue[];
  let style: Partial<Clip["text"] & object>;
  // No entry transition: back-to-back words would draw the previous one as a transition tail.
  const transition: Clip["transitionIn"] = null;
  switch (look) {
    case "classic":
      next = cues.map((c) => ({ ...c, text: wrap(c.text) }));
      style = { fontFamily: DEFAULT_TEXT.fontFamily, fontSize: 50 * u, bold: true, color: "#ffffff", background: "#000000a8", strokeWidth: 0, shadow: false, glow: null };
      break;
    case "pages":
      next = pageCues(cues, 20);
      style = { fontFamily: CONDENSED, fontSize: 96 * u, bold: true, color: "#ffffff", strokeColor: "#000000", strokeWidth: 5 * u, background: null, shadow: true, glow: null };
      break;
    case "words":
      next = pageCues(cues, 14, 1);
      style = { fontFamily: CONDENSED, fontSize: 130 * u, bold: true, color: "#ffe14d", strokeColor: "#000000", strokeWidth: 7 * u, background: null, shadow: true, glow: null };
      break;
    case "box":
      next = pageCues(cues, 20);
      style = { fontFamily: CONDENSED, fontSize: 84 * u, bold: true, color: "#ffffff", strokeWidth: 0, background: "#2563ebf0", shadow: false, glow: null };
      break;
  }
  const upper = look !== "classic";
  return next.map((c) => ({
    ...(base ? structuredClone(base) : cueClips([c], settings)[0]),
    id: uid("c"),
    start: c.start,
    duration: Math.max(0.12, c.end - c.start),
    transform: { ...(base?.transform ?? DEFAULT_TRANSFORM), y },
    name: upper ? c.text : undefined,
    text: { ...keep, ...style, align: "center", content: upper ? c.text.toLocaleUpperCase(locale) : c.text },
    transitionIn: transition,
    effect: null,
    fadeIn: 0,
    fadeOut: 0,
  }));
}

/** Which look a subtitle track currently has (best guess from its first clip). */
export function currentLook(clips: Clip[]): CaptionLook {
  const t = clips[0]?.text;
  if (!t || t.fontFamily !== CONDENSED) return "classic";
  if (t.background) return "box";
  return clips.every((c) => !(c.text?.content ?? "").includes(" ")) ? "words" : "pages";
}

/** "00:01:02,345" / "01:02.345" / "0:01:02.34" → seconds. */
function parseTime(s: string): number | null {
  const m = s.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const frac = m[4] ? Number(m[4]) / 10 ** m[4].length : 0;
  return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]) + frac;
}

/** Reads SRT, WebVTT or ASS/SSA subtitle text into cues. */
export function parseSubtitleFile(text: string, name: string): Cue[] {
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const cues: Cue[] = [];
  if (/\.(ass|ssa)$/i.test(name) || /^\[Script Info\]/m.test(src)) {
    // [Events] Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
    let fmt: string[] = [];
    for (const line of src.split("\n")) {
      if (/^Format:/i.test(line) && fmt.length === 0 && /Start/i.test(line)) fmt = line.slice(7).split(",").map((s) => s.trim().toLowerCase());
      if (!/^Dialogue:/i.test(line)) continue;
      const parts = line.slice(9).split(",");
      const iStart = fmt.indexOf("start");
      const iEnd = fmt.indexOf("end");
      const iText = fmt.indexOf("text");
      if (iStart < 0 || iEnd < 0 || iText < 0) continue;
      const a = parseTime(parts[iStart] ?? "");
      const b = parseTime(parts[iEnd] ?? "");
      const body = parts
        .slice(iText)
        .join(",")
        .replace(/\{[^}]*\}/g, "") // style overrides
        .replace(/\\N/gi, "\n")
        .trim();
      if (a !== null && b !== null && b > a && body) cues.push({ start: a, end: b, text: body });
    }
  } else {
    // SRT and WebVTT share the "a --> b" block layout.
    for (const block of src.split(/\n{2,}/)) {
      const lines = block.split("\n").filter((l) => l.trim());
      const ti = lines.findIndex((l) => l.includes("-->"));
      if (ti < 0) continue;
      const [a, b] = lines[ti].split("-->").map((x) => parseTime(x.trim().split(/\s+/)[0]));
      const body = lines
        .slice(ti + 1)
        .join("\n")
        .replace(/<[^>]+>/g, "") // <i>, <b>, <c.color>…
        .trim();
      if (a !== null && b !== null && b > a && body) cues.push({ start: a, end: b, text: body });
    }
  }
  return cues.sort((x, y) => x.start - y.start);
}

const pad = (n: number, w = 2) => String(Math.floor(n)).padStart(w, "0");
function srtTime(t: number) {
  const ms = Math.round(t * 1000);
  return `${pad(ms / 3600000)}:${pad((ms / 60000) % 60)}:${pad((ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/**
 * The track as SRT. With `range` (an export of part of the timeline) the times
 * are relative to its start, and lines outside it are left out: a line before
 * 0 made the muxer shift the whole MKV / WebM (picture included) later.
 * Blank lines are skipped (an empty cue breaks SRT readers).
 */
export function toSrt(track: Track, range?: [number, number]): string {
  const [r0, r1] = range ?? [0, Infinity];
  return [...track.clips]
    .sort((a, b) => a.start - b.start)
    .map((c) => ({ a: Math.max(c.start, r0) - r0, b: Math.min(clipEnd(c), r1) - r0, text: (c.text?.content ?? "").trim() }))
    .filter((c) => c.text && c.b - c.a > 0.01)
    .map((c, i) => `${i + 1}\n${srtTime(c.a)} --> ${srtTime(c.b)}\n${c.text}\n`)
    .join("\n");
}

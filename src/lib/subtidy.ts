/**
 * Cleans raw speech-recognition segments into tidy subtitle lines:
 * drops invented lines (sound tags, "thanks for watching"…), collapses the
 * repetition loops whisper falls into, fixes spacing and capitals, joins
 * fragments into sentences and keeps every line on screen long enough to read.
 *
 * Pure functions (no app imports) so they can be tested on their own.
 */

export interface Line {
  start: number;
  end: number;
  text: string;
}

/** Lines whisper is known to invent over music, silence or credits. */
const INVENTED: RegExp[] = [
  /altyaz[ıi]\s*(m\.?\s*k\.?|:)/i,
  /abone\s+ol/i,
  /izledi[ğg]iniz\s+i[çc]in\s+te[şs]ekk[üu]r/i,
  /thank(s| you)\s+for\s+watching/i,
  /subtitles?\s+(by|made)/i,
  /amara\.org/i,
  /www\.|https?:\/\//i,
  /^\s*(muzîk|müzik|music|muzik)\s*[.!]*\s*$/i,
];

/** Sound tags: [Müzik], (Alkış), *MUZE*, ♪…♪ */
const TAGS = /\[[^\]]*\]|\*[^*]*\*|♪[^♪]*♪|♪|\((?:[^)]*?(?:müzik|muzîk|music|alkış|applause|gül|laugh|sessiz|silence)[^)]*)\)/giu;
/** Time stamps the Kurmancî model sometimes writes ("1:12:24"). */
const STAMPS = /(?<![\p{L}\p{N}])\d{1,2}:\d{2}(?::\d{2})?(?![\p{L}\p{N}])/gu;

/** "şîk, şîk, şîk" → "şîk"; "bu kadar bir şey var. bu kadar bir şey var." → once. */
export function collapseRepeats(s: string): string {
  // Same word three or more times in a row.
  s = s.replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}'’]+)(?:[\s,.;:!?…-]+\1(?![\p{L}\p{N}])){2,}/giu, "$1");
  // Same phrase (2–8 words) twice or more in a row.
  for (let n = 8; n >= 2; n--) {
    const word = "[\\p{L}\\p{N}'’]+";
    const phrase = `(${word}(?:[\\s,;:-]+${word}){${n - 1}})`;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${phrase}[\\s,.;:!?…-]*(?:\\1(?![\\p{L}\\p{N}])[\\s,.;:!?…-]*)+`, "giu");
    // Keep the punctuation that closed the last repetition ("…modeli, bitene").
    s = s.replace(re, (m, p: string) => p + (/[,.;:!?…]$/.test(m.trim()) ? m.trim().slice(-1) : "") + " ");
  }
  return s;
}

/** Spacing around punctuation, no doubled marks. */
export function fixSpacing(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?…])/g, "$1")
    .replace(/([,;:!?…])(?=\p{L})/gu, "$1 ")
    // "1,8" and "10:30" stay as they are; "var,2" gets its space.
    .replace(/(?<=\p{L})([,;:!?…])(?=\p{N})/gu, "$1 ")
    .replace(/\.(?=\p{Lu})/gu, ". ")
    .replace(/([,.;:!?])\1+/g, "$1")
    .replace(/^[\s,.;:!?…-]+/, "")
    .replace(/\s*-\s*$/, "")
    .trim();
}

const upperFirst = (s: string, locale: string) => s.replace(/^(\P{L}*)(\p{L})/u, (_, a: string, b: string) => a + b.toLocaleUpperCase(locale));

/** Capital letter at the start of each sentence (Turkish i → İ). */
export function sentenceCase(s: string, lang: string): string {
  const locale = lang === "tr" ? "tr" : "en";
  return upperFirst(s, locale).replace(/([.!?…]\s+)(\p{Ll})/gu, (_, a: string, b: string) => a + b.toLocaleUpperCase(locale));
}

/** Text without tags, stamps, loops and invented lines ("" = drop it); not yet capitalised. */
function scrub(raw: string): string {
  const s = raw.replace(TAGS, " ").replace(STAMPS, " ");
  if (INVENTED.some((r) => r.test(s))) return "";
  const t = fixSpacing(collapseRepeats(fixSpacing(s)));
  return /\p{L}/u.test(t) ? t : "";
}

export function cleanText(raw: string, lang: string): string {
  const s = scrub(raw);
  return s && sentenceCase(s, lang);
}

const MAX_CHARS = 84;
const endsSentence = (s: string) => /[.!?…]["'”’)]*$/.test(s);
/** Seconds a line should stay up: ~17 characters a second, at least 1 s. */
const readTime = (s: string) => Math.max(1, s.length / 17);

/**
 * Raw segments (sorted, seconds) → tidy lines. Lines are not split here; long
 * ones are split later by the caller's layout rules.
 */
export function tidyLines(segs: Line[], lang: string): Line[] {
  const out: Line[] = [];
  for (const sg of [...segs].sort((a, b) => a.start - b.start)) {
    const text = scrub(sg.text);
    if (!text || sg.end - sg.start < 0.05) continue;
    const last = out[out.length - 1];
    // A repeated line (whisper loop across segments): just keep it up longer.
    if (last && last.text.toLocaleLowerCase().endsWith(text.toLocaleLowerCase()) && sg.start - last.end < 2) {
      last.end = Math.max(last.end, sg.end);
      continue;
    }
    // Join fragments of one sentence when they follow closely and stay short.
    if (last && !endsSentence(last.text) && sg.start - last.end < 0.6 && last.text.length + 1 + text.length <= MAX_CHARS) {
      last.text = fixSpacing(collapseRepeats(`${last.text} ${text}`));
      last.end = sg.end;
      continue;
    }
    out.push({ start: sg.start, end: sg.end, text });
  }
  // Readable timing: stretch short lines into the following silence.
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1]?.start ?? Infinity;
    const want = out[i].start + readTime(out[i].text);
    if (out[i].end < want) out[i].end = Math.min(want, next - 0.04);
  }
  // Capitals last, once fragments are whole sentences.
  return out.filter((l) => l.end - l.start > 0.05).map((l) => ({ ...l, text: sentenceCase(l.text, lang) }));
}

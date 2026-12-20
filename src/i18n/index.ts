import { create } from "zustand";
import en, { type MessageKey } from "./en";
import tr from "./tr";
import ku from "./ku";

export type Locale = "tr" | "ku" | "en";

export const LOCALES: { id: Locale; label: string; htmlLang: string }[] = [
  { id: "tr", label: "Türkçe", htmlLang: "tr" },
  { id: "ku", label: "Kurdî (Kurmancî)", htmlLang: "ku" },
  { id: "en", label: "English", htmlLang: "en" },
];

const dictionaries = { en, tr, ku };
const STORAGE_KEY = "kurgu.locale";

function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as Locale | null;
    if (saved && saved in dictionaries) return saved;
  } catch {
    /* storage unavailable */
  }
  const nav = (navigator.language || "en").toLowerCase();
  if (nav.startsWith("tr")) return "tr";
  if (nav.startsWith("ku") || nav.startsWith("kmr")) return "ku";
  return "en";
}

interface I18nState {
  locale: Locale;
  setLocale: (l: Locale) => void;
}

export const useI18n = create<I18nState>((set) => ({
  locale: initialLocale(),
  setLocale: (locale) => {
    try {
      localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      /* ignore */
    }
    document.documentElement.lang = LOCALES.find((l) => l.id === locale)?.htmlLang ?? locale;
    set({ locale });
  },
}));

export function translate(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  let s = dictionaries[locale][key] ?? en[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}

/** Hook returning a translator bound to the current locale (re-renders on change). */
export function useT() {
  const locale = useI18n((s) => s.locale);
  return (key: MessageKey, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

/** Non-React access, e.g. inside store actions. */
export const t = (key: MessageKey, vars?: Record<string, string | number>) =>
  translate(useI18n.getState().locale, key, vars);

export type { MessageKey };

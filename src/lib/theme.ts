import { create } from "zustand";

/** Colour themes. Each id maps to a `:root[data-theme=…]` block in styles.css. */
export const THEMES = [
  { id: "studio", swatch: ["#19191c", "#4f8cff"] },
  { id: "carbon", swatch: ["#141414", "#e9a23b"] },
  { id: "slate", swatch: ["#161b22", "#2fbfa8"] },
  { id: "violet", swatch: ["#19191c", "#8b7cf6"] },
  { id: "crimson", swatch: ["#191213", "#e5484d"] },
  { id: "emerald", swatch: ["#121a17", "#3ecf8e"] },
  { id: "sunset", swatch: ["#1a1613", "#f97316"] },
  { id: "oled", swatch: ["#000000", "#f2f2f2"] },
  { id: "light", swatch: ["#f6f7f9", "#2563eb"] },
  { id: "sand", swatch: ["#f4efe7", "#c2410c"] },
] as const;
export type ThemeId = (typeof THEMES)[number]["id"];

const KEY = "kurgu.theme";

function initial(): ThemeId {
  // Dev-only: `?theme=navy` for UI review.
  const q = import.meta.env.DEV ? new URLSearchParams(location.search).get("theme") : null;
  if (q && THEMES.some((t) => t.id === q)) return q as ThemeId;
  try {
    const v = localStorage.getItem(KEY);
    if (v && THEMES.some((t) => t.id === v)) return v as ThemeId;
  } catch {
    /* storage unavailable */
  }
  return "studio";
}

function apply(id: ThemeId) {
  if (id === "studio") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
}

export const useTheme = create<{ theme: ThemeId; setTheme: (t: ThemeId) => void }>((set) => ({
  theme: initial(),
  setTheme: (theme) => {
    apply(theme);
    try {
      localStorage.setItem(KEY, theme);
    } catch {
      /* storage unavailable */
    }
    set({ theme });
  },
}));

apply(useTheme.getState().theme);

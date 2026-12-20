import { create } from "zustand";

/**
 * In-app eyedropper: the preview turns into a colour picker until a pixel is
 * clicked (or Esc). Works everywhere (WebView2 and Android), unlike the
 * browser EyeDropper API. `hide` = clips left out of the sampled picture
 * (e.g. the text whose colour is being chosen, so its own letters are not picked).
 */
export interface EyedropRequest {
  hide: string[];
  onPick: (hex: string) => void;
}

interface EyedropState {
  active: EyedropRequest | null;
  start: (req: EyedropRequest) => void;
  cancel: () => void;
}

export const useEyedrop = create<EyedropState>((set) => ({
  active: null,
  start: (req) => set({ active: req }),
  cancel: () => set({ active: null }),
}));

export const toHex = (r: number, g: number, b: number) =>
  "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");

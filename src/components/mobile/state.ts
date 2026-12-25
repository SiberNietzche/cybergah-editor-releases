import { create } from "zustand";
import { useEditor } from "../../store/editor";
import { clipEnd, type Clip } from "../../types/project";
import type { MessageKey } from "../../i18n";
import type { InspectorPart } from "../Inspector";
import type { Tab } from "../LeftPanel";

/** What the bottom sheet shows: a library tab, some inspector sections, or the frame shapes. */
export type Sheet =
  | { kind: "library"; tab: Tab; title: MessageKey }
  | { kind: "edit"; parts: InspectorPart[]; title: MessageKey }
  | { kind: "ratio"; title: MessageKey };

interface MobileState {
  sheet: Sheet | null;
  /** The sheet covers most of the screen (long lists). */
  tall: boolean;
  /** Preview only, with a seek bar. */
  full: boolean;
  /** Tapping clips adds them to / removes them from the selection. */
  multi: boolean;
  /** Files are being copied in. */
  busy: boolean;
  open: (sheet: Sheet | null) => void;
}

export const useMobile = create<MobileState>((set) => ({
  sheet: null,
  tall: false,
  full: false,
  multi: false,
  busy: false,
  open: (sheet) => {
    if (sheet?.kind === "edit") showSelected();
    set({ sheet, tall: false });
  },
}));

export function findSelected(): Clip | null {
  const s = useEditor.getState();
  const id = s.selected[s.selected.length - 1];
  for (const t of s.project.tracks) for (const c of t.clips) if (c.id === id) return c;
  return null;
}

/** Moves the playhead onto the selected clip, so what is being edited is on screen. */
export function showSelected() {
  const c = findSelected();
  const s = useEditor.getState();
  if (!c) return;
  s.setPlaying(false);
  if (s.playhead >= c.start && s.playhead < clipEnd(c)) return;
  const frame = 1 / (s.project.settings.fps || 30);
  s.setPlayhead(s.playhead < c.start ? c.start : Math.max(c.start, clipEnd(c) - frame));
}

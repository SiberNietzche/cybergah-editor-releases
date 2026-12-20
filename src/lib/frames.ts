import { useEditor, type EditorState } from "../store/editor";
import type { Clip, Effect } from "../types/project";
import { clipEnd } from "../types/project";
import { srcAt } from "../engine/speed";

/**
 * Thumbnail path for what `clip` shows near the playhead (or its middle when
 * the playhead is elsewhere). Effect layers / colour clips use the visible
 * media under the playhead. Null when no picture is available.
 */
export function clipFramePath(s: EditorState, clip: Clip | undefined): string | null {
  let target = clip;
  if (!target || target.kind !== "media") target = mediaUnderPlayhead(s) ?? undefined;
  if (!target?.mediaId) return null;
  const media = s.project.media.find((m) => m.id === target!.mediaId);
  const thumbs = s.thumbs[target.mediaId];
  if (!media || !thumbs?.length) return null;
  if (media.kind === "image") return thumbs[0];
  const local = s.playhead >= target.start && s.playhead < clipEnd(target) ? s.playhead - target.start : target.duration / 2;
  const src = srcAt(target, local);
  const i = Math.min(thumbs.length - 1, Math.max(0, Math.floor((src / Math.max(0.01, media.duration)) * thumbs.length)));
  return thumbs[i];
}

/** Topmost visible picture clip at the playhead. */
export function mediaUnderPlayhead(s: EditorState): Clip | null {
  for (const tr of s.project.tracks) {
    if (tr.hidden || tr.kind === "audio") continue;
    for (const c of tr.clips) {
      if (c.kind !== "media" || s.playhead < c.start || s.playhead >= clipEnd(c)) continue;
      const m = s.project.media.find((x) => x.id === c.mediaId);
      if (m && m.kind !== "audio") return c;
    }
  }
  return null;
}

/** Clips a hover preview should act on: the selection, else the picture under the playhead. */
export function previewTargets(opts: { allowText?: boolean } = {}): string[] {
  const s = useEditor.getState();
  const ids: string[] = [];
  for (const tr of s.project.tracks) {
    if (tr.kind === "audio") continue;
    for (const c of tr.clips) {
      if (!s.selected.includes(c.id)) continue;
      if (c.kind === "text" && !opts.allowText) continue;
      ids.push(c.id);
    }
  }
  if (!ids.length) {
    const c = mediaUnderPlayhead(s);
    if (c) ids.push(c.id);
  }
  return ids;
}

/** Shows `apply` on the target clips in the main preview while hovering. */
export function hoverPreview(apply: ((c: Clip) => Clip) | null, opts?: { allowText?: boolean }): void {
  const s = useEditor.getState();
  if (!apply) {
    if (s.preview) s.setPreview(null);
    return;
  }
  const ids = previewTargets(opts);
  s.setPreview(ids.length ? { ids, apply: (c) => apply(c), since: performance.now() } : null);
}

/**
 * Hover preview of an effect that moves over time: the effect clock loops
 * through the clip while the picture stays at the playhead.
 */
export function hoverEffectPreview(effect: Effect | null, opts?: { allowText?: boolean }): void {
  const s = useEditor.getState();
  if (!effect) return hoverPreview(null);
  const ids = previewTargets(opts);
  if (!ids.length) return s.setPreview(null);
  s.setPreview({
    ids,
    animate: true,
    since: performance.now(),
    apply: (c, phase) => {
      const ph = useEditor.getState().playhead;
      const loop = Math.max(0.5, Math.min(c.duration, 3));
      // Shift the clip so its local effect time runs 0 → loop; drop its own
      // transition/fades so only the effect is shown.
      return { ...c, effect, start: ph - (phase % loop), duration: Math.max(c.duration, loop + 0.01), transitionIn: null, fadeIn: 0, fadeOut: 0 };
    },
  });
}

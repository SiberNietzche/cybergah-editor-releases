import { canPlaceOn, mainTrack, primaryClip, useEditor } from "../../store/editor";
import { useT, type MessageKey } from "../../i18n";
import { freezeFrame, pickToTimeline } from "../../lib/actions";
import { clipEnd, type Clip, type MediaItem, type Track } from "../../types/project";
import { useContextMenu, type MenuEntry } from "../ContextMenu";
import { Icon } from "../Icon";
import type { InspectorPart } from "../Inspector";
import type { Tab } from "../LeftPanel";
import { openSmartMenu } from "../SmartTools";
import { deleteItems, joinable, labelSwatches, openCoverMenu, runDetach, runJoin } from "../Timeline";
import { showSelected, useMobile } from "./state";

type Tr = ReturnType<typeof useT>;
interface Tool {
  icon: string;
  label: MessageKey;
  run: () => void;
  on?: boolean;
  danger?: boolean;
  disabled?: boolean;
}

const library = (tab: Tab, icon: string, label: MessageKey): Tool => ({ icon, label, run: () => useMobile.getState().open({ kind: "library", tab, title: label }) });
const edit = (parts: InspectorPart[], icon: string, label: MessageKey): Tool => ({ icon, label, run: () => useMobile.getState().open({ kind: "edit", parts, title: label }) });

export const pick = (what: "footage" | "overlay" | "sound") => pickToTimeline(what, (busy) => useMobile.setState({ busy }));

/** Selects the clip under the playhead (the footage first), so its tools appear. */
function selectHere(tr: Tr) {
  const s = useEditor.getState();
  const at = (t: Track) => t.clips.find((c) => s.playhead >= c.start - 1e-6 && s.playhead <= clipEnd(c) + 1e-6);
  const main = mainTrack(s.project);
  const hit = (main && at(main)) ?? s.project.tracks.map(at).find(Boolean);
  if (hit) s.select([hit.id]);
  else s.toast("info", tr("m.nothingHere"));
}

/** Nothing selected: what can be added, and what concerns the whole video. */
function rootTools(tr: Tr, empty: boolean, multi: boolean): Tool[] {
  const s = useEditor.getState();
  return [
    { icon: "split", label: "tab.edit", run: () => selectHere(tr), disabled: empty },
    library("media", "folder", "tab.media"),
    { icon: "music", label: "m.sound", run: () => void pick("sound") },
    library("text", "text", "tab.text"),
    { icon: "layout", label: "m.overlay", run: () => void pick("overlay") },
    library("elements", "sticker", "tab.elements"),
    library("effects", "sparkle", "tab.effects"),
    library("looks", "looks", "m.looks"),
    library("subtitles", "cc", "tab.subtitles"),
    library("transitions", "transition", "tab.transitions"),
    library("templates", "templates", "tab.templates"),
    { icon: "fit", label: "m.ratio", run: () => useMobile.getState().open({ kind: "ratio", title: "m.ratio" }) },
    library("colors", "palette", "tab.colors"),
    { icon: "image", label: "btn.cover", run: () => openCoverMenu(0, 0, tr), disabled: empty },
    { icon: "marker", label: "btn.marker", run: () => s.addMarker(), disabled: empty },
    { icon: "check", label: "m.multi", on: multi, run: () => useMobile.setState({ multi: !multi }), disabled: empty },
    { icon: "paste", label: "ctx.paste", run: () => s.paste(), disabled: !s.clipboard.length },
  ];
}

/** Moves the clip to another layer that takes it, or to a new one. */
function layerMenu(clip: Clip, track: Track, media: MediaItem | undefined, tr: Tr) {
  const s = useEditor.getState();
  const go = (id: string) => useEditor.getState().moveClips([clip.id], 0, id, clip.start);
  const fits = s.project.tracks.filter((t) => t.id !== track.id && t.kind === track.kind && !t.locked && canPlaceOn(t, clip, media));
  useContextMenu.getState().show(0, 0, [
    ...fits.map((t) => ({ label: t.name, icon: "layout", onSelect: () => go(t.id) })),
    {
      label: tr("m.newLayer"),
      icon: "plus",
      onSelect: () => {
        const had = new Set(useEditor.getState().project.tracks.map((t) => t.id));
        useEditor.getState().addTrack(track.kind);
        const made = useEditor.getState().project.tracks.find((t) => !had.has(t.id));
        if (made) go(made.id);
      },
    },
  ]);
}

/** Tools for the selected clip, the most used first. */
function clipTools(clip: Clip, track: Track, media: MediaItem | undefined, count: number, multi: boolean, tr: Tr): Tool[] {
  const s = () => useEditor.getState();
  const isMedia = clip.kind === "media";
  const sound = track.kind === "audio" || media?.kind === "audio";
  const video = isMedia && media?.kind === "video";
  const visual = !sound;
  const lock = track.locked;
  const picture = visual && clip.kind !== "effect" && clip.kind !== "text";
  const out: (Tool | false | undefined)[] = [
    clip.kind === "text" && edit(["text", "shape"], "text", "m.editText"),
    clip.kind === "color" && edit(["color"], "palette", "tab.colors"),
    {
      icon: "split",
      label: "btn.split",
      run: () => {
        const at = s().playhead;
        if (at <= clip.start + 0.03 || at >= clipEnd(clip) - 0.03) return s().toast("info", tr("m.splitHint"));
        s().splitAt();
      },
    },
    { icon: "trash", label: "btn.delete", danger: true, run: () => s().deleteSelected() },
    isMedia && media?.kind !== "image" ? edit(["timing", "ramp"], "slowmo", "m.speed") : edit(["timing"], "slowmo", "inspector.duration"),
    isMedia && media?.hasAudio && edit(["audio"], "volume", "btn.audio"),
    clip.kind === "text" && edit(["textAnim", "anim"], "templates", "m.animation"),
    visual && clip.kind !== "text" && clip.kind !== "effect" && edit(["anim"], "templates", "m.animation"),
    visual && edit(["effect"], "sparkle", "tab.effects"),
    visual && clip.kind !== "text" && library("looks", "looks", "m.looks"),
    visual && edit(["filters", "ctool"], "sliders", "m.adjust"),
    visual && clip.kind !== "effect" && edit(["transition"], "transition", "tab.transitions"),
    visual && clip.kind !== "effect" && edit(["transform"], "target", "inspector.transform"),
    visual && clip.kind !== "effect" && edit(["keys"], "marker", "m.keys"),
    isMedia && visual && edit(["fit", "layout"], "fill", "m.fit"),
    isMedia && visual && edit(["crop"], "crop", "inspector.crop"),
    picture && {
      icon: "rotate",
      label: "btn.rotate",
      run: () => s().updateSelected((c, t, m) => void (t.kind !== "audio" && m?.kind !== "audio" && (c.transform.rotation = (((Math.round(c.transform.rotation / 90) * 90 + 90) % 360) + 360) % 360))),
    },
    visual && clip.kind !== "effect" && edit(["zoom"], "zoomIn", "m.zoomMove"),
    visual && clip.kind !== "text" && edit(["mask"], "mask", "inspector.mask"),
    sound && isMedia && { icon: "sliders", label: "m.soundEditor", run: () => s().openAudioEditor(clip.id) },
    { icon: "copy", label: "btn.duplicate", run: () => s().duplicateSelected() },
    video && !sound && media?.hasAudio && clip.volume > 0 && { icon: "detach", label: "btn.detach", run: () => runDetach(tr) },
    video && !sound && { icon: "image", label: "m.freeze", run: () => (showSelected(), void freezeFrame(clip.id)) },
    isMedia && { icon: "tools", label: "btn.tools", run: () => openSmartMenu(0, 0, tr) },
    { icon: "layout", label: "m.layer", run: () => layerMenu(clip, track, media, tr) },
    { icon: "check", label: "m.multi", on: multi, run: () => useMobile.setState({ multi: !multi }) },
  ];
  const edits = out.filter((x): x is Tool => !!x).map((x) => (lock && x.label !== "m.multi" ? { ...x, disabled: true } : x));
  return [...edits, { icon: "more", label: "btn.more", run: () => moreMenu(clip, track, count, tr) }];
}

function moreMenu(clip: Clip, track: Track, count: number, tr: Tr) {
  const s = () => useEditor.getState();
  const lock = track.locked;
  const inside = s().playhead > clip.start && s().playhead < clipEnd(clip);
  const back =
    track.kind === "audio" &&
    s().project.tracks.some((t) => t.kind !== "audio" && t.clips.some((c) => c.mediaId === clip.mediaId && c.volume <= 0 && Math.abs(c.start - clip.start) < 0.05 && Math.abs(c.inPoint - clip.inPoint) < 0.05));
  const items: MenuEntry[] = [
    { label: tr("ctx.trimLeft"), icon: "trimLeft", disabled: lock || !inside, onSelect: () => s().trimToPlayhead("left") },
    { label: tr("ctx.trimRight"), icon: "trimRight", disabled: lock || !inside, onSelect: () => s().trimToPlayhead("right") },
    { label: tr("timeline.join"), icon: "join", disabled: lock || (!joinable(track, clip) && count < 2), onSelect: () => runJoin(tr) },
    ...(back ? [{ label: tr("audio.reattach"), icon: "join", disabled: lock, onSelect: () => s().reattachAudio(clip.id) && s().toast("success", tr("audio.reattached")) }] : []),
    "sep",
    { label: tr("ctx.copy"), icon: "copy", onSelect: () => s().toast("info", tr("ctx.copied", { count: s().copySelected() })) },
    { label: tr("ctx.paste"), icon: "paste", disabled: !s().clipboard.length, onSelect: () => s().paste() },
    { label: tr("btn.snap"), icon: "magnet", checked: s().snapping, onSelect: () => s().setSnapping(!s().snapping) },
    { label: tr("btn.autoRipple"), icon: "ripple", checked: s().autoRipple, onSelect: () => s().setAutoRipple(!s().autoRipple) },
    { label: tr(track.locked ? "track.unlock" : "track.lock"), icon: track.locked ? "unlock" : "lock", onSelect: () => s().updateTrack(track.id, { locked: !track.locked }) },
    labelSwatches(clip, tr),
    "sep",
    ...deleteItems(tr, lock),
  ];
  useContextMenu.getState().show(0, 0, items);
}

export function Toolbar() {
  const tr = useT();
  const clip = useEditor(primaryClip);
  const count = useEditor((s) => s.selected.length);
  const track = useEditor((s) => s.project.tracks.find((t) => t.clips.some((c) => c.id === clip?.id)));
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip?.mediaId));
  const empty = useEditor((s) => s.project.tracks.every((t) => !t.clips.length));
  useEditor((s) => s.clipboard.length);
  const multi = useMobile((s) => s.multi);
  const tools = clip && track ? clipTools(clip, track, media, count, multi, tr) : rootTools(tr, empty, multi);
  // A different kind of clip starts at the first tool; the same kind keeps its place.
  const kind = clip ? `${clip.kind}-${track?.kind}` : "root";
  return (
    <nav className="mb-bar">
      {clip && (
        <button type="button" className="mb-back" aria-label={tr("m.done")} onClick={() => (useMobile.setState({ multi: false }), useEditor.getState().select([]))}>
          <Icon name="stepBack" size={20} />
          {count > 1 && <b>{count}</b>}
        </button>
      )}
      <div className="mb-tools" key={kind}>
        {tools.map((x) => (
          <button key={x.label} type="button" className={`mb-tool ${x.on ? "on" : ""} ${x.danger ? "danger" : ""}`} disabled={x.disabled} aria-pressed={x.on} onClick={x.run}>
            <Icon name={x.icon} size={21} />
            <span>{tr(x.label)}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}

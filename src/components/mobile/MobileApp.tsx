import { useEffect, useRef, useState } from "react";
import { useEditor } from "../../store/editor";
import { LOCALES, useI18n, useT, type Locale, type MessageKey } from "../../i18n";
import { api, isTauri } from "../../lib/api";
import { openProject, saveProject } from "../../lib/actions";
import { keepAwake } from "../../lib/awake";
import { useBack } from "../../lib/back";
import { useConfirm } from "../../lib/confirm";
import { THEMES, useTheme } from "../../lib/theme";
import { useEyedrop } from "../../lib/eyedrop";
import { shortTime } from "../../lib/util";
import { projectDuration } from "../../types/project";
import { useContextMenu } from "../ContextMenu";
import { ASPECTS } from "../Dialogs";
import { Icon } from "../Icon";
import { Inspector } from "../Inspector";
import { PanelBody } from "../LeftPanel";
import { Preview } from "../Preview";
import { usePrefs } from "../Prefs";
import { useSmart } from "../SmartTools";
import { IconButton } from "../ui";
import { MobileTimeline } from "./MobileTimeline";
import { Toolbar, pick } from "./Toolbar";
import { useMobile } from "./state";
import "./mobile.css";

/** The phone's editor: picture, controls, timeline and one row of tools; panels open over the timeline. */
export function MobileApp() {
  const tr = useT();
  const sheet = useMobile((s) => s.sheet);
  const tall = useMobile((s) => s.tall);
  const full = useMobile((s) => s.full);
  const busy = useMobile((s) => s.busy);
  const empty = useEditor((s) => s.project.tracks.every((t) => !t.clips.length));
  const wide = useWide();
  const playing = useEditor((s) => s.playing);
  const duration = useEditor((s) => projectDuration(s.project));
  useEffect(() => keepAwake("play", playing), [playing]);
  // The end moved in front of the line (a clip was deleted): the line goes to the new end.
  useEffect(() => {
    if (useEditor.getState().playhead > duration) useEditor.setState({ playhead: duration });
  }, [duration]);

  const picked = useEditor((s) => s.selected.length > 0);
  useBack(picked, () => (useMobile.setState({ multi: false }), useEditor.getState().select([])), true);
  useBack(full, () => useMobile.setState({ full: false }));
  useBack(!!sheet, () => useMobile.getState().open(null));
  // The files go on being copied; only the wait is over.
  useBack(busy, () => useMobile.setState({ busy: false }));
  useBackForDialogs();
  useBackground();

  // Text just added from the library: go straight to typing it. Nothing selected: nothing to edit.
  useEffect(() => {
    const texts = () => new Set(useEditor.getState().project.tracks.flatMap((t) => t.clips.filter((c) => c.kind === "text").map((c) => c.id)));
    let known = texts();
    const offSheet = useMobile.subscribe((s, p) => void (s.sheet !== p.sheet && (known = texts())));
    const offEditor = useEditor.subscribe((s, p) => {
      const open = useMobile.getState().sheet;
      if (!open || s.selected === p.selected) return;
      if (open.kind === "edit" && !s.selected.length) return useMobile.getState().open(null);
      if (open.kind !== "library" || open.tab !== "text" || s.selected.length !== 1) return;
      const id = s.selected[0];
      if (!known.has(id) && texts().has(id)) useMobile.getState().open({ kind: "edit", parts: ["text", "shape"], title: "m.editText" });
    });
    return () => {
      offSheet();
      offEditor();
    };
  }, []);

  return (
    <div className={`mb ${wide ? "wide" : ""} ${full ? "full" : ""} ${tall && sheet ? "tall" : ""}`}>
      <TopBar />
      <div className="mb-stage">
        <Preview bare />
      </div>
      <Transport />
      <div className="mb-work">
        {empty ? <Start /> : <MobileTimeline />}
        {!empty && (
          <button type="button" className="mb-add" aria-label={tr("m.add")} onClick={() => void pick("footage")}>
            <Icon name="plus" size={22} />
          </button>
        )}
      </div>
      <Toolbar />
      {sheet && !full && <SheetView />}
      {busy && (
        <div className="mb-busy" role="status">
          <i />
          {tr("m.copying")}
        </div>
      )}
    </div>
  );
}

/** Held sideways. Judged by the screen: the keyboard makes the window itself wider than tall. */
function useWide() {
  const read = () => window.screen.width > window.screen.height;
  const [wide, setWide] = useState(read);
  useEffect(() => {
    const on = () => setWide(read());
    window.addEventListener("resize", on);
    window.screen.orientation?.addEventListener("change", on);
    return () => {
      window.removeEventListener("resize", on);
      window.screen.orientation?.removeEventListener("change", on);
    };
  }, []);
  return wide;
}

function useBackForDialogs() {
  const dialog = useEditor((s) => s.dialog);
  const sound = useEditor((s) => s.audioEditor);
  const menu = useContextMenu((s) => s.open);
  const drop = useEyedrop((s) => s.active);
  const smart = useSmart((s) => s.dialog);
  const ask = useConfirm((s) => s.current);
  const escape = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  // Dialogs listen for Escape and know when they must stay open (a running export).
  useBack(!!dialog, escape);
  useBack(!!smart, escape);
  useBack(!!sound, () => useEditor.getState().openAudioEditor(null));
  useBack(!!menu, () => useContextMenu.getState().hide());
  useBack(!!drop, () => useEyedrop.getState().cancel());
  useBack(!!ask, escape);
}

/** Leaving the app: stop playing (the decoders are taken away) and save what a killed app would lose. */
function useBackground() {
  useEffect(() => {
    const on = () => {
      if (document.visibilityState !== "hidden") return;
      const s = useEditor.getState();
      if (s.playing) s.setPlaying(false);
      if (isTauri() && s.dirty && usePrefs.getState().autosave) void api.autosaveWrite(s.project).catch(() => {});
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
}

/** Nothing on the timeline yet. */
function Start() {
  const tr = useT();
  return (
    <div className="mb-start">
      <button type="button" className="mb-start-main" onClick={() => void pick("footage")}>
        <Icon name="plus" size={26} />
        <b>{tr("m.start")}</b>
        <small>{tr("m.startHint")}</small>
      </button>
      <button type="button" className="mb-start-open" onClick={() => void openProject()}>
        <Icon name="folder" size={18} />
        {tr("m.openProject")}
      </button>
    </div>
  );
}

function TopBar() {
  const tr = useT();
  const name = useEditor((s) => s.project.name);
  const dirty = useEditor((s) => s.dirty);
  const empty = useEditor((s) => projectDuration(s.project) <= 0);
  const { openDialog, commit } = useEditor.getState();
  const [menu, setMenu] = useState(false);
  useBack(menu, () => setMenu(false));
  return (
    <header className="mb-top">
      <button type="button" className="mb-icon" aria-label={tr("m.menu")} aria-expanded={menu} onClick={() => setMenu(!menu)}>
        <Icon name="menu" size={22} />
      </button>
      <div className="mb-name">
        <input aria-label={tr("project.name")} value={name} onChange={(e) => commit((p) => void (p.name = e.target.value), "rename")} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} spellCheck={false} />
        {dirty && <i title={tr("project.unsaved")} />}
      </div>
      <button type="button" className="mb-export" disabled={empty} onClick={() => (useEditor.getState().setPlaying(false), openDialog("export"))}>
        {tr("menu.export")}
      </button>
      {menu && <Menu close={() => setMenu(false)} />}
    </header>
  );
}

function Menu({ close }: { close: () => void }) {
  const tr = useT();
  const { openDialog } = useEditor.getState();
  const locale = useI18n((s) => s.locale);
  const setLocale = useI18n((s) => s.setLocale);
  const theme = useTheme((s) => s.theme);
  const setTheme = useTheme((s) => s.setTheme);
  const item = (icon: string, label: string, run: () => unknown) => (
    <button
      type="button"
      onClick={() => {
        close();
        void run();
      }}
    >
      <Icon name={icon} size={20} />
      {label}
    </button>
  );
  return (
    <>
      <div className="mb-shade" onClick={close} />
      <div className="mb-menu">
        {item("file", tr("menu.new"), () => openDialog("newProject"))}
        {item("folder", tr("menu.open"), openProject)}
        {item("save", tr("menu.save"), () => saveProject())}
        {item("settings", tr("project.settings"), () => openDialog("projectSettings"))}
        <hr />
        <label>
          <Icon name="globe" size={20} />
          <select value={locale} onChange={(e) => setLocale(e.target.value as Locale)} aria-label={tr("menu.language")}>
            {LOCALES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <Icon name="palette" size={20} />
          <select value={theme} onChange={(e) => setTheme(e.target.value as typeof theme)} aria-label={tr("theme.label")}>
            {THEMES.map((t) => (
              <option key={t.id} value={t.id}>
                {tr(`theme.${t.id}` as MessageKey)}
              </option>
            ))}
          </select>
        </label>
        {item("sliders", tr("prefs.title"), () => openDialog("prefs"))}
        {item("book", tr("guide.title"), () => openDialog("guide"))}
        {item("info", tr("menu.about"), () => openDialog("about"))}
      </div>
    </>
  );
}

/** Undo / redo, time, play, full screen. */
function Transport() {
  const tr = useT();
  const playing = useEditor((s) => s.playing);
  const canUndo = useEditor((s) => s.past.length > 0);
  const canRedo = useEditor((s) => s.future.length > 0);
  const duration = useEditor((s) => projectDuration(s.project));
  const full = useMobile((s) => s.full);
  const fps = useEditor((s) => s.project.settings.fps) || 30;
  const { undo, redo, setPlaying } = useEditor.getState();
  /** Full screen: jump to a time; a frame step also stops the playback. */
  const jump = (label: MessageKey, path: string, to: () => number, stop = false) => (
    <button
      type="button"
      className="mb-jump"
      disabled={duration <= 0}
      aria-label={tr(label)}
      onClick={() => {
        const s = useEditor.getState();
        if (stop) s.setPlaying(false);
        s.setPlayhead(Math.min(duration, Math.max(0, to())));
      }}
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d={path} />
      </svg>
    </button>
  );
  const at = () => useEditor.getState().playhead;
  return (
    <div className="mb-transport">
      {full && <Seek duration={duration} />}
      {full && (
        <div className="mb-jumps back">
          {jump("player.start", "M6 5h2v14H6zM20 5v14L9 12z", () => 0)}
          {jump("player.back5", "M11 6v12L3 12zM21 6v12l-8-6z", () => at() - 5)}
          {jump("player.prevFrame", "M7 5h2v14H7zM19 5v14L10 12z", () => at() - 1 / fps, true)}
        </div>
      )}
      <Time duration={duration} />
      <button type="button" className="mb-play" disabled={duration <= 0} aria-label={tr(playing ? "player.pause" : "player.play")} onClick={() => setPlaying(!playing)}>
        <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d={playing ? "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" : "M8 5v14l11-7z"} />
        </svg>
      </button>
      {full && (
        <div className="mb-jumps fwd">
          {jump("player.nextFrame", "M15 5h2v14h-2zM5 5v14l9-7z", () => at() + 1 / fps, true)}
          {jump("player.fwd5", "M13 6v12l8-6zM3 6v12l8-6z", () => at() + 5)}
          {jump("player.end", "M16 5h2v14h-2zM4 5v14l11-7z", () => duration)}
        </div>
      )}
      <div className="mb-side">
        {!full && (
          <>
            <IconButton icon="undo" size={20} title={tr("menu.undo")} onClick={undo} disabled={!canUndo} className="mb-flat" />
            <IconButton icon="redo" size={20} title={tr("menu.redo")} onClick={redo} disabled={!canRedo} className="mb-flat" />
          </>
        )}
        <IconButton icon={full ? "close" : "fullscreen"} size={20} title={tr(full ? "player.exitFullscreen" : "player.fullscreen")} onClick={() => useMobile.setState({ full: !full })} className="mb-flat" />
      </div>
    </div>
  );
}

function Time({ duration }: { duration: number }) {
  // Tenths are enough to read, and keep this from redrawing on every frame.
  const at = useEditor((s) => Math.floor(s.playhead * 10 + 1e-6) / 10);
  return (
    <div className="mb-time">
      <b>
        {shortTime(Math.floor(at + 1e-6))}.{Math.floor((at % 1) * 10 + 1e-6)}
      </b>
      <span>/ {shortTime(duration)}</span>
    </div>
  );
}

function Seek({ duration }: { duration: number }) {
  const tr = useT();
  const at = useEditor((s) => s.playhead);
  const pct = duration > 0 ? (Math.min(at, duration) / duration) * 100 : 0;
  return (
    <input
      type="range"
      className="mb-seek"
      min={0}
      max={Math.max(0.01, duration)}
      step={0.01}
      value={Math.min(at, duration)}
      aria-label={tr("player.seek")}
      style={{ ["--pct" as string]: `${pct}%` }}
      onChange={(e) => {
        const s = useEditor.getState();
        if (s.playing) s.setPlaying(false);
        s.setPlayhead(Number(e.target.value));
      }}
    />
  );
}

/** The panel over the timeline. The picture above stays visible; pull the bar up for a taller one. */
function SheetView() {
  const tr = useT();
  const sheet = useMobile((s) => s.sheet)!;
  const tall = useMobile((s) => s.tall);
  const y0 = useRef<number | null>(null);
  const close = () => useMobile.getState().open(null);
  const key = sheet.kind === "library" ? sheet.tab : sheet.kind === "edit" ? sheet.parts.join() : "ratio";
  return (
    <section className="mb-sheet" role="dialog" aria-label={tr(sheet.title)}>
      <header
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          y0.current = e.clientY;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerUp={(e) => {
          if (y0.current === null) return;
          const dy = e.clientY - y0.current;
          y0.current = null;
          if (dy > 40) tall ? useMobile.setState({ tall: false }) : close();
          else if (dy < -30) useMobile.setState({ tall: true });
          else if (Math.abs(dy) < 6) useMobile.setState({ tall: !tall });
        }}
        onPointerCancel={() => (y0.current = null)}
      >
        <i />
        <h2>{tr(sheet.title)}</h2>
        <button type="button" className="mb-ok" aria-label={tr("m.done")} onClick={close}>
          <Icon name="check" size={22} />
        </button>
      </header>
      <div className={`mb-sheet-body ${sheet.kind}`} key={key}>
        {sheet.kind === "library" && <PanelBody tab={sheet.tab} />}
        {sheet.kind === "edit" && <Inspector only={sheet.parts} />}
        {sheet.kind === "ratio" && <Ratio />}
      </div>
    </section>
  );
}

/** Shape of the picture and its background colour; the resolution stays. */
function Ratio() {
  const tr = useT();
  const { width, height, background } = useEditor((s) => s.project.settings);
  const short = Math.min(width, height);
  return (
    <>
      <div className="mb-ratios">
        {ASPECTS.map((a) => {
          const k = short / Math.min(a.w, a.h);
          const w = Math.round((a.w * k) / 2) * 2;
          const h = Math.round((a.h * k) / 2) * 2;
          return (
            <button key={a.id} type="button" className={Math.abs(w / h - width / height) < 0.01 ? "on" : ""} onClick={() => useEditor.getState().commit((p) => void Object.assign(p.settings, { width: w, height: h }))}>
              <i style={{ aspectRatio: `${a.w}/${a.h}`, [a.w >= a.h ? "width" : "height"]: 34 }} />
              <b>{a.id}</b>
              <small>{tr(a.key)}</small>
            </button>
          );
        })}
      </div>
      <label className="mb-bg">
        {tr("project.background")}
        <input type="color" value={background.slice(0, 7)} onChange={(e) => useEditor.getState().commit((p) => void (p.settings.background = e.target.value), "bg")} />
      </label>
    </>
  );
}

import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEditor } from "./store/editor";
import { useI18n, useT, t } from "./i18n";
import { api, isTauri } from "./lib/api";
import { applyLoadedProject, confirmDiscard, importPaths, openProject, saveProject } from "./lib/actions";
import { TopBar } from "./components/TopBar";
import { LeftPanel } from "./components/LeftPanel";
import { Preview } from "./components/Preview";
import { Inspector } from "./components/Inspector";
import { Timeline, runDetach, runJoin } from "./components/Timeline";
import { ExportDialog } from "./components/ExportDialog";
import { AboutDialog, ConfirmHost, ProjectDialog, ShortcutsDialog, Toasts } from "./components/Dialogs";
import { GuideDialog } from "./components/Guide";
import { Icon } from "./components/Icon";
import { StatusBar } from "./components/StatusBar";
import { ContextMenu } from "./components/ContextMenu";
import { AudioEditor } from "./components/AudioEditor";
import { SmartDialogs } from "./components/SmartTools";
import { PrefsDialog, RestoreBanner, checkAutosave, usePrefs } from "./components/Prefs";
import { UpdateBanner, checkForUpdates } from "./components/Updates";
import { RelinkDialog } from "./components/RelinkDialog";
import { openProjectPath } from "./lib/actions";
import { clipPos, projectDuration, setClipPos } from "./types/project";
import { usePhone } from "./lib/phone";
import { PhoneDock } from "./components/PhoneDock";

export default function App() {
  const tr = useT();
  const dialog = useEditor((s) => s.dialog);
  const ffmpeg = useEditor((s) => s.ffmpeg);
  const [dropping, setDropping] = useState(false);
  const [timelineH, setTimelineH] = useState(() => Math.round(window.innerHeight * 0.36));
  const locale = useI18n((s) => s.locale);
  const phone = usePhone();

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // Startup: FFmpeg check + autosave recovery (in-app, per preference — no blocking dialog).
  useEffect(() => {
    if (!isTauri()) return;
    // On Android the first IPC calls can fail while the app is still starting:
    // keep asking until FFmpeg's status arrives instead of leaving it unknown.
    let timer = 0;
    const load = (attempt: number) =>
      api
        .ffmpegStatus()
        .then((s) => useEditor.getState().setFfmpeg(s))
        .catch(() => {
          if (attempt < 20) timer = window.setTimeout(() => load(attempt + 1), 500);
        });
    load(0);
    // Opened by double-clicking a .kurgu file: open it; otherwise offer the autosave.
    void api
      .startupFile()
      .catch(() => null)
      .then(async (f) => {
        if (f) await openProjectPath(f);
        else await checkAutosave();
      });
    // Newer version? Asked a little after start-up, in the installed app only.
    const updates = import.meta.env.PROD && usePrefs.getState().autoUpdate ? window.setTimeout(() => void checkForUpdates(false), 5000) : 0;
    return () => {
      clearTimeout(timer);
      clearTimeout(updates);
    };
  }, []);

  // Autosave a few seconds after the last change.
  useEffect(() => {
    if (!isTauri()) return;
    let timer: number | undefined;
    const unsub = useEditor.subscribe((s, prev) => {
      if (s.project === prev.project || !usePrefs.getState().autosave) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => api.autosaveWrite(useEditor.getState().project).catch(() => {}), 4000);
    });
    return () => (unsub(), clearTimeout(timer));
  }, []);

  // Window title.
  const name = useEditor((s) => s.project.name);
  const dirty = useEditor((s) => s.dirty);
  useEffect(() => {
    const title = `${dirty ? "● " : ""}${name} — ${t("app.name")}`;
    document.title = title;
    if (isTauri()) void getCurrentWindow().setTitle(title).catch(() => {});
  }, [name, dirty]);

  // Confirm before closing with unsaved changes.
  useEffect(() => {
    if (!isTauri()) return;
    const win = getCurrentWindow();
    const un = win.onCloseRequested(async (e) => {
      if (!useEditor.getState().dirty) return;
      e.preventDefault();
      if (await confirmDiscard(true)) await win.destroy();
    });
    return () => void un.then((f) => f());
  }, []);

  // OS file drag & drop.
  useEffect(() => {
    if (!isTauri()) return;
    const un = getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === "enter" || p.type === "over") setDropping(true);
      else if (p.type === "leave") setDropping(false);
      else if (p.type === "drop") {
        setDropping(false);
        const kurgu = p.paths.find((x) => x.toLowerCase().endsWith(".kurgu"));
        if (kurgu) {
          api.loadProject(kurgu).then((proj) => applyLoadedProject(proj, kurgu)).catch(() => {});
        } else {
          void importPaths(p.paths);
        }
      }
    });
    return () => void un.then((f) => f());
  }, []);

  useShortcuts();

  const timelineRef = useRef<HTMLDivElement>(null);
  const startResize = (e: React.PointerEvent) => {
    const sy = e.clientY;
    const h0 = timelineH;
    const move = (ev: PointerEvent) => setTimelineH(Math.max(160, Math.min(window.innerHeight - 260, h0 - (ev.clientY - sy))));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div className={phone ? "app phone" : "app"} style={phone ? undefined : { gridTemplateRows: `62px 1fr 12px ${timelineH}px 30px` }}>
      <TopBar />
      {phone ? (
        <>
          <main className="workspace">
            <Preview />
          </main>
          <div ref={timelineRef} className="timeline-wrap">
            <Timeline />
          </div>
          <PhoneDock />
        </>
      ) : (
        <>
          <main className="workspace">
            <LeftPanel />
            <Preview />
            <Inspector />
          </main>
          <div className="resizer" onPointerDown={startResize} role="separator" aria-orientation="horizontal" />
          <div ref={timelineRef} className="timeline-wrap">
            <Timeline />
          </div>
          <StatusBar />
        </>
      )}

      {ffmpeg && !ffmpeg.available && (
        <div className="banner error">
          <Icon name="alert" size={16} />
          {tr("ffmpeg.missing")}
        </div>
      )}
      {dropping && (
        <div className="drop-overlay">
          <Icon name="plus" size={42} />
          <p>{tr("media.drop")}</p>
        </div>
      )}
      {dialog === "export" && <ExportDialog />}
      {dialog === "newProject" && <ProjectDialog mode="new" />}
      {dialog === "projectSettings" && <ProjectDialog mode="settings" />}
      {dialog === "shortcuts" && <ShortcutsDialog />}
      {dialog === "about" && <AboutDialog />}
      {dialog === "guide" && <GuideDialog />}
      {dialog === "prefs" && <PrefsDialog />}
      {dialog === "relink" && <RelinkDialog />}
      <AudioEditor />
      <SmartDialogs />
      <RestoreBanner />
      <UpdateBanner />
      <ContextMenu />
      <ConfirmHost />
      <Toasts />
    </div>
  );
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = target.closest("input, textarea, select, [contenteditable]") && !(target as HTMLInputElement).type?.match(/range|checkbox|color/);
      const s = useEditor.getState();
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && key === "s") return e.preventDefault(), void saveProject(e.shiftKey);
      if (mod && key === "o") return e.preventDefault(), void openProject();
      if (mod && key === "e") return e.preventDefault(), s.openDialog("export");
      if (typing || s.dialog) return;
      if (mod && key === "z" && !e.shiftKey) return e.preventDefault(), s.undo();
      if (mod && (key === "y" || (key === "z" && e.shiftKey))) return e.preventDefault(), s.redo();
      if (mod && key === "d" && !e.shiftKey) return e.preventDefault(), s.duplicateSelected();
      if (mod && key === "b") return e.preventDefault(), s.splitAt();
      if (mod && key === "j") {
        e.preventDefault();
        return runJoin(t);
      }
      if (mod && e.shiftKey && key === "d") {
        e.preventDefault();
        return runDetach(t);
      }
      if (mod && key === "c") {
        const n = s.copySelected();
        if (n) s.toast("info", t("ctx.copied", { count: n }));
        return;
      }
      if (mod && key === "x") {
        if (s.copySelected()) s.deleteSelected();
        return;
      }
      if (mod && key === "v") return e.preventDefault(), s.paste();
      if (mod && key === "a") {
        e.preventDefault();
        return s.select(s.project.tracks.flatMap((t) => t.clips.map((c) => c.id)));
      }
      if (mod) return;

      // Alt + arrows: nudge the selected layer 1 px (Alt+Shift: 10 px) at the playhead.
      if (e.altKey && e.key.startsWith("Arrow") && s.selected.length === 1) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        const id = s.selected[0];
        s.updateClip(id, (c) => {
          const local = s.playhead - c.start;
          const p = clipPos(c, local);
          setClipPos(c, local, p.x + dx, p.y + dy);
        }, `nudge-${id}`);
        return;
      }

      const fps = s.project.settings.fps || 30;
      switch (e.key) {
        case " ":
          e.preventDefault();
          s.setPlaying(!s.playing);
          break;
        case "s":
        case "S":
        case "b":
          s.splitAt();
          break;
        case "q":
        case "Q":
          s.trimToPlayhead("left");
          break;
        case "w":
        case "W":
          s.trimToPlayhead("right");
          break;
        case "Delete":
        case "Backspace":
          // Shift does the opposite of the "close gaps" setting.
          s.deleteSelected(e.shiftKey ? !s.autoRipple : undefined);
          break;
        case "ArrowLeft":
          e.preventDefault();
          s.setPlaying(false);
          s.setPlayhead(s.playhead - (e.shiftKey ? 1 : 1 / fps));
          break;
        case "ArrowRight":
          e.preventDefault();
          s.setPlaying(false);
          s.setPlayhead(Math.min(projectDuration(s.project), s.playhead + (e.shiftKey ? 1 : 1 / fps)));
          break;
        case "Home":
          s.setPlayhead(0);
          break;
        case "End":
          s.setPlayhead(projectDuration(s.project));
          break;
        case "+":
        case "=":
          s.setZoom(s.zoom * 1.4);
          break;
        case "-":
          s.setZoom(s.zoom / 1.4);
          break;
        case "m":
        case "M":
          s.addMarker();
          break;
        case "Escape":
          s.select([]);
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

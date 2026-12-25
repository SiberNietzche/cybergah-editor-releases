import { useEffect, useRef, useState } from "react";
import { useEditor } from "../store/editor";
import { LOCALES, useI18n, useT, type Locale, type MessageKey } from "../i18n";
import { IconButton } from "./ui";
import { Icon } from "./Icon";
import { openProject, saveProject } from "../lib/actions";
import { THEMES, useTheme } from "../lib/theme";

function ThemePicker() {
  const tr = useT();
  const theme = useTheme((s) => s.theme);
  const setTheme = useTheme((s) => s.setTheme);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close, true);
    window.addEventListener("keydown", close, true);
    return () => {
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("keydown", close, true);
    };
  }, [open]);

  return (
    <div className="theme-picker" ref={ref}>
      <IconButton icon="palette" label={tr("theme.label")} title={tr("theme.label")} active={open} onClick={() => setOpen(!open)} />
      {open && (
        <div className="theme-pop" role="menu" aria-label={tr("theme.label")}>
          <div className="theme-pop-title">{tr("theme.label")}</div>
          {THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitemradio"
              aria-checked={theme === t.id}
              className={theme === t.id ? "on" : ""}
              onClick={() => setTheme(t.id)}
            >
              <span className="theme-swatch" style={{ background: `linear-gradient(135deg, ${t.swatch[0]} 55%, ${t.swatch[1]} 55%)` }} />
              <span>{tr(`theme.${t.id}` as MessageKey)}</span>
              {theme === t.id && <Icon name="check" size={14} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function TopBar() {
  const tr = useT();
  const name = useEditor((s) => s.project.name);
  const dirty = useEditor((s) => s.dirty);
  const canUndo = useEditor((s) => s.past.length > 0);
  const canRedo = useEditor((s) => s.future.length > 0);
  const { undo, redo, openDialog, commit } = useEditor.getState();
  const locale = useI18n((s) => s.locale);
  const setLocale = useI18n((s) => s.setLocale);

  return (
    <header className="topbar">
      <div className="brand" title={tr("app.name")}>
        <img src="/cybergah-logo.png" alt="cybergah" className="brand-logo" />
        <span className="brand-name">{tr("app.name")}</span>
      </div>
      <nav className="menu">
        <div className="key-group">
          <IconButton icon="file" label={tr("btn.new")} title={tr("menu.new")} onClick={() => openDialog("newProject")} />
          <IconButton icon="folder" label={tr("btn.open")} title={`${tr("menu.open")} (Ctrl+O)`} onClick={openProject} />
          <IconButton icon="save" label={tr("btn.save")} title={`${tr("menu.save")} (Ctrl+S)`} onClick={() => saveProject()} />
        </div>
        <div className="key-group">
          <IconButton icon="undo" label={tr("btn.undo")} title={`${tr("menu.undo")} (Ctrl+Z)`} onClick={undo} disabled={!canUndo} />
          <IconButton icon="redo" label={tr("btn.redo")} title={`${tr("menu.redo")} (Ctrl+Y)`} onClick={redo} disabled={!canRedo} />
        </div>
      </nav>

      <div className="project-title">
        <input
          aria-label={tr("project.name")}
          value={name}
          onChange={(e) => commit((p) => void (p.name = e.target.value), "rename")}
          spellCheck={false}
        />
        {dirty && <span className="dirty-dot" title={tr("project.unsaved")} />}
        <IconButton icon="settings" label={tr("btn.settings")} title={tr("project.settings")} onClick={() => openDialog("projectSettings")} />
      </div>

      <div className="topbar-right">
        <label className="lang" title={tr("menu.language")}>
          <Icon name="globe" size={16} />
          <select value={locale} onChange={(e) => setLocale(e.target.value as Locale)} aria-label={tr("menu.language")}>
            {LOCALES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
        <div className="key-group">
          <ThemePicker />
          <IconButton icon="sliders" label={tr("btn.prefs")} title={tr("prefs.title")} onClick={() => openDialog("prefs")} />
          <IconButton icon="keyboard" label={tr("btn.shortcuts")} title={tr("menu.shortcuts")} onClick={() => openDialog("shortcuts")} />
          <IconButton icon="book" label={tr("btn.guide")} title={tr("guide.title")} onClick={() => openDialog("guide")} />
          <IconButton icon="info" label={tr("btn.about")} title={tr("menu.about")} onClick={() => openDialog("about")} />
        </div>
        <button type="button" className="btn primary export-btn" onClick={() => openDialog("export")} title={`${tr("menu.export")} (Ctrl+E)`}>
          <Icon name="export" size={20} />
          <span className="btn-label">{tr("menu.export")}</span>
        </button>
      </div>
    </header>
  );
}

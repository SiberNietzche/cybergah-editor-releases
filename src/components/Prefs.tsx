import { create } from "zustand";
import { useEditor } from "../store/editor";
import { useT } from "../i18n";
import { Modal } from "./ui";
import { Icon } from "./Icon";
import { api, isTauri } from "../lib/api";
import { isAndroid } from "../lib/phone";
import { applyLoadedProject } from "../lib/actions";
import type { Project } from "../types/project";
import { CheckUpdatesButton } from "./Updates";

/** App preferences (kept in this browser profile). */
export interface Prefs {
  /** What to do with the unsaved session found at start-up. */
  restore: "ask" | "always" | "never";
  autosave: boolean;
  /** Look for a newer version at start-up. */
  autoUpdate: boolean;
}

const KEY = "kurgu.prefs";
const DEFAULTS: Prefs = { restore: "ask", autosave: true, autoUpdate: true };

function load(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return DEFAULTS;
  }
}

export const usePrefs = create<Prefs & { set: (p: Partial<Prefs>) => void }>((set, get) => ({
  ...load(),
  set: (p) => {
    set(p);
    const { set: _omit, ...rest } = { ...get(), ...p };
    try {
      localStorage.setItem(KEY, JSON.stringify(rest));
    } catch {
      /* storage unavailable */
    }
  },
}));

/** The recovered session waiting for an answer (shown as an in-app banner). */
const useRestore = create<{ project: Project | null; set: (p: Project | null) => void }>((set) => ({
  project: null,
  set: (project) => set({ project }),
}));

/**
 * Start-up: look for the autosaved session. Depending on the preference it is
 * restored right away, offered in a banner inside the app, or ignored —
 * there is no blocking dialog before the editor opens.
 */
export async function checkAutosave() {
  if (!isTauri()) return;
  const pref = usePrefs.getState().restore;
  if (pref === "never") return;
  const p = await api.autosaveRead().catch(() => null);
  if (!p || !p.tracks.some((tr) => tr.clips.length)) return;
  if (pref === "always") {
    await applyLoadedProject(p, null);
    useEditor.setState({ dirty: true });
  } else {
    useRestore.getState().set(p);
  }
}

export function RestoreBanner() {
  const tr = useT();
  const project = useRestore((s) => s.project);
  // Never over an open window: it hid the export's progress.
  const covered = useEditor((s) => !!s.dialog);
  if (!project || covered) return null;
  const dismiss = () => useRestore.getState().set(null);
  return (
    <div className="restore-banner" role="status">
      <Icon name="reset" size={16} />
      <span>{tr("prefs.restoreFound", { name: project.name })}</span>
      <button
        type="button"
        className="btn primary"
        onClick={async () => {
          dismiss();
          await applyLoadedProject(project, null);
          useEditor.setState({ dirty: true });
        }}
      >
        {tr("prefs.restoreNow")}
      </button>
      <button type="button" className="btn" onClick={dismiss}>
        {tr("prefs.ignore")}
      </button>
      <button
        type="button"
        className="link-btn"
        onClick={() => {
          usePrefs.getState().set({ restore: "never" });
          dismiss();
        }}
      >
        {tr("prefs.neverAsk")}
      </button>
      <button type="button" className="link-btn" onClick={() => useEditor.getState().openDialog("prefs")}>
        {tr("prefs.title")}…
      </button>
    </div>
  );
}

export function PrefsDialog() {
  const tr = useT();
  const prefs = usePrefs();
  const close = () => useEditor.getState().openDialog(null);
  return (
    <Modal title={tr("prefs.title")} onClose={close} width={460}>
      <div className="prefs">
        <h3 className="panel-subtitle">{tr("prefs.restore")}</h3>
        {(["ask", "always", "never"] as const).map((v) => (
          <label key={v} className="ae-toggle">
            <input type="radio" name="restore" checked={prefs.restore === v} onChange={() => prefs.set({ restore: v })} />
            <span>
              <b>{tr(`prefs.restore.${v}`)}</b>
              <small>{tr(`prefs.restore.${v}Hint`)}</small>
            </span>
          </label>
        ))}
        <h3 className="panel-subtitle">{tr("prefs.saving")}</h3>
        <label className="ae-toggle">
          <input type="checkbox" checked={prefs.autosave} onChange={(e) => prefs.set({ autosave: e.target.checked })} />
          <span>
            <b>{tr("prefs.autosave")}</b>
            <small>{tr("prefs.autosaveHint")}</small>
          </span>
        </label>
        {/* On the phone the store updates the app. */}
        {!isAndroid && (isTauri() || import.meta.env.DEV) && (
          <>
            <h3 className="panel-subtitle">{tr("update.title")}</h3>
            <label className="ae-toggle">
              <input type="checkbox" checked={prefs.autoUpdate} onChange={(e) => prefs.set({ autoUpdate: e.target.checked })} />
              <span>
                <b>{tr("update.auto")}</b>
                <small>{tr("update.autoHint")}</small>
              </span>
            </label>
            <CheckUpdatesButton />
          </>
        )}
      </div>
      <div className="modal-actions">
        <button type="button" className="btn primary" onClick={close}>
          {tr("common.close")}
        </button>
      </div>
    </Modal>
  );
}

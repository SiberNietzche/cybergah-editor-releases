import { create } from "zustand";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { useEditor } from "../store/editor";
import { t, useT } from "../i18n";
import { isTauri } from "../lib/api";
import { confirmDiscard } from "../lib/actions";
import { Icon } from "./Icon";

/**
 * Signed automatic updates (tauri-plugin-updater). The app asks the public releases
 * repo for `latest.json`; a newer version is offered in a banner and installed only
 * when the user agrees. The installer is verified against the public key built into
 * the app (tauri.conf.json), so a tampered download is refused. Desktop only.
 */
type Status = "idle" | "checking" | "available" | "downloading" | "none" | "error";

interface UpdateState {
  status: Status;
  update: Update | null;
  /** 0..1 while downloading (null = size unknown). */
  progress: number | null;
  dismissed: boolean;
}

const useUpdate = create<UpdateState>(() => ({ status: "idle", update: null, progress: null, dismissed: false }));

const supported = () => isTauri() && !/Android/i.test(navigator.userAgent);

/** Asks for a newer version. `manual`: the user pressed the button, so say what happened. */
export async function checkForUpdates(manual = false) {
  if (!supported()) {
    if (manual) useEditor.getState().toast("error", t("update.unsupported"));
    return;
  }
  const { status } = useUpdate.getState();
  if (status === "checking" || status === "downloading") return;
  useUpdate.setState({ status: "checking" });
  try {
    const update = await check({ timeout: 20000 });
    if (update) {
      useUpdate.setState({ status: "available", update, dismissed: false });
    } else {
      useUpdate.setState({ status: "none", update: null });
      if (manual) useEditor.getState().toast("success", t("update.upToDate", { version: __APP_VERSION__ }));
    }
  } catch (e) {
    useUpdate.setState({ status: "error" });
    // A start-up check stays quiet (offline, GitHub unreachable…).
    if (manual) useEditor.getState().toast("error", `${t("update.failed")}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Downloads, verifies and installs the offered update, then restarts the app. */
async function installUpdate() {
  const { update } = useUpdate.getState();
  if (!update) return;
  // The installer closes the app: unsaved work is saved (or knowingly dropped) first.
  if (!(await confirmDiscard(true))) return;
  let total = 0;
  let got = 0;
  useUpdate.setState({ status: "downloading", progress: 0 });
  try {
    await update.downloadAndInstall((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        got += ev.data.chunkLength;
        useUpdate.setState({ progress: total > 0 ? Math.min(1, got / total) : null });
      }
    });
    await relaunch();
  } catch (e) {
    useUpdate.setState({ status: "available" });
    useEditor.getState().toast("error", `${t("update.failed")}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The "new version" banner at the top of the window. */
export function UpdateBanner() {
  const tr = useT();
  const { status, update, progress, dismissed } = useUpdate();
  if (!update || dismissed || (status !== "available" && status !== "downloading")) return null;
  const notes = update.body?.trim();
  return (
    <div className="restore-banner update-banner" role="status">
      <Icon name="export" size={16} />
      <span>
        {tr("update.available", { version: update.version })}
        {notes && <small className="update-notes">{notes}</small>}
      </span>
      {status === "downloading" ? (
        <span className="update-progress" role="progressbar" aria-valuenow={Math.round((progress ?? 0) * 100)} aria-valuemin={0} aria-valuemax={100}>
          {progress === null ? tr("update.downloading") : `${tr("update.downloading")} ${Math.round(progress * 100)}%`}
        </span>
      ) : (
        <>
          <button type="button" className="btn primary" onClick={() => void installUpdate()}>
            {tr("update.install")}
          </button>
          <button type="button" className="btn" onClick={() => useUpdate.setState({ dismissed: true })}>
            {tr("update.later")}
          </button>
        </>
      )}
    </div>
  );
}

/** "Check for updates" button (About and Preferences). */
export function CheckUpdatesButton() {
  const tr = useT();
  const status = useUpdate((s) => s.status);
  // Shown in the dev demo too, for the guide's screenshots.
  if (!supported() && !import.meta.env.DEV) return null;
  return (
    <button type="button" className="btn" disabled={status === "checking" || status === "downloading"} onClick={() => void checkForUpdates(true)}>
      {status === "checking" ? tr("update.checking") : tr("update.check")}
    </button>
  );
}

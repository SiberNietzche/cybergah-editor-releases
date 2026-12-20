import { useState } from "react";
import { useEditor } from "../store/editor";
import { useT } from "../i18n";
import { Modal } from "./ui";
import { Icon } from "./Icon";
import { pickRelink } from "../lib/actions";

/**
 * Media whose files are gone (moved, renamed, deleted): pick the new file for
 * each. Clips keep their place and settings; files with the same name in the
 * chosen folder are found automatically.
 */
export function RelinkDialog() {
  const tr = useT();
  const missing = useEditor((s) => s.missing);
  const media = useEditor((s) => s.project.media);
  const [busy, setBusy] = useState<string | null>(null);
  const close = () => useEditor.getState().openDialog(null);
  const items = media.filter((m) => missing.includes(m.id));

  return (
    <Modal title={tr("relink.title")} onClose={close} width={560}>
      <div className="relink">
        {items.length === 0 ? (
          <p className="relink-done">
            <Icon name="check" size={18} /> {tr("relink.allFound")}
          </p>
        ) : (
          <>
            <p className="field-hint">{tr("relink.hint", { count: items.length })}</p>
            <ul className="relink-list">
              {items.map((m) => {
                const clips = useEditor.getState().project.tracks.reduce((n, t) => n + t.clips.filter((c) => c.mediaId === m.id).length, 0);
                return (
                  <li key={m.id}>
                    <Icon name={m.kind === "audio" ? "music" : m.kind === "image" ? "image" : "video"} size={18} />
                    <div className="relink-info">
                      <strong>{m.name}</strong>
                      <small title={m.path}>{m.path}</small>
                      <small>{tr("relink.clips", { count: clips })}</small>
                    </div>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy !== null}
                      onClick={async () => {
                        setBusy(m.id);
                        const n = await pickRelink(m.id);
                        setBusy(null);
                        if (n) useEditor.getState().toast("success", tr("relink.done", { count: n }));
                      }}
                    >
                      <Icon name="folder" size={15} /> {busy === m.id ? "…" : tr("relink.button")}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={close}>
            {items.length ? tr("relink.later") : tr("common.close")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

import { useEffect, useRef, useState } from "react";
import { CheckUpdatesButton } from "./Updates";
import { useConfirm } from "../lib/confirm";
import { useEditor } from "../store/editor";
import { useI18n, useT, type MessageKey } from "../i18n";
import { PRIVACY_DATE, PRIVACY_PHONE } from "../guide/privacy-phone";
import { isAndroid } from "../lib/phone";
import { Modal, Segmented } from "./ui";
import { newProject } from "../lib/actions";
import { Icon } from "./Icon";
import { SocialLinks } from "./Social";

export const ASPECTS: { id: string; key: MessageKey; w: number; h: number }[] = [
  { id: "16:9", key: "aspect.landscape", w: 1920, h: 1080 },
  { id: "9:16", key: "aspect.portrait", w: 1080, h: 1920 },
  { id: "1:1", key: "aspect.square", w: 1080, h: 1080 },
  { id: "4:5", key: "aspect.vertical45", w: 1080, h: 1350 },
  { id: "21:9", key: "aspect.cinema", w: 2560, h: 1080 },
];

export function ProjectDialog({ mode }: { mode: "new" | "settings" }) {
  const tr = useT();
  const project = useEditor((s) => s.project);
  const close = () => useEditor.getState().openDialog(null);
  const initial = ASPECTS.find((a) => a.w / a.h === project.settings.width / project.settings.height)?.id ?? "16:9";
  const [name, setName] = useState(mode === "new" ? tr("project.untitled") : project.name);
  const [aspect, setAspect] = useState(mode === "new" ? "16:9" : initial);
  const [quality, setQuality] = useState<"720" | "1080" | "2160">(
    mode === "new" ? "1080" : Math.min(project.settings.width, project.settings.height) >= 2160 ? "2160" : Math.min(project.settings.width, project.settings.height) <= 720 ? "720" : "1080",
  );
  const [fps, setFps] = useState(mode === "new" ? 30 : project.settings.fps);
  const [bg, setBg] = useState(mode === "new" ? "#000000" : project.settings.background);

  const a = ASPECTS.find((x) => x.id === aspect)!;
  const k = Number(quality) / Math.min(a.w, a.h);
  const width = Math.round((a.w * k) / 2) * 2;
  const height = Math.round((a.h * k) / 2) * 2;

  const apply = async () => {
    if (mode === "new") {
      if (await newProject(name, { width, height, fps, background: bg })) close();
    } else {
      useEditor.getState().commit((p) => {
        p.name = name;
        p.settings = { width, height, fps, background: bg };
      });
      close();
    }
  };

  return (
    <Modal
      title={tr(mode === "new" ? "menu.new" : "project.settings")}
      onClose={close}
      width={560}
      footer={
        <div className="modal-actions">
          <button type="button" className="btn" onClick={close}>
            {tr("common.cancel")}
          </button>
          <button type="button" className="btn primary" onClick={apply}>
            {tr(mode === "new" ? "common.create" : "common.apply")}
          </button>
        </div>
      }
    >
      <div className="field">
        <label>{tr("project.name")}</label>
        <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </div>
      <div className="field">
        <label>{tr("project.aspect")}</label>
        <div className="aspect-grid">
          {ASPECTS.map((x) => (
            <button key={x.id} type="button" className={`aspect ${aspect === x.id ? "on" : ""}`} onClick={() => setAspect(x.id)}>
              <span className="shape" style={{ aspectRatio: `${x.w}/${x.h}` }} />
              <strong>{x.id}</strong>
              <small>{tr(x.key)}</small>
            </button>
          ))}
        </div>
      </div>
      <div className="field">
        <label>{tr("project.resolution")}</label>
        <Segmented
          value={quality}
          onChange={setQuality}
          options={[
            { value: "720", label: "720p" },
            { value: "1080", label: "1080p" },
            { value: "2160", label: "4K" },
          ]}
        />
        <span className="hint">
          {width}×{height}
        </span>
      </div>
      <div className="field">
        <label>{tr("project.fps")}</label>
        <Segmented
          value={String(fps)}
          onChange={(v) => setFps(Number(v))}
          options={[24, 25, 30, 50, 60].map((f) => ({ value: String(f), label: String(f) }))}
        />
      </div>
      <div className="field row">
        <label>{tr("project.background")}</label>
        <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
      </div>
    </Modal>
  );
}

export function ShortcutsDialog() {
  const tr = useT();
  const rows: [string, MessageKey][] = [
    ["Space", "shortcuts.playPause"],
    ["S / Ctrl+B", "shortcuts.split"],
    ["Ctrl+J", "timeline.join"],
    ["Q / W", "shortcuts.trim"],
    ["Del / Shift+Del", "shortcuts.delete"],
    ["Ctrl+C / Ctrl+V", "shortcuts.copyPaste"],
    ["Ctrl+Z / Ctrl+Y", "shortcuts.undoRedo"],
    ["Ctrl+S", "shortcuts.save"],
    ["Ctrl+D", "shortcuts.duplicate"],
    ["Ctrl+E", "shortcuts.export"],
    ["← / →", "shortcuts.frame"],
    ["Shift+← / →", "shortcuts.second"],
    ["Home / End", "shortcuts.homeEnd"],
    ["+ / − / Alt+Wheel", "shortcuts.zoom"],
    [tr("shortcuts.rightClick"), "shortcuts.context"],
  ];
  return (
    <Modal title={tr("shortcuts.title")} onClose={() => useEditor.getState().openDialog(null)}>
      <table className="shortcuts">
        <tbody>
          {rows.map(([k, l]) => (
            <tr key={k}>
              <td>
                {k.split(" / ").map((p, i) => (
                  <span key={i}>
                    {i > 0 && " / "}
                    <kbd>{p}</kbd>
                  </span>
                ))}
              </td>
              <td>{tr(l)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}

export function AboutDialog() {
  const tr = useT();
  const locale = useI18n((s) => s.locale);
  /** Phone: the legal texts open inside the dialog (Google Play asks for them in the app). */
  const [legal, setLegal] = useState<"privacy" | "licenses" | null>(null);
  const ffmpeg = useEditor((s) => s.ffmpeg);
  if (legal)
    return (
      <Modal title={legal === "privacy" ? PRIVACY_PHONE[locale].title : tr("about.licenses")} onClose={() => setLegal(null)}>
        <LegalText what={legal} />
      </Modal>
    );
  return (
    <Modal title={tr("menu.about")} onClose={() => useEditor.getState().openDialog(null)}>
      <div className="about">
        <img src="/cybergah-logo.png" alt="cybergah" className="about-logo" />
        <h3 className="about-name">{tr("app.name")}</h3>
        <p className="muted small">v{__APP_VERSION__}</p>
        <CheckUpdatesButton />
        <p>{tr("about.text")}</p>
        <SocialLinks />
        <p className="muted">{tr("about.license")}</p>
        {isAndroid && (
          <div className="about-legal">
            <button type="button" className="btn" onClick={() => setLegal("privacy")}>
              {PRIVACY_PHONE[locale].title}
            </button>
            <button type="button" className="btn" onClick={() => setLegal("licenses")}>
              {tr("about.licenses")}
            </button>
          </div>
        )}
        <p className="muted small">{ffmpeg?.version ?? tr("ffmpeg.missing")}</p>
      </div>
    </Modal>
  );
}

function LegalText({ what }: { what: "privacy" | "licenses" }) {
  const locale = useI18n((s) => s.locale);
  const [text, setText] = useState("");
  useEffect(() => {
    if (what !== "licenses") return;
    let live = true;
    void Promise.all(["licenses", "gpl-3.0"].map((f) => fetch(`/legal/${f}.txt`).then((r) => r.text()))).then((t) => live && setText(t.join("\n\n")));
    return () => {
      live = false;
    };
  }, [what]);
  if (what === "licenses") return <pre className="legal">{text}</pre>;
  return (
    <div className="legal">
      <p className="muted small">{PRIVACY_DATE}</p>
      {PRIVACY_PHONE[locale].body.map((l) => (l.startsWith("## ") ? <h4 key={l}>{l.slice(3)}</h4> : <p key={l}>{l}</p>))}
    </div>
  );
}

/** In-app replacement for native message boxes (unsaved changes, remove media…). */
export function ConfirmHost() {
  const req = useConfirm((s) => s.current);
  const firstRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!req) return;
    firstRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        req.resolve(req.cancelId);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [req]);
  if (!req) return null;
  // The recommended (primary) button gets focus so Enter confirms it.
  const focusId = req.buttons.find((b) => b.tone === "primary")?.id ?? req.buttons[req.buttons.length - 1]?.id;
  return (
    <div className="modal-backdrop confirm-backdrop" onMouseDown={(e) => e.target === e.currentTarget && req.resolve(req.cancelId)}>
      <div className="modal confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-msg">
        <div className="confirm-body">
          <span className={`confirm-icon ${req.icon ?? "warning"}`}>
            <Icon name={req.icon === "info" ? "info" : "alert"} size={22} />
          </span>
          <div className="confirm-text">
            <h2 id="confirm-title">{req.title}</h2>
            <p id="confirm-msg">{req.message}</p>
            {req.detail && <p className="confirm-detail">{req.detail}</p>}
          </div>
        </div>
        <footer className="confirm-actions">
          {req.buttons.map((b) => (
            <button
              key={b.id}
              ref={b.id === focusId ? firstRef : undefined}
              type="button"
              className={`btn ${b.tone === "primary" ? "primary" : b.tone === "danger" ? "danger" : ""}`}
              onClick={() => req.resolve(b.id)}
            >
              {b.label}
            </button>
          ))}
        </footer>
      </div>
    </div>
  );
}

export function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} onClick={() => useEditor.getState().dismissToast(t.id)}>
          <Icon name={t.kind === "error" ? "alert" : t.kind === "success" ? "check" : "info"} size={16} />
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}

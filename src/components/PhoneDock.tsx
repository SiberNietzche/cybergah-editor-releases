import { useEffect, useState } from "react";
import { useT, type MessageKey } from "../i18n";
import { useEditor } from "../store/editor";
import { Icon } from "./Icon";
import { Inspector } from "./Inspector";
import { PANEL_TABS, PanelBody, type Tab } from "./LeftPanel";

type Sheet = Tab | "edit";

/** Phone layout: a bottom tab bar whose tabs open the library panels and the
 *  inspector in a sheet that slides up over the timeline. */
export function PhoneDock() {
  const tr = useT();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const hasSel = useEditor((s) => s.selected.length === 1);

  // Selecting nothing while the inspector is open leaves nothing to edit.
  useEffect(() => {
    if (sheet === "edit" && !hasSel) setSheet(null);
  }, [hasSel, sheet]);

  // Android's back button goes back in the WebView history: an open sheet adds a
  // history entry, so "back" closes the sheet instead of leaving the app.
  const open = sheet !== null;
  useEffect(() => {
    if (!open) return;
    history.pushState({ phoneSheet: true }, "");
    const onPop = () => setSheet(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") history.back();
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("keydown", onKey);
      // Closed from the UI: drop the entry we added.
      if (history.state?.phoneSheet) history.back();
    };
  }, [open]);

  const toggle = (id: Sheet) => setSheet((cur) => (cur === id ? null : id));
  const titleKey: MessageKey = sheet === "edit" ? "tab.edit" : (PANEL_TABS.find((x) => x.id === sheet)?.label ?? "tab.media");

  return (
    <div className="phone-dock-wrap">
      {sheet && (
        <div className="phone-sheet" role="dialog" aria-label={tr(titleKey)}>
          <div className="phone-sheet-head">
            <span className="grip" aria-hidden="true" />
            <b>{tr(titleKey)}</b>
            <button type="button" className="phone-sheet-close" aria-label={tr("common.close")} onClick={() => setSheet(null)}>
              <Icon name="close" size={18} />
            </button>
          </div>
          <div className={`phone-sheet-body ${sheet === "edit" ? "edit" : "panel-content"}`}>
            {sheet === "edit" ? <Inspector /> : <PanelBody tab={sheet} />}
          </div>
        </div>
      )}
      <nav className="phone-dock" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={sheet === "edit"}
          className={`${sheet === "edit" ? "on" : ""} ${hasSel ? "ready" : ""}`}
          disabled={!hasSel}
          onClick={() => toggle("edit")}
        >
          <Icon name="sliders" size={20} />
          <span>{tr("tab.edit")}</span>
        </button>
        {PANEL_TABS.map((x) => (
          <button key={x.id} type="button" role="tab" aria-selected={sheet === x.id} className={sheet === x.id ? "on" : ""} onClick={() => toggle(x.id)}>
            <Icon name={x.icon} size={20} />
            <span>{tr(x.label)}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

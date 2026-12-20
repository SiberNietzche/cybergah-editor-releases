import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { Icon } from "./Icon";

export interface MenuItem {
  label: string;
  icon?: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Shows a check mark (radio-style choices). */
  checked?: boolean;
  onSelect: () => void;
}

/** A row of colour dots (clip labels); `null` = no colour. */
export interface MenuSwatches {
  swatches: (string | null)[];
  current?: string | null;
  label: string;
  onPick: (color: string | null) => void;
}

export type MenuEntry = MenuItem | MenuSwatches | "sep";

interface MenuState {
  open: null | { x: number; y: number; items: MenuEntry[] };
  show: (x: number, y: number, items: MenuEntry[]) => void;
  hide: () => void;
}

export const useContextMenu = create<MenuState>((set) => ({
  open: null,
  show: (x, y, items) => set({ open: { x, y, items } }),
  hide: () => set({ open: null }),
}));

/** Single app-wide context menu; keyboard navigable, closes on outside click / Esc. */
export function ContextMenu() {
  const open = useContextMenu((s) => s.open);
  const hide = useContextMenu((s) => s.hide);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });

  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setPos({
      x: Math.min(open.x, window.innerWidth - r.width - 8),
      y: Math.min(open.y, window.innerHeight - r.height - 8),
    });
    ref.current.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) hide();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return hide();
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", hide);
    };
  }, [open, hide]);

  if (!open) return null;
  return (
    <div className="context-menu" role="menu" ref={ref} style={{ left: pos.x || open.x, top: pos.y || open.y }}>
      {open.items.map((item, i) =>
        item === "sep" ? (
          <div key={i} className="cm-sep" role="separator" />
        ) : "swatches" in item ? (
          <div key={i} className="cm-swatches" role="group" aria-label={item.label}>
            <span className="cm-icon" />
            {item.swatches.map((c) => (
              <button
                key={c ?? "none"}
                type="button"
                className={`cm-swatch ${c === (item.current ?? null) ? "on" : ""} ${c ? "" : "none"}`}
                style={c ? { background: c } : undefined}
                title={c ? item.label : "—"}
                onClick={() => {
                  hide();
                  item.onPick(c);
                }}
              />
            ))}
          </div>
        ) : (
          <button
            key={i}
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={item.checked}
            className={`${item.danger ? "danger" : ""} ${item.checked ? "checked" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              hide();
              item.onSelect();
            }}
          >
            <span className="cm-icon">{item.checked ? <Icon name="check" size={15} /> : item.icon && <Icon name={item.icon} size={15} />}</span>
            <span className="cm-label">{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        ),
      )}
    </div>
  );
}

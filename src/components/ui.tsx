import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { isPhone } from "../lib/phone";

export function IconButton({
  icon,
  title,
  onClick,
  active,
  disabled,
  size = 18,
  className = "",
  label,
}: {
  icon: string;
  title: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  active?: boolean;
  disabled?: boolean;
  size?: number;
  className?: string;
  /** Short name shown under the icon. */
  label?: string;
}) {
  return (
    <button
      type="button"
      className={`icon-btn ${label ? "labeled" : ""} ${active ? "active" : ""} ${className}`}
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={size} />
      {label && <span className="btn-label">{label}</span>}
    </button>
  );
}

/** Labelled slider with numeric readout; double-click the label to reset. */
export function Slider({
  label,
  value,
  min,
  max,
  step = 0.01,
  onChange,
  format,
  defaultValue,
  unit = "",
  parse,
  maxInput,
  onOver,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
  defaultValue?: number;
  unit?: string;
  /** Reads typed text back into a value, for readouts `format` can't be inverted from (null = ignore). */
  parse?: (text: string) => number | null;
  /** Highest value the number box accepts, when typing past the slider's end makes sense. */
  maxInput?: number;
  /** Called when a typed number was above the highest accepted value and got cut to it. */
  onOver?: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = format ? format(value) : String(Math.round(value * 100) / 100);
  return (
    <div className="field slider">
      <label
        title={defaultValue !== undefined ? "↺" : undefined}
        onDoubleClick={() => defaultValue !== undefined && onChange(defaultValue)}
      >
        {label}
      </label>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ ["--pct" as string]: `${((value - min) / (max - min)) * 100}%` }}
      />
      <input
        className="num"
        value={text ?? shown + unit}
        inputMode={min >= 0 ? "decimal" : undefined}
        placeholder={shown}
        // A finger can't easily replace the old number (typing 10 into 0.00 gave 100.00):
        // on a phone the box starts empty, and left empty it changes nothing.
        onFocus={() => setText(isPhone() ? "" : shown)}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          const typed = text ?? "";
          let v: number | null;
          if (parse) v = parse(typed);
          else {
            // Typed numbers are in the readout's units (e.g. "50" on a volume shown as % means 0.5).
            const n = readNumber(typed);
            const [a, b] = readoutScale(format, min, max);
            v = n === null ? null : (n - b) / a;
          }
          if (v !== null && Number.isFinite(v)) {
            onChange(Math.min(maxInput ?? max, Math.max(min, v)));
            if (v > (maxInput ?? max) + 0.01) onOver?.();
          }
          setText(null);
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </div>
  );
}

/** First number in a readout or typed text: "−12", "+3 dB", "150%", "0,5". */
export function readNumber(s: string): number | null {
  const m = s.replace(/\u2212/g, "-").replace(",", ".").match(/[-+]?\d*\.?\d+/);
  return m ? parseFloat(m[0]) : null;
}

/**
 * The readout as a linear map of the value, shown = a·v + b, found by probing `format` at the ends
 * of the range (100 for percentages, 400 for the temperature readout…). Identity when the readout
 * isn't a plain linear number.
 */
export function readoutScale(format: ((v: number) => string) | undefined, min: number, max: number): [number, number] {
  if (!format || !(max > min)) return [1, 0];
  const n1 = readNumber(format(min));
  const n2 = readNumber(format(max));
  if (n1 === null || n2 === null || n1 === n2) return [1, 0];
  let a = (n2 - n1) / (max - min);
  // The probes are rounded readouts: snap the factor to a round number when it is that close.
  const r = Math.round(a);
  if (r !== 0 && Math.abs(a - r) / Math.abs(r) < 0.02) a = r;
  let b = n1 - a * min;
  if (Math.abs(b) < Math.abs(a) * (max - min) * 0.01) b = 0;
  // Check the middle too, so a readout that isn't linear falls back to plain numbers.
  const mid = readNumber(format((min + max) / 2));
  const want = a * ((min + max) / 2) + b;
  if (mid === null || Math.abs(mid - want) > Math.max(1, Math.abs(a) * (max - min) * 0.02)) return [1, 0];
  return [a, b];
}

export function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className={`section ${open ? "open" : ""}`}>
      <header>
        <button type="button" className="section-toggle" onClick={() => setOpen(!open)}>
          <span className="chev">▸</span>
          {title}
        </button>
        {action}
      </header>
      {open && <div className="section-body">{children}</div>}
    </section>
  );
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 480,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    ref.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} style={{ width }} tabIndex={-1} ref={ref}>
        <header>
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="×">
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: ReactNode; title?: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map((o) => (
        <button
          type="button"
          key={o.value}
          role="radio"
          aria-checked={o.value === value}
          title={o.title}
          className={o.value === value ? "on" : ""}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

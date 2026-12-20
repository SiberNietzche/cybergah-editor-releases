/** Elements tab: animated elements drawn in code, and Lottie file import. */
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { useEditor } from "../store/editor";
import { ELEMENTS, paintElement, type AnimatedElement, type ElementOpts } from "../engine/elements";
import { addAnimatedElement, addLottie } from "../lib/animated";
import { isTauri } from "../lib/api";

const THUMB = 96;
const STILL = 0.35;

function ElementCard({ el, opts, busy, onAdd }: { el: AnimatedElement; opts: ElementOpts; busy: boolean; onAdd: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState(false);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const side = Math.round(THUMB * dpr);
    if (cv.width !== side) cv.width = cv.height = side;
    const ctx = cv.getContext("2d")!;
    if (!hover) {
      paintElement(ctx, el, side, STILL, opts);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      paintElement(ctx, el, side, STILL + (now - t0) / 1000 / el.duration, opts);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [el, opts, hover]);
  return (
    <button
      type="button"
      className={`anim-el${busy ? " busy" : ""}`}
      disabled={busy}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
      onClick={onAdd}
    >
      <canvas ref={ref} style={{ width: THUMB, height: THUMB }} aria-hidden="true" />
    </button>
  );
}

export function AnimatedElementsSection({ color }: { color: string }) {
  const tr = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const opts: ElementOpts = { color, labels: { subscribe: tr("element.subscribeLabel"), subscribed: tr("element.subscribedLabel") } };
  // A new object each render would restart every card's animation.
  const key = `${color}|${opts.labels.subscribe}|${opts.labels.subscribed}`;
  const stable = useStable(key, opts);

  const run = async (id: string, job: () => Promise<boolean>) => {
    const s = useEditor.getState();
    if (!isTauri()) return s.toast("error", tr("element.desktopOnly"));
    setBusy(id);
    setProgress(0);
    try {
      const ok = await job();
      if (ok) s.toast("success", tr("sticker.added"));
    } catch (e) {
      s.toast("error", `${tr("element.failed")}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section>
      <h3 className="panel-subtitle">{tr("element.title")}</h3>
      <p className="lib-hint">{tr("element.hint")}</p>
      {busy && (
        <div className="anim-el-progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
      <div className="anim-el-grid">
        {ELEMENTS.map((el) => (
          <div key={el.id} className="anim-el-cell" title={tr(`element.${el.id}` as MessageKey)}>
            <ElementCard el={el} opts={stable} busy={busy !== null} onAdd={() => void run(el.id, () => addAnimatedElement(el.id, stable, setProgress))} />
            <span className="anim-el-name">{tr(`element.${el.id}` as MessageKey)}</span>
          </div>
        ))}
      </div>
      <button type="button" className="btn lottie-btn" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
        {tr("element.lottie")}
      </button>
      <p className="lib-hint">{tr("element.lottieHint")}</p>
      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void run("lottie", () => addLottie(f, setProgress));
        }}
      />
    </section>
  );
}

function useStable<T>(key: string, value: T): T {
  const ref = useRef<{ key: string; value: T } | null>(null);
  if (!ref.current || ref.current.key !== key) ref.current = { key, value };
  return ref.current.value;
}

// Feeds the pointer position to the glass buttons'
// highlight (see glass.css). One listener for the whole app.
const SEL = ".icon-btn, .btn, .play-btn, .rail button, .lang, .add-track, .tgl";

document.addEventListener(
  "pointermove",
  (e) => {
    const el = (e.target as Element | null)?.closest?.(SEL) as HTMLElement | null;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty("--mx", `${(((e.clientX - r.left) / r.width) * 100).toFixed(1)}%`);
    el.style.setProperty("--my", `${(((e.clientY - r.top) / r.height) * 100).toFixed(1)}%`);
  },
  { passive: true },
);

/**
 * Animated elements: short looping graphics drawn in code (hearts, confetti,
 * sparkles, arrows, a subscribe button, countdown…). The Elements tab plays them
 * live; adding one renders its frames and encodes a transparent WebM sticker.
 *
 * `draw` paints one frame on a square canvas of side `S` at loop phase
 * `t` ∈ [0, 1); the last frame flows into the first.
 */

export interface ElementOpts {
  color: string;
  /** Texts a few elements show (already translated). */
  labels: { subscribe: string; subscribed: string };
}

export interface AnimatedElement {
  id: string;
  /** Loop length in seconds. */
  duration: number;
  draw: (ctx: CanvasRenderingContext2D, S: number, t: number, o: ElementOpts) => void;
}

const TAU = Math.PI * 2;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const easeOut = (x: number) => 1 - (1 - clamp01(x)) ** 3;
const easeInOut = (x: number) => {
  x = clamp01(x);
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
};
const backOut = (x: number) => {
  x = clamp01(x);
  const c = 1.9;
  return 1 + (c + 1) * (x - 1) ** 3 + c * (x - 1) ** 2;
};
/** 0→1 over [a, b]. */
const span = (t: number, a: number, b: number) => clamp01((t - a) / (b - a));
const frac = (x: number) => x - Math.floor(x);
/** Deterministic pseudo-random in [0, 1). */
const rnd = (i: number, k = 0) => frac(Math.sin(i * 127.1 + k * 311.7 + 7.3) * 43758.5453);

const PALETTE = ["#ff3b6b", "#ffd400", "#3ddc84", "#2f9bff", "#b45cff", "#ff8a00"];

function heartPath(ctx: CanvasRenderingContext2D, x: number, y: number, s: number) {
  ctx.beginPath();
  ctx.moveTo(x, y + s * 0.3);
  ctx.bezierCurveTo(x, y, x - s * 0.5, y - s * 0.05, x - s * 0.5, y + s * 0.28);
  ctx.bezierCurveTo(x - s * 0.5, y + s * 0.55, x - s * 0.2, y + s * 0.72, x, y + s * 0.9);
  ctx.bezierCurveTo(x + s * 0.2, y + s * 0.72, x + s * 0.5, y + s * 0.55, x + s * 0.5, y + s * 0.28);
  ctx.bezierCurveTo(x + s * 0.5, y - s * 0.05, x, y, x, y + s * 0.3);
  ctx.closePath();
}

function star4(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4 - Math.PI / 2;
    const rr = i % 2 ? r * 0.22 : r;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** Strokes the first `p` (0..1) of a polyline. */
function partialLine(ctx: CanvasRenderingContext2D, pts: [number, number][], p: number) {
  if (p <= 0 || pts.length < 2) return;
  let total = 0;
  const seg: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    seg.push(d);
    total += d;
  }
  let left = total * clamp01(p);
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length && left > 0; i++) {
    const d = seg[i - 1];
    const k = Math.min(1, left / d);
    ctx.lineTo(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k);
    left -= d;
  }
  ctx.stroke();
}

/** Points of a slightly wobbly, hand-drawn ellipse (a bit more than one turn). */
function scribbleEllipse(cx: number, cy: number, rx: number, ry: number): [number, number][] {
  const pts: [number, number][] = [];
  const n = 90;
  for (let i = 0; i <= n; i++) {
    const a = -2.4 + (i / n) * (TAU + 0.5);
    const w = 1 + 0.04 * Math.sin(a * 3 + 1) + 0.03 * (i / n);
    pts.push([cx + Math.cos(a) * rx * w, cy + Math.sin(a) * ry * w]);
  }
  return pts;
}

/** Draw on over [0, 0.45], hold, fade over [0.8, 1]. */
const drawOn = (t: number) => ({ p: easeInOut(span(t, 0.03, 0.45)), a: 1 - span(t, 0.8, 0.97) });

function glow(ctx: CanvasRenderingContext2D, color: string, blur: number) {
  ctx.shadowColor = color;
  ctx.shadowBlur = blur;
}

export const ELEMENTS: AnimatedElement[] = [
  {
    id: "hearts",
    duration: 3,
    draw(ctx, S, t, o) {
      for (let i = 0; i < 9; i++) {
        const ph = frac(t + i / 9);
        const x = S * (0.2 + 0.6 * rnd(i)) + Math.sin((ph + rnd(i, 1)) * TAU) * S * 0.05;
        const y = S * (1.02 - ph * 1.05);
        const s = S * (0.1 + 0.08 * rnd(i, 2)) * (0.6 + 0.4 * easeOut(ph * 4));
        ctx.globalAlpha = Math.min(1, ph * 6) * (1 - span(ph, 0.65, 1));
        ctx.fillStyle = i % 3 === 2 ? "#ffffff" : o.color;
        heartPath(ctx, x, y - s * 0.45, s);
        ctx.fill();
      }
    },
  },
  {
    id: "heart-pop",
    duration: 1.6,
    draw(ctx, S, t, o) {
      const c = S / 2;
      const grow = backOut(span(t, 0, 0.3)) * (1 - 0.08 * Math.sin(span(t, 0.3, 0.6) * Math.PI));
      const a = 1 - span(t, 0.78, 0.98);
      ctx.globalAlpha = a;
      glow(ctx, o.color, S * 0.06);
      ctx.fillStyle = o.color;
      const s = S * 0.5 * grow;
      heartPath(ctx, c, c - s * 0.45, s);
      ctx.fill();
      ctx.shadowBlur = 0;
      // Bits flying out
      const q = easeOut(span(t, 0.08, 0.6));
      ctx.globalAlpha = a * (1 - span(t, 0.4, 0.7));
      for (let i = 0; i < 10; i++) {
        const ang = (i / 10) * TAU + 0.3;
        const r = S * (0.22 + 0.22 * q);
        ctx.fillStyle = PALETTE[i % PALETTE.length];
        ctx.beginPath();
        ctx.arc(c + Math.cos(ang) * r, c + Math.sin(ang) * r, S * 0.022 * (1 - q * 0.6), 0, TAU);
        ctx.fill();
      }
    },
  },
  {
    id: "confetti",
    duration: 3,
    draw(ctx, S, t) {
      for (let i = 0; i < 46; i++) {
        const ph = frac(t + rnd(i, 3));
        const x = S * rnd(i) + Math.sin((ph * 2 + rnd(i, 1)) * TAU) * S * 0.04;
        const y = S * (-0.08 + ph * 1.16);
        const w = S * (0.025 + 0.02 * rnd(i, 4));
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate((ph * 3 + rnd(i, 5)) * TAU);
        ctx.scale(1, Math.cos((ph * 4 + rnd(i, 6)) * TAU));
        ctx.fillStyle = PALETTE[i % PALETTE.length];
        ctx.fillRect(-w / 2, -w * 0.3, w, w * 0.6);
        ctx.restore();
      }
    },
  },
  {
    id: "sparkles",
    duration: 2,
    draw(ctx, S, t, o) {
      glow(ctx, o.color, S * 0.03);
      for (let i = 0; i < 9; i++) {
        const ph = frac(t + rnd(i, 2));
        const k = Math.sin(ph * Math.PI) ** 2;
        const x = S * (0.12 + 0.76 * rnd(i));
        const y = S * (0.12 + 0.76 * rnd(i, 1));
        ctx.fillStyle = i % 2 ? "#ffffff" : o.color;
        ctx.globalAlpha = k;
        star4(ctx, x, y, S * (0.04 + 0.06 * rnd(i, 3)) * k);
        ctx.fill();
      }
    },
  },
  {
    id: "burst",
    duration: 1.4,
    draw(ctx, S, t, o) {
      const c = S / 2;
      const p = easeOut(span(t, 0, 0.7));
      ctx.strokeStyle = o.color;
      ctx.lineCap = "round";
      ctx.lineWidth = S * 0.035 * (1 - p * 0.7);
      ctx.globalAlpha = 1 - span(t, 0.45, 0.8);
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * TAU;
        const r0 = S * (0.08 + 0.32 * p);
        const r1 = S * (0.14 + 0.34 * easeOut(span(t, 0, 0.45)));
        if (r1 <= r0) continue;
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * r0, c + Math.sin(a) * r0);
        ctx.lineTo(c + Math.cos(a) * r1, c + Math.sin(a) * r1);
        ctx.stroke();
      }
      ctx.globalAlpha = 1 - span(t, 0.2, 0.6);
      ctx.lineWidth = S * 0.02;
      ctx.beginPath();
      ctx.arc(c, c, S * 0.05 + S * 0.38 * easeOut(span(t, 0, 0.6)), 0, TAU);
      ctx.stroke();
    },
  },
  {
    id: "arrow",
    duration: 1.2,
    draw(ctx, S, t, o) {
      const c = S / 2;
      const dy = Math.sin(t * TAU) * S * 0.08;
      ctx.save();
      ctx.translate(c, c + dy);
      glow(ctx, "rgba(0,0,0,0.5)", S * 0.03);
      ctx.fillStyle = o.color;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = S * 0.02;
      ctx.beginPath();
      const w = S * 0.13;
      const hw = S * 0.3;
      ctx.moveTo(-w, -S * 0.38);
      ctx.lineTo(w, -S * 0.38);
      ctx.lineTo(w, S * 0.02);
      ctx.lineTo(hw, S * 0.02);
      ctx.lineTo(0, S * 0.36);
      ctx.lineTo(-hw, S * 0.02);
      ctx.lineTo(-w, S * 0.02);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.stroke();
      ctx.restore();
    },
  },
  {
    id: "chevrons",
    duration: 1.2,
    draw(ctx, S, t, o) {
      const c = S / 2;
      ctx.strokeStyle = o.color;
      ctx.lineWidth = S * 0.06;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 0; i < 3; i++) {
        const y = S * (0.68 - i * 0.18);
        ctx.globalAlpha = 0.25 + 0.75 * Math.max(0, Math.sin((t - i * 0.18) * TAU)) ** 2;
        ctx.beginPath();
        ctx.moveTo(c - S * 0.2, y + S * 0.09);
        ctx.lineTo(c, y - S * 0.06);
        ctx.lineTo(c + S * 0.2, y + S * 0.09);
        ctx.stroke();
      }
    },
  },
  {
    id: "subscribe",
    duration: 3,
    draw(ctx, S, t, o) {
      const c = S / 2;
      const done = t >= 0.5 && t < 0.92;
      const press = 1 - 0.08 * Math.sin(span(t, 0.44, 0.56) * Math.PI);
      const enter = backOut(span(t, 0, 0.15));
      const leave = 1 - span(t, 0.92, 1);
      const label = done ? o.labels.subscribed : o.labels.subscribe;
      ctx.save();
      ctx.translate(c, c);
      ctx.scale(enter * press, enter * press);
      ctx.globalAlpha = leave;
      ctx.font = `800 ${Math.round(S * 0.085)}px Inter, "Segoe UI", sans-serif`;
      const w = Math.min(S * 0.9, ctx.measureText(label).width + S * 0.26);
      const h = S * 0.2;
      glow(ctx, "rgba(0,0,0,0.45)", S * 0.04);
      ctx.fillStyle = done ? "#3a3f47" : o.color;
      roundRect(ctx, -w / 2, -h / 2, w, h, h * 0.22);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, S * 0.04, 0);
      // Bell
      const bx = -w / 2 + S * 0.08;
      const sw = done ? Math.sin(span(t, 0.5, 0.75) * TAU * 3) * 0.4 * (1 - span(t, 0.5, 0.75)) : 0;
      ctx.save();
      ctx.translate(bx, -S * 0.035);
      ctx.rotate(sw);
      ctx.beginPath();
      ctx.moveTo(-S * 0.032, S * 0.05);
      ctx.quadraticCurveTo(-S * 0.035, -S * 0.035, 0, -S * 0.035);
      ctx.quadraticCurveTo(S * 0.035, -S * 0.035, S * 0.032, S * 0.05);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.arc(0, S * 0.065, S * 0.012, 0, TAU);
      ctx.fill();
      ctx.restore();
      ctx.restore();
      // Pointer moving in, clicking, leaving
      const mv = easeInOut(span(t, 0.2, 0.44));
      const out = easeInOut(span(t, 0.62, 0.85));
      const px = c + S * (0.42 - 0.28 * mv + 0.3 * out);
      const py = c + S * (0.42 - 0.38 * mv + 0.3 * out);
      ctx.globalAlpha = leave * (1 - out) * span(t, 0.15, 0.25);
      ctx.save();
      ctx.translate(px, py);
      ctx.scale(press, press);
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = S * 0.008;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, S * 0.13);
      ctx.lineTo(S * 0.032, S * 0.1);
      ctx.lineTo(S * 0.056, S * 0.15);
      ctx.lineTo(S * 0.075, S * 0.14);
      ctx.lineTo(S * 0.052, S * 0.092);
      ctx.lineTo(S * 0.092, S * 0.088);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    },
  },
  {
    id: "loading",
    duration: 1.5,
    draw(ctx, S, t, o) {
      const c = S / 2;
      ctx.lineCap = "round";
      ctx.lineWidth = S * 0.06;
      ctx.strokeStyle = "rgba(255,255,255,0.18)";
      ctx.beginPath();
      ctx.arc(c, c, S * 0.3, 0, TAU);
      ctx.stroke();
      const head = t * TAU * 2 + easeInOut(t) * TAU;
      const len = 0.4 + 2.4 * Math.sin(t * Math.PI);
      ctx.strokeStyle = o.color;
      ctx.beginPath();
      ctx.arc(c, c, S * 0.3, head - len, head);
      ctx.stroke();
    },
  },
  {
    id: "typing",
    duration: 1.5,
    draw(ctx, S, t, o) {
      const c = S / 2;
      ctx.fillStyle = o.color;
      glow(ctx, "rgba(0,0,0,0.4)", S * 0.03);
      roundRect(ctx, c - S * 0.32, c - S * 0.16, S * 0.64, S * 0.3, S * 0.13);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(c - S * 0.2, c + S * 0.12);
      ctx.lineTo(c - S * 0.28, c + S * 0.26);
      ctx.lineTo(c - S * 0.08, c + S * 0.13);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#ffffff";
      for (let i = 0; i < 3; i++) {
        const b = Math.max(0, Math.sin((t - i * 0.15) * TAU));
        ctx.globalAlpha = 0.5 + 0.5 * b;
        ctx.beginPath();
        ctx.arc(c + (i - 1) * S * 0.14, c - S * 0.01 - b * S * 0.04, S * 0.042, 0, TAU);
        ctx.fill();
      }
    },
  },
  {
    id: "circle",
    duration: 2.4,
    draw(ctx, S, t, o) {
      const { p, a } = drawOn(t);
      ctx.globalAlpha = a;
      ctx.strokeStyle = o.color;
      ctx.lineWidth = S * 0.035;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      partialLine(ctx, scribbleEllipse(S / 2, S / 2, S * 0.4, S * 0.3), p);
    },
  },
  {
    id: "underline",
    duration: 2.2,
    draw(ctx, S, t, o) {
      const { p, a } = drawOn(t);
      ctx.globalAlpha = a;
      ctx.strokeStyle = o.color;
      ctx.lineWidth = S * 0.04;
      ctx.lineCap = "round";
      const pts: [number, number][] = [];
      for (let i = 0; i <= 60; i++) {
        const x = S * (0.08 + 0.84 * (i / 60));
        pts.push([x, S * 0.55 + Math.sin(i / 60 * TAU * 1.5) * S * 0.025 - (i / 60) * S * 0.04]);
      }
      partialLine(ctx, pts, p);
    },
  },
  {
    id: "check",
    duration: 2.2,
    draw(ctx, S, t, o) {
      const c = S / 2;
      const a = 1 - span(t, 0.82, 0.98);
      const k = backOut(span(t, 0, 0.25));
      ctx.globalAlpha = a;
      ctx.fillStyle = o.color;
      ctx.beginPath();
      ctx.arc(c, c, S * 0.36 * k, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = S * 0.06;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      partialLine(ctx, [[c - S * 0.16, c + S * 0.01], [c - S * 0.04, c + S * 0.13], [c + S * 0.18, c - S * 0.12]], easeOut(span(t, 0.2, 0.45)));
    },
  },
  {
    id: "countdown",
    duration: 3,
    draw(ctx, S, t, o) {
      const c = S / 2;
      const n = Math.min(2, Math.floor(t * 3));
      const q = t * 3 - n;
      ctx.lineWidth = S * 0.035;
      ctx.strokeStyle = "rgba(255,255,255,0.2)";
      ctx.beginPath();
      ctx.arc(c, c, S * 0.38, 0, TAU);
      ctx.stroke();
      ctx.strokeStyle = o.color;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(c, c, S * 0.38, -Math.PI / 2, -Math.PI / 2 + TAU * q);
      ctx.stroke();
      const k = backOut(span(q, 0, 0.3)) * (1 - 0.3 * span(q, 0.8, 1));
      ctx.globalAlpha = 1 - span(q, 0.85, 1);
      ctx.fillStyle = "#ffffff";
      ctx.font = `900 ${Math.round(S * 0.42 * k)}px Inter, "Segoe UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      glow(ctx, o.color, S * 0.05);
      ctx.fillText(String(3 - n), c, c + S * 0.02);
    },
  },
  {
    id: "rain",
    duration: 2,
    draw(ctx, S, t, o) {
      ctx.fillStyle = o.color;
      for (let i = 0; i < 16; i++) {
        const ph = frac(t + rnd(i, 3));
        const x = S * (0.05 + 0.9 * rnd(i));
        const y = S * (-0.1 + ph * 1.2);
        const s = S * (0.06 + 0.06 * rnd(i, 2));
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(Math.sin((ph + rnd(i, 4)) * TAU) * 0.4);
        ctx.globalAlpha = 1 - span(ph, 0.85, 1);
        if (i % 2) {
          heartPath(ctx, 0, -s * 0.45, s);
          ctx.fill();
        } else {
          star4(ctx, 0, 0, s * 0.6);
          ctx.fill();
        }
        ctx.restore();
      }
    },
  },
  {
    id: "spotlight",
    duration: 2,
    draw(ctx, S, t, o) {
      const c = S / 2;
      for (let i = 0; i < 3; i++) {
        const ph = frac(t + i / 3);
        ctx.globalAlpha = (1 - ph) * 0.9;
        ctx.strokeStyle = o.color;
        ctx.lineWidth = S * 0.025 * (1 - ph * 0.5);
        ctx.beginPath();
        ctx.arc(c, c, S * (0.08 + 0.38 * easeOut(ph)), 0, TAU);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = o.color;
      ctx.beginPath();
      ctx.arc(c, c, S * (0.07 + 0.01 * Math.sin(t * TAU * 2)), 0, TAU);
      ctx.fill();
    },
  },
];

export const ELEMENT_FPS = 30;
export const ELEMENT_SIZE = 480;

/** Paints element `el` at loop phase `t` into a canvas of side `size`. */
export function paintElement(ctx: CanvasRenderingContext2D, el: AnimatedElement, size: number, t: number, o: ElementOpts) {
  ctx.save();
  ctx.clearRect(0, 0, size, size);
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
  el.draw(ctx, size, frac(t), o);
  ctx.restore();
}

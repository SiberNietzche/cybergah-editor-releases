// Preview (motionAt, MASK_EXPR with Q) vs the export strings (ld(0) / ld(1)) run in FFmpeg.
import { evaluate } from "../../src/engine/expr";
import { motionAt, motionExport } from "../../src/engine/motion";
import { MASK_EXPR, maskExportExpr } from "../../src/engine/masks";
import { IN_ANIMS, OUT_ANIMS, LOOP_ANIMS } from "../../src/types/project";
const base = { id: "c", kind: "media", start: 0, duration: 3, inPoint: 0, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0,
  transform: { x: 10, y: -20, scale: 0.8, rotation: 5, opacity: 0.9 }, filters: {} } as any;
const times = Array.from({ length: 31 }, (_, i) => i * 0.1);
const K = ["dx", "dy", "sx", "sy", "rot", "alpha"] as const;
const out: { name: string; e: string; js: number[] }[] = [];
const add = (name: string, clip: any) => {
  const m = motionExport(clip, 1920, 1080);
  if (!m) return;
  for (const k of K) if (m[k]) out.push({ name: `${name}.${k}`, e: m[k], js: times.map((L) => motionAt(clip, L, 1920, 1080)[k]) });
};
for (const t of IN_ANIMS) add(`in.${t}`, { ...base, animIn: { type: t, duration: 1 } });
for (const t of OUT_ANIMS) add(`out.${t}`, { ...base, animOut: { type: t, duration: 1 } });
for (const t of LOOP_ANIMS) add(`loop.${t}`, { ...base, animLoop: { type: t, speed: 1.3, intensity: 0.7 } });
add("keys", { ...base, posKeys: [{ t: 0, x: 0, y: 0, s: 1, r: 0, o: 1, e: "bounce" }, { t: 1, x: 300, y: 100, s: 2, r: 90, o: 0.5, e: "elastic" }, { t: 2.5, x: -100, y: 0, s: 0.5, r: -30, o: 1 }] });
const masks = Object.entries(MASK_EXPR).map(([name, e]) => ({ name, e: maskExportExpr(name)!, js: Array.from({ length: 40 }, (_, i) => evaluate(e!, { X: (i * 37) % 160, Y: (i * 23) % 90, W: 160, H: 90, Q: (i % 10) / 9 })) }));
console.log(JSON.stringify({ times, out, masks }));

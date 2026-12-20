/**
 * Inspector sections with preview grids: transition, layer animation
 * (entry / exit / loop), effect and per-letter text animation.
 */
import { useState } from "react";
import { useEditor, editTargets } from "../store/editor";
import { useT, type MessageKey } from "../i18n";
import { Section, Segmented, Slider } from "./ui";
import { FxControls, FxGrid, layerDemo, textDemo, useItems } from "./FxPicker";
import { EFFECT_STILL, effectDemo, transitionDemo, type Footage } from "./LibraryTabs";
import {
  EFFECT_TYPES,
  IN_ANIMS,
  LOOP_ANIMS,
  OUT_ANIMS,
  TEXT_IN_ANIMS,
  TEXT_LOOP_ANIMS,
  TEXT_OUT_ANIMS,
  TRANSITION_TYPES,
  type Clip,
  type EffectType,
  type InAnim,
  type LoopAnim,
  type OutAnim,
  type TextInAnim,
  type TextLoopAnim,
  type TextOutAnim,
  type TransitionType,
} from "../types/project";
import { DEFAULT_TRANSITION_DURATION } from "../engine/transitions";
import { DEFAULT_EFFECT_INTENSITY, TEXT_SAFE_EFFECTS } from "../engine/effects";

type Up = (fn: (c: Clip) => void, key: string) => void;

export const DEFAULT_ANIM_DURATION = 0.6;
export const DEFAULT_LOOP = { speed: 1, intensity: 0.6 };

// Demo builders live at module level so the cards' scenes are built once per footage.
const inDemo = (v: InAnim, f: Footage) => layerDemo(f, { animIn: { type: v, duration: 0.8 } }, 1.8);
const outDemo = (v: OutAnim, f: Footage) => layerDemo(f, { animOut: { type: v, duration: 0.8 } }, 1.8);
const loopDemo = (v: LoopAnim, f: Footage) => layerDemo(f, { animLoop: { type: v, speed: 1, intensity: 0.8 } }, 2.6);
const effDemo = (v: EffectType, f: Footage) => effectDemo(v, f);
const trDemo = (v: TransitionType, f: Footage) => transitionDemo(v, f);

const textSampleCache = new Map<string, Map<string, (v: string, f: Footage) => ReturnType<typeof textDemo>>>();
/** Stable text demo builders per sample text. */
function textDemos(sample: string) {
  let m = textSampleCache.get(sample);
  if (!m) {
    m = new Map();
    m.set("in", (v, f) => textDemo(f, sample, { textAnim: { in: { type: v as TextInAnim, duration: 1 } } }, 2));
    m.set("out", (v, f) => textDemo(f, sample, { textAnim: { out: { type: v as TextOutAnim, duration: 1 } } }, 2));
    m.set("loop", (v, f) => textDemo(f, sample, { textAnim: { loop: { type: v as TextLoopAnim, speed: 1 } } }, 2.4));
    textSampleCache.set(sample, m);
  }
  return m;
}

export function TransitionSection({ clip }: { clip: Clip }) {
  const tr = useT();
  const items = useItems(TRANSITION_TYPES, "transition");
  const sec = tr("common.seconds");
  return (
    <Section title={tr("inspector.transition")}>
      <FxGrid
        items={items}
        value={clip.transitionIn?.type ?? null}
        none={tr("transition.none")}
        tall
        demo={trDemo}
        stillAt={() => 1.65}
        onPick={(v) =>
          useEditor.getState().setTransition(editTargets(clip), v ? { type: v, duration: clip.transitionIn?.duration ?? DEFAULT_TRANSITION_DURATION } : null)
        }
      />
      {clip.transitionIn && (
        <Slider
          label={tr("inspector.duration")}
          value={clip.transitionIn.duration}
          min={0.1}
          max={Math.max(0.2, clip.duration)}
          step={0.05}
          defaultValue={DEFAULT_TRANSITION_DURATION}
          unit={sec}
          format={(v) => v.toFixed(2)}
          onChange={(v) => useEditor.getState().setTransition(editTargets(clip), { type: clip.transitionIn!.type, duration: v })}
        />
      )}
    </Section>
  );
}

type Tab = "in" | "out" | "loop";

function TabBar({ tab, setTab, marks }: { tab: Tab; setTab: (t: Tab) => void; marks: Record<Tab, boolean> }) {
  const tr = useT();
  const label = (t: Tab, k: MessageKey) => (
    <span className="anim-tab">
      {tr(k)}
      {marks[t] && <i className="anim-dot" aria-hidden="true" />}
    </span>
  );
  return (
    <Segmented
      value={tab}
      onChange={setTab}
      options={[
        { value: "in", label: label("in", "anim.in") },
        { value: "out", label: label("out", "anim.out") },
        { value: "loop", label: label("loop", "anim.loop") },
      ]}
    />
  );
}

/** Entry / exit / loop animation of a layer. */
export function AnimSection({ clip, up }: { clip: Clip; up: Up }) {
  const tr = useT();
  const [tab, setTab] = useState<Tab>(clip.animIn ? "in" : clip.animOut ? "out" : clip.animLoop ? "loop" : "in");
  const inItems = useItems(IN_ANIMS, "animIn");
  const outItems = useItems(OUT_ANIMS, "animOut");
  const loopItems = useItems(LOOP_ANIMS, "animLoop");
  const sec = tr("common.seconds");
  const durSlider = (which: "animIn" | "animOut", key: string) => (
    <Slider
      label={tr("inspector.duration")}
      value={clip[which]!.duration}
      min={0.1}
      max={Math.max(0.2, clip.duration)}
      step={0.05}
      defaultValue={DEFAULT_ANIM_DURATION}
      unit={sec}
      format={(v) => v.toFixed(2)}
      onChange={(v) => up((c) => void (c[which] && (c[which]!.duration = Math.min(v, c.duration))), key)}
    />
  );
  return (
    <Section title={tr("inspector.anim")}>
      <TabBar tab={tab} setTab={setTab} marks={{ in: !!clip.animIn, out: !!clip.animOut, loop: !!clip.animLoop }} />
      {tab === "in" && (
        <>
          <FxGrid
            items={inItems}
            value={clip.animIn?.type ?? null}
            none={tr("anim.none")}
            demo={inDemo}
            stillAt={() => 0.3}
            onPick={(v) => up((c) => void (c.animIn = v ? { type: v, duration: Math.min(c.animIn?.duration ?? DEFAULT_ANIM_DURATION, c.duration) } : null), "ain")}
          />
          {clip.animIn && (
            <FxControls>
              {durSlider("animIn", "aind")}
            </FxControls>
          )}
        </>
      )}
      {tab === "out" && (
        <>
          <FxGrid
            items={outItems}
            value={clip.animOut?.type ?? null}
            none={tr("anim.none")}
            demo={outDemo}
            stillAt={() => 1.4}
            onPick={(v) => up((c) => void (c.animOut = v ? { type: v, duration: Math.min(c.animOut?.duration ?? DEFAULT_ANIM_DURATION, c.duration) } : null), "aout")}
          />
          {clip.animOut && <FxControls>{durSlider("animOut", "aoutd")}</FxControls>}
        </>
      )}
      {tab === "loop" && (
        <>
          <FxGrid
            items={loopItems}
            value={clip.animLoop?.type ?? null}
            none={tr("anim.none")}
            demo={loopDemo}
            stillAt={() => 0.45}
            onPick={(v) => up((c) => void (c.animLoop = v ? { type: v, speed: c.animLoop?.speed ?? DEFAULT_LOOP.speed, intensity: c.animLoop?.intensity ?? DEFAULT_LOOP.intensity } : null), "aloop")}
          />
          {clip.animLoop && (
            <FxControls>
              <Slider label={tr("anim.speed")} value={clip.animLoop.speed} min={0.25} max={3} step={0.05} defaultValue={1} unit="×" format={(v) => v.toFixed(2)} onChange={(v) => up((c) => c.animLoop && void (c.animLoop.speed = v), "aloops")} />
              <Slider label={tr("anim.intensity")} value={clip.animLoop.intensity} min={0.05} max={1} step={0.01} defaultValue={DEFAULT_LOOP.intensity} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => up((c) => c.animLoop && void (c.animLoop.intensity = v), "aloopi")} />
            </FxControls>
          )}
        </>
      )}
    </Section>
  );
}

export function EffectSection({ clip }: { clip: Clip }) {
  const tr = useT();
  const all = useItems(EFFECT_TYPES, "effect");
  const items = clip.kind === "text" ? all.filter((x) => TEXT_SAFE_EFFECTS.has(x.value)) : all;
  return (
    <Section title={tr("inspector.effect")}>
      <FxGrid
        items={items}
        value={clip.effect?.type ?? null}
        none={tr("effect.none")}
        tall
        demo={effDemo}
        stillAt={(v) => EFFECT_STILL[v]}
        onPick={(v) => useEditor.getState().setEffect(editTargets(clip), v ? { type: v, intensity: clip.effect?.intensity ?? DEFAULT_EFFECT_INTENSITY } : null)}
      />
      {clip.effect && (
        <Slider
          label={tr("effect.intensity")}
          value={clip.effect.intensity}
          min={0.05}
          max={1}
          step={0.01}
          defaultValue={DEFAULT_EFFECT_INTENSITY}
          format={(v) => `${Math.round(v * 100)}%`}
          onChange={(v) => useEditor.getState().setEffect(editTargets(clip), { type: clip.effect!.type, intensity: v })}
        />
      )}
    </Section>
  );
}

/** Per-letter / per-word text animation. */
export function TextAnimSection({ clip, up }: { clip: Clip; up: Up }) {
  const tr = useT();
  const ta = clip.textAnim ?? {};
  const [tab, setTab] = useState<Tab>(ta.in ? "in" : ta.out ? "out" : ta.loop ? "loop" : "in");
  const inItems = useItems(TEXT_IN_ANIMS, "textAnim");
  const outItems = useItems(TEXT_OUT_ANIMS, "textAnim");
  const loopItems = useItems(TEXT_LOOP_ANIMS, "textLoop");
  const demos = textDemos(tr("textAnim.sample"));
  const sec = tr("common.seconds");
  const set = (fn: (a: NonNullable<Clip["textAnim"]>, c: Clip) => void, key: string) =>
    up((c) => {
      const a = { ...(c.textAnim ?? {}) };
      fn(a, c);
      c.textAnim = a.in || a.out || a.loop ? a : null;
    }, key);
  const needsColor = ta.loop?.type === "karaoke" || ta.loop?.type === "highlight";
  return (
    <Section title={tr("textAnim.title")}>
      <TabBar tab={tab} setTab={setTab} marks={{ in: !!ta.in, out: !!ta.out, loop: !!ta.loop }} />
      {tab === "in" && (
        <>
          <FxGrid
            items={inItems}
            value={ta.in?.type ?? null}
            none={tr("anim.none")}
            demo={demos.get("in") as (v: TextInAnim, f: Footage) => ReturnType<typeof textDemo>}
            stillAt={() => 0.55}
            onPick={(v) => set((a, c) => void (a.in = v ? { type: v, duration: Math.min(a.in?.duration ?? 0.8, c.duration) } : null), "tain")}
          />
          {ta.in && (
            <Slider label={tr("inspector.duration")} value={ta.in.duration} min={0.1} max={Math.max(0.2, clip.duration)} step={0.05} defaultValue={0.8} unit={sec} format={(v) => v.toFixed(2)} onChange={(v) => set((a) => void (a.in = { ...a.in!, duration: v }), "taind")} />
          )}
        </>
      )}
      {tab === "out" && (
        <>
          <FxGrid
            items={outItems}
            value={ta.out?.type ?? null}
            none={tr("anim.none")}
            demo={demos.get("out") as (v: TextOutAnim, f: Footage) => ReturnType<typeof textDemo>}
            stillAt={() => 1.5}
            onPick={(v) => set((a, c) => void (a.out = v ? { type: v, duration: Math.min(a.out?.duration ?? 0.6, c.duration) } : null), "taout")}
          />
          {ta.out && (
            <Slider label={tr("inspector.duration")} value={ta.out.duration} min={0.1} max={Math.max(0.2, clip.duration)} step={0.05} defaultValue={0.6} unit={sec} format={(v) => v.toFixed(2)} onChange={(v) => set((a) => void (a.out = { ...a.out!, duration: v }), "taoutd")} />
          )}
        </>
      )}
      {tab === "loop" && (
        <>
          <FxGrid
            items={loopItems}
            value={ta.loop?.type ?? null}
            none={tr("anim.none")}
            demo={demos.get("loop") as (v: TextLoopAnim, f: Footage) => ReturnType<typeof textDemo>}
            stillAt={() => 0.7}
            onPick={(v) => set((a) => void (a.loop = v ? { type: v, speed: a.loop?.speed ?? 1 } : null), "taloop")}
          />
          {ta.loop && (
            <Slider label={tr("anim.speed")} value={ta.loop.speed} min={0.25} max={3} step={0.05} defaultValue={1} unit="×" format={(v) => v.toFixed(2)} onChange={(v) => set((a) => void (a.loop = { ...a.loop!, speed: v }), "taloops")} />
          )}
          {needsColor && (
            <div className="field row">
              <label>{tr("textAnim.color")}</label>
              <input type="color" value={(ta.color || "#ffd400").slice(0, 7)} onChange={(e) => set((a) => void (a.color = e.target.value), "tacol")} />
            </div>
          )}
        </>
      )}
      <p className="field-hint">{tr("textAnim.hint")}</p>
    </Section>
  );
}

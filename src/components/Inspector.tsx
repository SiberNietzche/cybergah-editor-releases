import { useEffect, useRef, useState } from "react";
import { useEditor, primaryClip, editTargets } from "../store/editor";
import { PreviewEngine } from "../engine/player";
import { useEyedrop } from "../lib/eyedrop";
import { measureBackdrop, readability, suggestColors, textBox, type Backdrop, type ColorPick } from "../lib/textcolor";
import { FONT_CHOICES } from "../lib/fonts";
import { useT, type MessageKey } from "../i18n";
import { Section, Segmented, Slider } from "./ui";
import { Icon } from "./Icon";
import {
  DEFAULT_FILTERS,
  DEFAULT_MASK,
  DEFAULT_TRANSFORM,
  SHAPE_KINDS,
  FIT_MODES,
  type FitMode,
  KEY_SNAP,
  clipPos,
  setClipPos,
  type Clip,
  type ShapeKind,
} from "../types/project";
import { clipSize, setClipBox, shapeOnly, stretchX, stretchY } from "../lib/clipsize";
import { LAYOUTS, applyLayout, type Layout } from "../lib/smarttools";
import { runAutoColor } from "./SmartTools";
import { RAMP_PRESETS, applyRampPreset, durationForSpan, srcSpan, type RampPreset } from "../engine/speed";
import { ZOOM_MODES, type ZoomMode, type ZoomMove } from "../types/project";
import { AnimSection, EffectSection, TextAnimSection, TransitionSection } from "./AnimSections";
import { KEY_EASES, clipKeyed, setClipKeyed, type KeyEase } from "../types/project";

const KIND_LABEL = {
  video: "track.video",
  audio: "track.audio",
  image: "media.filter.image",
  text: "track.text",
  color: "inspector.color",
  effect: "track.effect",
} as const satisfies Record<string, MessageKey>;


/** Sections of the inspector; the phone layout opens a few at a time. */
export type InspectorPart =
  | "text" | "color" | "timing" | "ramp" | "transition" | "anim" | "textAnim" | "effect" | "audio" | "transform"
  | "keys" | "zoom" | "fit" | "layout" | "crop" | "mask" | "shape" | "filters" | "ctool";

export function Inspector({ only }: { only?: InspectorPart[] } = {}) {
  const tr = useT();
  const clip = useEditor(primaryClip);
  const many = useEditor((s) => s.selected.length);
  const media = useEditor((s) => s.project.media.find((m) => m.id === clip?.mediaId));
  const fps = useEditor((s) => s.project.settings.fps);

  if (!clip) {
    return (
      <aside className="inspector">
        <h2 className="panel-title">
          <span>{tr("inspector.title")}</span>
        </h2>
        <div className="empty-hint">
          <Icon name="settings" size={30} />
          <p>{tr("inspector.empty")}</p>
        </div>
      </aside>
    );
  }

  const show = (part: InspectorPart) => !only || only.includes(part);
  const up = (fn: (c: Clip) => void, key: string) => useEditor.getState().updateClip(editTargets(clip), fn, `${key}-${clip.id}`);
  const visual = !(clip.kind === "media" && media?.kind === "audio");
  const hasAudio = clip.kind === "media" && !!media?.hasAudio;
  const isTimed = clip.kind === "media" && media?.kind !== "image";
  const sec = tr("common.seconds");
  const kind: keyof typeof KIND_LABEL = clip.kind === "media" ? (media?.kind ?? "video") : clip.kind;

  const speedSlider = isTimed && (
    <Slider label={tr("inspector.speed")} value={clip.speed} min={0.25} max={4} step={0.05} defaultValue={1} unit="×" onChange={(v) => up((c) => {
      // Keep the same source span: changing speed changes timeline duration.
      const span = srcSpan(c);
      c.speed = v;
      c.duration = durationForSpan(c, span);
    }, "speed")} format={(v) => v.toFixed(2)} />
  );

  return (
    <aside className="inspector">
      <h2 className="panel-title">
        <span>{tr("inspector.title")}</span>
        <small>
          <span className={`kind-pill ${kind}`}>{tr(KIND_LABEL[kind])}</span>
          {clip.name || clip.text?.content?.slice(0, 24) || media?.name}
        </small>
      </h2>
      {many > 1 && (
        <div className="multi-note" role="status">
          <Icon name="copy" size={14} />
          <span>{tr("inspector.multi", { count: many, same: editTargets(clip).length })}</span>
          <button type="button" className="link-btn" onClick={() => useEditor.getState().select([clip.id])}>
            {tr("inspector.multiOnly")}
          </button>
        </div>
      )}
      <div className="inspector-scroll">
        {show("text") && clip.kind === "text" && clip.text && (
          <Section title={tr("text.content")}>
            <textarea
              className="text-input"
              value={clip.text.content}
              rows={3}
              onChange={(e) => up((c) => void (c.text!.content = e.target.value), "text")}
            />
            <div className="field">
              <label>{tr("text.font")}</label>
              <select value={clip.text.fontFamily} onChange={(e) => up((c) => void (c.text!.fontFamily = e.target.value), "font")}>
                {clip.text && !FONT_CHOICES.some(([, f]) => f === clip.text!.fontFamily) && <option value={clip.text.fontFamily}>{clip.text.fontFamily.split(",")[0]}</option>}
                {FONT_CHOICES.map(([label, f]) => (
                  <option key={f} value={f} style={{ fontFamily: f }}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <Slider label={tr("text.size")} value={clip.text.fontSize} min={8} max={400} step={1} onChange={(v) => up((c) => void (c.text!.fontSize = v), "fsize")} format={(v) => String(Math.round(v))} />
            <div className="field row">
              <label>{tr("text.color")}</label>
              <input type="color" value={clip.text.color} onChange={(e) => up((c) => void (c.text!.color = e.target.value), "fcolor")} />
              <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.text!.color = h), "fcolor")} />
              <div className="toggles">
                <button type="button" className={`tgl ${clip.text.bold ? "on" : ""}`} title={tr("text.bold")} onClick={() => up((c) => void (c.text!.bold = !c.text!.bold), "bold")}>
                  <Icon name="bold" size={15} />
                </button>
                <button type="button" className={`tgl ${clip.text.italic ? "on" : ""}`} title={tr("text.italic")} onClick={() => up((c) => void (c.text!.italic = !c.text!.italic), "italic")}>
                  <Icon name="italic" size={15} />
                </button>
              </div>
            </div>
            <TextColorTool clip={clip} up={up} />
            <div className="field row">
              <label>{tr("text.align")}</label>
              <Segmented
                value={clip.text.align}
                onChange={(v) => up((c) => void (c.text!.align = v), "align")}
                options={[
                  { value: "left", label: <Icon name="alignLeft" size={15} /> },
                  { value: "center", label: <Icon name="alignCenter" size={15} /> },
                  { value: "right", label: <Icon name="alignRight" size={15} /> },
                ]}
              />
            </div>
            <div className="field row">
              <label>{tr("text.stroke")}</label>
              <input type="color" value={clip.text.strokeColor} onChange={(e) => up((c) => void (c.text!.strokeColor = e.target.value), "scolor")} />
              <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.text!.strokeColor = h), "scolor")} />
            </div>
            <Slider label={tr("text.strokeWidth")} value={clip.text.strokeWidth} min={0} max={20} step={0.5} onChange={(v) => up((c) => void (c.text!.strokeWidth = v), "swidth")} defaultValue={0} />
            <div className="field row">
              <label>{tr("text.background")}</label>
              <input
                type="checkbox"
                checked={!!clip.text.background}
                onChange={(e) => up((c) => void (c.text!.background = e.target.checked ? "#000000aa" : null), "bg")}
              />
              {clip.text.background && (
                <>
                  <input type="color" value={clip.text.background.slice(0, 7)} onChange={(e) => up((c) => void (c.text!.background = e.target.value + "cc"), "bgc")} />
                  <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.text!.background = h + "cc"), "bgc")} />
                </>
              )}
            </div>
            <div className="field row">
              <label>{tr("text.shadow")}</label>
              <input type="checkbox" checked={clip.text.shadow} onChange={(e) => up((c) => void (c.text!.shadow = e.target.checked), "shadow")} />
            </div>
            <div className="field row">
              <label>{tr("text.gradient")}</label>
              <input
                type="checkbox"
                checked={!!clip.text.color2}
                onChange={(e) => up((c) => void (c.text!.color2 = e.target.checked ? "#ff4e50" : null), "grad")}
              />
              {clip.text.color2 && <input type="color" value={clip.text.color2.slice(0, 7)} onChange={(e) => up((c) => void (c.text!.color2 = e.target.value), "gradc")} />}
              {clip.text.color2 && <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.text!.color2 = h), "gradc")} />}
            </div>
            <div className="field row">
              <label>{tr("text.glow")}</label>
              <input type="checkbox" checked={!!clip.text.glow} onChange={(e) => up((c) => void (c.text!.glow = e.target.checked ? "#21d4fd" : null), "glow")} />
              {clip.text.glow && <input type="color" value={clip.text.glow.slice(0, 7)} onChange={(e) => up((c) => void (c.text!.glow = e.target.value), "glowc")} />}
              {clip.text.glow && <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.text!.glow = h), "glowc")} />}
            </div>
            <Slider
              label={tr("text.spacing")}
              value={clip.text.letterSpacing ?? 0}
              min={-10}
              max={60}
              step={1}
              defaultValue={0}
              onChange={(v) => up((c) => void (c.text!.letterSpacing = v), "lspace")}
              format={(v) => String(Math.round(v))}
            />
          </Section>
        )}

        {show("color") && clip.kind === "color" && (
          <Section title={tr("inspector.color")}>
            <div className="field row">
              <label>{tr("inspector.color")}</label>
              <input type="color" value={clip.color ?? "#000000"} onChange={(e) => up((c) => void (c.color = e.target.value), "color")} />
              <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.color = h), "color")} />
            </div>
          </Section>
        )}

        {show("timing") && (
        <Section title={tr("inspector.timing")}>
          {/* The phone's panel starts with the speed; clips are moved on the timeline. */}
          {only ? speedSlider : <Slider label={tr("inspector.start")} value={clip.start} min={0} max={Math.max(60, clip.start * 2)} step={1 / fps} unit={sec} onChange={(v) => {
            const st = useEditor.getState();
            const track = st.project.tracks.find((t) => t.clips.some((c) => c.id === clip.id));
            if (track) st.moveClip(clip.id, v, track.id, `start-${clip.id}`);
          }} format={(v) => v.toFixed(2)} />}
          <Slider label={tr("inspector.duration")} value={clip.duration} min={1 / fps} max={Math.max(30, clip.duration * 2)} maxInput={3600} step={1 / fps} unit={sec} onChange={(v) => up((c) => void (c.duration = v), "dur")} format={(v) => v.toFixed(2)} />
          {!isTimed && (
            // Stills (photos, text, colour): one click to a common length.
            <div className="dur-chips" role="group" aria-label={tr("inspector.duration")}>
              {[1, 2, 3, 5, 10, 15, 30].map((d) => (
                <button key={d} type="button" className={`chip ${Math.abs(clip.duration - d) < 1e-3 ? "on" : ""}`} onClick={() => up((c) => void (c.duration = d), "dur")}>
                  {d} {sec}
                </button>
              ))}
            </div>
          )}
          {!only && speedSlider}
          <Slider label={tr("inspector.fadeIn")} value={clip.fadeIn} min={0} max={Math.max(0.05, clip.duration)} step={0.05} defaultValue={0} unit={sec} onChange={(v) => up((c) => void (c.fadeIn = v), "fin")} format={(v) => v.toFixed(2)} onOver={() => useEditor.getState().toast("info", tr("inspector.fadeMax", { sec: clip.duration.toFixed(1) }))} />
          <Slider label={tr("inspector.fadeOut")} value={clip.fadeOut} min={0} max={Math.max(0.05, clip.duration)} step={0.05} defaultValue={0} unit={sec} onChange={(v) => up((c) => void (c.fadeOut = v), "fout")} format={(v) => v.toFixed(2)} onOver={() => useEditor.getState().toast("info", tr("inspector.fadeMax", { sec: clip.duration.toFixed(1) }))} />
        </Section>
        )}

        {show("ramp") && isTimed && !clip.loop && <RampSection clip={clip} />}

        {show("transition") && clip.kind !== "effect" && <TransitionSection clip={clip} />}

        {show("anim") && visual && clip.kind !== "effect" && <AnimSection clip={clip} up={up} />}

        {show("textAnim") && clip.kind === "text" && <TextAnimSection clip={clip} up={up} />}

        {show("effect") && visual && <EffectSection clip={clip} />}

        {show("audio") && hasAudio && (
          <Section title={tr("inspector.audio")}>
            <Slider label={tr("inspector.volume")} value={clip.volume} min={0} max={2} step={0.01} defaultValue={1} onChange={(v) => up((c) => void (c.volume = v), "vol")} format={(v) => `${Math.round(v * 100)}%`} />
            <div className="field row" title={tr("inspector.denoiseHint")}>
              <label>{tr("inspector.denoise")}</label>
              <input type="checkbox" checked={!!clip.denoise} onChange={(e) => up((c) => void (c.denoise = e.target.checked), "denoise")} />
            </div>
            <p className="field-hint">{tr("inspector.denoiseHint")}</p>
            <button type="button" className="btn wide" onClick={() => useEditor.getState().openAudioEditor(clip.id)}>
              <Icon name="music" size={15} />
              {tr("audio.open")}
            </button>
          </Section>
        )}

        {show("transform") && visual && clip.kind !== "effect" && (
          <Section
            title={tr("inspector.transform")}
            action={
              <button type="button" className="link-btn" onClick={() => up((c) => {
                c.transform = { ...DEFAULT_TRANSFORM };
                c.posKeys = undefined;
              }, "treset")}>
                {tr("inspector.reset")}
              </button>
            }
          >
            <PositionSliders clip={clip} />
            <KeyedSliders clip={clip} up={up} />
          </Section>
        )}

        {show("keys") && visual && clip.kind !== "effect" && <KeyframeSection clip={clip} />}

        {show("zoom") && visual && clip.kind !== "effect" && <ZoomSection clip={clip} />}

        {show("fit") && clip.kind === "media" && visual && (
          <Section title={tr("fit.title")}>
            <div className="fit-grid" role="radiogroup" aria-label={tr("fit.title")}>
              {FIT_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={(clip.fit ?? "contain") === m}
                  className={`fit-btn ${(clip.fit ?? "contain") === m ? "on" : ""}`}
                  title={tr(`fit.${m}.hint` as MessageKey)}
                  onClick={() => up((c) => void (c.fit = m === "contain" ? null : m), "fit")}
                >
                  <FitIcon m={m} />
                  <span>{tr(`fit.${m}` as MessageKey)}</span>
                </button>
              ))}
            </div>
            <div className="field">
              <label>{tr("fit.bg")}</label>
              <Segmented
                value={clip.bgFill ?? "none"}
                onChange={(v) => up((c) => {
                  c.bgFill = v === "none" ? null : v;
                  if (v === "color" && !c.bgColor) c.bgColor = "#000000";
                }, "bgfill")}
                options={[
                  { value: "none", label: tr("fit.bg.none") },
                  { value: "blur", label: tr("fit.bg.blur") },
                  { value: "color", label: tr("fit.bg.color") },
                ]}
              />
            </div>
            {clip.bgFill === "color" && (
              <div className="field row">
                <label>{tr("fit.bg.pick")}</label>
                <input type="color" value={(clip.bgColor ?? "#000000").slice(0, 7)} onChange={(e) => up((c) => void (c.bgColor = e.target.value), "bgcolor")} />
                <DropBtn hide={[]} onPick={(h) => up((c) => void (c.bgColor = h), "bgcolor")} />
              </div>
            )}
            <p className="field-hint">{tr("fit.hint")}</p>
          </Section>
        )}

        {show("layout") && clip.kind === "media" && visual && (
          <Section title={tr("inspector.layout")}>
            <div className="layout-grid">
              {LAYOUTS.map((l) => (
                <button key={l} type="button" className="layout-btn" title={tr(`layout.${l}` as MessageKey)} onClick={() => applyLayout(clip.id, l)}>
                  <LayoutIcon l={l} />
                </button>
              ))}
            </div>
          </Section>
        )}

        {show("crop") && clip.kind === "media" && visual && (
          <Section
            title={tr("inspector.crop")}
            action={
              <button type="button" className="link-btn" onClick={() => up((c) => void (c.crop = null), "creset")}>
                {tr("inspector.reset")}
              </button>
            }
          >
            {(["l", "t", "r", "b"] as const).map((side) => (
              <Slider
                key={side}
                label={tr(`crop.${side}` as MessageKey)}
                value={clip.crop?.[side] ?? 0}
                min={0}
                max={0.45}
                step={0.005}
                defaultValue={0}
                onChange={(v) => up((c) => void (c.crop = { l: 0, t: 0, r: 0, b: 0, ...c.crop, [side]: v }), `crop${side}`)}
                format={pct}
              />
            ))}
          </Section>
        )}

        {show("mask") && (clip.kind === "media" || clip.kind === "color" || clip.kind === "effect") && visual && (
          <Section title={tr("inspector.mask")}>
            <label className="ae-toggle">
              <input type="checkbox" checked={!!clip.mask} onChange={(e) => up((c) => void (c.mask = e.target.checked ? { ...DEFAULT_MASK } : null), "mask")} />
              <span>
                <b>{tr("mask.enable")}</b>
                <small>{tr("mask.hint")}</small>
              </span>
            </label>
            {clip.mask && (
              <>
                <Segmented
                  value={clip.mask.mode}
                  onChange={(v) => up((c) => void (c.mask = { ...c.mask!, mode: v }), "mmode")}
                  options={(["blur", "pixel", "black", "highlight"] as const).map((m) => ({ value: m, label: tr(`mask.${m}` as MessageKey) }))}
                />
                <Segmented
                  value={clip.mask.shape}
                  onChange={(v) => up((c) => void (c.mask = { ...c.mask!, shape: v }), "mshape")}
                  options={[
                    { value: "rect", label: tr("mask.rect") },
                    { value: "ellipse", label: tr("mask.ellipse") },
                  ]}
                />
                {(["x", "y", "w", "h", "amount"] as const).map((k) => (
                  <Slider
                    key={k}
                    label={tr(`mask.${k}` as MessageKey)}
                    value={clip.mask![k]}
                    min={k === "w" || k === "h" ? 0.02 : 0}
                    max={1}
                    step={0.005}
                    defaultValue={DEFAULT_MASK[k]}
                    onChange={(v) => up((c) => void (c.mask = { ...c.mask!, [k]: v }), `m${k}`)}
                    format={pct}
                  />
                ))}
                <MaskTiming clip={clip} up={up} />
                <p className="field-hint">{tr("mask.dragHint")}</p>
              </>
            )}
          </Section>
        )}

        {show("shape") && clip.kind === "text" && clip.text?.shape && (
          <Section title={tr("inspector.shape")}>
            <div className="field">
              <select value={clip.text.shape.kind} onChange={(e) => up((c) => void (c.text!.shape = { ...c.text!.shape!, kind: e.target.value as ShapeKind }), "shk")}>
                {SHAPE_KINDS.map((s) => (
                  <option key={s} value={s}>
                    {tr(`shape.${s}` as MessageKey)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field row">
              <label>{tr("text.color")}</label>
              <input type="color" value={clip.text.shape.color.slice(0, 7)} onChange={(e) => up((c) => void (c.text!.shape = { ...c.text!.shape!, color: e.target.value }), "shc")} />
              <DropBtn hide={[clip.id]} onPick={(h) => up((c) => void (c.text!.shape = { ...c.text!.shape!, color: h }), "shc")} />
            </div>
            <Slider label={tr("shape.width")} value={clip.text.shape.w} min={20} max={3000} step={1} onChange={(v) => up((c) => void (c.text!.shape = { ...c.text!.shape!, w: v }), "shw")} format={(v) => String(Math.round(v))} />
            <Slider label={tr("shape.height")} value={clip.text.shape.h} min={10} max={3000} step={1} onChange={(v) => up((c) => void (c.text!.shape = { ...c.text!.shape!, h: v }), "shh")} format={(v) => String(Math.round(v))} />
            <Slider label={tr("shape.stroke")} value={clip.text.shape.stroke} min={1} max={60} step={0.5} onChange={(v) => up((c) => void (c.text!.shape = { ...c.text!.shape!, stroke: v }), "shs")} format={(v) => v.toFixed(1)} />
          </Section>
        )}

        {show("filters") && visual && clip.kind === "text" && (
          <Section title={tr("inspector.filters")}>
            <OpacitySlider clip={clip} />
          </Section>
        )}

        {(show("filters") || show("ctool")) && visual && clip.kind !== "text" && (
          <>
            {show("filters") && <Section
              title={tr("inspector.filters")}
              action={
                <button type="button" className="link-btn" onClick={() => up((c) => {
                  c.filters = { ...DEFAULT_FILTERS };
                  if (!c.posKeys?.length) c.transform.opacity = 1;
                }, "freset")}>
                  {tr("inspector.reset")}
                </button>
              }
            >
              <OpacitySlider clip={clip} />
              <Slider label={tr("inspector.brightness")} value={clip.filters.brightness} min={0} max={2} defaultValue={1} onChange={(v) => up((c) => void (c.filters.brightness = v), "br")} format={pct} />
              <Slider label={tr("inspector.contrast")} value={clip.filters.contrast} min={0} max={2} defaultValue={1} onChange={(v) => up((c) => void (c.filters.contrast = v), "ct")} format={pct} />
              <Slider label={tr("inspector.saturation")} value={clip.filters.saturation} min={0} max={3} defaultValue={1} onChange={(v) => up((c) => void (c.filters.saturation = v), "sat")} format={pct} />
              <Slider label={tr("inspector.hue")} value={clip.filters.hue} min={-180} max={180} step={1} defaultValue={0} unit="°" onChange={(v) => up((c) => void (c.filters.hue = v), "hue")} format={(v) => String(Math.round(v))} />
              <Slider label={tr("inspector.blur")} value={clip.filters.blur} min={0} max={40} step={0.5} defaultValue={0} onChange={(v) => up((c) => void (c.filters.blur = v), "blur")} format={(v) => v.toFixed(1)} />
              <Slider label={tr("inspector.grayscale")} value={clip.filters.grayscale} min={0} max={1} defaultValue={0} onChange={(v) => up((c) => void (c.filters.grayscale = v), "gray")} format={pct} />
              <Slider label={tr("inspector.sepia")} value={clip.filters.sepia} min={0} max={1} defaultValue={0} onChange={(v) => up((c) => void (c.filters.sepia = v), "sepia")} format={pct} />
              <Slider
                label={tr("inspector.temperature")}
                value={((clip.filters.rGain ?? 1) - (clip.filters.bGain ?? 1)) / 2}
                min={-0.25}
                max={0.25}
                step={0.005}
                defaultValue={0}
                onChange={(v) => up((c) => void (c.filters = { ...c.filters, rGain: 1 + v, bGain: 1 - v }), "temp")}
                format={(v) => `${v > 0 ? "+" : ""}${Math.round(v * 400)}`}
              />
              <div className="auto-color">
                {(["magic", "contrast", "saturation", "whiteBalance"] as const).map((m) => (
                  <button key={m} type="button" className="chip" onClick={() => void runAutoColor(tr, m)}>
                    {m === "magic" && <Icon name="sparkle" size={12} />} {tr(`smart.color.${m}` as MessageKey)}
                  </button>
                ))}
              </div>
            </Section>}
            {show("ctool") && <Section
              title={tr("ctool.title")}
              action={
                <button
                  type="button"
                  className="link-btn"
                  onClick={() =>
                    up((c) => {
                      c.filters = { ...c.filters, shadows: 0, highlights: 0, shadowTint: 0, shadowHue: 200, highlightTint: 0, highlightHue: 30, keyMode: 0, keyStrength: 0.5 };
                    }, "ctreset")
                  }
                >
                  {tr("inspector.reset")}
                </button>
              }
            >
              <Slider label={tr("ctool.shadows")} value={clip.filters.shadows ?? 0} min={-1} max={1} defaultValue={0} onChange={(v) => up((c) => void (c.filters = { ...c.filters, shadows: v }), "csh")} format={signedPct} />
              <Slider label={tr("ctool.highlights")} value={clip.filters.highlights ?? 0} min={-1} max={1} defaultValue={0} onChange={(v) => up((c) => void (c.filters = { ...c.filters, highlights: v }), "chi")} format={signedPct} />
              <Slider label={tr("ctool.shadowTint")} value={clip.filters.shadowTint ?? 0} min={0} max={1} defaultValue={0} onChange={(v) => up((c) => void (c.filters = { ...c.filters, shadowTint: v }), "cst")} format={pct} />
              <HueSlider label={tr("ctool.shadowHue")} value={clip.filters.shadowHue ?? 200} onChange={(v) => up((c) => void (c.filters = { ...c.filters, shadowHue: v, shadowTint: (c.filters.shadowTint ?? 0) > 1e-3 ? c.filters.shadowTint : 0.5 }), "csth")} />
              <Slider label={tr("ctool.highlightTint")} value={clip.filters.highlightTint ?? 0} min={0} max={1} defaultValue={0} onChange={(v) => up((c) => void (c.filters = { ...c.filters, highlightTint: v }), "cht")} format={pct} />
              <HueSlider label={tr("ctool.highlightHue")} value={clip.filters.highlightHue ?? 30} onChange={(v) => up((c) => void (c.filters = { ...c.filters, highlightHue: v, highlightTint: (c.filters.highlightTint ?? 0) > 1e-3 ? c.filters.highlightTint : 0.5 }), "chth")} />
              <div className="field">
                <label>{tr("ctool.key")}</label>
                <select value={String(Math.round(clip.filters.keyMode ?? 0))} onChange={(e) => up((c) => void (c.filters = { ...c.filters, keyMode: Number(e.target.value) }), "ckey")}>
                  {[0, 1, 2, 3, 4].map((k) => (
                    <option key={k} value={k}>
                      {tr(`ctool.key.${k}` as MessageKey)}
                    </option>
                  ))}
                </select>
              </div>
              {(clip.filters.keyMode ?? 0) > 0 && (
                <Slider label={tr("ctool.keyStrength")} value={clip.filters.keyStrength ?? 0.5} min={0} max={1} defaultValue={0.5} onChange={(v) => up((c) => void (c.filters = { ...c.filters, keyStrength: v }), "cks")} format={pct} />
              )}
            </Section>}
          </>
        )}
      </div>
    </aside>
  );
}

/**
 * Text colour that suits the picture: measures what is behind the text at the
 * playhead and proposes readable colours (with their contrast), shows how
 * readable the current colour is, and offers an eyedropper.
 */
function TextColorTool({ clip, up }: { clip: Clip; up: (fn: (c: Clip) => void, key: string) => void }) {
  const tr = useT();
  const playhead = useEditor((s) => s.playhead);
  const playing = useEditor((s) => s.playing);
  const project = useEditor((s) => s.project);
  const [bd, setBd] = useState<Backdrop | null>(null);
  const local = Math.min(clip.duration, Math.max(0, playhead - clip.start));
  const st = clip.text!;
  // What the backdrop depends on (the text's own colours do not change it).
  const where = `${clip.id}|${local.toFixed(2)}|${clip.transform.x}|${clip.transform.y}|${clip.transform.scale}|${st.fontSize}|${st.content}|${JSON.stringify(clip.posKeys ?? null)}`;
  const inside = playhead >= clip.start && playhead < clip.start + clip.duration;
  useEffect(() => {
    if (playing) return;
    if (!inside) return setBd(null);
    const timer = window.setTimeout(() => {
      const eng = PreviewEngine.current;
      const p = useEditor.getState().project;
      const snap = eng?.snapshot([clip.id], 480);
      const box = textBox(p, clip, local);
      if (!snap || !box) return setBd(null);
      const k = snap.width / p.settings.width;
      try {
        setBd(measureBackdrop(snap, box.x * k, box.y * k, box.w * k, box.h * k));
      } catch {
        // A picture served without CORS leaves the canvas unreadable: no suggestions then.
        setBd(null);
      }
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [where, playing, inside, project.tracks]);
  const picks = bd ? suggestColors(bd) : [];
  const now = bd ? readability(st.color, bd) : null;
  // "Otomatik": pause / move onto the text if needed, then apply the best pick once measured.
  const [autoPending, setAutoPending] = useState(false);
  const apply = (p: ColorPick) =>
    up((c) => {
      c.text!.color = p.color;
      c.text!.color2 = null;
      // A busy picture: an outline in the opposite colour keeps every letter readable.
      if (p.stroke) {
        c.text!.strokeColor = p.stroke;
        if (c.text!.strokeWidth < 2) c.text!.strokeWidth = Math.max(3, Math.round(c.text!.fontSize / 24));
      }
    }, "fcolor");
  useEffect(() => {
    if (autoPending && picks[0]) {
      setAutoPending(false);
      apply(picks[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPending, bd]);
  /** Puts the playhead on the text (paused) so the backdrop can be measured. */
  const goToText = () => {
    const s = useEditor.getState();
    if (s.playing) s.setPlaying(false);
    if (!inside) s.setPlayhead(clip.start + clip.duration / 2);
  };
  const auto = () => {
    if (bd && picks[0]) return apply(picks[0]);
    goToText();
    setAutoPending(true);
  };
  const eyedrop = () =>
    useEyedrop.getState().start({ hide: [clip.id], onPick: (h) => up((c) => void ((c.text!.color = h), (c.text!.color2 = null)), "fcolor") });
  return (
    <div className="tcolor">
      <div className="tcolor-head">
        <span className="tcolor-title">
          <Icon name="sparkle" size={13} /> {tr("tcolor.title")}
        </span>
        {now && (
          <span className={`tcolor-read ${now.level}`} title={tr("tcolor.ratio", { ratio: now.ratio.toFixed(1) })}>
            {tr(`tcolor.${now.level}` as MessageKey)} · {now.ratio.toFixed(1)}
          </span>
        )}
        <button type="button" className="tcolor-auto" title={tr("tcolor.autoHint")} onClick={auto}>
          {tr("tcolor.auto")}
        </button>
      </div>
      {bd ? (
        <div className="tcolor-picks">
          {picks.map((p) => (
            <button
              key={p.key}
              type="button"
              className={`tcolor-pick ${st.color.toLowerCase() === p.color ? "on" : ""}`}
              style={{ ["--bg" as string]: `rgb(${bd.avg.map(Math.round).join(",")})`, ["--fg" as string]: p.color, ["--st" as string]: p.stroke ?? "transparent" }}
              title={`${tr(`tcolor.${p.key}` as MessageKey)} · ${tr("tcolor.ratio", { ratio: p.ratio.toFixed(1) })}${p.stroke ? ` · ${tr("tcolor.withStroke")}` : ""}`}
              onClick={() => apply(p)}
            >
              <b>Aa</b>
              <small>{p.ratio.toFixed(1)}</small>
            </button>
          ))}
          <button type="button" className="tcolor-pick drop" title={tr("tcolor.eyedropper")} onClick={eyedrop}>
            <Icon name="eyedropper" size={15} />
          </button>
        </div>
      ) : (
        <div className="tcolor-empty">
          <p className="field-hint">{playing ? tr("tcolor.paused") : inside ? tr("tcolor.unavailable") : tr("tcolor.outside")}</p>
          {(playing || !inside) && (
            <button type="button" className="tcolor-go" onClick={goToText}>
              {tr("tcolor.goTo")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const signedPct = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}`;

/** Hue picker (0..360°) with a rainbow track. */
function HueSlider({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return (
    <div className="slider-row hue-row">
      <label>{label}</label>
      <input
        type="range"
        className="hue-range"
        min={0}
        max={360}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={label}
      />
      <span className="hue-chip" style={{ background: `hsl(${value} 100% 50%)` }} />
    </div>
  );
}

/** Frame diagram of a fit mode: a portrait picture in a landscape frame. */
function FitIcon({ m }: { m: FitMode }) {
  // The picture's area after fitting a small, squarish picture; arrows show stretching.
  const pic: Record<FitMode, [number, number, number, number]> = {
    contain: [8, 0, 16, 18],
    cover: [0, 0, 32, 18],
    stretch: [0, 0, 32, 18],
    stretchX: [0, 3, 32, 12],
    stretchY: [8, 0, 16, 18],
  };
  const arrows: Partial<Record<FitMode, string>> = {
    stretch: "M4 4l5 3M4 4h3M4 4v2.5M28 14l-5-3M28 14h-3M28 14v-2.5",
    stretchX: "M3 9h8M3 9l2.5-2M3 9l2.5 2M29 9h-8M29 9l-2.5-2M29 9l-2.5 2",
    stretchY: "M16 1.5v5M16 1.5l-2 2.2M16 1.5l2 2.2M16 16.5v-5M16 16.5l-2-2.2M16 16.5l2-2.2",
  };
  const [x, y, w, h] = pic[m];
  return (
    <svg width="34" height="20" viewBox="-1 -1 34 20" aria-hidden="true">
      <rect x={x} y={y} width={w} height={h} rx="1.5" fill="currentColor" opacity={arrows[m] ? 0.45 : m === "cover" ? 0.8 : 1} />
      {m === "cover" && <path d="M0 0l32 18M32 0L0 18" stroke="currentColor" strokeOpacity="0.35" />}
      {arrows[m] && <path d={arrows[m]} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" fill="none" />}
      <rect x="0" y="0" width="32" height="18" rx="2" fill="none" stroke="currentColor" strokeOpacity="0.5" />
    </svg>
  );
}

/** Tiny frame diagram of a layout preset. */
function LayoutIcon({ l }: { l: Layout }) {
  const box: Record<Layout, [number, number, number, number]> = {
    full: [0, 0, 32, 18],
    "pip-br": [21, 11, 10, 6],
    "pip-bl": [1, 11, 10, 6],
    "pip-tr": [21, 1, 10, 6],
    "pip-tl": [1, 1, 10, 6],
    left: [0, 0, 16, 18],
    right: [16, 0, 16, 18],
    top: [0, 0, 32, 9],
    bottom: [0, 9, 32, 9],
    "third-l": [0, 0, 10.67, 18],
    "third-c": [10.67, 0, 10.67, 18],
    "third-r": [21.33, 0, 10.67, 18],
  };
  const [x, y, w, h] = box[l];
  return (
    <svg width="34" height="20" viewBox="-1 -1 34 20" aria-hidden="true">
      <rect x="0" y="0" width="32" height="18" rx="2" fill="none" stroke="currentColor" strokeOpacity="0.5" />
      <rect x={x} y={y} width={w} height={h} rx="1.5" fill="currentColor" />
    </svg>
  );
}

/**
 * Colour looks shown on the clip's own frame (at the playhead). Hovering a
 * look previews it on the main canvas; clicking applies it.
 */
/**
 * When the mask is on: the whole clip, or only a part of it. The range is in
 * seconds from the clip start; "Set" buttons take the current playhead.
 */
function MaskTiming({ clip, up }: { clip: Clip; up: (fn: (c: Clip) => void, key: string) => void }) {
  const tr = useT();
  const m = clip.mask!;
  const timed = m.start != null || m.end != null;
  const sec = (v: number) => `${v.toFixed(2)} ${tr("mask.sec")}`;
  const here = () => {
    const ph = useEditor.getState().playhead - clip.start;
    return Math.round(Math.min(clip.duration, Math.max(0, ph)) * 100) / 100;
  };
  const s = m.start ?? 0;
  const e = m.end ?? clip.duration;
  return (
    <div className="mask-timing">
      <Segmented
        value={timed ? "range" : "all"}
        onChange={(v) =>
          up((c) => {
            if (!c.mask) return;
            if (v === "all") c.mask = { ...c.mask, start: null, end: null };
            else c.mask = { ...c.mask, start: Math.min(here(), Math.max(0, c.duration - 1)), end: Math.min(c.duration, Math.max(here(), Math.max(0, c.duration - 1)) + 2) };
          }, "mtime")
        }
        options={[
          { value: "all", label: tr("mask.wholeClip") },
          { value: "range", label: tr("mask.range") },
        ]}
      />
      {timed && (
        <>
          <Slider
            label={tr("mask.start")}
            value={s}
            min={0}
            max={clip.duration}
            step={0.05}
            defaultValue={0}
            onChange={(v) => up((c) => void (c.mask = { ...c.mask!, start: Math.min(v, (c.mask!.end ?? c.duration) - 0.05) }), "mstart")}
            format={sec}
          />
          <Slider
            label={tr("mask.end")}
            value={e}
            min={0}
            max={clip.duration}
            step={0.05}
            defaultValue={clip.duration}
            onChange={(v) => up((c) => void (c.mask = { ...c.mask!, end: Math.max(v, (c.mask!.start ?? 0) + 0.05) }), "mend")}
            format={sec}
          />
          <div className="mask-time-btns">
            <button className="btn mask-time-btn" onClick={() => up((c) => void (c.mask = { ...c.mask!, start:Math.min(here(), (c.mask!.end ?? c.duration) - 0.05) }), "mstart")}>
              {tr("mask.startHere")}
            </button>
            <button className="btn mask-time-btn" onClick={() => up((c) => void (c.mask = { ...c.mask!, end:Math.max(here(), (c.mask!.start ?? 0) + 0.05) }), "mend")}>
              {tr("mask.endHere")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
/** Position X / Y at the playhead: with keyframes they edit the key there. */
function PositionSliders({ clip }: { clip: Clip }) {
  const tr = useT();
  const local = useEditor((s) => s.playhead) - clip.start;
  const keyed = !!clip.posKeys?.length;
  const pos = clipPos(clip, local);
  const set = (x: number, y: number, key: string) =>
    useEditor.getState().updateClip(clip.id, (c) => setClipPos(c, local, x, y), `${key}-${clip.id}`);
  const mark = keyed ? " ◆" : "";
  return (
    <>
      <Slider label={`${tr("inspector.position")} X${mark}`} value={pos.x} min={-4000} max={4000} step={1} defaultValue={0} onChange={(v) => set(v, pos.y, "x")} format={(v) => String(Math.round(v))} />
      <Slider label={`${tr("inspector.position")} Y${mark}`} value={pos.y} min={-4000} max={4000} step={1} defaultValue={0} onChange={(v) => set(pos.x, v, "y")} format={(v) => String(Math.round(v))} />
    </>
  );
}

/**
 * Scale / rotation / opacity. With keyframes they edit the key at the playhead
 * (of this clip only); without, every selected clip of the same kind.
 */
function KeyedSliders({ clip, up }: { clip: Clip; up: (fn: (c: Clip) => void, key: string) => void }) {
  const tr = useT();
  const local = useEditor((s) => s.playhead) - clip.start;
  const keyed = !!clip.posKeys?.length;
  const now = clipKeyed(clip, local);
  const mark = keyed ? " ◆" : "";
  const set = (patch: Partial<{ s: number; r: number }>, key: string) => {
    if (keyed) useEditor.getState().updateClip(clip.id, (c) => setClipKeyed(c, local, patch), `${key}-${clip.id}`);
    else
      up((c) => {
        if (patch.s !== undefined) c.transform.scale = patch.s;
        if (patch.r !== undefined) c.transform.rotation = patch.r;
      }, key);
  };
  return (
    <>
      <Slider label={`${tr("inspector.scale")}${mark}`} value={now.s} min={0.02} max={10} step={0.005} defaultValue={1} onChange={(v) => set({ s: v }, "scale")} format={(v) => `${Math.round(v * 100)}%`} />
      <Slider label={`${tr("inspector.rotation")}${mark}`} value={now.r} min={-720} max={720} step={1} defaultValue={0} unit="°" onChange={(v) => set({ r: v }, "rot")} format={(v) => String(Math.round(v))} />
      <StretchFields clip={clip} up={up} />
      <OpacitySlider clip={clip} />
    </>
  );
}

/** Width and height on their own, and "fill the screen". */
function StretchFields({ clip, up }: { clip: Clip; up: (fn: (c: Clip) => void, key: string) => void }) {
  const tr = useT();
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const fill = () => {
    const { project, playhead } = useEditor.getState();
    const { width: W, height: H } = project.settings;
    up((c) => {
      // Text covers the width in its own proportions; stretched letters are hard to read.
      const base = clipSize(c, project.media.find((m) => m.id === c.mediaId), project.settings);
      const letters = c.kind === "text" && !shapeOnly(c);
      const s = letters ? Math.min(10, W / Math.max(1, base.w), H / Math.max(1, base.h)) : 1;
      c.transform.sx = c.transform.sy = undefined;
      setClipKeyed(c, Math.min(c.duration, Math.max(0, playhead - c.start)), { x: 0, y: 0, r: 0, s: Math.round(s * 1000) / 1000 });
      if (!letters) setClipBox(c, base, 1, W, H);
    }, "fillscreen");
  };
  return (
    <>
      {!shapeOnly(clip) && (
        <>
          <Slider label={tr("inspector.stretchX")} value={stretchX(clip.transform)} min={0.05} max={5} step={0.01} defaultValue={1} onChange={(v) => up((c) => void (c.transform.sx = v), "sx")} format={pct} />
          <Slider label={tr("inspector.stretchY")} value={stretchY(clip.transform)} min={0.05} max={5} step={0.01} defaultValue={1} onChange={(v) => up((c) => void (c.transform.sy = v), "sy")} format={pct} />
        </>
      )}
      <button type="button" className="btn wide fill-screen" onClick={fill}>
        <Icon name="fullscreen" size={15} /> {tr("inspector.fillScreen")}
      </button>
    </>
  );
}

/** Opacity of every selected layer, whatever its kind (keyframed layers: the key at the playhead). */
function OpacitySlider({ clip }: { clip: Clip }) {
  const tr = useT();
  const local = useEditor((s) => s.playhead) - clip.start;
  const set = (v: number) => {
    const { project, selected, playhead, updateClip } = useEditor.getState();
    const sound = (c: Clip) => c.kind === "media" && project.media.find((m) => m.id === c.mediaId)?.kind === "audio";
    const ids = selected.includes(clip.id)
      ? project.tracks.filter((t) => t.kind !== "audio" && !t.locked).flatMap((t) => t.clips).filter((c) => selected.includes(c.id) && !sound(c)).map((c) => c.id)
      : [clip.id];
    updateClip(ids, (c) => setClipKeyed(c, Math.min(c.duration, Math.max(0, playhead - c.start)), { o: v }), `op-${clip.id}`);
  };
  return (
    <Slider
      label={`${tr("inspector.opacity")}${clip.posKeys?.length ? " ◆" : ""}`}
      value={clipKeyed(clip, local).o}
      min={0}
      max={1}
      step={0.01}
      defaultValue={1}
      onChange={set}
      format={(v) => `${Math.round(v * 100)}%`}
    />
  );
}

/** Keyframes: at chosen moments the layer has a chosen place, size, angle and opacity. */
function KeyframeSection({ clip }: { clip: Clip }) {
  const tr = useT();
  const playhead = useEditor((s) => s.playhead);
  const fps = useEditor((s) => s.project.settings.fps) || 30;
  const local = playhead - clip.start;
  const inside = local >= -1e-6 && local <= clip.duration + 1e-6;
  const keys = clip.posKeys ?? [];
  const here = keys.find((k) => Math.abs(k.t - local) < KEY_SNAP);
  // Keys are times inside one clip: edits go to this clip only.
  const up = (fn: (c: Clip) => void, key: string) => useEditor.getState().updateClip(clip.id, fn, `${key}-${clip.id}`);
  const stamp = (t: number) => {
    const f = Math.round(t * fps);
    const s = Math.floor(f / fps);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}.${String(f % fps).padStart(2, "0")}`;
  };
  const many = keys.some((k) => k.s !== undefined || k.r !== undefined || k.o !== undefined);
  return (
    <Section
      title={tr("kf.title")}
      action={
        keys.length > 0 ? (
          <button type="button" className="link-btn" onClick={() =>
            up((c) => {
              // The layer stays as it is at the playhead.
              const p = clipKeyed(c, Math.min(c.duration, Math.max(0, local)));
              c.transform = { ...c.transform, x: Math.round(p.x), y: Math.round(p.y), scale: p.s, rotation: p.r, opacity: p.o };
              c.posKeys = undefined;
            }, "kfclear")
          }>
            {tr("kf.clear")}
          </button>
        ) : undefined
      }
    >
      <p className="kf-hint">{inside ? tr("kf.hint2") : tr("kf.outside")}</p>
      <button
        type="button"
        className={`btn kf-add${here ? " on" : ""}`}
        disabled={!inside || !!here}
        onClick={() =>
          up((c) => {
            const t = Math.min(c.duration, Math.max(0, local));
            const p = clipKeyed(c, t);
            // A key holds everything, so size / angle / opacity can be animated too.
            const key = { t, x: Math.round(p.x), y: Math.round(p.y), s: p.s, r: p.r, o: p.o };
            c.posKeys = [...(c.posKeys ?? []).map((k) => ({ ...k, s: k.s ?? c.transform.scale, r: k.r ?? c.transform.rotation, o: k.o ?? c.transform.opacity })), key].sort((a, b) => a.t - b.t);
          }, "kfadd")
        }
      >
        <span className="kf-diamond">◆</span> {here ? tr("kf.update") : tr("kf.add")}
      </button>
      {keys.length > 0 && (
        <ul className="kf-list">
          {keys.map((k, i) => (
            <li key={i} className={k === here ? "on" : ""}>
              <button type="button" className="kf-go" title={tr("kf.go")} onClick={() => useEditor.getState().setPlayhead(clip.start + Math.max(0, k.t))}>
                <span className="kf-diamond">◆</span>
                <span className="kf-time">{stamp(Math.max(0, k.t))}</span>
                <span className="kf-xy">
                  X {Math.round(k.x)} · Y {Math.round(k.y)}
                  {many && ` · ${Math.round((k.s ?? clip.transform.scale) * 100)}% · ${Math.round(k.r ?? clip.transform.rotation)}° · ${Math.round((k.o ?? clip.transform.opacity) * 100)}%`}
                </span>
              </button>
              {i < keys.length - 1 && (
                <select
                  className="kf-ease"
                  title={tr("kf.ease")}
                  aria-label={tr("kf.ease")}
                  value={k.e ?? "linear"}
                  onChange={(e) => up((c) => {
                    const kk = c.posKeys?.[i];
                    if (kk) kk.e = e.target.value === "linear" ? undefined : (e.target.value as KeyEase);
                  }, "kfease")}
                >
                  {KEY_EASES.map((x) => (
                    <option key={x} value={x}>
                      {tr(`kf.ease.${x}` as MessageKey)}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="icon-btn kf-del"
                title={tr("kf.delete")}
                aria-label={tr("kf.delete")}
                onClick={() =>
                  up((c) => {
                    const rest = (c.posKeys ?? []).filter((_, j) => j !== i);
                    // The last key gone: the layer stays as that key had it.
                    if (rest.length === 0) {
                      c.transform = { ...c.transform, x: k.x, y: k.y, scale: k.s ?? c.transform.scale, rotation: k.r ?? c.transform.rotation, opacity: k.o ?? c.transform.opacity };
                    }
                    c.posKeys = rest.length ? rest : undefined;
                  }, "kfdel")
                }
              >
                <Icon name="close" size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Speed ramp: ready-made curves, then the four numbers behind them. */
function RampSection({ clip }: { clip: Clip }) {
  const tr = useT();
  const sec = tr("common.seconds");
  const r = clip.ramp;
  /** Changes the ramp but keeps the clip's footage (its duration follows). */
  const edit = (fn: (c: Clip) => void, key: string) =>
    useEditor.getState().updateClip(editTargets(clip), (c) => {
      const span = srcSpan(c);
      fn(c);
      c.duration = durationForSpan(c, span);
    }, `${key}-${clip.id}`);
  const speedFmt = (v: number) => `${v.toFixed(2)}×`;
  return (
    <Section title={tr("ramp.title")}>
      <div className="field">
        <select
          aria-label={tr("ramp.title")}
          value=""
          onChange={(e) => {
            const v = e.target.value as RampPreset | "none" | "";
            if (!v) return;
            useEditor.getState().updateClip(editTargets(clip), (c) => applyRampPreset(c, v === "none" ? null : v), `rampp-${clip.id}`);
          }}
        >
          <option value="">{r ? tr("ramp.change") : tr("ramp.pick")}</option>
          {RAMP_PRESETS.map((p) => (
            <option key={p} value={p}>
              {tr(`ramp.preset.${p}` as MessageKey)}
            </option>
          ))}
          {r && <option value="none">{tr("ramp.remove")}</option>}
        </select>
      </div>
      {r && (
        <>
          <Slider label={tr("ramp.startSpeed")} value={r.startSpeed} min={0.1} max={8} step={0.05} defaultValue={1} format={speedFmt} onChange={(v) => edit((c) => void (c.ramp = { ...c.ramp!, startSpeed: v }), "rs0")} />
          <Slider
            label={tr("ramp.inLen")}
            value={r.inTo - r.inFrom}
            min={0}
            max={Math.max(0.5, srcSpan(clip))}
            step={0.05}
            unit={sec}
            format={(v) => v.toFixed(2)}
            onChange={(v) => edit((c) => void (c.ramp = { ...c.ramp!, inTo: c.ramp!.inFrom + v, outFrom: Math.max(c.ramp!.outFrom, c.ramp!.inFrom + v), outTo: Math.max(c.ramp!.outTo, c.ramp!.inFrom + v) }), "rin")}
          />
          <Slider label={tr("ramp.endSpeed")} value={r.endSpeed} min={0.1} max={8} step={0.05} defaultValue={1} format={speedFmt} onChange={(v) => edit((c) => void (c.ramp = { ...c.ramp!, endSpeed: v }), "rs1")} />
          <Slider
            label={tr("ramp.outLen")}
            value={r.outTo - r.outFrom}
            min={0}
            max={Math.max(0.5, srcSpan(clip))}
            step={0.05}
            unit={sec}
            format={(v) => v.toFixed(2)}
            onChange={(v) => edit((c) => void (c.ramp = { ...c.ramp!, outFrom: Math.max(c.ramp!.inTo, c.ramp!.outTo - v) }), "rout")}
          />
          <p className="field-hint">{tr("ramp.hint")}</p>
        </>
      )}
    </Section>
  );
}

/** A starting zoom for a clip `length` seconds long: each move a quarter of it (½–2 s). */
function starterZoom(mode: ZoomMode, length: number, prev?: ZoomMove | null): ZoomMove {
  const m = Math.min(Math.max(length * 0.25, 0.5), 2, length / 2);
  return { mode, scale: prev?.scale ?? 1.3, inLen: prev?.inLen ?? m, outLen: prev?.outLen ?? m, fx: prev?.fx ?? 0, fy: prev?.fy ?? 0, smooth: prev?.smooth ?? true };
}

/** Zoom move: push in, pull out, or both, toward a point. */
function ZoomSection({ clip }: { clip: Clip }) {
  const tr = useT();
  const sec = tr("common.seconds");
  const z = clip.zoom;
  const up = (fn: (z: ZoomMove) => ZoomMove, key: string) =>
    useEditor.getState().updateClip(editTargets(clip), (c) => void (c.zoom = c.zoom ? fn(c.zoom) : c.zoom), `${key}-${clip.id}`);
  return (
    <Section title={tr("zoom.title")}>
      <Segmented
        value={z?.mode ?? "none"}
        onChange={(v) => useEditor.getState().updateClip(editTargets(clip), (c) => void (c.zoom = v === "none" ? null : starterZoom(v as ZoomMode, c.duration, c.zoom)), `zmode-${clip.id}`)}
        options={[{ value: "none", label: tr("transition.none") }, ...ZOOM_MODES.map((m) => ({ value: m, label: tr(`zoom.${m}` as MessageKey) }))]}
      />
      {z && (
        <>
          <Slider label={tr("zoom.scale")} value={z.scale} min={1.02} max={4} step={0.01} defaultValue={1.3} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => up((o) => ({ ...o, scale: v }), "zscale")} />
          {z.mode !== "out" && (
            <Slider label={tr("zoom.inLen")} value={z.inLen} min={0} max={Math.max(0.1, clip.duration)} step={0.05} unit={sec} format={(v) => v.toFixed(2)} onChange={(v) => up((o) => ({ ...o, inLen: v }), "zin")} />
          )}
          {z.mode !== "in" && (
            <Slider label={tr("zoom.outLen")} value={z.outLen} min={0} max={Math.max(0.1, clip.duration)} step={0.05} unit={sec} format={(v) => v.toFixed(2)} onChange={(v) => up((o) => ({ ...o, outLen: v }), "zout")} />
          )}
          <Slider label={tr("zoom.fx")} value={z.fx} min={-0.5} max={0.5} step={0.01} defaultValue={0} format={(v) => `${Math.round(v * 200)}%`} onChange={(v) => up((o) => ({ ...o, fx: v }), "zfx")} />
          <Slider label={tr("zoom.fy")} value={z.fy} min={-0.5} max={0.5} step={0.01} defaultValue={0} format={(v) => `${Math.round(v * 200)}%`} onChange={(v) => up((o) => ({ ...o, fy: v }), "zfy")} />
          <label className="ae-toggle">
            <input type="checkbox" checked={z.smooth} onChange={(e) => up((o) => ({ ...o, smooth: e.target.checked }), "zsmooth")} />
            <span>
              <b>{tr("zoom.smooth")}</b>
            </span>
          </label>
        </>
      )}
    </Section>
  );
}

/** Eyedropper button next to a colour input: pick the colour from the preview. */
function DropBtn({ hide, onPick }: { hide: string[]; onPick: (hex: string) => void }) {
  const tr = useT();
  const active = useEyedrop((s) => s.active);
  const mine = useRef<((h: string) => void) | null>(null);
  return (
    <button
      type="button"
      className={`color-drop ${active && active.onPick === mine.current ? "on" : ""}`}
      title={tr("eyedrop.button")}
      onClick={() => {
        const ed = useEyedrop.getState();
        if (ed.active && ed.active.onPick === mine.current) return ed.cancel();
        mine.current = onPick;
        ed.start({ hide, onPick });
      }}
    >
      <Icon name="eyedropper" size={14} />
    </button>
  );
}

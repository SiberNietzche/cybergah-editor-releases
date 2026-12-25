import type { AudioFx, Clip, VolumeRange } from "../types/project";
import { DEFAULT_AUDIO_FX } from "../types/project";
import { srcAt } from "./speed";

/**
 * Live sound processing for the preview (Web Audio). Mirrors
 * `audio_fx_filters` in src-tauri/src/export.rs (same order), so what you hear
 * while editing is what the export writes:
 *
 *   element → pitch → high-pass → low-pass → bass → mid → treble → robot
 *           → flanger → vibrato → distortion → (compressor | dry) → mono
 *           → pan → volume → boost → limiter → out   (+ 250 ms echo from the volume node)
 *
 * Noise gate, noise reduction and loudness normalisation are export-only.
 * An element is only routed through Web Audio once a clip needs it (sound
 * settings or volume above 100%); plain clips keep native playback.
 */

/** Delay-line pitch shifter (two crossfaded, ramp-modulated delays). */
class PitchShifter {
  input: GainNode;
  output: GainNode;
  private dry: GainNode;
  private wet: GainNode;
  private modGain1: GainNode;
  private modGain2: GainNode;
  private downGains: GainNode[];
  private upGains: GainNode[];
  private last = 0;

  constructor(c: AudioContext) {
    const bufferTime = 0.1;
    const fadeTime = 0.05;
    const sr = c.sampleRate;
    const len = Math.round(bufferTime * sr);
    const buf = (fn: (i: number) => number) => {
      const b = c.createBuffer(1, len, sr);
      const d = b.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = fn(i);
      return b;
    };
    const down = buf((i) => i / len);
    const up = buf((i) => (len - i) / len);
    const fadeLen = fadeTime * sr;
    const fade = buf((i) => (i < fadeLen ? Math.sqrt(i / fadeLen) : i >= len - fadeLen ? Math.sqrt(1 - (i - (len - fadeLen)) / fadeLen) : 1));

    this.input = new GainNode(c);
    this.output = new GainNode(c);
    this.dry = new GainNode(c, { gain: 1 });
    this.wet = new GainNode(c, { gain: 0 });
    this.input.connect(this.dry).connect(this.output);

    const src = (b: AudioBuffer) => {
      const s = new AudioBufferSourceNode(c, { buffer: b, loop: true });
      return s;
    };
    const mods = [src(down), src(down), src(up), src(up)];
    const modGates = mods.map(() => new GainNode(c, { gain: 0 }));
    mods.forEach((m, i) => m.connect(modGates[i]));
    this.downGains = [modGates[0], modGates[1]];
    this.upGains = [modGates[2], modGates[3]];
    this.modGain1 = new GainNode(c, { gain: 0 });
    this.modGain2 = new GainNode(c, { gain: 0 });
    modGates[0].connect(this.modGain1);
    modGates[2].connect(this.modGain1);
    modGates[1].connect(this.modGain2);
    modGates[3].connect(this.modGain2);
    const d1 = new DelayNode(c, { maxDelayTime: 1 });
    const d2 = new DelayNode(c, { maxDelayTime: 1 });
    this.modGain1.connect(d1.delayTime);
    this.modGain2.connect(d2.delayTime);
    const f1 = src(fade);
    const f2 = src(fade);
    const mix1 = new GainNode(c, { gain: 0 });
    const mix2 = new GainNode(c, { gain: 0 });
    f1.connect(mix1.gain);
    f2.connect(mix2.gain);
    this.input.connect(d1).connect(mix1).connect(this.wet);
    this.input.connect(d2).connect(mix2).connect(this.wet);
    this.wet.connect(this.output);
    const t = c.currentTime + 0.05;
    const t2 = t + bufferTime - fadeTime;
    mods[0].start(t);
    mods[2].start(t);
    f1.start(t);
    mods[1].start(t2);
    mods[3].start(t2);
    f2.start(t2);
  }

  /** Semitones (-12..12). */
  set(semitones: number) {
    if (Math.abs(semitones - this.last) < 1e-3) return;
    this.last = semitones;
    const on = Math.abs(semitones) > 0.05;
    this.dry.gain.value = on ? 0 : 1;
    this.wet.gain.value = on ? 1 : 0;
    if (!on) return;
    const ratio = 2 ** (Math.max(-12, Math.min(12, semitones)) / 12);
    const m = 2 * (ratio - 1); // delay ramp slope → pitch ratio 1 + m/2
    for (const g of this.upGains) g.gain.value = m > 0 ? 1 : 0;
    for (const g of this.downGains) g.gain.value = m > 0 ? 0 : 1;
    const amt = 0.5 * 0.1 * Math.abs(m);
    this.modGain1.gain.value = amt;
    this.modGain2.gain.value = amt;
  }
}

interface Graph {
  src: MediaElementAudioSourceNode;
  pitch: PitchShifter;
  hp: BiquadFilterNode;
  lp: BiquadFilterNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  robot: GainNode;
  robotAmt: GainNode;
  fWet: GainNode;
  fFb: GainNode;
  vAmt: GainNode;
  shaper: WaveShaperNode;
  drive: number;
  dry: GainNode;
  makeup: GainNode;
  mono: GainNode;
  pan: StereoPannerNode;
  gain: GainNode;
  boost: GainNode;
  wet: GainNode;
  /** Reverb taps (gain per reflection). */
  taps: GainNode[];
}

/** Room reverb: delays (s) and relative levels. Mirrors REVERB_TAPS in export.rs. */
export const REVERB_TAPS: [number, number][] = [
  [0.047, 0.6],
  [0.079, 0.5],
  [0.113, 0.42],
  [0.151, 0.35],
  [0.199, 0.28],
  [0.263, 0.22],
];

/** Edge ramp of a volume range, seconds (export.rs RANGE_RAMP). */
export const RANGE_RAMP = 0.08;

/** Level multiplier of the volume ranges at source time `src` (same formula as the export). */
export function rangeGainAt(ranges: VolumeRange[] | undefined, src: number): number {
  let k = 1;
  for (const r of ranges ?? []) {
    if (r.end - r.start <= 0.01) continue;
    const ramp = Math.max(0.001, Math.min(RANGE_RAMP, (r.end - r.start) / 2));
    const w = Math.min(1, Math.max(0, (src - r.start) / ramp)) * Math.min(1, Math.max(0, (r.end - src) / ramp));
    k *= 1 + (Math.min(4, Math.max(0, r.gain)) - 1) * w;
  }
  return k;
}

/** Range multiplier for a clip at timeline time `t`. */
export const clipRangeGain = (c: Clip, t: number) => (c.volumeRanges?.length ? rangeGainAt(c.volumeRanges, srcAt(c, t - c.start)) : 1);

let ctx: AudioContext | null = null;
const graphs = new WeakMap<HTMLMediaElement, Graph>();

export const needsAudioGraph = (c: Clip) => !!c.audio || c.volume > 1.0001 || !!c.volumeRanges?.some((r) => r.gain > 1.0001);

export function hasGraph(el: HTMLMediaElement) {
  return graphs.has(el);
}

/** Seconds between a routed element's clock and what is heard (0 when it plays natively). */
export function graphLag(el: HTMLMediaElement): number {
  if (!ctx || !graphs.has(el)) return 0;
  const lag = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
  return Number.isFinite(lag) ? Math.min(0.4, lag) : 0;
}

/** Resume after a user gesture (play). */
export function resumeAudio() {
  if (ctx && ctx.state === "suspended") void ctx.resume().catch(() => {});
}

function build(el: HTMLMediaElement): Graph | null {
  try {
    ctx ??= new AudioContext();
    const c = ctx;
    const src = c.createMediaElementSource(el);
    const pitch = new PitchShifter(c);
    const hp = new BiquadFilterNode(c, { type: "highpass", frequency: 10 });
    const lp = new BiquadFilterNode(c, { type: "lowpass", frequency: 22000 });
    const low = new BiquadFilterNode(c, { type: "lowshelf", frequency: 100 });
    const mid = new BiquadFilterNode(c, { type: "peaking", frequency: 1000, Q: 1 });
    const high = new BiquadFilterNode(c, { type: "highshelf", frequency: 3000 });
    // Robot: ring modulation with a 50 Hz sine (gain = 0 + sin when on).
    const robot = new GainNode(c, { gain: 1 });
    const osc = new OscillatorNode(c, { frequency: 50 });
    const robotAmt = new GainNode(c, { gain: 0 });
    osc.connect(robotAmt).connect(robot.gain);
    osc.start();
    // Flanger: 3 ms delay swept ±2 ms at 0.25 Hz, 40% feedback.
    const fIn = new GainNode(c);
    const fOut = new GainNode(c);
    const fDelay = new DelayNode(c, { delayTime: 0.003, maxDelayTime: 0.05 });
    const fWet = new GainNode(c, { gain: 0 });
    const fFb = new GainNode(c, { gain: 0 });
    const fLfo = new OscillatorNode(c, { frequency: 0.25 });
    const fLfoAmt = new GainNode(c, { gain: 0.002 });
    fLfo.connect(fLfoAmt).connect(fDelay.delayTime);
    fLfo.start();
    fIn.connect(fOut);
    fIn.connect(fDelay).connect(fWet).connect(fOut);
    fDelay.connect(fFb).connect(fDelay);
    // Vibrato: 6 Hz delay modulation.
    const vDelay = new DelayNode(c, { delayTime: 0.005, maxDelayTime: 0.05 });
    const vLfo = new OscillatorNode(c, { frequency: 6 });
    const vAmt = new GainNode(c, { gain: 0 });
    vLfo.connect(vAmt).connect(vDelay.delayTime);
    vLfo.start();
    const shaper = new WaveShaperNode(c, { oversample: "2x" });
    const dry = new GainNode(c, { gain: 1 });
    // acompressor threshold=0.1 (-20 dB) ratio=4 attack=5ms release=100ms makeup=2
    const comp = new DynamicsCompressorNode(c, { threshold: -20, ratio: 4, attack: 0.005, release: 0.1, knee: 6 });
    const makeup = new GainNode(c, { gain: 0 });
    const mono = new GainNode(c, { gain: 1, channelCount: 2, channelCountMode: "explicit", channelInterpretation: "speakers" });
    const pan = new StereoPannerNode(c, { pan: 0 });
    const gain = new GainNode(c, { gain: 1 });
    // Clean boost + limiter at -1 dBFS (alimiter=limit=0.891 in the export).
    const boost = new GainNode(c, { gain: 1 });
    const limiter = new DynamicsCompressorNode(c, { threshold: -1, knee: 0, ratio: 20, attack: 0.003, release: 0.08 });
    const delay = new DelayNode(c, { delayTime: 0.25, maxDelayTime: 1 });
    const wet = new GainNode(c, { gain: 0 });

    src.connect(pitch.input);
    pitch.output.connect(hp).connect(lp).connect(low).connect(mid).connect(high).connect(robot).connect(fIn);
    fOut.connect(vDelay).connect(shaper);
    shaper.connect(dry).connect(mono);
    shaper.connect(comp).connect(makeup).connect(mono);
    mono.connect(pan).connect(gain).connect(boost).connect(limiter).connect(c.destination);
    gain.connect(delay).connect(wet).connect(c.destination);
    const taps = REVERB_TAPS.map(([d]) => {
      const tg = new GainNode(c, { gain: 0 });
      gain.connect(new DelayNode(c, { delayTime: d, maxDelayTime: 1 })).connect(tg).connect(c.destination);
      return tg;
    });
    const g: Graph = { src, pitch, hp, lp, low, mid, high, robot, robotAmt, fWet, fFb, vAmt, shaper, drive: 0, dry, makeup, mono, pan, gain, boost, wet, taps };
    graphs.set(el, g);
    el.volume = 1;
    return g;
  } catch {
    return null; // e.g. element already connected elsewhere
  }
}

/**
 * Applies a clip's sound settings to its element. `level` = volume × fades
 * (0 when muted). Returns false when the element plays natively.
 */
export function applyAudio(el: HTMLMediaElement, clip: Clip, level: number): boolean {
  let g = graphs.get(el);
  if (!g) {
    if (!needsAudioGraph(clip)) return false;
    g = build(el) ?? undefined;
    if (!g) return false;
  }
  const a: AudioFx = { ...DEFAULT_AUDIO_FX, ...clip.audio };
  const now = ctx!.currentTime;
  const set = (p: AudioParam, v: number) => {
    if (Math.abs(p.value - v) > 1e-4) p.setTargetAtTime(v, now, 0.015);
  };
  g.pitch.set(a.pitch);
  set(g.hp.frequency, a.lowCut > 1 ? a.lowCut : 10);
  set(g.lp.frequency, a.highCut > 1 ? a.highCut : 22000);
  set(g.low.gain, a.bass);
  set(g.mid.gain, a.mid);
  set(g.high.gain, a.treble);
  set(g.robot.gain, a.robot ? 0 : 1);
  set(g.robotAmt.gain, a.robot ? 1 : 0);
  set(g.fWet.gain, a.flanger ? 0.7 : 0);
  set(g.fFb.gain, a.flanger ? 0.4 : 0);
  set(g.vAmt.gain, a.vibrato > 0.01 ? 0.003 * (0.1 + 0.6 * a.vibrato) : 0);
  const drive = a.distortion > 0.01 ? 1 + 9 * a.distortion : 0;
  if (Math.abs(drive - g.drive) > 1e-3) {
    g.drive = drive;
    if (!drive) g.shaper.curve = null;
    else {
      // volume=k, asoftclip=tanh
      const n = 2048;
      const curve = new Float32Array(n);
      for (let i = 0; i < n; i++) curve[i] = Math.tanh(drive * ((i / (n - 1)) * 2 - 1));
      g.shaper.curve = curve;
    }
  }
  set(g.dry.gain, a.compress ? 0 : 1);
  set(g.makeup.gain, a.compress ? 2 : 0);
  const ch = a.mono ? 1 : 2;
  if (g.mono.channelCount !== ch) g.mono.channelCount = ch;
  set(g.pan.pan, Math.max(-1, Math.min(1, a.pan)));
  set(g.gain.gain, Math.max(0, level));
  set(g.boost.gain, 10 ** (Math.min(24, Math.max(0, a.boost || 0)) / 20));
  set(g.wet.gain, Math.min(0.9, 0.6 * a.echo));
  const rv = Math.max(0, Math.min(1, a.reverb ?? 0));
  g.taps.forEach((tg, i) => set(tg.gain, rv * REVERB_TAPS[i][1]));
  el.muted = false;
  return true;
}

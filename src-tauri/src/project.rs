//! Project data model. Mirrors `src/types/project.ts` on the frontend; the JSON
//! file format (`.kurgu`) is exactly the serialized form of [`Project`].
//! All optional fields carry serde defaults so older project files keep loading.

use serde::{Deserialize, Serialize};

pub const PROJECT_FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default = "default_version")]
    pub version: u32,
    pub id: String,
    pub name: String,
    pub settings: ProjectSettings,
    #[serde(default)]
    pub media: Vec<MediaItem>,
    #[serde(default)]
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub markers: Vec<Marker>,
    /// Cover (thumbnail) frame, timeline seconds; embedded into the exported video.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<f64>,
    /// Cover from a picture file instead of a frame (wins over `cover`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_image: Option<String>,
}

fn default_version() -> u32 {
    PROJECT_FORMAT_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSettings {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    #[serde(default = "default_bg")]
    pub background: String,
}

fn default_bg() -> String {
    "#000000".into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Video,
    Audio,
    Image,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    pub id: String,
    pub name: String,
    pub path: String,
    pub kind: MediaKind,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub fps: f64,
    #[serde(default)]
    pub has_audio: bool,
    #[serde(default)]
    pub has_video: bool,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Video,
    Audio,
    Text,
    /// Effect layers: apply to everything on the tracks below.
    Effect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub kind: TrackKind,
    pub name: String,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub clips: Vec<Clip>,
    /// Subtitle language of a text track created by speech-to-text ("tr", "kmr", "en").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClipKind {
    Media,
    Text,
    Color,
    /// Adjustment layer: its `effect` / `filters` apply to the picture below it.
    Effect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub kind: ClipKind,
    #[serde(default)]
    pub media_id: Option<String>,
    /// Position on the timeline, seconds.
    pub start: f64,
    /// Length on the timeline, seconds (after speed is applied).
    pub duration: f64,
    /// Source offset, seconds.
    #[serde(default)]
    pub in_point: f64,
    #[serde(default = "one")]
    pub speed: f64,
    #[serde(default = "one")]
    pub volume: f64,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    #[serde(default)]
    pub transform: Transform,
    #[serde(default)]
    pub filters: Filters,
    #[serde(default)]
    pub text: Option<TextStyle>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub transition_in: Option<Transition>,
    #[serde(default)]
    pub effect: Option<Effect>,
    /// FFT noise reduction on the clip audio (export).
    #[serde(default)]
    pub denoise: bool,
    /// Sound editing (EQ, filters, compressor, echo, pan…).
    #[serde(default)]
    pub audio: Option<AudioFx>,
    #[serde(default)]
    pub crop: Option<Crop>,
    /// Behind the clip: "blur" = a blurred copy of it, "color" = `bg_color`.
    #[serde(default)]
    pub bg_fill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_color: Option<String>,
    /// How a photo / video is sized to the frame: contain (default), cover,
    /// stretch, stretchX, stretchY. Mirrors `fitSize` in project.ts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fit: Option<String>,
    /// Picture timing of a centred transition (engine/transitions.ts
    /// `centerTransitions`, export only): the picture starts `v_lead` s before
    /// the sound, holding its first frame for `v_hold` s; `v_trim` s were cut
    /// off its end; `v_in` is the sound's in point.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub v_lead: f64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub v_trim: f64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub v_hold: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub v_in: Option<f64>,
    #[serde(default)]
    pub mask: Option<Mask>,
    /// Exit animation (fade, zoom, slide-*), the mirror of `transition_in`.
    #[serde(default)]
    pub anim_out: Option<Transition>,
    /// Louder / quieter stretches of the clip (source seconds), applied on top of `volume`.
    #[serde(default)]
    pub volume_ranges: Vec<VolumeRange>,
    /// Repeat the source when the clip is longer than it (animated stickers).
    #[serde(default, rename = "loop", skip_serializing_if = "std::ops::Not::not")]
    pub looped: bool,
    /// Position keyframes (clip-local seconds, project pixels like `transform.x/y`).
    /// Between keys the position moves linearly; before the first / after the last it holds.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pos_keys: Vec<PosKey>,
    /// Speed ramp over the source (mirrors src/engine/speed.ts).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ramp: Option<SpeedRamp>,
    /// Zoom move (push in / pull out; mirrors `ZoomMove` in project.ts).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zoom: Option<ZoomMove>,
    /// Timeline colour label (UI only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Entry / looping / per-letter text animations. Kept as-is for saving; the
    /// export reads them through `motion` (built by src/engine/motion.ts).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anim_in: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anim_loop: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_anim: Option<serde_json::Value>,
    /// Export only: the layer's motion as FFmpeg expressions (never saved by the app).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<Motion>,
}

/// Layer motion for the export, built by src/engine/motion.ts (`MotionExport`):
/// FFmpeg expressions of the clip-local time `L`. Offsets are project pixels,
/// `rot` degrees, `sx`/`sy`/`alpha` factors. Empty = channel unused.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Motion {
    pub dx: String,
    pub dy: String,
    pub sx: String,
    pub sy: String,
    pub rot: String,
    pub alpha: String,
    /// Clip-local windows where `alpha` differs from 1.
    pub alpha_spans: Vec<(f64, f64)>,
    /// `dx`/`dy` include the position keyframes.
    pub keys: bool,
}

/// Longest expression we accept from the frontend (keyframes with many keys are long).
pub const MAX_EXPR_LEN: usize = 64 * 1024;

/// Expressions come from the project JSON and are pasted into the filter graph:
/// only the characters our generators emit are allowed, so a crafted project
/// cannot close the quotes and add filters (no `'` `:` `;` `[` `]` `\` `=`).
pub fn safe_expr(e: &str) -> bool {
    !e.trim().is_empty()
        && e.len() <= MAX_EXPR_LEN
        && e.bytes().all(|b| b.is_ascii_alphanumeric() || b" _+-*/().,^".contains(&b))
}

impl Motion {
    /// All channels are safe to put in the graph.
    pub fn is_safe(&self) -> bool {
        // An empty channel means "unused".
        [&self.dx, &self.dy, &self.sx, &self.sy, &self.rot, &self.alpha].iter().all(|e| e.trim().is_empty() || safe_expr(e))
            && self.alpha_spans.len() <= 4096
            && self.alpha_spans.iter().all(|(a, b)| a.is_finite() && b.is_finite())
    }

    /// The expression `e`, which reads clip time with `ld(0)`, with register 0
    /// set to the time expression `lt` once (no text substitution).
    pub fn at(e: &str, lt: &str) -> String {
        format!("(st(0,{lt});{e})")
    }
}

/// Speed over the clip's footage (source seconds): `start_speed` until `in_from`,
/// eased to the clip's `speed` by `in_to`, eased out to `end_speed` between
/// `out_from` and `out_to`. Played as constant-speed steps (RAMP_STEPS per ease),
/// exactly as the preview does (src/engine/speed.ts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpeedRamp {
    pub in_from: f64,
    pub in_to: f64,
    pub out_from: f64,
    pub out_to: f64,
    pub start_speed: f64,
    pub end_speed: f64,
}

pub const RAMP_STEPS: usize = 12;

fn clamp_speed(v: f64) -> f64 {
    if v.is_finite() && v != 0.0 { v.clamp(0.1, 16.0) } else { 1.0 }
}

/// A stretch of source `[a, b)` played at speed `v`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Piece {
    pub a: f64,
    pub b: f64,
    pub v: f64,
}

impl SpeedRamp {
    /// The whole source axis as constant-speed pieces (mirrors `rampPieces`).
    pub fn pieces(&self, mid: f64) -> Vec<Piece> {
        let m = clamp_speed(mid);
        let s0 = clamp_speed(self.start_speed);
        let s1 = clamp_speed(self.end_speed);
        let in_from = self.in_from;
        let in_to = self.in_to.max(in_from);
        let out_from = self.out_from.max(in_to);
        let out_to = self.out_to.max(out_from);
        let blend = |a: f64, b: f64, u: f64| {
            let e = u * u * (3.0 - 2.0 * u);
            (a.ln() + (b.ln() - a.ln()) * e).exp()
        };
        let mut out = vec![Piece { a: f64::NEG_INFINITY, b: in_from, v: s0 }];
        let ease = |out: &mut Vec<Piece>, from: f64, to: f64, va: f64, vb: f64| {
            if to - from < 1e-6 {
                return;
            }
            let step = (to - from) / RAMP_STEPS as f64;
            for k in 0..RAMP_STEPS {
                let b = if k == RAMP_STEPS - 1 { to } else { from + (k + 1) as f64 * step };
                out.push(Piece { a: from + k as f64 * step, b, v: blend(va, vb, (k as f64 + 0.5) / RAMP_STEPS as f64) });
            }
        };
        ease(&mut out, in_from, in_to, s0, m);
        if out_from > in_to {
            out.push(Piece { a: in_to, b: out_from, v: m });
        }
        ease(&mut out, out_from, out_to, m, s1);
        out.push(Piece { a: out_to, b: f64::INFINITY, v: s1 });
        out
    }
}

/// Zoom move (mirrors `ZoomMove` / `zoomAmount` in project.ts).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomMove {
    /// "in" | "out" | "inOut"
    pub mode: String,
    pub scale: f64,
    #[serde(default)]
    pub in_len: f64,
    #[serde(default)]
    pub out_len: f64,
    #[serde(default)]
    pub fx: f64,
    #[serde(default)]
    pub fy: f64,
    #[serde(default)]
    pub smooth: bool,
}

impl ZoomMove {
    /// Move lengths fitted to a clip of `duration` seconds (mirrors `zoomLens`).
    pub fn lens(&self, duration: f64) -> (f64, f64) {
        let mut i = if self.mode == "out" { 0.0 } else { self.in_len.max(0.0) };
        let mut o = if self.mode == "in" { 0.0 } else { self.out_len.max(0.0) };
        if i + o > duration && i + o > 0.0 {
            let k = duration / (i + o);
            i *= k;
            o *= k;
        }
        (i, o)
    }
}

/// One keyframe of a clip (position; scale, rotation, opacity and easing are
/// kept for saving — the export reads them through `Clip::motion`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PosKey {
    pub t: f64,
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub s: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub o: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e: Option<String>,
}

/// A stretch of the source whose level is multiplied by `gain` (short ramps at the edges).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VolumeRange {
    /// Source time, seconds.
    pub start: f64,
    pub end: f64,
    /// Level multiplier, 0..4.
    pub gain: f64,
}

/// Sound settings of a clip. Mirrors `AudioFx` in src/types/project.ts and the
/// Web Audio graph in src/engine/audio.ts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AudioFx {
    /// -1 (left) … 1 (right).
    pub pan: f64,
    /// Shelf / peak gains in dB.
    pub bass: f64,
    pub mid: f64,
    pub treble: f64,
    /// High-pass cut-off in Hz (0 = off).
    pub low_cut: f64,
    /// Low-pass cut-off in Hz (0 = off).
    pub high_cut: f64,
    pub compress: bool,
    /// Echo amount 0..1.
    pub echo: f64,
    /// Loudness normalisation (export only).
    pub normalize: bool,
    /// Pitch shift in semitones (-12..12).
    pub pitch: f64,
    pub robot: bool,
    /// Vibrato depth 0..1.
    pub vibrato: f64,
    pub flanger: bool,
    /// Distortion drive 0..1.
    pub distortion: f64,
    /// Noise gate (export only).
    pub gate: bool,
    pub mono: bool,
    /// Clean boost in dB (0..24) followed by a peak limiter, so quiet sound gets
    /// louder without clipping.
    pub boost: f64,
    /// Room reverb 0..1: six early reflections (REVERB_TAPS in export.rs / audio.ts).
    pub reverb: f64,
}

/// Video effect (see src/engine/effects.ts). Unknown kinds are ignored.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Effect {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default = "default_intensity")]
    pub intensity: f64,
}

fn default_intensity() -> f64 {
    0.6
}

/// Entry transition. `kind` is one of: fade, dip, slide-left, slide-right,
/// slide-up, slide-down, wipe-left, wipe-right, zoom, circle. Unknown kinds
/// are ignored so newer project files still render.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    #[serde(rename = "type")]
    pub kind: String,
    pub duration: f64,
    /// Export only: shape-reveal mask (src/engine/masks.ts) over X, Y, W, H and progress Q.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expr: Option<String>,
}

impl Clip {
    pub fn end(&self) -> f64 {
        self.start + self.duration
    }

    /// Constant-speed pieces of the source (one infinite piece without a ramp).
    pub fn speed_pieces(&self) -> Vec<Piece> {
        match &self.ramp {
            Some(r) => r.pieces(self.speed),
            None => vec![Piece { a: f64::NEG_INFINITY, b: f64::INFINITY, v: clamp_speed(self.speed) }],
        }
    }

    /// Source seconds reached `local` timeline seconds after the clip start (mirrors `srcAt`).
    pub fn src_at(&self, local: f64) -> f64 {
        if self.ramp.is_none() {
            return self.in_point + local * clamp_speed(self.speed);
        }
        let pieces = self.speed_pieces();
        if local <= 0.0 {
            let v = pieces.iter().find(|p| self.in_point >= p.a && self.in_point < p.b).map(|p| p.v).unwrap_or(1.0);
            return self.in_point + local * v;
        }
        let mut left = local;
        let mut s = self.in_point;
        for p in pieces {
            if p.b <= s {
                continue;
            }
            let time = (p.b - s) / p.v;
            if time >= left || !p.b.is_finite() {
                return s + left * p.v;
            }
            left -= time;
            s = p.b;
        }
        s
    }

    /// The clip as its sound plays: a centred transition moves only the picture
    /// (mirrors `soundClip` in transitions.ts).
    pub fn sound_view(&self) -> Clip {
        if self.v_lead <= 0.0 && self.v_trim <= 0.0 {
            return self.clone();
        }
        let mut c = self.clone();
        c.start += self.v_lead;
        c.duration += self.v_trim - self.v_lead;
        c.in_point = self.v_in.unwrap_or(self.in_point);
        c.v_lead = 0.0;
        c.v_trim = 0.0;
        c.v_hold = 0.0;
        c
    }

    /// Source seconds of the picture at clip-local `local`: a centred transition
    /// may hold the first frame for `v_hold` s.
    pub fn picture_src_at(&self, local: f64) -> f64 {
        if self.v_hold > 0.0 {
            self.src_at((local - self.v_hold).max(0.0))
        } else {
            self.src_at(local)
        }
    }
}

fn one() -> f64 {
    1.0
}

fn is_zero(v: &f64) -> bool {
    *v == 0.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transform {
    /// Offset of the layer centre from the canvas centre, in project pixels.
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default = "one")]
    pub scale: f64,
    /// Degrees, clockwise.
    #[serde(default)]
    pub rotation: f64,
    #[serde(default = "one")]
    pub opacity: f64,
    /// Stretch per axis, on top of `scale`.
    #[serde(default = "one")]
    pub sx: f64,
    #[serde(default = "one")]
    pub sy: f64,
}

impl Transform {
    /// Total horizontal and vertical scale.
    pub fn axes(&self) -> (f64, f64) {
        ((self.scale * self.sx).max(0.01), (self.scale * self.sy).max(0.01))
    }
}

impl Default for Transform {
    fn default() -> Self {
        Self { x: 0.0, y: 0.0, scale: 1.0, rotation: 0.0, opacity: 1.0, sx: 1.0, sy: 1.0 }
    }
}

/// Colour filters. Semantics match CSS canvas filters so the preview and the
/// export agree: brightness/contrast/saturation are multipliers (1 = neutral),
/// blur is a gaussian sigma in project pixels, hue is degrees.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filters {
    #[serde(default = "one")]
    pub brightness: f64,
    #[serde(default = "one")]
    pub contrast: f64,
    #[serde(default = "one")]
    pub saturation: f64,
    #[serde(default)]
    pub blur: f64,
    #[serde(default)]
    pub hue: f64,
    #[serde(default)]
    pub grayscale: f64,
    #[serde(default)]
    pub sepia: f64,
    /// Per-channel gains (white balance), 1 = neutral.
    #[serde(default = "one")]
    pub r_gain: f64,
    #[serde(default = "one")]
    pub g_gain: f64,
    #[serde(default = "one")]
    pub b_gain: f64,
    /// Tone and split toning (src/engine/colortools.ts).
    #[serde(default)]
    pub shadows: f64,
    #[serde(default)]
    pub highlights: f64,
    #[serde(default = "shadow_hue")]
    pub shadow_hue: f64,
    #[serde(default)]
    pub shadow_tint: f64,
    #[serde(default = "highlight_hue")]
    pub highlight_hue: f64,
    #[serde(default)]
    pub highlight_tint: f64,
    /// 0 off, 1 green screen, 2 blue screen, 3 remove black, 4 remove white.
    #[serde(default)]
    pub key_mode: f64,
    #[serde(default = "half")]
    pub key_strength: f64,
}

fn shadow_hue() -> f64 {
    200.0
}
fn highlight_hue() -> f64 {
    30.0
}
fn half() -> f64 {
    0.5
}

impl Default for Filters {
    fn default() -> Self {
        Self {
            brightness: 1.0,
            contrast: 1.0,
            saturation: 1.0,
            blur: 0.0,
            hue: 0.0,
            grayscale: 0.0,
            sepia: 0.0,
            r_gain: 1.0,
            g_gain: 1.0,
            b_gain: 1.0,
            shadows: 0.0,
            highlights: 0.0,
            shadow_hue: 200.0,
            shadow_tint: 0.0,
            highlight_hue: 30.0,
            highlight_tint: 0.0,
            key_mode: 0.0,
            key_strength: 0.5,
        }
    }
}

/// Crop as fractions of the source (left, top, right, bottom).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Crop {
    pub l: f64,
    pub t: f64,
    pub r: f64,
    pub b: f64,
}

impl Crop {
    pub fn is_set(&self) -> bool {
        self.l + self.t + self.r + self.b > 1e-4
    }
    /// Kept fraction of width / height.
    pub fn keep(&self) -> (f64, f64) {
        ((1.0 - self.l - self.r).clamp(0.05, 1.0), (1.0 - self.t - self.b).clamp(0.05, 1.0))
    }
}

/// Conceal (blur / pixelate / black) or highlight a region of the picture.
/// `x`/`y` = centre, `w`/`h` = size, all as fractions of the layer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Mask {
    /// "blur" | "pixel" | "black" | "highlight"
    pub mode: String,
    /// "rect" | "ellipse"
    pub shape: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// 0..1 strength.
    pub amount: f64,
    /// Seconds into the clip where the mask starts / stops (None = clip start / end).
    pub start: Option<f64>,
    pub end: Option<f64>,
}

impl Mask {
    /// Active window in clip-local seconds, or None when it covers the whole clip.
    pub fn window(&self, clip_duration: f64) -> Option<(f64, f64)> {
        let s = self.start.unwrap_or(0.0).clamp(0.0, clip_duration);
        let e = self.end.unwrap_or(clip_duration).clamp(s, clip_duration);
        (s > 1e-3 || e < clip_duration - 1e-3).then_some((s, e))
    }
}

impl Default for Mask {
    fn default() -> Self {
        Self { mode: "blur".into(), shape: "rect".into(), x: 0.5, y: 0.5, w: 0.3, h: 0.3, amount: 0.6, start: None, end: None }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStyle {
    pub content: String,
    #[serde(default)]
    pub font_family: String,
    #[serde(default)]
    pub font_size: f64,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub align: String,
    #[serde(default)]
    pub stroke_color: String,
    #[serde(default)]
    pub stroke_width: f64,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub shadow: bool,
    // Rendered by the frontend (text is rasterized); kept so files round-trip.
    #[serde(default)]
    pub color2: Option<String>,
    #[serde(default)]
    pub glow: Option<String>,
    #[serde(default)]
    pub letter_spacing: f64,
    /// Callout shape (arrow, ellipse…) drawn instead of / with the text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub id: String,
    pub time: f64,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub color: String,
}

impl Project {
    pub fn duration(&self) -> f64 {
        self.tracks
            .iter()
            .flat_map(|t| t.clips.iter())
            .map(Clip::end)
            .fold(0.0, f64::max)
    }

    pub fn media(&self, id: &str) -> Option<&MediaItem> {
        self.media.iter().find(|m| m.id == id)
    }
}

#[cfg(test)]
mod expr_tests {
    use super::safe_expr;
    #[test]
    fn safe_expr_rejects_graph_syntax() {
        assert!(safe_expr("(1-pow(1-clip(min(L,0.6)/0.6,0,1),3))*-120"));
        assert!(safe_expr("lt(hypot(X-W/2,Y-H/2),Q*W)"));
        for bad in ["1'", "1:2", "1;movie=x", "a[b]", "a=b", "a\\b", "", "   "] {
            assert!(!safe_expr(bad), "{bad}");
        }
        assert!(!safe_expr(&"1".repeat(super::MAX_EXPR_LEN + 1)));
    }

    /// Clip time is bound once with st(0, …); the expression is kept verbatim (no letter substitution).
    #[test]
    fn motion_at_binds_time_without_substitution() {
        let lt = "(t-(1.5))*2+LQ";
        let e = "min(ld(0),2.9999)*PI+0.5";
        assert_eq!(super::Motion::at(e, lt), format!("(st(0,{lt});{e})"));
    }
}

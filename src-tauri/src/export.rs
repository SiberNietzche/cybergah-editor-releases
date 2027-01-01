//! Renders a [`Project`] to a file by compiling it into a single FFmpeg
//! `filter_complex` graph. The graph builder is a pure function so it can be
//! unit-tested without FFmpeg.
//!
//! Layer model: a solid background canvas, then every visible clip overlaid
//! bottom track first (the top track in the UI is drawn last / on top).
//! Text clips arrive as full-frame transparent PNGs rendered by the frontend
//! with the exact same code used for the preview, so text is WYSIWYG.

use crate::error::{AppError, AppResult};
use crate::ffmpeg::{command, tools};
use crate::project::{Motion, Clip, ClipKind, MediaKind, Project, TrackKind};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Mp4,
    Webm,
    Mov,
    Gif,
    Mp3,
    Wav,
    Mkv,
    Avi,
    Flac,
    Ogg,
}

impl Format {
    pub fn extension(self) -> &'static str {
        match self {
            Format::Mp4 => "mp4",
            Format::Webm => "webm",
            Format::Mov => "mov",
            Format::Gif => "gif",
            Format::Mp3 => "mp3",
            Format::Wav => "wav",
            Format::Mkv => "mkv",
            Format::Avi => "avi",
            Format::Flac => "flac",
            Format::Ogg => "ogg",
        }
    }

    /// FFmpeg muxer name: passed with `-f` so the output never depends on the file name.
    pub fn muxer(self) -> &'static str {
        match self {
            Format::Mp4 => "mp4",
            Format::Webm => "webm",
            Format::Mov => "mov",
            Format::Gif => "gif",
            Format::Mp3 => "mp3",
            Format::Wav => "wav",
            Format::Mkv => "matroska",
            Format::Avi => "avi",
            Format::Flac => "flac",
            Format::Ogg => "ogg",
        }
    }

    pub fn has_video(self) -> bool {
        !matches!(self, Format::Mp3 | Format::Wav | Format::Flac | Format::Ogg)
    }
    /// Subtitle codec for soft (selectable) subtitle tracks, if the container has one.
    fn subtitle_codec(self) -> Option<&'static str> {
        match self {
            Format::Mp4 | Format::Mov => Some("mov_text"),
            Format::Mkv => Some("srt"),
            Format::Webm => Some("webvtt"),
            _ => None,
        }
    }
    pub fn has_audio(self) -> bool {
        !matches!(self, Format::Gif)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSettings {
    pub format: Format,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub quality: Quality,
    /// "auto" | "libx264" | "h264_nvenc" | "h264_qsv" | "h264_amf"
    #[serde(default = "auto")]
    pub encoder: String,
    #[serde(default)]
    pub range_start: Option<f64>,
    #[serde(default)]
    pub range_end: Option<f64>,
    /// Soft subtitle tracks (SRT files) muxed into the output.
    #[serde(default)]
    pub subtitles: Vec<SubtitleFile>,
    /// Loudness target of the whole mix, LUFS (e.g. -14 for YouTube). None = as mixed.
    #[serde(default)]
    pub loudness: Option<f64>,
    /// Output shape differs from the project: fill it (crop) around this point
    /// (0..1 of the picture) instead of fitting it with black bars.
    #[serde(default)]
    pub reframe: Option<Reframe>,
    /// Two-pass loudness: values measured by the first pass.
    #[serde(skip)]
    pub measured: Option<Measured>,
    /// First loudness pass: audio only, measured to nowhere.
    #[serde(skip)]
    pub measure_only: bool,
    /// GIF first pass: the edit rendered losslessly to an intermediate file, so
    /// the slow part shows real progress (palettegen reports nothing until the end).
    #[serde(skip)]
    pub gif_stage: bool,
    /// Picture only, to a QuickTime (WebM) piece of a split render, see `plan_parts`.
    #[serde(skip)]
    pub video_only: bool,
    /// Picture already rendered: a concat list of the pieces, copied as they are.
    #[serde(skip)]
    pub video_from: Option<String>,
    /// The cover picture (a JPEG), shown over the first moments of the picture:
    /// sites and messengers take the first frame as the thumbnail and ignore the
    /// attached picture. Set only on a run that starts at the export's start.
    #[serde(skip)]
    pub cover_lead: Option<String>,
}

/// How long the cover stays at the start of the video: a few frames, at least 0.1 s.
pub fn cover_lead_seconds(fps: f64) -> f64 {
    (3.0 / fps.max(1.0)).max(0.1)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Reframe {
    pub x: f64,
    pub y: f64,
}

/// loudnorm's first-pass report.
#[derive(Debug, Clone, Default)]
pub struct Measured {
    pub i: f64,
    pub tp: f64,
    pub lra: f64,
    pub thresh: f64,
    pub offset: f64,
}

/// True peak ceiling of the loudness targets, dBTP.
const LOUD_TP: f64 = -1.0;

/// Master loudness filter: two-pass (linear gain) when measured, else one pass.
fn loudnorm_filter(target: f64, measured: Option<&Measured>) -> String {
    let base = format!("loudnorm=I={}:TP={}:LRA=11", n(target.clamp(-40.0, -5.0)), n(LOUD_TP));
    match measured {
        Some(m) => format!(
            "{base}:measured_I={}:measured_TP={}:measured_LRA={}:measured_thresh={}:offset={}:linear=true",
            n(m.i),
            n(m.tp),
            n(m.lra),
            n(m.thresh),
            n(m.offset)
        ),
        None => base,
    }
}

/// Parses loudnorm's `print_format=json` block from FFmpeg's log.
fn parse_loudnorm(log: &str) -> Option<Measured> {
    let start = log.rfind("\"input_i\"").and_then(|i| log[..i].rfind('{'))?;
    let end = start + log[start..].find('}')?;
    let block = &log[start..=end];
    let get = |key: &str| -> Option<f64> {
        let k = format!("\"{key}\"");
        let at = block.find(&k)? + k.len();
        let rest = &block[at..];
        let q1 = rest.find('"')? + 1;
        let q2 = q1 + rest[q1..].find('"')?;
        rest[q1..q2].trim().parse::<f64>().ok().filter(|v| v.is_finite())
    };
    Some(Measured { i: get("input_i")?, tp: get("input_tp")?, lra: get("input_lra")?, thresh: get("input_thresh")?, offset: get("target_offset")? })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleFile {
    pub path: String,
    /// "tr" | "kmr" | "en"
    pub lang: String,
}

/// ISO 639-2 code for container metadata.
fn iso639_2(lang: &str) -> &'static str {
    match lang {
        "tr" => "tur",
        "kmr" => "kmr",
        "en" => "eng",
        _ => "und",
    }
}

fn auto() -> String {
    "auto".into()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overlay {
    pub clip_id: String,
    /// PNG bytes, base64 encoded.
    #[serde(default)]
    pub png_base64: String,
    /// Or: a frame set (`frames_begin`) holding one PNG per export frame from clip-local 0.
    #[serde(default)]
    pub frames: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub project: Project,
    pub output_path: String,
    pub settings: ExportSettings,
    #[serde(default)]
    pub overlays: Vec<Overlay>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub progress: f64,
    pub seconds_done: f64,
    pub total_seconds: f64,
    pub speed: Option<String>,
    /// First loudness pass (sound only) rather than the export itself.
    pub measuring: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDone {
    pub output_path: String,
    pub ok: bool,
    pub cancelled: bool,
    pub error: Option<String>,
    pub elapsed_seconds: f64,
}

#[derive(Default)]
pub struct ExportState {
    busy: Mutex<bool>,
    child: Mutex<Option<Child>>,
    cancelled: Mutex<bool>,
}

// ---------------------------------------------------------------------------
// Graph builder
// ---------------------------------------------------------------------------

fn n(v: f64) -> String {
    let s = format!("{v:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() || s == "-0" { "0".into() } else { s.to_string() }
}

fn even(v: f64) -> u32 {
    let r = v.round().max(2.0) as u32;
    r + (r % 2)
}

/// When a layer is on screen: from the frame at `a` up to, not including, the frame at `b`.
/// FFmpeg's frame times are a hair off the real ones (frame 414 at 30 fps is
/// 13.799999999999999 s), so an exact limit dropped a clip's first frame: one black
/// frame at the cut. A millisecond is far less than a frame and far more than the error.
fn shown(a: f64, b: f64) -> String {
    format!("between(t,{},{})", n((a - 0.001).max(0.0)), n(b - 0.001))
}

/// Moves a layer to its start, on or just before that frame (never after: see `shown`).
fn layer_start(at: f64) -> String {
    format!("setpts=PTS+round({:.6}/TB)", (at - 0.0001).max(0.0))
}

/// `#rrggbb` / `#rrggbbaa` -> FFmpeg colour literal.
fn ff_color(c: &str) -> String {
    let hex = c.trim().trim_start_matches('#');
    if (hex.len() == 6 || hex.len() == 8) && hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
        format!("0x{hex}")
    } else {
        "black".into()
    }
}

/// Splits a tempo factor into a chain of `atempo` filters (each limited to 0.5..2).
fn atempo_chain(speed: f64) -> Vec<String> {
    let mut out = Vec::new();
    let mut s = speed.clamp(0.0625, 16.0);
    while s > 2.0 {
        out.push("atempo=2".into());
        s /= 2.0;
    }
    while s < 0.5 {
        out.push("atempo=0.5".into());
        s /= 0.5;
    }
    if (s - 1.0).abs() > 1e-4 {
        out.push(format!("atempo={}", n(s)));
    }
    out
}

/// A ramped clip's speed pieces over `[0, src_len)` source seconds after `src_in`,
/// relative to `src_in`; the last one runs on to infinity.
fn ramp_window(clip: &Clip, src_in: f64, src_len: f64) -> Vec<(f64, f64, f64)> {
    let mut out: Vec<(f64, f64, f64)> = Vec::new();
    for p in clip.speed_pieces() {
        let a = (p.a - src_in).max(0.0);
        let b = p.b - src_in;
        if b <= a + 1e-9 {
            continue;
        }
        if a >= src_len - 1e-9 && !out.is_empty() {
            break;
        }
        out.push((a, b, p.v));
    }
    if let Some(last) = out.last_mut() {
        last.1 = f64::INFINITY;
    }
    out
}

/// `setpts` for a clip's speed (None at 1x). A speed ramp maps source time T to
/// the sum of clip(T - a, 0, len) / v over its constant-speed pieces.
fn speed_setpts(clip: &Clip, src_in: f64, src_len: f64) -> Option<String> {
    if clip.ramp.is_none() {
        let s = clip.speed.clamp(0.1, 16.0);
        return ((s - 1.0).abs() > 1e-4).then(|| format!("setpts=PTS/{}", n(s)));
    }
    let tt = "(PTS*TB)";
    let terms: Vec<String> = ramp_window(clip, src_in, src_len)
        .iter()
        .map(|&(a, b, v)| {
            if b.is_finite() {
                format!("clip({tt}-{},0,{})/{}", n(a), n(b - a), n(v))
            } else {
                format!("max({tt}-{},0)/{}", n(a), n(v))
            }
        })
        .collect();
    Some(format!("setpts='({})/TB'", terms.join("+")))
}

/// How far into a zoom move at local time `lt` (mirrors `zoomAmount` in project.ts).
fn zoom_amount_expr(z: &crate::project::ZoomMove, lt: &str, d: f64) -> String {
    let (i, o) = z.lens(d);
    let ramp = |a: f64, b: f64| -> String {
        if b - a < 1e-6 {
            return format!("gte({lt},{})", n(a));
        }
        let k = format!("clip(({lt}-{})/{},0,1)", n(a), n(b - a));
        if z.smooth { format!("({k}*{k}*(3-2*{k}))") } else { k }
    };
    match z.mode.as_str() {
        "out" => format!("(1-{})", ramp(d - o, d)),
        "inOut" => format!("if(lt({lt},{}),{},1-{})", n(d - o), ramp(0.0, i), ramp(d - o, d)),
        _ => ramp(0.0, i),
    }
}

/// Per-frame scale factor of a clip's zoom move at local time `lt`.
fn zoom_factor_expr(clip: &Clip, lt: &str) -> Option<String> {
    let z = clip.zoom.as_ref()?;
    let s = z.scale.max(0.1);
    if (s - 1.0).abs() < 1e-4 {
        return None;
    }
    Some(format!("(1+{}*{})", n(s - 1.0), zoom_amount_expr(z, lt, clip.duration)))
}

/// Size of media of `mw`x`mh` in a `cw`x`ch` frame for a fit mode (default:
/// contain). Mirrors `fitSize` in project.ts.
fn fit_size(mode: Option<&str>, mw: u32, mh: u32, cw: u32, ch: u32) -> (f64, f64) {
    let (cwf, chf) = (cw as f64, ch as f64);
    if mw == 0 || mh == 0 {
        return (cwf, chf);
    }
    let (w, h) = (mw as f64, mh as f64);
    let r = (cwf / w).min(chf / h);
    match mode {
        Some("cover") => {
            let k = (cwf / w).max(chf / h);
            (w * k, h * k)
        }
        Some("stretch") => (cwf, chf),
        Some("stretchX") => (cwf, h * r),
        Some("stretchY") => (w * r, chf),
        _ => (w * r, h * r),
    }
}

fn color_filters(clip: &Clip) -> Vec<String> {
    let f = &clip.filters;
    let mut out = Vec::new();
    if (f.brightness - 1.0).abs() > 1e-3 {
        let b = n(f.brightness.max(0.0));
        out.push(format!("colorchannelmixer=rr={b}:gg={b}:bb={b}"));
    }
    if (f.contrast - 1.0).abs() > 1e-3 || (f.saturation - 1.0).abs() > 1e-3 {
        out.push(format!("eq=contrast={}:saturation={}", n(f.contrast.clamp(0.0, 4.0)), n(f.saturation.clamp(0.0, 3.0))));
    }
    if f.hue.abs() > 0.01 {
        out.push(format!("hue=h={}", n(f.hue)));
    }
    if f.grayscale > 0.001 {
        // Blend toward luma; matches CSS grayscale(amount).
        let g = f.grayscale.clamp(0.0, 1.0);
        let k = 1.0 - g;
        let m = |own: f64, w: f64| n(own * k + w * g);
        out.push(format!(
            "colorchannelmixer=rr={}:rg={}:rb={}:gr={}:gg={}:gb={}:br={}:bg={}:bb={}",
            m(1.0, 0.2126), m(0.0, 0.7152), m(0.0, 0.0722),
            m(0.0, 0.2126), m(1.0, 0.7152), m(0.0, 0.0722),
            m(0.0, 0.2126), m(0.0, 0.7152), m(1.0, 0.0722)
        ));
    }
    if f.sepia > 0.001 {
        let s = f.sepia.clamp(0.0, 1.0);
        let k = 1.0 - s;
        let m = |own: f64, w: f64| n(own * k + w * s);
        out.push(format!(
            "colorchannelmixer=rr={}:rg={}:rb={}:gr={}:gg={}:gb={}:br={}:bg={}:bb={}",
            m(1.0, 0.393), m(0.0, 0.769), m(0.0, 0.189),
            m(0.0, 0.349), m(1.0, 0.686), m(0.0, 0.168),
            m(0.0, 0.272), m(0.0, 0.534), m(1.0, 0.131)
        ));
    }
    if f.blur > 0.05 {
        out.push(format!("gblur=sigma={}", n(f.blur)));
    }
    // Colour tools last, as in the preview (SVG table transfer, then the key matrix).
    if let Some(t) = tone_tables(f) {
        out.push(format!("lutrgb=r='{}':g='{}':b='{}'", lut_expr(&t[0]), lut_expr(&t[1]), lut_expr(&t[2])));
    }
    if let Some(a) = key_alpha(f) {
        out.push("format=rgba".into());
        out.push(format!("geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip({a},0,1)'"));
    }
    if (f.r_gain - 1.0).abs() > 1e-3 || (f.g_gain - 1.0).abs() > 1e-3 || (f.b_gain - 1.0).abs() > 1e-3 {
        // Applied first in the preview (SVG colour matrix ahead of the CSS filters).
        out.insert(
            0,
            format!("colorchannelmixer=rr={}:gg={}:bb={}", n(f.r_gain.clamp(0.0, 3.0)), n(f.g_gain.clamp(0.0, 3.0)), n(f.b_gain.clamp(0.0, 3.0))),
        );
    }
    out
}

const TONE_POINTS: usize = 17;

fn round4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}

/// RGB (-0.5..0.5) of a saturated hue. Mirrors `hueVec` in colortools.ts.
fn hue_vec(deg: f64) -> [f64; 3] {
    let h = deg.rem_euclid(360.0) / 60.0;
    let x = 1.0 - ((h % 2.0) - 1.0).abs();
    let (r, g, b) = if h < 1.0 {
        (1.0, x, 0.0)
    } else if h < 2.0 {
        (x, 1.0, 0.0)
    } else if h < 3.0 {
        (0.0, 1.0, x)
    } else if h < 4.0 {
        (0.0, x, 1.0)
    } else if h < 5.0 {
        (x, 0.0, 1.0)
    } else {
        (1.0, 0.0, x)
    };
    [r - 0.5, g - 0.5, b - 0.5]
}

/// Tone / split-toning tables (None when unused). Mirrors `toneTables` in colortools.ts.
fn tone_tables(f: &crate::project::Filters) -> Option<[Vec<f64>; 3]> {
    let active = f.shadows.abs() > 1e-3 || f.highlights.abs() > 1e-3 || f.shadow_tint > 1e-3 || f.highlight_tint > 1e-3;
    if !active {
        return None;
    }
    let sh = f.shadows.clamp(-1.0, 1.0);
    let hi = f.highlights.clamp(-1.0, 1.0);
    let st = f.shadow_tint.clamp(0.0, 1.0);
    let ht = f.highlight_tint.clamp(0.0, 1.0);
    let sv = hue_vec(f.shadow_hue);
    let hv = hue_vec(f.highlight_hue);
    let ws = |x: f64| 6.75 * x * (1.0 - x) * (1.0 - x);
    let wh = |x: f64| 6.75 * x * x * (1.0 - x);
    let mut out: [Vec<f64>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for i in 0..TONE_POINTS {
        let x = i as f64 / (TONE_POINTS - 1) as f64;
        let base = x + 0.3 * sh * ws(x) + 0.3 * hi * wh(x);
        for c in 0..3 {
            let y = base + 0.3 * st * sv[c] * ws(x) + 0.3 * ht * hv[c] * wh(x);
            out[c].push(round4(y.clamp(0.0, 1.0)));
        }
    }
    Some(out)
}

/// Piecewise-linear `lutrgb` expression of a 0..1 table (same interpolation as
/// an SVG `table` transfer function).
fn lut_expr(t: &[f64]) -> String {
    let segs = t.len() - 1;
    let mut e = String::new();
    for k in 0..segs {
        let lin = format!("({}+({})*(val*{}/255-{k}))*255", n(t[k]), n(t[k + 1] - t[k]), segs);
        if k + 1 < segs {
            e.push_str(&format!("if(lt(val,{}),{lin},", n((k + 1) as f64 * 255.0 / segs as f64)));
        } else {
            e.push_str(&lin);
        }
    }
    e.push_str(&")".repeat(segs - 1));
    format!("clip({e},0,255)")
}

/// Key alpha expression (None = off). Mirrors `keySpec` / `applyKey` in colortools.ts.
fn key_alpha(f: &crate::project::Filters) -> Option<String> {
    let s = f.key_strength.clamp(0.0, 1.0);
    let (r, g, b) = ("r(X,Y)/255", "g(X,Y)/255", "b(X,Y)/255");
    let luma = format!("(0.2126*{r}+0.7152*{g}+0.0722*{b})");
    match f.key_mode.round() as i32 {
        1 => Some(format!("1-8*({g}-max({r},{b})-{})", n(0.25 - 0.2 * s))),
        2 => Some(format!("1-8*({b}-max({r},{g})-{})", n(0.25 - 0.2 * s))),
        3 => Some(format!("6*({luma}-{})", n(0.04 + 0.3 * s))),
        4 => Some(format!("6*({}-{luma})", n(1.0 - (0.04 + 0.3 * s)))),
        _ => None,
    }
}

/// Sepia as a colour mixer (CSS `sepia(amount)`).
fn sepia_mixer(s: f64) -> String {
    let s = s.clamp(0.0, 1.0);
    let k = 1.0 - s;
    let m = |own: f64, w: f64| n(own * k + w * s);
    format!(
        "colorchannelmixer=rr={}:rg={}:rb={}:gr={}:gg={}:gb={}:br={}:bg={}:bb={}",
        m(1.0, 0.393), m(0.0, 0.769), m(0.0, 0.189),
        m(0.0, 0.349), m(1.0, 0.686), m(0.0, 0.168),
        m(0.0, 0.272), m(0.0, 0.534), m(1.0, 0.131)
    )
}

/// Brightness flicker (old film / flicker), as an `eq` brightness offset.
/// The preview multiplies by `flickerAt` (1 + amp·…); around mid-grey that is an
/// offset of half the swing.
fn flicker_eq(lt: &str, amp: f64) -> Vec<String> {
    vec![
        "format=yuva444p".into(),
        format!("eq=brightness='{}*sin(37*{lt})*sin(13*{lt}+0.7)':eval=frame", n(0.5 * amp)),
        "format=rgba".into(),
    ]
}

/// Film grain strength (preview `grain` 0..1 overlay) as FFmpeg `noise` strength.
fn grain_noise(g: f64) -> String {
    let s = (8.0 + 88.0 * (g - 0.1)).round().max(2.0) as u32;
    format!("noise=c0s={s}:c0f=t+u:c1s={s}:c1f=t+u:c2s={s}:c2f=t+u")
}

/// Duotone colours (dark → light). Mirrors DUOTONE in effects.ts.
const DUOTONE: [[f64; 3]; 2] = [[0.1, 0.04, 0.2], [1.0, 0.42, 0.45]];

/// Region conceal / highlight. Works on the layer at its current size; the
/// region is cut out, processed and laid back (same in the preview).
/// `win` = stream-time window in which the mask is active (None = always).
fn mask_filters(m: &crate::project::Mask, unit: f64, tag: &str, win: Option<(f64, f64)>) -> Vec<String> {
    let en = win.map(|(a, b)| format!(":enable='between(t,{},{})'", n(a), n(b))).unwrap_or_default();
    let w = m.w.clamp(0.02, 1.0);
    let h = m.h.clamp(0.02, 1.0);
    let x0 = (m.x - w / 2.0).clamp(0.0, 1.0 - w);
    let y0 = (m.y - h / 2.0).clamp(0.0, 1.0 - h);
    let a = m.amount.clamp(0.0, 1.0);
    let crop = format!("crop=w=iw*{}:h=ih*{}:x=iw*{}:y=ih*{}", n(w), n(h), n(x0), n(y0));
    let ellipse = if m.shape == "ellipse" {
        ",geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(pow((X-W/2)/(W/2),2)+pow((Y-H/2)/(H/2),2),1),alpha(X,Y),0)'"
    } else {
        ""
    };
    let pos = format!("x=main_w*{}:y=main_h*{}", n(x0), n(y0));
    let proc = match m.mode.as_str() {
        "pixel" => {
            let b = (unit * (0.01 + 0.05 * a)).round().clamp(2.0, 1024.0) as u32;
            format!("pixelize=w={b}:h={b}")
        }
        "black" => "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill".into(),
        _ => format!("gblur=sigma={}", n(unit * (0.008 + 0.03 * a))),
    };
    if m.mode == "highlight" {
        let dim = n(0.3 + 0.5 * a);
        vec![format!(
            "split[{tag}a][{tag}b];[{tag}a]drawbox=x=0:y=0:w=iw:h=ih:color=black@{dim}:t=fill{en}[{tag}d];[{tag}b]{crop},format=rgba{ellipse}[{tag}c];[{tag}d][{tag}c]overlay={pos}{en}"
        )]
    } else {
        vec![format!(
            "split[{tag}a][{tag}b];[{tag}b]{crop},{proc},format=rgba{ellipse}[{tag}c];[{tag}a][{tag}c]overlay={pos}{en}"
        )]
    }
}

/// Exit animation kinds (mirror of the entry slides / zoom / fade).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Out {
    Fade,
    Zoom,
    Slide(i8, i8),
}

fn parse_anim_out(clip: &Clip) -> Option<(Out, f64)> {
    let a = clip.anim_out.as_ref()?;
    let kind = match a.kind.as_str() {
        "fade" => Out::Fade,
        "zoom" => Out::Zoom,
        // Direction the layer leaves towards.
        "slide-left" => Out::Slide(-1, 0),
        "slide-right" => Out::Slide(1, 0),
        "slide-up" => Out::Slide(0, -1),
        "slide-down" => Out::Slide(0, 1),
        _ => return None,
    };
    Some((kind, a.duration.clamp(0.05, clip.duration.max(0.05))))
}

/// Ease-in progress through the exit (0 → 1) for a local-time expression.
fn out_progress(lt: &str, duration: f64, d: f64) -> String {
    format!("pow(min(max(({lt}-{})/{},0),1),2)", n(duration - d), n(d))
}

/// Entry transition kinds. Slide carries the direction the clip travels *from*
/// (x: 1 = from the right, -1 = from the left; y: 1 = from below, -1 = from above).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Tr {
    Fade,
    Dip,
    Slide(i8, i8),
    WipeLeft,
    WipeRight,
    Zoom,
    Circle,
    WipeUp,
    WipeDown,
    Diamond,
    Blinds,
    Clock,
    ZoomOut,
    FlashWhite,
    /// Incoming clip slides in while the outgoing one is pushed out the other side.
    Push(i8, i8),
    /// Fast horizontal push with motion blur on both pictures.
    Whip(i8),
    /// Outgoing clip zooms in and fades; incoming one settles from a zoom.
    ZoomThrough,
    Doors,
    Barn,
    BlindsH,
    Checker,
    Box,
    /// Cross-fade with both pictures blurred.
    BlurDissolve,
    /// Shape reveal from the frontend (`Transition::expr`, src/engine/masks.ts).
    Mask,
    /// The incoming clip moves (its `Clip::motion`); the outgoing one stays under it.
    Moving,
}

/// Blur sigma of the whip transition, as a fraction of min(frame w, h). Mirrors WHIP_BLUR.
const WHIP_BLUR: f64 = 0.02;

impl Tr {
    /// Direction the incoming picture travels from (slide, push and whip).
    fn slide_dir(self) -> Option<(i8, i8)> {
        match self {
            Tr::Slide(x, y) | Tr::Push(x, y) => Some((x, y)),
            Tr::Whip(x) => Some((x, 0)),
            _ => None,
        }
    }
}

/// Darkness the outgoing tail reaches under a fade/wipe transition. Mirrors TAIL_SHADE in transitions.ts.
const TAIL_SHADE: f64 = 0.4;
/// Fraction of the transition over which the shade ramps in. Mirrors TAIL_SHADE_RAMP.
const TAIL_SHADE_RAMP: f64 = 0.3;

/// Fade and wipe transitions shade the outgoing picture so they stay visible when
/// both sides show the same footage (two halves of one split clip).
fn tail_shaded(kind: Tr) -> bool {
    matches!(
        kind,
        Tr::Fade | Tr::WipeLeft | Tr::WipeRight | Tr::WipeUp | Tr::WipeDown | Tr::Circle | Tr::Diamond | Tr::Blinds | Tr::Clock
            | Tr::Doors | Tr::Barn | Tr::BlindsH | Tr::Checker | Tr::Box | Tr::BlurDissolve | Tr::Mask
    )
}

fn parse_transition(clip: &Clip) -> Option<(Tr, f64)> {
    let t = clip.transition_in.as_ref()?;
    let kind = match t.kind.as_str() {
        "fade" => Tr::Fade,
        "dip" => Tr::Dip,
        "slide-left" => Tr::Slide(1, 0),
        "slide-right" => Tr::Slide(-1, 0),
        "slide-up" => Tr::Slide(0, 1),
        "slide-down" => Tr::Slide(0, -1),
        "wipe-left" => Tr::WipeLeft,
        "wipe-right" => Tr::WipeRight,
        "zoom" => Tr::Zoom,
        "circle" => Tr::Circle,
        "wipe-up" => Tr::WipeUp,
        "wipe-down" => Tr::WipeDown,
        "diamond" => Tr::Diamond,
        "blinds" => Tr::Blinds,
        "clock" => Tr::Clock,
        "zoom-out" => Tr::ZoomOut,
        "flash" => Tr::FlashWhite,
        "push-left" => Tr::Push(1, 0),
        "push-right" => Tr::Push(-1, 0),
        "push-up" => Tr::Push(0, 1),
        "push-down" => Tr::Push(0, -1),
        "whip-left" => Tr::Whip(1),
        "whip-right" => Tr::Whip(-1),
        "zoom-through" => Tr::ZoomThrough,
        "doors" => Tr::Doors,
        "barn" => Tr::Barn,
        "blinds-h" => Tr::BlindsH,
        "checker" => Tr::Checker,
        "box" => Tr::Box,
        "blur-dissolve" => Tr::BlurDissolve,
        // Newer kinds: a mask expression, or motion carried by the clip.
        _ if t.expr.as_deref().is_some_and(crate::project::safe_expr) => Tr::Mask,
        // Motion transitions: the incoming clip's motion does the work (same list as motion.ts).
        "spin" | "spin-zoom" | "shake" | "pull" | "bounce" | "flip" | "glitch" | "swing" => Tr::Moving,
        // Unknown kinds are ignored rather than failing the export.
        _ => return None,
    };
    let d = t.duration.clamp(0.05, clip.duration.max(0.05));
    Some((kind, d))
}

/// Ease-out quadratic of a progress expression, clamped to 0..1.
/// Mirrors `easeOut` in src/engine/transitions.ts.
fn ease(progress: &str) -> String {
    format!("(1-pow(1-min(max({progress},0),1),2))")
}

/// Filters applied to the incoming clip in its own (0-based) time.
/// (The white part of `FlashWhite` is applied earlier, on the opaque picture.)
fn transition_filters(kind: Tr, d: f64, expr: Option<&str>) -> Vec<String> {
    let ds = n(d);
    let p = ease(&format!("T/{ds}"));
    let enable = format!("enable='between(t,0,{ds})'");
    let mask = |cond: String| {
        format!("geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if({cond},alpha(X,Y),0)':{enable}")
    };
    match kind {
        Tr::Fade => vec![format!("fade=t=in:st=0:d={ds}:alpha=1")],
        Tr::Dip => vec![format!("fade=t=in:st={}:d={}:alpha=1", n(d / 2.0), n(d / 2.0))],
        Tr::Zoom => vec![format!("fade=t=in:st=0:d={}:alpha=1", n(d * 0.6))],
        Tr::Slide(..) => vec![], // animated in the overlay position
        Tr::WipeLeft => vec![mask(format!("lt(X,W*{p})"))],
        Tr::WipeRight => vec![mask(format!("gt(X,W*(1-{p}))"))],
        Tr::Circle => vec![mask(format!("lt(hypot(X-W/2,Y-H/2),hypot(W,H)/2*{p})"))],
        Tr::WipeUp => vec![mask(format!("gt(Y,H*(1-{p}))"))],
        Tr::WipeDown => vec![mask(format!("lt(Y,H*{p})"))],
        Tr::Diamond => vec![mask(format!("lt(abs(X-W/2)/W+abs(Y-H/2)/H,{p})"))],
        Tr::Blinds => vec![mask(format!("lt(mod(X,W/8),W/8*{p})"))],
        Tr::Clock => vec![mask(format!("lt(mod(atan2(X-W/2,H/2-Y)+2*PI,2*PI),2*PI*{p})"))],
        Tr::ZoomOut => vec![format!("fade=t=in:st=0:d={}:alpha=1", n(d * 0.6))],
        Tr::FlashWhite => vec![format!("fade=t=in:st=0:d={}:alpha=1", n(d * 0.25))],
        Tr::Push(..) => vec![],
        Tr::Whip(_) => vec![], // blur added by the caller (needs the frame size)
        Tr::ZoomThrough => vec![format!("fade=t=in:st=0:d={}:alpha=1", n(d * 0.6))],
        Tr::Doors => vec![mask(format!("lt(abs(X-W/2),W/2*{p})"))],
        Tr::Barn => vec![mask(format!("lt(abs(Y-H/2),H/2*{p})"))],
        Tr::BlindsH => vec![mask(format!("lt(mod(Y,H/8),H/8*{p})"))],
        Tr::Box => vec![mask(format!("lt(abs(X-W/2),W/2*{p})*lt(abs(Y-H/2),H/2*{p})"))],
        Tr::Checker => vec![mask(format!(
            "if(eq(mod(floor(X/(W/8))+floor(Y/(H/6)),2),0),lt(mod(X,W/8),W/8*min(1,2*{p})),lt(mod(X,W/8),W/8*max(0,2*{p}-1)))"
        ))],
        Tr::BlurDissolve => vec![format!("fade=t=in:st=0:d={ds}:alpha=1")], // blur added by the caller
        // The mask reads its progress with `ld(1)`: set once, no text substitution.
        Tr::Mask => expr.map(|e| vec![mask(format!("(st(1,{p});{e})"))]).unwrap_or_default(),
        Tr::Moving => vec![],
    }
}

/// Video effects. Every formula mirrors `effectState` in src/engine/effects.ts.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fx {
    ZoomIn,
    ZoomOut,
    /// 1 = image drifts left, -1 = right.
    Pan(i8),
    Pulse,
    Shake,
    Wobble,
    Flash,
    Vignette,
    Letterbox,
    Frame,
    Mirror,
    Invert,
    Pixelate,
    RgbSplit,
    Glow,
    Grain,
    Strobe,
    Blur,
    Vhs,
    OldFilm,
    Flicker,
    Posterize,
    Sharpen,
    Duotone,
    Impact,
    Split4,
    Symmetry,
}

fn parse_effect(clip: &Clip) -> Option<(Fx, f64)> {
    let e = clip.effect.as_ref()?;
    let fx = match e.kind.as_str() {
        "zoom-in" => Fx::ZoomIn,
        "zoom-out" => Fx::ZoomOut,
        "pan-left" => Fx::Pan(1),
        "pan-right" => Fx::Pan(-1),
        "pulse" => Fx::Pulse,
        "shake" => Fx::Shake,
        "wobble" => Fx::Wobble,
        "flash" => Fx::Flash,
        "vignette" => Fx::Vignette,
        "letterbox" => Fx::Letterbox,
        "frame" => Fx::Frame,
        "mirror" => Fx::Mirror,
        "invert" => Fx::Invert,
        "pixelate" => Fx::Pixelate,
        "rgb-split" => Fx::RgbSplit,
        "glow" => Fx::Glow,
        "grain" => Fx::Grain,
        "strobe" => Fx::Strobe,
        "blur" => Fx::Blur,
        "vhs" => Fx::Vhs,
        "old-film" => Fx::OldFilm,
        "flicker" => Fx::Flicker,
        "posterize" => Fx::Posterize,
        "sharpen" => Fx::Sharpen,
        "duotone" => Fx::Duotone,
        "impact" => Fx::Impact,
        "split4" => Fx::Split4,
        "symmetry" => Fx::Symmetry,
        _ => return None,
    };
    Some((fx, e.intensity.clamp(0.0, 1.0)))
}

/// Picture ("look") effects. `t0` is the stream time of the effect's local
/// time 0, `unit` = min(project width, height) in pixels, `tag` makes graph
/// labels unique, `text` = the layer is a transparent full-frame text PNG.
/// Mirrors `effectState` + `drawFx` in src/engine/effects.ts.
fn look_filters(fx: Option<(Fx, f64)>, t0: f64, flash_ok: bool, unit: f64, tag: &str, text: bool) -> Vec<String> {
    let Some((fx, i)) = fx else { return Vec::new() };
    let lt = format!("(t-({}))", n(t0));
    if text && !matches!(fx, Fx::Mirror | Fx::Blur) {
        return Vec::new();
    }
    match fx {
        Fx::Vignette => vec![format!("vignette=angle={}", n(std::f64::consts::PI / 5.0 * (0.5 + i))), "format=rgba".into()],
        Fx::Letterbox => {
            let k = n(0.06 + 0.1 * i);
            vec![
                format!("drawbox=x=0:y=0:w=iw:h=ih*{k}:color=black:t=fill"),
                format!("drawbox=x=0:y=ih-ih*{k}:w=iw:h=ih*{k}:color=black:t=fill"),
            ]
        }
        Fx::Frame => vec![format!("drawbox=x=0:y=0:w=iw:h=ih:color=white:t='min(iw,ih)*{}'", n(0.02 + 0.04 * i))],
        // On RGBA `fade` also fades alpha; run it on opaque RGB.
        Fx::Flash if flash_ok => vec![
            "format=rgb24".into(),
            format!("fade=t=in:st={}:d={}:color=white", n(t0.max(0.0)), n(0.2 + 0.5 * i)),
            "format=rgba".into(),
        ],
        Fx::Mirror => vec!["hflip".into()],
        Fx::Invert => vec!["negate".into()],
        Fx::Pixelate => {
            let b = (unit * (0.01 + 0.05 * i)).round().clamp(2.0, 1024.0) as u32;
            vec![format!("pixelize=w={b}:h={b}")]
        }
        Fx::RgbSplit => {
            let d = (unit * (0.004 + 0.012 * i)).round().max(1.0) as i32;
            vec![format!("rgbashift=rh={d}:bh=-{d}")]
        }
        Fx::Glow => {
            let s = n(unit * 0.012 * (1.0 + i));
            let a = n(0.35 + 0.4 * i);
            vec![format!("split[{tag}a][{tag}b];[{tag}b]gblur=sigma={s}[{tag}c];[{tag}a][{tag}c]blend=all_mode=screen:all_opacity={a}")]
        }
        Fx::Grain => {
            let s = (8.0 + 22.0 * i).round() as u32;
            vec![format!("noise=c0s={s}:c0f=t+u:c1s={s}:c1f=t+u:c2s={s}:c2f=t+u"), "format=rgba".into()]
        }
        Fx::Strobe => {
            let p = n(0.3 - 0.15 * i);
            vec![format!("drawbox=x=0:y=0:w=iw:h=ih:color=white@0.85:t=fill:enable='lt(mod({lt},{p}),{p}/2)'")]
        }
        Fx::Blur => vec![format!("gblur=sigma={}", n(unit * (0.004 + 0.016 * i)))],
        Fx::Vhs => {
            let d = (unit * (0.002 + 0.006 * i)).round().max(1.0) as i32;
            let step = (0.006 * unit).round().max(4.0);
            let lh = (step / 3.0).round().max(1.0);
            vec![
                format!("rgbashift=rh={d}:bh=-{d}"),
                "format=yuva444p".into(),
                format!("eq=saturation={}:contrast=1.05", n(1.2 + 0.4 * i)),
                "format=rgba".into(),
                format!("gblur=sigma={}", n(unit * 0.0008)),
                grain_noise(0.08 + 0.12 * i),
                format!("drawgrid=w=iw:h={}:t={}:c=black@{}", n(step), n(lh), n(0.12 + 0.2 * i)),
                "format=rgba".into(),
            ]
        }
        Fx::OldFilm => {
            let mut v = vec![sepia_mixer(0.4 + 0.5 * i)];
            v.extend(flicker_eq(&lt, 0.04 + 0.04 * i));
            v.push(grain_noise(0.12 + 0.2 * i));
            v.push(format!("vignette=angle={}", n(std::f64::consts::PI / 5.0 * (0.6 + 0.6 * i))));
            v.push("format=rgba".into());
            v
        }
        Fx::Flicker => flicker_eq(&lt, 0.08 + 0.17 * i),
        Fx::Posterize => {
            let l = (8.0 - 5.0 * i).round().max(2.0) as i32;
            let e = format!("min(floor(val*{l}/255),{})*255/{}", l - 1, l - 1);
            vec![format!("lutrgb=r='{e}':g='{e}':b='{e}'")]
        }
        Fx::Sharpen => {
            let a = ((0.3 + 1.2 * i) * 100.0).round() / 100.0;
            let k = format!("0 {m} 0 {m} {c} {m} 0 {m} 0", m = n(-a), c = n(1.0 + 4.0 * a));
            vec![
                "format=gbrap".into(),
                format!("convolution='{k}:{k}:{k}:0 0 0 0 1 0 0 0 0':0rdiv=1:1rdiv=1:2rdiv=1:3rdiv=1"),
                "format=rgba".into(),
            ]
        }
        Fx::Duotone => {
            let i2 = ((0.5 + 0.5 * i) * 1000.0).round() / 1000.0;
            let l = [0.2126, 0.7152, 0.0722];
            let row = |c: usize| -> [f64; 4] {
                let d = (DUOTONE[1][c] - DUOTONE[0][c]) * i2;
                let m = |k: usize| round4((if k == c { 1.0 - i2 } else { 0.0 }) + d * l[k]);
                [m(0), m(1), m(2), round4(i2 * DUOTONE[0][c])]
            };
            let (r, g, b) = (row(0), row(1), row(2));
            vec![
                format!(
                    "colorchannelmixer=rr={}:rg={}:rb={}:gr={}:gg={}:gb={}:br={}:bg={}:bb={}",
                    n(r[0]), n(r[1]), n(r[2]), n(g[0]), n(g[1]), n(g[2]), n(b[0]), n(b[1]), n(b[2])
                ),
                format!("lutrgb=r='clip(val+{},0,255)':g='clip(val+{},0,255)':b='clip(val+{},0,255)'", n(r[3] * 255.0), n(g[3] * 255.0), n(b[3] * 255.0)),
            ]
        }
        Fx::Split4 => vec![format!(
            "split=4[{tag}a][{tag}b][{tag}c][{tag}d];[{tag}a]scale=trunc(iw/2):trunc(ih/2)[{tag}e];[{tag}b]scale=trunc(iw/2):trunc(ih/2)[{tag}f];[{tag}c]scale=trunc(iw/2):trunc(ih/2)[{tag}g];[{tag}d]scale=trunc(iw/2):trunc(ih/2)[{tag}h];[{tag}e][{tag}f][{tag}g][{tag}h]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0"
        )],
        Fx::Symmetry => vec![format!(
            "split[{tag}a][{tag}b];[{tag}b]crop=trunc(iw/2):ih:0:0,hflip[{tag}c];[{tag}a][{tag}c]overlay=x=W-w:y=0"
        )],
        _ => Vec::new(),
    }
}

/// Clamped 0..1 progress through the clip for a local-time expression.
fn progress(lt: &str, duration: f64) -> String {
    format!("min(max(({lt})/{},0),1)", n(duration.max(0.01)))
}

/// Scale factor of an effect: a constant part and an optional per-frame
/// expression of local time `lt`.
fn effect_scale(fx: Option<(Fx, f64)>, lt: &str, duration: f64) -> (f64, Option<String>) {
    let Some((fx, i)) = fx else { return (1.0, None) };
    let r = progress(lt, duration);
    match fx {
        Fx::ZoomIn => (1.0, Some(format!("(1+{}*{r})", n(0.3 * i)))),
        Fx::ZoomOut => (1.0, Some(format!("(1+{}*(1-{r}))", n(0.3 * i)))),
        Fx::Pulse => (1.0, Some(format!("(1+{}*pow(sin(PI*({lt})),2))", n(0.12 * i)))),
        Fx::Impact => (1.0, Some(format!("(1+{}*exp(-6*max({lt},0)))", n(0.2 * i)))),
        Fx::Pan(_) => (1.0 + 0.25 * i, None),
        Fx::Shake => (1.0 + 0.06 * i, None),
        _ => (1.0, None),
    }
}

/// Extra overlay x / y terms (overlay time `lt`).
fn effect_offsets(fx: Option<(Fx, f64)>, lt: &str, duration: f64) -> (String, String) {
    match fx {
        Some((Fx::Shake, i)) => {
            let a = n(0.025 * i);
            (format!("+({a}*main_w*sin(43*({lt})))"), format!("+({a}*main_h*sin(31*({lt})+1.3))"))
        }
        Some((Fx::Impact, i)) => {
            let a = n(0.03 * i);
            (
                format!("+({a}*main_w*exp(-6*max({lt},0))*sin(50*({lt})))"),
                format!("+({a}*main_h*exp(-6*max({lt},0))*sin(37*({lt})+0.9))"),
            )
        }
        Some((Fx::Pan(dir), i)) => {
            let s = 1.0 + 0.25 * i;
            let k = n((s - 1.0) / (2.0 * s));
            (format!("+({dir}*{k}*overlay_w*(1-2*{}))", progress(lt, duration)), String::new())
        }
        _ => (String::new(), String::new()),
    }
}

/// Overlay x / y terms for position keyframes at clip-local time `lt`: the
/// keyed position minus the base `transform` (already in the overlay position).
/// Piecewise linear: x0 + Σ (x[i+1] - x[i]) · clamp((lt - t[i]) / (t[i+1] - t[i])).
fn pos_key_offsets(keys: &[crate::project::PosKey], lt: &str, bx: f64, by: f64) -> (String, String) {
    if keys.is_empty() {
        return (String::new(), String::new());
    }
    let mut k: Vec<&crate::project::PosKey> = keys.iter().collect();
    k.sort_by(|a, b| a.t.total_cmp(&b.t));
    let axis = |get: fn(&crate::project::PosKey) -> f64, base: f64| {
        let mut e = n(get(k[0]) - base);
        for w in k.windows(2) {
            let dv = get(w[1]) - get(w[0]);
            let dt = w[1].t - w[0].t;
            if dv.abs() < 1e-6 {
                continue;
            }
            if dt < 1e-6 {
                // Two keys at the same moment: jump.
                e.push_str(&format!("+({})*gte({lt},{})", n(dv), n(w[0].t)));
            } else {
                e.push_str(&format!("+({})*min(max(({lt}-{})/{},0),1)", n(dv), n(w[0].t), n(dt)));
            }
        }
        format!("+({e})")
    };
    (axis(|p| p.x, bx), axis(|p| p.y, by))
}

/// Seconds of the linear ramp at each edge of a volume range (preview: same value).
pub const RANGE_RAMP: f64 = 0.08;

/// FFmpeg `volume` expression for a clip's volume ranges. `t` is the clip-local
/// output time; the source time is `src_in + t * speed`. Each range multiplies
/// the level by `1 + (gain - 1) * w`, where `w` ramps 0 → 1 → 0 at its edges.
fn volume_ranges_expr(ranges: &[crate::project::VolumeRange], src_in: f64, speed: f64) -> Option<String> {
    let src = format!("({}+t*{})", n(src_in), n(speed));
    let parts: Vec<String> = ranges
        .iter()
        .filter(|r| r.end - r.start > 0.01 && (r.gain - 1.0).abs() > 1e-3)
        .map(|r| {
            let g = r.gain.clamp(0.0, 4.0);
            let ramp = RANGE_RAMP.min((r.end - r.start) / 2.0).max(0.001);
            format!(
                "(1+{}*clip(({src}-{})/{r},0,1)*clip(({}-{src})/{r},0,1))",
                n(g - 1.0),
                n(r.start),
                n(r.end),
                r = n(ramp)
            )
        })
        .collect();
    (!parts.is_empty()).then(|| parts.join("*"))
}

/// Clean boost: gain, then a look-ahead limiter at -1 dBFS (no auto level).
fn boost_filters(db: f64) -> Vec<String> {
    vec![
        format!("volume={}dB", n(db.clamp(0.0, 24.0))),
        "alimiter=limit=0.891:attack=5:release=80:level=0".into(),
    ]
}

/// Sound editing filters. Mirrors the Web Audio graph in src/engine/audio.ts:
/// high-pass → low-pass → bass shelf (100 Hz) → mid peak (1 kHz) → treble shelf
/// (3 kHz) → compressor → echo (250 ms) → loudness → pan.
fn audio_fx_filters(a: &crate::project::AudioFx) -> Vec<String> {
    let mut v = Vec::new();
    if a.gate {
        v.push("agate=threshold=0.03:ratio=10:attack=5:release=100".into());
    }
    if a.pitch.abs() > 0.05 {
        // Resample-based shift with tempo compensation (input is 48 kHz here).
        let r = 2f64.powf(a.pitch.clamp(-12.0, 12.0) / 12.0);
        v.push(format!("asetrate={},aresample=48000,atempo={}", n(48000.0 * r), n(1.0 / r)));
    }
    if a.low_cut > 1.0 {
        v.push(format!("highpass=f={}", n(a.low_cut.clamp(20.0, 2000.0))));
    }
    if a.high_cut > 1.0 {
        v.push(format!("lowpass=f={}", n(a.high_cut.clamp(500.0, 20000.0))));
    }
    if a.bass.abs() > 0.05 {
        v.push(format!("bass=g={}:f=100", n(a.bass.clamp(-24.0, 24.0))));
    }
    if a.mid.abs() > 0.05 {
        v.push(format!("equalizer=f=1000:t=q:w=1:g={}", n(a.mid.clamp(-24.0, 24.0))));
    }
    if a.treble.abs() > 0.05 {
        v.push(format!("treble=g={}:f=3000", n(a.treble.clamp(-24.0, 24.0))));
    }
    if a.robot {
        // Ring modulation at 50 Hz (the preview multiplies by the same sine).
        v.push("aformat=channel_layouts=stereo".into());
        v.push("aeval=val(0)*sin(2*PI*50*t)|val(1)*sin(2*PI*50*t):c=same".into());
    }
    // Flanger before vibrato: the other order produces NaN samples in FFmpeg.
    if a.flanger {
        v.push("flanger=delay=3:depth=2:regen=40:speed=0.25".into());
    }
    if a.vibrato > 0.01 {
        // A 6 Hz swept delay. (FFmpeg's own `vibrato` filter intermittently emits
        // NaN samples, which makes the AAC encoder fail.)
        let depth = n((3.0 * (0.1 + 0.6 * a.vibrato)).clamp(0.1, 10.0));
        v.push(format!("flanger=delay=1:depth={depth}:regen=0:width=100:speed=6:shape=sinusoidal"));
    }
    if a.distortion > 0.01 {
        v.push(format!("volume={},asoftclip=type=tanh", n(1.0 + 9.0 * a.distortion.clamp(0.0, 1.0))));
    }
    if a.compress {
        v.push("acompressor=threshold=0.1:ratio=4:attack=5:release=100:makeup=2".into());
    }
    if a.echo > 0.01 {
        v.push(format!("aecho=1:1:250:{}", n((0.6 * a.echo).clamp(0.0, 0.9))));
    }
    if a.reverb > 0.01 {
        let r = a.reverb.clamp(0.0, 1.0);
        let delays: Vec<String> = REVERB_TAPS.iter().map(|(d, _)| n(d * 1000.0)).collect();
        let decays: Vec<String> = REVERB_TAPS.iter().map(|(_, k)| n((k * r).max(0.001))).collect();
        v.push(format!("aecho=1:1:{}:{}", delays.join("|"), decays.join("|")));
    }
    if a.normalize {
        v.push("loudnorm=I=-16:TP=-1.5:LRA=11".into());
        v.push("aresample=48000".into());
    }
    if a.mono {
        v.push("aformat=channel_layouts=stereo".into());
        v.push("pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1".into());
    }
    if a.pan.abs() > 0.01 {
        let p = a.pan.clamp(-1.0, 1.0);
        let (l, r) = ((1.0 - p).min(1.0), (1.0 + p).min(1.0));
        v.push("aformat=channel_layouts=stereo".into());
        v.push(format!("pan=stereo|c0={}*c0|c1={}*c1", n(l), n(r)));
    }
    v
}

/// Room reverb reflections: (seconds, relative level). Mirrors REVERB_TAPS in audio.ts.
const REVERB_TAPS: [(f64, f64); 6] = [(0.047, 0.6), (0.079, 0.5), (0.113, 0.42), (0.151, 0.35), (0.199, 0.28), (0.263, 0.22)];

/// Opacity and the clip's fade in / out (plus `extra` fades: (fade in?, local start, length)).
/// `t0` is the frame time of the clip's local 0; see `local_fades`.
fn fades_and_opacity(clip: &Clip, t0: f64, extra: &[(bool, f64, f64)]) -> Vec<String> {
    let mut out = Vec::new();
    let op = clip.transform.opacity.clamp(0.0, 1.0);
    if op < 0.999 {
        out.push(format!("colorchannelmixer=aa={}", n(op)));
    }
    let mut fades = clip_fades(clip);
    fades.extend_from_slice(extra);
    out.extend(local_fades(&fades, t0, false));
    out
}

/// The clip's own fades in clip-local time: (fade in?, start, length).
fn clip_fades(clip: &Clip) -> Vec<(bool, f64, f64)> {
    let fi = clip.fade_in.clamp(0.0, clip.duration);
    let fo = clip.fade_out.clamp(0.0, clip.duration);
    vec![(true, 0.0, fi), (false, clip.duration - fo, fo)]
}

/// `fade` / `afade` filters for fades given in clip-local time, on frames whose time
/// is clip-local time + `t0`. When the clip's head is cut away (export range, a piece
/// of a split render) `t0` is negative: the frames are re-timed to clip-local time for
/// the fades and back, so a fade continues where it is instead of starting again from
/// transparent / silent (`fade` cannot start before 0 nor at a partial level).
fn local_fades(fades: &[(bool, f64, f64)], t0: f64, audio: bool) -> Vec<String> {
    let fades: Vec<&(bool, f64, f64)> = fades.iter().filter(|f| f.2 > 0.001).collect();
    if fades.is_empty() {
        return Vec::new();
    }
    let shift = (-t0).max(0.0);
    let base = t0 + shift;
    let (pts, fade, alpha) = if audio { ("asetpts", "afade", "") } else { ("setpts", "fade", ":alpha=1") };
    let mut v = Vec::new();
    if shift > 1e-9 {
        v.push(format!("{pts}=PTS+{}/TB", n(shift)));
    }
    for (fade_in, st, d) in fades {
        let t = if *fade_in { "in" } else { "out" };
        // Sound going down along a straight line seems to last only its final seconds: squared
        // (fadeGain in render.ts plays the same).
        let curve = if audio && !*fade_in { ":curve=qua" } else { "" };
        v.push(format!("{fade}=t={t}:st={}:d={}{alpha}{curve}", n(base + st.max(0.0)), n(*d)));
    }
    if shift > 1e-9 {
        v.push(format!("{pts}=PTS-{}/TB", n(shift)));
    }
    v
}

/// A text overlay given as an image sequence pattern (per-letter animation frames).
/// Part of a picture `size` px long (centred at `off` px from the frame centre, drawn at
/// zoom >= `kmin`) that can be inside a `frame` px frame: (start, length), both even.
/// Generous by a margin so blurs near the frame edge still see real pixels.
fn visible_span(frame: u32, size: u32, off: f64, kmin: f64) -> (u32, u32) {
    const MARGIN: f64 = 48.0;
    let (half_f, half_p) = (frame as f64 / 2.0, size as f64 / 2.0);
    // Ends of the visible range in picture units from its centre: (frame end - off) / zoom.
    // An end on the picture's own side shrinks toward its centre as the zoom grows.
    let lo = if -half_f - off < 0.0 { (-half_f - off) / kmin } else { 0.0 } - MARGIN;
    let hi = if half_f - off > 0.0 { (half_f - off) / kmin } else { 0.0 } + MARGIN;
    let start = ((lo + half_p).floor().max(0.0) as u32) & !1;
    let end = ((hi + half_p).ceil().min(size as f64).max(0.0) as u32).max(start + 2);
    let len = (end - start + 1) & !1;
    let len = len.min(size - start).max(2);
    (start, len)
}

/// Repeats a single (already fitted) picture frame for `dur` seconds at `fps`.
fn still_loop(dur: f64, fps: f64) -> Vec<String> {
    let frames = (dur * fps).ceil() as u64 + 1;
    vec![
        format!("loop=loop={frames}:size=1"),
        // A picture comes in with 1/25 s steps: its copies would sit unevenly at 30 fps
        // (a zooming photo stutters, a transition is a frame off).
        "settb=AVTB".into(),
        format!("setpts=N/({})/TB", n(fps)),
        format!("trim=duration={}", n(dur)),
    ]
}

fn is_frame_sequence(p: &std::path::Path) -> bool {
    p.to_string_lossy().contains("%05d")
}

pub struct BuiltCommand {
    pub args: Vec<String>,
    pub duration: f64,
    /// Output frame rate (0 for sound only): progress also counts frames.
    pub fps: f64,
    /// Share of the whole export this run covers (start, end), for multi-pass exports.
    pub span: (f64, f64),
}

/// Builds the complete FFmpeg argument list (excluding the program itself).
pub fn build_args(
    project: &Project,
    settings: &ExportSettings,
    overlays: &HashMap<String, PathBuf>,
    output: &str,
    hw_encoders: &[String],
) -> AppResult<BuiltCommand> {
    let (pw, ph) = (project.settings.width.max(16), project.settings.height.max(16));
    let fps = if settings.fps > 0.0 { settings.fps } else { project.settings.fps.max(1.0) };
    let range_start = settings.range_start.unwrap_or(0.0).max(0.0);
    let range_end = settings.range_end.unwrap_or_else(|| project.duration());
    let total = range_end - range_start;
    if total <= 0.01 {
        return Err(AppError::Export("the timeline is empty".into()));
    }
    // Every file FFmpeg opens must be a file on this computer (see `uri::is_local_path`):
    // project files come from other people, and FFmpeg also speaks http, concat:, …
    let used = project.tracks.iter().flat_map(|t| &t.clips).filter_map(|c| c.media_id.as_deref());
    for id in used {
        if let Some(m) = project.media(id).filter(|m| !crate::uri::is_local_path(&m.path)) {
            return Err(AppError::Export(format!("not a file on this computer: {}", m.path)));
        }
    }
    if let Some(sf) = settings.subtitles.iter().find(|sf| !crate::uri::is_local_path(&sf.path)) {
        return Err(AppError::Export(format!("not a file on this computer: {}", sf.path)));
    }

    let mut args: Vec<String> = vec!["-hide_banner".into(), "-y".into(), "-nostdin".into()];
    // Split render: pieces are picture only; the last pass copies them and adds the sound.
    let render_video = settings.format.has_video() && settings.video_from.is_none();
    let want_audio = settings.format.has_audio() && !settings.video_only;
    let mut inputs = 0usize;
    let mut graph: Vec<String> = Vec::new();
    let mut audio_labels: Vec<String> = Vec::new();

    let mut push_input = |args: &mut Vec<String>, extra: Vec<String>| -> usize {
        // Decoder threads each hold whole frames (see `X264_LOW_MEMORY`).
        if cfg!(target_os = "android") {
            args.extend(s(&["-threads", "2"]));
        }
        args.extend(extra);
        inputs += 1;
        inputs - 1
    };

    if let Some(list) = &settings.video_from {
        push_input(&mut args, s(&["-f", "concat", "-safe", "0", "-i", list]));
    }
    if render_video {
        graph.push(format!(
            "color=c={}:s={pw}x{ph}:r={}:d={},format=rgba[base0]",
            ff_color(&project.settings.background),
            n(fps),
            n(total)
        ));
    }
    let mut base = "base0".to_string();
    let mut layer = 0usize;

    // Bottom track first so the top track ends up on top.
    for track in project.tracks.iter().rev() {
        // Within a track later clips draw over earlier ones (transitions rely on it).
        let mut ordered: Vec<&Clip> = track.clips.iter().collect();
        ordered.sort_by(|a, b| a.start.total_cmp(&b.start));
        for (ci, clip) in ordered.iter().copied().enumerate() {
            // Clip the clip to the export range.
            let cs = clip.start.max(range_start);
            let ce = clip.end().min(range_end);
            if ce - cs <= 0.001 {
                continue;
            }
            let head = cs - clip.start; // timeline seconds trimmed from the clip head
            let dur = ce - cs;
            // Entry transition (only when the clip head is inside the export range).
            let trans = if head < 1e-6 { parse_transition(clip) } else { None };
            let fx = parse_effect(clip);
            // Tail: keep drawing under the next clip while its transition plays.
            let next_tr = ordered
                .get(ci + 1)
                .filter(|next| (next.start - clip.end()).abs() < 1e-3)
                .and_then(|next| parse_transition(next))
                .filter(|_| clip.end() <= range_end + 1e-6);
            let (tail, tail_dip, tail_shade) = next_tr
                .map(|(kind, d)| (d.min(range_end - clip.end()).max(0.0), kind == Tr::Dip, tail_shaded(kind).then_some(d)))
                .unwrap_or((0.0, false, None));
            // The outgoing tail's own motion (push / whip / zoom-through).
            let tail_tr = next_tr.filter(|_| tail > 0.0);
            let render_dur = dur + tail;
            let start_out = cs - range_start;
            // Picture source: a centred transition may hold the first frame for a moment.
            let src_in = clip.picture_src_at(head);
            // Source seconds behind `d` timeline seconds from the (trimmed) head.
            let src_len = |d: f64| (clip.picture_src_at(head + d) - src_in).max(0.0);
            let hold_rem = (clip.v_hold - head).max(0.0);
            // Fades stay in untrimmed clip-local time (`local_fades`); colour filters
            // see the trimmed part.
            let mut c = clip.clone();
            c.duration = dur;

            let media = clip.media_id.as_deref().and_then(|id| project.media(id));

            // ---------------- video layer ----------------
            let wants_video = render_video && !track.hidden && track.kind != TrackKind::Audio;

            // Effect layer: re-render the picture composed so far through the
            // effect and show that version while the layer is active.
            if clip.kind == ClipKind::Effect {
                let filters = color_filters(&c);
                if !wants_video || (fx.is_none() && filters.is_empty()) {
                    continue;
                }
                let l = layer;
                let t0 = start_out - head; // stream time of the layer's local 0
                let local = format!("t-{}", n(t0));
                let mut fc: Vec<String> = Vec::new();
                let (mut c0, k) = effect_scale(fx, &local, clip.duration);
                if let Some((Fx::Wobble, i)) = fx {
                    c0 = 1.0 + 0.1 * i; // zoom in a little so rotated corners stay covered
                }
                if (c0 - 1.0).abs() > 1e-6 {
                    fc.push(format!("scale=w='iw*{c}':h='ih*{c}'", c = n(c0)));
                }
                // A size that changes every frame must come last: `fade`, `geq` and
                // friends reject frames whose size differs from the first one.
                let dyn_scale = k.map(|k| format!("scale=w='iw*{k}':h='ih*{k}':eval=frame"));
                fc.push("format=rgba".into());
                fc.extend(filters);
                fc.extend(look_filters(fx, t0, head < 1e-6, pw.min(ph) as f64, &format!("g{l}"), false));
                if let Some(m) = &clip.mask {
                    let win = m.window(clip.duration).map(|(a, b)| (t0 + a, t0 + b));
                    fc.extend(mask_filters(m, pw.min(ph) as f64, &format!("k{l}"), win));
                }
                if let Some((Fx::Wobble, i)) = fx {
                    let a = format!("{}*PI/180*sin(2*PI*0.7*({local}))", n(4.0 * i));
                    fc.push(format!("rotate=a='{a}':ow=iw:oh=ih:c=black"));
                }
                fc.extend(local_fades(&clip_fades(clip), t0, false));
                fc.extend(dyn_scale);
                let (ex, ey) = effect_offsets(fx, &local, clip.duration);
                let next = format!("base{}", l + 1);
                graph.push(format!("[{base}]split[ek{l}][ef{l}]"));
                graph.push(format!("[ef{l}]{}[eo{l}]", fc.join(",")));
                graph.push(format!(
                    "[ek{l}][eo{l}]overlay=x='(main_w-overlay_w)/2{ex}':y='(main_h-overlay_h)/2{ey}':format=rgb:enable='{}'[{next}]",
                    shown(start_out, start_out + dur)
                ));
                base = next;
                layer += 1;
                continue;
            }

            if wants_video {
                let mut chain: Vec<String> = Vec::new();
                let src_label: String;
                let mut size: Option<(f64, f64)> = None;
                let mut positioned = true;
                // A still picture is decoded and scaled once, then repeated (see `still_loop`).
                let mut still = false;
                let crop = clip.crop.as_ref().filter(|c| c.is_set() && clip.kind == ClipKind::Media);
                // Size of the (cropped) picture in the frame (contain, cover, stretch…).
                let mode = clip.fit.as_deref();
                let fit = |mw: u32, mh: u32| match crop {
                    Some(c) => {
                        let (kw, kh) = c.keep();
                        fit_size(mode, ((mw as f64) * kw).round().max(1.0) as u32, ((mh as f64) * kh).round().max(1.0) as u32, pw, ph)
                    }
                    None => fit_size(mode, mw, mh, pw, ph),
                };

                match clip.kind {
                    ClipKind::Media => {
                        let Some(m) = media else { continue };
                        if m.kind == MediaKind::Audio {
                            // handled in the audio section
                            src_label = String::new();
                        } else if m.kind == MediaKind::Image {
                            let idx = push_input(&mut args, vec!["-i".into(), m.path.clone()]);
                            src_label = format!("{idx}:v");
                            size = Some(fit(m.width, m.height));
                            still = true;
                        } else {
                            let mut input: Vec<String> = Vec::new();
                            if crate::media::has_vp9_alpha(&m.path) {
                                // Keep the sticker's transparency (native vp9 decoder drops alpha).
                                input.extend(["-c:v".into(), "libvpx-vp9".into()]);
                            }
                            // A looping clip (sticker stretched past its length) repeats the source.
                            let looping = clip.looped && m.duration > 0.1;
                            let seek = if looping { src_in % m.duration } else { src_in };
                            if looping {
                                input.extend(["-stream_loop".into(), "-1".into()]);
                            }
                            input.extend([
                                "-ss".into(), n(seek), "-t".into(), n(src_len(render_dur) + 0.05),
                                "-i".into(), m.path.clone(),
                            ]);
                            let idx = push_input(&mut args, input);
                            src_label = format!("{idx}:v");
                            size = Some(fit(m.width, m.height));
                        }
                        // Blurred copy filling the frame behind the clip (vertical video in a
                        // landscape project, etc.). Its own input keeps the graph simple.
                        if clip.bg_fill.as_deref() == Some("blur") && m.kind != MediaKind::Audio {
                            let bidx = if m.kind == MediaKind::Image {
                                push_input(&mut args, vec!["-i".into(), m.path.clone()])
                            } else {
                                push_input(&mut args, vec!["-ss".into(), n(src_in), "-t".into(), n(src_len(dur) + 0.05), "-i".into(), m.path.clone()])
                            };
                            let fill = format!("scale={pw}:{ph}:force_original_aspect_ratio=increase,crop={pw}:{ph}");
                            let blur = format!("gblur=sigma={}", n(pw.min(ph) as f64 * 0.035));
                            let mut bc: Vec<String> = Vec::new();
                            if m.kind == MediaKind::Image {
                                bc.extend([fill, blur, "format=rgba".into()]);
                                bc.extend(still_loop(dur, fps));
                            } else {
                                bc.push("setpts=PTS-STARTPTS".to_string());
                                bc.extend(speed_setpts(clip, src_in, src_len(dur)));
                                bc.push(format!("fps={}", n(fps)));
                                if hold_rem > 1e-6 {
                                    bc.push(format!("tpad=start_mode=clone:start_duration={}", n(hold_rem)));
                                }
                                bc.push(format!("trim=duration={}", n(dur)));
                                bc.extend([fill, blur, "format=rgba".into()]);
                            }
                            bc.extend(fades_and_opacity(clip, -head, &[]));
                            bc.push(layer_start(start_out));
                            let bl = format!("bg{layer}");
                            graph.push(format!("[{bidx}:v]{}[{bl}]", bc.join(",")));
                            let next = format!("base{}", layer + 1);
                            graph.push(format!(
                                "[{base}][{bl}]overlay=x=0:y=0:eof_action=pass:format=rgb:enable='{}'[{next}]",
                                shown(start_out, start_out + dur)
                            ));
                            base = next;
                            layer += 1;
                        }
                        // A colour filling the frame behind the clip.
                        if clip.bg_fill.as_deref() == Some("color") && m.kind != MediaKind::Audio {
                            let bl = format!("bg{layer}");
                            let mut bc = vec![format!(
                                "color=c={}:s={pw}x{ph}:r={}:d={}",
                                ff_color(clip.bg_color.as_deref().unwrap_or("#000000")),
                                n(fps),
                                n(dur)
                            )];
                            bc.push("format=rgba".into());
                            bc.extend(fades_and_opacity(clip, -head, &[]));
                            bc.push(layer_start(start_out));
                            graph.push(format!("{}[{bl}]", bc.join(",")));
                            let next = format!("base{}", layer + 1);
                            graph.push(format!(
                                "[{base}][{bl}]overlay=x=0:y=0:eof_action=pass:format=rgb:enable='{}'[{next}]",
                                shown(start_out, start_out + dur)
                            ));
                            base = next;
                            layer += 1;
                        }
                    }
                    ClipKind::Text => {
                        let Some(png) = overlays.get(&clip.id) else { continue };
                        let idx = if is_frame_sequence(png) {
                            // Per-letter animation: frames rendered by the frontend at the
                            // export rate from clip-local 0 (frame i = i / fps).
                            push_input(&mut args, vec![
                                "-framerate".into(), n(fps),
                                "-start_number".into(), ((head * fps).round() as u64).to_string(),
                                "-t".into(), n(render_dur), "-i".into(), png.display().to_string(),
                            ])
                        } else {
                            push_input(&mut args, vec![
                                "-loop".into(), "1".into(), "-framerate".into(), n(fps),
                                "-t".into(), n(render_dur), "-i".into(), png.display().to_string(),
                            ])
                        };
                        src_label = format!("{idx}:v");
                        positioned = false; // transform already baked into the PNG
                    }
                    ClipKind::Color => {
                        let (sx, sy) = clip.transform.axes();
                        let (w, h) = (even(pw as f64 * sx), even(ph as f64 * sy));
                        let lbl = format!("col{layer}");
                        graph.push(format!(
                            "color=c={}:s={w}x{h}:r={}:d={}[{lbl}]",
                            ff_color(clip.color.as_deref().unwrap_or("#000000")),
                            n(fps),
                            n(render_dur)
                        ));
                        src_label = lbl;
                    }
                    ClipKind::Effect => continue, // handled above
                }

                // Layer motion (entry / exit / loop animations, keyframes). Text rendered
                // frame by frame already contains it.
                let seq = clip.kind == ClipKind::Text && overlays.get(&clip.id).is_some_and(|p| is_frame_sequence(p));
                // Unsafe expressions (a crafted project file) are dropped, never pasted into the graph.
                let motion = clip.motion.as_ref().filter(|m| !seq && m.is_safe());
                let mch = |f: fn(&Motion) -> &String| motion.map(f).filter(|e| !e.trim().is_empty()).cloned();
                let (m_dx, m_dy, m_sx, m_sy, m_rot, m_alpha) =
                    (mch(|m| &m.dx), mch(|m| &m.dy), mch(|m| &m.sx), mch(|m| &m.sy), mch(|m| &m.rot), mch(|m| &m.alpha));
                // The motion's keyframes replace the linear position keys below.
                let keys_in_motion = seq || motion.is_some_and(|m| m.keys);

                if !src_label.is_empty() {
                    // Still picture: crop and fit it once, then repeat that one frame. Looping
                    // the file (`-loop 1`) decoded and scaled the full-size photo for every
                    // output frame, and every input queued full-size frames from the start:
                    // a slideshow of camera photos needed 10 GB and sat at 0 %.
                    let mut fitted = false;
                    // Cut-out of a still picture: (width, centre shift x, height, centre shift y).
                    let mut cut: Option<(u32, i64, u32, i64)> = None;
                    if still {
                        if let Some(cr) = crop {
                            let (kw, kh) = cr.keep();
                            chain.push(format!(
                                "crop=w=iw*{}:h=ih*{}:x=iw*{}:y=ih*{}",
                                n(kw),
                                n(kh),
                                n(cr.l.clamp(0.0, 0.95)),
                                n(cr.t.clamp(0.0, 0.95))
                            ));
                        }
                        if let Some((w, h)) = size {
                            let (fx_const, _) = effect_scale(fx, "t", clip.duration);
                            let (sx, sy) = clip.transform.axes();
                            let (w, h) = (even(w * sx * fx_const), even(h * sy * fx_const));
                            chain.push(format!("scale={w}:{h}:flags=lanczos"));
                            // A zoomed-in photo can be several times the frame: keep only the
                            // part that can ever be on screen. Every layer's filter chain holds
                            // its own frame buffers for the whole export, so this is most of
                            // the memory of a photo slideshow. The overlay moves the cut-out
                            // back to where that part of the picture was.
                            let plain_motion = positioned
                                && clip.transform.rotation.abs() < 1e-6
                                && motion.is_none()
                                && clip.pos_keys.is_empty()
                                && clip.zoom.is_none()
                                && clip.mask.is_none();
                            let fx_ok = matches!(
                                fx.map(|f| f.0),
                                None | Some(Fx::ZoomIn | Fx::ZoomOut | Fx::Pulse | Fx::Impact | Fx::Invert | Fx::Posterize | Fx::Sharpen | Fx::Duotone)
                            );
                            let tr_ok = matches!(
                                trans.map(|t| t.0),
                                None | Some(Tr::Fade | Tr::Dip | Tr::Zoom | Tr::ZoomOut | Tr::ZoomThrough | Tr::BlurDissolve | Tr::FlashWhite)
                            );
                            let tail_ok = !matches!(tail_tr.map(|t| t.0), Some(Tr::Push(..) | Tr::Whip(_)));
                            let out = parse_anim_out(clip);
                            let out_ok = matches!(out.map(|o| o.0), None | Some(Out::Fade | Out::Zoom));
                            if plain_motion && fx_ok && tr_ok && tail_ok && out_ok {
                                // Smallest per-frame zoom factor (zoom transition / exit zoom).
                                let kmin = if matches!(trans.map(|t| t.0), Some(Tr::Zoom)) || matches!(out.map(|o| o.0), Some(Out::Zoom)) {
                                    0.6
                                } else {
                                    1.0
                                };
                                let (x0, cw) = visible_span(pw, w, clip.transform.x, kmin);
                                let (y0, ch) = visible_span(ph, h, clip.transform.y, kmin);
                                if cw < w || ch < h {
                                    chain.push(format!("crop={cw}:{ch}:{x0}:{y0}"));
                                    let shift = |a: u32, c: u32, full: u32| (2 * a as i64 + c as i64 - full as i64) / 2;
                                    cut = Some((cw, shift(x0, cw, w), ch, shift(y0, ch, h)));
                                }
                            }
                        }
                        chain.push("format=rgba".into());
                        chain.extend(still_loop(render_dur, fps));
                        fitted = true;
                    }
                    if !fitted {
                    chain.push("setpts=PTS-STARTPTS".into());
                    if clip.kind == ClipKind::Media && media.is_some_and(|m| m.kind != MediaKind::Image) {
                        chain.extend(speed_setpts(clip, src_in, src_len(render_dur)));
                    }
                    chain.push(format!("fps={}", n(fps)));
                    if hold_rem > 1e-6 && clip.kind == ClipKind::Media && media.is_some_and(|m| m.kind != MediaKind::Image) {
                        // Centred transition with no footage before the cut: hold the first frame.
                        chain.push(format!("tpad=start_mode=clone:start_duration={}", n(hold_rem)));
                    }
                    if tail > 0.0 {
                        // Freeze the last frame if the source has no media beyond the cut.
                        chain.push(format!("tpad=stop_mode=clone:stop_duration={}", n(render_dur)));
                    }
                    chain.push(format!("trim=duration={}", n(render_dur)));
                    }
                    if let (Some(cr), false) = (crop, fitted) {
                        let (kw, kh) = cr.keep();
                        chain.push(format!(
                            "crop=w=iw*{}:h=ih*{}:x=iw*{}:y=ih*{}",
                            n(kw),
                            n(kh),
                            n(cr.l.clamp(0.0, 0.95)),
                            n(cr.t.clamp(0.0, 0.95))
                        ));
                    }
                    // Per-frame scale factor = zoom transition × effect × exit zoom (local clip time).
                    let local = format!("t+{}", n(head));
                    let (fx_const, fx_expr) = effect_scale(fx, &local, clip.duration);
                    let out = parse_anim_out(clip);
                    let mut dyn_k: Vec<String> = Vec::new();
                    match trans {
                        Some((Tr::Zoom, d)) => dyn_k.push(format!("(0.6+0.4*{})", ease(&format!("t/{}", n(d))))),
                        Some((Tr::ZoomOut | Tr::ZoomThrough, d)) => dyn_k.push(format!("(1.4-0.4*{})", ease(&format!("t/{}", n(d))))),
                        _ => {}
                    }
                    if let Some((Tr::ZoomThrough, d)) = tail_tr {
                        // Outgoing picture keeps zooming in under the incoming one.
                        dyn_k.push(format!("(1+0.5*{})", ease(&format!("(t-{})/{}", n(dur), n(d)))));
                    }
                    if let Some((Out::Zoom, d)) = out {
                        dyn_k.push(format!("(1-0.4*{})", out_progress(&local, clip.duration, d)));
                    }
                    dyn_k.extend(fx_expr);
                    dyn_k.extend(zoom_factor_expr(clip, &local));
                    let k = dyn_k.join("*");
                    // The per-frame part of the scale is applied at the very end of the
                    // chain: `fade`, `geq`, masks etc. fail on frames whose size changes.
                    let dyn_scale = if m_sx.is_some() || m_sy.is_some() {
                        let mut kx = dyn_k.clone();
                        let mut ky = dyn_k.clone();
                        kx.extend(m_sx.as_deref().map(|e| format!("({})", Motion::at(e, &local))));
                        ky.extend(m_sy.as_deref().map(|e| format!("({})", Motion::at(e, &local))));
                        let kx = if kx.is_empty() { "1".to_string() } else { kx.join("*") };
                        let ky = if ky.is_empty() { "1".to_string() } else { ky.join("*") };
                        Some(format!("scale=w='max(2,iw*{kx})':h='max(2,ih*{ky})':eval=frame"))
                    } else {
                        (!k.is_empty()).then(|| format!("scale=w='iw*{k}':h='ih*{k}':eval=frame"))
                    };
                    if fitted {
                        // already cropped, fitted and in rgba
                    } else if let Some((w, h)) = size {
                        let (sx, sy) = clip.transform.axes();
                        let (w, h) = (even(w * sx * fx_const), even(h * sy * fx_const));
                        chain.push(format!("scale={w}:{h}:flags=lanczos"));
                        chain.push("format=rgba".into());
                    } else {
                        if (fx_const - 1.0).abs() > 1e-6 {
                            let c0 = n(fx_const);
                            chain.push(format!("scale=w='iw*{c0}':h='ih*{c0}'"));
                        }
                        chain.push("format=rgba".into());
                    }
                    let is_text = clip.kind == ClipKind::Text;
                    if !is_text {
                        chain.extend(color_filters(&c));
                        if let Some((Tr::FlashWhite, d)) = trans {
                            // White part of the flash transition, on the opaque picture.
                            chain.push("format=rgb24".into());
                            chain.push(format!("fade=t=in:st=0:d={}:color=white", n(d)));
                            chain.push("format=rgba".into());
                        }
                        if let (Some(d), true) = (tail_shade, tail > 0.0) {
                            // Shade the outgoing tail: darken by TAIL_SHADE over the first
                            // TAIL_SHADE_RAMP of the transition, then hold.
                            let ramp = format!("min(1,max(0,(t-{})/{}))", n(dur), n(d * TAIL_SHADE_RAMP));
                            chain.push("format=yuv444p".into());
                            chain.push(format!("eq=brightness='-{}*{ramp}':eval=frame", n(TAIL_SHADE)));
                            chain.push("format=rgba".into());
                        }
                    }
                    let unit = pw.min(ph) as f64;
                    chain.extend(look_filters(fx, -head, head < 1e-6, unit, &format!("g{layer}"), is_text));
                    if let (Some(m), false) = (&clip.mask, is_text) {
                        // Chain time here is clip-local time minus `head`.
                        let win = m.window(clip.duration).map(|(a, b)| (a - head, b - head));
                        chain.extend(mask_filters(m, unit, &format!("m{layer}"), win));
                    }
                    // Exit fade (fade / zoom exits) next to the clip's own fades, in clip-local time.
                    let exit: Vec<(bool, f64, f64)> =
                        out.filter(|o| matches!(o.0, Out::Fade | Out::Zoom)).map(|(_, d)| (false, clip.duration - d, d)).into_iter().collect();
                    chain.extend(fades_and_opacity(clip, -head, &exit));
                    if tail_dip {
                        chain.push(format!("fade=t=out:st={}:d={}:alpha=1", n(dur), n(tail / 2.0)));
                    }
                    if let Some((Tr::ZoomThrough, d)) = tail_tr {
                        chain.push(format!("fade=t=out:st={}:d={}:alpha=1", n(dur), n(d)));
                    }
                    if let Some(a) = &m_alpha {
                        // Animated opacity: a per-pixel pass, switched on only where it changes.
                        let e = Motion::at(a, &format!("T+{}", n(head)));
                        let spans = motion.map(|m| m.alpha_spans.clone()).unwrap_or_default();
                        let en: Vec<String> = spans
                            .iter()
                            .filter(|(a, b)| b - head > 0.0 && a - head < render_dur)
                            .map(|(a, b)| format!("between(t,{},{})", n(a - head - 0.5 / fps), n(b - head + 0.5 / fps)))
                            .collect();
                        if !en.is_empty() {
                            chain.push(format!(
                                "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*({e})':enable='{}'",
                                en.join("+")
                            ));
                        }
                    }
                    let whip_sigma = n(WHIP_BLUR * unit);
                    if let Some((Tr::Whip(_) | Tr::BlurDissolve, d)) = trans {
                        chain.push(format!("gblur=sigma={whip_sigma}:enable='between(t,0,{})'", n(d)));
                    }
                    if let Some((Tr::Whip(_) | Tr::BlurDissolve, _)) = tail_tr {
                        chain.push(format!("gblur=sigma={whip_sigma}:enable='gte(t,{})'", n(dur)));
                    }
                    let base_rot = if positioned { clip.transform.rotation } else { 0.0 };
                    let m_rot_chain = m_rot.as_deref().map(|e| format!("+({})*PI/180", Motion::at(e, &local))).unwrap_or_default();
                    if let Some((Fx::Wobble, i)) = fx {
                        let a = format!("({})*PI/180+{}*PI/180*sin(2*PI*0.7*({local})){m_rot_chain}", n(base_rot), n(4.0 * i));
                        chain.push(format!("rotate=a='{a}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':c=black@0"));
                    } else if !m_rot_chain.is_empty() {
                        // Fixed output size (the diagonal), so every angle fits and later filters see one size.
                        let a = format!("({})*PI/180{m_rot_chain}", n(base_rot));
                        chain.push(format!("rotate=a='{a}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':c=black@0"));
                    } else if base_rot.abs() > 0.01 {
                        let a = format!("{}*PI/180", n(base_rot));
                        chain.push(format!("rotate={a}:ow=rotw({a}):oh=roth({a}):c=black@0"));
                    }
                    if let Some((kind, d)) = trans {
                        chain.extend(transition_filters(kind, d, clip.transition_in.as_ref().and_then(|t| t.expr.as_deref()).filter(|e| crate::project::safe_expr(e))));
                    }
                    chain.extend(dyn_scale);
                    chain.push(layer_start(start_out));
                    let lbl = format!("l{layer}");
                    graph.push(format!("[{src_label}]{}[{lbl}]", chain.join(",")));

                    // Text PNGs are full-frame with the transform baked in, so they sit at offset 0.
                    let (tx, ty) = if positioned { (clip.transform.x, clip.transform.y) } else { (0.0, 0.0) };
                    let (mut sx, mut sy) = match trans.and_then(|(k, d)| k.slide_dir().map(|dir| (dir, d))) {
                        Some(((dx, dy), d)) => {
                            let rem = format!("(1-{})", ease(&format!("(t-{})/{}", n(start_out), n(d))));
                            (
                                if dx != 0 { format!("+({dx}*main_w*{rem})") } else { String::new() },
                                if dy != 0 { format!("+({dy}*main_h*{rem})") } else { String::new() },
                            )
                        }
                        None => (String::new(), String::new()),
                    };
                    // Push / whip: the outgoing tail leaves on the opposite side.
                    if let Some((kind @ (Tr::Push(..) | Tr::Whip(_)), d)) = tail_tr {
                        let (dx, dy) = kind.slide_dir().unwrap_or((0, 0));
                        let p = ease(&format!("(t-{})/{}", n(start_out + dur), n(d)));
                        if dx != 0 {
                            sx.push_str(&format!("-({dx}*main_w*{p})"));
                        }
                        if dy != 0 {
                            sy.push_str(&format!("-({dy}*main_h*{p})"));
                        }
                    }
                    let olt = format!("t-{}", n(start_out - head));
                    let (ex, ey) = effect_offsets(fx, &olt, clip.duration);
                    let (ox, oy) = match out {
                        Some((Out::Slide(dx, dy), d)) => {
                            let p = out_progress(&olt, clip.duration, d);
                            (
                                if dx != 0 { format!("+({dx}*main_w*{p})") } else { String::new() },
                                if dy != 0 { format!("+({dy}*main_h*{p})") } else { String::new() },
                            )
                        }
                        _ => (String::new(), String::new()),
                    };
                    // Position keyframes move the layer away from its base transform
                    // (with motion, they are part of its eased dx / dy instead).
                    let (kx, ky) = if keys_in_motion {
                        (String::new(), String::new())
                    } else {
                        pos_key_offsets(&clip.pos_keys, &olt, clip.transform.x, clip.transform.y)
                    };
                    // Motion offsets. A text PNG is a full frame turned and scaled about the
                    // frame centre: shift it so the text turns about its own position (as drawText does).
                    let mut mx = m_dx.as_deref().map(|e| format!("+({})", Motion::at(e, &olt))).unwrap_or_default();
                    let mut my = m_dy.as_deref().map(|e| format!("+({})", Motion::at(e, &olt))).unwrap_or_default();
                    if !positioned && (m_rot.is_some() || m_sx.is_some() || m_sy.is_some()) {
                        let (px, py) = (n(clip.transform.x), n(clip.transform.y));
                        let th = m_rot.as_deref().map(|e| format!("(({})*PI/180)", Motion::at(e, &olt))).unwrap_or_else(|| "0".into());
                        let fx_ = m_sx.as_deref().map(|e| format!("({})", Motion::at(e, &olt))).unwrap_or_else(|| "1".into());
                        let fy_ = m_sy.as_deref().map(|e| format!("({})", Motion::at(e, &olt))).unwrap_or_else(|| "1".into());
                        mx.push_str(&format!("+({px}-{fx_}*(cos({th})*{px}-sin({th})*{py}))"));
                        my.push_str(&format!("+({py}-{fy_}*(sin({th})*{px}+cos({th})*{py}))"));
                    }
                    // Zoom move: scale toward its focus point (preview: render.ts `zoomShift`).
                    let (zx, zy) = match (clip.zoom.as_ref(), zoom_factor_expr(clip, &olt)) {
                        (Some(z), Some(zf)) => (
                            if z.fx.abs() > 1e-4 { format!("-({}*overlay_w*(1-1/{zf}))", n(z.fx)) } else { String::new() },
                            if z.fy.abs() > 1e-4 { format!("-({}*overlay_h*(1-1/{zf}))", n(z.fy)) } else { String::new() },
                        ),
                        _ => (String::new(), String::new()),
                    };
                    // A cut-out still sits off the picture centre by its shift, scaled
                    // with any per-frame zoom (overlay_w / cut-out width).
                    let (cx, cy) = match cut {
                        Some((cw, dx, ch, dy)) => (
                            if dx != 0 { format!("+(overlay_w/{cw})*({dx})") } else { String::new() },
                            if dy != 0 { format!("+(overlay_h/{ch})*({dy})") } else { String::new() },
                        ),
                        None => (String::new(), String::new()),
                    };
                    let x = format!("(main_w-overlay_w)/2+({}){cx}{sx}{ex}{ox}{kx}{zx}{mx}", n(tx));
                    let y = format!("(main_h-overlay_h)/2+({}){cy}{sy}{ey}{oy}{ky}{zy}{my}", n(ty));
                    let next = format!("base{}", layer + 1);
                    graph.push(format!(
                        "[{base}][{lbl}]overlay=x='{x}':y='{y}':eof_action=pass:format=rgb:enable='{}'[{next}]",
                        shown(start_out, start_out + render_dur)
                    ));
                    base = next;
                    layer += 1;
                }
            }

            // ---------------- audio ----------------
            let wants_audio = want_audio
                && !track.muted
                && clip.kind == ClipKind::Media
                && clip.volume > 0.001
                && media.is_some_and(|m| m.has_audio);
            if wants_audio {
                // The sound keeps the timeline cut (a centred transition moves only the picture).
                let sound = clip.sound_view();
                let clip = &sound;
                let cs = clip.start.max(range_start);
                let ce = clip.end().min(range_end);
                if ce - cs <= 0.001 {
                    continue;
                }
                let head = cs - clip.start;
                let dur = ce - cs;
                let start_out = cs - range_start;
                let src_in = clip.src_at(head);
                let src_len = |d: f64| (clip.src_at(head + d) - src_in).max(0.0);
                let speed = if dur > 1e-6 { (src_len(dur) / dur).clamp(0.1, 16.0) } else { clip.speed.clamp(0.1, 16.0) };
                let m = media.unwrap();
                let idx = push_input(&mut args, vec![
                    "-ss".into(), n(src_in), "-t".into(), n(src_len(dur) + 0.05), "-i".into(), m.path.clone(),
                ]);
                let lbl = format!("a{}", audio_labels.len());
                let mut chain: Vec<String>;
                let src_label = if clip.ramp.is_some() {
                    // A ramp plays each constant-speed piece re-clocked (tape-style
                    // pitch, as the preview does), then joins them.
                    let total_src = src_len(dur);
                    let pieces: Vec<(f64, f64, f64)> = ramp_window(clip, src_in, total_src)
                        .into_iter()
                        .map(|(a, b, v)| (a, b.min(total_src), v))
                        .filter(|(a, b, _)| b - a > 1e-4)
                        .collect();
                    let k = pieces.len().max(1);
                    let outs: String = (0..k).map(|i| format!("[{lbl}s{i}]")).collect();
                    graph.push(format!("[{idx}:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,asplit={k}{outs}"));
                    let mut joined = String::new();
                    for (i, (a, b, v)) in pieces.iter().enumerate() {
                        graph.push(format!(
                            "[{lbl}s{i}]atrim=start={}:end={},asetpts=PTS-STARTPTS,asetrate={},aresample=48000[{lbl}p{i}]",
                            n(*a),
                            n(*b),
                            (48000.0 * v).round().max(1.0) as u64
                        ));
                        joined.push_str(&format!("[{lbl}p{i}]"));
                    }
                    if pieces.is_empty() {
                        graph.push(format!("[{lbl}s0]anull[{lbl}p0]"));
                        joined.push_str(&format!("[{lbl}p0]"));
                    }
                    graph.push(format!("{joined}concat=n={k}:v=0:a=1[{lbl}r]"));
                    chain = Vec::new();
                    format!("{lbl}r")
                } else {
                    chain = vec!["asetpts=PTS-STARTPTS".to_string(), "aresample=48000".into()];
                    let s = clip.speed.clamp(0.1, 16.0);
                    if (s - 1.0).abs() > 1e-4 {
                        chain.extend(atempo_chain(s));
                    }
                    format!("{idx}:a")
                };
                chain.push(format!("atrim=duration={}", n(dur)));
                if clip.denoise {
                    chain.push("afftdn=nr=18:nf=-35".into());
                }
                if let Some(a) = &clip.audio {
                    chain.extend(audio_fx_filters(a));
                }
                if (clip.volume - 1.0).abs() > 1e-3 {
                    chain.push(format!("volume={}", n(clip.volume.clamp(0.0, 4.0))));
                }
                if let Some(expr) = volume_ranges_expr(&clip.volume_ranges, src_in, speed) {
                    chain.push(format!("volume='{expr}':eval=frame"));
                }
                if let Some(b) = clip.audio.as_ref().map(|a| a.boost).filter(|b| *b > 0.05) {
                    chain.extend(boost_filters(b));
                }
                chain.extend(local_fades(&clip_fades(clip), -head, true));
                let ms = (start_out * 1000.0).round() as u64;
                if ms > 0 {
                    chain.push(format!("adelay=delays={ms}:all=1"));
                }
                // The chain's samples run without gaps from 0: number them again. `adelay`
                // stamps its leading silence "no time" when a filter before it holds frames
                // back (afftdn on a 96 kHz source); the AAC encoder and muxers then wrote a
                // broken or empty sound track, and AVI failed outright.
                chain.push("asetpts=N/SR/TB".into());
                graph.push(format!("[{src_label}]{}[{lbl}]", chain.join(",")));
                audio_labels.push(lbl);
            }
        }
    }

    // ---------------- outputs ----------------
    let (ow, oh) = (even(settings.width.max(16) as f64), even(settings.height.max(16) as f64));
    if render_video {
        let mut tail: Vec<String> = Vec::new();
        let aspect_differs = ((ow as f64 / oh as f64) - (pw as f64 / ph as f64)).abs() > 0.01;
        match settings.reframe.filter(|_| aspect_differs) {
            // Another shape (vertical, square...): fill it and keep the chosen point in frame.
            Some(r) => {
                tail.push(format!("scale={ow}:{oh}:force_original_aspect_ratio=increase:flags=lanczos"));
                tail.push(format!("crop={ow}:{oh}:x='(iw-ow)*{}':y='(ih-oh)*{}'", n(r.x.clamp(0.0, 1.0)), n(r.y.clamp(0.0, 1.0))));
            }
            None if ow != pw || oh != ph => {
                tail.push(format!("scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos"));
                tail.push(format!("pad={ow}:{oh}:(ow-iw)/2:(oh-ih)/2:color=black"));
            }
            None => {}
        }
        // The cover over the first frames, fitted into the output frame.
        let lead = settings.cover_lead.as_deref().filter(|_| settings.format != Format::Gif);
        if let Some(jpg) = lead {
            let d = cover_lead_seconds(fps).min(total);
            let idx = push_input(
                &mut args,
                vec!["-loop".into(), "1".into(), "-framerate".into(), n(fps), "-t".into(), n(d), "-i".into(), jpg.to_string()],
            );
            if !tail.is_empty() {
                graph.push(format!("[{base}]{}[vgeo]", tail.join(",")));
                base = "vgeo".into();
                tail.clear();
            }
            graph.push(format!(
                "[{idx}:v]scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=rgba[cvi];\
                 color=c={}:s={ow}x{oh}:r={}:d={}[cvb];[cvb][cvi]overlay=(W-w)/2:(H-h)/2:shortest=1,format=rgba[cvl];\
                 [{base}][cvl]overlay=eof_action=pass:repeatlast=0[vcov]",
                ff_color(&project.settings.background),
                n(fps),
                n(d)
            ));
            base = "vcov".into();
        }
        if settings.format == Format::Gif && settings.gif_stage {
            tail.push("format=bgr24".into());
        } else if settings.format == Format::Gif {
            tail.push("split[g0][g1];[g0]palettegen=stats_mode=diff[pal];[g1][pal]paletteuse=dither=sierra2_4a".into());
        } else if settings.format == Format::Mov {
            tail.push("format=yuv422p10le".into());
        } else {
            tail.push("format=yuv420p".into());
        }
        graph.push(format!("[{base}]{}[vout]", tail.join(",")));
    }
    if want_audio {
        let total_s = n(total);
        if audio_labels.is_empty() {
            graph.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={total_s}[aout]"));
        } else {
            let ins: String = audio_labels.iter().map(|l| format!("[{l}]")).collect();
            // Loudness target on the whole mix (two passes: see `start`).
            let loud = match settings.loudness {
                Some(target) if settings.measure_only => format!(",loudnorm=I={}:TP={}:LRA=11:print_format=json", n(target), n(LOUD_TP)),
                Some(target) => format!(",{},aresample=48000,atrim=duration={total_s}", loudnorm_filter(target, settings.measured.as_ref())),
                None => String::new(),
            };
            graph.push(format!(
                // `asetpts` after the mix: amix now and then hands out a frame with a
                // garbage time (seen with OGG); `apad` then padded forever behind it,
                // `atrim` never saw the end and the export never finished.
                "{ins}amix=inputs={}:normalize=0:dropout_transition=0,aformat=channel_layouts=stereo,asetpts=N/SR/TB,apad,atrim=duration={total_s}{loud}[aout]",
                audio_labels.len()
            ));
        }
    }

    // Soft subtitle tracks: plain inputs mapped next to the picture and sound.
    let sub_codec = settings.format.subtitle_codec();
    let mut sub_inputs: Vec<(usize, &SubtitleFile)> = Vec::new();
    if let Some(_) = sub_codec {
        for sf in &settings.subtitles {
            // The frontend writes these relative to the exported range (`toSrt`): a
            // negative `-itsoffset` put early lines before 0, and MKV / WebM then
            // shifted the whole file, picture included.
            let idx = push_input(&mut args, vec!["-i".to_string(), sf.path.clone()]);
            sub_inputs.push((idx, sf));
        }
    }

    if !graph.is_empty() {
        args.push("-filter_complex".into());
        args.push(graph.join(";"));
    }
    if render_video {
        args.extend(["-map".into(), "[vout]".into()]);
    } else if settings.video_from.is_some() {
        args.extend(["-map".into(), "0:v".into()]);
    }
    if want_audio {
        args.extend(["-map".into(), "[aout]".into()]);
    }
    for (k, (idx, sf)) in sub_inputs.iter().enumerate() {
        args.extend(["-map".into(), format!("{idx}:s")]);
        args.push(format!("-metadata:s:s:{k}"));
        args.push(format!("language={}", iso639_2(&sf.lang)));
    }
    if let (Some(codec), false) = (sub_codec, sub_inputs.is_empty()) {
        args.extend(["-c:s".into(), codec.into()]);
    }

    let crf = |h: u32, m: u32, l: u32| match settings.quality {
        Quality::High => h,
        Quality::Medium => m,
        Quality::Low => l,
    };

    // Picture and sound codec options, kept apart so a split render can copy the picture.
    let mut v: Vec<String> = Vec::new();
    let mut a: Vec<String> = Vec::new();
    match settings.format {
        Format::Mp4 | Format::Mkv => {
            let enc = if settings.encoder == "auto" {
                HW_H264.into_iter()
                    .find(|e| hw_encoders.iter().any(|h| h == e))
                    .unwrap_or("libx264")
            } else {
                settings.encoder.as_str()
            };
            match enc {
                "h264_nvenc" => v.extend(s(&["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", &crf(19, 23, 28).to_string(), "-b:v", "0"])),
                "h264_qsv" => v.extend(s(&["-c:v", "h264_qsv", "-global_quality", &crf(20, 24, 29).to_string()])),
                "h264_amf" => {
                    let q = crf(20, 24, 29).to_string();
                    v.extend(s(&["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", &q, "-qp_p", &q, "-qp_b", &q]))
                }
                // Apple's encoder has no CRF: quality is a 1-100 scale, `-q:v`.
                "h264_videotoolbox" => v.extend(s(&["-c:v", "h264_videotoolbox", "-q:v", &crf(70, 60, 50).to_string(), "-allow_sw", "1", "-pix_fmt", "yuv420p"])),
                _ => {
                    v.extend(s(&["-c:v", "libx264", "-preset", X264_PRESET, "-crf", &crf(18, 22, 27).to_string()]));
                    if cfg!(target_os = "android") {
                        v.extend(s(&X264_LOW_MEMORY));
                    }
                }
            }
            v.extend(s(&["-r", &n(fps)]));
            a.extend(s(&["-c:a", "aac", "-b:a", "192k"]));
            if settings.format == Format::Mp4 {
                a.extend(s(&["-movflags", "+faststart"]));
            }
        }
        Format::Avi => {
            v.extend(s(&["-c:v", "mpeg4", "-q:v", &crf(2, 4, 7).to_string(), "-r", &n(fps)]));
            a.extend(s(&["-c:a", "libmp3lame", "-b:a", "192k"]));
        }
        Format::Flac => a.extend(s(&["-c:a", "flac"])),
        Format::Ogg => a.extend(s(&["-c:a", "libvorbis", "-q:a", &crf(7, 5, 3).to_string()])),
        Format::Webm => {
            v.extend(s(&["-c:v", "libvpx-vp9", "-crf", &crf(24, 31, 38).to_string(), "-b:v", "0", "-row-mt", "1", "-deadline", "good", "-cpu-used", "2"]));
            v.extend(s(&["-r", &n(fps)]));
            a.extend(s(&["-c:a", "libopus", "-b:a", "160k"]));
        }
        Format::Mov => {
            let profile = crf(3, 2, 1).to_string(); // HQ / Standard / LT
            v.extend(s(&["-c:v", "prores_ks", "-profile:v", &profile, "-vendor", "apl0", "-r", &n(fps)]));
            a.extend(s(&["-c:a", "pcm_s16le"]));
        }
        Format::Gif if settings.gif_stage => {
            v.extend(s(&["-c:v", "libx264rgb", "-qp", "0", "-preset", "ultrafast", "-r", &n(fps.min(30.0))]));
        }
        Format::Gif => {
            v.extend(s(&["-r", &n(fps.min(30.0)), "-loop", "0"]));
        }
        Format::Mp3 => a.extend(s(&["-c:a", "libmp3lame", "-q:a", &crf(0, 2, 5).to_string()])),
        Format::Wav => a.extend(s(&["-c:a", "pcm_s16le"])),
    }
    if settings.video_from.is_some() {
        // The pieces are already encoded with exactly these settings: copy them.
        v = s(&["-c:v", "copy"]);
    }
    args.extend(v);
    if !settings.video_only {
        args.extend(a);
    }

    if settings.measure_only {
        // First loudness pass: decode and measure, write nothing.
        args.extend(s(&["-t", &n(total), "-progress", "pipe:1", "-nostats", "-f", "null", "-"]));
        return Ok(BuiltCommand { args, duration: total, fps: 0.0, span: (0.0, 1.0) });
    }
    // Pieces go to QuickTime: it takes every picture codec used here and keeps an exact
    // frame clock (Matroska rounds to milliseconds, and copying that made the picture jitter).
    let muxer = if settings.video_only && settings.format == Format::Webm {
        "webm" // VP9 does not go into QuickTime; WebM itself counts in milliseconds anyway
    } else if settings.video_only {
        "mov"
    } else if settings.gif_stage { "matroska" } else { settings.format.muxer() };
    args.extend(s(&["-t", &n(total), "-progress", "pipe:1", "-nostats", "-f", muxer]));
    args.push(output.to_string());
    let out_fps = match settings.format {
        f if !f.has_video() => 0.0,
        Format::Gif => fps.min(30.0),
        _ => fps,
    };
    Ok(BuiltCommand { args, duration: total, fps: out_fps, span: (0.0, 1.0) })
}

/// Shares of a GIF export: rendering the edit ends at the first, the palette at the
/// second; the GIF itself takes the rest.
const GIF_STAGE_SHARE: f64 = 0.65;
const GIF_PALETTE_SHARE: f64 = 0.72;

/// GIF passes after the lossless render: the palette to a PNG, then the GIF.
/// Kept apart on purpose: in one graph (split → palettegen + paletteuse) the
/// palette only exists at the very end, so FFmpeg holds every decoded frame in
/// memory until then (a 1 min 1080p GIF took over 16 GB and crawled).
fn gif_from_intermediate(intermediate: &str, palette: &str, output: &str, duration: f64, fps: f64) -> [BuiltCommand; 2] {
    let pal = s(&[
        "-y", "-hide_banner", "-loglevel", "error", "-i", intermediate,
        "-vf", "palettegen=stats_mode=diff", "-frames:v", "1", "-update", "1",
        "-progress", "pipe:1", "-nostats", "-f", "image2", palette,
    ]);
    let gif = s(&[
        "-y", "-hide_banner", "-loglevel", "error", "-i", intermediate, "-i", palette,
        "-filter_complex", "[0:v][1:v]paletteuse=dither=sierra2_4a[vout]",
        "-map", "[vout]", "-r", &n(fps), "-loop", "0", "-progress", "pipe:1", "-nostats", "-f", "gif", output,
    ]);
    [
        BuiltCommand { args: pal, duration, fps: 0.0, span: (GIF_STAGE_SHARE, GIF_PALETTE_SHARE) },
        BuiltCommand { args: gif, duration, fps, span: (GIF_PALETTE_SHARE, 1.0) },
    ]
}

/// Runs one export attempt: a single FFmpeg pass, or for GIF a lossless render
/// with progress followed by the palette pass.
fn run_export_pass(
    app: &AppHandle,
    state: &ExportState,
    ffmpeg: &std::path::Path,
    project: &Project,
    settings: &ExportSettings,
    overlays: &HashMap<String, PathBuf>,
    output: &str,
    hw: &[String],
    work: &std::path::Path,
) -> (bool, bool, Option<String>) {
    if settings.format != Format::Gif {
        return run_render(app, state, ffmpeg, project, settings, overlays, output, hw, work, (0.0, 1.0)).0;
    }
    let mid = work.join("gif-stage.mkv").display().to_string();
    let mut first = settings.clone();
    first.gif_stage = true;
    let (r, built) = run_render(app, state, ffmpeg, project, &first, overlays, &mid, hw, work, (0.0, GIF_STAGE_SHARE));
    let Some(built) = built else { return r };
    if !r.0 {
        let _ = std::fs::remove_file(&mid);
        return r;
    }
    let png = work.join("gif-palette.png").display().to_string();
    let mut r = r;
    for pass in gif_from_intermediate(&mid, &png, output, built.duration, built.fps) {
        r = run_ffmpeg(app, state, ffmpeg, &pass);
        if !r.0 {
            break;
        }
    }
    let _ = std::fs::remove_file(&mid);
    let _ = std::fs::remove_file(&png);
    r
}

/// Phones encode several times slower: a faster preset there, at the same quality setting.
const X264_PRESET: &str = if cfg!(target_os = "android") { "veryfast" } else { "medium" };

/// Phones: all cores work on one frame instead of each on its own. By default a 4K
/// export held 1.6-2 GB, and Android closes an app that takes that much; this takes
/// about half, at the same speed and file size.
const X264_LOW_MEMORY: [&str; 2] = ["-x264-params", "sliced-threads=1:sync-lookahead=0:rc-lookahead=10"];

/// Most picture layers one FFmpeg run renders before the edit is split in time.
/// Every layer's filter chain is built up front and keeps its frames for the whole
/// run: a 4 min slideshow of 41 photos took 10 GB and sat at 0 % on smaller PCs.
const PART_LAYERS: usize = if cfg!(target_os = "android") { 4 } else { 8 };
/// Shortest piece of a split render, seconds.
const PART_MIN: f64 = 3.0;

/// Time pieces of the export range to render one by one (one piece = no split).
/// Cuts sit on frame boundaries, away from transitions and clip edges, where the
/// range export of each piece draws exactly what the whole render would.
pub fn plan_parts(project: &Project, settings: &ExportSettings) -> Vec<(f64, f64)> {
    let fps = if settings.fps > 0.0 { settings.fps } else { project.settings.fps.max(1.0) };
    let rs = settings.range_start.unwrap_or(0.0).max(0.0);
    let re = settings.range_end.unwrap_or_else(|| project.duration());
    let whole = vec![(rs, re)];
    // The cut search walks frame by frame: absurd lengths from a damaged project stay whole.
    if !settings.format.has_video() || re - rs < 2.0 * PART_MIN || (re - rs) * fps > 24.0 * 3600.0 * 120.0 {
        return whole;
    }
    let audio_ids: std::collections::HashSet<&str> =
        project.media.iter().filter(|m| m.kind == MediaKind::Audio).map(|m| m.id.as_str()).collect();
    let layers: Vec<&Clip> = project
        .tracks
        .iter()
        .filter(|t| !t.hidden && t.kind != TrackKind::Audio)
        .flat_map(|t| &t.clips)
        .filter(|c| !c.media_id.as_deref().is_some_and(|id| audio_ids.contains(id)))
        .filter(|c| c.end() > rs && c.start < re)
        .collect();
    if layers.len() <= PART_LAYERS + 2 {
        return whole;
    }
    // A cut must stay away from transitions (both pictures on screen, the outgoing one
    // drawn past its end), the first moments of a clip (entry flash, held first
    // frame of a centred transition) and clip edges that fall between two frames.
    // Exactly on a plain edge it is fine: fast edits of half-second clips have no
    // other place, and rendered whole they took over 3 GB.
    let safe_for = |c: &Clip, t: f64| {
        let d = c.transition_in.as_ref().map(|t| t.duration).unwrap_or(0.0).max(0.0);
        let plain = d <= 0.0 && c.v_lead <= 0.0 && c.v_hold <= 0.0;
        if (t - c.end()).abs() < 1e-6 || (plain && (t - c.start).abs() < 1e-6) {
            return true;
        }
        let entry = if c.effect.is_some() { d.max(1.0) } else { d };
        let inside = |a: f64, b: f64| t > a && t < b;
        // Over before the cut: only its end matters.
        !(inside(c.start - 0.1, (c.start + entry + c.v_hold.max(0.0) + 0.1).min(c.end())) || inside(c.end() - 0.1, c.end() + 0.1))
    };
    let safe = |t: f64| layers.iter().all(|c| safe_for(c, t));
    let count = |a: f64, b: f64| layers.iter().filter(|c| c.start < b - 1e-6 && c.end() > a + 1e-6).count();
    let step = 1.0 / fps;
    let mut parts = Vec::new();
    let mut from = rs;
    let mut k = 0u64; // frames from `rs`
    while re - from > 2.0 * PART_MIN {
        let mut best: Option<(u64, f64)> = None;
        let mut j = k + (PART_MIN * fps).ceil() as u64;
        loop {
            let t = rs + j as f64 * step;
            if t > re - PART_MIN {
                break;
            }
            if count(from, t) > PART_LAYERS && best.is_some() {
                break;
            }
            if safe(t) {
                best = Some((j, t));
            }
            j += 1;
        }
        // The rest fits in one piece, or no safe cut was found before the end.
        let Some((j, t)) = best.filter(|_| count(from, re) > PART_LAYERS) else { break };
        parts.push((from, t));
        from = t;
        k = j;
    }
    parts.push((from, re));
    parts
}

/// Renders the picture (and sound) of `settings` to `output`, split in time when
/// the edit has many layers (see `plan_parts`): picture-only pieces, then one run
/// that copies them and mixes the sound. Returns the result and the last command.
fn run_render(
    app: &AppHandle,
    state: &ExportState,
    ffmpeg: &std::path::Path,
    project: &Project,
    settings: &ExportSettings,
    overlays: &HashMap<String, PathBuf>,
    output: &str,
    hw: &[String],
    work: &std::path::Path,
    span: (f64, f64),
) -> ((bool, bool, Option<String>), Option<BuiltCommand>) {
    let parts = plan_parts(project, settings);
    if parts.len() < 2 {
        return match build_args(project, settings, overlays, output, hw) {
            Ok(mut built) => {
                built.span = span;
                (run_ffmpeg(app, state, ffmpeg, &built), Some(built))
            }
            Err(e) => ((false, false, Some(e.to_string())), None),
        };
    }
    let total: f64 = parts.iter().map(|(a, b)| b - a).sum::<f64>().max(1e-6);
    // The copy + sound run is quick: the pieces get nearly all of the bar.
    let mid = span.0 + (span.1 - span.0) * 0.97;
    let mut pieces: Vec<PathBuf> = Vec::new();
    let cleanup = |pieces: &[PathBuf]| {
        for p in pieces {
            let _ = std::fs::remove_file(p);
        }
    };
    let mut list = String::new();
    let mut done = 0.0;
    for (k, (a, b)) in parts.iter().enumerate() {
        let mut ps = settings.clone();
        ps.range_start = Some(*a);
        ps.range_end = Some(*b);
        ps.video_only = true;
        ps.subtitles.clear();
        if k > 0 {
            ps.cover_lead = None;
        }
        let piece = work.join(format!("part-{k}.mov"));
        let mut built = match build_args(project, &ps, overlays, &piece.display().to_string(), hw) {
            Ok(b) => b,
            Err(e) => {
                cleanup(&pieces);
                return ((false, false, Some(e.to_string())), None);
            }
        };
        built.span = (span.0 + (mid - span.0) * done / total, span.0 + (mid - span.0) * (done + b - a) / total);
        pieces.push(piece.clone());
        let r = run_ffmpeg(app, state, ffmpeg, &built);
        if !r.0 {
            cleanup(&pieces);
            return (r, Some(built));
        }
        done += b - a;
        // Concat list: forward slashes, single quotes escaped the way the demuxer reads them.
        let path = piece.display().to_string().replace('\\', "/").replace('\'', "'\\''");
        list.push_str(&format!("file '{path}'\n"));
    }
    let list_path = work.join("parts.txt");
    if let Err(e) = std::fs::write(&list_path, list) {
        cleanup(&pieces);
        return ((false, false, Some(e.to_string())), None);
    }
    pieces.push(list_path.clone());
    let mut fs = settings.clone();
    fs.video_from = Some(list_path.display().to_string());
    fs.cover_lead = None;
    let r = match build_args(project, &fs, overlays, output, hw) {
        Ok(mut built) => {
            built.span = (mid, span.1);
            (run_ffmpeg(app, state, ffmpeg, &built), Some(built))
        }
        Err(e) => ((false, false, Some(e.to_string())), None),
    };
    cleanup(&pieces);
    r
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

pub fn start(app: AppHandle, state: Arc<ExportState>, temp_dir: PathBuf, req: ExportRequest) -> AppResult<()> {
    let sets: Vec<String> = req.overlays.iter().filter_map(|o| o.frames.clone()).collect();
    let r = start_job(app, state, temp_dir.clone(), req);
    // Failed before the export thread took them over: the frames (large PNGs) go now.
    if r.is_err() {
        for id in &sets {
            crate::frames::clear(&temp_dir, id);
        }
    }
    r
}

fn start_job(app: AppHandle, state: Arc<ExportState>, temp_dir: PathBuf, req: ExportRequest) -> AppResult<()> {
    let t = tools()?;
    if *state.busy.lock().unwrap() {
        return Err(AppError::ExportBusy);
    }
    // Writing over a file the project reads destroys it: FFmpeg truncates the
    // source while decoding it, and a failed attempt then deletes the output.
    if let Some(m) = req.project.media.iter().find(|m| same_file(&m.path, &req.output_path)) {
        return Err(AppError::Export(format!("output is a source of this project: {}", m.path)));
    }
    *state.cancelled.lock().unwrap() = false;

    // Materialize text overlays.
    use base64::Engine;
    let job_dir = temp_dir.join(format!("export-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&job_dir);
    std::fs::create_dir_all(&job_dir)?;
    let mut overlay_paths = HashMap::new();
    let frame_sets: Vec<String> = req.overlays.iter().filter_map(|o| o.frames.clone()).collect();
    for (i, o) in req.overlays.iter().enumerate() {
        if let Some(id) = &o.frames {
            overlay_paths.insert(o.clip_id.clone(), crate::frames::pattern(&temp_dir, id)?);
            continue;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(o.png_base64.trim_start_matches("data:image/png;base64,"))
            .map_err(|e| AppError::Export(format!("bad overlay image: {e}")))?;
        let p = job_dir.join(format!("text-{i}.png"));
        std::fs::write(&p, bytes)?;
        overlay_paths.insert(o.clip_id.clone(), p);
    }

    // A `content://` destination (Android) is rendered to a local file first and
    // copied over when FFmpeg is done.
    let dest = req.output_path.clone();
    let local_out = if crate::uri::is_uri(&dest) {
        job_dir.join(format!("output.{}", req.settings.format.extension())).display().to_string()
    } else {
        dest.clone()
    };

    let hw = crate::ffmpeg::status().hardware_encoders;
    // Validate up front so errors such as an empty timeline are returned synchronously.
    build_args(&req.project, &req.settings, &overlay_paths, &local_out, &hw)?;
    if let Some(parent) = PathBuf::from(&local_out).parent() {
        std::fs::create_dir_all(parent)?;
    }

    let existed_before = std::path::Path::new(&local_out).exists();
    // Attempt list: the requested settings, then — if a GPU encoder is involved —
    // the same export on the CPU. GPU encoders can fail to open for reasons that
    // are invisible up front (busy GPU, old driver, unsupported size).
    let mut attempts = vec![req.settings.clone()];
    if uses_hardware_encoder(&req.settings, &hw) {
        let mut cpu = req.settings.clone();
        cpu.encoder = "libx264".into();
        attempts.push(cpu);
    }

    // Mark busy before the worker starts so a second export is rejected.
    *state.busy.lock().unwrap() = true;
    let ffmpeg = t.ffmpeg.clone();
    let frames_cache = temp_dir.clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let output = local_out;
        let mut result: (bool, bool, Option<String>) = (false, false, None);

        // Loudness target: measure the mix first (sound only, fast), then the
        // export applies one exact gain instead of riding the level.
        let mut measured = None;
        let mut stop = false;
        if req.settings.loudness.is_some() && req.settings.format.has_audio() {
            let mut ms = req.settings.clone();
            ms.measure_only = true;
            ms.format = Format::Wav;
            ms.subtitles.clear();
            ms.reframe = None;
            if let Ok(built) = build_args(&req.project, &ms, &overlay_paths, &output, &hw) {
                let (ok, cancelled, log) = run_ffmpeg_raw(&app, &state, &ffmpeg, &built, true);
                if cancelled {
                    result = (false, true, None);
                    stop = true;
                } else if ok {
                    measured = parse_loudnorm(&log);
                }
            }
        }

        // The cover picture, ready before the render: it also leads the video.
        let cover_jpg = if stop { None } else { prepare_cover(&ffmpeg, &req.project, &req.settings, &overlay_paths, &hw, &job_dir) };
        for (i, settings) in attempts.iter().enumerate() {
            if stop {
                break;
            }
            if i > 0 {
                let _ = app.emit("export://fallback", settings.encoder.clone());
            }
            let mut settings = settings.clone();
            settings.measured = measured.clone();
            settings.cover_lead = cover_jpg.as_ref().map(|p| p.display().to_string());
            let settings = &settings;
            result = run_export_pass(&app, &state, &ffmpeg, &req.project, settings, &overlay_paths, &output, &hw, &job_dir);
            let (ok, cancelled, _) = result;
            if ok || cancelled {
                break;
            }
            // A failed attempt leaves a broken file; never delete one that was there before.
            if !existed_before {
                let _ = std::fs::remove_file(&output);
            }
        }

        let (mut ok, cancelled, mut error) = result;
        // The cover frame becomes the video's thumbnail (best effort).
        if ok {
            let image = req.project.cover_image.as_deref().filter(|p| crate::uri::is_local_path(p) && std::path::Path::new(p).is_file());
            if let Some(jpg) = &cover_jpg {
                embed_cover_from(&ffmpeg, &output, req.settings.format, CoverFrom::Image(&jpg.display().to_string()), &job_dir);
            } else if let Some(path) = image {
                // A picture chosen as the cover (it need not be in the video).
                embed_cover_from(&ffmpeg, &output, req.settings.format, CoverFrom::Image(path), &job_dir);
            } else if let Some(cover) = req.project.cover {
                let at = cover - req.settings.range_start.unwrap_or(0.0).max(0.0);
                if at >= 0.0 {
                    embed_cover(&ffmpeg, &output, req.settings.format, at, &job_dir);
                }
            }
        }
        if ok && output != dest {
            if let Err(e) = crate::uri::copy_to(&app, std::path::Path::new(&output), &dest) {
                ok = false;
                error = Some(e.to_string());
            }
        }
        if !ok && !existed_before {
            let _ = std::fs::remove_file(&output);
        }
        let _ = std::fs::remove_dir_all(&job_dir);
        for id in &frame_sets {
            crate::frames::clear(&frames_cache, id);
        }
        *state.busy.lock().unwrap() = false;
        let _ = app.emit("export://done", ExportDone {
            output_path: dest,
            ok,
            cancelled,
            error,
            elapsed_seconds: started.elapsed().as_secs_f64(),
        });
    });
    Ok(())
}

/// The cover as a JPEG in `work`, made before the render: the chosen picture, or
/// the edit's frame at the cover marker (a tiny lossless render of that moment).
/// None when there is no cover, it lies outside the export range, or it fails.
fn prepare_cover(
    ffmpeg: &std::path::Path,
    project: &Project,
    settings: &ExportSettings,
    overlays: &HashMap<String, PathBuf>,
    hw: &[String],
    work: &std::path::Path,
) -> Option<PathBuf> {
    if !settings.format.has_video() || settings.format == Format::Gif {
        return None;
    }
    let jpg = work.join("cover-lead.jpg");
    let to_jpg = |input: &str| {
        command(ffmpeg)
            .args(["-y", "-loglevel", "error", "-i", input, "-frames:v", "1", "-q:v", "2"])
            .args(["-vf", "scale='trunc(min(3840,iw)/2)*2':-2:flags=lanczos,format=yuvj420p"])
            .arg(&jpg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
            && std::fs::metadata(&jpg).is_ok_and(|m| m.len() > 0)
    };
    if let Some(img) = project.cover_image.as_deref().filter(|p| crate::uri::is_local_path(p) && std::path::Path::new(p).is_file()) {
        return to_jpg(img).then_some(jpg);
    }
    let at = project.cover?;
    let rs = settings.range_start.unwrap_or(0.0).max(0.0);
    let re = settings.range_end.unwrap_or_else(|| project.duration());
    if at < rs || at > re {
        return None;
    }
    let fps = if settings.fps > 0.0 { settings.fps } else { project.settings.fps.max(1.0) };
    // A cover at the very end: step back so the tiny range still has frames.
    let a = at.min(re - 2.0 / fps).max(rs);
    let mut fs = settings.clone();
    fs.format = Format::Gif;
    fs.gif_stage = true;
    fs.fps = fps.min(30.0);
    fs.range_start = Some(a);
    fs.range_end = Some((a + 3.0 / fs.fps).min(re));
    fs.subtitles.clear();
    fs.loudness = None;
    fs.measured = None;
    fs.cover_lead = None;
    let mid = work.join("cover-frame.mkv");
    let built = build_args(project, &fs, overlays, &mid.display().to_string(), hw).ok()?;
    let ok = command(ffmpeg)
        .args(&built.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
        && to_jpg(&mid.display().to_string());
    let _ = std::fs::remove_file(&mid);
    ok.then_some(jpg)
}

/// Embeds the frame at `at` (seconds into the exported file) as the video's cover:
/// an attached picture in MP4 / MOV, an attachment in MKV. Other formats have no
/// cover. Any failure leaves the exported file as it was.
fn embed_cover(ffmpeg: &std::path::Path, output: &str, format: Format, at: f64, work: &std::path::Path) -> bool {
    embed_cover_from(ffmpeg, output, format, CoverFrom::Frame(at), work)
}

/// Where a cover picture comes from.
enum CoverFrom<'a> {
    /// The exported video's frame at this many seconds.
    Frame(f64),
    /// A picture file chosen by the user.
    Image(&'a str),
}

fn embed_cover_from(ffmpeg: &std::path::Path, output: &str, format: Format, from: CoverFrom, work: &std::path::Path) -> bool {
    if !matches!(format, Format::Mp4 | Format::Mov | Format::Mkv) {
        return false;
    }
    let jpg = work.join("cover.jpg");
    let grab = |input: &str, t: Option<f64>| {
        let mut cmd = command(ffmpeg);
        cmd.args(["-y", "-loglevel", "error"]);
        if let Some(t) = t {
            cmd.args(["-ss", &n(t.max(0.0))]);
        }
        cmd.args(["-i", input, "-frames:v", "1", "-q:v", "2"]);
        if t.is_none() {
            // A picture of any size and format: at most 1920 px wide, even sides, plain JPEG.
            cmd.args(["-vf", "scale='trunc(min(1920,iw)/2)*2':-2:flags=lanczos,format=yuvj420p"]);
        }
        cmd.arg(&jpg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
            && std::fs::metadata(&jpg).is_ok_and(|m| m.len() > 0)
    };
    let got = match from {
        // A cover at the very end may fall past the last frame: step back a little.
        CoverFrom::Frame(at) => grab(output, Some(at)) || grab(output, Some(at - 0.1)) || grab(output, Some(at - 0.5)),
        CoverFrom::Image(path) => grab(path, None),
    };
    if !got {
        return false;
    }
    let tmp = work.join(format!("covered.{}", format.extension()));
    let mut cmd = command(ffmpeg);
    cmd.args(["-y", "-loglevel", "error", "-i", output]);
    if format == Format::Mkv {
        cmd.args(["-map", "0", "-c", "copy", "-attach"])
            .arg(&jpg)
            .args(["-metadata:s:t", "mimetype=image/jpeg", "-metadata:s:t", "filename=cover.jpg"]);
    } else {
        cmd.arg("-i").arg(&jpg).args(["-map", "0", "-map", "1", "-c", "copy", "-disposition:v:1", "attached_pic"]);
        if format == Format::Mp4 {
            cmd.args(["-movflags", "+faststart"]);
        }
    }
    cmd.args(["-f", format.muxer()]).arg(&tmp);
    let ok = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
        && std::fs::metadata(&tmp).is_ok_and(|m| m.len() > 0)
        && std::fs::copy(&tmp, output).is_ok();
    let _ = std::fs::remove_file(&tmp);
    let _ = std::fs::remove_file(&jpg);
    ok
}

/// Same file on disk (Windows paths compare without case, either slash).
fn same_file(a: &str, b: &str) -> bool {
    if crate::uri::is_uri(a) || crate::uri::is_uri(b) {
        return a == b;
    }
    let norm = |p: &str| {
        let p = std::fs::canonicalize(p).map(|c| c.display().to_string()).unwrap_or_else(|_| p.to_string());
        let p = p.trim_start_matches(r"\\?\").replace('/', "\\");
        if cfg!(windows) { p.to_lowercase() } else { p }
    };
    norm(a) == norm(b)
}

/// GPU H.264 encoders "auto" may pick, best first (VideoToolbox exists only on macOS).
const HW_H264: [&str; 4] = ["h264_nvenc", "h264_qsv", "h264_amf", "h264_videotoolbox"];

/// True when this export would use a GPU encoder (explicitly or via "auto").
fn uses_hardware_encoder(settings: &ExportSettings, hw: &[String]) -> bool {
    matches!(settings.format, Format::Mp4 | Format::Mkv)
        && match settings.encoder.as_str() {
            "libx264" => false,
            "auto" => HW_H264.iter().any(|e| hw.iter().any(|h| h == e)),
            _ => true,
        }
}

/// Runs one FFmpeg process, streaming progress events. Returns (ok, cancelled, error).
fn run_ffmpeg(app: &AppHandle, state: &ExportState, ffmpeg: &std::path::Path, built: &BuiltCommand) -> (bool, bool, Option<String>) {
    let (ok, cancelled, log) = run_ffmpeg_raw(app, state, ffmpeg, built, false);
    let error = (!ok && !cancelled).then(|| summarize_ffmpeg_error(&log));
    (ok, cancelled, error)
}

/// Runs one FFmpeg process, streaming progress events. Returns (ok, cancelled, full log).
/// Long filter graphs (keyframes, motion expressions) can pass the Windows
/// command-line limit (32 767 chars): those go to a file read with `-/filter_complex`.
/// Deletes the graph file when the run is over.
struct GraphFile(Option<std::path::PathBuf>);
impl Drop for GraphFile {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn graph_via_file(args: &[String]) -> (Vec<String>, GraphFile) {
    const LIMIT: usize = 12_000;
    let mut out = args.to_vec();
    let mut file = GraphFile(None);
    if let Some(i) = out.iter().position(|a| a == "-filter_complex") {
        if out.get(i + 1).is_some_and(|g| g.len() > LIMIT) {
            static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!("kurgu-graph-{}-{n}.txt", std::process::id()));
            if std::fs::write(&path, &out[i + 1]).is_ok() {
                out[i] = "-/filter_complex".into();
                out[i + 1] = path.display().to_string();
                file.0 = Some(path);
            }
        }
    }
    (out, file)
}

fn run_ffmpeg_raw(app: &AppHandle, state: &ExportState, ffmpeg: &std::path::Path, built: &BuiltCommand, measuring: bool) -> (bool, bool, String) {
    // `_graph` lives until this function returns (after FFmpeg exits), then the file goes.
    let (args, _graph) = graph_via_file(&built.args);
    let mut child = match command(ffmpeg)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return (false, false, e.to_string()),
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *state.child.lock().unwrap() = Some(child);
    if *state.cancelled.lock().unwrap() {
        if let Some(c) = state.child.lock().unwrap().as_mut() {
            let _ = c.kill();
        }
    }

    // Collect stderr in the background so the pipe never blocks.
    let err_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            let _ = e.read_to_string(&mut s);
        }
        s
    });

    let total = built.duration;
    let mut overran = false;
    if let Some(out) = stdout {
        let mut p = ProgressParse::new(total, built.fps);
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            match p.line(&line) {
                Some(Tick::Progress(done)) => {
                    let (a, b) = built.span;
                    let part = if total > 0.0 { done / total } else { 0.0 };
                    let progress = a + (b - a) * part;
                    let _ = app.emit("export://progress", ExportProgress {
                        progress,
                        seconds_done: progress * total,
                        total_seconds: total,
                        speed: p.speed.clone(),
                        measuring,
                    });
                }
                Some(Tick::Overran) => {
                    // Broken timestamps can keep a stream going for ever: stop it.
                    overran = true;
                    if let Some(c) = state.child.lock().unwrap().as_mut() {
                        let _ = c.kill();
                    }
                }
                None => {}
            }
        }
    }

    let status = state.child.lock().unwrap().take().map(|mut c| c.wait());
    let mut err_text = err_handle.join().unwrap_or_default();
    let cancelled = *state.cancelled.lock().unwrap();
    let ok = !cancelled && !overran && matches!(status, Some(Ok(s)) if s.success());
    if overran {
        err_text.push_str(&format!("\nexport stopped: FFmpeg ran past the end ({total:.1} s)"));
    }
    (ok, cancelled, err_text)
}

enum Tick {
    /// Seconds of the output done so far.
    Progress(f64),
    /// The output went well past its length: something is broken.
    Overran,
}

/// Reads FFmpeg's `-progress` lines. The time comes from the muxed streams and
/// stays "N/A" until every stream has written something; the encoded frame
/// count moves earlier, so the bar moves with whichever is further.
struct ProgressParse {
    total: f64,
    fps: f64,
    frames: f64,
    speed: Option<String>,
}

impl ProgressParse {
    fn new(total: f64, fps: f64) -> Self {
        Self { total, fps, frames: 0.0, speed: None }
    }

    fn line(&mut self, line: &str) -> Option<Tick> {
        let (k, v) = line.split_once('=')?;
        let v = v.trim();
        match k {
            "speed" => {
                self.speed = Some(v.to_string());
                None
            }
            "frame" => {
                self.frames = v.parse().unwrap_or(self.frames);
                None
            }
            "out_time_us" => {
                let t = v.parse::<f64>().map(|us| us / 1e6).unwrap_or(0.0);
                if t > self.total + (self.total * 0.05).max(5.0) {
                    return Some(Tick::Overran);
                }
                let by_frames = if self.fps > 0.0 { self.frames / self.fps } else { 0.0 };
                Some(Tick::Progress(t.max(by_frames).clamp(0.0, self.total)))
            }
            _ => None,
        }
    }
}

/// Keeps the lines that explain a failure: every error-looking line plus the tail.
fn summarize_ffmpeg_error(log: &str) -> String {
    let lines: Vec<&str> = log.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).collect();
    let mut keep: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| {
            let lower = l.to_ascii_lowercase();
            lower.contains("error") || lower.contains("could not") || lower.contains("invalid") || lower.contains("not support") || lower.contains("failed")
        })
        .collect();
    for l in &lines[lines.len().saturating_sub(4)..] {
        if !keep.contains(l) {
            keep.push(l);
        }
    }
    let start = keep.len().saturating_sub(14);
    keep[start..].join("\n")
}

pub fn cancel(state: &ExportState) {
    *state.cancelled.lock().unwrap() = true;
    if let Some(c) = state.child.lock().unwrap().as_mut() {
        let _ = c.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::*;

    /// Max level (dB) of a 1 s 440 Hz tone run through `af`.
    fn tone_max_db(af: &str, amp: f64, start: f64, dur: f64) -> f64 {
        let t = crate::ffmpeg::tools().unwrap();
        let out = crate::ffmpeg::command(&t.ffmpeg)
            .args(["-hide_banner", "-f", "lavfi", "-i", &format!("aevalsrc={amp}*sin(2*PI*440*t):s=48000:d=4"), "-ss", &n(start), "-t", &n(dur)])
            .args(["-af", &format!("{af},volumedetect"), "-f", "null", "-"])
            .output()
            .unwrap();
        let log = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{log}");
        log.lines().find_map(|l| l.split("max_volume:").nth(1)).and_then(|v| v.trim().trim_end_matches("dB").trim().parse().ok()).unwrap()
    }

    #[test]
    fn volume_ranges_change_only_their_span() {
        if crate::ffmpeg::tools().is_err() {
            return;
        }
        let r = vec![VolumeRange { start: 1.0, end: 2.0, gain: 2.0 }, VolumeRange { start: 3.0, end: 4.0, gain: 0.25 }];
        let e = volume_ranges_expr(&r, 0.0, 1.0).unwrap();
        let af = format!("asetpts=PTS-STARTPTS,volume='{e}':eval=frame");
        // amplitude 0.25 = -12 dB; ×2 = -6 dB; ×0.25 = -24 dB
        let full = |s: f64, d: f64| {
            tone_max_db(&format!("{af},atrim=start={s}:duration={d}"), 0.25, 0.0, 4.0)
        };
        assert!((full(0.1, 0.8) + 12.0).abs() < 0.5);
        assert!((full(1.2, 0.6) + 6.0).abs() < 0.5);
        assert!((full(3.2, 0.6) + 24.0).abs() < 0.5);
        // A clip starting at source 1.0: its first second is the boosted range.
        let e2 = volume_ranges_expr(&r, 1.0, 1.0).unwrap();
        let v = tone_max_db(&format!("volume='{e2}':eval=frame,atrim=start=0.2:duration=0.6"), 0.25, 0.0, 4.0);
        assert!((v + 6.0).abs() < 0.5, "{v}");
    }

    #[test]
    fn boost_never_clips() {
        if crate::ffmpeg::tools().is_err() {
            return;
        }
        let af = boost_filters(18.0).join(",");
        let v = tone_max_db(&format!("{af},atrim=start=0.5"), 0.3, 0.0, 4.0);
        assert!(v <= -0.8 && v > -3.0, "{v}");
    }

    fn project() -> Project {
        serde_json::from_value(serde_json::json!({
            "id": "p", "name": "Test",
            "settings": { "width": 1920, "height": 1080, "fps": 30, "background": "#101010" },
            "media": [
                { "id": "m1", "name": "a.mp4", "path": "C:/a.mp4", "kind": "video", "duration": 10,
                  "width": 1280, "height": 720, "fps": 30, "hasAudio": true, "hasVideo": true },
                { "id": "m2", "name": "b.mp3", "path": "C:/b.mp3", "kind": "audio", "duration": 60, "hasAudio": true }
            ],
            "tracks": [
                { "id": "t0", "kind": "text", "name": "Text", "clips": [
                    { "id": "c3", "kind": "text", "start": 1, "duration": 2,
                      "text": { "content": "Merhaba" } }
                ]},
                { "id": "t1", "kind": "video", "name": "Video", "clips": [
                    { "id": "c1", "kind": "media", "mediaId": "m1", "start": 0, "duration": 4, "inPoint": 2,
                      "speed": 2, "fadeIn": 0.5, "filters": { "brightness": 1.2 } }
                ]},
                { "id": "t2", "kind": "audio", "name": "Music", "clips": [
                    { "id": "c2", "kind": "media", "mediaId": "m2", "start": 0, "duration": 5, "volume": 0.5 }
                ]}
            ]
        }))
        .unwrap()
    }

    #[test]
    fn output_over_a_source_is_detected() {
        // Windows paths ignore case and accept both slashes; "ı" has no ASCII upper case.
        #[cfg(windows)]
        {
            assert!(same_file(r"C:/Users/X/Desktop/Adsız proje.mp4", r"c:\users\x\desktop\AdsıZ PROJE.MP4"));
            assert!(same_file(r"C:\a\b.mp4", "C:/a/b.mp4"));
            assert!(!same_file(r"C:\a\b.mp4", r"C:\a\c.mp4"));
        }
        // Elsewhere case matters.
        #[cfg(not(windows))]
        {
            assert!(same_file("/home/x/Adsız proje.mp4", "/home/x/Adsız proje.mp4"));
            assert!(!same_file("/home/x/a.mp4", "/home/x/A.mp4"));
        }
    }

    fn settings(format: Format) -> ExportSettings {
        ExportSettings {
            format, width: 1920, height: 1080, fps: 30.0, quality: Quality::High,
            encoder: "libx264".into(), range_start: None, range_end: None, subtitles: vec![],
            loudness: None, reframe: None, measured: None, measure_only: false, gif_stage: false,
            video_only: false, video_from: None, cover_lead: None,
        }
    }

    /// A looping sticker stretched to 3× its length renders for the full span,
    /// the output name does not decide the container (`-f`), and the cover
    /// frame ends up as an attached picture.
    #[test]
    #[ignore]
    fn e2e_loop_and_cover() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-loop");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("sticker.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=2",
                   "-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let mut p = project();
        p.tracks.retain(|x| x.kind == TrackKind::Video);
        p.media[0].path = src.display().to_string();
        p.media[0].duration = 2.0;
        p.media[0].has_audio = false;
        let c = &mut p.tracks[0].clips[0];
        c.in_point = 0.0;
        c.speed = 1.0;
        c.duration = 6.0;
        c.looped = true;
        p.cover = Some(4.0);
        let out = dir.join("out.kurgu"); // a wrong extension must not matter
        let _ = std::fs::remove_file(&out);
        let mut st = settings(Format::Mp4);
        let lead = prepare_cover(&t.ffmpeg, &p, &st, &HashMap::new(), &[], &dir).expect("cover frame rendered");
        st.cover_lead = Some(lead.display().to_string());
        let built = build_args(&p, &st, &HashMap::new(), &out.display().to_string(), &[]).unwrap();
        let st = command(&t.ffmpeg).args(&built.args).stdout(Stdio::null()).status().unwrap();
        assert!(st.success());
        assert!(embed_cover(&t.ffmpeg, &out.display().to_string(), Format::Mp4, 4.0, &dir));
        let probe = command(&t.ffprobe)
            .args(["-v", "error", "-show_entries", "stream=codec_type,codec_name,nb_read_frames:stream_disposition=attached_pic", "-count_frames", "-of", "compact"])
            .arg(&out)
            .output()
            .unwrap();
        let txt = String::from_utf8_lossy(&probe.stdout).to_string();
        eprintln!("{txt}");
        assert!(txt.contains("attached_pic=1"), "{txt}");
        // 6 s at 30 fps from a 2 s source: the loop filled the whole clip.
        let h264 = txt.lines().find(|l| l.contains("codec_name=h264")).unwrap();
        let frames: u32 = h264.split('|').find_map(|kv| kv.strip_prefix("nb_read_frames=")).unwrap().parse().unwrap();
        assert!(frames >= 175, "{frames}");
        // The looped part is moving picture, not a frozen frame: compare two frames.
        let grab = |t: &str, f: &std::path::Path| {
            assert!(command(&tools().unwrap().ffmpeg).args(["-y", "-loglevel", "error", "-ss", t, "-i"]).arg(&out)
                .args(["-map", "0:v:0", "-frames:v", "1"]).arg(f).status().unwrap().success());
            std::fs::read(f).unwrap()
        };
        assert_ne!(grab("4.2", &dir.join("a.png")), grab("5.0", &dir.join("b.png")));
        // The first frame shows the cover (the frame at 4 s), not the start.
        let small = |t: &str| -> Vec<u8> {
            let f = dir.join("small.raw");
            assert!(command(&tools().unwrap().ffmpeg).args(["-y", "-loglevel", "error", "-ss", t, "-i"]).arg(&out)
                .args(["-map", "0:v:0", "-frames:v", "1", "-vf", "scale=16:9,format=gray", "-f", "rawvideo"]).arg(&f).status().unwrap().success());
            std::fs::read(&f).unwrap()
        };
        let diff = |a: &[u8], b: &[u8]| a.iter().zip(b).map(|(x, y)| (*x as i32 - *y as i32).abs()).sum::<i32>() / a.len() as i32;
        let (first, cover, later) = (small("0"), small("4.0"), small("0.5"));
        assert!(diff(&first, &cover) < diff(&later, &cover), "first {} later {}", diff(&first, &cover), diff(&later, &cover));
        assert!(diff(&first, &cover) < 6, "{}", diff(&first, &cover));
    }

    /// Crop + blurred background + mask + exit animation + new audio effects,
    /// rendered for real, plus MKV with a soft subtitle track.
    #[test]
    #[ignore]
    fn e2e_tools_with_ffmpeg() {
        use crate::project::{AudioFx, Crop, Mask};
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-tools");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let srt = dir.join("tr.srt");
        std::fs::write(&srt, "1\n00:00:00,500 --> 00:00:02,000\nMerhaba\n\n2\n00:00:02,500 --> 00:00:04,000\nDünya\n").unwrap();
        for (name, mode, shape) in [("blur", "blur", "ellipse"), ("pixel", "pixel", "rect"), ("highlight", "highlight", "ellipse"), ("black", "black", "rect")] {
            let mut p = project();
            for m in &mut p.media {
                m.path = src.display().to_string();
                m.width = 360;
                m.height = 640;
            }
            let c = &mut p.tracks[1].clips[0];
            c.in_point = 0.0;
            c.fade_in = 0.0;
            c.crop = Some(Crop { l: 0.1, t: 0.05, r: 0.1, b: 0.05 });
            c.bg_fill = Some("blur".into());
            // Timed masks: only part of the clip (highlight 1–3 s, black from 1.5 s).
            let (ms, me) = match name {
                "highlight" => (Some(1.0), Some(3.0)),
                "black" => (Some(1.5), None),
                _ => (None, None),
            };
            c.mask = Some(Mask { mode: mode.into(), shape: shape.into(), x: 0.5, y: 0.4, w: 0.5, h: 0.3, amount: 0.7, start: ms, end: me });
            if name == "black" {
                // Regression: a zoom entrance (size changes every frame) followed by a fade
                // used to fail with "Invalid argument" in FFmpeg's fade filter.
                c.fade_in = 0.3;
                c.transition_in = Some(crate::project::Transition { kind: "zoom".into(), duration: 0.5, expr: None });
            }
            c.anim_out = Some(crate::project::Transition { kind: if name == "blur" { "slide-left".into() } else { "zoom".into() }, duration: 0.8, expr: None });
            c.filters.r_gain = 1.1;
            c.filters.b_gain = 0.9;
            c.audio = Some(AudioFx { pitch: 4.0, robot: name == "pixel", vibrato: 0.5, flanger: name == "blur", distortion: 0.3, gate: true, mono: true, ..Default::default() });
            let fmt = if name == "blur" { Format::Mkv } else { Format::Mp4 };
            let mut st = settings(fmt);
            st.width = 640;
            st.height = 360;
            st.subtitles = vec![SubtitleFile { path: srt.display().to_string(), lang: "tr".into() }];
            let out = dir.join(format!("{name}.{}", if fmt == Format::Mkv { "mkv" } else { "mp4" }));
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "{name}: {}", String::from_utf8_lossy(&o.stderr));
            let _ = command(&t.ffmpeg).args(["-y", "-loglevel", "error", "-ss", "2", "-i"]).arg(&out).args(["-frames:v", "1"]).arg(dir.join(format!("{name}.png"))).status();
        }
        for fmt in [Format::Avi, Format::Flac, Format::Ogg] {
            let mut p = project();
            for m in &mut p.media {
                m.path = src.display().to_string();
            }
            p.tracks[1].clips[0].in_point = 0.0;
            let out = dir.join(format!("fmt.{:?}", fmt).to_lowercase());
            let b = build_args(&p, &settings(fmt), &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "{fmt:?}: {}", String::from_utf8_lossy(&o.stderr));
        }
    }

    #[test]
    fn builds_mp4_graph() {
        let p = project();
        let mut ov = HashMap::new();
        ov.insert("c3".to_string(), PathBuf::from("C:/t.png"));
        let b = build_args(&p, &settings(Format::Mp4), &ov, "out.mp4", &[]).unwrap();
        assert_eq!(b.duration, 5.0);
        let g = &b.args[b.args.iter().position(|a| a == "-filter_complex").unwrap() + 1];
        // 1280x720 contained in 1920x1080 -> full frame
        assert!(g.contains("scale=1920:1080"), "{g}");
        assert!(g.contains("setpts=PTS/2"), "{g}");
        assert!(g.contains("atempo=2"), "{g}");
        assert!(g.contains("colorchannelmixer=rr=1.2"), "{g}");
        assert!(g.contains("fade=t=in:st=0:d=0.5:alpha=1"), "{g}");
        assert!(g.contains("volume=0.5"), "{g}");
        assert!(g.contains("amix=inputs=2"), "{g}");
        assert!(g.contains("color=c=0x101010"), "{g}");
        // video clip source span = 4s * speed 2
        assert!(b.args.windows(2).any(|w| w[0] == "-t" && w[1] == "8.05"));
        // text layer is overlaid last (on top)
        let text_pos = g.find("between(t,0.999,2.999)").unwrap();
        let video_pos = g.find("between(t,0,3.999)").unwrap();
        assert!(text_pos > video_pos);
        assert!(b.args.contains(&"libx264".to_string()));
    }

    #[test]
    fn audio_only_export_has_no_video() {
        let p = project();
        let b = build_args(&p, &settings(Format::Mp3), &HashMap::new(), "out.mp3", &[]).unwrap();
        let g = &b.args[b.args.iter().position(|a| a == "-filter_complex").unwrap() + 1];
        assert!(!g.contains("[vout]"));
        assert!(g.contains("[aout]"));
    }

    #[test]
    fn range_export_trims_clips() {
        let p = project();
        let mut st = settings(Format::Mp4);
        st.range_start = Some(2.0);
        st.range_end = Some(3.0);
        let b = build_args(&p, &st, &HashMap::new(), "o.mp4", &[]).unwrap();
        assert_eq!(b.duration, 1.0);
        // video: 2s trimmed from head at speed 2 -> source in = 2 + 4 = 6
        assert!(b.args.windows(2).any(|w| w[0] == "-ss" && w[1] == "6"));
    }

    #[test]
    fn auto_encoder_prefers_hardware() {
        let p = project();
        let mut st = settings(Format::Mp4);
        st.encoder = "auto".into();
        let b = build_args(&p, &st, &HashMap::new(), "o.mp4", &["h264_nvenc".into()]).unwrap();
        assert!(b.args.contains(&"h264_nvenc".to_string()));
    }

    #[test]
    fn progress_counts_frames_and_stops_runaways() {
        let mut p = ProgressParse::new(10.0, 25.0);
        assert!(p.line("frame=50").is_none());
        // Time still unknown: the frame count moves the bar.
        assert!(matches!(p.line("out_time_us=N/A"), Some(Tick::Progress(d)) if (d - 2.0).abs() < 1e-9));
        assert!(matches!(p.line("out_time_us=4000000"), Some(Tick::Progress(d)) if (d - 4.0).abs() < 1e-9));
        assert!(matches!(p.line("out_time_us=-33333"), Some(Tick::Progress(d)) if (d - 2.0).abs() < 1e-9));
        assert!(matches!(p.line("out_time_us=11000000"), Some(Tick::Progress(d)) if (d - 10.0).abs() < 1e-9));
        assert!(matches!(p.line("out_time_us=16000000"), Some(Tick::Overran)));
        p.line("speed=1.5x");
        assert_eq!(p.speed.as_deref(), Some("1.5x"));
    }

    #[test]
    fn every_sound_chain_is_retimed() {
        let g = graph_of(&project());
        // Each clip's chain and the mix end in fresh sample-count timestamps.
        assert!(g.contains(",asetpts=N/SR/TB[a0]") && g.contains(",asetpts=N/SR/TB[a1]"), "{g}");
        assert!(g.contains("aformat=channel_layouts=stereo,asetpts=N/SR/TB,apad"), "{g}");
    }

    #[test]
    fn empty_timeline_is_an_error() {
        let mut p = project();
        p.tracks.clear();
        assert!(build_args(&p, &settings(Format::Mp4), &HashMap::new(), "o.mp4", &[]).is_err());
    }

    /// Renders a real project with FFmpeg. Run with `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn e2e_render_with_ffmpeg() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        let ok = command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success();
        assert!(ok, "could not create source media");
        let png = dir.join("text.png");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=1920x1080,format=rgba", "-frames:v", "1"])
            .arg(&png)
            .status()
            .unwrap()
            .success());

        let info = crate::media::probe(src.to_str().unwrap()).unwrap();
        assert_eq!((info.width, info.height), (1280, 720));
        assert!(info.has_audio && (info.duration - 6.0).abs() < 0.2);

        let mut p = project();
        p.media[0].path = src.display().to_string();
        p.media[1].path = src.display().to_string();
        p.tracks[1].clips[0].transform.rotation = 15.0;
        p.tracks[1].clips[0].transform.scale = 0.8;
        p.tracks[1].clips[0].filters.grayscale = 1.0;
        let mut ov = HashMap::new();
        ov.insert("c3".to_string(), png);

        let mut jobs: Vec<(Format, String, String)> = vec![
            (Format::Mp4, "mp4".into(), "libx264".into()),
            (Format::Webm, "webm".into(), "auto".into()),
            (Format::Gif, "gif".into(), "auto".into()),
            (Format::Mp3, "mp3".into(), "auto".into()),
        ];
        for hw in crate::ffmpeg::status().hardware_encoders {
            jobs.push((Format::Mp4, format!("{hw}.mp4"), hw));
        }
        for (fmt, ext, encoder) in jobs {
            let out = dir.join(format!("out.{ext}"));
            let mut st = settings(fmt);
            st.encoder = encoder;
            st.width = 1280;
            st.height = 720;
            let b = build_args(&p, &st, &ov, out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "{ext}: {}", String::from_utf8_lossy(&o.stderr));
            let r = crate::media::probe(out.to_str().unwrap()).unwrap();
            assert!((r.duration - 5.0).abs() < 0.3, "{ext}: duration {}", r.duration);
            if fmt.has_video() {
                assert_eq!((r.width, r.height), (1280, 720), "{ext}");
            }
        }
    }

    /// Diagnostic: exports the project file in `KURGU_REPRO_PROJECT` with the
    /// encoder in `KURGU_REPRO_ENCODER` (default auto) and prints FFmpeg's log.
    #[test]
    #[ignore]
    fn repro_project_file() {
        let Ok(path) = std::env::var("KURGU_REPRO_PROJECT") else { return };
        let p: Project = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let t = tools().unwrap();
        let mut st = settings(Format::Mp4);
        st.width = p.settings.width;
        st.height = p.settings.height;
        st.fps = p.settings.fps;
        st.encoder = std::env::var("KURGU_REPRO_ENCODER").unwrap_or_else(|_| "auto".into());
        st.range_end = std::env::var("KURGU_REPRO_SECONDS").ok().and_then(|s| s.parse().ok());
        st.range_start = std::env::var("KURGU_REPRO_FROM").ok().and_then(|s| s.parse().ok());
        let out = std::env::temp_dir().join("kurgu-repro.mp4");
        let hw = crate::ffmpeg::status().hardware_encoders;
        println!("hardware encoders: {hw:?}");
        let mut ov = HashMap::new();
        if let Ok(png) = std::env::var("KURGU_REPRO_PNG") {
            for c in p.tracks.iter().flat_map(|t| &t.clips).filter(|c| c.kind == ClipKind::Text) {
                ov.insert(c.id.clone(), PathBuf::from(&png));
            }
        }
        let b = build_args(&p, &st, &ov, out.to_str().unwrap(), &hw).unwrap();
        println!("ARGS: {:?}", b.args);
        if let Ok(f) = std::env::var("KURGU_REPRO_ARGS_JSON") {
            std::fs::write(f, serde_json::to_string(&b.args).unwrap()).unwrap();
            return;
        }
        if let Ok(f) = std::env::var("KURGU_REPRO_SPLIT_JSON") {
            // Split render as the app does it: picture pieces, then copy + sound.
            let parts = plan_parts(&p, &st);
            println!("parts: {parts:?}");
            let dir = std::env::temp_dir();
            let mut runs = Vec::new();
            let mut list = String::new();
            for (k, (a, b)) in parts.iter().enumerate() {
                let mut ps = st.clone();
                ps.range_start = Some(*a);
                ps.range_end = Some(*b);
                ps.video_only = true;
                let piece = dir.join(format!("kurgu-part-{k}.mov"));
                runs.push(build_args(&p, &ps, &ov, piece.to_str().unwrap(), &hw).unwrap().args);
                list.push_str(&format!("file '{}'\n", piece.display().to_string().replace('\\', "/")));
            }
            let lp = dir.join("kurgu-parts.txt");
            std::fs::write(&lp, list).unwrap();
            let mut fs = st.clone();
            fs.video_from = Some(lp.display().to_string());
            runs.push(build_args(&p, &fs, &ov, out.to_str().unwrap(), &hw).unwrap().args);
            std::fs::write(f, serde_json::to_string(&runs).unwrap()).unwrap();
            return;
        }
        let started = std::time::Instant::now();
        let gf = graph_file(&b);
        let o = run_timed(&t.ffmpeg, &gf.1, b.duration, b.fps, &out);
        println!("took {:.1}s for {:.1}s of video", started.elapsed().as_secs_f64(), b.duration);
        println!("STDERR:\n{}", String::from_utf8_lossy(&o.stderr));
        assert!(o.status.success());
    }

    fn with_transition(kind: &str) -> Project {
        let mut p = project();
        let mut next = p.tracks[1].clips[0].clone();
        next.id = "c4".into();
        next.start = 4.0;
        next.duration = 1.0;
        next.in_point = 0.0;
        next.speed = 1.0;
        next.fade_in = 0.0;
        next.transition_in = Some(Transition { kind: kind.into(), duration: 0.5, expr: None });
        p.tracks[1].clips.push(next);
        p
    }

    fn graph_of(p: &Project) -> String {
        let b = build_args(p, &settings(Format::Mp4), &HashMap::new(), "o.mp4", &[]).unwrap();
        b.args[b.args.iter().position(|a| a == "-filter_complex").unwrap() + 1].clone()
    }

    #[test]
    fn still_photo_is_scaled_once_and_cropped_to_the_frame() {
        let p: Project = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "T",
            "settings": { "width": 1920, "height": 1080, "fps": 30, "background": "#000000" },
            "media": [{ "id": "i", "name": "a.jpg", "path": "C:/a.jpg", "kind": "image", "duration": 0,
                        "width": 637, "height": 1280, "hasVideo": true }],
            "tracks": [{ "id": "t", "kind": "video", "name": "V", "clips": [
                { "id": "c", "kind": "media", "mediaId": "i", "start": 0, "duration": 5,
                  "transform": { "x": 0, "y": 928, "scale": 3.41, "rotation": 0, "opacity": 1 },
                  "effect": { "type": "zoom-out", "intensity": 0.6 } }
            ]}]
        }))
        .unwrap();
        let b = build_args(&p, &settings(Format::Mp4), &HashMap::new(), "o.mp4", &[]).unwrap();
        assert!(!b.args.iter().any(|a| a == "-loop"), "{:?}", b.args);
        let g = graph_of(&p);
        // fit 538x1080 x3.41 -> 1834x3684, centred 928 px low: only the rows from 1468 + 48
        // above the centre down to 48 below it can ever be on screen.
        assert!(g.contains("scale=1834:3684:flags=lanczos,crop=1834:1564:0:326,format=rgba,loop=loop=151:size=1"), "{g}");
        // The overlay puts the cut-out back where those rows were (centre shift -734).
        assert!(g.contains("y='(main_h-overlay_h)/2+(928)+(overlay_h/1564)*(-734)'"), "{g}");
        // Rotated photos are left whole.
        let mut r = p.clone();
        r.tracks[0].clips[0].transform.rotation = 10.0;
        assert!(!graph_of(&r).contains("crop="), "{}", graph_of(&r));
    }

    /// The `-ss` of every input, in order.
    fn seeks_of(p: &Project) -> Vec<String> {
        let b = build_args(p, &settings(Format::Mp4), &HashMap::new(), "o.mp4", &[]).unwrap();
        b.args.windows(2).filter(|w| w[0] == "-ss").map(|w| w[1].clone()).collect()
    }

    /// A clip as `centerTransitions` (transitions.ts) hands it over: its picture
    /// starts 0.3 s early, with only 0.1 s of footage before the cut.
    fn centred(p: &mut Project) {
        let c = &mut p.tracks[1].clips[0];
        c.speed = 1.0;
        c.fade_in = 0.0;
        c.start = 0.7;
        c.duration = 3.3;
        c.in_point = 0.0;
        c.v_lead = 0.3;
        c.v_hold = 0.2;
        c.v_in = Some(0.1);
        c.transition_in = Some(crate::project::Transition { kind: "fade".into(), duration: 0.6, expr: None });
    }

    #[test]
    fn centred_transition_moves_only_the_picture() {
        let mut p = project();
        centred(&mut p);
        let g = graph_of(&p);
        // The picture holds its first frame until the footage starts, from 0.7 s on the timeline.
        assert!(g.contains("tpad=start_mode=clone:start_duration=0.2"), "{g}");
        assert!(g.contains("setpts=PTS+round(0.699900/TB)"), "{g}");
        // The sound starts at the cut (1 s) from the original in point.
        assert!(g.contains("adelay=delays=1000:all=1"), "{g}");
        assert!(g.contains("atrim=duration=3,"), "{g}");
        let seeks = seeks_of(&p);
        assert_eq!(seeks.first().map(String::as_str), Some("0"), "{seeks:?}");
        assert!(seeks.iter().any(|s| s == "0.1"), "{seeks:?}");
        // Without the derived fields nothing changes.
        assert!(!graph_of(&project()).contains("start_mode=clone"));
    }

    #[test]
    fn fit_modes_and_colour_background() {
        let mut p = project();
        p.media[0].width = 720;
        p.media[0].height = 1280;
        let with = |p: &mut Project, mode: Option<&str>| {
            p.tracks[1].clips[0].fit = mode.map(String::from);
            graph_of(p)
        };
        assert!(with(&mut p, None).contains("scale=608:1080:flags=lanczos"));
        assert!(with(&mut p, Some("cover")).contains("scale=1920:3414:flags=lanczos"));
        assert!(with(&mut p, Some("stretch")).contains("scale=1920:1080:flags=lanczos"));
        assert!(with(&mut p, Some("stretchX")).contains("scale=1920:1080:flags=lanczos"));
        assert!(with(&mut p, Some("stretchY")).contains("scale=608:1080:flags=lanczos"));
        let c = &mut p.tracks[1].clips[0];
        c.fit = None;
        c.bg_fill = Some("color".into());
        c.bg_color = Some("#ff2200".into());
        let g = graph_of(&p);
        assert!(g.contains("color=c=0xff2200:s=1920x1080"), "{g}");
    }

    /// A centred transition with a held first frame, a filled frame, a colour
    /// background and a picture as the cover, exported for real.
    #[test]
    #[ignore]
    fn e2e_centred_fill_and_cover_image() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-centred");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            // One plain colour, so the picture and the red background tell apart.
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x00ff00:s=360x640:r=30:d=5",
                   "-f", "lavfi", "-i", "sine=f=440:d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let pic = dir.join("cover.png");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x3366ff:s=1001x601", "-frames:v", "1"])
            .arg(&pic)
            .status()
            .unwrap()
            .success());
        let mut p = project();
        for m in &mut p.media {
            m.path = src.display().to_string();
            m.width = 360;
            m.height = 640;
            m.duration = 5.0;
        }
        centred(&mut p);
        let c = &mut p.tracks[1].clips[0];
        c.bg_fill = Some("color".into());
        c.bg_color = Some("#ff2200".into());
        let mut before = c.clone();
        before.id = "c0".into();
        before.start = 0.0;
        before.duration = 0.7;
        before.v_lead = 0.0;
        before.v_hold = 0.0;
        before.v_in = None;
        before.v_trim = 0.3;
        before.in_point = 1.0;
        before.transition_in = None;
        before.bg_fill = None;
        before.fit = Some("cover".into());
        p.tracks[1].clips.insert(0, before);
        p.cover_image = Some(pic.display().to_string());
        let out = dir.join("out.mp4");
        let _ = std::fs::remove_file(&out);
        let mut st = settings(Format::Mp4);
        let lead = prepare_cover(&t.ffmpeg, &p, &st, &HashMap::new(), &[], &dir).expect("cover prepared");
        st.cover_lead = Some(lead.display().to_string());
        let built = build_args(&p, &st, &HashMap::new(), &out.display().to_string(), &[]).unwrap();
        let run = command(&t.ffmpeg).args(&built.args).stdout(Stdio::null()).output().unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        assert!(embed_cover_from(&t.ffmpeg, &out.display().to_string(), Format::Mp4, CoverFrom::Image(&pic.display().to_string()), &dir));
        let probe = command(&t.ffprobe)
            .args(["-v", "error", "-show_entries", "stream=codec_type,width,height:stream_disposition=attached_pic", "-of", "compact"])
            .arg(&out)
            .output()
            .unwrap();
        let txt = String::from_utf8_lossy(&probe.stdout).to_string();
        assert!(txt.contains("attached_pic=1") && txt.contains("width=1000|height=600"), "{txt}");
        // One pixel of the exported picture at `at` seconds.
        let px = |at: &str, x: u32, y: u32| -> [u8; 3] {
            let f = dir.join("px.raw");
            assert!(command(&t.ffmpeg)
                .args(["-y", "-loglevel", "error", "-ss", at, "-i"])
                .arg(&out)
                .args(["-map", "0:v:0", "-frames:v", "1", "-vf", &format!("format=rgb24,crop=1:1:{x}:{y}"), "-f", "rawvideo", "-pix_fmt", "rgb24"])
                .arg(&f)
                .status()
                .unwrap()
                .success());
            let b = std::fs::read(&f).unwrap();
            [b[0], b[1], b[2]]
        };
        // The first frame is the cover (blue), fitted in the frame's middle.
        let first = px("0", 960, 540);
        assert!(first[2] > 200 && first[0] < 90, "{first:?}");
        // 0.2 s: the filled (green) first clip covers the frame edge to edge.
        let edge = px("0.2", 40, 540);
        assert!(edge[1] > 200 && edge[0] < 60, "{edge:?}");
        // 2 s: the second clip with its red background in the bars.
        let bar = px("2.0", 40, 540);
        assert!(bar[0] > 200 && bar[1] < 80 && bar[2] < 60, "{bar:?}");
    }

    fn one_channel(set: impl Fn(&mut Motion)) -> Project {
        let mut p = project();
        let mut m = Motion { dx: String::new(), dy: String::new(), sx: String::new(), sy: String::new(), rot: String::new(), alpha: String::new(), alpha_spans: vec![], keys: false };
        set(&mut m);
        assert!(m.is_safe(), "a motion with unused (empty) channels must be accepted");
        p.tracks[1].clips[0].motion = Some(m);
        p
    }

    /// Real animations fill only some channels (slide: dx, fade: alpha, spin: rot).
    #[test]
    fn single_channel_motion_reaches_the_graph() {
        let g = graph_of(&one_channel(|m| m.dx = "-300*(1-clip(min(ld(0),0.6)/0.6,0,1))".into()));
        assert!(g.contains("-300*(1-clip(min(ld(0),0.6)") && g.contains("(st(0,"), "{g}");
        let g = graph_of(&one_channel(|m| {
            m.alpha = "clip(min(ld(0),0.6)/0.6,0,1)".into();
            m.alpha_spans = vec![(0.0, 0.6)];
        }));
        assert!(g.contains("a='alpha(X,Y)*((st(0,") && g.contains(";clip(min(ld(0),0.6)"), "{g}");
        let g = graph_of(&one_channel(|m| m.rot = "360*clip(min(ld(0),0.6)/0.6,0,1)".into()));
        assert!(g.contains(";360*clip(min(ld(0),0.6)"), "{g}");
        // A channel with graph syntax drops the whole motion.
        let mut p = one_channel(|m| m.dx = "1".into());
        p.tracks[1].clips[0].motion.as_mut().unwrap().dy = "1':movie=x".into();
        assert!(!graph_of(&p).contains("movie"));
    }

    #[test]
    fn transitions_build_expected_graph() {
        // The previous clip gets a frozen tail under the incoming one.
        let g = graph_of(&with_transition("fade"));
        assert!(g.contains("tpad=stop_mode=clone:stop_duration="), "{g}");
        assert!(g.contains("between(t,0,4.499)"), "{g}");
        assert!(g.contains("fade=t=in:st=0:d=0.5:alpha=1"), "{g}");
        // The outgoing tail is shaded so the fade shows even on identical footage.
        assert!(g.contains("eq=brightness='-0.4*min(1,max(0,(t-"), "{g}");

        let g = graph_of(&with_transition("slide-left"));
        assert!(g.contains("+(1*main_w*(1-"), "{g}");

        let g = graph_of(&with_transition("wipe-right"));
        assert!(g.contains("geq="), "{g}");

        let g = graph_of(&with_transition("dip"));
        assert!(g.contains("fade=t=out:st=4:d=0.25:alpha=1"), "{g}");
        assert!(g.contains("fade=t=in:st=0.25:d=0.25:alpha=1"), "{g}");

        let mut p = with_transition("zoom");
        for c in p.tracks.iter_mut().flat_map(|t| t.clips.iter_mut()) {
            c.fade_in = 0.3;
        }
        let g = graph_of(&p);
        assert!(g.contains("eval=frame"), "{g}");
        // The per-frame scale must follow every fade in its chain (FFmpeg's fade
        // rejects frames whose size changes).
        for chain in g.split(';').filter(|s| s.contains("eval=frame")) {
            let after = &chain[chain.find("eval=frame").unwrap()..];
            assert!(!after.contains("fade="), "{chain}");
        }

        // Push: the incoming clip slides in and the outgoing tail slides out the other way.
        let g = graph_of(&with_transition("push-left"));
        assert!(g.contains("+(1*main_w*(1-"), "{g}");
        assert!(g.contains("-(1*main_w*(1-pow("), "{g}");

        // Whip: push plus blur on both sides.
        let g = graph_of(&with_transition("whip-right"));
        assert_eq!(g.matches("gblur=sigma=").count(), 2, "{g}");

        // Zoom-through: outgoing tail zooms in and fades, incoming settles from 1.4×.
        let g = graph_of(&with_transition("zoom-through"));
        assert!(g.contains("(1+0.5*") && g.contains("(1.4-0.4*"), "{g}");
        assert!(g.contains("fade=t=out:st=4:d=0.5:alpha=1"), "{g}");

        // Unknown kinds are ignored rather than failing the export.
        let g = graph_of(&with_transition("sparkles"));
        assert!(!g.contains("tpad"), "{g}");
    }

    /// Renders every transition kind with FFmpeg. Run with `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn e2e_transitions_with_ffmpeg() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-tr");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        for kind in ["fade", "dip", "slide-left", "slide-right", "slide-up", "slide-down", "wipe-left", "wipe-right", "zoom", "circle"] {
            let mut p = with_transition(kind);
            for m in &mut p.media {
                m.path = src.display().to_string();
            }
            p.tracks[1].clips[0].in_point = 0.0;
            let out = dir.join(format!("{kind}.mp4"));
            let mut st = settings(Format::Mp4);
            st.width = 640;
            st.height = 360;
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "{kind}: {}", String::from_utf8_lossy(&o.stderr));
            let r = crate::media::probe(out.to_str().unwrap()).unwrap();
            assert!((r.duration - 5.0).abs() < 0.3, "{kind}: duration {}", r.duration);
        }
    }

    fn with_effect(kind: &str) -> Project {
        let mut p = project();
        p.tracks[1].clips[0].effect = Some(crate::project::Effect { kind: kind.into(), intensity: 1.0 });
        p
    }

    #[test]
    fn effects_build_expected_graph() {
        let g = graph_of(&with_effect("zoom-in"));
        assert!(g.contains("eval=frame") && g.contains("(1+0.3*min(max("), "{g}");
        let g = graph_of(&with_effect("shake"));
        assert!(g.contains("main_w*sin(43*("), "{g}");
        let g = graph_of(&with_effect("pan-left"));
        assert!(g.contains("overlay_w*(1-2*"), "{g}");
        let g = graph_of(&with_effect("wobble"));
        assert!(g.contains("ow='hypot(iw,ih)'"), "{g}");
        let g = graph_of(&with_effect("flash"));
        assert!(g.contains("color=white"), "{g}");
        let g = graph_of(&with_effect("vignette"));
        assert!(g.contains("vignette=angle="), "{g}");
        // Unknown effects are ignored.
        let g = graph_of(&with_effect("lasers"));
        assert!(!g.contains("eval=frame"), "{g}");
    }

    /// An effect layer on its own track above the video.
    fn with_effect_layer(kind: &str) -> Project {
        let mut p = project();
        let mut fxc = p.tracks[1].clips[0].clone();
        fxc.id = "fx1".into();
        fxc.kind = ClipKind::Effect;
        fxc.media_id = None;
        fxc.start = 1.0;
        fxc.duration = 2.0;
        fxc.fade_in = 0.2;
        fxc.fade_out = 0.0;
        fxc.speed = 1.0;
        fxc.effect = Some(crate::project::Effect { kind: kind.into(), intensity: 0.8 });
        let mut tr = p.tracks[1].clone();
        tr.id = "tfx".into();
        tr.kind = TrackKind::Effect;
        tr.clips = vec![fxc];
        p.tracks.insert(0, tr);
        p
    }

    #[test]
    fn effect_layer_builds_split_overlay() {
        let g = graph_of(&with_effect_layer("pixelate"));
        assert!(g.contains("split[ek"), "{g}");
        assert!(g.contains("pixelize=w="), "{g}");
        assert!(g.contains("enable='between(t,0.999,2.999)'"), "{g}");
        let g = graph_of(&with_effect_layer("glow"));
        assert!(g.contains("blend=all_mode=screen"), "{g}");
        let g = graph_of(&with_transition("clock"));
        assert!(g.contains("atan2("), "{g}");
    }

    /// Renders effect layers and new transitions with FFmpeg.
    #[test]
    #[ignore]
    fn e2e_effect_layers_with_ffmpeg() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-layer");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let mut st = settings(Format::Mp4);
        st.width = 640;
        st.height = 360;
        let fix = |p: &mut Project| {
            for m in &mut p.media {
                m.path = src.display().to_string();
            }
            for tr in &mut p.tracks {
                for c in &mut tr.clips {
                    if c.kind == ClipKind::Media {
                        c.in_point = 0.0;
                        c.fade_in = 0.0;
                    }
                }
            }
        };
        let kinds = ["mirror", "invert", "pixelate", "rgb-split", "glow", "grain", "strobe", "blur", "shake", "wobble", "zoom-in", "flash", "vignette",
            "vhs", "old-film", "flicker", "posterize", "sharpen", "duotone", "impact", "split4", "symmetry"];
        for kind in kinds {
            // As a layer…
            let mut p = with_effect_layer(kind);
            fix(&mut p);
            let out = dir.join(format!("layer-{kind}.mp4"));
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "layer {kind}: {}", String::from_utf8_lossy(&o.stderr));
            let _ = command(&t.ffmpeg).args(["-y", "-loglevel", "error", "-ss", "1.6", "-i"]).arg(&out).args(["-frames:v", "1"]).arg(dir.join(format!("layer-{kind}.png"))).status();
            // …and on a clip.
            let mut p = with_effect(kind);
            fix(&mut p);
            let out = dir.join(format!("clip-{kind}.mp4"));
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "clip {kind}: {}", String::from_utf8_lossy(&o.stderr));
            let _ = command(&t.ffmpeg).args(["-y", "-loglevel", "error", "-ss", "1.6", "-i"]).arg(&out).args(["-frames:v", "1"]).arg(dir.join(format!("clip-{kind}.png"))).status();
        }
        // Colour tools (tone, split toning, every key mode) and reverb.
        for (name, key) in [("tone", 0.0), ("green", 1.0), ("blue", 2.0), ("black", 3.0), ("white", 4.0)] {
            let mut p = with_effect("vignette");
            fix(&mut p);
            let c = &mut p.tracks[1].clips[0];
            c.effect = None;
            c.filters.shadows = 0.6;
            c.filters.highlights = -0.4;
            c.filters.shadow_tint = 0.7;
            c.filters.highlight_tint = 0.5;
            c.filters.key_mode = key;
            c.audio = Some(crate::project::AudioFx { reverb: 0.7, ..Default::default() });
            let out = dir.join(format!("ctool-{name}.mp4"));
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "ctool {name}: {}", String::from_utf8_lossy(&o.stderr));
            let _ = command(&t.ffmpeg).args(["-y", "-loglevel", "error", "-ss", "1.6", "-i"]).arg(&out).args(["-frames:v", "1"]).arg(dir.join(format!("ctool-{name}.png"))).status();
        }
        for kind in ["wipe-up", "wipe-down", "diamond", "blinds", "clock", "zoom-out", "flash", "push-left", "push-up", "whip-right", "zoom-through",
            "doors", "barn", "blinds-h", "checker", "box", "blur-dissolve"] {
            let mut p = with_transition(kind);
            fix(&mut p);
            let out = dir.join(format!("tr-{kind}.mp4"));
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "transition {kind}: {}", String::from_utf8_lossy(&o.stderr));
            let _ = command(&t.ffmpeg).args(["-y", "-loglevel", "error", "-ss", "4.2", "-i"]).arg(&out).args(["-frames:v", "1"]).arg(dir.join(format!("tr-{kind}.png"))).status();
        }
    }

    /// Renders every effect with FFmpeg and saves a mid frame for inspection.
    #[test]
    #[ignore]
    fn e2e_effects_with_ffmpeg() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-fx");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        for kind in ["zoom-in", "zoom-out", "pan-left", "pan-right", "pulse", "shake", "wobble", "flash", "vignette", "letterbox", "frame"] {
            let mut p = with_effect(kind);
            p.tracks[1].clips[0].denoise = true;
            p.tracks[1].clips[0].audio = Some(crate::project::AudioFx {
                pan: -0.5,
                bass: 6.0,
                mid: -3.0,
                treble: 4.0,
                low_cut: 80.0,
                high_cut: 8000.0,
                compress: true,
                echo: 0.4,
                normalize: kind == "zoom-in",
                ..Default::default()
            });
            for m in &mut p.media {
                m.path = src.display().to_string();
            }
            p.tracks[1].clips[0].in_point = 0.0;
            p.tracks[1].clips[0].fade_in = 0.0;
            let out = dir.join(format!("{kind}.mp4"));
            let mut st = settings(Format::Mp4);
            st.width = 640;
            st.height = 360;
            let b = build_args(&p, &st, &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            assert!(o.status.success(), "{kind}: {}", String::from_utf8_lossy(&o.stderr));
            let at = if kind == "flash" { "0.15" } else { "1.6" };
            let _ = command(&t.ffmpeg)
                .args(["-y", "-loglevel", "error", "-ss", at, "-i"])
                .arg(&out)
                .args(["-frames:v", "1"])
                .arg(dir.join(format!("{kind}.png")))
                .status();
        }
    }

    #[test]
    fn pos_keys_build_overlay_motion() {
        let keys = vec![PosKey { t: 0.0, x: -100.0, y: 0.0, ..Default::default() }, PosKey { t: 1.0, x: 100.0, y: 50.0, ..Default::default() }];
        // Base transform (0, 0): starts at -100, moves +200 over the first second.
        let (x, y) = pos_key_offsets(&keys, "t-2", 0.0, 0.0);
        assert_eq!(x, "+(-100+(200)*min(max((t-2-0)/1,0),1))");
        assert_eq!(y, "+(0+(50)*min(max((t-2-0)/1,0),1))");
        assert_eq!(pos_key_offsets(&[], "t", 0.0, 0.0), (String::new(), String::new()));

        let mut p = project();
        p.tracks[1].clips[0].pos_keys = keys;
        let g = graph_of(&p);
        assert!(g.contains("+(-100+(200)*min(max(("), "{g}");
    }

    /// Width and height stretched on their own: the export has the size the preview draws.
    #[test]
    fn e2e_stretched_layers() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-stretch");
        std::fs::create_dir_all(&dir).unwrap();
        for (kind, scale, sx, sy, want) in [("color", 0.5, 1.5, 0.4, (1440, 216)), ("image", 0.5, 0.5, 2.0, (480, 1080)), ("video", 0.25, 4.0, 2.0, (1920, 540))] {
            let src = dir.join(if kind == "image" { "a.png" } else { "a.mp4" });
            let mut p = project();
            p.settings.background = "#000000".into();
            p.tracks.truncate(2);
            p.tracks.remove(0);
            p.tracks[0].clips.truncate(1);
            let c = &mut p.tracks[0].clips[0];
            (c.start, c.in_point, c.duration, c.fade_in, c.fade_out, c.speed) = (0.0, 0.0, 1.0, 0.0, 0.0, 1.0);
            (c.effect, c.transition_in, c.filters) = (None, None, Default::default());
            c.transform = crate::project::Transform { scale, sx, sy, ..Default::default() };
            if kind == "color" {
                (c.kind, c.media_id, c.color) = (ClipKind::Color, None, Some("#ffffff".into()));
            } else {
                assert!(command(&t.ffmpeg)
                    .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:s=640x360:r=30:d=1"])
                    .args(if kind == "image" { vec!["-frames:v", "1"] } else { vec!["-pix_fmt", "yuv420p"] })
                    .arg(&src)
                    .status()
                    .unwrap()
                    .success());
                let id = c.media_id.clone().unwrap();
                let m = p.media.iter_mut().find(|m| m.id == id).unwrap();
                (m.path, m.width, m.height, m.has_audio) = (src.display().to_string(), 640, 360, false);
                m.kind = if kind == "image" { MediaKind::Image } else { MediaKind::Video };
            }
            let out = dir.join(format!("{kind}.mp4"));
            let b = build_args(&p, &settings(Format::Mp4), &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(graph_via_file(&b.args).0).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            // The white area of the first frame.
            let o = command(&t.ffmpeg).arg("-i").arg(&out).args(["-vf", "scale=1920:1080,format=gray", "-frames:v", "1", "-f", "rawvideo", "-"]).output().unwrap();
            let px = &o.stdout;
            let (row, col) = (&px[540 * 1920..541 * 1920], (0..1080).filter(|y| px[y * 1920 + 960] > 128).count());
            let got = (row.iter().filter(|v| **v > 128).count(), col);
            assert!(got.0.abs_diff(want.0) <= 4 && got.1.abs_diff(want.1) <= 4, "{kind}: {got:?} instead of {want:?}");
        }
    }

    /// Motion from src/engine/motion.ts (strings generated by it): scale, rotation,
    /// offsets and animated alpha together, a shape-reveal mask transition and an
    /// animated-text frame sequence — the graph must run in FFmpeg.
    #[test]
    fn e2e_motion_masks_and_text_frames() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-motion");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("frames")).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        // Text frames: 3 s at 30 fps.
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=1920x1080:r=30:d=3,format=rgba", "-start_number", "0"])
            .arg(dir.join("frames").join("%05d.png"))
            .status()
            .unwrap()
            .success());
        let mut p = project();
        for m in &mut p.media {
            m.path = src.display().to_string();
        }
        let mut second = p.tracks[1].clips[0].clone();
        let c = &mut p.tracks[1].clips[0];
        c.in_point = 0.0;
        c.fade_in = 0.0;
        c.duration = 3.0;
        c.transform.scale = 0.5;
        c.transform.rotation = 10.0;
        c.motion = Some(Motion {
            dx: "-252*(1-if(lt(clip(min(ld(0),2.9999)/1,0,1),0.363636),7.5625*clip(min(ld(0),2.9999)/1,0,1)*clip(min(ld(0),2.9999)/1,0,1),if(lt(clip(min(ld(0),2.9999)/1,0,1),0.727273),7.5625*pow(clip(min(ld(0),2.9999)/1,0,1)-0.545455,2)+0.75,if(lt(clip(min(ld(0),2.9999)/1,0,1),0.909091),7.5625*pow(clip(min(ld(0),2.9999)/1,0,1)-0.818182,2)+0.9375,7.5625*pow(clip(min(ld(0),2.9999)/1,0,1)-0.954545,2)+0.984375))))".into(),
            dy: "(0+100*if(lt(clip((min(ld(0),2.9999)-0)/1,0,1),0.363636),7.5625*clip((min(ld(0),2.9999)-0)/1,0,1)*clip((min(ld(0),2.9999)-0)/1,0,1),if(lt(clip((min(ld(0),2.9999)-0)/1,0,1),0.727273),7.5625*pow(clip((min(ld(0),2.9999)-0)/1,0,1)-0.545455,2)+0.75,if(lt(clip((min(ld(0),2.9999)-0)/1,0,1),0.909091),7.5625*pow(clip((min(ld(0),2.9999)-0)/1,0,1)-0.818182,2)+0.9375,7.5625*pow(clip((min(ld(0),2.9999)-0)/1,0,1)-0.954545,2)+0.984375)))+(-100)*if(lte(clip((min(ld(0),2.9999)-1)/1.5,0,1),0),0,pow(2,-10*clip((min(ld(0),2.9999)-1)/1.5,0,1))*sin((clip((min(ld(0),2.9999)-1)/1.5,0,1)*10-0.75)*2*PI/3)+1))-(-20)".into(),
            sx: "max((1+2.70158*pow(clip(min(ld(0),2.9999)/1,0,1)-1,3)+1.70158*pow(clip(min(ld(0),2.9999)/1,0,1)-1,2)),0.01)".into(),
            sy: "max((1+2.70158*pow(clip(min(ld(0),2.9999)/1,0,1)-1,3)+1.70158*pow(clip(min(ld(0),2.9999)/1,0,1)-1,2)),0.01)".into(),
            rot: "10.5*sin((2*PI*min(ld(0),2.9999)/1.230769))".into(),
            alpha: "clip(((1+(-0.5)*if(lt(clip((min(ld(0),2.9999)-0)/1,0,1),0.363636),7.5625*clip((min(ld(0),2.9999)-0)/1,0,1)*clip((min(ld(0),2.9999)-0)/1,0,1),if(lt(clip((min(ld(0),2.9999)-0)/1,0,1),0.727273),7.5625*pow(clip((min(ld(0),2.9999)-0)/1,0,1)-0.545455,2)+0.75,if(lt(clip((min(ld(0),2.9999)-0)/1,0,1),0.909091),7.5625*pow(clip((min(ld(0),2.9999)-0)/1,0,1)-0.818182,2)+0.9375,7.5625*pow(clip((min(ld(0),2.9999)-0)/1,0,1)-0.954545,2)+0.984375)))+0.5*if(lte(clip((min(ld(0),2.9999)-1)/1.5,0,1),0),0,pow(2,-10*clip((min(ld(0),2.9999)-1)/1.5,0,1))*sin((clip((min(ld(0),2.9999)-1)/1.5,0,1)*10-0.75)*2*PI/3)+1)))/0.9,0,1)".into(),
            alpha_spans: vec![(0.0, 1.0)],
            keys: true,
        });
        second.id = "c9".into();
        second.start = 3.0;
        second.duration = 2.0;
        second.transition_in = Some(crate::project::Transition { kind: "heart".into(), duration: 0.6, expr: Some("lt(pow(((X-W/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1))))*((X-W/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1))))+(-(Y-H/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1)))+0.25)*(-(Y-H/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1)))+0.25)-1,3)-((X-W/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1))))*((X-W/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1))))*pow((-(Y-H/2)/(min(W,H)*0.5*(0.0001+3.4*ld(1)))+0.25),3),0)".into()) });
        p.tracks[1].clips.push(second);
        // The text clip on top comes as frames.
        let tc = p.tracks[0].clips[0].id.clone();
        let mut ov = HashMap::new();
        ov.insert(tc, dir.join("frames").join("%05d.png"));
        let out = dir.join("motion.mp4");
        let b = build_args(&p, &settings(Format::Mp4), &ov, out.to_str().unwrap(), &[]).unwrap();
        let g = &b.args[b.args.iter().position(|a| a == "-filter_complex").unwrap() + 1];
        assert!(g.contains("a='alpha(X,Y)*(") && g.contains("max(2,iw*") && g.contains("rotate=a="), "{g}");
        let started = std::time::Instant::now();
        let o = command(&t.ffmpeg).args(graph_via_file(&b.args).0).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        eprintln!("motion export took {:?}", started.elapsed());
    }

    /// A piece that starts inside a fade (export range, split render) continues the
    /// fade where it is: it must not start again from transparent / silent.
    #[test]
    #[ignore]
    fn e2e_fades_continue_across_cuts() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-fadecut");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("frames")).unwrap();
        let png = dir.join("white.png");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:s=1920x1080,format=rgba", "-frames:v", "1"])
            .arg(&png)
            .status()
            .unwrap()
            .success());
        // The same text as a frame sequence (an animated text).
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:s=1920x1080:r=30:d=6.2,format=rgba", "-start_number", "0"])
            .arg(dir.join("frames").join("%05d.png"))
            .status()
            .unwrap()
            .success());
        let src = dir.join("tone.wav");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=10:sample_rate=48000"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let mut p = project();
        p.settings.background = "#000000".into();
        p.tracks[1].clips.clear();
        p.media[1].path = src.display().to_string();
        let tc = &mut p.tracks[0].clips[0];
        tc.start = 0.0;
        tc.duration = 6.0;
        tc.fade_in = 4.0;
        tc.fade_out = 0.0;
        let ac = &mut p.tracks[2].clips[0];
        ac.duration = 6.0;
        ac.volume = 1.0;
        ac.fade_in = 4.0;
        // Mean luma of the first output frame and RMS level of the first 50 ms.
        let probe = |out: &std::path::Path| -> (f64, f64) {
            let o = command(&t.ffmpeg)
                .args(["-hide_banner", "-i"])
                .arg(out)
                .args(["-vf", "format=gray,signalstats,metadata=print:key=lavfi.signalstats.YAVG", "-frames:v", "1", "-f", "null", "-"])
                .output()
                .unwrap();
            let s = String::from_utf8_lossy(&o.stderr).to_string();
            let y: f64 = s.split("lavfi.signalstats.YAVG=").nth(1).unwrap().split_whitespace().next().unwrap().parse().unwrap();
            let o = command(&t.ffmpeg)
                .args(["-hide_banner", "-i"])
                .arg(out)
                .args(["-af", "atrim=0:0.05,astats=measure_overall=RMS_level:measure_perchannel=none", "-vn", "-f", "null", "-"])
                .output()
                .unwrap();
            let s = String::from_utf8_lossy(&o.stderr).to_string();
            let a: f64 = s.split("RMS level dB: ").nth(1).map(|v| v.split_whitespace().next().unwrap()).unwrap_or("-inf").parse().unwrap_or(f64::NEG_INFINITY);
            (y, a)
        };
        for seq in [false, true] {
            let mut ov = HashMap::new();
            ov.insert("c3".to_string(), if seq { dir.join("frames").join("%05d.png") } else { png.clone() });
            let mut st = settings(Format::Mp4);
            st.range_start = Some(2.0);
            st.range_end = Some(3.0);
            let out = dir.join(format!("cut-{seq}.mp4"));
            let b = build_args(&p, &st, &ov, out.to_str().unwrap(), &[]).unwrap();
            let o = command(&t.ffmpeg).args(graph_via_file(&b.args).0).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            let (y, a) = probe(&out);
            eprintln!("seq={seq}: first frame luma {y}, first 50 ms {a} dB");
            // Half way through the fade: about half of white (TV range 16..235).
            assert!((y - 125.0).abs() < 12.0, "seq={seq}: luma {y}");
            // lavfi's sine is -21 dB RMS, about -27 dB at half gain; a fade starting
            // again from silence measures about -55 dB here.
            assert!(a > -34.0, "seq={seq}: level {a} dB");
        }
    }

    #[test]
    #[ignore]
    fn e2e_pos_keys_with_ffmpeg() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-kf");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=6",
                   "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let mut p = project();
        for m in &mut p.media {
            m.path = src.display().to_string();
        }
        let c = &mut p.tracks[1].clips[0];
        c.in_point = 0.0;
        c.fade_in = 0.0;
        c.transform.scale = 0.3;
        c.pos_keys = vec![PosKey { t: 0.0, x: -500.0, y: -200.0, ..Default::default() }, PosKey { t: 1.5, x: 500.0, y: 200.0, ..Default::default() }];
        let out = dir.join("kf.mp4");
        let b = build_args(&p, &settings(Format::Mp4), &HashMap::new(), out.to_str().unwrap(), &[]).unwrap();
        let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn hardware_detection_for_fallback() {
        let hw = vec!["h264_amf".to_string()];
        let mut st = settings(Format::Mp4);
        st.encoder = "auto".into();
        assert!(uses_hardware_encoder(&st, &hw));
        assert!(!uses_hardware_encoder(&st, &[]));
        st.encoder = "libx264".into();
        assert!(!uses_hardware_encoder(&st, &hw));
        st.encoder = "h264_amf".into();
        assert!(uses_hardware_encoder(&st, &[]));
        assert!(!uses_hardware_encoder(&settings(Format::Webm), &hw));
    }

    #[test]
    fn error_summary_keeps_cause() {
        let log = "Input #0\nStream mapping:\n[h264_amf @ 1] Could not open encoder before EOF\nfoo\nbar\nbaz\nConversion failed!";
        let s = summarize_ffmpeg_error(log);
        assert!(s.contains("Could not open encoder"));
        assert!(s.contains("Conversion failed!"));
        assert!(!s.contains("Input #0"));
    }

    #[test]
    fn atempo_splits_extremes() {
        assert_eq!(atempo_chain(4.0), vec!["atempo=2", "atempo=2"]);
        assert_eq!(atempo_chain(0.25), vec!["atempo=0.5", "atempo=0.5"]);
        assert!(atempo_chain(1.0).is_empty());
    }

    /// The ramped clip of `project()`: 0.25x slow motion easing into 2x.
    fn with_ramp() -> Project {
        let mut p = project();
        let c = &mut p.tracks[1].clips[0];
        c.in_point = 1.0;
        c.speed = 2.0;
        c.ramp = Some(SpeedRamp { in_from: 1.0, in_to: 2.0, out_from: 9.0, out_to: 9.0, start_speed: 0.25, end_speed: 2.0 });
        c.duration = 4.0;
        p
    }

    #[test]
    fn ramp_maps_time_like_the_preview() {
        let p = with_ramp();
        let c = &p.tracks[1].clips[0];
        // Monotonic, starts at the in point, and slower than 2x at first.
        assert!((c.src_at(0.0) - 1.0).abs() < 1e-9);
        let mut last = c.src_at(0.0);
        for i in 1..=40 {
            let s = c.src_at(i as f64 * 0.1);
            assert!(s > last);
            last = s;
        }
        assert!(c.src_at(0.5) - 1.0 < 0.5 * 2.0);
        // Pieces: start speed before, 12 eased steps, then the clip's own speed.
        let pieces = c.speed_pieces();
        assert_eq!(pieces.len(), 1 + RAMP_STEPS + 1 + 1);
        assert!((pieces[1].v - 0.25).abs() < 0.1 && pieces[RAMP_STEPS].v > 1.8);
        // Without a ramp it is plain speed.
        let q = project();
        assert!((q.tracks[1].clips[0].src_at(1.5) - (2.0 + 3.0)).abs() < 1e-9);
    }

    #[test]
    fn ramp_builds_piecewise_setpts_and_sound() {
        let g = graph_of(&with_ramp());
        assert!(g.contains("setpts='(clip((PTS*TB)-0,0,"), "{g}");
        assert!(g.contains("max((PTS*TB)-"), "{g}");
        assert!(g.contains("asetrate="), "{g}");
        assert!(g.contains("concat=n="), "{g}");
        assert!(!g.contains("setpts=PTS/2"), "{g}");
    }

    #[test]
    fn zoom_move_scales_toward_its_focus() {
        let mut p = project();
        p.tracks[1].clips[0].zoom = Some(ZoomMove { mode: "inOut".into(), scale: 1.5, in_len: 1.0, out_len: 1.0, fx: 0.25, fy: 0.0, smooth: true });
        let g = graph_of(&p);
        assert!(g.contains("(1+0.5*if(lt(t+0,3),"), "{g}");
        assert!(g.contains("-(0.25*overlay_w*(1-1/(1+0.5*"), "{g}");
    }

    #[test]
    fn reframe_fills_another_shape() {
        let p = project();
        let mut st = settings(Format::Mp4);
        st.width = 1080;
        st.height = 1920;
        let args = |st: &ExportSettings| {
            let b = build_args(&p, st, &HashMap::new(), "o.mp4", &[]).unwrap();
            b.args[b.args.iter().position(|a| a == "-filter_complex").unwrap() + 1].clone()
        };
        assert!(args(&st).contains("pad=1080:1920"));
        st.reframe = Some(Reframe { x: 0.25, y: 0.5 });
        let g = args(&st);
        assert!(g.contains("force_original_aspect_ratio=increase") && g.contains("crop=1080:1920:x='(iw-ow)*0.25'"), "{g}");
    }

    #[test]
    fn loudness_target_two_passes() {
        let p = project();
        let mut st = settings(Format::Mp4);
        st.loudness = Some(-14.0);
        st.measure_only = true;
        st.format = Format::Wav;
        let b = build_args(&p, &st, &HashMap::new(), "o.wav", &[]).unwrap();
        let joined = b.args.join(" ");
        assert!(joined.contains("loudnorm=I=-14:TP=-1:LRA=11:print_format=json"), "{joined}");
        assert!(joined.ends_with("-f null -"), "{joined}");
        let log = "[Parsed_loudnorm_0 @ x] \n{\n\t\"input_i\" : \"-27.61\",\n\t\"input_tp\" : \"-4.47\",\n\t\"input_lra\" : \"18.06\",\n\t\"input_thresh\" : \"-39.20\",\n\t\"output_i\" : \"-14.0\",\n\t\"target_offset\" : \"0.58\"\n}\n";
        let m = parse_loudnorm(log).unwrap();
        assert!((m.i + 27.61).abs() < 1e-9 && (m.offset - 0.58).abs() < 1e-9);
        st.measure_only = false;
        st.format = Format::Mp4;
        st.measured = Some(m);
        let b = build_args(&p, &st, &HashMap::new(), "o.mp4", &[]).unwrap();
        assert!(b.args.join(" ").contains("measured_I=-27.61:measured_TP=-4.47:measured_LRA=18.06:measured_thresh=-39.2:offset=0.58:linear=true"));
    }

    /// A ramped, zooming clip and a loudness target, rendered for real: the file
    /// has the clip's timeline length and sound at the target level.
    #[test]
    #[ignore]
    fn e2e_ramp_zoom_loudness_with_ffmpeg() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-ramp");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=12", "-f", "lavfi", "-i", "sine=f=440:d=12",
                   "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let mut p = with_ramp();
        p.tracks.retain(|x| x.kind == TrackKind::Video);
        p.media[0].path = src.display().to_string();
        p.media[0].duration = 12.0;
        p.media[0].width = 640;
        p.media[0].height = 360;
        p.tracks[0].clips[0].zoom = Some(ZoomMove { mode: "in".into(), scale: 1.4, in_len: 1.0, out_len: 0.0, fx: 0.2, fy: -0.1, smooth: true });
        let out = dir.join("out.mp4");
        let _ = std::fs::remove_file(&out);
        let mut st = settings(Format::Mp4);
        st.loudness = Some(-16.0);
        // Pass 1: measure.
        let mut m1 = st.clone();
        m1.measure_only = true;
        m1.format = Format::Wav;
        let b1 = build_args(&p, &m1, &HashMap::new(), &out.display().to_string(), &[]).unwrap();
        let o1 = command(&t.ffmpeg).args(&b1.args).output().unwrap();
        assert!(o1.status.success(), "{}", String::from_utf8_lossy(&o1.stderr));
        st.measured = parse_loudnorm(&String::from_utf8_lossy(&o1.stderr));
        assert!(st.measured.is_some(), "{}", String::from_utf8_lossy(&o1.stderr));
        // Pass 2: the export.
        let built = build_args(&p, &st, &HashMap::new(), &out.display().to_string(), &[]).unwrap();
        let o2 = command(&t.ffmpeg).args(&built.args).output().unwrap();
        assert!(o2.status.success(), "{}", String::from_utf8_lossy(&o2.stderr));
        let probe = command(&t.ffprobe)
            .args(["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1"])
            .arg(&out)
            .output()
            .unwrap();
        let d: f64 = String::from_utf8_lossy(&probe.stdout).trim().parse().unwrap();
        assert!((d - 4.0).abs() < 0.15, "duration {d}");
        // Measure the result: close to -16 LUFS.
        let o3 = command(&t.ffmpeg)
            .args(["-hide_banner", "-nostats", "-i"])
            .arg(&out)
            .args(["-af", "ebur128", "-f", "null", "-"])
            .output()
            .unwrap();
        let log = String::from_utf8_lossy(&o3.stderr).to_string();
        let i = log.rfind("I:").map(|k| log[k + 2..].trim_start().split_whitespace().next().unwrap().parse::<f64>().unwrap()).unwrap();
        assert!((i + 16.0).abs() < 1.5, "integrated {i}");
    }

    // ---------------------------------------------------------------------
    // Every format × every kind of project content, exported the way the app
    // does it (loudness pass, GPU → CPU fallback, cover). Reports every
    // failure instead of stopping at the first one.
    // Run: cargo test --lib e2e_format_matrix -- --ignored --nocapture
    // ---------------------------------------------------------------------

    fn mk(t: &crate::ffmpeg::Tools, out: &std::path::Path, args: &[&str]) {
        if out.exists() {
            return;
        }
        let o = command(&t.ffmpeg).args(["-y", "-loglevel", "error"]).args(args).arg(out).output().unwrap();
        assert!(o.status.success(), "{}: {}", out.display(), String::from_utf8_lossy(&o.stderr));
    }

    /// `run_render` without the UI: one run, or picture pieces + copy and sound.
    fn render_like_app(
        p: &Project,
        st: &ExportSettings,
        ov: &HashMap<String, PathBuf>,
        target: &str,
        hw: &[String],
        out: &std::path::Path,
    ) -> Result<(std::process::Output, BuiltCommand), String> {
        let t = tools().unwrap();
        let parts = plan_parts(p, st);
        let run = |b: &BuiltCommand, file: &std::path::Path| {
            let gf = graph_file(b);
            run_timed(&t.ffmpeg, &gf.1, b.duration, b.fps, file)
        };
        if parts.len() < 2 {
            let b = build_args(p, st, ov, target, hw).map_err(|e| format!("build: {e}"))?;
            std::fs::write(out.with_extension("args.json"), serde_json::to_string(&b.args).unwrap()).unwrap();
            return Ok((run(&b, std::path::Path::new(target)), b));
        }
        let mut list = String::new();
        let mut pieces = Vec::new();
        for (k, (a, b)) in parts.iter().enumerate() {
            let mut ps = st.clone();
            ps.range_start = Some(*a);
            ps.range_end = Some(*b);
            ps.video_only = true;
            ps.subtitles.clear();
            let piece = out.with_extension(format!("part-{k}.mov"));
            let built = build_args(p, &ps, ov, &piece.display().to_string(), hw).map_err(|e| format!("piece build: {e}"))?;
            let o = run(&built, &piece);
            pieces.push(piece.clone());
            if !o.status.success() {
                return Ok((o, built));
            }
            list.push_str(&format!("file '{}'\n", piece.display().to_string().replace('\\', "/").replace('\'', "'\\''")));
        }
        let lp = out.with_extension("parts.txt");
        std::fs::write(&lp, list).unwrap();
        let mut fs = st.clone();
        fs.video_from = Some(lp.display().to_string());
        let b = build_args(p, &fs, ov, target, hw).map_err(|e| format!("final build: {e}"))?;
        std::fs::write(out.with_extension("args.json"), serde_json::to_string(&b.args).unwrap()).unwrap();
        let o = run(&b, std::path::Path::new(target));
        for f in pieces.iter().chain([&lp]) {
            let _ = std::fs::remove_file(f);
        }
        Ok((o, b))
    }

    /// Many photo layers: the export is split in time; every video format must come
    /// out whole (frame count, length, sound) and the cut must not show.
    #[test]
    #[ignore]
    fn e2e_split_render_formats() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-split");
        let media = dir.join("media");
        std::fs::create_dir_all(&media).unwrap();
        let photo = media.join("big.jpg");
        mk(t, &photo, &["-f", "lavfi", "-i", "testsrc2=s=3000x2000", "-frames:v", "1"]);
        let tall = media.join("tall.png");
        mk(t, &tall, &["-f", "lavfi", "-i", "testsrc2=s=900x1600", "-frames:v", "1"]);
        let clip = media.join("v.mp4");
        mk(t, &clip, &["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=40", "-f", "lavfi", "-i", "sine=f=440:d=40", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"]);
        let music = media.join("m.mp3");
        mk(t, &music, &["-f", "lavfi", "-i", "sine=f=220:d=40", "-c:a", "libmp3lame"]);
        let fx = ["zoom-in", "zoom-out", "vignette", "pan-left", ""];
        let tr = ["fade", "dip", "slide-left", "zoom", "blur-dissolve", "box", ""];
        let mut clips = Vec::new();
        for i in 0..14 {
            let start = i as f64 * 2.5;
            let mut c = serde_json::json!({
                "id": format!("c{i}"), "kind": "media", "mediaId": if i % 4 == 3 { "v" } else if i % 2 == 0 { "big" } else { "tall" },
                "start": start, "duration": 2.5, "inPoint": if i % 4 == 3 { start } else { 0.0 },
                "transform": { "x": (i as f64 * 37.0) % 200.0 - 100.0, "y": (i as f64 * 91.0) % 600.0 - 300.0, "scale": 1.0 + (i % 3) as f64, "rotation": 0, "opacity": 1 }
            });
            if !fx[i % fx.len()].is_empty() {
                c["effect"] = serde_json::json!({ "type": fx[i % fx.len()], "intensity": 0.6 });
            }
            if !tr[i % tr.len()].is_empty() && i > 0 {
                c["transitionIn"] = serde_json::json!({ "type": tr[i % tr.len()], "duration": 0.8 });
            }
            clips.push(c);
        }
        let probe = |path: &std::path::Path, id: &str| {
            let i = crate::media::probe(path.to_str().unwrap()).unwrap();
            serde_json::json!({ "id": id, "name": i.name, "path": i.path, "kind": i.kind, "duration": i.duration,
                "width": i.width, "height": i.height, "fps": i.fps, "hasAudio": i.has_audio, "hasVideo": i.has_video })
        };
        let p: Project = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "Split",
            "settings": { "width": 1280, "height": 720, "fps": 30, "background": "#000000" },
            "media": [probe(&photo, "big"), probe(&tall, "tall"), probe(&clip, "v"), probe(&music, "m")],
            "tracks": [
                { "id": "fx", "kind": "effect", "name": "Fx", "clips": [
                    { "id": "e1", "kind": "effect", "start": 4.0, "duration": 9.0, "effect": { "type": "old-film", "intensity": 0.6 } }
                ]},
                { "id": "v", "kind": "video", "name": "V", "clips": clips },
                { "id": "a", "kind": "audio", "name": "A", "clips": [
                    { "id": "m", "kind": "media", "mediaId": "m", "start": 0, "duration": 35, "volume": 0.8, "fadeIn": 2 }
                ]}
            ]
        }))
        .unwrap();
        let mut base = settings(Format::Mp4);
        base.width = 1280;
        base.height = 720;
        let parts = plan_parts(&p, &base);
        println!("parts: {parts:?}");
        assert!(parts.len() >= 2, "{parts:?}");
        for w in parts.windows(2) {
            assert!((w[0].1 - w[1].0).abs() < 1e-9);
        }
        let hw = crate::ffmpeg::status().hardware_encoders;
        let mut failed = Vec::new();
        for (format, enc) in [
            (Format::Mp4, "libx264"),
            (Format::Mp4, "auto"),
            (Format::Mkv, "libx264"),
            (Format::Webm, "auto"),
            (Format::Mov, "auto"),
            (Format::Avi, "auto"),
            (Format::Gif, "auto"),
        ] {
            let mut st = base.clone();
            st.format = format;
            st.encoder = enc.into();
            if format == Format::Gif {
                st.width = 640;
                st.height = 360;
                st.fps = 15.0;
            }
            let out = dir.join(format!("split-{enc}.{}", format.extension()));
            let started = std::time::Instant::now();
            let r = export_like_app(&p, &st, &HashMap::new(), &out, &hw);
            let took = started.elapsed().as_secs_f64();
            let info = crate::media::probe(out.to_str().unwrap());
            let ok = r.is_ok() && info.as_ref().is_ok_and(|i| (i.duration - 35.0).abs() < 0.25 && (i.has_audio || !format.has_audio()));
            println!("  {:?}/{enc}: {} in {took:.1}s, {:?}", format, if ok { "ok" } else { "FAILED" }, info.as_ref().map(|i| (i.duration, i.has_audio)));
            if !ok {
                failed.push(format!("{format:?}/{enc}: {:?}", r.err()));
            }
        }
        assert!(failed.is_empty(), "{failed:#?}");
    }

    /// A fast edit (half-second clips, hard cuts, a few transitions and effects) is cut
    /// into small pieces, and they look exactly like the edit rendered in one run.
    #[test]
    #[ignore]
    fn e2e_split_fast_cuts() {
        // 14 frames: most cuts fall on times with endless decimals.
        const LEN: f64 = 14.0 / 30.0;
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-fast");
        std::fs::create_dir_all(&dir).unwrap();
        let (photo, clip) = (dir.join("big.jpg"), dir.join("v.mp4"));
        mk(t, &photo, &["-f", "lavfi", "-i", "testsrc2=s=1500x1000", "-frames:v", "1"]);
        mk(t, &clip, &["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=20", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        let clips: Vec<_> = (0..40)
            .map(|i| {
                let mut c = serde_json::json!({ "id": format!("c{i}"), "kind": "media", "mediaId": if i % 2 == 0 { "big" } else { "v" },
                    "start": i as f64 * LEN, "duration": LEN, "inPoint": if i % 2 == 0 { 0.0 } else { i as f64 * 0.3 } });
                match i % 10 {
                    3 => c["transitionIn"] = serde_json::json!({ "type": "fade", "duration": 0.3 }),
                    6 => c["effect"] = serde_json::json!({ "type": "flash", "intensity": 0.8 }),
                    8 => c["effect"] = serde_json::json!({ "type": "zoom-in", "intensity": 0.8 }),
                    _ => {}
                }
                c
            })
            .collect();
        let p: Project = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "Fast", "settings": { "width": 640, "height": 360, "fps": 30, "background": "#000000" },
            "media": [{ "id": "big", "name": "b", "path": photo, "kind": "image", "duration": 0, "width": 1500, "height": 1000, "fps": 0, "hasAudio": false, "hasVideo": true },
                      { "id": "v", "name": "v", "path": clip, "kind": "video", "duration": 20, "width": 640, "height": 360, "fps": 30, "hasAudio": false, "hasVideo": true }],
            "tracks": [{ "id": "v", "kind": "video", "name": "V", "clips": clips }]
        }))
        .unwrap();
        let mut st = settings(Format::Mp4);
        (st.width, st.height) = (640, 360);
        let parts = plan_parts(&p, &st);
        println!("parts: {parts:?}");
        assert!(parts.len() >= 5 && parts.iter().all(|(a, b)| b - a < 7.0), "{parts:?}");
        let (whole, split) = (dir.join("whole.mp4"), dir.join("split.mp4"));
        let b = build_args(&p, &st, &HashMap::new(), &whole.display().to_string(), &[]).unwrap();
        let gf = graph_file(&b);
        assert!(run_timed(&t.ffmpeg, &gf.1, b.duration, b.fps, &whole).status.success());
        export_like_app(&p, &st, &HashMap::new(), &split, &[]).unwrap();
        let o = command(&t.ffmpeg).args(["-hide_banner", "-i"]).arg(&whole).arg("-i").arg(&split).args(["-lavfi", "psnr", "-f", "null", "-"]).output().unwrap();
        let log = String::from_utf8_lossy(&o.stderr).to_string();
        let min: f64 = log.rsplit("min:").next().unwrap().split_whitespace().next().unwrap().replace("inf", "99").parse().unwrap();
        println!("worst frame: {min} dB");
        for f in [&whole, &split] {
            let o = command(&t.ffmpeg).args(["-hide_banner", "-i"]).arg(f).args(["-vf", "blackframe=amount=90:threshold=24", "-f", "null", "-"]).output().unwrap();
            let log = String::from_utf8_lossy(&o.stderr).to_string();
            assert!(!log.contains("pblack:"), "black frame at a cut: {log}");
        }
        assert!(min > 30.0, "{log}");
    }

    /// The app's export pipeline without the UI: returns Err(log) on failure.
    fn export_like_app(p: &Project, st: &ExportSettings, ov: &HashMap<String, PathBuf>, out: &std::path::Path, hw: &[String]) -> Result<(), String> {
        let t = tools().unwrap();
        let _ = std::fs::remove_file(out);
        let out_s = out.display().to_string();
        let mut measured = None;
        if st.loudness.is_some() && st.format.has_audio() {
            let mut ms = st.clone();
            ms.measure_only = true;
            ms.format = Format::Wav;
            ms.subtitles.clear();
            ms.reframe = None;
            let b = build_args(p, &ms, ov, &out_s, hw).map_err(|e| format!("measure build: {e}"))?;
            let o = command(&t.ffmpeg).args(&b.args).output().unwrap();
            let log = String::from_utf8_lossy(&o.stderr).to_string();
            if !o.status.success() {
                return Err(format!("measure pass failed:\n{}", summarize_ffmpeg_error(&log)));
            }
            // Nothing measured (no sound at all): the app exports without the target.
            measured = parse_loudnorm(&log);
        }
        let mut attempts = vec![st.clone()];
        if uses_hardware_encoder(st, hw) {
            let mut cpu = st.clone();
            cpu.encoder = "libx264".into();
            attempts.push(cpu);
        }
        let work = out.with_extension("work");
        std::fs::create_dir_all(&work).unwrap();
        let lead = prepare_cover(&t.ffmpeg, p, st, ov, hw, &work);
        if (p.cover_image.is_some() || p.cover.is_some()) && st.format.has_video() && st.format != Format::Gif && lead.is_none() {
            return Err("cover picture not prepared".into());
        }
        let mut last = String::new();
        let mut ok = false;
        for (i, a) in attempts.iter().enumerate() {
            let mut a = a.clone();
            a.measured = measured.clone();
            a.cover_lead = lead.as_ref().map(|l| l.display().to_string());
            // GIF goes through the app's two passes: lossless render, then palette.
            let gif = a.format == Format::Gif;
            a.gif_stage = gif;
            let mid = out.with_extension("stage.mkv");
            let target = if gif { mid.display().to_string() } else { out_s.clone() };
            let (mut o, b) = render_like_app(p, &a, ov, &target, hw, out)?;
            let png = out.with_extension("palette.png");
            if gif && o.status.success() {
                for pass in gif_from_intermediate(&target, &png.display().to_string(), &out_s, b.duration, b.fps) {
                    o = run_timed(&t.ffmpeg, &pass.args, pass.duration, pass.fps, out);
                    if !o.status.success() {
                        break;
                    }
                }
            }
            let _ = std::fs::remove_file(&mid);
            let _ = std::fs::remove_file(&png);
            if o.status.success() {
                if i > 0 {
                    println!("    (fell back from {} to libx264)", st.encoder);
                }
                ok = true;
                break;
            }
            last = summarize_ffmpeg_error(&String::from_utf8_lossy(&o.stderr));
        }
        if !ok {
            return Err(last);
        }
        if let Some(img) = p.cover_image.as_deref() {
            if matches!(st.format, Format::Mp4 | Format::Mov | Format::Mkv) && !embed_cover_from(&t.ffmpeg, &out_s, st.format, CoverFrom::Image(img), &work) {
                return Err("cover image not embedded".into());
            }
        } else if let Some(c) = p.cover {
            let at = c - st.range_start.unwrap_or(0.0);
            if at >= 0.0 && matches!(st.format, Format::Mp4 | Format::Mov | Format::Mkv) && !embed_cover(&t.ffmpeg, &out_s, st.format, at, &work) {
                return Err("cover frame not embedded".into());
            }
        }
        let _ = std::fs::remove_dir_all(&work);
        // The file must open and hold what the format promises.
        let probe = command(&t.ffprobe)
            .args(["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json"])
            .arg(out)
            .output()
            .unwrap();
        let j: serde_json::Value = serde_json::from_slice(&probe.stdout).map_err(|e| format!("probe: {e} {}", String::from_utf8_lossy(&probe.stderr)))?;
        let streams = j["streams"].as_array().cloned().unwrap_or_default();
        let has = |k: &str| streams.iter().any(|s| s["codec_type"] == k);
        if st.format.has_video() && !has("video") {
            return Err("no video stream".into());
        }
        if st.format.has_audio() && !has("audio") {
            return Err("no audio stream".into());
        }
        if !st.subtitles.is_empty() && st.format.subtitle_codec().is_some() && !has("subtitle") {
            return Err("no subtitle stream".into());
        }
        let want = st.range_end.unwrap_or_else(|| p.duration()) - st.range_start.unwrap_or(0.0);
        let d: f64 = j["format"]["duration"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0.0);
        if (d - want).abs() > 0.25 {
            return Err(format!("duration {d:.3}, expected {want:.3}"));
        }
        // Every stream must start at 0 and last the whole export.
        for kind in ["v", "a"] {
            if (kind == "v" && !st.format.has_video()) || (kind == "a" && !st.format.has_audio()) {
                continue;
            }
            let pk = command(&t.ffprobe)
                .args(["-v", "error", "-select_streams", &format!("{kind}:0"), "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0"])
                .arg(out)
                .output()
                .unwrap();
            let times: Vec<(f64, f64)> = String::from_utf8_lossy(&pk.stdout)
                .lines()
                .filter_map(|l| {
                    let mut it = l.split(',');
                    Some((it.next()?.trim().parse().ok()?, it.next().and_then(|d| d.trim().parse().ok()).unwrap_or(0.0)))
                })
                .collect();
            let first = times.iter().map(|x| x.0).fold(f64::INFINITY, f64::min);
            let last = times.iter().map(|x| x.0 + x.1).fold(f64::NEG_INFINITY, f64::max);
            if times.is_empty() || first.abs() > 0.1 || (last - want).abs() > 0.3 {
                return Err(format!("{kind} stream spans {first:.3}..{last:.3} ({} packets), expected 0..{want:.3}", times.len()));
            }
        }
        if st.format.has_video() {
            let v = streams.iter().find(|s| s["codec_type"] == "video").unwrap();
            let (w, h) = (v["width"].as_u64().unwrap_or(0) as u32, v["height"].as_u64().unwrap_or(0) as u32);
            if (w, h) != (even(st.width as f64), even(st.height as f64)) {
                return Err(format!("size {w}x{h}, expected {}x{}", st.width, st.height));
            }
        }
        // Decode it all: a file that probes but does not play is a failure too.
        let o = command(&t.ffmpeg).args(["-v", "error", "-i"]).arg(out).args(["-f", "null", "-"]).output().unwrap();
        let err = String::from_utf8_lossy(&o.stderr);
        if !o.status.success() || err.lines().any(|l| l.to_ascii_lowercase().contains("error")) {
            return Err(format!("does not decode: {}", err.lines().take(4).collect::<Vec<_>>().join(" | ")));
        }
        Ok(())
    }

    /// Runs FFmpeg like `run_ffmpeg_raw`, streaming `-progress`, and notes how
    /// long the progress bar would have sat at 0 %.
    fn run_timed(ffmpeg: &std::path::Path, args: &[String], total: f64, fps: f64, out: &std::path::Path) -> std::process::Output {
        let started = std::time::Instant::now();
        let mut child = command(ffmpeg).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let stderr = child.stderr.take().unwrap();
        let eh = std::thread::spawn(move || {
            let mut s = Vec::new();
            let mut e = stderr;
            let _ = e.read_to_end(&mut s);
            s
        });
        let mut first: Option<f64> = None;
        let mut reports = 0;
        let mut p = ProgressParse::new(total, fps);
        let stdout = child.stdout.take().unwrap();
        let child = Arc::new(Mutex::new(child));
        // A hung export must not hang the test run.
        let watchdog = {
            let child = child.clone();
            std::thread::spawn(move || {
                for _ in 0..300 {
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    match child.lock().unwrap().try_wait() {
                        Ok(Some(_)) | Err(_) => return,
                        Ok(None) => {}
                    }
                }
                println!("    HUNG: killed after 300 s");
                let _ = child.lock().unwrap().kill();
            })
        };
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            match p.line(&line) {
                Some(Tick::Progress(done)) => {
                    reports += 1;
                    if first.is_none() && done >= total * 0.01 {
                        first = Some(started.elapsed().as_secs_f64());
                    }
                }
                Some(Tick::Overran) => {
                    println!("    OVERRAN {}: killed", out.display());
                    let _ = child.lock().unwrap().kill();
                }
                None => {}
            }
        }
        let status = child.lock().unwrap().wait().unwrap();
        let _ = watchdog.join();
        let all = started.elapsed().as_secs_f64();
        let stuck = first.unwrap_or(all);
        if all > 2.0 && stuck > all * 0.5 {
            println!("    SLOW-START {}: 1% reached after {stuck:.1}s of {all:.1}s ({reports} reports)", out.display());
        }
        std::process::Output { status, stdout: Vec::new(), stderr: eh.join().unwrap() }
    }

    /// Writes the graph to a file when the command line would be too long (as `run_ffmpeg_raw` does).
    fn graph_file(b: &BuiltCommand) -> (Option<PathBuf>, Vec<String>) {
        let len: usize = b.args.iter().map(|a| a.len() + 3).sum();
        if len < 30000 {
            return (None, b.args.clone());
        }
        let i = b.args.iter().position(|a| a == "-filter_complex").unwrap();
        let f = std::env::temp_dir().join(format!("kurgu-matrix-graph-{}.txt", std::process::id()));
        std::fs::write(&f, &b.args[i + 1]).unwrap();
        let mut args = b.args.clone();
        args[i] = "-/filter_complex".into();
        args[i + 1] = f.display().to_string();
        (Some(f), args)
    }

    #[test]
    #[ignore]
    fn e2e_format_matrix() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-matrix");
        let media = dir.join("media");
        std::fs::create_dir_all(&media).unwrap();
        let m = |name: &str| media.join(name);
        // Sources of many kinds.
        mk(t, &m("v.mp4"), &["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=5", "-f", "lavfi", "-i", "sine=f=440:d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"]);
        mk(t, &m("silent.mp4"), &["-f", "lavfi", "-i", "testsrc=s=640x360:r=25:d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        // 10-bit HEVC (phone footage). The macOS / Linux FFmpeg has no x265: Apple's
        // encoder there, else 10-bit H.264 so the source still is 10-bit.
        if !m("hevc10.mkv").exists() {
            let src = ["-f", "lavfi", "-i", "testsrc2=s=854x480:r=60:d=5", "-f", "lavfi", "-i", "sine=f=300:d=5:sample_rate=44100"];
            let tail = ["-c:a", "libopus", "-ac", "1", "-shortest"];
            let ok = [&["-c:v", "libx265", "-pix_fmt", "yuv420p10le"][..], &["-c:v", "hevc_videotoolbox", "-pix_fmt", "p010le", "-tag:v", "hvc1"][..], &["-c:v", "libx264", "-pix_fmt", "yuv420p10le"][..]]
                .iter()
                .any(|enc| {
                    let o = command(&t.ffmpeg).args(["-y", "-loglevel", "error"]).args(src).args(*enc).args(tail).arg(m("hevc10.mkv")).output().unwrap();
                    o.status.success()
                });
            assert!(ok, "could not make a 10-bit source");
        }
        mk(t, &m("odd.mov"), &["-f", "lavfi", "-i", "testsrc2=s=853x479:r=24000/1001:d=5", "-f", "lavfi", "-i", "sine=f=600:d=5:sample_rate=96000", "-c:v", "prores_ks", "-pix_fmt", "yuv444p10le", "-c:a", "pcm_s24le", "-ac", "6", "-shortest"]);
        mk(t, &m("land.mp4"), &["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        // Phone footage: landscape pixels plus a rotation flag.
        mk(t, &m("portrait.mp4"), &["-display_rotation", "90", "-i", m("land.mp4").to_str().unwrap(), "-c", "copy"]);
        mk(t, &m("old.avi"), &["-f", "lavfi", "-i", "testsrc=s=320x240:r=15:d=5", "-f", "lavfi", "-i", "sine=f=500:d=5:sample_rate=22050", "-c:v", "mpeg4", "-c:a", "libmp3lame", "-shortest"]);
        mk(t, &m("anim.gif"), &["-f", "lavfi", "-i", "testsrc=s=200x150:r=10:d=2"]);
        mk(t, &m("sticker.webm"), &["-f", "lavfi", "-i", "color=c=red@0.5:s=256x256:r=30:d=2,format=yuva420p", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0"]);
        mk(t, &m("music.mp3"), &["-f", "lavfi", "-i", "sine=f=220:d=8:sample_rate=44100", "-ac", "1", "-c:a", "libmp3lame"]);
        mk(t, &m("voice.flac"), &["-f", "lavfi", "-i", "sine=f=330:d=8:sample_rate=96000", "-ac", "6", "-c:a", "flac"]);
        mk(t, &m("x.ogg"), &["-f", "lavfi", "-i", "sine=f=350:d=8", "-c:a", "libvorbis"]);
        mk(t, &m("x.m4a"), &["-f", "lavfi", "-i", "sine=f=360:d=8", "-c:a", "aac"]);
        mk(t, &m("x.wav"), &["-f", "lavfi", "-i", "sine=f=370:d=8:sample_rate=8000", "-c:a", "pcm_u8"]);
        mk(t, &m("photo.png"), &["-f", "lavfi", "-i", "color=c=blue@0.6:s=801x601,format=rgba", "-frames:v", "1"]);
        mk(t, &m("photo.jpg"), &["-f", "lavfi", "-i", "testsrc2=s=1999x1333", "-frames:v", "1"]);
        mk(t, &m("photo.webp"), &["-f", "lavfi", "-i", "testsrc2=s=500x500", "-frames:v", "1", "-c:v", "libwebp"]);
        mk(t, &m("photo.bmp"), &["-f", "lavfi", "-i", "testsrc2=s=333x222", "-frames:v", "1"]);
        mk(t, &m("photo.tiff"), &["-f", "lavfi", "-i", "testsrc2=s=300x200", "-frames:v", "1"]);
        mk(t, &m("tiny.png"), &["-f", "lavfi", "-i", "color=c=yellow:s=1x1", "-frames:v", "1"]);
        let odd_name = m("Çılgın %50 indirim ğüşiö.png");
        if !odd_name.exists() {
            std::fs::copy(m("photo.png"), &odd_name).unwrap();
        }
        let odd_video = m("Yaz tatili %d 100%.mp4");
        if !odd_video.exists() {
            std::fs::copy(m("v.mp4"), &odd_video).unwrap();
        }
        mk(t, &m("text.png"), &["-f", "lavfi", "-i", "color=c=white@0.0:s=1280x720,format=rgba,drawbox=x=100:y=100:w=300:h=80:color=green@0.8:t=fill", "-frames:v", "1"]);
        let seq = dir.join("seq");
        std::fs::create_dir_all(&seq).unwrap();
        if !seq.join("00000.png").exists() {
            mk(t, &seq.join("%05d.png"), &["-f", "lavfi", "-i", "color=c=white@0.0:s=1280x720:r=30:d=2.2,format=rgba,drawbox=x='t*100':y=300:w=200:h=60:color=red@0.9:t=fill", "-start_number", "0"]);
        }
        let srt = dir.join("subs.srt");
        std::fs::write(&srt, "1\n00:00:00,500 --> 00:00:02,000\nMerhaba dünya\n\n2\n00:00:02,500 --> 00:00:03,500\nİkinci satır\n").unwrap();
        // As `toSrt` writes it for an export of 0.7 – 4.3 s.
        let srt_r = dir.join("subs-range.srt");
        std::fs::write(&srt_r, "1\n00:00:00,000 --> 00:00:01,300\nMerhaba dünya\n\n2\n00:00:01,800 --> 00:00:02,800\nİkinci satır\n").unwrap();
        let cover = m("photo.jpg");

        let probe = |name: &std::path::Path, id: &str| {
            let i = crate::media::probe(name.to_str().unwrap()).unwrap();
            serde_json::json!({ "id": id, "name": i.name, "path": i.path, "kind": i.kind, "duration": i.duration,
                "width": i.width, "height": i.height, "fps": i.fps, "hasAudio": i.has_audio, "hasVideo": i.has_video })
        };
        let full = |w: u32, h: u32| -> Project {
            serde_json::from_value(serde_json::json!({
                "id": "p", "name": "Matrix",
                "settings": { "width": w, "height": h, "fps": 30, "background": "#202020" },
                "media": [
                    probe(&m("v.mp4"), "v"), probe(&m("hevc10.mkv"), "hevc"), probe(&m("odd.mov"), "odd"),
                    probe(&m("portrait.mp4"), "por"), probe(&m("old.avi"), "avi"), probe(&m("anim.gif"), "gif"),
                    probe(&m("sticker.webm"), "stk"), probe(&m("music.mp3"), "mus"), probe(&m("voice.flac"), "voi"),
                    probe(&m("photo.png"), "png"), probe(&m("photo.jpg"), "jpg"), probe(&m("photo.webp"), "webp"),
                    probe(&m("photo.bmp"), "bmp"), probe(&m("photo.tiff"), "tif"), probe(&m("tiny.png"), "tiny"),
                    probe(&odd_name, "oddn"), probe(&odd_video, "oddv"), probe(&m("silent.mp4"), "sil"),
                    probe(&m("x.ogg"), "ogg"), probe(&m("x.m4a"), "m4a"), probe(&m("x.wav"), "wav")
                ],
                "tracks": [
                    { "id": "tx", "kind": "text", "name": "T", "clips": [
                        { "id": "t1", "kind": "text", "start": 0.2, "duration": 1.5, "text": { "content": "A" } },
                        { "id": "t2", "kind": "text", "start": 2.0, "duration": 2.0, "text": { "content": "B" } }
                    ]},
                    { "id": "st", "kind": "video", "name": "S", "clips": [
                        { "id": "s1", "kind": "media", "mediaId": "stk", "start": 0, "duration": 5, "loop": true, "transform": { "scale": 0.3 } }
                    ]},
                    { "id": "ph", "kind": "video", "name": "P", "clips": [
                        { "id": "p1", "kind": "media", "mediaId": "webp", "start": 0, "duration": 0.8, "transform": { "scale": 0.3, "x": -300 } },
                        { "id": "p2", "kind": "media", "mediaId": "bmp", "start": 0.8, "duration": 0.8, "transform": { "scale": 0.3 } },
                        { "id": "p3", "kind": "media", "mediaId": "tif", "start": 1.6, "duration": 0.8 },
                        { "id": "p4", "kind": "media", "mediaId": "tiny", "start": 2.4, "duration": 0.8, "transform": { "scale": 0.2 } },
                        { "id": "p5", "kind": "media", "mediaId": "oddn", "start": 3.2, "duration": 0.8, "transform": { "scale": 0.5 } },
                        { "id": "p6", "kind": "media", "mediaId": "gif", "start": 4.0, "duration": 1.0, "loop": true }
                    ]},
                    { "id": "vv", "kind": "video", "name": "V", "clips": [
                        { "id": "v1", "kind": "media", "mediaId": "v", "start": 0, "duration": 1.0, "inPoint": 0.5, "fadeIn": 0.3 },
                        { "id": "v2", "kind": "media", "mediaId": "hevc", "start": 1.0, "duration": 1.0, "transitionIn": { "type": "fade", "duration": 0.4 } },
                        { "id": "v3", "kind": "media", "mediaId": "odd", "start": 2.0, "duration": 1.0, "speed": 1.5, "bgFill": "blur", "transitionIn": { "type": "wipe-left", "duration": 0.4 } },
                        { "id": "v4", "kind": "media", "mediaId": "por", "start": 3.0, "duration": 0.7, "fit": "cover" },
                        { "id": "v5", "kind": "media", "mediaId": "avi", "start": 3.7, "duration": 0.5, "speed": 0.5 },
                        { "id": "v6", "kind": "media", "mediaId": "oddv", "start": 4.2, "duration": 0.4 },
                        { "id": "v7", "kind": "media", "mediaId": "jpg", "start": 4.6, "duration": 0.4, "bgFill": "color", "bgColor": "#ff0000" }
                    ]},
                    { "id": "bg", "kind": "video", "name": "B", "clips": [
                        { "id": "b1", "kind": "media", "mediaId": "png", "start": 0, "duration": 5 },
                        { "id": "b2", "kind": "media", "mediaId": "sil", "start": 0, "duration": 0.01 }
                    ]},
                    { "id": "a1", "kind": "audio", "name": "M", "clips": [
                        { "id": "am", "kind": "media", "mediaId": "mus", "start": 0, "duration": 2.5, "volume": 0.6, "fadeOut": 0.5 },
                        { "id": "ao", "kind": "media", "mediaId": "ogg", "start": 2.5, "duration": 1.0 },
                        { "id": "a4", "kind": "media", "mediaId": "m4a", "start": 3.5, "duration": 0.7 },
                        { "id": "aw", "kind": "media", "mediaId": "wav", "start": 4.2, "duration": 0.8 }
                    ]},
                    { "id": "a2", "kind": "audio", "name": "V", "clips": [
                        { "id": "av", "kind": "media", "mediaId": "voi", "start": 0.5, "duration": 4.0, "denoise": true }
                    ]}
                ]
            }))
            .unwrap()
        };
        let mut ov = HashMap::new();
        ov.insert("t1".to_string(), m("text.png"));
        ov.insert("t2".to_string(), seq.join("%05d.png"));

        let hw = crate::ffmpeg::status().hardware_encoders;
        println!("hardware encoders: {hw:?}");
        let formats = [Format::Mp4, Format::Mkv, Format::Webm, Format::Mov, Format::Avi, Format::Gif, Format::Mp3, Format::Wav, Format::Flac, Format::Ogg];
        let mut failures: Vec<String> = Vec::new();
        let mut run = |label: String, p: &Project, st: &ExportSettings, ov: &HashMap<String, PathBuf>| {
            let out = dir.join(format!("{label}.{}", st.format.extension()));
            let t0 = std::time::Instant::now();
            match export_like_app(p, st, ov, &out, &hw) {
                Ok(()) => println!("ok   {label} ({:.1}s)", t0.elapsed().as_secs_f64()),
                Err(e) => {
                    println!("FAIL {label}: {e}");
                    failures.push(format!("{label}: {e}"));
                }
            }
        };
        let base = |f: Format, w: u32, h: u32| {
            let mut st = settings(f);
            st.width = w;
            st.height = h;
            st.encoder = "auto".into();
            st
        };
        let p = full(1280, 720);
        if std::env::var("KURGU_MATRIX_BISECT").is_ok() {
            // Each sound source alone, then each audio-carrying clip of the project alone.
            for id in ["v", "hevc", "odd", "avi", "mus", "voi", "ogg", "m4a", "wav", "oddv"] {
                let mut q = p.clone();
                q.tracks.retain(|t| t.id == "a1");
                q.tracks[0].clips = vec![q.tracks[0].clips[0].clone()];
                let c = &mut q.tracks[0].clips[0];
                c.media_id = Some(id.into());
                c.start = 0.5;
                c.duration = 2.0;
                c.fade_out = 0.0;
                run(format!("bisect-src-{id}"), &q, &base(Format::Mp4, 640, 360), &ov);
            }
            for tid in ["vv", "bg", "a1", "a2", "st", "ph"] {
                let mut q = p.clone();
                q.tracks.retain(|t| t.id == tid);
                run(format!("bisect-track-{tid}"), &q, &base(Format::Mp4, 640, 360), &ov);
            }
            println!("{failures:#?}");
            return;
        }
        // 1) Every format, every quality, the full project.
        for f in formats {
            for q in [Quality::High, Quality::Medium, Quality::Low] {
                let mut st = base(f, 1280, 720);
                st.quality = q;
                run(format!("full-{:?}-{:?}", f, q).to_lowercase(), &p, &st, &ov);
            }
        }
        // 2) Every format with everything switched on: soft subtitles, cover frame,
        //    loudness, a range, another frame rate.
        for f in formats {
            let mut st = base(f, 1280, 720);
            st.subtitles = vec![SubtitleFile { path: srt_r.display().to_string(), lang: "tr".into() }];
            st.loudness = Some(-14.0);
            st.range_start = Some(0.7);
            st.range_end = Some(4.3);
            st.fps = 23.976;
            let mut p2 = p.clone();
            p2.cover = Some(2.0);
            run(format!("all-{:?}", f).to_lowercase(), &p2, &st, &ov);
            let mut p3 = p.clone();
            p3.cover_image = Some(cover.display().to_string());
            st.subtitles = vec![SubtitleFile { path: srt.display().to_string(), lang: "tr".into() }];
            st.fps = 60.0;
            st.range_start = None;
            st.range_end = None;
            run(format!("coverimg-{:?}", f).to_lowercase(), &p3, &st, &ov);
        }
        // 3) Other shapes: vertical / square / 4:5 reframed, scaled down, 4K, an odd project size.
        for f in [Format::Mp4, Format::Mkv, Format::Webm, Format::Mov, Format::Avi, Format::Gif] {
            for (w, h, fill) in [(1080, 1920, true), (1080, 1080, true), (1080, 1350, false), (854, 480, false), (3840, 2160, false)] {
                let mut st = base(f, w, h);
                st.quality = Quality::Low;
                if fill {
                    st.reframe = Some(Reframe { x: 0.3, y: 0.5 });
                }
                run(format!("shape-{:?}-{w}x{h}", f).to_lowercase(), &p, &st, &ov);
            }
            let po = full(1001, 777);
            let mut ovo = HashMap::new();
            ovo.insert("t1".to_string(), m("text.png"));
            run(format!("oddproj-{:?}", f).to_lowercase(), &po, &base(f, 1001, 777), &ovo);
        }
        // 4) Every encoder choice for MP4 / MKV.
        for f in [Format::Mp4, Format::Mkv] {
            for enc in ["libx264".to_string()].into_iter().chain(hw.iter().cloned()) {
                let mut st = base(f, 1280, 720);
                st.encoder = enc.clone();
                run(format!("enc-{:?}-{enc}", f).to_lowercase(), &p, &st, &ov);
                let mut st4 = base(f, 3840, 2160);
                st4.encoder = enc.clone();
                st4.fps = 60.0;
                run(format!("enc4k-{:?}-{enc}", f).to_lowercase(), &p, &st4, &ov);
            }
        }
        // 5) Degenerate projects: sound only, picture only, text only, one photo.
        let only = |keep: &[&str]| {
            let mut q = p.clone();
            q.tracks.retain(|t| keep.contains(&t.id.as_str()));
            q
        };
        for f in formats {
            run(format!("soundonly-{:?}", f).to_lowercase(), &only(&["a1", "a2"]), &base(f, 1280, 720), &ov);
            run(format!("silentpic-{:?}", f).to_lowercase(), &only(&["ph", "st"]), &base(f, 1280, 720), &ov);
            run(format!("textonly-{:?}", f).to_lowercase(), &only(&["tx"]), &base(f, 1280, 720), &ov);
            let mut lo = base(f, 1280, 720);
            lo.loudness = Some(-23.0);
            run(format!("silentloud-{:?}", f).to_lowercase(), &only(&["ph"]), &lo, &ov);
        }
        println!("\n{} failure(s)", failures.len());
        for f in &failures {
            println!("  {f}");
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }
}

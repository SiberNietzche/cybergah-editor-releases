//! Media analysis: probing, filmstrip thumbnails and audio waveforms.

use crate::error::{AppError, AppResult};
use crate::ffmpeg::{command, tools};
use crate::project::MediaKind;
use serde::Serialize;
use serde_json::Value;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;

const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub name: String,
    pub kind: MediaKind,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_audio: bool,
    pub has_video: bool,
    pub size: u64,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
}

fn parse_rate(r: &str) -> f64 {
    match r.split_once('/') {
        Some((n, d)) => {
            let (n, d) = (n.parse::<f64>().unwrap_or(0.0), d.parse::<f64>().unwrap_or(1.0));
            if d == 0.0 { 0.0 } else { n / d }
        }
        None => r.parse().unwrap_or(0.0),
    }
}

fn stream_rotation(s: &Value) -> i64 {
    if let Some(r) = s.pointer("/tags/rotate").and_then(Value::as_str) {
        return r.parse().unwrap_or(0);
    }
    s.get("side_data_list")
        .and_then(Value::as_array)
        .and_then(|l| l.iter().find_map(|d| d.get("rotation").and_then(Value::as_f64)))
        .map(|r| r as i64)
        .unwrap_or(0)
}

pub fn probe(path: &str) -> AppResult<MediaInfo> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let p = Path::new(path);
    let meta = std::fs::metadata(p)?;
    let out = command(&t.ffprobe)
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(p)
        .output()?;
    if !out.status.success() {
        return Err(AppError::Media(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    let v: Value = serde_json::from_slice(&out.stdout)?;
    let streams = v.get("streams").and_then(Value::as_array).cloned().unwrap_or_default();

    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let is_image_ext = IMAGE_EXT.contains(&ext.as_str());

    let video = streams.iter().find(|s| {
        s.get("codec_type").and_then(Value::as_str) == Some("video")
            && s.pointer("/disposition/attached_pic").and_then(Value::as_i64) != Some(1)
    });
    let audio = streams.iter().find(|s| s.get("codec_type").and_then(Value::as_str) == Some("audio"));

    let mut duration = v
        .pointer("/format/duration")
        .and_then(Value::as_str)
        .and_then(|d| d.parse::<f64>().ok())
        .unwrap_or(0.0);

    let (mut width, mut height, mut fps) = (0u32, 0u32, 0.0);
    if let Some(s) = video {
        width = s.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
        height = s.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
        // Phone footage stores portrait video as landscape + a rotation flag.
        if stream_rotation(s).rem_euclid(180) == 90 {
            std::mem::swap(&mut width, &mut height);
        }
        fps = s
            .get("avg_frame_rate")
            .and_then(Value::as_str)
            .map(parse_rate)
            .filter(|f| *f > 0.0)
            .or_else(|| s.get("r_frame_rate").and_then(Value::as_str).map(parse_rate))
            .unwrap_or(0.0);
    }

    let kind = if is_image_ext || (video.is_some() && duration <= 0.0 && audio.is_none()) {
        MediaKind::Image
    } else if video.is_some() {
        MediaKind::Video
    } else if audio.is_some() {
        MediaKind::Audio
    } else {
        return Err(AppError::Media(format!("no audio or video streams in {path}")));
    };
    if kind == MediaKind::Image {
        duration = 0.0;
    }

    Ok(MediaInfo {
        path: path.to_string(),
        name: p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        kind,
        duration,
        width,
        height,
        fps,
        has_audio: audio.is_some() && kind != MediaKind::Image,
        has_video: video.is_some(),
        size: meta.len(),
        video_codec: video.and_then(|s| s.get("codec_name")).and_then(Value::as_str).map(String::from),
        audio_codec: audio.and_then(|s| s.get("codec_name")).and_then(Value::as_str).map(String::from),
    })
}

/// True for VP9 WebM with an alpha channel (animated stickers). FFmpeg's built-in
/// vp9 decoder drops the alpha plane, so these must be decoded with libvpx-vp9.
pub fn has_vp9_alpha(path: &str) -> bool {
    if !crate::uri::is_local_path(path) {
        return false;
    }
    if !path.to_ascii_lowercase().ends_with(".webm") {
        return false;
    }
    let Ok(t) = tools() else { return false };
    let Ok(out) = command(&t.ffprobe)
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name:stream_tags=alpha_mode", "-of", "default=nw=1"])
        .arg(path)
        .output()
    else {
        return false;
    };
    let s = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
    s.contains("codec_name=vp9") && s.contains("alpha_mode=1")
}

/// How a video's pixels are coded, as FFmpeg (and so the export) reads them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoColor {
    /// Full (0-255, "pc" / yuvj) rather than TV (16-235) range.
    pub full_range: bool,
    /// YUV matrix: "bt709", "bt601" (also bt470bg / smpte170m / unknown) or "other" (bt2020...).
    pub matrix: String,
}

/// Colour coding of a video's first stream. The preview compares it with what
/// the browser decoder assumes (WebView2 ignores both flags) and corrects frames.
pub fn video_color(path: &str) -> AppResult<VideoColor> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let out = command(&t.ffprobe)
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt,color_range,color_space", "-of", "default=nw=1"])
        .arg(path)
        .stdin(Stdio::null())
        .output()?;
    let s = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
    let get = |k: &str| s.lines().find_map(|l| l.strip_prefix(&format!("{k}="))).unwrap_or("").trim().to_string();
    let full_range = get("color_range") == "pc" || get("pix_fmt").starts_with("yuvj");
    let matrix = match get("color_space").as_str() {
        "bt709" => "bt709",
        "" | "unknown" | "bt470bg" | "smpte170m" | "fcc" => "bt601",
        _ => "other",
    };
    Ok(VideoColor { full_range, matrix: matrix.into() })
}

pub(crate) fn cache_key(path: &Path, extra: &str) -> String {
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    extra.hash(&mut h);
    if let Ok(m) = std::fs::metadata(path) {
        m.len().hash(&mut h);
        if let Ok(t) = m.modified() {
            t.hash(&mut h);
        }
    }
    format!("{:016x}", h.finish())
}

/// Extracts `count` evenly spaced JPEG frames for the timeline filmstrip and
/// returns their file paths. Results are cached on disk by file identity.
pub fn thumbnails(cache_dir: &Path, path: &str, duration: f64, count: usize, height: u32) -> AppResult<Vec<String>> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let src = Path::new(path);
    let count = count.clamp(1, 60);
    let key = cache_key(src, &format!("thumb-{count}-{height}"));
    let dir = cache_dir.join("thumbs").join(&key);
    std::fs::create_dir_all(&dir)?;

    let targets: Vec<(f64, PathBuf)> = (0..count)
        .map(|i| {
            let ts = if duration > 0.0 { duration * (i as f64 + 0.5) / count as f64 } else { 0.0 };
            (ts, dir.join(format!("{i:03}.jpg")))
        })
        .collect();

    // Input seeking (-ss before -i) makes each grab cheap; run a few in parallel.
    std::thread::scope(|scope| {
        for chunk in targets.chunks(count.div_ceil(4)) {
            scope.spawn(move || {
                for (ts, out) in chunk {
                    if out.exists() {
                        continue;
                    }
                    let _ = command(&t.ffmpeg)
                        .args(["-hide_banner", "-loglevel", "error", "-y", "-ss", &format!("{ts:.3}"), "-i"])
                        .arg(src)
                        .args(["-frames:v", "1", "-vf", &format!("scale=-2:{height}:flags=lanczos"), "-q:v", "3"])
                        .arg(out)
                        .stdin(Stdio::null())
                        .status();
                }
            });
        }
    });

    Ok(targets
        .into_iter()
        .filter(|(_, p)| p.exists())
        .map(|(_, p)| p.display().to_string())
        .collect())
}

/// Saves the frame at `time` (source seconds) as a full-size PNG for a freeze
/// frame and returns its path. Kept in the app data folder: the project uses it.
pub fn grab_frame(out_dir: &Path, path: &str, time: f64) -> AppResult<String> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let src = Path::new(path);
    std::fs::create_dir_all(out_dir)?;
    let key = cache_key(src, &format!("freeze-{:.3}", time));
    let out = out_dir.join(format!("freeze-{key}.png"));
    if !out.exists() {
        // Accurate seek; step back a little if the time is past the last frame.
        for at in [time, time - 0.05, time - 0.5] {
            let _ = command(&t.ffmpeg)
                .args(["-hide_banner", "-loglevel", "error", "-y", "-ss", &format!("{:.3}", at.max(0.0)), "-i"])
                .arg(src)
                .args(["-frames:v", "1", "-an"])
                .arg(&out)
                .stdin(Stdio::null())
                .status();
            if std::fs::metadata(&out).is_ok_and(|m| m.len() > 0) {
                break;
            }
        }
    }
    if !std::fs::metadata(&out).is_ok_and(|m| m.len() > 0) {
        return Err(AppError::Media("could not read that frame".into()));
    }
    Ok(out.display().to_string())
}

/// Returns normalized (0..1) peak values, `peaks_per_second` per second of audio.
pub fn waveform(path: &str, peaks_per_second: u32) -> AppResult<Vec<f32>> {
    crate::uri::check_local(path)?;
    const RATE: u32 = 8000;
    let t = tools()?;
    let pps = peaks_per_second.clamp(10, 200);
    let bucket = (RATE / pps) as usize;
    let mut child = command(&t.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-i"])
        .arg(path)
        .args(["-vn", "-ac", "1", "-ar", &RATE.to_string(), "-f", "s16le", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdout = child.stdout.take().ok_or_else(|| AppError::Other("no stdout".into()))?;
    let mut peaks = Vec::new();
    let mut buf = vec![0u8; bucket * 2 * 64];
    let (mut cur, mut n) = (0i32, 0usize);
    let mut carry: Option<u8> = None;
    loop {
        let read = stdout.read(&mut buf)?;
        if read == 0 {
            break;
        }
        let mut bytes = &buf[..read];
        let mut first = None;
        if let Some(lo) = carry.take() {
            first = Some(i16::from_le_bytes([lo, bytes[0]]));
            bytes = &bytes[1..];
        }
        let pairs = bytes.chunks_exact(2);
        if let [b] = pairs.remainder() {
            carry = Some(*b);
        }
        for s in first.into_iter().chain(pairs.map(|c| i16::from_le_bytes([c[0], c[1]]))) {
            cur = cur.max((s as i32).abs());
            n += 1;
            if n == bucket {
                peaks.push(cur as f32 / 32768.0);
                cur = 0;
                n = 0;
            }
        }
    }
    if n > 0 {
        peaks.push(cur as f32 / 32768.0);
    }
    let _ = child.wait();
    // Normalize so quiet recordings still draw a readable waveform.
    let max = peaks.iter().cloned().fold(0.0f32, f32::max);
    if max > 0.0 {
        for p in &mut peaks {
            *p /= max;
        }
    }
    Ok(peaks)
}

#[cfg(test)]
mod tests {
    use super::parse_rate;

    #[test]
    fn parses_frame_rates() {
        assert!((parse_rate("30000/1001") - 29.97).abs() < 0.01);
        assert_eq!(parse_rate("25/1"), 25.0);
        assert_eq!(parse_rate("0/0"), 0.0);
        assert_eq!(parse_rate("24"), 24.0);
    }
}

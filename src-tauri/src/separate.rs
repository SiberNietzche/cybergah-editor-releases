//! Splitting a song into vocals and background music.
//!
//! * "ai": MDX-Net (see `mdx.rs`) on the graphics card through DirectML, or on the
//!   processor. The model is downloaded on first use (`models.rs`).
//! * "basic": FFmpeg only. Music = side channel (L−R, removes centred vocals) plus
//!   the low end of the mid channel; vocals = band-limited mid channel. Works only
//!   on stereo sources and is much rougher, but needs no model.
//!
//! Audio streams through FFmpeg (decode → model → two FLAC encoders), so long
//! videos do not fill the memory. Results are cached by path, size and date.

use crate::error::{AppError, AppResult};
use crate::ffmpeg::{command, tools};
use crate::mdx::{Device, Separator};
use crate::models;
use crate::subtitles::model_roots;
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

static CANCEL: AtomicBool = AtomicBool::new(false);
const RATE: u32 = 44100;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SeparateEnv {
    /// The separation model, when it is already on this computer.
    pub model: Option<String>,
    /// Download size of the model (MB) when it is missing.
    pub download_mb: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparateResult {
    pub vocals: String,
    pub music: String,
    /// "ai" or "basic".
    pub engine: String,
    /// "gpu" or "cpu" (ai only; None when the result came from the cache).
    pub device: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    job: String,
    progress: f64,
}

pub fn model_path(models_dir: Option<&str>) -> Option<PathBuf> {
    models::find(&models::SEPARATOR, &model_roots(models_dir))
}

pub fn status(models_dir: Option<&str>) -> SeparateEnv {
    SeparateEnv { model: model_path(models_dir).map(|p| p.display().to_string()), download_mb: models::SEPARATOR.size_mb }
}

pub fn cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

fn cancelled() -> AppError {
    AppError::Other("cancelled".into())
}

fn cache_key(path: &str, engine: &str) -> String {
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    engine.hash(&mut h);
    if let Ok(m) = std::fs::metadata(path) {
        m.len().hash(&mut h);
        if let Ok(t) = m.modified() {
            t.hash(&mut h);
        }
    }
    format!("{:016x}", h.finish())
}

fn stem(path: &str) -> String {
    let s = Path::new(path).file_stem().and_then(|s| s.to_str()).unwrap_or("audio");
    s.chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(40).collect()
}

fn audio_channels(path: &str) -> u32 {
    let Ok(t) = tools() else { return 0 };
    command(&t.ffprobe)
        .args(["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0"])
        .arg(path)
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse().ok())
        .unwrap_or(0)
}

/// FFmpeg filter graph of the "basic" engine (input `[0:a]`, outputs `[music]`, `[vocals]`).
pub fn basic_graph() -> &'static str {
    "[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=3[a][b][c];\
     [a]pan=stereo|c0=c0-c1|c1=c1-c0[side];\
     [b]pan=mono|c0=0.5*c0+0.5*c1,lowpass=f=140,pan=stereo|c0=c0|c1=c0[low];\
     [side][low]amix=inputs=2:normalize=0[music];\
     [c]pan=mono|c0=0.5*c0+0.5*c1,highpass=f=140,lowpass=f=9000,pan=stereo|c0=c0|c1=c0[vocals]"
}

fn basic(t: &crate::ffmpeg::Tools, path: &str, music: &Path, vocals: &Path, duration: f64, emit: &dyn Fn(f64)) -> AppResult<()> {
    if audio_channels(path) < 2 {
        return Err(AppError::Other("mono audio: the basic method needs a stereo song".into()));
    }
    let mut child = command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i"])
        .arg(path)
        .args(["-filter_complex", basic_graph(), "-map", "[music]", "-c:a", "flac"])
        .arg(music)
        .args(["-map", "[vocals]", "-c:a", "flac"])
        .arg(vocals)
        .args(["-progress", "pipe:1", "-nostats"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stderr = child.stderr.take();
    let err = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            let _ = e.read_to_string(&mut s);
        }
        s
    });
    if let Some(o) = child.stdout.take() {
        for line in BufReader::new(o).lines().map_while(Result::ok) {
            if CANCEL.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(cancelled());
            }
            if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.trim().parse::<f64>().ok()) {
                emit(us / 1e6 / duration);
            }
        }
    }
    if !child.wait()?.success() {
        let e = err.join().unwrap_or_default();
        return Err(AppError::Other(format!("separation failed: {}", e.lines().last().unwrap_or("").trim())));
    }
    Ok(())
}

/// Kills the helper processes if the job ends early.
struct Procs(Vec<Child>);
impl Drop for Procs {
    fn drop(&mut self) {
        for c in &mut self.0 {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

fn encoder(t: &crate::ffmpeg::Tools, out: &Path) -> AppResult<Child> {
    Ok(command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-f", "f32le", "-ar", &RATE.to_string(), "-ac", "2", "-i", "pipe:0", "-c:a", "flac"])
        .arg(out)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?)
}

fn interleave(l: &[f32], r: &[f32], buf: &mut Vec<u8>) {
    buf.clear();
    for (a, b) in l.iter().zip(r) {
        buf.extend_from_slice(&a.to_le_bytes());
        buf.extend_from_slice(&b.to_le_bytes());
    }
}

#[allow(clippy::too_many_arguments)]
fn ai(t: &crate::ffmpeg::Tools, model: &Path, path: &str, music: &Path, vocals: &Path, duration: f64, allow_gpu: bool, emit: &dyn Fn(f64)) -> AppResult<Device> {
    let mut sep = Separator::new(model, allow_gpu)?;
    let mut dec = command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-i"])
        .arg(path)
        .args(["-vn", "-ac", "2", "-ar", &RATE.to_string(), "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut input = dec.stdout.take().ok_or_else(|| AppError::Other("no stdout".into()))?;
    let mut enc_m = encoder(t, music)?;
    let mut enc_v = encoder(t, vocals)?;
    let mut out_m = enc_m.stdin.take().ok_or_else(|| AppError::Other("no stdin".into()))?;
    let mut out_v = enc_v.stdin.take().ok_or_else(|| AppError::Other("no stdin".into()))?;
    let mut procs = Procs(vec![dec, enc_m, enc_v]);

    let total = (duration * RATE as f64).max(1.0);
    let mut bytes = vec![0u8; 65536 * 8];
    let mut carry = 0usize; // bytes of an incomplete sample frame kept from the last read
    let mut buf = Vec::new();
    sep.instrumental_stream(
        |l, r| {
            let want = l.len() * 8;
            loop {
                let n = input.read(&mut bytes[carry..want])?;
                let have = carry + n;
                let frames = have / 8;
                if frames > 0 || n == 0 {
                    for i in 0..frames {
                        let f = |o: usize| f32::from_le_bytes([bytes[i * 8 + o], bytes[i * 8 + o + 1], bytes[i * 8 + o + 2], bytes[i * 8 + o + 3]]);
                        l[i] = f(0);
                        r[i] = f(4);
                    }
                    bytes.copy_within(frames * 8..have, 0);
                    carry = have - frames * 8;
                    return Ok(frames);
                }
                carry = have;
            }
        },
        |ml, mr, il, ir| {
            interleave(il, ir, &mut buf);
            out_m.write_all(&buf)?;
            let vl: Vec<f32> = ml.iter().zip(il).map(|(m, i)| m - i).collect();
            let vr: Vec<f32> = mr.iter().zip(ir).map(|(m, i)| m - i).collect();
            interleave(&vl, &vr, &mut buf);
            out_v.write_all(&buf)?;
            Ok(())
        },
        |done| {
            emit(done as f64 / total);
            !CANCEL.load(Ordering::SeqCst)
        },
    )?;
    drop(out_m);
    drop(out_v);
    let encs: Vec<Child> = procs.0.drain(1..).collect();
    for mut e in encs {
        if !e.wait()?.success() {
            return Err(AppError::Other("encoding failed".into()));
        }
    }
    Ok(sep.device)
}

pub fn separate(app: &AppHandle, job: &str, out_dir: &Path, path: &str, engine: &str, models_dir: Option<&str>) -> AppResult<SeparateResult> {
    crate::uri::check_local(path)?;
    CANCEL.store(false, Ordering::SeqCst);
    let t = tools()?;
    let emit = |p: f64| {
        let _ = app.emit("separate://progress", Progress { job: job.to_string(), progress: p.clamp(0.0, 1.0) });
    };
    let model = if engine == "basic" { None } else { model_path(models_dir) };
    if engine == "ai" && model.is_none() {
        return Err(AppError::Other("separation model not downloaded".into()));
    }
    let eng = if model.is_some() { "ai" } else { "basic" };

    std::fs::create_dir_all(out_dir)?;
    let base = format!("{}-{}", stem(path), cache_key(path, eng));
    let music = out_dir.join(format!("{base}-music.flac"));
    let vocals = out_dir.join(format!("{base}-vocals.flac"));
    let result = |device: Option<Device>| SeparateResult {
        vocals: vocals.display().to_string(),
        music: music.display().to_string(),
        engine: eng.into(),
        device: device.map(|d| if d == Device::Gpu { "gpu".into() } else { "cpu".into() }),
    };
    if music.is_file() && vocals.is_file() {
        emit(1.0);
        return Ok(result(None));
    }
    let duration = crate::media::probe(path).map(|m| m.duration).unwrap_or(0.0).max(0.01);
    let clean = || {
        let _ = std::fs::remove_file(&music);
        let _ = std::fs::remove_file(&vocals);
    };
    let r = match &model {
        None => basic(t, path, &music, &vocals, duration, &emit).map(|_| None),
        Some(m) => match ai(t, m, path, &music, &vocals, duration, true, &emit) {
            Ok(d) => Ok(Some(d)),
            // A GPU / driver problem: start again on the processor.
            Err(e) if !CANCEL.load(Ordering::SeqCst) && e.to_string().contains("ONNX") => {
                clean();
                emit(0.0);
                ai(t, m, path, &music, &vocals, duration, false, &emit).map(Some)
            }
            Err(e) => Err(e),
        },
    };
    match r {
        Ok(d) => {
            emit(1.0);
            Ok(result(d))
        }
        Err(e) => {
            clean();
            Err(if CANCEL.load(Ordering::SeqCst) { cancelled() } else { e })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The basic graph must parse and turn a centred tone into silence in [music].
    #[test]
    fn basic_graph_cancels_centre() {
        let Ok(t) = tools() else { return };
        let dir = std::env::temp_dir().join("cybergah-sep-test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("centre.wav");
        // Same 3 kHz tone in both channels = a centred "vocal".
        assert!(command(&t.ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=3000:d=1", "-ac", "2"])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        let graph = basic_graph().replace("normalize=0[music]", "normalize=0,volumedetect[music]");
        let out = command(&t.ffmpeg)
            .args(["-hide_banner", "-loglevel", "info", "-i"])
            .arg(&src)
            .args(["-filter_complex", &graph, "-map", "[music]", "-f", "null", "-", "-map", "[vocals]", "-f", "null", "-"])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let log = String::from_utf8_lossy(&out.stderr);
        let max = log
            .lines()
            .find_map(|l| l.split("max_volume:").nth(1))
            .and_then(|v| v.trim().trim_end_matches("dB").trim().parse::<f64>().ok())
            .unwrap();
        assert!(max < -40.0, "centre leaked into music: {max} dB");
    }

    #[test]
    fn stems_are_file_safe() {
        #[cfg(windows)]
        assert_eq!(stem(r"C:\a\Şarkı: 1 (live).mp3"), "Şarkı__1__live_");
        #[cfg(not(windows))]
        assert_eq!(stem("/a/Şarkı: 1 (live).mp3"), "Şarkı__1__live_");
    }

    /// Full pipeline (decode → model → FLAC) on a real file:
    /// `MDX_MODEL=… SEP_FILE=… cargo test --release -- --ignored separate_e2e --nocapture`.
    #[test]
    #[ignore]
    fn separate_e2e() {
        let (Ok(model), Ok(file)) = (std::env::var("MDX_MODEL"), std::env::var("SEP_FILE")) else { return };
        let t = tools().unwrap();
        let dir = std::env::temp_dir().join("cybergah-sep-e2e");
        std::fs::create_dir_all(&dir).unwrap();
        let (m, v) = (dir.join("music.flac"), dir.join("vocals.flac"));
        let d = crate::media::probe(&file).unwrap().duration;
        let t0 = std::time::Instant::now();
        let dev = ai(t, Path::new(&model), &file, &m, &v, d, true, &|_| {}).unwrap();
        println!("{dev:?} {:.1}s for {d:.1}s of audio", t0.elapsed().as_secs_f64());
        let md = crate::media::probe(&m.display().to_string()).unwrap().duration;
        assert!((md - d).abs() < 0.2, "{md} vs {d}");
    }
}

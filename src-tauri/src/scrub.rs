//! Scrub frames: small JPEG frames of each video, made once in the background
//! and kept on disk, so dragging the playhead (or landing on a cut) shows a
//! picture at once while the <video> element is still seeking. Exact seeks into
//! long-GOP footage (phone clips, screen recordings) take tens to hundreds of
//! milliseconds, so the preview fell behind a quick drag — on a phone above all.
//! Idea from Editroom's ScrubCache.swift (MIT); built here with one FFmpeg pass.
//!
//! Frame `i` (file `{i:06}.jpg`) shows the source at `i / fps` seconds. Frames
//! appear while the pass runs, so the preview can use them before it finishes.

use crate::error::AppResult;
use crate::ffmpeg::{command, tools};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubInfo {
    /// Folder of the frames (`{i:06}.jpg`).
    pub dir: String,
    /// Frames per second of source.
    pub fps: f64,
    /// Number of frames once complete.
    pub count: usize,
    /// All frames are on disk.
    pub done: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScrubDone {
    path: String,
    ok: bool,
}

/// Denser frames for short videos; long ones stay small on disk.
pub fn scrub_fps(duration: f64) -> f64 {
    if duration <= 300.0 {
        10.0
    } else if duration <= 1200.0 {
        5.0
    } else {
        2.0
    }
}

/// Longest side of a frame: sharp enough for a moving playhead, small enough to decode instantly.
const MAX_SIDE: u32 = if cfg!(target_os = "android") { 480 } else { 640 };
/// Cache size kept on disk; the oldest videos' frames go first.
const CACHE_LIMIT: u64 = if cfg!(target_os = "android") { 700 << 20 } else { 2 << 30 };

fn running() -> &'static Mutex<HashSet<PathBuf>> {
    static R: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashSet::new()))
}

/// One pass at a time: decoding several videos at once would starve playback.
fn queue() -> &'static Mutex<()> {
    static Q: OnceLock<Mutex<()>> = OnceLock::new();
    Q.get_or_init(|| Mutex::new(()))
}

/// Returns where the frames of `path` are (or will be) and starts making them if needed.
pub fn ensure(app: &AppHandle, cache_dir: &Path, path: &str, duration: f64) -> AppResult<ScrubInfo> {
    crate::uri::check_local(path)?;
    let fps = scrub_fps(duration);
    let src = Path::new(path);
    let key = crate::media::cache_key(src, &format!("scrub-{fps}-{MAX_SIDE}"));
    let root = cache_dir.join("scrub");
    let dir = root.join(&key);
    let count = ((duration.max(0.0) * fps).ceil() as usize).max(1);
    let done_mark = dir.join("done");
    let info = |done: bool| ScrubInfo { dir: dir.display().to_string(), fps, count, done };
    if done_mark.exists() {
        // Touch it so the pruner keeps recently used videos.
        let _ = std::fs::write(&done_mark, b"1");
        return Ok(info(true));
    }
    // Transparent stickers: the frames would lose their alpha (black boxes).
    if crate::media::has_vp9_alpha(path) {
        return Err(crate::error::AppError::Media("transparent video".into()));
    }
    std::fs::create_dir_all(&dir)?;
    let mut run = running().lock().unwrap();
    if run.insert(dir.clone()) {
        let (app, src, dir2, root2) = (app.clone(), src.to_path_buf(), dir.clone(), root.clone());
        let path_s = path.to_string();
        std::thread::Builder::new()
            .name("scrub-frames".into())
            .spawn(move || {
                let ok = {
                    let _turn = queue().lock().unwrap_or_else(|e| e.into_inner());
                    make(&src, &dir2, fps).is_ok()
                };
                if ok {
                    let _ = std::fs::write(dir2.join("done"), b"1");
                    prune(&root2, &dir2);
                }
                running().lock().unwrap().remove(&dir2);
                let _ = app.emit("scrub://done", ScrubDone { path: path_s, ok });
            })
            .ok();
    }
    Ok(info(false))
}

fn make(src: &Path, dir: &Path, fps: f64) -> AppResult<()> {
    let t = tools()?;
    let side = MAX_SIDE;
    let vf = format!(
        "fps={fps},scale={side}:{side}:force_original_aspect_ratio=decrease:flags=bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuvj420p"
    );
    let status = command(&t.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-threads", "2", "-i"])
        .arg(src)
        .args(["-map", "0:v:0", "-an", "-sn", "-dn", "-vf", &vf, "-q:v", "6", "-start_number", "0"])
        .arg(dir.join("%06d.jpg"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(crate::error::AppError::Media("scrub frames failed".into()))
    }
}

fn dir_size(d: &Path) -> u64 {
    std::fs::read_dir(d)
        .map(|it| it.flatten().filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum())
        .unwrap_or(0)
}

/// Keeps the cache under CACHE_LIMIT: removes the least recently used videos' frames.
fn prune(root: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let mut dirs: Vec<(PathBuf, std::time::SystemTime, u64)> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| {
            let p = e.path();
            let used = std::fs::metadata(p.join("done")).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            let size = dir_size(&p);
            (p, used, size)
        })
        .collect();
    let mut total: u64 = dirs.iter().map(|d| d.2).sum();
    dirs.sort_by_key(|d| d.1);
    for (p, _, size) in dirs {
        if total <= CACHE_LIMIT {
            break;
        }
        if p == keep || running().lock().unwrap().contains(&p) {
            continue;
        }
        if std::fs::remove_dir_all(&p).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denser_frames_for_short_videos() {
        assert_eq!(scrub_fps(60.0), 10.0);
        assert_eq!(scrub_fps(900.0), 5.0);
        assert_eq!(scrub_fps(3600.0), 2.0);
    }

    #[test]
    fn makes_frames_with_ffmpeg() {
        let Ok(t) = tools() else { return };
        let dir = std::env::temp_dir().join("kurgu-scrub-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("in.mp4");
        let ok = command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=1280x720:r=30:d=2", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .status()
            .unwrap()
            .success();
        assert!(ok);
        let out = dir.join("frames");
        std::fs::create_dir_all(&out).unwrap();
        make(&src, &out, 10.0).unwrap();
        let n = std::fs::read_dir(&out).unwrap().count();
        assert!((19..=21).contains(&n), "{n} frames");
        assert!(out.join("000000.jpg").exists() && out.join("000019.jpg").exists());
    }
}

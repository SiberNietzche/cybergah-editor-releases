//! Frame sequences rendered by the frontend (animated text for the export,
//! animated elements / Lottie files turned into stickers). Frames are PNGs in
//! `<cache>/frames/<id>/00000.png…`, written one by one over raw IPC.

use crate::error::{AppError, AppResult};
use std::path::{Path, PathBuf};

pub fn root(cache: &Path) -> PathBuf {
    cache.join("frames")
}

/// A frame-set id is a short token we generate: letters, digits, '-'.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub fn dir(cache: &Path, id: &str) -> AppResult<PathBuf> {
    if !valid_id(id) {
        return Err(AppError::Other(format!("bad frame set id: {id}")));
    }
    Ok(root(cache).join(id))
}

/// Starts an empty frame set; returns its id.
pub fn begin(cache: &Path, tag: &str) -> AppResult<String> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tag: String = tag.chars().filter(|c| c.is_ascii_alphanumeric()).take(16).collect();
    let id = format!("{tag}-{stamp:x}");
    let d = dir(cache, &id)?;
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d)?;
    Ok(id)
}

pub fn write(cache: &Path, id: &str, index: u32, bytes: &[u8]) -> AppResult<()> {
    if !bytes.starts_with(b"\x89PNG") {
        return Err(AppError::Other("frame is not a PNG".into()));
    }
    let d = dir(cache, id)?;
    if !d.is_dir() {
        return Err(AppError::Other(format!("unknown frame set: {id}")));
    }
    std::fs::write(d.join(format!("{index:05}.png")), bytes)?;
    Ok(())
}

/// `-i` pattern of a frame set.
pub fn pattern(cache: &Path, id: &str) -> AppResult<PathBuf> {
    Ok(dir(cache, id)?.join("%05d.png"))
}

pub fn clear(cache: &Path, id: &str) {
    if let Ok(d) = dir(cache, id) {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// Removes frame sets left behind by a crash (older than a day).
pub fn sweep(cache: &Path) {
    let Ok(rd) = std::fs::read_dir(root(cache)) else { return };
    for e in rd.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age.as_secs() > 86_400);
        // On a phone no other copy of the app can be using them.
        if old || cfg!(target_os = "android") {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Exports cut short because the app was closed leave their work folder
/// (`export-<pid>`, up to the whole video) in the cache. Phones run one copy of the
/// app, so at start-up all of them are leftovers; on a computer another window may
/// be exporting, so only old ones go.
pub fn sweep_exports(cache: &Path) {
    let Ok(rd) = std::fs::read_dir(cache) else { return };
    let old = |e: &std::fs::DirEntry| e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() > 86_400);
    for e in rd.flatten() {
        let name = e.file_name();
        let ours = name.to_str().and_then(|n| n.strip_prefix("export-")).is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
        if ours && (cfg!(target_os = "android") || old(&e)) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Encodes a frame set as a looping-sticker WebM (VP9 with alpha) and deletes the frames.
pub fn encode_webm(ffmpeg: &Path, cache: &Path, id: &str, fps: f64, out: &Path) -> AppResult<()> {
    let pat = pattern(cache, id)?;
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let o = crate::ffmpeg::command(ffmpeg)
        .args(["-hide_banner", "-y", "-loglevel", "error", "-framerate"])
        .arg(format!("{fps}"))
        .arg("-i")
        .arg(&pat)
        .args([
            "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "30", "-row-mt", "1",
            "-deadline", "good", "-cpu-used", "4", "-auto-alt-ref", "0", "-an",
        ])
        .arg(out)
        .output()?;
    clear(cache, id);
    if !o.status.success() {
        return Err(AppError::Other(format!("encoding failed: {}", String::from_utf8_lossy(&o.stderr).chars().take(400).collect::<String>())));
    }
    Ok(())
}

#[cfg(test)]
mod sweep_tests {
    #[test]
    fn only_old_export_folders_go() {
        let c = std::env::temp_dir().join(format!("kurgu-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&c);
        for d in ["export-123", "export-124", "export-notes", "scrub"] {
            std::fs::create_dir_all(c.join(d)).unwrap();
        }
        let two_days = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 86_400);
        let aged = |d: &str| {
            let mut o = std::fs::OpenOptions::new();
            o.read(true);
            #[cfg(windows)]
            std::os::windows::fs::OpenOptionsExt::custom_flags(o.write(true), 0x0200_0000); // folders need backup semantics
            o.open(c.join(d)).unwrap().set_modified(two_days).unwrap();
        };
        for d in ["export-123", "export-notes", "scrub"] {
            aged(d);
        }
        super::sweep_exports(&c);
        let left = |d: &str| c.join(d).exists();
        assert!(!left("export-123") && left("export-124") && left("export-notes") && left("scrub"));
        let _ = std::fs::remove_dir_all(&c);
    }
}

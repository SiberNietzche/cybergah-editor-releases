//! Android file pickers hand out `content://` URIs instead of file paths. FFmpeg and
//! `std::fs` cannot open those, so on Android the bytes go through the fs plugin
//! (Android's ContentResolver). On desktop every path is a plain file path and these
//! helpers fall straight through to `std::fs`.

use crate::error::AppResult;
use std::path::Path;
use tauri::AppHandle;

pub fn is_uri(path: &str) -> bool {
    path.starts_with("content://")
}

/// A plain file on this machine: not a network share (`\\server\share`, `//server`)
/// and not a URL or FFmpeg protocol (`http:`, `concat:`, `subfile:`…). Paths come
/// from project files other people may send: opening a share makes Windows log in
/// to that server with the user's account (the password hash goes with it).
/// Mapped drive letters (Z:\) are fine: only the user can map one.
pub fn is_local_path(path: &str) -> bool {
    let p = path.trim();
    if p.is_empty() || p.contains('\0') {
        return false;
    }
    if let Some(rest) = p.strip_prefix(r"\\?\") {
        // Extended-length path: only to a drive (`\\?\C:\…`), never `\\?\UNC\…`.
        let b = rest.as_bytes();
        return b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
    }
    if p.starts_with("\\\\") || p.starts_with("//") || p.starts_with("\\/") || p.starts_with("/\\") {
        return false;
    }
    // A scheme is two or more characters before the first ':' (a drive letter is one).
    if let Some(i) = p.find(':') {
        let s = &p[..i];
        if s.len() >= 2 && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)) {
            return false;
        }
    }
    true
}

/// `is_local_path` as an error, for commands that open a media file.
pub fn check_local(path: &str) -> AppResult<()> {
    if is_local_path(path) {
        Ok(())
    } else {
        Err(crate::error::AppError::Media(format!("not a file on this computer: {path}")))
    }
}

#[cfg(target_os = "android")]
fn open(app: &AppHandle, uri: &str, write: bool) -> AppResult<std::fs::File> {
    use crate::error::AppError;
    use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};
    let fp: FilePath = uri.parse().map_err(|_| AppError::Other(format!("bad URI: {uri}")))?;
    let mut opts = OpenOptions::new();
    if write {
        opts.write(true).create(true).truncate(true);
    } else {
        opts.read(true);
    }
    app.fs().open(fp, opts).map_err(|e| AppError::Other(format!("{uri}: {e}")))
}

#[cfg(not(target_os = "android"))]
fn open(_app: &AppHandle, uri: &str, write: bool) -> AppResult<std::fs::File> {
    Ok(if write { std::fs::File::create(uri)? } else { std::fs::File::open(uri)? })
}

pub fn read(app: &AppHandle, path: &str) -> AppResult<Vec<u8>> {
    if !is_uri(path) {
        return Ok(std::fs::read(path)?);
    }
    let mut buf = Vec::new();
    std::io::Read::read_to_end(&mut open(app, path, false)?, &mut buf)?;
    Ok(buf)
}

pub fn write(app: &AppHandle, path: &str, bytes: &[u8]) -> AppResult<()> {
    if !is_uri(path) {
        return Ok(std::fs::write(path, bytes)?);
    }
    std::io::Write::write_all(&mut open(app, path, true)?, bytes)?;
    Ok(())
}

/// Copies a finished local file to `dest` (a path or a URI).
pub fn copy_to(app: &AppHandle, src: &Path, dest: &str) -> AppResult<()> {
    if !is_uri(dest) {
        std::fs::copy(src, dest)?;
        return Ok(());
    }
    let mut out = open(app, dest, true)?;
    std::io::copy(&mut std::fs::File::open(src)?, &mut out)?;
    Ok(())
}

/// Guesses a file extension from the first bytes (URIs often carry no name).
fn sniff(head: &[u8]) -> &'static str {
    let at = |i: usize, s: &[u8]| head.len() >= i + s.len() && &head[i..i + s.len()] == s;
    if at(4, b"ftypqt") {
        "mov"
    } else if at(4, b"ftyp") && head.get(8..12).is_some_and(|b| [b"heic", b"heix", b"hevc", b"mif1", b"msf1", b"avif"].iter().any(|h| b == h.as_slice())) {
        // Not a video: named for what it is, so the app can say it isn't supported.
        "heic"
    } else if at(4, b"ftyp") {
        "mp4"
    } else if at(0, &[0x1A, 0x45, 0xDF, 0xA3]) {
        if head.windows(4).any(|w| w == b"webm") { "webm" } else { "mkv" }
    } else if at(0, b"RIFF") && at(8, b"WAVE") {
        "wav"
    } else if at(0, b"RIFF") && at(8, b"AVI ") {
        "avi"
    } else if at(0, b"RIFF") && at(8, b"WEBP") {
        "webp"
    } else if at(0, b"ID3") || (head.len() > 1 && head[0] == 0xFF && head[1] & 0xE0 == 0xE0) {
        "mp3"
    } else if at(0, b"fLaC") {
        "flac"
    } else if at(0, b"OggS") {
        "ogg"
    } else if at(0, b"\x89PNG") {
        "png"
    } else if at(0, &[0xFF, 0xD8]) {
        "jpg"
    } else if at(0, b"GIF8") {
        "gif"
    } else {
        "mp4"
    }
}

/// Makes `path` readable by FFmpeg: a `content://` URI is copied once into
/// `dir` (keyed by the URI) and the local copy's path is returned.
pub fn localize(app: &AppHandle, path: &str, dir: &Path) -> AppResult<String> {
    if !is_uri(path) {
        return Ok(path.to_string());
    }
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut h);
    let stem = format!("import-{:016x}", h.finish());
    std::fs::create_dir_all(dir)?;
    if let Some(done) = std::fs::read_dir(dir)?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.file_stem().is_some_and(|s| s == stem.as_str()) && p.extension().is_some())
    {
        return Ok(done.display().to_string());
    }
    let mut src = open(app, path, false)?;
    let mut head = [0u8; 64];
    let n = std::io::Read::read(&mut src, &mut head)?;
    let dest = dir.join(format!("{stem}.{}", sniff(&head[..n])));
    let tmp = dir.join(format!("{stem}.part"));
    {
        let mut out = std::fs::File::create(&tmp)?;
        std::io::Write::write_all(&mut out, &head[..n])?;
        std::io::copy(&mut src, &mut out)?;
    }
    std::fs::rename(&tmp, &dest)?;
    Ok(dest.display().to_string())
}

#[cfg(test)]
mod local_path_tests {
    use super::is_local_path;

    #[test]
    fn shares_and_protocols_are_not_local() {
        for ok in [r"C:\Users\a\v.mp4", "C:/v.mp4", r"Z:\nas\v.mp4", r"\\?\C:\long\v.mp4", "/data/user/0/app/v.mp4", r"video\v.mp4"] {
            assert!(is_local_path(ok), "{ok}");
        }
        for bad in [r"\\evil.example\s\a.mp4", "//evil/s/a.mp4", r"\\?\UNC\evil\s\a.mp4", r"\\.\pipe\x", "http://x/a.mp4",
                    "concat:a.mp4|b.mp4", "subfile:,start,0,end,1,:C:/a", "file:C:/a.mp4", "", "  "] {
            assert!(!is_local_path(bad), "{bad}");
        }
    }
}

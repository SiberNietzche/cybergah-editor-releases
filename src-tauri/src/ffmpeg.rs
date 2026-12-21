//! Locating and invoking the FFmpeg / FFprobe binaries.
//!
//! Lookup order: `KURGU_FFMPEG_DIR` env var, the directory of the running
//! executable (and its `ffmpeg/` sub-folder, for a bundled build), then `PATH`.

use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

#[cfg(windows)]
const EXE_SUFFIX: &str = ".exe";
#[cfg(not(windows))]
const EXE_SUFFIX: &str = "";

#[derive(Debug, Clone)]
pub struct Tools {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

static TOOLS: OnceLock<Option<Tools>> = OnceLock::new();
/// The app's resource folder (set at startup); its `ffmpeg/` holds the bundled build.
pub static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(d) = std::env::var("KURGU_FFMPEG_DIR") {
        dirs.push(PathBuf::from(d));
    }
    // The bundled build: <resources>/ffmpeg (Windows next to the exe, macOS
    // Contents/Resources, Linux /usr/lib/<product name> or inside the AppImage).
    // Before the exe folder, which on Linux is /usr/bin with a system FFmpeg.
    if let Some(d) = RESOURCE_DIR.get() {
        dirs.push(d.join("ffmpeg"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            dirs.push(dir.to_path_buf());
            dirs.push(dir.join("ffmpeg"));
            dirs.push(dir.join("resources").join("ffmpeg"));
            dirs.push(dir.join("..").join("Resources").join("ffmpeg"));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    dirs
}

fn find_in(dirs: &[PathBuf], name: &str) -> Option<PathBuf> {
    let file = format!("{name}{EXE_SUFFIX}");
    dirs.iter().map(|d| d.join(&file)).find(|p| p.is_file())
}

/// Android only lets an app run programs from its own native library folder, so the
/// APK ships FFmpeg as `lib/<abi>/libffmpeg.so` / `libffprobe.so`. That folder is the
/// one this library was loaded from, which `/proc/self/maps` reveals.
#[cfg(target_os = "android")]
fn android_tools() -> Option<Tools> {
    let maps = std::fs::read_to_string("/proc/self/maps").ok()?;
    let lib = maps.lines().filter_map(|l| l.split_whitespace().nth(5)).find(|p| p.ends_with("/libkurgu_lib.so"))?;
    let dir = Path::new(lib).parent()?;
    let ffmpeg = dir.join("libffmpeg.so");
    let ffprobe = dir.join("libffprobe.so");
    (ffmpeg.is_file() && ffprobe.is_file()).then_some(Tools { ffmpeg, ffprobe })
}

pub fn tools() -> AppResult<&'static Tools> {
    TOOLS
        .get_or_init(|| {
            #[cfg(target_os = "android")]
            if let Some(t) = android_tools() {
                return Some(t);
            }
            let dirs = candidate_dirs();
            Some(Tools {
                ffmpeg: find_in(&dirs, "ffmpeg")?,
                ffprobe: find_in(&dirs, "ffprobe")?,
            })
        })
        .as_ref()
        .ok_or(AppError::FfmpegMissing)
}

/// Builds a command that never flashes a console window on Windows.
pub fn command(program: &Path) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn encoder_works(ffmpeg: &Path, encoder: &str) -> bool {
    command(ffmpeg)
        .args([
            "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
            "color=c=black:s=256x256:d=0.1", "-frames:v", "1", "-c:v", encoder, "-f", "null", "-",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegStatus {
    pub available: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    /// Hardware H.264 encoders compiled into this FFmpeg build.
    pub hardware_encoders: Vec<String>,
}

pub fn status() -> FfmpegStatus {
    let Ok(t) = tools() else {
        return FfmpegStatus { available: false, version: None, path: None, hardware_encoders: vec![] };
    };
    let version = command(&t.ffmpeg)
        .arg("-version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.lines().next().map(|l| l.trim().to_string()));
    let encoders = command(&t.ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let hardware_encoders = ["h264_nvenc", "h264_qsv", "h264_amf", "h264_videotoolbox"]
        .into_iter()
        .filter(|e| encoders.lines().any(|l| l.split_whitespace().nth(1) == Some(*e)))
        // Being compiled in does not mean the GPU/driver exists: try one tiny frame.
        .filter(|e| encoder_works(&t.ffmpeg, e))
        .map(String::from)
        .collect();
    FfmpegStatus {
        available: true,
        version,
        path: Some(t.ffmpeg.display().to_string()),
        hardware_encoders,
    }
}

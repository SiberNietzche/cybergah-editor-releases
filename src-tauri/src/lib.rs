mod analysis;
mod error;
mod export;
mod ffmpeg;
#[cfg_attr(target_os = "android", path = "mdx_android.rs")]
mod mdx;
#[cfg_attr(target_os = "android", path = "nllb_android.rs")]
mod nllb;
mod media;
mod models;
mod mediaserver;
mod project;
mod scrub;
mod separate;
mod subtitles;
mod frames;
mod uri;

use error::{AppError, AppResult};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

fn cache_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let d = app.path().app_cache_dir().map_err(|e| AppError::Other(e.to_string()))?;
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

fn data_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let d = app.path().app_data_dir().map_err(|e| AppError::Other(e.to_string()))?;
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

#[tauri::command]
async fn ffmpeg_status() -> ffmpeg::FfmpegStatus {
    tauri::async_runtime::spawn_blocking(ffmpeg::status).await.unwrap_or(ffmpeg::FfmpegStatus {
        available: false,
        version: None,
        path: None,
        hardware_encoders: vec![],
    })
}

#[tauri::command]
async fn probe_media(path: String) -> AppResult<media::MediaInfo> {
    tauri::async_runtime::spawn_blocking(move || media::probe(&path))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn media_thumbnails(app: AppHandle, path: String, duration: f64, count: usize, height: Option<u32>) -> AppResult<Vec<String>> {
    let dir = cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || media::thumbnails(&dir, &path, duration, count, height.unwrap_or(270)))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

/// Colour range / matrix of a video (preview colour correction).
#[tauri::command]
async fn video_color(path: String) -> AppResult<media::VideoColor> {
    tauri::async_runtime::spawn_blocking(move || media::video_color(&path))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

/// Saves one frame of a video as a PNG (freeze frame).
#[tauri::command]
async fn grab_frame(app: AppHandle, path: String, time: f64) -> AppResult<String> {
    let dir = data_dir(&app)?.join("frames");
    tauri::async_runtime::spawn_blocking(move || media::grab_frame(&dir, &path, time))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

/// Scrub frames of a video (see scrub.rs); starts making them in the background.
#[tauri::command]
async fn scrub_frames(app: AppHandle, path: String, duration: f64) -> AppResult<scrub::ScrubInfo> {
    let dir = cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || scrub::ensure(&app, &dir, &path, duration))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn media_waveform(path: String, peaks_per_second: Option<u32>) -> AppResult<Vec<f32>> {
    tauri::async_runtime::spawn_blocking(move || media::waveform(&path, peaks_per_second.unwrap_or(50)))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
fn save_project(app: AppHandle, path: String, project: project::Project) -> AppResult<()> {
    let json = serde_json::to_string_pretty(&project)?;
    if uri::is_uri(&path) {
        return uri::write(&app, &path, json.as_bytes());
    }
    check_written_file(&path, &["kurgu", "json"])?;
    // Write atomically so a crash never leaves a half-written project.
    let tmp = format!("{path}.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

#[tauri::command]
fn load_project(app: AppHandle, path: String) -> AppResult<project::Project> {
    let bytes = uri::read(&app, &path)?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[tauri::command]
fn autosave_write(app: AppHandle, project: project::Project) -> AppResult<()> {
    let p = data_dir(&app)?.join("autosave.kurgu");
    save_project(app, p.display().to_string(), project)
}

#[tauri::command]
fn autosave_read(app: AppHandle) -> AppResult<Option<project::Project>> {
    let p = data_dir(&app)?.join("autosave.kurgu");
    if !p.exists() {
        return Ok(None);
    }
    Ok(serde_json::from_str(&std::fs::read_to_string(p)?).ok())
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    // A network share counts as missing: just looking makes Windows log in to it.
    uri::is_uri(&path) || (uri::is_local_path(&path) && std::path::Path::new(&path).exists())
}

/// Returns a path FFmpeg can open. On Android a picked `content://` URI is copied
/// into the app's data folder first; plain paths come back unchanged.
#[tauri::command]
async fn localize_media(app: AppHandle, path: String) -> AppResult<String> {
    if !uri::is_uri(&path) {
        return Ok(path);
    }
    let dir = data_dir(&app)?.join("imported");
    tauri::async_runtime::spawn_blocking(move || uri::localize(&app, &path, &dir))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

/// Opens a web page in the default browser. Only plain https addresses are accepted.
#[tauri::command]
fn open_url(url: String) -> AppResult<()> {
    let ok = url.starts_with("https://") && url.len() < 2048 && !url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"');
    if !ok {
        return Err(AppError::Other("only https links can be opened".into()));
    }
    #[cfg(windows)]
    std::process::Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", &url]).spawn()?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&url).spawn()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    std::process::Command::new("xdg-open").arg(&url).spawn()?;
    Ok(())
}

#[tauri::command]
fn reveal_in_folder(path: String) -> AppResult<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer parses its own command line: the argument must be
        // `/select,"C:\path\file.mp4"` exactly. Passing it through `.arg()` wraps the
        // whole thing in quotes, which Explorer ignores and opens Documents instead.
        let win_path = path.replace('/', "\\");
        if !std::path::Path::new(&win_path).exists() {
            return Err(AppError::Other(format!("not found: {win_path}")));
        }
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{win_path}\""))
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").args(["-R", &path]).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = std::path::Path::new(&path).parent().map(|p| p.to_path_buf()).unwrap_or_default();
        std::process::Command::new("xdg-open").arg(dir).spawn()?;
    }
    Ok(())
}

#[tauri::command]
async fn subtitle_status(models_dir: Option<String>) -> subtitles::SubtitleEnv {
    tauri::async_runtime::spawn_blocking(move || subtitles::status(models_dir.as_deref())).await.unwrap_or_default()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn subtitle_transcribe(
    app: AppHandle,
    job: String,
    path: String,
    start: f64,
    duration: f64,
    lang: String,
    models_dir: Option<String>,
) -> AppResult<Vec<subtitles::Segment>> {
    let dir = cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || subtitles::transcribe(&app, &job, &dir, &path, start, duration, &lang, models_dir.as_deref()))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

/// Spoken language of a clip: "tr" | "kmr" | "en" | "auto" (another language).
#[tauri::command]
async fn subtitle_detect(app: AppHandle, job: String, path: String, start: f64, duration: f64, models_dir: Option<String>) -> AppResult<String> {
    let dir = cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || subtitles::detect(&dir, &job, &path, start, duration, models_dir.as_deref()))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn subtitle_translate(texts: Vec<String>, from: String, to: String, models_dir: Option<String>) -> AppResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || subtitles::translate(&texts, &from, &to, models_dir.as_deref()))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn detect_silence(path: String, start: f64, duration: f64, noise_db: f64, min_silence: f64) -> AppResult<Vec<(f64, f64)>> {
    tauri::async_runtime::spawn_blocking(move || analysis::silences(&path, start, duration, noise_db, min_silence))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn detect_scenes(path: String, start: f64, duration: f64, threshold: f64) -> AppResult<Vec<f64>> {
    tauri::async_runtime::spawn_blocking(move || analysis::scenes(&path, start, duration, threshold))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn detect_beats(path: String, start: f64, duration: f64) -> AppResult<analysis::Beats> {
    tauri::async_runtime::spawn_blocking(move || analysis::beats(&path, start, duration))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn measure_loudness(path: String, start: f64, duration: f64) -> AppResult<analysis::Loudness> {
    tauri::async_runtime::spawn_blocking(move || analysis::loudness(&path, start, duration))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
async fn separate_status(models_dir: Option<String>) -> separate::SeparateEnv {
    tauri::async_runtime::spawn_blocking(move || separate::status(models_dir.as_deref())).await.unwrap_or_default()
}

/// Splits a song into vocals and background music (whole source file, cached).
#[tauri::command]
async fn separate_audio(app: AppHandle, job: String, path: String, engine: String, models_dir: Option<String>) -> AppResult<separate::SeparateResult> {
    let out = data_dir(&app)?.join("separated");
    tauri::async_runtime::spawn_blocking(move || separate::separate(&app, &job, &out, &path, &engine, models_dir.as_deref()))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
fn separate_cancel() {
    separate::cancel();
}

/// Downloads a model ("separator" | "whisper" | "kurmanji" | "translate") into the app's models folder.
#[tauri::command]
async fn model_download(app: AppHandle, job: String, id: String) -> AppResult<String> {
    let specs = models::files(&id);
    if specs.is_empty() {
        return Err(AppError::Other(format!("unknown model: {id}")));
    }
    tauri::async_runtime::spawn_blocking(move || models::download(&app, &job, &specs).map(|p| p.display().to_string()))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

#[tauri::command]
fn model_download_cancel() {
    models::cancel();
}

/// Reads a text file (subtitle import). Tolerates a UTF-8 BOM and Latin-1/1254 bytes.
/// Base URL of the loopback media server (None = use the asset protocol).
#[tauri::command]
fn media_base_url() -> Option<String> {
    mediaserver::base_url()
}

#[tauri::command]
fn read_text_file(app: AppHandle, path: String) -> AppResult<String> {
    let bytes = uri::read(&app, &path)?;
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    Ok(match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        // Old Turkish subtitle files are often Windows-1254; map the common letters.
        Err(_) => bytes
            .iter()
            .map(|&b| match b {
                0xD0 => 'Ğ',
                0xF0 => 'ğ',
                0xDD => 'İ',
                0xFD => 'ı',
                0xDE => 'Ş',
                0xFE => 'ş',
                _ => b as char,
            })
            .collect(),
    })
}

/// Writes a UTF-8 text file into the app cache and returns its path (soft subtitles).
#[tauri::command]
fn write_temp_text(app: AppHandle, name: String, content: String) -> AppResult<String> {
    let dir = cache_dir(&app)?.join("subs");
    std::fs::create_dir_all(&dir)?;
    let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' }).collect();
    let p = dir.join(safe);
    std::fs::write(&p, content)?;
    Ok(p.display().to_string())
}

/// Writes a UTF-8 text file (subtitle export).
#[tauri::command]
fn write_text_file(app: AppHandle, path: String, content: String) -> AppResult<()> {
    if !uri::is_uri(&path) {
        check_written_file(&path, &["srt", "vtt", "ass", "txt", "fcpxml", "xml"])?;
    }
    uri::write(&app, &path, content.as_bytes())
}

/// Files the page asks to write: on this computer and of an expected kind only, so
/// a script that got into the page can not drop a program (`.bat`, `.exe`…) anywhere.
fn check_written_file(path: &str, extensions: &[&str]) -> AppResult<()> {
    let ext = std::path::Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !uri::is_local_path(path) || !extensions.contains(&ext.as_str()) {
        return Err(AppError::Other(format!("refused to write {path}")));
    }
    Ok(())
}

#[derive(serde::Serialize)]
struct StickerPack {
    id: String,
    files: Vec<String>,
}

/// Bundled animated sticker packs: `<resources>/stickers/<pack>/*.webm`.
/// In debug builds the packs are read straight from `src-tauri/stickers`.
mod embedded {
    include!(concat!(env!("OUT_DIR"), "/stickers.rs"));
}

/// Writes the stickers compiled into the library (Android only) to
/// `<data>/stickers/<pack>/`, skipping files already there.
fn unpack_embedded_stickers(app: &AppHandle) -> Option<PathBuf> {
    if embedded::STICKERS.is_empty() {
        return None;
    }
    let root = data_dir(app).ok()?.join("stickers");
    for (pack, name, bytes) in embedded::STICKERS {
        let dir = root.join(pack);
        let path = dir.join(name);
        if std::fs::metadata(&path).is_ok_and(|m| m.len() == bytes.len() as u64) {
            continue;
        }
        std::fs::create_dir_all(&dir).ok()?;
        std::fs::write(&path, bytes).ok()?;
    }
    Some(root)
}

#[tauri::command]
fn sticker_packs(app: AppHandle) -> Vec<StickerPack> {
    let mut roots: Vec<PathBuf> = Vec::new();
    roots.extend(unpack_embedded_stickers(&app));
    if let Ok(r) = app.path().resource_dir() {
        roots.push(r.join("stickers"));
    }
    #[cfg(debug_assertions)]
    roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("stickers"));
    let Some(root) = roots.into_iter().find(|r| r.is_dir()) else { return Vec::new() };
    let Ok(dirs) = std::fs::read_dir(&root) else { return Vec::new() };
    let mut packs: Vec<StickerPack> = dirs
        .flatten()
        .filter(|d| d.path().is_dir())
        .filter_map(|d| {
            let mut files: Vec<String> = std::fs::read_dir(d.path())
                .ok()?
                .flatten()
                .map(|f| f.path())
                .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("webm")))
                .map(|p| dunce(p.canonicalize().unwrap_or(p)))
                .collect();
            files.sort();
            (!files.is_empty()).then(|| StickerPack { id: d.file_name().to_string_lossy().into_owned(), files })
        })
        .collect();
    packs.sort_by(|a, b| a.id.cmp(&b.id));
    packs
}

/// Drops the `\\?\` prefix `canonicalize` adds on Windows (FFmpeg and URLs dislike it).
fn dunce(p: PathBuf) -> String {
    let s = p.display().to_string();
    s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s)
}

/// Starts a frame set (animated text / elements rendered by the frontend); returns its id.
#[tauri::command]
fn frames_begin(app: AppHandle, tag: String) -> AppResult<String> {
    frames::begin(&cache_dir(&app)?, &tag)
}

/// Writes one PNG frame. Raw body = the PNG, or `{ png: <base64> }` on Android, where
/// Tauri has no raw bodies; headers `x-id` (frame set) and `x-index`.
#[tauri::command]
fn frames_write(app: AppHandle, request: tauri::ipc::Request<'_>) -> AppResult<()> {
    let bytes = frame_bytes(request.body())?;
    let h = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let id = h("x-id").ok_or_else(|| AppError::Other("missing x-id".into()))?;
    let index: u32 = h("x-index").and_then(|v| v.parse().ok()).ok_or_else(|| AppError::Other("missing x-index".into()))?;
    frames::write(&cache_dir(&app)?, &id, index, &bytes)
}

fn frame_bytes(body: &tauri::ipc::InvokeBody) -> AppResult<std::borrow::Cow<'_, [u8]>> {
    use base64::Engine;
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.into()),
        tauri::ipc::InvokeBody::Json(v) => {
            let png = v.get("png").and_then(|p| p.as_str()).ok_or_else(|| AppError::Other("expected PNG bytes".into()))?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(png)
                .map_err(|e| AppError::Other(format!("bad PNG frame: {e}")))?;
            Ok(bytes.into())
        }
    }
}

#[cfg(test)]
mod frame_bytes_tests {
    use super::frame_bytes;
    use tauri::ipc::InvokeBody;

    #[test]
    fn raw_and_base64_give_the_same_bytes() {
        let png = b"\x89PNG".to_vec();
        assert_eq!(&*frame_bytes(&InvokeBody::Raw(png.clone())).unwrap(), &png[..]);
        assert_eq!(&*frame_bytes(&InvokeBody::Json(serde_json::json!({ "png": "iVBORw==" }))).unwrap(), &png[..]);
        assert!(frame_bytes(&InvokeBody::Json(serde_json::json!([137, 80]))).is_err());
    }
}

#[tauri::command]
fn frames_clear(app: AppHandle, id: String) -> AppResult<()> {
    frames::clear(&cache_dir(&app)?, &id);
    Ok(())
}

/// Encodes a frame set into `<data>/animated/<name>.webm` (VP9 + alpha); returns the path.
#[tauri::command]
async fn frames_encode(app: AppHandle, id: String, fps: f64, name: String) -> AppResult<String> {
    let cache = cache_dir(&app)?;
    let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).take(80).collect();
    let out = data_dir(&app)?.join("animated").join(format!("{safe}.webm"));
    let ff = ffmpeg::tools()?.ffmpeg.clone();
    let o = out.clone();
    tauri::async_runtime::spawn_blocking(move || frames::encode_webm(&ff, &cache, &id, fps.clamp(1.0, 120.0), &o))
        .await
        .map_err(|e| AppError::Other(e.to_string()))??;
    Ok(out.display().to_string())
}

#[tauri::command]
fn export_start(app: AppHandle, state: State<'_, Arc<export::ExportState>>, request: export::ExportRequest) -> AppResult<()> {
    let tmp = cache_dir(&app)?;
    export::start(app, state.inner().clone(), tmp, request)
}

#[tauri::command]
fn export_cancel(state: State<'_, Arc<export::ExportState>>) {
    export::cancel(&state);
}

/// A `.kurgu` file macOS asked the app to open (Finder double-click). macOS does not
/// pass it on the command line but as an "open documents" event at launch.
static OPENED_FILE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// The `.kurgu` file the app was started with (double-click in Explorer / Finder /
/// a Linux file manager), if any.
#[tauri::command]
fn startup_file() -> Option<String> {
    let is_project = |a: &String| a.to_lowercase().ends_with(".kurgu") && std::path::Path::new(a).is_file();
    std::env::args()
        .skip(1)
        .find(is_project)
        .or_else(|| OPENED_FILE.lock().ok()?.take().filter(is_project))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Reads and writes the `content://` URIs Android's file pickers return.
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_fs::init());
    // Signed updates from the public releases repo (desktop only; see tauri.conf.json).
    #[cfg(not(target_os = "android"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build()).plugin(tauri_plugin_process::init());
    builder
        .setup(|app| {
            if let Ok(r) = app.path().resource_dir() {
                // Windows returns it as `\\?\C:\…`, which FFmpeg-facing paths avoid.
                let _ = ffmpeg::RESOURCE_DIR.set(PathBuf::from(dunce(r)));
            }
            if let Ok(d) = app.path().app_data_dir() {
                models::set_home(d.join("models"));
            }
            if let Ok(c) = app.path().app_cache_dir() {
                frames::sweep(&c);
                frames::sweep_exports(&c);
            }
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(export::ExportState::default()))
        .invoke_handler(tauri::generate_handler![
            media_base_url,
            sticker_packs,
            ffmpeg_status,
            probe_media,
            media_thumbnails,
            scrub_frames,
            grab_frame,
            video_color,
            media_waveform,
            save_project,
            load_project,
            autosave_write,
            autosave_read,
            path_exists,
            startup_file,
            localize_media,
            reveal_in_folder,
            open_url,
            export_start,
            export_cancel,
            frames_begin,
            frames_write,
            frames_clear,
            frames_encode,
            subtitle_status,
            subtitle_transcribe,
            subtitle_translate,
            subtitle_detect,
            write_text_file,
            write_temp_text,
            read_text_file,
            detect_silence,
            detect_scenes,
            detect_beats,
            measure_loudness,
            separate_status,
            separate_audio,
            separate_cancel,
            model_download,
            model_download_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("error while running CYBERGAH EDITOR")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                if let Some(p) = urls.iter().filter_map(|u| u.to_file_path().ok()).find(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("kurgu"))) {
                    if let Ok(mut f) = OPENED_FILE.lock() {
                        *f = Some(p.display().to_string());
                    }
                }
            }
        });
}

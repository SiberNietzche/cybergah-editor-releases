//! AI models the app downloads on first use (nothing is bundled in the installer).
//!
//! Files go to `<app data>/models` (`ggml/` for speech recognition). A model a
//! user already has in one of the known model folders is used as is.

use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter};

static HOME: OnceLock<PathBuf> = OnceLock::new();
static CANCEL: AtomicBool = AtomicBool::new(false);

/// A downloadable model.
pub struct Spec {
    pub id: &'static str,
    /// Path inside the models folder.
    pub file: &'static str,
    pub url: &'static str,
    /// Approximate size, for the UI and as a sanity check of the download.
    pub size_mb: u64,
    /// SHA-256 of the file: a download that differs is thrown away. The URLs name a
    /// fixed revision, so the file behind them does not change.
    pub sha256: &'static str,
}

pub const SEPARATOR: Spec = Spec {
    id: "separator",
    file: "UVR-MDX-NET-Inst_HQ_3.onnx",
    url: "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_3.onnx",
    size_mb: 64,
    sha256: "317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc",
};

pub const WHISPER: Spec = Spec {
    id: "whisper",
    file: "ggml/ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
    size_mb: 547,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
};

/// Kurmancî fine-tune of Whisper large.
pub const KURMANJI: Spec = Spec {
    id: "kurmanji",
    file: "ggml/ggml-whisper-large-kurmanji-q5_0.bin",
    url: "https://huggingface.co/Seyfipolat/med-live-translate-modeller/resolve/a9bef4e37eb120febf554c008c88b27f81d85249/ggml/ggml-whisper-large-kurmanji-q5_0.bin",
    size_mb: 1031,
    sha256: "13a1864d4dcf10bad2ba559957ce59f8373501f8a57f8e2ffa0f6df5c45ad051",
};

/// NLLB-200 (distilled 600M) translation model, ONNX: three files, one download.
pub const TRANSLATE: [Spec; 3] = [
    Spec { id: "translate", file: "nllb-600M-onnx/tokenizer.json", url: "https://huggingface.co/Seyfipolat/med-live-translate-modeller/resolve/a9bef4e37eb120febf554c008c88b27f81d85249/tokenizer.json", size_mb: 17, sha256: "8ac789ad7dabea44d41537822d48c516ba358374c51813e2cba78c006e150c94" },
    Spec { id: "translate", file: "nllb-600M-onnx/encoder_model_quantized.onnx", url: "https://huggingface.co/Seyfipolat/med-live-translate-modeller/resolve/a9bef4e37eb120febf554c008c88b27f81d85249/encoder_model_quantized.onnx", size_mb: 400, sha256: "5cde664eacba07a62f198857ec6c06e09572b1ebb77c8137f1fa99ac604a3a28" },
    Spec { id: "translate", file: "nllb-600M-onnx/decoder_model_merged_int8.onnx", url: "https://huggingface.co/Seyfipolat/med-live-translate-modeller/resolve/a9bef4e37eb120febf554c008c88b27f81d85249/decoder_model_merged_int8.onnx", size_mb: 454, sha256: "b7d60d1695d95f467ead9d285a843ba3292e6c619fdc940e6a3aab0daa6a8a9f" },
];

/// The files of a model id (most models are a single file).
pub fn files(id: &str) -> Vec<&'static Spec> {
    match id {
        "translate" => TRANSLATE.iter().collect(),
        _ => [&SEPARATOR, &WHISPER, &KURMANJI].into_iter().filter(|s| s.id == id).collect(),
    }
}

/// Called once at start-up with `<app data>/models`.
pub fn set_home(p: PathBuf) {
    let _ = HOME.set(p);
}

pub fn home() -> Option<&'static Path> {
    HOME.get().map(|p| p.as_path())
}

/// The model file if it is present in the app folder or one of `extra_roots`.
pub fn find(spec: &Spec, extra_roots: &[PathBuf]) -> Option<PathBuf> {
    let name = Path::new(spec.file).file_name()?;
    home()
        .map(|h| h.join(spec.file))
        .into_iter()
        .chain(extra_roots.iter().flat_map(|r| [r.join(spec.file), r.join(name)]))
        .find(|p| p.is_file())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    job: String,
    progress: f64,
    received_mb: f64,
    total_mb: f64,
}

pub fn cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

/// Downloads the files of a model into the app models folder, one after the
/// other, with one combined progress. Emits `models://progress`; returns the
/// path of the last file.
pub fn download(app: &AppHandle, job: &str, specs: &[&Spec]) -> AppResult<PathBuf> {
    let home = home().ok_or_else(|| AppError::Other("models folder unknown".into()))?;
    CANCEL.store(false, Ordering::SeqCst);
    let all: u64 = specs.iter().map(|s| s.size_mb * 1_048_576).sum();
    let mut done: u64 = 0;
    let mut last = None;
    for spec in specs {
        if CANCEL.load(Ordering::SeqCst) {
            return Err(AppError::Other("cancelled".into()));
        }
        let path = download_to(home, spec, |got, _| {
            let got = (done + got).min(all);
            let _ = app.emit(
                "models://progress",
                Progress { job: job.into(), progress: got as f64 / all.max(1) as f64, received_mb: got as f64 / 1_048_576.0, total_mb: all as f64 / 1_048_576.0 },
            );
        })?;
        done += std::fs::metadata(&path).map(|m| m.len()).unwrap_or(spec.size_mb * 1_048_576);
        last = Some(path);
    }
    last.ok_or_else(|| AppError::Other("nothing to download".into()))
}

/// Downloads `spec` into `home` (a partial file is discarded, never kept as a model).
pub fn download_to(home: &Path, spec: &Spec, emit: impl Fn(u64, u64)) -> AppResult<PathBuf> {
    let dest = home.join(spec.file);
    if dest.is_file() {
        return Ok(dest);
    }
    std::fs::create_dir_all(dest.parent().unwrap_or(home))?;
    let part = dest.with_extension("part");
    let resp = ureq::get(spec.url)
        .set("User-Agent", "CYBERGAH-EDITOR")
        .call()
        .map_err(|e| AppError::Other(format!("download failed: {e}")))?;
    let total: u64 = resp.header("Content-Length").and_then(|v| v.parse().ok()).unwrap_or(spec.size_mb * 1_048_576);
    let mut reader = resp.into_reader();
    let mut file = std::fs::File::create(&part)?;
    let mut buf = vec![0u8; 1 << 20];
    let mut got: u64 = 0;
    let mut hash = <sha2::Sha256 as sha2::Digest>::new();
    let mut last = std::time::Instant::now();
    let result = (|| -> AppResult<()> {
        loop {
            if CANCEL.load(Ordering::SeqCst) {
                return Err(AppError::Other("cancelled".into()));
            }
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n])?;
            sha2::Digest::update(&mut hash, &buf[..n]);
            got += n as u64;
            if last.elapsed().as_millis() > 150 {
                last = std::time::Instant::now();
                emit(got, total);
            }
        }
        file.flush()?;
        // A cut connection or an error page must not be kept as a model.
        if got < total.min(spec.size_mb * 1_048_576 / 2) {
            return Err(AppError::Other("download incomplete".into()));
        }
        // Not the file it should be (changed or tampered with upstream): never load it.
        let digest: String = sha2::Digest::finalize(hash).iter().map(|b| format!("{b:02x}")).collect();
        if !digest.eq_ignore_ascii_case(spec.sha256) {
            return Err(AppError::Other(format!("download check failed for {} (SHA-256 differs)", spec.file)));
        }
        Ok(())
    })();
    drop(file);
    if let Err(e) = result {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    std::fs::rename(&part, &dest)?;
    emit(total, total);
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Real download of the separation model (`cargo test -- --ignored download_separator`).
    #[test]
    #[ignore]
    fn download_separator() {
        let dir = std::env::temp_dir().join("cybergah-models-test");
        let _ = std::fs::remove_dir_all(&dir);
        let calls = std::cell::Cell::new(0);
        let p = download_to(&dir, &SEPARATOR, |g, t| {
            assert!(g <= t);
            calls.set(calls.get() + 1);
        })
        .unwrap();
        let size = std::fs::metadata(&p).unwrap().len();
        println!("{} bytes, {} progress events", size, calls.get());
        assert!(size > 60_000_000);
        assert!(!p.with_extension("part").exists());
    }
}

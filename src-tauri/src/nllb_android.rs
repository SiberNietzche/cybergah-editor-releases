//! Android stand-in for `nllb.rs`: ONNX Runtime is not bundled on Android yet,
//! so in-app translation reports itself as unavailable.

use crate::error::{AppError, AppResult};
use std::path::Path;

pub const DIR: &str = "nllb-600M-onnx";

pub fn is_model_dir(_dir: &Path) -> bool {
    false
}

pub struct Translator;

impl Translator {
    pub fn load(_dir: &Path) -> AppResult<Self> {
        Err(AppError::Other("Translation is not available on Android yet".into()))
    }

    pub fn translate(&mut self, _texts: &[String], _src: &str, _tgt: &str, _progress: impl FnMut(usize)) -> AppResult<Vec<String>> {
        Err(AppError::Other("Translation is not available on Android yet".into()))
    }
}

//! Android stand-in for `mdx.rs`: ONNX Runtime is not bundled on Android yet,
//! so AI vocal separation reports itself as unavailable.

use crate::error::{AppError, AppResult};
use std::path::Path;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Device {
    Gpu,
    Cpu,
}

pub struct Separator {
    pub device: Device,
}

impl Separator {
    pub fn new(_model: &Path, _allow_gpu: bool) -> AppResult<Self> {
        Err(AppError::Other("AI separation is not available on Android yet".into()))
    }

    pub fn instrumental_stream(
        &mut self,
        _read: impl FnMut(&mut [f32], &mut [f32]) -> AppResult<usize>,
        _write: impl FnMut(&[f32], &[f32], &[f32], &[f32]) -> AppResult<()>,
        _progress: impl FnMut(u64) -> bool,
    ) -> AppResult<()> {
        Err(AppError::Other("AI separation is not available on Android yet".into()))
    }
}

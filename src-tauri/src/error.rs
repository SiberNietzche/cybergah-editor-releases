use serde::Serialize;

/// Errors returned to the frontend. Serialized as `{ code, message }` so the UI
/// can translate known codes and fall back to the raw message otherwise.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("FFmpeg was not found. Install FFmpeg or place ffmpeg (ffmpeg.exe on Windows) next to the application.")]
    FfmpegMissing,
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Invalid data: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Unsupported or unreadable media: {0}")]
    Media(String),
    #[error("Export failed: {0}")]
    Export(String),
    #[error("An export is already running")]
    ExportBusy,
    #[error("{0}")]
    Other(String),
}

impl AppError {
    fn code(&self) -> &'static str {
        match self {
            AppError::FfmpegMissing => "ffmpeg_missing",
            AppError::Io(_) => "io",
            AppError::Json(_) => "invalid_data",
            AppError::Media(_) => "media",
            AppError::Export(_) => "export",
            AppError::ExportBusy => "export_busy",
            AppError::Other(_) => "other",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("AppError", 2)?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;

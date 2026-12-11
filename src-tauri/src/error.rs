use serde::Serialize;
use std::{io, path::PathBuf};

#[derive(Debug, Serialize)]
pub(crate) struct ApiError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
    #[serde(rename = "recoveryPath", skip_serializing_if = "Option::is_none")]
    pub(crate) recovery_path: Option<PathBuf>,
}

impl ApiError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            recovery_path: None,
        }
    }

    pub(crate) fn conflict() -> Self {
        Self::new("conflict", "文件已在外部更改、移动或删除。")
    }
}

impl From<io::Error> for ApiError {
    fn from(error: io::Error) -> Self {
        let code = match error.kind() {
            io::ErrorKind::NotFound => "notFound",
            io::ErrorKind::PermissionDenied => "permission",
            io::ErrorKind::AlreadyExists => "conflict",
            _ => "io",
        };
        Self::new(code, error.to_string())
    }
}

pub(crate) type Result<T> = std::result::Result<T, ApiError>;

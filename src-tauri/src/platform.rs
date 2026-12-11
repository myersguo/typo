use crate::error::{ApiError, Result};
use std::path::Path;

#[cfg(target_os = "macos")]
mod file_association;

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum ExternalAction {
    Open,
    TryDefault,
    Reveal,
}

pub(crate) fn open_in_system(path: &Path, action: ExternalAction) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        if action != ExternalAction::Reveal {
            if let Some(application) = file_association::default_file_app(path) {
                // Both the handler and target are absolute; no shell interprets them.
                let result = std::process::Command::new("/usr/bin/open")
                    .arg("-a")
                    .arg(application)
                    .arg(path)
                    .status()?;
                if result.success() {
                    return Ok(());
                }
            }
        }
        let status = std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(path)
            .status()?;
        if !status.success() {
            return Err(ApiError::new("io", "系统无法打开此文件。"));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, action);
        Err(ApiError::new(
            "unsupported",
            "此平台无法从 typo 打开外部文件。",
        ))
    }
}

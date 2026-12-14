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

pub(crate) fn copy_path_to_clipboard(path: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        use objc2_foundation::NSString;

        let text = path
            .to_str()
            .ok_or_else(|| ApiError::new("encoding", "无法复制非 UTF-8 路径。"))?;
        #[cfg(all(debug_assertions, feature = "native-test"))]
        let capture = if std::env::var("TYPO_TEST_CAPTURE_CLIPBOARD").as_deref() == Ok("1") {
            let state = std::env::var_os("TYPO_TEST_STATE")
                .ok_or_else(|| ApiError::new("permission", "Missing test state directory."))?;
            Some(std::path::PathBuf::from(state).join("clipboard.txt"))
        } else {
            None
        };
        #[cfg(not(all(debug_assertions, feature = "native-test")))]
        let pasteboard = NSPasteboard::generalPasteboard();
        #[cfg(all(debug_assertions, feature = "native-test"))]
        let pasteboard = if capture.is_some() {
            NSPasteboard::pasteboardWithUniqueName()
        } else {
            NSPasteboard::generalPasteboard()
        };
        // AppKit provides this constant for plain-text pasteboard items.
        let string_type = unsafe { NSPasteboardTypeString };
        pasteboard.clearContents();
        if !pasteboard.setString_forType(&NSString::from_str(text), string_type) {
            return Err(ApiError::new("io", "无法将路径复制到剪贴板。"));
        }
        #[cfg(all(debug_assertions, feature = "native-test"))]
        if let Some(capture) = capture {
            let copied = pasteboard
                .stringForType(string_type)
                .ok_or_else(|| ApiError::new("io", "无法读取测试剪贴板。"))?;
            std::fs::write(capture, copied.to_string())?;
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err(ApiError::new("unsupported", "此平台无法复制路径到剪贴板。"))
    }
}

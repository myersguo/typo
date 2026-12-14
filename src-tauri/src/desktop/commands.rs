use crate::{
    codec::Snapshot,
    error::{ApiError, Result},
    platform::copy_path_to_clipboard,
    session::{
        self, AppState, CopyPathTarget, DiscardedDraft, Draft, Opened, RenameResult, Saved,
        Workspace, IMAGE_TYPES,
    },
    storage::{name_for, DirectoryEntry},
};
use serde_json::Value;
use std::path::PathBuf;
use tauri::{
    ipc::{Invoke, Response},
    AppHandle, Emitter, Manager, State, Url, WebviewWindow, Wry,
};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, MessageDialogButtons};

use super::{language_is_chinese, language_label, menu};

fn file_dialog(app: &AppHandle) -> FileDialogBuilder<Wry> {
    let dialog = app.dialog().file();
    match app.get_webview_window("main") {
        Some(window) => dialog.set_parent(&window),
        None => dialog,
    }
}

#[tauri::command]
async fn open_document(app: AppHandle, state: State<'_, AppState>) -> Result<Option<Opened>> {
    let chosen = file_dialog(&app).blocking_pick_file();
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|error| ApiError::new("invalid", error.to_string()))?;
    session::open_selected(&state, &path)
}

#[tauri::command]
async fn open_documents(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<Opened>> {
    let Some(chosen) = file_dialog(&app).blocking_pick_files() else {
        return Ok(Vec::new());
    };
    let mut opened = Vec::new();
    for file in chosen {
        let result = file
            .into_path()
            .map_err(|error| ApiError::new("invalid", error.to_string()))
            .and_then(|path| session::open_selected(&state, &path));
        match result {
            Ok(Some(file)) => opened.push(file),
            Ok(None) => {}
            Err(error) => {
                let _ = app.emit("open_failed", error.message);
            }
        }
    }
    Ok(opened)
}

#[tauri::command]
async fn new_document(state: State<'_, AppState>) -> Result<Opened> {
    session::new_document(&state)
}

#[tauri::command]
async fn open_entry(
    state: State<'_, AppState>,
    workspace_id: String,
    relative: String,
) -> Result<Option<Opened>> {
    session::open_entry(&state, workspace_id, relative)
}

#[tauri::command]
async fn copy_path(
    state: State<'_, AppState>,
    target: CopyPathTarget,
    relative: bool,
) -> Result<()> {
    let path = session::path_for_copy(&state, target, relative)?;
    copy_path_to_clipboard(&path)
}

#[tauri::command]
async fn open_document_link(
    state: State<'_, AppState>,
    document_id: String,
    reference: String,
) -> Result<Option<Opened>> {
    session::open_document_link(&state, document_id, reference)
}

#[tauri::command]
async fn reload_document(state: State<'_, AppState>, document_id: String) -> Result<Opened> {
    session::reload_document(&state, document_id)
}

#[tauri::command]
async fn close_document(state: State<'_, AppState>, document_id: String) -> Result<()> {
    session::close_document(&state, document_id)
}

#[tauri::command]
async fn save_document(
    state: State<'_, AppState>,
    document_id: String,
    snapshot: Snapshot,
    disk_version: Option<String>,
) -> Result<Saved> {
    session::save_document(&state, document_id, snapshot, disk_version)
}

#[tauri::command]
async fn save_document_as(
    app: AppHandle,
    state: State<'_, AppState>,
    document_id: String,
    snapshot: Snapshot,
    disk_version: Option<String>,
) -> Result<Option<Saved>> {
    let (name, markdown) = session::save_as_suggestion(&state, &document_id)?;
    let chosen = file_dialog(&app).set_file_name(&name).blocking_save_file();
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|error| ApiError::new("invalid", error.to_string()))?;
    session::save_document_as(
        &state,
        document_id,
        snapshot,
        disk_version,
        path,
        markdown,
        |path| {
            let chinese = state.chinese();
            let file = name_for(path);
            let message = if chinese {
                format!("要用当前文档替换 {file} 吗？")
            } else {
                format!("Replace {file} with this document?")
            };
            app.dialog()
                .message(message)
                .title(language_label(chinese, "Replace file", "替换文件"))
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show()
        },
    )
}

#[tauri::command]
async fn write_draft(
    state: State<'_, AppState>,
    document_id: String,
    snapshot: Snapshot,
) -> Result<()> {
    session::write_draft(&state, document_id, snapshot)
}

#[tauri::command]
async fn list_drafts(state: State<'_, AppState>) -> Result<Vec<Draft>> {
    session::list_drafts(&state)
}

#[tauri::command]
async fn restore_draft(state: State<'_, AppState>, draft_id: String) -> Result<Opened> {
    session::restore_draft(&state, draft_id)
}

#[tauri::command]
async fn discard_draft(
    state: State<'_, AppState>,
    draft_id: String,
    revision: Option<u64>,
) -> Result<()> {
    session::discard_draft(&state, draft_id, revision)
}

#[tauri::command]
async fn open_workspace(app: AppHandle, state: State<'_, AppState>) -> Result<Option<Workspace>> {
    #[cfg(all(debug_assertions, feature = "native-test"))]
    let fixture_path = std::env::var_os("TYPO_TEST_WORKSPACE")
        .map(|path| -> Result<PathBuf> {
            let state_path = std::env::var_os("TYPO_TEST_STATE")
                .map(PathBuf::from)
                .ok_or_else(|| ApiError::new("permission", "Missing test state directory."))?;
            let scope = state_path
                .parent()
                .ok_or_else(|| ApiError::new("permission", "Invalid test state directory."))?
                .canonicalize()?;
            let fixture = PathBuf::from(path).canonicalize()?;
            if !fixture.starts_with(scope) {
                return Err(ApiError::new(
                    "permission",
                    "Workspace fixture is outside test scope.",
                ));
            }
            Ok(fixture)
        })
        .transpose()?;
    #[cfg(not(all(debug_assertions, feature = "native-test")))]
    let fixture_path: Option<PathBuf> = None;

    let path = if let Some(fixture) = fixture_path {
        fixture
    } else {
        let Some(chosen) = file_dialog(&app).blocking_pick_folder() else {
            return Ok(None);
        };
        chosen
            .into_path()
            .map_err(|error| ApiError::new("invalid", error.to_string()))?
            .canonicalize()?
    };
    session::open_workspace(&state, path).map(Some)
}

#[tauri::command]
async fn list_directory(
    state: State<'_, AppState>,
    workspace_id: String,
    relative: String,
) -> Result<Vec<DirectoryEntry>> {
    session::list_directory(&state, workspace_id, relative)
}

#[tauri::command]
async fn create_entry(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
    parent: String,
    name: String,
    directory: bool,
) -> Result<DirectoryEntry> {
    let entry = session::create_entry(&state, workspace_id, parent, name, directory)?;
    let _ = app.emit("directory_changed", ());
    Ok(entry)
}

#[tauri::command]
async fn rename_entry(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
    relative: String,
    name: String,
) -> Result<RenameResult> {
    let result = session::rename_entry(&state, workspace_id, relative, name)?;
    let _ = app.emit("directory_changed", ());
    Ok(result)
}

#[tauri::command]
async fn read_image(
    state: State<'_, AppState>,
    document_id: String,
    reference: String,
) -> Result<Response> {
    session::read_image(&state, document_id, reference).map(Response::new)
}

#[tauri::command]
async fn import_image(
    app: AppHandle,
    state: State<'_, AppState>,
    document_id: String,
    bytes: Option<Vec<u8>>,
) -> Result<Option<String>> {
    let mut file_name = "image".to_owned();
    let bytes = if let Some(bytes) = bytes {
        bytes
    } else {
        let Some(chosen) = file_dialog(&app)
            .add_filter("图片", IMAGE_TYPES)
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = chosen
            .into_path()
            .map_err(|error| ApiError::new("invalid", error.to_string()))?;
        if let Some(stem) = path.file_stem() {
            file_name = stem.to_string_lossy().into_owned();
        }
        session::load_image(&path.canonicalize()?)?
    };
    session::import_image(&state, document_id, file_name, bytes).map(Some)
}

#[tauri::command]
async fn get_preferences(state: State<'_, AppState>) -> Result<Value> {
    session::get_preferences(&state)
}

#[tauri::command]
async fn set_preferences(state: State<'_, AppState>, preferences: Value) -> Result<()> {
    session::set_preferences(&state, preferences)
}

#[tauri::command]
fn set_language(app: AppHandle, state: State<'_, AppState>, language: String) -> Result<()> {
    let chinese = language_is_chinese(&language);
    if state.chinese() == chinese {
        return Ok(());
    }
    menu::install(&app, chinese).map_err(|error| ApiError::new("io", error.to_string()))?;
    state.set_chinese(chinese);
    Ok(())
}

#[tauri::command]
async fn frontend_ready(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<Opened>> {
    let (files, errors) = session::mark_frontend_ready(&state)?;
    for error in errors {
        let _ = app.emit("open_failed", error);
    }
    Ok(files)
}

#[tauri::command]
fn confirm_exit(app: AppHandle, state: State<'_, AppState>, drafts: Option<Vec<DiscardedDraft>>) {
    session::discard_exit_drafts(&state, drafts);
    state.mark_closing();
    app.exit(0);
}

#[tauri::command]
async fn open_external(url: String) -> Result<()> {
    let url = Url::parse(&url).map_err(|_| ApiError::new("invalid", "链接无效。"))?;
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return Err(ApiError::new("permission", "不支持这种链接。"));
    }
    #[cfg(target_os = "macos")]
    std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .spawn()?;
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TitlebarAction {
    Minimize,
    Zoom,
    None,
}

fn titlebar_action(preference: &str) -> TitlebarAction {
    match preference.trim().to_ascii_lowercase().as_str() {
        "minimize" | "minimise" => TitlebarAction::Minimize,
        "none" | "no action" | "noaction" | "off" => TitlebarAction::None,
        // Tauri's macOS maximize implementation calls NSWindow.zoom
        // and remembers the prior standard frame for the next toggle.
        _ => TitlebarAction::Zoom,
    }
}

#[tauri::command]
async fn titlebar_double_click(window: WebviewWindow) -> Result<()> {
    #[cfg(target_os = "macos")]
    let preference = std::process::Command::new("/usr/bin/defaults")
        .args(["read", "-g", "AppleActionOnDoubleClick"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
        .unwrap_or_default();
    #[cfg(not(target_os = "macos"))]
    let preference = String::new();
    let map_error = |error: tauri::Error| ApiError::new("io", error.to_string());
    match titlebar_action(&preference) {
        TitlebarAction::None => Ok(()),
        TitlebarAction::Minimize => window.minimize().map_err(map_error),
        TitlebarAction::Zoom => {
            if window.is_maximized().map_err(map_error)? {
                window.unmaximize().map_err(map_error)
            } else {
                window.maximize().map_err(map_error)
            }
        }
    }
}

pub(super) fn invoke_handler() -> impl Fn(Invoke<Wry>) -> bool {
    tauri::generate_handler![
        open_document,
        open_documents,
        new_document,
        open_entry,
        copy_path,
        open_document_link,
        reload_document,
        close_document,
        save_document,
        save_document_as,
        write_draft,
        list_drafts,
        restore_draft,
        discard_draft,
        open_workspace,
        list_directory,
        create_entry,
        rename_entry,
        read_image,
        import_image,
        get_preferences,
        set_preferences,
        set_language,
        titlebar_double_click,
        frontend_ready,
        open_external,
        confirm_exit,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_native_titlebar_preferences() {
        assert_eq!(titlebar_action("Minimize\n"), TitlebarAction::Minimize);
        assert_eq!(titlebar_action("None"), TitlebarAction::None);
        assert_eq!(titlebar_action("Zoom"), TitlebarAction::Zoom);
        assert_eq!(titlebar_action("Fill"), TitlebarAction::Zoom);
        assert_eq!(titlebar_action(""), TitlebarAction::Zoom);
    }
}

#[cfg(target_os = "macos")]
use crate::session;
use crate::{session::AppState, storage::read_json, watcher};
use serde_json::Value;
use std::fs;
#[cfg(any(target_os = "macos", all(debug_assertions, feature = "native-test")))]
use std::path::PathBuf;
use tauri::{App, Emitter, Manager, RunEvent, WindowEvent};
#[cfg(target_os = "macos")]
use tauri::{AppHandle, Url};

mod commands;
mod menu;

fn language_label(chinese: bool, en: &'static str, zh: &'static str) -> &'static str {
    if chinese {
        zh
    } else {
        en
    }
}

fn language_is_chinese(language: &str) -> bool {
    language == "zh" || language.starts_with("zh-")
}

fn setup(app: &App) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let app_data = app.path().app_data_dir()?;
    let app_config = app.path().app_config_dir()?;
    #[cfg(all(debug_assertions, feature = "native-test"))]
    let (app_data, app_config) = match std::env::var_os("TYPO_TEST_STATE") {
        Some(path) => {
            let path = PathBuf::from(path);
            (path.join("data"), path.join("config"))
        }
        None => (app_data, app_config),
    };
    let draft_dir = app_data.join("drafts");
    let preferences_file = app_config.join("preferences.json");
    let chinese = read_json::<Value>(&preferences_file)
        .ok()
        .and_then(|preferences| {
            preferences
                .get("language")
                .and_then(Value::as_str)
                .map(language_is_chinese)
        })
        .unwrap_or(false);
    fs::create_dir_all(&draft_dir)?;
    if let Some(parent) = preferences_file.parent() {
        fs::create_dir_all(parent)?;
    }
    let (watches, send, receive) = watcher::channel()?;
    app.manage(AppState::new(
        preferences_file,
        draft_dir,
        chinese,
        watches,
        send,
    ));
    let handle = app.handle().clone();
    watcher::start(receive, move |paths| report_file_changes(&handle, paths));
    menu::install(app.handle(), chinese)?;
    Ok(())
}

fn report_file_changes(app: &AppHandle, paths: Option<&[PathBuf]>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Ok((changed, directory_changed)) = session::observe_file_changes(&state, paths) else {
        return;
    };
    for item in changed {
        let _ = app.emit("document_changed", item);
    }
    if directory_changed {
        let _ = app.emit("directory_changed", ());
    }
}

#[cfg(target_os = "macos")]
fn open_from_system(app: &AppHandle, urls: Vec<Url>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let mut opened = Vec::new();
    let mut errors = Vec::new();
    for url in urls {
        if let Ok(path) = url.to_file_path() {
            match session::open_selected(&state, &path) {
                Ok(Some(result)) => opened.push(result),
                Ok(None) => {}
                Err(error) => errors.push(error.message),
            }
        }
    }
    let Some((opened, errors)) = session::queue_system_open(&state, opened, errors) else {
        return;
    };
    for error in errors {
        let _ = app.emit("open_failed", error);
    }
    for result in opened {
        let _ = app.emit("open_requested", result);
    }
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| setup(app))
        .on_menu_event(|app, event| {
            let action = event.id().as_ref();
            if action == "quit" {
                let _ = app.emit("close_requested", ());
            } else {
                let _ = app.emit("menu_action", action);
            }
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if let Some(state) = window.try_state::<AppState>() {
                    if !state.is_closing() {
                        api.prevent_close();
                        let _ = window.emit("close_requested", ());
                    }
                }
            }
            WindowEvent::Focused(true) => {
                if let Some(state) = window.try_state::<AppState>() {
                    state.request_recheck();
                }
            }
            _ => {}
        })
        .invoke_handler(commands::invoke_handler());

    #[cfg(all(debug_assertions, feature = "native-test"))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

    let app = builder
        .build(tauri::generate_context!())
        .expect("启动 typo");
    // macOS can deliver the initial document before Tauri has run setup.
    #[cfg(target_os = "macos")]
    let mut early_documents: Vec<Url> = std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .filter_map(|path| Url::from_file_path(path.canonicalize().ok()?).ok())
        .collect();
    app.run(move |app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            if app.try_state::<AppState>().is_some() {
                open_from_system(app, urls);
            } else {
                early_documents.extend(urls);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Ready if !early_documents.is_empty() => {
            open_from_system(app, std::mem::take(&mut early_documents));
        }
        RunEvent::ExitRequested { api, .. } => {
            if let Some(state) = app.try_state::<AppState>() {
                if !state.is_closing() {
                    api.prevent_exit();
                    let _ = app.emit("close_requested", ());
                }
            }
        }
        _ => {}
    });
}

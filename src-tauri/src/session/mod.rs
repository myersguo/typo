mod drafts;
mod file_changes;
mod resources;
mod workspace;

#[cfg(test)]
mod tests;

pub(crate) use drafts::{
    discard_draft, discard_exit_drafts, list_drafts, restore_draft, write_draft, DiscardedDraft,
    Draft,
};
pub(crate) use file_changes::observe_file_changes;
pub(crate) use resources::{import_image, load_image, open_document_link, read_image, IMAGE_TYPES};
pub(crate) use workspace::{
    create_entry, list_directory, open_entry, open_workspace, path_for_copy, rename_entry,
    CopyPathTarget, RenameResult, Workspace,
};

use crate::{
    codec::Snapshot,
    error::{ApiError, Result},
    platform::{open_in_system, ExternalAction},
    storage::{
        check_open_binding, current_version, document_kind, extension, file_version, is_markdown,
        name_for, open_absolute, read_json, write_document, write_json, BoundPath, FileKind,
        MAX_EDITOR_BYTES,
    },
    watcher::{FileEvent, Watches},
};
use drafts::remove_draft;
use resources::image_extension;
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex, MutexGuard,
    },
};
use uuid::Uuid;

#[derive(Clone)]
struct Document {
    id: String,
    name: String,
    path: Option<BoundPath>,
    disk_version: Option<String>,
    revision: u64,
    draft_id: String,
    observed: Option<Option<String>>,
}

impl Document {
    fn apply_file_observation(
        &mut self,
        bound: &BoundPath,
        version: Option<&str>,
        revision: u64,
        observed: Option<String>,
    ) -> bool {
        if self.path.as_ref() != Some(bound)
            || self.disk_version.as_deref() != version
            || self.revision != revision
        {
            return false;
        }
        if observed == self.disk_version {
            self.observed = None;
        } else if self.observed.as_ref() != Some(&observed) {
            self.observed = Some(observed);
            return true;
        }
        false
    }

    fn create(name: String, path: Option<BoundPath>, disk_version: Option<String>) -> Self {
        let id = Uuid::new_v4().to_string();
        Self {
            draft_id: id.clone(),
            id,
            name,
            path,
            disk_version,
            revision: 0,
            observed: None,
        }
    }

    fn kind(&self) -> FileKind {
        document_kind(Path::new(&self.name))
    }

    fn opened(&self, snapshot: Snapshot, restored: bool) -> Opened {
        Opened {
            document_id: self.id.clone(),
            name: self.name.clone(),
            kind: self.kind(),
            path: self.path.as_ref().map(|bound| bound.selected.clone()),
            disk_version: self.disk_version.clone(),
            snapshot,
            draft_id: self.draft_id.clone(),
            restored,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Opened {
    document_id: String,
    name: String,
    kind: FileKind,
    path: Option<PathBuf>,
    #[serde(flatten)]
    snapshot: Snapshot,
    disk_version: Option<String>,
    draft_id: String,
    restored: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Saved {
    name: String,
    kind: FileKind,
    path: PathBuf,
    disk_version: String,
    revision: u64,
}

struct Inner {
    documents: HashMap<String, Document>,
    workspaces: HashMap<String, PathBuf>,
    draft_floor: HashMap<String, u64>,
    watches: Watches,
    preferences_file: PathBuf,
    draft_dir: PathBuf,
    ready: bool,
    pending_open: Vec<Opened>,
    pending_open_errors: Vec<String>,
}

pub(crate) struct AppState {
    inner: Mutex<Inner>,
    closing: AtomicBool,
    chinese: AtomicBool,
    file_events: mpsc::Sender<FileEvent>,
}

impl AppState {
    pub(crate) fn new(
        preferences_file: PathBuf,
        draft_dir: PathBuf,
        chinese: bool,
        watches: Watches,
        file_events: mpsc::Sender<FileEvent>,
    ) -> Self {
        Self {
            inner: Mutex::new(Inner {
                documents: HashMap::new(),
                workspaces: HashMap::new(),
                draft_floor: HashMap::new(),
                watches,
                preferences_file,
                draft_dir,
                ready: false,
                pending_open: Vec::new(),
                pending_open_errors: Vec::new(),
            }),
            closing: AtomicBool::new(false),
            chinese: AtomicBool::new(chinese),
            file_events,
        }
    }

    pub(crate) fn is_closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }

    pub(crate) fn mark_closing(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }

    pub(crate) fn chinese(&self) -> bool {
        self.chinese.load(Ordering::Relaxed)
    }

    pub(crate) fn set_chinese(&self, chinese: bool) {
        self.chinese.store(chinese, Ordering::Relaxed);
    }

    pub(crate) fn request_recheck(&self) {
        let _ = self.file_events.send(None);
    }

    fn lock(&self) -> Result<MutexGuard<'_, Inner>> {
        self.inner
            .lock()
            .map_err(|_| ApiError::new("io", "无法获取应用状态。"))
    }
}

fn is_editor_text(bytes: &[u8], sample: bool) -> bool {
    if bytes
        .iter()
        .any(|byte| matches!(byte, 0..=8 | 14..=31 | 127))
    {
        return false;
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(error) => sample && error.error_len().is_none(),
    }
}

fn executable_signature(head: &[u8]) -> bool {
    let head = head.strip_prefix(b"\xef\xbb\xbf").unwrap_or(head);
    head.starts_with(b"#!")
        || head.starts_with(b"MZ")
        || head.starts_with(b"\x7fELF")
        || head.starts_with(b"\0asm")
        || head.starts_with(b"xar!")
        || head.starts_with(b"book")
        || head.starts_with(b"alis")
        || matches!(
            head.get(..4),
            Some(
                b"\xfe\xed\xfa\xce"
                    | b"\xce\xfa\xed\xfe"
                    | b"\xfe\xed\xfa\xcf"
                    | b"\xcf\xfa\xed\xfe"
                    | b"\xca\xfe\xba\xbe"
                    | b"\xbe\xba\xfe\xca"
                    | b"\xca\xfe\xba\xbf"
                    | b"\xbf\xba\xfe\xca"
            )
        )
}

fn blocked_external_extension(ext: &str) -> bool {
    matches!(
        ext,
        "app"
            | "appex"
            | "action"
            | "workflow"
            | "shortcut"
            | "scpt"
            | "scptd"
            | "applescript"
            | "osax"
            | "command"
            | "terminal"
            | "inetloc"
            | "webloc"
            | "url"
            | "alias"
            | "desktop"
            | "lnk"
            | "bat"
            | "cmd"
            | "ps1"
            | "vbs"
            | "js"
            | "jse"
            | "wsf"
            | "hta"
            | "sh"
            | "fish"
            | "zsh"
            | "bash"
            | "exe"
            | "com"
            | "dll"
            | "so"
            | "dylib"
            | "wasm"
            | "class"
            | "jar"
            | "pkg"
            | "mpkg"
            | "msi"
            | "xip"
            | "dmg"
            | "iso"
            | "img"
            | "sparseimage"
            | "sparsebundle"
            | "mobileconfig"
            | "zip"
            | "gz"
            | "tgz"
            | "bz2"
            | "xz"
            | "tar"
            | "7z"
            | "rar"
            | "sit"
            | "sitx"
            | "cpio"
            | "deb"
            | "rpm"
    )
}

fn external_action(path: &Path, head: &[u8], executable: bool) -> ExternalAction {
    let ext = extension(path);
    if executable || executable_signature(head) || blocked_external_extension(&ext) {
        return ExternalAction::Reveal;
    }
    // A known format with a bad signature is never handed to the system.
    let supported = match ext.as_str() {
        "pdf" => head.starts_with(b"%PDF-"),
        "png" | "jpg" | "jpeg" | "gif" | "webp" => image_extension(head).is_some(),
        "tif" | "tiff" => head.starts_with(b"II*\0") || head.starts_with(b"MM\0*"),
        "bmp" => head.starts_with(b"BM"),
        "heic" | "avif" | "mp4" | "m4a" | "mov" => head.get(4..8) == Some(b"ftyp"),
        "mp3" => {
            head.starts_with(b"ID3") || matches!(head, [0xff, next, ..] if next & 0xe0 == 0xe0)
        }
        "wav" => head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WAVE"),
        "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "epub" | "pages" | "numbers" | "key" => {
            head.starts_with(b"PK\x03\x04")
        }
        "doc" | "xls" | "ppt" => head.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
        "" => return ExternalAction::Reveal,
        _ => {
            // Avoid implicitly unpacking or mounting disguised archives.
            let archive = head.starts_with(b"PK\x03\x04")
                || head.starts_with(b"PK\x05\x06")
                || head.starts_with(b"\x1f\x8b\x08")
                || head.starts_with(b"BZh")
                || head.starts_with(b"\xfd7zXZ\0")
                || head.starts_with(b"7z\xbc\xaf\x27\x1c")
                || head.starts_with(b"Rar!\x1a\x07")
                || head.get(257..262) == Some(b"ustar");
            return if archive {
                ExternalAction::Reveal
            } else {
                ExternalAction::TryDefault
            };
        }
    };
    if supported {
        ExternalAction::Open
    } else {
        ExternalAction::Reveal
    }
}

enum OpenCandidate {
    Text {
        bound: BoundPath,
        disk_version: String,
        snapshot: Snapshot,
    },
    External {
        bound: BoundPath,
        action: ExternalAction,
    },
}

fn read_open_candidate(path: &Path) -> Result<OpenCandidate> {
    read_bound_candidate(BoundPath::existing(path)?)
}

fn read_bound_candidate(bound: BoundPath) -> Result<OpenCandidate> {
    let mut file = open_absolute(&bound.target, false)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(ApiError::new("invalid", "请选择普通文件。"));
    }
    let mut head = Vec::with_capacity(4096);
    (&mut file).take(4096).read_to_end(&mut head)?;
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    let action = external_action(&bound.target, &head, executable);
    let markdown = is_markdown(&bound.selected);
    if metadata.len() > MAX_EDITOR_BYTES || action == ExternalAction::Open {
        return Ok(OpenCandidate::External { bound, action });
    }
    if !is_editor_text(&head, true) {
        if markdown {
            return Err(ApiError::new(
                "encoding",
                "Markdown 文件须采用 UTF-8 文本编码。",
            ));
        }
        return Ok(OpenCandidate::External { bound, action });
    }
    let mut bytes = head;
    let limit = MAX_EDITOR_BYTES + 1 - bytes.len() as u64;
    (&mut file).take(limit).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_EDITOR_BYTES {
        return Ok(OpenCandidate::External { bound, action });
    }
    if !is_editor_text(&bytes, false) {
        if markdown {
            return Err(ApiError::new(
                "encoding",
                "Markdown 文件须采用 UTF-8 文本编码。",
            ));
        }
        return Ok(OpenCandidate::External { bound, action });
    }
    let snapshot = Snapshot::decode(&bytes)?;
    let version = file_version(&bytes, &metadata);
    Ok(OpenCandidate::Text {
        bound,
        disk_version: version,
        snapshot,
    })
}

fn add_document(
    inner: &mut Inner,
    bound: BoundPath,
    disk_version: String,
    snapshot: Snapshot,
    replace: bool,
) -> Opened {
    if !replace {
        if let Some(existing) = inner.documents.values().find(|document| {
            document
                .path
                .as_ref()
                .is_some_and(|path| path.target == bound.target)
        }) {
            return existing.opened(snapshot, false);
        }
    }
    let name = name_for(&bound.selected);
    let document = Document::create(name, Some(bound), Some(disk_version));
    let opened = document.opened(snapshot, false);
    inner.documents.insert(document.id.clone(), document);
    refresh_watches(inner);
    opened
}

pub(crate) fn open_selected(state: &AppState, path: &Path) -> Result<Option<Opened>> {
    open_candidate(state, read_open_candidate(path)?)
}

fn open_candidate(state: &AppState, candidate: OpenCandidate) -> Result<Option<Opened>> {
    match candidate {
        OpenCandidate::Text {
            bound,
            disk_version,
            snapshot,
        } => {
            let mut inner = state.lock()?;
            check_open_binding(&bound, &disk_version)?;
            Ok(Some(add_document(
                &mut inner,
                bound,
                disk_version,
                snapshot,
                false,
            )))
        }
        OpenCandidate::External { bound, action } => {
            bound.check_location()?;
            open_in_system(&bound.target, action)?;
            Ok(None)
        }
    }
}

fn document<'a>(inner: &'a Inner, id: &str) -> Result<&'a Document> {
    inner
        .documents
        .get(id)
        .ok_or_else(|| ApiError::new("notFound", "文档会话已关闭。"))
}

pub(crate) fn mark_frontend_ready(state: &AppState) -> Result<(Vec<Opened>, Vec<String>)> {
    let mut inner = state.lock()?;
    inner.ready = true;
    Ok((
        std::mem::take(&mut inner.pending_open),
        std::mem::take(&mut inner.pending_open_errors),
    ))
}

pub(crate) fn queue_system_open(
    state: &AppState,
    files: Vec<Opened>,
    errors: Vec<String>,
) -> Option<(Vec<Opened>, Vec<String>)> {
    let mut inner = state.lock().ok()?;
    if !inner.ready {
        inner.pending_open.extend(files);
        inner.pending_open_errors.extend(errors);
        return None;
    }
    Some((files, errors))
}

fn refresh_watches(inner: &mut Inner) {
    inner.watches.refresh(
        inner.documents.values().filter_map(|doc| doc.path.as_ref()),
        inner.workspaces.values(),
    );
}

pub(crate) fn new_document(state: &AppState) -> Result<Opened> {
    let name = if state.chinese() {
        "未命名.md"
    } else {
        "Untitled.md"
    };
    let document = Document::create(name.into(), None, None);
    let opened = document.opened(Snapshot::decode(b"")?, false);
    state
        .lock()?
        .documents
        .insert(document.id.clone(), document);
    Ok(opened)
}

pub(crate) fn reload_document(state: &AppState, document_id: String) -> Result<Opened> {
    let path = {
        let inner = state.lock()?;
        document(&inner, &document_id)?
            .path
            .as_ref()
            .ok_or_else(|| ApiError::new("notFound", "文档尚未保存。"))?
            .selected
            .clone()
    };
    let OpenCandidate::Text {
        bound,
        disk_version,
        snapshot,
    } = read_open_candidate(&path)?
    else {
        return Err(ApiError::new(
            "encoding",
            "文件已不再是可编辑的 UTF-8 文本。",
        ));
    };
    let mut inner = state.lock()?;
    check_open_binding(&bound, &disk_version)?;
    Ok(add_document(
        &mut inner,
        bound,
        disk_version,
        snapshot,
        true,
    ))
}

pub(crate) fn close_document(state: &AppState, document_id: String) -> Result<()> {
    let mut inner = state.lock()?;
    inner.documents.remove(&document_id);
    refresh_watches(&mut inner);
    Ok(())
}

pub(crate) fn save_document(
    state: &AppState,
    document_id: String,
    snapshot: Snapshot,
    disk_version: Option<String>,
) -> Result<Saved> {
    let mut inner = state.lock()?;
    let doc = document(&inner, &document_id)?;
    let target = doc
        .path
        .clone()
        .ok_or_else(|| ApiError::new("needsSaveAs", "先选择保存位置。"))?;
    if disk_version != doc.disk_version || snapshot.revision < doc.revision {
        return Err(ApiError::conflict());
    }
    commit(&mut inner, &document_id, snapshot, target, disk_version)
}

pub(crate) fn save_as_suggestion(state: &AppState, document_id: &str) -> Result<(String, bool)> {
    let inner = state.lock()?;
    let doc = document(&inner, document_id)?;
    Ok((doc.name.clone(), doc.kind() == FileKind::Markdown))
}

pub(crate) fn save_document_as(
    state: &AppState,
    document_id: String,
    snapshot: Snapshot,
    disk_version: Option<String>,
    mut path: PathBuf,
    markdown: bool,
    confirm_replace: impl FnOnce(&Path) -> bool,
) -> Result<Option<Saved>> {
    let appended_extension = markdown
        && path.extension().is_none()
        && path
            .file_name()
            .is_some_and(|name| !name.to_string_lossy().starts_with('.'));
    if appended_extension {
        path.set_extension("md");
    }
    let bound = BoundPath::save_target(&path)?;
    let same_target = {
        let inner = state.lock()?;
        document(&inner, &document_id)?
            .path
            .as_ref()
            .is_some_and(|path| path.target == bound.target)
    };
    let expected = if same_target {
        disk_version.clone()
    } else {
        let version = current_version(&bound.target)?;
        if version.is_some() && !appended_extension {
            if !confirm_replace(&path) {
                return Ok(None);
            }
            version
        } else {
            // A newly created target or one with an automatically appended
            // extension must commit without overwriting another writer.
            None
        }
    };
    let mut inner = state.lock()?;
    let doc = document(&inner, &document_id)?;
    if doc.disk_version != disk_version || doc.revision > snapshot.revision {
        return Err(ApiError::conflict());
    }
    if inner.documents.values().any(|other| {
        other.id != document_id
            && other
                .path
                .as_ref()
                .is_some_and(|path| path.target == bound.target)
    }) {
        return Err(ApiError::new("conflict", "目标已在 typo 中打开。"));
    }
    commit(&mut inner, &document_id, snapshot, bound, expected).map(Some)
}

fn commit(
    inner: &mut Inner,
    id: &str,
    snapshot: Snapshot,
    target: BoundPath,
    expected: Option<String>,
) -> Result<Saved> {
    let bytes = snapshot.encode()?;
    let disk_version = write_document(&target, expected.as_deref(), &bytes)?;
    let doc = inner
        .documents
        .get_mut(id)
        .ok_or_else(|| ApiError::new("notFound", "文档会话已关闭。"))?;
    doc.name = name_for(&target.selected);
    doc.path = Some(target.clone());
    doc.disk_version = Some(disk_version.clone());
    doc.revision = snapshot.revision;
    doc.observed = None;

    let draft_id = doc.draft_id.clone();
    let saved = Saved {
        name: doc.name.clone(),
        kind: doc.kind(),
        path: target.selected,
        disk_version,
        revision: snapshot.revision,
    };

    // A failed draft cleanup cannot undo the original file commit.
    let _ = remove_draft(inner, &draft_id, Some(snapshot.revision));
    refresh_watches(inner);
    Ok(saved)
}

pub(crate) fn get_preferences(state: &AppState) -> Result<Value> {
    match read_json(&state.lock()?.preferences_file) {
        Ok(value) => Ok(value),
        Err(error) if matches!(error.code, "notFound" | "invalid") => {
            Ok(Value::Object(Default::default()))
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn set_preferences(state: &AppState, preferences: Value) -> Result<()> {
    if !preferences.is_object() || preferences.to_string().len() > 16 * 1024 {
        return Err(ApiError::new("invalid", "偏好设置无效。"));
    }
    write_json(&state.lock()?.preferences_file, &preferences)
}

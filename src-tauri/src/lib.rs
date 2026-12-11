use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex, MutexGuard,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    ipc::Response,
    menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    App, AppHandle, Emitter, Manager, RunEvent, State, Url, WebviewWindow, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, MessageDialogButtons};
use tempfile::{NamedTempFile, TempDir};
use uuid::Uuid;

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_EDITOR_BYTES: u64 = 32 * 1024 * 1024;
const IMAGE_TYPES: &[&str] = &["png", "jpg", "jpeg", "gif", "webp"];
const MARKDOWN_TYPES: &[&str] = &["md", "markdown"];

#[derive(Debug, Serialize)]
struct ApiError {
    code: &'static str,
    message: String,
    #[serde(rename = "recoveryPath", skip_serializing_if = "Option::is_none")]
    recovery_path: Option<PathBuf>,
}

impl ApiError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            recovery_path: None,
        }
    }

    fn conflict() -> Self {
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

type Result<T> = std::result::Result<T, ApiError>;

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
enum LineEnding {
    Lf,
    Crlf,
    Cr,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    revision: u64,
    text: String,
    bom: bool,
    line_endings: Vec<LineEnding>,
}

impl Snapshot {
    fn decode(bytes: &[u8]) -> Result<Self> {
        let (bom, bytes) = match bytes.strip_prefix(b"\xef\xbb\xbf") {
            Some(bytes) => (true, bytes),
            None => (false, bytes),
        };
        let source = std::str::from_utf8(bytes)
            .map_err(|_| ApiError::new("encoding", "文件不是 UTF-8 编码。"))?;
        let mut text = String::with_capacity(source.len());
        let mut line_endings = Vec::new();
        let mut last = 0;
        let mut at = 0;

        while at < bytes.len() {
            let (ending, length) = match bytes[at] {
                b'\r' if bytes.get(at + 1) == Some(&b'\n') => (LineEnding::Crlf, 2),
                b'\r' => (LineEnding::Cr, 1),
                b'\n' => (LineEnding::Lf, 1),
                _ => {
                    at += 1;
                    continue;
                }
            };
            text.push_str(&source[last..at]);
            text.push('\n');
            line_endings.push(ending);
            at += length;
            last = at;
        }
        text.push_str(&source[last..]);

        Ok(Self {
            revision: 0,
            text,
            bom,
            line_endings,
        })
    }

    fn validate(&self) -> Result<()> {
        if self.text.contains('\r')
            || self.text.bytes().filter(|&byte| byte == b'\n').count() != self.line_endings.len()
        {
            return Err(ApiError::new("invalid", "正文与行尾记录不一致。"));
        }
        Ok(())
    }

    fn encode(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let mut bytes = Vec::with_capacity(self.text.len() + 3);
        if self.bom {
            bytes.extend_from_slice(b"\xef\xbb\xbf");
        }
        let mut lines = self.text.split('\n');
        let mut previous = None;
        for ending in &self.line_endings {
            let line = lines.next().unwrap_or_default();
            bytes.extend_from_slice(line.as_bytes());
            bytes.extend_from_slice(match ending {
                // CR followed immediately by LF is decoded as one CRLF. Use
                // CR followed by CRLF to retain both logical line breaks.
                LineEnding::Lf if line.is_empty() && previous == Some(&LineEnding::Cr) => b"\r\n",
                LineEnding::Lf => b"\n",
                LineEnding::Crlf => b"\r\n",
                LineEnding::Cr => b"\r",
            });
            previous = Some(ending);
        }
        bytes.extend_from_slice(lines.next().unwrap_or_default().as_bytes());
        Ok(bytes)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct BoundPath {
    selected: PathBuf,
    target: PathBuf,
    #[serde(default)]
    asset_root: PathBuf,
}

impl BoundPath {
    fn existing(path: &Path) -> Result<Self> {
        let target = path.canonicalize()?;
        if !target.is_file() {
            return Err(ApiError::new("invalid", "请选择普通文件。"));
        }
        Ok(Self {
            selected: path.into(),
            target,
            asset_root: Self::canonical_parent(path)?,
        })
    }

    fn save_target(path: &Path) -> Result<Self> {
        match Self::existing(path) {
            Ok(bound) => Ok(bound),
            Err(error) if error.code == "notFound" && !path.is_symlink() => {
                let parent = path
                    .parent()
                    .ok_or_else(|| ApiError::new("invalid", "无法确定保存目录。"))?
                    .canonicalize()?;
                let name = path
                    .file_name()
                    .ok_or_else(|| ApiError::new("invalid", "缺少文件名。"))?;
                Ok(Self {
                    selected: path.into(),
                    target: parent.join(name),
                    asset_root: parent,
                })
            }
            Err(error) => Err(error),
        }
    }

    fn canonical_parent(path: &Path) -> Result<PathBuf> {
        Ok(path
            .parent()
            .ok_or_else(|| ApiError::new("invalid", "无法确定文件目录。"))?
            .canonicalize()?)
    }

    fn checked_asset_root(&self) -> Result<PathBuf> {
        self.check_location()?;
        let current = Self::canonical_parent(&self.selected)?;
        if self.asset_root.as_os_str().is_empty() || current == self.asset_root {
            return Ok(current);
        }
        Err(ApiError::conflict())
    }

    fn check_location(&self) -> Result<()> {
        match Self::save_target(&self.selected) {
            Ok(current) if current.target == self.target => Ok(()),
            _ => Err(ApiError::conflict()),
        }
    }
}

struct DiskContent {
    bytes: Vec<u8>,
    version: String,
    file: File,
    metadata: Metadata,
}

#[cfg(unix)]
fn file_identity(metadata: &Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    format!("{}:{}:", metadata.dev(), metadata.ino())
}

fn version_for_hash(hash: impl std::fmt::LowerHex, metadata: &Metadata) -> String {
    #[cfg(unix)]
    let identity = file_identity(metadata);
    #[cfg(not(unix))]
    let identity = String::new();
    format!("{identity}{hash:x}")
}

fn file_version(bytes: &[u8], metadata: &Metadata) -> String {
    version_for_hash(Sha256::digest(bytes), metadata)
}

fn file_too_large() -> ApiError {
    ApiError::new("tooLarge", "This file exceeds the 32 MiB editing limit.")
}

fn open_editor_file(path: &Path) -> Result<(File, Metadata)> {
    let file = open_absolute(path, false)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(ApiError::new("invalid", "路径不是普通文件。"));
    }
    if metadata.len() > MAX_EDITOR_BYTES {
        return Err(file_too_large());
    }
    Ok((file, metadata))
}

fn read_disk(path: &Path) -> Result<DiskContent> {
    let (mut file, metadata) = open_editor_file(path)?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_EDITOR_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_EDITOR_BYTES {
        return Err(file_too_large());
    }
    let version = file_version(&bytes, &metadata);
    Ok(DiskContent {
        bytes,
        version,
        file,
        metadata,
    })
}

fn current_version(path: &Path) -> Result<Option<String>> {
    let (file, metadata) = match open_editor_file(path) {
        Ok(opened) => opened,
        Err(error) if error.code == "notFound" => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut reader = file.take(MAX_EDITOR_BYTES + 1);
    let mut buffer = [0; 64 * 1024];
    let mut digest = Sha256::new();
    loop {
        let size = reader.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        digest.update(&buffer[..size]);
    }
    if reader.limit() == 0 {
        return Err(file_too_large());
    }
    Ok(Some(version_for_hash(digest.finalize(), &metadata)))
}

#[cfg(unix)]
fn open_absolute(path: &Path, directory: bool) -> io::Result<File> {
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::ffi::OsStrExt,
        },
    };

    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected absolute path",
        ));
    }
    let mut file = File::open("/")?;
    let mut components = path.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            if matches!(component, Component::RootDir) {
                continue;
            }
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid path component",
            ));
        };
        let name = CString::new(name.as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid file name"))?;
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
        if directory || components.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        }
        // Resolve one component at a time relative to its already opened directory.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        file = unsafe { File::from_raw_fd(fd) };
    }
    Ok(file)
}

#[cfg(not(unix))]
fn open_absolute(path: &Path, _: bool) -> io::Result<File> {
    File::open(path)
}

fn apply_metadata(source: &DiskContent, target: &File) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;

        // Preserve Finder metadata and ACLs alongside POSIX permissions.
        let result = unsafe {
            libc::fcopyfile(
                source.file.as_raw_fd(),
                target.as_raw_fd(),
                std::ptr::null_mut(),
                libc::COPYFILE_METADATA,
            )
        };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    target.set_permissions(source.metadata.permissions())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn exchange_save_paths(first: &Path, second: &Path) -> io::Result<()> {
    use std::{
        ffi::CString,
        os::{fd::AsRawFd, unix::ffi::OsStrExt},
    };

    let open_entry = |path: &Path| -> io::Result<(File, CString)> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected a file path",
            ));
        };
        let name = CString::new(name.as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid file name"))?;
        Ok((open_absolute(parent, true)?, name))
    };
    let (first_dir, first_name) = open_entry(first)?;
    let (second_dir, second_name) = open_entry(second)?;
    #[cfg(target_os = "macos")]
    let result = unsafe {
        libc::renameatx_np(
            first_dir.as_raw_fd(),
            first_name.as_ptr(),
            second_dir.as_raw_fd(),
            second_name.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            first_dir.as_raw_fd(),
            first_name.as_ptr(),
            second_dir.as_raw_fd(),
            second_name.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn exchange_save_paths(_first: &Path, _second: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "atomic file exchange is not available",
    ))
}

fn exchange_checked(
    stage: TempDir,
    staged: &Path,
    target: &Path,
    expected: &str,
    new_version: &str,
) -> Result<()> {
    exchange_save_paths(staged, target).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => ApiError::conflict(),
        io::ErrorKind::Unsupported => ApiError::new(
            "unsupported",
            "This filesystem does not support a safe overwrite. Save to a new file instead.",
        ),
        _ => error.into(),
    })?;

    // The replacement changed the two names atomically. Verify the exact
    // displaced object, not a second lookup at the old document path.
    if current_version(staged).is_ok_and(|version| version.as_deref() == Some(expected)) {
        return Ok(());
    }

    // Restore the displaced object if we still see our replacement at the
    // document path. A concurrent write after this check is preserved too:
    // whether or not this swap succeeds, keep whichever object is now staged.
    if current_version(target).is_ok_and(|version| version.as_deref() == Some(new_version)) {
        let _ = exchange_save_paths(staged, target);
    }
    let recovery_dir = stage.keep();
    let mut error = ApiError::conflict();
    error.recovery_path = Some(recovery_dir.join(staged.file_name().unwrap_or_default()));
    Err(error)
}

fn write_document(bound: &BoundPath, expected: Option<&str>, bytes: &[u8]) -> Result<String> {
    if bytes.len() as u64 > MAX_EDITOR_BYTES {
        return Err(file_too_large());
    }
    bound.check_location()?;
    let parent = bound
        .target
        .parent()
        .ok_or_else(|| ApiError::new("invalid", "无法确定保存目录。"))?;
    let version = if let Some(expected) = expected {
        let source = match read_disk(&bound.target) {
            Ok(source) if source.version == expected => source,
            Ok(_) => return Err(ApiError::conflict()),
            Err(error) if matches!(error.code, "notFound" | "tooLarge") => {
                return Err(ApiError::conflict());
            }
            Err(error) => return Err(error),
        };
        if source.bytes == bytes {
            return Ok(source.version);
        }
        // Isolate the staging name so it cannot collide with a user's files.
        let stage = tempfile::Builder::new()
            .prefix(".typo-save-")
            .tempdir_in(parent)?;
        let staged = stage
            .path()
            .join(bound.target.file_name().unwrap_or_default());
        let mut replacement = File::create(&staged)?;
        replacement.write_all(bytes)?;
        apply_metadata(&source, &replacement)?;
        replacement.sync_all()?;
        let version = file_version(bytes, &replacement.metadata()?);
        bound.check_location()?;
        exchange_checked(stage, &staged, &bound.target, expected, &version)?;
        version
    } else {
        let mut temp = NamedTempFile::new_in(parent)?;
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        bound.check_location()?;
        let committed = temp
            .persist_noclobber(&bound.target)
            .map_err(|error| ApiError::from(error.error))?;
        file_version(bytes, &committed.metadata()?)
    };
    #[cfg(unix)]
    if let Ok(directory) = open_absolute(parent, true) {
        // Some mounted filesystems reject directory fsync even after rename.
        let _ = directory.sync_all();
    }
    Ok(version)
}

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
struct Opened {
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
struct Saved {
    name: String,
    kind: FileKind,
    path: PathBuf,
    disk_version: String,
    revision: u64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredDraft {
    id: String,
    name: String,
    updated: u64,
    path: Option<BoundPath>,
    disk_version: Option<String>,
    snapshot: Snapshot,
}

#[derive(Serialize)]
struct Draft {
    id: String,
    name: String,
    updated: u64,
}

#[derive(Serialize)]
struct Workspace {
    id: String,
    name: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum FileKind {
    Markdown,
    Text,
    Image,
    Pdf,
    Binary,
    Directory,
}

#[derive(Debug, Serialize)]
struct DirectoryEntry {
    name: String,
    relative: String,
    directory: bool,
    kind: FileKind,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RenamedDocument {
    document_id: String,
    name: String,
    kind: FileKind,
    path: PathBuf,
    disk_version: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RenameResult {
    entry: DirectoryEntry,
    documents: Vec<RenamedDocument>,
    draft_warning: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentChanged {
    document_id: String,
}

struct Inner {
    documents: HashMap<String, Document>,
    workspaces: HashMap<String, PathBuf>,
    draft_floor: HashMap<String, u64>,
    watcher: RecommendedWatcher,
    watched: HashMap<PathBuf, RecursiveMode>,
    preferences_file: PathBuf,
    draft_dir: PathBuf,
    ready: bool,
    pending_open: Vec<Opened>,
    pending_open_errors: Vec<String>,
}

struct AppState {
    inner: Mutex<Inner>,
    closing: AtomicBool,
    chinese: AtomicBool,
    file_events: mpsc::Sender<Option<Vec<PathBuf>>>,
}

impl AppState {
    fn lock(&self) -> Result<MutexGuard<'_, Inner>> {
        self.inner
            .lock()
            .map_err(|_| ApiError::new("io", "无法获取应用状态。"))
    }
}

fn name_for(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            MARKDOWN_TYPES
                .iter()
                .any(|kind| kind.eq_ignore_ascii_case(extension))
        })
}

fn document_kind(path: &Path) -> FileKind {
    if is_markdown(path) {
        FileKind::Markdown
    } else {
        FileKind::Text
    }
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn entry_kind(path: &Path, directory: bool) -> FileKind {
    if directory {
        return FileKind::Directory;
    }
    if is_markdown(path) {
        return FileKind::Markdown;
    }
    match extension(path).as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "tif" | "tiff" | "heic" | "bmp"
        | "ico" => FileKind::Image,
        "pdf" => FileKind::Pdf,
        "zip" | "gz" | "tar" | "7z" | "rar" | "dmg" | "pkg" | "bin" | "exe" | "o" | "a"
        | "dylib" | "so" | "db" | "sqlite" | "wasm" | "doc" | "docx" | "ppt" | "pptx" | "xls"
        | "xlsx" | "pages" | "numbers" | "key" | "mp3" | "mp4" | "mov" | "wav" => FileKind::Binary,
        _ => FileKind::Text,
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

#[derive(Debug, Eq, PartialEq)]
enum ExternalAction {
    Open,
    TryDefault,
    Reveal,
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

#[cfg(target_os = "macos")]
mod file_association {
    use std::{
        ffi::c_void,
        os::unix::ffi::OsStrExt,
        path::{Path, PathBuf},
        ptr,
    };

    type CfObject = *const c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: CfObject,
            bytes: *const u8,
            length: isize,
            is_directory: u8,
        ) -> CfObject;
        fn CFURLGetFileSystemRepresentation(
            url: CfObject,
            resolve: u8,
            buffer: *mut u8,
            max_length: isize,
        ) -> u8;
        fn CFBundleCreate(allocator: CfObject, url: CfObject) -> CfObject;
        fn CFBundleGetIdentifier(bundle: CfObject) -> CfObject;
        fn CFStringGetCString(
            string: CfObject,
            buffer: *mut u8,
            max_length: isize,
            encoding: u32,
        ) -> u8;
        fn CFRelease(object: CfObject);
    }

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyDefaultApplicationURLForURL(
            url: CfObject,
            roles: u32,
            error: *mut CfObject,
        ) -> CfObject;
    }

    struct Owned(CfObject);

    impl Owned {
        fn present(value: CfObject) -> Option<Self> {
            if value.is_null() {
                None
            } else {
                Some(Self(value))
            }
        }
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // Each object here was returned by a Create or Copy function.
            unsafe { CFRelease(self.0) }
        }
    }

    fn accepts_file_handler(identifier: &str) -> bool {
        // Avoid recursive opens and applications whose primary action launches,
        // installs, unpacks, or runs a file instead of viewing it.
        let identifier = identifier.to_ascii_lowercase();
        !identifier.starts_with("io.myersguo.typo")
            && !matches!(
                identifier.as_str(),
                "com.apple.terminal"
                    | "com.googlecode.iterm2"
                    | "com.apple.automator"
                    | "com.apple.shortcuts"
                    | "com.apple.scripteditor2"
                    | "com.apple.installer"
                    | "com.apple.diskimagemounter"
                    | "com.apple.archiveutility"
            )
    }

    pub(super) fn default_file_app(path: &Path) -> Option<PathBuf> {
        let bytes = path.as_os_str().as_bytes();
        let mut bundle_id = [0; 256];
        let mut target_path = [0; 4096];
        // The inputs are length-checked bytes and writable fixed-size buffers.
        // CoreFoundation owns borrowed identifiers until their bundle drops.
        unsafe {
            let url = Owned::present(CFURLCreateFromFileSystemRepresentation(
                ptr::null(),
                bytes.as_ptr(),
                bytes.len().try_into().ok()?,
                0,
            ))?;
            const VIEWER_OR_EDITOR: u32 = 0x0000_0002 | 0x0000_0004;
            let target = Owned::present(LSCopyDefaultApplicationURLForURL(
                url.0,
                VIEWER_OR_EDITOR,
                ptr::null_mut(),
            ))?;
            let bundle = Owned::present(CFBundleCreate(ptr::null(), target.0))?;
            let identifier = CFBundleGetIdentifier(bundle.0);
            const UTF8: u32 = 0x0800_0100;
            if identifier.is_null()
                || CFStringGetCString(
                    identifier,
                    bundle_id.as_mut_ptr(),
                    bundle_id.len() as isize,
                    UTF8,
                ) == 0
                || CFURLGetFileSystemRepresentation(
                    target.0,
                    1,
                    target_path.as_mut_ptr(),
                    target_path.len() as isize,
                ) == 0
            {
                return None;
            }
        }
        let end = bundle_id.iter().position(|&byte| byte == 0)?;
        let identifier = std::str::from_utf8(&bundle_id[..end]).ok()?;
        let end = target_path.iter().position(|&byte| byte == 0)?;
        let target = PathBuf::from(std::ffi::OsStr::from_bytes(&target_path[..end]));
        if !target.is_absolute() || !accepts_file_handler(identifier) {
            return None;
        }
        if std::env::current_exe().is_ok_and(|executable| executable.starts_with(&target)) {
            return None;
        }
        Some(target)
    }
}

fn open_in_system(path: &Path, action: ExternalAction) -> Result<()> {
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

fn check_open_binding(bound: &BoundPath, version: &str) -> Result<()> {
    bound.check_location()?;
    let metadata = open_absolute(&bound.target, false)
        .and_then(|file| file.metadata())
        .map_err(|_| ApiError::conflict())?;
    #[cfg(not(unix))]
    let _ = version;
    if !metadata.is_file() {
        return Err(ApiError::conflict());
    }
    #[cfg(unix)]
    if !version.starts_with(&file_identity(&metadata)) {
        return Err(ApiError::conflict());
    }
    Ok(())
}

fn open_selected(state: &AppState, path: &Path) -> Result<Option<Opened>> {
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

fn root<'a>(inner: &'a Inner, id: &str) -> Result<&'a Path> {
    inner
        .workspaces
        .get(id)
        .map(PathBuf::as_path)
        .ok_or_else(|| ApiError::new("permission", "请先打开文件夹。"))
}

fn refresh_watches(inner: &mut Inner) {
    let mut desired = HashMap::new();
    for document in inner.documents.values() {
        if let Some(path) = &document.path {
            for path in [&path.target, &path.selected] {
                if let Some(parent) = path.parent() {
                    desired.insert(parent.to_owned(), RecursiveMode::NonRecursive);
                }
                if path.is_file() {
                    desired.insert(path.clone(), RecursiveMode::NonRecursive);
                }
            }
        }
    }
    for workspace in inner.workspaces.values() {
        desired.insert(workspace.clone(), RecursiveMode::Recursive);
    }

    inner.watched.retain(|path, mode| {
        if desired.get(path) == Some(mode) {
            return true;
        }
        let _ = inner.watcher.unwatch(path);
        false
    });
    for (path, mode) in desired {
        if !inner.watched.contains_key(&path) && inner.watcher.watch(&path, mode).is_ok() {
            inner.watched.insert(path, mode);
        }
    }
}

fn recheck(app: &AppHandle, paths: Option<&[PathBuf]>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let (checks, directory_changed) = {
        let Ok(inner) = state.lock() else {
            return;
        };
        let affected = |target: &Path| {
            paths.is_none_or(|paths| {
                paths.is_empty() || paths.iter().any(|path| target.starts_with(path))
            })
        };
        let directory_changed = inner.workspaces.values().any(|root| {
            affected(root)
                || paths.is_some_and(|paths| paths.iter().any(|path| path.starts_with(root)))
        });
        let checks: Vec<_> = inner
            .documents
            .values()
            .filter_map(|doc| {
                let bound = doc.path.as_ref()?;
                (affected(&bound.target) || affected(&bound.selected)).then(|| {
                    (
                        doc.id.clone(),
                        bound.clone(),
                        doc.disk_version.clone(),
                        doc.revision,
                    )
                })
            })
            .collect();
        (checks, directory_changed)
    };

    // Do not hold the global state lock while opening, reading, or hashing
    // files. A large, missing, or unreadable version is a conflict too.
    let observations: Vec<_> = checks
        .into_iter()
        .map(|(id, bound, version, revision)| {
            let observed = bound
                .check_location()
                .and_then(|_| current_version(&bound.target))
                .unwrap_or(None);
            (id, bound, version, revision, observed)
        })
        .collect();

    let mut changed = Vec::new();
    {
        let Ok(mut inner) = state.lock() else {
            return;
        };
        for (id, bound, version, revision, observed) in observations {
            let Some(doc) = inner.documents.get_mut(&id) else {
                continue;
            };
            if doc.path.as_ref() != Some(&bound)
                || doc.disk_version != version
                || doc.revision != revision
            {
                continue;
            }
            if observed == doc.disk_version {
                doc.observed = None;
            } else if doc.observed.as_ref() != Some(&observed) {
                doc.observed = Some(observed);
                changed.push(DocumentChanged { document_id: id });
            }
        }
    }

    for item in changed {
        let _ = app.emit("document_changed", item);
    }
    if directory_changed {
        let _ = app.emit("directory_changed", ());
    }
}

fn file_dialog(app: &AppHandle) -> FileDialogBuilder<tauri::Wry> {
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
    open_selected(&state, &path)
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
            .and_then(|path| open_selected(&state, &path));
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
    let name = language_label(
        state.chinese.load(Ordering::Relaxed),
        "Untitled.md",
        "未命名.md",
    );
    let document = Document::create(name.into(), None, None);
    let opened = document.opened(Snapshot::decode(b"")?, false);
    state
        .lock()?
        .documents
        .insert(document.id.clone(), document);
    Ok(opened)
}

#[tauri::command]
async fn open_entry(
    state: State<'_, AppState>,
    workspace_id: String,
    relative: String,
) -> Result<Option<Opened>> {
    let path = {
        let inner = state.lock()?;
        let base = root(&inner, &workspace_id)?;
        resolve_tree_path(base, &relative)?
    };
    open_selected(&state, &path)
}

#[tauri::command]
async fn reload_document(state: State<'_, AppState>, document_id: String) -> Result<Opened> {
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

#[tauri::command]
async fn close_document(state: State<'_, AppState>, document_id: String) -> Result<()> {
    let mut inner = state.lock()?;
    inner.documents.remove(&document_id);
    refresh_watches(&mut inner);
    Ok(())
}

#[tauri::command]
async fn save_document(
    state: State<'_, AppState>,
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

#[tauri::command]
async fn save_document_as(
    app: AppHandle,
    state: State<'_, AppState>,
    document_id: String,
    snapshot: Snapshot,
    disk_version: Option<String>,
) -> Result<Option<Saved>> {
    let (name, markdown) = {
        let inner = state.lock()?;
        let doc = document(&inner, &document_id)?;
        (doc.name.clone(), doc.kind() == FileKind::Markdown)
    };
    let chosen = file_dialog(&app).set_file_name(&name).blocking_save_file();
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let mut path = chosen
        .into_path()
        .map_err(|error| ApiError::new("invalid", error.to_string()))?;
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
            let chinese = state.chinese.load(Ordering::Relaxed);
            let file = name_for(&path);
            let message = if chinese {
                format!("要用当前文档替换 {file} 吗？")
            } else {
                format!("Replace {file} with this document?")
            };
            let authorized = app
                .dialog()
                .message(message)
                .title(language_label(chinese, "Replace file", "替换文件"))
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show();
            if !authorized {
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

fn draft_path(inner: &Inner, id: &str) -> Result<PathBuf> {
    let key = Uuid::parse_str(id).map_err(|_| ApiError::new("invalid", "草稿标识无效。"))?;
    Ok(inner.draft_dir.join(format!("{key}.json")))
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T> {
    let file = File::open(path)?;
    serde_json::from_reader(file).map_err(|_| ApiError::new("invalid", "本地记录无法读取。"))
}

fn stage_json<T: Serialize>(path: &Path, value: &T) -> Result<NamedTempFile> {
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::new("invalid", "缺少本地记录目录。"))?;
    let mut file = NamedTempFile::new_in(parent)?;
    serde_json::to_writer(file.as_file_mut(), value)
        .map_err(|error| ApiError::new("io", error.to_string()))?;
    file.as_file().sync_all()?;
    Ok(file)
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    stage_json(path, value)?
        .persist(path)
        .map_err(|error| ApiError::from(error.error))?;
    Ok(())
}

fn remove_draft(inner: &mut Inner, id: &str, revision: Option<u64>) -> Result<()> {
    let path = draft_path(inner, id)?;
    let through = revision.unwrap_or(u64::MAX);
    let floor = inner.draft_floor.entry(id.into()).or_default();
    *floor = (*floor).max(through);
    if let Ok(current) = read_json::<StoredDraft>(&path) {
        if current.snapshot.revision <= through {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn write_draft(
    state: State<'_, AppState>,
    document_id: String,
    snapshot: Snapshot,
) -> Result<()> {
    store_draft(&*state.lock()?, &document_id, snapshot)
}

fn store_draft(inner: &Inner, document_id: &str, snapshot: Snapshot) -> Result<()> {
    let doc = document(inner, document_id)?;
    snapshot.validate()?;
    if inner
        .draft_floor
        .get(&doc.draft_id)
        .is_some_and(|&floor| floor >= snapshot.revision)
    {
        return Ok(());
    }
    let path = draft_path(inner, &doc.draft_id)?;
    if let Ok(mut current) = read_json::<StoredDraft>(&path) {
        if current.snapshot.revision > snapshot.revision {
            return Ok(());
        }
        if current.snapshot.revision == snapshot.revision {
            if current.path == doc.path
                && current.name == doc.name
                && current.disk_version == doc.disk_version
            {
                return Ok(());
            }
            // A draft at this revision may predate a successful rename whose
            // staged recovery metadata could not be installed. Keep its bytes.
            current.path = doc.path.clone();
            current.name = doc.name.clone();
            current.disk_version = doc.disk_version.clone();
            return write_json(&path, &current);
        }
    }
    let updated = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let record = StoredDraft {
        id: doc.draft_id.clone(),
        name: doc.name.clone(),
        updated,
        path: doc.path.clone(),
        disk_version: doc.disk_version.clone(),
        snapshot,
    };
    write_json(&path, &record)
}

#[tauri::command]
async fn list_drafts(state: State<'_, AppState>) -> Result<Vec<Draft>> {
    let inner = state.lock()?;
    let mut drafts = Vec::new();
    for entry in fs::read_dir(&inner.draft_dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(record) = read_json::<StoredDraft>(&path) else {
            continue;
        };
        if let Some(bound) = &record.path {
            if bound.check_location().is_ok() {
                if let (Ok(content), Ok(draft_bytes)) =
                    (read_disk(&bound.target), record.snapshot.encode())
                {
                    if draft_bytes == content.bytes {
                        let _ = fs::remove_file(&path);
                        continue;
                    }
                }
            }
        }
        drafts.push(Draft {
            id: record.id,
            name: record.name,
            updated: record.updated,
        });
    }
    drafts.sort_by_key(|draft| std::cmp::Reverse(draft.updated));
    Ok(drafts)
}

#[tauri::command]
async fn restore_draft(state: State<'_, AppState>, draft_id: String) -> Result<Opened> {
    let mut inner = state.lock()?;
    let record: StoredDraft = read_json(&draft_path(&inner, &draft_id)?)?;
    record.snapshot.validate()?;
    if let Some(document) = inner
        .documents
        .values()
        .find(|doc| doc.draft_id == draft_id)
    {
        return Ok(document.opened(record.snapshot, true));
    }
    let mut doc = Document::create(record.name, record.path, record.disk_version);
    doc.draft_id = record.id;
    doc.revision = record.snapshot.revision;
    let opened = doc.opened(record.snapshot, true);
    inner.documents.insert(doc.id.clone(), doc);
    refresh_watches(&mut inner);
    Ok(opened)
}

#[tauri::command]
async fn discard_draft(
    state: State<'_, AppState>,
    draft_id: String,
    revision: Option<u64>,
) -> Result<()> {
    remove_draft(&mut *state.lock()?, &draft_id, revision)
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
    if !path.is_dir() {
        return Err(ApiError::new("invalid", "请选择文件夹。"));
    }
    let workspace = Workspace {
        id: Uuid::new_v4().to_string(),
        name: name_for(&path),
    };
    let mut inner = state.lock()?;
    inner.workspaces.clear();
    inner.workspaces.insert(workspace.id.clone(), path);
    refresh_watches(&mut inner);
    Ok(Some(workspace))
}

fn resolve_tree_path(root: &Path, relative: &str) -> Result<PathBuf> {
    let relative = Path::new(relative);
    if relative
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(ApiError::new("permission", "文件位于已打开目录之外。"));
    }
    let candidate = root.join(relative);
    let canonical = candidate.canonicalize()?;
    if !canonical.starts_with(root) {
        return Err(ApiError::new("permission", "文件位于已打开目录之外。"));
    }
    Ok(canonical)
}

#[tauri::command]
async fn list_directory(
    state: State<'_, AppState>,
    workspace_id: String,
    relative: String,
) -> Result<Vec<DirectoryEntry>> {
    let base = root(&*state.lock()?, &workspace_id)?.to_owned();
    let dir = resolve_tree_path(&base, &relative)?.canonicalize()?;
    if !dir.starts_with(&base) {
        return Err(ApiError::new("permission", "文件夹位于已打开目录之外。"));
    }
    directory_entries(&dir, Path::new(&relative))
}

fn directory_entries(dir: &Path, relative: &Path) -> Result<Vec<DirectoryEntry>> {
    let mut result = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".DS_Store" || !(ty.is_dir() || ty.is_file()) {
            continue;
        }
        result.push(make_directory_entry(relative, name, ty.is_dir()));
    }
    result.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(result)
}

fn entry_name(name: &str) -> Result<()> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.eq_ignore_ascii_case(".DS_Store")
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err(ApiError::new("invalid", "请输入有效的文件或文件夹名称。"));
    }
    Ok(())
}

struct WorkspaceDirectory {
    path: PathBuf,
    #[cfg(unix)]
    handle: File,
}

struct ExistingWorkspaceEntry {
    directory: bool,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl ExistingWorkspaceEntry {
    fn moved_path(&self, source: &Path, destination: &Path, path: &Path) -> Option<PathBuf> {
        if path == source {
            return Some(destination.to_owned());
        }
        if self.directory {
            if let Ok(suffix) = path.strip_prefix(source) {
                return Some(destination.join(suffix));
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let same_entry = |path: &Path| {
                fs::metadata(path).is_ok_and(|metadata| {
                    metadata.dev() == self.device && metadata.ino() == self.inode
                })
            };
            // On case-insensitive volumes canonicalization can preserve
            // caller-supplied spelling. A directory has no hard-link alias.
            if self.directory {
                return path
                    .ancestors()
                    .find(|ancestor| same_entry(ancestor))
                    .map(|ancestor| replace_prefix(path, ancestor, destination));
            }

            // A regular file can have hard links with unrelated names. Require
            // the same parent and equivalent basename before following identity.
            let (Some(source_parent), Some(path_parent), Some(source_name), Some(path_name)) = (
                source.parent(),
                path.parent(),
                source.file_name(),
                path.file_name(),
            ) else {
                return None;
            };
            if !source_name.eq_ignore_ascii_case(path_name) || !same_entry(path) {
                return None;
            }
            if source_name != path_name
                && fs::read_dir(source_parent).ok().is_some_and(|entries| {
                    let names: Vec<_> = entries.flatten().map(|entry| entry.file_name()).collect();
                    names.iter().any(|name| name == source_name)
                        && names.iter().any(|name| name == path_name)
                })
            {
                return None;
            }
            if let (Ok(left), Ok(right)) = (fs::metadata(source_parent), fs::metadata(path_parent))
            {
                if left.dev() == right.dev() && left.ino() == right.ino() {
                    return Some(destination.to_owned());
                }
            }
        }
        None
    }
}

#[cfg(unix)]
fn replace_prefix(path: &Path, prefix: &Path, destination: &Path) -> PathBuf {
    let suffix = path.strip_prefix(prefix).expect("prefix is an ancestor");
    if suffix.as_os_str().is_empty() {
        destination.to_owned()
    } else {
        destination.join(suffix)
    }
}

impl WorkspaceDirectory {
    fn open(base: &Path, parent: &Path) -> Result<Self> {
        if !base.is_absolute()
            || parent
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err(ApiError::new("permission", "文件夹位于已打开目录之外。"));
        }
        let path = base.join(parent);
        #[cfg(unix)]
        {
            // open_absolute walks every component with O_NOFOLLOW. Keep the
            // resulting descriptor so a replaced parent path is never followed.
            let handle = open_absolute(&path, true).map_err(entry_mutation_error)?;
            Ok(Self { path, handle })
        }
        #[cfg(not(unix))]
        {
            if path.canonicalize()? != path || !path.is_dir() {
                return Err(ApiError::new("permission", "无法访问所选文件夹。"));
            }
            Ok(Self { path })
        }
    }

    fn create(&self, name: &str, directory: bool) -> Result<()> {
        #[cfg(unix)]
        {
            use std::os::fd::{AsRawFd, FromRawFd};
            let name = entry_c_string(name)?;
            let fd = self.handle.as_raw_fd();
            if directory {
                // The basename has no path separators and fd names the opened parent.
                if unsafe { libc::mkdirat(fd, name.as_ptr(), 0o777) } != 0 {
                    return Err(entry_mutation_error(io::Error::last_os_error()));
                }
            } else {
                let flags = libc::O_WRONLY
                    | libc::O_CREAT
                    | libc::O_EXCL
                    | libc::O_NOFOLLOW
                    | libc::O_CLOEXEC;
                let file = unsafe { libc::openat(fd, name.as_ptr(), flags, 0o666 as libc::c_uint) };
                if file < 0 {
                    return Err(entry_mutation_error(io::Error::last_os_error()));
                }
                drop(unsafe { File::from_raw_fd(file) });
            }
        }
        #[cfg(not(unix))]
        {
            let path = self.path.join(name);
            if directory {
                fs::create_dir(path).map_err(entry_mutation_error)?;
            } else {
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(path)
                    .map_err(entry_mutation_error)?;
            }
        }
        Ok(())
    }

    fn existing_entry(&self, name: &str) -> Result<ExistingWorkspaceEntry> {
        #[cfg(unix)]
        {
            use std::{mem::MaybeUninit, os::fd::AsRawFd};
            let name = entry_c_string(name)?;
            let mut stat = MaybeUninit::<libc::stat>::uninit();
            // Inspect the directory entry itself so symlinks cannot be moved
            // through this command, even when their targets are in the workspace.
            if unsafe {
                libc::fstatat(
                    self.handle.as_raw_fd(),
                    name.as_ptr(),
                    stat.as_mut_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } != 0
            {
                return Err(entry_mutation_error(io::Error::last_os_error()));
            }
            let stat = unsafe { stat.assume_init() };
            let directory = match stat.st_mode & libc::S_IFMT {
                libc::S_IFDIR => true,
                libc::S_IFREG => false,
                _ => return Err(ApiError::new("permission", "只能重命名普通文件和文件夹。")),
            };
            #[allow(clippy::unnecessary_cast)]
            Ok(ExistingWorkspaceEntry {
                directory,
                device: stat.st_dev as u64,
                inode: stat.st_ino as u64,
            })
        }
        #[cfg(not(unix))]
        {
            let kind = fs::symlink_metadata(self.path.join(name))?.file_type();
            if kind.is_dir() || kind.is_file() {
                Ok(ExistingWorkspaceEntry {
                    directory: kind.is_dir(),
                })
            } else {
                Err(ApiError::new("permission", "只能重命名普通文件和文件夹。"))
            }
        }
    }

    fn rename(&self, from: &str, to: &str) -> Result<()> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            use std::os::fd::AsRawFd;
            let from = entry_c_string(from)?;
            let to = entry_c_string(to)?;
            let fd = self.handle.as_raw_fd();
            #[cfg(target_os = "macos")]
            let result = unsafe {
                libc::renameatx_np(fd, from.as_ptr(), fd, to.as_ptr(), libc::RENAME_EXCL)
            };
            #[cfg(target_os = "linux")]
            let result = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    fd,
                    from.as_ptr(),
                    fd,
                    to.as_ptr(),
                    libc::RENAME_NOREPLACE,
                )
            };
            if result != 0 {
                return Err(entry_mutation_error(io::Error::last_os_error()));
            }
            Ok(())
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            #[link(name = "kernel32")]
            extern "system" {
                fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
            }
            let from: Vec<u16> = self
                .path
                .join(from)
                .as_os_str()
                .encode_wide()
                .chain([0])
                .collect();
            let to: Vec<u16> = self
                .path
                .join(to)
                .as_os_str()
                .encode_wide()
                .chain([0])
                .collect();
            // Omitting MOVEFILE_REPLACE_EXISTING prevents replacing files or directories.
            if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
                return Err(entry_mutation_error(io::Error::last_os_error()));
            }
            Ok(())
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        {
            let _ = (from, to);
            Err(ApiError::new("unsupported", "当前平台不支持安全重命名。"))
        }
    }
}

#[cfg(unix)]
fn entry_c_string(name: &str) -> Result<std::ffi::CString> {
    std::ffi::CString::new(name).map_err(|_| ApiError::new("invalid", "名称无效。"))
}

fn entry_mutation_error(error: io::Error) -> ApiError {
    #[cfg(unix)]
    match error.raw_os_error() {
        Some(libc::ELOOP) => return ApiError::new("permission", "不能通过符号链接修改文件。"),
        Some(libc::ENOTDIR) => return ApiError::new("invalid", "所选位置不是可用的文件夹。"),
        Some(libc::ENAMETOOLONG) => return ApiError::new("invalid", "名称太长。"),
        _ => {}
    }
    if error.kind() == io::ErrorKind::AlreadyExists {
        return ApiError::new("conflict", "同名文件或文件夹已存在。");
    }
    error.into()
}

fn make_directory_entry(parent: &Path, name: String, directory: bool) -> DirectoryEntry {
    DirectoryEntry {
        relative: parent.join(&name).to_string_lossy().into_owned(),
        kind: entry_kind(Path::new(&name), directory),
        name,
        directory,
    }
}

fn create_workspace_entry(
    base: &Path,
    parent: &Path,
    name: String,
    directory: bool,
) -> Result<DirectoryEntry> {
    entry_name(&name)?;
    WorkspaceDirectory::open(base, parent)?.create(&name, directory)?;
    Ok(make_directory_entry(parent, name, directory))
}

fn moved_document_path(
    bound: &BoundPath,
    entry: &ExistingWorkspaceEntry,
    source: &Path,
    destination: &Path,
) -> Option<BoundPath> {
    let moved = |path: &Path| entry.moved_path(source, destination, path);
    if let Some(target) = moved(&bound.target) {
        // Rebind to the object that was moved. A separate symlink used to open
        // this document may still point to the old name after the rename.
        let asset_root = target.parent()?.to_owned();
        return Some(BoundPath {
            selected: target.clone(),
            target,
            asset_root,
        });
    }
    let selected = moved(&bound.selected)?;
    // The moved directory can contain a symlink to an unchanged target. Keep
    // that target and its saved version so replacing the link is still detected.
    let asset_root = moved(&bound.asset_root).unwrap_or_else(|| bound.asset_root.clone());
    Some(BoundPath {
        selected,
        target: bound.target.clone(),
        asset_root,
    })
}

fn rename_workspace_entry(
    base: &Path,
    relative: &Path,
    name: String,
    inner: &mut Inner,
) -> Result<RenameResult> {
    entry_name(&name)?;
    let (Some(parent), Some(from)) = (
        relative.parent(),
        relative.file_name().and_then(std::ffi::OsStr::to_str),
    ) else {
        return Err(ApiError::new("invalid", "请选择要重命名的文件或文件夹。"));
    };
    entry_name(from)?;
    let folder = WorkspaceDirectory::open(base, parent)?;
    let current = folder.existing_entry(from)?;
    let entry = make_directory_entry(parent, name, current.directory);
    if from == entry.name {
        return Ok(RenameResult {
            entry,
            documents: Vec::new(),
            draft_warning: false,
        });
    }

    let source = folder.path.join(from);
    let destination = folder.path.join(&entry.name);
    let moved_path =
        |bound: &BoundPath| moved_document_path(bound, &current, &source, &destination);
    let affected: Vec<_> = inner
        .documents
        .values()
        .filter_map(|doc| Some((doc.id.clone(), moved_path(doc.path.as_ref()?)?)))
        .collect();
    let workspaces: Vec<_> = inner
        .workspaces
        .iter()
        .filter_map(|(id, root)| {
            Some((id.clone(), current.moved_path(&source, &destination, root)?))
        })
        .collect();

    // Stage each new draft before moving the file. A failed rename drops all
    // staged copies, leaving recovery records at their original locations.
    let mut drafts = Vec::new();
    for item in fs::read_dir(&inner.draft_dir)? {
        let item = item?;
        let path = item.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json")
            || !item.file_type()?.is_file()
        {
            continue;
        }
        let Ok(mut draft) = read_json::<StoredDraft>(&path) else {
            continue;
        };
        let Some(new_path) = draft.path.as_ref().and_then(moved_path) else {
            continue;
        };
        draft.name = name_for(&new_path.selected);
        draft.path = Some(new_path);
        drafts.push((path.clone(), stage_json(&path, &draft)?));
    }

    folder.rename(from, &entry.name)?;
    let mut documents = Vec::with_capacity(affected.len());
    for (id, path) in affected {
        let doc = inner
            .documents
            .get_mut(&id)
            .expect("document held by state lock");
        doc.name = name_for(&path.selected);
        doc.path = Some(path.clone());
        let kind = doc.kind();
        // File versions contain inode/bytes, not a pathname. Keep the original
        // expected version, including a conflict with independently edited bytes.
        for pending in inner
            .pending_open
            .iter_mut()
            .filter(|pending| pending.document_id == id)
        {
            pending.name = doc.name.clone();
            pending.kind = kind;
            pending.path = Some(path.selected.clone());
        }
        documents.push(RenamedDocument {
            document_id: id,
            name: doc.name.clone(),
            kind,
            path: path.selected,
            disk_version: doc.disk_version.clone(),
        });
    }
    for (id, path) in workspaces {
        inner.workspaces.insert(id, path);
    }
    let mut draft_warning = false;
    for (path, staged) in drafts {
        // Report a stale recovery path separately if installation fails after
        // the filesystem move. The original recovery bytes are still present.
        if staged.persist(path).is_err() {
            draft_warning = true;
        }
    }
    refresh_watches(inner);
    Ok(RenameResult {
        entry,
        documents,
        draft_warning,
    })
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
    let entry = {
        let inner = state.lock()?;
        create_workspace_entry(
            root(&inner, &workspace_id)?,
            Path::new(&parent),
            name,
            directory,
        )?
    };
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
    let result = {
        let mut inner = state.lock()?;
        let base = root(&inner, &workspace_id)?.to_owned();
        rename_workspace_entry(&base, Path::new(&relative), name, &mut inner)?
    };
    let _ = app.emit("directory_changed", ());
    Ok(result)
}

fn resolve_local_reference(
    doc: &Document,
    workspaces: &HashMap<String, PathBuf>,
    reference: &str,
) -> Result<PathBuf> {
    let bound = doc
        .path
        .as_ref()
        .ok_or_else(|| ApiError::new("notFound", "请先保存文档。"))?;
    let document_root = bound.checked_asset_root()?;
    let decoded = percent_decode_str(reference)
        .decode_utf8()
        .map_err(|_| ApiError::new("invalid", "文件路径编码无效。"))?;
    let relative = Path::new(decoded.as_ref());
    if decoded.is_empty()
        || relative.is_absolute()
        || decoded.chars().any(char::is_control)
        || decoded.contains(':')
        || decoded.contains('\\')
        || decoded.starts_with("//")
    {
        return Err(ApiError::new(
            "permission",
            "只能打开已授权的相对文件路径。",
        ));
    }
    let actual = document_root.join(relative).canonicalize()?;
    if actual.starts_with(&document_root)
        || workspaces
            .values()
            .any(|root| actual.starts_with(root) && bound.target.starts_with(root))
    {
        return Ok(actual);
    }
    Err(ApiError::new("permission", "文件位于已打开目录之外。"))
}

#[tauri::command]
async fn open_document_link(
    state: State<'_, AppState>,
    document_id: String,
    reference: String,
) -> Result<Option<Opened>> {
    let (doc, workspaces) = {
        let inner = state.lock()?;
        (
            document(&inner, &document_id)?.clone(),
            inner.workspaces.clone(),
        )
    };
    let path = resolve_local_reference(&doc, &workspaces, &reference)?;
    let asset_root = path
        .parent()
        .ok_or_else(|| ApiError::new("invalid", "无法确定文件目录。"))?
        .to_owned();
    // Open the canonical object we just authorized, with the component-wise
    // no-symlink open rather than canonicalizing a user-controlled path again.
    let bound = BoundPath {
        selected: path.clone(),
        target: path,
        asset_root,
    };
    open_candidate(&state, read_bound_candidate(bound)?)
}

fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else {
        None
    }
}

fn load_image(path: &Path) -> Result<Vec<u8>> {
    let file = open_absolute(path, false)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
        return Err(ApiError::new("invalid", "图片过大或不是普通文件。"));
    }
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES || image_extension(&bytes).is_none() {
        return Err(ApiError::new("invalid", "无法预览此图片格式。"));
    }
    Ok(bytes)
}

#[tauri::command]
async fn read_image(
    state: State<'_, AppState>,
    document_id: String,
    reference: String,
) -> Result<Response> {
    let path = {
        let inner = state.lock()?;
        resolve_local_reference(
            document(&inner, &document_id)?,
            &inner.workspaces,
            &reference,
        )?
    };
    load_image(&path).map(Response::new)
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
        load_image(&path.canonicalize()?)?
    };
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(ApiError::new("invalid", "图片过大。"));
    }
    let ext = image_extension(&bytes)
        .ok_or_else(|| ApiError::new("invalid", "仅支持 PNG、JPEG、GIF、WebP 图片。"))?;
    let inner = state.lock()?;
    let doc = document(&inner, &document_id)?;
    let path = doc
        .path
        .as_ref()
        .ok_or_else(|| ApiError::new("needsSaveAs", "请先保存文档。"))?;
    let parent = path.checked_asset_root()?;
    let assets = parent.join("assets");
    match fs::create_dir(&assets) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    if assets.canonicalize()? != assets || !assets.is_dir() {
        return Err(ApiError::new("permission", "资源目录无法写入。"));
    }
    let name = format!("{file_name}-{}.{ext}", &Uuid::new_v4().to_string()[..8]);
    let mut temp = NamedTempFile::new_in(&assets)?;
    temp.write_all(&bytes)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(assets.join(&name))
        .map_err(|error| ApiError::from(error.error))?;
    let url = percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC);
    Ok(Some(format!("assets/{url}")))
}

#[tauri::command]
async fn get_preferences(state: State<'_, AppState>) -> Result<Value> {
    match read_json(&state.lock()?.preferences_file) {
        Ok(value) => Ok(value),
        Err(error) if matches!(error.code, "notFound" | "invalid") => {
            Ok(Value::Object(Default::default()))
        }
        Err(error) => Err(error),
    }
}

#[tauri::command]
async fn set_preferences(state: State<'_, AppState>, preferences: Value) -> Result<()> {
    if !preferences.is_object() || preferences.to_string().len() > 16 * 1024 {
        return Err(ApiError::new("invalid", "偏好设置无效。"));
    }
    write_json(&state.lock()?.preferences_file, &preferences)
}

#[tauri::command]
async fn frontend_ready(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<Opened>> {
    let (files, errors) = {
        let mut inner = state.lock()?;
        inner.ready = true;
        (
            std::mem::take(&mut inner.pending_open),
            std::mem::take(&mut inner.pending_open_errors),
        )
    };
    for error in errors {
        let _ = app.emit("open_failed", error);
    }
    Ok(files)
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscardedDraft {
    draft_id: String,
    revision: u64,
}

#[tauri::command]
fn confirm_exit(app: AppHandle, state: State<'_, AppState>, drafts: Option<Vec<DiscardedDraft>>) {
    if let (Some(drafts), Ok(mut inner)) = (drafts, state.lock()) {
        for draft in drafts {
            // Cleanup is best-effort as part of a confirmed exit. A failure
            // should leave the recovery file intact, not cancel the exit.
            let _ = remove_draft(&mut inner, &draft.draft_id, Some(draft.revision));
        }
    }
    state.closing.store(true, Ordering::SeqCst);
    app.exit(0);
}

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

#[tauri::command]
fn set_language(app: AppHandle, state: State<'_, AppState>, language: String) -> Result<()> {
    let chinese = language_is_chinese(&language);
    if state.chinese.load(Ordering::Relaxed) == chinese {
        return Ok(());
    }
    menu(&app, chinese).map_err(|error| ApiError::new("io", error.to_string()))?;
    state.chinese.store(chinese, Ordering::Relaxed);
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

fn menu(app: &AppHandle, chinese: bool) -> tauri::Result<()> {
    let label = |en, zh| language_label(chinese, en, zh);
    let item = |id, name, key| {
        MenuItemBuilder::with_id(id, name)
            .accelerator(key)
            .build(app)
    };
    let application = SubmenuBuilder::new(app, "typo")
        .hide_with_text(label("Hide typo", "隐藏 typo"))
        .hide_others_with_text(label("Hide Others", "隐藏其他应用"))
        .show_all_with_text(label("Show All", "显示全部"))
        .separator()
        .item(&item(
            "quit",
            label("Quit typo", "退出 typo"),
            "CmdOrCtrl+Q",
        )?)
        .build()?;
    let file = SubmenuBuilder::new(app, label("File", "文件"))
        .items(&[
            &item("new", label("New", "新建"), "CmdOrCtrl+N")?,
            &item("open", label("Open…", "打开…"), "CmdOrCtrl+O")?,
            &item(
                "open-folder",
                label("Open Folder…", "打开文件夹…"),
                "CmdOrCtrl+Shift+O",
            )?,
        ])
        .separator()
        .items(&[
            &item("close-tab", label("Close Tab", "关闭标签页"), "CmdOrCtrl+W")?,
            &item("save", label("Save", "保存"), "CmdOrCtrl+S")?,
            &item("save-as", label("Save As…", "另存为…"), "CmdOrCtrl+Shift+S")?,
        ])
        .build()?;
    let edit = SubmenuBuilder::new(app, label("Edit", "编辑"))
        .undo_with_text(label("Undo", "撤销"))
        .redo_with_text(label("Redo", "重做"))
        .separator()
        .cut_with_text(label("Cut", "剪切"))
        .copy_with_text(label("Copy", "复制"))
        .paste_with_text(label("Paste", "粘贴"))
        .select_all_with_text(label("Select All", "全选"))
        .separator()
        .item(&item("find", label("Find", "查找"), "CmdOrCtrl+F")?)
        .build()?;
    let view = SubmenuBuilder::new(app, label("View", "视图"))
        .items(&[
            &item("edit", label("Source", "源码"), "CmdOrCtrl+1")?,
            &item("preview", label("Preview", "预览"), "CmdOrCtrl+2")?,
            &item(
                "split",
                label("Source + Preview", "源码与预览"),
                "CmdOrCtrl+3",
            )?,
        ])
        .separator()
        .items(&[
            &item(
                "split-right",
                label("Preview to the Right", "右侧预览"),
                "CmdOrCtrl+Alt+2",
            )?,
            &item(
                "split-down",
                label("Preview Below", "下方预览"),
                "CmdOrCtrl+Alt+3",
            )?,
        ])
        .separator()
        .items(&[
            &item(
                "split-files-right",
                label("Split Files Right", "左右分屏文件"),
                "CmdOrCtrl+Shift+2",
            )?,
            &item(
                "split-files-down",
                label("Split Files Down", "上下分屏文件"),
                "CmdOrCtrl+Shift+3",
            )?,
        ])
        .separator()
        .text("theme-system", label("System Appearance", "跟随系统"))
        .text("theme-light", label("Light Appearance", "浅色"))
        .text("theme-dark", label("Dark Appearance", "深色"))
        .build()?;

    app.set_menu(
        MenuBuilder::new(app)
            .items(&[&application, &file, &edit, &view])
            .build()?,
    )?;
    Ok(())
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
    let (send, receive) = mpsc::channel();
    let watcher_sender = send.clone();
    let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            if !matches!(event.kind, EventKind::Access(_)) {
                let _ = watcher_sender.send(Some(event.paths));
            }
        }
    })?;
    app.manage(AppState {
        inner: Mutex::new(Inner {
            documents: HashMap::new(),
            workspaces: HashMap::new(),
            draft_floor: HashMap::new(),
            watcher,
            watched: HashMap::new(),
            preferences_file,
            draft_dir,
            ready: false,
            pending_open: Vec::new(),
            pending_open_errors: Vec::new(),
        }),
        closing: AtomicBool::new(false),
        chinese: AtomicBool::new(chinese),
        file_events: send,
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        while let Ok(mut paths) = receive.recv() {
            let until = std::time::Instant::now() + Duration::from_millis(90);
            while let Ok(more) =
                receive.recv_timeout(until.saturating_duration_since(std::time::Instant::now()))
            {
                match (&mut paths, more) {
                    (Some(paths), Some(more)) => paths.extend(more),
                    (_, None) => paths = None,
                    (None, Some(_)) => {}
                }
                if std::time::Instant::now() >= until {
                    break;
                }
            }
            recheck(&handle, paths.as_deref());
        }
    });
    menu(app.handle(), chinese)?;
    Ok(())
}

fn open_from_system(app: &AppHandle, urls: Vec<Url>) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let mut opened = Vec::new();
    let mut errors = Vec::new();
    for url in urls {
        if let Ok(path) = url.to_file_path() {
            match open_selected(&state, &path) {
                Ok(Some(result)) => opened.push(result),
                Ok(None) => {}
                Err(error) => errors.push(error.message),
            }
        }
    }
    let Ok(mut inner) = state.lock() else {
        return;
    };
    if !inner.ready {
        inner.pending_open.extend(opened);
        inner.pending_open_errors.extend(errors);
        return;
    }
    drop(inner);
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
                    if !state.closing.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.emit("close_requested", ());
                    }
                }
            }
            WindowEvent::Focused(true) => {
                if let Some(state) = window.try_state::<AppState>() {
                    let _ = state.file_events.send(None);
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            open_document,
            open_documents,
            new_document,
            open_entry,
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
        ]);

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
                if !state.closing.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    let _ = app.emit("close_requested", ());
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_utf8_text_without_a_markdown_extension() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".env");
        let original = b"SETTING=enabled\r\n";
        fs::write(&path, original).unwrap();
        let OpenCandidate::Text {
            bound, snapshot, ..
        } = read_open_candidate(&path).unwrap()
        else {
            panic!("UTF-8 text should open in the editor");
        };
        assert_eq!(document_kind(&bound.selected), FileKind::Text);
        assert_eq!(snapshot.encode().unwrap(), original);
        let path = dir.path().join("README.MD");
        fs::write(&path, b"# Markdown\n").unwrap();
        let OpenCandidate::Text { bound, .. } = read_open_candidate(&path).unwrap() else {
            panic!("Markdown should open in the editor");
        };
        assert_eq!(document_kind(&bound.selected), FileKind::Markdown);
    }

    #[test]
    fn lists_regular_files_and_distinguishes_known_binary_routes() {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            (".env", b"A=1".as_slice()),
            ("icon.pdf", b"%PDF-1.7\n".as_slice()),
            ("raw.dat", b"\0\x82\0".as_slice()),
            ("program.pdf", b"\xcf\xfa\xed\xfe\0".as_slice()),
            (".DS_Store", b"irrelevant".as_slice()),
        ] {
            fs::write(dir.path().join(name), bytes).unwrap();
        }
        fs::create_dir(dir.path().join("notes")).unwrap();
        let entries = directory_entries(dir.path(), Path::new("")).unwrap();
        assert_eq!(entries.first().unwrap().name, "notes");
        assert_eq!(
            entries
                .iter()
                .find(|entry| entry.name == "icon.pdf")
                .unwrap()
                .kind,
            FileKind::Pdf
        );
        assert!(entries.iter().any(|entry| entry.name == ".env"));
        assert!(entries.iter().any(|entry| entry.name == "raw.dat"));
        assert!(!entries.iter().any(|entry| entry.name == ".DS_Store"));
        for (name, expected) in [
            ("icon.pdf", ExternalAction::Open),
            ("raw.dat", ExternalAction::TryDefault),
            ("program.pdf", ExternalAction::Reveal),
        ] {
            let OpenCandidate::External { action, .. } =
                read_open_candidate(&dir.path().join(name)).unwrap()
            else {
                panic!("binary file should go to the system");
            };
            assert_eq!(action, expected);
        }
        assert_eq!(
            external_action(Path::new("icon.pdf"), b"%PDF-1.7", true),
            ExternalAction::Reveal
        );
    }

    #[test]
    fn default_application_fallback_excludes_code_shortcuts_and_installers() {
        for (name, head) in [
            ("renamed.dat", b"\x7fELF".as_slice()),
            ("renamed.dat", b"\xca\xfe\xba\xbe".as_slice()),
            ("renamed.dat", b"MZ".as_slice()),
            ("renamed.dat", b"\xef\xbb\xbf#!/bin/sh".as_slice()),
            ("renamed.dat", b"PK\x03\x04".as_slice()),
            ("renamed.dat", b"xar!".as_slice()),
            ("renamed.dat", b"book".as_slice()),
            ("file.dmg", b"\0".as_slice()),
            ("file.command", b"\0".as_slice()),
            ("file.shortcut", b"bplist00".as_slice()),
            ("file.webloc", b"bplist00".as_slice()),
            ("file.workflow", b"bplist00".as_slice()),
            ("no-extension", b"\0".as_slice()),
            ("bad.pdf", b"\0".as_slice()),
        ] {
            assert_eq!(
                external_action(Path::new(name), head, false),
                ExternalAction::Reveal,
                "{name}"
            );
        }
        assert_eq!(
            external_action(Path::new("model.custom"), b"binary\0", false),
            ExternalAction::TryDefault,
        );
        for name in ["report.pages", "budget.numbers", "talk.key"] {
            assert_eq!(
                external_action(Path::new(name), b"PK\x03\x04", false),
                ExternalAction::Open
            );
        }
    }

    #[test]
    fn resolves_native_titlebar_preferences() {
        assert_eq!(titlebar_action("Minimize\n"), TitlebarAction::Minimize);
        assert_eq!(titlebar_action("None"), TitlebarAction::None);
        assert_eq!(titlebar_action("Zoom"), TitlebarAction::Zoom);
        assert_eq!(titlebar_action("Fill"), TitlebarAction::Zoom);
        assert_eq!(titlebar_action(""), TitlebarAction::Zoom);
    }

    #[test]
    fn codec_round_trips_bom_mixed_endings_unicode_and_final_line() {
        for original in [
            b"\xef\xbb\xbf#\r\n\xe4\xb8\xad\xe6\x96\x87\n\r\n\xf0\x9f\x93\x9d".as_slice(),
            b"line\nline\rline\r\n".as_slice(),
            b"".as_slice(),
            b"\xef\xbb\xbf".as_slice(),
        ] {
            let snapshot = Snapshot::decode(original).unwrap();
            assert!(!snapshot.text.contains('\r'));
            assert_eq!(snapshot.encode().unwrap(), original);
        }
        assert_eq!(Snapshot::decode(&[0xff]).unwrap_err().code, "encoding");
    }

    #[test]
    fn codec_preserves_both_breaks_when_cr_and_lf_become_adjacent() {
        let mut snapshot = Snapshot::decode(b"a\rb\nc").unwrap();
        snapshot.text.remove(2);
        let encoded = snapshot.encode().unwrap();
        assert_eq!(encoded, b"a\r\r\nc");
        let restored = Snapshot::decode(&encoded).unwrap();
        assert_eq!(restored.text, "a\n\nc");
        assert_eq!(restored.line_endings, [LineEnding::Cr, LineEnding::Crlf]);
    }

    #[test]
    fn oversized_existing_version_is_a_conflict_without_reading_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("oversized.md");
        fs::write(&path, b"before").unwrap();
        let bound = BoundPath::existing(&path).unwrap();
        let baseline = current_version(&bound.target).unwrap().unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_EDITOR_BYTES + 1)
            .unwrap();

        assert_eq!(current_version(&bound.target).unwrap_err().code, "tooLarge");
        assert_eq!(
            write_document(&bound, Some(&baseline), b"typo")
                .unwrap_err()
                .code,
            "conflict"
        );
        assert_eq!(fs::metadata(path).unwrap().len(), MAX_EDITOR_BYTES + 1);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn checked_exchange_preserves_the_version_that_arrived_after_preparation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("existing.md");
        fs::write(&path, b"before").unwrap();
        let path = path.canonicalize().unwrap();
        let baseline = current_version(&path).unwrap().unwrap();

        let stage = tempfile::tempdir_in(path.parent().unwrap()).unwrap();
        let replacement = stage.path().join("existing.md");
        fs::write(&replacement, b"typo edits").unwrap();
        let new_version = current_version(&replacement).unwrap().unwrap();

        // Another program's save lands after the expected version was captured.
        fs::write(&path, b"external edits").unwrap();
        let err =
            exchange_checked(stage, &replacement, &path, &baseline, &new_version).unwrap_err();
        assert_eq!(err.code, "conflict");
        assert_eq!(fs::read(path).unwrap(), b"external edits");
        assert_eq!(fs::read(err.recovery_path.unwrap()).unwrap(), b"typo edits");
    }

    #[test]
    fn relative_links_are_percent_decoded_and_bound_to_authorized_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let nested = root.join("nested");
        fs::create_dir(&nested).unwrap();
        let source = nested.join("README.md");
        let direct = nested.join("a guide.md");
        let sibling = root.join("sibling.md");
        for path in [&source, &direct, &sibling] {
            fs::write(path, b"text").unwrap();
        }
        let doc = Document::create(
            "README.md".into(),
            Some(BoundPath::existing(&source).unwrap()),
            None,
        );
        let no_workspaces = HashMap::new();
        assert_eq!(
            resolve_local_reference(&doc, &no_workspaces, "./a%20guide.md").unwrap(),
            direct
        );
        assert_eq!(
            resolve_local_reference(&doc, &no_workspaces, "../sibling.md")
                .unwrap_err()
                .code,
            "permission"
        );
        assert_eq!(
            resolve_local_reference(&doc, &no_workspaces, "file%3Afoo")
                .unwrap_err()
                .code,
            "permission"
        );
        assert_eq!(
            resolve_local_reference(&doc, &no_workspaces, "%2Fpath")
                .unwrap_err()
                .code,
            "permission"
        );

        let workspaces = HashMap::from([("workspace".into(), root)]);
        assert_eq!(
            resolve_local_reference(&doc, &workspaces, "../sibling.md").unwrap(),
            sibling
        );
    }

    #[test]
    fn saving_is_versioned_and_preserves_unrelated_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.md");
        fs::write(&path, b"a\r\nb\n").unwrap();
        let path = BoundPath::existing(&path).unwrap();
        let prior = current_version(&path.target).unwrap().unwrap();
        let version = write_document(&path, Some(&prior), b"x\r\nb\n").unwrap();
        assert_ne!(version, prior);
        assert_eq!(fs::read(&path.target).unwrap(), b"x\r\nb\n");
        assert_eq!(
            write_document(&path, Some(&prior), b"stale")
                .unwrap_err()
                .code,
            "conflict"
        );

        fs::write(&path.target, b"external").unwrap();
        assert_eq!(
            write_document(&path, Some(&version), b"stale")
                .unwrap_err()
                .code,
            "conflict"
        );
        assert_eq!(fs::read(&path.target).unwrap(), b"external");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn replacement_preserves_permissions_and_macos_xattr() {
        use std::{
            ffi::CString,
            os::unix::{ffi::OsStrExt, fs::PermissionsExt},
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mode.md");
        fs::write(&path, b"before").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let bound = BoundPath::existing(&path).unwrap();
        let c_path = CString::new(bound.target.as_os_str().as_bytes()).unwrap();
        let name = c"com.typo.validation";
        let value = b"preserve";
        assert_eq!(
            unsafe {
                libc::setxattr(
                    c_path.as_ptr(),
                    name.as_ptr(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                    0,
                )
            },
            0
        );
        let version = current_version(&bound.target).unwrap().unwrap();
        write_document(&bound, Some(&version), b"after").unwrap();
        assert_eq!(
            fs::metadata(&bound.target).unwrap().permissions().mode() & 0o777,
            0o640
        );
        let mut actual = [0_u8; 8];
        assert_eq!(
            unsafe {
                libc::getxattr(
                    c_path.as_ptr(),
                    name.as_ptr(),
                    actual.as_mut_ptr().cast(),
                    actual.len(),
                    0,
                    0,
                )
            },
            actual.len() as isize
        );
        assert_eq!(&actual, value);
    }

    #[test]
    fn newly_targeted_file_does_not_overwrite_a_competing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new.md");
        let target = BoundPath::save_target(&path).unwrap();
        fs::write(&path, b"keep me").unwrap();
        assert_eq!(
            write_document(&target, None, b"other").unwrap_err().code,
            "conflict"
        );
        assert_eq!(fs::read(&path).unwrap(), b"keep me");
    }

    #[test]
    fn draft_cleanup_does_not_discard_newer_or_resurrect_stale_content() {
        let dir = tempfile::tempdir().unwrap();
        let mut inner = Inner {
            documents: HashMap::new(),
            workspaces: HashMap::new(),
            draft_floor: HashMap::new(),
            watcher: notify::recommended_watcher(|_: notify::Result<notify::Event>| {}).unwrap(),
            watched: HashMap::new(),
            preferences_file: dir.path().join("preferences.json"),
            draft_dir: dir.path().to_owned(),
            ready: false,
            pending_open: Vec::new(),
            pending_open_errors: Vec::new(),
        };
        let document = Document::create("draft.md".into(), None, None);
        let id = document.id.clone();
        inner.documents.insert(id.clone(), document);
        let path = draft_path(&inner, &id).unwrap();
        let mut older = Snapshot::decode(b"older").unwrap();
        older.revision = 1;
        let mut newer = Snapshot::decode(b"newer").unwrap();
        newer.revision = 2;

        store_draft(&inner, &id, newer.clone()).unwrap();
        store_draft(&inner, &id, older.clone()).unwrap();
        remove_draft(&mut inner, &id, Some(1)).unwrap();
        assert_eq!(read_json::<StoredDraft>(&path).unwrap().snapshot, newer);
        remove_draft(&mut inner, &id, Some(2)).unwrap();
        store_draft(&inner, &id, older).unwrap();
        store_draft(&inner, &id, newer).unwrap();
        assert!(!path.exists());
    }

    fn workspace_test_state(base: &Path) -> Inner {
        let draft_dir = base.join(".recovery");
        fs::create_dir_all(&draft_dir).unwrap();
        Inner {
            documents: HashMap::new(),
            workspaces: HashMap::new(),
            draft_floor: HashMap::new(),
            watcher: notify::recommended_watcher(|_: notify::Result<notify::Event>| {}).unwrap(),
            watched: HashMap::new(),
            preferences_file: base.join("preferences.json"),
            draft_dir,
            ready: false,
            pending_open: Vec::new(),
            pending_open_errors: Vec::new(),
        }
    }

    #[test]
    fn workspace_entries_create_and_rename_without_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = Path::new("");
        let notes = Path::new("Notes");
        let entry = create_workspace_entry(&base, root, "Notes".into(), true).unwrap();
        assert_eq!(entry.relative, "Notes");
        assert_eq!(entry.kind, FileKind::Directory);
        let entry = create_workspace_entry(&base, notes, "中文.md".into(), false).unwrap();
        assert_eq!(Path::new(&entry.relative), notes.join("中文.md"));
        assert!(!entry.directory);
        assert_eq!(entry.kind, FileKind::Markdown);
        let source = base.join(&entry.relative);
        assert!(fs::read(&source).unwrap().is_empty());
        fs::write(&source, b"existing text").unwrap();

        for directory in [false, true] {
            let error =
                create_workspace_entry(&base, notes, "中文.md".into(), directory).unwrap_err();
            assert_eq!(error.code, "conflict");
        }
        assert_eq!(fs::read(&source).unwrap(), b"existing text");

        fs::write(base.join(notes).join("target.txt"), b"target").unwrap();
        let mut inner = workspace_test_state(&base);
        assert_eq!(
            rename_workspace_entry(
                &base,
                Path::new(&entry.relative),
                "target.txt".into(),
                &mut inner
            )
            .unwrap_err()
            .code,
            "conflict"
        );
        assert_eq!(
            fs::read(base.join(notes).join("target.txt")).unwrap(),
            b"target"
        );
        assert_eq!(fs::read(&source).unwrap(), b"existing text");

        let moved = rename_workspace_entry(
            &base,
            Path::new(&entry.relative),
            ".notes".into(),
            &mut inner,
        )
        .unwrap();
        assert_eq!(Path::new(&moved.entry.relative), notes.join(".notes"));
        assert_eq!(moved.entry.kind, FileKind::Text);
        assert!(!source.exists());

        fs::create_dir(base.join("Archive")).unwrap();
        assert_eq!(
            rename_workspace_entry(&base, notes, "Archive".into(), &mut inner)
                .unwrap_err()
                .code,
            "conflict"
        );
        let moved_dir = rename_workspace_entry(&base, notes, "Writing".into(), &mut inner).unwrap();
        assert!(moved_dir.entry.directory);
        assert_eq!(
            fs::read(base.join("Writing").join(".notes")).unwrap(),
            b"existing text"
        );
    }

    #[test]
    fn workspace_entry_names_and_parents_cannot_escape_authorized_root() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("selected");
        fs::create_dir(&base).unwrap();
        let base = base.canonicalize().unwrap();
        for name in [
            "",
            " ",
            ".",
            "..",
            "../x",
            "a/b",
            "a\\b",
            "a:b",
            "\0",
            ".DS_Store",
        ] {
            assert_eq!(
                create_workspace_entry(&base, Path::new(""), name.into(), false)
                    .unwrap_err()
                    .code,
                "invalid"
            );
        }
        assert_eq!(
            create_workspace_entry(&base, Path::new(".."), "outside".into(), false)
                .unwrap_err()
                .code,
            "permission"
        );
        assert_eq!(
            rename_workspace_entry(
                &base,
                Path::new(""),
                "new-root".into(),
                &mut workspace_test_state(&base)
            )
            .unwrap_err()
            .code,
            "invalid"
        );
        assert!(!dir.path().join("outside").exists());
    }

    #[cfg(unix)]
    #[test]
    fn workspace_entry_mutations_do_not_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("selected");
        let outside = dir.path().join("outside");
        fs::create_dir(&base).unwrap();
        fs::create_dir(&outside).unwrap();
        let base = base.canonicalize().unwrap();
        fs::write(outside.join("protected.md"), b"protected").unwrap();
        symlink(&outside, base.join("link")).unwrap();
        assert!(create_workspace_entry(&base, Path::new("link"), "new.md".into(), false).is_err());
        assert!(rename_workspace_entry(
            &base,
            Path::new("link"),
            "renamed".into(),
            &mut workspace_test_state(&base)
        )
        .is_err());
        assert!(!outside.join("new.md").exists());
        assert!(base.join("link").is_symlink());

        symlink(outside.join("protected.md"), base.join("file-link.md")).unwrap();
        assert!(rename_workspace_entry(
            &base,
            Path::new("file-link.md"),
            "rename-target.md".into(),
            &mut workspace_test_state(&base)
        )
        .is_err());
        assert!(
            create_workspace_entry(&base, Path::new(""), "file-link.md".into(), false).is_err()
        );
        assert_eq!(
            fs::read(outside.join("protected.md")).unwrap(),
            b"protected"
        );
    }

    #[test]
    fn workspace_rename_rebinds_open_file_and_draft_without_changing_revision() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let mut inner = workspace_test_state(&base);
        let source = base.join("current.md");
        fs::write(&source, b"initial\r\n").unwrap();
        let content = read_disk(&source).unwrap();
        let mut document = Document::create(
            "current.md".into(),
            Some(BoundPath::existing(&source).unwrap()),
            Some(content.version.clone()),
        );
        document.revision = 6;
        let id = document.id.clone();
        inner
            .pending_open
            .push(document.opened(Snapshot::decode(&content.bytes).unwrap(), false));
        inner.documents.insert(id.clone(), document);
        let mut draft = Snapshot::decode(b"edited\r\n").unwrap();
        draft.revision = 7;
        store_draft(&inner, &id, draft.clone()).unwrap();

        let result =
            rename_workspace_entry(&base, Path::new("current.md"), "new.txt".into(), &mut inner)
                .unwrap();
        let destination = base.join("new.txt");
        assert!(!result.draft_warning);
        assert_eq!(result.documents.len(), 1);
        assert_eq!(result.documents[0].document_id, id);
        assert_eq!(result.documents[0].kind, FileKind::Text);
        assert_eq!(result.documents[0].path, destination);
        assert_eq!(
            result.documents[0].disk_version,
            Some(content.version.clone())
        );
        assert_eq!(inner.pending_open[0].path.as_ref(), Some(&destination));
        assert_eq!(inner.pending_open[0].kind, FileKind::Text);
        assert_eq!(inner.documents[&id].revision, 6);

        let saved_draft: StoredDraft = read_json(&draft_path(&inner, &id).unwrap()).unwrap();
        assert_eq!(saved_draft.name, "new.txt");
        assert_eq!(saved_draft.snapshot, draft);
        assert_eq!(saved_draft.path.unwrap().asset_root, base);
        let path = inner.documents[&id].path.clone().unwrap();
        commit(&mut inner, &id, draft, path, Some(content.version)).unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(destination).unwrap(), b"edited\r\n");
    }

    #[test]
    fn workspace_folder_rename_rebinds_nested_documents_and_keeps_stale_versions() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let mut inner = workspace_test_state(&base);
        let folder = base.join("Notes").join("nested");
        fs::create_dir_all(&folder).unwrap();
        inner.workspaces.insert("nested".into(), folder.clone());
        let mut ids = Vec::new();
        for name in ["active.md", "recovery.md"] {
            let path = folder.join(name);
            fs::write(&path, b"original").unwrap();
            let saved = current_version(&path).unwrap();
            let doc = Document::create(
                name.into(),
                Some(BoundPath::existing(&path).unwrap()),
                saved,
            );
            ids.push(doc.id.clone());
            inner.documents.insert(doc.id.clone(), doc);
        }
        let mut draft = Snapshot::decode(b"draft").unwrap();
        draft.revision = 1;
        store_draft(&inner, &ids[1], draft.clone()).unwrap();
        inner.documents.remove(&ids[1]);
        fs::write(folder.join("active.md"), b"external edit").unwrap();

        let source = if base.join("notes").exists() {
            "notes"
        } else {
            "Notes"
        };
        let result =
            rename_workspace_entry(&base, Path::new(source), "Writing".into(), &mut inner).unwrap();
        let new_folder = base.join("Writing").join("nested");
        assert_eq!(result.documents.len(), 1);
        assert_eq!(inner.workspaces["nested"], new_folder);
        let active = &inner.documents[&ids[0]];
        let path = active.path.as_ref().unwrap();
        assert_eq!(path.asset_root, new_folder);
        assert_eq!(
            write_document(path, active.disk_version.as_deref(), b"would overwrite")
                .unwrap_err()
                .code,
            "conflict"
        );
        assert_eq!(
            fs::read(new_folder.join("active.md")).unwrap(),
            b"external edit"
        );
        let stored: StoredDraft = read_json(&draft_path(&inner, &ids[1]).unwrap()).unwrap();
        assert_eq!(stored.snapshot, draft);
        assert_eq!(stored.path.unwrap().target, new_folder.join("recovery.md"));
    }

    #[cfg(unix)]
    #[test]
    fn workspace_rename_rebinds_a_symlink_open_to_the_moved_regular_file() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let mut inner = workspace_test_state(&base);
        let source = base.join("note.md");
        fs::write(&source, b"same file").unwrap();
        let alias = base.join("alias.md");
        symlink(&source, &alias).unwrap();
        let separate = base.join("hard-link.md");
        fs::hard_link(&source, &separate).unwrap();
        let doc = Document::create(
            "alias.md".into(),
            Some(BoundPath::existing(&alias).unwrap()),
            current_version(&source).unwrap(),
        );
        let id = doc.id.clone();
        inner.documents.insert(id.clone(), doc);
        let untouched = Document::create(
            "hard-link.md".into(),
            Some(BoundPath::existing(&separate).unwrap()),
            current_version(&source).unwrap(),
        );
        let untouched_id = untouched.id.clone();
        inner.documents.insert(untouched_id.clone(), untouched);

        let result =
            rename_workspace_entry(&base, Path::new("note.md"), "moved.md".into(), &mut inner)
                .unwrap();
        assert_eq!(result.documents.len(), 1);
        assert_eq!(result.documents[0].document_id, id);
        assert_eq!(result.documents[0].path, base.join("moved.md"));
        assert_eq!(
            inner.documents[&untouched_id]
                .path
                .as_ref()
                .unwrap()
                .selected,
            separate
        );
        assert!(fs::symlink_metadata(alias)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn pending_open_cannot_bind_to_a_replaced_workspace_entry() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let source = base.join("notes.md");
        fs::write(&source, b"original").unwrap();
        let OpenCandidate::Text {
            bound,
            disk_version,
            ..
        } = read_open_candidate(&source).unwrap()
        else {
            panic!("Markdown should open in the editor");
        };
        check_open_binding(&bound, &disk_version).unwrap();

        rename_workspace_entry(
            &base,
            Path::new("notes.md"),
            "renamed.md".into(),
            &mut workspace_test_state(&base),
        )
        .unwrap();
        fs::write(&source, b"replacement").unwrap();
        assert_eq!(
            check_open_binding(&bound, &disk_version).unwrap_err().code,
            "conflict"
        );
    }

    #[test]
    fn resolves_relative_images_and_rejects_scope_escape() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("workspace");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("a.md"), b"").unwrap();
        fs::write(root.join("中 文.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(dir.path().join("outside.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let path = BoundPath::existing(&root.join("a.md")).unwrap();
        let document = Document::create("a.md".into(), Some(path), None);
        let workspaces = HashMap::new();
        assert!(
            resolve_local_reference(&document, &workspaces, "%E4%B8%AD%20%E6%96%87.png").is_ok()
        );
        assert_eq!(
            resolve_local_reference(&document, &workspaces, "../outside.png")
                .unwrap_err()
                .code,
            "permission"
        );
        assert_eq!(
            resolve_local_reference(&document, &workspaces, "https://example.org/a.png")
                .unwrap_err()
                .code,
            "permission"
        );
    }
}

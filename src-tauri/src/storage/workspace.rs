#[cfg(unix)]
use super::open_absolute;
use crate::error::{ApiError, Result};
use serde::Serialize;
#[cfg(unix)]
use std::fs::File;
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

const MARKDOWN_TYPES: &[&str] = &["md", "markdown"];

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FileKind {
    Markdown,
    Text,
    Image,
    Pdf,
    Binary,
    Directory,
}

#[derive(Debug, Serialize)]
pub(crate) struct DirectoryEntry {
    pub(crate) name: String,
    pub(crate) relative: String,
    pub(crate) directory: bool,
    pub(crate) kind: FileKind,
}

pub(crate) fn name_for(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

pub(crate) fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            MARKDOWN_TYPES
                .iter()
                .any(|kind| kind.eq_ignore_ascii_case(extension))
        })
}

pub(crate) fn document_kind(path: &Path) -> FileKind {
    if is_markdown(path) {
        FileKind::Markdown
    } else {
        FileKind::Text
    }
}

pub(crate) fn extension(path: &Path) -> String {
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

pub(crate) fn resolve_tree_path(root: &Path, relative: &str) -> Result<PathBuf> {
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

pub(crate) fn directory_entries(dir: &Path, relative: &Path) -> Result<Vec<DirectoryEntry>> {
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

pub(crate) fn entry_name(name: &str) -> Result<()> {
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

pub(crate) struct WorkspaceDirectory {
    pub(crate) path: PathBuf,
    #[cfg(unix)]
    handle: File,
}

pub(crate) struct ExistingWorkspaceEntry {
    pub(crate) directory: bool,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl ExistingWorkspaceEntry {
    pub(crate) fn moved_path(
        &self,
        source: &Path,
        destination: &Path,
        path: &Path,
    ) -> Option<PathBuf> {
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
    pub(crate) fn open(base: &Path, parent: &Path) -> Result<Self> {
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

    pub(crate) fn create(&self, name: &str, directory: bool) -> Result<()> {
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

    pub(crate) fn existing_entry(&self, name: &str) -> Result<ExistingWorkspaceEntry> {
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

    pub(crate) fn rename(&self, from: &str, to: &str) -> Result<()> {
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

pub(crate) fn make_directory_entry(parent: &Path, name: String, directory: bool) -> DirectoryEntry {
    DirectoryEntry {
        relative: parent.join(&name).to_string_lossy().into_owned(),
        kind: entry_kind(Path::new(&name), directory),
        name,
        directory,
    }
}

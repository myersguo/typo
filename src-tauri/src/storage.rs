mod workspace;

pub(crate) use workspace::{
    directory_entries, document_kind, entry_name, extension, is_markdown, make_directory_entry,
    name_for, resolve_tree_path, DirectoryEntry, ExistingWorkspaceEntry, FileKind,
    WorkspaceDirectory,
};

use crate::error::{ApiError, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::path::Component;
use std::{
    fs::{File, Metadata},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::{NamedTempFile, TempDir};

pub(crate) const MAX_EDITOR_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct BoundPath {
    pub(crate) selected: PathBuf,
    pub(crate) target: PathBuf,
    #[serde(default)]
    pub(crate) asset_root: PathBuf,
}

impl BoundPath {
    pub(crate) fn existing(path: &Path) -> Result<Self> {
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

    pub(crate) fn save_target(path: &Path) -> Result<Self> {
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

    pub(crate) fn checked_asset_root(&self) -> Result<PathBuf> {
        self.check_location()?;
        let current = Self::canonical_parent(&self.selected)?;
        if self.asset_root.as_os_str().is_empty() || current == self.asset_root {
            return Ok(current);
        }
        Err(ApiError::conflict())
    }

    pub(crate) fn check_location(&self) -> Result<()> {
        match Self::save_target(&self.selected) {
            Ok(current) if current.target == self.target => Ok(()),
            _ => Err(ApiError::conflict()),
        }
    }
}

pub(crate) struct DiskContent {
    pub(crate) bytes: Vec<u8>,
    pub(crate) version: String,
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

pub(crate) fn file_version(bytes: &[u8], metadata: &Metadata) -> String {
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

pub(crate) fn read_disk(path: &Path) -> Result<DiskContent> {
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

pub(crate) fn current_version(path: &Path) -> Result<Option<String>> {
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
pub(crate) fn open_absolute(path: &Path, directory: bool) -> io::Result<File> {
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
pub(crate) fn open_absolute(path: &Path, _: bool) -> io::Result<File> {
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

pub(crate) fn write_document(
    bound: &BoundPath,
    expected: Option<&str>,
    bytes: &[u8],
) -> Result<String> {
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

pub(crate) fn check_open_binding(bound: &BoundPath, version: &str) -> Result<()> {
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

pub(crate) fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T> {
    let file = File::open(path)?;
    serde_json::from_reader(file).map_err(|_| ApiError::new("invalid", "本地记录无法读取。"))
}

pub(crate) fn stage_json<T: Serialize>(path: &Path, value: &T) -> Result<NamedTempFile> {
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::new("invalid", "缺少本地记录目录。"))?;
    let mut file = NamedTempFile::new_in(parent)?;
    serde_json::to_writer(file.as_file_mut(), value)
        .map_err(|error| ApiError::new("io", error.to_string()))?;
    file.as_file().sync_all()?;
    Ok(file)
}

pub(crate) fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    stage_json(path, value)?
        .persist(path)
        .map_err(|error| ApiError::from(error.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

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
}

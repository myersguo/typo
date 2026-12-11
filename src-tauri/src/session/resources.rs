use super::{document, open_candidate, read_bound_candidate, AppState, Document, Opened};
use crate::{
    error::{ApiError, Result},
    storage::{open_absolute, BoundPath},
};
use percent_encoding::percent_decode_str;
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const IMAGE_TYPES: &[&str] = &["png", "jpg", "jpeg", "gif", "webp"];

pub(super) fn resolve_local_reference(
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

pub(crate) fn open_document_link(
    state: &AppState,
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
    open_candidate(state, read_bound_candidate(bound)?)
}

pub(super) fn image_extension(bytes: &[u8]) -> Option<&'static str> {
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

pub(crate) fn load_image(path: &Path) -> Result<Vec<u8>> {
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

pub(crate) fn read_image(
    state: &AppState,
    document_id: String,
    reference: String,
) -> Result<Vec<u8>> {
    let path = {
        let inner = state.lock()?;
        resolve_local_reference(
            document(&inner, &document_id)?,
            &inner.workspaces,
            &reference,
        )?
    };
    load_image(&path)
}

pub(crate) fn import_image(
    state: &AppState,
    document_id: String,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<String> {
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
    Ok(format!("assets/{url}"))
}

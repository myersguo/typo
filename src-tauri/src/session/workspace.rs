use super::{
    document, drafts::StoredDraft, open_selected, refresh_watches, AppState, Inner, Opened,
};
use crate::{
    error::{ApiError, Result},
    storage::{
        directory_entries, entry_name, make_directory_entry, name_for, read_json,
        resolve_tree_path, stage_json, BoundPath, DirectoryEntry, ExistingWorkspaceEntry, FileKind,
        WorkspaceDirectory,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize)]
pub(crate) struct Workspace {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum CopyPathTarget {
    Document {
        document_id: String,
    },
    WorkspaceEntry {
        workspace_id: String,
        relative: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RenamedDocument {
    pub(super) document_id: String,
    pub(super) name: String,
    pub(super) kind: FileKind,
    pub(super) path: PathBuf,
    pub(super) disk_version: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenameResult {
    pub(super) entry: DirectoryEntry,
    pub(super) documents: Vec<RenamedDocument>,
    pub(super) draft_warning: bool,
}

pub(crate) fn open_workspace(state: &AppState, path: PathBuf) -> Result<Workspace> {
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
    Ok(workspace)
}

pub(crate) fn open_entry(
    state: &AppState,
    workspace_id: String,
    relative: String,
) -> Result<Option<Opened>> {
    let path = {
        let inner = state.lock()?;
        let base = root(&inner, &workspace_id)?;
        resolve_tree_path(base, &relative)?
    };
    open_selected(state, &path)
}

pub(crate) fn list_directory(
    state: &AppState,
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

fn root<'a>(inner: &'a Inner, id: &str) -> Result<&'a Path> {
    inner
        .workspaces
        .get(id)
        .map(PathBuf::as_path)
        .ok_or_else(|| ApiError::new("permission", "请先打开文件夹。"))
}

pub(crate) fn path_for_copy(
    state: &AppState,
    target: CopyPathTarget,
    relative: bool,
) -> Result<PathBuf> {
    let inner = state.lock()?;
    match target {
        CopyPathTarget::Document { document_id } => {
            let bound = document(&inner, &document_id)?
                .path
                .as_ref()
                .ok_or_else(|| ApiError::new("needsSaveAs", "请先保存文档。"))?;
            if !relative {
                return Ok(bound.selected.clone());
            }
            let path = inner
                .workspaces
                .values()
                .find_map(|base| {
                    bound
                        .selected
                        .strip_prefix(base)
                        .or_else(|_| bound.target.strip_prefix(base))
                        .ok()
                })
                .or_else(|| bound.selected.file_name().map(Path::new))
                .ok_or_else(|| ApiError::new("invalid", "无法确定文件名。"))?;
            Ok(path.to_owned())
        }
        CopyPathTarget::WorkspaceEntry {
            workspace_id,
            relative: entry,
        } => {
            let base = root(&inner, &workspace_id)?;
            resolve_tree_path(base, &entry)?;
            if relative {
                Ok(if entry.is_empty() { "." } else { &entry }.into())
            } else if entry.is_empty() {
                Ok(base.to_owned())
            } else {
                Ok(base.join(entry))
            }
        }
    }
}

pub(super) fn create_workspace_entry(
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

pub(super) fn rename_workspace_entry(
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

pub(crate) fn create_entry(
    state: &AppState,
    workspace_id: String,
    parent: String,
    name: String,
    directory: bool,
) -> Result<DirectoryEntry> {
    let inner = state.lock()?;
    create_workspace_entry(
        root(&inner, &workspace_id)?,
        Path::new(&parent),
        name,
        directory,
    )
}

pub(crate) fn rename_entry(
    state: &AppState,
    workspace_id: String,
    relative: String,
    name: String,
) -> Result<RenameResult> {
    let mut inner = state.lock()?;
    let base = root(&inner, &workspace_id)?.to_owned();
    rename_workspace_entry(&base, Path::new(&relative), name, &mut inner)
}

use super::{document, refresh_watches, AppState, Document, Inner, Opened};
use crate::{
    codec::Snapshot,
    error::{ApiError, Result},
    storage::{read_disk, read_json, write_json, BoundPath},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StoredDraft {
    id: String,
    pub(super) name: String,
    updated: u64,
    pub(super) path: Option<BoundPath>,
    disk_version: Option<String>,
    pub(super) snapshot: Snapshot,
}

#[derive(Serialize)]
pub(crate) struct Draft {
    id: String,
    name: String,
    updated: u64,
}

pub(super) fn draft_path(inner: &Inner, id: &str) -> Result<PathBuf> {
    let key = Uuid::parse_str(id).map_err(|_| ApiError::new("invalid", "草稿标识无效。"))?;
    Ok(inner.draft_dir.join(format!("{key}.json")))
}

pub(super) fn remove_draft(inner: &mut Inner, id: &str, revision: Option<u64>) -> Result<()> {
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

pub(crate) fn write_draft(state: &AppState, document_id: String, snapshot: Snapshot) -> Result<()> {
    store_draft(&*state.lock()?, &document_id, snapshot)
}

pub(super) fn store_draft(inner: &Inner, document_id: &str, snapshot: Snapshot) -> Result<()> {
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

pub(crate) fn list_drafts(state: &AppState) -> Result<Vec<Draft>> {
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

pub(crate) fn restore_draft(state: &AppState, draft_id: String) -> Result<Opened> {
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

pub(crate) fn discard_draft(
    state: &AppState,
    draft_id: String,
    revision: Option<u64>,
) -> Result<()> {
    remove_draft(&mut *state.lock()?, &draft_id, revision)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscardedDraft {
    draft_id: String,
    revision: u64,
}

pub(crate) fn discard_exit_drafts(state: &AppState, drafts: Option<Vec<DiscardedDraft>>) {
    if let (Some(drafts), Ok(mut inner)) = (drafts, state.lock()) {
        for draft in drafts {
            // A failed cleanup leaves the recovery file intact without canceling exit.
            let _ = remove_draft(&mut inner, &draft.draft_id, Some(draft.revision));
        }
    }
}

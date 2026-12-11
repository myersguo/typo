use super::AppState;
use crate::{error::Result, storage::current_version};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentChanged {
    document_id: String,
}

pub(crate) fn observe_file_changes(
    state: &AppState,
    paths: Option<&[PathBuf]>,
) -> Result<(Vec<DocumentChanged>, bool)> {
    let (checks, directory_changed) = {
        let inner = state.lock()?;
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
        let mut inner = state.lock()?;
        for (id, bound, version, revision, observed) in observations {
            let Some(doc) = inner.documents.get_mut(&id) else {
                continue;
            };
            if doc.apply_file_observation(&bound, version.as_deref(), revision, observed) {
                changed.push(DocumentChanged { document_id: id });
            }
        }
    }
    Ok((changed, directory_changed))
}

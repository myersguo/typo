use super::{
    drafts::{draft_path, store_draft, StoredDraft},
    resources::resolve_local_reference,
    workspace::{create_workspace_entry, rename_workspace_entry},
    *,
};
use crate::storage::{directory_entries, read_disk};
use std::fs;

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
fn save_as_rechecks_destination_after_replace_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let (watches, send, _receive) = crate::watcher::channel().unwrap();
    let state = AppState::new(
        dir.path().join("preferences.json"),
        dir.path().to_owned(),
        false,
        watches,
        send,
    );
    let opened = new_document(&state).unwrap();
    let target = dir.path().join("existing.md");
    fs::write(&target, b"original").unwrap();
    let snapshot = Snapshot::decode(b"new document").unwrap();
    let save_as = |confirm_replace: &dyn Fn(&Path) -> bool| {
        save_document_as(
            &state,
            opened.document_id.clone(),
            snapshot.clone(),
            None,
            target.clone(),
            true,
            confirm_replace,
        )
    };

    assert!(save_as(&|_| false).unwrap().is_none());
    assert_eq!(fs::read(&target).unwrap(), b"original");
    let result = save_as(&|path| {
        assert_eq!(path, target);
        fs::write(path, b"external update").unwrap();
        true
    });
    assert_eq!(result.err().unwrap().code, "conflict");
    assert_eq!(fs::read(&target).unwrap(), b"external update");
    assert!(save_as(&|_| true).unwrap().is_some());
    assert_eq!(fs::read(&target).unwrap(), b"new document");
}

#[test]
fn file_observations_ignore_stale_revisions_and_deduplicate_conflicts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("document.md");
    fs::write(&path, b"file").unwrap();
    let bound = BoundPath::existing(&path).unwrap();
    let mut doc = Document::create(
        "document.md".into(),
        Some(bound.clone()),
        Some("saved".into()),
    );
    doc.revision = 2;

    assert!(!doc.apply_file_observation(&bound, Some("saved"), 1, None));
    assert!(doc.observed.is_none());
    assert!(doc.apply_file_observation(&bound, Some("saved"), 2, None));
    assert!(!doc.apply_file_observation(&bound, Some("saved"), 2, None));
    assert!(!doc.apply_file_observation(&bound, Some("saved"), 2, Some("saved".into())));
    assert!(doc.apply_file_observation(&bound, Some("saved"), 2, None));
}

#[test]
fn draft_cleanup_does_not_discard_newer_or_resurrect_stale_content() {
    let dir = tempfile::tempdir().unwrap();
    let mut inner = Inner {
        documents: HashMap::new(),
        workspaces: HashMap::new(),
        draft_floor: HashMap::new(),
        watches: Watches::new(
            notify::recommended_watcher(|_: notify::Result<notify::Event>| {}).unwrap(),
        ),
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
        watches: Watches::new(
            notify::recommended_watcher(|_: notify::Result<notify::Event>| {}).unwrap(),
        ),
        preferences_file: base.join("preferences.json"),
        draft_dir,
        ready: false,
        pending_open: Vec::new(),
        pending_open_errors: Vec::new(),
    }
}

#[test]
fn document_copy_uses_selected_path_and_workspace_relative_path() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let workspace = base.join("project");
    let subfolder = workspace.join("notes");
    let sibling = base.join("project-backup");
    fs::create_dir_all(&subfolder).unwrap();
    fs::create_dir(&sibling).unwrap();
    let path = subfolder.join("中文.md");
    let outside = sibling.join("other.md");
    fs::write(&path, "").unwrap();
    fs::write(&outside, "").unwrap();
    let (watches, send, _receive) = crate::watcher::channel().unwrap();
    let state = AppState::new(
        base.join("preferences.json"),
        base.clone(),
        false,
        watches,
        send,
    );
    open_workspace(&state, workspace).unwrap();
    let copy = |opened: &Opened, relative| {
        path_for_copy(
            &state,
            CopyPathTarget::Document {
                document_id: opened.document_id.clone(),
            },
            relative,
        )
    };
    let opened = open_selected(&state, &path).unwrap().unwrap();
    assert_eq!(copy(&opened, false).unwrap(), path);
    assert_eq!(copy(&opened, true).unwrap(), Path::new("notes/中文.md"));
    let opened = open_selected(&state, &outside).unwrap().unwrap();
    assert_eq!(copy(&opened, true).unwrap(), Path::new("other.md"));
    let untitled = new_document(&state).unwrap();
    assert_eq!(copy(&untitled, false).unwrap_err().code, "needsSaveAs");
}

#[test]
fn workspace_copy_reuses_authorized_entry_paths() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let workspace = base.join("project");
    fs::create_dir(&workspace).unwrap();
    let (watches, send, _receive) = crate::watcher::channel().unwrap();
    let state = AppState::new(
        base.join("preferences.json"),
        base.clone(),
        false,
        watches,
        send,
    );
    state
        .lock()
        .unwrap()
        .workspaces
        .insert("workspace".into(), workspace.clone());
    let path = workspace.join("new notes");
    fs::create_dir(&path).unwrap();
    let copy = |entry: &str, relative| {
        path_for_copy(
            &state,
            CopyPathTarget::WorkspaceEntry {
                workspace_id: "workspace".into(),
                relative: entry.into(),
            },
            relative,
        )
    };
    assert_eq!(copy("new notes", false).unwrap(), path);
    assert_eq!(copy("new notes", true).unwrap(), Path::new("new notes"));
    assert_eq!(copy("", false).unwrap().as_os_str(), workspace.as_os_str());
    assert_eq!(copy("", true).unwrap(), Path::new("."));
    assert_eq!(copy("..", false).unwrap_err().code, "permission");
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
        let error = create_workspace_entry(&base, notes, "中文.md".into(), directory).unwrap_err();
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
    assert!(create_workspace_entry(&base, Path::new(""), "file-link.md".into(), false).is_err());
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
        rename_workspace_entry(&base, Path::new("note.md"), "moved.md".into(), &mut inner).unwrap();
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
    assert!(resolve_local_reference(&document, &workspaces, "%E4%B8%AD%20%E6%96%87.png").is_ok());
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

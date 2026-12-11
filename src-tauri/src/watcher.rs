use crate::storage::BoundPath;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

pub(crate) type FileEvent = Option<Vec<PathBuf>>;

pub(crate) struct Watches {
    watcher: RecommendedWatcher,
    watched: HashMap<PathBuf, RecursiveMode>,
}

impl Watches {
    pub(crate) fn new(watcher: RecommendedWatcher) -> Self {
        Self {
            watcher,
            watched: HashMap::new(),
        }
    }

    pub(crate) fn refresh<'a>(
        &mut self,
        paths: impl Iterator<Item = &'a BoundPath>,
        workspace_roots: impl Iterator<Item = &'a PathBuf>,
    ) {
        let mut desired = HashMap::new();
        for bound in paths {
            for path in [&bound.target, &bound.selected] {
                if let Some(parent) = path.parent() {
                    desired.insert(parent.to_owned(), RecursiveMode::NonRecursive);
                }
                if path.is_file() {
                    desired.insert(path.clone(), RecursiveMode::NonRecursive);
                }
            }
        }
        for workspace in workspace_roots {
            desired.insert(workspace.clone(), RecursiveMode::Recursive);
        }

        self.watched.retain(|path, mode| {
            if desired.get(path) == Some(mode) {
                return true;
            }
            let _ = self.watcher.unwatch(path);
            false
        });
        for (path, mode) in desired {
            if !self.watched.contains_key(&path) && self.watcher.watch(&path, mode).is_ok() {
                self.watched.insert(path, mode);
            }
        }
    }
}

pub(crate) fn channel(
) -> notify::Result<(Watches, mpsc::Sender<FileEvent>, mpsc::Receiver<FileEvent>)> {
    let (send, receive) = mpsc::channel();
    let watcher_sender = send.clone();
    let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            if !matches!(event.kind, EventKind::Access(_)) {
                let _ = watcher_sender.send(Some(event.paths));
            }
        }
    })?;
    Ok((Watches::new(watcher), send, receive))
}

pub(crate) fn start(
    receive: mpsc::Receiver<FileEvent>,
    on_change: impl Fn(Option<&[PathBuf]>) + Send + 'static,
) {
    std::thread::spawn(move || {
        while let Ok(mut paths) = receive.recv() {
            let until = Instant::now() + Duration::from_millis(90);
            while let Ok(more) =
                receive.recv_timeout(until.saturating_duration_since(Instant::now()))
            {
                match (&mut paths, more) {
                    (Some(paths), Some(more)) => paths.extend(more),
                    (_, None) => paths = None,
                    (None, Some(_)) => {}
                }
                if Instant::now() >= until {
                    break;
                }
            }
            on_change(paths.as_deref());
        }
    });
}

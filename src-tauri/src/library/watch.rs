use super::{active_inventory, state, LibraryGroup};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

type Snapshot = BTreeMap<String, (u64, Option<i64>)>;

fn snapshot(groups: &[LibraryGroup]) -> Snapshot {
    groups
        .iter()
        .flat_map(|group| &group.files)
        .filter(|file| !file.archived)
        .map(|file| (file.path.clone(), (file.size_bytes, file.modified_ns)))
        .collect()
}

fn active_snapshot(root: &Path, database: &Path) -> Result<Snapshot, String> {
    let policy = state::archive_policy(root, database)?;
    let groups = active_inventory(root, &policy, || Ok(()))
        .map_err(|error| format!("Could not check the library: {error}"))?;
    Ok(snapshot(&groups))
}

#[derive(Default)]
pub(crate) struct LibraryWatch(Mutex<Option<Watch>>);

struct Watch {
    root: PathBuf,
    database: PathBuf,
    changes: Option<platform::Changes>,
    files: Snapshot,
    settling: bool,
    dirty: bool,
    last_check: Instant,
    last_content_check: Instant,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Poll {
    Idle,
    Settling,
    Changed,
}

impl Watch {
    fn observe(&mut self, files: Snapshot, notified: bool, now: Instant) -> Poll {
        self.last_check = now;
        // A replacement may preserve both length and modification time. Even
        // an identical listing needs a content check after a native signal.
        self.dirty |= notified;
        if files != self.files || (notified && !self.settling) {
            self.files = files;
            self.settling = true;
            self.dirty = true;
            return Poll::Settling;
        }
        self.settling = false;
        if std::mem::take(&mut self.dirty)
            || now.duration_since(self.last_content_check) >= Duration::from_secs(600)
        {
            self.last_content_check = now;
            return Poll::Changed;
        }
        Poll::Idle
    }

    fn poll(&mut self) -> Result<Poll, String> {
        let notified = match self.changes.as_ref().map(platform::Changes::poll) {
            Some(None) => {
                self.changes = None;
                true
            }
            signal => signal.flatten().unwrap_or(false),
        };
        let fallback = Duration::from_secs(if self.changes.is_some() { 30 } else { 5 });
        if !self.settling && !notified && self.last_check.elapsed() < fallback {
            return Ok(Poll::Idle);
        }
        // Retry after a disconnected drive or failed enumeration, even when
        // the consumed notification was the only evidence of a replacement.
        self.dirty |= notified;
        let files = active_snapshot(&self.root, &self.database)?;
        Ok(self.observe(files, notified, Instant::now()))
    }
}

pub(super) fn scan_and_watch(
    app: &AppHandle,
    root: PathBuf,
    database: &Path,
) -> Result<Vec<LibraryGroup>, String> {
    // Arm before enumeration so additions during a slow startup are caught.
    let changes = platform::Changes::open(&root);
    let groups = state::scan(&root, database)?;
    let now = Instant::now();
    let watch = Watch {
        root,
        database: database.to_owned(),
        changes,
        files: snapshot(&groups),
        settling: true,
        dirty: false,
        last_check: now,
        last_content_check: now,
    };
    *app.state::<LibraryWatch>()
        .inner()
        .0
        .lock()
        .map_err(|_| "Cannot start library monitoring")? = Some(watch);
    Ok(groups)
}

#[tauri::command]
pub(crate) async fn poll_library_changes(path: PathBuf, app: AppHandle) -> Result<Poll, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<LibraryWatch>();
        let mut active = state
            .inner()
            .0
            .lock()
            .map_err(|_| "Cannot check library monitoring")?;
        let Some(watch) = active.as_mut().filter(|watch| watch.root == path) else {
            return Ok(Poll::Idle);
        };
        watch.poll()
    })
    .await
    .map_err(|error| format!("Library monitor stopped: {error}"))?
}

#[cfg(windows)]
mod platform {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows_sys::Win32::Foundation::{
        HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        FILE_NOTIFY_CHANGE_SIZE,
    };
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    // The owned kernel handle can be used from any worker. Access is serialized
    // by LibraryWatch; only Drop closes it.
    pub(super) struct Changes(usize);

    impl Changes {
        pub(super) fn open(root: &Path) -> Option<Self> {
            let path: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
            let filter = FILE_NOTIFY_CHANGE_DIR_NAME
                | FILE_NOTIFY_CHANGE_FILE_NAME
                | FILE_NOTIFY_CHANGE_LAST_WRITE
                | FILE_NOTIFY_CHANGE_SIZE;
            // The terminated path remains valid until the call returns.
            let handle = unsafe { FindFirstChangeNotificationW(path.as_ptr(), 1, filter) };
            if handle == INVALID_HANDLE_VALUE {
                None
            } else {
                Some(Self(handle as usize))
            }
        }

        pub(super) fn poll(&self) -> Option<bool> {
            // Never occupy a worker waiting for file events.
            unsafe {
                match WaitForSingleObject(self.0 as HANDLE, 0) {
                    WAIT_TIMEOUT => Some(false),
                    WAIT_OBJECT_0 if FindNextChangeNotification(self.0 as HANDLE) != 0 => {
                        Some(true)
                    }
                    _ => None,
                }
            }
        }
    }

    impl Drop for Changes {
        fn drop(&mut self) {
            unsafe { FindCloseChangeNotification(self.0 as HANDLE) };
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;
    pub(super) struct Changes;

    impl Changes {
        pub(super) fn open(_: &Path) -> Option<Self> {
            None
        }

        pub(super) fn poll(&self) -> Option<bool> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passive_discovery_uses_the_library_archive_and_extension_rules() {
        use std::fs;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("library");
        let database = temp.path().join("state.sqlite3");
        let archive = root.join(crate::flight_archive::ARCHIVE_DIRECTORY);
        fs::create_dir_all(&archive).unwrap();
        fs::write(archive.join("old.csv"), b"skip").unwrap();
        fs::write(root.join("notes.md"), b"unchanged").unwrap();
        let first = state::scan(&root, &database).unwrap();
        assert!(snapshot(&first).is_empty());
        let file = root.join("New.LOG");
        fs::write(&file, b"new").unwrap();
        let next = active_snapshot(&root, &database).unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[file.to_str().unwrap()].0, 3);
        assert_eq!(
            next,
            snapshot(&state::passive_scan(&root, &database).unwrap())
        );
        assert_eq!(fs::read(root.join("notes.md")).unwrap(), b"unchanged");
    }

    #[test]
    fn settle_bursts_replacements_and_missed_notifications() {
        let now = Instant::now();
        let mut watch = Watch {
            root: PathBuf::new(),
            database: PathBuf::new(),
            changes: None,
            files: Snapshot::new(),
            settling: true,
            dirty: false,
            last_check: now,
            last_content_check: now,
        };
        let mut files = Snapshot::new();
        assert_eq!(watch.observe(files.clone(), false, now), Poll::Idle);
        files.insert("first.csv".into(), (5, Some(1)));
        assert_eq!(watch.observe(files.clone(), true, now), Poll::Settling);
        files.insert("first.csv".into(), (100, Some(2)));
        files.insert("second.log".into(), (60, Some(1)));
        assert_eq!(watch.observe(files.clone(), false, now), Poll::Settling);
        assert_eq!(watch.observe(files.clone(), false, now), Poll::Changed);
        assert_eq!(watch.observe(files.clone(), false, now), Poll::Idle);
        assert_eq!(watch.observe(files.clone(), true, now), Poll::Settling);
        assert_eq!(watch.observe(files.clone(), false, now), Poll::Changed);
        assert_eq!(
            watch.observe(files.clone(), false, now + Duration::from_secs(600)),
            Poll::Changed
        );
        files.clear();
        assert_eq!(
            watch.observe(files.clone(), false, now + Duration::from_secs(601)),
            Poll::Settling
        );
        assert_eq!(
            watch.observe(files, false, now + Duration::from_secs(602)),
            Poll::Changed
        );
    }
}

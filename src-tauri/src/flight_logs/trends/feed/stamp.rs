//! Metadata hint for routine reuse only. A missing signature requires reading
//! the content, as does explicit verification even when the signature matches.
use std::fs::File;
use std::io;

#[cfg(windows)]
pub(super) fn signature(file: &File) -> io::Result<Option<String>> {
    use std::mem::size_of;
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FILE_ID_INFO,
    };

    let meta = file.metadata()?;
    let mut id = FILE_ID_INFO::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: file owns the handle through both synchronous calls. Each
    // information class has its matching writable structure and byte count.
    let (has_id, has_basic) = unsafe {
        let has_id = GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&raw mut id).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        ) != 0;
        let has_basic = GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&raw mut basic).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        ) != 0;
        (has_id, has_basic)
    };
    let index = u128::from_le_bytes(id.FileId.Identifier);
    let identity = if has_id && id.VolumeSerialNumber != 0 && index != 0 {
        Some(format!("128:{}:{index}", id.VolumeSerialNumber))
    } else {
        // A legacy index can help distinguish replacements, but on FAT it
        // may be reused. Keep this fallback eligible for activity probes.
        let mut legacy = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: legacy is writable and file keeps the handle alive.
        let available =
            unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut legacy) != 0 };
        let index = (u64::from(legacy.nFileIndexHigh) << 32) | u64::from(legacy.nFileIndexLow);
        available.then(|| format!("64:{}:{index}", legacy.dwVolumeSerialNumber))
    };
    let changed = if has_basic { basic.ChangeTime } else { 0 };
    Ok(windows_stamp(
        meta.len(),
        meta.last_write_time(),
        meta.creation_time(),
        changed,
        identity.as_deref(),
    ))
}

#[cfg(windows)]
fn windows_stamp(
    len: u64,
    modified: u64,
    created: u64,
    changed: i64,
    identity: Option<&str>,
) -> Option<String> {
    if modified == 0 {
        return None;
    }
    let id = identity.unwrap_or("unknown");
    let prefix = if changed > 0 && id.starts_with("128:") {
        ""
    } else {
        "weak:"
    };
    Some(format!(
        "{prefix}win:{id}:{len}:{modified}:{created}:{changed}"
    ))
}

#[cfg(unix)]
pub(super) fn signature(file: &File) -> io::Result<Option<String>> {
    use std::os::unix::fs::MetadataExt;

    let meta = file.metadata()?;
    let prefix = if meta.ino() == 0 || (meta.ctime() == 0 && meta.ctime_nsec() == 0) {
        "weak:"
    } else {
        ""
    };
    Ok(Some(format!(
        "{prefix}unix:{}:{}:{}:{}:{}:{}:{}",
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.mtime(),
        meta.mtime_nsec(),
        meta.ctime(),
        meta.ctime_nsec()
    )))
}

#[cfg(not(any(unix, windows)))]
pub(super) fn signature(_: &File) -> io::Result<Option<String>> {
    Ok(None)
}

#[cfg(all(test, any(windows, unix)))]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::time::Duration;

    fn stamp(path: &Path) -> String {
        signature(&File::open(path).unwrap())
            .unwrap()
            .expect("file identity")
    }

    #[cfg(windows)]
    #[test]
    fn limited_filesystems_keep_weak_metadata_for_reuse() {
        let weak = windows_stamp(3, 1, 2, 0, None).unwrap();
        assert!(weak.starts_with("weak:"));
        assert_ne!(windows_stamp(3, 1, 3, 0, None).unwrap(), weak);
        assert!(windows_stamp(3, 1, 2, 4, Some("64:1:2"))
            .unwrap()
            .starts_with("weak:"));
        assert!(windows_stamp(3, 1, 2, 0, Some("128:1:2"))
            .unwrap()
            .starts_with("weak:"));
        assert!(windows_stamp(3, 0, 2, 0, None).is_none());
    }

    #[test]
    fn reopening_is_stable_but_an_equal_size_and_time_replacement_is_distinct() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recording.csv");
        fs::write(&path, b"one").unwrap();
        let original = stamp(&path);
        assert_eq!(original, stamp(&path));
        let modified = path.metadata().unwrap().modified().unwrap();
        fs::rename(&path, dir.path().join("previous.csv")).unwrap();
        fs::write(&path, b"two").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(path.metadata().unwrap().modified().unwrap(), modified);
        assert_ne!(original, stamp(&path));
    }

    #[test]
    fn in_place_edit_with_restored_write_time_changes_signature() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recording.csv");
        fs::write(&path, b"one").unwrap();
        let original = stamp(&path);
        let modified = path.metadata().unwrap().modified().unwrap();
        // Cross a filesystem clock tick even on Windows with a coarse timer.
        std::thread::sleep(Duration::from_millis(50));
        fs::write(&path, b"two").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(path.metadata().unwrap().modified().unwrap(), modified);
        assert_ne!(original, stamp(&path));
    }
}

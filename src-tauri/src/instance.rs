//! Select the Windows profile before Tauri resolves app directories or creates WebView2.
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use tauri::Manager;
use windows_sys::Win32::UI::{
    Shell::SetCurrentProcessExplicitAppUserModelID,
    WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const MARKER: &str = "rusty-instance.ini";
const REPAIR: &str = "This installation is incomplete or does not match its folder or version. Run the installer again in this folder before starting RustyLogExplorer.";
const PROFILE_ERROR: &str =
    "Cannot verify this profile. Check your app data folder permissions and try again.";
const INCOMPATIBLE: &str = "This profile uses a newer or unrecognized data format. Open it with a compatible version of RustyLogExplorer.";

// The app window does not exist yet. Never silently fall back to another profile.
fn stop(message: &str) -> ! {
    let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            windows_sys::w!("RustyLogExplorer"),
            MB_ICONERROR | MB_OK,
        );
    }
    std::process::exit(1)
}

pub fn configure(mut context: tauri::Context<tauri::Wry>) -> (tauri::Context<tauri::Wry>, String) {
    let exe = std::env::current_exe().unwrap_or_else(|_| stop(REPAIR));
    let base = &context.config().identifier;
    let version = context.package_info().version.to_string();
    let (identifier, label) = resolve(
        exe.parent().unwrap_or_else(|| stop(REPAIR)),
        base,
        &version,
        registered_folder,
        |id| {
            let key = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey(format!(r"Software\{base}\Instances\{id}"))?;
            Ok((key.get_value("Path")?, key.get_value("Version")?))
        },
    )
    .unwrap_or_else(|_| stop(REPAIR));

    let app_id: Vec<u16> = identifier.encode_utf16().chain([0]).collect();
    if unsafe { SetCurrentProcessExplicitAppUserModelID(app_id.as_ptr()) } < 0 {
        stop("Windows could not set the application identity. Restart RustyLogExplorer.");
    }
    context.config_mut().identifier = identifier;
    (context, label)
}

// An extracted NSIS package also contains uninstall.exe. The per-user
// registration distinguishes an incomplete install from a portable copy.
fn registered_folder(base: &str, folder: &Path) -> io::Result<bool> {
    let instances = match RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(format!(r"Software\{base}\Instances"))
    {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        result => result?,
    };
    let current = folder.canonicalize()?;
    for key in instances.enum_keys() {
        let entry = instances.open_subkey(key?)?;
        let path: String = match entry.get_value("Path") {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            result => result?,
        };
        if Path::new(&path).canonicalize().is_ok_and(|p| p == current) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn resolve(
    folder: &Path,
    base: &str,
    version: &str,
    registered: impl FnOnce(&str, &Path) -> io::Result<bool>,
    registration: impl FnOnce(&str) -> io::Result<(String, String)>,
) -> io::Result<(String, String)> {
    let bytes = match fs::read(folder.join(MARKER)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound && !registered(base, folder)? => {
            return Ok((format!("{base}.portable"), String::new()));
        }
        result => result?,
    };
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    let data = bytes.strip_prefix(&[0xff, 0xfe]).ok_or_else(invalid)?;
    let (words, remainder) = data.as_chunks::<2>();
    if !remainder.is_empty() {
        return Err(invalid());
    }
    let ini = String::from_utf16(
        &words
            .iter()
            .copied()
            .map(u16::from_le_bytes)
            .collect::<Vec<_>>(),
    )
    .map_err(|_| invalid())?;
    let mut lines = ini.lines().filter(|line| !line.is_empty());
    if lines.next() != Some("[Instance]") {
        return Err(invalid());
    }
    let (mut id, mut path, mut installed) = (None, None, None);
    for line in lines {
        let (key, value) = line.split_once('=').ok_or_else(invalid)?;
        match key {
            "Id" if id.is_none() => id = Some(value),
            "Path" if path.is_none() => path = Some(value),
            "Version" if installed.is_none() => installed = Some(value),
            _ => return Err(invalid()),
        }
    }
    let id = id.ok_or_else(invalid)?;
    let path = Path::new(path.ok_or_else(invalid)?);
    let identifier = if id == "legacy" {
        base.to_owned()
    } else if id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        format!("{base}.i{id}")
    } else {
        return Err(invalid());
    };
    // Exact equality with Tauri's parsed semver includes prerelease and build metadata.
    if installed != Some(version)
        || !path.is_absolute()
        || path.canonicalize()? != folder.canonicalize()?
    {
        return Err(invalid());
    }
    let (registered_path, registered_version) = registration(id)?;
    if Path::new(&registered_path) != path || registered_version != version {
        return Err(invalid());
    }
    let name = folder.file_name().ok_or_else(invalid)?.to_string_lossy();
    Ok((
        identifier,
        format!(" — {name} [{}]", &id[..id.len().min(8)]),
    ))
}

pub fn check_profile(app: &tauri::App) {
    // Tauri would otherwise fall back to WebView2 defaults on resolution failure.
    app.path()
        .app_local_data_dir()
        .unwrap_or_else(|_| stop(PROFILE_ERROR));
    let directory = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| stop(PROFILE_ERROR));
    if let Err(message) = ensure_format(&directory) {
        stop(message);
    }
}

// Bump before making incompatible native or WebView storage changes.
// A missing stamp is valid for both fresh profiles and 0.1.6 upgrades.
fn ensure_format(directory: &Path) -> Result<(), &'static str> {
    const FORMAT: &[u8] = b"1";
    let stamp = directory.join("profile-format");
    if !stamp.try_exists().map_err(|_| PROFILE_ERROR)? {
        fs::create_dir_all(directory).map_err(|_| PROFILE_ERROR)?;
        let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(|_| PROFILE_ERROR)?;
        temp.write_all(FORMAT).map_err(|_| PROFILE_ERROR)?;
        match temp.persist_noclobber(&stamp) {
            Ok(_) => return Ok(()),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err(PROFILE_ERROR),
        }
    }
    if fs::read(stamp).map_err(|_| PROFILE_ERROR)? != FORMAT {
        return Err(INCOMPATIBLE);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123456789abcdef0123456789abcdef";
    const VERSION: &str = "0.1.7-review.3";

    fn write_marker(folder: &Path, id: &str, version: &str) {
        let ini = format!(
            "\u{feff}[Instance]\r\nId={id}\r\nPath={}\r\nVersion={version}\r\n",
            folder.display()
        );
        let bytes: Vec<_> = ini.encode_utf16().flat_map(u16::to_le_bytes).collect();
        fs::write(folder.join(MARKER), bytes).unwrap();
    }

    fn launch(folder: &Path) -> io::Result<(String, String)> {
        resolve(
            folder,
            "example",
            VERSION,
            |_, _| Ok(false),
            |_| Ok((folder.display().to_string(), VERSION.into())),
        )
    }

    #[test]
    fn only_legacy_reuses_the_original_profile() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("Test = région");
        fs::create_dir(&folder).unwrap();
        assert_eq!(
            launch(&folder).unwrap(),
            ("example.portable".into(), String::new())
        );
        write_marker(&folder, "legacy", VERSION);
        assert_eq!(
            launch(&folder).unwrap(),
            ("example".into(), " — Test = région [legacy]".into())
        );
        write_marker(&folder, ID, VERSION);
        assert_eq!(
            launch(&folder).unwrap(),
            (
                format!("example.i{ID}"),
                " — Test = région [01234567]".into()
            )
        );
    }

    #[test]
    fn missing_damaged_or_stale_installed_identity_fails_closed() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path();
        fs::write(folder.join("uninstall.exe"), []).unwrap();
        assert_eq!(launch(folder).unwrap().0, "example.portable");
        assert!(resolve(
            folder,
            "example",
            VERSION,
            |_, _| Ok(true),
            |_| unreachable!()
        )
        .is_err());
        for bytes in [b"legacy".as_slice(), &[0xff, 0xfe, 0]] {
            fs::write(folder.join(MARKER), bytes).unwrap();
            assert!(launch(folder).is_err());
        }
        for id in [
            "legacy\r\nId=legacy",
            "../legacy",
            "1234",
            &ID.to_uppercase(),
        ] {
            write_marker(folder, id, VERSION);
            assert!(launch(folder).is_err());
        }
        write_marker(folder, ID, "0.1.7-review.4");
        assert!(launch(folder).is_err());
        write_marker(folder, ID, VERSION);
        let other = tempfile::tempdir().unwrap();
        fs::copy(folder.join(MARKER), other.path().join(MARKER)).unwrap();
        assert!(launch(other.path()).is_err());
        for (path, version) in [(other.path(), VERSION), (folder, "0.1.6")] {
            assert!(resolve(
                folder,
                "example",
                VERSION,
                |_, _| Ok(false),
                |_| Ok((path.display().to_string(), version.into()))
            )
            .is_err());
        }
    }

    #[test]
    fn profile_guard_preserves_existing_data_and_refuses_unknown_formats() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path();
        let data = folder.join("rusty-state.sqlite3");
        fs::write(&data, b"existing").unwrap();
        ensure_format(folder).unwrap();
        ensure_format(folder).unwrap();
        let stamp = folder.join("profile-format");
        assert_eq!(fs::read(&stamp).unwrap(), b"1");
        for value in ["2", "", "bad"] {
            fs::write(&stamp, value).unwrap();
            assert_eq!(ensure_format(folder), Err(INCOMPATIBLE));
            assert_eq!(fs::read_to_string(&stamp).unwrap(), value);
        }
        assert_eq!(fs::read(data).unwrap(), b"existing");
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Source inventory and duplicate ordering follow SloppyLogExplorer's history_sources.py at ba1659f.
use std::{
    ffi::OsStr,
    fs::{self, File, Metadata},
    io::{self, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use chrono::{DateTime, Local, NaiveDate};
use rc_zip_sync::{
    rc_zip::parse::{LocalFileHeader, MsdosTimestamp},
    ArchiveHandle, HasCursor, ReadZip,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::library::{follow_junction, model_from_path};

use super::{check_cancel, Failure};

type Zip<'a> = ArchiveHandle<'a, File>;
const ARCHIVE_FOLDER: &str = "non-flight telemetry";
const WRAPPERS: &[&str] = &[
    "logs",
    "log",
    "telemetry",
    "csv",
    "sd",
    "models",
    "archive",
    "backup",
    "backups",
];

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Stamp {
    size: u64,
    modified_ns: i64,
}

impl Stamp {
    fn from_metadata(metadata: &Metadata) -> io::Result<Self> {
        let duration = metadata.modified()?.duration_since(UNIX_EPOCH);
        let nanos = duration.map_or_else(
            |before| -(before.duration().as_nanos() as i128),
            |after| after.as_nanos() as i128,
        );
        Ok(Self {
            size: metadata.len(),
            modified_ns: nanos.clamp(i64::MIN as i128, i64::MAX as i128) as i64,
        })
    }

    fn read(path: &Path) -> io::Result<Self> {
        Self::from_metadata(&fs::metadata(path)?)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct Fingerprint {
    file: Option<Stamp>,
    pub size: u64,
    crc: Option<u32>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Format {
    Text,
    Tlm,
    Zip,
}

#[derive(Clone)]
pub(super) struct Source {
    pub key: String,
    pub path: PathBuf,
    pub name: String,
    pub model: String,
    pub ordinal: Option<usize>,
    archive_header_offset: Option<u64>,
    file_date: NaiveDate,
    pub format: Format,
    pub fingerprint: Fingerprint,
}

impl Source {
    pub fn fallback_date(&self, archive: Option<&File>) -> NaiveDate {
        self.archive_header_offset
            .and_then(|offset| local_zip_date(archive?.cursor_at(offset)))
            .unwrap_or(self.file_date)
    }

    pub fn unavailable(&self) -> bool {
        self.fingerprint.file.is_none() || self.format == Format::Zip
    }

    pub fn verify(&self) -> Result<(), Failure> {
        let current = Stamp::read(&self.path).map_err(|_| Failure::Io)?;
        if Some(current) != self.fingerprint.file {
            return Err(Failure::Changed);
        }
        Ok(())
    }

    pub fn order_key(&self) -> String {
        if cfg!(windows) {
            return self.key.replace('/', "\\");
        }
        self.key.clone()
    }

    pub fn read<T>(
        &self,
        archive: Option<&Zip<'_>>,
        consume: impl FnOnce(&mut dyn Read) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        self.verify()?;
        let result = if let Some(ordinal) = self.ordinal {
            let entry = archive
                .ok_or(Failure::Io)?
                .entries()
                .nth(ordinal)
                .ok_or(Failure::Changed)?;
            let name = entry.name.rsplit(['/', '\\']).next().unwrap_or_default();
            if name != self.name
                || entry.uncompressed_size != self.fingerprint.size
                || Some(entry.crc32) != self.fingerprint.crc
            {
                return Err(Failure::Changed);
            }
            if entry.flags & 1 != 0 {
                return Err(Failure::Io);
            }
            consume(&mut entry.reader())
        } else {
            let mut file = File::open(&self.path).map_err(|_| Failure::Io)?;
            if file
                .metadata()
                .ok()
                .and_then(|metadata| Stamp::from_metadata(&metadata).ok())
                != self.fingerprint.file
            {
                return Err(Failure::Changed);
            }
            consume(&mut file)
        };
        self.verify()?;
        result
    }

    pub fn digest(
        &self,
        archive: Option<&Zip<'_>>,
        cancel: &dyn Fn() -> bool,
    ) -> Result<[u8; 32], Failure> {
        self.read(archive, |reader| {
            let mut hash = Sha256::new();
            read_chunks(reader, cancel, |slice| hash.update(slice))?;
            Ok(hash.finalize().into())
        })
    }
}

fn local_zip_date(mut reader: impl Read) -> Option<NaiveDate> {
    // The archive reader has already located this member by central-directory
    // ordinal. Its decoded mtime may incorporate a UTC extra field. Use the
    // legacy DOS wall-clock calendar date for undated reception logs.
    let mut prefix = [0_u8; 14];
    reader.read_exact(&mut prefix).ok()?;
    if &prefix[..4] != LocalFileHeader::SIGNATURE.as_bytes() {
        return None;
    }
    MsdosTimestamp {
        time: u16::from_le_bytes([prefix[10], prefix[11]]),
        date: u16::from_le_bytes([prefix[12], prefix[13]]),
    }
    .to_datetime()
    .map(|stamp| stamp.date_naive())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_the_dos_calendar_from_a_valid_local_header() {
        let mut header = [0; 14];
        header[..4].copy_from_slice(LocalFileHeader::SIGNATURE.as_bytes());
        let calendar = ((2026 - 1980) << 9) | (1 << 5) | 1_u16;
        let clock = (23 << 11) | (59 << 5) | 29_u16;
        header[10..12].copy_from_slice(&clock.to_le_bytes());
        header[12..14].copy_from_slice(&calendar.to_le_bytes());
        assert_eq!(
            local_zip_date(&header[..]),
            NaiveDate::from_ymd_opt(2026, 1, 1)
        );
        assert!(local_zip_date(&header[..13]).is_none());
        header[12..14].fill(0);
        assert!(local_zip_date(&header[..]).is_none());
        header[12..14].copy_from_slice(&calendar.to_le_bytes());
        header[0] = 0;
        assert!(local_zip_date(&header[..]).is_none());
    }
}

pub(super) fn read_chunks(
    reader: &mut dyn Read,
    cancel: &dyn Fn() -> bool,
    mut consume: impl FnMut(&[u8]),
) -> Result<(), Failure> {
    let mut bytes = [0; 64 * 1024];
    loop {
        check_cancel(cancel)?;
        let count = reader.read(&mut bytes).map_err(|_| Failure::Io)?;
        if count == 0 {
            return Ok(());
        }
        consume(&bytes[..count]);
    }
}

pub(super) fn open_zip(path: &Path) -> Result<File, Failure> {
    File::open(path).map_err(|_| Failure::Io)
}

pub(super) fn directory(file: &File) -> Result<Zip<'_>, Failure> {
    file.read_zip().map_err(|_| Failure::Io)
}

pub(super) struct Inventory {
    pub sources: Vec<Source>,
    physical: Vec<(PathBuf, Option<Stamp>)>,
}

impl Inventory {
    pub fn verify(&self, cancel: &dyn Fn() -> bool) -> Result<(), Failure> {
        for (path, stamp) in &self.physical {
            check_cancel(cancel)?;
            if &Stamp::read(path).ok() != stamp {
                return Err(Failure::Changed);
            }
        }
        Ok(())
    }
}

pub(super) fn inventory(root: &Path, cancel: &dyn Fn() -> bool) -> Result<Inventory, String> {
    let mut inventory = Inventory {
        sources: Vec::new(),
        physical: Vec::new(),
    };
    let mut pending = vec![root.to_owned()];
    while let Some(folder) = pending.pop() {
        check_cancel(cancel).map_err(Failure::message)?;
        let entries = fs::read_dir(&folder).map_err(|error| {
            format!(
                "Could not read the library folder {}: {error}",
                folder.display()
            )
        })?;
        for entry in entries {
            check_cancel(cancel).map_err(Failure::message)?;
            let entry =
                entry.map_err(|error| format!("Could not enumerate the library: {error}"))?;
            let path = entry.path();
            let kind = entry
                .file_type()
                .map_err(|error| format!("Could not inspect {}: {error}", path.display()))?;
            if kind.is_dir() || follow_junction(&path, root, kind) {
                if !entry.file_name().eq_ignore_ascii_case(ARCHIVE_FOLDER) {
                    pending.push(path);
                }
                continue;
            }
            let Some(format) = format_from_extension(&path) else {
                continue;
            };
            let metadata = entry.metadata().ok();
            let metadata = if kind.is_symlink() {
                fs::metadata(&path).ok()
            } else {
                metadata
            };
            if metadata.as_ref().is_some_and(|meta| !meta.is_file()) {
                continue;
            }
            let stamp = metadata
                .as_ref()
                .and_then(|meta| Stamp::from_metadata(meta).ok());
            inventory.physical.push((path.clone(), stamp));
            let modified = metadata
                .and_then(|meta| meta.modified().ok())
                .unwrap_or(UNIX_EPOCH);
            let file_date = DateTime::<Local>::from(modified).date_naive();
            let relative = path
                .strip_prefix(root)
                .expect("source is inside the library");
            let key = source_key(relative);
            if format == Format::Zip && stamp.is_some() {
                if let Ok(file) = open_zip(&path) {
                    if let Ok(zip) = directory(&file) {
                        for (ordinal, member) in zip.entries().enumerate() {
                            check_cancel(cancel).map_err(Failure::message)?;
                            let logical: Vec<_> = member.name.split(['/', '\\']).collect();
                            let name = logical.last().copied().unwrap_or_default();
                            let member_path = Path::new(name);
                            let Some(member_format @ (Format::Text | Format::Tlm)) =
                                format_from_extension(member_path)
                            else {
                                continue;
                            };
                            if member.kind().is_dir()
                                || logical
                                    .iter()
                                    .any(|part| part.eq_ignore_ascii_case(ARCHIVE_FOLDER))
                            {
                                continue;
                            }
                            let suffix = member_path
                                .extension()
                                .unwrap_or_default()
                                .to_string_lossy();
                            let model = zip_model(root, relative, &logical, member_path);
                            inventory.sources.push(Source {
                                key: format!(
                                    "{key}/member-{ordinal}.{}",
                                    suffix.to_ascii_lowercase()
                                ),
                                path: path.clone(),
                                name: name.to_owned(),
                                model,
                                ordinal: Some(ordinal),
                                archive_header_offset: Some(member.header_offset),
                                file_date,
                                format: member_format,
                                fingerprint: Fingerprint {
                                    file: stamp,
                                    size: member.uncompressed_size,
                                    crc: Some(member.crc32),
                                },
                            });
                        }
                        continue;
                    }
                }
            }
            inventory.sources.push(Source {
                key,
                name: entry.file_name().to_string_lossy().into_owned(),
                model: model_from_path(&path, root),
                path,
                ordinal: None,
                archive_header_offset: None,
                file_date,
                format,
                fingerprint: Fingerprint {
                    file: stamp,
                    size: stamp.map_or(0, |file| file.size),
                    crc: None,
                },
            });
        }
    }
    inventory
        .sources
        .sort_by_cached_key(|source| (source.ordinal.is_some(), source.order_key()));
    Ok(inventory)
}

fn format_from_extension(path: &Path) -> Option<Format> {
    let ext = path.extension()?.to_str()?;
    match ext.to_ascii_lowercase().as_str() {
        "csv" | "log" => Some(Format::Text),
        "tlm" => Some(Format::Tlm),
        "zip" => Some(Format::Zip),
        _ => None,
    }
}

fn source_key(relative: &Path) -> String {
    let key = relative.to_string_lossy();
    if cfg!(windows) {
        key.replace('\\', "/").to_lowercase()
    } else {
        key.into_owned()
    }
}

fn zip_model(root: &Path, archive: &Path, logical: &[&str], name: &Path) -> String {
    archive
        .parent()
        .into_iter()
        .flat_map(Path::iter)
        .filter_map(OsStr::to_str)
        .chain(
            logical
                .iter()
                .take(logical.len().saturating_sub(1))
                .copied(),
        )
        .find(|part| {
            !matches!(*part, "" | "." | "..")
                && !WRAPPERS
                    .iter()
                    .any(|wrapper| part.eq_ignore_ascii_case(wrapper))
        })
        .map(str::to_owned)
        .unwrap_or_else(|| model_from_path(&root.join(name), root))
}

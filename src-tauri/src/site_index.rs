// SPDX-License-Identifier: GPL-3.0-or-later
mod geometry;
mod sample;
mod source;
mod store;
#[cfg(test)]
mod tests;
mod tlm;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use chrono::NaiveDate;
use rayon::prelude::*;
use rc_zip_sync::ArchiveHandle;
use serde::{Deserialize, Serialize};

use crate::library::state::{
    archive_policy, archive_policy_for_db, lock_library, read_library, ArchivePolicy,
};
use crate::site_data::{path_key, root_key, SiteData};
use source::{Format, Source};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexSnapshot {
    pub sites: Vec<Site>,
    pub scanned: usize,
    pub cached: usize,
    pub removed: usize,
    pub status_counts: BTreeMap<&'static str, usize>,
    #[serde(skip)]
    membership: SiteMembership,
}

#[derive(Clone)]
struct SiteMembership {
    root: PathBuf,
    database: PathBuf,
    policy: ArchivePolicy,
}

const STALE_ARCHIVE: &str = "Library archive membership changed. Refresh the site index.";

impl IndexSnapshot {
    pub(crate) fn check_membership(&self) -> Result<(), String> {
        let state = &self.membership;
        // Other app processes do not share the in-memory generation counter.
        // Serialize just this membership lookup with Archive and Restore.
        let _lease = lock_library(&state.database)?;
        if archive_policy(&state.root, &state.database)? != state.policy {
            return Err(STALE_ARCHIVE.into());
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Site {
    pub id: i64,
    pub name: String,
    pub notes: String,
    pub center: [f64; 2],
    pub origin: [f64; 2],
    pub records: Vec<IndexRecord>,
    pub combined_channel_aliases: BTreeMap<String, String>,
}

impl Site {
    pub(crate) fn combined_channel<'a>(&'a self, name: &'a str) -> &'a str {
        self.combined_channel_aliases
            .get(name)
            .map_or(name, String::as_str)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexRecord {
    pub id: usize,
    pub key: String,
    pub model: String,
    pub date: String,
    pub inferred: bool,
    pub date_source: String,
    pub channels: Vec<String>,
    pub source_name: String,
    pub member_ordinal: Option<usize>,
    #[serde(skip)]
    source: Source,
}

impl IndexRecord {
    pub(crate) fn input_bytes(&self) -> u64 {
        self.source.fingerprint.size
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Ok,
    NoGps,
    NoReception,
    MultipleModels,
    Malformed,
    IoError,
    Duplicate,
}

impl Status {
    fn name(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::NoGps => "no_gps",
            Self::NoReception => "no_reception",
            Self::MultipleModels => "multiple_models",
            Self::Malformed => "malformed",
            Self::IoError => "io_error",
            Self::Duplicate => "duplicate",
        }
    }
}

#[derive(Debug)]
enum Failure {
    Cancelled,
    Changed,
    Io,
    Malformed,
    NoGps,
    NoReception,
    MultipleModels,
}

impl Failure {
    fn message(self) -> String {
        match self {
            Self::Cancelled => "Site index refresh canceled.".into(),
            Self::Changed => {
                "A recording changed during the site refresh. Refresh the index again.".into()
            }
            other => other.status().name().into(),
        }
    }

    fn status(self) -> Status {
        match self {
            Self::Malformed => Status::Malformed,
            Self::NoGps => Status::NoGps,
            Self::NoReception => Status::NoReception,
            Self::MultipleModels => Status::MultipleModels,
            Self::Io | Self::Cancelled | Self::Changed => Status::IoError,
        }
    }
}

fn check_cancel(cancel: &dyn Fn() -> bool) -> Result<(), Failure> {
    if cancel() {
        Err(Failure::Cancelled)
    } else {
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Summary {
    status: Status,
    center: Option<[f64; 2]>,
    date: String,
    date_source: String,
    model: String,
    channels: Vec<String>,
    hash: Option<[u8; 32]>,
}

impl Summary {
    fn skipped(source: &Source, status: Status, fallback_date: NaiveDate) -> Self {
        Self {
            status,
            center: None,
            date: fallback_date.to_string(),
            date_source: "mtime".into(),
            model: source.model.clone(),
            channels: Vec::new(),
            hash: None,
        }
    }

    fn record(&self, source: &Source, id: usize) -> IndexRecord {
        IndexRecord {
            id,
            key: source.key.clone(),
            model: self.model.clone(),
            inferred: self.date_source != "recorded",
            date: self.date.clone(),
            date_source: self.date_source.clone(),
            channels: self.channels.clone(),
            source_name: source.name.clone(),
            member_ordinal: source.ordinal,
            source: source.clone(),
        }
    }
}

pub(crate) fn scan(
    root: &Path,
    db: &Path,
    retry_errors: bool,
    cancel: &(dyn Fn() -> bool + Sync),
) -> Result<IndexSnapshot, String> {
    check_cancel(cancel).map_err(Failure::message)?;
    let root = root
        .canonicalize()
        .map_err(|e| format!("Could not open the library folder: {e}"))?;
    let root_identity = root_key(&root);
    let mut database = store::open(db)?;
    let version = || {
        database
            .query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
            .map_err(|error| error.to_string())
    };
    let mut observed_version = version()?;
    let policy = archive_policy_for_db(&root, &database)?;
    // Recheck archive membership under each read lease when another
    // connection has committed since the previous batch.
    let mut begin_read = || -> Result<fs::File, String> {
        let lease = read_library(db)?;
        let current = version()?;
        if current != observed_version {
            if archive_policy_for_db(&root, &database)? != policy {
                return Err(STALE_ARCHIVE.into());
            }
            observed_version = current;
        }
        Ok(lease)
    };
    let previous = store::cached(&database, &root_identity)?;
    // Keep prior cache keys while their sources are intentionally absent.
    // They protect the original site identity and are verified on restore.
    let hidden_model = |key: &str, model: &str| {
        policy.archived_model(model) && !policy.explicitly_active(Path::new(key))
    };
    let retained: HashSet<&str> = previous
        .iter()
        .filter_map(|(key, entry)| {
            (hidden_model(key, &entry.summary.model) || policy.archived(&root, &root.join(key)))
                .then_some(key.as_str())
        })
        .collect();
    let mut inventory = source::inventory(&root, &policy, cancel)?;
    // An opaque TLM filename may not identify its aircraft, but a prior
    // successful decode does. Never re-open that payload while archived.
    inventory.sources.retain(|source| {
        source.format != Format::Tlm
            || !previous
                .get(&source.key)
                .is_some_and(|entry| hidden_model(&source.key, &entry.summary.model))
    });
    let mut by_size = HashMap::<u64, usize>::new();
    for source in &inventory.sources {
        *by_size.entry(source.fingerprint.size).or_default() += 1;
    }
    let mut seen = HashSet::new();
    let mut records = Vec::with_capacity(inventory.sources.len());
    let mut counts = BTreeMap::new();
    let (mut cached, mut scanned) = (0, 0);
    // New loose logs of unique size cannot participate in duplicate
    // resolution. Keep ties, archives and cached entries on the ordered path.
    let (independent, ordered): (Vec<_>, Vec<_>) = inventory.sources.iter().partition(|source| {
        source.ordinal.is_none()
            && source.format == Format::Text
            && !source.unavailable()
            && by_size[&source.fingerprint.size] == 1
            && !previous.contains_key(&source.key)
    });
    {
        let pass = crate::recording_load::Pass::start();
        let mut pending = independent.as_slice();
        while !pending.is_empty() {
            check_cancel(cancel).map_err(Failure::message)?;
            let n = pass
                .budget()
                .batch_len(pending.iter().map(|s| s.fingerprint.size));
            let (batch, rest) = pending.split_at(n);
            let lease = begin_read()?;
            let summaries = batch
                .par_iter()
                .map(|&source| {
                    let date = source.fallback_date(&[]);
                    inspect_or_skip(source, None, date, cancel)
                })
                .collect::<Result<Vec<_>, _>>()?;
            drop(lease);
            for (&source, summary) in batch.iter().zip(summaries) {
                *counts.entry(summary.status.name()).or_default() += 1;
                records.push((source, summary));
                scanned += 1;
            }
            pending = rest;
        }
    }
    for group in ordered.chunk_by(|left, right| {
        left.ordinal.is_some() && right.ordinal.is_some() && left.path == right.path
    }) {
        let file = group[0]
            .ordinal
            .and_then(|_| source::open_zip(&group[0].path).ok());
        let zip = file.as_ref().and_then(|file| source::directory(file).ok());
        let mut member_dates = None;
        for &source in group {
            check_cancel(cancel).map_err(Failure::message)?;
            let previous = previous.get(&source.key).filter(|entry| {
                entry.version == store::INDEX_VERSION
                    && entry.fingerprint == source.fingerprint
                    && (!retry_errors || entry.summary.status != Status::IoError)
            });
            let mut hash = previous.and_then(|entry| entry.summary.hash);
            if hash.is_none() && !source.unavailable() && by_size[&source.fingerprint.size] > 1 {
                let _lease = begin_read()?;
                hash = accept_read_failure(source.digest(zip.as_ref(), cancel))?.ok();
            }
            let duplicate = hash.as_ref().is_some_and(|hash| seen.contains(hash));
            let mut summary = if let Some(entry) =
                previous.filter(|entry| (entry.summary.status == Status::Duplicate) == duplicate)
            {
                cached += 1;
                entry.summary.clone()
            } else {
                let _lease = begin_read()?;
                scanned += 1;
                if member_dates.is_none() {
                    member_dates = Some(
                        source::archive_member_dates(file.as_ref(), zip.as_ref(), cancel)
                            .map_err(Failure::message)?,
                    );
                }
                let fallback_date =
                    source.fallback_date(member_dates.as_deref().unwrap_or_default());
                if duplicate {
                    Summary::skipped(source, Status::Duplicate, fallback_date)
                } else {
                    inspect_or_skip(source, zip.as_ref(), fallback_date, cancel)?
                }
            };
            if source.format == Format::Tlm && hidden_model(&source.key, &summary.model) {
                // First encounter of a model known only inside a TLM payload.
                // Persist the discovery, but exclude it from active data.
                records.push((source, summary));
                continue;
            }
            if summary.status != Status::IoError {
                if let Some(hash) = &hash {
                    seen.insert(*hash);
                }
            }
            summary.hash = hash;
            *counts.entry(summary.status.name()).or_default() += 1;
            records.push((source, summary));
        }
    }
    records.sort_by_cached_key(|(source, _)| source.order_key());
    let points: Vec<_> = records
        .iter()
        .enumerate()
        .filter(|(_, (source, summary))| {
            source.format != Format::Tlm || !hidden_model(&source.key, &summary.model)
        })
        .filter_map(|(index, (_, summary))| Some((index, summary.center?)))
        .collect();
    let clusters = geometry::cluster(&points);
    let (sites, removed) = store::publish(
        &mut database,
        &root_identity,
        &records,
        clusters,
        &retained,
        |tx| {
            // Publish only if this is still the active inventory. The SQLite
            // writer transaction excludes archive changes through commit.
            if archive_policy_for_db(&root, tx)? != policy {
                return Err(STALE_ARCHIVE.into());
            }
            inventory.verify(cancel).map_err(Failure::message)?;
            check_cancel(cancel).map_err(Failure::message)
        },
    )?;
    Ok(IndexSnapshot {
        membership: SiteMembership {
            root,
            database: db.to_owned(),
            policy,
        },
        sites,
        scanned,
        cached,
        removed,
        status_counts: counts,
    })
}

fn accept_read_failure<T>(result: Result<T, Failure>) -> Result<Result<T, Status>, String> {
    match result {
        Ok(value) => Ok(Ok(value)),
        Err(failure @ (Failure::Changed | Failure::Cancelled)) => Err(failure.message()),
        Err(failure) => Ok(Err(failure.status())),
    }
}

fn inspect_or_skip(
    source: &Source,
    zip: Option<&ArchiveHandle<'_, fs::File>>,
    fallback_date: NaiveDate,
    cancel: &dyn Fn() -> bool,
) -> Result<Summary, String> {
    Ok(
        accept_read_failure(inspect(source, zip, fallback_date, cancel))?
            .unwrap_or_else(|status| Summary::skipped(source, status, fallback_date)),
    )
}

fn inspect(
    source: &Source,
    zip: Option<&ArchiveHandle<'_, fs::File>>,
    fallback_date: NaiveDate,
    cancel: &dyn Fn() -> bool,
) -> Result<Summary, Failure> {
    if source.unavailable() {
        return Err(Failure::Io);
    }
    let (mut sample, mut model, tlm_date) = source.read(zip, |reader| {
        if source.format == Format::Tlm {
            let (date, date_source) = tlm::date(&source.name, fallback_date);
            let (sample, model) = tlm::index(reader, date, cancel)?;
            Ok((sample, model, Some((date, date_source))))
        } else {
            let sample = sample::text(reader, source.ordinal.is_some(), false, cancel)?;
            Ok((sample, String::new(), None))
        }
    })?;
    if sample.probe_only && sample.data.gps.iter().any(Option::is_some) {
        let full = source.read(zip, |reader| {
            sample::text(reader, source.ordinal.is_some(), true, cancel)
        })?;
        let date = sample.data.date.or(full.data.date.clone());
        for label in full.channels {
            if !sample.channels.contains(&label) {
                sample.channels.push(label);
            }
        }
        sample.data = full.data;
        sample.data.date = date;
    }
    if model.is_empty() {
        model.clone_from(&source.model);
    }
    let center = sample::center(&sample.data);
    let (date, date_source) = match tlm_date {
        Some((date, date_source)) => (date.to_string(), date_source),
        None => match sample.data.date {
            Some(date) => (date, "recorded"),
            None => (fallback_date.to_string(), "mtime"),
        },
    };
    Ok(Summary {
        status: if center.is_some() {
            Status::Ok
        } else {
            Status::NoGps
        },
        center,
        date,
        date_source: date_source.into(),
        model,
        channels: sample.channels,
        hash: None,
    })
}

pub(crate) fn recording_site(snapshot: &IndexSnapshot, root: &Path, path: &Path) -> Option<i64> {
    snapshot.check_membership().ok()?;
    let find = |root: &str, path: &str| {
        let relative = Path::new(path).strip_prefix(root).ok()?;
        let key = source::source_key(relative);
        snapshot
            .sites
            .iter()
            .find(|site| {
                site.records
                    .iter()
                    .any(|record| record.member_ordinal.is_none() && record.key == key)
            })
            .map(|site| site.id)
    };
    // Try the library's logical path first so junctions browsed as part of it
    // retain their indexed membership. Resolve the two paths for alias opens.
    find(&path_key(root), &path_key(path)).or_else(|| find(&root_key(root), &root_key(path)))
}

pub(crate) fn save(db: &Path, root: &Path, id: i64, name: &str, notes: &str) -> Result<(), String> {
    store::save(db, &root_key(root), id, name, notes)
}

pub(crate) fn load_recording(record: &IndexRecord) -> Result<SiteData, String> {
    let source = &record.source;
    let load = || {
        source.verify()?;
        let file = source
            .ordinal
            .map(|_| source::open_zip(&source.path))
            .transpose()?;
        let zip = file.as_ref().map(source::directory).transpose()?;
        source.read(zip.as_ref(), |reader| {
            if source.format == Format::Tlm {
                let date = NaiveDate::parse_from_str(&record.date, "%Y-%m-%d")
                    .map_err(|_| Failure::Malformed)?;
                tlm::load(reader, date)
            } else {
                let mut text = String::new();
                reader.read_to_string(&mut text).map_err(|_| Failure::Io)?;
                SiteData::parse(&text).map_err(|_| Failure::Malformed)
            }
        })
    };
    load().map_err(|failure| match failure {
        Failure::Changed => "changed_since_index".into(),
        _ => "read_error".into(),
    })
}

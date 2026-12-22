// SPDX-License-Identifier: GPL-3.0-or-later
// Site identity and membership matching follow SloppyLogExplorer's storage.py at ba1659f.
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

use rusqlite::{params, Connection, Transaction, TransactionBehavior};

use crate::{legacy, site_data::channel_aliases};

use super::{
    geometry::{distance, Cluster, SITE_RADIUS_M},
    source::{Fingerprint, Source},
    Site, Summary,
};

pub(super) const INDEX_VERSION: i64 = 4;

pub(super) struct Cached {
    pub version: i64,
    pub fingerprint: Fingerprint,
    pub summary: Summary,
}

pub(super) fn open(db: &Path) -> Result<Connection, String> {
    let connection = Connection::open(db).map_err(database_error)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(database_error)?;
    Ok(connection)
}

fn database_error(error: rusqlite::Error) -> String {
    format!("Could not update the flying-site index: {error}")
}

pub(super) fn cached(db: &Connection, root: &str) -> Result<HashMap<String, Cached>, String> {
    let exists = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'site_sources')",
        [], |row| row.get::<_, bool>(0),
    ).map_err(database_error)?;
    if !exists {
        return Ok(HashMap::new());
    }
    // Version 3 contains radio channels. Its aircraft and membership keys
    // still protect archived sources, including TLMs with opaque filenames.
    let mut query = db.prepare(
        "SELECT source_key, fingerprint, summary, version FROM site_sources WHERE library_root = ?1 AND version IN (3, ?2)",
    ).map_err(database_error)?;
    let mut rows = query
        .query(params![root, INDEX_VERSION])
        .map_err(database_error)?;
    let mut cached = HashMap::new();
    while let Some(row) = rows.next().map_err(database_error)? {
        let key = row.get(0).map_err(database_error)?;
        let fingerprint: String = row.get(1).map_err(database_error)?;
        let summary: String = row.get(2).map_err(database_error)?;
        if let (Ok(fingerprint), Ok(summary)) = (
            serde_json::from_str(&fingerprint),
            serde_json::from_str(&summary),
        ) {
            cached.insert(
                key,
                Cached {
                    version: row.get(3).map_err(database_error)?,
                    fingerprint,
                    summary,
                },
            );
        }
    }
    Ok(cached)
}

struct Metadata {
    id: i64,
    name: String,
    notes: String,
    center: [f64; 2],
    origin: [f64; 2],
}

pub(super) fn publish(
    db: &mut Connection,
    root: &str,
    sources: &[(&Source, Summary)],
    clusters: Vec<Cluster>,
    retained: &HashSet<&str>,
    before_commit: impl FnOnce(&Connection) -> Result<(), String>,
) -> Result<(Vec<Site>, usize), String> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    legacy::ensure_flying_sites(&tx).map_err(database_error)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS site_sources (
            library_root TEXT NOT NULL,
            source_key TEXT NOT NULL,
            version INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            summary TEXT NOT NULL,
            site_id INTEGER,
            PRIMARY KEY(library_root, source_key)
        );",
    )
    .map_err(database_error)?;

    let metadata = metadata(&tx, root).map_err(database_error)?;
    let memberships = memberships(&tx, root).map_err(database_error)?;
    let present: HashSet<&str> = sources
        .iter()
        .map(|(source, _)| source.key.as_str())
        .chain(retained.iter().copied())
        .collect();
    let removed = remove_missing(&tx, root, &memberships, &present).map_err(database_error)?;

    let assignments = match_sites(&clusters, &metadata, &memberships, sources);
    let mut sites = Vec::with_capacity(clusters.len());
    let mut site_ids = HashMap::new();
    tx.execute(
        "UPDATE flying_sites SET active = 0 WHERE library_root = ?1 AND active <> 0",
        [root],
    )
    .map_err(database_error)?;
    for (cluster, assignment) in clusters.into_iter().zip(assignments) {
        let (id, name, notes, origin) = if let Some(index) = assignment {
            let existing = &metadata[index];
            tx.execute(
                "UPDATE flying_sites SET active = 1, center_latitude = ?1, center_longitude = ?2,
                    grid_latitude = COALESCE(grid_latitude, ?3), grid_longitude = COALESCE(grid_longitude, ?4)
                 WHERE id = ?5 AND library_root = ?6",
                params![cluster.center[0], cluster.center[1], existing.origin[0], existing.origin[1], existing.id, root],
            ).map_err(database_error)?;
            (
                existing.id,
                existing.name.clone(),
                existing.notes.clone(),
                existing.origin,
            )
        } else {
            tx.execute(
                "INSERT INTO flying_sites (
                    library_root, legacy_id, name, notes, active,
                    center_latitude, center_longitude, grid_latitude, grid_longitude
                 ) VALUES (?1, NULL, '', '', 1, ?2, ?3, ?2, ?3)",
                params![root, cluster.center[0], cluster.center[1]],
            )
            .map_err(database_error)?;
            (
                tx.last_insert_rowid(),
                String::new(),
                String::new(),
                cluster.center,
            )
        };
        let mut members = cluster.members;
        members.sort_by(|&left, &right| {
            sources[left]
                .1
                .date
                .cmp(&sources[right].1.date)
                .then(left.cmp(&right))
        });
        let records: Vec<_> = members
            .into_iter()
            .enumerate()
            .map(|(record_id, index)| {
                let (source, summary) = &sources[index];
                site_ids.insert(source.key.as_str(), id);
                summary.record(source, record_id)
            })
            .collect();
        let aliases = channel_aliases(
            records
                .iter()
                .flat_map(|record| record.channels.iter().map(String::as_str)),
        );
        let combined_channel_aliases = aliases
            .iter()
            .map(|(&name, &base)| {
                let mut canonical = base;
                while let Some(&parent) = aliases.get(canonical) {
                    canonical = parent;
                }
                (name.to_owned(), canonical.to_owned())
            })
            .collect();
        sites.push(Site {
            id,
            name,
            notes,
            center: cluster.center,
            origin,
            records,
            combined_channel_aliases,
        });
    }
    sites.sort_by_cached_key(|site| (site.name.to_ascii_lowercase(), site.id));
    persist(&tx, root, sources, &site_ids)?;
    // Only archived rows can still be on v3. Drop their disposable channel
    // lists without reading the recordings. Rescan on restore, in this same
    // library only. Cancellation rolls back the entire index update.
    tx.execute(
        "UPDATE site_sources SET summary=json_set(summary, '$.channels', json('[]'))
         WHERE library_root=?1 AND version=3 AND json_array_length(summary, '$.channels') > 0",
        [root],
    )
    .map_err(database_error)?;
    before_commit(&tx)?;
    tx.commit().map_err(database_error)?;
    Ok((sites, removed))
}

fn metadata(tx: &Transaction<'_>, root: &str) -> rusqlite::Result<Vec<Metadata>> {
    let mut query = tx.prepare(
        "SELECT id, name, notes, center_latitude, center_longitude,
                COALESCE(grid_latitude, center_latitude), COALESCE(grid_longitude, center_longitude)
         FROM flying_sites WHERE library_root = ?1 ORDER BY id",
    )?;
    let rows = query.query_map([root], |row| {
        Ok(Metadata {
            id: row.get(0)?,
            name: row.get(1)?,
            notes: row.get(2)?,
            center: [row.get(3)?, row.get(4)?],
            origin: [row.get(5)?, row.get(6)?],
        })
    })?;
    rows.collect()
}

fn memberships(tx: &Transaction<'_>, root: &str) -> rusqlite::Result<HashMap<String, Option<i64>>> {
    let mut query =
        tx.prepare("SELECT source_key, site_id FROM site_sources WHERE library_root = ?1")?;
    let rows = query.query_map([root], |row| Ok((row.get(0)?, row.get(1)?)))?;
    rows.collect()
}

fn remove_missing(
    tx: &Transaction<'_>,
    root: &str,
    memberships: &HashMap<String, Option<i64>>,
    present: &HashSet<&str>,
) -> rusqlite::Result<usize> {
    let mut remove =
        tx.prepare_cached("DELETE FROM site_sources WHERE library_root = ?1 AND source_key = ?2")?;
    let mut removed = 0;
    for key in memberships
        .keys()
        .filter(|key| !present.contains(key.as_str()))
    {
        removed += remove.execute(params![root, key])?;
    }
    Ok(removed)
}

fn match_sites(
    clusters: &[Cluster],
    metadata: &[Metadata],
    memberships: &HashMap<String, Option<i64>>,
    sources: &[(&Source, Summary)],
) -> Vec<Option<usize>> {
    let mut candidates = Vec::new();
    for (cluster, detected) in clusters.iter().enumerate() {
        let mut overlaps = HashMap::<i64, usize>::new();
        for &index in &detected.members {
            if let Some(Some(id)) = memberships.get(&sources[index].0.key) {
                *overlaps.entry(*id).or_default() += 1;
            }
        }
        for (site, old) in metadata.iter().enumerate() {
            let distance = distance(detected.center, old.center);
            if distance <= SITE_RADIUS_M {
                let count = overlaps.get(&old.id).copied().unwrap_or(0);
                candidates.push((count, distance, site, cluster));
            }
        }
    }
    // Resolve overlap first, then nearest eligible old center. Both passes
    // choose one cluster per historical site, so splits retain one identity.
    candidates.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.total_cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });
    let mut chosen = vec![None; clusters.len()];
    let mut used = HashSet::new();
    for (_, _, site, cluster) in candidates {
        if chosen[cluster].is_none() && used.insert(site) {
            chosen[cluster] = Some(site);
        }
    }
    chosen
}

fn persist(
    tx: &Transaction<'_>,
    root: &str,
    sources: &[(&Source, Summary)],
    site_ids: &HashMap<&str, i64>,
) -> Result<(), String> {
    let mut insert = tx.prepare_cached(
        "INSERT INTO site_sources (library_root, source_key, version, fingerprint, summary, site_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(library_root, source_key) DO UPDATE SET
            version = excluded.version, fingerprint = excluded.fingerprint,
            summary = excluded.summary, site_id = excluded.site_id
         WHERE version <> excluded.version OR fingerprint <> excluded.fingerprint
            OR summary <> excluded.summary OR site_id IS NOT excluded.site_id",
    ).map_err(database_error)?;
    for (source, summary) in sources {
        insert
            .execute(params![
                root,
                source.key,
                INDEX_VERSION,
                serde_json::to_string(&source.fingerprint).map_err(|e| e.to_string())?,
                serde_json::to_string(summary).map_err(|e| e.to_string())?,
                site_ids.get(source.key.as_str()),
            ])
            .map_err(database_error)?;
    }
    Ok(())
}

pub(super) fn save(db: &Path, root: &str, id: i64, name: &str, notes: &str) -> Result<(), String> {
    let mut db = open(db)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    legacy::ensure_flying_sites(&tx).map_err(database_error)?;
    let updated = tx
        .execute(
            "UPDATE flying_sites SET name = ?1, notes = ?2 WHERE library_root = ?3 AND id = ?4",
            params![name, notes, root, id],
        )
        .map_err(database_error)?;
    if updated != 1 {
        return Err("The flying site no longer belongs to this library.".into());
    }
    tx.commit().map_err(database_error)
}

// Markdown interoperability follows SloppyLogExplorer at ba1659f4bf4568e3ec1cee118451005618ed55dc.
// Copyright and license notices for the reference project are in NOTICE.md.
mod markdown;
mod settings;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use caseless::default_case_fold_str as case_fold;
use chrono::NaiveDateTime;
use serde::Serialize;

use crate::flight_detection::{sha256 as digest, Candidate};

pub(crate) use settings::{
    load_settings, load_settings_detailed, save_settings, Overrides, Settings,
};

use self::markdown::{
    canonical_columns, collected_columns, format_flight, parse_date, table_text, Table, DATE_FORMAT,
};

const SUFFIX: &str = "-flight-log.md";
static WRITE_GATE: Mutex<()> = Mutex::new(());
static NEXT_TEMP_FILE: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogInfo {
    pub aircraft: String,
    pub path: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    pub aircraft: String,
    pub path: PathBuf,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub digest: String,
    #[serde(skip)]
    intervals: Vec<(NaiveDateTime, NaiveDateTime)>,
}

impl Document {
    pub(crate) fn intervals(&self) -> Vec<(NaiveDateTime, NaiveDateTime)> {
        self.intervals.clone()
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LateRow {
    pub datetime: String,
    pub source: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedRow {
    pub datetime: String,
    pub duration: String,
    pub notes: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SchemaChanges {
    pub before: Vec<String>,
    pub after: Vec<String>,
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

impl SchemaChanges {
    fn new(before: &[String], after: &[String]) -> Self {
        Self {
            before: before.to_vec(),
            after: after.to_vec(),
            added: after
                .iter()
                .filter(|name| !before.contains(name))
                .cloned()
                .collect(),
            removed: before
                .iter()
                .filter(|name| !after.contains(name))
                .cloned()
                .collect(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    pub aircraft: String,
    pub path: PathBuf,
    pub created: bool,
    pub rebuilt: bool,
    pub added: usize,
    pub retained: usize,
    pub protected_history: usize,
    pub duplicates: usize,
    pub late: Vec<LateRow>,
    pub removed: Vec<RemovedRow>,
    pub unmatched_notes: Vec<RemovedRow>,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub schema_changes: SchemaChanges,
}

#[derive(Debug)]
pub(crate) struct Plan {
    pub summary: Summary,
    pub path: PathBuf,
    pub digest: Option<String>,
    replacement: Option<String>,
}

impl Plan {
    pub(crate) fn has_changes(&self) -> bool {
        self.replacement.is_some()
    }
}

// A locked heading can prevent even identifying the aircraft. Keep the path
// for native recovery without classifying errors by their localized messages.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ReadError {
    Blocked {
        message: String,
        #[serde(skip)]
        path: PathBuf,
    },
    Other {
        message: String,
    },
}

impl ReadError {
    pub(crate) fn file(path: &Path, error: io::Error) -> Self {
        let message = file_error(path, &error);
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
            if matches!(
                error.raw_os_error().map(|code| code as u32),
                Some(ERROR_LOCK_VIOLATION | ERROR_SHARING_VIOLATION)
            ) {
                return Self::Blocked {
                    message,
                    path: path.to_owned(),
                };
            }
        }
        if matches!(
            error.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
        ) {
            return Self::Blocked {
                message,
                path: path.to_owned(),
            };
        }
        Self::Other { message }
    }

    fn message(self) -> String {
        match self {
            Self::Blocked { message, .. } | Self::Other { message } => message,
        }
    }
}

impl From<String> for ReadError {
    fn from(message: String) -> Self {
        Self::Other { message }
    }
}

impl From<&str> for ReadError {
    fn from(message: &str) -> Self {
        Self::Other {
            message: message.into(),
        }
    }
}

pub(crate) fn list(output_dir: &Path) -> Result<Vec<LogInfo>, String> {
    list_detailed(output_dir).map_err(ReadError::message)
}

pub(crate) fn list_detailed(output_dir: &Path) -> Result<Vec<LogInfo>, ReadError> {
    let entries = match fs::read_dir(output_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(file_error(output_dir, error).into()),
    };
    let mut paths = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| file_error(output_dir, error))?;
        let Some(filename) = entry.file_name().into_string().ok() else {
            continue;
        };
        if filename.to_ascii_lowercase().ends_with(SUFFIX) {
            paths.push((filename, entry.path()));
        }
    }
    paths.sort_by_cached_key(|(filename, _)| case_fold(filename));

    let mut names = HashSet::new();
    let mut result = Vec::new();
    for (filename, path) in paths {
        let mut heading_bytes = Vec::new();
        let metadata =
            fs::symlink_metadata(&path).map_err(|error| ReadError::file(&path, error))?;
        if !metadata.is_file() {
            return Err(format!("{} is not a regular file", path.display()).into());
        }
        let handle = File::open(&path).map_err(|error| ReadError::file(&path, error))?;
        BufReader::new(handle)
            .read_until(b'\n', &mut heading_bytes)
            .map_err(|error| ReadError::file(&path, error))?;
        let first_line = heading_bytes
            .split(|byte| matches!(byte, b'\r' | b'\n'))
            .next()
            .unwrap_or_default();
        let heading = as_text(&path, first_line)?;
        let aircraft = heading
            .trim_start_matches('\u{feff}')
            .trim()
            .strip_prefix("# ")
            .and_then(|title| title.strip_suffix(" Flight Log"))
            .unwrap_or(&filename[..filename.len() - SUFFIX.len()]);
        let aircraft = validate_aircraft(aircraft)?;
        if !names.insert(case_fold(aircraft)) {
            return Err(format!("Multiple local logs claim aircraft {aircraft:?}; resolve the duplicate before updating").into());
        }
        result.push(LogInfo {
            aircraft: aircraft.to_owned(),
            path,
        });
    }
    Ok(result)
}

pub(crate) fn snapshot(
    output_dir: &Path,
    aircraft: &str,
) -> Result<(PathBuf, Option<String>), String> {
    let target = log_target(output_dir, aircraft)?;
    let digest = read_bytes(&target.path)?.as_deref().map(digest);
    Ok((target.path, digest))
}

fn log_target(output_dir: &Path, aircraft: &str) -> Result<LogInfo, String> {
    let aircraft = validate_aircraft(aircraft)?;
    let identity = case_fold(aircraft);
    let known = list(output_dir)?;
    if let Some(info) = known
        .iter()
        .find(|info| case_fold(&info.aircraft) == identity)
    {
        return Ok(info.clone());
    }
    let filename = format!("{}{SUFFIX}", slug(aircraft));
    if let Some(collision) = known.iter().find(|info| {
        info.path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(&filename))
    }) {
        return Err(format!(
            "{} already belongs to aircraft {:?}; choose distinct flight-log names",
            collision.path.display(),
            collision.aircraft
        ));
    }
    Ok(LogInfo {
        aircraft: aircraft.into(),
        path: output_dir.join(filename),
    })
}

fn validate_aircraft(aircraft: &str) -> Result<&str, String> {
    let aircraft = aircraft.trim();
    if aircraft.is_empty() || aircraft.contains(['\r', '\n', '\0']) {
        return Err("Aircraft names must be nonempty single-line strings".into());
    }
    Ok(aircraft)
}

fn slug(aircraft: &str) -> String {
    let mut result = String::new();
    let mut replace = false;
    for character in aircraft.chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
            if replace {
                result.push('-');
            }
            result.push(character);
            replace = false;
        } else {
            replace = true;
        }
    }
    let result = result.trim_matches(['-', '.']);
    if result.is_empty() {
        "Unsorted".into()
    } else {
        result.to_owned()
    }
}

pub(crate) type ArchivedFlights = HashSet<(String, String)>;

#[cfg(test)]
pub(crate) fn plan(
    output_dir: &Path,
    aircraft: &str,
    flights: &[&Candidate],
    rebuild: bool,
) -> Result<Plan, String> {
    plan_with_history(output_dir, aircraft, flights, rebuild, None)
}

pub(crate) fn plan_with_history(
    output_dir: &Path,
    aircraft: &str,
    flights: &[&Candidate],
    rebuild: bool,
    archived: Option<&ArchivedFlights>,
) -> Result<Plan, String> {
    let target = log_target(output_dir, aircraft)?;
    let bytes = read_bytes(&target.path)?;
    let digest = bytes.as_deref().map(digest);
    let old_text = bytes
        .as_deref()
        .map(|bytes| as_text(&target.path, bytes))
        .transpose()?;
    let old_table = old_text
        .map(|text| Table::parse(&target.path, text))
        .transpose()?;

    let mut distinct = Vec::new();
    let mut flight_keys = HashSet::new();
    let mut ordered = flights.to_vec();
    ordered.sort_by_cached_key(|flight| {
        (
            flight.start.clone(),
            flight.end.clone(),
            case_fold(&flight.path.to_string_lossy()),
        )
    });
    let mut duplicates = 0;
    for flight in ordered {
        if case_fold(flight.aircraft.trim()) != case_fold(&target.aircraft) {
            return Err(format!(
                "Candidate {} belongs to aircraft {:?}",
                flight.id, flight.aircraft
            ));
        }
        let key = (
            parse_date(&flight.display_start)
                .ok_or_else(|| format!("Invalid flight start for {}", flight.id))?,
            flight.duration.as_str(),
        );
        if flight_keys.insert(key) {
            distinct.push((key, flight));
        } else {
            duplicates += 1;
        }
    }
    if distinct.is_empty() && (rebuild || old_text.is_none()) {
        return Err("No accepted flights are available to create or rebuild this log".into());
    }

    let old_keys = old_table
        .iter()
        .flat_map(|table| {
            table
                .rows
                .iter()
                .map(|row| ((row.start, row.duration.as_str()), row.notes.as_str()))
        })
        .collect::<BTreeMap<_, _>>();
    let new_columns = collected_columns(distinct.iter().map(|(_, flight)| *flight));
    let before = old_table
        .as_ref()
        .map(|table| table.headers.as_slice())
        .unwrap_or_default();
    let newline = match old_text {
        Some(text) if text.contains("\r\n") => "\r\n",
        Some(text) if !text.contains('\n') && text.contains('\r') => "\r",
        _ => "\n",
    };
    let mut late = Vec::new();
    let mut removed = Vec::new();
    let mut protected = Vec::new();
    let added;
    let retained;
    let replacement;

    if let (Some(old_text), Some(old_table), false) = (old_text, &old_table, rebuild) {
        let missing = new_columns
            .iter()
            .filter(|column| {
                !old_table
                    .headers
                    .iter()
                    .any(|known| markdown::same_metric(known, column))
            })
            .map(String::as_str)
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            let labels = missing
                .iter()
                .filter_map(|column| column.strip_prefix("Maximum "))
                .chain(
                    missing
                        .iter()
                        .copied()
                        .filter(|column| !column.starts_with("Maximum ")),
                )
                .collect::<Vec<_>>();
            return Err(format!(
                "New metric columns require a reviewed rebuild: {}",
                labels.join(", ")
            ));
        }
        let mut next_number = old_table.rows.last().map_or(0, |row| row.number);
        let mut lines = String::new();
        let mut last = old_table.rows.last().map(|row| row.start);
        let mut new_count = 0;
        for (key, flight) in distinct {
            if old_keys.contains_key(&key) {
                duplicates += 1;
            } else if last.is_some_and(|last| key.0 < last) {
                late.push(LateRow {
                    datetime: flight.display_start.clone(),
                    source: flight.path.clone(),
                });
            } else {
                next_number = next_number
                    .checked_add(1)
                    .ok_or("Flight number exceeds the supported range")?;
                lines.push_str(&format_flight(next_number, flight, &flight.notes, before));
                lines.push_str(newline);
                last = Some(key.0);
                new_count += 1;
            }
        }
        added = new_count;
        retained = old_table.rows.len();
        let offset = old_table.span.end;
        replacement = if lines.is_empty() {
            old_text.to_owned()
        } else {
            let prefix = &old_text[..offset];
            let break_before = if prefix.ends_with(['\r', '\n']) {
                ""
            } else {
                newline
            };
            format!("{}{}{}{}", prefix, break_before, lines, &old_text[offset..])
        };
    } else {
        if let Some(table) = &old_table {
            for row in &table.rows {
                let key = (row.start, row.duration.as_str());
                let unmatched = !flight_keys.contains(&key);
                // Markdown rows lack a source path. In mixed books an unmatched row
                // can belong to an archive even when its cached interval changed.
                if archived.is_some_and(|keys| {
                    unmatched
                        || keys.contains(&(
                            row.start.format(DATE_FORMAT).to_string(),
                            row.duration.clone(),
                        ))
                }) {
                    protected.push(row);
                } else if unmatched {
                    removed.push(RemovedRow {
                        datetime: row.start.format(DATE_FORMAT).to_string(),
                        duration: row.duration.clone(),
                        notes: row.notes.clone(),
                    });
                }
            }
        }
        added = flight_keys
            .iter()
            .filter(|key| !old_keys.contains_key(key))
            .count();
        let protected_keys = protected
            .iter()
            .map(|row| (row.start, row.duration.as_str()))
            .collect::<HashSet<_>>();
        distinct.retain(|(key, _)| !protected_keys.contains(key));
        retained = distinct.len() - added + protected.len();

        let mut headers = canonical_columns(new_columns);
        if !protected.is_empty() {
            // Retain old-only sensors for archived rows. Newly introduced
            // sensors are blank for those rows, never synthesized from a log.
            for name in before {
                if !headers.iter().any(|new| markdown::same_metric(name, new)) {
                    headers.insert(headers.len() - 1, name.clone());
                }
            }
        }
        let column_order = settings::column_order(output_dir, &target.aircraft)?;
        if !column_order.is_empty() {
            prefer_columns(&mut headers, &column_order);
        } else if !markdown::has_canonical_order(before) {
            prefer_columns(&mut headers, before);
        }
        let mut history = protected.iter().peekable();
        let mut active = distinct.into_iter().peekable();
        let mut number = 0;
        let rows = std::iter::from_fn(|| {
            number += 1;
            if history
                .peek()
                .is_some_and(|row| active.peek().is_none_or(|(key, _)| row.start <= key.0))
            {
                return history
                    .next()
                    .map(|row| markdown::format_history(number, row, before, &headers));
            }
            let (key, flight) = active.next()?;
            let notes = preserve_notes(
                old_keys.get(&key).copied().unwrap_or_default(),
                &flight.notes,
            );
            Some(format_flight(number, flight, &notes, &headers))
        });
        let table = table_text(&headers, rows, newline);
        replacement = if let (Some(text), Some(old_table)) = (old_text, &old_table) {
            format!(
                "{}{}{}",
                &text[..old_table.span.start],
                table,
                &text[old_table.span.end..]
            )
        } else {
            format!("# {} Flight Log{newline}{newline}{table}", target.aircraft)
        };
    }
    let after = Table::parse(&target.path, &replacement)?;
    let summary = Summary {
        aircraft: target.aircraft,
        path: target.path.clone(),
        created: old_text.is_none(),
        rebuilt: rebuild,
        added,
        retained,
        protected_history: protected.len(),
        duplicates,
        late,
        unmatched_notes: removed
            .iter()
            .filter(|row| !row.notes.is_empty())
            .cloned()
            .collect(),
        removed,
        schema_changes: SchemaChanges::new(before, &after.headers),
        headers: after.headers,
        rows: after.rows.into_iter().map(|row| row.cells).collect(),
    };
    Ok(Plan {
        summary,
        path: target.path,
        digest,
        replacement: (old_text != Some(replacement.as_str())).then_some(replacement),
    })
}

fn prefer_columns(headers: &mut Vec<String>, preferred: &[String]) {
    let order = preferred.iter().collect::<BTreeSet<_>>();
    let mut next = preferred
        .iter()
        .filter(|header| headers.contains(header))
        .cloned()
        .collect::<Vec<_>>();
    next.extend(
        headers
            .iter()
            .filter(|header| !order.contains(header))
            .cloned(),
    );
    *headers = next;
}

fn preserve_notes(old: &str, generated: &str) -> String {
    if old.is_empty() {
        return generated.to_owned();
    }
    let present = old.split(';').map(str::trim).collect::<HashSet<_>>();
    let mut notes = old.to_owned();
    for part in generated
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty() && !present.contains(part))
    {
        notes.push_str("; ");
        notes.push_str(part);
    }
    notes
}

pub(crate) fn apply(plan: &Plan, approve_rebuild: bool) -> Result<bool, String> {
    if plan.summary.rebuilt && !approve_rebuild {
        return Err("Rebuilding requires explicit approval of schema changes, removed flights and unmatched notes".into());
    }
    if let Some(text) = &plan.replacement {
        atomic_write(&plan.path, text.as_bytes(), plan.digest.as_deref())?;
    } else {
        check_digest(&plan.path, plan.digest.as_deref())?;
    }
    Ok(plan.has_changes())
}

pub(crate) fn read(output_dir: &Path, aircraft: &str) -> Result<Document, String> {
    read_listed(log_target(output_dir, aircraft)?).map_err(ReadError::message)
}

pub(crate) fn read_listed(target: LogInfo) -> Result<Document, ReadError> {
    let bytes = read_log(&target)?;
    let table = Table::parse(&target.path, as_text(&target.path, &bytes)?)?;
    Ok(document(target, &bytes, table))
}

fn read_log(target: &LogInfo) -> Result<Vec<u8>, ReadError> {
    read_bytes_detailed(&target.path)?
        .ok_or_else(|| format!("No flight log exists for {}", target.aircraft).into())
}

fn document(target: LogInfo, bytes: &[u8], table: Table) -> Document {
    Document {
        aircraft: target.aircraft,
        path: target.path,
        headers: table.headers,
        digest: digest(bytes),
        intervals: table.rows.iter().map(|row| (row.start, row.end)).collect(),
        rows: table.rows.into_iter().map(|row| row.cells).collect(),
    }
}

pub(crate) fn save_notes(
    output_dir: &Path,
    aircraft: &str,
    row_number: u64,
    notes: &str,
    expected_digest: &str,
) -> Result<Document, String> {
    let target = log_target(output_dir, aircraft)?;
    let bytes = read_log(&target).map_err(ReadError::message)?;
    if digest(&bytes) != expected_digest {
        return Err("Flight log changed since it was opened; reload before saving Notes".into());
    }
    let text = as_text(&target.path, &bytes)?;
    let table = Table::parse(&target.path, text)?;
    let row = table
        .rows
        .iter()
        .find(|row| row.number == row_number)
        .ok_or_else(|| {
            format!(
                "Flight number {row_number} does not exist in {}",
                target.aircraft
            )
        })?;
    let cell = &row.note_span;
    let escaped = markdown::escape_cell(notes);
    if text[cell.clone()] == escaped && !cell.is_empty() {
        return Ok(document(target, &bytes, table));
    }
    let replacement = format!("{}{}{}", &text[..cell.start], escaped, &text[cell.end..]);
    let updated = Table::parse(&target.path, &replacement)?;
    if replacement != text {
        atomic_write(&target.path, replacement.as_bytes(), Some(expected_digest))?;
    }
    Ok(document(target, replacement.as_bytes(), updated))
}

pub(crate) fn export_csv(
    output_dir: &Path,
    aircraft: &str,
    destination: &Path,
) -> Result<(), String> {
    let document = read(output_dir, aircraft)?;
    check_csv_destination(destination)?;
    if fs::canonicalize(destination)
        .is_ok_and(|path| fs::canonicalize(&document.path).is_ok_and(|source| source == path))
    {
        return Err("Choose a different filename from the maintained Markdown log".into());
    }
    let rows = std::iter::once(&document.headers).chain(&document.rows);
    let contents = encode_csv(destination, rows)?;
    let expected = read_bytes(destination)?.as_deref().map(digest);
    atomic_write(destination, &contents, expected.as_deref())
}

fn check_csv_destination(destination: &Path) -> Result<(), String> {
    if !destination
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("csv"))
    {
        return Err("Choose a filename with the .csv extension".into());
    }
    Ok(())
}

fn encode_csv<'a>(
    destination: &Path,
    rows: impl IntoIterator<Item = &'a Vec<String>>,
) -> Result<Vec<u8>, String> {
    let mut writer = csv::WriterBuilder::new()
        .terminator(csv::Terminator::CRLF)
        .from_writer(vec![0xef, 0xbb, 0xbf]);
    for row in rows {
        writer
            .write_record(row)
            .map_err(|error| file_error(destination, error))?;
    }
    writer
        .into_inner()
        .map_err(|error| file_error(destination, error))
}

#[tauri::command]
pub(crate) async fn flight_history_export(
    destination: PathBuf,
    rows: Vec<Vec<String>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || export_history(&destination, rows))
        .await
        .map_err(|error| error.to_string())?
}

fn export_history(destination: &Path, mut rows: Vec<Vec<String>>) -> Result<(), String> {
    check_csv_destination(destination)?;
    if rows.len() < 2 || rows[0].is_empty() {
        return Err("Select at least one flight to export.".into());
    }
    // A telemetry recording itself can be a CSV. Never replace one with a filtered view.
    if destination
        .try_exists()
        .map_err(|e| file_error(destination, e))?
    {
        return Err("Choose a new CSV filename. The existing file was left unchanged.".into());
    }
    for field in rows.iter_mut().flatten() {
        // Treat pilot-entered text and sensor names as data when opened in a spreadsheet.
        let text = field.trim_start();
        if text.starts_with(['=', '+', '-', '@']) && text.parse::<f64>().is_err() {
            field.insert(0, '\'');
        }
    }
    atomic_write(destination, &encode_csv(destination, &rows)?, None)
}

fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    read_bytes_detailed(path).map_err(ReadError::message)
}

fn read_bytes_detailed(path: &Path) -> Result<Option<Vec<u8>>, ReadError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => fs::read(path)
            .map(Some)
            .map_err(|error| ReadError::file(path, error)),
        Ok(_) => Err(format!("{} is not a regular file", path.display()).into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(ReadError::file(path, error)),
    }
}

pub(crate) fn read_ready(path: &Path) -> bool {
    // Opening alone cannot detect a byte-range lock. A removed book also
    // warrants a fresh inventory, even outside the watched library.
    read_bytes_detailed(path).is_ok()
}

fn as_text<'a>(path: &Path, bytes: &'a [u8]) -> Result<&'a str, String> {
    std::str::from_utf8(bytes).map_err(|error| file_error(path, error))
}

fn file_error(path: &Path, error: impl std::fmt::Display) -> String {
    format!("{}: {error}", path.display())
}

fn check_digest(path: &Path, expected: Option<&str>) -> Result<(), String> {
    if read_bytes(path)?.as_deref().map(digest).as_deref() != expected {
        return Err(format!(
            "{} changed since review; reload or preview again",
            path.display()
        ));
    }
    Ok(())
}

fn atomic_write(path: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    let _gate = WRITE_GATE
        .lock()
        .map_err(|_| "Cannot access the flight-log writer")?;
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|error| file_error(parent, error))?;
    let (temporary, mut file) = loop {
        let sequence = NEXT_TEMP_FILE.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".flight-log-{}-{sequence}.tmp", std::process::id()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => break (candidate, file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(file_error(&candidate, error)),
        }
    };
    let result = (|| {
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|error| file_error(path, error))?;
        drop(file);
        check_digest(path, expected)?;
        if expected.is_some() {
            fs::rename(&temporary, path).map_err(|error| file_error(path, error))?;
        } else {
            publish_new(&temporary, path).map_err(|error| file_error(path, error))?;
        }
        Ok(())
    })();
    let _ = fs::remove_file(&temporary);
    result
}

#[cfg(windows)]
fn publish_new(temporary: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let source = temporary
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let target = path
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    // Both buffers are null-terminated and live through the call.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn publish_new(temporary: &Path, path: &Path) -> io::Result<()> {
    fs::hard_link(temporary, path)
}

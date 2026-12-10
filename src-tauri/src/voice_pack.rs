use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{ipc::Channel, State};

use crate::voice_synthesis::{self, VoiceControl, VoiceGeneration, VoiceRenderProgress};

const TEXT: &str = "Text to be Spoken";
const FILENAME: &str = "Target WAV Filename";
static NEXT_STAGE_FILE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceItem {
    pub(crate) text: String,
    pub(crate) filename: String,
}

#[derive(Default)]
pub(crate) struct VoiceSession {
    next_id: AtomicU64,
    active: Mutex<HashMap<u64, Arc<VoiceControl>>>,
}

struct VoiceTask<'a> {
    session: &'a VoiceSession,
    id: u64,
    control: Arc<VoiceControl>,
}

impl VoiceSession {
    fn start(&self) -> Result<VoiceTask<'_>, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let control = Arc::new(VoiceControl::default());
        self.active
            .lock()
            .map_err(|_| "Cannot track voice generation")?
            .insert(id, Arc::clone(&control));
        Ok(VoiceTask {
            session: self,
            id,
            control,
        })
    }
}

impl Drop for VoiceTask<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.session.active.lock() {
            active.remove(&self.id);
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceProgress {
    job_id: u64,
    #[serde(flatten)]
    render: VoiceRenderProgress,
}

#[tauri::command]
pub(crate) async fn load_voice_csv(path: PathBuf) -> Result<Vec<VoiceItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let read = || read_csv(File::open(&path)?);
        read().map_err(|error| format!("{}: {error}", path.display()))
    })
    .await
    .map_err(|error| format!("Voice CSV reader stopped: {error}"))?
}

#[tauri::command]
pub(crate) async fn save_voice_csv(path: PathBuf, items: Vec<VoiceItem>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_csv(&path, &items).map_err(|error| format!("{}: {error}", path.display()))
    })
    .await
    .map_err(|error| format!("Voice CSV writer stopped: {error}"))?
}

#[tauri::command]
pub(crate) async fn generate_voice_pack(
    output_dir: PathBuf,
    items: Vec<VoiceItem>,
    progress: Channel<VoiceProgress>,
    state: State<'_, Arc<VoiceSession>>,
) -> Result<Option<VoiceGeneration>, String> {
    let items = complete_items(&items);
    if items.is_empty() {
        return Err("Add at least one text/filename row.".into());
    }
    let session = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let task = session.start()?;
        voice_synthesis::generate(&items, &output_dir, &task.control, |render| {
            let _ = progress.send(VoiceProgress {
                job_id: task.id,
                render,
            });
        })
    })
    .await
    .map_err(|error| format!("Speech generation stopped: {error}"))?
}

#[tauri::command]
pub(crate) fn cancel_voice_pack(
    job_id: u64,
    state: State<'_, Arc<VoiceSession>>,
) -> Result<bool, String> {
    let active = state
        .active
        .lock()
        .map_err(|_| "Cannot access the current voice generation")?;
    Ok(active.get(&job_id).is_some_and(|control| control.cancel()))
}

fn read_csv(source: impl Read) -> csv::Result<Vec<VoiceItem>> {
    // Accept the UTF-8 BOM and uneven records, as in an edited voice-pack input.
    let mut reader = csv::ReaderBuilder::new().flexible(true).from_reader(source);
    let headers = reader.headers()?;
    let column = |name| (0..headers.len()).rfind(|&index| headers.get(index) == Some(name));
    let text_column = column(TEXT);
    let filename_column = column(FILENAME);
    reader
        .records()
        .map(|record| {
            let record = record?;
            let field = |column: Option<usize>| {
                column
                    .and_then(|index| record.get(index))
                    .unwrap_or_default()
                    .to_owned()
            };
            Ok(VoiceItem {
                text: field(text_column),
                filename: field(filename_column),
            })
        })
        .collect()
}

fn complete_items(items: &[VoiceItem]) -> Vec<VoiceItem> {
    // Python's str.strip also recognizes the ASCII separators U+001C–U+001F.
    let whitespace = |c: char| c.is_whitespace() || matches!(c, '\u{001c}'..='\u{001f}');
    items
        .iter()
        .filter_map(|item| {
            let text = item.text.trim_matches(whitespace);
            let filename = item.filename.trim_matches(whitespace);
            if text.is_empty() || filename.is_empty() {
                return None;
            }
            Some(VoiceItem {
                text: text.to_owned(),
                filename: filename.to_owned(),
            })
        })
        .collect()
}

fn write_csv(destination: impl Write, items: &[VoiceItem]) -> csv::Result<()> {
    let mut writer = csv::WriterBuilder::new()
        .terminator(csv::Terminator::CRLF)
        .from_writer(destination);
    writer.write_record([TEXT, FILENAME])?;
    for item in complete_items(items) {
        writer.write_record([item.text, item.filename])?;
    }
    writer.flush()?;
    Ok(())
}

fn check_destination(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() => Ok(()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Choose a regular file for the voice CSV.",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn save_csv(path: &Path, items: &[VoiceItem]) -> csv::Result<()> {
    check_destination(path)?;
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Choose a filename for the voice CSV.",
        )
    })?;
    let (staged, mut file) = loop {
        let sequence = NEXT_STAGE_FILE.fetch_add(1, Ordering::Relaxed);
        let staged = parent.join(format!(".voice-csv-{}-{sequence}.tmp", std::process::id()));
        match OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&staged)
        {
            Ok(file) => break (staged, file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    };

    // Stage the complete CSV beside its destination so a write failure cannot
    // truncate a saved file. Closing the handle allows replacement on Windows.
    let written = write_csv(&mut file, items).and_then(|_| Ok(file.sync_all()?));
    drop(file);
    let result = written.and_then(|_| {
        check_destination(path)?;
        fs::rename(&staged, path)?;
        Ok(())
    });
    if result.is_err() {
        let _ = fs::remove_file(&staged);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(text: &str, filename: &str) -> VoiceItem {
        VoiceItem {
            text: text.into(),
            filename: filename.into(),
        }
    }

    #[test]
    fn loads_bom_quotes_line_breaks_and_drafts_in_file_order() {
        let source = concat!(
            "\u{feff}Target WAV Filename,Text to be Spoken,Extra\r\n",
            "zulu,\" Hold, runway \"\"two seven\"\". \",ignored\r\n",
            "\"ALPHA.WAV\",\"Café\r\nclear\"\r\n",
            "missing-text.wav\r\n",
            ",Café draft\r\n",
            ",\r\n"
        );
        let loaded = read_csv(source.as_bytes()).unwrap();
        assert_eq!(
            loaded,
            [
                item(" Hold, runway \"two seven\". ", "zulu"),
                item("Café\r\nclear", "ALPHA.WAV"),
                item("", "missing-text.wav"),
                item("Café draft", ""),
                item("", ""),
            ]
        );
    }

    #[test]
    fn matches_exact_headers_and_treats_missing_fields_as_empty() {
        let source = "text to be spoken,Target WAV Filename\nIgnored,draft.wav\n";
        assert_eq!(
            read_csv(source.as_bytes()).unwrap(),
            [item("", "draft.wav")]
        );
        let source = "Text to be Spoken,Text to be Spoken\nIgnored,Use this\n";
        assert_eq!(read_csv(source.as_bytes()).unwrap(), [item("Use this", "")]);
        assert!(read_csv("".as_bytes()).unwrap().is_empty());
        assert!(
            read_csv(b"Text to be Spoken,Target WAV Filename\n\xff,a.wav\n".as_slice()).is_err()
        );
    }

    #[test]
    fn saves_only_trimmed_complete_items_without_reordering_or_normalizing_filenames() {
        let items = [
            item("  Café, \"ready\". \n", " zulu  "),
            item("Missing filename", ""),
            item(" ", "Missing prompt.wav"),
            item("\u{001f}Multi\r\nline\u{001c}", " ALPHA.WAV"),
        ];
        let mut destination = Vec::new();
        write_csv(&mut destination, &items).unwrap();
        assert_eq!(
            std::str::from_utf8(&destination).unwrap(),
            concat!(
                "Text to be Spoken,Target WAV Filename\r\n",
                "\"Café, \"\"ready\"\".\",zulu\r\n",
                "\"Multi\r\nline\",ALPHA.WAV\r\n"
            )
        );
        assert_eq!(
            read_csv(destination.as_slice()).unwrap(),
            [
                item("Café, \"ready\".", "zulu"),
                item("Multi\r\nline", "ALPHA.WAV")
            ]
        );
    }

    #[test]
    fn replaces_a_saved_file_and_refuses_a_directory_destination() {
        let sequence = NEXT_STAGE_FILE.fetch_add(1, Ordering::Relaxed);
        let directory =
            std::env::temp_dir().join(format!("voice-csv-test-{}-{sequence}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("audio_list.csv");
        let result = (|| {
            save_csv(&path, &[item("Initial", "first")])?;
            save_csv(&path, &[item("Current", "second")])?;
            let saved = read_csv(File::open(&path)?)?;
            let refused = save_csv(&directory, &[]).is_err();
            let entry_count = fs::read_dir(&directory)?.count();
            Ok::<_, csv::Error>((saved, refused, entry_count))
        })();
        fs::remove_file(path).unwrap();
        fs::remove_dir(directory).unwrap();
        assert_eq!(result.unwrap(), (vec![item("Current", "second")], true, 1));
    }
}

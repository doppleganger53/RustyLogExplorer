use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::flight_detection::{self, Analysis, Candidate, MetricPolicy};
use crate::telemetry::{
    decode_text, read_recording_bytes, IntervalTiming, Recording, RecordingInterval,
};
use crate::{Session, Slot};

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Classification {
    Flight,
    Tentative,
    NonFlight,
    Generic,
    Unreadable,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordingSummary {
    path: PathBuf,
    classification: Classification,
    detail: Option<String>,
    recorded_start: Option<String>,
    recorded_date: Option<String>,
    recorded_sort_ms: Option<i64>,
    display_interval: Option<IntervalTiming>,
    has_gps: bool,
    flight_count: usize,
    can_move_non_flight: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordingPreview {
    log_id: String,
    clock_minutes: Vec<Option<u16>>,
    summary: RecordingSummary,
    recording: Option<RecordingInterval>,
    flights: Vec<DetectedFlight>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DetectedFlight {
    #[serde(flatten)]
    interval: RecordingInterval,
    confidence: String,
    evidence: String,
}

struct InspectedRecording {
    recording: Recording,
    detection: Result<Analysis, String>,
}

impl RecordingSummary {
    fn unreadable(path: PathBuf, error: String) -> Self {
        Self {
            path,
            classification: Classification::Unreadable,
            detail: Some(error),
            recorded_start: None,
            recorded_date: None,
            recorded_sort_ms: None,
            display_interval: None,
            has_gps: false,
            flight_count: 0,
            can_move_non_flight: false,
        }
    }
}

fn flight_timing(mut timing: IntervalTiming, candidate: &Candidate) -> IntervalTiming {
    // Use the detector's calendar time when Telemetry lacks it.
    if timing.start_timestamp.is_none() || timing.end_timestamp.is_none() {
        timing.start_timestamp = Some(candidate.start.clone());
        timing.end_timestamp = Some(candidate.end.clone());
    }
    if timing.duration_seconds.is_none() {
        timing.start_seconds = Some(candidate.start_seconds);
        timing.end_seconds = Some(candidate.end_seconds);
        timing.duration_seconds = Some(candidate.end_seconds - candidate.start_seconds);
    }
    timing
}

impl InspectedRecording {
    fn open(path: &Path) -> Result<Self, String> {
        let bytes = read_recording_bytes(path)?;
        Self::from_bytes(path, &bytes)
    }

    fn from_bytes(path: &Path, bytes: &[u8]) -> Result<Self, String> {
        let recording = Recording::parse(&decode_text(bytes))?;
        let aircraft = flight_detection::infer_aircraft(path, path.parent().unwrap_or(path));
        let detection =
            flight_detection::analyze_bytes(path, &aircraft, &MetricPolicy::default(), bytes);
        Ok(Self {
            recording,
            detection,
        })
    }

    fn summary(&self, path: PathBuf) -> RecordingSummary {
        let has_gps = self.recording.gps_fixes.iter().any(Option::is_some);
        let (classification, detail, flight_count, can_move_non_flight) = match &self.detection {
            Ok(detection) => {
                let flight_count = detection.candidates.len();
                let (classification, detail) = if flight_count > 0 {
                    let confirmed = detection
                        .candidates
                        .iter()
                        .any(|candidate| candidate.confidence == "confirmed");
                    let status = if confirmed {
                        Classification::Flight
                    } else {
                        Classification::Tentative
                    };
                    (status, None)
                } else if has_gps || self.recording.has_timeline() || detection.has_telemetry_schema
                {
                    (
                        Classification::NonFlight,
                        (!detection.detail.is_empty()).then(|| detection.detail.clone()),
                    )
                } else {
                    (
                        Classification::Generic,
                        Some("Generic numeric recording. Open to view samples.".into()),
                    )
                };
                (
                    classification,
                    detail,
                    flight_count,
                    detection.archive_interval.is_some(),
                )
            }
            Err(error) => (Classification::Unknown, Some(error.clone()), 0, false),
        };
        let (recorded_start, recorded_date, recorded_sort_ms) = self
            .recording
            .first_recorded_timestamp()
            .map(|(stamp, display)| {
                (
                    Some(display),
                    Some(stamp.local.date().to_string()),
                    stamp.utc_nanos().map(|nanos| nanos.div_euclid(1_000_000)),
                )
            })
            .unwrap_or_default();
        // A file is a single tree leaf even when it contains several flights.
        // Avoid calculating every channel's statistics during the library scan.
        let display_interval = match self.detection.as_ref().map(|a| a.candidates.as_slice()) {
            Ok([flight]) => self
                .recording
                .timing(flight.start_source_row, flight.end_source_row)
                .map(|timing| flight_timing(timing, flight)),
            _ => self.recording.timing(0, self.recording.x.len() - 1),
        };
        RecordingSummary {
            path,
            display_interval,
            classification,
            detail,
            recorded_start,
            recorded_date,
            recorded_sort_ms,
            has_gps,
            flight_count,
            can_move_non_flight,
        }
    }

    fn preview(&self, path: PathBuf, log_id: String) -> RecordingPreview {
        let flights = self
            .detection
            .iter()
            .flat_map(|analysis| &analysis.candidates)
            .filter_map(|candidate| {
                let mut interval = self
                    .recording
                    .interval(candidate.start_source_row, candidate.end_source_row)?;
                interval.timing = flight_timing(interval.timing, candidate);
                Some(DetectedFlight {
                    interval,
                    confidence: candidate.confidence.clone(),
                    evidence: candidate.evidence.clone(),
                })
            })
            .collect();
        RecordingPreview {
            log_id,
            clock_minutes: self.recording.clock_minutes(),
            summary: self.summary(path),
            recording: Some(self.recording.whole_interval()),
            flights,
        }
    }
}

#[tauri::command]
pub(crate) async fn library_recording_summaries(
    paths: Vec<PathBuf>,
) -> Result<Vec<RecordingSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| match InspectedRecording::open(&path) {
                Ok(inspected) => inspected.summary(path),
                Err(error) => RecordingSummary::unreadable(path, error),
            })
            .collect()
    })
    .await
    .map_err(|error| format!("Library analysis stopped: {error}"))
}

#[tauri::command]
pub(crate) async fn library_recording_preview(
    path: PathBuf,
    state: tauri::State<'_, Session>,
) -> Result<RecordingPreview, String> {
    // Keep one independent reader for plot_channels. Changing the preview must
    // neither replace an open Telemetry log nor reparse the file for each scope.
    let slot = &state.preview;
    let request = Slot::begin(slot)?;
    let (preview, recording) = tauri::async_runtime::spawn_blocking(move || {
        let id = format!("preview-{request}");
        match InspectedRecording::open(&path) {
            Ok(inspected) => (inspected.preview(path, id), Some(inspected.recording)),
            Err(error) => (
                RecordingPreview {
                    log_id: id,
                    clock_minutes: Vec::new(),
                    summary: RecordingSummary::unreadable(path, error),
                    recording: None,
                    flights: Vec::new(),
                },
                None,
            ),
        }
    })
    .await
    .map_err(|error| format!("Library preview stopped: {error}"))?;
    if let Some(recording) = recording {
        Slot::store(slot, request, &preview.log_id, recording)?;
    }
    Ok(preview)
}

#[cfg(test)]
mod tests {
    use std::fmt::Write;

    use chrono::{NaiveDate, TimeDelta};

    use super::*;

    fn synthetic_log(windows: &[(usize, usize)], altitude: bool, speed: bool) -> String {
        let mut text =
            "Date,Time,Rudder,Elevator,Aileron,Throttle,Rx VFR(%),RxBatt(V),TxBatt(V),GPS"
                .to_owned();
        if altitude {
            text.push_str(",Altitude(m)");
        }
        if speed {
            text.push_str(",GPS speed(mph)");
        }
        text.push('\n');
        let start = NaiveDate::from_ymd_opt(2025, 3, 1)
            .unwrap()
            .and_hms_milli_opt(13, 0, 0, 250)
            .unwrap();
        for row in 0..400 {
            let stamp = start + TimeDelta::seconds(row.try_into().unwrap());
            let active = windows
                .iter()
                .any(|&(first, last)| (first..=last).contains(&row));
            let phase = (row % 20) as i64;
            let axis = if active { -500 + phase * 50 } else { 0 };
            let throttle = if active { 200 } else { -1024 };
            let vfr = if row == 5 {
                3
            } else if row == 251 {
                68
            } else if active {
                95 + phase % 5
            } else {
                99
            };
            let rx_voltage = match row {
                5 => 3.4,
                57 => 4.9,
                252 | 253 => 4.8,
                _ => 5.1,
            };
            write!(
                text,
                "{},{},{axis},{axis},{axis},{throttle},{vfr},{rx_voltage},7.9,\"30.2,-100.7\"",
                stamp.date(),
                stamp.format("%H:%M:%S%.3f-04:00")
            )
            .unwrap();
            if altitude {
                write!(text, ",{}", if active { (phase * 3) + 10 } else { 10 }).unwrap();
            }
            if speed {
                write!(text, ",{}", if active { 42 } else { 0 }).unwrap();
            }
            text.push('\n');
        }
        text
    }

    fn inspect(text: &str) -> InspectedRecording {
        InspectedRecording::from_bytes(Path::new("Trainer-2025-10-01.csv"), text.as_bytes())
            .unwrap()
    }

    #[test]
    fn previews_two_flights_with_exact_row_extrema_and_source_units() {
        let text = synthetic_log(&[(20, 100), (230, 320)], true, false);
        let inspected = inspect(&text);
        let summary = inspected.summary("Trainer.csv".into());
        assert_eq!(
            summary.display_interval.unwrap().duration_seconds,
            Some(399.0)
        );
        let preview = inspected.preview("Trainer.csv".into(), "preview-test".into());
        assert_eq!(preview.summary.classification, Classification::Flight);
        assert_eq!(preview.summary.recorded_date.as_deref(), Some("2025-03-01"));
        assert_eq!(
            preview.summary.recorded_start.as_deref(),
            Some("2025-03-01T13:00:00.250")
        );
        assert_eq!(preview.summary.recorded_sort_ms, Some(1_740_848_400_250));
        assert!(preview.summary.has_gps);
        assert_eq!(preview.summary.flight_count, 2);
        assert!(!preview.summary.can_move_non_flight);
        let whole = preview.recording.unwrap();
        assert_eq!(whole.timing.duration_seconds, Some(399.0));
        assert_eq!(
            whole
                .metrics
                .iter()
                .find(|m| m.label == "Rx VFR(%)")
                .unwrap()
                .min
                .source_row,
            5
        );
        assert_eq!(
            preview.flights[0].interval.timing.duration_seconds,
            Some(80.0)
        );
        let second = &preview.flights[1].interval;
        assert_eq!(second.timing.duration_seconds, Some(90.0));
        assert_eq!(
            (second.timing.start_source_row, second.timing.end_source_row),
            (230, 320)
        );
        assert_eq!(
            (second.timing.start_seconds, second.timing.end_seconds),
            (Some(230.0), Some(320.0))
        );
        assert_eq!(
            second.timing.start_timestamp.as_deref(),
            Some("2025-03-01T13:03:50.250")
        );
        let vfr = second
            .metrics
            .iter()
            .find(|m| m.label == "Rx VFR(%)")
            .unwrap();
        assert_eq!(vfr.min.value, 68.0);
        assert_eq!(vfr.min.source_row, 251);
        let rx = second
            .metrics
            .iter()
            .find(|m| m.label == "RxBatt(V)")
            .unwrap();
        assert_eq!(rx.unit.as_deref(), Some("V"));
        assert_eq!((rx.min.value, rx.min.source_row), (4.8, 252));
        assert_eq!((rx.max.value, rx.max.source_row), (5.1, 230));
        assert_eq!(preview.clock_minutes[251], Some(13 * 60 + 4));
        assert!((rx.average.unwrap() - (5.1 - 0.6 / 91.0)).abs() < 1e-9);
        let sample = Recording::parse(&text)
            .unwrap()
            .sample(rx.min.source_row, &[rx.channel_id])
            .unwrap();
        assert_eq!(sample.values, vec![Some(rx.min.value)]);
    }

    #[test]
    fn retains_a_confirmed_flight_in_a_recording_missing_altitude() {
        let preview = inspect(&synthetic_log(&[(30, 120)], false, true))
            .preview("log.csv".into(), "preview-test".into());
        assert_eq!(preview.summary.classification, Classification::Flight);
        assert_eq!(preview.flights.len(), 1);
        let timing = preview.summary.display_interval.unwrap();
        assert_eq!(timing.duration_seconds, Some(90.0));
        assert_eq!(timing.start_source_row, 30);
        assert_eq!(timing.end_source_row, 120);
        let flight = &preview.flights[0];
        assert_eq!(flight.interval.timing.duration_seconds, Some(90.0));
        assert_eq!(flight.confidence, "confirmed");
        assert!(flight.evidence.contains("flight speed"));
        assert!(flight
            .interval
            .metrics
            .iter()
            .all(|metric| metric.label != "Altitude(m)"));
    }

    #[test]
    fn distinguishes_tentative_ground_generic_and_unreadable() {
        let tentative =
            inspect(&synthetic_log(&[(30, 240)], false, false)).summary("log.csv".into());
        assert_eq!(tentative.classification, Classification::Tentative);
        assert!(!tentative.can_move_non_flight);
        let ground = inspect(&synthetic_log(&[], false, true)).summary("log.csv".into());
        assert_eq!(ground.classification, Classification::NonFlight);
        assert!(ground.can_move_non_flight);

        let generic_text = "Bench temperature,Name\n23,A\n24,B\n26,C";
        let generic =
            inspect(generic_text).preview("bench-2025-10-01.csv".into(), "preview-test".into());
        assert_eq!(generic.summary.classification, Classification::Generic);
        assert!(generic.summary.recorded_date.is_none());
        assert!(generic.recording.unwrap().timing.duration_seconds.is_none());
        assert!(!generic.summary.has_gps);
        assert!(!generic.summary.can_move_non_flight);
        let voice =
            InspectedRecording::from_bytes(Path::new("voice.csv"), b"File,Text\nready.wav,Ready");
        assert_eq!(
            voice.err().as_deref(),
            Some("The recording has no usable numeric telemetry channels.")
        );
    }

    #[test]
    fn date_and_gps_metadata_have_no_filename_or_elapsed_time_fallback() {
        let bare_seconds =
            inspect("Time,Voltage(V),GPS lat,GPS lon\n20250301,5.0,0,0\n20250302,5.1,0,0")
                .preview("Trainer-2025-10-01.csv".into(), "preview-test".into());
        assert_eq!(
            bare_seconds.summary.classification,
            Classification::NonFlight
        );
        assert!(bare_seconds.summary.recorded_start.is_none());
        assert!(!bare_seconds.summary.has_gps);
        assert_eq!(
            bare_seconds.recording.unwrap().timing.duration_seconds,
            Some(1.0)
        );

        let date_only =
            inspect("Date,Voltage(V),GPS\n03/01/2025,5.0,\"30.2,-100.7\"\n03/01/2025,5.1,")
                .preview("Trainer-2025-10-01.csv".into(), "preview-test".into());
        assert_eq!(
            date_only.summary.recorded_start.as_deref(),
            Some("2025-03-01")
        );
        assert!(date_only.summary.has_gps);
        assert!(date_only
            .recording
            .unwrap()
            .timing
            .duration_seconds
            .is_none());
    }

    #[test]
    fn interval_average_excludes_missing_values_and_plot_preserves_gaps() {
        let log = inspect("Time,Altitude(m),Voltage(V)\n0,31,4\n1,,5\n2,29,4\n3,NaN,5");
        let interval = log.recording.interval(0, 3).unwrap();
        let altitude = &interval.metrics[0];
        assert_eq!((altitude.min.value, altitude.min.source_row), (29.0, 2));
        assert_eq!(
            log.recording.plot(&[altitude.channel_id]).unwrap().series[0].values,
            [Some(31.0), None, Some(29.0), None]
        );
        assert_eq!(altitude.average, Some(30.0));
        let voltage_only = log.recording.interval(1, 1).unwrap();
        assert_eq!(voltage_only.metrics.len(), 1);
        assert_eq!(voltage_only.metrics[0].label, "Voltage(V)");
    }
}

use std::io::{self, Write};

use serde::Serialize;
use serde_json::ser::Formatter;
use sha2::{Digest, Sha256};

use super::{MetricPolicy, BUCKET_SECONDS, MERGE_GAP_SECONDS, MIN_FLIGHT_SECONDS, ROLLING_SECONDS};

// Keep fields in alphabetical order to match json.dumps(sort_keys=True).
#[derive(Serialize)]
struct DetectionPolicy {
    bucket_seconds: i64,
    merge_gap_seconds: i64,
    min_flight_seconds: i64,
    rolling_seconds: i64,
}

#[derive(Serialize)]
struct DecisionPolicy<'a> {
    auto_temperatures: bool,
    auto_vfr: bool,
    exclude_sensors: &'a [String],
    max_sensors: &'a [&'a str],
}

pub(super) fn candidate_id(
    digest: &str,
    aircraft: &str,
    start: &str,
    end: &str,
    policy: &MetricPolicy,
    max_sensors: &[&str],
) -> Result<String, String> {
    let detection = DetectionPolicy {
        bucket_seconds: BUCKET_SECONDS,
        merge_gap_seconds: MERGE_GAP_SECONDS,
        min_flight_seconds: MIN_FLIGHT_SECONDS,
        rolling_seconds: ROLLING_SECONDS,
    };
    // Automatic servo capture was added after remembered decisions already existed.
    let decision = DecisionPolicy {
        auto_temperatures: policy.auto_temperatures,
        auto_vfr: policy.auto_vfr,
        exclude_sensors: &policy.exclude_sensors,
        max_sensors,
    };
    let aircraft = caseless::default_case_fold_str(aircraft);
    let identity = (digest, aircraft, start, end, detection, decision);
    let mut bytes = Vec::new();
    let mut serializer = serde_json::Serializer::with_formatter(&mut bytes, PythonJson);
    identity
        .serialize(&mut serializer)
        .map_err(|error| error.to_string())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

struct PythonJson;

impl Formatter for PythonJson {
    fn begin_array_value<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> io::Result<()> {
        if first {
            Ok(())
        } else {
            writer.write_all(b", ")
        }
    }

    fn begin_object_key<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> io::Result<()> {
        self.begin_array_value(writer, first)
    }

    fn begin_object_value<W: Write + ?Sized>(&mut self, writer: &mut W) -> io::Result<()> {
        writer.write_all(b": ")
    }

    fn write_string_fragment<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        fragment: &str,
    ) -> io::Result<()> {
        if fragment.bytes().all(|byte| byte < 0x7f) {
            return writer.write_all(fragment.as_bytes());
        }
        // Python's default ensure_ascii escapes DEL and all non-ASCII UTF-16
        // code units, including supplementary characters as surrogate pairs.
        for code in fragment.encode_utf16() {
            if code < 0x7f {
                writer.write_all(&[code as u8])?;
            } else {
                write!(writer, "\\u{code:04x}")?;
            }
        }
        Ok(())
    }
}

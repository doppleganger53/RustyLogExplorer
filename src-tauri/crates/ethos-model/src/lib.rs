//! Same-format editing is enabled only for verified S.Port telemetry IDs and sensor management.
mod compare;
mod compatibility;
mod controls;
mod curves;
mod dependencies;
mod discovery;
mod early;
mod edit;
pub mod fleet;
mod graph;
mod health;
mod later;
mod legacy;
mod logic;
mod modern;
mod prefix;
mod radio;
mod sections_after;
mod sensor_edit;
mod signal;
mod sport_catalog;
pub mod timeline;
mod trainer;
mod trims;
mod variables;

pub use compare::{compare, DiffKind, Difference};
pub use controls::{
    ControlKind, ControlUncertainty, PhysicalControl, PhysicalSource, SwitchPosition,
};
pub use dependencies::{DeletePreview, Dependencies, DependencyLink, ReferenceStatus};
pub use discovery::{open_zip_model, zip_model_members};
pub use edit::{Change, Edit};
pub use graph::GraphFormat;
pub use health::{HealthDefect, HealthReport};
pub use sensor_edit::{SensorCopy, SensorDraft, SENSOR_FIELDS};
use serde::Serialize;
pub use signal::{
    SignalCoverage, SignalDecodeStop, SignalDirection, SignalGraph, SignalLink, SignalNode,
    SignalNodeKind, SignalRole, SignalStatus, SignalTrace,
};
use std::{fmt, fs, io::Read, ops::Range, path::Path};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Invalid(String),
    Unsupported {
        path: String,
        offset: usize,
        reason: String,
    },
    Io(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported {
                path,
                offset,
                reason,
            } => write!(f, "unsupported {path} at 0x{offset:X}: {reason}"),
            Self::Invalid(message) | Self::Io(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", content = "stored", rename_all = "snake_case")]
pub enum Value {
    Integer(i64),
    Array(Vec<serde_json::Value>),
    FixedPoint {
        raw: i64,
        scale: u32,
    },
    Text(String),
    Enum {
        raw: i64,
        label: Option<String>,
    },
    Source {
        category: u8,
        options: u8,
        member: u16,
    },
    Reference {
        collection: String,
        slot: usize,
    },
    Absent,
    Opaque,
}

#[derive(Debug, Clone, Serialize)]
pub struct Field {
    pub section: String,
    pub path: String,
    pub value: String,
    pub typed: Value,
    pub range: Range<usize>,
    pub editable: bool,
    pub defaulted: bool,
    #[serde(skip)]
    projected: bool,
    #[serde(skip)]
    pub(crate) summary: bool,
}

impl Field {
    pub(crate) fn new(
        section: &str,
        path: impl Into<String>,
        range: Range<usize>,
        typed: Value,
        value: impl Into<String>,
        editable: bool,
    ) -> Self {
        Self {
            section: section.into(),
            path: path.into(),
            typed,
            value: value.into(),
            range,
            editable,
            defaulted: false,
            projected: false,
            summary: false,
        }
    }
    pub(crate) fn defaulted(mut self) -> Self {
        self.defaulted = true;
        self.projected = true;
        self
    }
    pub(crate) fn projected(mut self) -> Self {
        self.projected = true;
        self
    }
    pub(crate) fn summary(mut self) -> Self {
        self.summary = true;
        self
    }
    pub(crate) fn opaque(section: &str, path: impl Into<String>, range: Range<usize>) -> Self {
        let label = format!("{} bytes", range.len());
        Self::new(section, path, range, Value::Opaque, label, false)
    }
    pub fn is_opaque(&self) -> bool {
        matches!(self.typed, Value::Opaque)
    }
    pub fn is_unresolved_enum(&self) -> bool {
        matches!(self.typed, Value::Enum { label: None, .. })
    }
    pub(crate) fn number(
        section: &str,
        path: impl Into<String>,
        range: Range<usize>,
        v: impl Into<i64>,
    ) -> Self {
        let v = v.into();
        Self::new(
            section,
            path,
            range,
            Value::Integer(v),
            v.to_string(),
            false,
        )
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Sensor {
    /// Zero-based slot in the stored collection, including any calculated entries.
    pub slot: usize,
    pub name: String,
    pub module: u8,
    pub band: u8,
    pub routing: u8,
    pub sub_id: u8,
    pub physical_id: u8,
    pub application_id: u16,
    pub range: Range<usize>,
}

impl Sensor {
    pub fn application_id_range(&self) -> Option<std::ops::RangeInclusive<u16>> {
        sport_catalog::application_range(self.application_id, self.sub_id)
    }

    fn key(&self) -> (u8, u8, u8, u8, u8, u16) {
        (
            self.module,
            self.band,
            self.routing,
            self.sub_id,
            self.physical_id,
            self.application_id,
        )
    }

    pub fn path(&self) -> String {
        format!("telemetry.sensors[{}]", self.slot)
    }
}

#[derive(Clone, Debug)]
pub struct Model {
    bytes: Vec<u8>,
    board: u16,
    editable_source: bool,
    sensors: Vec<Sensor>,
    signal_sensor_fields: Vec<Field>,
    curve_ranges: Vec<Range<usize>>,
    records: Vec<dependencies::Record>,
    references: Vec<dependencies::Reference>,
    fields: Vec<Field>,
    warnings: Vec<String>,
    telemetry_coverage: TelemetryCoverage,
    unverified: Option<DecodeStop>,
}

/// Progress through the counted sensor records, including Calculated and DIY.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TelemetryCoverage {
    Unread,
    /// The count and an ordered prefix were read, but the collection remains unverified.
    Partial {
        decoded_records: u16,
        declared_records: u16,
    },
    Complete {
        records: u16,
    },
}

impl TelemetryCoverage {
    pub fn is_complete(self) -> bool {
        matches!(self, Self::Complete { .. })
    }
}

/// First unsupported structure, with identity from fields read before the stop.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodeStop {
    pub path: String,
    pub reason: String,
    pub offset: usize,
    pub record_name: Option<String>,
    pub record_type: Option<String>,
    #[serde(skip)]
    bytes: Range<usize>,
}

pub fn crc16(payload: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &byte in payload {
        crc ^= u16::from(byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

impl Model {
    pub fn open(path: &Path) -> Result<Self> {
        let load = || -> Result<Self> {
            let mut file = fs::File::open(path)?;
            let metadata = file.metadata()?;
            let actual = metadata.len();
            if !metadata.is_file() || actual > discovery::MAX_MODEL_BYTES {
                return Err(Error::Invalid("Choose a model file up to 16 MiB.".into()));
            }
            let mut header = [0; 16];
            file.read_exact(&mut header)
                .map_err(|e| Error::Invalid(format!("header: could not read 16 bytes: {e}")))?;
            let payload = u32::from_le_bytes(header[8..12].try_into().unwrap());
            if 16 + u64::from(payload) != actual {
                return Err(Error::Invalid(format!("header.payload_length: declares {payload} bytes, file has {actual} including header")));
            }
            let size = usize::try_from(actual).map_err(|_| {
                Error::Invalid("model: file exceeds available address space".into())
            })?;
            let mut bytes = Vec::new();
            bytes
                .try_reserve_exact(size)
                .map_err(|e| Error::Invalid(format!("model: cannot reserve {size} bytes: {e}")))?;
            bytes.extend(header);
            file.take(u64::from(payload) + 1).read_to_end(&mut bytes)?;
            Self::parse_owned(bytes)
        };
        load().map_err(|e| Error::Invalid(format!("{}: {e}", path.display())))
    }

    pub fn parse(bytes: &[u8]) -> Result<Self> {
        Self::parse_owned(bytes.to_vec())
    }

    fn parse_owned(bytes: Vec<u8>) -> Result<Self> {
        let header = bytes
            .get(..16)
            .ok_or_else(|| Error::Invalid("header: truncated, expected 16 bytes".into()))?;
        if &header[..4] != b"FRSK" {
            return Err(Error::Invalid("header.signature: expected FRSK".into()));
        }
        if header[4] != 1 {
            return Err(Error::Invalid(format!(
                "header.marker: unsupported {:02X} (expected 01)",
                header[4]
            )));
        }
        let version = [header[5], header[6], header[7]];
        let board = u16::from_le_bytes([header[12], header[13]]);
        let (board_name, decode) = compatibility::profile(board, version)?;
        let format = format!("{}.{}.{}", version[0], version[1], version[2]);
        let size = u32::from_le_bytes(header[8..12].try_into().unwrap());
        if size as usize != bytes.len() - 16 {
            return Err(Error::Invalid(format!(
                "header.payload_length: declares {size} bytes, found {}",
                bytes.len() - 16
            )));
        }
        let check = u16::from_le_bytes([header[14], header[15]]);
        let computed = crc16(&bytes[16..]);
        if check != computed {
            return Err(Error::Invalid(format!(
                "header.crc: stored {check:04X}, computed {computed:04X}"
            )));
        }
        let mut model = Self {
            bytes,
            board,
            editable_source: board == 0x1381 && version == [0, 1, 37],
            sensors: Vec::new(),
            signal_sensor_fields: Vec::new(),
            curve_ranges: Vec::new(),
            records: Vec::new(),
            references: Vec::new(),
            warnings: Vec::new(),
            telemetry_coverage: TelemetryCoverage::Unread,
            unverified: None,
            fields: vec![
                Field::new(
                    "File",
                    "header.signature",
                    0..4,
                    Value::Text("FRSK".into()),
                    "FRSK",
                    false,
                ),
                Field::number("File", "header.marker", 4..5, 1),
                Field::new(
                    "File",
                    "header.format",
                    5..8,
                    Value::Text(format.clone()),
                    format,
                    false,
                ),
                Field::number("File", "header.payload_length", 8..12, size),
                Field::new(
                    "File",
                    "header.board",
                    12..14,
                    Value::Enum {
                        raw: board.into(),
                        label: Some(board_name.into()),
                    },
                    format!("{board_name} ({board:04X})"),
                    false,
                ),
                Field::new(
                    "File",
                    "header.crc",
                    14..16,
                    Value::Integer(check.into()),
                    format!("{check:04X}"),
                    false,
                ),
            ],
        };
        decode(&mut model)?;
        if !model.supports_sensor_edits() {
            for field in &mut model.fields {
                field.editable = false;
            }
        }
        model.describe_gaps();
        Ok(model)
    }

    fn into_read_only(mut self) -> Self {
        self.editable_source = false;
        for field in &mut self.fields {
            field.editable = false;
        }
        self
    }

    pub fn supports_edits(&self) -> bool {
        self.editable_source
    }

    pub fn supports_sensor_edits(&self) -> bool {
        self.supports_edits()
            && self.telemetry_coverage.is_complete()
            && !self.inspection_only_sensors()
    }

    // Newly framed records do not establish edit, copy or renumbering safety.
    fn inspection_only_sensors(&self) -> bool {
        self.sensors
            .iter()
            .any(|s| sport_catalog::is_inspection_only(s.application_id, s.sub_id))
            || self.fields.iter().any(|f| {
                f.path.starts_with("telemetry.sensors[")
                    && f.path.ends_with(".variant")
                    && matches!(f.typed, Value::Enum { raw: 6 | 7, .. })
            })
    }

    fn require_edit_support(&self) -> Result<()> {
        if self.supports_edits() && !self.inspection_only_sensors() {
            Ok(())
        } else {
            Err(Error::Invalid(
                "This model is read-only for inspection and comparison".into(),
            ))
        }
    }

    fn describe_gaps(&mut self) {
        // Record tags, reserved bytes, and unlabelled framing are inspectable too.
        let mut fields: Vec<_> = self.fields.iter().collect();
        fields.sort_by_key(|f| (f.range.start, f.range.end));
        let mut gaps = Vec::new();
        let mut cursor = 0;
        for field in fields {
            if cursor < field.range.start {
                gaps.push(Field::opaque(
                    &field.section,
                    format!("{}.preceding_bytes", field.path),
                    cursor..field.range.start,
                ));
            }
            cursor = cursor.max(field.range.end);
        }
        if cursor < self.bytes.len() {
            gaps.push(Field::opaque(
                "Other settings",
                "model.trailing_bytes",
                cursor..self.bytes.len(),
            ));
        }
        self.fields.extend(gaps);
        self.fields.sort_by_key(|f| (f.range.start, f.range.end));
    }

    pub fn field(&self, path: &str) -> Option<&Field> {
        self.fields.iter().find(|f| f.path == path)
    }
    pub fn fields(&self) -> Vec<Field> {
        self.fields.clone()
    }
    /// Read-only settings for finished records in an incomplete sensor list.
    /// Used only for signal paths and their inspectors.
    pub fn signal_sensor_fields(&self) -> &[Field] {
        &self.signal_sensor_fields
    }
    pub fn sensors(&self) -> &[Sensor] {
        &self.sensors
    }
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }
    pub fn telemetry_coverage(&self) -> TelemetryCoverage {
        self.telemetry_coverage
    }
    pub fn decode_stop(&self) -> Option<&DecodeStop> {
        self.unverified.as_ref()
    }
    pub fn raw(&self, range: Range<usize>) -> Option<&[u8]> {
        self.bytes.get(range)
    }
    pub fn to_bytes(&self) -> Vec<u8> {
        self.bytes.clone()
    }
}

#[cfg(test)]
mod inspection_only_tests {
    use super::{Model, Value};

    #[test]
    fn inspection_only_variant_blocks_operations_on_the_whole_collection() {
        let bytes = include_bytes!("../../../../fixtures/models/throttle-before.bin");
        for raw in [6, 7] {
            let mut model = Model::parse(bytes).unwrap();
            assert!(model.copy_sensor(0).is_ok());
            // Exercise the guard independently of which variants have proven framing.
            let variant = model
                .fields
                .iter_mut()
                .find(|f| f.path == "telemetry.sensors[1].variant")
                .unwrap();
            variant.typed = Value::Enum { raw, label: None };
            assert!(model.supports_edits());
            assert!(!model.supports_sensor_edits());
            assert!(model.copy_sensor(0).is_err());
            assert!(model.preview_sensor_delete(&[0], false).is_err());
        }
    }
}

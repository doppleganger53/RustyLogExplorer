use ethos_model::{crc16, Field, Model, TelemetryCoverage, Value};
use std::{fs, path::Path};

fn fixture(name: &str) -> Vec<u8> {
    fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/complex")
            .join(format!("{name}.bin")),
    )
    .unwrap()
}

fn open(name: &str) -> Model {
    let bytes = fixture(name);
    let model = Model::parse(&bytes).unwrap_or_else(|error| panic!("{name}: {error}"));
    assert!(
        model.warnings().is_empty(),
        "{name}: {:?}",
        model.warnings()
    );
    assert_eq!(model.serialize(&[]).unwrap(), bytes, "{name}");
    model
}

fn field<'a>(model: &'a Model, path: &str) -> &'a Field {
    model
        .field(path)
        .unwrap_or_else(|| panic!("missing {path}"))
}

fn checked_envelope(mut bytes: Vec<u8>) -> Vec<u8> {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&checksum.to_le_bytes());
    bytes
}

const WAIT_KEY: &str = "functions[0].elements[0].key";
const WAIT_DURATION: &str = "functions[0].elements[0].duration";

#[test]
fn wait_duration_reads_one_unsigned_byte_in_tenths() {
    for (name, duration) in [
        ("special-audio-wait-min", 0),
        ("special-audio-wait", 10),
        ("special-audio-wait-plus", 11),
        ("special-audio-wait-max", 100),
    ] {
        let model = open(name);
        let key = field(&model, WAIT_KEY);
        let wait = field(&model, WAIT_DURATION);
        assert_eq!(key.value, "Wait duration");
        assert_eq!(model.raw(key.range.clone()), Some(&[2][..]));
        assert_eq!(key.range.end, wait.range.start);
        assert_eq!(wait.range.len(), 1);
        assert_eq!(
            wait.typed,
            Value::FixedPoint {
                raw: duration,
                scale: 10
            }
        );
        assert!(!wait.editable);
        assert_eq!(
            wait.range.end,
            field(&model, "functions[0].timing").range.start
        );
    }

    let model = open("special-audio-wait");
    let offset = field(&model, WAIT_DURATION).range.start;
    // Both encoded values outside the native UI range survive matching firmware reopen.
    for raw in [101u8, u8::MAX] {
        let mut bytes = model.to_bytes();
        bytes[offset] = raw;
        let bytes = checked_envelope(bytes);
        let model = Model::parse(&bytes).unwrap();
        assert!(model.warnings().is_empty());
        assert_eq!(
            field(&model, WAIT_DURATION).typed,
            Value::FixedPoint {
                raw: raw.into(),
                scale: 10
            }
        );
        assert_eq!(model.serialize(&[]).unwrap(), bytes);
    }
}

#[test]
fn play_audio_preserves_the_next_element_and_both_later_sensors() {
    for (name, next_field, next_element) in [
        ("special-audio-wait-value", "source", &[1, 0, 0, 1][..]),
        ("special-audio-wait-file", "audio", &[0, 0, 1][..]),
    ] {
        let model = open(name);
        let next = field(&model, WAIT_DURATION).range.end;
        let timing = field(&model, "functions[0].timing");
        assert_eq!(
            field(&model, &format!("functions[0].elements[1].{next_field}"))
                .range
                .start,
            next + 1
        );
        assert_eq!(model.raw(next..timing.range.start), Some(next_element));
        assert_eq!(
            model.telemetry_coverage(),
            TelemetryCoverage::Complete { records: 2 }
        );
        let adc = &model.sensors()[0];
        assert_eq!(
            (adc.name.as_str(), adc.application_id, adc.sub_id),
            ("ADC3", 0x0900, 0)
        );
        let suffix = field(&model, "telemetry.sensors[0].parameters");
        assert_eq!(model.raw(suffix.range.clone()), Some(&[0x10, 0x27][..]));
        assert_eq!(adc.range.end, model.sensors()[1].range.start);
        let servo = &model.sensors()[1];
        assert_eq!(
            (servo.name.as_str(), servo.application_id, servo.sub_id),
            ("SRV1 volt", 0x6803, 1)
        );
    }
}

#[test]
fn unknown_element_and_unknown_adc_sub_id_keep_unverified_coverage() {
    let wait = open("special-audio-wait-condition");
    assert_eq!(field(&wait, WAIT_KEY).value, "Wait condition");
    assert_eq!(
        field(&wait, "functions[0].elements[0].condition").typed,
        Value::Absent
    );
    assert_eq!(
        wait.telemetry_coverage(),
        TelemetryCoverage::Complete { records: 0 }
    );
    let mut bytes = wait.to_bytes();
    bytes[field(&wait, WAIT_KEY).range.start] = 4;
    let bytes = checked_envelope(bytes);
    let unknown = Model::parse(&bytes).unwrap();
    assert!(unknown.warnings()[0].contains("function element 4"));
    assert_eq!(unknown.telemetry_coverage(), TelemetryCoverage::Unread);
    assert!(!unknown.supports_sensor_edits());
    assert_eq!(unknown.to_bytes(), bytes);

    let adc3 = open("sport-adc3-tail");
    let sub_id = field(&adc3, "telemetry.sensors[0].sub_id").range.start;
    let mut bytes = adc3.to_bytes();
    bytes[sub_id] = 1;
    let bytes = checked_envelope(bytes);
    let unknown = Model::parse(&bytes).unwrap();
    assert!(unknown.warnings()[0].contains("0900, sub-ID 1"));
    assert_eq!(
        unknown.telemetry_coverage(),
        TelemetryCoverage::Partial {
            decoded_records: 0,
            declared_records: 2
        }
    );
    assert!(unknown.sensors().is_empty());
    assert!(!unknown.supports_sensor_edits());
    assert_eq!(unknown.to_bytes(), bytes);
}

#[test]
fn truncated_wait_duration_and_adc3_cannot_certify_telemetry() {
    for (fixture, path, offset_in_field, expected_context) in [
        ("special-audio-wait-value", WAIT_DURATION, 0, "functions[0]"),
        (
            "sport-adc3-tail",
            "telemetry.sensors[0].parameters",
            1,
            "telemetry.sensors[0]",
        ),
    ] {
        let model = open(fixture);
        let cut = field(&model, path).range.start + offset_in_field;
        let mut bytes = model.to_bytes();
        let runtime = bytes.split_off(bytes.len() - 4);
        bytes.truncate(cut);
        bytes.extend(runtime);
        let error = Model::parse(&checked_envelope(bytes))
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("truncated field") && error.contains(expected_context),
            "{error}"
        );
    }
}

#[test]
fn verified_sport_record_boundaries_hold_in_both_native_orders() {
    let forward = [
        (0x0400, 0, "Temp1", 6),
        (0x0f10, 0, "Bat1 voltage", 10),
        (0x0f10, 1, "Bat2 voltage", 10),
        (0x0f10, 2, "Current", 2),
        (0x0410, 0, "Temp2", 6),
        (0x0910, 0, "ADC4", 2),
        (0x0500, 0, "RPM", 7),
        (0xf104, 0, "RxBatt", 10),
        (0x0f30, 0, "Altitude", 3),
        (0x0f30, 1, "VSpeed", 2),
        (0x0800, 255, "GPS", 2),
        (0x0830, 0, "GPS speed", 2),
        (0x0820, 0, "GPS alt", 3),
        (0x0850, 255, "GPS clock", 2),
        (0x1030, 0, "S.P voltage", 10),
        (0x1030, 1, "S.P current", 2),
        (0x1030, 2, "S.P temp", 2),
        (0x0a00, 0, "Air speed", 2),
        (0x0900, 0, "ADC3", 2),
        (0x6803, 1, "SRV1 volt", 10),
    ];
    let mut reverse = forward;
    reverse.reverse();
    for (name, expected) in [
        ("sport-suffix-matrix", forward),
        ("sport-suffix-matrix-reverse", reverse),
    ] {
        let model = open(name);
        assert_eq!(
            model.telemetry_coverage(),
            TelemetryCoverage::Complete { records: 20 }
        );
        let mut next = field(&model, "telemetry.sensors.count").range.end;
        for (slot, (sensor, (app, sub, name, width))) in
            model.sensors().iter().zip(expected).enumerate()
        {
            assert_eq!((sensor.slot, sensor.range.start), (slot, next));
            assert_eq!(
                (sensor.application_id, sensor.sub_id, sensor.name.as_str()),
                (app, sub, name)
            );
            let reset = field(&model, &format!("telemetry.sensors[{slot}].reset_source"));
            let suffix = field(&model, &format!("telemetry.sensors[{slot}].parameters"));
            let application = field(&model, &format!("telemetry.sensors[{slot}].application_id"));
            assert_eq!(suffix.range.start, reset.range.end);
            assert_eq!(suffix.range.len(), width);
            assert_eq!(
                model.raw(suffix.range.end - 2..suffix.range.end),
                Some(&[0x10, 0x27][..])
            );
            assert_eq!(application.editable, app == 0x6803);
            assert_eq!(suffix.range.end, sensor.range.end);
            next = sensor.range.end;
        }
        assert_eq!(next, field(&model, "telemetry.competition").range.start);
    }
}

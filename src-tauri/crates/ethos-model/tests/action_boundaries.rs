use ethos_model::{crc16, Model, TelemetryCoverage, Value};
use serde_json::json;
use std::{fs, path::Path};

fn open(board: &str, case: &str) -> Model {
    let bytes = fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/decoder/actions")
            .join(format!("{board}-{case}.bin")),
    )
    .unwrap();
    let model = Model::parse(&bytes).unwrap();
    assert!(
        model.warnings().is_empty(),
        "{case}: {:?}",
        model.warnings()
    );
    assert_eq!(model.to_bytes(), bytes);
    if board == "aw" {
        assert_eq!(model.serialize(&[]).unwrap(), bytes);
    } else {
        assert!(model.serialize(&[]).is_err());
        assert!(model.fields().iter().all(|field| !field.editable));
    }
    assert_eq!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { records: 1 }
    );
    assert_eq!(model.sensors()[0].application_id, 0x0900);
    assert_eq!(model.sensors()[0].name, "Witness");
    assert_eq!(model.field("timers[1].name").unwrap().value, "After");
    assert_eq!(model.field("timers[1].start_value").unwrap().value, "321");
    assert_eq!(model.supports_sensor_edits(), board == "aw");
    model
}

#[test]
fn play_value_has_no_filename_and_ends_at_the_next_action_or_custom_stop() {
    for board in ["aw", "rs"] {
        for (case, expected) in [
            ("control", json!([])),
            (
                "countdown",
                json!([{"type":"countdown_value","start":513,"step":273,"haptic":true}]),
            ),
            (
                "single",
                json!([{"type":"play_value","start":513,"step":273,"haptic":true}]),
            ),
            (
                "mixed",
                json!([
                    {"type":"play_file","filename":"sample","start":70,"step":7,"haptic":true},
                    {"type":"play_value","start":600,"step":60,"haptic":false},
                    {"type":"countdown_beep","start":11,"step":3,"haptic":true}
                ]),
            ),
        ] {
            let model = open(board, case);
            let actions = model.field("timers[0].audio_actions").unwrap();
            assert!(!actions.editable);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&actions.value).unwrap(),
                expected
            );
            assert_eq!(
                actions.range.end,
                model.field("timers[0].custom_stop").unwrap().range.start
            );
            assert_eq!(
                model
                    .dependencies()
                    .notes
                    .iter()
                    .any(|n| n.contains(&actions.path)),
                case == "mixed"
            );
        }
    }
}

#[test]
fn wait_condition_uses_the_packed_source_and_preserves_the_next_play_file() {
    for board in ["aw", "rs"] {
        for (case, expected, width) in [
            ("unset", Value::Absent, 1),
            (
                "fs1",
                Value::Source {
                    category: 12,
                    options: 0,
                    member: 0,
                },
                4,
            ),
        ] {
            let model = open(board, case);
            let condition = model.field("functions[0].elements[0].condition").unwrap();
            assert!(!condition.editable);
            assert_eq!(condition.typed, expected);
            assert_eq!(condition.range.len(), width);
            let timing = model.field("functions[0].timing").unwrap();
            assert_eq!(
                model.raw(condition.range.end..timing.range.start),
                Some(&[0, 0, 1][..])
            );
        }
    }
}

#[test]
fn long_sequences_count_elements_separately_from_functions() {
    for board in ["aw", "rs"] {
        for count in [64, 65, 74] {
            let model = open(board, &format!("sequence-{count}"));
            assert_eq!(model.field("functions.count").unwrap().value, "2");
            for i in 0..count {
                let root = format!("functions[0].elements[{i}]");
                if i <= 63 && i % 7 == 0 {
                    assert_eq!(
                        model.field(&format!("{root}.key")).unwrap().value,
                        "Wait condition"
                    );
                    assert_eq!(
                        model.field(&format!("{root}.condition")).unwrap().typed,
                        Value::Source {
                            category: 10,
                            options: 0,
                            member: 5
                        }
                    );
                } else {
                    assert_eq!(
                        model.field(&format!("{root}.audio")).unwrap().value,
                        format!("cue{i:02}")
                    );
                }
            }
            let timing = model.field("functions[0].timing").unwrap();
            let next = model.field("functions[1].key").unwrap();
            assert!(timing.is_opaque());
            assert_eq!(timing.range.len(), 8);
            assert_eq!(timing.range.end, next.range.start);
            assert_eq!(next.value, "Screenshot");
        }
    }
}

fn envelope(mut bytes: Vec<u8>) -> Vec<u8> {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&checksum.to_le_bytes());
    bytes
}

#[test]
fn unsupported_actions_counts_and_sources_leave_the_tail_unread() {
    for board in ["aw", "rs"] {
        let timer = open(board, "single").to_bytes();
        let sequence = open(board, "sequence-74").to_bytes();
        for (seed, offset, byte, reason) in [
            (&timer, 311, 11, "collection count 11 exceeds 10"),
            (&timer, 313, 4, "timer audio action"),
            (&timer, 318, 2, "timer audio haptic flag"),
            (&sequence, 301, 75, "collection count 75 exceeds 74"),
            (&sequence, 304, 0xff, "source encoding FF"),
            (&sequence, 303, 255, "function element 255"),
        ] {
            let mut bytes = seed.clone();
            bytes[offset] = byte;
            let bytes = envelope(bytes);
            let model = Model::parse(&bytes).unwrap();
            assert!(
                model.warnings()[0].contains(reason),
                "{:?}",
                model.warnings()
            );
            assert_eq!(model.telemetry_coverage(), TelemetryCoverage::Unread);
            assert!(model.field("functions[1].key").is_none());
            assert!(!model.supports_sensor_edits());
            assert_eq!(model.to_bytes(), bytes);
        }
    }
}

#[test]
fn truncated_action_condition_last_file_and_timing_fail_in_place() {
    for board in ["aw", "rs"] {
        let timer = open(board, "single");
        let sequence = open(board, "sequence-74");
        for (model, path, context) in [
            (&timer, "timers[0].audio_actions", "timers[0]"),
            (
                &sequence,
                "functions[0].elements[0].condition",
                "functions[0]",
            ),
            (&sequence, "functions[0].elements[73].audio", "functions[0]"),
            (&sequence, "functions[0].timing", "functions[0]"),
        ] {
            let bytes = model.to_bytes();
            for cut in model.field(path).unwrap().range.clone() {
                let truncated = envelope([&bytes[..cut], &bytes[bytes.len() - 4..]].concat());
                let err = Model::parse(&truncated).unwrap_err().to_string();
                assert!(
                    err.contains("truncated field") && err.contains(context),
                    "{err}"
                );
            }
        }
    }
}

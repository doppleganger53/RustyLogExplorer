use ethos_model::{crc16, Edit, Field, Model, ReferenceStatus, Value};
use std::{fs, path::Path};

fn open(name: &str) -> Model {
    let bytes = fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/complex")
            .join(format!("{name}.bin")),
    )
    .unwrap();
    let model = Model::parse(&bytes).unwrap_or_else(|error| panic!("{name}: {error}"));
    assert!(
        model.warnings().is_empty(),
        "{name}: {:?}",
        model.warnings()
    );
    assert_eq!(model.to_bytes(), bytes, "{name}");
    assert_eq!(model.serialize(&[]).unwrap(), bytes, "{name}");
    model
}

fn field<'a>(model: &'a Model, path: &str) -> &'a Field {
    model
        .field(path)
        .unwrap_or_else(|| panic!("missing {path}"))
}

fn checked_envelope(mut bytes: Vec<u8>) -> Vec<u8> {
    let payload_len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&payload_len.to_le_bytes());
    let checksum = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&checksum.to_le_bytes());
    bytes
}

#[test]
fn stock_minimum_and_maximum_outputs_share_the_weight_count() {
    for (name, key, label, count, weight) in [
        ("mix-camber", 21, "Camber", 3, 10),
        ("mix-camber-min", 21, "Camber", 1, 10),
        ("mix-camber-max", 21, "Camber", 12, 10),
        ("mix-rud-to-ail", 26, "Rud => Ail", 2, 50),
        ("mix-rud-to-ail-min", 26, "Rud => Ail", 1, 50),
        ("mix-rud-to-ail-max", 26, "Rud => Ail", 4, 50),
    ] {
        let model = open(name);
        assert_eq!(
            field(&model, "mixes[0].key").typed,
            Value::Enum {
                raw: key,
                label: Some(label.into()),
            }
        );
        assert_eq!(field(&model, "mixes[0].name").value, label);
        assert_eq!(
            field(&model, "mixes[0].active_condition").value,
            "Always on"
        );
        assert_eq!(field(&model, "mixes[0].curve.default").typed, Value::Absent);
        assert_eq!(
            field(&model, "mixes[0].curve.rates.count").typed,
            Value::Integer(0)
        );
        assert_eq!(
            field(&model, "mixes[0].channels.count").typed,
            Value::Integer(count)
        );
        assert_eq!(
            model.field("mixes[0].input").map(|field| &field.typed),
            (key == 21).then_some(&Value::Absent)
        );
        for i in 0..count {
            assert_eq!(
                field(&model, &format!("mixes[0].channels[{i}].index")).typed,
                Value::Integer(0)
            );
            assert_eq!(
                field(&model, &format!("mixes[0].weights[{i}]")).typed,
                Value::Integer(weight)
            );
        }
        assert!(model.field(&format!("mixes[0].weights[{count}]")).is_none());
        assert_eq!(
            field(&model, &format!("mixes[0].weights[{}]", count - 1))
                .range
                .end,
            field(&model, "curves.count").range.start
        );
    }
}

#[test]
fn saved_settings_resolve_curve_and_destination_fields_at_exact_boundaries() {
    let model = open("mix-camber-rud-to-ail-settings");
    assert_eq!(field(&model, "mixes.count").typed, Value::Integer(2));
    assert_eq!(
        field(&model, "mixes[0].weights[2]").range.end,
        field(&model, "mixes[1].key").range.start
    );
    assert_eq!(
        field(&model, "mixes[1].weights[1]").range.end,
        field(&model, "curves.count").range.start
    );

    let input = field(&model, "mixes[0].input");
    assert_eq!(
        input.typed,
        Value::Source {
            category: 8,
            options: 0,
            member: 0
        }
    );
    assert_eq!(model.raw(input.range.clone()), Some(&[0x08, 0, 0, 0][..]));
    let weight = field(&model, "mixes[0].weights[0]");
    assert_eq!(weight.typed, Value::Integer(-200));
    assert_eq!(
        model.raw(weight.range.clone()),
        Some(&[0x82, 0x38, 0xff][..])
    );
    assert_eq!(field(&model, "mixes[1].name").value, "Rud => AilQ");
    assert_eq!(
        field(&model, "mixes[1].active_condition").typed,
        Value::Source {
            category: 12,
            options: 0,
            member: 0
        }
    );
    assert!(model.field("mixes[1].input").is_none());
    assert_eq!(field(&model, "curves[0].name").value, "Bench curve");

    let links = model.dependencies().links;
    let mix_links: Vec<_> = links
        .iter()
        .filter(|link| link.owner.starts_with("mixes["))
        .collect();
    assert_eq!(mix_links.len(), 3);
    for (from, to) in [
        ("mixes[0].channels[0].index", "channels[3]"),
        ("mixes[1].channels[0].index", "channels[2]"),
        ("mixes[0].curve.default", "curves[0]"),
    ] {
        assert!(
            mix_links.iter().any(|link| {
                link.field == from && link.target == to && link.status == ReferenceStatus::Resolved
            }),
            "{from} → {to}"
        );
    }
    for slot in 0..2 {
        let mask = field(&model, &format!("mixes[{slot}].flight_mode_mask"));
        assert_eq!(mask.typed, Value::Integer(u32::MAX.into()));
        assert_eq!(model.raw(mask.range.clone()), Some(&[0xff; 4][..]));
    }
    assert!(model
        .fields()
        .iter()
        .filter(|f| f.section == "Mixes")
        .all(|f| !f.editable));
}

#[test]
fn conditional_curve_and_wide_positive_weight_keep_their_packed_framing() {
    let rates = open("mix-rud-to-ail-curve-rates");
    assert_eq!(
        field(&rates, "mixes[0].curve.rates.count").typed,
        Value::Integer(1)
    );
    let curve = field(&rates, "mixes[0].curve.rates[0].curve");
    let condition = field(&rates, "mixes[0].curve.rates[0].condition");
    assert_eq!(rates.raw(curve.range.clone()), Some(&[2][..]));
    assert_eq!(rates.raw(condition.range.clone()), Some(&[12, 0, 0, 0][..]));
    assert_eq!(
        condition.range.end,
        field(&rates, "mixes[0].channels.count").range.start
    );
    assert!(rates.dependencies().links.iter().any(|link| {
        link.field == curve.path
            && link.target == "curves[0]"
            && link.status == ReferenceStatus::Resolved
    }));

    let wide = open("mix-rud-to-ail-max-weight");
    let weight = field(&wide, "mixes[0].weights[0]");
    assert_eq!(weight.typed, Value::Integer(200));
    assert_eq!(
        wide.raw(weight.range.clone()),
        Some(&[0x82, 0xc8, 0x00][..])
    );
    assert_eq!(
        field(&wide, "mixes[0].weights[1]").typed,
        Value::Integer(50)
    );
}

#[test]
fn telemetry_remains_aligned_and_sensor_edits_preserve_mix_bytes() {
    let model = open("mix-camber-rud-to-ail-telemetry");
    let sensors: Vec<_> = model
        .sensors()
        .iter()
        .map(|sensor| (sensor.name.as_str(), sensor.application_id, sensor.sub_id))
        .collect();
    assert_eq!(
        sensors,
        [
            ("Throttle amps", 0x6803, 0),
            ("Throttle volts", 0x6803, 1),
            ("Throttle temp", 0x6803, 2),
            ("Throttle pos", 0x6803, 4),
        ]
    );
    let bytes = model
        .serialize(&[Edit {
            slot: 0,
            physical_id: Some(2),
            application_id: None,
        }])
        .unwrap();
    let reopened = Model::parse(&bytes).unwrap();
    assert!(reopened.warnings().is_empty());
    assert_eq!(reopened.sensors()[0].physical_id, 2);
    assert_eq!(model.sensors()[0].physical_id, 3);
    let mix_bytes =
        field(&model, "mixes.count").range.start..field(&model, "curves.count").range.start;
    assert_eq!(reopened.raw(mix_bytes.clone()), model.raw(mix_bytes));
}

#[test]
fn truncation_and_unknown_encodings_never_fall_through_to_telemetry() {
    let model = open("mix-camber-rud-to-ail-settings");
    let bytes = model.to_bytes();
    let runtime = &bytes[bytes.len() - 4..];
    let start = field(&model, "mixes[0].key").range.start;
    let end = field(&model, "curves.count").range.start;
    for cut in start..end {
        let mut truncated = bytes[..cut].to_vec();
        truncated.extend_from_slice(runtime);
        let error = Model::parse(&checked_envelope(truncated)).unwrap_err();
        assert!(
            error.to_string().contains("truncated field"),
            "cut {cut}: {error}"
        );
    }

    let model = open("mix-camber-rud-to-ail-telemetry");
    for (path, replacement, expected_warning) in [
        ("mixes[1].key", &[99][..], "mix key 99"),
        ("mixes[1].curve.default", &[255][..], "curve selector 255"),
        (
            "mixes[0].curve.rates.count",
            &[121, 0][..],
            "collection count 121 exceeds 120",
        ),
        ("mixes[0].input", &[255][..], "source encoding FF"),
        ("mixes[1].weights[0]", &[255][..], "source encoding FF"),
    ] {
        let mut bytes = model.to_bytes();
        let start = field(&model, path).range.start;
        bytes[start..start + replacement.len()].copy_from_slice(replacement);
        let bytes = checked_envelope(bytes);
        let partial = Model::parse(&bytes).unwrap();
        assert!(
            partial
                .warnings()
                .iter()
                .any(|warning| warning.contains(expected_warning)),
            "{path}: {:?}",
            partial.warnings()
        );
        assert!(partial.field("curves.count").is_none(), "{path}");
        assert!(partial.sensors().is_empty(), "{path}");
        assert!(!partial.supports_sensor_edits(), "{path}");
        assert!(
            partial
                .serialize(&[Edit {
                    slot: 0,
                    physical_id: Some(2),
                    application_id: None
                }])
                .is_err(),
            "{path}"
        );
        assert_eq!(partial.to_bytes(), bytes, "{path}");
        assert_eq!(partial.serialize(&[]).unwrap(), bytes, "{path}");
    }
}

use ethos_model::{
    crc16, Model, ReferenceStatus, SignalDirection, SignalStatus, TelemetryCoverage,
};

const THROTTLE: &[u8] = include_bytes!("../../../../fixtures/models/throttle-before.bin");
const MIX: &[u8] = include_bytes!("../../../../fixtures/models/free-mix.bin");

fn partial(slot: u8) -> Model {
    let mix = Model::parse(MIX).unwrap();
    let sensors = Model::parse(THROTTLE).unwrap();
    let start = sensors
        .field("telemetry.sensors.count")
        .unwrap()
        .range
        .start;
    let end = sensors.field("telemetry.competition").unwrap().range.start;
    let mut records = sensors.raw(start..end).unwrap().to_vec();
    let stop = sensors
        .field("telemetry.sensors[2].application_id")
        .unwrap()
        .range
        .start;
    records[stop - start..stop - start + 2].copy_from_slice(&0xfeeeu16.to_le_bytes());
    let reset = sensors
        .field("telemetry.sensors[1].reset_source")
        .unwrap()
        .range
        .clone();
    records.splice(reset.start - start..reset.end - start, [22, 0, 0, 0]);
    let mut bytes = mix.to_bytes();
    bytes.splice(
        mix.field("telemetry.sensors.count").unwrap().range.clone(),
        records,
    );
    bytes.splice(
        mix.field("mixes[0].input").unwrap().range.clone(),
        [22, 0, slot, 0],
    );
    let size = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&size.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    Model::parse(&bytes).unwrap()
}

#[test]
fn completed_slots_feed_signal_paths_only() {
    let model = partial(1);
    assert_eq!(
        model.telemetry_coverage(),
        TelemetryCoverage::Partial {
            decoded_records: 2,
            declared_records: 4
        }
    );
    let graph = model.signal_graph();
    assert_eq!(
        graph.coverage.stop.as_ref().unwrap().path,
        "telemetry.sensors[2]"
    );
    let sensor = graph
        .nodes
        .iter()
        .find(|n| n.id == "telemetry.sensors[1]")
        .unwrap();
    assert_eq!(sensor.label, "Throttle volts");
    assert!(sensor.setting.is_some());
    for field in ["mixes[0].input", "telemetry.sensors[1].reset_source"] {
        let link = graph.links.iter().find(|l| l.field == field).unwrap();
        assert_eq!(link.status, SignalStatus::Resolved);
    }
    let deps = model.dependencies();
    assert_eq!(
        deps.links
            .iter()
            .find(|l| l.field == "mixes[0].input")
            .unwrap()
            .status,
        ReferenceStatus::Unknown
    );
    assert!(!deps
        .links
        .iter()
        .any(|l| l.field.starts_with("telemetry.sensors[")));
    assert!(model.sensors().is_empty() && model.telemetry_paths().is_empty());
    assert!(!model.supports_sensor_edits());
    assert!(model.copy_sensor(0).is_err());
    assert!(model.signal_sensor_fields().iter().all(|f| !f.editable
        && model.field(&f.path).is_none()
        && model.raw(f.range.clone()).is_some()));
    let trace = graph.trace("mixes[0]", SignalDirection::Backward).unwrap();
    assert!(trace.nodes.contains("telemetry.sensors[0]"));
    let forward = graph
        .trace("telemetry.sensors[0]", SignalDirection::Forward)
        .unwrap();
    assert!(forward.nodes.contains("mixes[0]"));
}

#[test]
fn stop_and_later_slots_have_no_verified_identity() {
    for slot in [2, 3] {
        let model = partial(slot);
        let graph = model.signal_graph();
        let link = graph
            .links
            .iter()
            .find(|l| l.field == "mixes[0].input")
            .unwrap();
        assert_eq!(link.status, SignalStatus::Unresolved);
        assert_eq!(link.from, format!("telemetry.sensors[{slot}]"));
        let node = graph.nodes.iter().find(|n| n.id == link.from).unwrap();
        assert_eq!(node.label, node.id);
        assert!(node.setting.is_none());
        assert!(!model
            .signal_sensor_fields()
            .iter()
            .any(|f| f.path.starts_with(&node.id)));
    }
    let complete = Model::parse(THROTTLE).unwrap();
    assert!(complete.signal_sensor_fields().is_empty());
    assert!(complete.supports_sensor_edits());
    assert!(complete.copy_sensor(0).is_ok());
}

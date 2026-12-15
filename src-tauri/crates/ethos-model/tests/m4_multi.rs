use ethos_model::{Model, SignalDirection, SignalRole, Value};
use std::path::Path;

#[test]
fn native_wizard_inputs_and_trim_selectors_preserve_each_use() {
    for (board, id) in [("x20s", "0581"), ("x20rs", "1581"), ("x20proaw", "1381")] {
        for (kind, first_key, yaw) in [("multi", 12, 2), ("heli", 8, 3)] {
            for (suffix, flag) in [("", 0), ("-flag1", 1)] {
                let file = format!("{board}-{kind}{suffix}.bin");
                let bytes = std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("../../../fixtures/models/m4/multi")
                        .join(&file),
                )
                .unwrap();
                let model = Model::parse(&bytes).unwrap();
                assert_eq!(model.to_bytes(), bytes);
                let graph = model.signal_graph();
                for (i, member, channel, key) in [
                    (0, 3, 0, first_key),
                    (1, 1, 1, first_key + 1),
                    (yaw, 0, 3, first_key + 2),
                ] {
                    let mix = format!("mixes[{i}]");
                    let path = format!("{mix}.key");
                    let stick = format!("control:{id}:analog:{member}");
                    let output = format!("channels[{channel}]");
                    let field = model.field(&path).unwrap();
                    assert!(matches!(field.typed, Value::Enum {raw,..} if raw == key));
                    assert!(
                        graph.links.iter().any(|l| l.field == path
                            && l.from == stick
                            && l.to == mix
                            && l.value == field.typed
                            && l.role == SignalRole::Value),
                        "{file} {path}"
                    );
                    assert!(graph.links.iter().any(|l| l.from == mix && l.to == output));
                    assert!(graph
                        .trace(&stick, SignalDirection::Forward)
                        .unwrap()
                        .nodes
                        .contains(output.as_str()));
                    assert!(graph
                        .trace(&output, SignalDirection::Backward)
                        .unwrap()
                        .nodes
                        .contains(stick.as_str()));
                    let trim = model.field(&format!("{mix}.trim")).unwrap();
                    if matches!(key, 8 | 9) {
                        assert_eq!(trim.typed, Value::Integer(flag));
                        assert!(graph
                            .links
                            .iter()
                            .any(|l| l.from == format!("trims[{member}]")
                                && l.field == trim.path
                                && l.to == mix
                                && l.role == SignalRole::Modifier));
                        continue;
                    }
                    assert!(matches!(trim.typed, Value::Enum {raw,..} if raw == flag));
                    assert_eq!(
                        graph
                            .links
                            .iter()
                            .any(|l| l.from == format!("trims[{member}]")
                                && l.field == trim.path
                                && l.to == mix
                                && l.role == SignalRole::Modifier),
                        flag == 0,
                        "{file} {mix}"
                    );
                }
            }
        }
    }
}

use ethos_model::{Edit, GraphFormat, Model};
use serde_json::{json, Value};
use std::{env, fs, path::Path};

fn change(slot: usize) -> Edit {
    Edit {
        slot,
        physical_id: None,
        application_id: Some(0x6802),
    }
}

fn denied_edits(model: &Model) -> Value {
    let edits = [change(0)];
    let target = Path::new("denied.bin");
    assert!(!target.exists());
    let preview = model.preview(&edits).unwrap_err().to_string();
    let save = model.save_copy(target, &edits).unwrap_err().to_string();
    assert!(!target.exists());
    json!({ "preview": preview, "save": save })
}

fn inspect(name: &str, bytes: &[u8]) -> Value {
    let model = match Model::parse(bytes) {
        Ok(model) => model,
        Err(error) => return json!({ "case": name, "error": format!("{error:?}") }),
    };
    assert_eq!(model.to_bytes(), bytes);
    let fields = model.fields();
    let mut graph = Vec::new();
    model
        .dependencies()
        .write_graph(None, GraphFormat::Json, &mut graph)
        .unwrap();
    let graph: Value = serde_json::from_slice(&graph).unwrap();
    let denial = match name {
        "partial-sensor.bin" => {
            assert!(!model.warnings().is_empty());
            assert!(model.sensors().is_empty());
            denied_edits(&model)
        }
        "read-only-x20rs.bin" => {
            assert!(!model.supports_edits());
            assert!(!model.sensors().is_empty());
            assert!(fields.iter().all(|field| !field.editable));
            let mut denial = denied_edits(&model);
            let target = Path::new("denied.bin");
            denial["save_decoded"] =
                json!(model.save_decoded_copy(target).unwrap_err().to_string());
            assert!(!target.exists());
            assert!(denial
                .as_object()
                .unwrap()
                .values()
                .all(|value| value.as_str().unwrap().contains("read-only")));
            denial
        }
        _ => Value::Null,
    };
    json!({
        "case": name,
        "fields": fields,
        "sensors": model.sensors(),
        "graph": graph,
        "warnings": model.warnings(),
        "supports_edits": model.supports_edits(),
        "denial": denial,
    })
}

fn check_copy(inputs: &Path) -> Value {
    let before = Model::open(&inputs.join("throttle-before.bin")).unwrap();
    let expected = fs::read(inputs.join("throttle-after.bin")).unwrap();
    let edits: Vec<_> = (0..4).map(change).collect();
    let (staged, preview, warnings) = before.prepare_for_review(&edits).unwrap();
    let target = Path::new("verified-copy.bin");
    assert!(!target.exists());
    assert_eq!(preview.len(), edits.len());
    assert!(warnings.is_empty());
    staged.save_decoded_copy(target).unwrap();
    assert_eq!(Model::open(target).unwrap().to_bytes(), expected);
    let overwrite = before.save_decoded_copy(target).unwrap_err();
    assert_eq!(fs::read(target).unwrap(), expected);
    json!({ "case": "verified-copy", "preview": preview, "overwrite": overwrite.to_string() })
}

fn main() {
    let inputs = env::args_os().nth(1).expect("fixture directory");
    let inputs = Path::new(&inputs);
    let mut paths: Vec<_> = fs::read_dir(inputs)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "bin"))
        .collect();
    paths.sort();
    for path in paths {
        let bytes = fs::read(&path).unwrap();
        println!(
            "{}",
            inspect(path.file_name().unwrap().to_str().unwrap(), &bytes)
        );
    }
    println!("{}", check_copy(inputs));
}

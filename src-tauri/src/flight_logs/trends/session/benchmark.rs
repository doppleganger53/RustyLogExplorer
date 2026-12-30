//! Windows backend benchmark driven by tools/qa/benchmarks/trends.ps1.
use super::*;
use crate::flight_detection::sha256;
use std::fmt::Write;
use std::fs;
use std::time::Instant;

fn recording(index: usize, rows: usize) -> (String, String) {
    let date =
        chrono::NaiveDate::from_ymd_opt(2020, 1, 1).unwrap() + chrono::Days::new(index as u64);
    let mut csv =
        "Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);GPS speed(mph);Load(A);RxBatt(V)\n"
            .to_owned();
    for row in 0..rows {
        let flying = (30..rows - 60).contains(&row);
        let axis = if flying {
            (row % 20) as i32 * 50 - 500
        } else {
            0
        };
        let (throttle, speed) = if flying { (200, 35) } else { (-1024, 0) };
        writeln!(
            csv,
            "{date}T{:02}:{:02}:{:02};{axis};{axis};{axis};{throttle};{};{speed};10;5",
            row / 3600,
            row / 60 % 60,
            row % 60,
            80 + (index + row) % 20,
        )
        .unwrap();
    }
    (format!("Swift-{date}.csv"), csv)
}

#[test]
#[ignore = "run tools/qa/benchmarks/trends.ps1 with a release test binary"]
fn trend_refresh_benchmark() {
    assert!(
        !std::hint::black_box(cfg!(debug_assertions)),
        "requires --release"
    );
    let setting = |key| std::env::var(key).unwrap();
    let base = PathBuf::from(setting("RLE_TREND_DIR"));
    let files: usize = setting("RLE_TREND_FILES").parse().unwrap();
    let rows: usize = setting("RLE_TREND_ROWS").parse().unwrap();
    let workers: usize = setting("RLE_TREND_WORKERS").parse().unwrap();
    let workload = setting("RLE_TREND_CASE");
    assert!(files >= 2 && (240..=86400).contains(&rows));
    let root = base.join("library");
    let books = base.join("books");
    let seed = base.join("seed.sqlite3");
    let partial = base.join("partial.sqlite3");
    let refresh = |database: &Path, scan| {
        let session = TrendSession::default();
        let (root, books) = (root.clone(), books.clone());
        feed::with_workers(workers, || {
            let start = Instant::now();
            let result = session
                .refresh(root, books, database, 0, scan, |_, _| {})
                .unwrap();
            (result, start.elapsed().as_secs_f64() * 1000.0)
        })
    };
    if workload == "setup" {
        fs::create_dir(&root).unwrap();
        for index in 0..files {
            // Preserve the inventory just before adding the last recording.
            if index == files - 1 {
                refresh(&partial, feed::Scan::Full);
                fs::copy(&partial, &seed).unwrap();
            }
            let (name, csv) = recording(index, rows);
            fs::write(root.join(name), csv).unwrap();
        }
        assert_eq!(
            refresh(&seed, feed::Scan::Full).0.fleet.flights.len(),
            files
        );
        return;
    }

    let trial = tempfile::tempdir_in(&base).unwrap();
    let db = trial.path().join("state.sqlite3");
    let (scan, reads, analyzed) = match workload.as_str() {
        "full" => (feed::Scan::Full, files, 0),
        "rebuild" => (feed::Scan::Full, files, files),
        "unchanged" => (feed::Scan::Incremental, 0, 0),
        "add" => (feed::Scan::Incremental, 1, 1),
        _ => panic!("unexpected case"),
    };
    fs::copy(if workload == "add" { partial } else { seed }, &db).unwrap();
    if workload == "rebuild" {
        let cleared = Connection::open(&db)
            .unwrap()
            .execute("DELETE FROM trend_measurements_v2", [])
            .unwrap();
        assert_eq!(cleared, files);
    }
    let (snapshot, ms) = refresh(&db, scan);
    // Keep this process alive until the runner samples PeakWorkingSet64.
    println!("TREND_PEAK");
    std::io::Write::flush(&mut std::io::stdout()).unwrap();
    std::io::stdin().read_line(&mut String::new()).unwrap();

    let fleet = &snapshot.fleet;
    assert!(fleet.errors.is_empty(), "{:?}", fleet.errors);
    assert_eq!((fleet.files, fleet.flights.len()), (files, files));
    assert_eq!((fleet.read_count, fleet.analyzed), (reads, analyzed));
    assert!(!snapshot.health.sensors.is_empty());
    let mut public = serde_json::to_value(&snapshot).unwrap();
    public.as_object_mut().unwrap().remove("checkedAt").unwrap();
    let digest = sha256(&serde_json::to_vec(&public).unwrap());
    println!(
        "TREND_RESULT {}",
        serde_json::json!({
            "milliseconds": ms, "reads": reads, "analyzed": analyzed,
            "series": snapshot.health.sensors.len(), "snapshot": digest,
        })
    );
}

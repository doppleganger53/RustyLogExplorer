use std::path::Path;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize, PartialEq)]
pub(crate) struct DisplayUnits {
    distance: String,
    altitude: String,
    speed: String,
    pressure: String,
    temperature: String,
}

impl DisplayUnits {
    // Keep the IPC boundary aligned with the selectors in src/display-units.ts.
    fn validate(&self) -> Result<(), String> {
        if !matches!(
            self.distance.as_str(),
            "auto-ft" | "auto-m" | "yd" | "mi" | "km" | "recorded"
        ) || !matches!(self.altitude.as_str(), "ft" | "m" | "recorded")
            || !matches!(
                self.speed.as_str(),
                "mph" | "km/h" | "knots" | "m/s" | "recorded"
            )
            || !matches!(
                self.pressure.as_str(),
                "PSI" | "bar" | "kPa" | "hPa" | "inHg" | "recorded"
            )
            || !matches!(self.temperature.as_str(), "°F" | "°C" | "recorded")
        {
            return Err("Unrecognized unit preference.".into());
        }
        Ok(())
    }
}

fn preferences(path: &Path, save: Option<DisplayUnits>) -> Result<Option<DisplayUnits>, String> {
    if let Some(units) = &save {
        units.validate()?;
    }
    let connection = Connection::open(path).map_err(|e| e.to_string())?;
    connection
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS display_units(
                id INTEGER PRIMARY KEY CHECK(id=1),
                distance TEXT NOT NULL, altitude TEXT NOT NULL, speed TEXT NOT NULL,
                pressure TEXT NOT NULL, temperature TEXT NOT NULL
            );",
        )
        .map_err(|e| e.to_string())?;
    if let Some(units) = save {
        connection
            .execute(
                "INSERT OR REPLACE INTO display_units(id,distance,altitude,speed,pressure,temperature)
                 VALUES(1,?1,?2,?3,?4,?5)",
                rusqlite::params![
                    units.distance,
                    units.altitude,
                    units.speed,
                    units.pressure,
                    units.temperature,
                ],
            )
            .map_err(|e| e.to_string())?;
        return Ok(Some(units));
    }
    connection
        .query_row(
            "SELECT distance,altitude,speed,pressure,temperature FROM display_units WHERE id=1",
            [],
            |row| {
                Ok(DisplayUnits {
                    distance: row.get(0)?,
                    altitude: row.get(1)?,
                    speed: row.get(2)?,
                    pressure: row.get(3)?,
                    temperature: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
}

async fn access(
    app: tauri::AppHandle,
    save: Option<DisplayUnits>,
) -> Result<Option<DisplayUnits>, String> {
    let database = crate::library::state::data_dir(&app)?.join("rusty-state.sqlite3");
    tauri::async_runtime::spawn_blocking(move || preferences(&database, save))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn load_display_units(
    app: tauri::AppHandle,
) -> Result<Option<DisplayUnits>, String> {
    access(app, None).await
}

#[tauri::command]
pub(crate) async fn save_display_units(
    app: tauri::AppHandle,
    units: DisplayUnits,
) -> Result<(), String> {
    access(app, Some(units)).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_units_cannot_replace_saved_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rusty-state.sqlite3");
        let defaults = serde_json::json!({
            "distance": "auto-ft", "altitude": "ft", "speed": "mph",
            "pressure": "PSI", "temperature": "°F"
        });
        let saved = preferences(
            &path,
            Some(serde_json::from_value(defaults.clone()).unwrap()),
        )
        .unwrap();
        for key in ["distance", "altitude", "speed", "pressure", "temperature"] {
            let mut invalid = defaults.clone();
            invalid[key] = "invalid".into();
            let units = serde_json::from_value(invalid).unwrap();
            assert_eq!(
                preferences(&path, Some(units)).unwrap_err(),
                "Unrecognized unit preference."
            );
            assert_eq!(preferences(&path, None).unwrap(), saved);
        }
    }

    #[test]
    fn preferences_are_app_wide_and_survive_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rusty-state.sqlite3");
        assert_eq!(preferences(&path, None).unwrap(), None);
        for altitude in ["m", "recorded", "ft"] {
            let next = DisplayUnits {
                distance: "auto-m".into(),
                altitude: altitude.into(),
                speed: "knots".into(),
                pressure: "hPa".into(),
                temperature: "°C".into(),
            };
            let saved = preferences(&path, Some(next)).unwrap();
            assert_eq!(preferences(&path, None).unwrap(), saved);
        }
    }
}

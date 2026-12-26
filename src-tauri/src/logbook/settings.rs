use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::flight_detection::MetricPolicy;

use super::{
    as_text, atomic_write, case_fold, digest, file_error, markdown::normalized,
    read_bytes_detailed, validate_aircraft, ReadError,
};

const FILENAME: &str = ".flight-log-settings.json";
const POLICY_KEYS: [(&str, &str); 5] = [
    ("max_sensors", "maxSensors"),
    ("exclude_sensors", "excludeSensors"),
    ("auto_vfr", "autoVfr"),
    ("auto_temperatures", "autoTemperatures"),
    ("auto_servo_currents", "autoServoCurrents"),
];

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Overrides {
    pub max_sensors: Option<Vec<String>>,
    pub exclude_sensors: Option<Vec<String>>,
    pub auto_vfr: Option<bool>,
    pub auto_temperatures: Option<bool>,
    pub auto_servo_currents: Option<bool>,
}

impl Overrides {
    fn from_disk(map: &Map<String, Value>) -> Result<Self, String> {
        let properties = POLICY_KEYS
            .iter()
            .filter_map(|&(file_key, app_key)| {
                map.get(file_key)
                    .map(|value| (app_key.to_owned(), value.clone()))
            })
            .collect();
        // A present file setting needs an explicit value. Inheritance is represented by omission.
        let properties = Value::Object(properties);
        if properties
            .as_object()
            .is_some_and(|map| map.values().any(Value::is_null))
        {
            return Err("Metric settings values cannot be null".into());
        }
        let overrides: Self =
            serde_json::from_value(properties).map_err(|error| error.to_string())?;
        overrides.validate()?;
        Ok(overrides)
    }

    fn validate(&self) -> Result<(), String> {
        if [&self.max_sensors, &self.exclude_sensors]
            .into_iter()
            .flatten()
            .flatten()
            .any(|header| header.trim().is_empty())
        {
            return Err("Metric settings require exact, nonempty telemetry headers".into());
        }
        Ok(())
    }

    fn apply(&self, policy: &mut MetricPolicy) {
        if let Some(value) = &self.max_sensors {
            policy.max_sensors.clone_from(value);
        }
        if let Some(value) = &self.exclude_sensors {
            policy.exclude_sensors.clone_from(value);
        }
        if let Some(value) = self.auto_vfr {
            policy.auto_vfr = value;
        }
        if let Some(value) = self.auto_temperatures {
            policy.auto_temperatures = value;
        }
        if let Some(value) = self.auto_servo_currents {
            policy.auto_servo_currents = value;
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    pub policy: MetricPolicy,
    pub overrides: Overrides,
    pub digest: Option<String>,
}

#[derive(Default)]
struct SettingsFile {
    contents: Map<String, Value>,
    digest: Option<String>,
}

impl SettingsFile {
    fn read(output_dir: &Path) -> Result<Self, ReadError> {
        let path = output_dir.join(FILENAME);
        let Some(bytes) = read_bytes_detailed(&path)? else {
            return Ok(Self::default());
        };
        let text = as_text(&path, &bytes)?.trim_start_matches('\u{feff}');
        let contents = serde_json::from_str(text).map_err(|error| file_error(&path, error))?;
        let settings = Self {
            contents,
            digest: Some(digest(&bytes)),
        };
        settings
            .validate()
            .map_err(|error| file_error(&path, error))?;
        Ok(settings)
    }

    fn section(&self, name: &str) -> Result<Option<&Map<String, Value>>, String> {
        self.contents
            .get(name)
            .map(|section| {
                section
                    .as_object()
                    .ok_or_else(|| format!("{name} must be an object"))
            })
            .transpose()
    }

    fn validate(&self) -> Result<(), String> {
        if let Some(defaults) = self.section("defaults")? {
            Overrides::from_disk(defaults)?;
        }
        if let Some(planes) = self.section("planes")? {
            for (name, policy) in named_values(planes)? {
                let policy = policy
                    .as_object()
                    .ok_or_else(|| format!("Metric settings for {name} must be an object"))?;
                Overrides::from_disk(policy)
                    .map_err(|error| format!("Metric settings for {name}: {error}"))?;
            }
        }
        if let Some(orders) = self.section("column_orders")? {
            for (name, order) in named_values(orders)? {
                let columns: Vec<String> = serde_json::from_value(order.clone())
                    .map_err(|error| format!("Column order for {name}: {error}"))?;
                let mut seen = HashSet::new();
                if columns
                    .iter()
                    .any(|column| column.trim().is_empty() || !seen.insert(column))
                {
                    return Err(format!(
                        "Column order for {name} must contain unique, nonempty column names"
                    ));
                }
            }
        }
        Ok(())
    }

    fn effective(&self, aircraft: &str) -> Result<Settings, String> {
        let mut policy = MetricPolicy::default();
        let defaults = self
            .section("defaults")?
            .map(Overrides::from_disk)
            .transpose()?
            .unwrap_or_default();
        defaults.apply(&mut policy);
        let overrides = if aircraft.is_empty() {
            defaults
        } else {
            let aircraft = case_fold(validate_aircraft(aircraft)?);
            let overrides = self
                .section("planes")?
                .and_then(|planes| lookup_name(planes, &aircraft))
                .and_then(|(_, values)| values.as_object())
                .map(Overrides::from_disk)
                .transpose()?
                .unwrap_or_default();
            overrides.apply(&mut policy);
            overrides
        };
        let excluded = policy
            .exclude_sensors
            .iter()
            .map(|header| normalized(header))
            .collect::<HashSet<_>>();
        let mut seen = HashSet::new();
        policy.max_sensors.retain(|header| {
            !excluded.contains(&normalized(header)) && seen.insert(header.clone())
        });
        Ok(Settings {
            policy,
            overrides,
            digest: self.digest.clone(),
        })
    }
}

fn named_values(map: &Map<String, Value>) -> Result<impl Iterator<Item = (&str, &Value)>, String> {
    let mut seen = HashSet::new();
    for name in map.keys() {
        if !seen.insert(case_fold(validate_aircraft(name)?)) {
            return Err(format!(
                "Duplicate case-insensitive aircraft settings: {name}"
            ));
        }
    }
    Ok(map.iter().map(|(name, value)| (name.as_str(), value)))
}

fn lookup_name<'a>(map: &'a Map<String, Value>, aircraft: &str) -> Option<(&'a String, &'a Value)> {
    map.iter()
        .find(|(name, _)| case_fold(name.trim()) == aircraft)
}

pub(crate) fn load_settings(output_dir: &Path, aircraft: &str) -> Result<Settings, String> {
    load_settings_detailed(output_dir, aircraft).map_err(ReadError::message)
}

pub(crate) fn load_settings_detailed(
    output_dir: &Path,
    aircraft: &str,
) -> Result<Settings, ReadError> {
    SettingsFile::read(output_dir)?
        .effective(aircraft)
        .map_err(Into::into)
}

pub(crate) fn save_settings(
    output_dir: &Path,
    aircraft: &str,
    overrides: &Overrides,
    expected_digest: Option<&str>,
) -> Result<Settings, String> {
    let name = if aircraft.is_empty() {
        None
    } else {
        Some(validate_aircraft(aircraft)?)
    };
    overrides.validate()?;
    let path = output_dir.join(FILENAME);
    let mut settings = SettingsFile::read(output_dir).map_err(ReadError::message)?;
    if settings.digest.as_deref() != expected_digest {
        return Err(
            "Flight-log metric settings changed since they were opened; reload before saving"
                .into(),
        );
    }
    let incoming = serde_json::to_value(overrides).map_err(|error| file_error(&path, error))?;
    if let Some(name) = name {
        let planes = settings
            .contents
            .entry("planes")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .expect("validated planes map");
        let key = lookup_name(planes, &case_fold(name))
            .map(|(key, _)| key.as_str())
            .unwrap_or(name)
            .to_owned();
        let entry = planes
            .entry(key.clone())
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .expect("validated aircraft override map");
        merge_policy(entry, &incoming);
        if entry.is_empty() {
            planes.remove(&key);
        }
    } else {
        let defaults = settings
            .contents
            .entry("defaults")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .expect("validated defaults map");
        merge_policy(defaults, &incoming);
    }
    let bytes = format!(
        "{}\n",
        serde_json::to_string_pretty(&settings.contents)
            .map_err(|error| file_error(&path, error))?
    );
    atomic_write(&path, bytes.as_bytes(), expected_digest)?;
    settings.digest = Some(digest(bytes.as_bytes()));
    settings.effective(aircraft)
}

fn merge_policy(entry: &mut Map<String, Value>, incoming: &Value) {
    for (file_key, app_key) in POLICY_KEYS {
        if let Some(value) = incoming.get(app_key).filter(|value| !value.is_null()) {
            entry.insert(file_key.into(), value.clone());
        } else {
            entry.remove(file_key);
        }
    }
}

pub(super) fn column_order(output_dir: &Path, aircraft: &str) -> Result<Vec<String>, String> {
    let settings = SettingsFile::read(output_dir).map_err(ReadError::message)?;
    let Some((_, order)) = settings
        .section("column_orders")?
        .and_then(|orders| lookup_name(orders, &case_fold(aircraft)))
    else {
        return Ok(Vec::new());
    };
    serde_json::from_value(order.clone()).map_err(|error| error.to_string())
}

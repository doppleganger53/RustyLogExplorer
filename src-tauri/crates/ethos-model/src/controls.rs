use super::{Field, Model, Value};
use serde::Serialize;
use std::collections::BTreeMap;

const X20S: u16 = 0x0581;
const X20RS: u16 = 0x1581;
const X20_PRO_AW: u16 = 0x1381;
const ANALOG: u8 = 8;
const SWITCH: u8 = 9;
const SWITCH_POSITION: u8 = 10;
const INVERT: u8 = 0x01;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlKind {
    Stick,
    Pot,
    Slider,
    Switch,
    FunctionSwitch,
    Trim,
    Gyro,
    Trainer,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SwitchPosition {
    Up,
    Middle,
    Down,
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlUncertainty {
    UnsupportedBoard,
    RadioConfiguration,
    UnknownMember,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PhysicalControl {
    pub id: String,
    pub kind: ControlKind,
    /// ETHOS stock name. Stick names identify functions; stick mode sets the axis.
    pub name: &'static str,
    pub positions: Vec<SwitchPosition>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalSource {
    /// Identity of the encoded source on this board, independent of its referring field.
    pub id: String,
    pub category: u8,
    pub member: u16,
    pub options: u8,
    pub control: Option<PhysicalControl>,
    pub position: Option<SwitchPosition>,
    pub inverted: Option<bool>,
    pub unknown_options: u8,
    pub uncertainty: Option<ControlUncertainty>,
}

impl Model {
    /// Stock profile, independent of what was used. Excludes expansion controls
    /// and external trainer inputs. A partial decode cannot prove availability.
    pub fn control_inventory(&self) -> Vec<PhysicalControl> {
        [
            (ANALOG, 11),
            (SWITCH, 12),
            (12, 6),
            (15, 6),
            (18, 2),
            (19, 4),
        ]
        .into_iter()
        .flat_map(|(category, count)| {
            (0..count).filter_map(move |index| stock(self.board, category, index))
        })
        .collect()
    }

    /// Physical controls and external trainer assignments by exact decoded field.
    pub fn physical_sources(&self) -> BTreeMap<String, PhysicalSource> {
        self.fields
            .iter()
            .chain(&self.signal_sensor_fields)
            .filter_map(|field| {
                PhysicalSource::resolve(self, field).map(|source| (field.path.clone(), source))
            })
            .collect()
    }
}

impl PhysicalSource {
    pub(crate) fn resolve(model: &Model, field: &Field) -> Option<Self> {
        let board = model.board;
        let value = &field.typed;
        let Value::Source {
            category,
            member,
            options,
        } = *value
        else {
            return None;
        };
        if !matches!(
            category,
            ANALOG | SWITCH | SWITCH_POSITION | 12 | 15 | 18..=20
        ) {
            return None;
        }
        let mut source = Self {
            id: format!("source:{board:04x}:{category:02x}:{member:04x}:{options:02x}"),
            category,
            member,
            options,
            control: None,
            position: None,
            inverted: None,
            unknown_options: options,
            uncertainty: None,
        };
        if !matches!(board, X20S | X20_PRO_AW | X20RS) {
            source.uncertainty = Some(ControlUncertainty::UnsupportedBoard);
            return Some(source);
        }
        source.inverted = Some(options & INVERT != 0);
        source.unknown_options &= !INVERT;
        // On 1.6.3 and 1.6.4 only X20RS FS3 has verified variable actions.
        let variable_edge = category == 12
            && matches!(
                (board, &model.bytes[5..8], member, options),
                (_, [0, 1, 37], _, _) | (X20RS, [0, 1, 35], 2, _) | (X20RS, [0, 1, 34], 2, 8 | 9)
            )
            && field.path.starts_with("variables[")
            && field.path.contains(".actions[")
            && field.path.ends_with(".condition");
        if matches!(category, SWITCH_POSITION | 15) || variable_edge {
            source.unknown_options &= !0x08; // Edge on a discrete position
        }
        // This numeric comparison retained the signed stick reading. The
        // saved option is recognized here without assigning it Edge semantics.
        if (board, category, options) == (X20S, ANALOG, 8)
            && model.bytes[5..8] == [0, 1, 34]
            && matches!(member, 0 | 1 | 3)
            && field.path.strip_suffix(".values[0]").is_some_and(|root| {
                root.starts_with("logic_switches[")
                    && model
                        .field(&format!("{root}.key"))
                        .is_some_and(|f| matches!(f.typed, Value::Enum { raw: 5, .. }))
                    && model
                        .field(&format!("{root}.values[1]"))
                        .is_some_and(|f| matches!(f.typed, Value::Integer(10 | 50)))
            })
        {
            source.unknown_options &= !0x08;
        }
        let (family, index) = match category {
            SWITCH_POSITION => (SWITCH, member / 3),
            15 => (15, member / 2),
            _ => (category, member),
        };
        source.control = stock(board, family, index);
        if let Some(control) = &source.control {
            if category == SWITCH_POSITION {
                use SwitchPosition::*;
                let position = [Up, Middle, Down][usize::from(member % 3)].clone();
                if !control.positions.contains(&position) {
                    source.uncertainty = Some(ControlUncertainty::RadioConfiguration);
                }
                source.position = Some(position);
            } else if category == 15 {
                source.position = Some(control.positions[usize::from(member % 2)].clone());
            }
        } else {
            source.uncertainty = Some(match (board, family, index) {
                (X20_PRO_AW | X20RS, ANALOG, 6 | 7)
                | (X20_PRO_AW, SWITCH, 12 | 13)
                | (X20RS, SWITCH, 10 | 11) => ControlUncertainty::RadioConfiguration,
                _ => ControlUncertainty::UnknownMember,
            });
        }
        Some(source)
    }
}

/// Only verified fixed-input types. The regular Throttle mix (16) uses its
/// saved operand, unlike the fixed throttle couplings.
pub(crate) fn mix_stick_index(key: i64, verified_flap_coupling: bool) -> Option<u16> {
    match key {
        17 if verified_flap_coupling => Some(3),
        4 | 8 | 12 | 18 => Some(3),
        5 | 9 | 13 => Some(1),
        6 | 10 | 14 | 26 | 27 => Some(0),
        29 | 30 => Some(2),
        _ => None,
    }
}

pub(crate) fn mix_stick(board: u16, index: u16) -> Option<PhysicalControl> {
    stock(board, ANALOG, index)
}

// Source family and control index, after unpacking any position.
// Physical trim buttons are separate from trim function values (category 14).
fn stock(board: u16, family: u8, index: u16) -> Option<PhysicalControl> {
    use ControlKind::*;
    use SwitchPosition::*;
    if !matches!(board, X20S | X20_PRO_AW | X20RS) {
        return None;
    }
    let i = usize::from(index);
    let mut positions = Vec::new();
    let (group, kind, name) = match family {
        ANALOG => {
            let (kind, name) = match (board, index) {
                (_, 0..=3) => (Stick, ["Rudder", "Elevator", "Throttle", "Aileron"][i]),
                (_, 4) => (Pot, "Pot1"),
                (_, 5) => (Pot, "Pot2"),
                (X20S, 6) | (X20_PRO_AW | X20RS, 8) => (Pot, "Pot3"),
                (X20S, 7) | (X20_PRO_AW | X20RS, 9) => (Slider, "Slider left"),
                (X20S, 8) | (X20_PRO_AW | X20RS, 10) => (Slider, "Slider right"),
                _ => return None,
            };
            ("analog", kind, name)
        }
        SWITCH => {
            if index >= 10 && board != X20_PRO_AW {
                return None;
            }
            let name = *[
                "SA", "SB", "SC", "SD", "SE", "SF", "SG", "SH", "SI", "SJ", "SK", "SL",
            ]
            .get(i)?;
            positions = if index < 5 || (index == 6 && board != X20_PRO_AW) {
                vec![Up, Middle, Down]
            } else {
                vec![Up, Down]
            };
            ("switch", Switch, name)
        }
        12 => (
            "function_switch",
            FunctionSwitch,
            *["FS1", "FS2", "FS3", "FS4", "FS5", "FS6"].get(i)?,
        ),
        15 => {
            let name = *["Trim LH", "Trim LV", "Trim RV", "Trim RH", "T5", "T6"].get(i)?;
            positions = match (board, index) {
                (X20S, 4 | 5) => return None,
                (_, 0 | 3) | (X20RS, 4 | 5) => vec![Left, Right],
                _ => vec![Down, Up],
            };
            ("trim", Trim, name)
        }
        18 => ("gyro", Gyro, *["Gyro X axis", "Gyro Y axis"].get(i)?),
        19 => (
            "gyro_switch",
            Gyro,
            *["Gyro Left", "Gyro Right", "Gyro Up", "Gyro Down"].get(i)?,
        ),
        20 => (
            "trainer",
            Trainer,
            *[
                "Trainer1",
                "Trainer2",
                "Trainer3",
                "Trainer4",
                "Trainer5",
                "Trainer6",
                "Trainer7",
                "Trainer8",
                "Trainer9",
                "Trainer10",
                "Trainer11",
                "Trainer12",
                "Trainer13",
                "Trainer14",
                "Trainer15",
                "Trainer16",
            ]
            .get(i)?,
        ),
        _ => return None,
    };
    Some(PhysicalControl {
        id: format!("control:{board:04x}:{group}:{index}"),
        kind,
        name,
        positions,
    })
}

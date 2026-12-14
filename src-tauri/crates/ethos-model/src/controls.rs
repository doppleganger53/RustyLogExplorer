use super::{Model, Value};
use serde::Serialize;
use std::collections::BTreeMap;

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
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SwitchPosition {
    Up,
    Middle,
    Down,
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
    /// Physical analog and switch assignments in the decoded fields of a legacy model.
    pub fn physical_sources(&self) -> BTreeMap<String, PhysicalSource> {
        self.fields
            .iter()
            .filter_map(|field| {
                PhysicalSource::resolve(self.board, &field.typed)
                    .map(|source| (field.path.clone(), source))
            })
            .collect()
    }
}

impl PhysicalSource {
    pub(crate) fn resolve(board: u16, value: &Value) -> Option<Self> {
        let Value::Source {
            category,
            member,
            options,
        } = *value
        else {
            return None;
        };
        if !matches!(category, ANALOG | SWITCH | SWITCH_POSITION) {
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
        if board == X20_PRO_AW {
            source.inverted = Some(options & INVERT != 0);
            source.unknown_options &= !INVERT;
            source.resolve_stock_control();
        } else {
            source.uncertainty = Some(ControlUncertainty::UnsupportedBoard);
        }
        Some(source)
    }

    fn resolve_stock_control(&mut self) {
        if self.category == ANALOG {
            self.control = analog_control(self.member);
            if self.control.is_none() {
                self.uncertainty = Some(match self.member {
                    6 | 7 => ControlUncertainty::RadioConfiguration,
                    _ => ControlUncertainty::UnknownMember,
                });
            }
            return;
        }

        const NAMES: [&str; 12] = [
            "SA", "SB", "SC", "SD", "SE", "SF", "SG", "SH", "SI", "SJ", "SK", "SL",
        ];
        let switch = if self.category == SWITCH_POSITION {
            self.member / 3
        } else {
            self.member
        };
        let Some(&name) = NAMES.get(usize::from(switch)) else {
            self.uncertainty = Some(match switch {
                12 | 13 => ControlUncertainty::RadioConfiguration,
                _ => ControlUncertainty::UnknownMember,
            });
            return;
        };
        self.control = Some(PhysicalControl {
            id: format!("control:1381:switch:{switch}"),
            kind: ControlKind::Switch,
            name,
        });
        if self.category == SWITCH_POSITION {
            self.position = Some(match self.member % 3 {
                0 => SwitchPosition::Up,
                1 => SwitchPosition::Middle,
                _ => SwitchPosition::Down,
            });
            if switch >= 5 && self.position == Some(SwitchPosition::Middle) {
                self.uncertainty = Some(ControlUncertainty::RadioConfiguration);
            }
        }
    }
}

/// These stock mixes fix the stick function in the mix type itself.
pub(crate) fn mix_stick(board: u16, key: i64) -> Option<PhysicalControl> {
    if board != X20_PRO_AW {
        return None;
    }
    analog_control(match key {
        4 => 3, // Ailerons
        5 => 1, // Elevators
        6 => 0, // Rudders
        _ => return None,
    })
}

fn analog_control(member: u16) -> Option<PhysicalControl> {
    use ControlKind::{Pot, Slider, Stick};
    let (kind, name) = match member {
        0 => (Stick, "Rudder"),
        1 => (Stick, "Elevator"),
        2 => (Stick, "Throttle"),
        3 => (Stick, "Aileron"),
        4 => (Pot, "Pot1"),
        5 => (Pot, "Pot2"),
        8 => (Pot, "Pot3"),
        9 => (Slider, "Slider left"),
        10 => (Slider, "Slider right"),
        _ => return None,
    };
    Some(PhysicalControl {
        id: format!("control:1381:analog:{member}"),
        kind,
        name,
    })
}

//! Historical read-only profiles. Board and format selection lives in compatibility.
use crate::{legacy, Model, Result};

pub(super) fn decode(model: &mut Model) -> Result<()> {
    legacy::decode(model)
}

/// Project older source tags into the common source vocabulary for references.
/// The original tag remains at the start of the source field in Model::to_bytes.
pub(crate) fn category(data: &[u8], cat: u8) -> u8 {
    match (data.get(5..8), cat) {
        (Some([0, 0, 51]), 17) => 18,
        (Some([0, 0, 51]), 18..=24) => cat + 2,
        // No verified member translation for these earlier source classes.
        (Some([0, 0, 51]), 25..=29) => 0xff,
        (Some([0, 1, 11 | 15..=17 | 19 | 22 | 23 | 28]), 19..=28) => cat + 1,
        _ => cat,
    }
}

/// ETHOS adds a byte to the altitude parameters when upgrading these records.
pub(crate) fn sport_suffix(data: &[u8], app: u16, sub: u8, size: usize) -> usize {
    match (data.get(5..8), app, sub) {
        // Historical XACT temperature settings gain four bytes on upgrade.
        // See docs/models/variants.md for the profile-specific controls.
        (Some([0, 1, 19 | 22 | 33]), 0x6800..=0x680f, 2)
            if data.get(12..14) == Some(&[0x81, 0x05]) =>
        {
            2
        }
        (Some([0, 1, 22 | 23 | 28 | 33]), 0x6800..=0x680f, 2)
            if data.get(12..14) == Some(&[0x81, 0x15]) =>
        {
            2
        }
        (Some([0, 1, 19]), 0x0100, 0) if data.get(12..14) == Some(&[0x81, 0x05]) => 2,
        (Some([0, 1, 22 | 23]), 0x0100, 0) => 2,
        _ => size,
    }
}

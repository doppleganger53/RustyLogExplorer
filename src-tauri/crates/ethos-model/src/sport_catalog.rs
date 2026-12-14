use super::Model;
use std::ops::RangeInclusive;
use std::sync::OnceLock;

// FrSky documents the protocol allocation. The xact-matrix fixtures establish
// which Sub-IDs have interchangeable saved settings in ETHOS 1.6.8.
// https://ethos-doc.frsky-rc.com/model-setup/telemetry/
const XACT_IDS: RangeInclusive<u16> = 0x6800..=0x680f;
// Lengths are measured after the reset source and include the lost-sensor delay.
const XACT_SUFFIXES: &[(u8, usize)] = &[(0, 2), (1, 10), (2, 6), (4, 2), (5, 2), (6, 2)];

pub(crate) fn application_range(app: u16, sub: u8) -> Option<RangeInclusive<u16>> {
    (XACT_IDS.contains(&app) && XACT_SUFFIXES.iter().any(|(id, _)| *id == sub)).then_some(XACT_IDS)
}

pub(crate) fn sport_suffix(app: u16, sub: u8) -> Option<usize> {
    if application_range(app, sub).is_some() {
        return XACT_SUFFIXES
            .iter()
            .find(|(id, _)| *id == sub)
            .map(|(_, size)| *size);
    }
    match (app, sub) {
        // Verified in isolation and between known records (decoder/sport).
        (0x0210, 0) | (0x0300, 255) => Some(10),
        // Isolated and mixed saves in both orders (decoder/sport-conditions).
        (0x0110 | 0x0700 | 0x0710 | 0x0720 | 0x0dd0 | 0x0e68, 0)
        | (0x0730 | 0x0dbe, 0 | 1)
        | (0x0d9e | 0x0dc0, 1)
        | (0x0200 | 0x0840, 0) => Some(2),
        (0x0510, 0) => Some(7),
        (0x0dee, 0 | 1) => Some(10),
        (0xf101, 1)
        | (0xf107 | 0x0e20 | 0x0dc0 | 0x0df0, 0)
        | (0x0d90 | 0x0dd0, 1)
        | (0x0d80 | 0x0da0 | 0x0db0, 0 | 1) => Some(2),
        (0xf108, 0..=2) | (0x0de0, 0 | 1) | (0xf103, 0) => Some(10),
        (0xf010 | 0xf011 | 0x0100, 0) => Some(3),
        (0xf101, 0) => Some(18),
        // Individual captures match both orders of the mixed S.Port fixture.
        (0x0900 | 0x0910 | 0x0830 | 0x0a00, 0)
        | (0x0f10, 2)
        | (0x0f30, 1)
        | (0x0800 | 0x0850, 255)
        | (0x1030, 1 | 2) => Some(2),
        (0x0f30 | 0x0820, 0) => Some(3),
        (0x0400 | 0x0410, 0) => Some(6),
        (0x0500, 0) => Some(7),
        (0x0f10, 0 | 1) | (0xf104 | 0x1030, 0) => Some(10),
        _ => None,
    }
}

// Keep the unit, precision, flags, limits, reset source and variant payload from
// a firmware-discovered sensor with exactly the same application and sub-ID.
pub(crate) fn default_parameters(app: u16, sub: u8) -> Option<&'static [u8]> {
    static MODELS: OnceLock<[Model; 4]> = OnceLock::new();
    let models = MODELS.get_or_init(|| {
        [
            include_bytes!("../../../../fixtures/models/throttle-before.bin").as_slice(),
            include_bytes!("../../../../fixtures/models/throttle-after.bin").as_slice(),
            include_bytes!("../../../../fixtures/models/sensor-variants.bin").as_slice(),
            include_bytes!("../../../../fixtures/models/xact-matrix.bin").as_slice(),
        ]
        .map(|bytes| Model::parse(bytes).expect("verified sensor default fixture"))
    });
    models.iter().find_map(|model| {
        let sensor = model
            .sensors
            .iter()
            .find(|s| s.application_id == app && s.sub_id == sub)?;
        let start = model.field(&format!("{}.name", sensor.path()))?.range.end;
        // The fixture's reset source must be unset so append cannot import a foreign slot.
        (model.bytes[start + 11] == 0).then(|| &model.bytes[start..sensor.range.end])
    })
}

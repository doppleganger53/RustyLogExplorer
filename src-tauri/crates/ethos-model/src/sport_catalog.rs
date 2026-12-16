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

pub(crate) fn is_inspection_only(app: u16, sub: u8) -> bool {
    inspection_suffix(app, sub).is_some() || (XACT_IDS.contains(&app) && sub == 3)
}

// Exact pairs and observed formats only. The bytes remain opaque. See
// docs/models/sport.md for native captures and historical upgrade probes.
fn inspection_suffix(app: u16, sub: u8) -> Option<usize> {
    match (app, sub) {
        (0x0df0 | 0x0e20, 1)
        | (0x0d9e, 0)
        | (0x0dae | 0x0dbf | 0x0dce | 0x0dde, 0 | 1)
        | (0x0f80, 0..=3)
        | (0x0f00, 1 | 3)
        | (0x0d9f | 0x0dcf, 0 | 1)
        | (0x0b50 | 0x0b60 | 0x0e5f, 1)
        | (0x0b30, 0 | 1)
        | (0x0d8e, 0 | 1)
        | (0x0f20, 2)
        | (0x0600 | 0x0d90 | 0x0e60 | 0x0e6c | 0xf105, 0) => Some(2),
        (0x0401 | 0x0b70, 0) => Some(6),
        (0x0b60, 0) => Some(7),
        (0x0b50, 0)
        | (0x0f00, 0 | 2)
        | (0x0def, 0 | 1)
        | (0x0302 | 0x0303, 255)
        | (0x0e5f, 0)
        | (0x0f20, 0 | 1) => Some(10),
        _ => None,
    }
}

fn measured_profile(data: &[u8], app: u16, sub: u8) -> bool {
    let Some(&[lo, hi]) = data.get(12..14) else {
        return false;
    };
    let board = u16::from_le_bytes([lo, hi]);
    if data.get(5..8) == Some(&[0, 0, 51]) {
        return (board, app, sub) == (0x0581, 0xf105, 0);
    }
    let Some([0, 1, version]) = data.get(5..8) else {
        return false;
    };
    if matches!((app, sub), (0x0df0 | 0x0e20, 1)) {
        return *version == 37 && board == 0x1381;
    }
    if *version == 37 && matches!((app, sub), (0x0e60 | 0xf105, 0)) {
        return board == 0x1581;
    }
    // The native matrix covers all three boards. Older upgrade probes
    // establish only the observed board, format and pair combinations.
    if *version == 37 {
        return true;
    }
    matches!(
        (board, *version, app, sub),
        (0x1581, 23 | 28 | 33 | 34, 0x0b50 | 0x0b60, 0 | 1)
            | (0x1581, 23 | 28, 0x0d9f | 0x0dbf | 0x0def, 0)
            | (0x1581, 23 | 28, 0x0def, 1)
            | (0x1581, 23 | 28, 0x0f80, 0..=3)
            | (0x1581, 23 | 28, 0x0f00, 0..=3)
            | (0x1581, 23 | 28, 0x0dbf | 0x0dcf, 1)
            | (0x1581, 34, 0x0d9e, 0)
            | (0x1581, 34, 0x0dae | 0x0dce | 0x0dde, 0 | 1)
            | (0x0581 | 0x1581, 34, 0x0f00, 0..=3)
            | (0x0581, 34, 0x0f80, 0 | 1)
            | (0x1581, 34, 0x0f80, 0..=3)
            | (0x0581 | 0x1581, 34, 0x0dbf | 0x0dcf, 1)
            | (0x0581 | 0x1581, 34, 0x0def, 0)
            | (0x1581, 34 | 35, 0x0b30, 0 | 1)
            | (0x1581, 34, 0x0d8e, 0 | 1)
            | (0x1581, 33 | 34, 0x0e6c, 0)
            | (0x1581, 23 | 33 | 34, 0x0d90, 0)
            | (0x1581, 34, 0x0600, 0)
            | (0x1581, 28 | 33, 0x0e60, 0)
            | (0x0581, 33, 0x0e60, 0)
            | (0x1581, 23 | 28 | 33 | 34 | 35, 0x0b70, 0)
            | (0x1581, 23 | 28 | 34, 0x0dcf, 0)
            | (0x0581, 34, 0x0dcf, 0)
            | (0x1581, 23 | 28 | 34, 0x0f20, 0..=2)
            | (0x0581, 34, 0x0f20, 0..=2)
            | (0x1581, 23 | 28 | 34, 0x0d9f, 1)
            | (0x1581, 22 | 23 | 28 | 34, 0x0e5f, 0 | 1)
            | (0x1581, 34 | 35, 0x0302, 255)
            | (0x1581, 34, 0x0303, 255)
            | (0x0581, 19 | 22 | 34, 0x0e5f, 0 | 1)
            | (0x0581, 34 | 35, 0x0401 | 0x0600, 0)
            | (0x0581, 34, 0x0d9f, 1)
            | (0x0581, 35, 0x0303, 255)
    )
}

pub(crate) fn sport_suffix(data: &[u8], app: u16, sub: u8) -> Option<usize> {
    // These historical XACT records disappear during a firmware upgrade.
    // Never extend the native XACT edit matrix to sub-ID 3.
    if XACT_IDS.contains(&app) && sub == 3 {
        return match (data.get(12..14), data.get(5..8)) {
            (Some([0x81, 0x05]), Some([0, 1, 19 | 22]))
            | (Some([0x81, 0x15]), Some([0, 1, 22 | 23 | 28])) => Some(2),
            _ => None,
        };
    }
    if let Some(size) = inspection_suffix(app, sub) {
        return measured_profile(data, app, sub).then_some(size);
    }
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

#[cfg(test)]
mod tests {
    use super::sport_suffix;

    fn size(board: u16, version: u8, app: u16, sub: u8) -> Option<usize> {
        let mut header = [0; 16];
        header[5..8].copy_from_slice(&[0, 1, version]);
        header[12..14].copy_from_slice(&board.to_le_bytes());
        sport_suffix(&header, app, sub).map(|n| crate::later::sport_suffix(&header, app, sub, n))
    }

    #[test]
    fn historical_0f20_chain_requires_a_measured_profile() {
        for (sub, len) in [(0, 10), (1, 10), (2, 2)] {
            assert!(super::is_inspection_only(0x0f20, sub));
            for (board, version) in [(0x1581, 23), (0x1581, 28), (0x0581, 34)] {
                assert_eq!(size(board, version, 0x0f20, sub), Some(len));
                assert_eq!(size(board, version, 0x0f20, 3), None);
                assert_eq!(size(0x1381, version, 0x0f20, sub), None);
            }
            for (board, version) in [(0x0581, 23), (0x0581, 28), (0x0581, 33), (0x1581, 33)] {
                assert_eq!(size(board, version, 0x0f20, sub), None);
            }
        }
    }

    #[test]
    fn upgrade_probes_are_scoped_to_the_measured_key_and_header() {
        for (board, version, app, len) in [
            (0x1581, 23, 0x0d90, 2),
            (0x1581, 33, 0x0d90, 2),
            (0x1581, 34, 0x0d90, 2),
            (0x1581, 33, 0x0e6c, 2),
            (0x1581, 34, 0x0600, 2),
            (0x0581, 33, 0x0e60, 2),
            (0x1581, 28, 0x0e60, 2),
            (0x1581, 33, 0x0e60, 2),
        ] {
            assert_eq!(size(board, version, app, 0), Some(len));
            assert_eq!(size(board, version, app, 2), None);
            assert_eq!(size(0x1381, version, app, 0), None);
            assert!(super::is_inspection_only(app, 0));
        }
        assert_eq!(size(0x1581, 28, 0x0d90, 0), None);
        assert_eq!(size(0x0581, 33, 0x0d90, 0), None);
        assert_eq!(size(0x0581, 28, 0x0e60, 0), None);
        assert_eq!(size(0x1581, 34, 0x0e60, 0), None);
        assert_eq!(size(0x0581, 51, 0xf105, 0), None);
        let mut early = [0; 16];
        early[7] = 51;
        early[12..14].copy_from_slice(&0x0581u16.to_le_bytes());
        assert_eq!(sport_suffix(&early, 0xf105, 0), Some(2));
        assert_eq!(sport_suffix(&early, 0xf105, 1), None);
        assert_eq!(sport_suffix(&early, 0x0e60, 0), None);
        early[13] = 0x15;
        assert_eq!(sport_suffix(&early, 0xf105, 0), None);
    }

    #[test]
    fn historical_profiles_keep_only_measured_boundaries() {
        for app in [0x0df0, 0x0e20] {
            assert_eq!(size(0x1381, 34, app, 1), None);
        }
        for id in 0x6800..=0x680f {
            assert_eq!(size(0x0581, 19, id, 3), Some(2));
            assert_eq!(size(0x1581, 28, id, 3), Some(2));
            assert_eq!(size(0x1581, 34, id, 3), None);
            assert_eq!(size(0x1381, 37, id, 3), None);
            assert!(super::application_range(id, 3).is_none());
        }
        assert_eq!(size(0x0581, 19, 0x0e5f, 0), Some(10));
        assert_eq!(size(0x0581, 19, 0x0e5f, 1), Some(2));
        assert_eq!(size(0x0581, 19, 0x0100, 0), Some(2));
        assert_eq!(size(0x0581, 37, 0x0100, 0), Some(3));
        assert_eq!(size(0x1581, 19, 0x0e5f, 1), None);
        assert_eq!(size(0x1581, 34, 0x0f20, 1), Some(10));
        assert_eq!(size(0x1581, 34, 0x0f20, 2), Some(2));
        assert_eq!(size(0x1581, 35, 0x0f20, 2), None);
        assert_eq!(size(0x1381, 34, 0x0f20, 1), None);
    }
}

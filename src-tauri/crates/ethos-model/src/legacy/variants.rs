//! Measured key combinations only. See docs/models/variants.md.
pub(super) fn suffix(data: &[u8], key: &[u8]) -> Option<usize> {
    let [tag, 1, id, index, 0, 0, 0, 0] = *key else {
        return None;
    };
    let board = u16::from_le_bytes([data[12], data[13]]);
    if tag == 5 {
        return match (board, &data[5..8], id, index) {
            (0x0581, [0, 1, 11 | 15 | 16 | 19], 0xf0..=0xf2, 0)
            | (0x1581, [0, 1, 33], 0xf0..=0xf2, 0)
            | (0x0581, [0, 1, 34], 0xf1, 0) => Some(10),
            _ => None,
        };
    }
    let legacy_keys = match (board, &data[5..8]) {
        (0x0581, [0, 1, 11 | 15..=17 | 19]) | (0x0581 | 0x1581, [0, 1, 22 | 23 | 28]) => true,
        (0x0581, [0, 1, 31]) | (0x0581 | 0x1581, [0, 1, 33..=35 | 37]) | (0x1381, [0, 1, 37]) => {
            false
        }
        _ => return None,
    };
    if tag == 7 && legacy_keys {
        return match (id, index) {
            (0x60, 0) if data[7] == 28 => Some(10),
            (0x7e | 0x20, 0) if data[7] == 28 => Some(7),
            (0x60, 0)
            | (0x14 | 0x1a | 0x7e, 0..=2)
            | (0x42, 0..=3)
            | (0x7f | 0x43, 0..=6)
            | (0x20, 0..=8) => Some(2),
            _ => None,
        };
    }
    match (tag, id, index) {
        (6, 0x00 | 0xa0 | 0xfa | 0xfb | 0xfe, 0) => Some(2),
        (6, 0xfc, 0) => Some(10),
        (7, 0x20 | 0x70, 0) => Some(7),
        (7, 0x60 | 0x46, 0) | (7, 0x21 | 0x71, 0 | 1) | (7, 0x1f | 0x79, 0 | 6) => Some(10),
        (7, 0x05, 0) if data[7] == 31 => Some(2),
        (7, 0x16 | 0x1c, 2)
        | (7, 0x14..=0x16 | 0x1a..=0x1d | 0x73, 0)
        | (7, 0x15 | 0x1b, 1)
        | (7, 0x1e, 0 | 7)
        | (7, 0x43, 0..=6)
        | (7, 0x22 | 0x72 | 0x75, 0 | 2)
        | (7, 0x23 | 0x76, 0 | 3)
        | (7, 0x24 | 0x77, 0 | 4)
        | (7, 0x25 | 0x78, 0 | 5)
        | (7, 0x74, 0 | 1) => Some(2),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::suffix;
    use crate::later::sport_suffix;

    fn header(board: u16, version: u8) -> [u8; 16] {
        let mut h = [0; 16];
        h[5..8].copy_from_slice(&[0, 1, version]);
        h[12..14].copy_from_slice(&board.to_le_bytes());
        h
    }

    #[test]
    fn historical_keys_change_width_then_split_into_distinct_ids() {
        for (version, width, first, second) in [
            (23, 2, Some(2), Some(2)),
            (28, 10, Some(7), Some(2)),
            (33, 10, Some(7), None),
        ] {
            let h = header(0x1581, version);
            assert_eq!(suffix(&h, &[7, 1, 0x60, 0, 0, 0, 0, 0]), Some(width));
            assert_eq!(suffix(&h, &[7, 1, 0x20, 0, 0, 0, 0, 0]), first);
            assert_eq!(suffix(&h, &[7, 1, 0x20, 1, 0, 0, 0, 0]), second);
        }
        assert_eq!(
            suffix(&header(0x1581, 19), &[7, 1, 0x60, 0, 0, 0, 0, 0]),
            None
        );
    }

    #[test]
    fn xact_width_follows_board_and_format() {
        for (board, v, size) in [
            (0x0581, 19, 2),
            (0x1581, 19, 6),
            (0x0581, 22, 2),
            (0x1581, 22, 2),
            (0x1581, 23, 2),
            (0x1581, 28, 2),
            (0x0581, 28, 6),
            (0x1581, 37, 6),
        ] {
            let h = header(board, v);
            for app in 0x6800..=0x680f {
                assert_eq!(sport_suffix(&h, app, 2, 6), size);
                assert_eq!(sport_suffix(&h, app, 1, 10), 10);
            }
        }
    }
}

//! Dispatch by the saved board and file format. Keep this sparse: an observed
//! version on one board does not establish support for another board.
use super::{early, later, legacy, modern, Error, Model, Result};

type Decoder = fn(&mut Model) -> Result<()>;

pub(super) fn profile(board: u16, version: [u8; 3]) -> Result<(&'static str, Decoder)> {
    let name = match board {
        0x0581 => "X20S",
        0x1381 => "X20 Pro AW",
        0x1581 => "X20RS",
        _ => {
            return Err(Error::Invalid(format!(
                "header.board: unsupported {board:04X}"
            )))
        }
    };
    let decode: Decoder = match (board, version) {
        (0x0581, [0, 0, 51] | [0, 1, 11 | 15 | 16 | 17]) | (0x0581 | 0x1581, [0, 1, 19]) => {
            early::decode
        }
        (0x0581, [0, 1, 31])
        | (0x1381, [0, 1, 34])
        | (0x0581 | 0x1581, [0, 1, 22 | 23 | 28 | 33 | 34 | 35]) => later::decode,
        (_, [0, 1, 37]) => legacy::decode,
        (0x1581, [0, 2, 20 | 22]) => modern::decode,
        _ => {
            return Err(Error::Invalid(format!(
                "header.format: unsupported {}.{}.{} on {name} ({board:04X})",
                version[0], version[1], version[2]
            )))
        }
    };
    Ok((name, decode))
}

#[test]
fn only_observed_board_format_pairs_dispatch() {
    for (board, expected) in [
        (
            0x0581,
            vec![
                (0, 51),
                (1, 11),
                (1, 15),
                (1, 16),
                (1, 17),
                (1, 19),
                (1, 22),
                (1, 23),
                (1, 28),
                (1, 31),
                (1, 33),
                (1, 34),
                (1, 35),
                (1, 37),
            ],
        ),
        (0x1381, vec![(1, 34), (1, 37)]),
        (
            0x1581,
            vec![
                (1, 19),
                (1, 22),
                (1, 23),
                (1, 28),
                (1, 33),
                (1, 34),
                (1, 35),
                (1, 37),
                (2, 20),
                (2, 22),
            ],
        ),
    ] {
        let accepted: Vec<_> = (0..=2)
            .flat_map(|minor| (0..=255).map(move |patch| (minor, patch)))
            .filter(|&(minor, patch)| profile(board, [0, minor, patch]).is_ok())
            .collect();
        assert_eq!(accepted, expected);
    }
}

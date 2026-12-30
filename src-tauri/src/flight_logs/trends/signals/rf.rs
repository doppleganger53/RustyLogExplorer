//! Keep raw VFR evidence even if a repeated value cannot prove that the
//! receiver or an individual protocol path was still reporting.
use super::*;

const RF_WINDOW_US: i64 = 3_000_000;

fn companion(source: &Source, role: Role, peer: &Source) -> bool {
    if peer.ambiguous || peer.suffix != source.suffix {
        return false;
    }
    match role {
        Role::ReceiverVfr => matches!(peer.role, Role::PathVfr | Role::Rssi),
        Role::PathVfr => {
            peer.role == Role::Rssi
                && source::band(&source::compact(&source.label))
                    == source::band(&source::compact(&peer.label))
        }
        _ => false,
    }
}

// Only credit observations through the latest actual change. Short repeats
// between updates are supported, but a frozen peer cannot validate a whole
// RF window or lend its earlier activity to a later segment.
fn corroborate(input: &Input<'_>, peer: &Source, first: usize, last: usize, verified: &mut [bool]) {
    let mut since = first;
    for i in first + 1..=last {
        let previous = peer.at(i - 1).filter(|&v| v != 0.);
        let current = peer.at(i).filter(|&v| v != 0.);
        let (Some(a), Some(b)) = (previous, current) else {
            since = i;
            continue;
        };
        if a != b {
            // The caller has already split at missing or invalid clock steps.
            let elapsed = input.times[i].unwrap() - input.times[since].unwrap();
            let from = if elapsed < RF_WINDOW_US { since } else { i };
            verified[from..=i].fill(true);
            since = i;
        }
    }
}

pub(super) fn verified(input: &Input<'_>, all: &[Source], s: &Source, role: Role) -> Vec<bool> {
    let mut verified = vec![false; input.times.len()];
    let peers: Vec<_> = all.iter().filter(|peer| companion(s, role, peer)).collect();
    // The 3 s RF statistic defines a whole steady window. Short repetitions
    // between actual positive readings need no independent confirmation, but
    // a zero always requires evidence of continuing device participation.
    for segment in input.runs(|i| s.values[i].is_finite()) {
        let end = segment.last - input.start;
        let mut first = segment.first - input.start;
        while first <= end {
            let mut last = first;
            while last < end && s.values[last + 1] == s.values[first] {
                last += 1;
            }
            let elapsed = input.times[last + 1].unwrap() - input.times[first].unwrap();
            let changing = s.values[first] > 0.
                && elapsed < RF_WINDOW_US
                && (first > segment.first - input.start || last < end);
            if changing {
                verified[first..=last].fill(true);
            } else {
                for peer in &peers {
                    corroborate(input, peer, first, last, &mut verified);
                }
            }
            first = last + 1;
        }
    }
    verified
}

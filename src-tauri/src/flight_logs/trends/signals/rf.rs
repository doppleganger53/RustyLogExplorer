//! Keep raw VFR evidence even if a repeated value cannot prove that the
//! receiver or an individual protocol path was still reporting.
use super::*;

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

// A peer must report on the credited rows, with actual updates during the
// plateau. A positive value before or after a dropout is not such evidence.
fn active(peer: &Source, first: usize, last: usize) -> bool {
    let values = &peer.values[first..=last];
    values.iter().all(|&v| v.is_finite() && v != 0.) && values.iter().any(|&v| v != values[0])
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
                && elapsed < 3_000_000
                && (first > segment.first - input.start || last < end);
            let supported = changing || peers.iter().any(|p| active(p, first, last));
            verified[first..=last].fill(supported);
            first = last + 1;
        }
    }
    verified
}

// GPS row filtering adapted from SloppyLogExplorer's reception.py at
// ba1659f4bf4568e3ec1cee118451005618ed55dc, GPL-3.0-or-later.

use crate::site_data::{distance_m, SiteData};

use super::check_cancelled;
use super::geometry::valid_coordinates;

const SITE_RADIUS_M: f64 = 10_000.0;
const MAX_GROUND_SPEED_M_S: f64 = 300.0 * 1609.344 / 3600.0;
const DISTANCE_ROUNDOFF_M: f64 = 1e-8;

#[derive(Clone, Copy, Debug)]
pub(super) struct Fix {
    pub(super) row: usize,
    pub(super) position: [f64; 2],
}

#[derive(Clone, Copy)]
struct TimedFix {
    fix: Fix,
    seconds: f64,
    tick: f64,
}

pub(super) fn site_fixes(
    data: &SiteData,
    center: [f64; 2],
    cancel: &dyn Fn() -> bool,
) -> Result<(Vec<Fix>, usize), String> {
    let mut local = Vec::new();
    let mut off_site = 0;
    for (row, position) in data.gps.iter().enumerate() {
        if row % 4096 == 0 {
            check_cancelled(cancel)?;
        }
        let Some([lat, lon]) = *position else {
            continue;
        };
        if !valid_coordinates([lat, lon]) || (lat.abs() <= 1e-9 && lon.abs() <= 1e-9) {
            continue;
        }
        if distance_m(center, [lat, lon]) <= SITE_RADIUS_M + DISTANCE_ROUNDOFF_M {
            local.push(Fix {
                row,
                position: [lat, lon],
            });
        } else {
            off_site += 1;
        }
    }
    if local.len() < 2 {
        return Ok((local, off_site));
    }

    // Date-only fields can have parsed timestamps but provide no travel time.
    let has_clock = local.iter().any(|fix| {
        let raw = data.timestamps.get(fix.row).and_then(Option::as_deref);
        raw.is_some_and(|value| value.contains(':') || value.parse::<f64>().is_ok())
    });
    if !has_clock {
        return Ok((local, off_site));
    }

    let timed = |fix: Fix| {
        let seconds = data
            .elapsed
            .get(fix.row)
            .copied()
            .flatten()
            .filter(|seconds| seconds.is_finite())?;
        let raw = data.timestamps.get(fix.row).and_then(Option::as_deref);
        Some(TimedFix {
            fix,
            seconds,
            tick: clock_tick(raw),
        })
    };
    let all_timing = local.iter().copied().map(timed).collect::<Vec<_>>();
    let mut result = Vec::with_capacity(local.len());
    let mut start = 0;
    let mut previous = f64::NEG_INFINITY;
    for (index, stamp) in all_timing.iter().enumerate() {
        let Some(stamp) = stamp else {
            continue;
        };
        if stamp.seconds < previous {
            check_cancelled(cancel)?;
            filter_segment(&local[start..index], &all_timing[start..index], &mut result);
            start = index;
        }
        previous = stamp.seconds;
    }
    filter_segment(&local[start..], &all_timing[start..], &mut result);
    check_cancelled(cancel)?;
    Ok((result, off_site))
}

fn clock_tick(raw: Option<&str>) -> f64 {
    let Some(raw) = raw else {
        return 1.0;
    };
    // A written .000 is an explicit millisecond clock even at a whole second.
    if let Some(seconds) = raw.splitn(3, ':').nth(2) {
        let decimals = seconds
            .get(2..)
            .and_then(|rest| rest.strip_prefix(['.', ',']));
        let places = decimals.map_or(0, |text| {
            text.bytes().take_while(u8::is_ascii_digit).count()
        });
        return 10_f64.powi(-(places.min(9) as i32));
    }
    // A numeric elapsed-time field has no written precision in the reference.
    let Some(numeric) = raw.parse::<f64>().ok().filter(|value| value.is_finite()) else {
        return 1.0;
    };
    let mut fraction_ns = (numeric.fract().abs() * 1e9).round() as u32 % 1_000_000_000;
    if fraction_ns == 0 {
        return 1.0;
    }
    let mut places = 9;
    while fraction_ns % 10 == 0 {
        fraction_ns /= 10;
        places -= 1;
    }
    10_f64.powi(-places)
}

fn travel_margin(left: TimedFix, right: TimedFix) -> f64 {
    (right.seconds - left.seconds) * MAX_GROUND_SPEED_M_S
        - distance_m(left.fix.position, right.fix.position)
}

fn advance(left: TimedFix, right: TimedFix, debt: f64) -> Option<f64> {
    let elapsed = (right.seconds - left.seconds).abs();
    let distance = distance_m(left.fix.position, right.fix.position);
    let allowance = elapsed * MAX_GROUND_SPEED_M_S;
    if elapsed > 0.0 && distance > allowance + DISTANCE_ROUNDOFF_M {
        return None;
    }
    // Tied reports can share one tick's allowance. Charge that distance back
    // against later movement so a coarse clock cannot grant it on each leg.
    let outstanding = (debt + distance - allowance).max(0.0);
    (outstanding <= right.tick * MAX_GROUND_SPEED_M_S + DISTANCE_ROUNDOFF_M).then_some(outstanding)
}

fn filter_segment(fixes: &[Fix], timing: &[Option<TimedFix>], output: &mut Vec<Fix>) {
    let timed = timing.iter().filter_map(|fix| *fix).collect::<Vec<_>>();
    let retained = speed_checked(&timed);
    let mut anchors = retained.into_iter().peekable();
    let mut previous: Option<TimedFix> = None;
    for (fix, stamp) in fixes.iter().zip(timing) {
        let next = anchors.peek().copied();
        if next.is_some_and(|anchor| anchor.fix.row == fix.row) {
            output.push(*fix);
            previous = anchors.next();
        } else if stamp.is_none() {
            if let (Some(left), Some(right)) = (previous, next) {
                let available = (right.seconds - left.seconds + right.tick) * MAX_GROUND_SPEED_M_S;
                let detour = distance_m(left.fix.position, fix.position)
                    + distance_m(fix.position, right.fix.position);
                if detour > available + DISTANCE_ROUNDOFF_M {
                    continue;
                }
            }
            output.push(*fix);
        }
    }
}

fn speed_checked(timed: &[TimedFix]) -> Vec<TimedFix> {
    if timed.len() < 2 {
        return timed.to_vec();
    }
    // Anchor on the longest plausible path, so a bad leading or trailing fix
    // cannot reject an otherwise good recording.
    let mut start = 0;
    let mut best_start = 0;
    let mut best_length = 0;
    let mut debt = 0.0;
    for index in 1..timed.len() {
        match advance(timed[index - 1], timed[index], debt) {
            Some(updated) => {
                debt = updated;
                if index - start > best_length {
                    best_start = start;
                    best_length = index - start;
                }
            }
            None => {
                start = index;
                debt = 0.0;
            }
        }
    }
    if best_length == timed.len() - 1 {
        return timed.to_vec();
    }

    let mut accepted = vec![false; timed.len()];
    let mut previous = best_start;
    debt = 0.0;
    for index in (0..best_start).rev() {
        if let Some(updated) = advance(timed[previous], timed[index], debt) {
            accepted[index] = true;
            previous = index;
            debt = updated;
        }
    }
    accepted[previous] = true;
    debt = 0.0;
    for index in previous + 1..timed.len() {
        if (index < best_start && accepted[index]) || index >= best_start {
            if let Some(updated) = advance(timed[previous], timed[index], debt) {
                accepted[index] = true;
                previous = index;
                debt = updated;
                continue;
            }
            accepted[index] = false;
        }
    }
    check_updates(timed, &mut accepted);
    timed
        .iter()
        .zip(accepted)
        .filter_map(|(fix, keep)| keep.then_some(*fix))
        .collect()
}

fn check_updates(timed: &[TimedFix], accepted: &mut [bool]) {
    let groups = timed
        .chunk_by(|left, right| left.fix.position == right.fix.position)
        .scan(0, |start, group| {
            let first = *start;
            *start += group.len();
            Some(first..*start)
        })
        .collect::<Vec<_>>();
    let firsts = groups
        .iter()
        .map(|group| timed[group.start])
        .collect::<Vec<_>>();
    let mut protected = remove_unreachable_holds(timed, accepted, &groups);
    let anchored = groups
        .iter()
        .map(|group| accepted[group.clone()].iter().any(|&value| value))
        .collect::<Vec<_>>();
    let anchors = (0..groups.len())
        .filter(|&index| anchored[index])
        .collect::<Vec<_>>();

    let mut starts = vec![0];
    let mut fresh_moves = Vec::with_capacity(groups.len() - 1);
    let mut debt = 0.0;
    for (index, pair) in firsts.windows(2).enumerate() {
        let i = index + 1;
        let [left, right] = [pair[0], pair[1]];
        let mut margin = travel_margin(left, right);
        fresh_moves.push(margin >= -DISTANCE_ROUNDOFF_M && left.seconds < right.seconds);
        if margin >= 0.0 && groups[i - 1].len() > 1 {
            // A stationary hold cannot corroborate the next movement. Credit
            // the gap in observations or the adjacent update periods.
            let prior = if i > 1 {
                left.seconds - firsts[i - 2].seconds
            } else {
                0.0
            };
            let next = firsts
                .get(i + 1)
                .map_or(0.0, |fix| fix.seconds - right.seconds);
            let gap = right.seconds - timed[groups[i - 1].end - 1].seconds;
            let excess = right.seconds - left.seconds - gap.max(prior + next);
            margin -= excess.max(0.0) * MAX_GROUND_SPEED_M_S;
        }
        if left.seconds == right.seconds {
            debt = left.tick.max(right.tick) * MAX_GROUND_SPEED_M_S;
            protected[i - 1..=i].fill(true);
            starts.push(i);
        } else if margin + DISTANCE_ROUNDOFF_M < debt {
            protected[i] |= debt > 0.0;
            debt = (debt - margin.max(0.0)).max(0.0);
            starts.push(i);
        } else {
            debt = 0.0;
        }
    }
    starts.push(groups.len());

    let mut restore = vec![false; groups.len()];
    for run in starts.windows(2) {
        let [start, stop] = [run[0], run[1]];
        if stop - start < 3 {
            continue;
        }
        let low = anchors.partition_point(|&index| index < start);
        let high = anchors.partition_point(|&index| index < stop);
        let first = firsts[start];
        let last = firsts[stop - 1];
        let duration = last.seconds - first.seconds;
        let joins_before = low.checked_sub(1).is_some_and(|prior| {
            let prior = firsts[anchors[prior]];
            first.seconds - prior.seconds <= duration
                && travel_margin(prior, first) >= -DISTANCE_ROUNDOFF_M
        });
        let joins_after = anchors.get(high).is_some_and(|&next| {
            let next = firsts[next];
            next.seconds - last.seconds <= duration
                && travel_margin(last, next) >= -DISTANCE_ROUNDOFF_M
        });
        let supported = &anchors[low..high];
        if joins_before || joins_after {
            restore[start..stop].fill(true);
        } else if supported.len() >= 3 && supported.windows(2).any(|pair| pair[1] == pair[0] + 1) {
            let interval = if supported.len() > (stop - start) / 2 {
                start..stop
            } else {
                supported[0]..supported[supported.len() - 1] + 1
            };
            restore[interval].fill(true);
        }
    }

    // Splice well-supported interior updates before reconsidering endpoints.
    let support = UpdateSupport {
        groups: &groups,
        fresh_moves: &fresh_moves,
        protected: &protected,
        restore: &restore,
    };
    splice(timed, accepted, &support, false);
    splice(timed, accepted, &support, true);
}

fn remove_unreachable_holds(
    timed: &[TimedFix],
    accepted: &mut [bool],
    groups: &[std::ops::Range<usize>],
) -> Vec<bool> {
    // Evaluate each group against the same retained path, before mutating it.
    let mut rejected = vec![false; groups.len()];
    for (i, group) in groups.iter().enumerate() {
        if group.len() < 2 {
            continue;
        }
        let samples = &accepted[group.clone()];
        if samples.iter().all(|&keep| keep) || samples.iter().all(|&keep| !keep) {
            continue;
        }
        let before = i.checked_sub(1).map(|index| &groups[index]);
        let after = groups.get(i + 1);
        if before
            .into_iter()
            .chain(after)
            .any(|neighbor| !accepted[neighbor.clone()].iter().any(|&keep| keep))
        {
            continue;
        }
        let arrival = timed[group.start];
        let departure = timed[group.end - 1];
        let longest_gap = timed[group.clone()]
            .windows(2)
            .map(|pair| pair[1].seconds - pair[0].seconds + pair[1].tick)
            .fold(0.0, f64::max);
        let before = before.map(|range| timed[range.start]);
        let after = after.map(|range| timed[range.end - 1]);
        let mut detour = 0.0;
        let can_travel = before
            .map(|fix| (fix, arrival))
            .into_iter()
            .chain(after.map(|fix| (departure, fix)))
            .any(|(left, right)| {
                let time = longest_gap.max(right.seconds - left.seconds + right.tick);
                let distance = distance_m(left.fix.position, right.fix.position);
                detour += distance;
                distance <= time * MAX_GROUND_SPEED_M_S + DISTANCE_ROUNDOFF_M
            });
        if can_travel {
            continue;
        }
        if let (Some(before), Some(after)) = (before, after) {
            let available = (after.seconds - before.seconds + after.tick) * MAX_GROUND_SPEED_M_S;
            let direct = distance_m(before.fix.position, after.fix.position);
            if direct > available + DISTANCE_ROUNDOFF_M || detour <= available + DISTANCE_ROUNDOFF_M
            {
                continue;
            }
        }
        rejected[i] = true;
    }
    for (group, &reject) in groups.iter().zip(&rejected) {
        if reject {
            accepted[group.clone()].fill(false);
        }
    }
    rejected
}

struct UpdateSupport<'a> {
    groups: &'a [std::ops::Range<usize>],
    fresh_moves: &'a [bool],
    protected: &'a [bool],
    restore: &'a [bool],
}

fn splice(
    timed: &[TimedFix],
    accepted: &mut [bool],
    support: &UpdateSupport<'_>,
    allow_endpoints: bool,
) {
    let groups = support.groups;
    let mandatory = groups
        .iter()
        .map(|group| {
            group
                .clone()
                .find(|&index| accepted[index])
                .map(|index| timed[index])
        })
        .collect::<Vec<_>>();
    let mut anchors = mandatory.iter().copied().flatten();
    let mut following = anchors.next();
    let mut previous = None;
    let mut debt = 0.0;
    for (i, group) in groups.iter().enumerate() {
        let known = mandatory[i];
        let bracketed = previous.is_some()
            && following.is_some()
            && i >= 2
            && i + 2 < groups.len()
            && support.fresh_moves[i - 2..i + 2].iter().all(|&ok| ok);
        let two_sided =
            i > 0 && i + 1 < groups.len() && support.fresh_moves[i - 1] && support.fresh_moves[i];
        let mut arrival = known;
        if (two_sided || allow_endpoints)
            && (support.restore[i] || bracketed)
            && !support.protected[i]
            && debt <= DISTANCE_ROUNDOFF_M
        {
            // A late duplicate is never evidence that a rejected fresh update
            // really arrived. Leave time to reach an already retained fix.
            let end = if known.is_some() {
                group.end
            } else {
                group.start + 1
            };
            for index in group.start..end {
                let candidate = timed[index];
                if previous.is_some_and(|fix| travel_margin(fix, candidate) < -DISTANCE_ROUNDOFF_M)
                    || following
                        .is_some_and(|fix| travel_margin(candidate, fix) < -DISTANCE_ROUNDOFF_M)
                {
                    continue;
                }
                arrival = Some(candidate);
                accepted[index..group.end].fill(true);
                break;
            }
        }
        if let Some(arrival) = arrival {
            if let Some(previous) = previous {
                debt = (debt - travel_margin(previous, arrival)).max(0.0);
            }
            previous = Some(arrival);
        }
        if known.is_some() {
            following = anchors.next();
        }
    }
}

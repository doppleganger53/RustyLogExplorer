//! Replay one equipment period in time order. Only valid follow-ups call push.
use std::collections::VecDeque;

#[derive(Default)]
pub(super) struct Replay {
    readings: VecDeque<(f64, bool)>,
    pub opening: Option<usize>,
    pub recovery: usize,
    pub recovered: bool,
}

pub(super) fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_unstable_by(f64::total_cmp);
    let n = values.len();
    if n == 0 {
        None
    } else if n % 2 == 1 {
        Some(values[n / 2])
    } else {
        Some(values[n / 2 - 1].midpoint(values[n / 2]))
    }
}

impl Replay {
    pub fn hits(&self) -> usize {
        self.readings
            .iter()
            .rev()
            .take(5)
            .filter(|(_, hit)| *hit)
            .count()
    }

    pub fn recent(&self) -> Option<f64> {
        median(
            self.readings
                .iter()
                .rev()
                .take(5)
                .map(|(v, _)| *v)
                .collect(),
        )
    }

    pub fn previous(&self) -> Option<f64> {
        if self.readings.len() < 10 {
            return None;
        }
        median(self.readings.iter().take(5).map(|(v, _)| *v).collect())
    }

    pub fn push(&mut self, index: usize, value: f64, hit: bool, required: usize) {
        if self.readings.len() == 10 {
            self.readings.pop_front();
        }
        self.readings.push_back((value, hit));
        if self.recovered {
            self.opening = None;
            self.recovered = false;
            self.recovery = 0;
        }
        if self.opening.is_some() {
            self.recovery = if hit { 0 } else { self.recovery + 1 };
            self.recovered = self.recovery == 3;
        } else if self.hits() >= required {
            self.opening = Some(index);
        }
    }
}

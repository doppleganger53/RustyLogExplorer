use super::{micros, seconds, Input, Window};

// Use integral microsecond ranks. At exactly half the total weight, the
// lower median is the last value on the left, the upper is the first on the right.
fn rank(total: i64, high: bool) -> i64 {
    if high {
        total / 2 + 1
    } else {
        (total + 1) / 2
    }
}

pub(super) fn median(mut samples: Vec<(f64, i64)>, high: bool) -> Option<f64> {
    let mut target = rank(samples.iter().map(|(_, weight)| weight).sum(), high);
    samples.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    for (value, weight) in samples {
        target -= weight;
        if target <= 0 {
            return Some(value);
        }
    }
    None
}

// A Fenwick tree over the observed values lets the trailing window add,
// trim and select by elapsed weight without re-sorting at each endpoint.
struct Weights {
    values: Vec<f64>,
    index: Vec<usize>,
    tree: Vec<i64>,
}

impl Weights {
    fn new(values: &[f64], steps: &[i64]) -> Self {
        let mut rows: Vec<_> = (0..steps.len())
            .filter(|&i| steps[i] > 0 && values[i].is_finite())
            .collect();
        rows.sort_unstable_by(|&a, &b| values[a].total_cmp(&values[b]));
        let mut distinct = vec![];
        let mut index = vec![0; steps.len()];
        for row in rows {
            if distinct.last() != Some(&values[row]) {
                distinct.push(values[row]);
            }
            index[row] = distinct.len();
        }
        Self {
            tree: vec![0; distinct.len() + 1],
            index,
            values: distinct,
        }
    }

    fn add(&mut self, row: usize, delta: i64) {
        let mut i = self.index[row];
        debug_assert!(i > 0);
        while i < self.tree.len() {
            self.tree[i] += delta;
            i += i & i.wrapping_neg();
        }
    }

    fn select(&self, mut target: i64) -> f64 {
        let mut i = 0;
        let mut bit = self.tree.len().next_power_of_two() / 2;
        while bit > 0 {
            let next = i + bit;
            if next < self.tree.len() && self.tree[next] < target {
                i = next;
                target -= self.tree[i];
            }
            bit >>= 1;
        }
        self.values[i]
    }
}

impl Input<'_> {
    pub fn window(&self, values: &[f64], duration: f64, high: bool) -> Option<Window> {
        let width = micros(duration)?;
        if width == 0 || values.len() != self.times.len() {
            return None;
        }
        let mut weights = Weights::new(values, &self.steps);
        let mut best: Option<Window> = None;
        let (mut left, mut trimmed, mut total) = (0, 0, 0);
        for (i, &step) in self.steps.iter().enumerate() {
            let valid = step > 0 && values[i].is_finite();
            if valid {
                weights.add(i, step);
                total += step;
            }
            // A break drains the entire window. Otherwise remove just the
            // contribution before the exact cutoff, even inside a sample.
            let keep = if valid { width } else { 0 };
            while total > keep {
                let remove = (total - keep).min(self.steps[left] - trimmed);
                weights.add(left, -remove);
                total -= remove;
                trimmed += remove;
                if trimmed == self.steps[left] {
                    left += 1;
                    trimmed = 0;
                }
            }
            if !valid {
                left = i + 1;
            }
            if total == width {
                let value = weights.select(rank(width, high));
                if best.as_ref().is_none_or(|old| {
                    if high {
                        value > old.value
                    } else {
                        value < old.value
                    }
                }) {
                    let end = self.times[i + 1]?;
                    best = Some(Window {
                        value,
                        start: seconds(end - width),
                        end: seconds(end),
                        start_row: self.start + left,
                        end_row: self.start + i,
                        ..Window::default()
                    });
                }
            }
        }
        let mut result = best?;
        result.row = self.representative(values, &result)?;
        Some(result)
    }

    // Pick an actual recorded row from the winning window, including when
    // the first observation overlaps only part of its duration.
    fn representative(&self, values: &[f64], window: &Window) -> Option<usize> {
        (window.start_row..=window.end_row).find(|&row| values[row - self.start] == window.value)
    }

    pub fn median(&self, values: &[f64], high: bool) -> Option<f64> {
        let samples = values
            .iter()
            .copied()
            .zip(self.steps.iter().copied())
            .filter(|(value, step)| value.is_finite() && *step > 0)
            .collect();
        median(samples, high)
    }

    // Fixed edge or load-step interval. A missing start must never slide
    // the measurement to a later, more convenient part of the flight.
    pub fn range(&self, values: &[f64], start: f64, end: f64, high: bool) -> Option<Window> {
        let from = micros(start)?;
        let to = micros(end)?;
        if from >= to || values.len() != self.times.len() {
            return None;
        }
        let at = self
            .times
            .iter()
            .position(|t| t.is_some_and(|t| t >= from))?;
        let first = if self.times[at]? == from {
            at
        } else {
            at.checked_sub(1)?
        };
        if from == 0 && first != 0 {
            return None;
        }
        let mut samples = vec![];
        for (i, &value) in values.iter().enumerate().skip(first) {
            if !value.is_finite() || *self.steps.get(i)? == 0 {
                return None;
            }
            let next = self.times[i + 1]?;
            let weight = to.min(next) - from.max(self.times[i]?);
            samples.push((value, weight));
            if next >= to {
                let mut window = Window {
                    value: median(samples, high)?,
                    start: seconds(from),
                    end: seconds(to),
                    start_row: self.start + first,
                    end_row: self.start + i,
                    ..Window::default()
                };
                window.row = self.representative(values, &window)?;
                return Some(window);
            }
        }
        None
    }
}

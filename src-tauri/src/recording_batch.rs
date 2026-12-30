// Bound concurrent decodes by both file count and input size. Decoded
// channels and timestamps can take considerably more memory than the CSV.
pub(crate) const MAX_FILES: usize = 4;
pub(crate) const MAX_BYTES: u64 = 16 * 1024 * 1024;

/// Return the next prefix to decode, allowing an oversized file only by itself.
pub(crate) fn batch_len(sizes: impl Iterator<Item = u64>) -> usize {
    let mut remaining = MAX_BYTES;
    let mut count = 0;
    for size in sizes.take(MAX_FILES) {
        let Some(left) = remaining.checked_sub(size) else {
            return count.max(1);
        };
        remaining = left;
        count += 1;
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_concurrent_decodes_without_starving_large_recordings() {
        assert_eq!(batch_len(std::iter::empty()), 0);
        assert_eq!(batch_len(std::iter::repeat(0)), MAX_FILES);
        assert_eq!(batch_len([MAX_BYTES / 2, MAX_BYTES / 2, 1].into_iter()), 2);
        assert_eq!(batch_len([1, u64::MAX].into_iter()), 1);
        assert_eq!(batch_len([MAX_BYTES + 1, 0].into_iter()), 1);
    }
}

//! Batches never cross an aircraft or settings boundary. Only independent file
//! work leaves the coordinator. Ordered results keep duplicate priority stable.
use std::collections::VecDeque;
use std::fs::{File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use rayon::prelude::*;

use super::{cache, measure, open_recording, signature, stamp, Scan};
use crate::flight_detection::sha256;

const MAX_WORKERS: usize = 8;
const MAX_BYTES: u64 = 64 * 1024 * 1024;

#[cfg(test)]
thread_local! {
    static WORKERS: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(super) fn with_workers<T>(n: usize, f: impl FnOnce() -> T) -> T {
    struct Restore(Option<usize>);
    impl Drop for Restore {
        fn drop(&mut self) {
            WORKERS.set(self.0);
        }
    }
    let _restore = Restore(WORKERS.replace(Some(n)));
    f()
}

fn width(cpus: usize, files: usize) -> usize {
    cpus.min(files).clamp(1, MAX_WORKERS)
}

// A single larger file can still be processed, with no concurrent buffers.
fn batch_len(sizes: impl Iterator<Item = u64>) -> usize {
    let mut remaining = MAX_BYTES;
    sizes
        .map_while(|len| {
            remaining = remaining.checked_sub(len)?;
            Some(())
        })
        .count()
        .max(1)
}

pub(super) struct Pool(Option<rayon::ThreadPool>);

pub(super) struct Resolved {
    pub stamp: Option<String>,
    pub read: bool,
    pub result: Result<cache::Summary, String>,
}

struct Miss {
    index: usize,
    stamp: Option<String>,
    digest: String,
    bytes: Vec<u8>,
    copies: Vec<(usize, Option<String>)>,
}

struct Recording {
    index: usize,
    file: File,
    before: Metadata,
    stamp: Option<String>,
}

impl Recording {
    fn open(index: usize, path: &Path) -> io::Result<Self> {
        let file = open_recording(path)?;
        Ok(Self {
            index,
            before: file.metadata()?,
            stamp: stamp::signature(&file)?,
            file,
        })
    }

    fn read(&mut self, path: &Path) -> io::Result<Vec<u8>> {
        // Never let a growing file exceed its reservation. Compare against
        // the path again in case the original handle now refers to a backup.
        let len = usize::try_from(self.before.len()).map_err(io::Error::other)?;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(len).map_err(io::Error::other)?;
        bytes.resize(len, 0);
        self.file.read_exact(&mut bytes)?;
        let after = path.metadata()?;
        if self.before.len() != after.len()
            || self.before.modified().ok() != after.modified().ok()
            || self.stamp != signature(path)?
        {
            return Err(io::Error::other("Recording changed during read"));
        }
        Ok(bytes)
    }
}

impl Pool {
    pub(super) fn new(files: usize) -> Result<Self, String> {
        let cpus = std::thread::available_parallelism().map_or(1, usize::from);
        #[cfg(test)]
        let cpus = WORKERS.get().unwrap_or(cpus);
        let n = width(cpus, files);
        let pool = if n > 1 {
            Some(
                rayon::ThreadPoolBuilder::new()
                    .num_threads(n)
                    .build()
                    .map_err(|e| e.to_string())?,
            )
        } else {
            None
        };
        Ok(Self(pool))
    }

    pub(super) fn width(&self) -> usize {
        self.0
            .as_ref()
            .map_or(1, rayon::ThreadPool::current_num_threads)
    }

    pub(super) fn map<T: Send, R: Send>(
        &self,
        items: Vec<T>,
        f: impl Fn(T) -> R + Sync + Send,
    ) -> Vec<R> {
        debug_assert!(items.len() <= self.width());
        match &self.0 {
            Some(pool) if items.len() > 1 => {
                pool.install(|| items.into_par_iter().map(f).collect())
            }
            _ => items.into_iter().map(f).collect(),
        }
    }

    pub(super) fn resolve(
        &self,
        paths: &[PathBuf],
        previous: &[Option<&cache::Entry>],
        scan: Scan,
        analysis: &cache::Analysis<'_>,
        lease: &impl Fn() -> Result<File, String>,
        check: &impl Fn() -> Result<(), String>,
    ) -> Result<Vec<Resolved>, String> {
        let mut results = (0..paths.len()).map(|_| None).collect::<Vec<_>>();
        let mut pending = VecDeque::new();
        let opened = self.map(paths.iter().enumerate().collect(), |(index, path)| {
            Recording::open(index, path)
        });
        for (index, opened) in opened.into_iter().enumerate() {
            check()?;
            let source = match opened {
                Ok(source) => source,
                Err(error) => {
                    results[index] = Some(Resolved {
                        stamp: None,
                        read: false,
                        result: Err(error.to_string()),
                    });
                    continue;
                }
            };
            if let Some(old) = previous[index].filter(|old| {
                scan.reusable_stamp(old)
                    .is_some_and(|s| source.stamp.as_deref() == Some(s))
            }) {
                if let Some(hit) = analysis.cached(&old.digest)? {
                    results[index] = Some(Resolved {
                        stamp: source.stamp,
                        read: false,
                        result: Ok(hit),
                    });
                    continue;
                }
            }
            pending.push_back(source);
        }

        while !pending.is_empty() {
            let n = batch_len(pending.iter().map(|r| r.before.len()));
            let reads = {
                let _lease = lease()?;
                self.map(pending.drain(..n).collect(), |mut source| {
                    let bytes = source.read(&paths[source.index]);
                    (source.index, source.stamp, bytes)
                })
            };
            #[cfg(test)]
            super::READS.with_borrow_mut(|reads_log| {
                reads_log.extend(reads.iter().map(|(index, _, _)| paths[*index].clone()));
            });
            check()?;
            let hashed = self.map(reads, |(index, stamp, result)| {
                (index, stamp, result.map(|bytes| (sha256(&bytes), bytes)))
            });
            let mut misses = Vec::<Miss>::new();
            for (index, stamp, result) in hashed {
                check()?;
                let result = match result {
                    Err(error) => Err(error.to_string()),
                    Ok((digest, bytes)) => {
                        if let Some(first) = misses.iter_mut().find(|first| first.digest == digest)
                        {
                            first.copies.push((index, stamp));
                            continue;
                        }
                        // Full scans retry previously invalid recordings.
                        if let Some(hit) =
                            analysis.cached(&digest)?.filter(|hit| hit.flights.is_ok())
                        {
                            Ok(hit)
                        } else {
                            misses.push(Miss {
                                index,
                                stamp,
                                digest,
                                bytes,
                                copies: Vec::new(),
                            });
                            continue;
                        }
                    }
                };
                results[index] = Some(Resolved {
                    stamp,
                    read: true,
                    result,
                });
            }
            if misses.is_empty() {
                continue;
            }
            check()?;
            let (aircraft, policy, settings) =
                (analysis.aircraft, analysis.policy, analysis.settings);
            let measured = self.map(misses, |job| {
                let flights = measure::recording(
                    &paths[job.index],
                    aircraft,
                    policy,
                    &job.bytes,
                    &job.digest,
                    settings,
                );
                (job.index, job.stamp, job.digest, job.copies, flights)
            });
            for (index, stamp, digest, copies, flights) in measured {
                check()?;
                let summary = analysis.save(digest, flights)?;
                for (copy, stamp) in copies {
                    results[copy] = Some(Resolved {
                        stamp,
                        read: true,
                        result: Ok(cache::Summary {
                            digest: summary.digest.clone(),
                            flights: summary.flights.clone(),
                            reused: true,
                        }),
                    });
                }
                results[index] = Some(Resolved {
                    stamp,
                    read: true,
                    result: Ok(summary),
                });
            }
        }
        results
            .into_iter()
            .collect::<Option<_>>()
            .ok_or_else(|| "Incomplete recording batch".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jobs_scale_down_to_cpu_and_file_counts() {
        assert_eq!(width(1, 100), 1);
        assert_eq!(width(64, 2), 2);
        assert_eq!(width(64, 100), MAX_WORKERS);
        assert_eq!(width(0, 0), 1);
        with_workers(1, || assert!(Pool::new(100).unwrap().0.is_none()));
    }

    #[test]
    fn recording_buffers_fit_budget_or_run_alone() {
        for (sizes, expected) in [
            ([MAX_BYTES / 2, MAX_BYTES / 2, 1], 2),
            ([1, MAX_BYTES, 1], 1),
            ([MAX_BYTES + 1, 0, 1], 1),
            ([u64::MAX, 1, 2], 1),
            ([0, 1, 2], 3),
        ] {
            assert_eq!(batch_len(sizes.into_iter()), expected);
        }
    }

    #[test]
    fn growing_recording_cannot_exceed_reservation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.csv");
        std::fs::write(&path, b"abc").unwrap();
        let mut recording = Recording::open(0, &path).unwrap();
        std::fs::rename(&path, dir.path().join("backup")).unwrap();
        std::fs::write(&path, b"abcdef").unwrap();
        assert!(recording.read(&path).is_err());
    }
}

//! Batches never cross an aircraft or settings boundary. Only independent file
//! work leaves the coordinator. Ordered results keep duplicate priority stable.
use std::collections::VecDeque;
use std::fs::{File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use rayon::prelude::*;

use super::{cache, measure, open_recording, signature, stamp, Scan};
use crate::flight_detection::sha256;
use crate::recording_load::{Budget, Pass};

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

// A Rayon worker waiting for its join can pick up a long Library decode
// and delay a completed Trends batch. Keep its queue separate. Pass still
// divides the live CPU and memory budget across all active readers.
static TREND_WORKERS: LazyLock<Option<rayon::ThreadPool>> =
    LazyLock::new(|| rayon::ThreadPoolBuilder::new().build().ok());

pub(super) struct Pool(Pass);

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
    pub(super) fn new() -> Self {
        Self(Pass::start())
    }

    fn budget(&self) -> Budget {
        let budget = self.0.budget();
        #[cfg(test)]
        if let Some(workers) = WORKERS.get() {
            return Budget {
                workers: workers.max(1),
                ..budget
            };
        }
        budget
    }

    pub(super) fn batches<'a, T>(
        &'a self,
        mut items: &'a [T],
    ) -> impl Iterator<Item = &'a [T]> + 'a {
        std::iter::from_fn(move || {
            if items.is_empty() {
                return None;
            }
            let (batch, rest) = items.split_at(self.budget().workers.min(items.len()));
            items = rest;
            Some(batch)
        })
    }

    pub(super) fn map<T: Send, R: Send>(
        &self,
        items: Vec<T>,
        f: impl Fn(T) -> R + Sync + Send,
    ) -> Vec<R> {
        if items.len() > 1 {
            if let Some(pool) = TREND_WORKERS.as_ref() {
                return pool.install(|| items.into_par_iter().map(f).collect());
            }
        }
        items.into_iter().map(f).collect()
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
            let n = self
                .budget()
                .batch_len(pending.iter().map(|r| r.before.len()));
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
            // Keep file I/O and measurement outside the write transaction.
            // One commit per batch amortizes SQLite journal syncs.
            let tx = analysis
                .db
                .unchecked_transaction()
                .map_err(|e| e.to_string())?;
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
            check()?;
            tx.commit().map_err(|e| e.to_string())?;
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
    fn batches_recheck_width_and_keep_the_tail() {
        let pool = Pool::new();
        let input = [0; 33];
        let lengths = || pool.batches(&input).map(<[_]>::len).collect::<Vec<_>>();
        assert_eq!(with_workers(16, lengths), [16, 16, 1]);
        assert_eq!(with_workers(1, lengths), [1; 33]);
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

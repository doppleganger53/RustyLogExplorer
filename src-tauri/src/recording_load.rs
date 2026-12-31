//! Library summaries, site indexing and Trends share a resource budget. Split
//! current headroom between active passes and resample at batch boundaries.
use std::sync::atomic::{AtomicUsize, Ordering};

static PASSES: AtomicUsize = AtomicUsize::new(0);

pub(crate) struct Pass(());

impl Pass {
    pub(crate) fn start() -> Self {
        PASSES.fetch_add(1, Ordering::Relaxed);
        Self(())
    }

    pub(crate) fn budget(&self) -> Budget {
        let cpus = std::thread::available_parallelism().map_or(1, usize::from);
        let (capacity, ram) = resources(cpus);
        Budget::share(capacity, ram, PASSES.load(Ordering::Relaxed))
    }
}

impl Drop for Pass {
    fn drop(&mut self) {
        PASSES.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) struct Budget {
    pub workers: usize,
    pub bytes: u64,
}

impl Budget {
    fn share(capacity: usize, ram: u64, passes: usize) -> Self {
        // Budget for parsed columns, timestamps, detection and temporary
        // copies. This expansion estimate is not a limit on process memory.
        const EXPANSION: u64 = 16;
        Self {
            workers: capacity.div_ceil(passes).max(1),
            bytes: ram / EXPANSION / passes as u64,
        }
    }

    // Even under pressure one recording must make progress.
    pub fn batch_len(&self, sizes: impl Iterator<Item = u64>) -> usize {
        let mut remaining = self.bytes;
        let mut count = 0;
        for size in sizes.take(self.workers) {
            let Some(left) = remaining.checked_sub(size) else {
                return count.max(1);
            };
            remaining = left;
            count += 1;
        }
        count
    }
}

#[derive(Clone, Copy)]
struct Times {
    total: u64,
    idle: u64,
    process: u64,
}

impl Times {
    fn capacity(self, earlier: Self, cpus: usize) -> usize {
        // Count our own CPU time as reusable. Counting idle alone would
        // repeatedly throttle and ramp up during a CPU-bound scan.
        let total = self.total.saturating_sub(earlier.total);
        let free = self
            .idle
            .saturating_sub(earlier.idle)
            .saturating_add(self.process.saturating_sub(earlier.process));
        (free.min(total) * cpus as u64 / total.max(1)).max(1) as usize
    }
}

fn resources(cpus: usize) -> (usize, u64) {
    use std::{
        sync::Mutex,
        time::{Duration, Instant},
    };
    static LAST: Mutex<Option<(Instant, Times, usize)>> = Mutex::new(None);
    let Some(ram) = platform::available_ram() else {
        return (1, 0);
    };
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    if let Some((at, _, workers)) = *last {
        if now.duration_since(at) < Duration::from_millis(150) {
            return (workers.min(cpus), ram);
        }
    }
    let Some(current) = platform::times() else {
        return (1, ram);
    };
    let workers = match *last {
        Some((at, previous, _)) if now.duration_since(at) < Duration::from_secs(2) => {
            current.capacity(previous, cpus)
        }
        _ => cpus.div_ceil(2),
    };
    *last = Some((now, current, workers));
    (workers, ram)
}

#[cfg(windows)]
mod platform {
    use super::Times;
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::{
            SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
            Threading::{GetCurrentProcess, GetProcessTimes, GetSystemTimes},
        },
    };

    pub(super) fn available_ram() -> Option<u64> {
        let mut memory = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: the output buffer's size is set above.
        (unsafe { GlobalMemoryStatusEx(&mut memory) } != 0)
            .then_some(memory.ullAvailPhys.min(memory.ullAvailPageFile))
    }

    pub(super) fn times() -> Option<Times> {
        let [mut idle, mut kernel, mut user, mut start, mut end, mut pk, mut pu] =
            [FILETIME::default(); 7];
        // SAFETY: the current process pseudo-handle needs no cleanup.
        // Each output pointer refers to a separate, live FILETIME.
        unsafe {
            if GetSystemTimes(&mut idle, &mut kernel, &mut user) == 0
                || GetProcessTimes(GetCurrentProcess(), &mut start, &mut end, &mut pk, &mut pu) == 0
            {
                return None;
            }
        }
        let ticks = |t: FILETIME| u64::from(t.dwHighDateTime) << 32 | u64::from(t.dwLowDateTime);
        Some(Times {
            total: ticks(kernel) + ticks(user), // kernel already includes idle
            idle: ticks(idle),
            process: ticks(pk) + ticks(pu),
        })
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Times;
    use std::sync::OnceLock;

    #[allow(deprecated)] // libc still exposes the Mach entry point used by its host_statistics bindings.
    fn host() -> libc::host_t {
        // Retain one send right for the lifetime of the process.
        static HOST: OnceLock<libc::host_t> = OnceLock::new();
        *HOST.get_or_init(|| unsafe { libc::mach_host_self() })
    }

    pub(super) fn available_ram() -> Option<u64> {
        // SAFETY: the integer-only statistics struct and its word count
        // match the requested Mach flavor.
        unsafe {
            let mut vm: libc::vm_statistics64 = std::mem::zeroed();
            let mut count = libc::HOST_VM_INFO64_COUNT;
            let page = libc::sysconf(libc::_SC_PAGESIZE);
            if page <= 0
                || libc::host_statistics64(
                    host(),
                    libc::HOST_VM_INFO64,
                    (&raw mut vm).cast(),
                    &mut count,
                ) != libc::KERN_SUCCESS
            {
                return None;
            }
            Some((u64::from(vm.free_count) + u64::from(vm.inactive_count)) * page as u64)
        }
    }

    pub(super) fn times() -> Option<Times> {
        // SAFETY: each system call receives a correctly sized output
        // buffer. Convert process time to the same units as host ticks.
        unsafe {
            let mut cpu: libc::host_cpu_load_info = std::mem::zeroed();
            let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
            let mut process: libc::timespec = std::mem::zeroed();
            let hz = libc::sysconf(libc::_SC_CLK_TCK);
            if hz <= 0
                || libc::host_statistics(
                    host(),
                    libc::HOST_CPU_LOAD_INFO,
                    (&raw mut cpu).cast(),
                    &mut count,
                ) != libc::KERN_SUCCESS
                || libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, &mut process) != 0
            {
                return None;
            }
            Some(Times {
                total: cpu.cpu_ticks.into_iter().map(u64::from).sum(),
                idle: u64::from(cpu.cpu_ticks[libc::CPU_STATE_IDLE as usize]),
                process: process.tv_sec as u64 * hz as u64
                    + process.tv_nsec as u64 * hz as u64 / 1_000_000_000,
            })
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    pub(super) fn available_ram() -> Option<u64> {
        None
    }
    pub(super) fn times() -> Option<super::Times> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn native_resource_probes_return_live_counters() {
        assert!(platform::times().unwrap().total > 0);
        assert!(platform::available_ram().is_some());
    }

    #[test]
    fn cpu_headroom_excludes_other_processes_but_keeps_our_workers() {
        let start = Times {
            total: 100,
            idle: 20,
            process: 10,
        };
        let now = Times {
            total: 200,
            idle: 45,
            process: 60,
        };
        assert_eq!(now.capacity(start, 64), 48);
        assert_eq!(now.capacity(start, 1), 1);
        assert_eq!(start.capacity(start, 64), 1);
        assert_eq!(Times { idle: 120, ..now }.capacity(start, 64), 64);
    }

    #[test]
    fn pressure_and_other_passes_reduce_batches_without_fixed_ceilings() {
        let large = Budget::share(64, 16 << 30, 1);
        assert_eq!(large.batch_len(std::iter::repeat(8 << 20)), 64);
        let shared = Budget::share(64, 16 << 30, 2);
        assert_eq!(shared.batch_len(std::iter::repeat(8 << 20)), 32);
        let small = Budget::share(64, 32 << 20, 1);
        assert_eq!(small.batch_len([1 << 20, 1 << 20, 1].into_iter()), 2);
        assert_eq!(small.batch_len([u64::MAX, 1].into_iter()), 1);
        assert_eq!(small.batch_len(std::iter::empty()), 0);
        assert_eq!(Budget::share(1, 0, 1).batch_len([1, 1].into_iter()), 1);
    }
}

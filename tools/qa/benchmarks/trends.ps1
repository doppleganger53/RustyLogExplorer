#requires -Version 7.3
<#
Run from a Windows checkout with the release frontend built. Examples:
  ./tools/qa/benchmarks/trends.ps1 -Storage 'local NVMe, NTFS'
  ./tools/qa/benchmarks/trends.ps1 -Storage 'local SSD' -Files 256 -Rows 3600 -Workers 1,4,8

To include the unmodified algorithm, copy benchmark.rs into a separate base
checkout, declare #[cfg(test)] mod benchmark; in session.rs, and add to feed.rs:
  #[cfg(test)]
  pub(super) fn with_workers<T>(n: usize, f: impl FnOnce() -> T) -> T {
      assert_eq!(n, 1); f()
  }
Build that checkout's release test as below with a separate target directory.
Pass -BaselineExecutable <test.exe> -BaselineRevision <SHA> here to interleave
it with the candidate(s). For stock alone run in that checkout with -Workers 1.

The clock covers TrendSession::refresh including scheduling and publication,
excluding setup, process startup, IPC and rendering. The peak is the entire
test process through refresh, before fingerprinting. Use storage with stable
file stamps. The runner fails if the cache counters or public snapshots differ
within a workload. Fingerprints include temporary roots and only compare within
one invocation. Save the JSON output for revision, machine and timing evidence.
#>
param(
    [Parameter(Mandatory)][string]$Storage,
    [ValidateRange(2, 100000)][int]$Files = 96,
    [ValidateRange(240, 86400)][int]$Rows = 900,
    [ValidateRange(5, 1000)][int]$Trials = 5,
    [ValidateRange(1, 8)][int[]]$Workers = @(1, 8),
    [string]$Executable,
    [string]$BaselineExecutable,
    [string]$BaselineRevision
)

$ErrorActionPreference = 'Stop'
$repo = Resolve-Path "$PSScriptRoot/../../.."
if ([bool]$BaselineExecutable -ne [bool]$BaselineRevision) {
    throw 'Supply both -BaselineExecutable and -BaselineRevision.'
}
if (!$Executable) {
    $build = cargo test --manifest-path "$repo/src-tauri/Cargo.toml" --release --locked --features custom-protocol --no-run --message-format=json
    if ($LASTEXITCODE) { throw 'Release build failed.' }
    $Executable = ($build | ConvertFrom-Json | Where-Object {
        $_.executable -and $_.profile.test -and $_.target.name -eq 'rusty-log-explorer'
    }).executable
}
$revision = git -C $repo rev-parse HEAD
if ($LASTEXITCODE) { throw 'Could not identify checkout.' }
$configs = @(
    if ($BaselineExecutable) {
        @{name='stock'; binary=$BaselineExecutable; workers=1; revision=$BaselineRevision}
    }
    foreach ($n in $Workers) {
        @{name="workers-$n"; binary=$Executable; workers=$n; revision=$revision}
    }
)
foreach ($config in $configs) {
    $config.binary = (Resolve-Path -LiteralPath $config.binary).Path
    $config.sha256 = (Get-FileHash -LiteralPath $config.binary).Hash
    $config.batchCap = [Math]::Min($Files, $config.workers)
}

function Invoke-TrendTrial($config, $workload) {
    $info = [Diagnostics.ProcessStartInfo]::new($config.binary,
        '--ignored --exact flight_logs::trends::session::benchmark::trend_refresh_benchmark --nocapture --test-threads=1')
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.Environment['RLE_TREND_DIR'] = $fixture.FullName
    $info.Environment['RLE_TREND_FILES'] = "$Files"
    $info.Environment['RLE_TREND_ROWS'] = "$Rows"
    $info.Environment['RLE_TREND_WORKERS'] = "$($config.workers)"
    $info.Environment['RLE_TREND_CASE'] = $workload
    $process = [Diagnostics.Process]::Start($info)
    try {
        $peak = $null
        $result = $null
        while ($null -ne ($line = $process.StandardOutput.ReadLine())) {
            if ($line -match 'TREND_PEAK$') {
                $process.Refresh()
                $peak = $process.PeakWorkingSet64
                $process.StandardInput.WriteLine()
            }
            if ($line -match 'TREND_RESULT (.+)$') { $result = $Matches[1] | ConvertFrom-Json }
        }
        $process.WaitForExit()
        if ($process.ExitCode) { throw "Test failed on $workload ($($config.name))." }
        if ($workload -eq 'setup') { return }
        if (!$peak -or !$result) { throw "Missing benchmark result for $workload." }
        $result | Add-Member peakBytes $peak
        $result | Add-Member configuration $config.name
        return $result
    } finally {
        $process.StandardInput.Close()
        $process.Dispose()
    }
}

$fixture = [IO.Directory]::CreateTempSubdirectory('trends-')
try {
    Invoke-TrendTrial $configs[0] 'setup'
    $cases = foreach ($workload in 'full', 'rebuild', 'unchanged', 'add') {
        $digest = $null
        $runs = for ($round = 0; $round -le $Trials; $round++) {
            $order = $configs.Clone()
            if ($round % 2 -eq 0) { [array]::Reverse($order) }
            foreach ($config in $order) {
                $result = Invoke-TrendTrial $config $workload
                $digest ??= $result.snapshot
                if ($digest -ne $result.snapshot) { throw "$workload snapshot mismatch." }
                $result | Add-Member round $round
                $result
            }
        }
        $summary = foreach ($config in $configs) {
            $measured = $runs | Where-Object { $_.round -gt 0 -and $_.configuration -eq $config.name }
            $times = $measured.milliseconds | Sort-Object
            $median = ($times[[Math]::Floor(($Trials-1)/2)] + $times[[Math]::Floor($Trials/2)]) / 2
            [ordered]@{configuration=$config.name; medianMs=$median; minMs=$times[0]; maxMs=$times[-1]
                peakBytes=($measured.peakBytes | Measure-Object -Maximum).Maximum}
        }
        [ordered]@{workload=$workload; summary=@($summary); warmup=@($runs | Where-Object round -eq 0)
            trials=@($runs | Where-Object round -gt 0)}
    }
    [ordered]@{
        checkout=$revision; dirty=[bool](git -C $repo status --porcelain)
        cpu=(Get-CimInstance Win32_Processor).Name; logicalProcessors=[Environment]::ProcessorCount
        ramBytes=(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
        storage=$Storage; files=$Files; rowsPerFile=$Rows
        configurations=@($configs | Select-Object name,revision,sha256,workers,batchCap)
        cases=$cases
    } | ConvertTo-Json -Depth 8
} finally {
    $fixture.Delete($true)
}

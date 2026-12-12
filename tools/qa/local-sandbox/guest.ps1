# Guest entry point for Windows Sandbox only. Never run the app on the host.
$ErrorActionPreference = 'Stop'
if ([Environment]::UserName -ne 'WDAGUtilityAccount' -or $PSScriptRoot -ne 'C:\RleInput') {
    throw 'This launcher only runs inside Windows Sandbox.'
}
$inbox = 'C:\RleInput'
$outbox = 'C:\RleOutput'
$work = 'C:\RleWork'
$run = Get-Content -Raw -LiteralPath "$inbox\run.json" | ConvertFrom-Json
$log = "$outbox\guest.log"
$state = [ordered]@{ id=$run.id; suite=$run.suite; status='failed'; step='startup'; sha256=$null; error=$null }
function Write-Stage([string] $Name) {
    $state.step = $Name
    Add-Content -LiteralPath $log -Value ("{0:u} {1}" -f [datetime]::UtcNow, $Name) -Encoding UTF8
}
function Get-RuntimeVersion {
    foreach ($hive in 'HKLM:\Software\WOW6432Node','HKCU:\Software') {
        $key = "$hive\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
        $v = (Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction SilentlyContinue).pv
        if ($v -and $v -ne '0.0.0.0') { return $v }
    }
}
try {
    Write-Stage 'Check guest session'
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltinRole]::Administrator)) {
        throw 'The disposable session needs administrator rights for the test-only WebView2 policy.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Write-Stage 'Verify staged files'
    if (Test-Path -LiteralPath $work) { throw 'Expected a fresh sandbox.' }
    if ((Get-FileHash -LiteralPath "$inbox\payload.zip").Hash -ne $run.payload) { throw 'Unexpected payload digest.' }
    [IO.Compression.ZipFile]::ExtractToDirectory("$inbox\payload.zip", $work)
    Set-Location -LiteralPath $work
    $exe = "$work\app\rusty-log-explorer.exe"
    $state.sha256 = (Get-FileHash -LiteralPath $exe).Hash
    if ($state.sha256 -ne $run.sha256) { throw 'Unexpected executable digest.' }
    $state.webview = Get-RuntimeVersion
    if (!$state.webview) {
        throw 'WebView2 is missing from the Sandbox image. Use an updated Windows Sandbox with WebView2.'
    }
    # A restarted app no longer owns the previous picker's input. Permit it to take
    # focus in this disposable session only (SPI_SETFOREGROUNDLOCKTIMEOUT, no profile write).
    Add-Type -Name Desktop -Namespace SandboxQA -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SystemParametersInfo(uint action, uint param, System.IntPtr value, uint flags);
'@
    if (![SandboxQA.Desktop]::SystemParametersInfo(0x2001, 0, [IntPtr]::Zero, 0)) {
        throw 'Could not prepare guest window focus for native picker checks.'
    }
    $env:RLE_SANDBOX_RUN = $run.id
    $env:RUNNER_TEMP = $work
    $env:PATH = "$work;$env:PATH"
    $inputs = "$work\inputs"
    $results = "$work\results"
    New-Item -ItemType Directory -Path $results | Out-Null
    if ($run.suite -eq 'library') {
        Write-Stage 'Create synthetic library and legacy database'
        [IO.Compression.ZipFile]::ExtractToDirectory("$work\python.zip","$work\python")
        & "$work\python\python.exe" -B tools\qa\library\fixtures.py $inputs
        if ($LASTEXITCODE) { throw "Fixture creation failed ($LASTEXITCODE)" }
        $entry = 'tools\qa\library\check.mjs'
    } elseif ($run.suite -eq 'smoke') {
        $entry = 'smoke.mjs'
    } else { throw 'Unknown test suite' }
    Write-Stage "Run $entry"
    $test = Start-Process -FilePath "$work\node.exe" -WorkingDirectory $work -WindowStyle Hidden -PassThru -Wait -ArgumentList @(
        $entry, $exe, $inputs, $results, "local-$($run.checkout)"
    ) -RedirectStandardOutput "$outbox\stdout.log" -RedirectStandardError "$outbox\stderr.log"
    $state.exitCode = $test.ExitCode
    if ($test.ExitCode -ne 0) { throw "Test failed ($($test.ExitCode)). Check stderr.log." }
    if (!(Test-Path -LiteralPath "$results\$($run.suite).json")) { throw 'Missing test evidence.' }
    $state.status = 'passed'
} catch {
    $state.error = "$_ $($_.ScriptStackTrace)"
    Add-Content -LiteralPath $log -Encoding UTF8 -Value $state.error
} finally {
    try {
        if ($results -and (Test-Path -LiteralPath $results)) {
            Get-ChildItem -LiteralPath $results -File | Where-Object { $_.Extension -in '.json','.txt','.png' } |
                Copy-Item -Destination $outbox
        }
    } catch { $state.status='failed'; $state.error="Could not export results: $_" }
    $state | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath "$outbox\result.tmp"
    Rename-Item -LiteralPath "$outbox\result.tmp" -NewName 'result.json'
}

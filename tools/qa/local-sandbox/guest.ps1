# Guest entry point for Windows Sandbox only. Never run the app on the host.
param(
    [string] $RunId,
    [string] $PayloadSha256,
    [string] $TrustedBuildSha256,
    [string] $HostComputer
)

$ErrorActionPreference = 'Stop'
if ([Environment]::UserName -ne 'WDAGUtilityAccount' -or $PSScriptRoot -ne 'C:\RleInput') {
    throw 'This launcher only runs inside Windows Sandbox.'
}
$inbox = 'C:\RleInput'
$outbox = 'C:\RleOutput'
$work = 'C:\RleWork'
$run = Get-Content -Raw -LiteralPath "$inbox\run.json" | ConvertFrom-Json
$trusted = $PSBoundParameters.ContainsKey('TrustedBuildSha256')
$policyKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy'
$policyName = 'VerifiedAndReputablePolicyState'
$log = "$outbox\guest.log"
$state = [ordered]@{ id=$run.id; suite=$run.suite; status='failed'; step='startup'; sha256=$null; error=$null }
function Write-Stage([string] $Name) {
    $state.step = $Name
    Add-Content -LiteralPath $log -Value ("{0:u} {1}" -f [datetime]::UtcNow, $Name) -Encoding UTF8
}
function Initialize-GuestWebView {
    $roots = [ordered]@{
        'HKLM:\Software\WOW6432Node' = [Environment]::GetFolderPath('ProgramFilesX86')
        'HKCU:\Software' = $env:LOCALAPPDATA
    }
    $versionPattern = '\A[0-9]+(?:\.[0-9]+){3}\z'
    $stale = $null
    foreach ($hive in $roots.Keys) {
        $key = "$hive\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
        $v = (Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction SilentlyContinue).pv
        if ($v -notmatch $versionPattern -or !($v -as [version]) -or $v -eq '0.0.0.0') { continue }
        $root = Join-Path $roots[$hive] 'Microsoft\EdgeWebView\Application'
        if (Test-Path -LiteralPath "$root\$v\msedgewebview2.exe" -PathType Leaf) { return $v }
        if ($hive -like 'HKLM:*') { $stale = $v; $machineRoot = $root }
    }
    if (!$stale) { throw 'No usable WebView2 registration. Use an updated Windows Sandbox image.' }

    # Some Sandbox images retain an older machine registration after a runtime update.
    $state.registeredWebview = $stale
    $candidate = Get-ChildItem -LiteralPath $machineRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Name -match $versionPattern -and ($_.Name -as [version]) -and $_.Name -ne '0.0.0.0' -and
            (Test-Path -LiteralPath "$($_.FullName)\msedgewebview2.exe" -PathType Leaf)
        } | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    if (!$candidate) { throw "WebView2 $stale is missing and no installed machine runtime was found. Update the Sandbox image." }
    $app = 'rusty-log-explorer.exe'
    $policy = 'Software\Policies\Microsoft\Edge\WebView2\BrowserExecutableFolder'
    foreach ($path in "HKCU:\$policy","HKLM:\$policy") {
        if (Test-Path -LiteralPath $path) {
            $names = (Get-Item -LiteralPath $path).Property
            if ($names -contains $app -or $names -contains '*') {
                throw "Existing WebView2 BrowserExecutableFolder policy for $app in the guest."
            }
        }
    }
    $path = "HKLM:\$policy"
    if (!(Test-Path -LiteralPath $path)) { New-Item -Path $path -Force | Out-Null }
    New-ItemProperty -LiteralPath $path -Name $app -PropertyType String -Value $candidate.FullName | Out-Null
    Write-Stage "Registered WebView2 $stale is missing. Using $($candidate.Name) for $app"
    return $candidate.Name
}
try {
    Write-Stage 'Check guest session'
    if ($RunId -notmatch '\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z' -or $RunId -ne $run.id -or
        $PayloadSha256 -notmatch '\A[0-9a-f]{64}\z' -or $PayloadSha256 -ne $run.payload -or
        $run.suite -notin 'smoke','library','models') {
        throw 'The staged manifest differs from the Sandbox launch arguments.'
    }
    if ($trusted) {
        $state.guestName = [Environment]::MachineName
        if ($HostComputer -notmatch '\A[A-Za-z0-9][A-Za-z0-9-]{0,62}\z' -or !$state.guestName -or
            $state.guestName -eq $HostComputer -or $TrustedBuildSha256 -notmatch '\A[0-9a-f]{64}\z' -or
            $TrustedBuildSha256 -ne $run.trustedBuildSha256 -or $TrustedBuildSha256 -ne $run.sha256) {
            throw 'Unexpected computer or trusted-build authorization.'
        }
    } elseif ($PSBoundParameters.ContainsKey('HostComputer') -or $run.PSObject.Properties['trustedBuildSha256']) {
        throw 'Missing explicit trusted-build authorization.'
    }
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltinRole]::Administrator)) {
        throw 'The disposable session needs administrator rights for the test-only WebView2 policy.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Write-Stage 'Verify staged files'
    if (Test-Path -LiteralPath $work) { throw 'Expected a fresh sandbox.' }
    $state.payloadSha256 = (Get-FileHash -LiteralPath "$inbox\payload.zip").Hash.ToLowerInvariant()
    if ($state.payloadSha256 -ne $PayloadSha256) { throw 'Unexpected payload digest.' }
    [IO.Compression.ZipFile]::ExtractToDirectory("$inbox\payload.zip", $work)
    Set-Location -LiteralPath $work
    $exe = "$work\app\rusty-log-explorer.exe"
    $state.sha256 = (Get-FileHash -LiteralPath $exe).Hash
    if ($state.sha256 -ne $run.sha256) { throw 'Unexpected executable digest.' }
    $state.webview = Initialize-GuestWebView
    if ($trusted) {
        Write-Stage 'Check trusted-build isolation'
        if ($state.sha256 -ne $TrustedBuildSha256) { throw 'The executable is not the authorized build.' }
        $state.trustedBuildSha256 = $TrustedBuildSha256.ToLowerInvariant()
        $state.routes = @(Get-NetRoute -ErrorAction Stop | Where-Object {
            $_.DestinationPrefix -in '0.0.0.0/0','::/0'
        }).Count
        if ($state.routes -ne 0) { throw 'The guest has a default network route.' }
        try {
            # Request write access without changing the file. An explicit access
            # denied or write-protected error establishes the mapped input guard.
            $file = [IO.File]::Open("$inbox\payload.zip", 'Open', 'Write', 'ReadWrite')
            $file.Dispose()
        } catch {
            $reason = $_.Exception.InnerException
            if (!$reason -or ($reason.HResult -band 0xffff) -notin 5,19) { throw }
            $state.inputsReadOnly = $true
        }
        if (!$state.inputsReadOnly) { throw 'The guest input mapping permits write access.' }
        Write-Stage 'Turn off Smart App Control in this disposable guest'
        $state.initialPolicy = Get-ItemPropertyValue -LiteralPath $policyKey -Name $policyName
        Add-Content -LiteralPath $log -Encoding UTF8 -Value "Initial Smart App Control state: $($state.initialPolicy)"
        if ($state.initialPolicy -ne 1) { throw 'Expected Smart App Control to be enforcing in a fresh guest.' }
        Set-ItemProperty -LiteralPath $policyKey -Name $policyName -Value 0
        $state.immediatePolicy = Get-ItemPropertyValue -LiteralPath $policyKey -Name $policyName
        $refresh = (& "$env:windir\System32\CiTool.exe" -r -json | Out-String).Trim()
        $state.policyRefreshExitCode = $LASTEXITCODE
        $state.policyRefresh = $refresh | ConvertFrom-Json
        if ($state.immediatePolicy -ne 0 -or $state.policyRefreshExitCode -ne 0 -or
            $state.policyRefresh.OperationResult -ne 0) {
            throw 'Smart App Control policy refresh failed.'
        }
        Start-Sleep -Seconds 2
        $state.preLaunchPolicy = Get-ItemPropertyValue -LiteralPath $policyKey -Name $policyName
        if ($state.preLaunchPolicy -ne 0) { throw 'Smart App Control did not stay off in the guest.' }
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
    $arguments = @($exe, $inputs, $results, "local-$($run.checkout)")
    if ($run.suite -eq 'library') {
        Write-Stage 'Create synthetic library and legacy database'
        [IO.Compression.ZipFile]::ExtractToDirectory("$work\python.zip","$work\python")
        & "$work\python\python.exe" -B tools\qa\library\fixtures.py $inputs
        if ($LASTEXITCODE) { throw "Fixture creation failed ($LASTEXITCODE)" }
        $entry = 'tools\qa\library\check.mjs'
    } elseif ($run.suite -eq 'models') {
        Write-Stage 'Prepare Python for synthetic Models checks'
        [IO.Compression.ZipFile]::ExtractToDirectory("$work\python.zip","$work\python")
        $env:PATH = "$work\python;$env:PATH"
        $entry = 'tools\qa\models\check.mjs'
        $arguments = @($exe, $results, "local-$($run.checkout)")
    } elseif ($run.suite -eq 'smoke') {
        $entry = 'smoke.mjs'
    } else { throw 'Unknown test suite' }
    Write-Stage "Run $entry"
    $test = Start-Process -FilePath "$work\node.exe" -WorkingDirectory $work -WindowStyle Hidden -PassThru -Wait `
        -ArgumentList (@($entry) + $arguments) -RedirectStandardOutput "$outbox\stdout.log" -RedirectStandardError "$outbox\stderr.log"
    $state.exitCode = $test.ExitCode
    if ($test.ExitCode -ne 0) { throw "Test failed ($($test.ExitCode)). Check stderr.log." }
    if (!(Test-Path -LiteralPath "$results\$($run.suite).json")) { throw 'Missing test evidence.' }
    $state.status = 'passed'
} catch {
    $state.error = "$_ $($_.ScriptStackTrace)"
    Add-Content -LiteralPath $log -Encoding UTF8 -Value $state.error
} finally {
    if ($state.Contains('initialPolicy')) {
        try {
            $state.finalPolicy = Get-ItemPropertyValue -LiteralPath $policyKey -Name $policyName
            Add-Content -LiteralPath $log -Encoding UTF8 -Value "Final Smart App Control state: $($state.finalPolicy)"
            if ($state.status -eq 'passed' -and $state.finalPolicy -ne 0) {
                throw 'Unexpected final Smart App Control state.'
            }
        } catch { $state.status='failed'; $state.error="Could not verify final guest policy: $_" }
    }
    try {
        if ($results -and (Test-Path -LiteralPath $results)) {
            Get-ChildItem -LiteralPath $results -File | Where-Object { $_.Extension -in '.json','.txt','.png' } |
                Copy-Item -Destination $outbox
        }
    } catch { $state.status='failed'; $state.error="Could not export results: $_" }
    $state | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath "$outbox\result.tmp"
    Rename-Item -LiteralPath "$outbox\result.tmp" -NewName 'result.json'
}

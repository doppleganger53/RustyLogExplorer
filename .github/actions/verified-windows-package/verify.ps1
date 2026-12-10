param(
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]*$')][string]$BuildRunId,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$BuildSha,
    [Parameter(Mandatory)][string]$EvidenceDirectory
)

$ErrorActionPreference = 'Stop'
$api = "$env:GITHUB_API_URL/repos/$env:GITHUB_REPOSITORY/actions"
$headers = @{
    Authorization = "Bearer $env:GH_TOKEN"
    Accept = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
}
$workflowPath = '.github/workflows/windows.yml'
$artifactName = 'RustyLogExplorer-Windows-x64'
$desktopRun = Invoke-RestMethod "$api/runs/$BuildRunId" -Headers $headers
if ([string]$desktopRun.id -cne $BuildRunId -or $desktopRun.path -cne $workflowPath -or
    $desktopRun.status -cne 'completed' -or $desktopRun.conclusion -cne 'success' -or
    $desktopRun.repository.full_name -ine $env:GITHUB_REPOSITORY -or
    $desktopRun.head_repository.full_name -ine $env:GITHUB_REPOSITORY -or
    $desktopRun.event -cnotin @('push', 'pull_request')) {
    throw "Run $BuildRunId is not a successful Windows CI build from $env:GITHUB_REPOSITORY."
}

$artifacts = Invoke-RestMethod "$api/runs/$BuildRunId/artifacts?name=$artifactName" -Headers $headers
$matchesByName = @($artifacts.artifacts | Where-Object name -CEQ $artifactName)
if ($matchesByName.Count -ne 1) { throw "Run $BuildRunId must contain exactly one $artifactName artifact." }
$artifact = $matchesByName[0]
if ($artifact.id -lt 1 -or $artifact.expired -ne $false -or $artifact.digest -cnotmatch '^sha256:[0-9a-f]{64}$' -or
    $artifact.workflow_run.id -ne $desktopRun.id -or $artifact.workflow_run.head_sha -cne $desktopRun.head_sha -or
    $artifact.workflow_run.repository_id -ne $desktopRun.repository.id -or
    $artifact.workflow_run.head_repository_id -ne $desktopRun.head_repository.id) {
    throw "Artifact $($artifact.id) does not match the selected Windows CI run."
}

# A rerun of downstream jobs can retain the package from an earlier successful
# desktop attempt. Find the upload window for this artifact across attempts.
$created = [datetimeoffset]$artifact.created_at
$jobs = Invoke-RestMethod "$api/runs/$BuildRunId/jobs?filter=all&per_page=100" -Headers $headers
$candidates = @($jobs.jobs | Where-Object {
    $_.name -ceq 'desktop' -and $_.conclusion -ceq 'success' -and ($_.labels -like 'windows-*') -and
    ($_.steps | Where-Object {
        $_.name -ceq 'Save Windows installer and executable' -and $_.conclusion -ceq 'success' -and
        [datetimeoffset]$_.started_at -le $created -and $created -le [datetimeoffset]$_.completed_at
    })
} | Sort-Object run_attempt, id)

$scratch = New-Item -ItemType Directory (Join-Path $env:RUNNER_TEMP "m6-package-$([guid]::NewGuid())")
$logPath = Join-Path $scratch.FullName 'desktop.log'
$loggedUpload = "Artifact $artifactName.zip successfully finalized. Artifact ID $($artifact.id)"
$loggedDigest = "SHA256 digest of uploaded artifact zip is $($artifact.digest.Substring(7))"
$desktop = $null
# GitHub can mirror the original job and log under later downstream attempts.
# Use the earliest job whose log identifies this immutable artifact.
foreach ($candidate in $candidates) {
    Invoke-WebRequest "$api/jobs/$($candidate.id)/logs" -Headers $headers -OutFile $logPath
    $desktopLog = Get-Content -LiteralPath $logPath -Raw
    if ($desktopLog -cmatch ([regex]::Escape($loggedUpload) + '\r?\n') -and $desktopLog.Contains($loggedDigest)) {
        $desktop = $candidate
        break
    }
}
if (!$desktop) {
    throw "Run $BuildRunId has no successful Windows desktop job that identifies artifact $($artifact.id) and its digest."
}
# REST run and artifact summaries report the PR head. Check the actual checkout
# printed by actions/checkout, which reports the merge revision for PR builds.
$checkout = @([regex]::Matches($desktopLog,
    '(?m)^\S+Z \[command\][^\r\n]+git\.exe"? log -1 --format=%H\r?\n\S+Z ([0-9a-f]{40})\r?$'))
if ($checkout.Count -ne 1) { throw "The Windows desktop log does not identify exactly one checkout SHA." }
$actualSha = $checkout[0].Groups[1].Value
if ($actualSha -ine $BuildSha -or ($desktopRun.event -ceq 'push' -and $actualSha -cne $desktopRun.head_sha)) {
    throw "Expected Windows build SHA $BuildSha but the desktop job checked out $actualSha."
}

$archive = Join-Path $scratch.FullName 'package.zip'
Invoke-WebRequest "$api/artifacts/$($artifact.id)/zip" -Headers $headers -OutFile $archive
function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
$archiveSha = Get-Sha256 $archive
if ("sha256:$archiveSha" -cne $artifact.digest) { throw "Artifact $($artifact.id) archive SHA-256 mismatch." }

$package = Join-Path $scratch.FullName 'package'
Expand-Archive -LiteralPath $archive -DestinationPath $package
$installers = @(Get-ChildItem -Path "$package/bundle/nsis/*.exe" -File)
if ($installers.Count -ne 1) { throw "Expected a single NSIS installer in the verified archive." }
$installer = $installers[0]
$standalone = Get-Item -LiteralPath "$package/rusty-log-explorer.exe"
$extracted = Join-Path $scratch.FullName 'nsis'
& "$env:ProgramFiles/7-Zip/7z.exe" x -y "-o$extracted" $installer.FullName | Out-Host
if ($LASTEXITCODE) { throw "7-Zip could not extract the verified NSIS installer." }
$payload = Get-Item -LiteralPath "$extracted/rusty-log-explorer.exe"
$harnessSha = (git rev-parse HEAD).Trim()
if ($LASTEXITCODE -or $harnessSha -cne $env:GITHUB_SHA) { throw "The harness checkout SHA does not match the Actions revision." }

$provenance = [ordered]@{
    harnessSha = $harnessSha
    buildSha = $actualSha
    repository = $desktopRun.repository.full_name
    workflow = $workflowPath
    workflowId = $desktopRun.workflow_id
    runId = $desktopRun.id
    runAttempt = $desktop.run_attempt
    desktopJobId = $desktop.id
    event = $desktopRun.event
    runHeadSha = $desktopRun.head_sha
    artifact = @{ id = $artifact.id; name = $artifact.name; archiveSha256 = $archiveSha }
    installer = @{ name = $installer.Name; sha256 = Get-Sha256 $installer.FullName }
    standaloneExecutable = @{ name = $standalone.Name; sha256 = Get-Sha256 $standalone.FullName }
    extractedExecutable = @{ name = $payload.Name; sha256 = Get-Sha256 $payload.FullName }
}
New-Item -ItemType Directory -Force $EvidenceDirectory | Out-Null
$provenance | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'package-provenance.json')
@(
    "build-sha=$actualSha"
    "installer=$($installer.FullName)"
    "executable=$($payload.FullName)"
) | Add-Content -LiteralPath $env:GITHUB_OUTPUT

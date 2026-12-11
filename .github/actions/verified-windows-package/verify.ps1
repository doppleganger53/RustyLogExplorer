param(
    [Parameter(Mandatory)][ValidatePattern('^[1-9][0-9]*$')][string]$BuildRunId,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$BuildSha,
    [Parameter(Mandatory)][string]$EvidenceDirectory
)

$ErrorActionPreference = 'Stop'
$repoApi = "$env:GITHUB_API_URL/repos/$env:GITHUB_REPOSITORY"
$api = "$repoApi/actions"
$headers = @{
    Authorization = "Bearer $env:GH_TOKEN"
    Accept = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
}
$workflowPath = '.github/workflows/windows.yml'
$desktopRun = Invoke-RestMethod "$api/runs/$BuildRunId" -Headers $headers
if ([string]$desktopRun.id -cne $BuildRunId -or $desktopRun.path -cne $workflowPath -or
    $desktopRun.status -cne 'completed' -or $desktopRun.conclusion -cne 'success' -or
    $desktopRun.repository.full_name -ine $env:GITHUB_REPOSITORY -or
    $desktopRun.head_repository.full_name -ine $env:GITHUB_REPOSITORY -or
    $desktopRun.event -cnotin @('push', 'pull_request')) {
    throw "Run $BuildRunId is not a successful Windows CI build from $env:GITHUB_REPOSITORY."
}

$artifacts = Invoke-RestMethod "$api/runs/$BuildRunId/artifacts?per_page=100" -Headers $headers
$artifact = $artifacts.artifacts | Where-Object {
    $_.name -cmatch '^RustyLogExplorer-Windows-x64-ci-[1-9][0-9]*$' -and $_.expired -eq $false
} | Sort-Object id -Descending | Select-Object -First 1
if (!$artifact) { throw "Run $BuildRunId has no retained Windows CI package with a provenance receipt." }
if ($artifact.id -lt 1 -or $artifact.digest -cnotmatch '^sha256:[0-9a-f]{64}$' -or
    $artifact.workflow_run.id -ne $desktopRun.id -or $artifact.workflow_run.head_sha -cne $desktopRun.head_sha -or
    $artifact.workflow_run.repository_id -ne $desktopRun.repository.id -or
    $artifact.workflow_run.head_repository_id -ne $desktopRun.head_repository.id) {
    throw "Artifact $($artifact.id) does not match the selected Windows CI run."
}

$attempt = [int]($artifact.name -split '-ci-')[-1]
$created = [datetimeoffset]$artifact.created_at
$jobs = Invoke-RestMethod "$api/runs/$BuildRunId/attempts/$attempt/jobs?per_page=100" -Headers $headers
$candidates = @($jobs.jobs | Where-Object {
    $_.name -ceq 'desktop' -and $_.conclusion -ceq 'success' -and ($_.labels -like 'windows-*') -and
    ($_.steps | Where-Object {
        $_.name -ceq 'Save Windows installer and executable' -and $_.conclusion -ceq 'success' -and
        [datetimeoffset]$_.started_at -le $created -and $created -le [datetimeoffset]$_.completed_at
    })
})
if ($candidates.Count -ne 1) { throw "Expected one successful desktop job that uploaded artifact $($artifact.id)." }
$desktop = $candidates[0]

if ($desktopRun.event -ceq 'push' -and $BuildSha -cne $desktopRun.head_sha) {
    throw "Expected the Windows push build SHA $($desktopRun.head_sha), got $BuildSha."
}
$commit = Invoke-RestMethod "$repoApi/git/commits/$BuildSha" -Headers $headers
$manifest = Invoke-RestMethod "$repoApi/contents/src-tauri/Cargo.toml?ref=$BuildSha" -Headers $headers

$scratch = New-Item -ItemType Directory (Join-Path $env:RUNNER_TEMP "benchmark-package-$([guid]::NewGuid())")
$manifestPath = Join-Path $scratch.FullName 'Cargo.toml'
[IO.File]::WriteAllBytes($manifestPath, [Convert]::FromBase64String($manifest.content))
$version = python -c 'import sys, tomllib; print(tomllib.load(open(sys.argv[1], "rb"))["package"]["version"])' $manifestPath
if ($LASTEXITCODE) { throw "Could not read the benchmark package version from $BuildSha." }
$plan = Join-Path $scratch.FullName 'plan.json'
@{ commit = $commit.sha; tree = $commit.tree.sha; version = $version } | ConvertTo-Json | Set-Content -LiteralPath $plan
$archive = Join-Path $scratch.FullName 'package.zip'
Invoke-WebRequest "$api/artifacts/$($artifact.id)/zip" -Headers $headers -OutFile $archive
function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
$archiveSha = $artifact.digest.Substring(7)
$package = Join-Path $scratch.FullName 'package'
python -B tools/release/ci_installer.py verify $archive $package $plan $BuildRunId $archiveSha
if ($LASTEXITCODE) { throw "Artifact $($artifact.id) failed CI package verification." }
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
    buildSha = $BuildSha
    repository = $desktopRun.repository.full_name
    workflow = $workflowPath
    workflowId = $desktopRun.workflow_id
    runId = $desktopRun.id
    runAttempt = $attempt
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
    "build-sha=$BuildSha"
    "installer=$($installer.FullName)"
    "executable=$($payload.FullName)"
) | Add-Content -LiteralPath $env:GITHUB_OUTPUT

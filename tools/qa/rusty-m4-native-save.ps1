# Activate the native CSV Save dialog owned by the packaged app on its hosted runner.
param(
    [Parameter(Mandatory)][string]$Executable,
    [Parameter(Mandatory)][string]$DefaultName,
    [Parameter(Mandatory)][string]$Destination
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use the isolated GitHub-hosted Windows runner'
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$exePath = (Get-Item -LiteralPath $Executable).FullName
$processes = @(Get-Process -Name 'rusty-log-explorer' | Where-Object Path -eq $exePath)
if ($processes.Count -ne 1) { throw 'Expected one process for the packaged executable' }
if (Test-Path -LiteralPath $Destination) { throw 'Export destination already exists' }
if (!(Test-Path -LiteralPath (Split-Path -Parent $Destination) -PathType Container)) {
    throw 'Export destination needs an existing evidence directory'
}

$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$condition = [System.Windows.Automation.PropertyCondition]
$all = [System.Windows.Automation.AndCondition]
$control = [System.Windows.Automation.ControlType]
$dialogFilter = $all::new(
    $condition::new($element::ProcessIdProperty, [int]$processes[0].Id),
    $condition::new($element::ClassNameProperty, '#32770')
)

$clock = [Diagnostics.Stopwatch]::StartNew()
do {
    $dialog = $element::RootElement.FindFirst($scope::Children, $dialogFilter)
    if (!$dialog) {
        $handle = (Get-Process -Id $processes[0].Id).MainWindowHandle
        if ($handle) {
            $dialog = $element::FromHandle($handle).FindFirst($scope::Descendants, $dialogFilter)
        }
    }
    if ($dialog -and !$dialog.Current.IsOffscreen) { break }
    Start-Sleep -Milliseconds 100
} while ($clock.Elapsed.TotalSeconds -lt 15)

if (!$dialog -or $dialog.Current.IsOffscreen -or $dialog.Current.Name -ne 'Export flight log to CSV') {
    throw 'The packaged CSV Save dialog did not open'
}

$editFilter = $condition::new($element::ControlTypeProperty, $control::Edit)
$fileFields = @(
    foreach ($edit in $dialog.FindAll($scope::Descendants, $editFilter)) {
        $valuePattern = $null
        if (!$edit.Current.IsOffscreen -and
            $edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valuePattern) -and
            !$valuePattern.Current.IsReadOnly -and
            [IO.Path]::GetFileName($valuePattern.Current.Value) -in @($DefaultName, [IO.Path]::GetFileNameWithoutExtension($DefaultName))) {
            $valuePattern
        }
    }
)
if ($fileFields.Count -ne 1) { throw 'The CSV Save dialog did not contain its expected filename' }
$fileFields[0].SetValue($Destination)
if ($fileFields[0].Current.Value -cne $Destination) { throw 'The verified native export path changed' }

$saveFilter = $all::new(
    $condition::new($element::NameProperty, 'Save'),
    $condition::new($element::ControlTypeProperty, $control::Button)
)
$save = $dialog.FindFirst($scope::Descendants, $saveFilter)
if (!$save -or !$save.Current.IsEnabled) { throw 'The native Save action is unavailable' }
$save.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'Verified native Save action for the isolated evidence CSV'

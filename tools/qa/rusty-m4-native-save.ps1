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
    $condition::new($element::ClassNameProperty, '#32770'),
    $condition::new($element::NameProperty, 'Export flight log to CSV')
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

if (!$dialog -or $dialog.Current.IsOffscreen) {
    throw 'The packaged CSV Save dialog did not open'
}

$editFilter = $condition::new($element::ControlTypeProperty, $control::Edit)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$expectedNames = @($DefaultName, [IO.Path]::GetFileNameWithoutExtension($DefaultName))
$clock.Restart()
do {
    try {
        $edits = @(
            foreach ($edit in $dialog.FindAll($scope::Descendants, $editFilter)) {
                $field = $edit.Current
                $parent = $walker.GetParent($edit)
                $pattern = $null
                $hasValue = $edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)
                [pscustomobject]@{
                    Name = $field.Name
                    AutomationId = $field.AutomationId
                    Label = $(if ($field.LabeledBy) { $field.LabeledBy.Current.Name })
                    ParentName = $(if ($parent) { $parent.Current.Name })
                    ParentId = $(if ($parent) { $parent.Current.AutomationId })
                    Offscreen = $field.IsOffscreen
                    ReadOnly = $(if ($hasValue) { $pattern.Current.IsReadOnly })
                    Value = $(if ($hasValue) { $pattern.Current.Value })
                    Pattern = $pattern
                }
            }
        )
        $editable = @($edits | Where-Object { $_.Pattern -and !$_.Offscreen -and !$_.ReadOnly })
        # Common-item dialogs expose the filename edit through its label or the
        # File name combo box (control 1148). The preset may be blank.
        $fileFields = @($editable | Where-Object {
            $_.Name -match '^File name\s*:?$' -or $_.Label -match '^File name\s*:?$' -or
            $_.ParentName -match '^File name\s*:?$' -or $_.AutomationId -eq '1148' -or $_.ParentId -eq '1148'
        })
        if (!$fileFields.Count) {
            $fileFields = @($editable | Where-Object { ($_.Value.Trim('"') -split '[/\\]')[-1] -in $expectedNames })
        }
        if ($fileFields.Count -eq 1) { break }
    } catch [System.Windows.Automation.ElementNotAvailableException] {
        # Explorer can replace controls while the Save dialog initializes.
        $fileFields = @()
    }
    Start-Sleep -Milliseconds 100
} while ($clock.Elapsed.TotalSeconds -lt 8)
if ($fileFields.Count -ne 1) {
    $controls = $edits | Select-Object Name, AutomationId, Label, ParentName, ParentId, Offscreen, ReadOnly, Value |
        ConvertTo-Json -Compress
    throw "Expected one editable File name control in the CSV Save dialog. Available edits: $controls"
}
$fileField = $fileFields[0]
$fileField.Pattern.SetValue($Destination)
if ($fileField.Pattern.Current.Value -cne $Destination) { throw 'The verified native export path changed' }
$preset = $fileField | Select-Object Name, AutomationId, Label, ParentName, ParentId, Value
$preset | Add-Member -NotePropertyName ExpectedName -NotePropertyValue $DefaultName
$preset | ConvertTo-Json | Set-Content -LiteralPath (Join-Path (Split-Path -Parent $Destination) 'rusty-m4-native-save.json')

$saveFilter = $all::new(
    $condition::new($element::NameProperty, 'Save'),
    $condition::new($element::ControlTypeProperty, $control::Button)
)
$save = $dialog.FindFirst($scope::Descendants, $saveFilter)
if (!$save -or !$save.Current.IsEnabled) { throw 'The native Save action is unavailable' }
$save.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output 'Verified native Save action for the isolated evidence CSV'

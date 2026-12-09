# Select a synthetic file or folder in the packaged app's native Windows dialog.
param(
    [Parameter(Mandatory)][int]$ProcessId,
    [Parameter(Mandatory)][string]$Selection
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$ae = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$condition = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new($ae::ProcessIdProperty, $ProcessId),
    [System.Windows.Automation.PropertyCondition]::new($ae::ClassNameProperty, '#32770')
)
$clock = [Diagnostics.Stopwatch]::StartNew()
do {
    $dialog = $ae::RootElement.FindFirst($scope::Children, $condition)
    if (!$dialog) {
        $handle = (Get-Process -Id $ProcessId).MainWindowHandle
        if ($handle) { $dialog = $ae::FromHandle($handle).FindFirst($scope::Descendants, $condition) }
    }
    if ($dialog) { break }
    Start-Sleep -Milliseconds 100
} while ($clock.Elapsed.TotalSeconds -lt 20)
if (!$dialog) { throw 'The packaged app did not show a native picker' }

try {
    $editCondition = [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $fileNameContainer = $dialog.FindFirst($scope::Descendants, [System.Windows.Automation.PropertyCondition]::new($ae::AutomationIdProperty, '1148'))
    $edits = @()
    if ($fileNameContainer) {
        $edits += $fileNameContainer
        $edits += @($fileNameContainer.FindAll($scope::Descendants, $editCondition))
    }
    $edits += @($dialog.FindAll($scope::Descendants, $editCondition) | Where-Object {
        $_.Current.AutomationId -eq '1001' -or $_.Current.Name -match '^(File name|Folder):?$'
    })
    foreach ($edit in $edits) {
        if (!$edit.Current.IsEnabled -or $edit.Current.IsOffscreen) { continue }
        $value = $null
        if (!$edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value) -or $value.Current.IsReadOnly) { continue }
        $edit.SetFocus()
        $value.SetValue($Selection)
        if ($value.Current.Value -cne $Selection) { throw 'Native picker did not accept the exact fixture path' }
        $ok = $dialog.FindFirst($scope::Descendants, [System.Windows.Automation.PropertyCondition]::new($ae::AutomationIdProperty, '1'))
        if (!$ok) { throw 'The native picker did not expose its confirmation button' }
        $ok.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
        exit 0
    }
    throw 'The native picker did not expose its filename or folder field'
} catch {
    $window = $null
    if ($dialog.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$window)) { $window.Close() }
    throw
}

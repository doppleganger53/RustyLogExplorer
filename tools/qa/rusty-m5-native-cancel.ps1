# Cancel a native Voice Pack dialog owned by the package on the hosted runner.
param(
    [Parameter(Mandatory)][string]$Executable,
    [Parameter(Mandatory)][ValidateSet('Open voice-pack CSV', 'Save voice-pack CSV', 'Choose voice-pack output folder')]
    [string]$Title
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use the isolated GitHub-hosted Windows runner'
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Name VoiceCancel -Namespace WindowsQa -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
[DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr window, int id);
[DllImport("user32.dll")]
private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
    IntPtr lParam, uint flags, uint milliseconds, out UIntPtr result);

public static void Cancel(IntPtr dialog, uint process)
{
    uint owner;
    if (GetWindowThreadProcessId(dialog, out owner) == 0 || owner != process ||
        !IsWindowVisible(dialog) || !IsWindowEnabled(dialog))
        throw new InvalidOperationException("The verified packaged voice dialog is no longer available");
    const int cancel = 2; // IDCANCEL for a Windows common dialog.
    UIntPtr result;
    if (SendMessageTimeout(dialog, 0x0111, (UIntPtr)cancel, GetDlgItem(dialog, cancel), 2, 2000, out result) == IntPtr.Zero)
        throw new TimeoutException("Canceling the native voice dialog timed out");
}
'@

$exePath = (Get-Item -LiteralPath $Executable).FullName
$owner = @(Get-Process -Name 'rusty-log-explorer' | Where-Object Path -eq $exePath)
if ($owner.Count -ne 1) { throw 'Expected one process for the packaged executable' }
$ownerId = [int]$owner[0].Id
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$property = [System.Windows.Automation.PropertyCondition]
$filter = [System.Windows.Automation.AndCondition]::new(
    $property::new($element::ProcessIdProperty, $ownerId),
    $property::new($element::ClassNameProperty, '#32770'),
    $property::new($element::NameProperty, $Title)
)

$clock = [Diagnostics.Stopwatch]::StartNew()
do {
    $dialog = $element::RootElement.FindFirst($scope::Children, $filter)
    if (!$dialog) {
        $main = (Get-Process -Id $ownerId).MainWindowHandle
        if ($main) { $dialog = $element::FromHandle($main).FindFirst($scope::Descendants, $filter) }
    }
    if ($dialog -and !$dialog.Current.IsOffscreen) { break }
    Start-Sleep -Milliseconds 100
} while ($clock.Elapsed.TotalSeconds -lt 15)
if (!$dialog -or $dialog.Current.IsOffscreen) { throw "Native dialog did not open: $Title" }

$handle = [IntPtr]$dialog.Current.NativeWindowHandle
[WindowsQa.VoiceCancel]::Cancel($handle, [uint32]$ownerId)
$clock.Restart()
while ([WindowsQa.VoiceCancel]::IsWindowVisible($handle) -and $clock.Elapsed.TotalSeconds -lt 8) {
    Start-Sleep -Milliseconds 100
}
if ([WindowsQa.VoiceCancel]::IsWindowVisible($handle)) { throw "Native dialog stayed open: $Title" }
Write-Output "Canceled native dialog '$Title'"

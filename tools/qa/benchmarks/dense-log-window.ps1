# Native window and inspector observations for the dense-log benchmark.
param(
    [Parameter(Mandatory)][int]$AppPid,
    [Parameter(Mandatory)][ValidateSet('size', 'open', 'cursor')][string]$Action,
    [int]$Width = 992,
    [int]$Height = 728,
    [int]$Row = 12002
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') {
    throw 'Use an isolated GitHub-hosted Windows runner'
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -Name DenseWindow -Namespace Benchmarks -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)]
public struct Rect { public int Left, Top, Right, Bottom; }
[DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect rect);
[DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out Rect rect);
[DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int height, bool repaint);
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
'@

$scope = [System.Windows.Automation.TreeScope]::Descendants
$ae = [System.Windows.Automation.AutomationElement]
$process = Get-Process -Id $AppPid
$deadline = [DateTime]::UtcNow.AddSeconds(25)
do {
    $process.Refresh()
    $hwnd = $process.MainWindowHandle
    if (!$hwnd) { Start-Sleep -Milliseconds 25 }
} while (!$hwnd -and [DateTime]::UtcNow -lt $deadline)
if (!$hwnd) { throw "No main window for PID $AppPid" }

if ($Action -eq 'size') {
    $null = [Benchmarks.DenseWindow]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
    $frame = New-Object Benchmarks.DenseWindow+Rect
    $client = New-Object Benchmarks.DenseWindow+Rect
    if (![Benchmarks.DenseWindow]::GetWindowRect($hwnd, [ref]$frame) -or ![Benchmarks.DenseWindow]::GetClientRect($hwnd, [ref]$client)) {
        throw 'Could not inspect window bounds'
    }
    $screen = [System.Windows.Forms.Screen]::FromHandle($hwnd)
    $area = $screen.WorkingArea
    $frameWidth = $Width + ($frame.Right - $frame.Left) - $client.Right
    $frameHeight = $Height + ($frame.Bottom - $frame.Top) - $client.Bottom
    if (![Benchmarks.DenseWindow]::MoveWindow($hwnd, $area.Left, $area.Top, $frameWidth, $frameHeight, $true)) {
        throw 'Could not resize the measured window'
    }
    Start-Sleep -Milliseconds 250
    if (![Benchmarks.DenseWindow]::GetWindowRect($hwnd, [ref]$frame) -or ![Benchmarks.DenseWindow]::GetClientRect($hwnd, [ref]$client)) {
        throw 'Could not inspect resized window bounds'
    }
    [pscustomobject]@{
        client = @($client.Right, $client.Bottom)
        dpi = [Benchmarks.DenseWindow]::GetDpiForWindow($hwnd)
        frame = @($frame.Left, $frame.Top, $frame.Right, $frame.Bottom)
        workArea = @($area.Left, $area.Top, $area.Right, $area.Bottom)
        screen = @($screen.Bounds.Left, $screen.Bounds.Top, $screen.Bounds.Right, $screen.Bounds.Bottom)
    } | ConvertTo-Json -Compress
    exit
}

$root = $ae::FromHandle($hwnd)
if ($Action -eq 'open') {
    $null = [Benchmarks.DenseWindow]::SetForegroundWindow($hwnd)
    $condition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new($ae::NameProperty, 'Open Log'),
        [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    )
    $button = $root.FindFirst($scope, $condition)
    if (!$button) { throw 'Could not locate the Sloppy Open Log button' }
    $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    exit
}

$readable = [System.Windows.Automation.PropertyCondition]::new($ae::IsTextPatternAvailableProperty, $true)
$lastCursor = ''
do {
    foreach ($element in $root.FindAll($scope, $readable)) {
        try {
            if ($element.Current.IsOffscreen) { continue }
            $text = $element.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(600)
            if ($text -match 'Cursor row') { $lastCursor = $text }
            if ($text -match "Cursor row $Row\b") {
                [pscustomobject]@{ observedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); text = $text } | ConvertTo-Json -Compress
                exit
            }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            # Charts can recreate the accessibility tree during navigation.
        }
    }
    Start-Sleep -Milliseconds 25
} while ([DateTime]::UtcNow -lt $deadline)
throw "Sloppy inspector did not reach row $Row. Last cursor text: $lastCursor"

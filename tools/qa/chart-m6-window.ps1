# Reports native QPC boundaries and window/process identity to chart-m6.mjs.
param([Parameter(Mandatory)][string]$Executable, [Parameter(Mandatory)][string]$ProfilePath)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') {
    throw 'Use an isolated GitHub-hosted Windows runner'
}
Add-Type -Name ChartWindow -Namespace M6 -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
private delegate bool EnumWindow(IntPtr window, IntPtr unused);
[DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindow visit, IntPtr unused);
[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[StructLayout(LayoutKind.Sequential)] private struct Rect { public int left, top, right, bottom; }
[DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr h, out Rect rect);
public static long[] VisibleAppWindows(uint[] owned) {
    var windows = new System.Collections.Generic.List<long>();
    EnumWindows(delegate(IntPtr h, IntPtr unused) {
        uint pid; Rect bounds;
        GetWindowThreadProcessId(h, out pid);
        if (Array.IndexOf(owned, pid) >= 0 && IsWindowVisible(h) && !IsIconic(h) &&
            GetWindowRect(h, out bounds) && bounds.right - bounds.left >= 100 && bounds.bottom - bounds.top >= 100)
            windows.Add(h.ToInt64());
        return true;
    }, IntPtr.Zero);
    return windows.ToArray();
}
'@
$hostApps = @(Get-Process -Name 'rusty-log-explorer' | Where-Object Path -eq $Executable)
if ($hostApps.Count -ne 1) { throw 'Expected exactly one running copy of the extracted executable' }
$app = $hostApps[0]

function Get-ProcessTree {
    $processes = @(Get-CimInstance Win32_Process)
    $ids = [Collections.Generic.HashSet[uint32]]::new()
    [void]$ids.Add($app.Id)
    do {
        $added = $false
        foreach ($proc in $processes) {
            if ($ids.Contains($proc.ParentProcessId) -and $ids.Add($proc.ProcessId)) { $added = $true }
        }
    } while ($added)
    foreach ($proc in $processes) {
        if (!$ids.Contains($proc.ProcessId)) { continue }
        $role = if ($proc.CommandLine -match '--type=([^\s"]+)') { $Matches[1] } else { '' }
        [pscustomobject]@{
            id = $proc.ProcessId; parent = $proc.ParentProcessId; name = $proc.Name; role = $role
            created = $proc.CreationDate.ToUniversalTime().ToString('o')
            probeProfile = $proc.CommandLine -and $proc.CommandLine.IndexOf($ProfilePath, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
    }
}

while ($null -ne ($command = [Console]::ReadLine())) {
    $app.Refresh()
    $window = $app.MainWindowHandle
    $observation = [ordered]@{
        rootPid = $app.Id; hwnd = $window.ToInt64(); foreground = [M6.ChartWindow]::GetForegroundWindow().ToInt64()
        visible = [M6.ChartWindow]::IsWindowVisible($window); minimized = [M6.ChartWindow]::IsIconic($window)
        qpc = [Diagnostics.Stopwatch]::GetTimestamp(); frequency = [Diagnostics.Stopwatch]::Frequency
    }
    if ($command -eq 'tree') {
        $observation.tree = @(Get-ProcessTree)
        $observation.windows = @([M6.ChartWindow]::VisibleAppWindows([uint32[]]$observation.tree.id))
        $observation.displays = @(Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion, CurrentRefreshRate)
    }
    [Console]::WriteLine(($observation | ConvertTo-Json -Depth 5 -Compress))
}

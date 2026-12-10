# Activate the native CSV Save dialog owned by the packaged app on its hosted runner.
param(
    [Parameter(Mandatory)][string]$Executable,
    [Parameter(Mandatory)][string]$ExpectedDestination,
    [Parameter(Mandatory)][string]$EvidenceDirectory,
    [string]$Title = 'Export flight log to CSV'
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use the isolated GitHub-hosted Windows runner'
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Name SaveDialog -Namespace WindowsQa -MemberDefinition @'
[DllImport("user32.dll")]
private static extern bool EnumChildWindows(IntPtr window, EnumChild callback, IntPtr argument);

private delegate bool EnumChild(IntPtr window, IntPtr argument);

[DllImport("user32.dll")]
private static extern IntPtr GetParent(IntPtr window);

[DllImport("user32.dll")]
private static extern int GetDlgCtrlID(IntPtr window);

[DllImport("user32.dll")]
private static extern IntPtr GetDlgItem(IntPtr window, int id);

[DllImport("user32.dll")]
private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);

[DllImport("user32.dll")]
private static extern bool IsWindowVisible(IntPtr window);

[DllImport("user32.dll")]
private static extern bool IsWindowEnabled(IntPtr window);

[DllImport("user32.dll")]
private static extern bool IsChild(IntPtr parent, IntPtr window);

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int size);

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
    System.Text.StringBuilder lParam, uint flags, uint milliseconds, out UIntPtr result);

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
    IntPtr lParam, uint flags, uint milliseconds, out UIntPtr result);

private static string ClassName(IntPtr window)
{
    var name = new System.Text.StringBuilder(128);
    GetClassName(window, name, name.Capacity);
    return name.ToString();
}

private static void CheckDialog(IntPtr dialog, uint process)
{
    uint owner;
    if (GetWindowThreadProcessId(dialog, out owner) == 0 || owner != process ||
        ClassName(dialog) != "#32770" || !IsWindowVisible(dialog) || !IsWindowEnabled(dialog))
        throw new InvalidOperationException("The verified packaged Save dialog is no longer available");
}

private static bool IsFileNameEdit(IntPtr window, IntPtr dialog)
{
    if (!IsChild(dialog, window) || ClassName(window) != "Edit" ||
        !IsWindowVisible(window) || !IsWindowEnabled(window))
        return false;
    IntPtr parent = GetParent(window);
    if (GetDlgCtrlID(window) == 1001 && ClassName(parent) == "ComboBox" &&
        ClassName(GetParent(parent)) == "FloatNotifySink")
        return true; // Filename edit exposed by the Windows 11 Save dialog.
    if (parent == dialog && GetDlgCtrlID(window) == 1152)
        return true; // Classic common file dialog's filename edit.
    for (IntPtr control = window; control != IntPtr.Zero && control != dialog; control = GetParent(control))
        if (GetDlgCtrlID(control) == 1148)
            return true; // Explorer's File name combo box, also used by the shared Open picker.
    return false;
}

public static IntPtr[] FileNameEdits(IntPtr dialog, uint process)
{
    CheckDialog(dialog, process);
    var edits = new System.Collections.Generic.List<IntPtr>();
    EnumChildWindows(dialog, delegate(IntPtr window, IntPtr _) {
        if (IsFileNameEdit(window, dialog)) edits.Add(window);
        return true;
    }, IntPtr.Zero);
    return edits.ToArray();
}

public static string DescribeChildren(IntPtr dialog, uint process)
{
    CheckDialog(dialog, process);
    var controls = new System.Collections.Generic.List<string>();
    EnumChildWindows(dialog, delegate(IntPtr window, IntPtr _) {
        string name = ClassName(window);
        if (name == "Edit" || name.Contains("ComboBox") || name == "Button")
            controls.Add(name + "(" + GetDlgCtrlID(window) + "), parent " +
                ClassName(GetParent(window)) + "(" + GetDlgCtrlID(GetParent(window)) + ")");
        return true;
    }, IntPtr.Zero);
    return string.Join("; ", controls.ToArray());
}

private static string ReadText(IntPtr edit)
{
    var text = new System.Text.StringBuilder(32768);
    UIntPtr result;
    if (SendMessageTimeout(edit, 0x000D, (UIntPtr)text.Capacity, text, 2, 2000, out result) == IntPtr.Zero)
        throw new TimeoutException("Could not read text from the native Save control");
    return text.ToString();
}

public static string ReadFileName(IntPtr dialog, uint process, IntPtr edit)
{
    CheckDialog(dialog, process);
    if (!IsFileNameEdit(edit, dialog))
        throw new InvalidOperationException("The verified native filename edit changed");
    return ReadText(edit);
}

public static void Confirm(IntPtr dialog, uint process)
{
    CheckDialog(dialog, process);
    const int idOk = 1;
    IntPtr button = GetDlgItem(dialog, idOk);
    UIntPtr result;
    if (button != IntPtr.Zero) {
        if (ClassName(button) != "Button" || !IsWindowVisible(button) ||
            !IsWindowEnabled(button) || ReadText(button).Replace("&", "") != "Save")
            throw new InvalidOperationException("The verified native Save button is unavailable");
    } else {
        // Some common-item dialogs expose IDOK without a separate button window.
        if (SendMessageTimeout(dialog, 0x0400, UIntPtr.Zero, IntPtr.Zero, 2, 1000, out result) == IntPtr.Zero ||
            result.ToUInt64() != 0x534B0001UL)
            throw new InvalidOperationException("The verified native Save dialog has no IDOK default");
    }
    if (SendMessageTimeout(dialog, 0x0111, (UIntPtr)idOk, button, 2, 2000, out result) == IntPtr.Zero)
        throw new TimeoutException("Activating the native Save button timed out");
}
'@

$exePath = (Get-Item -LiteralPath $Executable).FullName
$processes = @(Get-Process -Name 'rusty-log-explorer' | Where-Object Path -eq $exePath)
if ($processes.Count -ne 1) { throw 'Expected one process for the packaged executable' }
if (Test-Path -LiteralPath $ExpectedDestination) { throw 'Export destination already exists' }
if (!(Test-Path -LiteralPath (Split-Path -Parent $ExpectedDestination) -PathType Container) -or
    !(Test-Path -LiteralPath $EvidenceDirectory -PathType Container)) {
    throw 'Export and evidence directories must exist'
}

$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$condition = [System.Windows.Automation.PropertyCondition]
$all = [System.Windows.Automation.AndCondition]
$dialogFilter = $all::new(
    $condition::new($element::ProcessIdProperty, [int]$processes[0].Id),
    $condition::new($element::ClassNameProperty, '#32770'),
    $condition::new($element::NameProperty, $Title)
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

$handle = [IntPtr]$dialog.Current.NativeWindowHandle
$processId = [uint32]$processes[0].Id
$clock.Restart()
do {
    $fileFields = @([WindowsQa.SaveDialog]::FileNameEdits($handle, $processId))
    if ($fileFields.Count -eq 1) { break }
    Start-Sleep -Milliseconds 100
} while ($clock.Elapsed.TotalSeconds -lt 8)
if ($fileFields.Count -ne 1) {
    $controls = [WindowsQa.SaveDialog]::DescribeChildren($handle, $processId)
    throw "Expected one native File name control in the CSV Save dialog. Available controls: $controls"
}
$preset = [WindowsQa.SaveDialog]::ReadFileName($handle, $processId, $fileFields[0])
$expectedName = [IO.Path]::GetFileName($ExpectedDestination)
if ($preset -notin @($expectedName, [IO.Path]::GetFileNameWithoutExtension($expectedName))) {
    throw "Native Save filename is '$preset', expected '$expectedName'"
}
[pscustomobject]@{ ExpectedName = $expectedName; Value = $preset; ExpectedDestination = $ExpectedDestination } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'rusty-m4-native-save.json')

[WindowsQa.SaveDialog]::Confirm($handle, $processId)
Write-Output "Confirmed native Save with verified filename '$preset'"

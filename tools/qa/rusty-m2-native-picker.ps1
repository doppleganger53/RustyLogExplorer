# Run with Windows PowerShell -Sta on the disposable packaged acceptance runner.
param(
    [Parameter(Mandatory)][int]$ProcessId,
    [Parameter(Mandatory)][string]$Selection,
    [switch]$MeasureConfirmation
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms

# Use the same Win32 focus checks as the milestone 1 native picker acceptance.
Add-Type -Name PickerWindow -Namespace WindowsQa -MemberDefinition @'
[DllImport("user32.dll")]
public static extern IntPtr GetForegroundWindow();

[DllImport("user32.dll")]
public static extern bool SetForegroundWindow(IntPtr window);

[DllImport("user32.dll")]
private static extern bool IsChild(IntPtr parent, IntPtr window);

[DllImport("user32.dll")]
private static extern IntPtr GetParent(IntPtr window);

[DllImport("user32.dll")]
private static extern int GetDlgCtrlID(IntPtr window);

[DllImport("user32.dll")]
private static extern IntPtr GetDlgItem(IntPtr dialog, int identifier);

[DllImport("user32.dll")]
private static extern bool IsWindowEnabled(IntPtr window);

[DllImport("user32.dll")]
public static extern bool IsWindowVisible(IntPtr window);

[StructLayout(LayoutKind.Sequential)]
private struct GuiThreadInfo {
    public uint Size, Flags;
    public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
    public int CaretLeft, CaretTop, CaretRight, CaretBottom;
}

[DllImport("user32.dll")]
private static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr processId);

[DllImport("user32.dll")]
private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

[DllImport("user32.dll")]
private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int capacity);

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr argument,
    System.Text.StringBuilder text, uint flags, uint milliseconds, out UIntPtr result);

[DllImport("user32.dll")]
private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr argument,
    IntPtr data, uint flags, uint milliseconds, out UIntPtr result);

public static string ConfirmFolder(IntPtr dialog, uint expectedProcess, out long confirmationMs)
{
    uint owner;
    var kind = new System.Text.StringBuilder(32);
    if (GetWindowThreadProcessId(dialog, out owner) == 0 || owner != expectedProcess ||
        GetClassName(dialog, kind, kind.Capacity) == 0 || kind.ToString() != "#32770" ||
        !IsWindowVisible(dialog) || !IsWindowEnabled(dialog))
        throw new InvalidOperationException("The original packaged app folder dialog is no longer available");

    const int confirm = 1; // IDOK, the common dialog's native confirmation command.
    IntPtr button = GetDlgItem(dialog, confirm);
    UIntPtr result;
    string label;
    if (button != IntPtr.Zero) {
        kind.Clear();
        if (GetClassName(button, kind, kind.Capacity) == 0 || kind.ToString() != "Button" ||
            !IsWindowEnabled(button) || !IsWindowVisible(button))
            throw new InvalidOperationException("The original folder dialog has no enabled IDOK button");
        label = ReadEditText(button, 80);
    } else {
        // Some shell versions expose the default command without a child HWND.
        bool hasDefault = SendMessageTimeout(dialog, 0x0400, UIntPtr.Zero, IntPtr.Zero, 2, 1000, out result) != IntPtr.Zero;
        if (!hasDefault || result.ToUInt64() != 0x534B0001UL)
            throw new InvalidOperationException("The native folder picker has no IDOK default");
        label = "Default confirmation";
    }

    // Send the button's WM_COMMAND/BN_CLICKED to its verified parent.
    // BM_CLICK can fail after the shell moves foreground during UIA selection.
    confirmationMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    if (SendMessageTimeout(dialog, 0x0111, (UIntPtr)confirm, button, 2, 2000, out result) == IntPtr.Zero)
        throw new TimeoutException("Activating the native folder confirmation timed out");
    return label;
}

public static IntPtr GetKeyboardFocus(IntPtr dialog)
{
    uint thread = GetWindowThreadProcessId(dialog, IntPtr.Zero);
    var info = new GuiThreadInfo();
    info.Size = (uint)Marshal.SizeOf(typeof(GuiThreadInfo));
    return thread != 0 && GetGUIThreadInfo(thread, ref info) ? info.Focus : IntPtr.Zero;
}

public static bool IsPickerAddressEdit(IntPtr dialog, IntPtr edit)
{
    if (edit == IntPtr.Zero || !IsChild(dialog, edit)) return false;
    var name = new System.Text.StringBuilder(32);
    GetClassName(edit, name, name.Capacity);
    if (name.ToString() != "Edit") return false;
    for (IntPtr node = edit; node != IntPtr.Zero && node != dialog; node = GetParent(node)) {
        if (GetDlgCtrlID(node) == 1148) return false;
    }
    return true;
}

public static string ReadEditText(IntPtr edit, int expectedLength)
{
    var text = new System.Text.StringBuilder(expectedLength + 2);
    UIntPtr result;
    if (SendMessageTimeout(edit, 0x000D, (UIntPtr)text.Capacity, text, 2, 1000, out result) == IntPtr.Zero)
        throw new TimeoutException("Could not read the native picker address");
    return text.ToString();
}
'@

$ae = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$control = [System.Windows.Automation.ControlType]

function Wait-Picker([string]$Description, [scriptblock]$Probe, [int]$Seconds = 5) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $result = & $Probe
            if ($result) { return $result }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            # Explorer replaces its controls after navigation.
        }
        Start-Sleep -Milliseconds 100
    } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
    throw "Timed out waiting for $Description"
}

function Find-NamedControl($Root, [string]$Name, $Type) {
    if (!$Root) { return }
    $condition = [System.Windows.Automation.AndCondition]::new(
        [System.Windows.Automation.PropertyCondition]::new($ae::NameProperty, $Name),
        [System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $Type)
    )
    $Root.FindFirst($scope::Descendants, $condition)
}

function Focus-Address($Handle) {
    if ([WindowsQa.PickerWindow]::GetForegroundWindow() -ne $Handle) { throw 'Native picker lost foreground' }
    [System.Windows.Forms.SendKeys]::SendWait('%d')
    Wait-Picker 'the native picker address field' {
        $focus = [WindowsQa.PickerWindow]::GetKeyboardFocus($Handle)
        if ([WindowsQa.PickerWindow]::GetForegroundWindow() -eq $Handle -and
            [WindowsQa.PickerWindow]::IsPickerAddressEdit($Handle, $focus)) { $focus }
    } 3
}

function Find-SelectedItem {
    $itemsCondition = [System.Windows.Automation.PropertyCondition]::new($ae::NameProperty, 'Items View')
    $items = $dialog.FindFirst($scope::Descendants, $itemsCondition)
    $item = Find-NamedControl $items $name $control::ListItem
    if ($item) { return $item }
    if ($display) { Find-NamedControl $items $display $control::ListItem }
}

$path = Get-Item -LiteralPath $Selection
$directory = Split-Path -Parent $path.FullName
$name = $path.Name
$display = $null
if (!$path.PSIsContainer) {
    $stem = $path.BaseName
    # Explorer may omit extensions. Use the stem only when it is unambiguous.
    $sameStem = @(Get-ChildItem -LiteralPath $directory -File | Where-Object BaseName -eq $stem)
    if ($sameStem.Count -eq 1 -and $sameStem[0].Name -ceq $name) { $display = $stem }
}

$dialogCondition = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new($ae::ProcessIdProperty, $ProcessId),
    [System.Windows.Automation.PropertyCondition]::new($ae::ClassNameProperty, '#32770')
)
$dialog = Wait-Picker 'the packaged app native picker' {
    $candidate = $ae::RootElement.FindFirst($scope::Children, $dialogCondition)
    if (!$candidate) {
        $mainHandle = (Get-Process -Id $ProcessId).MainWindowHandle
        if ($mainHandle) { $candidate = $ae::FromHandle($mainHandle).FindFirst($scope::Descendants, $dialogCondition) }
    }
    if ($candidate -and !$candidate.Current.IsOffscreen) { $candidate }
} 15

try {
    $handle = [IntPtr]$dialog.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero) { throw 'The native picker has no window handle' }
    [void][WindowsQa.PickerWindow]::SetForegroundWindow($handle)
    $null = Wait-Picker 'the packaged picker to own the foreground' {
        [WindowsQa.PickerWindow]::GetForegroundWindow() -eq $handle
    }

    $address = Focus-Address $handle
    if ([WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length) -ine $directory) {
        $verifiedEdit = {
            [WindowsQa.PickerWindow]::GetForegroundWindow() -eq $handle -and
            [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -eq $address -and
            [WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length) -ceq $directory
        }
        [System.Windows.Forms.Clipboard]::SetText($directory)
        for ($paste = 0; $paste -lt 3 -and !(& $verifiedEdit); $paste++) {
            if ([WindowsQa.PickerWindow]::GetForegroundWindow() -ne $handle) {
                [void][WindowsQa.PickerWindow]::SetForegroundWindow($handle)
                if ([WindowsQa.PickerWindow]::GetForegroundWindow() -ne $handle) { continue }
            }
            if ($paste -gt 0 -or [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -ne $address) {
                $address = Focus-Address $handle
            }
            if ([WindowsQa.PickerWindow]::GetForegroundWindow() -ne $handle -or
                [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -ne $address) { continue }
            [System.Windows.Forms.SendKeys]::SendWait('^a')
            if ([WindowsQa.PickerWindow]::GetForegroundWindow() -ne $handle -or
                [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -ne $address) { continue }
            [System.Windows.Forms.SendKeys]::SendWait('^v')
            for ($poll = 0; $poll -lt 20 -and !(& $verifiedEdit); $poll++) {
                Start-Sleep -Milliseconds 100
            }
        }
        if (!(& $verifiedEdit)) { throw 'Timed out waiting for the exact fixture directory in the native address field' }
        $listed = $null
        for ($attempt = 1; $attempt -le 3 -and !$listed; $attempt++) {
            if (& $verifiedEdit) { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
            for ($poll = 0; $poll -lt 15; $poll++) {
                $listed = Find-SelectedItem
                if ($listed) { break }
                Start-Sleep -Milliseconds 100
            }
        }
        if (!$listed) { throw "The native picker did not list '$name' after navigation" }
        $address = Focus-Address $handle
    }

    if ([WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length) -ine $directory -or
        [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -ne $address) {
        throw 'The native picker did not confirm the fixture parent directory'
    }
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')

    $item = Wait-Picker "native picker item '$name'" { Find-SelectedItem }
    $selected = $item.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
    $selected.Select()
    $null = Wait-Picker "verified native picker selection '$name'" { $selected.Current.IsSelected }
    if ($path.PSIsContainer) {
        [long]$confirmationMs = 0
        $buttonLabel = [WindowsQa.PickerWindow]::ConfirmFolder($handle, [uint32]$ProcessId, [ref]$confirmationMs)
        $null = Wait-Picker 'the verified native folder dialog to close' {
            -not [WindowsQa.PickerWindow]::IsWindowVisible($handle)
        }
        Write-Output "Confirmed folder via native dialog: $buttonLabel"
    } else {
        $invoke = $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $confirmationMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $invoke.Invoke()
    }
    if ($MeasureConfirmation) { Write-Output "ConfirmMs: $confirmationMs" }
    Write-Output "Verified native picker selection: $($path.FullName)"
} catch {
    $window = $null
    if ($dialog.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$window)) { $window.Close() }
    throw
}

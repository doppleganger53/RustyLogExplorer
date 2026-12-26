# Runs on a disposable Windows desktop runner. Use Windows PowerShell 5.1 -Sta.
# Point -Executable at the application extracted from the NSIS installer.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Executable,
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$ReferenceJson,
    [string]$ZoomReferenceJson,
    [string]$Dense
)

$ErrorActionPreference = 'Stop'
if (!$ReferenceJson) { $ReferenceJson = Join-Path $PSScriptRoot 'expectations.json' }
if (!$ZoomReferenceJson) { $ZoomReferenceJson = Join-Path $PSScriptRoot 'zoom-expectations.json' }
$Executable = (Resolve-Path -LiteralPath $Executable).Path
$ReferenceJson = (Resolve-Path -LiteralPath $ReferenceJson).Path
$fixtures = (Resolve-Path (Join-Path $PSScriptRoot '../../../fixtures')).Path
$OutputDirectory = (New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
$evidence = Join-Path $OutputDirectory 'chart.log'
$reference = Get-Content -LiteralPath $ReferenceJson -Raw -Encoding UTF8 | ConvertFrom-Json
$zoomReference = Get-Content -LiteralPath $ZoomReferenceJson -Raw -Encoding UTF8 | ConvertFrom-Json
$profile = Join-Path ([System.IO.Path]::GetTempPath()) ('rle-webview-' + [Guid]::NewGuid().ToString('N'))
$previousProfile = $env:WEBVIEW2_USER_DATA_FOLDER
$previousArguments = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$webViewSettings = @{
    UserDataFolder = $profile
    AdditionalBrowserArguments = '--force-renderer-accessibility'
}
$policyOwner = [IO.Path]::GetFileName($Executable)
$ownedPolicies = @{}
$script:app = $null
$script:window = $null
$script:picker = $null

function Write-Evidence([string]$Text) {
    Add-Content -LiteralPath $evidence -Value $Text -Encoding UTF8
    Write-Host $Text
}

function Wait-For([string]$Description, [scriptblock]$Probe, [int]$Seconds = 25) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $result = & $Probe
            if ($result) { return $result }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            # Chromium can replace the accessibility subtree between queries.
        }
        Start-Sleep -Milliseconds 150
    } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
    throw "Timed out after ${Seconds}s waiting for $Description"
}

function Find-Name($Root, [string]$Name, $Type = $null, $Scope = [System.Windows.Automation.TreeScope]::Descendants) {
    if (!$Root) { return $null }
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, $Name
    )
    if ($Type) {
        $condition = [System.Windows.Automation.AndCondition]::new(
            $condition,
            [System.Windows.Automation.PropertyCondition]::new(
                [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $Type
            )
        )
    }
    $Root.FindFirst($Scope, $condition)
}

function Invoke-Control($Control) {
    $pattern = $null
    if ($Control.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } else {
        $Control.SetFocus()
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    }
}

function Invoke-Button([string]$Name, $Root = $script:window) {
    $button = Wait-For "enabled button '$Name'" {
        $control = Find-Name $Root $Name ([System.Windows.Automation.ControlType]::Button)
        if ($control -and $control.Current.IsEnabled) { $control }
    }
    Invoke-Control $button
}

function Assert-Names($Root, [string[]]$Names) {
    $null = Wait-For ("accessibility names: " + ($Names -join ', ')) {
        foreach ($name in $Names) {
            if (!(Find-Name $Root $name)) { return $false }
        }
        $true
    }
}

function Get-Picker {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $dialog = Find-Name $root 'Open telemetry log' ([System.Windows.Automation.ControlType]::Window) ([System.Windows.Automation.TreeScope]::Children)
    if (!$dialog) {
        $dialog = Find-Name $script:window 'Open telemetry log' ([System.Windows.Automation.ControlType]::Window)
    }
    if ($dialog -and $dialog.Current.ProcessId -eq $script:app.Id) { return $dialog }
}

function Focus-PickerAddress($Handle) {
    [System.Windows.Forms.SendKeys]::SendWait('%d')
    Wait-For 'native picker address edit to have keyboard focus' {
        $focus = [WindowsQa.PickerWindow]::GetKeyboardFocus($Handle)
        if ([WindowsQa.PickerWindow]::GetForegroundWindow() -eq $Handle -and
            [WindowsQa.PickerWindow]::IsPickerAddressEdit($Handle, $focus)) { $focus }
    } 3
}

function Find-PickerFile([string]$Name, [string]$DisplayName) {
    $items = Find-Name $script:picker 'Items View'
    $type = [System.Windows.Automation.ControlType]::ListItem
    $item = Find-Name $items $Name $type
    if ($item) { return $item }
    if ($DisplayName) { Find-Name $items $DisplayName $type }
}

function Select-VerifiedPickerFile([string]$Path) {
    $handle = [IntPtr]$script:picker.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero) { throw 'The native file dialog did not expose a window handle' }
    [void][WindowsQa.PickerWindow]::SetForegroundWindow($handle)
    $null = Wait-For 'native picker to own the foreground' {
        [WindowsQa.PickerWindow]::GetForegroundWindow() -eq $handle
    } 5
    $directory = Split-Path -Parent $Path
    $name = Split-Path -Leaf $Path
    $stem = [IO.Path]::GetFileNameWithoutExtension($name)
    # Explorer can omit extensions from display names. A stem is equivalent only
    # when it identifies one physical file in the verified directory.
    $sameStem = @(Get-ChildItem -LiteralPath $directory -File | Where-Object { $_.BaseName -eq $stem })
    $display = if ($sameStem.Count -eq 1 -and $sameStem[0].Name -ceq $name) { $stem }

    $address = Focus-PickerAddress $handle
    $actual = [WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length)
    if ($actual -ine $directory) {
        [System.Windows.Forms.Clipboard]::SetText($directory)
        [System.Windows.Forms.SendKeys]::SendWait('^a')
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        $null = Wait-For "exact directory text '$directory' before navigation" {
            [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -eq $address -and
                [WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length) -ceq $directory
        } 3
        $listedFile = $null
        for ($attempt = 1; $attempt -le 3 -and !$listedFile; $attempt++) {
            # If Enter did not leave the address edit, retry only while the same
            # dialog and exact verified directory still own keyboard focus.
            if ([WindowsQa.PickerWindow]::GetForegroundWindow() -eq $handle -and
                [WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -eq $address -and
                [WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length) -ceq $directory) {
                if ($attempt -gt 1) { Write-Evidence "Retrying the verified native picker directory on attempt $attempt" }
                [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
            }
            foreach ($poll in 1..20) {
                $listedFile = Find-PickerFile $name $display
                if ($listedFile) { break }
                Start-Sleep -Milliseconds 100
            }
        }
        if (!$listedFile) { throw "Native picker navigation did not show '$name' in '$directory' after three attempts" }
        $address = Focus-PickerAddress $handle
        $actual = [WindowsQa.PickerWindow]::ReadEditText($address, $directory.Length)
    }
    if ($actual -ine $directory) { throw "Native picker directory mismatch: expected <$directory>, read <$actual>" }
    # Escape exits address editing only while the address edit still owns focus.
    if ([WindowsQa.PickerWindow]::GetKeyboardFocus($handle) -ne $address) { throw 'Native picker address lost focus' }
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')

    $item = Wait-For "native picker file list item '$name'" { Find-PickerFile $name $display } 5
    $selection = $item.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
    $selection.Select()
    $null = Wait-For "native picker selection of '$name'" { $selection.Current.IsSelected } 5
    Write-Evidence "Verified exact native picker selection: $Path"
    Invoke-Control $item
}

function Open-Recording([string]$File) {
    $path = (Resolve-Path -LiteralPath $File).Path
    $name = [IO.Path]::GetFileName($path)
    Write-Evidence "Opening through native picker: $name"
    $open = Wait-For 'Open log control' {
        $button = Find-Name $script:window 'Open log Ctrl O' ([System.Windows.Automation.ControlType]::Button)
        if (!$button) { $button = Find-Name $script:window 'Open log' ([System.Windows.Automation.ControlType]::Button) }
        if ($button -and $button.Current.IsEnabled) { $button }
    }
    Invoke-Control $open
    $script:picker = Wait-For 'owned native Windows Open telemetry log dialog' { Get-Picker }
    Select-VerifiedPickerFile $path
    $null = Wait-For "native picker closing and '$name' chart ready" {
        if (Get-Picker) { return $false }
        $next = Find-Name $script:window 'Next sample' ([System.Windows.Automation.ControlType]::Button)
        (Find-Name $script:window $name) -and $next -and $next.Current.IsEnabled
    }
    $script:picker = $null
}

function Start-Viewer {
    $script:app = Start-Process -FilePath $Executable -WorkingDirectory (Split-Path -Parent $Executable) -PassThru
    $script:window = Wait-For 'RustyLogExplorer window' {
        $script:app.Refresh()
        if ($script:app.HasExited) { throw "Viewer exited at startup with code $($script:app.ExitCode)" }
        if ($script:app.MainWindowHandle -ne [IntPtr]::Zero) {
            [System.Windows.Automation.AutomationElement]::FromHandle($script:app.MainWindowHandle)
        }
    }
    Assert-Names $script:window @('Flight telemetry')
    Write-Evidence "Viewer PID $($script:app.Id), session $($script:app.SessionId)"
}

function Stop-Viewer {
    if (!$script:app -or $script:app.HasExited) { return }
    if (!$script:app.CloseMainWindow() -or !$script:app.WaitForExit(10000)) {
        throw 'Viewer did not close gracefully'
    }
    $script:window = $null
}

function Format-Channel([string]$Header, [switch]$WithUnit) {
    # Keep the reference in its original Celsius units. A fresh installation
    # displays the two temperature channels and their grouped axis in Fahrenheit.
    $Header = $Header.Replace(([string][char]0x00B0 + 'C'), ([string][char]0x00B0 + 'F'))
    if ($Header -cmatch '^(.*?)\(([^()]+)\)(\.\d+)?$') {
        $display = $Matches[1].Trim() + $Matches[3]
        if ($WithUnit) { return "$display ($($Matches[2]))" }
        return $display
    }
    $Header
}

function Set-Check([string]$Name, [bool]$Checked) {
    $control = Wait-For "checkbox '$Name'" {
        Find-Name $script:window $Name ([System.Windows.Automation.ControlType]::CheckBox)
    }
    $toggle = $control.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    if (($toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) -ne $Checked) {
        $toggle.Toggle()
    }
    $null = Wait-For "checkbox '$Name' checked=$Checked" {
        ($toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) -eq $Checked
    }
}

function Assert-Selection([string[]]$Available, [string[]]$Selected) {
    $null = Wait-For ('selected channels: ' + ($Selected -join ', ')) {
        foreach ($header in $Available) {
            $name = 'Show ' + (Format-Channel $header -WithUnit)
            $control = Find-Name $script:window $name ([System.Windows.Automation.ControlType]::CheckBox)
            if (!$control) { return $false }
            $toggle = $control.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
            $checked = $toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On
            if ($checked -ne ($Selected -ccontains $header)) { return $false }
        }
        $true
    }
    Write-Evidence ("Selected: " + ($Selected -join ', '))
}

function Set-ChartLayout([ValidateSet('Overlay', 'Tracks')][string]$Layout) {
    $handle = $script:app.MainWindowHandle
    $key = if ($Layout -eq 'Tracks') { '{END}' } else { '{HOME}' }
    $focusTimer = [Diagnostics.Stopwatch]::StartNew()
    $groupType = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Group
    )
    $null = Wait-For "Chart layout to render $Layout" {
        $chart = Find-Name $script:window 'Telemetry charts'
        if ($chart) {
            if ($Layout -eq 'Overlay' -and (Find-Name $chart 'Chart axes and channels')) { return $true }
            if ($Layout -eq 'Tracks') {
                $groups = $chart.FindAll([System.Windows.Automation.TreeScope]::Children, $groupType)
                if ($groups | Where-Object { $_.Current.Name -like '* track' }) { return $true }
            }
        }

        # The native picker can leave foreground and keyboard focus unsettled.
        # Home and End are safe to retry only on the focused layout control.
        if ([WindowsQa.PickerWindow]::GetForegroundWindow() -ne $handle) {
            [void][WindowsQa.PickerWindow]::SetForegroundWindow($handle)
            return $false
        }
        $combo = Find-Name $script:window 'Chart layout' ([System.Windows.Automation.ControlType]::ComboBox)
        if (!$combo -or !$combo.Current.IsEnabled) { return $false }
        # After closing the file picker, UIA focus alone can leave keyboard
        # input outside the WebView. Restore it with a real click, once.
        if ($focusTimer.IsRunning -and $focusTimer.Elapsed.TotalSeconds -ge 2) {
            $rect = $combo.Current.BoundingRectangle
            $x = [int]($rect.Left + $rect.Width / 2)
            $y = [int]($rect.Top + $rect.Height / 2)
            if ($combo.Current.IsOffscreen -or !$rect.Width -or !$rect.Height -or
                ![System.Windows.Forms.Screen]::FromHandle($handle).WorkingArea.Contains($x, $y) -or
                [WindowsQa.PickerWindow]::GetForegroundWindow() -ne $handle) { return $false }
            Write-Evidence "Restoring Chart layout focus with a pointer click for $Layout"
            if (![WindowsQa.PickerWindow]::SetCursorPos($x, $y)) { throw 'Could not reach Chart layout' }
            [WindowsQa.PickerWindow]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
            [WindowsQa.PickerWindow]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
            $focusTimer.Stop()
            return $false
        }
        if (!$combo.Current.HasKeyboardFocus) {
            $combo.SetFocus()
            return $false
        }
        # Dismiss the option popup before changing the closed select.
        if (!$focusTimer.IsRunning -and $focusTimer.ElapsedMilliseconds) {
            [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
            $focusTimer.Reset()
            return $false
        }
        [System.Windows.Forms.SendKeys]::SendWait($key)
        $false
    } 5
}

function Assert-ChartGroups($Expected, [switch]$Tracks) {
    $groups = @($Expected.PSObject.Properties | Group-Object Value)
    $layout = if ($Tracks) { 'Tracks' } else { 'Overlay' }
    $containerName = if ($Tracks) { 'Telemetry charts' } else { 'Chart axes and channels' }
    $memberships = ($groups | ForEach-Object { $_.Group.Name -join '+' }) -join ' | '
    $null = Wait-For "$layout groups: $memberships" {
        $container = Find-Name $script:window $containerName
        if (!$container) { return $false }
        $groupType = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Group
        )
        $plotType = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Image
        )
        $chartGroups = $container.FindAll([System.Windows.Automation.TreeScope]::Children, $groupType)
        if ($chartGroups.Count -ne $groups.Count) { return $false }
        $matched = @()
        foreach ($group in $groups) {
            $found = $false
            for ($index = 0; $index -lt $chartGroups.Count; $index++) {
                if ($matched -contains $index) { continue }
                $element = $chartGroups[$index]
                if ($Tracks) {
                    $images = $element.FindAll([System.Windows.Automation.TreeScope]::Descendants, $plotType)
                    $plotAreas = @($images | Where-Object { $_.Current.Name -like '* plot area' })
                    if ($plotAreas.Count -ne 1) { return $false }
                }
                $missing = @($group.Group | Where-Object {
                    !(Find-Name $element (Format-Channel $_.Name))
                })
                if ($missing.Count -eq 0) {
                    $matched += $index
                    $found = $true
                    break
                }
            }
            if (!$found) { return $false }
        }
        $true
    }
    Write-Evidence ('{0}: {1}' -f $layout, $memberships)
}

function Assert-Row([int]$Index, [string]$Elapsed, [string[]]$Readings) {
    $inspector = Find-Name $script:window 'Sample inspector' ([System.Windows.Automation.ControlType]::Group)
    if (!$inspector) { $inspector = $script:window }
    $source = "Source row $($Index.ToString('N0', [Globalization.CultureInfo]::GetCultureInfo('en-US')))"
    $null = Wait-For "$source and exact readings" {
        if (!(Find-Name $inspector $source)) { return $false }
        $text = $inspector.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        $time = $false
        foreach ($element in $text) {
            if (([string]$element.Current.Name).EndsWith("$Elapsed s elapsed")) { $time = $true; break }
        }
        if (!$time) { return $false }
        foreach ($reading in $Readings) {
            if (!(Find-Name $inspector $reading)) { return $false }
        }
        $true
    }
    Write-Evidence "$source / ${Elapsed}s: $($Readings -join ', ')"
}

function Test-AxisRangesOpen {
    [bool](Find-Name $script:window 'Current axis ranges' ([System.Windows.Automation.ControlType]::Group))
}

function Set-AxisRangesOpen([bool]$Open) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        if ((Test-AxisRangesOpen) -eq $Open) { return }
        $disclosure = Wait-For 'Axis ranges button' {
            Find-Name $script:window 'Axis ranges' ([System.Windows.Automation.ControlType]::Button)
        } 3
        $pattern = $null
        if ($disclosure.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
            if ($Open) { $pattern.Expand() } else { $pattern.Collapse() }
        } else {
            Invoke-Control $disclosure
        }
        foreach ($poll in 1..10) {
            if ((Test-AxisRangesOpen) -eq $Open) { return }
            Start-Sleep -Milliseconds 100
        }
    }
    throw "Axis ranges disclosure did not reach open=$Open after three attempts"
}

function Read-AxisRanges([string[]]$Axes) {
    Set-AxisRangesOpen $true
    try {
        $result = Wait-For ('visible axis ranges: ' + ($Axes -join ', ')) {
            $panel = Find-Name $script:window 'Current axis ranges'
            if (!$panel) { return $false }
            $ranges = @{}
            $parts = $panel.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($part in $parts) {
                if ($part.Current.Name -cmatch '^(.*): ([^ ]+) to ([^ ]+)$') {
                    $axis = $Matches[1]
                    $culture = [Globalization.CultureInfo]::InvariantCulture
                    $ranges[$axis] = @([double]::Parse($Matches[2], $culture), [double]::Parse($Matches[3], $culture))
                }
            }
            if ($ranges.Count -eq $Axes.Count -and !($Axes | Where-Object { !$ranges.ContainsKey($_) })) {
                $ranges
            }
        }
    } catch {
        $readingError = $_
        try { Set-AxisRangesOpen $false } catch { Write-Evidence "Could not close Axis ranges after read failure: $_" }
        throw $readingError
    }
    Set-AxisRangesOpen $false
    $result
}

function Invoke-PlotDrag($Rect, $Gesture) {
    $handle = $script:app.MainWindowHandle
    [void][WindowsQa.PickerWindow]::SetForegroundWindow($handle)
    $null = Wait-For 'viewer to own the foreground for the plot drag' {
        [WindowsQa.PickerWindow]::GetForegroundWindow() -eq $handle
    } 5
    $startX = [int][Math]::Round($Rect.Left + $Rect.Width * $Gesture.start[0])
    $startY = [int][Math]::Round($Rect.Top + $Rect.Height * $Gesture.start[1])
    $endX = [int][Math]::Round($Rect.Left + $Rect.Width * $Gesture.end[0] + $Gesture.end_offset_px[0])
    $endY = [int][Math]::Round($Rect.Top + $Rect.Height * $Gesture.end[1] + $Gesture.end_offset_px[1])
    $workingArea = [System.Windows.Forms.Screen]::FromHandle($handle).WorkingArea
    if (!$workingArea.Contains($startX, $startY) -or !$workingArea.Contains($endX, $endY)) {
        throw "Plot drag (${startX},${startY})->(${endX},${endY}) would leave the visible desktop."
    }
    if (![WindowsQa.PickerWindow]::SetCursorPos($startX, $startY)) { throw 'Could not move to drag start' }
    [WindowsQa.PickerWindow]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    try {
        foreach ($step in 1..8) {
            $x = [int][Math]::Round($startX + ($endX - $startX) * $step / 8)
            $y = [int][Math]::Round($startY + ($endY - $startY) * $step / 8)
            if (![WindowsQa.PickerWindow]::SetCursorPos($x, $y)) { throw 'Could not move the plot drag' }
            Start-Sleep -Milliseconds 25
        }
    } finally {
        [WindowsQa.PickerWindow]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    }
}

function Save-ScreenRectangle([Drawing.Rectangle]$Bounds, [string]$Name) {
    $bitmap = [Drawing.Bitmap]::new($Bounds.Width, $Bounds.Height)
    try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $graphics.CopyFromScreen($Bounds.X, $Bounds.Y, 0, 0, $Bounds.Size)
            $bitmap.Save((Join-Path $OutputDirectory $Name), [Drawing.Imaging.ImageFormat]::Png)
        } finally { $graphics.Dispose() }
    } finally { $bitmap.Dispose() }
}

function Assert-BoxZoom {
    if ($zoomReference.tree -cne $reference.tree) { throw 'Chart and zoom reference trees disagree' }
    $names = @{}
    foreach ($axis in $zoomReference.axis_titles.PSObject.Properties) {
        $names[$axis.Name] = if ($axis.Name -eq 'xaxis') { 'Elapsed time (s)' } else { Format-Channel $axis.Value -WithUnit }
    }
    $full = Read-AxisRanges @($names.Values)
    Write-Evidence ('Rusty full axis ranges: ' + ($full | ConvertTo-Json -Compress))
    $prior = $full
    foreach ($action in $zoomReference.ranges.PSObject.Properties) {
        $plot = Wait-For 'visible Telemetry plot area' {
            $area = Find-Name $script:window 'Telemetry plot area' ([System.Windows.Automation.ControlType]::Image)
            if ($area -and !$area.Current.IsOffscreen) { $area }
        }
        $rect = $plot.Current.BoundingRectangle
        Write-Evidence "Box zoom '$($action.Name)' on $([math]::Round($rect.Width))x$([math]::Round($rect.Height)) plot"
        Invoke-PlotDrag $rect $action.Value
        $after = Read-AxisRanges @($names.Values)
        $normalized = @{}
        foreach ($axis in $action.Value.normalized.PSObject.Properties) {
            $name = $names[$axis.Name]
            $low, $high = $prior[$name]
            $span = $high - $low
            if ($span -le 0) { throw "Invalid prior $name range" }
            $limits = @(($after[$name][0] - $low) / $span; ($after[$name][1] - $low) / $span)
            $normalized[$name] = $limits
            $expected = $axis.Value
            if ($expected[0] -eq 0 -and $expected[1] -eq 1) {
                if ($after[$name][0] -ne $low -or $after[$name][1] -ne $high) {
                    throw "'$($action.Name)' changed $name from $low to $high to $($after[$name] -join ' to '); expected unchanged bounds"
                }
            } else {
                # The engines have different plot dimensions and initial padding.
                # Allow two pixels' worth of rounding from each normalized viewport.
                $dimension = if ($axis.Name -eq 'xaxis') { $rect.Width } else { $rect.Height }
                $referencePixels = if ($axis.Name -eq 'xaxis') { $zoomReference.plot_pixels[0] } else { $zoomReference.plot_pixels[1] }
                $tolerance = 2 / $dimension + 2 / $referencePixels
                for ($index = 0; $index -lt 2; $index++) {
                    if ([math]::Abs($limits[$index] - $expected[$index]) -gt $tolerance) {
                        throw "'$($action.Name)' normalized $name [$($limits -join ', ')] differs from Sloppy [$($expected -join ', ')]"
                    }
                }
            }
        }
        Write-Evidence ('Matched normalized ranges: ' + ($normalized | ConvertTo-Json -Compress))
        Assert-Row 4 '2' @('3.98 V', '32.5 A')
        if ($action.Name -eq 'tall') {
            $windowBounds = $script:window.Current.BoundingRectangle
            $appRect = [Drawing.Rectangle]::new([int]$windowBounds.X, [int]$windowBounds.Y, [int]$windowBounds.Width, [int]$windowBounds.Height)
            $workingArea = [System.Windows.Forms.Screen]::FromHandle($script:app.MainWindowHandle).WorkingArea
            $visible = [Drawing.Rectangle]::Intersect($workingArea, $appRect)
            Save-ScreenRectangle $visible 'packaged-box-zoom.png'
            $prior = $after
            continue
        }
        Invoke-Button 'Reset view'
        $reset = Read-AxisRanges @($names.Values)
        foreach ($name in $names.Values) {
            if ($reset[$name][0] -ne $full[$name][0] -or $reset[$name][1] -ne $full[$name][1]) {
                throw "Reset view did not restore the original $name bounds"
            }
        }
        $prior = $reset
        Write-Evidence 'Reset view restored exact original X and all four Y bounds.'
        Assert-Row 4 '2' @('3.98 V', '32.5 A')
    }
}

function Save-Diagnostics {
    foreach ($pair in @(@('window', $script:window), @('picker', $script:picker))) {
        if (!$pair[1]) { continue }
        try {
            $elements = $pair[1].FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            $elements | ForEach-Object {
                $item = $_.Current
                "$($item.ControlType.ProgrammaticName) | $($item.Name) | ID=$($item.AutomationId) | enabled=$($item.IsEnabled)"
            } | Set-Content -LiteralPath (Join-Path $OutputDirectory "$($pair[0])-uia.txt") -Encoding UTF8
        } catch {
            Write-Evidence "UIA diagnostic unavailable: $_"
        }
    }
    try {
        Save-ScreenRectangle ([System.Windows.Forms.SystemInformation]::VirtualScreen) 'failure.png'
    } catch {
        Write-Evidence "Desktop capture unavailable: $_"
    }
}

try {
    # Runtime 150+ ignores environment overrides in elevated processes.
    # https://github.com/MicrosoftEdge/WebView2Feedback/issues/5645
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        $machine = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64')
        try {
            foreach ($name in $webViewSettings.Keys) {
                $key = $machine.CreateSubKey("SOFTWARE\Policies\Microsoft\Edge\WebView2\$name")
                try {
                    if ($key.GetValueNames() -contains $policyOwner) {
                        throw "WebView2 $name policy already exists for $policyOwner"
                    }
                    $key.SetValue($policyOwner, $webViewSettings[$name], 'String')
                    $ownedPolicies[$name] = $key
                } finally {
                    if (!$ownedPolicies.ContainsKey($name)) { $key.Dispose() }
                }
            }
        } finally {
            $machine.Dispose()
        }
    } else {
        $env:WEBVIEW2_USER_DATA_FOLDER = $webViewSettings.UserDataFolder
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $webViewSettings.AdditionalBrowserArguments
    }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
    Add-Type -Name PickerWindow -Namespace WindowsQa -MemberDefinition @'
[DllImport("user32.dll")]
public static extern IntPtr GetForegroundWindow();

[DllImport("user32.dll")]
public static extern bool SetForegroundWindow(IntPtr window);

[DllImport("user32.dll")]
public static extern bool SetCursorPos(int x, int y);

[DllImport("user32.dll")]
public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extraInfo);

[DllImport("user32.dll")]
private static extern bool IsChild(IntPtr parent, IntPtr window);

[DllImport("user32.dll")]
private static extern IntPtr GetParent(IntPtr window);

[DllImport("user32.dll")]
private static extern int GetDlgCtrlID(IntPtr window);

[StructLayout(LayoutKind.Sequential)]
private struct GuiThreadInfo {
    public uint Size, Flags;
    public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
    public int CaretLeft, CaretTop, CaretRight, CaretBottom;
}

[DllImport("user32.dll")]
private static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr processId);

[DllImport("user32.dll")]
private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);

public static IntPtr GetKeyboardFocus(IntPtr dialog)
{
    uint thread = GetWindowThreadProcessId(dialog, IntPtr.Zero);
    var info = new GuiThreadInfo();
    info.Size = (uint)Marshal.SizeOf(typeof(GuiThreadInfo));
    return thread != 0 && GetGUIThreadInfo(thread, ref info) ? info.Focus : IntPtr.Zero;
}

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int capacity);

[DllImport("user32.dll", CharSet = CharSet.Unicode)]
private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr argument,
    System.Text.StringBuilder text, uint flags, uint milliseconds, out UIntPtr result);

public static bool IsPickerAddressEdit(IntPtr dialog, IntPtr edit)
{
    if (edit == IntPtr.Zero || !IsChild(dialog, edit)) return false;
    var name = new System.Text.StringBuilder(32);
    GetClassName(edit, name, name.Capacity);
    if (name.ToString() != "Edit") return false;
    for (IntPtr node = edit; node != IntPtr.Zero && node != dialog; node = GetParent(node)) {
        if (GetDlgCtrlID(node) == 1148) return false; // Exclude the filename edit.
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
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    Write-Evidence "Windows $([Environment]::OSVersion.Version), PowerShell $($PSVersionTable.PSVersion), session $session, interactive=$([Environment]::UserInteractive)"
    if (!$session -or ![Environment]::UserInteractive) { throw 'A logged-in Windows desktop session is required' }
    Write-Evidence "Executable SHA256: $((Get-FileHash -LiteralPath $Executable).Hash)"
    Write-Evidence "Sloppy reference: $($reference.revision), tree $($reference.tree)"
    $all = @($reference.automatic.PSObject.Properties.Name)
    $pair = @('Pack(V)', 'Motor Current(A)')
    $degree = [string][char]0x00B0 + 'F'
    # Each file is copied byte-for-byte. One dedicated folder gives the native
    # picker exact, unambiguous shell items irrespective of its initial directory.
    $pickerFixtures = (New-Item -ItemType Directory -Path "$profile-fixtures").FullName
    foreach ($leaf in @('grouping.csv', 'selection-partial.csv', 'midnight.csv')) {
        Copy-Item -LiteralPath (Join-Path $fixtures $leaf) -Destination $pickerFixtures
    }
    if ($Dense) {
        Copy-Item -LiteralPath $Dense -Destination (Join-Path $pickerFixtures 'dense.csv')
        $Dense = Join-Path $pickerFixtures 'dense.csv'
    }
    $grouping = Join-Path $pickerFixtures 'grouping.csv'
    $partial = Join-Path $pickerFixtures 'selection-partial.csv'
    $midnight = Join-Path $pickerFixtures 'midnight.csv'
    $partialHeaders = @((Import-Csv -LiteralPath $partial | Select-Object -First 1).PSObject.Properties.Name | Where-Object { $_ -ne 'Time' })
    $second = Join-Path $pickerFixtures 'grouping-second.csv'
    Copy-Item -LiteralPath $grouping -Destination $second -Force

    Start-Viewer
    # Exercise repeat native picker submissions before chart interaction.
    # Opening files alone does not save a selection.
    Open-Recording $grouping
    Open-Recording $second
    Open-Recording $partial
    Open-Recording $grouping
    Write-Evidence 'Repeated native picker openings verified.'
    Assert-Selection $all $reference.initial_channels
    Set-Check 'Show Motor Current (A)' $true
    Assert-Selection $all $all
    Assert-ChartGroups $reference.automatic
    $legend = Find-Name $script:window 'Chart axes and channels'
    Assert-Names $legend @('1 missing')
    foreach ($step in 0..3) {
        Invoke-Button 'Next sample'
        Assert-Names $script:window @("Source row $step")
    }
    Assert-Row 3 '1.5' @("112.1 $degree", 'Missing', '4.08 V', '16.34 V', '14 A', '15.25 A')
    Invoke-Button 'Next sample'
    Assert-Row 4 '2' @('3.98 V', '32.5 A')
    Assert-BoxZoom

    $regroupReadings = @("112.1 $degree", 'Missing', '4.08 V', '16.34 V', '14 A', '15.25 A')
    Set-ChartLayout Tracks
    Assert-ChartGroups $reference.automatic -Tracks
    Invoke-Button 'Previous sample'
    Assert-Row 3 '1.5' $regroupReadings
    Invoke-Button 'Edit groups'
    Set-Check 'Choose Pack (V) for axis grouping' $true
    Set-Check 'Choose Motor Current (A) for axis grouping' $true
    Invoke-Button 'Group'
    Assert-ChartGroups $reference.mixed -Tracks
    Assert-Row 3 '1.5' $regroupReadings
    Set-ChartLayout Overlay
    Assert-ChartGroups $reference.mixed
    Assert-Row 3 '1.5' $regroupReadings
    Set-ChartLayout Tracks
    Assert-ChartGroups $reference.mixed -Tracks
    Invoke-Button 'Ungroup'
    Assert-ChartGroups $reference.force_ungrouped -Tracks
    Assert-Row 3 '1.5' $regroupReadings
    Set-ChartLayout Overlay
    Assert-ChartGroups $reference.force_ungrouped
    Open-Recording $second
    Assert-ChartGroups $reference.force_ungrouped
    Assert-Names $script:window @('Move over the timeline to inspect a sample.')
    Write-Evidence 'Force separation survived opening an identically headed second file.'
    Invoke-Button 'Edit groups'
    Set-ChartLayout Tracks
    Assert-ChartGroups $reference.force_ungrouped -Tracks
    Invoke-Button 'Reset'
    Assert-ChartGroups $reference.automatic -Tracks
    Set-ChartLayout Overlay
    Assert-ChartGroups $reference.automatic
    Invoke-Button 'Done'

    Invoke-Button 'Clear selection'
    Assert-Selection -Available $all -Selected @()
    Set-Check 'Show Pack (V)' $true
    Set-Check 'Show Motor Current (A)' $true
    Assert-Selection $all $pair
    Open-Recording $partial
    Assert-Selection $partialHeaders $reference.partial_and_fresh_window
    Open-Recording $midnight
    Assert-Selection $reference.disjoint_fallback $reference.disjoint_fallback
    Invoke-Button 'Next sample'
    Assert-Names $script:window @('Source row 0')
    Invoke-Button 'Next sample'
    Assert-Row 1 '1.5' @('16.7 V', '11.3 V', 'Missing')
    Invoke-Button 'Next sample'
    Assert-Row 2 '2' @('16.6 V', '11.2 V', '2.5 A')
    Open-Recording $grouping
    Assert-Selection $all $pair
    Invoke-Button 'Edit groups'
    Set-Check 'Choose Pack (V) for axis grouping' $true
    Set-Check 'Choose Motor Current (A) for axis grouping' $true
    Invoke-Button 'Group'
    $mixedPair = [PSCustomObject]@{'Pack(V)' = 'y'; 'Motor Current(A)' = 'y'}
    Assert-ChartGroups $mixedPair
    Stop-Viewer

    Start-Viewer
    Open-Recording $grouping
    Assert-Selection $all $pair
    $separatePair = [PSCustomObject]@{'Pack(V)' = 'y'; 'Motor Current(A)' = 'y2'}
    Assert-ChartGroups $separatePair
    Open-Recording $partial
    Assert-Selection $partialHeaders $reference.partial_and_fresh_window
    Invoke-Button 'Clear selection'
    Open-Recording $partial
    Assert-Selection $partialHeaders $reference.preferred_fallback

    if ($Dense) {
        Invoke-Button 'Clear selection'
        Open-Recording $Dense
        Invoke-Button 'Min 4.2'
        Assert-Row 12001 '600.05' @('4.2 V', '8.103 A')
        Invoke-Button 'Next sample'
        Assert-Row 12002 '600.1' @('Missing', '8.249 A')
        Invoke-Button 'Next sample'
        Assert-Row 12003 '600.15' @('16.443 V', '130 A')
    }
    Stop-Viewer
    Write-Evidence 'PASS: installed-payload chart grouping in both layouts, box zoom, original rows, and selection.'
} catch {
    Write-Evidence "FAIL: $_"
    Write-Evidence $_.ScriptStackTrace
    Save-Diagnostics
    throw
} finally {
    if ($script:app -and !$script:app.HasExited) {
        try { Stop-Viewer } catch { Stop-Process -Id $script:app.Id -ErrorAction SilentlyContinue }
    }
    $env:WEBVIEW2_USER_DATA_FOLDER = $previousProfile
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $previousArguments
    $cleanupErrors = @()
    foreach ($name in $ownedPolicies.Keys) {
        $key = $ownedPolicies[$name]
        try {
            if ($key.GetValue($policyOwner) -cne $webViewSettings[$name]) {
                throw "WebView2 $name policy changed during QA. Leaving it untouched."
            }
            $key.DeleteValue($policyOwner)
        } catch {
            $cleanupErrors += $_.Exception.Message
        } finally {
            $key.Dispose()
        }
    }
    if ($cleanupErrors.Count) { throw ($cleanupErrors -join [Environment]::NewLine) }
}

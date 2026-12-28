; Current-user Windows installer. Tauri renders the version, resources and
; WebView2 helpers. The chosen directory, never the product name, selects data.
Target x86-unicode
Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2
RequestExecutionLevel user
SetCompressor /SOLID lzma
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{else}}
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include StrFunc.nsh
!include Win\COM.nsh
!include Win\Propkey.nsh
!include shell.nsh
${StrCase}
${StrRep}
${StrLoc}

!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define EXE "{{main_binary_name}}.exe"
!define MARKER "$INSTDIR\rusty-instance.ini"
!define BASE "{{bundle_id}}"
!define PUBLISHER "{{manufacturer}}"
!define INSTANCES "Software\${BASE}\Instances"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define OLDKEY "Software\${PUBLISHER}\${PRODUCTNAME}"
!define BUNDLEID "$ProfileId"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"

Name "${PRODUCTNAME} ${VERSION}"
OutFile "{{out_file}}"
; A trailing slash stops Browse from appending the product name to a selected folder.
InstallDir "placeholder\"
VIProductVersion "{{version_with_build}}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME} Setup"
VIAddVersionKey "LegalCopyright" "{{copyright}}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
{{#if uninstaller_sign_cmd}}
!uninstfinalize '{{uninstaller_sign_cmd}}'
{{/if}}

Var Id
Var FreshId
Var ProfileId
Var Display
Var Entry
Var Previous
Var Mode
Var UpdateMode
Var RemoveData
Var Checkbox
Var CheckPath
Var Pending

!define MUI_DIRECTORYPAGE_TEXT_TOP "Choose the folder to check for an existing installation. Choose an empty folder for a separate copy with its own data."
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE Inspect
!insertmacro MUI_PAGE_DIRECTORY
Page custom Confirm
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_FINISH
UninstPage custom un.Confirm un.ConfirmLeave
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
{{#each language_files}}
!include "{{this}}"
{{/each}}

; Keep the handle until process exit so setup and removal cannot race.
!macro Init
  SetRegView 64
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${BASE}.setup") p.r0 ?e'
  Pop $1
  ${If} $0 P= 0
  ${OrIf} $1 = 183
    MessageBox MB_OK|MB_ICONSTOP "Close the other setup window before continuing." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
!macroend

Function .onInit
  !insertmacro Init
  StrCpy $UpdateMode 0
  ; NSIS applies /D= before .onInit and strips it from $CMDLINE.
  ${If} $INSTDIR == "placeholder\"
  ${OrIf} $INSTDIR == "placeholder"
    StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    ${StrLoc} $0 "${VERSION}" "-" ">"
    ${If} $0 != ""
      StrCpy $INSTDIR "$INSTDIR-Test"
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro StopSetup text
  MessageBox MB_OK|MB_ICONSTOP "${text}$\r$\n$\r$\n$INSTDIR" /SD IDOK
  SetErrorLevel 2
  Abort
!macroend

; Check every ancestor, including missing destinations below a junction.
!macro Shared prefix
Function ${prefix}SafePath
  StrCpy $8 $CheckPath
  ${Do}
    System::Call 'kernel32::GetFileAttributesW(w r8) i.r9 ?e'
    Pop $R7
    ${If} $9 = -1
      ${If} $R7 != 2
      ${AndIf} $R7 != 3
        Goto unsafe
      ${EndIf}
    ${Else}
      IntOp $9 $9 & 0x400
      IntCmp $9 0 +2
      Goto unsafe
    ${EndIf}
    ${GetParent} "$8" $8
    StrLen $R7 $8
  ${LoopWhile} $R7 > 2
  Return
unsafe:
  !insertmacro StopSetup "Cannot verify the folder or one of its files. Choose a local folder without links or junctions."
FunctionEnd

; Refuse a locked or read-only payload before modifying any files or data.
; GENERIC_WRITE | DELETE with no sharing also catches a running copy here.
Function ${prefix}CheckFile
  Call ${prefix}SafePath
  IfFileExists "$CheckPath" 0 done
  StrCpy $0 "$CheckPath"
  System::Call 'kernel32::CreateFileW(w r0, i 0x40010000, i 0, p 0, i 3, i 0, p 0) p.r1'
  ${If} $1 P= -1
    !insertmacro StopSetup "Close the application and check write access to $CheckPath before continuing."
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1)'
done:
FunctionEnd

Function ${prefix}Identify
  StrCpy $ProfileId "{{bundle_id}}"
  StrCpy $Entry "${ARP}"
  StrCpy $Display "${PRODUCTNAME}"
  ${If} $Id S!= "legacy"
    StrLen $0 $Id
    StrCpy $1 $Id
    System::Call 'shlwapi::StrSpnW(w r1, w "0123456789abcdef") i.r2'
    ${If} $0 != 32
    ${OrIf} $2 != 32
      !insertmacro StopSetup "Invalid installation identity."
    ${EndIf}
    StrCpy $ProfileId "$ProfileId.i$Id"
    StrCpy $Entry "$Entry-$Id"
    ${GetFileName} "$INSTDIR" $0
    StrCpy $0 $0 42
    StrCpy $1 $Id 8
    StrCpy $Display "$Display ($0 - $1)"
  ${EndIf}
FunctionEnd

Function ${prefix}Inspect
  StrLen $0 $INSTDIR
  StrCpy $1 $INSTDIR 2 1
  ; Resolve a directory that may not exist yet without requiring a disk entry.
  StrCpy $3 $INSTDIR
  System::Call 'kernel32::GetFullPathNameW(w r3, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i.r4'

  ${If} $0 <= 3
  ${OrIf} $0 > 200
  ${OrIf} $4 != $0
  ${OrIf} $1 != ":\"
  ${OrIf} $2 != $INSTDIR
    !insertmacro StopSetup "Choose a local folder with an absolute path of at most 200 characters."
  ${EndIf}
  ; Profiles can be purged on explicit request. Keep installations outside
  ; every instance's roaming and local storage, even before first launch.
  StrLen $0 "$APPDATA\${BASE}"
  StrCpy $1 "$INSTDIR" $0
  StrLen $2 "$LOCALAPPDATA\${BASE}"
  StrCpy $3 "$INSTDIR" $2
  ${If} $1 == "$APPDATA\${BASE}"
  ${OrIf} $3 == "$LOCALAPPDATA\${BASE}"
    !insertmacro StopSetup "Choose a folder outside application data."
  ${EndIf}
  StrCpy $CheckPath "$INSTDIR"
  Call ${prefix}SafePath
  StrCpy $CheckPath "${MARKER}"
  Call ${prefix}CheckFile
  StrCpy $CheckPath "${MARKER}.pending"
  Call ${prefix}CheckFile
  StrCpy $CheckPath "$INSTDIR\${EXE}"
  Call ${prefix}CheckFile
  StrCpy $CheckPath "$INSTDIR\uninstall.exe"
  Call ${prefix}CheckFile
  {{#each resources}}
    StrCpy $CheckPath "$INSTDIR\\{{this.[1]}}"
    Call ${prefix}CheckFile
  {{/each}}

  ; Resolve by path in the retained ledger, independently of the marker.
  StrCpy $Id ""
  StrCpy $Previous ""
  StrCpy $Pending ""
  StrCpy $0 0
  ${Do}
    EnumRegKey $1 HKCU "${INSTANCES}" $0
    StrCmp $1 "" done
    ReadRegStr $2 HKCU "${INSTANCES}\$1" "Path"
    ${If} $2 == $INSTDIR
      StrCmp $Id "" +2
      Goto invalid
      StrCpy $Id $1
      ReadRegStr $Previous HKCU "${INSTANCES}\$Id" "Version"
      ReadRegStr $Pending HKCU "${INSTANCES}\$Id" "PendingVersion"
      ${If} $Pending == ""
        StrCmp $Previous "" invalid
      ${Else}
        !if "${prefix}" == "un."
          Goto invalid
        !else
          StrCmpS $Pending "${VERSION}" 0 invalid
        !endif
      ${EndIf}
    ${EndIf}
    IntOp $0 $0 + 1
  ${Loop}
done:
  ${If} $Pending == ""
    IfFileExists "${MARKER}.pending" invalid
  ${EndIf}
  ${If} ${FileExists} "${MARKER}"
    StrCpy $Mode "Upgrade"
    ReadINIStr $0 "${MARKER}" "Instance" "Id"
    ReadINIStr $1 "${MARKER}" "Instance" "Path"
    ReadINIStr $2 "${MARKER}" "Instance" "Version"
    StrCmp $Id "" invalid
    StrCmpS $0 "$Id" 0 invalid
    StrCmp $1 "$INSTDIR" 0 invalid
    StrCmp $2 "" invalid
    StrCmpS $2 "$Previous" +2
    StrCmpS $2 "$Pending" 0 invalid
    Call ${prefix}Identify
    ReadRegStr $0 HKCU "$Entry" "DisplayVersion"
    StrCmp $0 "" invalid
    StrCmpS $0 "$Previous" +2
    StrCmpS $0 "$Pending" 0 invalid
    ReadRegStr $0 HKCU "$Entry" "InstallLocation"
    StrCmp $0 '"$INSTDIR"' 0 invalid
    !if "${prefix}" == "un."
      StrCmpS $Previous "${VERSION}" 0 invalid
    !endif
  ${Else}
    !if "${prefix}" == "un."
      Goto invalid
    !else
      ${If} $Pending == ""
        Call Unmarked
        Call Identify
      ${Else}
        ; First installation or legacy migration interrupted before marker commit.
        Call Identify
        ReadRegStr $0 HKCU "$Entry" "InstallLocation"
        StrCmp $0 "" +2
        StrCmp $0 '"$INSTDIR"' 0 invalid
        StrCpy $Mode "Resume installation"
      ${EndIf}
    !endif
  ${EndIf}

  !if "${prefix}" == ""
    ${If} $Previous != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" "$Previous"
      Pop $0
      ${If} $0 != "0"
      ${AndIf} $0 != "1"
        !insertmacro StopSetup "This folder has data from version $Previous. To protect it, install that version or newer, or choose an empty folder."
      ${EndIf}
    ${EndIf}
  !endif

  Return
invalid:
  !insertmacro StopSetup "The installation record and folder do not match. No files have been changed."
FunctionEnd
!macroend
!insertmacro Shared ""
!insertmacro Shared "un."

Function Unmarked
  ; Tauri 0.1.6 used one product key and a quoted ARP location. Never infer
  ; ownership from a familiar folder name, a loose executable or a copied INI.
  ReadRegStr $0 HKCU "${ARP}" "InstallLocation"
  ReadRegStr $1 HKCU "${OLDKEY}" ""
  ${If} $0 == '"$INSTDIR"'
  ${OrIf} $1 == $INSTDIR
    StrCmp $Id "" 0 invalid
    StrCmp $0 '"$INSTDIR"' 0 invalid
    StrCmp $1 "$INSTDIR" 0 invalid
    ReadRegStr $2 HKCU "${ARP}" "MainBinaryName"
    StrCmp $2 "${EXE}" 0 invalid
    ReadRegStr $2 HKCU "${ARP}" "UninstallString"
    StrCmp $2 '"$INSTDIR\uninstall.exe"' 0 invalid
    IfFileExists "$INSTDIR\${EXE}" 0 invalid
    IfFileExists "$INSTDIR\uninstall.exe" 0 invalid
    ReadRegStr $2 HKCU "${INSTANCES}\legacy" "Path"
    StrCmp $2 "" 0 invalid
    ReadRegStr $Previous HKCU "${ARP}" "DisplayVersion"
    StrCmp $Previous "" invalid
    StrCpy $Mode "Upgrade"
    StrCpy $Id "legacy"
    Return
  ${EndIf}

  ; A new or retained installation must not overwrite unrelated files.
  FindFirst $0 $1 "$INSTDIR\*"
  ${While} $1 != ""
    StrCmp $1 "." next
    StrCmp $1 ".." next
    FindClose $0
    Goto invalid
next:
    FindNext $0 $1
  ${EndWhile}
  FindClose $0
  ${If} $Id != ""
    StrCpy $Mode "Restore"
    Return
  ${EndIf}
  StrCpy $Mode "Fresh install"
  ; Inspect runs both on leaving the directory page and before extraction.
  ; Keep the identity shown on the confirmation page across both calls.
  ${If} $FreshId == ""
    System::Call 'ole32::CoCreateGuid(g .r0) i.r1'
    StrCmp $1 "0" 0 invalid
    StrCpy $0 $0 -1 1
    ${StrRep} $1 "$0" "-" ""
    ${StrCase} $FreshId "$1" "L"
  ${EndIf}
  StrCpy $Id $FreshId
  Return
invalid:
  !insertmacro StopSetup "This folder is not an empty folder or a verified installation. Choose another folder."
FunctionEnd

Function Confirm
  !insertmacro MUI_HEADER_TEXT "$Mode" "Review the selected folder before installing."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 55u "$Display$\r$\n$INSTDIR"
  Pop $0
  ${If} $Previous == ""
    StrCpy $1 "Version ${VERSION} will start with new settings, flight logs and browser storage."
  ${Else}
    StrCpy $1 "Version ${VERSION} will use this folder's settings, flight logs and browser storage from version $Previous."
  ${EndIf}
  ${NSD_CreateLabel} 0 60u 100% 60u "$1$\r$\n$\r$\nOther installations keep their own data."
  Pop $0
  nsDialogs::Show
FunctionEnd

Section EarlyChecks
  Call Inspect
SectionEnd
!include webview2.nsh

!macro Shortcut root action
  ${If} ${FileExists} "${root}\$Display.lnk"
    !insertmacro IsShortcutTarget "${root}\$Display.lnk" "$INSTDIR\${EXE}"
    Pop $0
  ${Else}
    StrCpy $0 1
  ${EndIf}
  ${If} $0 = 1
    !if "${action}" == "create"
      CreateShortcut "${root}\$Display.lnk" "$INSTDIR\${EXE}"
      !insertmacro SetLnkAppUserModelId "${root}\$Display.lnk"
    !else
      ClearErrors
      Delete "${root}\$Display.lnk"
      IfErrors removalFailed
    !endif
  ${EndIf}
!macroend

Section Install
  ; Keep the last committed version until the new marker is in place.
  ; A retry must match both the registered folder and this installer version.
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors installFailed
  WriteRegStr HKCU "${INSTANCES}\$Id" "PendingVersion" "${VERSION}"
  IfErrors installFailed
  WriteRegStr HKCU "${INSTANCES}\$Id" "Path" "$INSTDIR"
  IfErrors installFailed
  FileOpen $0 "${MARKER}.pending" w
  IfErrors installFailed
  FileWriteUTF16LE /BOM $0 "[Instance]$\r$\nId=$Id$\r$\nPath=$INSTDIR$\r$\nVersion=${VERSION}$\r$\n"
  FileClose $0
  IfErrors installFailed
  ReadINIStr $0 "${MARKER}.pending" "Instance" "Id"
  ReadINIStr $1 "${MARKER}.pending" "Instance" "Path"
  ReadINIStr $2 "${MARKER}.pending" "Instance" "Version"
  StrCmpS $0 "$Id" 0 installFailed
  StrCmpS $1 "$INSTDIR" 0 installFailed
  StrCmpS $2 "${VERSION}" 0 installFailed

  ClearErrors
  File "{{main_binary_path}}"
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}
  WriteUninstaller "$INSTDIR\uninstall.exe"
  IfErrors installFailed
  WriteRegStr HKCU "$Entry" "DisplayName" "$Display"
  WriteRegStr HKCU "$Entry" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "$Entry" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "$Entry" "MainBinaryName" "${EXE}"
  WriteRegStr HKCU "$Entry" "DisplayIcon" '"$INSTDIR\${EXE}"'
  WriteRegStr HKCU "$Entry" "InstallLocation" '"$INSTDIR"'
  WriteRegStr HKCU "$Entry" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "$Entry" "NoModify" 1
  WriteRegDWORD HKCU "$Entry" "NoRepair" 1
  WriteRegDWORD HKCU "$Entry" "EstimatedSize" {{estimated_size}}
  IfErrors installFailed
  ; Replace atomically on the same volume, with MOVEFILE_WRITE_THROUGH.
  StrCpy $0 "${MARKER}.pending"
  StrCpy $1 "${MARKER}"
  System::Call 'kernel32::MoveFileExW(w r0, w r1, i 9) i.r2'
  StrCmp $2 0 installFailed
  WriteRegStr HKCU "${INSTANCES}\$Id" "Version" "${VERSION}"
  IfErrors installFailed
  DeleteRegValue HKCU "${INSTANCES}\$Id" "PendingVersion"
  IfErrors installFailed
  !insertmacro Shortcut "$SMPROGRAMS" create
  !insertmacro Shortcut "$DESKTOP" create
  Goto installed
installFailed:
  !insertmacro StopSetup "Installation did not finish. Check disk space and write access, then run the same version in this folder again."
installed:
SectionEnd

Function un.onInit
  !insertmacro Init
  StrCpy $RemoveData 0
  ${GetParameters} $0
  ${GetOptions} "$0" "/DELETEAPPDATA" $1
  ${IfNot} ${Errors}
  ${AndIf} $1 == ""
    StrCpy $RemoveData 1
  ${EndIf}
  Call un.Inspect
FunctionEnd

Function un.Confirm
  !insertmacro MUI_HEADER_TEXT "Remove $Display" "Only the installation in this folder will be removed."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 55u "$INSTDIR$\r$\n$\r$\nBy default your data stays on this computer for a later reinstall."
  Pop $0
  ${NSD_CreateCheckbox} 0 60u 100% 32u "Permanently delete this copy's data, including default flight logs, settings, cache and browser storage."
  Pop $Checkbox
  ${NSD_SetState} $Checkbox $RemoveData
  ${NSD_CreateLabel} 0 103u 100% 30u "Libraries and logbooks outside the application data folders are kept."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function un.ConfirmLeave
  ${NSD_GetState} $Checkbox $RemoveData
FunctionEnd

; Remove only ordinary files and directories in the verified profile. Do
; not use RMDir /r: a junction in a cache must never lead to external files.
Function un.RemoveProfile
  ; Use extended-length paths for WebView2's deeply nested cache.
  StrCpy $3 "\\?\$CheckPath"
  System::Call 'kernel32::GetFileAttributesW(w r3) i.r2 ?e'
  Pop $4
  ${If} $2 = -1
    StrCmp $4 2 done
    StrCmp $4 3 done
    Goto failed
  ${EndIf}
  IntOp $4 $2 & 0x400
  IntCmp $4 0 +2
  Goto failed
  IntOp $4 $2 & 0x10
  ${If} $4 = 0
    System::Call 'kernel32::DeleteFileW(w r3) i.r2'
    StrCmp $2 0 failed
    Return
  ${EndIf}
  FindFirst $0 $1 "$3\*"
  ${While} $1 != ""
    StrCmp $1 "." next
    StrCmp $1 ".." next
    StrLen $2 "$CheckPath"
    StrLen $3 "$1"
    IntOp $2 $2 + $3
    IntCmp $2 1000 failed +1 failed
    Push $CheckPath
    Push $0
    StrCpy $CheckPath "$CheckPath\$1"
    Call un.RemoveProfile
    Pop $0
    Pop $CheckPath
next:
    FindNext $0 $1
  ${EndWhile}
  FindClose $0
  StrCpy $3 "\\?\$CheckPath"
  System::Call 'kernel32::RemoveDirectoryW(w r3) i.r2'
  StrCmp $2 0 failed
done:
  Return
failed:
  !insertmacro StopSetup "Could not remove all profile data. Check for links, locked files or long paths, then retry."
FunctionEnd

Section Uninstall
  Call un.Inspect
  ; No instance-aware operation relies on the pre-upgrade default value.
  ; Remove it before touching files so a stale path cannot block a reinstall.
  ${If} $Id == "legacy"
    ReadRegStr $0 HKCU "${OLDKEY}" ""
    ${If} $0 == $INSTDIR
      ClearErrors
      DeleteRegValue HKCU "${OLDKEY}" ""
      IfErrors removalFailed
      DeleteRegKey /ifempty HKCU "${OLDKEY}"
    ${EndIf}
  ${EndIf}
  ; Keep the registration, uninstaller and marker until the payload is gone.
  ; Missing files are expected on a retry after a partial removal.
  !insertmacro Shortcut "$SMPROGRAMS" remove
  !insertmacro Shortcut "$DESKTOP" remove
  ClearErrors
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}
  Delete "$INSTDIR\${EXE}"
  IfErrors removalFailed
  {{#each resources_ancestors}}
    RMDir "$INSTDIR\\{{this}}"
  {{/each}}
  ${If} $RemoveData = 1
    StrCpy $CheckPath "$APPDATA\$ProfileId"
    Call un.SafePath
    Call un.RemoveProfile
    StrCpy $CheckPath "$LOCALAPPDATA\$ProfileId"
    Call un.SafePath
    Call un.RemoveProfile
  ${EndIf}
  ; NSIS runs this uninstaller from a temporary copy. Keep a marker backup
  ; alongside it so the last two files can be restored on a late failure.
  InitPluginsDir
  StrCpy $0 "${MARKER}"
  StrCpy $1 "$PLUGINSDIR\marker.ini"
  StrCpy $2 "$INSTDIR\uninstall.exe"
  StrCpy $3 "$EXEPATH"
  System::Call 'kernel32::CopyFileW(w r0, w r1, i 1) i.r4'
  StrCmp $4 0 removalFailed
  ClearErrors
  Delete "${MARKER}"
  IfErrors removalFailed
  Delete "$INSTDIR\uninstall.exe"
  IfErrors restoreMarker
  ${If} $RemoveData = 1
    DeleteRegKey HKCU "${INSTANCES}\$Id"
    IfErrors restoreUninstaller
  ${EndIf}
  DeleteRegKey HKCU "$Entry"
  IfErrors restoreRegistration
  RMDir "$INSTDIR"
  DeleteRegKey /ifempty HKCU "${INSTANCES}"
  Goto removed
restoreRegistration:
  ${If} $RemoveData = 1
    WriteRegStr HKCU "${INSTANCES}\$Id" "Path" "$INSTDIR"
    WriteRegStr HKCU "${INSTANCES}\$Id" "Version" "${VERSION}"
  ${EndIf}
restoreUninstaller:
  System::Call 'kernel32::CopyFileW(w r3, w r2, i 1)'
restoreMarker:
  System::Call 'kernel32::CopyFileW(w r1, w r0, i 1)'
removalFailed:
  !insertmacro StopSetup "Removal did not finish. Close open files and check write access before retrying."
removed:
SectionEnd

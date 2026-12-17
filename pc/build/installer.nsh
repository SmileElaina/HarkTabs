; HarkTabs NSIS customizations (included by electron-builder via nsis.include)
; Keep this file ASCII-only: NSIS reads include files with the system code page.

; 1) Always install for the current user only and skip the
;    "Only for me / For all users" page. (perMachine=false + allowElevation=false
;    still shows that page; the multiUserUi template calls customInstallMode in the
;    page's pre-function and skips the page when isForceCurrentInstall is "1".)
;    The template tests "!ifmacrodef customInstallmode" (lower-case m) but inserts
;    "customInstallMode"; define both spellings in case macro names are case-sensitive.
!ifmacrondef customInstallMode
  !macro customInstallMode
    StrCpy $isForceCurrentInstall "1"
  !macroend
!endif
!ifmacrondef customInstallmode
  !macro customInstallmode
    StrCpy $isForceCurrentInstall "1"
  !macroend
!endif

; 2) Replace the default "app is running" check (which shows a MessageBox that can
;    end up hidden behind other windows, and waits/retries) with a forced close.
;    No /T: if this installer was started from inside HarkTabs, /T would kill the
;    installer itself as a child of HarkTabs.exe. All HarkTabs helper processes
;    (renderer, GPU, utility) share the image name, so /IM alone closes them all.
;    Also runs in the uninstaller (same macro).
!macro customCheckAppRunning
  !insertmacro harkMcpKeepKeys
  DetailPrint "Closing HarkTabs..."
  nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
  Pop $0
  Sleep 1000
  nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
  Pop $0
  Sleep 500
!macroend

; 3) If the previous version's uninstaller (0.5.6 = old 5.2.1, or 0.6.0) fails or
;    cannot be launched, do not abort with "uninstall failed" - just install over
;    the old files in place (same appId -> same install dir and uninstall key).
!macro customUnInstallCheck
  ${if} ${Errors}
    DetailPrint "Old uninstaller could not be started; installing over the old files."
  ${elseif} $R0 != 0
    DetailPrint "Old uninstaller returned $R0; installing over the old files."
  ${endif}
  ClearErrors
!macroend

; 4) v0.10.3: HarkMCP keys used to live in $INSTDIR\HarkMCP\config.json (inside the
;    install dir, which an update wipes before the new app can migrate them).
;    Before anything is removed, copy config.json (and logs) to the per-user data
;    folder %APPDATA%\HarkTabs\HarkMCP, which hark_mcp.py now reads. Never overwrite
;    an existing config there, never delete the old one. Called from customInit
;    (INSTDIR = previous install location) and customCheckAppRunning (runs in the
;    install section before the old version is uninstalled, and in the uninstaller).
!macro harkMcpKeepKeys
  SetShellVarContext current
  ${If} ${FileExists} "$INSTDIR\HarkMCP\config.json"
  ${AndIfNot} ${FileExists} "$APPDATA\HarkTabs\HarkMCP\config.json"
    CreateDirectory "$APPDATA\HarkTabs\HarkMCP"
    CopyFiles /SILENT "$INSTDIR\HarkMCP\config.json" "$APPDATA\HarkTabs\HarkMCP"
    ${If} ${FileExists} "$INSTDIR\HarkMCP\logs\*.*"
      CreateDirectory "$APPDATA\HarkTabs\HarkMCP\logs"
      CopyFiles /SILENT "$INSTDIR\HarkMCP\logs\*.*" "$APPDATA\HarkTabs\HarkMCP\logs"
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro customInit
  !insertmacro harkMcpKeepKeys
!macroend

; 5) Uninstall: ask "also delete all HarkTabs data (account logins, settings)?" - default No.
;    The question text is Chinese, so it lives in uninstall-data.nsh (UTF-8 with BOM).
;    We keep nsis.deleteAppDataOnUninstall = false: that option deletes silently with no
;    question, which is too easy to trigger by accident.
!ifdef BUILD_RESOURCES_DIR
  !include "${BUILD_RESOURCES_DIR}\uninstall-data.nsh"
!else
  !include "uninstall-data.nsh"
!endif

!macro customUnInstall
  !insertmacro harkAskDeleteData
!macroend

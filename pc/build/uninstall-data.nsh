; HarkTabs: uninstall option "also delete all HarkTabs data".
; This file is saved as UTF-8 WITH BOM on purpose: NSIS 3 reads BOM files as UTF-8,
; so the Chinese text below shows correctly. installer.nsh itself stays ASCII-only.
;
; Called from customUnInstall (end of the uninstall section, after the program files are gone).
; - During an update (old uninstaller run with --updated) it never asks and never deletes.
; - Silent uninstall (/S) answers the default: No (keep data).
; - The default button is "No", so pressing Enter keeps the data.
; - Paths are literals, not ${APP_FILENAME}-style defines, so an empty define can never
;   turn into RMDir /r "$APPDATA\".
; - HarkTabs preview / test builds use their own data folders and their own uninstallers; not touched here.
; - Never touches .codex / .gemini / Antigravity / ZCode or anything else outside these folders.

!macro harkDeleteDataDirs
  SetShellVarContext current
  DetailPrint "删除 HarkTabs 数据：$APPDATA\HarkTabs"
  RMDir /r "$APPDATA\HarkTabs"
  RMDir /r "$APPDATA\hark-tabs"
  RMDir /r "$LOCALAPPDATA\hark-tabs-updater"
  RMDir /r "$LOCALAPPDATA\harktabs-updater"
!macroend

!macro harkAskDeleteData
  ${ifNot} ${isUpdated}
    SetShellVarContext current
    ${if} $isDeleteAppData == "1"
      ; uninstaller started with --delete-app-data: electron-builder already removed %APPDATA%\HarkTabs, finish the rest
      !insertmacro harkDeleteDataDirs
    ${elseif} ${FileExists} "$APPDATA\HarkTabs\*.*"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除 HarkTabs 的所有数据（账号登录、设置）？$\r$\n$\r$\n选「是」：删除 $APPDATA\HarkTabs（所有账号的登录、设置、额度记录、头像、自带 HarkMCP 的密钥和日志），不能恢复。$\r$\n$\r$\n选「否」（默认）：保留数据，以后重新安装 HarkTabs，账号和设置都还在。$\r$\n$\r$\n不会动 .codex、.gemini、Antigravity、ZCode 等其它程序的数据。" /SD IDNO IDYES harkDoDelete
      DetailPrint "保留 HarkTabs 数据：$APPDATA\HarkTabs"
      Goto harkDeleteDone
      harkDoDelete:
        !insertmacro harkDeleteDataDirs
      harkDeleteDone:
    ${endif}
  ${endif}
!macroend

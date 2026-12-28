!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "正在安装 Stormpetrel 常驻服务…"
  ExecWait '"$INSTDIR\stormpetrel-server.exe" service install' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Stormpetrel 常驻服务没有装好。请用管理员身份重新运行安装包，或稍后在安装目录运行 stormpetrel-server.exe service install。"
    Abort "Stormpetrel service installation failed"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} ${FileExists} "$INSTDIR\stormpetrel-server.exe"
    DetailPrint "正在移除 Stormpetrel 常驻服务…"
    ExecWait '"$INSTDIR\stormpetrel-server.exe" service uninstall' $0
  ${EndIf}
!macroend

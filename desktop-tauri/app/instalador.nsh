; Ao desinstalar (não ao atualizar): fecha o app, tira os atalhos do que está só
; online e desfaz o registro da pasta no Explorer. O que foi baixado fica.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    nsExec::Exec 'taskkill /F /IM "${MAINBINARYNAME}.exe"'
    Pop $0
    Sleep 800
    nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --desregistrar'
    Pop $0
  ${EndIf}
!macroend

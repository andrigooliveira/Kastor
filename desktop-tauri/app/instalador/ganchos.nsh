; A janela: uma só, com o fundo pronto (gerar.js) e a barra de progresso. Clicou no
; instalador, instala e abre. As páginas do modelo do Tauri são puladas (PassiveMode).
Var bonito
Var escala
Var fundo
!define MUI_CUSTOMFUNCTION_GUIINIT JanelaInicio
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.JanelaInicio

; Medida de 96 dpi para a escala da tela.
!macro Px saida valor
  IntOp ${saida} ${valor} * $escala
  IntOp ${saida} ${saida} / 100
!macroend

; Este gancho fica fora de seções e depois das variáveis do modelo.
!macro NSIS_HOOK_PREFINISHPAGE
  ; As telas são do próprio reWork (src/tela.rs), abertas de uma cópia temporária. Ela
  ; instala chamando este instalador com /S. Só sem o WebView2 ela não abre (código
  ; 3): aí segue a janela simples, daqui, que também instala o WebView2.
  Function JanelaInicio
    ${If} $PassiveMode <> 1
      InitPluginsDir
      File "/oname=$PLUGINSDIR\reWork-tela.exe" "${MAINBINARYSRCPATH}"
      ClearErrors
      ExecWait '"$PLUGINSDIR\reWork-tela.exe" --instalador "$EXEPATH"' $0
      ${IfNot} ${Errors}
      ${AndIf} $0 = 0
        Quit
      ${EndIf}
      StrCpy $bonito 1
      StrCpy $PassiveMode 1
    ${EndIf}
    ; Fora da tela até ficar pronta: nada pisca.
    System::Call `user32::SetWindowPos(p$HWNDPARENT,p0,i-32000,i-32000,i0,i0,i0x15)`
  FunctionEnd
  Function un.JanelaInicio
    ${If} $PassiveMode <> 1
    ${AndIf} $UpdateMode <> 1
      InitPluginsDir
      CopyFiles /SILENT "$INSTDIR\${MAINBINARYNAME}.exe" "$PLUGINSDIR\reWork-tela.exe"
      ClearErrors
      ExecWait '"$PLUGINSDIR\reWork-tela.exe" --desinstalador "$INSTDIR"' $0
      ${IfNot} ${Errors}
      ${AndIf} $0 = 0
        Quit
      ${EndIf}
    ${EndIf}
  FunctionEnd
  Function .onInstFailed
    ${IfNot} ${Silent}
      MessageBox MB_ICONSTOP|MB_OK "Não deu para instalar o reWork. Feche o app, se estiver aberto, e tente de novo."
      Quit
    ${EndIf}
  FunctionEnd
!macroend

; Para a barra de progresso da janela saber onde está.
!macro Passo nome
  ReadEnvStr $R9 REWORK_TELA
  ${If} $R9 != ""
    FileOpen $R8 $R9 w
    FileWrite $R8 "${nome}"
    FileClose $R8
  ${EndIf}
!macroend

!macro JanelaDesenha
  InitPluginsDir
  System::Call `user32::GetDpiForWindow(p$HWNDPARENT)i.r0`
  ${If} $0 = 0
  ${OrIf} $0 = error
    StrCpy $0 96
  ${EndIf}
  IntOp $escala $0 * 100
  IntOp $escala $escala / 96
  ${If} $escala <= 100
    File "/oname=$PLUGINSDIR\fundo.bmp" "${TAURIDIR}\instalador\fundo-100.bmp"
  ${ElseIf} $escala <= 125
    File "/oname=$PLUGINSDIR\fundo.bmp" "${TAURIDIR}\instalador\fundo-125.bmp"
  ${ElseIf} $escala <= 150
    File "/oname=$PLUGINSDIR\fundo.bmp" "${TAURIDIR}\instalador\fundo-150.bmp"
  ${Else}
    File "/oname=$PLUGINSDIR\fundo.bmp" "${TAURIDIR}\instalador\fundo-200.bmp"
  ${EndIf}
  !insertmacro Px $1 480
  !insertmacro Px $2 300
  ; Sem barra de título, com os cantos e a sombra do Windows 11.
  System::Call `user32::SetWindowLongW(p$HWNDPARENT,i-16,i0x90080000)`
  System::Call `dwmapi::DwmSetWindowAttribute(p$HWNDPARENT,i33,*i2,i4)`
  ; Tudo o que é do assistente sai, menos a página (1018 marca o lugar dela).
  FindWindow $3 "#32770" "" $HWNDPARENT
  StrCpy $4 0
  ${Do}
    FindWindow $4 "" "" $HWNDPARENT $4
    ${If} $4 = 0
      ${ExitDo}
    ${EndIf}
    ${If} $4 <> $3
      ShowWindow $4 0
    ${EndIf}
  ${Loop}
  System::Call `user32::LoadImageW(p0,w"$PLUGINSDIR\fundo.bmp",i0,i$1,i$2,i0x10)p.r5`
  System::Call `user32::CreateWindowExW(i0,w"STATIC",w"",i0x5400000E,i0,i0,i$1,i$2,p$HWNDPARENT,p0,p0,p0)p.r6`
  StrCpy $fundo $6
  SendMessage $6 0x172 0 $5
  ; A página vira só a barra: 400 x 6, no pé da janela.
  !insertmacro Px $7 40
  !insertmacro Px $8 246
  !insertmacro Px $9 400
  !insertmacro Px $R0 6
  System::Call `user32::SetWindowPos(p$3,p0,i$7,i$8,i$9,i$R0,i0x40)`
  StrCpy $4 0
  ${Do}
    FindWindow $4 "" "" $3 $4
    ${If} $4 = 0
      ${ExitDo}
    ${EndIf}
    ShowWindow $4 0
  ${Loop}
  GetDlgItem $4 $3 1004
  System::Call `uxtheme::SetWindowTheme(p$4,w" ",w" ")`
  System::Call `user32::SetWindowLongW(p$4,i-20,i0)`
  System::Call `user32::SetWindowLongW(p$4,i-16,i0x50000001)`
  SendMessage $4 0x409 0 0xFF007A
  SendMessage $4 0x2001 0 0x3D3433
  System::Call `user32::SetWindowPos(p$4,p0,i0,i0,i$9,i$R0,i0x60)`
  ; No meio da tela.
  System::Call `user32::GetSystemMetrics(i0)i.r7`
  System::Call `user32::GetSystemMetrics(i1)i.r8`
  IntOp $7 $7 - $1
  IntOp $7 $7 / 2
  IntOp $8 $8 - $2
  IntOp $8 $8 / 2
  System::Call `user32::SetWindowPos(p$HWNDPARENT,p0,i$7,i$8,i$1,i$2,i0x60)`
  System::Call `user32::RedrawWindow(p$HWNDPARENT,p0,p0,i0x185)`
  Sleep 500
!macroend

; Troca o app em Electron (até a 0.3.x) por este: fecha, desinstala e segue. Os
; arquivos da pessoa ficam, e a conta e as pastas são herdadas ao abrir (win::adopt).
Var antigoTinha
Var antigoInicio
!define ANTIGO "$LOCALAPPDATA\Programs\rework-desktop"
!define RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro NSIS_HOOK_PREINSTALL
  ${If} $bonito = 1
    !insertmacro JanelaDesenha
  ${EndIf}
  StrCpy $antigoTinha 0
  ${If} ${FileExists} "${ANTIGO}\Uninstall reWork.exe"
    StrCpy $antigoTinha 1
    !insertmacro Passo antigo
    ReadRegStr $antigoInicio HKCU "${RUNKEY}" "${BUNDLEID}"
    nsExec::Exec 'taskkill /F /IM "${MAINBINARYNAME}.exe"'
    Pop $0
    Sleep 1000
    ExecWait '"${ANTIGO}\Uninstall reWork.exe" /currentuser /S _?=${ANTIGO}'
    SetOutPath $INSTDIR
    RMDir /r "${ANTIGO}"
  ${EndIf}
  !insertmacro Passo copiar
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro Passo fim
  ; Mudou de lugar: o início com o Windows aponta para o novo.
  ReadRegStr $0 HKCU "${RUNKEY}" "${BUNDLEID}"
  ${If} $0 != ""
    WriteRegStr HKCU "${RUNKEY}" "${BUNDLEID}" '"$INSTDIR\${MAINBINARYNAME}.exe" --oculto'
  ${EndIf}
  ${If} $bonito = 1
    Sleep 700
    ReadEnvStr $0 REWORK_TESTE
    ${If} $0 == ""
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${Else} ; nos testes, o app recebe a pasta de teste
      Exec "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
    ${EndIf}
  ${EndIf}
  ${If} $antigoTinha = 1
    ${If} $antigoInicio == ""
      CreateDirectory "$APPDATA\${BUNDLEID}"
      FileOpen $0 "$APPDATA\${BUNDLEID}\sem-inicio" w
      FileClose $0
    ${Else}
      WriteRegStr HKCU "${RUNKEY}" "${BUNDLEID}" '"$INSTDIR\${MAINBINARYNAME}.exe" --oculto'
    ${EndIf}
    ; Veio pela atualização automática do app antigo, que não sabe abrir este.
    ; Na janela do instalador, quem abre é a pessoa.
    ReadEnvStr $1 REWORK_TELA
    ${If} ${Silent}
    ${AndIf} $1 == ""
      ${GetParameters} $0
      ClearErrors
      ${GetOptions} $0 "--force-run" $1
      ${If} ${Errors}
        Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --oculto'
      ${Else}
        Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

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

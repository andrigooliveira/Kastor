; Ao desinstalar, tira o atalho "reWork" da lateral do Explorer e o início
; automático. A pasta com os arquivos da pessoa fica onde está.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\CLSID\{7B1F2C54-3D0A-4E6B-9C57-A52E0F6D91C8}"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace\{7B1F2C54-3D0A-4E6B-9C57-A52E0F6D91C8}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\NewStartPanel" "{7B1F2C54-3D0A-4E6B-9C57-A52E0F6D91C8}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "br.rework.desktop"
    DeleteRegKey HKCU "Software\Classes\AllFilesystemObjects\shell\reWork.link"
    DeleteRegKey HKCU "Software\Classes\AllFilesystemObjects\shell\reWork.web"
    DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\reWork.link"
    DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\reWork.web"
  ${endIf}
!macroend

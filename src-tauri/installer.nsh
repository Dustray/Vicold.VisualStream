!macro NSIS_HOOK_POSTINSTALL
  ExecWait '"$INSTDIR\visualstream.exe" --register-associations' $0
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION "VisualStream file association registration failed." /SD IDOK
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ExecWait '"$INSTDIR\visualstream.exe" --unregister-associations' $0
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION "VisualStream file association removal failed." /SD IDOK
  ${EndIf}
!macroend

!include "x64.nsh"

!define VCAM_CLSID "{9B3E5E72-4C1A-4D89-B2F1-7A6E3D9C1045}"
!define VCAM_NAME  "FlipFaces Camera"

!macro customInstall
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}

  WriteRegStr HKLM "Software\Classes\CLSID\${VCAM_CLSID}" "" "${VCAM_NAME}"
  WriteRegStr HKLM "Software\Classes\CLSID\${VCAM_CLSID}\InprocServer32" "" "$INSTDIR\resources\virtual-camera\FlipFacesCamera.dll"
  WriteRegStr HKLM "Software\Classes\CLSID\${VCAM_CLSID}\InprocServer32" "ThreadingModel" "Both"
!macroend

!macro customUnInstall
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}

  DeleteRegKey HKLM "Software\Classes\CLSID\${VCAM_CLSID}"
!macroend

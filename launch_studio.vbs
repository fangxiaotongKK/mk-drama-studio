Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
exePath = root & "\MK" & ChrW(&H77ED) & ChrW(&H5267) & ChrW(&H5DE5) & ChrW(&H574A) & ".exe"
If fso.FileExists(exePath) Then
    sh.Run """" & exePath & """", 0, False
Else
    ps1 = root & "\launch_studio.ps1"
    venvPy = root & "\backend\.venv\Scripts\python.exe"
    If fso.FileExists(venvPy) Then
        sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """", 0, False
    Else
        sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & ps1 & """", 1, False
    End If
End If
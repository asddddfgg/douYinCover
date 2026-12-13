Option Explicit

Dim shell, fso, scriptPath, command, result
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptPath = fso.BuildPath(fso.GetParentFolderName(WScript.ScriptFullName), "tools\native-renderer\open-designer.ps1")
If Not fso.FileExists(scriptPath) Then
    MsgBox "找不到启动脚本：" & vbCrLf & scriptPath & vbCrLf & vbCrLf & "请确认你解压的是完整 ZIP，并从项目根目录双击本文件。", vbCritical, "抖音封面设计器"
    WScript.Quit 1
End If

command = "powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File " & Chr(34) & scriptPath & Chr(34)

' Show the PowerShell window so startup progress and errors are visible.
' The previous hidden launch made failures look like the VBS did nothing.
result = shell.Run(command, 1, False)

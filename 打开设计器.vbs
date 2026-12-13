Option Explicit

Dim shell, fso, projectRoot, scriptPath, powershellPath, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

projectRoot = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(projectRoot, "tools\native-renderer\open-designer.ps1")

If Not fso.FileExists(scriptPath) Then
    MsgBox "找不到启动脚本：" & vbCrLf & scriptPath & vbCrLf & vbCrLf & "请确认你解压的是完整 ZIP，并从项目根目录双击本文件。", vbCritical, "抖音封面设计器"
    WScript.Quit 1
End If

' Resolve Windows PowerShell by its system path instead of relying on PATH/file associations.
powershellPath = fso.BuildPath(shell.ExpandEnvironmentStrings("%SystemRoot%"), "System32\WindowsPowerShell\v1.0\powershell.exe")
If Not fso.FileExists(powershellPath) Then
    powershellPath = "powershell.exe"
End If

shell.CurrentDirectory = projectRoot
command = Chr(34) & powershellPath & Chr(34) & " -NoLogo -NoProfile -ExecutionPolicy Bypass -File " & Chr(34) & scriptPath & Chr(34)

' Keep the PowerShell console visible: startup progress and actionable errors must not disappear.
shell.Run command, 1, False

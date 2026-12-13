Option Explicit

Dim shell, fso, projectRoot, scriptPath, powershellPath, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

projectRoot = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(projectRoot, "tools\native-renderer\open-designer.ps1")

If Not fso.FileExists(scriptPath) Then
    MsgBox DecodeUnicode("627E 4E0D 5230 542F 52A8 811A 672C FF1A") & vbCrLf & scriptPath & vbCrLf & vbCrLf & DecodeUnicode("8BF7 786E 8BA4 4F60 89E3 538B 7684 662F 5B8C 6574 20 5A 49 50 FF0C 5E76 4ECE 9879 76EE 6839 76EE 5F55 53CC 51FB 672C 6587 4EF6 3002") , vbCritical, DecodeUnicode("6296 97F3 5C01 9762 8BBE 8BA1 5668")
    WScript.Quit 1
End If

' Resolve Windows PowerShell by its system path instead of relying on PATH/file associations.
powershellPath = fso.BuildPath(shell.ExpandEnvironmentStrings("%SystemRoot%"), "System32\WindowsPowerShell\v1.0\powershell.exe")
If Not fso.FileExists(powershellPath) Then
    powershellPath = "powershell.exe"
End If

shell.CurrentDirectory = projectRoot
command = Chr(34) & powershellPath & Chr(34) & " -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " & Chr(34) & scriptPath & Chr(34)

' Run PowerShell without a console; startup failures are shown by the launcher's message box.
shell.Run command, 0, False

Function DecodeUnicode(ByVal hexCodes)
    Dim parts, i, result
    parts = Split(hexCodes, " ")
    For i = 0 To UBound(parts)
        result = result & ChrW(CLng("&H" & parts(i)))
    Next
    DecodeUnicode = result
End Function

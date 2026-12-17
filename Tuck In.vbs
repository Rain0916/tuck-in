Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = fso.BuildPath(appDir, "node_modules\electron\dist\electron.exe")

If fso.FileExists(electronExe) Then
  sh.CurrentDirectory = appDir
  sh.Run """" & electronExe & """ .", 1, False
Else
  sh.CurrentDirectory = appDir
  sh.Run "cmd.exe /c npm install && """ & electronExe & """ .", 1, False
End If

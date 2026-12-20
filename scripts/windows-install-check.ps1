# Checks the Windows installer on a clean Windows (CI): TaskdeskSetup.exe of build A installs Dreamshift per person, the
# app starts once (TASKDESK_SMOKE=1: it draws its first page and quits), the Start menu shortcut is there, and
# Update.exe updates it from build B's RELEASES and .nupkg, the files the app's updater downloads (electron/updater.cjs).
#
#   pwsh scripts/windows-install-check.ps1 -A dist-desktop/a/installer -VersionA 0.0.1 -B dist-desktop/b/installer -VersionB 0.0.2
#   -B https://github.com/<owner>/<repo>/releases/download/desktop-v0.1.12   (update from a published release)
#   -Clean   removes an earlier install first
param(
  [Parameter(Mandatory)] [string] $A,
  [Parameter(Mandatory)] [string] $VersionA,
  [string] $B,
  [string] $VersionB,
  [switch] $Clean,
  # A's TaskdeskSetup.exe is our starter (scripts/windows-setup): install it twice at once, then once more over it.
  [switch] $Starter
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/windows-props.ps1"
$env:TASKDESK_SMOKE = '1'
$env:TASKDESK_URL = 'http://127.0.0.1:9'
$root = Join-Path $env:LOCALAPPDATA 'taskdesk'
if ($Clean -and (Test-Path $root)) {
  Get-Process Taskdesk -ErrorAction SilentlyContinue | Stop-Process -Force
  if (Test-Path (Join-Path $root 'Update.exe')) { $un = Start-Process -FilePath (Join-Path $root 'Update.exe') -ArgumentList '--uninstall', '-s' -PassThru; [void]$un.WaitForExit(180000) }
  Start-Sleep -Seconds 3
  Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
  Write-Host 'ok: earlier install removed'
}

function Wait-For([string] $what, [scriptblock] $ok, [int] $seconds = 180) {
  for ($i = 0; $i -lt $seconds; $i += 2) {
    if (& $ok) { Write-Host "ok: $what"; return }
    Start-Sleep -Seconds 2
  }
  throw "Timed out: $what"
}

# 1. Install A (silent, per person, no admin). With -Starter twice at once: the second waits for the first (one
# setup at a time) and then finds it installed; both end with 0.
$setupA = Join-Path $A 'TaskdeskSetup.exe'
if ($Starter) {
  $one = Start-Process -FilePath $setupA -ArgumentList '--silent' -PassThru
  $two = Start-Process -FilePath $setupA -ArgumentList '--silent' -PassThru
  $one.WaitForExit(); $two.WaitForExit()
  if ($one.ExitCode -ne 0 -or $two.ExitCode -ne 0) { throw "Two setups at once ended with $($one.ExitCode) and $($two.ExitCode)" }
  Write-Host 'ok: two setups at once'
} else {
  Start-Process -FilePath $setupA -ArgumentList '--silent' -Wait
}
Wait-For "app-$VersionA installed" { Test-Path (Join-Path $root "app-$VersionA\Taskdesk.exe") }
Wait-For 'Update.exe' { Test-Path (Join-Path $root 'Update.exe') }
$programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
Wait-For 'Start menu shortcut' { Get-ChildItem -Path $programs -Recurse -Include 'Dreamshift*.lnk','Taskdesk*.lnk' -ErrorAction SilentlyContinue }

# The shortcut carries the id the app claims (electron/updater.cjs SQUIRREL_ID; the taskbar takes the button's icon
# from the shortcut of that id) and an icon file that is there (the stub in the install folder, not app-<version>\).
function Check-Shortcut([string] $when) {
  $lnk = Get-ChildItem -Path $programs -Recurse -Include 'Dreamshift*.lnk','Taskdesk*.lnk' | Select-Object -First 1
  $sc = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk.FullName)
  $id = [AppModel]::OfFile($lnk.FullName, 5)
  if ($id -cne 'com.squirrel.taskdesk.Taskdesk') { throw "Shortcut ($when) has AppUserModelID '$id', the app claims com.squirrel.taskdesk.Taskdesk" }
  $icon = ($sc.IconLocation -split ',')[0]
  if (-not $icon -or -not (Test-Path $icon)) { throw "Shortcut ($when) icon file '$icon' is not there" }
  if ($icon -match '\\app-[0-9]') { throw "Shortcut ($when) icon '$icon' is in a version folder an update deletes" }
  Write-Host "ok: shortcut ($when) id $id, icon $icon"
}
Check-Shortcut 'installed'

# 1b. With -Starter: the setup run again over the installed version leaves the install alone (Squirrel's own setup
# deleted the whole folder and installed anew, ending a running app).
if ($Starter) {
  $mark = Join-Path $root 'kept-by-setup.txt'
  Set-Content -Path $mark -Value 'x'
  $again = Start-Process -FilePath $setupA -ArgumentList '--silent' -PassThru -Wait
  if ($again.ExitCode -ne 0) { throw "The setup over the installed app ended with $($again.ExitCode)" }
  if (-not (Test-Path $mark)) { throw 'The setup over the installed app installed it anew' }
  Remove-Item $mark
  Write-Host 'ok: setup over the installed version changes nothing'

  # 1c. Uninstalled (silent, -s, as winget does: no question about the settings, they stay), with files left behind: the setup
  # installs anew instead of starting a Dreamshift that is no longer there (it ended without a word, #1848).
  $entry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\taskdesk'
  if (-not (Test-Path $entry)) { throw 'No uninstall entry after the install' }
  # Not -Wait: that waits for every descendant too, so the cleanup's own PowerShell; a question it showed would hang here.
  $un = Start-Process -FilePath (Join-Path $root 'Update.exe') -ArgumentList '--uninstall', '-s' -PassThru
  if (-not $un.WaitForExit(180000)) { throw 'Update.exe --uninstall -s still runs after 3 min' }
  Wait-For 'uninstall entry gone' { -not (Test-Path $entry) }
  # The uninstall removes the whole install folder once Update.exe has ended (uninstallCleanup in electron/updater.cjs);
  # the settings in %APPDATA%\Taskdesk stay.
  # Wait for it; when the folder stays, show what stayed, both logs and the running PowerShells, then fail.
  $gone = $false
  for ($i = 0; $i -lt 45; $i++) { if (-not (Test-Path $root)) { $gone = $true; break }; Start-Sleep -Seconds 2 }
  if ($gone) { Write-Host 'ok: install folder gone after the uninstall' }
  else {
    Write-Host 'The install folder stayed after the uninstall (uninstallCleanup in electron/updater.cjs)'
    Get-ChildItem -Recurse -Force $root -ErrorAction SilentlyContinue | Select-Object -First 30 | ForEach-Object { Write-Host "left: $($_.FullName)" }
    foreach ($name in 'taskdesk-uninstall-hook.log', 'taskdesk-uninstall.log') {
      $log = Join-Path $env:TEMP $name
      if (Test-Path $log) { Write-Host "--- $name"; Get-Content $log | Write-Host } else { Write-Host "No $name in $env:TEMP" }
    }
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ForEach-Object { Write-Host "powershell $($_.ProcessId): $($_.CommandLine)" }
    throw 'The install folder stayed after the uninstall'
  }
  # What an uninstall of an older app left behind: Update.exe and an app folder with Taskdesk.exe.
  $left = Join-Path $root "app-$VersionA"
  New-Item -ItemType Directory -Force -Path $left | Out-Null
  Set-Content -Path (Join-Path $left 'Taskdesk.exe') -Value 'left over'
  Set-Content -Path (Join-Path $root 'Update.exe') -Value 'left over'
  $re = Start-Process -FilePath $setupA -ArgumentList '--silent' -PassThru -Wait
  if ($re.ExitCode -ne 0) { throw "The setup after an uninstall ended with $($re.ExitCode)" }
  Wait-For 'installed again after an uninstall' { (Test-Path $entry) -and ((Get-Item (Join-Path $left 'Taskdesk.exe')).Length -gt 1MB) }
  Wait-For 'Start menu shortcut again' { Get-ChildItem -Path $programs -Recurse -Include 'Dreamshift*.lnk','Taskdesk*.lnk' -ErrorAction SilentlyContinue }
  Check-Shortcut 'installed again'
}

# 2. The installed exe carries our icon and version (rcedit), not Electron's.
$info = (Get-Item (Join-Path $root "app-$VersionA\Taskdesk.exe")).VersionInfo
if ($info.ProductName -notin @('Dreamshift', 'Taskdesk')) { throw "ProductName is '$($info.ProductName)'" }
if (-not $info.FileVersion.StartsWith($VersionA)) { throw "FileVersion is '$($info.FileVersion)'" }
Write-Host "ok: Taskdesk.exe $($info.FileVersion)"
# Update.exe is what Windows Startup apps and its sign-in toast read (#5737). Checked on -Starter (the current build),
# not when -A is an older published release in the update check.
if ($Starter) {
  $updateInfo = (Get-Item (Join-Path $root 'Update.exe')).VersionInfo
  foreach ($field in @('ProductName', 'FileDescription', 'CompanyName')) {
    if ($updateInfo.$field -cne 'Dreamshift') { throw "Update.exe $field is '$($updateInfo.$field)'" }
  }
  if (-not $updateInfo.FileVersion.StartsWith($VersionA)) { throw "Update.exe FileVersion is '$($updateInfo.FileVersion)'" }
  Write-Host "ok: Update.exe $($updateInfo.FileDescription) ($($updateInfo.CompanyName)) $($updateInfo.FileVersion)"
}

# 3. The installed app starts and draws its first page.
$p = Start-Process -FilePath (Join-Path $root "app-$VersionA\Taskdesk.exe") -PassThru -Wait
if ($p.ExitCode -ne 0) { throw "The installed app exited with $($p.ExitCode)" }
Write-Host 'ok: installed app starts'

# 4. Update to B from its release files: a folder, or a GitHub release's download address (what the app's updater uses).
if ($B) {
  $feed = if ($B -match '^https://') { $B } else { (Resolve-Path $B).Path }
  & (Join-Path $root 'Update.exe') "--update=$feed" | Out-Host
  Wait-For "updated to app-$VersionB" { Test-Path (Join-Path $root "app-$VersionB\Taskdesk.exe") }
  $p = Start-Process -FilePath (Join-Path $root "app-$VersionB\Taskdesk.exe") -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw "The updated app exited with $($p.ExitCode)" }
  Write-Host 'ok: updated app starts'
  Check-Shortcut 'updated'
}
Get-Process Taskdesk -ErrorAction SilentlyContinue | Stop-Process -Force

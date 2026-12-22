# Import from your computer on a Windows PC (server/computerimport.ts): the shared part of the scan and the read.
# Windows PowerShell 5.1 and PowerShell 7 alike. Reads files only; never runs Claude's servers.
$TAB = [char]9
function P($k, $v) { Write-Output ($k + $TAB + ((($v | Out-String) -replace '[\r\n\t]+', ' ').Trim())) }
# A JSON file as dictionaries, or $null. 5.1's ConvertFrom-Json stops at 2 MB (~/.claude.json grows larger), so there
# the .NET serializer reads it without that limit.
function J($f) {
  if (-not $f -or -not (Test-Path -LiteralPath $f -PathType Leaf)) { return $null }
  try {
    $t = [IO.File]::ReadAllText($f)
    if ($PSVersionTable.PSVersion.Major -ge 6) { return (ConvertFrom-Json -InputObject $t -AsHashtable) }
    Add-Type -AssemblyName System.Web.Extensions
    $s = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $s.MaxJsonLength = [int]::MaxValue
    return $s.DeserializeObject($t)
  } catch { return $null }
}
# The home folder as Claude Code and git see it (USERPROFILE). Windows PowerShell's $HOME can be another folder on a
# managed PC (HOMEDRIVE/HOMEPATH on a network drive).
$UH = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
# Claude Code's folder: CLAUDE_CONFIG_DIR when set (the desktop app leaves it out of the commands it runs, so also the
# person's own setting in Windows), else ~/.claude.
$ccd = $env:CLAUDE_CONFIG_DIR
if (-not $ccd) { try { $ccd = [Environment]::GetEnvironmentVariable('CLAUDE_CONFIG_DIR', 'User') } catch { $ccd = $null } }
$CD = if ($ccd) { $ccd } else { Join-Path $UH '.claude' }
# Keys inside arguments and URLs never leave the PC in the scan: the same rules as kit/lib/wincomputer.mjs (KEYISH,
# keyArg, maskArgs, maskUrl), which names them on the server.
$KEYISH = '(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|AUTH|CREDENTIAL|COOKIE|SESSION|BEARER)'
function IsKeyArg($x) { return ($x -cmatch '^[A-Za-z0-9_+=][A-Za-z0-9_+=-]{19,}$' -and $x -match '[0-9]' -and $x -match '[A-Za-z]') }
function MaskArgs($a) {
  $out = @()
  $prev = ''
  foreach ($y in @($a)) {
    $x = [string]$y
    $kv = [regex]::Match($x, '^(--?[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_]*)=(.+)$')
    if ($prev -match '^--?[A-Za-z0-9_-]+$' -and $prev -match $KEYISH -and -not $x.StartsWith('-') -and $x -notmatch '^\$\{[A-Za-z0-9_]+\}$') { $out += '<key>' }
    elseif ($kv.Success -and $kv.Groups[1].Value -match $KEYISH -and $kv.Groups[2].Value -notmatch '^\$\{[A-Za-z0-9_]+\}$') { $out += ($kv.Groups[1].Value + '=<key>') }
    elseif (IsKeyArg $x) { $out += '<key>' }
    else { $out += $x }
    $prev = $x
  }
  return ,$out
}
function MaskUrl($u) {
  if ($u -match '^https?://[^/?#]*@') { return '<userinfo>' }
  $m = [regex]::Match($u, '^(https?://[^/?#]+)([^?#]*)(\?[^#]*)?')
  if (-not $m.Success) { return '' }
  $path = (@($m.Groups[2].Value -split '/') | ForEach-Object { if (IsKeyArg $_) { '<key>' } else { $_ } }) -join '/'
  $q = ''
  if ($m.Groups[3].Success) {
    $q = '?' + ((@($m.Groups[3].Value.Substring(1) -split '&') | ForEach-Object { $i = $_.IndexOf('='); if ($i -ge 0 -and $_.Length -gt $i + 1 -and $_.Substring($i + 1) -notmatch '^\$\{[A-Za-z0-9_]+\}$') { $_.Substring(0, $i) + '=<key>' } else { $_ } }) -join '&')
  }
  return $m.Groups[1].Value + $path + $q
}
# A value as one text with sorted keys: two setups compare equal whatever order their keys came in.
# Sorted ordinal (the same order as JavaScript's sort, the same in every run); each text with its length first, so no
# two setups give one text.
function Ordinal($list) {
  [string[]]$a = @($list | ForEach-Object { [string]$_ })
  [Array]::Sort($a, [StringComparer]::Ordinal)
  return ,$a
}
function Canon($v) {
  if ($v -is [System.Collections.IDictionary]) { return '{' + (((Ordinal @($v.Keys)) | ForEach-Object { [string]$_.Length + ':' + $_ + '=' + (Canon $v[$_]) }) -join ',') + '}' }
  if ($v -is [System.Collections.IList]) { return '[' + ((@($v) | ForEach-Object { Canon $_ }) -join ',') + ']' }
  if ($null -eq $v) { return 'n' }
  $t = [string]$v
  return [string]$t.Length + ':' + $t
}
# Claude's MCP servers: Claude's desktop app first, then Claude Code (its name wins), then each Claude Code project's
# own (projects.<folder>.mcpServers, folders sorted; a name taken by another setup gets <name>-2, -3, ...; the same
# setup comes once; the same rule as claudeServers in kit/lib/export.mjs). Values only with $withValues (the import);
# the scan keeps names, and placeholders like ${NAME}.
function Servers($withValues) {
  $all = @{}
  $srcs = @()
  if ($env:APPDATA) { $srcs += ,(J (Join-Path $env:APPDATA 'Claude\claude_desktop_config.json')) }
  $cj = J (Join-Path $CD '.claude.json')
  if (-not $cj) { $cj = J (Join-Path $UH '.claude.json') }
  $srcs += ,$cj
  foreach ($src in $srcs) {
    if (-not ($src -is [System.Collections.IDictionary])) { continue }
    $m = $src['mcpServers']
    if (-not ($m -is [System.Collections.IDictionary])) { continue }
    foreach ($k in @($m.Keys)) { $all[[string]$k] = $m[$k] }
  }
  if ($cj -is [System.Collections.IDictionary] -and $cj['projects'] -is [System.Collections.IDictionary]) {
    $pr = $cj['projects']
    foreach ($d in (Ordinal @($pr.Keys))) {
      if (-not ($pr[$d] -is [System.Collections.IDictionary])) { continue }
      $m = $pr[$d]['mcpServers']
      if (-not ($m -is [System.Collections.IDictionary])) { continue }
      foreach ($k in (Ordinal @($m.Keys))) {
        $s = $m[$k]
        if (-not ($s -is [System.Collections.IDictionary])) { continue }
        $n = $k
        $i = 2
        $dup = $false
        while ($all.ContainsKey($n)) {
          if ((Canon $all[$n]) -ceq (Canon $s)) { $dup = $true; break }
          $n = $k + '-' + $i
          $i++
        }
        if (-not $dup) { $all[$n] = $s }
      }
    }
  }
  $out = @{}
  foreach ($k in @($all.Keys)) {
    $s = $all[$k]
    if (-not ($s -is [System.Collections.IDictionary])) { continue }
    $o = @{}
    foreach ($f in 'type', 'url', 'command', 'headersHelper') { if ($s[$f] -is [string]) { $o[$f] = $s[$f] } }
    if ($o['url'] -and -not $withValues) { $o['url'] = MaskUrl $o['url'] }
    if ($null -ne $s['args']) {
      $o['args'] = @(@($s['args']) | ForEach-Object { [string]$_ })
      if (-not $withValues) { $o['args'] = MaskArgs $o['args'] }
    }
    foreach ($f in 'env', 'headers') {
      if (-not ($s[$f] -is [System.Collections.IDictionary])) { continue }
      $e = @{}
      foreach ($n in @($s[$f].Keys)) {
        $v = [string]$s[$f][$n]
        $e[[string]$n] = if ($withValues -or $v -match '^\$\{[A-Za-z0-9_]+\}$') { $v } else { '' }
      }
      $o[$f] = $e
    }
    $out[$k] = $o
  }
  return $out
}
# Claude Code's memory files: its old folder and each project's.
function MemFiles {
  $d = Join-Path $CD 'memory'
  if (Test-Path -LiteralPath $d -PathType Container) { Get-ChildItem -LiteralPath $d -Filter *.md -File -ErrorAction SilentlyContinue | ForEach-Object { @{ dir = 'memory'; f = $_ } } }
  $p = Join-Path $CD 'projects'
  if (Test-Path -LiteralPath $p -PathType Container) {
    foreach ($q in @(Get-ChildItem -LiteralPath $p -Directory -ErrorAction SilentlyContinue)) {
      $m = Join-Path $q.FullName 'memory'
      if (Test-Path -LiteralPath $m -PathType Container) { Get-ChildItem -LiteralPath $m -Filter *.md -File -ErrorAction SilentlyContinue | ForEach-Object { @{ dir = 'projects/' + $q.Name; f = $_ } } }
    }
  }
}

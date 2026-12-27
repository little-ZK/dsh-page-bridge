<#
  dsh-page-bridge 安装脚本（Windows PowerShell 5.1 / PowerShell 7 均可）

  用法（在本目录下）：
    powershell -ExecutionPolicy Bypass -File .\install.ps1
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileDir "C:\Users\你\.dsh\profiles\desktop"
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall

  profile 自动探测顺序：
    -ProfileDir 参数 → 环境变量 DSH_PROFILE_DIR
    → DSH Desktop 自己的配置（%APPDATA%\DSH Desktop\data-directory\state.json 的 activeHome
       + profile-selection\state.json 的 active）
    → $env:DSH_HOME\profiles\desktop → %USERPROFILE%\.dsh\profiles\desktop
    → profiles 目录下唯一的 profile

  做的事：把本目录（解压到哪都行）以 link: 方式挂进 profile 的 dependencies，
  加入 dsh.profile.bundles，并在 profile\node_modules 下建 junction。
  安装/卸载后都需要完全退出并重启 DSH Desktop。
#>
param(
  [switch]$Uninstall,
  [switch]$DryRun,
  [string]$ProfileDir
)
$ErrorActionPreference = 'Stop'

$pluginDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Get-DesktopProfileDir {
  if (-not $env:APPDATA) { return $null }
  $base = Join-Path $env:APPDATA 'DSH Desktop'
  $stateFile = Join-Path (Join-Path $base 'data-directory') 'state.json'
  if (-not (Test-Path $stateFile)) { return $null }
  try { $st = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
  if (-not $st.activeHome) { return $null }
  $prof = 'desktop'
  $selFile = Join-Path (Join-Path $base 'profile-selection') 'state.json'
  if (Test-Path $selFile) {
    try { $sel = Get-Content $selFile -Raw -Encoding UTF8 | ConvertFrom-Json; if ($sel.active) { $prof = $sel.active } } catch {}
  }
  $p = Join-Path (Join-Path $st.activeHome 'profiles') $prof
  if (Test-Path (Join-Path $p 'package.json')) { return $p }
  return $null
}

function Find-ProfileDir {
  param([string]$explicit)

  if ($explicit) { return $explicit }
  if ($env:DSH_PROFILE_DIR) { return $env:DSH_PROFILE_DIR }

  $desktop = Get-DesktopProfileDir
  if ($desktop) { return $desktop }

  $homes = @()
  if ($env:DSH_HOME) { $homes += $env:DSH_HOME }
  if ($HOME) { $homes += (Join-Path $HOME '.dsh') }

  foreach ($h in $homes) {
    $p = Join-Path (Join-Path $h 'profiles') 'desktop'
    if (Test-Path (Join-Path $p 'package.json')) { return $p }
  }
  foreach ($h in $homes) {
    $profiles = Join-Path $h 'profiles'
    if (-not (Test-Path $profiles)) { continue }
    $cands = @(Get-ChildItem $profiles -Directory -ErrorAction SilentlyContinue |
      Where-Object { Test-Path (Join-Path $_.FullName 'package.json') })
    if ($cands.Count -eq 1) { return $cands[0].FullName }
    if ($cands.Count -gt 1) {
      $names = ($cands | ForEach-Object { $_.Name }) -join ', '
      throw "找到多个 profile（$names），请用 -ProfileDir 指定其中一个。"
    }
  }
  return $null
}

function Set-JsonProp {
  param($obj, [string]$name, $value)
  $prop = $obj.PSObject.Properties[$name]
  if ($prop) { $prop.Value = $value }
  else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

function Add-JsonPropIfMissing {
  param($obj, [string]$name, $value)
  if (-not $obj.PSObject.Properties[$name]) {
    $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value
  }
}

$ProfileDir = Find-ProfileDir -explicit $ProfileDir
if (-not $ProfileDir) {
  Write-Host '找不到 DSH profile。' -ForegroundColor Yellow
  Write-Host '请用 -ProfileDir 指定，例如：'
  Write-Host '  .\install.ps1 -ProfileDir "$env:USERPROFILE\.dsh\profiles\desktop"'
  Write-Host '（如果你的 DSH_HOME 在别处：$env:DSH_HOME\profiles\<profile 名>）'
  exit 1
}
if (-not (Test-Path $ProfileDir)) { throw "profile 目录不存在：$ProfileDir" }
if ($DryRun) { Write-Host "detected profile: $ProfileDir"; exit 0 }

$pkgPath = Join-Path $ProfileDir 'package.json'
if (-not (Test-Path $pkgPath)) { throw "找不到 package.json：$pkgPath（确认 -ProfileDir 指向正确的 profile 目录）" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "$pkgPath.bak-pagebridge-$stamp"
Copy-Item $pkgPath $backup -Force

$j = Get-Content $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json

Add-JsonPropIfMissing $j 'dependencies' ([pscustomobject]@{})
Add-JsonPropIfMissing $j 'dsh' ([pscustomobject]@{})
Add-JsonPropIfMissing $j.dsh 'profile' ([pscustomobject]@{})
Add-JsonPropIfMissing $j.dsh.profile 'bundles' @()

$bundles = @($j.dsh.profile.bundles)
$linkPath = Join-Path (Join-Path $ProfileDir 'node_modules') 'dsh-page-bridge'

if ($Uninstall) {
  $dep = $j.dependencies.PSObject.Properties['dsh-page-bridge']
  if ($dep) { $j.dependencies.PSObject.Properties.Remove('dsh-page-bridge') }
  $j.dsh.profile.bundles = @($bundles | Where-Object { $_ -ne 'dsh-page-bridge' })
  if (Test-Path $linkPath) { Remove-Item $linkPath -Force -Recurse }
  $json = $j | ConvertTo-Json -Depth 12
  [System.IO.File]::WriteAllText($pkgPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "已从 $ProfileDir 卸载 dsh-page-bridge。"
  Write-Host "原配置备份：$backup"
  Write-Host '请完全退出并重启 DSH Desktop。'
  exit 0
}

Set-JsonProp $j.dependencies 'dsh-page-bridge' ("link:" + $pluginDir)
if ($bundles -notcontains 'dsh-page-bridge') { $bundles += 'dsh-page-bridge' }
$j.dsh.profile.bundles = $bundles

$json = $j | ConvertTo-Json -Depth 12
[System.IO.File]::WriteAllText($pkgPath, $json, (New-Object System.Text.UTF8Encoding($false)))

if (-not (Test-Path $linkPath)) {
  New-Item -ItemType Junction -Path $linkPath -Target $pluginDir | Out-Null
}

Write-Host "已安装 dsh-page-bridge → $ProfileDir"
Write-Host "1) 原配置备份：$backup"
Write-Host '2) 请完全退出并重启 DSH Desktop'
Write-Host "3) 重启后 token 文件：$pluginDir\data\token.txt"
Write-Host '卸载：.\install.ps1 -Uninstall'

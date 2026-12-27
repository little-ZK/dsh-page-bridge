# dsh-page-bridge 安装脚本：把插件接入 DSH profile（默认 desktop）。
# 用法：
#   pwsh -File install.ps1            # 安装
#   pwsh -File install.ps1 -Uninstall # 卸载
# 安装/卸载后都需要完全退出并重启 DSH Desktop。
param(
  [switch]$Uninstall,
  [string]$ProfileDir = $(if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { 'D:\DSH-Desktop\data\profiles\desktop' })
)
$ErrorActionPreference = 'Stop'
$pluginDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkgPath = Join-Path $ProfileDir 'package.json'
if (-not (Test-Path $pkgPath)) { throw "找不到 profile package.json：$pkgPath（用 -ProfileDir 指定）" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Copy-Item $pkgPath "$pkgPath.bak-pagebridge-$stamp" -Force
$j = Get-Content $pkgPath -Raw | ConvertFrom-Json -AsHashtable

if (-not $j.dependencies) { $j.dependencies = @{} }
if (-not $j.dsh) { $j.dsh = @{} }
if (-not $j.dsh.profile) { $j.dsh.profile = @{} }
if (-not $j.dsh.profile.bundles) { $j.dsh.profile.bundles = @() }

$bundles = @($j.dsh.profile.bundles)
$linkPath = Join-Path (Join-Path $ProfileDir 'node_modules') 'dsh-page-bridge'

if ($Uninstall) {
  $j.dependencies.Remove('dsh-page-bridge')
  $j.dsh.profile.bundles = @($bundles | Where-Object { $_ -ne 'dsh-page-bridge' })
  if (Test-Path $linkPath) { Remove-Item $linkPath -Force -Recurse }
  ($j | ConvertTo-Json -Depth 12) | Set-Content -Encoding utf8 $pkgPath
  Write-Host '已卸载 dsh-page-bridge（备份在 package.json.bak-pagebridge-*）。请重启 DSH Desktop。'
  return
}

$j.dependencies['dsh-page-bridge'] = "link:$pluginDir"
if ($bundles -notcontains 'dsh-page-bridge') { $bundles += 'dsh-page-bridge' }
$j.dsh.profile.bundles = $bundles
($j | ConvertTo-Json -Depth 12) | Set-Content -Encoding utf8 $pkgPath

if (-not (Test-Path $linkPath)) {
  New-Item -ItemType Junction -Path $linkPath -Target $pluginDir | Out-Null
}

Write-Host "已安装 dsh-page-bridge → $ProfileDir"
Write-Host "1) 备份：$pkgPath.bak-pagebridge-$stamp"
Write-Host "2) 请完全退出并重启 DSH Desktop"
Write-Host "3) 重启后 token 文件在：$pluginDir\data\token.txt"

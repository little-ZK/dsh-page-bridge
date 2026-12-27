<#
  打包发布：生成 dist\dsh-page-bridge-<version>.zip（zip 内顶层目录为 dsh-page-bridge\）
  用法：
    powershell -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\build-release.ps1 -OutDir D:\out
#>
param([string]$OutDir)
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $scriptDir
$pkg = Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = $pkg.version
if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }
New-Item -ItemType Directory -Force $OutDir | Out-Null

$stage = Join-Path $env:TEMP ("dsh-pb-stage-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$dest = Join-Path $stage 'dsh-page-bridge'
New-Item -ItemType Directory -Force $dest | Out-Null

try {
  foreach ($f in @('package.json', 'cordis.patch.yml', 'README.md', 'LICENSE', 'install.ps1')) {
    Copy-Item (Join-Path $root $f) (Join-Path $dest $f) -Force
  }
  foreach ($d in @('lib', 'extension', 'docs', 'tools')) {
    Copy-Item (Join-Path $root $d) (Join-Path $dest $d) -Recurse -Force
  }
  # 不带运行期数据与开发目录（data/ 含 token，绝不能进包）
  $zip = Join-Path $OutDir ("dsh-page-bridge-$ver.zip")
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
  Write-Host "built: $zip"
  Write-Host "size:  $([math]::Round((Get-Item $zip).Length / 1KB, 1)) KB"
}
finally {
  if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
}

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$McpSrc = Join-Path $RepoRoot 'mcp-server'
$ResourcesDir = Join-Path $RepoRoot 'src-tauri\resources'
$StageDir = Join-Path $ResourcesDir 'mcp-server'

Write-Host "==> Building mcp-server..." -ForegroundColor White
Push-Location $McpSrc
npm run build
Pop-Location

Write-Host "==> Staging trimmed Windows mcp-server (including FFmpeg, FFprobe, Playwright, Babylon.js) into $StageDir..." -ForegroundColor White
if (Test-Path $StageDir) {
  Remove-Item -Recurse -Force $StageDir
}
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

Copy-Item (Join-Path $McpSrc 'package.json') $StageDir -Force
Copy-Item (Join-Path $McpSrc 'dist') (Join-Path $StageDir 'dist') -Recurse -Force
Copy-Item (Join-Path $RepoRoot 'scripts\install-deps.ps1') (Join-Path $ResourcesDir 'install-deps.ps1') -Force

# Copy production node_modules (skip typescript / @types dev deps; KEEP three, ffmpeg-static, ffprobe-static, playwright-core!)
robocopy (Join-Path $McpSrc 'node_modules') (Join-Path $StageDir 'node_modules') /E /NFL /NDL /NJH /NJS /NC /NS `
  /XD typescript "@types" `
      "ffprobe-static\bin\darwin" `
      "ffprobe-static\bin\linux" `
      "ffprobe-static\bin\win32\ia32" | Out-Null

if ($LASTEXITCODE -ge 8) {
  throw "robocopy failed with exit code $LASTEXITCODE"
}
$global:LASTEXITCODE = 0

# Trim unused non-Windows ffprobe binaries cleanly if robocopy matched partial path
$FfprobeBin = Join-Path $StageDir 'node_modules\ffprobe-static\bin'
foreach ($unused in @('darwin', 'linux', 'win32\ia32')) {
  $p = Join-Path $FfprobeBin $unused
  if (Test-Path $p) { Remove-Item -Recurse -Force $p }
}

# Verify every required runtime artifact for SFX, VFX, Babylon.js 3D, and editing is present!
$requiredFiles = @(
  (Join-Path $StageDir 'dist\index.js'),
  (Join-Path $StageDir 'dist\bridge.js'),
  (Join-Path $StageDir 'node_modules\babylonjs\babylon.js'),
  (Join-Path $StageDir 'node_modules\babylonjs-loaders\babylonjs.loaders.min.js'),
  (Join-Path $StageDir 'node_modules\babylonjs-serializers\babylonjs.serializers.min.js'),
  (Join-Path $StageDir 'node_modules\ffmpeg-static\ffmpeg.exe'),
  (Join-Path $StageDir 'node_modules\ffprobe-static\bin\win32\x64\ffprobe.exe'),
  (Join-Path $StageDir 'node_modules\playwright-core\cli.js'),
  (Join-Path $ResourcesDir 'install-deps.ps1')
)
foreach ($req in $requiredFiles) {
  if (-not (Test-Path $req)) {
    throw "Missing required staged runtime file: $req"
  }
}

$SizeMB = [math]::Round(((Get-ChildItem -Recurse $StageDir -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "==> Staged mcp-server + install-deps.ps1 successfully ($SizeMB MB)." -ForegroundColor Green

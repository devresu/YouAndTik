param(
  [switch]$Quiet,
  [switch]$SkipWinget
)

$ErrorActionPreference = 'Continue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Step($msg) {
  if (-not $Quiet) { Write-Host "==> $msg" -ForegroundColor Cyan }
}
function Ok($msg) {
  if (-not $Quiet) { Write-Host "    [OK] $msg" -ForegroundColor Green }
}
function Warn($msg) {
  if (-not $Quiet) { Write-Host "    [WARN] $msg" -ForegroundColor Yellow }
}

Step "Checking YouAndTik Studio dependencies (SFX, VFX, 3D, Voice, Editing)..."

# 1. Node.js 20+
$nodeOk = $false
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  $nv = (& node -v 2>$null)
  if ($nv -match '^v(\d+)' -and [int]$Matches[1] -ge 20) {
    $nodeOk = $true
    Ok "Node.js $nv"
  }
}
if (-not $nodeOk -and -not $SkipWinget) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Step "Installing Node.js LTS via winget..."
    winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -eq 0) { Ok "Node.js LTS installed (restart app if needed)." }
    else { Warn "Could not install Node.js automatically. Install from https://nodejs.org" }
  } else {
    Warn "Node.js 20+ is required. Install from https://nodejs.org"
  }
}

# 2. Python 3 (needed for neural voiceovers via edge-tts)
$pyExe = $null
foreach ($c in @('python', 'py', 'python3')) {
  $cmd = Get-Command $c -ErrorAction SilentlyContinue
  if ($cmd) {
    & $c --version *> $null
    if ($LASTEXITCODE -eq 0) {
      $pyExe = $c
      Ok "Python found ($c)"
      break
    }
  }
}
if (-not $pyExe -and -not $SkipWinget) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Step "Installing Python 3.12 via winget (for neural voiceovers)..."
    winget install --id Python.Python.3.12 -e --accept-package-agreements --accept-source-agreements
    # Refresh PATH snippet for current session
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    foreach ($c in @('python', 'py', 'python3')) {
      $cmd = Get-Command $c -ErrorAction SilentlyContinue
      if ($cmd) { $pyExe = $c; break }
    }
  } else {
    Warn "Python 3 not found — neural voiceovers will fall back to Windows SAPI voices."
  }
}

# 3. edge-tts (neural voices + millisecond word timestamps for synced captions)
if ($pyExe) {
  & $pyExe -c "import edge_tts" *> $null
  if ($LASTEXITCODE -eq 0) {
    Ok "edge-tts neural voiceover ready"
  } else {
    Step "Installing edge-tts for neural voiceovers & synced captions..."
    & $pyExe -m pip install --user --upgrade edge-tts
    if ($LASTEXITCODE -eq 0) { Ok "edge-tts installed" }
    else { Warn "edge-tts install failed; Windows SAPI fallback remains available." }
  }
}

# 4. Chromium check for VFX, shaders, 3D PBR renders, thumbnails, and direct sign-in
$chromiumFound = $false
$regKeys = @(
  'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoiceLatest\ProgId',
  'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice'
)
$browserPaths = @(
  "$env:LOCALAPPDATA\imput\Helium\Application\chrome.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
foreach ($bp in $browserPaths) {
  if ($bp -and (Test-Path $bp)) {
    $chromiumFound = $true
    Ok "Chromium browser ready ($bp)"
    break
  }
}
if (-not $chromiumFound) {
  $pwCandidates = @(
    (Join-Path $ScriptDir '..\mcp-server\node_modules\playwright-core\cli.js'),
    (Join-Path $ScriptDir 'mcp-server\node_modules\playwright-core\cli.js')
  )
  $pwCli = $pwCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($pwCli -and (Get-Command node -ErrorAction SilentlyContinue)) {
    Step "No Chromium browser found — installing Playwright Chromium for VFX & 3D rendering..."
    & node $pwCli install chromium
    if ($LASTEXITCODE -eq 0) { Ok "Playwright Chromium installed" }
    else { Warn "Failed to install Playwright Chromium. Install Chrome or Edge." }
  } else {
    Warn "No Chromium browser detected. Install Google Chrome, Brave, or Microsoft Edge for VFX/3D/sign-in."
  }
}

# 5. Built-in / bundled runtime confirmation
Ok "FFmpeg, FFprobe, Babylon.js 3D engine, and 45 SFX + 7 Music synth are bundled automatically with YouAndTik."
$blenderPaths = @(Get-ChildItem "$env:ProgramFiles\Blender Foundation" -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName "blender.exe" } | Where-Object { Test-Path $_ })
if ($blenderPaths) {
  Ok "Optional Blender detected ($($blenderPaths[0])) — photoreal EEVEE/Cycles renders enabled!"
} else {
  Warn "Optional: install Blender (winget install BlenderFoundation.Blender) for photoreal EEVEE/Cycles 3D renders."
}
Write-Host ""
Write-Host "YouAndTik dependency setup complete." -ForegroundColor Green

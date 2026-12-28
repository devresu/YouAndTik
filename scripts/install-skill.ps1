param(
  [switch]$RegisterClaudeCode,
  [switch]$InstallSkillCopies
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$McpDir = Join-Path $RepoRoot 'mcp-server'
$McpEntry = Join-Path $McpDir 'dist\index.js'

Write-Host "==> Installing MCP server dependencies..." -ForegroundColor White
Push-Location $McpDir
npm install
Write-Host "==> Building MCP server..." -ForegroundColor White
npm run build
Pop-Location

$NodeBin = (Get-Command node).Source

if ($InstallSkillCopies) {
  $SkillSrc = Join-Path $RepoRoot 'skills\youandtik'
  $Targets = @(
    (Join-Path $env:USERPROFILE '.claude\skills\youandtik'),
    (Join-Path $env:USERPROFILE '.gemini\config\skills\youandtik')
  )
  foreach ($t in $Targets) {
    New-Item -ItemType Directory -Force -Path $t | Out-Null
    Copy-Item -Force -Recurse (Join-Path $SkillSrc '*') $t
    Write-Host "==> Installed skill to: $t" -ForegroundColor Green
  }
}

if ($RegisterClaudeCode) {
  if (Get-Command claude -ErrorAction SilentlyContinue) {
    Write-Host "==> Registering MCP server in Claude Code..." -ForegroundColor White
    claude mcp add --scope user youandtik -- "$NodeBin" "$McpEntry"
  } else {
    Write-Host "(!) 'claude' CLI not found on PATH. Run manually once installed:" -ForegroundColor Yellow
  }
}

Write-Host ""
Write-Host "=== Setup complete! ===" -ForegroundColor Green
Write-Host "Claude Code CLI command:"
Write-Host "  claude mcp add --scope user youandtik -- `"$NodeBin`" `"$McpEntry`""
Write-Host ""
Write-Host "Antigravity (~/.gemini/antigravity/mcp_config.json) / Claude Desktop (%APPDATA%\Claude\claude_desktop_config.json):"
@{
  mcpServers = @{
    youandtik = @{
      command = $NodeBin
      args    = @($McpEntry)
    }
  }
} | ConvertTo-Json -Depth 4

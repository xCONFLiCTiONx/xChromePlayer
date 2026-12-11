$ErrorActionPreference = 'Stop'

$SourceDir = $PSScriptRoot
$ProjectName = Split-Path $SourceDir -Leaf
$TargetDir = Join-Path $env:LOCALAPPDATA "xExtensions\$ProjectName"

if (-not (Test-Path $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

$RobocopyArgs = @(
    $SourceDir,
    $TargetDir,
    '/MIR',
    '/XD', 'tests', '.git', 'node_modules',
    '/XF', '.build.ps1', '*.test.js',
    '/NFL', '/NDL', '/NJH', '/NJS', '/NP'
)

& robocopy @RobocopyArgs | Out-Null

if ($LASTEXITCODE -ge 8) {
    throw "Robocopy failed with exit code $LASTEXITCODE"
}

Write-Host "[OK] Copied $ProjectName to $TargetDir" -ForegroundColor Green

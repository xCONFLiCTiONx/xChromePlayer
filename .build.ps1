param(
    [switch]$NoShortcut,
    [string]$ExtensionId = '',
    [string]$Profile = ''
)

Clear-Host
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
    '/XF', '.build.ps1', '.gitignore', '*.test.js',
    '/NFL', '/NDL', '/NJH', '/NJS', '/NP'
)

& robocopy @RobocopyArgs | Out-Null

if ($LASTEXITCODE -ge 8) {
    throw "Robocopy failed with exit code $LASTEXITCODE"
}

$RequiredFiles = @(
    'manifest.json',
    'service-worker.js',
    'app.html',
    'audio-scanner.js',
    'intro-detector.js',
    'credits-detector.js',
    'app.js',
    'styles.css',
    'icons\icon-16.png',
    'icons\icon-32.png',
    'icons\icon-48.png',
    'icons\icon-128.png',
    'icons\icon.ico'
)

foreach ($rel in $RequiredFiles) {
    $full = Join-Path $TargetDir $rel
    if (-not (Test-Path $full)) {
        throw "Expected deployed file missing: $full"
    }
}

Write-Host "[OK] Deployed $ProjectName to $TargetDir" -ForegroundColor Green

function Find-ChromeExecutable {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
        (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    ) | Where-Object { $_ -and (Test-Path $_) }
    return ($candidates | Select-Object -First 1)
}

function Find-InstalledExtension {
    param([string]$ExpectedPath, [string]$ExpectedName)

    $userData = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
    if (-not (Test-Path $userData)) { return $null }

    $prefFiles = Get-ChildItem -Path $userData -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $profName = $_.Name
        foreach ($file in @('Secure Preferences', 'Preferences')) {
            $p = Join-Path $_.FullName $file
            if (Test-Path $p) {
                [pscustomobject]@{ Profile = $profName; Path = $p }
            }
        }
    }

    $normalizedTarget = $ExpectedPath.TrimEnd('\').ToLowerInvariant()

    foreach ($pf in $prefFiles) {
        try {
            $json = Get-Content -Path $pf.Path -Raw -Encoding UTF8 | ConvertFrom-Json
            $settings = $json.extensions.settings
            if (-not $settings) { continue }
            foreach ($prop in $settings.PSObject.Properties) {
                $ext = $prop.Value
                $extPath = if ($ext.path) { ([string]$ext.path).TrimEnd('\').ToLowerInvariant() } else { '' }
                $extName = if ($ext.manifest -and $ext.manifest.name) { [string]$ext.manifest.name } else { '' }
                if ($extPath -eq $normalizedTarget -or $extName -eq $ExpectedName) {
                    return [pscustomobject]@{
                        ExtensionId = $prop.Name
                        Profile     = $pf.Profile
                    }
                }
            }
        } catch {
            continue
        }
    }
    return $null
}

if (-not $NoShortcut) {
    $chromeExe = Find-ChromeExecutable
    if (-not $chromeExe) {
        Write-Warning "Chrome executable not found; skipping PWA shortcut creation."
        exit 0
    }

    if (-not $ExtensionId) {
        $detected = Find-InstalledExtension -ExpectedPath $TargetDir -ExpectedName $ProjectName
        if ($detected) {
            $ExtensionId = $detected.ExtensionId
            if (-not $Profile) { $Profile = $detected.Profile }
        }
    }

    if (-not $ExtensionId) {
        Write-Warning "Could not detect $ProjectName in Chrome yet. Load unpacked from '$TargetDir' in chrome://extensions, then re-run .build.ps1 to create the PWA shortcuts."
        exit 0
    }

    if (-not $Profile) { $Profile = 'Default' }

    $iconPath = Join-Path $TargetDir 'icons\icon.ico'
    $appArgs = "--profile-directory=`"$Profile`" --app=`"chrome-extension://$ExtensionId/app.html`" --start-maximized"

    $shortcutPaths = @(
        (Join-Path ([Environment]::GetFolderPath('Desktop')) "$ProjectName.lnk"),
        (Join-Path ([Environment]::GetFolderPath('Programs')) "$ProjectName.lnk")
    )

    $wsh = New-Object -ComObject WScript.Shell
    foreach ($lnkPath in $shortcutPaths) {
        $shortcut = $wsh.CreateShortcut($lnkPath)
        $shortcut.TargetPath = $chromeExe
        $shortcut.Arguments = $appArgs
        $shortcut.WorkingDirectory = Split-Path $chromeExe -Parent
        $shortcut.IconLocation = "$iconPath,0"
        $shortcut.Description = "Launch $ProjectName in its own standalone app window"
        $shortcut.WindowStyle = 3
        $shortcut.Save()
        Write-Host "[OK] Created shortcut: $lnkPath" -ForegroundColor Green
    }
}

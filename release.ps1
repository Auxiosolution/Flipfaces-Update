# FlipFaces Windows Desktop Build & Release Script
# Usage:
#   cd flipfaces-desktop
#   powershell -ExecutionPolicy Bypass -File .\release.ps1
# Optional auto-upload to server:
#   $env:FLIPFACES_UPLOAD = "root@YOUR-SERVER-IP:/www/wwwroot/flipfaces.com/public/downloads/"
#   powershell -ExecutionPolicy Bypass -File .\release.ps1

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$VCamDir = Join-Path $Root "virtual-camera"
$VCamBuild = Join-Path $VCamDir "build"
$AppDir = Join-Path $Root "app"
$DistDir = Join-Path $AppDir "dist"

$Pkg = Get-Content (Join-Path $AppDir "package.json") -Raw | ConvertFrom-Json
$Version = $Pkg.version
Write-Host "=== Building FlipFaces Desktop v$Version ===" -ForegroundColor Cyan

# 1. Verify version is newer than online latest.yml (if reachable)
$RemoteYml = $null
try {
    $RemoteYml = Invoke-WebRequest -Uri "https://flipfaces.com/downloads/latest.yml" -UseBasicParsing -TimeoutSec 5
} catch {
    Write-Host "No existing remote latest.yml found (first release) - continuing." -ForegroundColor Yellow
}
if ($RemoteYml -and $RemoteYml.Content -match "version:\s*['""]?(\d+\.\d+\.\d+)['""]?") {
    $RemoteVer = [Version]$Matches[1]
    $LocalVer = [Version]$Version
    if ($LocalVer -le $RemoteVer) {
        throw "Local version ($LocalVer) must be greater than live version ($RemoteVer). Run 'npm version patch' in app/ first."
    }
}

# 2. Build Native C++ Windows 11 Media Foundation Virtual Camera DLL
Write-Host "`n[1/3] Compiling FlipFacesCamera.dll (x64 Release)..." -ForegroundColor Green
if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) {
    throw "CMake is required to build FlipFacesCamera.dll. Install Visual Studio 2022 Build Tools (Desktop development with C++)."
}
cmake -S $VCamDir -B $VCamBuild -A x64
if ($LASTEXITCODE -ne 0) { throw "CMake configure failed with exit code $LASTEXITCODE" }
cmake --build $VCamBuild --config Release
if ($LASTEXITCODE -ne 0) { throw "CMake build failed with exit code $LASTEXITCODE" }

$DllPath = Join-Path $VCamBuild "Release\FlipFacesCamera.dll"
if (-not (Test-Path $DllPath)) {
    throw "FlipFacesCamera.dll failed to build at $DllPath"
}

# 3. Install Node dependencies, generate icons & Build Electron NSIS Installer
Write-Host "`n[2/3] Packaging FlipFaces-Setup-$Version.exe..." -ForegroundColor Green
Push-Location $AppDir
try {
    if (-not (Test-Path "node_modules")) {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    }
    if (-not (Test-Path "build\icon.ico") -or -not (Test-Path "build\icon.png")) {
        npx --yes sharp-cli -i build/icon.svg -o build/icon.png resize 256 256
        if ($LASTEXITCODE -ne 0) { throw "Failed to generate build/icon.png" }
        cmd /c "npx --yes png-to-ico build/icon.png > build/icon.ico"
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path "build\icon.ico") -or (Get-Item "build\icon.ico").Length -eq 0) {
            throw "Failed to generate build/icon.ico"
        }
    }
    npm run build:win
    if ($LASTEXITCODE -ne 0) { throw "Electron build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$Installer = Join-Path $DistDir "FlipFaces-Setup-$Version.exe"
$Blockmap  = Join-Path $DistDir "FlipFaces-Setup-$Version.exe.blockmap"
$LatestYml = Join-Path $DistDir "latest.yml"

if (-not (Test-Path $Installer)) {
    throw "Expected installer not found: $Installer"
}

Write-Host "`n[3/3] Build complete!" -ForegroundColor Cyan
Write-Host "  Installer : $Installer"
Write-Host "  Blockmap  : $Blockmap"
Write-Host "  Manifest  : $LatestYml"

# 4. Optional SCP Upload (uploads latest.yml LAST so clients never see a half-uploaded release)
if ($env:FLIPFACES_UPLOAD) {
    Write-Host "`nUploading release artifacts to $($env:FLIPFACES_UPLOAD)..." -ForegroundColor Green
    scp $Installer $Blockmap $env:FLIPFACES_UPLOAD
    scp $LatestYml $env:FLIPFACES_UPLOAD
    Write-Host "Upload finished! Verify at https://flipfaces.com/download" -ForegroundColor Cyan
} else {
    Write-Host "`nTip: Upload the 3 files above to /www/wwwroot/flipfaces.com/public/downloads/ (upload latest.yml LAST)." -ForegroundColor Yellow
}

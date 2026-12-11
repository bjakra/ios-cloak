<#
.SYNOPSIS
    Builds dist\iOS-Cloak-windows-x64.exe: a portable, single-file, windowed
    build of the iOS Cloak desktop GUI.

.DESCRIPTION
    Creates an isolated virtual environment, installs the app's requirements
    plus PyInstaller, and runs packaging\ios-cloak.spec in "onefile" mode.
    The result is equivalent to `pyinstaller --onefile --windowed`. Python,
    PySide6 (Qt) and Pillow are all bundled inside the .exe; unused heavy Qt
    modules are excluded by the spec.

.PARAMETER Python
    64-bit Python 3.10+ interpreter used to create the build venv.
    Default: "python".

.PARAMETER NoVenv
    Install the build dependencies into -Python directly instead of a venv.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File packaging\build_windows_exe.ps1
#>
[CmdletBinding()]
param(
    [string]$Python = "python",
    [switch]$NoVenv
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$BuildDir = Join-Path $RepoRoot "build\windows"
$DistDir = Join-Path $RepoRoot "dist"
$SpecFile = Join-Path $ScriptDir "ios-cloak.spec"
$Requirements = Join-Path $RepoRoot "python\requirements.txt"
$ExeName = "iOS-Cloak-windows-x64.exe"
$PyInstallerReq = "pyinstaller>=6.10,<7"

function Write-Step([string]$Message) {
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Invoke-Native {
    # Run a native command and fail loudly on a non-zero exit code.
    # Deliberately a simple (non-advanced) function: switches such as `-m`
    # land in $args instead of being bound as PowerShell parameters.
    $exe, $rest = $args
    & $exe @rest
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed with exit code ${LASTEXITCODE}: $exe $($rest -join ' ')"
    }
}

# --------------------------------------------------------------------------- #
# Preflight
# --------------------------------------------------------------------------- #
foreach ($required in @($SpecFile, $Requirements, (Join-Path $RepoRoot "python\run_gui.py"))) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Missing build input: $required"
    }
}
if (-not (Get-Command $Python -ErrorAction SilentlyContinue)) {
    throw "Python interpreter '$Python' not found. Install 64-bit Python 3.10+ from python.org."
}

# No double quotes inside: Windows PowerShell 5.1 mangles them in native args.
$check = @'
import struct, sys
if sys.version_info < (3, 10):
    sys.exit('Python 3.10+ is required, found ' + sys.version.split()[0])
if struct.calcsize('P') != 8:
    sys.exit('A 64-bit Python is required to build the x64 executable')
'@
Invoke-Native $Python -c $check

New-Item -ItemType Directory -Force -Path $BuildDir, $DistDir | Out-Null

# --------------------------------------------------------------------------- #
# Python build environment
# --------------------------------------------------------------------------- #
if ($NoVenv) {
    $Py = $Python
} else {
    $VenvDir = Join-Path $BuildDir "venv"
    $Py = Join-Path $VenvDir "Scripts\python.exe"
    if (-not (Test-Path -LiteralPath $Py)) {
        Write-Step "Creating build virtualenv in $VenvDir"
        Invoke-Native $Python -m venv $VenvDir
    }
}

Write-Step "Installing build dependencies"
Invoke-Native $Py -m pip install --disable-pip-version-check --quiet --upgrade pip
Invoke-Native $Py -m pip install --disable-pip-version-check --quiet -r $Requirements $PyInstallerReq

Write-Step "Checking that the GUI imports cleanly"
$env:PYTHONPATH = Join-Path $RepoRoot "python"
$env:QT_QPA_PLATFORM = "offscreen"
try {
    Invoke-Native $Py -c "import PySide6.QtWidgets, PIL.Image, ios_cloak.core, ios_cloak.appstore, ios_cloak.gui"
} finally {
    Remove-Item Env:PYTHONPATH, Env:QT_QPA_PLATFORM -ErrorAction SilentlyContinue
}

# --------------------------------------------------------------------------- #
# PyInstaller (onefile + windowed, configured in the spec)
# --------------------------------------------------------------------------- #
$PyiDist = Join-Path $BuildDir "pyinstaller-dist"
$PyiWork = Join-Path $BuildDir "pyinstaller-work"
if (Test-Path -LiteralPath $PyiDist) { Remove-Item -Recurse -Force -LiteralPath $PyiDist }

Write-Step "Running PyInstaller (onefile, windowed)"
$env:IOS_CLOAK_BUILD_MODE = "onefile"
try {
    Invoke-Native $Py -m PyInstaller --noconfirm --clean --log-level WARN `
        --distpath $PyiDist --workpath $PyiWork $SpecFile
} finally {
    Remove-Item Env:IOS_CLOAK_BUILD_MODE -ErrorAction SilentlyContinue
}

$BuiltExe = Join-Path $PyiDist "iOS-Cloak.exe"
if (-not (Test-Path -LiteralPath $BuiltExe -PathType Leaf)) {
    throw "PyInstaller did not produce $BuiltExe"
}

$Output = Join-Path $DistDir $ExeName
Move-Item -Force -LiteralPath $BuiltExe -Destination $Output

$item = Get-Item -LiteralPath $Output
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Output).Hash.ToLowerInvariant()
Write-Step ("Built {0} ({1:N1} MB)" -f $Output, ($item.Length / 1MB))
Write-Host "$hash  $ExeName"

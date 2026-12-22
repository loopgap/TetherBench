param([string]$IdfPath=$env:IDF_PATH, [string]$ToolsPath=$env:IDF_TOOLS_PATH,
      [string]$PythonEnv=$env:IDF_PYTHON_ENV_PATH, [switch]$Flash, [string]$Port='auto')
$ErrorActionPreference='Stop'
# Where ESP-IDF lives (drive, directory, version) is per-machine state, not a repo
# decision, so nothing here hardcodes an install path. Defaults come from ESP-IDF's
# own environment (activate IDF first); otherwise pass them explicitly:
#   .\tools\build.ps1 -IdfPath '<yours>\esp-idf' -ToolsPath '<IDF_TOOLS_PATH root>' -PythonEnv '<IDF Python venv>'
# ToolsPath is the IDF_TOOLS_PATH root containing tools\, not the tools\ directory itself.
# ASCII-only comments: Windows PowerShell 5.1 reads .ps1 as ANSI, so non-ASCII text
# here corrupts parsing.
if (-not $IdfPath -or !(Test-Path -LiteralPath (Join-Path $IdfPath 'export.ps1'))) {
    throw "ESP-IDF not found. Activate ESP-IDF first, or pass -IdfPath pointing at its root (must contain export.ps1)."
}
if ($ToolsPath) { $env:IDF_TOOLS_PATH=$ToolsPath }
if ($PythonEnv) { $env:IDF_PYTHON_ENV_PATH=$PythonEnv }
$env:PYTHONUTF8='1'
. (Join-Path $IdfPath 'export.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (!(Test-Path -LiteralPath (Join-Path $project '.local/device_config.h'))) { throw 'Run tools/provision.py before building.' }
idf.py --version
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
idf.py -C $project -B (Join-Path $project 'build') -D IDF_TARGET=esp32c5 -D "SDKCONFIG=$project/.local/sdkconfig" build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Flash) {
    # Without an explicit venv, use python from PATH: export.ps1 above put IDF's on it.
    $python = if ($PythonEnv) { Join-Path $PythonEnv 'Scripts/python.exe' } else { 'python' }
    $detector = Join-Path $PSScriptRoot 'detect_c5_ports.py'
    $check = & $python $detector --port $Port --json
    if ($LASTEXITCODE -ne 0) { throw "C5 port verification failed: $check" }
    $verified = $check | ConvertFrom-Json
    $Port = $verified.port
    idf.py -C $project -B (Join-Path $project 'build') -D IDF_TARGET=esp32c5 -D "SDKCONFIG=$project/.local/sdkconfig" -p $Port flash
    exit $LASTEXITCODE
}

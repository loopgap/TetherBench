param([string]$IdfPath=$env:IDF_PATH, [string]$ToolsPath=$env:IDF_TOOLS_PATH,
      [string]$PythonEnv=$env:IDF_PYTHON_ENV_PATH, [string]$ExtraComponentDirs='',
      [switch]$NativeDap)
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
idf.py --version
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$buildDir = Join-Path $project 'build'
if ($NativeDap) { $buildDir = Join-Path $buildDir 'native-dap' }
$buildArgs = @('-C', $project, '-B', $buildDir, '-D', 'IDF_TARGET=esp32p4', '-D', 'TB_BRIDGE_USB_PORT=high')
if ($NativeDap) {
    $buildArgs += @('-D', 'TB_BRIDGE_NATIVE_DAP=ON', '-D', "SDKCONFIG=$buildDir/sdkconfig",
                    '-D', "SDKCONFIG_DEFAULTS=$project/sdkconfig.defaults;$project/sdkconfig.native-dap")
}
if ($ExtraComponentDirs.Trim()) { $buildArgs += @('-D', "EXTRA_COMPONENT_DIRS=$ExtraComponentDirs") }
idf.py @buildArgs build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

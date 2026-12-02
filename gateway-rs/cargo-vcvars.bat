@echo off
rem Run any cargo command inside the MSVC vcvars64 environment.
rem Git Bash's GNU link.exe shadows the MSVC linker, so cargo needs vcvars.
rem Usage from repo root:  cmd //c gateway-rs\cargo-vcvars.bat build --release
rem
rem Locating vcvars64.bat, two tiers:
rem   1. vswhere - works where VS is registered (GitHub Actions runners ship
rem      VS 2022, which vswhere reports).
rem   2. the previous hardcoded path - kept because vswhere does not report
rem      every install. This machine has VS 18 BuildTools, for which vswhere
rem      3.1.7 returns nothing while the path below does exist.
rem If neither resolves, cargo still runs: `call` on a missing batch file is
rem non-fatal (verified: prints "cannot find the path", exit 0), and under a
rem plain cmd shell - as on CI - there is no GNU link.exe on PATH, so rustc
rem finds MSVC itself. That fallback does NOT hold when invoked from Git Bash,
rem which passes its GNU-link-bearing PATH down; there a tier above must hit.
rem
rem WHY pushd + bare `vswhere.exe`: the vswhere path lives under
rem "Program Files (x86)". Inside a `for /f` backquoted command, a path with
rem both spaces and parentheses gets mangled - cmd tries to run a bare
rem `vswhere.exe` and prints "not recognized", even with delayed expansion and
rem even at top level (outside any paren block). cd'ing into the directory and
rem invoking the bare command name sidesteps the whole quoting problem.
setlocal EnableExtensions EnableDelayedExpansion

set "VCVARS="
set "VSDIR=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer"
set "VSPATH="

rem No `if exist (...)` block here: expanding %VSDIR% inside a paren block hits
rem the same '(x86)' early-closing problem. pushd failure is harmless - it
rem leaves cwd unchanged and vswhere simply is not found, so tier 2 applies.
pushd "%VSDIR%" 2>nul
for /f "usebackq delims=" %%i in (`vswhere.exe -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2^>nul`) do set "VSPATH=%%i"
popd

if defined VSPATH if exist "!VSPATH!\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=!VSPATH!\VC\Auxiliary\Build\vcvars64.bat"
if not defined VCVARS set "VCVARS=%ProgramFiles(x86)%\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
rem 2>&1 silences noise from vcvars64.bat itself: the VS 18 BuildTools copy
rem internally runs vswhere and prints "'vswhere.exe' is not recognized" to
rem stderr on machines where it is absent. Harmless (the env still gets set),
rem but it polluted every build. Suppressing stderr does not affect the exit
rem code, so the cargo fallback below still works when VCVARS is missing.
if exist "!VCVARS!" call "!VCVARS!" >nul 2>&1

cd /d "%~dp0"
cargo %*

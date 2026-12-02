@echo off
rem Run any cargo command inside the MSVC vcvars64 environment.
rem Git Bash's GNU link.exe shadows the MSVC linker, so cargo needs vcvars.
rem Usage from repo root:  cmd //c gateway-rs\cargo-vcvars.bat build --release
call "C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
cd /d "%~dp0"
cargo %*

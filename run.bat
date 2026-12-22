@echo off
rem Build Terrain Tool (release) and start it.
cd /d "%~dp0"
rem The exe must not have the path of your user folder in it: the compiler writes ~ in its place.
set "CARGO_ENCODED_RUSTFLAGS=--remap-path-prefix=%USERPROFILE%=~"
rem npm is a .cmd file: without "call", the script stops after the build.
call npm --prefix apps\desktop run tauri build
if errorlevel 1 (
	echo.
	echo The build failed. Read the errors above.
	pause
	exit /b 1
)
start "" "target\release\TerrainTool.exe"

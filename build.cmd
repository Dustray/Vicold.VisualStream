@echo off
setlocal EnableExtensions DisableDelayedExpansion

pushd "%~dp0"
if errorlevel 1 goto directory_error

REM ---------------------------------------------------------------------------
REM Usage:
REM   build.cmd              Build the full Release installer (NSIS)
REM   build.cmd --no-bundle  Build the Release executable only (no installer)
REM ---------------------------------------------------------------------------
if /i "%~1"=="--no-bundle" (
  set "BUILD_BUNDLE=0"
) else if "%~1"=="" (
  set "BUILD_BUNDLE=1"
) else (
  goto usage_error
)

where node.exe >nul 2>nul
if errorlevel 1 goto node_error
where npm.cmd >nul 2>nul
if errorlevel 1 goto node_error
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)"
if errorlevel 1 goto node_error
where cargo.exe >nul 2>nul
if errorlevel 1 goto rust_error

if not exist "node_modules\.bin\tauri.cmd" (
  echo [VisualStream] Installing dependencies...
  if exist "package-lock.json" (
    call npm.cmd ci
  ) else (
    call npm.cmd install
  )
  if errorlevel 1 goto failed
)

if "%BUILD_BUNDLE%"=="1" (
  where makensis.exe >nul 2>nul
  if errorlevel 1 (
    if exist "C:\Program Files (x86)\NSIS\makensis.exe" (
      set "PATH=C:\Program Files (x86)\NSIS;%PATH%"
    ) else (
      goto nsis_error
    )
  )
  echo [VisualStream] Building the Release NSIS installer. This may take several minutes...
  call npm.cmd run desktop:build
) else (
  echo [VisualStream] Building the Release executable without bundle. This may take several minutes...
  call npm.cmd run desktop:build -- --no-bundle
)
if errorlevel 1 goto failed

if "%BUILD_BUNDLE%"=="1" (
  if not exist "src-tauri\target\release\bundle\nsis" goto missing_bundle
  echo.
  echo [VisualStream] Release installer packages:
  dir "src-tauri\target\release\bundle\nsis" /b
  echo.
  echo [VisualStream] Installer folder:
  echo   %~dp0src-tauri\target\release\bundle\nsis
) else (
  if not exist "src-tauri\target\release\visualstream.exe" goto missing_release
  echo.
  echo [VisualStream] Release executable:
  echo   %~dp0src-tauri\target\release\visualstream.exe
)

popd
echo.
echo [VisualStream] Build complete. Press any key to close this window.
pause >nul
exit /b 0

:node_error
echo [VisualStream] Node.js 22.12 or newer and npm are required to build.
goto failed

:rust_error
echo [VisualStream] Rust and Visual Studio C++ Build Tools are required to build.
echo [VisualStream] See README.md for desktop setup instructions.
goto failed

:nsis_error
echo [VisualStream] NSIS (makensis) is required to build the installer package.
echo [VisualStream] Install it from https://nsis.sourceforge.io/ or run: winget install NSIS.NSIS
goto failed

:missing_release
echo [VisualStream] Release executable not found after build.
goto failed

:missing_bundle
echo [VisualStream] Installer bundle not found after build.
goto failed

:usage_error
echo [VisualStream] Usage: build.cmd [--no-bundle]
goto failed

:failed
echo.
echo [VisualStream] Build failed. Check the message above.
echo [VisualStream] If a previous Release build is running, close it before rebuilding.
pause
popd
exit /b 1

:directory_error
echo [VisualStream] Cannot open the project directory.
pause
exit /b 1

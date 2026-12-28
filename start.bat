@echo off
setlocal EnableExtensions
title YouAndTik — MCP Studio
cd /d "%~dp0"

:menu
cls
echo.
echo   ==========================================
echo     YouAndTik  ^|  MCP Studio (YouTube/TikTok)
echo   ==========================================
echo.
echo     [1] Run Dev (Tauri Desktop App)
echo     [2] Build Production App (Tauri Bundle)
echo     [3] Build MCP Server Only
echo     [4] Install / Update Dependencies
echo     [5] Clean Build Artifacts
echo     [0] Exit
echo.
set /p choice="  Select an option: "

if "%choice%"=="1" goto dev
if "%choice%"=="2" goto build
if "%choice%"=="3" goto mcpbuild
if "%choice%"=="4" goto install
if "%choice%"=="5" goto clean
if "%choice%"=="0" goto end
goto menu

:dev
echo.
echo   [1/2] Building MCP server...
call npm run mcp:build
if errorlevel 1 goto fail
echo.
echo   [2/2] Starting Tauri dev window...
call npm run tauri dev
if errorlevel 1 goto fail
pause
goto menu

:build
echo.
echo   Building MCP server, frontend, and Tauri installer...
call npm run mcp:build
if errorlevel 1 goto fail
call npm run tauri build
if errorlevel 1 goto fail
echo.
echo   Build finished! Check src-tauri\target\release\bundle\
pause
goto menu

:mcpbuild
echo.
echo   Compiling MCP server...
call npm run mcp:build
if errorlevel 1 goto fail
echo   MCP server built at mcp-server\dist\index.js
pause
goto menu

:install
echo.
echo   Installing root dependencies...
call npm install
if errorlevel 1 goto fail
echo.
echo   Installing MCP server dependencies...
call npm --prefix mcp-server install
if errorlevel 1 goto fail
echo.
echo   Building MCP server...
call npm run mcp:build
if errorlevel 1 goto fail
echo.
echo   Checking & installing SFX, VFX, 3D, Voice, and Browser dependencies...
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\install-deps.ps1"
echo.
echo   All dependencies installed and MCP server compiled.
pause
goto menu

:clean
echo.
echo   Cleaning build artifacts...
if exist "dist" rmdir /s /q "dist"
if exist "mcp-server\dist" rmdir /s /q "mcp-server\dist"
if exist "src-tauri\target" rmdir /s /q "src-tauri\target"
echo   Clean complete.
pause
goto menu

:fail
echo.
echo   ERROR: Command failed. Review the output above.
pause
goto menu

:end
endlocal
exit /b 0

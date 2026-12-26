@echo off
chcp 65001 >nul
title Микшер инструментов
cd /d "%~dp0"
set PYTHONUTF8=1
set "UV_PROJECT_ENVIRONMENT=%USERPROFILE%\.stem-mixer\venv"
where uv >nul 2>nul
if errorlevel 1 (
  echo Не найден uv. Установите его командой:  winget install astral-sh.uv
  pause
  exit /b 1
)
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo Не найден FFmpeg. Установите его командой:  winget install Gyan.FFmpeg
  pause
  exit /b 1
)
uv run --frozen --python 3.12 python server.py %*
if errorlevel 1 pause

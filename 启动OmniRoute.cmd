@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  uv venv --python 3.12 .venv || goto fail
  uv pip install -r backend\requirements.txt || goto fail
)
if not exist "frontend\dist\index.html" (
  call npm --prefix frontend ci || goto fail
  call npm --prefix frontend run build || goto fail
)
".venv\Scripts\python.exe" -X utf8 serve.py --open
if errorlevel 1 goto fail
exit /b
:fail
echo Check README.md and make sure port 8765 is available.
pause

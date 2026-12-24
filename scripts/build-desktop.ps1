$ErrorActionPreference = "Stop"
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
$root = (Get-Location).Path
$build = Join-Path $root ".local\desktop-build"
New-Item -ItemType Directory -Force -Path $build | Out-Null
npm --prefix frontend run build
if ($LASTEXITCODE -ne 0) {throw "Frontend build failed"}
node frontend/scripts/icon.mjs "$build\OmniRoute.ico"
if ($LASTEXITCODE -ne 0) {throw "Icon build failed"}
.venv\Scripts\python.exe -X utf8 -m PyInstaller --noconfirm --onefile --windowed --noupx --name OmniRoute --specpath $build --workpath "$build\work" --distpath "$root\dist" --icon "$build\OmniRoute.ico" --add-data "$root\frontend\dist;frontend\dist" --hidden-import win32crypt --hidden-import uvicorn.loops.asyncio --hidden-import uvicorn.protocols.http.h11_impl --hidden-import uvicorn.lifespan.on --exclude-module pytest --exclude-module setuptools "$root\desktop.py"
if ($LASTEXITCODE -ne 0) {throw "Desktop build failed"}
$check = Start-Process -FilePath "$root\dist\OmniRoute.exe" -WindowStyle Hidden -ArgumentList '--verify' -Wait -PassThru
if ($check.ExitCode -ne 0) {
  if (Test-Path "$root\dist\OmniRoute.verify.log") {Get-Content "$root\dist\OmniRoute.verify.log" -Encoding utf8}
  throw "Packaged smoke check failed"
}
Get-Item -LiteralPath "$root\dist\OmniRoute.exe" | Select-Object FullName, Length

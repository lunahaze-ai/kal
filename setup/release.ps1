# Run from a clean checkout with uv on PATH. No credentials or applicant files are copied.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
if (git status --porcelain) { throw "Commit changes before packaging." }
$start = Get-Date
$work = Join-Path $PWD ("dist\release-" + [guid]::NewGuid())
New-Item -ItemType Directory $work | Out-Null
git archive HEAD -o "$work\source.zip"
if ($LASTEXITCODE) { throw "Source archive failed" }
Expand-Archive "$work\source.zip" "$work\source"
Set-Location "$work\source"
$env:UV_PYTHON_INSTALL_DIR = "$PWD\data\python"
$env:UV_CACHE_DIR = "$work\cache"
$env:UV_NO_CONFIG = '1'
uv python install 3.13.18 --no-bin
if ($LASTEXITCODE) { throw "Runtime download failed" }
$base = "$env:UV_PYTHON_INSTALL_DIR\cpython-3.13.18-windows-x86_64-none"
if ((Get-Content "$base\BUILD" -Raw).Trim() -ne '20261215') { throw "Review changed Python build before release." }
uv venv --python "$base\python.exe" data/venv
if ($LASTEXITCODE) { throw "Environment creation failed" }
$python = "$PWD\data\venv\Scripts\python.exe"
uv pip sync setup/windows.lock --python $python --only-binary :all: --require-hashes
if ($LASTEXITCODE) { throw "Dependency verification failed" }
& $python -B setup/build.py --audit
if ($LASTEXITCODE) { throw "Setup build failed" }
$exe = (Resolve-Path dist/OfferPathPilotSetup.exe).Path
$scanner = (Get-ChildItem "$env:ProgramData\Microsoft\Windows Defender\Platform\*\MpCmdRun.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
if (!(Get-MpComputerStatus).RealTimeProtectionEnabled) { throw "Defender protection required" }
$hash = (Get-FileHash $exe).Hash
$audit = (Resolve-Path dist/audit).Path
& $scanner -Scan -ScanType 3 -File $audit
if ($LASTEXITCODE) { throw "Defender payload scan failed" }
& $scanner -Scan -ScanType 3 -File $exe
if ($LASTEXITCODE -or !(Test-Path $exe)) { throw "Defender scan failed" }
if (Get-MpThreatDetection | Where-Object { $_.InitialDetectionTime -ge $start }) { throw "Defender reported a detection" }
if ((Get-FileHash $exe).Hash -ne $hash) { throw "Installer changed during scan" }
& $python -B setup/smoke.py
if ($LASTEXITCODE) { throw "Smoke test failed" }
if ((Get-FileHash $exe).Hash -ne $hash) { throw "Installer changed during smoke test" }
Get-FileHash $exe | Format-List

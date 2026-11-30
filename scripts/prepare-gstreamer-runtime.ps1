#Requires -Version 7.0
param([string] $Destination = 'output/gstreamer-portable', [string] $Python = 'python')

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$output = Join-Path $root 'output'
$target = [IO.Path]::GetFullPath((Join-Path $root $Destination))
if (-not $target.StartsWith($output + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
    (Test-Path -LiteralPath $target)) {
  throw 'Choose a fresh runtime directory inside output.'
}
& $Python -c 'import struct, sys; assert sys.version_info[:2] == (3, 12) and struct.calcsize("P") == 8'
if ($LASTEXITCODE -ne 0) { throw 'The build interpreter must be 64-bit Python 3.12 with pip.' }

$downloads = Join-Path $output 'gstreamer-downloads'
New-Item -ItemType Directory -Path $downloads -Force | Out-Null
$archive = Join-Path $downloads 'python-3.12.10-embed-amd64.zip'
if (-not (Test-Path -LiteralPath $archive)) {
  Invoke-WebRequest 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip' -OutFile $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne '4ACBED6DD1C744B0376E3B1CF57CE906F9DC9E95E68824584C8099A63025A3C3') {
  throw 'Embedded Python archive hash mismatch.'
}

$stage = Join-Path $output ('gstreamer-stage-' + [guid]::NewGuid().ToString('N'))
Expand-Archive -LiteralPath $archive -DestinationPath $stage
$lock = Join-Path $downloads 'windows-x64-cp312-1.28.9.txt'
@'
gstreamer-python==1.28.9 --hash=sha256:c076f2716381f19f03ec2d633888444f3b7bbc8698c529ebe824df6a481aed22
gstreamer-libs==1.28.9 --hash=sha256:624c342cea158a877832fc238adc3223327aaf0f36582f4e3007229de4308157
gstreamer-plugins==1.28.9 --hash=sha256:b2f66ed28b6b45f5390cbe026474dfd7bf152c81218d038e59cff34e95ec5897
gstreamer-plugins-libs==1.28.9 --hash=sha256:28d92c207de093461d1711ea2c5f2ca1f66bd62b79017e335f7d751fa1965629
gstreamer-ext-runtime==1.28.9 --hash=sha256:dd9994cd35777c02a740a09063094021772ac0d2386998d722e65c09e8e0aafd
setuptools==80.9.0 --hash=sha256:062d34222ad13e0cc312a4c02d73f059e86a4acbfbdea8f8f76b28c99f306922
'@ | Set-Content -LiteralPath $lock -Encoding ascii
& $Python -m pip --isolated install --index-url https://pypi.org/simple --timeout 45 --only-binary=:all: --require-hashes --no-compile -r $lock --target (Join-Path $stage 'Lib/site-packages')
if ($LASTEXITCODE -ne 0) { throw 'Unable to install the pinned GStreamer runtime.' }

@('python312.zip', '.', 'Lib/site-packages', 'import site') | Set-Content -LiteralPath (Join-Path $stage 'python312._pth') -Encoding ascii
& (Join-Path $stage 'python.exe') -I -B -c 'from gstreamer_libs import setup_python_environment; setup_python_environment(); import gi; gi.require_version("Gst", "1.0"); from gi.repository import Gst; Gst.init(None); assert all(Gst.ElementFactory.find(p) for p in ("webrtcbin", "nicesrc", "rtpav1pay", "rtph265pay", "rtph264pay", "rtpopuspay")); print(Gst.version_string())'
if ($LASTEXITCODE -ne 0) { throw 'The portable runtime did not load GStreamer WebRTC and ICE.' }
New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
Move-Item -LiteralPath $stage -Destination $target
Write-Output $target

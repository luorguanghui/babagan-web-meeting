#Requires -Version 7.0
param(
  [Parameter(Mandatory)][string]$GStreamerSdk,
  [Parameter(Mandatory)][string]$VcVars64,
  [Parameter(Mandatory)][string]$StockDll,
  [Parameter(Mandatory)][string]$Destination,
  [string]$Patch,
  [string]$Archive,
  [string]$WorkRoot = (Join-Path $env:LOCALAPPDATA 'BabaganDevelopment/libnice-build'),
  [string]$Python = 'python'
)
$ErrorActionPreference = 'Stop'
$sourceHash = 'CFB5E8E778534F2F5B3C6F4958A1EB057C6B95C537C0F100817A537CF5D64FCC'
$runtimeHash = '4E4B6594FD2D4CB41F4AF8B54D4F5D4D7D7AAF35D01B8191D8B4BBE2F7362F91'
$stock = (Resolve-Path -LiteralPath $StockDll).Path
if ((Get-FileHash -LiteralPath $stock).Hash -ne $runtimeHash) { throw 'Expected the stock libnice DLL from the pinned GStreamer 1.28.9 wheel.' }
$sdkPath = (Resolve-Path -LiteralPath $GStreamerSdk).Path
$vcPath = (Resolve-Path -LiteralPath $VcVars64).Path
$out = (New-Item -ItemType Directory -Force -Path $Destination).FullName
if ((Join-Path $out 'nice-10.dll') -eq $stock) { throw 'Build to a staging directory separate from the stock runtime.' }
if (!$Patch) {
  $Patch = Join-Path $PSScriptRoot 'libnice-0.1.24-punch.patch'
  if (!(Test-Path -LiteralPath $Patch)) { $Patch = Join-Path $PSScriptRoot '../apps/native-capture/gstreamer/libnice-0.1.24-punch.patch' }
}
$patchPath = (Resolve-Path -LiteralPath $Patch).Path
$workBase = (New-Item -ItemType Directory -Force -Path $WorkRoot).FullName
# The Windows SDK pkg-config binary cannot open non-ASCII .pc paths.
if ($workBase -match '[^\x00-\x7f]') { throw 'Pass -WorkRoot with an ASCII path for the GStreamer SDK pkg-config tool.' }
$run = (New-Item -ItemType Directory -Path (Join-Path $workBase ([guid]::NewGuid().ToString('N')))).FullName
$sdk = Join-Path $run 'sdk'
try {
  New-Item -ItemType Junction -Path $sdk -Target $sdkPath | Out-Null
  if (!$Archive) {
    $Archive = Join-Path $PSScriptRoot 'libnice-0.1.24.tar.gz'
    if (!(Test-Path -LiteralPath $Archive)) {
      $Archive = Join-Path $workBase 'libnice-0.1.24.tar.gz'
      if (!(Test-Path -LiteralPath $Archive)) {
        $download = Join-Path $run 'download.tar.gz'
        Invoke-WebRequest 'https://libnice.freedesktop.org/releases/libnice-0.1.24.tar.gz' -OutFile $download
        if ((Get-FileHash -LiteralPath $download).Hash -ne $sourceHash) { throw 'libnice source checksum mismatch.' }
        Copy-Item -LiteralPath $download -Destination $Archive -Force
      }
    }
  }
  $archivePath = (Resolve-Path -LiteralPath $Archive).Path
  if ((Get-FileHash -LiteralPath $archivePath).Hash -ne $sourceHash) { throw 'libnice source checksum mismatch.' }
  & tar.exe -xzf $archivePath -C $run
  if ($LASTEXITCODE -ne 0) { throw 'libnice source extraction failed.' }
  $source = Join-Path $run 'libnice-0.1.24'
  & git -C $source init --quiet
  if ($LASTEXITCODE -ne 0) { throw 'Unable to isolate patch application.' }
  & git -C $source apply --whitespace=error $patchPath
  if ($LASTEXITCODE -ne 0) { throw 'libnice patch does not apply to the pinned source.' }

  $venv = Join-Path $run 'venv'
  & $Python -m venv $venv
  if ($LASTEXITCODE -ne 0) { throw 'Python 3.12 x64 with venv is required.' }
  $bin = Join-Path $venv 'Scripts'
  $py = Join-Path $bin 'python.exe'
  $lock = Join-Path $run 'tools.txt'
  @('meson==1.8.5 --hash=sha256:15ab2cca08271bc055bc33a4929b7c58f15ad67df4c1fa65dc223e822b882bef',
    'ninja==1.13.0 --hash=sha256:fb8ee8719f8af47fed145cced4a85f0755dd55d45b2bddaf7431fa89803c5f3e') | Set-Content -LiteralPath $lock -Encoding ascii
  & $py -m pip --isolated install --disable-pip-version-check --index-url https://pypi.org/simple --only-binary=:all: --require-hashes --no-deps -r $lock
  if ($LASTEXITCODE -ne 0) { throw 'Unable to install the pinned Meson and Ninja tools.' }

  $msvc = & cmd.exe /d /c ('call "{0}" >nul && set' -f $vcPath)
  if ($LASTEXITCODE -ne 0) { throw 'Unable to initialize MSVC x64.' }
  foreach ($line in $msvc) {
    if ($line -match '^(Path|Include|Lib|LibPath|WindowsSdkDir|VCToolsInstallDir)=(.*)$') {
      [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
    }
  }
  $env:PATH = "$bin;$sdk/bin;$env:PATH"
  $env:PKG_CONFIG = Join-Path $sdk 'bin/pkg-config.exe'
  $env:PKG_CONFIG_LIBDIR = Join-Path $sdk 'lib/pkgconfig'
  $env:PKG_CONFIG_PATH = $env:PKG_CONFIG_LIBDIR
  $env:PYTHONUTF8 = '1'
  $sdkNice = & $env:PKG_CONFIG --modversion nice
  if ($LASTEXITCODE -ne 0 -or $sdkNice -ne '0.1.24') { throw 'Expected a GStreamer development SDK providing libnice 0.1.24.' }
  $machine = Join-Path $run 'windows.ini'
  $enumScript = (Join-Path $sdk 'bin/glib-mkenums').Replace('\', '/')
  @('[binaries]', "glib-mkenums=['$($py.Replace('\','/'))', '$enumScript']") | Set-Content -LiteralPath $machine -Encoding utf8
  $build = Join-Path $run 'build'
  $meson = Join-Path $bin 'meson.exe'
  & $meson setup $build $source --native-file $machine --wrap-mode=nofallback --buildtype=release -Dcrypto-library=openssl -Dgupnp=disabled -Dgstreamer=disabled -Dintrospection=disabled -Dtests=disabled -Dexamples=disabled
  if ($LASTEXITCODE -ne 0) { throw 'libnice Meson configuration failed.' }
  & $meson compile -C $build
  if ($LASTEXITCODE -ne 0) { throw 'libnice compilation failed.' }
  $dll = Join-Path $build 'nice/nice-10.dll'
  function ExportTable($file) {
    & dumpbin.exe /nologo /exports $file | ForEach-Object {
      if ($_ -match '^\s*(\d+)\s+[0-9A-F]+\s+[0-9A-F]+\s+(\S+)') { "$($matches[1]):$($matches[2])" }
    }
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read libnice exports.' }
  }
  function Dependencies($file) {
    & dumpbin.exe /nologo /dependents $file | ForEach-Object {
      if ($_ -match '^\s+([A-Z0-9_.-]+\.dll)\s*$') { $matches[1].ToLowerInvariant() }
    }
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read libnice imports.' }
  }
  $exports = @(ExportTable $stock)
  $imports = @(Dependencies $stock)
  if ($exports.Count -ne 176 -or (Compare-Object $exports @(ExportTable $dll))) { throw 'Patched libnice export names or ordinals changed.' }
  if (!$imports.Count -or (Compare-Object $imports @(Dependencies $dll))) { throw 'Patched libnice runtime dependencies changed.' }
  $srcOut = (New-Item -ItemType Directory -Path (Join-Path $out 'source') -Force).FullName
  $instructions = Join-Path (Split-Path $patchPath -Parent) 'libnice-build.md'
  foreach ($file in @($archivePath, $patchPath, $PSCommandPath, $instructions, (Join-Path $source 'COPYING'), (Join-Path $source 'COPYING.LGPL'), (Join-Path $source 'COPYING.MPL'))) {
    Copy-Item -LiteralPath $file -Destination $srcOut -Force
  }
  Copy-Item -LiteralPath $dll -Destination (Join-Path $out 'nice-10.dll') -Force
  Write-Output "libnice 0.1.24 built with $($exports.Count) matching exports and $($imports.Count) matching runtime imports."
} finally {
  # Unlink the SDK junction before removing this invocation's scratch directory.
  if ([IO.Directory]::Exists($sdk)) { [IO.Directory]::Delete($sdk) }
  if ([IO.Path]::GetDirectoryName($run) -eq $workBase -and [IO.Path]::GetFileName($run) -match '^[0-9a-f]{32}$') {
    Remove-Item -LiteralPath $run -Recurse -Force
  }
}

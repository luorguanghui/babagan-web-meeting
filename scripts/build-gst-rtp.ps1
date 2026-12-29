#Requires -Version 7.0
param(
  [Parameter(Mandatory)][string]$GStreamerSdk,
  [Parameter(Mandatory)][string]$VcVars64,
  [Parameter(Mandatory)][string]$StockDll,
  [Parameter(Mandatory)][string]$Destination,
  [string]$WorkRoot,
  [string]$ToolRoot,
  [string]$Patch
)

$ErrorActionPreference = 'Stop'
$stock = (Resolve-Path -LiteralPath $StockDll).Path
if ((Get-FileHash -LiteralPath $stock).Hash -ne '3A2F5A845B2B6C85EFC4EA65C8FA2488BCA90E7691DAB05E417335774B4CC88F') {
  throw 'Expected the stock rsrtp DLL from the pinned GStreamer 1.28.9 wheel.'
}
$out = (New-Item -ItemType Directory -Force -Path $Destination).FullName
if ((Join-Path $out 'gstrsrtp.dll') -eq $stock) { throw 'Build to a directory separate from the stock runtime.' }
if (!$Patch) {
  $Patch = Join-Path $PSScriptRoot 'gst-plugins-rs-5d373ca68-windows-timer.patch'
  if (!(Test-Path -LiteralPath $Patch)) {
    $Patch = Join-Path $PSScriptRoot '../apps/native-capture/gstreamer/gst-plugins-rs-5d373ca68-windows-timer.patch'
  }
}
$patchPath = (Resolve-Path -LiteralPath $Patch).Path
$fecSource = Join-Path $PSScriptRoot 'rsfec'
if (!(Test-Path -LiteralPath $fecSource -PathType Container)) {
  $fecSource = Join-Path $PSScriptRoot '../apps/native-capture/gstreamer/rsfec'
}
$fecSource = (Resolve-Path -LiteralPath $fecSource).Path
$sdkPath = (Resolve-Path -LiteralPath $GStreamerSdk).Path
$vcPath = (Resolve-Path -LiteralPath $VcVars64).Path
if (!$WorkRoot) { $WorkRoot = $env:BABAGAN_GST_RTP_BUILD_ROOT }
if (!$WorkRoot) { $WorkRoot = Join-Path $out 'work' }
$workBase = (New-Item -ItemType Directory -Path $WorkRoot -Force).FullName
if (!$ToolRoot) { $ToolRoot = $workBase }
if ($workBase -match '[^\x00-\x7f]') { throw 'Use an ASCII -WorkRoot for the GStreamer SDK pkg-config tool.' }
$run = (New-Item -ItemType Directory -Path (Join-Path $workBase ([guid]::NewGuid().ToString('N')))).FullName
$sdk = $sdkPath
$sdkJunction = $null

function Get-PinnedFile($Name, $Url, $Hash) {
  $file = Join-Path $workBase $Name
  if (!(Test-Path -LiteralPath $file) -and (Test-Path -LiteralPath (Join-Path $ToolRoot $Name))) { $file = Join-Path $ToolRoot $Name }
  $bundled = Join-Path $PSScriptRoot $Name
  if (Test-Path -LiteralPath $bundled -PathType Leaf) { $file = $bundled }
  if (!(Test-Path -LiteralPath $file)) {
    $download = Join-Path $run $Name
    Invoke-WebRequest -Uri $Url -OutFile $download
    if ((Get-FileHash -LiteralPath $download).Hash -ne $Hash) { throw "Checksum mismatch downloading $Name." }
    Copy-Item -LiteralPath $download -Destination $file -Force
  }
  if ((Get-FileHash -LiteralPath $file).Hash -ne $Hash) { throw "Checksum mismatch for cached $Name." }
  return $file
}

try {
  $archive = Get-PinnedFile 'gst-plugins-rs-5d373ca68.tar.gz' 'https://codeload.github.com/GStreamer/gst-plugins-rs/tar.gz/5d373ca68' 'F3A04A9095C2795B74E767939CFE58A832230A751B410506B6E7BCBE71AB54FF'
  & tar.exe -xzf $archive -C $run
  if ($LASTEXITCODE -ne 0) { throw 'Unable to extract the pinned GStreamer Rust source.' }
  $source = Join-Path $run 'gst-plugins-rs-5d373ca68'
  & git -C $source init --quiet
  if ($LASTEXITCODE -ne 0) { throw 'Unable to isolate RTP patch application.' }
  & git -C $source apply --whitespace=error $patchPath
  if ($LASTEXITCODE -ne 0) { throw 'RTP timer patch does not apply to the pinned source.' }
  Copy-Item -LiteralPath $fecSource -Destination (Join-Path $source 'net/rtp/src/rsfec') -Recurse

  $toolchain = '1.92.0-x86_64-pc-windows-msvc'
  $cacheScript = Join-Path $PSScriptRoot 'gst-rust-cache.ps1'
  $cache = & $cacheScript $ToolRoot $toolchain
  $env:CARGO_HOME = Join-Path $cache.Root 'cargo'
  $env:RUSTUP_HOME = Join-Path $cache.Root 'rustup'
  $cargo = Join-Path $env:CARGO_HOME 'bin/cargo.exe'
  $rustup = Join-Path $env:CARGO_HOME 'bin/rustup.exe'
  if ($cache.Bootstrap) {
    $installer = Get-PinnedFile 'rustup-init-1.29.3.exe' 'https://static.rust-lang.org/rustup/archive/1.29.3/x86_64-pc-windows-msvc/rustup-init.exe' '38027D51D69A5D05493627A0634DBEA52D6CD793C8F072D2373D3F4163EEC7DB'
    & $installer -y --no-modify-path --profile minimal --default-toolchain none
    if ($LASTEXITCODE -ne 0) { throw 'Unable to bootstrap the pinned Rust toolchain manager.' }
  }
  if ($cache.Install) {
    & $rustup toolchain install $toolchain --profile minimal
    if ($LASTEXITCODE -ne 0) { throw 'Unable to install the pinned Rust compiler.' }
  }

  if ($sdkPath -match '[^\x00-\x7f]') {
    $sdkJunction = Join-Path $run 'sdk'
    New-Item -ItemType Junction -Path $sdkJunction -Target $sdkPath | Out-Null
    $sdk = $sdkJunction
  }
  $msvc = & cmd.exe /d /c ('call "{0}" >nul && set' -f $vcPath)
  if ($LASTEXITCODE -ne 0) { throw 'Unable to initialize MSVC x64.' }
  foreach ($line in $msvc) {
    if ($line -match '^(Path|Include|Lib|LibPath|WindowsSdkDir|VCToolsInstallDir)=(.*)$') {
      [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
    }
  }
  $env:PKG_CONFIG = Join-Path $sdk 'bin/pkg-config.exe'
  $env:PKG_CONFIG_LIBDIR = Join-Path $sdk 'lib/pkgconfig'
  $env:PKG_CONFIG_PATH = $env:PKG_CONFIG_LIBDIR
  $env:CARGO_TARGET_DIR = Join-Path $workBase 'pacer-cargo-target'
  $env:CARGO_NET_GIT_FETCH_WITH_CLI = 'true'
  $version = & $env:PKG_CONFIG --modversion gstreamer-1.0
  if ($LASTEXITCODE -ne 0 -or $version -ne '1.28.9') { throw 'Expected the GStreamer 1.28.9 development SDK.' }
  & $cargo "+$toolchain" build --locked --release --manifest-path (Join-Path $source 'Cargo.toml') -p gst-plugin-rtp
  if ($LASTEXITCODE -ne 0) { throw 'GStreamer Windows RTP timer build failed.' }

  Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'release/gstrsrtp.dll') -Destination $out -Force
  $srcOut = (New-Item -ItemType Directory -Path (Join-Path $out 'source') -Force).FullName
  foreach ($file in @($archive, $patchPath, $PSCommandPath, $cacheScript, (Join-Path $source 'LICENSE-MPL-2.0'))) {
    Copy-Item -LiteralPath $file -Destination $srcOut -Force
  }
  $publishedFec = (New-Item -ItemType Directory -Path (Join-Path $srcOut 'rsfec') -Force).FullName
  Get-ChildItem -LiteralPath $fecSource -File | Copy-Item -Destination $publishedFec -Force
} finally {
  if ($sdkJunction -and [IO.Directory]::Exists($sdkJunction)) { [IO.Directory]::Delete($sdkJunction) }
  $resolvedRun = Get-Item -LiteralPath $run
  if ($resolvedRun.Parent.FullName -eq $workBase -and $resolvedRun.Name -match '^[0-9a-f]{32}$' -and
      -not ($resolvedRun.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Remove-Item -LiteralPath $resolvedRun.FullName -Recurse -Force
  }
}

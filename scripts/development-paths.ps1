param([string] $DevelopmentRoot = $env:BABAGAN_DEVELOPMENT_ROOT)
# Prefer an explicit location. A fresh checkout keeps all project-owned caches
# inside output. Reuse tools already provisioned by older developer scripts.
$workspace = Join-Path (Split-Path $PSScriptRoot -Parent) 'output/development'
$root = if ($DevelopmentRoot) { [IO.Path]::GetFullPath($DevelopmentRoot) } else { $workspace }
$legacy = if (!$DevelopmentRoot -and $env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'BabaganDevelopment' }
function Find-ProvisionedRoot([string] $Marker) {
  if ($legacy -and !(Test-Path -LiteralPath (Join-Path $root $Marker)) -and
      (Test-Path -LiteralPath (Join-Path $legacy $Marker))) { return $legacy }
  return $root
}
$go = 'go-toolchain/go/bin/go.exe'
$rust = 'gst-rtp-build/pacer-rust-local/cargo/bin/cargo.exe'
$android = Find-ProvisionedRoot 'android-sdk/cmdline-tools/latest/bin/sdkmanager.bat'
[pscustomobject]@{
  Root = $root
  Go = Join-Path (Find-ProvisionedRoot $go) $go
  Android = $android
  Rust = Join-Path (Find-ProvisionedRoot $rust) 'gst-rtp-build'
}

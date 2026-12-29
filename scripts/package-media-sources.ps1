#Requires -Version 7.0
param(
  [Parameter(Mandatory)] [string] $BuildRoot,
  [Parameter(Mandatory)] [string] $Payload,
  [Parameter(Mandatory)] [string] $Archive
)
$ErrorActionPreference = 'Stop'
# Only the named inputs belong in the public source archive, even on a rebuild.
$components = @{
  'libnice' = @{
    directory = 'patched-libnice/source'
    licenses = @('COPYING', 'COPYING.LGPL', 'COPYING.MPL')
    files = @('libnice-0.1.24.tar.gz', 'libnice-0.1.24-punch.patch', 'build-patched-libnice.ps1', 'libnice-build.md')
  }
  'gst-rtp' = @{
    directory = 'gst-rtp/source'
    licenses = @('LICENSE-MPL-2.0')
    files = @('gst-plugins-rs-5d373ca68.tar.gz', 'gst-plugins-rs-5d373ca68-windows-timer.patch',
      'build-gst-rtp.ps1', 'gst-rust-cache.ps1', 'rsfec/codec.rs', 'rsfec/imp.rs', 'rsfec/mod.rs', 'rsfec/wire.rs')
  }
}
$temp = "$Archive.$([guid]::NewGuid().ToString('N')).tmp"
try {
  $zip = [IO.Compression.ZipFile]::Open($temp, 'Create')
  try {
    foreach ($name in $components.Keys) {
      $component = $components[$name]
      $dir = Join-Path $BuildRoot $component.directory
      $licenses = New-Item -ItemType Directory -Force -Path (Join-Path $Payload "licenses/$name")
      foreach ($file in ($component.files + $component.licenses)) {
        $path = Join-Path $dir $file
        if ((Get-Item -LiteralPath $path).LinkType) { throw "Unexpected link in media sources: $file" }
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $path, "$name/$file") | Out-Null
        if ($component.licenses -contains $file) { Copy-Item -LiteralPath $path -Destination $licenses.FullName }
      }
    }
  } finally { $zip.Dispose() }
  [IO.File]::Move($temp, $Archive, $true)
} finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }

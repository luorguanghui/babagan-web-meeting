#Requires -Version 7.0
param([Parameter(Mandatory)][string] $WorkRoot, [Parameter(Mandatory)][string] $Toolchain)
$ErrorActionPreference = 'Stop'

# A junction into a disposable checkout still looks like a directory after
# cleanup. Keep real caches in place and never bootstrap through a junction.
$legacy = [IO.DirectoryInfo]::new((Join-Path $WorkRoot 'pacer-rust'))
$local = [IO.DirectoryInfo]::new((Join-Path $WorkRoot 'pacer-rust-local'))
$cache = if ($legacy.Exists -and !$legacy.LinkTarget -and !$local.Exists) { $legacy } else { $local }
if ($cache.LinkTarget) { throw "Expected a local Rust cache directory at $($cache.FullName)." }
$cache.Create()
$bin = Join-Path $cache.FullName 'cargo/bin'
$tools = Join-Path $cache.FullName "rustup/toolchains/$Toolchain/bin"
[pscustomobject]@{
  Root = $cache.FullName
  Bootstrap = !([IO.File]::Exists("$bin/rustup.exe") -and [IO.File]::Exists("$bin/cargo.exe") -and [IO.File]::Exists("$bin/rustc.exe"))
  Install = !([IO.File]::Exists("$tools/rustc.exe") -and [IO.File]::Exists("$tools/cargo.exe"))
}

#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
$root = [IO.Directory]::CreateTempSubdirectory('babagan-rtp-test-').FullName
$cacheScript = Join-Path $PSScriptRoot 'gst-rust-cache.ps1'
$toolchain = '1.92.0-x86_64-pc-windows-msvc'
$junction = Join-Path $root 'pacer-rust'
try {
  $disposable = New-Item -ItemType Directory -Path "$root/disposable"
  New-Item -ItemType Junction -Path $junction -Target $disposable.FullName | Out-Null
  Rename-Item -LiteralPath $disposable.FullName -NewName 'retired'
  $first = & $cacheScript $root $toolchain
  if (!$first.Bootstrap -or !$first.Install -or $first.Root -eq $junction) { throw 'Dangling junction was reused.' }
  $bin = [IO.Directory]::CreateDirectory("$($first.Root)/cargo/bin")
  $tools = [IO.Directory]::CreateDirectory("$($first.Root)/rustup/toolchains/$toolchain/bin")
  foreach ($exe in 'cargo.exe','rustc.exe','rustup.exe') {
    New-Item -ItemType File -Path "$bin/$exe" | Out-Null
  }
  New-Item -ItemType File -Path "$tools/rustc.exe" | Out-Null
  $partial = & $cacheScript $root $toolchain
  if ($partial.Bootstrap -or !$partial.Install) { throw 'Missing toolchain Cargo was overlooked.' }
  New-Item -ItemType File -Path "$tools/cargo.exe" | Out-Null
  [IO.Directory]::Delete($junction)
  $warm = & $cacheScript $root $toolchain
  if ($warm.Root -ne $first.Root -or $warm.Bootstrap -or $warm.Install) { throw 'Warm cache was lost.' }
  Rename-Item -LiteralPath "$bin/rustup.exe" -NewName 'retired.exe'
  if (!(& $cacheScript $root $toolchain).Bootstrap) { throw 'Missing rustup proxy was overlooked.' }
  Write-Output 'Rust cache recovery checks passed.'
} finally {
  if ([IO.DirectoryInfo]::new($junction).LinkTarget) { [IO.Directory]::Delete($junction) }
  if ([IO.Path]::GetDirectoryName($root) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
      [IO.Path]::GetFileName($root) -like 'babagan-rtp-test-*') {
    Remove-Item -LiteralPath $root -Recurse -Force
  }
}

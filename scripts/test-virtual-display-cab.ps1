#Requires -Version 7.0
# Verify the local MakeCab output before handing it to a signing provider.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$build = Join-Path $root 'output/virtual-display'
$cab = Join-Path $build 'signing/BabaganDisplay-x64-unsigned.cab'
if (!(Test-Path -LiteralPath $cab -PathType Leaf)) { throw 'Missing virtual display submission CAB.' }
$extract = (New-Item -ItemType Directory -Path (Join-Path $build ('verify-' + [Guid]::NewGuid().ToString('N')))).FullName
& "$env:WINDIR\System32\expand.exe" '-F:*' $cab $extract | Out-Null
if ($LASTEXITCODE) { throw 'Unable to expand the submission CAB.' }
$expected = @('BabaganDisplay.dll','BabaganDisplay.inf','BabaganDisplay.cat','BabaganDisplay.pdb')
$files = @(Get-ChildItem -LiteralPath $extract -Recurse -File)
if ($files.Count -ne $expected.Count) { throw 'Expected exactly four CAB entries.' }
foreach ($name in $expected) {
  $item = Join-Path $extract "BabaganDisplay/$name"
  $source = if ($name.EndsWith('.pdb')) { Join-Path $build "symbols/$name" } else { Join-Path $build "package/$name" }
  if (!(Test-Path -LiteralPath $item -PathType Leaf)) { throw "Missing CAB entry BabaganDisplay/$name." }
  if ((Get-Item -LiteralPath $item).Length -eq 0 -or
      (Get-FileHash -LiteralPath $item -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash) {
    throw "CAB content mismatch for $name."
  }
}
Write-Output 'Verified four matching files under BabaganDisplay in the submission CAB.'
$symchk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/Debuggers/x64/symchk.exe'
if (Test-Path -LiteralPath $symchk -PathType Leaf) {
  $folder = Join-Path $extract 'BabaganDisplay'
  & $symchk (Join-Path $folder 'BabaganDisplay.dll') /s $folder
  if ($LASTEXITCODE) { throw 'CAB public symbols do not match the driver.' }
} else {
  Write-Warning 'Windows Debugging Tools x64 not found. Symbol identity check skipped.'
}

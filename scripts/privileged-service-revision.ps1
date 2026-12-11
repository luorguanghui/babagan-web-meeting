#Requires -Version 7.0
param([Parameter(Mandatory)] [string[]] $SourceFiles)

$ErrorActionPreference = 'Stop'
$encoding = [Text.Encoding]::UTF8
function Get-TextDigest([string] $Text) {
  [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($encoding.GetBytes($Text))).ToLowerInvariant()
}

$files = @(Get-Item -LiteralPath $SourceFiles | Sort-Object -Property Name -CaseSensitive -Unique)
if ($files.Count -ne $SourceFiles.Count) { throw 'Privileged service source names must be unique.' }
$entries = foreach ($file in $files) {
  $content = [IO.File]::ReadAllText($file.FullName).Replace("`r`n", "`n")
  # Application version metadata is used for ordering, independently of the
  # implementation of the service, agent and secure capture program.
  if ($file.Name -eq 'Package.cs') {
    $content = $content -creplace '(?m)(^[ \t]*internal const string Version = )"[0-9.]+";', '$1"client-release";'
  } elseif ($file.Name -eq 'AssemblyInfo.cs') {
    $content = $content -creplace '(?m)(^\[assembly: Assembly(?:File|Informational)?Version\()"[0-9.]+"', '$1"client-release"'
  }
  "$($file.Name) $(Get-TextDigest $content)"
}
Get-TextDigest ($entries -join "`n")

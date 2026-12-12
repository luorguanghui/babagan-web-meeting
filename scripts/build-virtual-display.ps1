#Requires -Version 7.0
# Run from Windows with Visual Studio C++ x64 tools and the Windows SDK.
# Output is deliberately unsigned and separate from the desktop updater.
param([string]$VcVars64)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$src = Join-Path $root 'apps/desktop/windows/idd'
$client = Split-Path $src -Parent
$build = (New-Item -ItemType Directory -Force -Path (Join-Path $root 'output/virtual-display')).FullName
$package = (New-Item -ItemType Directory -Force -Path (Join-Path $build 'package')).FullName
$symbols = (New-Item -ItemType Directory -Force -Path (Join-Path $build 'symbols')).FullName
$signing = (New-Item -ItemType Directory -Force -Path (Join-Path $build 'signing')).FullName
$cache = (New-Item -ItemType Directory -Force -Path (Join-Path $root 'output/wdk')).FullName
$version = '10.0.26100.6584'
$kitVersion = '10.0.26100.0'
$archive = Join-Path $cache 'kit.nupkg'
if (!(Test-Path -LiteralPath $archive -PathType Leaf)) {
  $url = "https://api.nuget.org/v3-flatcontainer/microsoft.windows.wdk.x64/$version/microsoft.windows.wdk.x64.$version.nupkg"
  Invoke-WebRequest -Uri $url -OutFile $archive
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -cne 'C393D03DFB640B5C92F546B32F6770EF68CD3AAF691956E7D66D8E2C28A1B55E') {
  throw 'WDK package hash mismatch.'
}
$extract = Join-Path $cache 'kit'
if (!(Test-Path -LiteralPath $extract)) { [IO.Compression.ZipFile]::ExtractToDirectory($archive, $extract) }
$kit = Join-Path $extract 'c'
if (!$VcVars64) {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if (!$vs) { throw 'Pass -VcVars64 with the path to vcvars64.bat.' }
  $VcVars64 = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
}
$VcVars64 = (Resolve-Path -LiteralPath $VcVars64).Path
$developer = & cmd.exe /d /c ('call "{0}" >nul && set' -f $VcVars64)
if ($LASTEXITCODE -ne 0) { throw 'Cannot initialize MSVC x64.' }
foreach ($line in $developer) {
  if ($line -match '^(Path|Include|Lib|LibPath|WindowsSdkDir|VCToolsInstallDir)=(.*)$') {
    [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
  }
}
$test = Join-Path $build 'DisplayContractTests.exe'
& cl.exe /nologo /std:c++17 /W4 /WX /EHsc /MT /utf-8 "/Fo:$build\DisplayContractTests.obj" "/Fe:$test" "$src\DisplayContractTests.cpp"
if ($LASTEXITCODE) { throw 'Display contract tests failed to compile.' }
& $test
if ($LASTEXITCODE) { throw 'Display contract tests failed.' }

$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$test = Join-Path $build 'VirtualDisplayTests.exe'
& $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$test" "$client\VirtualDisplay.cs" "$client\VirtualDisplayTests.cs"
if ($LASTEXITCODE) { throw 'Virtual display tests failed to compile.' }
& $test
if ($LASTEXITCODE) { throw 'Virtual display lifecycle tests failed.' }

$inc = Join-Path $kit "Include/$kitVersion"
$lib = Join-Path $kit "Lib/$kitVersion/um/x64"
$dll = Join-Path $package 'BabaganDisplay.dll'
$compile = @('/nologo','/std:c++17','/O2','/Z7','/W4','/MT','/EHsc','/utf-8','/LD','/DUNICODE','/D_UNICODE',
  '/D_WIN32_WINNT=0x0A00','/DUMDF_USING_NTSTATUS','/DIDDCX_VERSION_MAJOR=1','/DIDDCX_VERSION_MINOR=4',
  '/DUMDF_VERSION_MAJOR=2','/DUMDF_VERSION_MINOR=25',"/I$kit\Include\wdf\umdf\2.25",
  "/I$inc\um\iddcx\1.4","/I$inc\um","/I$inc\shared","/Fo:$build\BabaganDisplay.obj","/Fe:$dll")
$link = @('/DEBUG:FULL','/INCREMENTAL:NO','/OPT:REF','/OPT:ICF',"/PDB:$build\BabaganDisplay.pdb",
  "/PDBSTRIPPED:$symbols\BabaganDisplay.pdb",'/PDBALTPATH:BabaganDisplay.pdb',
  '/INCLUDE:FxDriverEntryUm',"/IMPLIB:$build\BabaganDisplay.lib","/LIBPATH:$kit\Lib\wdf\umdf\x64\2.25",
  "/LIBPATH:$lib\iddcx\1.4",'WdfDriverStubUm.lib','IddCxStub.lib','ntdll.lib','dxgi.lib','d3d11.lib')
& cl.exe @compile "$src\BabaganDisplay.cpp" /link @link
if ($LASTEXITCODE) { throw 'IDD build failed.' }
if (!(& dumpbin.exe /exports $dll | Select-String 'FxDriverEntryUm$')) { throw 'Missing UMDF entry point.' }

$inf = Join-Path $package 'BabaganDisplay.inf'
$contents = Get-Content -LiteralPath "$src\BabaganDisplay.inf" -Raw -Encoding UTF8
[IO.File]::WriteAllText($inf, ($contents -replace '\r?\n', [Environment]::NewLine), [Text.Encoding]::Unicode)
& "$kit\tools\$kitVersion\x64\InfVerif.exe" /w $inf
if ($LASTEXITCODE) { throw 'InfVerif failed.' }
& "$kit\bin\$kitVersion\x86\Inf2Cat.exe" "/driver:$package" /os:10_19H1_X64,10_VB_X64,10_CO_X64,10_NI_X64,10_GE_X64
if ($LASTEXITCODE -or !(Test-Path -LiteralPath "$package\BabaganDisplay.cat")) { throw 'Catalog generation failed.' }
Write-Output "Unsigned development package: $package"

# Microsoft Hardware Center expects one folder per driver with no root files.
# Include public symbols from this link; keep the full PDB in the build directory.
$ddf = @'
.OPTION EXPLICIT
.Set Cabinet=on
.Set Compress=on
.Set CompressionType=MSZIP
.Set MaxDiskSize=0
.Set MaxCabinetSize=0
.Set DiskDirectoryTemplate=signing
.Set CabinetNameTemplate=BabaganDisplay-x64-unsigned.cab
.Set DestinationDir=BabaganDisplay
package\BabaganDisplay.inf
package\BabaganDisplay.dll
package\BabaganDisplay.cat
symbols\BabaganDisplay.pdb
'@
Push-Location $build
try {
  Set-Content -LiteralPath 'BabaganDisplay.ddf' -Value $ddf -Encoding ascii
  & "$env:WINDIR\System32\makecab.exe" /F BabaganDisplay.ddf
  if ($LASTEXITCODE) { throw 'Virtual display submission CAB creation failed.' }
} finally { Pop-Location }
& (Join-Path $PSScriptRoot 'test-virtual-display-cab.ps1')
$cab = Join-Path $signing 'BabaganDisplay-x64-unsigned.cab'
$digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $cab).Hash.ToLowerInvariant()
Set-Content -LiteralPath "$cab.sha256" -Value "$digest  BabaganDisplay-x64-unsigned.cab" -Encoding ascii
Write-Output "Unsigned submission CAB: $cab"

#Requires -Version 7.0
param([string] $Destination = 'output/desktop-client', [long] $Sequence = 1, [switch] $SkipTests,
  [string] $GStreamerRuntime, [string] $GStreamerSourceArchive)
$ErrorActionPreference = 'Stop'
if ($GStreamerSourceArchive -and -not $GStreamerRuntime) { throw 'A GStreamer source archive requires a portable runtime.' }
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$buildRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot $Destination))
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot 'output')) + [IO.Path]::DirectorySeparatorChar
if (-not $buildRoot.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Desktop output must be inside the repository output directory.' }
if ($Sequence -lt 1 -or $Sequence -gt 9007199254740991) { throw 'Invalid release sequence.' }
$source = Join-Path $projectRoot 'apps/desktop/windows'
$native = Join-Path $projectRoot 'apps/native-capture/windows'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw '.NET Framework compiler is required.' }
$key = Join-Path $PSScriptRoot 'windows-update-public-key.json'
if (-not (Test-Path -LiteralPath $key)) { throw 'The pinned public update key is required.' }
$keyInfo = Get-Content -LiteralPath $key -Raw | ConvertFrom-Json
if ($keyInfo.schema -ne 1 -or $keyInfo.algorithm -ne 'RS256' -or -not $keyInfo.modulusBase64 -or -not $keyInfo.exponentBase64) { throw 'Invalid update public key.' }
New-Item -ItemType Directory -Path $buildRoot -Force | Out-Null
$cache = Join-Path $projectRoot 'output/desktop-build-cache'
New-Item -ItemType Directory -Path $cache -Force | Out-Null
$sdkVersion = '1.0.4314.35'
$sdkHash = '90778deb1b77e36292828b4b5833c9255c27533f40e0ddd55891ae718944edc4'
$sdkArchive = Join-Path $cache "webview2-$sdkVersion.nupkg"
if (-not (Test-Path -LiteralPath $sdkArchive)) { Invoke-WebRequest -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg" -OutFile $sdkArchive }
if ((Get-FileHash -LiteralPath $sdkArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sdkHash) { throw 'WebView2 SDK hash mismatch.' }
$sdk = Join-Path $cache "webview2-$sdkVersion"
if (-not (Test-Path -LiteralPath $sdk)) { [IO.Compression.ZipFile]::ExtractToDirectory($sdkArchive, $sdk) }
$payload = Join-Path $buildRoot ('payload-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $payload -Force | Out-Null
foreach ($file in @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll')) { Copy-Item -LiteralPath (Join-Path $sdk "lib/net462/$file") -Destination $payload }
Copy-Item -LiteralPath (Join-Path $sdk 'runtimes/win-x64/native/WebView2Loader.dll') -Destination $payload
Copy-Item -LiteralPath (Join-Path $sdk 'LICENSE.txt') -Destination (Join-Path $payload 'LICENSE-WebView2.txt')
Copy-Item -LiteralPath (Join-Path $sdk 'NOTICE.txt') -Destination (Join-Path $payload 'NOTICE-WebView2.txt')
$bundler = Join-Path $buildRoot 'bundle-helper.mjs'
@'
import { createRequire } from 'node:module';
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.argv[2], output = process.argv[3];
const require = createRequire(resolve(root, 'apps/web/package.json'));
const viteRequire = createRequire(require.resolve('vite/package.json'));
const { build } = await import(pathToFileURL(viteRequire.resolve('esbuild')).href);
await mkdir(resolve(output, 'apps/native-capture/dist'), { recursive: true });
await mkdir(resolve(output, 'apps/native-capture/gstreamer'), { recursive: true });
for (const name of ['sender.py', 'gpu_video.py']) {
  await copyFile(resolve(root, 'apps/native-capture/gstreamer', name), resolve(output, 'apps/native-capture/gstreamer', name));
}
await build({ entryPoints: [resolve(root, 'apps/native-capture/src/desktop-host.ts')], outfile: resolve(output, 'apps/native-capture/dist/desktop-host.js'), bundle: true, platform: 'node', format: 'esm', target: 'node24', banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }, logLevel: 'warning' });
await writeFile(resolve(output, 'package.json'), JSON.stringify({ private: true, type: 'module', engines: { node: '>=24 <25' } }));
await copyFile(resolve(root, 'apps/native-capture/node_modules/ws/LICENSE'), resolve(output, 'LICENSE-ws.txt'));
await copyFile(resolve(root, 'packages/contracts/node_modules/@sinclair/typebox/license'), resolve(output, 'LICENSE-typebox.txt'));
await writeFile(resolve(output, 'THIRD-PARTY-NOTICES.txt'), 'Microsoft WebView2 SDK: https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4314.35\nMicrosoft WebView2 Runtime: https://developer.microsoft.com/microsoft-edge/webview2/\nNode.js and FFmpeg are downloaded from pinned, unmodified upstream archives; licenses and source metadata: https://meet.babagan.cloud/downloads/runtime/sources.json\nFFmpeg essentials build is GPLv3; exact source and build configuration are published with the runtime mirror.\n');
'@ | Set-Content -LiteralPath $bundler -Encoding utf8
& node $bundler $projectRoot $payload
if ($LASTEXITCODE -ne 0) { throw 'Desktop helper build failed.' }
if ($GStreamerRuntime) {
  $gst = (Resolve-Path -LiteralPath $GStreamerRuntime).Path
  $python = Join-Path $gst 'python.exe'
  if (-not (Test-Path -LiteralPath (Join-Path $gst 'python312._pth') -PathType Leaf)) { throw 'Use the prepared portable GStreamer runtime.' }
  $probe = & $python -I -B (Join-Path $payload 'apps/native-capture/gstreamer/sender.py') --probe | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $probe.codecs) { throw 'The bundled GStreamer runtime failed its RTP probe.' }
  $runtime = Join-Path $payload 'runtime'
  New-Item -ItemType Directory -Path $runtime | Out-Null
  $bundledGst = Join-Path $runtime 'gstreamer'
  Copy-Item -Recurse -LiteralPath $gst -Destination $bundledGst
  Add-Content -LiteralPath (Join-Path $payload 'THIRD-PARTY-NOTICES.txt') -Value 'Python embeddable distribution: https://www.python.org/downloads/release/python-31210/. GStreamer Python wheels: https://gstreamer.freedesktop.org/download/. License files are in the bundled runtime and its installed wheel metadata.'
  $sitePackages = Join-Path $bundledGst 'Lib/site-packages'
  $dllEntry = 'gstreamer_plugins/lib/gstreamer-1.0/gstwebrtc.dll'
  $dll = Join-Path $sitePackages $dllEntry
  $fixedDllSha = '26ff8583b50432179821ab2a33b78ca7148c27fbf85e70f066c8cb0da44a6981'
  $usesBackport = (Test-Path -LiteralPath $dll -PathType Leaf) -and (Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash -eq $fixedDllSha
  if ($GStreamerSourceArchive -and -not $usesBackport) { throw 'The GStreamer source archive is for the verified WebRTC backport runtime.' }
  if ($usesBackport) {
    $sourcePackage = Join-Path $payload 'third-party/gstreamer-webrtc'
    New-Item -ItemType Directory -Path $sourcePackage | Out-Null
    $archiveName = 'gst-plugins-bad-1.28.9.tar.xz'
    $archivePath = Join-Path $sourcePackage $archiveName
    if ($GStreamerSourceArchive) {
      Copy-Item -LiteralPath $GStreamerSourceArchive -Destination $archivePath
    } else {
      Invoke-WebRequest -Uri "https://gstreamer.freedesktop.org/src/gst-plugins-bad/$archiveName" -OutFile $archivePath
    }
    if ((Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash -ne '4a4e0b7bf84f868378c48f143a7ac3a98923b488a5b74f1a35ba46bc3c43f6b1') {
      throw 'GStreamer WebRTC corresponding source archive hash mismatch.'
    }
    $recipe = Join-Path $PSScriptRoot 'gstreamer-webrtc-backport'
    $patch = 'fbd5edbd6d63f4a3069d7f232214554c5493d0b4.patch'
    foreach ($file in @('README.md', 'build.cmd', 'config.h', $patch)) {
      Copy-Item -LiteralPath (Join-Path $recipe $file) -Destination $sourcePackage
    }
    if ((Get-FileHash -LiteralPath (Join-Path $sourcePackage $patch) -Algorithm SHA256).Hash -ne '4b59287763b5e5c31515088b38af6e8ad188a5eecacb7b647cd27ed3878e31e1') {
      throw 'GStreamer WebRTC backport patch hash mismatch.'
    }

    $record = Join-Path $sitePackages 'gstreamer_plugins-1.28.9.dist-info/RECORD'
    $rows = [IO.File]::ReadAllLines($record)
    $recordPrefix = "$dllEntry,"
    $matchingRows = @($rows | Where-Object { $_.StartsWith($recordPrefix, [StringComparison]::Ordinal) })
    if ($matchingRows.Count -ne 1) { throw 'Unexpected GStreamer WebRTC wheel RECORD entry.' }
    $hashBytes = [byte[]]([regex]::Matches($fixedDllSha, '..') | ForEach-Object { [Convert]::ToByte($_.Value, 16) })
    $base64Hash = [Convert]::ToBase64String($hashBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $dllSize = (Get-Item -LiteralPath $dll).Length
    $rows | ForEach-Object { if ($_ -eq $matchingRows[0]) { "${recordPrefix}sha256=$base64Hash,$dllSize" } else { $_ } } |
      Set-Content -LiteralPath $record -Encoding utf8NoBOM
    Add-Content -LiteralPath (Join-Path $payload 'THIRD-PARTY-NOTICES.txt') -Value 'GStreamer WebRTC gstwebrtc.dll (LGPL) is modified by Babagan, applying upstream fbd5edbd6d63f4a3069d7f232214554c5493d0b4 on 2026-12-01. Corresponding source, patch, license text in the source archive, and build instructions are included in third-party/gstreamer-webrtc/.'
  }
}
$versionMatch = [regex]::Match((Get-Content -LiteralPath (Join-Path $source 'Package.cs') -Raw), 'Version = "([0-9.]+)"')
$version = $versionMatch.Groups[1].Value
if (-not $version) { throw 'Missing desktop version.' }
@{ version = $version; sequence = $Sequence } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $payload 'release.json') -Encoding utf8
$icon = Join-Path $source 'assets/babagan.ico'
if (-not (Test-Path -LiteralPath $icon)) { $icon = Join-Path $native 'assets/babagan.ico' }
$options = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/utf8output', "/win32icon:$icon", "/win32manifest:$(Join-Path $native 'app.manifest')", '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Net.Http.dll', '/reference:Microsoft.CSharp.dll')
$minimal = @((Join-Path $source 'AssemblyInfo.cs'), (Join-Path $source 'Package.cs'), (Join-Path $source 'Release.cs'))
$common = @($minimal) + @((Join-Path $native 'RuntimeDependencies.cs'), (Join-Path $source 'Downloads.cs'), (Join-Path $source 'Updater.cs'))
$remoteControl = @((Join-Path $source 'RemoteControl.cs'), (Join-Path $source 'RemoteInput.cs'))
$displayPicker = Join-Path $source 'DisplayPicker.cs'
$pickerResource = "/resource:$(Join-Path $source 'display-picker.js'),display-picker.js"
$shellIdentity = Join-Path $source 'ShellIdentity.cs'
& $compiler @options "/out:$(Join-Path $payload 'Babagan.exe')" @minimal (Join-Path $source 'Bootstrap.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop bootstrap build failed.' }
& $compiler @options "/out:$(Join-Path $payload 'Babagan.Client.exe')" "/reference:$(Join-Path $payload 'Microsoft.Web.WebView2.Core.dll')" "/reference:$(Join-Path $payload 'Microsoft.Web.WebView2.WinForms.dll')" "/resource:$key,update-key.json" "/resource:$(Join-Path $source 'runtime-artifacts.json'),webview-runtime.json" $pickerResource @common @remoteControl $displayPicker $shellIdentity (Join-Path $source 'Helper.cs') (Join-Path $source 'Client.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop client build failed.' }
if (-not $SkipTests) {
  $test = Join-Path $buildRoot 'UpdaterTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:System.Net.Http.dll /reference:Microsoft.CSharp.dll "/out:$test" @common $shellIdentity (Join-Path $source 'UpdaterTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Updater tests compilation failed.' }
  & $test (Join-Path $buildRoot ('test-' + [guid]::NewGuid().ToString('N')))
  if ($LASTEXITCODE -ne 0) { throw 'Updater tests failed.' }
  $test = Join-Path $buildRoot 'HelperTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$test" (Join-Path $source 'Package.cs') (Join-Path $source 'Helper.cs') (Join-Path $source 'HelperTests.cs') (Join-Path $native 'RuntimeDependencies.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Desktop helper tests compilation failed.' }
  & $test (Join-Path $buildRoot ('helper-test-' + [guid]::NewGuid().ToString('N'))) (Get-Command node.exe).Source
  if ($LASTEXITCODE -ne 0) { throw 'Desktop helper tests failed.' }
  $test = Join-Path $buildRoot 'RemoteControlTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$test" @remoteControl (Join-Path $source 'RemoteControlTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Remote control tests compilation failed.' }
  & $test
  if ($LASTEXITCODE -ne 0) { throw 'Remote control tests failed.' }
  $test = Join-Path $buildRoot 'DisplayPickerTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$test" $pickerResource (Join-Path $source 'Package.cs') $displayPicker (Join-Path $source 'DisplayPickerTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Display picker tests compilation failed.' }
  & $test
  if ($LASTEXITCODE -ne 0) { throw 'Display picker tests failed.' }
  & node --test (Join-Path $source 'display-picker.test.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Display picker script tests failed.' }
}
$zip = Join-Path $buildRoot 'client.zip'
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip }
[IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
$installer = Join-Path $buildRoot "BabaganClientSetup-$version.exe"
& $compiler @options "/out:$installer" "/resource:$zip,client.zip" "/resource:$(Join-Path $source 'runtime-artifacts.json'),webview-runtime.json" @common $shellIdentity (Join-Path $source 'Installer.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop installer build failed.' }
$manifest = @{ schema = 1; product = 'babagan-client'; platform = 'windows'; channel = 'stable'; version = $version; sequence = $Sequence; source = (& git -C $projectRoot rev-parse HEAD).Trim(); dirty = [bool](& git -C $projectRoot status --porcelain); payload = $payload; zip = @{ file = 'client.zip'; sha256 = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $zip).Length }; installer = @{ file = [IO.Path]::GetFileName($installer); sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $installer).Length }; webViewSdk = $sdkVersion }
$manifest.updateKeyId = $keyInfo.keyId
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $buildRoot 'release.json') -Encoding utf8
Write-Output "Desktop client built: $installer"

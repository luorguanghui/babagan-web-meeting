#Requires -Version 7.0
param([string] $Destination = 'output/desktop-client', [long] $Sequence = 1, [switch] $SkipTests,
  [string] $GStreamerRuntime, [string] $GStreamerCursorPlugin)
$ErrorActionPreference = 'Stop'
if ($GStreamerCursorPlugin -and -not $GStreamerRuntime) { throw 'The D3D11 cursor plug-in requires a portable GStreamer runtime.' }
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$buildRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot $Destination))
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot 'output')) + [IO.Path]::DirectorySeparatorChar
if (-not $buildRoot.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Desktop output must be inside the repository output directory.' }
if ($Sequence -lt 1 -or $Sequence -gt 9007199254740991) { throw 'Invalid release sequence.' }
$source = Join-Path $projectRoot 'apps/desktop/windows'
$native = Join-Path $projectRoot 'apps/native-capture/windows'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw '.NET Framework compiler is required.' }
function Find-VcVars64 {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  if (Test-Path -LiteralPath $vswhere) {
    $vsPaths = & $vswhere -all -products * -property installationPath 2>$null
    foreach ($vs in $vsPaths) {
      $candidate = Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
      if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
  }
  foreach ($candidate in @(
    'C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat',
    'C:\Program Files\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat',
    'C:\Program Files\Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat',
    'C:\Program Files\Microsoft Visual Studio\2022\Enterprise\VC\Auxiliary\Build\vcvars64.bat'
  )) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}
$vcvars64 = Find-VcVars64
if (-not $vcvars64) { throw 'Visual Studio C++ x64 build tools (vcvars64.bat) are required to compile Babagan.SecureCapture.exe.' }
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
  Copy-Item -Recurse -LiteralPath $gst -Destination (Join-Path $runtime 'gstreamer')
  if ($GStreamerCursorPlugin) {
    $patchedD3D11 = (Resolve-Path -LiteralPath $GStreamerCursorPlugin).Path
    $runtimeD3D11 = Join-Path $runtime 'gstreamer/Lib/site-packages/gstreamer_plugins/lib/gstreamer-1.0/gstd3d11.dll'
    if (-not (Test-Path -LiteralPath $runtimeD3D11 -PathType Leaf)) { throw 'The GStreamer portable runtime layout has changed.' }
    Copy-Item -LiteralPath $patchedD3D11 -Destination $runtimeD3D11 -Force
  }
  Add-Content -LiteralPath (Join-Path $payload 'THIRD-PARTY-NOTICES.txt') -Value 'Python embeddable distribution: https://www.python.org/downloads/release/python-31210/. GStreamer Python wheels: https://gstreamer.freedesktop.org/download/. License files are in the bundled runtime and its installed wheel metadata.'

  # The bridge uses the D3D11 API of the same GStreamer version as the bundled wheels.
  $gstVersion = '1.28.9'
  $gstSdk = Join-Path $cache "gstreamer-sdk-$gstVersion"
  $gstHeaders = Join-Path $gstSdk 'include/gstreamer-1.0/gst/d3d11/gstd3d11.h'
  if (-not (Test-Path -LiteralPath $gstHeaders -PathType Leaf)) {
    $gstInstallerName = "gstreamer-1.0-msvc-x86_64-$gstVersion.exe"
    $gstInstaller = Join-Path $cache $gstInstallerName
    if (-not (Test-Path -LiteralPath $gstInstaller -PathType Leaf)) {
      $partial = "$gstInstaller.download"
      Invoke-WebRequest -Uri "https://gstreamer.freedesktop.org/data/pkg/windows/$gstVersion/msvc/$gstInstallerName" -OutFile $partial
      if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne 'CE4008705E8C6FE92803535B82FB3D6551E183F438E6EF26682AC4D0ACA61076') {
        throw 'GStreamer SDK installer hash mismatch.'
      }
      Move-Item -LiteralPath $partial -Destination $gstInstaller
    }
    if ((Get-FileHash -LiteralPath $gstInstaller -Algorithm SHA256).Hash -ne 'CE4008705E8C6FE92803535B82FB3D6551E183F438E6EF26682AC4D0ACA61076') {
      throw 'GStreamer SDK installer hash mismatch.'
    }
    $installSdk = Start-Process -FilePath $gstInstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART',
      '/CURRENTUSER', '/NOICONS', '/TYPE=devel', "/DIR=`"$gstSdk`"") -WindowStyle Hidden -Wait -PassThru
    if ($installSdk.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $gstHeaders -PathType Leaf)) {
      throw 'GStreamer SDK installation failed.'
    }
  }
  $bridgeSource = Join-Path $projectRoot 'apps/native-capture/gstreamer'
  $bridgeBuild = Join-Path $buildRoot 'adapter-bridge'
  New-Item -ItemType Directory -Path $bridgeBuild -Force | Out-Null
  $bridgeDll = Join-Path $payload 'apps/native-capture/gstreamer/gstbabaganadapterbridge.dll'
  Push-Location $bridgeBuild
  try {
    & cmd.exe /c "`"$vcvars64`" >nul && cl.exe /nologo /O2 /W4 /EHsc /std:c++20 /MT /utf-8 /DNOMINMAX /DGST_USE_UNSTABLE_API /DPACKAGE=\`"babagan\`" /LD /I`"$gstSdk/include/gstreamer-1.0`" /I`"$gstSdk/include/glib-2.0`" /I`"$gstSdk/lib/glib-2.0/include`" /I`"$gstSdk/lib/gstreamer-1.0/include`" `"$bridgeSource/adapter-bridge.cpp`" `"$bridgeSource/gst-adapter-bridge.cpp`" /Fe:`"$bridgeDll`" /link /IMPLIB:gstbabaganadapterbridge.lib /LIBPATH:`"$gstSdk/lib`" d3d11.lib d3d12.lib dxgi.lib gstreamer-1.0.lib gstbase-1.0.lib gstd3d11-1.0.lib gstvideo-1.0.lib gobject-2.0.lib glib-2.0.lib"
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $bridgeDll -PathType Leaf)) { throw 'GStreamer adapter bridge build failed.' }
    if (-not $SkipTests) {
      & cmd.exe /c "`"$vcvars64`" >nul && cl.exe /nologo /O2 /W4 /EHsc /std:c++20 /MT /utf-8 /DNOMINMAX `"$bridgeSource/adapter-bridge.cpp`" `"$bridgeSource/adapter-bridge.test.cpp`" /Fe:adapter-bridge-test.exe /link d3d11.lib d3d12.lib dxgi.lib"
      if ($LASTEXITCODE -ne 0) { throw 'D3D12 adapter bridge test compilation failed.' }
      & ./adapter-bridge-test.exe
      if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 77) { throw 'D3D12 adapter bridge test failed.' }
    }
  } finally { Pop-Location }
  $bundledPython = Join-Path $runtime 'gstreamer/python.exe'
  & $bundledPython -I -B -c 'from pathlib import Path; import sys; path = Path(sys.argv[1]); sys.path.insert(0, str(path.parent)); from sender import load_gstreamer; _, gst, *_ = load_gstreamer(); assert gst.version()[:3] == (1, 28, 9); assert gst.Plugin.load_file(str(path)); assert gst.ElementFactory.find("babaganadapterbridge")' $bridgeDll
  if ($LASTEXITCODE -ne 0) { throw 'The packaged GStreamer runtime could not load the adapter bridge.' }
  & $bundledPython -I -B -c 'from pathlib import Path; import sys; sys.path.insert(0, str(Path(sys.argv[1]).parent)); import gpu_video; from sender import load_gstreamer; _, gst, *_ = load_gstreamer(); source = gst.ElementFactory.make("d3d11screencapturesrc"); assert source is not None and gpu_video._supports_cursor_control(source), "DXGI cursor state notification is missing"' $bridgeDll
  if ($LASTEXITCODE -ne 0) { throw 'Use the project GStreamer D3D11 plug-in with DXGI cursor state notifications.' }
  $gstSourceNotice = Join-Path $payload 'licenses/GStreamer-D3D11'
  New-Item -ItemType Directory -Path $gstSourceNotice -Force | Out-Null
  Copy-Item -LiteralPath @((Join-Path $bridgeSource 'gstd3d11-cursor-plane.patch'), (Join-Path $bridgeSource 'build-cursor-plane-plugin.ps1')) -Destination $gstSourceNotice
  Add-Content -LiteralPath (Join-Path $payload 'THIRD-PARTY-NOTICES.txt') -Value 'Modified LGPL GStreamer 1.28.9 D3D11 capture plug-in. The corresponding upstream source is https://github.com/GStreamer/gstreamer/tree/3ced45da096032bdac8e0922faa492a079c3180e. The patch and build script are in licenses/GStreamer-D3D11.'


}
$versionMatch = [regex]::Match((Get-Content -LiteralPath (Join-Path $source 'Package.cs') -Raw), 'Version = "([0-9.]+)"')
$version = $versionMatch.Groups[1].Value
if (-not $version) { throw 'Missing desktop version.' }
@{ version = $version; sequence = $Sequence } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $payload 'release.json') -Encoding utf8
$icon = Join-Path $source 'assets/babagan.ico'
if (-not (Test-Path -LiteralPath $icon)) { $icon = Join-Path $native 'assets/babagan.ico' }
$options = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/utf8output', "/win32icon:$icon", "/win32manifest:$(Join-Path $native 'app.manifest')", '/reference:System.Core.dll', '/reference:System.ServiceProcess.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Net.Http.dll', '/reference:Microsoft.CSharp.dll')
$minimal = @((Join-Path $source 'AssemblyInfo.cs'), (Join-Path $source 'Package.cs'), (Join-Path $source 'Release.cs'))
$common = @($minimal) + @((Join-Path $native 'RuntimeDependencies.cs'), (Join-Path $source 'Downloads.cs'), (Join-Path $source 'Updater.cs'))
$privileged = @((Join-Path $source 'PrivilegedProtocol.cs'), (Join-Path $source 'PrivilegedHost.cs'))
$remoteControl = @((Join-Path $source 'RemoteControl.cs'), (Join-Path $source 'RemoteInput.cs')) + $privileged
$displayPicker = Join-Path $source 'DisplayPicker.cs'
$pickerResource = "/resource:$(Join-Path $source 'display-picker.js'),display-picker.js"
$shellIdentity = Join-Path $source 'ShellIdentity.cs'
$secureCaptureSrc = Join-Path $source 'native/Babagan.SecureCapture.cpp'
$secureCaptureObj = Join-Path $buildRoot 'Babagan.SecureCapture.obj'
$secureCaptureExe = Join-Path $payload 'Babagan.SecureCapture.exe'
& cmd.exe /c "`"$vcvars64`" >nul && cl.exe /nologo /O2 /W4 /EHsc /std:c++20 /MT /utf-8 `"$secureCaptureSrc`" /Fo:`"$secureCaptureObj`" /Fe:`"$secureCaptureExe`""
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $secureCaptureExe)) { throw 'Secure desktop capturer C++ build failed.' }
& $compiler /nologo /target:exe /platform:x64 /optimize+ /utf8output "/win32icon:$icon" /reference:System.Core.dll /reference:System.ServiceProcess.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$(Join-Path $payload 'Babagan.Service.exe')" (Join-Path $source 'AssemblyInfo.cs') (Join-Path $source 'Package.cs') (Join-Path $source 'PrivilegedProtocol.cs') (Join-Path $source 'Service.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop privileged service build failed.' }
& $compiler /nologo /target:exe /platform:x64 /optimize+ /utf8output "/win32icon:$icon" /reference:System.Core.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$(Join-Path $payload 'Babagan.Agent.exe')" (Join-Path $source 'AssemblyInfo.cs') (Join-Path $source 'Package.cs') (Join-Path $source 'PrivilegedProtocol.cs') (Join-Path $source 'RemoteInput.cs') (Join-Path $source 'Agent.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop privileged agent build failed.' }
& $compiler @options "/out:$(Join-Path $payload 'Babagan.exe')" @minimal (Join-Path $source 'Bootstrap.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop bootstrap build failed.' }
& $compiler @options "/out:$(Join-Path $payload 'Babagan.Client.exe')" "/reference:$(Join-Path $payload 'Microsoft.Web.WebView2.Core.dll')" "/reference:$(Join-Path $payload 'Microsoft.Web.WebView2.WinForms.dll')" "/resource:$key,update-key.json" "/resource:$(Join-Path $source 'runtime-artifacts.json'),webview-runtime.json" $pickerResource @common @remoteControl $displayPicker $shellIdentity (Join-Path $source 'Helper.cs') (Join-Path $source 'Client.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop client build failed.' }
if (-not $SkipTests) {
  $captureSelfTest = & $secureCaptureExe --self-test | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $captureSelfTest.gdiOk) { throw 'Secure desktop capturer self-test failed.' }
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
  & $compiler /nologo /target:exe /platform:x64 /utf8output /main:Babagan.RemoteControlTests /reference:System.Core.dll /reference:System.ServiceProcess.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$test" (Join-Path $source 'Package.cs') @remoteControl (Join-Path $source 'Agent.cs') (Join-Path $source 'RemoteControlTests.cs')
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
& $compiler @options "/out:$installer" "/resource:$zip,client.zip" "/resource:$(Join-Path $source 'runtime-artifacts.json'),webview-runtime.json" @common @privileged $shellIdentity (Join-Path $source 'Installer.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop installer build failed.' }
$manifest = @{ schema = 1; product = 'babagan-client'; platform = 'windows'; channel = 'stable'; version = $version; sequence = $Sequence; source = (& git -C $projectRoot rev-parse HEAD).Trim(); dirty = [bool](& git -C $projectRoot status --porcelain); payload = $payload; zip = @{ file = 'client.zip'; sha256 = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $zip).Length }; installer = @{ file = [IO.Path]::GetFileName($installer); sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $installer).Length }; webViewSdk = $sdkVersion }
$manifest.updateKeyId = $keyInfo.keyId
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $buildRoot 'release.json') -Encoding utf8
Write-Output "Desktop client built: $installer"

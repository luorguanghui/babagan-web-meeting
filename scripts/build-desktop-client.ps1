#Requires -Version 7.0
param([string] $Destination = 'output/desktop-client', [long] $Sequence = 1, [switch] $SkipTests, [string] $GStreamerRuntime)
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$buildRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot $Destination))
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot 'output')) + [IO.Path]::DirectorySeparatorChar
if (-not $buildRoot.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Desktop output must be inside the repository output directory.' }
if ($Sequence -lt 1 -or $Sequence -gt 9007199254740991) { throw 'Invalid release sequence.' }
$source = Join-Path $projectRoot 'apps/desktop/windows'
$development = & (Join-Path $PSScriptRoot 'development-paths.ps1')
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
$sdkVersion = '1.0.4312-prerelease'
$sdkHash = '73b458b3fb59e34ebedfca3fcfe93d8bcd10df4701786bed9740bf96a763abfe'
$sdkArchive = Join-Path $cache "webview2-$sdkVersion.nupkg"
if (-not (Test-Path -LiteralPath $sdkArchive)) { Invoke-WebRequest -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg" -OutFile $sdkArchive }
if ((Get-FileHash -LiteralPath $sdkArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sdkHash) { throw 'WebView2 SDK hash mismatch.' }
$sdk = Join-Path $cache "webview2-$sdkVersion"
if (-not (Test-Path -LiteralPath $sdk)) { [IO.Compression.ZipFile]::ExtractToDirectory($sdkArchive, $sdk) }
$payload = Join-Path $buildRoot ('payload-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $payload -Force | Out-Null
$go = $env:BABAGAN_GO
if (!$go) {
  $tool = Get-Command go.exe -ErrorAction SilentlyContinue
  $go = if ($tool) { $tool.Source } else { $development.Go }
}
if (!(Test-Path -LiteralPath $go -PathType Leaf)) { throw 'Set BABAGAN_GO to the Go compiler (1.26.1+).' }
Push-Location (Join-Path $projectRoot 'apps/moq-transport')
try {
  & $go build -mod=readonly -trimpath -buildvcs=false '-ldflags=-s -w' -o (Join-Path $payload 'Babagan.MoqTransport.exe') .
  if ($LASTEXITCODE -ne 0) { throw 'MoQ transport build failed.' }
  & $go run (Join-Path $PSScriptRoot 'transport-notices.go') $go (Join-Path $payload 'LICENSE-MoqTransport.txt') (Join-Path $payload 'Babagan.MoqTransport.exe')
  if ($LASTEXITCODE -ne 0) { throw 'Unable to collect licenses for the MoQ transport.' }
} finally { Pop-Location }
Push-Location (Join-Path $projectRoot 'apps/p2p-transport')
try {
  & $go build -trimpath -buildvcs=false '-ldflags=-s -w' -o (Join-Path $payload 'Babagan.P2pTransport.exe') .
  if ($LASTEXITCODE -ne 0) { throw 'P2P transport build failed.' }
  & $go run (Join-Path $PSScriptRoot 'transport-notices.go') $go (Join-Path $payload 'LICENSE-P2pTransport.txt') (Join-Path $payload 'Babagan.P2pTransport.exe')
  if ($LASTEXITCODE -ne 0) { throw 'Unable to collect licenses for the bundled transport.' }
} finally { Pop-Location }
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
for (const name of ['sender.py', 'receiver.py', 'receiver_window.py', 'gpu_video.py', 'cursor_bitmap.py', 'hevc_data_channel.py', 'rs_fec.py']) {
  await copyFile(resolve(root, 'apps/native-capture/gstreamer', name), resolve(output, 'apps/native-capture/gstreamer', name));
}
await build({ entryPoints: [resolve(root, 'apps/native-capture/src/desktop-host.ts')], outfile: resolve(output, 'apps/native-capture/dist/desktop-host.js'), bundle: true, platform: 'node', format: 'esm', target: 'node24', banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }, logLevel: 'warning' });
await writeFile(resolve(output, 'package.json'), JSON.stringify({ private: true, type: 'module', engines: { node: '>=24 <25' } }));
await copyFile(resolve(root, 'apps/native-capture/node_modules/ws/LICENSE'), resolve(output, 'LICENSE-ws.txt'));
await copyFile(resolve(root, 'packages/contracts/node_modules/@sinclair/typebox/license'), resolve(output, 'LICENSE-typebox.txt'));
await writeFile(resolve(output, 'THIRD-PARTY-NOTICES.txt'), 'Microsoft WebView2 SDK: https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4312-prerelease\nMicrosoft WebView2 Runtime: https://developer.microsoft.com/microsoft-edge/webview2/\nNode.js and FFmpeg are downloaded from pinned, unmodified upstream archives; licenses and source metadata: https://meet.babagan.cloud/downloads/runtime/sources.json\nFFmpeg essentials build is GPLv3; exact source and build configuration are published with the runtime mirror.\n');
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
  & node (Join-Path $PSScriptRoot 'windows-payload.mjs') runtime $gst (Join-Path $runtime 'gstreamer')
  if ($LASTEXITCODE -ne 0) { throw 'Unexpected GStreamer runtime inventory.' }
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
  $niceBuild = Join-Path $buildRoot 'patched-libnice'
  $niceDll = Join-Path $runtime 'gstreamer/Lib/site-packages/gstreamer_plugins_libs/bin/nice-10.dll'
  # pkg-config needs ASCII paths. Only an ephemeral alias lives outside the workspace.
  $work = (New-Item -ItemType Directory -Path $development.Root -Force).FullName
  $aliasDir = $null
  try {
    if ($work -match '[^\x00-\x7f]') {
      $aliasDir = [IO.Directory]::CreateTempSubdirectory('babagan-sdk-').FullName
      $work = (New-Item -ItemType Junction -Path (Join-Path $aliasDir 'build') -Target $work).FullName
    }
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build-patched-libnice.ps1') -GStreamerSdk $gstSdk -VcVars64 $vcvars64 -StockDll $niceDll -Destination $niceBuild -WorkRoot (Join-Path $work 'libnice-build')
    if ($LASTEXITCODE -ne 0) { throw 'Bundled libnice build or ABI verification failed.' }
    Copy-Item -LiteralPath (Join-Path $niceBuild 'nice-10.dll') -Destination $niceDll -Force
    $rtpDll = Join-Path $runtime 'gstreamer/Lib/site-packages/gstreamer_plugins/lib/gstreamer-1.0/gstrsrtp.dll'
    $rtpBuild = Join-Path $buildRoot 'gst-rtp'
    if (-not $SkipTests) { & (Join-Path $PSScriptRoot 'gst-rust-cache.test.ps1') }
    $rtpWork = if ($env:BABAGAN_GST_RTP_BUILD_ROOT) { $env:BABAGAN_GST_RTP_BUILD_ROOT } else { Join-Path $work 'gst-rtp-build' }
    $tools = if ($env:BABAGAN_GST_RTP_BUILD_ROOT -or $development.Rust -eq (Join-Path $development.Root 'gst-rtp-build')) { $rtpWork } else { $development.Rust }
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build-gst-rtp.ps1') -GStreamerSdk $gstSdk -VcVars64 $vcvars64 -StockDll $rtpDll -Destination $rtpBuild -WorkRoot $rtpWork -ToolRoot $tools
    if ($LASTEXITCODE -ne 0) { throw 'Bundled GStreamer RTP timer build failed.' }
  } finally {
    if ($aliasDir) {
      $aliasPath = Join-Path $aliasDir 'build'
      if ([IO.DirectoryInfo]::new($aliasPath).LinkTarget) { [IO.Directory]::Delete($aliasPath) }
      [IO.Directory]::Delete($aliasDir)
    }
  }
  Copy-Item -LiteralPath (Join-Path $rtpBuild 'gstrsrtp.dll') -Destination $rtpDll -Force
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
  & $bundledPython -I -B -c 'from pathlib import Path; import sys; sys.path.insert(0, str(Path(sys.argv[1]).parent)); from sender import load_gstreamer; _, gst, *_ = load_gstreamer(); g = gst.ElementFactory.make("rtpgccbwe"); assert g is not None; p = g.get_factory().get_plugin(); assert Path(p.get_filename()).samefile(sys.argv[2]); assert p.get_version() == "0.15.4-5d373ca68-babagan-windows-timer"' $bridgeDll $rtpDll
  if ($LASTEXITCODE -ne 0) { throw 'The packaged GStreamer runtime could not load the Windows RTP timer plug-in.' }
  if (-not $SkipTests) {
    & $bundledPython -I -B (Join-Path $bridgeSource 'test_rtp_pacing.py')
    if ($LASTEXITCODE -ne 0) { throw 'The packaged RTP sender exceeded the frame assembly delay threshold.' }
  }
  & $bundledPython -I -B -c 'from pathlib import Path; import sys; path = Path(sys.argv[1]); sys.path.insert(0, str(path.parent)); from sender import load_gstreamer; _, gst, *_ = load_gstreamer(); assert gst.version()[:3] == (1, 28, 9); assert gst.Plugin.load_file(str(path)); assert gst.ElementFactory.find("babaganadapterbridge"); assert gst.ElementFactory.find("babagansecuretexture")' $bridgeDll
  if ($LASTEXITCODE -ne 0) { throw 'The packaged GStreamer runtime could not load the adapter bridge.' }
  # Resolve the actual process module after webrtcbin creates its ICE agent.
  $checkNice = @'
import ctypes
from pathlib import Path
import sys
sys.path.insert(0, str(Path(sys.argv[1]).parent))
from sender import load_gstreamer
_, Gst, *_ = load_gstreamer()
peer = Gst.ElementFactory.make("webrtcbin")
assert peer is not None
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
kernel.GetModuleHandleW.restype = ctypes.c_void_p
kernel.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint32]
name = ctypes.create_unicode_buffer(32768)
handle = kernel.GetModuleHandleW("nice-10.dll")
assert handle and kernel.GetModuleFileNameW(handle, name, len(name))
assert Path(name.value).samefile(sys.argv[2]), name.value
print("webrtcbin loaded the packaged libnice 0.1.24")
'@
  & $bundledPython -I -B -c $checkNice $bridgeDll $niceDll
  if ($LASTEXITCODE -ne 0) { throw 'webrtcbin did not load the packaged libnice module.' }
  if (-not $SkipTests) {
    & $bundledPython -I -B (Join-Path $projectRoot 'apps/native-capture/diagnostics/check-dual-ice.py')
    if ($LASTEXITCODE -ne 0) { throw 'Packaged ICE dual-stack or relay-only check failed.' }
  }
}
$versionMatch = [regex]::Match((Get-Content -LiteralPath (Join-Path $source 'Package.cs') -Raw), 'Version = "([0-9.]+)"')
$version = $versionMatch.Groups[1].Value
if (-not $version) { throw 'Missing desktop version.' }
if ($GStreamerRuntime) {
  $sourceArchive = Join-Path $buildRoot 'third-party-sources.zip'
  & (Join-Path $PSScriptRoot 'package-media-sources.ps1') -BuildRoot $buildRoot -Payload $payload -Archive $sourceArchive
  Add-Content -LiteralPath (Join-Path $payload 'THIRD-PARTY-NOTICES.txt') -Value @"
Modified libnice 0.1.24 (direct UDP candidate checks, LGPL-2.1-or-later) and GStreamer Rust RTP 0.15.4 (5d373ca68, Windows pacing, bandwidth estimation and native RS-FEC, MPL-2.0). License texts are in licenses/. The shared libraries can be replaced.
Complete upstream archives, changes and rebuild scripts for this version (third-party-sources.zip) are provided alongside the installer at https://meet.babagan.cloud/downloads/clients/windows/$version/third-party-sources.zip
SHA-256: $((Get-FileHash -LiteralPath $sourceArchive).Hash.ToLowerInvariant())
"@
}
@{ version = $version; sequence = $Sequence } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $payload 'release.json') -Encoding utf8
$icon = Join-Path $source 'assets/babagan.ico'
if (-not (Test-Path -LiteralPath $icon)) { $icon = Join-Path $native 'assets/babagan.ico' }
$options = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/utf8output', "/win32icon:$icon", "/win32manifest:$(Join-Path $native 'app.manifest')", '/reference:System.Core.dll', '/reference:System.ServiceProcess.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Net.Http.dll', '/reference:Microsoft.CSharp.dll')
$minimal = @((Join-Path $source 'AssemblyInfo.cs'), (Join-Path $source 'Package.cs'), (Join-Path $source 'Release.cs'), (Join-Path $source 'UpdateRestart.cs'))
$common = @($minimal) + @((Join-Path $native 'RuntimeDependencies.cs'), (Join-Path $source 'Downloads.cs'), (Join-Path $source 'PhysicalUpdateConnection.cs'), (Join-Path $source 'Updater.cs'))
$privileged = @((Join-Path $source 'PrivilegedProtocol.cs'), (Join-Path $source 'PrivilegedHost.cs'))
$remoteControl = @((Join-Path $source 'RemoteControl.cs'), (Join-Path $source 'RemoteInput.cs'), (Join-Path $source 'RemoteClipboard.cs'), (Join-Path $source 'RemoteFileTransfer.cs')) + $privileged
$displayPicker = Join-Path $source 'DisplayPicker.cs'
$pickerResource = "/resource:$(Join-Path $source 'display-picker.js'),display-picker.js"
$shellIdentity = Join-Path $source 'ShellIdentity.cs'
$integration = @($shellIdentity, (Join-Path $source 'DesktopIntegration.cs'))
$uninstall = Join-Path $source 'Uninstaller.cs'
$desktopTray = Join-Path $source 'DesktopTray.cs'
$desktopTaskbar = Join-Path $source 'DesktopTaskbar.cs'
$playerWindow = Join-Path $source 'PlayerWindow.cs'
$webViewReferences = @("/reference:$(Join-Path $payload 'Microsoft.Web.WebView2.Core.dll')", "/reference:$(Join-Path $payload 'Microsoft.Web.WebView2.WinForms.dll')")
$wpf = Join-Path (Split-Path $compiler) 'WPF'
$automationReferences = @("/reference:$(Join-Path $wpf 'UIAutomationClient.dll')", "/reference:$(Join-Path $wpf 'UIAutomationTypes.dll')")
$personalDevices = Join-Path $source 'PersonalDevices.cs'
$physicalWeb = @((Join-Path $source 'PhysicalWebConnection.cs'), (Join-Path $source 'ClientStartup.cs'))
$secureCaptureSrc = Join-Path $source 'native/Babagan.SecureCapture.cpp'
$secureCaptureObj = Join-Path $buildRoot 'Babagan.SecureCapture.obj'
$secureCaptureExe = Join-Path $payload 'Babagan.SecureCapture.exe'
$serviceShared = @('AssemblyInfo.cs', 'Package.cs', 'PrivilegedProtocol.cs') | ForEach-Object { Join-Path $source $_ }
$serviceSources = @($serviceShared) + @(@('WebRtcFirewall.cs', 'Service.cs') | ForEach-Object { Join-Path $source $_ })
$agentSources = @($serviceShared) + @(@('RemoteInput.cs', 'Agent.cs') | ForEach-Object { Join-Path $source $_ })
$captureSources = @(Get-ChildItem -LiteralPath (Join-Path $source 'native') -File -Recurse | Select-Object -ExpandProperty FullName)
$revisionSources = @(($serviceSources + $agentSources + $captureSources) | Sort-Object -Unique)
$serviceRevision = & (Join-Path $PSScriptRoot 'privileged-service-revision.ps1') -SourceFiles $revisionSources
if ($serviceRevision -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid privileged service revision.' }
$serviceRevisionFile = Join-Path $buildRoot 'service-revision.txt'
Set-Content -LiteralPath $serviceRevisionFile -Value $serviceRevision -Encoding utf8NoBOM
$serviceRevisionResource = "/resource:$serviceRevisionFile,service-revision.txt"
& cmd.exe /c "`"$vcvars64`" >nul && cl.exe /nologo /O2 /W4 /EHsc /std:c++20 /MT /utf-8 `"$secureCaptureSrc`" /Fo:`"$secureCaptureObj`" /Fe:`"$secureCaptureExe`""
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $secureCaptureExe)) { throw 'Secure desktop capturer C++ build failed.' }
& $compiler /nologo /target:exe /platform:x64 /optimize+ /utf8output "/win32icon:$icon" /reference:System.Core.dll /reference:System.ServiceProcess.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:Microsoft.CSharp.dll "/out:$(Join-Path $payload 'Babagan.Service.exe')" $serviceRevisionResource @serviceSources
if ($LASTEXITCODE -ne 0) { throw 'Desktop privileged service build failed.' }
& $compiler /nologo /target:exe /platform:x64 /optimize+ /utf8output "/win32icon:$icon" /reference:System.Core.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$(Join-Path $payload 'Babagan.Agent.exe')" @agentSources
if ($LASTEXITCODE -ne 0) { throw 'Desktop privileged agent build failed.' }
& $compiler @options "/out:$(Join-Path $payload 'Babagan.exe')" @minimal (Join-Path $source 'Bootstrap.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop bootstrap build failed.' }
& $compiler @options "/out:$(Join-Path $payload 'Babagan.Uninstall.exe')" @minimal @privileged @integration $uninstall
if ($LASTEXITCODE -ne 0) { throw 'Desktop uninstaller build failed.' }
& $compiler @options @webViewReferences @automationReferences "/out:$(Join-Path $payload 'Babagan.Client.exe')" "/resource:$key,update-key.json" "/resource:$(Join-Path $source 'runtime-artifacts.json'),webview-runtime.json" $serviceRevisionResource $pickerResource @common @remoteControl $displayPicker @integration $desktopTray $desktopTaskbar $playerWindow $personalDevices $physicalWeb (Join-Path $source 'MeetingRtc.cs') (Join-Path $source 'MeetingMoq.cs') (Join-Path $source 'PersonalDeviceWindow.cs') (Join-Path $source 'Helper.cs') (Join-Path $source 'P2pTransport.cs') (Join-Path $source 'NativeScreenReceiver.cs') (Join-Path $source 'Client.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop client build failed.' }
if (-not $SkipTests) {
  & node --test (Join-Path $PSScriptRoot 'windows-payload.test.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Installer payload filtering tests failed.' }
  $test = Join-Path $buildRoot 'WebRtcFirewallTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Core.dll /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:Microsoft.CSharp.dll "/out:$test" (Join-Path $source 'Package.cs') (Join-Path $source 'PrivilegedProtocol.cs') (Join-Path $source 'WebRtcFirewall.cs') (Join-Path $source 'WebRtcFirewallTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'WebRTC firewall policy tests compilation failed.' }
  & $test
  if ($LASTEXITCODE -ne 0) { throw 'WebRTC firewall policy tests failed.' }
  $test = Join-Path $buildRoot 'P2pTransportTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$test" (Join-Path $source 'Package.cs') (Join-Path $source 'PhysicalUpdateConnection.cs') (Join-Path $source 'P2pTransport.cs') (Join-Path $source 'P2pTransportTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'P2P transport bridge tests compilation failed.' }
  & $test $payload
  if ($LASTEXITCODE -ne 0) { throw 'P2P transport bridge tests failed.' }
  $test = Join-Path $buildRoot 'MeetingRtcTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$test" (Join-Path $source 'Package.cs') (Join-Path $source 'PhysicalUpdateConnection.cs') (Join-Path $source 'MeetingRtc.cs') (Join-Path $source 'MeetingMoq.cs') (Join-Path $source 'MeetingRtcTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Meeting RTC adapter tests compilation failed.' }
  & $test
  if ($LASTEXITCODE -ne 0) { throw 'Meeting RTC adapter tests failed.' }
  $test = Join-Path $buildRoot 'PhysicalWebConnectionTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$test" (Join-Path $source 'Package.cs') (Join-Path $source 'PhysicalUpdateConnection.cs') $physicalWeb (Join-Path $source 'PhysicalWebConnectionTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'WebView physical connection tests compilation failed.' }
  & $test
  if ($LASTEXITCODE -ne 0) { throw 'WebView physical connection tests failed.' }
  $captureSelfTest = & $secureCaptureExe --self-test | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $captureSelfTest.gdiOk) { throw 'Secure desktop capturer self-test failed.' }
  $test = Join-Path $buildRoot 'UpdaterTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:System.Net.Http.dll /reference:Microsoft.CSharp.dll "/out:$test" @common $shellIdentity (Join-Path $source 'UpdaterTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Updater tests compilation failed.' }
  & $test (Join-Path $buildRoot ('test-' + [guid]::NewGuid().ToString('N'))) (Join-Path $payload 'Babagan.exe')
  if ($LASTEXITCODE -ne 0) { throw 'Updater tests failed.' }
  $test = Join-Path $buildRoot 'DesktopTrayTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /main:Babagan.DesktopTrayTests /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.Web.Extensions.dll /reference:System.ServiceProcess.dll /reference:Microsoft.CSharp.dll "/out:$test" @minimal @privileged @integration $uninstall $desktopTray (Join-Path $source 'DesktopTrayTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Desktop tray tests compilation failed.' }
  & $test $buildRoot
  if ($LASTEXITCODE -ne 0) { throw 'Desktop tray tests failed.' }
  $playerTests = New-Item -Force -ItemType Directory -Path (Join-Path $buildRoot 'player-tests')
  foreach ($file in @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll')) {
    Copy-Item -LiteralPath (Join-Path $payload $file) -Destination $playerTests.FullName
  }
  $test = Join-Path $playerTests.FullName 'PlayerWindowTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Drawing.dll /reference:System.Windows.Forms.dll @webViewReferences @automationReferences "/win32manifest:$(Join-Path $native 'app.manifest')" "/out:$test" $playerWindow $desktopTaskbar (Join-Path $source 'PlayerWindowTests.cs') (Join-Path $source 'SharingTaskbarTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Player window tests compilation failed.' }
  & $test
  if ($LASTEXITCODE -ne 0) { throw 'Player window maximize and restore tests failed.' }
  $test = Join-Path $buildRoot 'HelperTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll "/out:$test" (Join-Path $source 'Package.cs') (Join-Path $source 'Helper.cs') (Join-Path $source 'HelperTests.cs') (Join-Path $native 'RuntimeDependencies.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Desktop helper tests compilation failed.' }
  & $test (Join-Path $buildRoot ('helper-test-' + [guid]::NewGuid().ToString('N'))) (Get-Command node.exe).Source
  if ($LASTEXITCODE -ne 0) { throw 'Desktop helper tests failed.' }
  $test = Join-Path $buildRoot 'PersonalDevicesTests.exe'
  & $compiler /nologo /target:exe /platform:x64 /utf8output /reference:System.Web.Extensions.dll /reference:System.IO.Compression.dll /reference:System.Net.Http.dll "/out:$test" (Join-Path $source 'Package.cs') $displayPicker $personalDevices (Join-Path $source 'PhysicalUpdateConnection.cs') (Join-Path $source 'PersonalDevicesTests.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Personal device tests did not compile.' }
  & $test $buildRoot
  if ($LASTEXITCODE -ne 0) { throw 'Personal device tests failed.' }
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
$kind = if ($GStreamerRuntime) { 'desktop-media' } else { 'desktop' }
& node (Join-Path $PSScriptRoot 'windows-payload.mjs') $kind $payload
if ($LASTEXITCODE -ne 0) { throw 'Unexpected desktop client payload.' }
$zip = Join-Path $buildRoot 'client.zip'
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip }
[IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
$installer = Join-Path $buildRoot "BabaganClientSetup-$version.exe"
& $compiler @options /main:Babagan.DesktopInstaller "/out:$installer" "/resource:$zip,client.zip" "/resource:$(Join-Path $source 'runtime-artifacts.json'),webview-runtime.json" @common @privileged @integration $uninstall (Join-Path $source 'Installer.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop installer build failed.' }
$manifest = @{ schema = 1; product = 'babagan-client'; platform = 'windows'; channel = 'stable'; version = $version; sequence = $Sequence; source = (& git -C $projectRoot rev-parse HEAD).Trim(); dirty = [bool](& git -C $projectRoot status --porcelain); payload = $payload; zip = @{ file = 'client.zip'; sha256 = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $zip).Length }; installer = @{ file = [IO.Path]::GetFileName($installer); sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $installer).Length }; webViewSdk = $sdkVersion }
$manifest.updateKeyId = $keyInfo.keyId
if ($GStreamerRuntime) {
  $manifest.sources = @{ file = 'third-party-sources.zip'; sha256 = (Get-FileHash -LiteralPath $sourceArchive).Hash.ToLowerInvariant(); bytes = (Get-Item -LiteralPath $sourceArchive).Length }
}
$manifest.serviceRevision = $serviceRevision
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $buildRoot 'release.json') -Encoding utf8
Write-Output "Desktop client built: $installer"

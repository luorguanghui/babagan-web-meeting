param(
  [Parameter(Mandatory)] [string] $WebRtcSource,
  [Parameter(Mandatory)] [string] $DepotTools,
  [Parameter(Mandatory)] [string] $VisualStudio,
  [string] $WindowsSdk,
  [string] $MsvcTools,
  [int] $Jobs = 8,
  [switch] $IncludeTests
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$native = Join-Path $root 'apps/native-capture/libwebrtc'
$source = (Resolve-Path -LiteralPath $WebRtcSource).Path
$depot = (Resolve-Path -LiteralPath $DepotTools).Path
$vs = (Resolve-Path -LiteralPath $VisualStudio).Path.Replace('\', '/')
$expectedRevision = 'db2fab0f9df9c556dee402ada2004c44c9c68472'

function Assert-Exit($step) {
  if ($LASTEXITCODE -ne 0) { throw "$step failed with exit code $LASTEXITCODE" }
}

if ((git -C $source rev-parse HEAD) -ne $expectedRevision) { throw "Expected libwebrtc $expectedRevision" }
if ($Jobs -lt 1 -or $Jobs -gt 64) { throw 'Jobs must be in 1..64' }
if ([bool]$WindowsSdk -ne [bool]$MsvcTools) { throw 'Specify both WindowsSdk and MsvcTools for a portable toolchain' }

$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:DEPOT_TOOLS_UPDATE = '0'
$env:GYP_MSVS_OVERRIDE_PATH = $vs
$env:vs2022_install = $vs
$env:Path = "$depot;$env:Path"
$env:BABAGAN_WEBRTC_SDK = ''
if ($WindowsSdk) {
  $env:BABAGAN_WEBRTC_SDK = (Resolve-Path -LiteralPath $WindowsSdk).Path.Replace('\', '/')
  $env:BABAGAN_PORTABLE_WINDOWS_SDK = $env:BABAGAN_WEBRTC_SDK
  $env:BABAGAN_PORTABLE_MSVC = (Resolve-Path -LiteralPath $MsvcTools).Path.Replace('\', '/')
  $env:WINDOWSSDKDIR = $env:BABAGAN_WEBRTC_SDK
}

Push-Location -LiteralPath $source
try {
  $patches = @(
    (Join-Path $native 'patches/0001-windows-low-latency-pacer.patch'),
    (Join-Path $native 'patches/0002-external-frame-presentation-timestamp.patch'),
    (Join-Path $native 'ice-direct-rtt.patch')
  )
  foreach ($patch in $patches) {
    git apply --reverse --check $patch 2>$null
    if ($LASTEXITCODE -eq 0) { continue }
    git apply --check $patch
    Assert-Exit "Patch validation ($patch)"
    git apply $patch
    Assert-Exit "Patch application ($patch)"
  }
  New-Item -ItemType Directory -Path 'babagan' -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $native 'BUILD.gn'), (Join-Path $native 'rtp_sender.cc') -Destination 'babagan'

  @'
import os
from pathlib import Path

def edit(path, target, replacement):
    file = Path(path)
    source = file.read_text(encoding="utf-8")
    if replacement in source:
        return
    if source.count(target) != 1:
        raise SystemExit(f"Cannot configure pinned toolchain at {file}")
    file.write_text(source.replace(target, replacement), encoding="utf-8", newline="\n")

edit("BUILD.gn", 'deps = [ ":webrtc" ]', 'deps = [ ":webrtc", "//babagan:babagan_rtp" ]')
edit("BUILD.gn", '    visibility = [\n      "//:default",\n      "//:webrtc_lib_link_test",',
     '    visibility = [\n      "//babagan:babagan_rtp",\n      "//:default",\n      "//:webrtc_lib_link_test",')
if os.environ.get("BABAGAN_WEBRTC_SDK"):
    edit("build/config/win/visual_studio_version.gni", "  visual_studio_runtime_dirs = []", "  visual_studio_runtime_dirs = visual_studio_path")
    marker = "    # Check if we are running in the SDK command line environment"
    portable = """    portable_sdk = os.environ.get('BABAGAN_PORTABLE_WINDOWS_SDK')
    portable_msvc = os.environ.get('BABAGAN_PORTABLE_MSVC')
    if portable_sdk and portable_msvc and cpu in ('x86', 'x64') and not target_store:
        sdk_include = os.path.join(portable_sdk, 'Include', SDK_VERSION)
        sdk_lib = os.path.join(portable_sdk, 'Lib', SDK_VERSION)
        env = os.environ.copy()
        env['INCLUDE'] = ';'.join([os.path.join(portable_msvc, 'include')] +
                                 [os.path.join(sdk_include, part)
                                  for part in ('ucrt', 'shared', 'um', 'winrt', 'cppwinrt')])
        env['LIB'] = ';'.join((os.path.join(portable_msvc, 'lib', cpu),
                              os.path.join(sdk_lib, 'ucrt', cpu),
                              os.path.join(sdk_lib, 'um', cpu)))
        env['PATH'] = os.pathsep.join((os.path.join(portable_msvc, 'bin', 'Hostx64', cpu),
                                      os.path.join(portable_sdk, 'bin', SDK_VERSION, 'x64'),
                                      env['PATH']))
        return _ExtractImportantEnvironment('\\n'.join(f'{key}={value}' for key, value in env.items()))
"""
    if "portable_sdk = os.environ.get('BABAGAN_PORTABLE_WINDOWS_SDK')" not in Path("build/toolchain/win/setup_toolchain.py").read_text(encoding="utf-8"):
        edit("build/toolchain/win/setup_toolchain.py", marker, portable + marker)
'@ | python -
  Assert-Exit 'GN target preparation'
  $tests = $IncludeTests.IsPresent.ToString().ToLowerInvariant()
  $gnArgs = "is_debug=false target_cpu=`"x64`" rtc_include_tests=$tests rtc_build_examples=false is_component_build=false proprietary_codecs=true rtc_use_h264=true rtc_use_h265=true symbol_level=0 use_lld=true"
  if ($IncludeTests) { $gnArgs += ' rtc_build_cc_test_bins=true' }
  if ($WindowsSdk) {
    $sdk = $env:BABAGAN_WEBRTC_SDK
    $gnArgs += " visual_studio_path=`"$vs`" visual_studio_version=`"2022`" wdk_path=`"$sdk`" windows_sdk_path=`"$sdk`" windows_sdk_version=`"10.0.28000.0`""
  }
  $output = 'out/babagan-native'
  & './buildtools/win/gn.exe' gen $output --args=$gnArgs
  Assert-Exit 'libwebrtc GN generation'
  $targets = @('babagan:babagan_rtp')
  if ($IncludeTests) { $targets += 'p2p:p2p_transport_channel_unittest_bin', 'modules/pacing:task_queue_paced_sender_unittest_bin' }
  & './third_party/ninja/ninja.exe' -C $output -j $Jobs $targets
  Assert-Exit 'libwebrtc compilation'
  & (Join-Path $output 'babagan_rtp.exe') --probe
  Assert-Exit 'Native RTP codec probe'
}
finally { Pop-Location }

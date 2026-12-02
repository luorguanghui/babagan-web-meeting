param(
  [Parameter(Mandatory)][string] $GstSourceRoot,
  [Parameter(Mandatory)][string] $GstSdk,
  [Parameter(Mandatory)][string] $VcVars,
  [Parameter(Mandatory)][string] $OutputFile
)
$ErrorActionPreference = 'Stop'

# GStreamer 1.28.9 from https://github.com/GStreamer/gstreamer/tree/1.28.9.
# The Direct3D11 plugin is LGPL and includes the MIT-licensed Microsoft DXGI sample.
$pinnedSource = '3ced45da096032bdac8e0922faa492a079c3180e'
$sourceCommit = & git -C $GstSourceRoot rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $sourceCommit -cne $pinnedSource) {
  throw "The GStreamer checkout must be at $pinnedSource (1.28.9)."
}
$sourceGitDirectory = & git -C $GstSourceRoot rev-parse --absolute-git-dir
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the GStreamer checkout.' }
$sdk = (Resolve-Path -LiteralPath $GstSdk).Path
$sdkVersion = Get-Content -Raw -LiteralPath (Join-Path $sdk 'include/gstreamer-1.0/gst/gstversion.h')
if ($sdkVersion -notmatch '(?m)^#define GST_VERSION_MAJOR\s+\(1\)' -or
    $sdkVersion -notmatch '(?m)^#define GST_VERSION_MINOR\s+\(28\)' -or
    $sdkVersion -notmatch '(?m)^#define GST_VERSION_MICRO\s+\(9\)') {
  throw 'The GStreamer Windows MSVC SDK must be version 1.28.9.'
}
$vcvarsPath = (Resolve-Path -LiteralPath $VcVars).Path
$dll = [IO.Path]::GetFullPath($OutputFile)
$destination = Split-Path $dll -Parent
$scratch = Join-Path $destination ('cursor-plane-build-' + [guid]::NewGuid().ToString('N'))
$objects = Join-Path $scratch 'obj'
$null = New-Item -ItemType Directory -Path $scratch,$objects -Force
$archive = Join-Path $scratch 'source.tar'
$sourcePath = 'subprojects/gst-plugins-bad/sys/d3d11'
$libraryPath = 'subprojects/gst-plugins-bad/gst-libs'
$headers = @('d3d11','codecs','codecparsers','dxva','d3dshader') | ForEach-Object { "$libraryPath/gst/$_" }
& git -C $GstSourceRoot archive --format=tar "--output=$archive" $pinnedSource $sourcePath @headers
if ($LASTEXITCODE -ne 0) { throw 'Could not archive the pinned GStreamer plugin source.' }
& tar.exe -xf $archive -C $scratch
if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the GStreamer plugin source.' }
$sourcePatch = Join-Path $PSScriptRoot 'gstd3d11-cursor-plane.patch'
& git -C $scratch "--git-dir=$sourceGitDirectory" "--work-tree=$scratch" apply --no-index --whitespace=error $sourcePatch
if ($LASTEXITCODE -ne 0) { throw 'Could not apply the GStreamer cursor-plane patch.' }

$config = Join-Path $scratch 'cursor-plane-config.h'
@'
#define VERSION "1.28.9"
#define PACKAGE "gst-plugins-bad"
#define GST_PACKAGE_NAME "GStreamer Bad Plug-ins"
#define GST_PACKAGE_ORIGIN "https://gstreamer.freedesktop.org/"
#define HAVE_WINMM 1
#define HAVE_WINRT_CAPTURE 1
'@ | Set-Content -LiteralPath $config -Encoding ascii
$compilerEnvironment = & cmd.exe /d /c "`"$vcvarsPath`" >nul && set"
if ($LASTEXITCODE -ne 0) { throw 'Could not load the MSVC x64 build environment.' }
$savedEnvironment = @{}
try {
  foreach ($line in $compilerEnvironment) {
    if ($line -match '^(PATH|INCLUDE|LIB|LIBPATH)=(.*)$') {
      $name = $matches[1]
      $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name)
      [Environment]::SetEnvironmentVariable($name, $matches[2])
    }
  }
  $libDirectory = Join-Path $sdk 'lib'
  $importLibrary = Join-Path $objects 'gstd3d11.lib'
  $arguments = @('/nologo','/O2','/EHsc','/std:c++17','/MD','/utf-8','/DNOMINMAX',
    '/DGST_USE_UNSTABLE_API','/MP8','/LD',"/FI$config","/Fo$objects/","/Fe$dll")
  $arguments += @('include/gstreamer-1.0','include/glib-2.0','lib/glib-2.0/include','lib/gstreamer-1.0/include') |
    ForEach-Object { '/I' + (Join-Path $sdk $_) }
  $arguments += '/I' + (Join-Path $scratch $libraryPath)
  $arguments += Get-ChildItem -LiteralPath (Join-Path $scratch $sourcePath) -Filter '*.cpp' -File |
    Sort-Object Name | Select-Object -ExpandProperty FullName
  $arguments += @('/link',"/LIBPATH:$libDirectory","/IMPLIB:$importLibrary",'/INCREMENTAL:NO',
    'd3d11.lib','dxgi.lib','d2d1.lib','dwmapi.lib','runtimeobject.lib','winmm.lib',
    'user32.lib','gdi32.lib','advapi32.lib','ole32.lib','ws2_32.lib',
    'gstreamer-1.0.lib','gstbase-1.0.lib','gstvideo-1.0.lib','gstcontroller-1.0.lib',
    'gstd3d11-1.0.lib','gstd3dshader-1.0.lib','gstdxva-1.0.lib','gmodule-2.0.lib',
    'gstcodecs-1.0.lib','gstcodecparsers-1.0.lib','gobject-2.0.lib','glib-2.0.lib')
  & cl.exe @arguments
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $dll -PathType Leaf)) {
    throw 'Could not build the patched Direct3D11 GStreamer plugin.'
  }
  $compiledPlugin = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($dll))
  if (-not $compiledPlugin.Contains('babagan-cursor-plane-changed')) {
    throw 'The compiled Direct3D11 plugin does not expose the cursor-plane signal.'
  }
} finally {
  foreach ($name in $savedEnvironment.Keys) {
    [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name])
  }
}

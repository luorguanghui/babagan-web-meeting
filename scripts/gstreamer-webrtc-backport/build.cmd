@echo off
setlocal
if "%~1"=="" (
  echo Usage: build.cmd path-to-extracted-GStreamer-SDK
  exit /b 1
)
set "SDK=%~f1"
set "SRC=%~dp0gst-plugins-bad-1.28.9"
set "OUT=%~dp0build"
if not exist "%OUT%" mkdir "%OUT%"
pushd "%OUT%" || exit /b 1
cl /nologo /LD /MD /O2 /utf-8 /DGST_USE_UNSTABLE_API /DHAVE_CONFIG_H ^
  /I"%~dp0." /I"%SRC%\gst-libs" /I"%SDK%\include\gstreamer-1.0" /I"%SDK%\include\glib-2.0" ^
  /I"%SDK%\lib\glib-2.0\include" /I"%SDK%\include" /I"%SDK%\include\nice" ^
  "%SRC%\ext\webrtc\gstwebrtc.c" "%SRC%\ext\webrtc\gstwebrtcstats.c" "%SRC%\ext\webrtc\webrtcsctptransport.c" ^
  "%SRC%\ext\webrtc\gstwebrtcbin.c" "%SRC%\ext\webrtc\transportreceivebin.c" "%SRC%\ext\webrtc\transportsendbin.c" ^
  "%SRC%\ext\webrtc\transportstream.c" "%SRC%\ext\webrtc\utils.c" "%SRC%\ext\webrtc\webrtcsdp.c" ^
  "%SRC%\ext\webrtc\webrtctransceiver.c" "%SRC%\ext\webrtc\webrtcdatachannel.c" ^
  /link /OUT:gstwebrtc.dll /LIBPATH:"%SDK%\lib" gstreamer-1.0.lib gstbase-1.0.lib gstsdp-1.0.lib ^
  gstapp-1.0.lib gstwebrtc-1.0.lib gstsctp-1.0.lib gstrtp-1.0.lib gstwebrtcnice-1.0.lib ^
  gio-2.0.lib glib-2.0.lib gobject-2.0.lib
exit /b %errorlevel%

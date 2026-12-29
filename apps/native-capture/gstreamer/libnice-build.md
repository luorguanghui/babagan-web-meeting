# Babagan Windows libnice 0.1.24

The Windows client uses dynamically linked libnice 0.1.24 with GStreamer 1.28.9 MSVC x64. Babagan modifies regular ICE nomination for a validated native UDP adapter. The patch requires a previously selected relay pair, a successful higher-priority direct check and an exact match with the adapter IP address and port registered by the screen publisher. On interfaces with multiple IPv6 addresses the OS can select a different local source address for this check.

The patch also lets the sender and receiver register one additional STUN address on each NiceAgent when the primary URI covers only one of two available uplink families. The agent owns the NiceAddress until disposal. Discovery uses the existing UDP host sockets, scheduling and completion checks. Relay-only sessions skip both STUN paths. The desktop build runs `apps/native-capture/diagnostics/check-dual-ice.py` with its packaged Python runtime to check both primary families and relay-only behavior against loopback reflectors.

The matching `third-party-sources.zip` distributed alongside the installer contains the original release archive, complete patch, PowerShell build script and upstream license files. The archive SHA-256 is `cfb5e8e778534f2f5b3c6f4958a1eb057c6b95c537c0f100817a537cf5d64fcc`. The client distributes libnice under LGPL-2.1-or-later. [Upstream releases](https://libnice.freedesktop.org/releases/)

## Rebuild the shared library

Use Windows x64 with PowerShell 7, Git, Python 3.12 x64, the MSVC x64 C++ build tools, and the GStreamer 1.28.9 MSVC x64 development SDK. The repository's `scripts/prepare-gstreamer-runtime.ps1` obtains the original GStreamer wheel set. Locate `Lib/site-packages/gstreamer_plugins_libs/bin/nice-10.dll` in that stock runtime. Its SHA-256 is `4e4b6594fd2d4cb41f4af8b54d4f5d4d7d7aaf35d01b8191d8b4bbe2f7362f91`.

Run this command from the extracted `libnice` directory. Replace the example paths with the SDK, compiler setup and original DLL on the build machine.

```powershell
pwsh -NoProfile -File ./build-patched-libnice.ps1 -GStreamerSdk C:/sdk/gstreamer-1.28.9 -VcVars64 C:/vs/VC/Auxiliary/Build/vcvars64.bat -StockDll C:/gst-stock/Lib/site-packages/gstreamer_plugins_libs/bin/nice-10.dll -Destination C:/build/nice
```

The build verifies the source archive, pins Meson and Ninja by SHA-256, and checks export ordinals and imported DLLs against the original. Supply an ASCII `-WorkRoot` for the SDK's pkg-config program if needed. With the client closed, the rebuilt `nice-10.dll` can replace `runtime/gstreamer/Lib/site-packages/gstreamer_plugins_libs/bin/nice-10.dll` in an extracted client package.

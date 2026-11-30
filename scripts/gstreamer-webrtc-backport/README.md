# GStreamer WebRTC ICE ownership backport

Babagan built the Windows x64 `gstwebrtc.dll` on 2026-12-01 from the GStreamer `gst-plugins-bad` 1.28.9 release with upstream commit `fbd5edbd6d63f4a3069d7f232214554c5493d0b4` applied. The upstream patch makes `webrtcbin` retain a reference to its ICE agent. The bundled source archive contains the upstream license in `COPYING`. [Upstream change](https://github.com/GStreamer/gstreamer/commit/fbd5edbd6d63f4a3069d7f232214554c5493d0b4)

| Input | SHA-256 |
| --- | --- |
| `gst-plugins-bad-1.28.9.tar.xz` | `4a4e0b7bf84f868378c48f143a7ac3a98923b488a5b74f1a35ba46bc3c43f6b1` |
| `fbd5edbd6d63f4a3069d7f232214554c5493d0b4.patch` | `4b59287763b5e5c31515088b38af6e8ad188a5eecacb7b647cd27ed3878e31e1` |
| Official Windows GStreamer 1.28.9 MSVC x64 SDK installer | `ce4008705e8c6fe92803535b82fb3d6551e183f438e6ef26682ac4d0aca61076` |
| Distributed `gstwebrtc.dll` | `26ff8583b50432179821ab2a33b78ca7148c27fbf85e70f066c8cb0da44a6981` |

Unpack the official GStreamer SDK to a directory with the `include` and `lib` trees. The original build extracted these SDK files without running the installer. Use the x64 Native Tools Command Prompt for Visual Studio 2022. The distributed DLL was built with MSVC `19.43.34809.0`, linker `14.43.34809.0` and Windows SDK `10.0.22621.0`. [Official SDK download](https://gstreamer.freedesktop.org/pkg/windows/1.28.9/msvc/)

From this directory, apply the patch and build the plugin using the included configuration and the official SDK headers and import libraries.

```bat
tar -xf gst-plugins-bad-1.28.9.tar.xz
git -C gst-plugins-bad-1.28.9 apply --check -p3 ..\fbd5edbd6d63f4a3069d7f232214554c5493d0b4.patch
git -C gst-plugins-bad-1.28.9 apply -p3 ..\fbd5edbd6d63f4a3069d7f232214554c5493d0b4.patch
build.cmd C:\path\to\gstreamer-sdk
```

The build writes `build\gstwebrtc.dll`. Keep the exact tested binary for release packaging. A rebuild can produce a different digest because of MSVC build metadata and source paths. Validate candidate gathering and repeated shutdown again before approving a new DLL digest for explicit interface binding.

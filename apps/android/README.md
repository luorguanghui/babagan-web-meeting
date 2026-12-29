# Babagan Android client

Android 8.0+ (API 26), targeting API 36. The default entry point is `https://meet.babagan.cloud/client?clientVersion=<versionName>`. The host reads `BuildConfig.VERSION_NAME` from the installed APK. Check [app/build.gradle](app/build.gradle) for the source version and the [signed release baseline](../../docs/runbooks/babagan-handoff.md) for the published build. Trusted meeting deep links keep their original URL. AndroidX WebKit exposes the `BabaganAndroid` bridge to the trusted meeting origin and native handlers require the main frame. The WebView runs the meeting UI. A packaged native worker handles UDP for negotiated enhanced P2P sessions.

Babagan binds its Android app process to a validated physical network that Android permits. It prefers the system's physical default and can switch to another available Ethernet, Wi-Fi, or cellular network. The embedded WebView uses that binding for new connections, and signed update requests use the selected `Network` directly. If direct access is unavailable, the startup page waits and the updater reports the connection error. An active meeting keeps its current page and can reconnect as a permitted network becomes available. Android enforces its VPN and lockdown policy on the binding. [Android network binding](https://developer.android.com/reference/android/net/ConnectivityManager#bindProcessToNetwork(android.net.Network)) · [Android VPN policy](https://developer.android.com/develop/connectivity/vpn#bypass_vpn) · [Chromium WebView architecture](https://chromium.googlesource.com/chromium/src/+/show/main/android_webview/docs/architecture.md)

The meeting page supplies the WebView playout policy. Record the web entry asset, WebView version and APK together when testing audio/video synchronization, picture-in-picture, drag latency and control release. The [Android acceptance checklist](../../docs/runbooks/android-client-testing.md) covers each case.

## Build

From the repository root in PowerShell 7:

```powershell
./scripts/setup-android-dev.ps1
./scripts/build-android-client.ps1
```

Install Go 1.23 or later and put `go.exe` on PATH or set `BABAGAN_GO` to its absolute path. The build script also discovers a Go installation under `%LOCALAPPDATA%/BabaganDevelopment/go-toolchain/go`. The SDK setup installs NDK r28c (28.2.13676358). Gradle links an API 26 PIE executable against Bionic for each supported ABI (arm64-v8a, armeabi-v7a, x86_64, x86). Android extracts `libbabagan_p2p.so` into the installed native library directory.

Fresh installations use `output/development`. The scripts reuse an existing SDK and Gradle distribution under `%LOCALAPPDATA%/BabaganDevelopment` and can read cached dependency modules there. Set `BABAGAN_DEVELOPMENT_ROOT` or pass `-DevelopmentRoot` to both scripts to select a persistent location. The scripts set process-local environment variables without altering the global PATH. Java 22 works with pinned Gradle 8.13 / Android Gradle Plugin 8.11.1. Dependencies are pinned in `app/build.gradle`. Add `-Emulator` to setup to install an API 35 Google APIs x86_64 image and the emulator.

Generated outputs and reports are in `output/development/android-build/app` by default. For non-ASCII paths the build creates a temporary directory junction for Java, then removes it when the Gradle worker exits. Open test reports from the actual build directory.

Debug builds include unit tests and Android lint by default. Release build:

```powershell
./scripts/build-android-client.ps1 -Configuration Release -SigningStore 'C:/private/Babagan.p12' -SigningAlias babagan -SigningPasswordFile 'C:/private/password.txt'
```

Android `apksigner` reads the signing password from the specified file. The build bundles `scripts/android-update-public-key.json` as an APK asset and records its key ID alongside the Android signing certificate fingerprint in `release.json`. Keep the current APK signing key for subsequent upgrades and increment both `versionCode` and `versionName` in `app/build.gradle`.

## Android 0.1.15

[Release record and device checks](../../docs/acceptance/android-native-screen-2026-12-20.md). With the matching web client, P2P screen sharing uses per-viewer native WebRTC senders. Auto tries the device's advertised H.265 then H.264, with NACK and RTX checked on both descriptions. Browser encoding remains available as a fallback. The on-device connection still supplies preview and alternative upload paths. The service can attach the approved Android 10+ playback track directly, independently of the meeting microphone. The notification can request mute, never unmute.

## Capture and privacy

`capture.start` first opens Android's MediaProjection chooser. A foreground service and persistent Stop notification own the approved session. Native WebRTC sends the video over an on-device peer connection, providing a normal `MediaStream` to the existing web publisher. Signaling for this local connection crosses the origin-scoped bridge; no local HTTP server or additional meeting identity is created.

Version 0.1.2 advertises `maxScreenFrameRate:60` and lets the user select 30 or 60 fps. Both choices preserve the same aspect-preserving 1920×1080 pixel envelope. The selected rate configures the native video source, capturer calls, RTP sender maximum, SDP hint and returned track settings. The sender keeps resolution rather than requesting a lower resolution to pursue 60 fps. Its existing 12 Mbps on-device bridge budget is unchanged; the separate web publisher retains the user's selected outgoing bitrate, including 10 Mbps.

Frame arrival remains source driven, and the app never duplicates frames to claim 60 fps. Returned frame-rate settings describe configuration, not measured achievement; device/codec load may still reduce actual delivered cadence. There is an extra local encode/decode step before the web publisher, so actual performance and background continuity need device validation. Older clients without the new capability remain limited to 30 fps in the web UI and capture requests. `client.info` continues to report `systemAudio:false`: microphone audio uses the normal webpage/WebView permission path, while Android internal playback audio is not included.

Session IDs must be UUIDs. Cancelled permission dialogs cannot start late capture. A new request waits until the previous Android chooser has returned. Leaving the meeting, revocation, Stop, page navigation or closing the app releases capture. Rotation resizes the same virtual display instead of reusing the one-shot projection permission.

The Activity uses `singleTask`. An external room link cannot replace a joined meeting or active capture; users leave the current room before opening another. A listener lease prevents another Activity instance from replacing or detaching the capture service's owner. Update decisions also inspect capture service resources, including capture teardown.

The webpage reports actual microphone changes using `microphone.state`. Only an enabled microphone with existing Android audio permission and a foreground meeting can start the microphone foreground service. It remains active when that meeting moves to the background and stops on mute, leave, navigation or app close. The host never requests microphone permission or starts recording solely because a room was joined.

Version 0.1.3 implements both WebChromeClient custom-view callbacks for standard `HTMLElement.requestFullscreen()`, including the shared-screen container. Fullscreen uses an overlay while retaining the original WebView and media session. Back exits fullscreen before any meeting navigation; page navigation and Activity destruction release the custom view once. System-bar visibility/behavior and legacy window flags are restored on exit. Rotation reuses the existing Activity/WebView and reapplies immersive bars without stopping capture. The missing callbacks in earlier versions caused WebView to declare fullscreen unsupported, as documented in the [Android WebChromeClient API](https://developer.android.com/reference/android/webkit/WebChromeClient#onShowCustomView(android.view.View,%20android.webkit.WebChromeClient.CustomViewCallback)). Actual device fullscreen/rotation behavior remains subject to user validation.

Debug builds alone expose `capture.test` with the same arguments and response as `capture.start`; it generates moving 640×360 I420 test pixels at 15 fps without any screen capture or permission. Release builds reject this method. It exists to validate native→WebView media independently from MediaProjection.

## Picture in picture

Version 0.1.4 explicitly opts the existing Activity into Android system PiP and declares `screenLayout` configuration handling. Standard browser video/Document PiP support does not automatically opt the embedding Android Activity into PiP. The trusted main-frame bridge advertises `pictureInPicture` only when Android reports `FEATURE_PICTURE_IN_PICTURE`; low-RAM/unsupported devices and user-disabled PiP are handled separately.

`pictureInPicture.enter` accepts a UUID session and integer video dimensions from a foreground joined meeting. `pictureInPicture.update` changes the native window ratio for the same session. Ratios outside Android's inclusive 1:2.39–2.39:1 range are clamped for the PiP window, not by cropping or resampling the media. The webpage temporarily shows only the same playing media element; it never creates a second player/audio subscription. `onPause` does not pause or recreate the WebView. Fullscreen is exited before PiP entry, and native fullscreen requests are refused while a PiP session owns the window.

Android has no general public `exitPictureInPictureMode()` method. An automatic `pictureInPicture.exit` with `returnToMeeting:false` releases the video session without foregrounding or finishing the Activity. A native black “sharing ended; expand to return” placeholder covers the original WebView until Android reports PiP exit, including a pending enter or document navigation. This preserves meeting/voice state rather than pulling a user out of another app. An explicit user return may foreground the existing `singleTask` Activity; its internal intent never reloads the meeting. The system-provided expand control remains the normal way to return. Closing the Android PiP window can close/destroy the Activity and therefore follows the existing app-close cleanup; it is not promised to retain a meeting after the OS destroys its owner.

Native `pictureInPicture.state` events are scoped to the session. Real mode exit, finishing/onStop, onResume reconciliation and Activity destruction remove stale placeholder/session state. A non-finishing ordinary background `onStop` does not leave the meeting. No floating-window permission, extra capture, SSL relaxation or automatic Home-button PiP entry is added.

Primary references: [Android PiP guide](https://developer.android.com/develop/ui/views/picture-in-picture), [PiP aspect-ratio API](https://developer.android.com/reference/android/app/PictureInPictureParams.Builder#setAspectRatio(android.util.Rational)). Device playback continuity, system expand/close behavior and vendor settings must still be verified on the user's phone.

## Communication audio devices

The 0.1.4 native bridge advertises `audioRouting`. `audio.routes` only reads the device snapshot and never prompts for permission or changes system audio. `audio.select` is an explicit foreground-meeting action. Android 12/API31+ uses the actual `getAvailableCommunicationDevices()` outputs with `setCommunicationDevice()` and `getCommunicationDevice()` readback; Android chooses the corresponding microphone automatically. The app does not claim independent arbitrary microphone selection through WebView `deviceId`/`setSinkId`.

API26–30 exposes only detected built-in speaker/earpiece and the system's available wired/USB or connected HFP/SCO route. It does not invent a selectable earpiece while a wired device owns the system route, or expose media-only A2DP as a communication microphone. Legacy routing without communication mode cannot reliably identify the current media sink, so its `actualDeviceId` is `null` rather than a guessed earpiece. Legacy wired and Bluetooth choices follow Android's selected physical endpoint when more than one accessory exists.

Snapshots and `audio.routesChanged` events carry a monotonic `revision`, available devices, confirmed/displayed `selectedId`, retained request `requestedId`, actual OS `actualDeviceId`, pending target, Bluetooth permission state, and `microphoneFollowsOutput:true`. Pending selections keep the previously confirmed UI value until readback/SCO confirms the new route. A rejected/timed-out switch attempts one bounded restoration of the preceding confirmed route; if that route also disappeared, it releases this app's request and reports the real system fallback. External/Chromium route changes are reflected in the actual selection, not silently overwritten by repeated enforcement.

Bluetooth CONNECT (API31+) is requested only by `audio.bluetoothPermission`, an explicit user button; it neither starts scanning nor automatically selects Bluetooth after grant. A meeting-generation guard cancels old replies after leave, and a late permission result cannot change routing. Pre31 uses only the normal Bluetooth permission needed for the connected HFP state. No location or Bluetooth scan permission is requested.

The router records its own communication-mode, speaker/SCO and device requests. Normal background/PiP pause retains them. Leave/navigation/destruction cancels pending work, restores owned legacy flags where they have not been replaced, clears the app's communication-device request, and releases its mode request. Phone/ringing/screening modes reject new selections; cleanup does not set speaker/SCO flags over a system call. Android's MODE_NORMAL release removes this process's mode request while the system retains other call owners' priority.

Primary reference: [AudioManager communication-device API](https://developer.android.com/reference/android/media/AudioManager#setCommunicationDevice(android.media.AudioDeviceInfo)). Speaker, earpiece, wired/USB, Bluetooth playback and microphone behavior require physical-device verification; JVM tests cannot measure those hardware paths.

## Updates

Version 0.1.7 and later check `/downloads/clients/android-current/stable.json` on launch. The client verifies the RSA/SHA-256 envelope with its bundled public key before trusting any fields. It checks product, platform, channel, protocol, sequence, exact server artifact path, size and SHA-256. It refuses download redirects. Android APK package name, version and signing certificate must match the update and current installation, and the version code must increase.

Version 0.1.7 starts a new APK signing identity. Users running 0.1.6 or earlier must uninstall the older app once and install the current APK from the homepage. Uninstalling clears local app data. The old builds still check `/downloads/clients/android/stable.json`. The site's Digital Asset Links list both APK certificates so meeting links can open either installation. [Homepage downloads](https://meet.babagan.cloud/#downloads) · [Release workflow](../../docs/runbooks/client-releases.md)

The small signed-feed check may run during a meeting. APK downloads use a cancellable generation: meetings, capture, personal-device sessions and backgrounding defer the transfer and install. Updates download to app-private storage. The bridge emits `update.state` events for checking, deferred, downloading, downloaded, installing and errors. On Android 12 or later, Babagan asks PackageInstaller to finish verified self-updates without confirmation when Android allows it. Android can still require install permission and confirmation. After Android replaces the process, the completion notification can reopen Babagan with a tap if notifications are enabled. The first upgrade from an older Babagan build follows that build's confirmation flow. Testing an actual update requires a separately signed higher-version APK and feed. [Android self-update requirements](https://developer.android.com/reference/android/content/pm/PackageInstaller.SessionParams#setRequireUserAction(int))

No tests in this project capture the Windows desktop or launch games. Device tests should use only the app's synthetic source or explicitly designated content inside an owned emulator.

## Current validation

### Login persistence across process restarts

The account uses the server's expiring HttpOnly cookie. On stop, the owning activity flushes WebView's pending cookie writes, including deletions. The login form can complete without a page navigation. No password or cookie value is copied into app preferences.

On a fresh, dedicated emulator, run the [session probe](app/src/androidTest/java/cloud/babagan/meeting/SessionPersistenceProbe.java) in three separate processes. It uses a synthetic marker on `session-probe.invalid`. The second launch checks that the login survived before simulating logout. The third launch checks that the deletion survived. Set `$serial` to the test emulator's ADB serial and run from the repository root after Android setup.

```powershell
$paths = ./scripts/development-paths.ps1
$dev = $paths.Android
$env:ANDROID_HOME = Join-Path $dev 'android-sdk'
$env:GRADLE_USER_HOME = Join-Path $paths.Root 'gradle-cache'
$env:BABAGAN_ANDROID_BUILD_ROOT = Join-Path $paths.Root 'android-build'
if (!$env:BABAGAN_GO -and !(Get-Command go.exe -ErrorAction SilentlyContinue)) { $env:BABAGAN_GO = $paths.Go }
$adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
$apks = Join-Path $env:BABAGAN_ANDROID_BUILD_ROOT 'app/outputs/apk'
& "$dev/gradle-8.13/bin/gradle.bat" -p apps/android -PsessionPersistenceProbe assembleDebug assembleDebugAndroidTest
if ($LASTEXITCODE) { throw 'Probe build failed' }
& $adb -s $serial install -r -g "$apks/debug/app-debug.apk"
if ($LASTEXITCODE) { throw 'Debug install failed' }
& $adb -s $serial install -r "$apks/androidTest/debug/app-debug-androidTest.apk"
if ($LASTEXITCODE) { throw 'Test install failed' }
foreach ($step in 'login','logout','verify') {
    & $adb -s $serial shell am force-stop cloud.babagan.meeting
    $report = & $adb -s $serial shell am instrument -w -e step $step cloud.babagan.meeting.test/cloud.babagan.meeting.SessionPersistenceProbe
    if ($LASTEXITCODE -or !(($report -join ' ').Contains("passed=$step"))) { throw "Failed $step $report" }
}
```

### Media

The 0.1.4 PiP and audio-route changes passed 50 JVM tests. PiP checks cover session ownership, stale/duplicate requests, release-before-enter, stop-before-mode-callback, cleanup and exact aspect-ratio bounds. Audio-route checks cover confirmed/pending selection, unplug fallback, external route changes, leave/late permission generations and protected system-call modes. Debug build and lint are also run before release. These checks do not substitute for physical-device playback/return/system-close/audio verification; no emulator was reinstalled for this change.

The dated record in `validation/2026-11-07.json` describes the earlier release checks. The 0.1.2 workspace/frame-rate change passed the Debug build, 28 JVM tests, Android lint, 40 focused web tests and web type checking. Its release package is built and signed separately after the source commit. Device media and update installation have **not** been validated: this host has no usable emulator acceleration, and bounded software-emulation attempts terminated with native access-violation crashes before Android boot. Build results do not establish successful screen sharing or sustained frame rate; those require the user's device and receiver statistics.

On an available owned emulator, install the debug APK and launch the generated-content harness:

```powershell
adb -s emulator-5580 install -r artifacts/android/Babagan-debug.apk
adb -s emulator-5580 shell am start -n cloud.babagan.meeting/.MainActivity --ez bridge-test true
adb -s emulator-5580 logcat -d -s BabaganTest:I
```

The harness emits a `BABAGAN_TEST` JSON record with decoded/displayed frames and connection state. Add `--ez projection-test true` to test actual MediaProjection, then choose only the owned emulator's designated test display/app in Android's chooser. It stops capture after 15 seconds and reports Stop handling. A stopped or unavailable emulator must never be recorded as a passing media test.

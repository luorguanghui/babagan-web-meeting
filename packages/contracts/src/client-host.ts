export const CLIENT_HOST_PROTOCOL = 1;
export const REMOTE_CONTROL_MESSAGE_LIMIT = 16_384;
export const REMOTE_MOTION_MESSAGE_LIMIT = 256;
export interface ClientHostInfo {
  platform: 'windows' | 'android';
  appVersion: string;
  protocol: 1;
  screenCapture: boolean;
  systemAudio?: boolean;
  /** A Windows client can authorize an individual native screen-capture session. */
  nativeDisplayConsent?: boolean;
  /** A Windows client uses its WebView2 picker to authorize native monitor capture. */
  nativeDisplayPicker?: boolean;
  /** Absent on older Android clients, whose native capture is limited to 30 fps. */
  maxScreenFrameRate?: 30 | 60;
  /** Send the approved screen directly to a viewer using Android libwebrtc. */
  androidScreenSender?: 1;
  /** Receive-only Android WebRTC peer for Cloudflare screen subscriptions. */
  androidSfuReceiver?: 1;
  notificationMute?: boolean;
  /** Explicit native Activity PiP support; absent on Android clients before 0.1.4. */
  pictureInPicture?: boolean;
  /** Native Android communication route selection; microphone follows the selected route. */
  audioRouting?: boolean;
  /** The Windows client can present a local consent prompt and apply remote input. */
  remoteControl?: boolean;
  /** This Windows client supports local enrollment and verified personal-device capture. */
  personalDevices?: boolean;
  deviceName?: string;
  /** Native per-session UDP adapter distributed with this client. */
  p2pTransport?: 1;
  physicalRtc?: 1;
  physicalMoq?: 1;
  physicalSfu?: 1;
  personalP2pTransport?: 1;
  /** Supports selecting a specific native birthday-probe round on a fresh ICE generation. */
  p2pProbeRound?: 1;
  /** Windows native receive, decode and presentation for screen-share RTP. */
  nativeScreenReceiver?: 1;
  /** Adaptive playout is opt-in per Cloudflare subscription. */
  nativeScreenSfuBuffer?: 1;
  nativeScreenSfuRate?: 1;
  /** Maintains a paired audio/video clock even during low-latency control. */
  nativeScreenClockedControl?: 1;
  /** Can track native frame presentation and composite a separate remote cursor. */
  nativeScreenCursor?: 1;
  /** Can move the native Windows screen receiver to a floating player. */
  nativeScreenPictureInPicture?: 1;
  /** Native Android clipboard read/write bridge support. */
  nativeClipboard?: boolean;
  /** Native Android IME inset height notifications. */
  nativeImeInsets?: boolean;
}
export type ClientAudioDeviceType = 'default' | 'speaker' | 'earpiece' | 'bluetooth' | 'wired' | 'usb';
export interface ClientAudioDevice { id: string; label: string; type: ClientAudioDeviceType; }
export interface ClientAudioRoutes {
  revision: number;
  devices: ClientAudioDevice[];
  selectedId: string;
  /** Retained native preference, which can differ while the system overrides the actual route. */
  requestedId?: string;
  actualDeviceId: string | null;
  pendingId: string | null;
  bluetoothPermission: 'not-required' | 'required' | 'granted' | 'denied';
  microphoneFollowsOutput: true;
  canSelect: boolean;
}
export interface ClientHostRequest {
  v: 1; id: string;
  method: 'client.info' | 'meeting.rtc' | 'meeting.moq' | 'meeting.sfu' | 'meeting.state' | 'microphone.state' | 'update.check' | 'capture.start' | 'capture.signal' | 'capture.stop'
    | 'capture.sender' | 'pictureInPicture.enter' | 'pictureInPicture.exit' | 'pictureInPicture.update'
    | 'audio.routes' | 'audio.select' | 'audio.bluetoothPermission' | 'p2p.command'
    | 'nativeReceiver.start' | 'nativeReceiver.command' | 'nativeReceiver.surface' | 'nativeReceiver.close'
    | 'nativeReceiver.pip.open' | 'nativeReceiver.pip.close' | 'nativeReceiver.pip.labels'
    | 'remoteControl.request' | 'remoteControl.input' | 'remoteControl.textFocus' | 'remoteControl.pulse' | 'remoteControl.stop'
    | 'remoteControl.clipboardRead' | 'remoteControl.clipboardWrite'
    | 'remoteControl.clipboardSyncFormats' | 'remoteControl.clipboardRenderData'
    | 'remoteControl.clipboardReadFormat' | 'remoteControl.clipboardReadChunk'
    | 'remoteControl.fileOffer' | 'remoteControl.fileChunk' | 'remoteControl.fileComplete' | 'remoteControl.fileCancel'
    | 'remoteControl.filePullOpen' | 'remoteControl.filePullChunk' | 'remoteControl.filePullClose'
    | 'clipboard.read' | 'clipboard.write'
    | 'personal.status' | 'personal.enroll' | 'personal.cancelEnrollment' | 'personal.capture' | 'personal.request'
    | 'personal.releaseControl' | 'personal.stop' | 'personal.forget' | 'personal.transport' | 'personal.sessionState';
  params?: Record<string, unknown>;
}
export interface ClientHostResponse {
  v: 1; id: string; ok: boolean; result?: unknown; error?: { code: string; message: string };
}
export interface ClientHostEvent { v: 1; event: string; sessionId?: string; [key: string]: unknown }

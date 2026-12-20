import type { MotionApplyDiagnostic, NativeVideoCodec, P2pHandoverRoute, PersonalDevice, PersonalSession, SecureCaptureDiagnostic } from '@meeting/contracts';
import { viewerLinkKey } from '../meeting/screen-share-quality.js';
import type { RemoteInputTimingSnapshot } from '../meeting/remote-input-timing.js';

const MAX_EVENTS = 128;
export const PERSONAL_LOG_MAX_LENGTH = 65_536;

interface PersonalRemoteLogDetails {
  generation?: string;
  direction?: 'sent' | 'received' | 'send-failed';
  route?: P2pHandoverRoute | 'auto' | 'p2p';
  encoder?: import('../meeting/native-screen-sdp.js').RtpVideoEncoder;
  codec?: NativeVideoCodec;
  phase?: string;
  reason?: string;
  detail?: string;
  code?: number;
  secureCapture?: SecureCaptureDiagnostic;
  motionApply?: MotionApplyDiagnostic;
  motionRoundTrip?: RemoteInputTimingSnapshot;
}

interface PersonalRemoteLogEntry extends PersonalRemoteLogDetails {
  at: string;
  event: string;
}

export class PersonalRemoteLog {
  private readonly startedAt = new Date().toISOString();
  private readonly listeners = new Set<() => void>();
  private entries: readonly PersonalRemoteLogEntry[] = [];

  constructor(private readonly sessionId: string, private readonly role: PersonalSession['role'],
    private readonly platform: PersonalDevice['platform']) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.entries;

  record(event: string, { generation, ...details }: PersonalRemoteLogDetails = {}): void {
    // The personal-device collector only accepts desktop sender labels.
    if (details.encoder === 'android') delete details.encoder;
    const entry = { at: new Date().toISOString(), event, ...details,
      ...(generation && generation.length <= 80 && viewerLinkKey(generation) ? { generation } : {}) };
    this.entries = [...this.entries.slice(1 - MAX_EVENTS), entry];
    for (const listener of this.listeners) listener();
  }

  toJson(): string {
    return JSON.stringify({ schema: 1, sessionId: this.sessionId, role: this.role, platform: this.platform,
      startedAt: this.startedAt, events: this.entries }, null, 2);
  }
}

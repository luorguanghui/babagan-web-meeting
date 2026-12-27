import {
  PersonalDeviceListSchema, PersonalDeviceResponseSchema, PersonalServerMessageSchema, P2P_MESSAGE_MAX_BYTES, RTP_LOSS_MAX_WINDOWS,
  type PersonalAccount, type PersonalClientMessage, type PersonalDevice, type PersonalHostStatus, type PersonalServerMessage
} from '@meeting/contracts';
import { Value } from '@sinclair/typebox/value';

import { ApiRequestError, apiNoContent, apiRequest } from '../api/client.js';
import type { ClientHost } from '../client/host-bridge.js';
import { PersonalRemoteSession, type PersonalViewerSnapshot } from './personal-remote-session.js';
import { PERSONAL_LOG_MAX_LENGTH, type PersonalRemoteLog } from './personal-remote-log.js';

export type DeviceDirectoryError = Extract<PersonalServerMessage, { type: 'error' }>['code'] | 'revoked' | 'auth';
export interface PersonalDeviceSnapshot {
  devices: PersonalDevice[];
  current?: PersonalDevice;
  nativeStatus?: PersonalHostStatus;
  nativeSupported: boolean;
  online: boolean;
  connecting: boolean;
  enrolling: boolean;
  error?: DeviceDirectoryError;
  sessionEnded?: 'offline' | 'stopped' | 'unavailable';
  lastRemoteLog?: string;
  active?: { peer: PersonalDevice; role: 'host' | 'viewer'; viewer?: PersonalViewerSnapshot;
    log: PersonalRemoteLog; reconnecting?: boolean; locked?: boolean };
}

export class PersonalDeviceDirectory {
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private snapshot: PersonalDeviceSnapshot;
  private readonly remoteLogKey: string;
  private registration?: { device: PersonalDevice; key: string };
  private socket?: WebSocket;
  private session?: PersonalRemoteSession;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private statusTimer?: ReturnType<typeof setInterval>;
  private diagnosticsTimer?: ReturnType<typeof setInterval>;
  private diagnosticsEnabled = false;
  private rtpLossEnabled = false;
  private ipv6StatusEnabled = false;
  private nativeStartupErrorsEnabled = false;
  private readonly sentRtpLossWindows = new Set<string>();
  private lastDiagnostics?: string;
  private reconnectDeadline?: ReturnType<typeof setTimeout>;
  private retryDelay = 500;
  private requests = 0;
  private registering = false;
  private watchingStatus = false;
  private suspended = false;

  constructor(private readonly account: PersonalAccount, private readonly platform: PersonalDevice['platform'],
    private readonly options: { label?: string; nativeHost?: ClientHost; transportHost?: ClientHost; expired(): void }) {
    this.snapshot = { devices: [], nativeSupported: !!options.nativeHost, online: false, connecting: false, enrolling: false };
    this.remoteLogKey = 'babagan.personal-remote-log.' + account.id;
    try {
      const stored = localStorage.getItem(this.remoteLogKey);
      if (stored && stored.length <= PERSONAL_LOG_MAX_LENGTH) this.snapshot.lastRemoteLog = stored;
    } catch { /* Diagnostics remain available in memory when storage is disabled. */ }
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };

  start(): void {
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('pageshow', this.resume);
    window.addEventListener('online', this.retryOnline);
    this.resume();
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    window.removeEventListener('pagehide', this.suspend);
    window.removeEventListener('pageshow', this.resume);
    window.removeEventListener('online', this.retryOnline);
    this.suspend();
    clearInterval(this.statusTimer);
    this.listeners.clear();
  }

  connect(targetId: string, relayOnly: boolean): void {
    const { current, online, connecting, devices } = this.snapshot;
    if (!online || connecting || this.session || !current || current.id === targetId) return;
    if (!devices.some(device => device.id === targetId && device.online && device.acceptsControl)) {
      this.set({ error: 'offline' });
      return;
    }
    if (!this.send({ type: 'connect', targetId, relayOnly })) { this.set({ error: 'offline' }); return; }
    this.set({ connecting: true, error: undefined, sessionEnded: undefined });
    this.connectTimer = setTimeout(() => this.set({ connecting: false, error: 'offline' }), 12_000);
  }

  stop(): void { this.endSession('stopped', 'user-stopped', true, true); }

  async enroll(): Promise<void> {
    const { nativeHost } = this.options, current = this.registration;
    if (!nativeHost || !current || this.snapshot.enrolling || this.lifetime.signal.aborted) return;
    this.set({ enrolling: true, error: undefined });
    try {
      localStorage.setItem(this.promptKey(current.device.id), 'attempted');
      const status = await nativeHost.request<PersonalHostStatus>('personal.enroll', {
        accountId: this.account.id, deviceId: current.device.id, username: this.account.username
      }, { signal: this.lifetime.signal, timeoutMs: 180_000 });
      if (this.registration === current) this.applyNativeStatus(status);
    } catch {
      if (this.registration === current) this.set({ error: 'unavailable' });
    } finally { this.set({ enrolling: false }); }
  }

  async remove(id: string): Promise<void> {
    await apiNoContent(`/personal/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE', signal: this.lifetime.signal, headers: this.accountHeader
    });
    this.removeLocalRegistration(id);
    void this.refresh();
  }

  retry(): void {
    if (this.lifetime.signal.aborted || this.suspended) return;
    clearTimeout(this.retryTimer);
    if (this.registration) this.openSocket();
    else if (this.snapshot.error !== 'revoked') void this.register();
  }

  registerAgain(): void {
    if (this.snapshot.error !== 'revoked' || this.registering || this.lifetime.signal.aborted) return;
    try { localStorage.removeItem(this.storageKey); }
    catch { this.set({ error: 'unavailable' }); return; }
    void this.register();
  }

  private get storageKey(): string { return `babagan.personal.device.${this.account.id}.${this.platform}`; }
  private get accountHeader(): HeadersInit { return { 'X-Babagan-Account': this.account.id }; }
  private promptKey(deviceId: string): string { return `babagan.personal.prompt.${deviceId}`; }

  private set(patch: Partial<PersonalDeviceSnapshot>): void {
    if (this.lifetime.signal.aborted) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private async register(): Promise<void> {
    if (this.registering || this.lifetime.signal.aborted || this.suspended) return;
    this.registering = true;
    this.set({ error: undefined });
    try {
      let key = localStorage.getItem(this.storageKey);
      if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        key = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
        localStorage.setItem(this.storageKey, key);
      }
      const defaultLabel = { windows: 'Windows', android: 'Android', browser: 'Web' }[this.platform];
      const label = this.options.label?.trim().slice(0, 80) || defaultLabel;
      const { device } = await apiRequest<{ device: PersonalDevice }>('/personal/devices/current', PersonalDeviceResponseSchema, {
        method: 'PUT', body: JSON.stringify({ key, label, platform: this.platform }), signal: this.lifetime.signal, headers: this.accountHeader
      });
      if (this.lifetime.signal.aborted) return;
      this.registration = { device, key };
      this.set({ current: device });
      await this.readNativeStatus();
      this.openSocket();
      void this.refresh();
      if (this.options.nativeHost && !this.suspended && this.snapshot.nativeStatus && !this.snapshot.nativeStatus.enrolled
        && !localStorage.getItem(this.promptKey(device.id))) void this.enroll();
      if (this.options.nativeHost && !this.statusTimer) {
        this.statusTimer = setInterval(() => { void this.readNativeStatus(); }, 8_000);
      }
    } catch (error) {
      const status = error instanceof ApiRequestError ? error.status : 0;
      if (status === 401 && !this.lifetime.signal.aborted) this.options.expired();
      this.set({ error: status === 410 ? 'revoked' : status === 401 ? 'auth' : 'unavailable' });
    } finally { this.registering = false; }
  }

  private async refresh(): Promise<void> {
    const sequence = ++this.requests;
    try {
      const { devices } = await apiRequest<{ devices: PersonalDevice[] }>('/personal/devices', PersonalDeviceListSchema, {
        signal: this.lifetime.signal, cache: 'no-store', headers: this.accountHeader
      });
      if (sequence === this.requests) this.set({ devices });
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401 && !this.lifetime.signal.aborted) this.options.expired();
    }
  }

  private async readNativeStatus(): Promise<void> {
    const { nativeHost } = this.options, current = this.registration;
    if (!nativeHost || !current || this.watchingStatus || this.snapshot.enrolling || this.suspended || this.lifetime.signal.aborted) return;
    this.watchingStatus = true;
    try {
      const status = await nativeHost.request<PersonalHostStatus>('personal.status', {
        accountId: this.account.id, deviceId: current.device.id
      }, { signal: this.lifetime.signal, timeoutMs: 4_000 });
      if (this.registration === current && !this.snapshot.enrolling) this.applyNativeStatus(status);
    } catch {
      const old = this.snapshot.nativeStatus;
      if (this.registration === current && old && !this.snapshot.enrolling) this.applyNativeStatus({ ...old, ready: false });
    } finally { this.watchingStatus = false; }
  }

  private applyNativeStatus(status: PersonalHostStatus): void {
    if (!status || typeof status.enrolled !== 'boolean' || typeof status.ready !== 'boolean' || typeof status.privileged !== 'boolean') return;
    const changed = this.snapshot.nativeStatus?.ready !== status.ready;
    this.set({ nativeStatus: status });
    if (changed && this.snapshot.online) this.send({ type: 'availability', acceptsControl: status.ready });
  }

  private openSocket(): void {
    const registration = this.registration;
    if (!registration || this.socket || this.suspended || this.lifetime.signal.aborted) return;
    clearTimeout(this.retryTimer);
    const url = new URL('/api/v1/personal/signal', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('handover', '1');
    url.searchParams.set('quality-handover', '1');
    url.searchParams.set('resume', '1');
    url.searchParams.set('diagnostics', '1');
    url.searchParams.set('rtp-loss', '1');
    url.searchParams.set('ipv6-status', '1');
    url.searchParams.set('native-startup-errors', '1');
    if (this.options.transportHost) url.searchParams.set('punch', '1');
    const resuming = this.session?.resumable ? this.session.id : undefined;
    const socket = this.socket = new WebSocket(url);
    socket.onopen = () => {
      if (this.socket === socket) this.send({ type: 'hello', deviceId: registration.device.id, key: registration.key,
        acceptsControl: this.snapshot.nativeStatus?.ready === true,
        ...(resuming && { resumeSessionId: resuming }) });
    };
    socket.onmessage = event => {
      if (this.socket !== socket || typeof event.data !== 'string' || event.data.length > P2P_MESSAGE_MAX_BYTES) return;
      try {
        const value: unknown = JSON.parse(event.data);
        if (Value.Check(PersonalServerMessageSchema, value)) this.receive(value, resuming);
      } catch { /* A malformed frame has no authority to change a session. */ }
    };
    socket.onclose = event => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.diagnosticsEnabled = false;
      this.rtpLossEnabled = false;
      this.ipv6StatusEnabled = false;
      this.nativeStartupErrorsEnabled = false;
      this.lastDiagnostics = undefined;
      const transient = ![4003, 4004, 4009, 1008].includes(event.code);
      this.session?.log.record('signaling-closed', { code: event.code });
      if (transient && this.session?.resumable) this.waitForSessionNetwork();
      else this.endSession('offline', 'signaling-closed');
      clearTimeout(this.connectTimer);
      this.set({ online: false, connecting: false, error: this.session ? undefined : 'offline' });
      if (event.code === 4004) { this.removeLocalRegistration(registration.device.id); return; }
      if (event.code === 4003) { this.options.expired(); return; }
      if (event.code === 4009 || event.code === 1008 || this.suspended || this.lifetime.signal.aborted) return;
      this.retryTimer = setTimeout(() => this.openSocket(), this.retryDelay);
      this.retryDelay = Math.min(15_000, this.retryDelay * 2);
    };
  }

  private receive(frame: PersonalServerMessage, resuming?: string): void {
    switch (frame.type) {
      case 'ready':
        this.diagnosticsEnabled = frame.diagnostics === true;
        this.rtpLossEnabled = frame.rtpLoss === true;
        this.ipv6StatusEnabled = frame.ipv6Status === true;
        this.nativeStartupErrorsEnabled = frame.nativeStartupErrors === true;
        if (resuming && this.session?.id === resuming && frame.resumedSessionId !== resuming) {
          this.endSession('offline', 'signaling-resume-refused');
        }
        this.retryDelay = 500;
        this.set({ online: true, error: undefined });
        if (this.options.nativeHost) this.send({ type: 'availability', acceptsControl: this.snapshot.nativeStatus?.ready === true });
        void this.refresh();
        return;
      case 'session-network':
        if (this.session?.id !== frame.sessionId) return;
        if (frame.state === 'reconnecting') this.waitForSessionNetwork();
        else {
          clearTimeout(this.reconnectDeadline);
          this.reconnectDeadline = undefined;
          this.session.resumeNetwork();
        }
        return;
      case 'devices-changed': void this.refresh(); return;
      case 'session': {
        clearTimeout(this.connectTimer);
        const device = this.registration?.device;
        if (!device || this.session || (frame.role === 'viewer' && !this.snapshot.connecting)) {
          this.send({ type: 'end', sessionId: frame.sessionId, reason: 'unavailable' });
          return;
        }
        const session = this.session = new PersonalRemoteSession(frame, {
          device, account: this.account, host: this.options.nativeHost, transportHost: this.options.transportHost,
          send: data => this.send(data),
          changed: () => this.publishSession(),
          ended: reason => this.endSession(reason, 'local-session', true)
        });
        this.set({ connecting: false, error: undefined, sessionEnded: undefined });
        this.setNativeSessionActive(true);
        this.publishSession();
        session.start();
        this.lastDiagnostics = undefined;
        this.sentRtpLossWindows.clear();
        this.diagnosticsTimer = setInterval(() => this.uploadDiagnostics(session, false), 10_000);
        return;
      }
      case 'ended':
        if (this.session?.id === frame.sessionId) this.endSession(frame.reason, 'peer-or-server-ended');
        return;
      case 'error':
        clearTimeout(this.connectTimer);
        this.set({ connecting: false, error: frame.code });
        return;
      default:
        void this.session?.receive(frame);
    }
  }

  private publishSession(): void {
    const session = this.session;
    this.set({ active: session && { role: session.role, peer: session.peer, viewer: session.getPlayback(),
      log: session.log, reconnecting: session.pausedNetwork, locked: session.lockedDesktop } });
  }

  private waitForSessionNetwork(): void {
    this.session?.pauseNetwork();
    this.reconnectDeadline ??= setTimeout(() => this.endSession('offline', 'signaling-recovery-timeout'), 25_000);
  }

  private setNativeSessionActive(active: boolean): void {
    const host = this.options.transportHost ?? this.options.nativeHost;
    void host?.request('personal.sessionState', { active }).catch(() => undefined);
  }

  private endSession(reason: 'offline' | 'stopped' | 'unavailable', detail: string, notify = false, quiet = false): void {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    clearInterval(this.diagnosticsTimer);
    this.diagnosticsTimer = undefined;
    clearTimeout(this.reconnectDeadline);
    this.reconnectDeadline = undefined;
    if (notify && reason !== 'offline') this.send({ type: 'end', sessionId: session.id, reason });
    session.log.record('session-ended', { reason, detail });
    this.uploadDiagnostics(session, true);
    // Closing the peer can synchronously emit another control-state change.
    // Keep the local summary aligned with the final diagnostics batch.
    const lastRemoteLog = session.log.toJson();
    session.close();
    try { localStorage.setItem(this.remoteLogKey, lastRemoteLog); }
    catch { /* Keep the completed log on the device page even if storage is full. */ }
    this.setNativeSessionActive(false);
    this.set({ active: undefined, connecting: false, sessionEnded: quiet ? undefined : reason, lastRemoteLog });
  }

  private uploadDiagnostics(session: PersonalRemoteSession, final: boolean): void {
    if (!this.diagnosticsEnabled) return;
    const batch = session.diagnostics(final, this.ipv6StatusEnabled, this.nativeStartupErrorsEnabled);
    const signature = JSON.stringify(batch);
    const windows = this.rtpLossEnabled && session.role === 'host'
      ? session.getRtpLossWindows().map(window => ({ window, key: `${window.streamId}/${window.startedAt}` }))
        .filter(({ key }) => !this.sentRtpLossWindows.has(key)).slice(-RTP_LOSS_MAX_WINDOWS)
      : [];
    if (windows.length) batch.rtpLossWindows = windows.map(({ window }) => window);
    if ((windows.length || signature !== this.lastDiagnostics) && this.send(batch)) {
      this.lastDiagnostics = signature;
      for (const { key } of windows) this.sentRtpLossWindows.add(key);
      for (const key of this.sentRtpLossWindows) {
        if (this.sentRtpLossWindows.size <= 4 * RTP_LOSS_MAX_WINDOWS) break;
        this.sentRtpLossWindows.delete(key);
      }
    }
  }

  private send(data: PersonalClientMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > P2P_MESSAGE_MAX_BYTES * 2) return false;
    try { this.socket.send(JSON.stringify(data)); return true; }
    catch { return false; }
  }

  private removeLocalRegistration(id: string): void {
    if (this.registration?.device.id !== id) return;
    this.registration = undefined;
    this.endSession('stopped', 'device-revoked');
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    clearTimeout(this.retryTimer);
    this.set({ online: false, connecting: false, current: undefined, nativeStatus: undefined,
      devices: this.snapshot.devices.filter(device => device.id !== id), error: 'revoked' });
    void this.options.nativeHost?.request('personal.forget', { accountId: this.account.id, deviceId: id },
      { timeoutMs: 3_000 }).catch(() => undefined);
  }

  private suspend = (): void => {
    this.suspended = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    if (this.snapshot.enrolling && this.registration) {
      void this.options.nativeHost?.request('personal.cancelEnrollment', {
        accountId: this.account.id, deviceId: this.registration.device.id
      }, { timeoutMs: 3_000 }).catch(() => undefined);
    }
    this.endSession('stopped', 'page-suspended', true, true);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.set({ online: false, connecting: false });
  };

  private resume = (): void => {
    this.suspended = false;
    this.retry();
  };

  private retryOnline = (): void => {
    if (!this.snapshot.online) this.retry();
  };
}

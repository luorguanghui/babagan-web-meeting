import type { ClientHostInfo } from '@meeting/contracts';
import { useSyncExternalStore } from 'react';

import { NativeClientBridge, detectClientTransport, validClientInfo, type ClientHost, type ClientHostWindow } from './host-bridge.js';

export type UpdateState = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'deferred' | 'installing' | 'ready' | 'error';
export interface ClientUpdateBytes { phase: 'downloading' | 'verifying' | 'installing'; downloadedBytes: number; totalBytes: number; }
export interface ClientSnapshot {
  host?: ClientHost; info?: ClientHostInfo; joined: boolean; update: UpdateState;
  updateProgress?: ClientUpdateBytes; updateIssue?: 'physical-network';
}
let snapshot: ClientSnapshot = { joined: false, update: 'idle' };
const listeners = new Set<() => void>();
let meetingLeases = 0;
let desiredMicrophoneEnabled = false;
let sentMicrophoneEnabled: boolean | undefined;
let updateRevision = -1;
let updateEvents = 0;
const updateStates = new Set<UpdateState>(['idle', 'checking', 'current', 'available', 'downloading', 'deferred', 'installing', 'ready', 'error']);
// Windows 0.1.43 and 0.1.44 send these messages in place of an error code.
const physicalNetworkMessages = new Set<unknown>([
  'Windows 未为更新服务器提供可用的物理网络路由。',
  'Windows 要求更新连接使用代理。物理网络更新暂不可用。'
]);
function normalizeUpdate(value: unknown): UpdateState | undefined { return value === 'downloaded' ? 'ready' : typeof value === 'string' && updateStates.has(value as UpdateState) ? value as UpdateState : undefined; }
function change(value: Partial<ClientSnapshot>): void { snapshot = { ...snapshot, ...value }; for (const listener of listeners) listener(); }
function applyUpdate(value: unknown, requestedAt?: number): void {
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : { state: value };
  const update = normalizeUpdate(data.state ?? data.status);
  if (!update) return;
  if (data.updateRevision !== undefined) {
    if (!Number.isSafeInteger(data.updateRevision) || (data.updateRevision as number) < 0 || (data.updateRevision as number) < updateRevision) return;
    updateRevision = data.updateRevision as number;
  } else if (updateRevision >= 0 || (requestedAt !== undefined && requestedAt !== updateEvents)) return;
  let updateProgress: ClientUpdateBytes | undefined;
  const { phase, downloadedBytes, totalBytes } = data;
  if ((update === 'downloading' && (phase === 'downloading' || phase === 'verifying') || update === 'installing' && phase === 'installing')
    && typeof downloadedBytes === 'number' && Number.isSafeInteger(downloadedBytes) && downloadedBytes >= 0
    && typeof totalBytes === 'number' && Number.isSafeInteger(totalBytes) && totalBytes > 0 && downloadedBytes <= totalBytes) {
    updateProgress = { phase, downloadedBytes, totalBytes };
  }
  const physicalNetwork = update === 'error' && snapshot.host?.platform === 'windows' && physicalNetworkMessages.has(data.message);
  change({ update, updateProgress, updateIssue: physicalNetwork ? 'physical-network' : undefined });
}
export function getClientSnapshot(): ClientSnapshot { return snapshot; }
export function getClientHost(): ClientHost | undefined { return snapshot.host; }
export function useClientHost(): ClientSnapshot { return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getClientSnapshot, getClientSnapshot); }

export function initializeClientHost(target: ClientHostWindow = window): ClientHost | undefined {
  if (snapshot.host) return snapshot.host;
  const transport = detectClientTransport(target);
  if (!transport) return;
  const host = new NativeClientBridge(transport);
  change({ host });
  host.subscribe(event => { if (event.event === 'update.state') { updateEvents++; applyUpdate(event); } });
  const infoRequestedAt = updateEvents;
  void host.request('client.info').then(info => {
    if (!validClientInfo(info, host.platform)) return;
    change({ info });
    applyUpdate((info as ClientHostInfo & { updateState?: unknown }).updateState, infoRequestedAt);
  }).catch(() => undefined);
  target.addEventListener('pagehide', () => {
    if (snapshot.joined) { sendMicrophoneState(false); change({ joined: false }); void host.request('meeting.state', { joined: false }).catch(() => undefined); }
  });
  target.addEventListener('pageshow', () => {
    if (meetingLeases && !snapshot.joined) { change({ joined: true }); void host.request('meeting.state', { joined: true }).catch(() => undefined); sendMicrophoneState(desiredMicrophoneEnabled); }
  });
  return host;
}

/** StrictMode re-mounts cancel the deferred release; the host never sees a false idle window. */
export function acquireClientMeeting(): () => void {
  const host = getClientHost();
  if (!host) return () => undefined;
  meetingLeases++;
  if (!snapshot.joined) { change({ joined: true }); void host.request('meeting.state', { joined: true }).catch(() => undefined); }
  let released = false;
  return () => {
    if (released) return;
    released = true; meetingLeases = Math.max(0, meetingLeases - 1);
    queueMicrotask(() => {
      if (meetingLeases || !snapshot.joined) return;
      desiredMicrophoneEnabled = false; sendMicrophoneState(false);
      change({ joined: false }); void host.request('meeting.state', { joined: false }).catch(() => undefined);
    });
  };
}

function sendMicrophoneState(enabled: boolean): void {
  const host = getClientHost();
  if (host?.platform !== 'android' || sentMicrophoneEnabled === enabled) return;
  sentMicrophoneEnabled = enabled;
  void host.request('microphone.state', { enabled, ...(enabled && snapshot.info?.notificationMute ? { notificationMute: true } : {}) })
    .catch(() => { if (sentMicrophoneEnabled === enabled) sentMicrophoneEnabled = undefined; });
}
/** Reflects the microphone that the room controller actually enabled, never a permission request. */
export function setClientMicrophoneEnabled(enabled: boolean): void {
  desiredMicrophoneEnabled = enabled;
  sendMicrophoneState(enabled && snapshot.joined);
}

export async function checkClientUpdate(): Promise<void> {
  const host = getClientHost(); if (!host) return;
  if (snapshot.joined) return;
  const requestedAt = updateEvents;
  if (!['downloading', 'installing'].includes(snapshot.update)) change({ update: 'checking', updateProgress: undefined, updateIssue: undefined });
  try {
    const result = await host.request('update.check', undefined, { timeoutMs: 60_000 });
    applyUpdate(result, requestedAt);
  }
  catch { if (snapshot.update === 'checking') change({ update: 'error' }); }
}

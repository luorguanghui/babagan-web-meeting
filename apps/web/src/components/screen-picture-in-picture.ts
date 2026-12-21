import { getClientSnapshot } from '../client/client-host.js';
import { openAndroidPictureInPicture } from '../client/android-picture-in-picture.js';
import { ClientHostError, type ClientHost } from '../client/host-bridge.js';
import type { NativeScreenPeer } from '../meeting/native-screen-peer.js';

/** One media host moves between documents. No extra player, capture, or audio subscription. */
export interface PictureInPictureLabels {
  sharing: string;
  name: string;
  close: string;
  returnToMeeting: string;
  audio: string;
}

export interface ScreenPictureInPictureSession {
  kind: 'document' | 'video' | 'android' | 'windows-receiver';
  close(options?: { returnToMeeting?: boolean }): Promise<void> | void;
  updateLabels(labels: PictureInPictureLabels): void;
}

export class ScreenPictureInPictureError extends Error {
  constructor(readonly reason: 'unsupported' | 'denied' | 'failed' | 'client-update') { super(reason); }
}

interface DocumentPipApi {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

function pipError(error: unknown): ScreenPictureInPictureError {
  // DOMExceptions may come from a different window/realm.
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : '';
  return new ScreenPictureInPictureError(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotSupportedError' ? 'unsupported' : 'failed');
}

const pipStyles = `
  :root {
    color-scheme: dark;
    font-family: 'Segoe UI Variable Text', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif;
    background: #19191b;
    color: #faf9f8;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
  body { display: flex; flex-direction: column; }
  header, footer { display: flex; align-items: center; gap: 10px; flex-shrink: 0; padding: 8px 12px; user-select: none; }
  header { min-height: 50px; font-size: 13px; }
  header strong, footer span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  header strong { flex: 1; font-weight: 600; }
  .pip-avatar {
    display: grid; place-items: center; width: 28px; height: 28px; flex-shrink: 0;
    border-radius: 50%; background: #47332b; color: #ffbf96; font-weight: 650;
  }
  button {
    font: inherit; font-weight: 600; color: inherit; background: #343438;
    border: 1px solid #ffffff21; border-radius: 9px; min-height: 34px;
    padding: 6px 12px; cursor: pointer; white-space: nowrap;
    transition: background-color 140ms ease, transform 140ms ease;
  }
  button:hover { background: #49494e; }
  button:active { transform: scale(.96); }
  button:focus-visible { outline: 2px solid #ffb281; outline-offset: 2px; }
  .pip-close { border: 0; background: transparent; font: 22px/1 system-ui; width: 34px; padding: 0; }
  .pip-close:hover { background: #af3534; }
  .screen-stage-media {
    flex: 1; min-height: 0; width: 100%; display: flex; align-items: center;
    justify-content: center; overflow: hidden; background: #080809;
  }
  .screen-stage-media video { width: 100%; height: 100%; display: block; object-fit: contain; }
  footer { justify-content: space-between; min-height: 56px; font-size: 12px; color: #ccc9c7; }
  footer button { margin-left: auto; color: #fff; flex: none; }
  @media (max-width: 320px), (max-height: 288px) {
    header, footer { min-height: 0; padding: 4px 8px; gap: 6px; }
    footer span { display: none; }
    footer button { min-height: 30px; }
  }
  @media (max-height: 224px) {
    .pip-avatar, header strong { display: none; }
    header { position: absolute; right: 0; bottom: 0; }
    footer { padding-right: 56px; }
    footer button { margin-left: 0; min-height: 34px; }
  }
  @media (prefers-reduced-motion: reduce) { button { transition: none; } button:active { transform: none; } }
`;

export async function openScreenPictureInPicture(options: {
  mediaHost: HTMLElement;
  home: HTMLElement;
  video: HTMLVideoElement;
  nativeReceiver?: NativeScreenPeer;
  labels: PictureInPictureLabels;
  onClose: () => void;
  signal?: AbortSignal;
}): Promise<ScreenPictureInPictureSession> {
  const { mediaHost, home, video, labels, onClose } = options;
  const ownerDocument = home.ownerDocument;
  const ownerWindow = ownerDocument.defaultView ?? window;
  const client = getClientSnapshot();
  if (options.nativeReceiver && client.host?.platform !== 'android') {
    if (client.host?.platform !== 'windows' || client.info?.nativeScreenPictureInPicture !== 1) {
      throw new ScreenPictureInPictureError('unsupported');
    }
    return openWindowsReceiverPictureInPicture(client.host, options.nativeReceiver, labels, onClose, options.signal);
  }
  if (client.host?.platform === 'windows') {
    // WebView2 routes the Document PiP window through the host's popup policy.
    return openNativePictureInPicture(video, ownerDocument, onClose);
  }
  if (client.host?.platform === 'android') {
    if (client.info?.pictureInPicture === undefined) throw new ScreenPictureInPictureError('client-update');
    if (!client.info.pictureInPicture) throw new ScreenPictureInPictureError('unsupported');
    try { return await openAndroidPictureInPicture(client.host, options); }
    catch (error) {
      if (error instanceof ClientHostError) throw new ScreenPictureInPictureError(error.code === 'denied' ? 'denied' : error.code === 'unsupported' ? 'unsupported' : 'failed');
      throw pipError(error);
    }
  }
  const api = (ownerWindow as Window & { documentPictureInPicture?: DocumentPipApi }).documentPictureInPicture;
  if (api?.requestWindow) {
    let pipWindow: Window;
    try {
      pipWindow = await api.requestWindow({ width: 640, height: Math.round(640 / ((video.videoWidth && video.videoHeight) ? video.videoWidth / video.videoHeight : 16 / 9)) + 106 });
    } catch (error) {
      // A denial is not an invitation to bypass browser policy with another API.
      if (pipError(error).reason !== 'unsupported') throw pipError(error);
      return openNativePictureInPicture(video, ownerDocument, onClose);
    }
    const doc = pipWindow.document;
    const style = doc.createElement('style');
    style.textContent = pipStyles;
    doc.head.append(style);
    const header = doc.createElement('header');
    const avatar = doc.createElement('span');
    avatar.className = 'pip-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    const title = doc.createElement('strong');
    const closeButton = doc.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'pip-close';
    closeButton.textContent = '×';
    header.append(avatar, title, closeButton);
    const footer = doc.createElement('footer');
    const audio = doc.createElement('span');
    const returnButton = doc.createElement('button');
    returnButton.type = 'button';
    footer.append(audio, returnButton);
    doc.body.append(header, mediaHost, footer);
    let closed = false;
    const restore = () => {
      if (closed) return;
      closed = true;
      pipWindow.removeEventListener('pagehide', restore);
      home.append(mediaHost);
      header.remove();
      footer.remove();
      style.remove();
      onClose();
    };
    const close = () => {
      if (closed) return;
      restore();
      pipWindow.close();
    };
    closeButton.addEventListener('click', close);
    returnButton.addEventListener('click', () => { ownerWindow.focus(); close(); });
    pipWindow.addEventListener('pagehide', restore);
    const session: ScreenPictureInPictureSession = {
      kind: 'document', close,
      updateLabels(next) {
        doc.title = next.sharing;
        doc.documentElement.lang = ownerDocument.documentElement.lang;
        avatar.textContent = [...next.name][0] ?? '';
        title.textContent = next.sharing;
        closeButton.setAttribute('aria-label', next.close);
        closeButton.title = next.close;
        returnButton.textContent = next.returnToMeeting;
        audio.textContent = next.audio;
      }
    };
    session.updateLabels(labels);
    return session;
  }
  return openNativePictureInPicture(video, ownerDocument, onClose);
}

async function openWindowsReceiverPictureInPicture(host: ClientHost, receiver: NativeScreenPeer,
  labels: PictureInPictureLabels, onClose: () => void, signal?: AbortSignal): Promise<ScreenPictureInPictureSession> {
  const pipId = crypto.randomUUID();
  const windowLabels = (next: PictureInPictureLabels) => ({
    title: next.sharing.slice(0, 160), returnLabel: next.returnToMeeting.slice(0, 80)
  });
  let current = windowLabels(labels);
  let closed = false;
  const unsubscribe = host.subscribe(event => {
    if (event.event !== 'nativeReceiver.pip.state' || event.sessionId !== pipId || event.active !== false || closed) return;
    finish();
    onClose();
  });
  const finish = () => { closed = true; unsubscribe(); };
  const close = (returnToMeeting: boolean) =>
    host.request('nativeReceiver.pip.close', { pipId, returnToMeeting });

  try {
    await host.request('nativeReceiver.pip.open', {
      pipId, peerId: receiver.id, width: receiver.size?.width ?? 1920, height: receiver.size?.height ?? 1080, ...current
    }, { signal });
  } catch (error) {
    finish();
    // Aborting the local request does not cancel a window already opened by the host.
    void close(false).catch(() => undefined);
    throw pipError(error);
  }
  return {
    kind: 'windows-receiver',
    async close(options) {
      if (closed) return;
      await close(options?.returnToMeeting !== false);
      finish();
    },
    updateLabels(next) {
      const value = windowLabels(next);
      if (closed || (value.title === current.title && value.returnLabel === current.returnLabel)) return;
      current = value;
      void host.request('nativeReceiver.pip.labels', { pipId, ...value }).catch(() => undefined);
    }
  };
}

async function openNativePictureInPicture(video: HTMLVideoElement, doc: Document, onClose: () => void): Promise<ScreenPictureInPictureSession> {
  if (doc.pictureInPictureEnabled === false || typeof video.requestPictureInPicture !== 'function') throw new ScreenPictureInPictureError('unsupported');
  let closed = false;
  const didClose = () => {
    if (closed) return;
    closed = true;
    video.removeEventListener('leavepictureinpicture', didClose);
    onClose();
  };
  video.addEventListener('leavepictureinpicture', didClose);
  try { await video.requestPictureInPicture(); }
  catch (error) { video.removeEventListener('leavepictureinpicture', didClose); throw pipError(error); }
  return {
    kind: 'video',
    async close() {
      if (closed) return;
      if (doc.pictureInPictureElement === video) await doc.exitPictureInPicture();
      didClose();
    },
    updateLabels() { /* Native video PiP has browser-owned chrome. */ }
  };
}

/** Structural LiveKit ElementInfo adapter: only visibility/dimensions, never another media attachment. */
interface PipElementInfo {
  element: object;
  width(): number;
  height(): number;
  visible: boolean;
  pictureInPicture: boolean;
  visibilityChangedAt: number | undefined;
  handleResize?: () => void;
  handleVisibilityChanged?: () => void;
  observe(): void;
  stopObserving(): void;
}
interface AdaptiveTrack {
  isAdaptiveStream?: boolean;
  observeElementInfo?(info: PipElementInfo): void;
  stopObservingElementInfo?(info: PipElementInfo): void;
}

export function keepTrackVisibleInPictureInPicture(track: object, video: HTMLVideoElement): () => void {
  const adaptive = track as AdaptiveTrack;
  if (!adaptive.isAdaptiveStream || !adaptive.observeElementInfo || !adaptive.stopObservingElementInfo) return () => undefined;
  let observer: ResizeObserver | undefined;
  const info: PipElementInfo = {
    // This is a visibility lease, not an attached element. Distinct identity means
    // detaching the media element during handover cannot remove the PiP lease.
    element: {},
    width: () => Math.max(video.clientWidth || video.videoWidth, 1),
    height: () => Math.max(video.clientHeight || video.videoHeight, 1),
    visible: true,
    pictureInPicture: true,
    visibilityChangedAt: Date.now(),
    observe() {
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => info.handleResize?.());
        observer.observe(video);
      }
    },
    stopObserving() { observer?.disconnect(); }
  };
  adaptive.observeElementInfo(info);
  return () => {
    info.visible = false;
    info.pictureInPicture = false;
    adaptive.stopObservingElementInfo?.(info);
  };
}

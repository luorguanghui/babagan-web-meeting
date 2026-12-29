import { type CSSProperties, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpLeft, Expand, MonitorUp, PictureInPicture2 } from 'lucide-react';
import { FullscreenViewerControls } from './fullscreen-viewer-controls.js';
import { useI18n } from '../i18n/i18n.js';
import type { LiveKitTrackAdapter } from '../meeting/room-controller.js';
import { keepTrackVisibleInPictureInPicture, openScreenPictureInPicture, ScreenPictureInPictureError, type ScreenPictureInPictureSession } from './screen-picture-in-picture.js';
import './screen-stage.css';
import { ScreenAudio } from './screen-audio.js';
import { getClientHost, getClientSnapshot } from '../client/client-host.js';
import { RemoteControlBar, useRemoteControlInput, type RemoteKeyboardControl, type RemoteTouchMode } from './remote-control.js';
import { MobileImeTriggerController, normalizedToRemotePosition, type MobileControlMode } from './mobile-ime-controller.js';
import { fittedView } from './remote-viewport.js';
import { useRemoteImeViewport } from './remote-ime-viewport.js';
import { nativeScreenFor } from '../meeting/native-screen-peer.js';
import { androidPreviewFor } from '../client/android-screen-preview.js';
import { useNativeScreenSurface } from './native-screen-surface.js';
import { useAppBack } from './use-app-back.js';
import { REMOTE_MAX_COORDINATE, type RemotePosition } from '../meeting/remote-control-protocol.js';
import type { RemoteControlViewer, RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';

type StageTrack = Pick<LiveKitTrackAdapter, 'attach' | 'detach'>;

function closeFullscreenPopover(stage: HTMLElement | null): void {
  if (!stage?.hasAttribute('popover')) return;
  try { stage.hidePopover(); } catch { /* The stage may have already left the document. */ }
  stage.removeAttribute('popover');
}

type StageSource =
  | { kind: 'stream'; stream: MediaStream }
  | { kind: 'track'; track: StageTrack; audioTrack?: StageTrack }
  | null;

const LIVEKIT_HANDOVER_TIMEOUT_MS = 10_000;

function sameSource(a: StageSource, b: StageSource): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.kind === 'stream' && b.kind === 'stream') return a.stream === b.stream;
  return a.kind === 'track' && b.kind === 'track' && a.track === b.track;
}

function applySource(element: HTMLMediaElement, source: StageSource, withAudio = true): void {
  if (source === null) {
    element.srcObject = null;
    return;
  }
  if (source.kind === 'stream') {
    element.srcObject = nativeScreenFor(source.stream) || androidPreviewFor(source.stream) ? null : source.stream;
    if (!withAudio) element.muted = true;
    return;
  }
  // LiveKit reuses srcObject and toggles muted while attaching a track. Never
  // let it retain an old P2P audio track or unmute the independent video player.
  if (!withAudio) element.srcObject = null;
  source.track.attach(element);
  if (withAudio) source.audioTrack?.attach(element);
  else element.muted = true;
}

/**
 * Releases a source from the element. Tracks are detached explicitly (LiveKit's
 * detach only clears the element when it still owns the stream, so detaching
 * after a swap is safe); streams are only cleared when the element still shows
 * them — an incoming source has already replaced them.
 */
function releaseSource(element: HTMLMediaElement, source: StageSource, withAudio = true): void {
  if (source === null) return;
  if (source.kind === 'track') {
    if (withAudio) source.audioTrack?.detach(element);
    source.track.detach(element);
  } else if (element.srcObject === source.stream) {
    element.srcObject = null;
  }
}

export function ScreenStage({
  stream,
  track,
  audioTrack,
  muted,
  sharerName,
  pipAllowed: allowPip = false,
  shareIdentity,
  sourcePending = false,
  improvingRoute = false,
  waitForVideoFrame = false,
  onSourceReady,
  onPlaybackConfirmed,
  playbackRef,
  sharedAudioVolume = 1,
  independentAudio = false,
  remoteControl,
  children
}: {
  stream?: MediaStream;
  track?: Pick<LiveKitTrackAdapter, 'attach' | 'detach'>;
  audioTrack?: Pick<LiveKitTrackAdapter, 'attach' | 'detach'>;
  /** Forces the element's muted state; defaults to muting local streams without remote audio. */
  muted?: boolean;
  sharerName?: string;
  /** Only remote receivers may open a system picture-in-picture window. */
  pipAllowed?: boolean;
  /** Stable sharer identity, independent of transport hops. Changing it closes PiP. */
  shareIdentity?: string;
  /** The transport is connected but its first frame has not been confirmed. */
  sourcePending?: boolean;
  improvingRoute?: boolean;
  /** Recovery must keep the relay alive until video, not just metadata, arrives. */
  waitForVideoFrame?: boolean;
  /** Called after the selected source renders its first media event or a bounded LiveKit handover is forced. */
  onSourceReady?: () => void;
  /** Reports the first usable frame of the stream in the visible player. */
  onPlaybackConfirmed?: (stream: MediaStream) => void;
  playbackRef?: RefObject<HTMLVideoElement | null>;
  /** Receiver-controlled shared-audio volume from 0 (muted) to 1 (original level). */
  sharedAudioVolume?: number;
  /** Receivers use an audio-only player so background video suspension cannot pause sound. */
  independentAudio?: boolean;
  remoteControl?: {
    viewer: RemoteControlViewer;
    status: RemoteControlViewerStatus;
    defaultTouchMode?: RemoteTouchMode;
    extraActions?: ReactNode;
    sessionHeader?: ReactNode;
  };
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const sourceReadyRef = useRef(onSourceReady);
  sourceReadyRef.current = onSourceReady;
  const playbackConfirmedRef = useRef(onPlaybackConfirmed);
  playbackConfirmedRef.current = onPlaybackConfirmed;
  const watchPlayback = onPlaybackConfirmed !== undefined;
  const stageRef = useRef<HTMLElement>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
  const fullscreenExitRef = useRef<HTMLButtonElement>(null);
  const previousFullscreenRef = useRef(false);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const videoRef = playbackRef ?? localVideoRef;
  const native = track ? undefined : nativeScreenFor(stream);
  const preview = track ? undefined : androidPreviewFor(stream);
  // Keep the actual native surface (or its recovery state) through the
  // browser probe. The placeholder video has no srcObject of its own.
  const [committedNative, setCommittedNative] = useState<{ peer: NonNullable<typeof native>; owner?: string }>();
  const surface = native ?? ((stream || track) && committedNative?.owner === shareIdentity ? committedNative?.peer : undefined);
  const nativePlayback = native !== undefined;
  const pipAllowed = allowPip && (!nativePlayback || getClientSnapshot().info?.nativeScreenPictureInPicture === 1
    || (getClientSnapshot().host?.platform === 'android' && getClientSnapshot().info?.pictureInPicture === true));
  const confirmNativePlayback = useCallback(() => {
    if (!native || !stream) return;
    sourceReadyRef.current?.();
    playbackConfirmedRef.current?.(stream);
  }, [native, stream]);
  const { size: nativeSize, unavailable } = useNativeScreenSurface(surface, videoRef,
    muted || !native ? 0 : sharedAudioVolume, confirmNativePlayback, preview);
  const remoteStopRef = useRef<HTMLButtonElement>(null);
  const remoteToolsRef = useRef<HTMLButtonElement>(null);
  const keyboardControl = useRef<RemoteKeyboardControl>(null);
  const remoteActive = remoteControl?.status.phase === 'active';
  const remoteRequested = remoteControl?.status.phase === 'requesting';
  const remoteController = remoteControl?.viewer;
  const platform = getClientHost()?.platform;
  const touchControls = platform === 'android' || (!platform && /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent));
  const releaseRemoteFocus = useCallback(() => (remoteToolsRef.current ?? remoteStopRef.current)?.focus({ preventScroll: true }), []);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const committedRef = useRef<StageSource>(null);
  // Keep background audio alive without playing the next transport over an
  // old picture. Foreground audio follows the same commit as the visible video.
  const [sound, setSound] = useState<StageSource>(null);
  const pendingSourceRef = useRef<StageSource>(null);
  const mediaHomeRef = useRef<HTMLDivElement>(null);
  const mediaHostRef = useRef<HTMLDivElement>(null);
  const pipSessionRef = useRef<ScreenPictureInPictureSession | null>(null);
  const pipVisibilityRef = useRef(new Map<StageTrack, () => void>());
  const requestGenerationRef = useRef(0);
  const pipOpeningRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const [pipKind, setPipKind] = useState<ScreenPictureInPictureSession['kind'] | null>(null);
  const [pipBusy, setPipBusy] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [viewportFullscreen, setViewportFullscreen] = useState(false);
  const isFullscreen = nativeFullscreen || viewportFullscreen;
  const defaultTouchMode = touchControls ? remoteControl?.defaultTouchMode ?? 'direct' : 'direct';
  const canSwitchTouchMode = touchControls && (isFullscreen || defaultTouchMode === 'pointer');
  const [touchMode, setTouchMode] = useState<RemoteTouchMode>(defaultTouchMode);
  useLayoutEffect(() => {
    setTouchMode(defaultTouchMode);
  }, [defaultTouchMode, canSwitchTouchMode, remoteActive, remoteController]);
  const desktopRemoteFullscreen = isFullscreen && remoteActive && !touchControls;
  const hideExtraPanels = desktopRemoteFullscreen || (isFullscreen && platform === 'windows');
  const mobileControls = touchControls && remoteActive && !pipKind && !pipBusy;
  const inputViewer = remoteActive && !pipKind && !pipBusy ? remoteController : undefined;
  const remoteView = useRef(fittedView);
  const { setPanel, setAnchor, onFocus: onImeFocus, onManualPan } = useRemoteImeViewport(Boolean(inputViewer && touchControls),
    stageRef, mediaHostRef, videoRef, remoteView);
  const imeTriggerRef = useRef<MobileImeTriggerController | null>(null);
  if (!imeTriggerRef.current) {
    imeTriggerRef.current = new MobileImeTriggerController({
      onRequestShow: (u, v) => {
        setAnchor(normalizedToRemotePosition(u, v));
        // Synchronous trigger inside pointerUp has user activation; async echo opens the IME strip ready for focus.
        keyboardControl.current?.open(navigator.userActivation?.isActive === true);
      },
      onRequestHide: () => {
        keyboardControl.current?.close();
      }
    });
  }
  useEffect(() => {
    const controller = imeTriggerRef.current!;
    controller.reset();
    if (!inputViewer || !touchControls) return;
    const syncCursorHint = () => {
      const hint = inputViewer.getCursorHintSnapshot();
      if (hint) {
        controller.onRemoteCursorShape({
          cursorType: hint.cursorType,
          u: hint.x / REMOTE_MAX_COORDINATE,
          v: hint.y / REMOTE_MAX_COORDINATE,
          locked: hint.locked,
          recvTsMs: hint.recvTsMs
        }, performance.now());
      }
    };
    syncCursorHint();
    const unsubCursor = inputViewer.onCursorHint(hint => {
      controller.onRemoteCursorShape({
        cursorType: hint.cursorType,
        u: hint.x / REMOTE_MAX_COORDINATE,
        v: hint.y / REMOTE_MAX_COORDINATE,
        locked: hint.locked,
        recvTsMs: hint.recvTsMs
      }, performance.now());
    });
    const unsubViewer = inputViewer.subscribe(() => {
      controller.onSpecialGameMouse(inputViewer.getGameCursorOnly());
    });
    return () => {
      unsubCursor();
      unsubViewer();
      controller.reset();
    };
  }, [inputViewer, touchControls]);
  const onTextTap = useCallback((point: RemotePosition, mode: MobileControlMode) => {
    setAnchor(point);
    if (!inputViewer) return;
    const trigger = imeTriggerRef.current!;
    const decision = trigger.onLeftClickCommitted(
      mode,
      point.x / REMOTE_MAX_COORDINATE,
      point.y / REMOTE_MAX_COORDINATE,
      performance.now(),
      inputViewer.getEstimatedRttMs()
    );
    if (decision.action === 'show-now') {
      // Branch A / cached IDC_IBEAM: focus synchronously inside the tap gesture so mobile OS opens the IME at 0 ms!
      setAnchor(normalizedToRemotePosition(decision.u, decision.v));
      keyboardControl.current?.open(true);
      return;
    }
    if (decision.action === 'wait-echo') {
      inputViewer.probeTextFocus(focus => {
        if (trigger.isSuppressed()) return;
        setAnchor(focus);
        keyboardControl.current?.open(navigator.userActivation?.isActive === true);
      });
    }
  }, [inputViewer, setAnchor]);
  const onDragOrScroll = useCallback(() => {
    imeTriggerRef.current?.onPointerDragOrScroll();
    onManualPan();
  }, [onManualPan]);
  const onManualKeyboard = useCallback(() => {
    const pos = imeTriggerRef.current?.onManualKeyboardButtonClicked();
    if (pos) setAnchor(normalizedToRemotePosition(pos.u, pos.v));
  }, [setAnchor]);
  const remoteInput = useRemoteControlInput({ videoRef, viewer: inputViewer,
    touchMode, touchControls, fullscreen: isFullscreen, onReleaseFocus: releaseRemoteFocus,
    onTextTap, onDragOrScroll, viewRef: remoteView, cursorViewport: touchControls ? mediaHostRef : undefined, nativeSize, nativePeer: native });
  const [displayMessage, setDisplayMessage] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const hasSource = Boolean(stream || track);
  const name = sharerName?.trim() || t('screen.participant');
  const labels = {
    name, sharing: sourcePending ? `${name} · ${t('screen.receiving')}` : t('room.sharingBy', { name }), close: t('screen.pipClose'),
    returnToMeeting: t('screen.pipReturn'), audio: t('screen.pipAudio')
  };
  const syncPipVisibility = useCallback(() => {
    const desiredTracks = new Set<StageTrack>();
    if ((pipSessionRef.current || pipOpeningRef.current) && videoElementRef.current) {
      for (const source of [committedRef.current, pendingSourceRef.current]) {
        if (source?.kind === 'track') desiredTracks.add(source.track);
      }
    }
    for (const [sourceTrack, release] of pipVisibilityRef.current) {
      if (!desiredTracks.has(sourceTrack)) { release(); pipVisibilityRef.current.delete(sourceTrack); }
    }
    for (const sourceTrack of desiredTracks) {
      if (!pipVisibilityRef.current.has(sourceTrack)) {
        pipVisibilityRef.current.set(sourceTrack, keepTrackVisibleInPictureInPicture(sourceTrack, videoElementRef.current!));
      }
    }
  }, []);
  const closePip = useCallback(async (discard = false): Promise<boolean> => {
    const session = pipSessionRef.current;
    // Invalidate unfinished opens, and discard obsolete sessions on end/unmount.
    // For an ordinary close, retain the active state until the browser confirms it.
    if (discard || !session) {
      requestGenerationRef.current += 1;
      pipOpeningRef.current?.abort(); pipOpeningRef.current = null;
      pipSessionRef.current = null;
      syncPipVisibility();
      if (mountedRef.current) { setPipKind(null); setPipBusy(false); }
    } else if (mountedRef.current) setPipBusy(true);
    const generation = requestGenerationRef.current;
    if (!session) return true;
    try {
      await session.close({ returnToMeeting: !discard });
      if (pipSessionRef.current === session) {
        pipSessionRef.current = null;
        syncPipVisibility();
        if (mountedRef.current) setPipKind(null);
      }
      return true;
    } catch {
      if (mountedRef.current && !discard) setDisplayMessage(t('screen.pipCloseFailed'));
      return false;
    } finally {
      if (mountedRef.current && requestGenerationRef.current === generation) setPipBusy(false);
    }
  }, [syncPipVisibility, t]);
  // Keep the media host mounted even for the empty state so React never tries
  // to remove a node from its old parent while that node is in another document.
  useLayoutEffect(() => {
    return () => { void closePip(true); };
  }, [hasSource, nativePlayback, unavailable, pipAllowed, shareIdentity, closePip]);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useLayoutEffect(() => {
    const stage = stageRef.current;
    setViewportFullscreen(false);
    return () => {
      if (stage && document.fullscreenElement === stage) void document.exitFullscreen?.().catch(() => undefined);
      closeFullscreenPopover(stage);
    };
  }, [hasSource, shareIdentity]);
  useEffect(() => { pipSessionRef.current?.updateLabels(labels); });
  const togglePip = async () => {
    if (pipSessionRef.current) { await closePip(); return; }
    const video = videoRef.current;
    const home = mediaHomeRef.current;
    const mediaHost = mediaHostRef.current;
    if (!pipAllowed || sourcePending || !video || !home || !mediaHost || pipBusy) return;
    const request = ++requestGenerationRef.current;
    const opening = new AbortController(); pipOpeningRef.current = opening;
    syncPipVisibility();
    setPipBusy(true);
    setDisplayMessage(null);
    try {
      const session = await openScreenPictureInPicture({
        video, home, mediaHost, labels, nativeReceiver: native, signal: opening.signal,
        onClose: () => {
          if (request !== requestGenerationRef.current) return;
          requestGenerationRef.current += 1;
          pipSessionRef.current = null;
          syncPipVisibility();
          if (mountedRef.current) { setPipKind(null); setPipBusy(false); setDisplayMessage(null); }
        }
      });
      if (request !== requestGenerationRef.current || !mountedRef.current) { await session.close({ returnToMeeting: false }); return; }
      pipSessionRef.current = session;
      syncPipVisibility();
      setPipKind(session.kind);
    } catch (error) {
      if (request !== requestGenerationRef.current || !mountedRef.current) return;
      const reason = error instanceof ScreenPictureInPictureError ? error.reason : 'failed';
      const android = getClientHost()?.platform === 'android';
      setDisplayMessage(t(reason === 'client-update' ? 'screen.pipClientUpdate'
        : reason === 'unsupported' ? android ? 'screen.pipAndroidUnsupported' : 'screen.pipUnsupported'
          : reason === 'denied' ? android ? 'screen.pipAndroidDenied' : 'screen.pipDenied' : 'screen.pipFailed'));
    } finally {
      if (pipOpeningRef.current === opening) { pipOpeningRef.current = null; syncPipVisibility(); }
      if (request === requestGenerationRef.current && mountedRef.current) setPipBusy(false);
    }
  };
  useEffect(() => {
    const changed = () => setNativeFullscreen(document.fullscreenElement === stageRef.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  useLayoutEffect(() => {
    // A desktop controller goes straight to the interactive surface in fullscreen.
    const wasFullscreen = previousFullscreenRef.current;
    previousFullscreenRef.current = isFullscreen;
    if (isFullscreen && !wasFullscreen) {
      const target = desktopRemoteFullscreen ? remoteInput.surfaceRef?.current : fullscreenExitRef.current ?? remoteToolsRef.current;
      target?.focus({ preventScroll: true });
    }
    else if (!isFullscreen && wasFullscreen) fullscreenButtonRef.current?.focus({ preventScroll: true });
  }, [desktopRemoteFullscreen, isFullscreen, remoteInput.surfaceRef]);
  const toggleFullscreen = async () => {
    setDisplayMessage(null);
    const stage = stageRef.current;
    if (!stage) return;
    try {
      if (viewportFullscreen) {
        setViewportFullscreen(false);
        closeFullscreenPopover(stage);
        return;
      }
      if (document.fullscreenElement === stage) { await document.exitFullscreen(); return; }
      if (!await closePip()) return;
      if (stage.requestFullscreen) {
        try { await stage.requestFullscreen(); return; }
        catch { /* A viewport-filling session can still keep the interactive overlay. */ }
      }
      if (!remoteControl || !stage.showPopover) throw new Error('Fullscreen unavailable');
      stage.setAttribute('popover', 'manual');
      try { stage.showPopover(); }
      catch (error) { stage.removeAttribute('popover'); throw error; }
      setViewportFullscreen(true);
    } catch { setDisplayMessage(t('screen.fullscreenFailed')); }
  };
  useAppBack('fullscreen', viewportFullscreen, () => { void toggleFullscreen(); });
  useEffect(() => {
    if (!desktopRemoteFullscreen && !(viewportFullscreen && !remoteActive)) return;
    // Consume Escape locally before the remote keyboard handler, including
    // in the viewport fallback where the browser cannot exit on its own.
    const exit = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (viewportFullscreen) {
        setViewportFullscreen(false);
        closeFullscreenPopover(stageRef.current);
      } else if (document.fullscreenElement === stageRef.current) {
        void document.exitFullscreen().catch(() => setDisplayMessage(t('screen.fullscreenFailed')));
      }
    };
    document.addEventListener('keydown', exit, true);
    return () => document.removeEventListener('keydown', exit, true);
  }, [desktopRemoteFullscreen, remoteActive, viewportFullscreen, t]);
  const [sourceAspectRatio, setSourceAspectRatio] = useState(16 / 9);
  useEffect(() => {
    if (nativeSize) {
      setSourceAspectRatio(nativeSize.width / nativeSize.height);
      setDimensions(nativeSize);
    }
  }, [nativeSize]);
  const updateAspectRatio = useCallback(() => {
    const video = videoRef.current;
    if (!video?.videoWidth || !video.videoHeight) return;
    setSourceAspectRatio(video.videoWidth / video.videoHeight);
    setDimensions({ width: video.videoWidth, height: video.videoHeight });
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (video !== null) videoElementRef.current = video;
    // The empty state unmounts the <video> element, so effect runs in the empty
    // state must release through the last known element instead of the nulled ref.
    const element = videoElementRef.current;
    const desired: StageSource = track
      ? { kind: 'track', track, audioTrack }
      : stream
        ? { kind: 'stream', stream }
        : null;
    const committed = committedRef.current;

    if (sameSource(committed, desired)) {
      if (committed?.kind === 'track' && committed.audioTrack !== audioTrack) {
        if (element !== null) {
          if (!independentAudio) {
            audioTrack?.attach(element);
            committed.audioTrack?.detach(element);
          }
          committedRef.current = { ...committed, audioTrack };
        }
      }
      if (independentAudio) setSound(committedRef.current);
      return;
    }

    if (desired === null) {
      // The share ended: release immediately, no first-frame retention for "nothing".
      committedRef.current = null;
      setSound(null);
      setCommittedNative(undefined);
      setSourceAspectRatio(16 / 9);
      setDimensions(null);
      setDisplayMessage(null);
      syncPipVisibility();
      if (element !== null && committed !== null) releaseSource(element, committed, !independentAudio);
      return;
    }

    if (committed === null || (desired.kind === 'stream' && (nativeScreenFor(desired.stream) || androidPreviewFor(desired.stream)))) {
      // First source: apply directly.
      if (element === null) return;
      if (committed !== null) releaseSource(element, committed, !independentAudio);
      applySource(element, desired, !independentAudio);
      setCommittedNative(native ? { peer: native, owner: shareIdentity } : undefined);
      committedRef.current = desired;
      if (independentAudio) setSound(desired);
      syncPipVisibility();
      let notified = false;
      const ready = () => {
        if (notified) return;
        notified = true;
        sourceReadyRef.current?.();
      };
      const mediaEvent = waitForVideoFrame ? 'loadeddata' : 'loadedmetadata';
      element.addEventListener(mediaEvent, ready);
      element.addEventListener('playing', ready);
      return () => {
        element.removeEventListener(mediaEvent, ready);
        element.removeEventListener('playing', ready);
      };
    }

    if (element === null) return; // no visible element to swap (empty stage)

    // Dual-source switch with first-frame retention: stage the new source on a
    // probe (transparent and renderable for LiveKit, hidden for direct streams)
    // and keep the old source visible until the new one actually renders a
    // frame, avoiding a black screen during P2P <-> LiveKit hops.
    let probe: HTMLVideoElement | undefined;
    const releaseProbe = () => {
      if (probe === undefined) return;
      if (desired.kind === 'track') {
        desired.track.detach(probe);
      }
      probe.srcObject = null;
      probe.remove();
      probe = undefined;
    };
    let handoverTimer: ReturnType<typeof setTimeout> | undefined;
    const commit = () => {
      if (probe === undefined) return;
      if (handoverTimer !== undefined) {
        clearTimeout(handoverTimer);
        handoverTimer = undefined;
      }
      releaseProbe();
      pendingSourceRef.current = null;
      setDimensions(null);
      setCommittedNative(undefined);
      applySource(element, desired, !independentAudio);
      const previous = committedRef.current;
      committedRef.current = desired;
      if (independentAudio) setSound(desired);
      if (previous !== null && !sameSource(previous, desired) && previous.kind === 'track') {
        releaseSource(element, previous, !independentAudio);
      }
      syncPipVisibility();
      sourceReadyRef.current?.();
    };

    pendingSourceRef.current = desired;
    syncPipVisibility();
    probe = element.ownerDocument.createElement('video');
    probe.muted = true;
    probe.autoplay = true;
    probe.playsInline = true;
    probe.setAttribute('data-stage-probe', 'true');
    if (desired.kind === 'track') {
      // LiveKit adaptiveStream only sends video while at least one attached
      // element is visible. A `hidden` probe therefore deadlocks a TURN/P2P →
      // SFU handover: the first frame is required to commit the switch, while
      // adaptiveStream withholds that frame because the probe is invisible.
      // Keep the probe in the viewport and transparent instead. It remains
      // non-interactive and inaccessible, but LiveKit can request the stream.
      probe.setAttribute('aria-hidden', 'true');
      probe.tabIndex = -1;
      probe.style.position = 'fixed';
      probe.style.left = '0';
      probe.style.top = '0';
      probe.style.width = `${Math.max(element.clientWidth, 1)}px`;
      probe.style.height = `${Math.max(element.clientHeight, 1)}px`;
      probe.style.opacity = '0';
      probe.style.pointerEvents = 'none';
    } else {
      probe.hidden = true;
    }
    // Keep a pending probe with the same host when PiP opens or closes.
    (element.parentElement ?? element.ownerDocument.body).append(probe);
    // The probe only needs a video frame. Never give it an audio attachment:
    // a LiveKit WebAudio configuration can play audio independently of muted.
    if (desired.kind === 'track') desired.track.attach(probe);
    else applySource(probe, desired);
    const firstFrame = () => commit();
    // A hidden Android video can suspend for the entire handover. Allow
    // background sound to continue, but do not use metadata as a video frame.
    const doc = element.ownerDocument;
    const background = () => {
      if (doc.hidden && !doc.pictureInPictureElement && !pipSessionRef.current && probe) setSound(desired);
    };
    if (independentAudio) {
      background();
      doc.addEventListener('visibilitychange', background);
    }
    const mediaEvent = independentAudio || waitForVideoFrame || (committed.kind === 'stream' && nativeScreenFor(committed.stream))
      ? 'loadeddata' : 'loadedmetadata';
    probe.addEventListener(mediaEvent, firstFrame, { once: true });
    probe.addEventListener('playing', firstFrame, { once: true });
    if (desired.kind === 'track') {
      // A missing media event must not retain a dead TURN/P2P frame forever.
      // Forcing the LiveKit track onto the visible element also gives
      // adaptiveStream an unquestionably visible attachment from which it can
      // recover after a missed visibility/subscription transition.
      handoverTimer = setTimeout(commit, LIVEKIT_HANDOVER_TIMEOUT_MS);
    }

    return () => {
      if (handoverTimer !== undefined) clearTimeout(handoverTimer);
      doc.removeEventListener('visibilitychange', background);
      probe?.removeEventListener(mediaEvent, firstFrame);
      probe?.removeEventListener('playing', firstFrame);
      releaseProbe();
      pendingSourceRef.current = null;
      syncPipVisibility();
    };
  }, [audioTrack, stream, track, syncPipVisibility, waitForVideoFrame, independentAudio, native, shareIdentity]);

  useEffect(() => {
    // Unmount: release whatever the stage is showing. Empty deps mean this
    // cleanup runs only on unmount, so a props change never releases a source
    // that the next effect run is still staging behind its probe.
    return () => {
      const committed = committedRef.current;
      committedRef.current = null;
      const element = videoElementRef.current;
      if (element !== null && committed !== null) releaseSource(element, committed, !independentAudio);
    };
  }, [independentAudio]);

  useEffect(() => {
    const video = videoRef.current;
    if (!watchPlayback || !stream || !video || nativeScreenFor(stream)) return;
    let confirmed = false;
    let frame: number | undefined;
    const confirm = () => {
      frame = undefined;
      if (confirmed || video.srcObject !== stream || video.paused || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      confirmed = true;
      playbackConfirmedRef.current?.(stream);
    };
    const ready = () => {
      if (confirmed || frame !== undefined || video.srcObject !== stream) return;
      if (waitForVideoFrame && typeof video.requestVideoFrameCallback === 'function') {
        frame = video.requestVideoFrameCallback(confirm);
      } else confirm();
    };
    video.addEventListener('loadeddata', ready);
    video.addEventListener('playing', ready);
    ready();
    return () => {
      confirmed = true;
      if (frame !== undefined) video.cancelVideoFrameCallback?.(frame);
      video.removeEventListener('loadeddata', ready);
      video.removeEventListener('playing', ready);
    };
  }, [stream, videoRef, watchPlayback, waitForVideoFrame]);

  useEffect(() => {
    const element = videoRef.current;
    if (element !== null) element.volume = Math.min(1, Math.max(0, sharedAudioVolume));
  }, [audioTrack, sharedAudioVolume, stream, track]);

  useEffect(() => {
    const video = videoRef.current;
    // React delegates events to its opener root, which is not an ancestor of a
    // video moved into Document PiP. Native listeners follow the same element.
    video?.addEventListener('loadedmetadata', updateAspectRatio);
    video?.addEventListener('resize', updateAspectRatio);
    return () => {
      video?.removeEventListener('loadedmetadata', updateAspectRatio);
      video?.removeEventListener('resize', updateAspectRatio);
    };
  }, [hasSource, updateAspectRatio]);

  const stageStyle = { '--stage-aspect-ratio': String(sourceAspectRatio) } as CSSProperties;
  const showPipStatus = pipKind !== null && pipKind !== 'android';
  const viewingFullscreen = isFullscreen && !remoteActive;
  const sessionHeader = remoteControl?.sessionHeader;
  const inlineHeader = !touchControls && sessionHeader != null;
  const routeStatus = hasSource && !unavailable && improvingRoute && !pipKind &&
    <span className="screen-stage-route-status" role="status">{t('screen.improvingRoute')}</span>;
  const remoteBar = hasSource && remoteControl && !pipKind && !pipBusy && <RemoteControlBar key={remoteControl.status.phase}
    viewer={remoteControl.viewer} status={remoteControl.status} touchMode={touchMode}
    onTouchMode={canSwitchTouchMode ? setTouchMode : undefined}
    stopRef={remoteStopRef} toolsRef={remoteToolsRef} touchpad={remoteInput.touchpad}
    wheel={remoteInput.wheel} resetView={remoteInput.resetView}
    keyboardControl={keyboardControl} onImePanel={setPanel} onImeFocus={touchControls ? onImeFocus : undefined}
    onManualKeyboard={touchControls ? onManualKeyboard : undefined}
    extraActions={remoteControl.extraActions}
    fullscreen={isFullscreen} touchControls={touchControls}
    onToggleFullscreen={mobileControls ? () => { void toggleFullscreen(); } : undefined}
    fullscreenButtonRef={fullscreenButtonRef} />;
  const stage = <section
    ref={stageRef}
    className={`screen-stage${hasSource ? '' : ' screen-stage-empty'}`}
    aria-label={t('screen.stage')}
    data-orientation={sourceAspectRatio >= 1 ? 'landscape' : 'portrait'}
    data-pip={pipKind ?? undefined}
    data-native-playback={surface || preview ? true : undefined}
    data-fullscreen={isFullscreen || undefined}
    data-mobile-remote-controls={mobileControls || undefined}
    data-viewport-fullscreen={viewportFullscreen || undefined}
    style={stageStyle}
  >
    {hasSource && <header className="screen-stage-header" hidden={isFullscreen}>
      {inlineHeader ? sessionHeader : <div className="screen-stage-sharer">
        <span className="screen-stage-avatar" aria-hidden="true">{[...name][0]}</span>
        <span>{labels.sharing}</span>
        <span className="screen-stage-live">{t('screen.liveLabel')}</span>
      </div>}
      {inlineHeader && !isFullscreen && routeStatus}
      {dimensions && <span className="screen-stage-resolution">{dimensions.width} × {dimensions.height}</span>}
    </header>}
    {hasSource && viewingFullscreen && <FullscreenViewerControls exitRef={fullscreenExitRef}
      onExit={() => { void toggleFullscreen(); }} pending={remoteRequested} touch={touchControls}
      reason={remoteControl?.status.reason}>{remoteBar}</FullscreenViewerControls>}
    {!hasSource && <div className="screen-empty-content">
      <span className="screen-empty-icon"><MonitorUp aria-hidden="true" size={28} /></span>
      <h2>{t('screen.emptyTitle')}</h2>
      <p>{t('screen.empty')}</p>
      <p className="screen-empty-hint">{t('screen.emptyHint')}</p>
    </div>}
    <div className="screen-stage-media-home" ref={mediaHomeRef} hidden={!hasSource}>
      <div className="screen-stage-media" ref={mediaHostRef}>
        {hasSource && <video
          ref={videoRef}
          aria-label={t('screen.videoLabel', { name })}
          poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
          autoPlay
          muted={independentAudio || (muted ?? (Boolean(stream) || !audioTrack))}
          playsInline
          style={{ objectFit: 'contain', ...(preview || surface ? { opacity: 0 } : {}) }}
        />}
        {remoteInput.screen}
        {independentAudio && <ScreenAudio
          stream={sound?.kind === 'stream' ? sound.stream : undefined}
          track={sound?.kind === 'track' ? sound.audioTrack : undefined}
          muted={muted ?? (Boolean(stream) || !audioTrack)} volume={sharedAudioVolume}
        />}
      </div>
      {hasSource && unavailable && !pipKind &&
        <div className="screen-stage-recovery" role="status">{t('screen.recovering')}</div>}
      {(!inlineHeader || isFullscreen) && routeStatus}
      {showPipStatus && <div className="screen-stage-pip-placeholder">
        <PictureInPicture2 size={38} strokeWidth={1.6} aria-hidden="true" />
        <p role="status">{t('screen.pipActive')}</p>
        <button type="button" aria-pressed="true" className="screen-stage-pip-return" disabled={pipBusy}
          onClick={() => { void togglePip(); }}>
          <ArrowUpLeft size={17} aria-hidden="true" />{t('screen.pipReturn')}
        </button>
      </div>}
    </div>
    {hasSource && !isFullscreen && !mobileControls && <div className="screen-stage-actions screen-stage-tools">
      {pipAllowed && !showPipStatus && <button type="button" className="screen-stage-pip" aria-label={pipKind ? t('screen.pipReturn') : t('screen.pip')} title={pipKind ? t('screen.pipReturn') : t('screen.pip')} aria-pressed={Boolean(pipKind)} disabled={unavailable || pipBusy || (!pipKind && (remoteRequested || remoteActive || sourcePending))} onClick={() => { void togglePip(); }}>
        <PictureInPicture2 size={17} strokeWidth={2} aria-hidden="true" /><span>{pipKind ? t('screen.pipReturnAction') : t('screen.pipAction')}</span>
      </button>}
      <button ref={fullscreenButtonRef} type="button" className="screen-stage-fullscreen" disabled={pipBusy} aria-label={t('screen.fullscreen')} title={t(remoteActive && !touchControls ? 'screen.desktopRemoteFullscreen' : 'screen.fullscreen')} onClick={() => { void toggleFullscreen(); }}>
        <Expand size={18} strokeWidth={2} aria-hidden="true" /><span>{t('screen.fullscreenAction')}</span>
      </button>
    </div>}
    {!viewingFullscreen && remoteBar}
    {displayMessage && <p className="screen-stage-display-message" role="status">{displayMessage}</p>}
    {hasSource && !hideExtraPanels && children}
  </section>;
  return <>{touchControls && sessionHeader}{stage}</>;
}

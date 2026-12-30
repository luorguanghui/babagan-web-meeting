import {
  RefreshParticipantTokenResponseSchema,
  MeetingHostStateSchema,
  type MeetingHostState,
  P2P_ICE_NEGOTIATION_MAX_MS,
  type P2pTurnProvider,
  type JoinMeetingResponse,
  type ParticipantSummary,
  type RefreshParticipantTokenResponse,
  type ScreenShareActualVideo,
  type ScreenShareCodec,
  type ScreenShareQuality
} from '@meeting/contracts';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, SlidersHorizontal, X } from 'lucide-react';
import { useAndroidAudioRoutes } from '../client/android-audio-routes.js';
import { readScreenBitrate, saveScreenBitrate } from '../meeting/screen-bitrate-preference.js';

import { ApiRequestError, apiNoContent, apiRequest } from '../api/client.js';
import { resolveActiveSharer } from '../meeting/active-share.js';
import { LanguageSelector } from '../components/language-selector.js';
import './meeting-room-layout.css';
import './meeting-sunny-theme.css';
import './meeting-sunny-dock.css';
import { MeetingChat } from '../components/meeting-chat.js';
import { AdminEndMeetingForm } from '../components/admin-end-meeting-form.js';
import { HostMenu } from '../components/host-menu.js';
import { useMeetingHost, type HostApi } from '../meeting/use-meeting-host.js';
import { ConnectionBanner } from '../components/connection-banner.js';
import { MeetingControls, MeetingSettings, type MeetingControlsProps } from '../components/meeting-controls.js';
import { MeetingDrawer, type MeetingPanel } from '../components/meeting-drawer.js';
import { useAppBack } from '../components/use-app-back.js';
import { MeetingMenu, type MeetingMenuAction } from '../components/meeting-menu.js';
import { MeetingTopBar } from '../components/meeting-top-bar.js';
import { ParticipantHeading, ParticipantList } from '../components/participant-list.js';
import { MeetingBrandNote } from '../components/meeting-brand-note.js';
import { ScreenStage } from '../components/screen-stage.js';
import { RemoteControlHostNotice, useRemoteCursorResetAck } from '../components/remote-control.js';
import { WebRtcStatsPanel } from '../components/webrtc-stats-panel.js';
import { useExitPresence } from '../components/use-exit-presence.js';
import { type MessageKey, type Translate, useI18n } from '../i18n/i18n.js';
import { createP2pSignalingClient, type Peer, type P2pSignalingClient, type P2pSignalingEvents } from '../meeting/p2p-signaling.js';
import {
  createP2pShareController,
  IceServersResponseSchema,
  type P2pShareController,
  type P2pEncodingDiagnostics,
  type ViewerSessionState
} from '../meeting/p2p-share-controller.js';
import { P2pViewerController, type ViewerP2pState } from '../meeting/p2p-viewer-controller.js';
import {
  hasIceRestartSdp,
  iceConfigurationExpiresSoon,
  normalizeP2pIceServerConfiguration,
  type P2pIceServerConfiguration
} from '../meeting/p2p-ice.js';
import { createRoomController, type MeetingRoomController } from '../meeting/room-controller.js';
import {
  readScreenShareTurnProviderPreference,
  saveScreenShareTurnProviderPreference,
  type ScreenShareTurnProviderPreference
} from '../meeting/screen-turn-provider-preference.js';
import {
  createScreenShareController,
  HybridScreenSharePublisher,
  screenShareDefaultQuality,
  type ScreenShareBitrate,
  type ScreenEncodingEngine,
  type ScreenSharePublishOptions,
  type ScreenShareState,
  type UnrestrictedSystemAudioChoice
} from '../meeting/screen-share.js';
import { createP2pStatsCollector, type P2pStatsCollector } from '../meeting/p2p-stats.js';
import { captureNativeScreen, captureWindowsPickerScreen, captureWindowsScreen, NativeCaptureError, readNativeCaptureConnection } from '../meeting/native-capture.js';
import { acquireClientMeeting, getClientSnapshot, setClientMicrophoneEnabled, useClientHost } from '../client/client-host.js';
import { RemoteControlHost } from '../meeting/remote-control-host.js';
import { REMOTE_CONTROL_RETRY_DELAY_MS } from '../meeting/remote-control-protocol.js';
import { RemoteControlViewer } from '../meeting/remote-control-viewer.js';
import { captureAndroidScreen } from '../client/android-capture.js';
import { abortableCapture } from '../meeting/capture-abort.js';
import { androidPreviewFor } from '../client/android-screen-preview.js';
import { ClientHostError } from '../client/host-bridge.js';
import { ClientUpdateStatus } from '../client/client-update-status.js';
import { useCloudflareScreen } from '../meeting/use-cloudflare-screen.js';
import { useScreenMoq } from '../meeting/use-screen-moq.js';
import { summarizeMoqStats, type MoqStatsSample, type MoqStatsSnapshot } from '../meeting/screen-moq-stats.js';
import type { CloudflareScreenRecovery } from '../meeting/cloudflare-recovery.js';
import { CloudflareTurnFallback } from '../meeting/cloudflare-turn-fallback.js';
import {
  canRetryViewerScreenTransport,
  deriveSharerScreenTransportMode,
  deriveSharerTurnProvider,
  deriveViewerTurnProvider,
  deriveViewerScreenTransportMode,
  type ScreenSourceTransport,
  type ScreenTransportMode,
  type ScreenTurnProvider
} from '../meeting/screen-transport-mode.js';
import { useMeetingRoom } from '../meeting/use-meeting-room.js';
import { useMeetingExitGuard } from '../meeting/use-meeting-exit-guard.js';
import { useMeetingMediaSession } from '../meeting/use-meeting-media-session.js';
import { hasScreenVideoStats, summarizeWebRtcStats, type WebRtcStatsSnapshot } from '../meeting/webrtc-stats.js';
import type { ProjectStats } from '../meeting/software-media/encoder.js';
import { readActualScreenVideo, readNativeRtpQuality, ScreenShareQualityRecorder, type ScreenQualitySource } from '../meeting/screen-share-quality.js';
import { nativeScreenFor } from '../meeting/native-screen-peer.js';
import {
  readViewerTransportPreference,
  saveViewerTransportPreference,
  viewerTransportPreferenceToIcePolicy,
  type ViewerTransportPreference
} from '../meeting/viewer-transport-preference.js';

export interface MeetingRoomPageProps {
  slug: string;
  meetingName?: string;
  join: JoinMeetingResponse;
  controller?: MeetingRoomController;
  controllerFactory?: () => MeetingRoomController;
  leaveMeeting?: (slug: string) => Promise<void>;
  listDevices?: () => Promise<MediaDeviceInfo[]>;
  meetingApi?: MeetingRoomApi;
  getDisplayMedia?: (constraints: DisplayMediaStreamOptions, signal?: AbortSignal) => Promise<MediaStream>;
  supportsOwnAudioRestriction?: () => boolean;
  /** Test seam: signaling client factory, defaults to `createP2pSignalingClient`. */
  createSignalingClient?: (slug: string, identity: string, events: P2pSignalingEvents) => P2pSignalingClient;
  /** Test seam: sharer-side P2P controller factory, defaults to `createP2pShareController`. */
  shareControllerFactory?: (deps: {
    onViewerFallback: (identity: string) => void;
    onAllViewersClosed: () => void;
  }) => P2pShareController;
  /** Test seam: anonymous quality-stats collector factory, defaults to `createP2pStatsCollector({ slug })`. */
  createStatsCollector?: () => P2pStatsCollector;
  onLeft?: () => void;
  onTerminal?: (reason: 'ended' | 'expired' | 'rejoin-required') => void;
}

export interface MeetingRoomApi extends HostApi {
  verifyParticipantShare(slug: string): Promise<void>;
  grantShare(slug: string, identity: string): Promise<void>;
  releaseOwnShare(slug: string): Promise<void>;
  revokeShare(slug: string): Promise<void>;
  kick(slug: string, identity: string): Promise<void>;
  end(slug: string): Promise<void>;
  adminEnd?(slug: string, adminPassword: string): Promise<void>;
}

type RequestedIceTurnProvider = 'auto' | P2pTurnProvider;
const transportModeKeys: Record<ScreenTransportMode, MessageKey> = {
  'cloudflare-sfu': 'screenTransport.cloudflareSfu', 'cloudflare-moq': 'screenTransport.cloudflareMoq', p2p: 'screenTransport.p2p', turn: 'screenTransport.turn', sfu: 'screenTransport.sfu', mixed: 'screenTransport.mixed',
  negotiating: 'screenTransport.negotiating', waiting: 'screenTransport.waiting'
};
const turnProviderKeys: Record<ScreenTurnProvider, MessageKey> = {
  coturn: 'screenTransport.turnCoturn',
  mixed: 'screenTransport.turnMixed'
};

async function defaultLeaveMeeting(slug: string): Promise<void> {
  const response = await fetch(`/api/v1/meetings/${encodeURIComponent(slug)}/leave`, { method: 'POST', credentials: 'include' });
  if (!response.ok) throw new Error('The meeting could not be left cleanly.');
}

async function defaultListDevices(): Promise<MediaDeviceInfo[]> {
  return navigator.mediaDevices?.enumerateDevices ? navigator.mediaDevices.enumerateDevices() : [];
}

const defaultMeetingApi: MeetingRoomApi = {
  getHostState: slug => apiRequest<MeetingHostState>(
    `/meetings/${encodeURIComponent(slug)}/host-state`, MeetingHostStateSchema,
    { method: 'POST', signal: requestTimeoutSignal() }
  ),
  transferHost: (slug, identity) => noContent(
    `/meetings/${encodeURIComponent(slug)}/transfer-host`, 'POST', { participantIdentity: identity }, requestTimeoutSignal()
  ),
  authorizeHost: (slug) => noContent(`/meetings/${encodeURIComponent(slug)}/host-session`, 'GET', undefined, requestTimeoutSignal()),
  async verifyParticipantShare(slug) {
    const response = await apiRequest<RefreshParticipantTokenResponse>(
      `/meetings/${encodeURIComponent(slug)}/token`,
      RefreshParticipantTokenResponseSchema,
      { method: 'POST' }
    );
    if (!response.permissions.canShareScreen) throw new Error('Screen sharing is not authorized.');
  },
  grantShare: (slug, identity) => noContent(
    `/meetings/${encodeURIComponent(slug)}/share-grant`,
    'PUT',
    { participantIdentity: identity }
  ),
  releaseOwnShare: (slug) => noContent(`/meetings/${encodeURIComponent(slug)}/share`, 'DELETE'),
  revokeShare: (slug) => noContent(`/meetings/${encodeURIComponent(slug)}/share-grant`, 'DELETE'),
  kick: (slug, identity) => noContent(
    `/meetings/${encodeURIComponent(slug)}/kick`,
    'POST',
    { participantIdentity: identity }
  ),
  end: (slug) => noContent(
    `/meetings/${encodeURIComponent(slug)}/end`,
    'POST',
    undefined,
    requestTimeoutSignal()
  ),
  adminEnd: (slug, adminPassword) => apiNoContent(
    `/meetings/${encodeURIComponent(slug)}/admin-end`,
    { method: 'POST', body: JSON.stringify({ adminPassword }), signal: requestTimeoutSignal() }
  )
};

/** Host actions must surface a clear error instead of hanging forever on a slow server. */
const HOST_ACTION_TIMEOUT_MS = 15_000;

function requestTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(HOST_ACTION_TIMEOUT_MS)
    : undefined;
}

async function noContent(
  path: string,
  method: string,
  body?: object,
  signal?: AbortSignal
): Promise<void> {
  await apiNoContent(path, {
    method,
    ...(signal ? { signal } : {}),
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

export function MeetingRoomPage({
  slug,
  meetingName,
  join,
  controller: providedController,
  controllerFactory = createRoomController,
  leaveMeeting = defaultLeaveMeeting,
  listDevices = defaultListDevices,
  meetingApi = defaultMeetingApi,
  getDisplayMedia,
  supportsOwnAudioRestriction,
  createSignalingClient,
  shareControllerFactory,
  createStatsCollector,
  onLeft,
  onTerminal
}: MeetingRoomPageProps) {
  const { t, locale } = useI18n();
  const { host: clientHost, info: clientInfo } = useClientHost();
  const androidMaxFrameRate = clientInfo?.maxScreenFrameRate ?? 30;
  const androidMaxFrameRateRef = useRef(androidMaxFrameRate);
  androidMaxFrameRateRef.current = androidMaxFrameRate;
  const isAndroidClient = clientHost?.platform === 'android';
  const isWindowsClient = clientHost?.platform === 'windows';
  const nativeDisplayConsent = isWindowsClient && clientInfo?.nativeDisplayConsent === true;
  const nativeDisplayPicker = isWindowsClient && clientInfo?.nativeDisplayPicker === true;
  const browserCaptureUnsupported = !clientHost && !getDisplayMedia && typeof navigator.mediaDevices?.getDisplayMedia !== 'function';
  const [controller] = useState(() => providedController ?? controllerFactory());
  const [p2pStats] = useState(() => (createStatsCollector ?? (() => createP2pStatsCollector({ slug })))());
  const refresh = useCallback((signal?: AbortSignal) => apiRequest<RefreshParticipantTokenResponse>(
    `/meetings/${encodeURIComponent(slug)}/token`,
    RefreshParticipantTokenResponseSchema,
    { method: 'POST', signal }
  ), [slug]);
  const { state, error: connectionError, reconnectState, reconnectRateLimited, stopRecovery } = useMeetingRoom(join, controller, refresh);
  const [sessionActive, setSessionActive] = useState(true);
  useEffect(() => {
    if (!sessionActive || reconnectState.kind === 'terminal' || reconnectState.kind === 'rejoin-required') return;
    return acquireClientMeeting();
  }, [clientHost, sessionActive, reconnectState.kind]);
  useEffect(() => {
    if (clientHost?.platform !== 'android') return;
    setClientMicrophoneEnabled(sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required' && state.microphoneEnabled);
  }, [clientHost, sessionActive, reconnectState.kind, state.microphoneEnabled]);
  useEffect(() => {
    if (!isAndroidClient || !sessionActive || !state.microphoneEnabled) return;
    return clientHost?.subscribe(event => {
      if (event.event === 'microphone.mute') void controller.setMicrophoneEnabled(false).catch(() => undefined);
    });
  }, [clientHost, isAndroidClient, sessionActive, controller, state.microphoneEnabled]);
  const nativeAudio = useAndroidAudioRoutes(clientHost, clientInfo?.audioRouting,
    sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required' && state.connection === 'connected');
  useMeetingExitGuard(sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required');
  useMeetingMediaSession(sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required', meetingName || 'Babagan', () => { void leave(); });
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [callAudioVolume, setCallAudioVolume] = useState(100);
  const [sharedAudioVolume, setSharedAudioVolume] = useState(100);
  const [meetingPanel, setMeetingPanel] = useState<MeetingPanel>(null);
  const [membersExpanded, setMembersExpanded] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [signalingConnected, setSignalingConnected] = useState(false);
  const [chatRevision, setChatRevision] = useState(0);
  const [unread, setUnread] = useState(0);
  const chatButton = useRef<HTMLButtonElement>(null);
  const chatVisible = useRef(false);
  chatVisible.current = chatOpen;
  const [quickPanel, setQuickPanel] = useState<'audio' | 'share' | null>(null);
  const [meetingPanelParent, setMeetingPanelParent] = useState<'more' | null>(null);
  const panelPresence = useExitPresence(useMemo(() => meetingPanel === null ? null : {
    panel: meetingPanel, parent: meetingPanelParent
  }, [meetingPanel, meetingPanelParent]), 200);
  const displayedPanel = panelPresence.value?.panel;
  const displayedPanelParent = panelPresence.value?.parent;
  const participantButtonRef = useRef<HTMLButtonElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const statsButtonRef = useRef<HTMLButtonElement>(null);
  const statsOpenerRef = useRef(statsButtonRef);
  const audioSettingsButtonRef = useRef<HTMLButtonElement>(null);
  const shareSettingsButtonRef = useRef<HTMLButtonElement>(null);
  const membersSidebarRef = useRef<HTMLElement>(null);
  const focusMembersOnOpen = useRef(false);
  useEffect(() => {
    if (membersExpanded && focusMembersOnOpen.current) {
      focusMembersOnOpen.current = false;
      membersSidebarRef.current?.focus();
    }
  }, [membersExpanded]);
  const [notice, setNotice] = useState<string>();
  const [online, setOnline] = useState(() => navigator.onLine);
  const [leaving, setLeaving] = useState(false);
  const leaveStarted = useRef(false);
  const {
    authorization: hostAuthorization, authorizedRef: hostAuthorizedRef, authorizeHost,
    refresh: refreshHost, hostIdentity, transferHost, announcement: hostAnnouncement
  } = useMeetingHost(meetingApi, slug, join.participantIdentity,
    sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required', signalingConnected);
  const hostAuthorized = hostAuthorization === 'authorized';
  const wasHost = useRef(false);
  useEffect(() => {
    if (wasHost.current && !hostAuthorized && membersSidebarRef.current) membersSidebarRef.current.scrollTop = 0;
    wasHost.current = hostAuthorized;
  }, [hostAuthorized]);
  const [nativeCaptureConnection] = useState(() => readNativeCaptureConnection());
  const [screenCodec, setScreenCodec] = useState<ScreenShareCodec>(nativeCaptureConnection || isAndroidClient || isWindowsClient ? 'auto' : 'h264');
  const [nativeCaptureEnabled, setNativeCaptureEnabled] = useState(Boolean(nativeCaptureConnection) || isAndroidClient || isWindowsClient);
  const nativeCaptureEnabledRef = useRef(nativeCaptureEnabled);
  const [nativeBrowserFallback, setNativeBrowserFallback] = useState(false);
  const [androidSystemAudioEnabled, setAndroidSystemAudioEnabled] = useState(true);
  const androidSystemAudioRef = useRef(false);
  androidSystemAudioRef.current = Boolean(clientInfo?.systemAudio && androidSystemAudioEnabled);
  const [androidAudioUnavailable, setAndroidAudioUnavailable] = useState<'permission-denied' | 'unsupported' | 'unavailable'>();
  const [screenSourceTransport, setScreenSourceTransport] = useState<ScreenSourceTransport>('p2p');
  const screenSourceTransportRef = useRef<ScreenSourceTransport>('p2p');
  const cfPublisherRef = useRef<CloudflareScreenRecovery | undefined>(undefined);
  const cfRelayRef = useRef<CloudflareTurnFallback | undefined>(undefined);
  const cfRelayRequestedRef = useRef(false);
  const [moqUsingSfu, setMoqUsingSfu] = useState(false);
  const androidSender = isAndroidClient && clientInfo?.androidScreenSender === 1;
  const [selectedEngine, setScreenEncodingEngine] = useState<ScreenEncodingEngine>();
  const [cfBrowserEncoding, setCfBrowserEncoding] = useState(false);
  const windowsCloud = screenSourceTransport !== 'p2p' && !isAndroidClient && Boolean(isWindowsClient || nativeCaptureConnection);
  const windowsMoq = windowsCloud && screenSourceTransport === 'cloudflare-moq';
  const [moqBrowserEncoding, setMoqBrowserEncoding] = useState(false);
  const screenEncodingEngine = windowsCloud
    ? (windowsMoq ? moqBrowserEncoding : cfBrowserEncoding) || screenCodec === 'vp8' || !nativeCaptureEnabled ? 'browser'
      : !windowsMoq && screenCodec === 'auto' ? 'native-hevc-first' : 'native-auto'
    : isAndroidClient && screenCodec === 'vp8' ? 'browser'
    : selectedEngine ?? (androidSender || isWindowsClient || nativeCaptureConnection ? 'native-auto' : 'browser');
  const moqNativeFramesRef = useRef(false);
  moqNativeFramesRef.current = windowsMoq && screenEncodingEngine === 'native-auto';
  const [browserEncodingPreference, setBrowserEncodingPreference] = useState<'hardware' | 'compatible'>('hardware');
  const browserEncodingPreferenceRef = useRef<'hardware' | 'compatible'>('hardware');
  const [projectMediaError, setProjectMediaError] = useState<string>();
  const [screenBitrate, setScreenBitrate] = useState<ScreenShareBitrate>(readScreenBitrate);
  const [screenQuality, setScreenQuality] = useState<ScreenShareQuality>((nativeCaptureConnection || isWindowsClient) && !isAndroidClient ? 'motion' : screenShareDefaultQuality);
  const [screenState, setScreenState] = useState<ScreenShareState>({ status: 'idle' });
  const screenQualityRecorder = useRef<ScreenShareQualityRecorder | undefined>(undefined);
  const screenPlaybackRef = useRef<HTMLVideoElement>(null);
  const screenPublishOptions = useRef<ScreenSharePublishOptions | undefined>(undefined);
  const screenShareRef = useRef<ReturnType<typeof createScreenShareController> | undefined>(undefined);
  const [viewerCount, setViewerCount] = useState(0);
  const [viewerTransportPreference, setViewerTransportPreference] = useState<ViewerTransportPreference>(() =>
    readViewerTransportPreference()
  );
  const viewerTransportPreferenceRef = useRef(viewerTransportPreference);
  const [screenShareTurnProvider, setScreenShareTurnProvider] = useState<ScreenShareTurnProviderPreference>(() =>
    readScreenShareTurnProviderPreference()
  );
  const screenTurnProviderPreferenceRef = useRef(screenShareTurnProvider);
  const [availableScreenTurnProviders, setAvailableScreenTurnProviders] = useState<readonly P2pTurnProvider[]>(['coturn']);
  const availableScreenTurnProvidersRef = useRef<readonly P2pTurnProvider[]>(availableScreenTurnProviders);
  const viewerSharerIdentityRef = useRef<string | undefined>(undefined);
  const signalingRef = useRef<P2pSignalingClient | undefined>(undefined);
  const viewerRosterRef = useRef<Peer[]>([]);
  const soleRemoteRef = useRef<string | undefined>(undefined);
  const remoteMembers = state.participants.filter(member => !member.isLocal);
  soleRemoteRef.current = state.connection === 'connected' && remoteMembers.length === 1 ? remoteMembers[0].identity : undefined;
  const [remoteHost] = useState(() => new RemoteControlHost(() => {
    const { host, info } = getClientSnapshot();
    return host?.platform === 'windows' && info?.remoteControl ? host : undefined;
  }, identity => viewerRosterRef.current.find(peer => peer.identity === identity)?.nickname));
  const viewerP2pRef = useRef<P2pViewerController | undefined>(undefined);
  const remoteControlRetry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [remoteControlRecovering, setRemoteControlRecovering] = useState(false);
  const cancelRemoteControlRetry = useCallback(() => {
    clearTimeout(remoteControlRetry.current);
    remoteControlRetry.current = undefined;
    setRemoteControlRecovering(false);
  }, []);
  const [remoteViewer] = useState(() => new RemoteControlViewer({
    onTransportLost: peer => {
      const controller = viewerP2pRef.current;
      if (!controller || controller.getState() !== 'p2p' || remoteControlRetry.current !== undefined || document.hidden) return;
      setRemoteControlRecovering(true);
      remoteControlRetry.current = setTimeout(() => {
        cancelRemoteControlRetry();
        if (viewerP2pRef.current === controller && controller.getState() === 'p2p' && !document.hidden) {
          controller.recoverControlLink(peer);
        }
      }, REMOTE_CONTROL_RETRY_DELAY_MS);
    }
  }));
  const remoteHostStatus = useSyncExternalStore(remoteHost.subscribe, remoteHost.getSnapshot);
  const remoteViewerStatus = useSyncExternalStore(remoteViewer.subscribe, remoteViewer.getSnapshot);
  useEffect(() => { viewerP2pRef.current?.controlPlayoutChanged(); }, [remoteViewerStatus?.phase]);
  useRemoteCursorResetAck(remoteViewer);
  const watchingRemoteControl = Boolean(remoteHostStatus || remoteViewerStatus?.phase === 'active' || remoteViewerStatus?.phase === 'requesting');
  useEffect(() => {
    if (watchingRemoteControl) return signalingRef.current?.watchRemoteLiveness();
  }, [watchingRemoteControl]);
  useEffect(() => {
    if (remoteViewerStatus?.phase === 'active' && document.hidden) remoteViewer.stop();
  }, [remoteViewer, remoteViewerStatus?.phase]);
  useEffect(() => {
    const hide = () => {
      if (document.hidden && remoteViewer.getSnapshot()?.phase === 'active') remoteViewer.stop();
    };
    const revoke = () => { cancelRemoteControlRetry(); remoteHost.stop(); remoteViewer.stop(); };
    window.addEventListener('pagehide', revoke);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', revoke);
      document.removeEventListener('visibilitychange', hide);
      revoke();
    };
  }, [cancelRemoteControlRetry, remoteHost, remoteViewer]);
  const p2pShareRef = useRef<P2pShareController | undefined>(undefined);
  const p2pShareUnsubscribeRef = useRef<(() => void) | undefined>(undefined);
  const [shareViewerStates, setShareViewerStates] = useState<ReadonlyMap<string, ViewerSessionState>>(() => new Map());
  const [shareViewerTurnProviders, setShareViewerTurnProviders] = useState<ReadonlyMap<string, P2pTurnProvider>>(() => new Map());
  const hybridShareRef = useRef<HybridScreenSharePublisher | undefined>(undefined);
  const publishAbortRef = useRef<AbortController | undefined>(undefined);
  const sfuStreamRef = useRef<MediaStream | undefined>(undefined);
  const [screenStats, setScreenStats] = useState<WebRtcStatsSnapshot>();
  const [actualScreenVideo, setActualScreenVideo] = useState<ScreenShareActualVideo>();
  const [moqStats, setMoqStats] = useState<MoqStatsSnapshot>();
  const [projectReceiverStats, setProjectReceiverStats] = useState<ProjectStats>();
  const [encodingDiagnostics, setEncodingDiagnostics] = useState<ReadonlyMap<string, P2pEncodingDiagnostics>>(() => new Map());
  const [systemAudioDecision, setSystemAudioDecision] = useState<{ displaySurface: string }>();
  const audioDecisionPresence = useExitPresence(systemAudioDecision ?? null, 200);
  const systemAudioDecisionResolver = useRef<((choice: UnrestrictedSystemAudioChoice) => void) | undefined>(undefined);
  const requestMeetingIceServers = useCallback(async (
    requestedProvider: RequestedIceTurnProvider = 'auto'
  ): Promise<P2pIceServerConfiguration> => {
    const path = requestedProvider === 'auto'
      ? `/meetings/${encodeURIComponent(slug)}/ice-servers`
      : `/meetings/${encodeURIComponent(slug)}/ice-servers?turnProvider=${encodeURIComponent(requestedProvider)}`;
    const configuration = normalizeP2pIceServerConfiguration(await apiRequest<P2pIceServerConfiguration>(
      path,
      IceServersResponseSchema,
      { signal: AbortSignal.timeout(15000) }
    ));
    const availableTurnProviders = configuration.availableTurnProviders ?? [configuration.turnProvider];
    availableScreenTurnProvidersRef.current = availableTurnProviders;
    setAvailableScreenTurnProviders(availableTurnProviders);
    return configuration;
  }, [slug]);
  const fetchCfIce = useCallback(async () => (await requestMeetingIceServers('coturn')).iceServers, [requestMeetingIceServers]);
  const cf = useCloudflareScreen(slug, join.participantIdentity, fetchCfIce);
  const hasRelayVideo = useCallback(() =>
    cfRelayRequestedRef.current && viewerP2pRef.current?.hasRecentVideo() === true, []);
  const moq = useScreenMoq(slug, join.participantIdentity,
    sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required', hasRelayVideo);
  const { publish: publishMoq, stop: stopMoq, getStatsSession: getMoqStatsSession, withdrawRemote: withdrawMoq, getProgress: getMoqProgress } = moq;
  const moqViewerTransport = moq.viewerTransport;
  const moqSharerRef = useRef<string | undefined>(undefined);
  moqSharerRef.current = moq.remote?.sharerIdentity;
  const cloudSharer = cf.sourceIdentity ?? moq.remote?.sharerIdentity;
  const [cfReadyStream, setCfReadyStream] = useState<MediaStream>();
  const cfRef = useRef(cf); cfRef.current = cf;
  const chooseUnrestrictedSystemAudio = useCallback((context: { displaySurface: string }) => new Promise<UnrestrictedSystemAudioChoice>((resolve) => {
    systemAudioDecisionResolver.current = resolve;
    setSystemAudioDecision(context);
  }), []);
  const resolveSystemAudioDecision = useCallback((choice: UnrestrictedSystemAudioChoice) => {
    const resolve = systemAudioDecisionResolver.current;
    systemAudioDecisionResolver.current = undefined;
    setSystemAudioDecision(undefined);
    resolve?.(choice);
  }, []);
  const createShareController = useCallback((deps: {
    onViewerFallback: (identity: string) => void;
    onAllViewersClosed: () => void;
  }, relayOnly = false): P2pShareController => {
    const relayOwner = cfRelayRef.current;
    let share: P2pShareController;
    if (shareControllerFactory) {
      share = shareControllerFactory({
        ...deps
      });
    } else {
      const signaling = signalingRef.current;
      if (!signaling) throw new Error('P2P signaling is not connected.');
      const { host, info } = getClientSnapshot();
      share = createP2pShareController({
        slug,
        signaling,
        fetchIceServers: async () => {
          const configuration = await requestMeetingIceServers(relayOnly ? 'coturn' : screenTurnProviderPreferenceRef.current);
          if (relayOnly && cfRelayRef.current !== relayOwner) throw new Error('Temporary screen relay stopped.');
          return configuration;
        },
        ...(relayOnly ? { iceTransportPolicy: 'relay', icePolicyReason: 'cloudflare-recovery' } : {}),
        ...(!relayOnly && host?.platform === 'windows' && info?.remoteControl
          ? { attachRemoteControl: (identity, channel, pc, track, motion) => remoteHost.attach(identity, channel, pc, track, motion),
              attachNativeRemoteControl: (identity, control, track) => remoteHost.attachTransport(identity, control, track),
              isRemoteControlEngaged: remoteHost.isEngagedOn }
          : {}),
        ...deps
      });
    }
    p2pShareUnsubscribeRef.current?.();
    p2pShareUnsubscribeRef.current = share.subscribe((states) => {
      setShareViewerStates(new Map(states));
      setShareViewerTurnProviders(new Map(share.getViewerTurnProviders?.() ?? []));
      p2pStats.observeShareStates(states);
    });
    return share;
  }, [p2pStats, remoteHost, requestMeetingIceServers, shareControllerFactory, slug]);
  const screenShare = useMemo(() => createScreenShareController({
    requestGrant: () => hostAuthorizedRef.current
      ? meetingApi.grantShare(slug, join.participantIdentity)
      : meetingApi.verifyParticipantShare(slug),
    releaseGrant: () => meetingApi.releaseOwnShare(slug),
    getDisplayMedia: getDisplayMedia ?? (async (constraints, signal) => {
      if (clientHost?.platform === 'android') {
        setAndroidAudioUnavailable(undefined);
        return captureAndroidScreen(clientHost, { ...constraints, audio: androidSystemAudioRef.current }, {
          signal, maxFrameRate: androidMaxFrameRateRef.current, onSystemAudioUnavailable: setAndroidAudioUnavailable,
          nativeSender: getClientSnapshot().info?.androidScreenSender === 1
        });
      }
      if (nativeDisplayPicker && clientHost) return captureWindowsPickerScreen(clientHost, constraints, {
        signal, nvencFrames: moqNativeFramesRef.current
      });
      if (nativeCaptureEnabledRef.current && nativeDisplayConsent && clientHost) {
        const stream = await captureWindowsScreen(clientHost, constraints, { signal });
        if (stream) return stream;
        setNativeBrowserFallback(true);
      } else if (nativeCaptureEnabledRef.current && nativeCaptureConnection) {
        return captureNativeScreen(nativeCaptureConnection, constraints, {
          signal,
          onBrowserFallback: () => {
            nativeCaptureEnabledRef.current = false;
            setNativeCaptureEnabled(false);
            setNativeBrowserFallback(true);
          }
        });
      }
      if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') return Promise.reject(new ClientHostError('unsupported', 'Browser screen capture is unavailable.'));
      return navigator.mediaDevices.getDisplayMedia(constraints);
    }),
    ...(supportsOwnAudioRestriction ? { supportsOwnAudioRestriction } : {}),
    chooseUnrestrictedSystemAudio,
    cancelPendingCapture: () => resolveSystemAudioDecision('cancel'),
    publisher: {
      publish: async (stream, options) => {
        const startup = new AbortController();
        publishAbortRef.current = startup;
        options = { ...options, encodingPreference: browserEncodingPreferenceRef.current };
        screenPublishOptions.current = options;
        const preview = androidPreviewFor(stream);
        if (preview && screenSourceTransportRef.current !== 'p2p') {
          await abortableCapture(() => preview.requireRaw(true), startup.signal);
          startup.signal.throwIfAborted();
        }
        if (screenSourceTransportRef.current !== 'p2p') {
          cfRelayRef.current = new CloudflareTurnFallback({ stream, options,
            createController: () => {
              const share = createShareController({ onViewerFallback: () => {}, onAllViewersClosed: () => {} }, true);
              p2pShareRef.current = share;
              return share;
            }
          });
          const publishSfu = async () => {
            startup.signal.throwIfAborted();
            if (screenSourceTransportRef.current === 'cloudflare-moq') setMoqUsingSfu(true);
            const session = cfRef.current.createSession(); cfPublisherRef.current = session;
            await session.publish(stream, { ...options, preferCloudflareHevc: !isAndroidClient }, browserEncodingPreferenceRef.current);
          };
          if (screenSourceTransportRef.current === 'cloudflare-moq') {
            await publishMoq(stream, options, cfRef.current.available ? publishSfu : undefined);
          } else await publishSfu();
          return;
        }
        const hybrid = new HybridScreenSharePublisher({
          sfuPublisher: {
            // LiveKit stops tracks on unpublish; publish clones so cancelling
            // the fallback track mid-share can never end the P2P source.
            publish: async (s, o) => {
              const cloned = cloneShareStream(s);
              sfuStreamRef.current = cloned;
              try {
                await controller.publishScreenShare(cloned, o);
              } catch (error) {
                if (sfuStreamRef.current === cloned) sfuStreamRef.current = undefined;
                for (const track of cloned.getTracks()) track.stop();
                throw error;
              }
            },
            release: async () => {
              const cloned = sfuStreamRef.current;
              sfuStreamRef.current = undefined;
              if (cloned) {
                try { await controller.releaseScreenShare(cloned); }
                finally { for (const track of cloned.getTracks()) track.stop(); }
              }
            }
          },
          getViewers: () => viewerRosterRef.current,
          createShareController,
          onControllerCreated: (share) => { p2pShareRef.current = share; },
          onViewerStatesChanged: setShareViewerStates
        });
        hybridShareRef.current = hybrid;
        await abortableCapture(() => hybrid.publish(stream, options), startup.signal);
      },
      cancelPendingPublish: () => {
        publishAbortRef.current?.abort();
        // close() stops cloned tracks and the peer synchronously. release()
        // joins the same cleanup even if the allocation arrives after stop.
        void cfPublisherRef.current?.close().catch(() => undefined);
        void stopMoq();
      },
      release: async (stream) => {
        publishAbortRef.current = undefined;
        remoteHost.stop();
        screenPublishOptions.current = undefined;
        const cfSession = cfPublisherRef.current; cfPublisherRef.current = undefined;
        const relay = cfRelayRef.current; cfRelayRef.current = undefined;
        setMoqUsingSfu(false);
        cfRef.current.reset();
        await Promise.all([cfSession?.close(), relay?.close(), stopMoq()]);
        const hybrid = hybridShareRef.current;
        hybridShareRef.current = undefined;
        p2pShareUnsubscribeRef.current?.();
        p2pShareUnsubscribeRef.current = undefined;
        setShareViewerStates(new Map());
        setShareViewerTurnProviders(new Map());
        setEncodingDiagnostics(new Map());
        p2pShareRef.current = undefined;
        if (hybrid) await hybrid.release(stream);
      }
    }
  }), [chooseUnrestrictedSystemAudio, resolveSystemAudioDecision, controller, createShareController, getDisplayMedia, join.participantIdentity, meetingApi, slug, supportsOwnAudioRestriction, nativeCaptureConnection, nativeDisplayConsent, nativeDisplayPicker, clientHost, isAndroidClient, publishMoq, stopMoq, remoteHost]);

  useEffect(() => { screenShareRef.current = screenShare; }, [screenShare]);
  useEffect(() => {
    if (moq.publisherFailed && screenSourceTransportRef.current === 'cloudflare-moq') void screenShare.stop();
  }, [moq.publisherFailed, screenShare]);
  // Quality, roster, network recovery and stop/start never raise the chosen cap.

  const [viewerP2pState, setViewerP2pState] = useState<ViewerP2pState>('idle');
  const [improvingViewerRoute, setImprovingViewerRoute] = useState(false);
  const [viewerTurnProvider, setViewerTurnProvider] = useState<P2pTurnProvider>();
  const pendingFallbackCompletionRef = useRef<(() => void) | undefined>(undefined);
  const [fallbackP2pStream, setFallbackP2pStream] = useState<MediaStream>();

  useEffect(() => {
    let cancelled = false;
    let iceConfiguration: P2pIceServerConfiguration | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let iceRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    let missingSharerTimer: ReturnType<typeof setTimeout> | undefined;
    let missingSharerIdentity: string | undefined;
    let signalingAvailable = false;
    const reconnectingPeers = new Set<string>();
    const cloudSource = () => cfRef.current.sourceIdentityRef.current ?? moqSharerRef.current;
    const syncViewerControl = () => {
      const sharer = viewerSharerIdentityRef.current;
      remoteViewer.setSignalingAvailable(signalingAvailable && (sharer === undefined || !reconnectingPeers.has(sharer)));
    };
    const cancelMissingSharer = () => {
      if (missingSharerTimer !== undefined) clearTimeout(missingSharerTimer);
      missingSharerTimer = undefined;
      missingSharerIdentity = undefined;
    };
    const closeMissingSharer = (identity: string) => {
      cancelMissingSharer();
      if (viewerP2pRef.current?.getSharerIdentity() !== identity) return;
      viewerSharerIdentityRef.current = undefined;
      viewerP2pRef.current.close();
      viewerP2pRef.current = undefined;
      setViewerTurnProvider(undefined);
      pendingFallbackCompletionRef.current = undefined;
      setFallbackP2pStream(undefined);
      void controller.setRemoteScreenShareSubscribed(viewerTransportPreferenceRef.current === 'sfu').catch(() => undefined);
    };
    const observeMissingSharer = (identity: string) => {
      const viewer = viewerP2pRef.current;
      if (viewer?.getSharerIdentity() !== identity) return;
      // peer-left is WebSocket presence, not a release of the screen-share lock.
      // Keep existing media through a bounded signaling reconnect window.
      if (!viewer.getStream()) { closeMissingSharer(identity); return; }
      if (missingSharerIdentity === identity) return;
      cancelMissingSharer();
      missingSharerIdentity = identity;
      missingSharerTimer = setTimeout(() => closeMissingSharer(identity), P2P_ICE_NEGOTIATION_MAX_MS);
    };

    // A revoked/expired session cannot recover by polling. Keep this scoped
    // to the join effect so a fresh join can fetch credentials again.
    let terminalIceError: ApiRequestError | undefined;
    type ViewerSignal = { sequence: number } & (
      | { type: 'offer'; from: string; sdp: string; generation?: string; turnProvider?: P2pTurnProvider }
      | { type: 'ice'; from: string; candidate: string | null; generation?: string }
    );
    /** Viewer signaling received while ICE credentials are in flight. */
    const pendingViewerSignals: ViewerSignal[] = [];
    let viewerSignalTail = Promise.resolve();
    let viewerSignalSequence = 0;
    let retiredViewerSignalsThrough = 0;
    let acceptedViewerOffer: Pick<ViewerSignal, 'from' | 'generation' | 'sequence'> | undefined;
    const iceServersFetches = new Map<P2pTurnProvider, Promise<boolean>>();
    let latestViewerIceRequestToken = 0;
    let blockedViewerSignalProvider: RequestedIceTurnProvider | undefined;
    const isCurrentViewerSignal = (signal: ViewerSignal) => !cancelled && !terminalIceError && signal.sequence > retiredViewerSignalsThrough;
    const retireViewerSignals = () => {
      // A released share cannot be revived by an offer waiting for credentials.
      retiredViewerSignalsThrough = viewerSignalSequence;
      pendingViewerSignals.length = 0;
      acceptedViewerOffer = undefined;
      blockedViewerSignalProvider = undefined;
      viewerSignalTail = Promise.resolve();
    };
    const configurationMatchesRequest = (
      configuration: P2pIceServerConfiguration,
      requestedProvider: RequestedIceTurnProvider
    ): boolean => requestedProvider === 'auto' || configuration.turnProvider === requestedProvider;
    const applyIceConfiguration = (configuration: P2pIceServerConfiguration): void => {
      iceConfiguration = configuration;
      viewerP2pRef.current?.updateIceServers(configuration.iceServers, configuration.turnProvider);
      scheduleIceRefresh(configuration);
    };
    const fetchAndApplyIceServers = (requestedProvider: RequestedIceTurnProvider = 'auto'): Promise<boolean> => {
      if (terminalIceError) return Promise.reject(terminalIceError);
      // Auto and an offer naming coturn resolve to the same provider. Share
      // the apply operation as well as the HTTP request across those callers.
      const provider = requestedProvider === 'auto' ? 'coturn' : requestedProvider;
      const inFlight = iceServersFetches.get(provider);
      if (inFlight) return inFlight;
      const requestToken = ++latestViewerIceRequestToken;
      const fetchPromise = requestMeetingIceServers(requestedProvider).then(fresh => {
        if (!configurationMatchesRequest(fresh, provider)) {
          throw new Error(`Requested ${provider} ICE configuration but received ${fresh.turnProvider}.`);
        }
        if (cancelled || terminalIceError || requestToken !== latestViewerIceRequestToken) return false;
        applyIceConfiguration(fresh);
        return true;
      }).catch((error: unknown) => {
        if (error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status)) {
          terminalIceError = error;
          if (retryTimer !== undefined) clearTimeout(retryTimer);
          if (iceRefreshTimer !== undefined) clearTimeout(iceRefreshTimer);
          retryTimer = undefined;
          iceRefreshTimer = undefined;
          pendingViewerSignals.length = 0;
        }
        throw error;
      }).finally(() => {
        iceServersFetches.delete(provider);
      });
      iceServersFetches.set(provider, fetchPromise);
      return fetchPromise;
    };
    const queuePendingViewerSignals = (): void => {
      const queued = pendingViewerSignals.splice(0);
      for (const pending of queued) dispatchViewerSignal(pending);
    };
    const scheduleIceServersRetry = (requestedProvider: RequestedIceTurnProvider = 'auto'): void => {
      if (cancelled || terminalIceError) return;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        fetchIceServersWithRetry(requestedProvider);
      }, 2_000);
    };
    const refreshViewerIceServers = (requestedProvider: RequestedIceTurnProvider = iceConfiguration?.turnProvider ?? 'auto'): void => {
      void fetchAndApplyIceServers(requestedProvider).catch(() => {
        if (cancelled || terminalIceError) return;
        iceRefreshTimer = setTimeout(() => {
          iceRefreshTimer = undefined;
          refreshViewerIceServers(requestedProvider);
        }, 2_000);
      });
    };
    const scheduleIceRefresh = (configuration: P2pIceServerConfiguration): void => {
      if (iceRefreshTimer !== undefined) clearTimeout(iceRefreshTimer);
      iceRefreshTimer = undefined;
      if (configuration.turnCredentialsExpiresAt === undefined) return;
      const delay = Math.max(1_000, (configuration.turnCredentialsExpiresAt - Date.now() / 1_000 - 60) * 1_000);
      iceRefreshTimer = setTimeout(() => {
        iceRefreshTimer = undefined;
        refreshViewerIceServers(configuration.turnProvider);
      }, delay);
    };
    const ensureController = (): P2pViewerController | undefined => {
      if (iceConfiguration === undefined) return undefined;
      if (viewerP2pRef.current === undefined) {
        const platform = getClientSnapshot().host?.platform;
        const androidBrowser = /\bAndroid\b/i.test(navigator.userAgent);
        const viewerController = new P2pViewerController(signaling, iceConfiguration.iceServers, {
          getPlaybackElement: () => screenPlaybackRef.current,
          preferEfficientAv1: androidBrowser,
          preserveScreenAudioSync: platform === 'android' || (!platform && androidBrowser),
          preferHevcDataChannel: platform === 'windows',
          attachRemoteControl: (channel, pc, getStream, options) => remoteViewer.attach(channel, pc, getStream, options),
          isRemoteControlEngaged: remoteViewer.isEngagedOn,
          isRemoteControlActive: remoteViewer.isActiveOn,
          onProjectMediaError: setProjectMediaError,
          iceTransportPolicy: cloudSource() ? 'relay' : viewerTransportPreferenceToIcePolicy(viewerTransportPreferenceRef.current),
          icePolicyReason: cloudSource() ? 'cloudflare-recovery' : undefined,
          turnProvider: iceConfiguration.turnProvider,
          onFallbackRequested: (complete) => {
            if (cloudSource()) return;
            pendingFallbackCompletionRef.current = complete;
            setFallbackP2pStream(viewerP2pRef.current?.getStream() ?? undefined);
            // Keep the P2P PC alive until ScreenStage confirms that the
            // re-subscribed LiveKit source has rendered its first frame.
            void controller.setRemoteScreenShareSubscribed(true).catch(() => undefined);
          }
        });
        viewerP2pRef.current = viewerController;
        viewerController.subscribe((state) => {
          if (!cancelled) {
            setViewerP2pState(state);
            setImprovingViewerRoute(viewerController.isImprovingRoute());
            setViewerTurnProvider(viewerController.getTurnProvider());
          }
          p2pStats.observeViewerState(state);
        });
      }
      return viewerP2pRef.current;
    };
    const dispatchViewerSignal = (signal: ViewerSignal): void => {
      if ((cloudSource() && !cfRelayRequestedRef.current) || !isCurrentViewerSignal(signal)) return;
      viewerSignalTail = viewerSignalTail.then(async () => {
        if ((cloudSource() && (!cfRelayRequestedRef.current || signal.from !== cloudSource()))
          || !isCurrentViewerSignal(signal)) return;
        if (acceptedViewerOffer && signal.sequence < acceptedViewerOffer.sequence) {
          // A credential retry can replay signaling after a newer offer. Only
          // explicitly matched ICE can be attributed to the current offer.
          if (signal.type !== 'ice' || signal.generation === undefined
            || signal.from !== acceptedViewerOffer.from || signal.generation !== acceptedViewerOffer.generation) return;
        }
        if (blockedViewerSignalProvider !== undefined && signal.type === 'ice') {
          pendingViewerSignals.push(signal);
          return;
        }
        if (signal.type === 'offer') {
          viewerSharerIdentityRef.current = signal.from;
          syncViewerControl();
          if (!cloudSource() && viewerTransportPreferenceRef.current === 'sfu') {
            signaling.sendScreenTransport('sfu');
            return;
          }
          const requestedProvider: RequestedIceTurnProvider = signal.turnProvider ?? 'coturn';
          const shouldRefreshIceServers = signal.turnProvider !== undefined
            ? iceConfiguration === undefined
              || iceConfiguration.turnProvider !== requestedProvider
              || iceConfigurationExpiresSoon(iceConfiguration)
            : iceConfiguration !== undefined
              && (iceConfiguration.turnProvider !== requestedProvider
                || iceConfigurationExpiresSoon(iceConfiguration));
          // A fresh offer may arrive long after page load. Refresh ICE
          // credentials when the cached TURN ones are about to expire:
          // gathering with expired credentials silently yields no relay
          // candidates, which strands asymmetric NAT pairs on the SFU even
          // though the sharer's fresh session could relay.
          if (shouldRefreshIceServers && !hasIceRestartSdp(signal.sdp, 'probe')) {
            try {
              const applied = await fetchAndApplyIceServers(requestedProvider);
              if (!isCurrentViewerSignal(signal)) return;
              if (!applied && (iceConfiguration === undefined
                || !configurationMatchesRequest(iceConfiguration, requestedProvider))) {
                blockedViewerSignalProvider = requestedProvider;
                pendingViewerSignals.push(signal);
                scheduleIceServersRetry(requestedProvider);
                return;
              }
            } catch {
              if (!isCurrentViewerSignal(signal)) return;
              blockedViewerSignalProvider = requestedProvider;
              pendingViewerSignals.push(signal);
              scheduleIceServersRetry(requestedProvider);
              return;
            }
          }
          if (iceConfiguration === undefined || !configurationMatchesRequest(iceConfiguration, requestedProvider)) {
            blockedViewerSignalProvider = requestedProvider;
            pendingViewerSignals.push(signal);
            if (signal.turnProvider !== undefined) scheduleIceServersRetry(requestedProvider);
            return;
          }
          blockedViewerSignalProvider = undefined;
          if (cancelled) return;
        }
        if (iceConfiguration === undefined) {
          pendingViewerSignals.push(signal);
          return;
        }
        const viewerController = ensureController();
        if (viewerController === undefined) return;
        if (signal.type === 'offer') {
          acceptedViewerOffer = { from: signal.from, generation: signal.generation, sequence: signal.sequence };
          await viewerController.acceptOffer(signal.from, signal.sdp, signal.generation);
        } else {
          await viewerController.handleIce(signal.from, signal.candidate, signal.generation);
        }
      }).catch(() => undefined);
    };
    // The credentials fetch gates P2P acceptance: without ICE servers the
    // viewer can never complete a peer connection and would silently drop
    // offers. Fetch with a bounded retry instead of once at page load — a
    // single transient failure must not permanently disable P2P for this
    // viewer, which is exactly what made "when I share, the others cannot
    // P2P" while their own shares worked (the sharer fetches credentials
    // fresh at share time).
    const fetchIceServersWithRetry = (requestedProvider: RequestedIceTurnProvider = 'auto'): void => {
      void fetchAndApplyIceServers(requestedProvider).then((applied) => {
        if (cancelled || !applied) return;
        const activeIceConfiguration = iceConfiguration;
        if (blockedViewerSignalProvider !== undefined
          && (activeIceConfiguration === undefined
            || !configurationMatchesRequest(activeIceConfiguration, blockedViewerSignalProvider))) return;
        blockedViewerSignalProvider = undefined;
        ensureController();
        queuePendingViewerSignals();
      }).catch(() => {
        if (cancelled) return;
        if (requestedProvider === 'auto' && blockedViewerSignalProvider !== undefined) return;
        scheduleIceServersRetry(requestedProvider);
      });
    };
    fetchIceServersWithRetry();
    const signaling = (createSignalingClient ?? createP2pSignalingClient)(slug, join.participantIdentity, {
      onOffer: (from, sdp, generation, turnProvider) => {
        if (missingSharerIdentity === from) cancelMissingSharer();
        dispatchViewerSignal({ type: 'offer', from, sdp, generation, turnProvider, sequence: ++viewerSignalSequence });
      },
      // While we are the sharer, answers/ice/bye belong to the share session.
      onAnswer: (from, sdp, generation) => { void p2pShareRef.current?.handleAnswer(from, sdp, generation); },
      onIce: (from, candidate, generation) => {
        const share = p2pShareRef.current;
        if (share) {
          void share.handleIce(from, candidate, generation);
          return;
        }
        dispatchViewerSignal({ type: 'ice', from, candidate, generation, sequence: ++viewerSignalSequence });
      },
      onMediaReady: (from, generation) => {
        p2pShareRef.current?.handleMediaReady(from, generation);
      },
      onHandover: (from, handover) => {
        p2pShareRef.current?.handleHandover?.(from, handover);
      },
      onDirectProbe: (from, generation) => viewerP2pRef.current?.handleDirectProbe(from, generation),
      onScreenTransport: (from, transport) => {
        if (cfRelayRef.current) {
          const peers = viewerRosterRef.current;
          // A working TURN viewer can reassert demand while retrying MoQ.
          // Do not tear down their screen or restart a healthy multi-viewer share.
          const onTurn = p2pShareRef.current?.getViewerStates().get(from) === 'turn';
          moqViewerTransport(from, onTurn ? 'sfu' : transport, soleRemoteRef.current === from && peers.length === 1 && peers[0].identity === from);
          if (transport === 'peer') void cfRelayRef.current?.request(from);
          else cfRelayRef.current?.release(from);
          return;
        }
        void hybridShareRef.current?.setViewerScreenTransport(from, transport).catch(() => setNotice(t('room.shareFailed')));
      },
      onRetry: (from, restartGeneration, route) => {
        // While we are the sharer, a retry request belongs to the share
        // session; as a viewer the request would be our own button's echo
        // (which the server forwards only to the sharer anyway).
        if (route && restartGeneration) p2pShareRef.current?.handleRetry(from, restartGeneration, route);
        else if (restartGeneration === undefined) p2pShareRef.current?.handleRetry(from);
        else p2pShareRef.current?.handleRetry(from, restartGeneration);
      },
      onBye: (from, reason) => {
        if (missingSharerIdentity === from) cancelMissingSharer();
        const share = p2pShareRef.current;
        if (share) {
          cfRelayRef.current?.release(from);
          hybridShareRef.current?.handleViewerBye(from, reason);
          return;
        }
        viewerP2pRef.current?.close();
        viewerP2pRef.current = undefined;
        setViewerTurnProvider(undefined);
        pendingFallbackCompletionRef.current = undefined;
        setFallbackP2pStream(undefined);
        void controller.setRemoteScreenShareSubscribed(viewerTransportPreferenceRef.current === 'sfu').catch(() => undefined);
      },
      onScreenSfu: (publication) => {
        const previousSharer = cfRef.current.sourceIdentityRef.current;
        cfRef.current.announce(publication);
        if (publication) {
          withdrawMoq();
          cancelMissingSharer();
          retireViewerSignals();
          pendingFallbackCompletionRef.current = undefined;
          if (previousSharer !== publication.sharerIdentity) {
            cfRelayRequestedRef.current = false;
            viewerSharerIdentityRef.current = undefined;
            viewerP2pRef.current?.close(); viewerP2pRef.current = undefined;
            setViewerTurnProvider(undefined);
            setViewerP2pState('idle'); setFallbackP2pStream(undefined);
          }
          void controller.setRemoteScreenShareSubscribed(false).catch(() => undefined);
        }
      },
      onShareGone: (sharerIdentity) => {
        if (!sharerIdentity || sharerIdentity === moqSharerRef.current) moqSharerRef.current = undefined;
        withdrawMoq(sharerIdentity);
        cancelMissingSharer();
        retireViewerSignals();
        cfRelayRequestedRef.current = false;
        cfRef.current.reset();
        viewerSharerIdentityRef.current = undefined;
        viewerP2pRef.current?.close();
        viewerP2pRef.current = undefined;
        setViewerTurnProvider(undefined);
        pendingFallbackCompletionRef.current = undefined;
        setFallbackP2pStream(undefined);
        void controller.setRemoteScreenShareSubscribed(viewerTransportPreferenceRef.current === 'sfu').catch(() => undefined);
        // A replacement publisher may be starting while retiring its old viewer.
        // Unscoped messages also cover meeting end and older servers.
        if ((!sharerIdentity || sharerIdentity === join.participantIdentity)
          && screenShareRef.current?.getState().status !== 'idle') {
          void screenShareRef.current?.stop();
        }
      },
      onHostChanged: refreshHost,
      onChatChanged: () => {
        if (chatVisible.current) setChatRevision(n => n + 1);
        else setUnread(n => Math.min(100, n + 1));
      },
      onWelcome: (peers) => {
        if (meetingApi.getHostState) refreshHost();
        setSignalingConnected(true);
        if (chatVisible.current) setChatRevision(n => n + 1);
        if (peers.some(peer => peer.identity === missingSharerIdentity)) cancelMissingSharer();
        if (cfRelayRequestedRef.current) signaling.sendScreenTransport('peer');
        else if (!cloudSource() && viewerTransportPreferenceRef.current === 'sfu') signaling.sendScreenTransport('sfu');
        const previous = viewerRosterRef.current;
        viewerRosterRef.current = peers;
        signalingAvailable = true;
        remoteHost.setSignalingAvailable(true);
        syncViewerControl();
        setViewerCount(peers.length);
        // A welcome replaces the roster wholesale; identities missing from the
        // fresh list are no longer in the room (server restart / disconnect
        // window). Prune their share sessions and, if the P2P sharer vanished,
        // the viewer session too — no ghost P2P sessions, no SFU published for
        // viewers that are gone.
        for (const gone of previous) {
          if (!peers.some((peer) => peer.identity === gone.identity)) {
            cfRelayRef.current?.release(gone.identity);
            hybridShareRef.current?.viewerLeft(gone.identity);
            reconnectingPeers.delete(gone.identity);
            remoteHost.setPeerSignalingAvailable(gone.identity, true);
            observeMissingSharer(gone.identity);
          }
        }
        hybridShareRef.current?.viewerRosterChanged(true);
      },
      onDisconnected: () => {
        setSignalingConnected(false);
        signalingAvailable = false;
        cancelRemoteControlRetry();
        remoteHost.setSignalingAvailable(false);
        syncViewerControl();
      },
      onPeerNetwork: (identity, network) => {
        if (network === 'reconnecting') reconnectingPeers.add(identity);
        else reconnectingPeers.delete(identity);
        remoteHost.setPeerSignalingAvailable(identity, network === 'resumed');
        if (viewerSharerIdentityRef.current === identity) {
          if (network === 'reconnecting') cancelRemoteControlRetry();
          syncViewerControl();
        }
        if (network === 'resumed') hybridShareRef.current?.viewerRosterChanged(true);
      },
      onPeerJoined: (peer) => {
        if (peer.identity === missingSharerIdentity) cancelMissingSharer();
        const roster = viewerRosterRef.current;
        if (!roster.some((existing) => existing.identity === peer.identity)) {
          viewerRosterRef.current = [...roster, peer];
          setViewerCount(roster.length + 1);
        }
        hybridShareRef.current?.viewerRosterChanged();
      },
      onPeerLeft: ({ identity }) => {
        if (viewerSharerIdentityRef.current === identity) remoteViewer.stop();
        cfRelayRef.current?.release(identity);
        viewerRosterRef.current = viewerRosterRef.current.filter((peer) => peer.identity !== identity);
        setViewerCount(viewerRosterRef.current.length);
        hybridShareRef.current?.viewerLeft(identity);
        reconnectingPeers.delete(identity);
        remoteHost.setPeerSignalingAvailable(identity, true);
        observeMissingSharer(identity);
      },
      onError: () => undefined
    });
    signalingRef.current = signaling;
    // Connect the signaling channel immediately, in parallel with the
    // credentials fetch: being in the sharer's roster early matters more than
    // waiting for the fetch, and offers are queued until credentials arrive.
    void signaling.connect().catch(() => undefined);
    return () => {
      cancelled = true;
      cancelRemoteControlRetry();
      remoteHost.setSignalingAvailable(false);
      for (const identity of reconnectingPeers) remoteHost.setPeerSignalingAvailable(identity, true);
      remoteViewer.setSignalingAvailable(false);
      cancelMissingSharer();
      pendingViewerSignals.length = 0;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      if (iceRefreshTimer !== undefined) clearTimeout(iceRefreshTimer);
      signalingRef.current = undefined;
      viewerSharerIdentityRef.current = undefined;
      pendingFallbackCompletionRef.current?.();
      pendingFallbackCompletionRef.current = undefined;
      viewerP2pRef.current?.close();
      viewerP2pRef.current = undefined;
      setViewerTurnProvider(undefined);
      p2pShareUnsubscribeRef.current?.();
      p2pShareUnsubscribeRef.current = undefined;
      signaling.close();
    };
  }, [cancelRemoteControlRetry, controller, createSignalingClient, join.participantIdentity, p2pStats, remoteHost, remoteViewer, requestMeetingIceServers, slug, refreshHost, meetingApi, withdrawMoq, moqViewerTransport]);

  useEffect(() => {
    void controller.setRemoteScreenShareSubscribed(!cloudSharer && viewerTransportPreference === 'sfu').catch(() => undefined);
  }, [controller, cloudSharer, viewerTransportPreference, state.connection]);

  useEffect(() => {
    if (cloudSharer || viewerTransportPreference !== 'sfu' || screenState.status !== 'idle' || state.remoteScreenShare?.track) return;
    // Explicit demand may arrive before capture exists. Reassert it while
    // waiting, independently of P2P offers or ICE credential availability.
    const timer = window.setInterval(() => signalingRef.current?.sendScreenTransport('sfu'), 5_000);
    return () => window.clearInterval(timer);
  }, [cloudSharer, viewerTransportPreference, screenState.status, state.remoteScreenShare?.track]);

  useEffect(() => {
    if (!cloudSharer || cloudSharer === join.participantIdentity) return;
    if (cf.sourceIdentity ? !cf.recovering : moq.viewerError !== 'connection' && moq.viewerError !== 'unsupported') return;
    const request = () => {
      cfRelayRequestedRef.current = true;
      signalingRef.current?.sendScreenTransport('peer');
    };
    request();
    // Reassert after a signaling outage; the publisher deduplicates requests.
    const timer = window.setInterval(request, 5000);
    return () => window.clearInterval(timer);
  }, [cf.recovering, cf.sourceIdentity, cloudSharer, moq.viewerError, join.participantIdentity]);

  const releaseCloudRelay = useCallback(() => {
    if (!cfRelayRequestedRef.current) return;
    cfRelayRequestedRef.current = false;
    signalingRef.current?.sendScreenTransport('sfu');
    viewerP2pRef.current?.close(); viewerP2pRef.current = undefined;
    setViewerP2pState('idle'); setViewerTurnProvider(undefined);
  }, []);
  useEffect(() => {
    if (!moq.remote || cf.sourceIdentity) return;
    if (moq.viewerError === 'unavailable') releaseCloudRelay();
  }, [moq.remote, cf.sourceIdentity, moq.viewerError, releaseCloudRelay]);
  useEffect(() => {
    if (!moq.remote || cf.sourceIdentity) return;
    // ICE prefetch can have installed an idle controller before the MoQ
    // status response. Build a fresh, relay-only one for this publication.
    viewerP2pRef.current?.close(); viewerP2pRef.current = undefined;
    setViewerP2pState('idle'); setViewerTurnProvider(undefined);
    return releaseCloudRelay;
  }, [moq.remote?.shareId, cf.sourceIdentity, releaseCloudRelay]);

  useEffect(() => { void listDevices().then(setDevices).catch(() => setNotice(t('room.devicesFailed'))); }, [listDevices, t]);
  useEffect(() => {
    const unsubscribe = screenShare.subscribe(setScreenState);
    return () => {
      unsubscribe();
      void screenShare.stop();
    };
  }, [screenShare]);
  useEffect(() => () => {
    systemAudioDecisionResolver.current?.('cancel');
    systemAudioDecisionResolver.current = undefined;
  }, []);
  useEffect(() => {
    const connected = () => setOnline(true);
    const disconnected = () => setOnline(false);
    window.addEventListener('online', connected);
    window.addEventListener('offline', disconnected);
    return () => {
      window.removeEventListener('online', connected);
      window.removeEventListener('offline', disconnected);
    };
  }, []);
  useEffect(() => {
    if (reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required') return;
    cancelRemoteControlRetry();
    remoteHost.setSignalingAvailable(false);
    remoteViewer.setSignalingAvailable(false);
    onTerminal?.(reconnectState.kind === 'terminal' ? reconnectState.reason : 'rejoin-required');
  }, [cancelRemoteControlRetry, onTerminal, reconnectState, remoteHost, remoteViewer]);

  async function leave() {
    if (leaveStarted.current) return;
    leaveStarted.current = true;
    cancelRemoteControlRetry();
    remoteHost.setSignalingAvailable(false);
    remoteViewer.setSignalingAvailable(false);
    const finalQualityUpload = screenQualityRecorder.current?.finish();
    setSessionActive(false);
    stopRecovery();
    setLeaving(true);
    void Promise.allSettled([screenShare.stop(), cf.close(), stopMoq()]);
    const notify = async () => {
      try { await leaveMeeting(slug); }
      catch { setNotice(t('room.leaveUnconfirmed')); }
    };
    // Dispatch before returning to the lobby, while this participant still
    // owns the cookie. Neither remote teardown nor upload gates local audio.
    if (!finalQualityUpload) void notify();
    const disconnected = controller.disconnect().catch(() => setNotice(t('room.leaveUnconfirmed')));
    if (finalQualityUpload) {
      await Promise.race([finalQualityUpload.catch(() => undefined), new Promise<void>(resolve => window.setTimeout(resolve, 250))]);
      void notify();
    }
    await disconnected;
    setLeaving(false);
    onLeft?.();
  }

  async function changeSpeaker(deviceId: string) {
    const result = await controller.switchAudioOutput(deviceId);
    setNotice(result === 'unsupported' ? t('room.speakerUnsupported') : undefined);
  }

  async function toggleScreenShare() {
    setNotice(undefined);
    moq.clearPublisherError();
    setNativeBrowserFallback(false);
    try {
      if (screenState.status === 'sharing') await screenShare.stop();
      else await screenShare.start(screenCodec, screenBitrate, screenQuality,
        screenSourceTransportRef.current === 'p2p' || windowsCloud ? screenEncodingEngine : 'browser');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      if (error instanceof ClientHostError) setNotice(t(error.code === 'unsupported' ? 'client.mobileShareUnsupported' : 'client.captureFailed'));
      else if (error instanceof NativeCaptureError) setNotice(t(`native.error.${error.code}`));
      else if (screenSourceTransportRef.current === 'cloudflare-sfu') cf.reportError(error);
      else if (screenSourceTransportRef.current === 'cloudflare-moq') setNotice(t('controls.moqShareFailed'));
      else setNotice(t('room.shareFailed'));
    }
  }

  async function retryCloudflareSource() {
    cfPublisherRef.current?.retry();
  }

  const handleViewerTransportPreferenceChange = useCallback((preference: ViewerTransportPreference) => {
    viewerTransportPreferenceRef.current = preference;
    setViewerTransportPreference(preference);
    try {
      saveViewerTransportPreference(window.localStorage, preference);
    } catch {
      // Keep the in-session selection when browser storage is unavailable.
    }

    if (cfRef.current.sourceIdentityRef.current) return;
    const viewerController = viewerP2pRef.current;
    signalingRef.current?.retryConnection();
    signalingRef.current?.sendScreenTransport(preference === 'sfu' ? 'sfu' : 'peer');
    if (preference === 'sfu') {
      if (viewerController) viewerController.requestSfu();
      else void controller.setRemoteScreenShareSubscribed(true).catch(() => undefined);
      return;
    }

    viewerController?.setIceTransportPolicy(viewerTransportPreferenceToIcePolicy(preference));
    const sharerIdentity = state.remoteScreenShare?.sharerIdentity
      ?? viewerSharerIdentityRef.current
      ?? viewerController?.getSharerIdentity();
    if (sharerIdentity) {
      signalingRef.current?.retryConnection();
    }
  }, [controller, state.remoteScreenShare?.sharerIdentity]);
  const handleScreenShareTurnProviderChange = useCallback((preference: ScreenShareTurnProviderPreference) => {
    screenTurnProviderPreferenceRef.current = preference;
    setScreenShareTurnProvider(preference);
    saveScreenShareTurnProviderPreference(window.localStorage, preference);
  }, []);

  // SFU is shown only after explicit selection. Peer renegotiation may retain
  // the last peer frame, but never substitutes a LiveKit backup behind it.
  const livekitViewerTrack = !cf.sourceIdentity && viewerTransportPreference === 'sfu' ? state.remoteScreenShare?.track : undefined;
  const p2pViewerStream = viewerP2pState === 'p2p' || viewerP2pState === 'turn'
    || ((cloudSharer || viewerTransportPreference !== 'sfu') && viewerP2pState === 'negotiating')
    ? viewerP2pRef.current?.getStream() ?? undefined
    : viewerP2pState === 'livekit' && livekitViewerTrack === undefined
      ? fallbackP2pStream
      : undefined;
  const stageStream = screenState.stream ?? (moq.remote ? moq.stream ?? (cfRelayRequestedRef.current ? p2pViewerStream : undefined) : cf.sourceIdentity
    ? (cf.recovering ? p2pViewerStream ?? cf.stream : cf.stream ?? p2pViewerStream) : p2pViewerStream);
  const stageTrack = stageStream || moq.remote ? undefined : livekitViewerTrack;
  const [controlPlaybackStream, setControlPlaybackStream] = useState<MediaStream>();
  const showRemoteViewer = Boolean(!screenState.stream && stageStream === p2pViewerStream
    && stageStream === controlPlaybackStream && remoteViewer.matchesStream(stageStream));
  useEffect(() => {
    if (!showRemoteViewer && (remoteViewerStatus?.phase === 'active' || remoteViewerStatus?.phase === 'requesting')) remoteViewer.stop();
  }, [remoteViewer, remoteViewerStatus?.phase, showRemoteViewer]);
  const stageAudioTrack = stageStream || moq.remote || viewerTransportPreference !== 'sfu' ? undefined : state.remoteScreenShare?.audioTrack;
  const stageMuted = Boolean(screenState.stream) || (!moq.stream && !cf.stream && p2pViewerStream === undefined && stageAudioTrack === undefined);
  const hasActiveScreenShare = Boolean(stageStream || stageTrack);
  const allOnTurn = viewerRosterRef.current.length > 0
    && viewerRosterRef.current.every(peer => shareViewerStates.get(peer.identity) === 'turn')
    && remoteMembers.every(member => shareViewerStates.get(member.identity) === 'turn');
  const moqSharing = screenState.stream ? screenSourceTransport === 'cloudflare-moq' && !moqUsingSfu && !allOnTurn
    : Boolean(moq.remote && (!stageStream || stageStream === moq.stream));
  const statsTitle = t(moqSharing ? 'controls.moqData' : 'controls.webrtcData');
  const screenTransportMode: ScreenTransportMode = moqSharing ? 'cloudflare-moq'
    : (screenState.stream && (screenSourceTransport === 'cloudflare-sfu' || moqUsingSfu)) || (cf.sourceIdentity && stageStream !== p2pViewerStream)
    ? 'cloudflare-sfu' : screenState.stream
    ? deriveSharerScreenTransportMode(shareViewerStates)
    : deriveViewerScreenTransportMode(viewerP2pState);
  const screenTurnProvider = screenState.stream
    ? deriveSharerTurnProvider(shareViewerStates, shareViewerTurnProviders)
    : deriveViewerTurnProvider(viewerP2pState, viewerTurnProvider);
  const screenTransportLabel = hasActiveScreenShare && screenTransportMode === 'turn' && screenTurnProvider
    ? t(turnProviderKeys[screenTurnProvider])
    : hasActiveScreenShare
      ? t(transportModeKeys[screenTransportMode])
      : t('connection.connected');
  const activeSharer = resolveActiveSharer({
    localIdentity: join.participantIdentity, localName: join.participantName,
    localSharing: Boolean(screenState.stream), cloudflare: moq.remote ?? cf.publication,
    peerViewing: Boolean(p2pViewerStream),
    peerIdentity: viewerP2pRef.current?.getSharerIdentity() ?? viewerSharerIdentityRef.current,
    livekit: stageTrack ? state.remoteScreenShare : undefined,
    participants: state.participants, peers: viewerRosterRef.current
  });
  const sharerName = activeSharer.name;
  const qualitySender = screenState.status === 'sharing' && Boolean(screenState.stream);
  const negotiatingSharer = viewerP2pState === 'negotiating'
    ? viewerP2pRef.current?.getSharerIdentity() ?? viewerSharerIdentityRef.current : undefined;
  const qualityOwner = sessionActive && reconnectState.kind !== 'terminal' && reconnectState.kind !== 'rejoin-required'
    ? activeSharer.identity ?? cf.sourceIdentity ?? negotiatingSharer : undefined;
  const awaitingSfuFrame = !qualitySender && Boolean(p2pViewerStream && cf.stream && cfReadyStream !== cf.stream);
  const qualityMode = moqSharing ? 'cloudflare-moq' : awaitingSfuFrame ? deriveViewerScreenTransportMode(viewerP2pState)
    : !hasActiveScreenShare && cf.sourceIdentity ? 'cloudflare-sfu' : screenTransportMode;
  useEffect(() => {
    if (!qualityOwner || !globalThis.crypto?.subtle || !globalThis.crypto.randomUUID) return;
    const recorder = ScreenShareQualityRecorder.start(slug, qualityOwner, qualitySender ? 'sender' : 'viewer', clientInfo);
    screenQualityRecorder.current = recorder;
    const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) void recorder.finish(); };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      screenQualityRecorder.current = undefined;
      void recorder.finish();
    };
  }, [slug, qualityOwner, qualitySender, clientInfo]);
  const displayParticipants = state.participants.map(participant => ({
    ...participant,
    isSharing: hasActiveScreenShare && activeSharer.identity
      ? participant.identity === activeSharer.identity : participant.isSharing
  }));
  const hostParticipants: Array<ParticipantSummary & { isLocal: boolean; microphoneEnabled: boolean }> = displayParticipants;
  const announcedHost = hostAnnouncement && displayParticipants.find(p => p.identity === hostAnnouncement)?.name;
  const handleStageSourceReady = useCallback(() => {
    if (screenState.stream) return;
    if (cf.publication && cf.stream && !cf.recovering) return;
    if ((viewerP2pState === 'p2p' || viewerP2pState === 'turn') && p2pViewerStream) {
      void controller.setRemoteScreenShareSubscribed(false).catch(() => undefined);
      return;
    }
    if (viewerP2pState === 'livekit' && livekitViewerTrack) {
      const complete = pendingFallbackCompletionRef.current;
      pendingFallbackCompletionRef.current = undefined;
      setFallbackP2pStream(undefined);
      complete?.();
    }
  }, [cf.publication, cf.stream, cf.recovering, controller, livekitViewerTrack, p2pViewerStream, screenState.stream, viewerP2pState]);

  useEffect(() => {
    if (!hasActiveScreenShare && !qualityOwner) {
      setScreenStats(undefined);
      setActualScreenVideo(undefined);
      setProjectReceiverStats(undefined);
      setEncodingDiagnostics(new Map());
      return;
    }
    let cancelled = false;
    let pending = false;
    let previous: WebRtcStatsSnapshot | undefined;
    let previousNative: ScreenQualitySource | undefined;
    const peerSources = async (): Promise<ScreenQualitySource[]> => {
      const share = p2pShareRef.current;
      if (!share) return [];
      if (share.getQualitySources) return share.getQualitySources();
      const report = (await share.getStatsReports()).find(report => hasScreenVideoStats(report, 'outbound-rtp'));
      return report ? [{ key: share, transport: 'negotiating', report }] : [];
    };
    const liveKitSources = async (): Promise<ScreenQualitySource[]> => {
      const key = qualitySender ? sfuStreamRef.current ?? controller : stageTrack ?? controller;
      const reports = await controller.getScreenShareStatsReports?.() ?? [];
      const report = reports.find(report => hasScreenVideoStats(report, qualitySender ? 'outbound-rtp' : 'inbound-rtp'));
      return report ? [{ key, transport: 'sfu', report }] : [];
    };
    const activeSources = async (): Promise<ScreenQualitySource[]> => {
      if (qualityMode === 'cloudflare-moq') return qualitySender ? peerSources() : [];
      if (qualityMode === 'cloudflare-sfu' || (!qualitySender && cf.sourceIdentity)) {
        const session = cfPublisherRef.current ?? cfRef.current.viewer.current;
        const [source, relay] = await Promise.all([
          session?.getQualitySource(),
          qualitySender ? peerSources() : viewerP2pRef.current?.getQualitySource().then(source => source ? [source] : [])
        ]);
        const sfu = source ? [source] : [];
        const peers = relay ?? [];
        return qualityMode === 'cloudflare-sfu' ? [...sfu, ...peers] : [...peers, ...sfu];
      }
      if (qualitySender) {
        const [peers, sfu] = await Promise.all([peerSources(), sfuStreamRef.current ? liveKitSources() : []]);
        if (peers.length || sfu.length) return [...peers, ...sfu];
        return liveKitSources();
      }
      if (viewerP2pState === 'negotiating' || viewerP2pState === 'p2p' || viewerP2pState === 'turn') {
        const source = await viewerP2pRef.current?.getQualitySource();
        return source ? [source] : [];
      }
      return viewerTransportPreference === 'sfu' ? liveKitSources() : [];
    };
    const sample = async () => {
      if (pending) return;
      pending = true;
      const recorder = screenQualityRecorder.current;
      const at = Date.now();
      try {
        const links = await activeSources().catch(() => []);
        if (cancelled) return;
        const native = qualitySender && links[0]?.transport === 'cloudflare-sfu' && links[0].actualVideo?.encoder === 'nvenc'
          ? links[0] : undefined;
        const reports = native ? [] : links.flatMap(source => source.report ? [source.report] : []);
        previous = summarizeWebRtcStats(reports, previous, at);
        if (native?.nativeRtpStats) {
          const rtc = readNativeRtpQuality(native.nativeRtpStats, previousNative?.key === native.key ? previousNative.nativeRtpStats : undefined);
          previous.sender = { sourceFramesPerSecond: rtc.sourceFps, encodedFramesPerSecond: rtc.encodedFps,
            encoderOutputMbps: rtc.encoderOutputMbps, encoderTargetBitrateMbps: rtc.encoderTargetMbps,
            availableOutgoingBitrateMbps: rtc.availableOutgoingMbps };
        }
        previousNative = native;
        setScreenStats(previous);
        const primary = native ?? links.find(source => source.report
          && hasScreenVideoStats(source.report, qualitySender ? 'outbound-rtp' : 'inbound-rtp'))
          ?? links.find(source => source.actualVideo || source.project);
        setActualScreenVideo(primary && readActualScreenVideo(primary, qualitySender ? 'sender' : 'viewer', previous));
        setProjectReceiverStats(qualitySender ? undefined
          : links.find(source => source.project)?.project ?? viewerP2pRef.current?.getProjectStats());
        setEncodingDiagnostics(new Map(
          qualitySender ? p2pShareRef.current?.getEncodingDiagnostics?.(links) ?? [] : []
        ));
        p2pStats.observeQuality(previous);
        if (recorder && recorder === screenQualityRecorder.current) {
          const track = qualitySender ? screenState.stream?.getVideoTracks()[0] : undefined;
          recorder.sample({ at, mode: qualityMode, links,
            recovering: qualitySender ? cf.publisherRecovering || moq.publisherRecovering : cf.recovering || moq.viewerError === 'connection',
            moq: getMoqProgress(qualitySender ? 'sender' : 'viewer'),
            capture: track ? { track, options: screenPublishOptions.current, android: isAndroidClient,
              constraint: screenState.captureConstraint } : undefined,
            playback: screenPlaybackRef.current,
            nativePlayback: nativeScreenFor(stageStream)
          });
        }
      } catch {
        // Statistics are diagnostic only and must never interrupt the meeting.
      } finally {
        pending = false;
      }
    };
    void sample();
    const timer = window.setInterval(() => void sample(), 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [controller, hasActiveScreenShare, qualityOwner, qualitySender, qualityMode, screenState.stream, screenState.captureConstraint,
    viewerP2pState, viewerTransportPreference, stageTrack, stageStream, cf.sourceIdentity, cf.publisherRecovering, cf.recovering,
    getMoqProgress, moq.publisherRecovering, moq.viewerError, isAndroidClient, p2pStats]);

  useEffect(() => {
    setMoqStats(undefined);
    if (!moqSharing || displayedPanel !== 'stats') return;
    const role = qualitySender ? 'sender' : 'viewer';
    let cancelled = false;
    let sampling = false;
    let previous: MoqStatsSample | undefined;
    const sample = async () => {
      if (sampling) return;
      const session = getMoqStatsSession(role);
      if (!session?.readStats) {
        previous = undefined;
        setMoqStats(undefined);
        return;
      }
      sampling = true;
      try {
        const media = await session.readStats();
        if (cancelled || getMoqStatsSession(role) !== session) return;
        const video = screenPlaybackRef.current;
        const playbackQuality = role === 'viewer' && moq.stream && video?.srcObject === moq.stream
          ? video.getVideoPlaybackQuality?.() : undefined;
        const current: MoqStatsSample = {
          session, at: performance.now(), media,
          playback: playbackQuality && moq.stream ? {
            stream: moq.stream,
            frames: Math.max(0, playbackQuality.totalVideoFrames - playbackQuality.droppedVideoFrames),
            dropped: playbackQuality.droppedVideoFrames
          } : undefined
        };
        setMoqStats(summarizeMoqStats(role, current, previous));
        previous = current;
      } catch {
        if (!cancelled && getMoqStatsSession(role) === session) {
          previous = undefined;
          setMoqStats(undefined);
        }
      } finally {
        sampling = false;
      }
    };
    void sample();
    const timer = window.setInterval(() => void sample(), 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [displayedPanel, getMoqStatsSession, moq.stream, moq.publisherRecovering, moqSharing, qualitySender]);

  const meetingControlsProps: MeetingControlsProps = {
    connection: state.connection,
    microphoneEnabled: state.microphoneEnabled,
    audioPlaybackBlocked: state.audioPlaybackBlocked,
    callAudioVolume,
    voiceParticipants: remoteMembers,
    voiceBoostLimited: state.voiceBoostLimited,
    sharedAudioVolume,
    sharedAudioVolumeVisible: Boolean(!screenState.stream && hasActiveScreenShare),
    devices,
    nativeAudio,
    leaving,
    screenShareAuthorized: hostAuthorized || Boolean(state.screenShareAuthorized),
    screenShareActive: screenState.status === 'sharing',
    screenShareBusy: screenState.status === 'starting' || screenState.status === 'stopping',
    screenShareStopping: screenState.status === 'stopping',
    screenCodec,
    screenSourceTransport,
    onScreenSourceTransportChange: (transport) => { screenSourceTransportRef.current = transport; setScreenSourceTransport(transport); },
    cloudflareSfuAvailable: cf.available,
    cloudflareMoqAvailable: moq.publishAvailable,
    browserEncodingPreference,
    onBrowserEncodingPreferenceChange: (value: 'hardware' | 'compatible') => {
      browserEncodingPreferenceRef.current = value; setBrowserEncodingPreference(value);
    },
    nativeEncodingAvailable: Boolean(androidSender && screenCodec !== 'vp8' || isWindowsClient || nativeCaptureConnection),
    screenEncodingEngine,
    nativeCaptureAvailable: Boolean(nativeCaptureConnection) || isAndroidClient || nativeDisplayConsent || nativeDisplayPicker,
    nativeCapturePlatform: clientHost?.platform,
    nativeDisplayConsent,
    nativeDisplayPicker,
    nativeCaptureMaxFrameRate: clientInfo?.maxScreenFrameRate,
    nativeCaptureEnabled,
    systemAudioAvailable: isAndroidClient && Boolean(clientInfo?.systemAudio),
    systemAudioEnabled: androidSystemAudioEnabled,
    onSystemAudioChange: isAndroidClient ? setAndroidSystemAudioEnabled : undefined,
    onNativeCaptureChange: (enabled) => { nativeCaptureEnabledRef.current = enabled; setNativeCaptureEnabled(enabled); },
    onScreenEncodingEngineChange: windowsMoq ? engine => setMoqBrowserEncoding(engine === 'browser')
      : windowsCloud ? engine => setCfBrowserEncoding(engine === 'browser') : setScreenEncodingEngine,
    screenBitrate,
    screenQuality,
    screenShareTurnProvider,
    availableTurnProviders: availableScreenTurnProviders,
    onMicrophoneToggle: () => void controller.setMicrophoneEnabled(!state.microphoneEnabled).catch(() => undefined),
    onMicrophoneDeviceChange: (deviceId) => { if (!isAndroidClient) void controller.setMicrophoneEnabled(state.microphoneEnabled, deviceId); },
    onSpeakerDeviceChange: (deviceId) => { if (!isAndroidClient) void changeSpeaker(deviceId); },
    onResumeAudio: () => { window.dispatchEvent(new Event('babagan-resume-media')); void viewerP2pRef.current?.resumeProjectAudio(); },
    onCallAudioVolumeChange: (volume) => {
      setCallAudioVolume(volume);
      controller.setCallAudioVolume(volume / 100);
    },
    onSharedAudioVolumeChange: setSharedAudioVolume,
    onParticipantAudioVolumeChange: (identity, volume) => controller.setParticipantAudioVolume(identity, volume / 100),
    onScreenCodecChange: codec => {
      setScreenCodec(codec);
      if (codec !== 'auto' && selectedEngine === 'native-hevc-first') setScreenEncodingEngine('native-auto');
    },
    onScreenBitrateChange: (bitrate) => {
      saveScreenBitrate(bitrate);
      setScreenBitrate(bitrate);
    },
    onScreenQualityChange: setScreenQuality,
    screenShareTurnProviderVisible: hostAuthorized || Boolean(state.screenShareAuthorized),
    onScreenShareTurnProviderChange: handleScreenShareTurnProviderChange,
    viewerTransportPreferenceVisible: Boolean(!moq.remote && !cf.sourceIdentity && !screenState.stream && hasActiveScreenShare),
    viewerTransportPreference,
    onViewerTransportPreferenceChange: handleViewerTransportPreferenceChange,
    screenViewerCount: viewerCount,
    p2pRetryVisible: Boolean(
      (screenSourceTransport === 'p2p' && screenState.status === 'sharing'
        && viewerCount > [...shareViewerStates.values()].filter(mode => mode === 'p2p' || mode === 'livekit-fallback').length)
      || (!moq.remote && !cf.sourceIdentity && viewerTransportPreference === 'auto'
        && hasActiveScreenShare && canRetryViewerScreenTransport(viewerP2pState))
    ),
    onP2pRetry: () => {
      signalingRef.current?.retryConnection();
      if (screenState.status === 'sharing') {
        const peers = viewerRosterRef.current.filter(peer => shareViewerStates.get(peer.identity) !== 'livekit-fallback');
        void p2pShareRef.current?.retryAll(peers).catch(() => setNotice(t('room.shareFailed')));
      } else viewerP2pRef.current?.requestRetry();
    },
    onScreenShareToggle: () => void toggleScreenShare(),
    onLeave: () => void leave()
  };

  const handleMeetingMenuAction = (action: MeetingMenuAction) => {
    if (action === 'participants') {
      setChatOpen(false);
      if (membersExpanded) membersSidebarRef.current?.focus();
      else focusMembersOnOpen.current = true;
      setMeetingPanel(null); setMeetingPanelParent(null); setMembersExpanded(true);
    } else if (action === 'audio-devices' || action === 'screen-settings') {
      // Hand off before the menu unmounts, including reduced-motion mode.
      const trigger = (action === 'audio-devices' ? audioSettingsButtonRef : shareSettingsButtonRef).current;
      if (trigger && getComputedStyle(trigger).display !== 'none') trigger.focus();
      setMeetingPanel(null); setMeetingPanelParent('more'); setQuickPanel(action === 'audio-devices' ? 'audio' : 'share');
    }
    else if (action === 'webrtc-stats') { setMeetingPanelParent('more'); setMeetingPanel('stats'); }
    else void leave();
  };
  const closeMeetingPanel = () => { setMeetingPanel(null); setMeetingPanelParent(null); };
  const openMeetingPanel = (panel: MeetingPanel) => { setQuickPanel(null); setMeetingPanelParent(null); setMeetingPanel(panel); };
  const backToMore = () => { setMeetingPanelParent(null); setMeetingPanel('more'); };
  const closeChat = () => {
    setChatOpen(false);
    chatButton.current?.focus({ preventScroll: true });
  };
  useAppBack('roster', chatOpen, closeChat);
  useAppBack('dialog', !!systemAudioDecision, () => resolveSystemAudioDecision('cancel'));
  useAppBack('panel', !!quickPanel, () => {
    setQuickPanel(null);
    if (meetingPanelParent === 'more') backToMore();
    else (quickPanel === 'audio' ? audioSettingsButtonRef : shareSettingsButtonRef).current?.focus({ preventScroll: true });
  });
  useAppBack('roster', membersExpanded, () => {
    if (document.fullscreenElement) return false;
    setMembersExpanded(false);
    participantButtonRef.current?.focus({ preventScroll: true });
  });

  return <main className={`meeting-room${hasActiveScreenShare ? ' meeting-room-sharing' : ''}`} data-panel={meetingPanel ?? undefined} data-displayed-panel={displayedPanel} data-members-expanded={membersExpanded || chatOpen || undefined} data-chat-open={chatOpen || undefined}>
    <MeetingTopBar
      hostNotice={hostAnnouncement ? (hostAnnouncement === join.participantIdentity
        ? t('host.youAreHost') : announcedHost ? t('host.transferredTo', { name: announcedHost }) : t('host.transferred')) : undefined}
      title={meetingName || t('room.heading', { name: join.participantName })}
      connection={<ConnectionBanner state={reconnectState} connection={state.connection} online={online} rateLimited={reconnectRateLimited} />}
      transportLabel={screenTransportLabel}
      participantCount={state.participants.length}
      navigationLabel={t('controls.navigation')}
      participantLabel={t('participants.label')}
      settingsLabel={t('controls.settingsShort')}
      chat={{ label: t('chat.toggle'), ref: chatButton, open: chatOpen, unread, toggle: () => {
        if (chatOpen) { closeChat(); return; }
        setQuickPanel(null); closeMeetingPanel(); setMembersExpanded(false); setUnread(0); setChatOpen(true);
      } }}
      onParticipants={() => { setChatOpen(false); setMembersExpanded(current => !current); }}
      onSettings={() => openMeetingPanel('settings')}
      participantButtonRef={participantButtonRef}
      settingsButtonRef={settingsButtonRef}
      statsButtonRef={statsButtonRef}
      statsLabel={statsTitle}
      statsVisibleLabel={t('controls.connectionInfo')}
      onStats={() => { statsOpenerRef.current = statsButtonRef; openMeetingPanel('stats'); }}
      activePanel={meetingPanel ?? (membersExpanded ? 'participants' : null)}
      participants={state.participants}
      showTransport={hasActiveScreenShare}
    />
    <section className="meeting-notices" aria-live="polite">
      {remoteHostStatus && <RemoteControlHostNotice status={remoteHostStatus} stop={remoteHost.stop} />}
      {remoteControlRecovering && <p role="status">{t('personal.recoveringControl')}</p>}
      {cf.error && <p role="alert">{cf.error}</p>}
      {(cf.recovering || cf.publisherRecovering) && <p role="status">{t('controls.cloudflareSfuRecovering')}</p>}
      {cf.error && screenState.stream && (screenSourceTransport === 'cloudflare-sfu' || moqUsingSfu) && <button type="button" disabled={cf.publisherRecovering} onClick={() => void retryCloudflareSource()}>{t('controls.cloudflareSfuRetry')}</button>}
      {cf.publication && cf.publication.sharerIdentity !== join.participantIdentity && cf.error && <button type="button" onClick={cf.retry}>{t('controls.cloudflareSfuRetry')}</button>}
      {moqUsingSfu ? <p role="status">{t('controls.moqUsingSfu')}</p>
        : (moq.publisherRecovering || (screenState.status === 'starting' && screenSourceTransport === 'cloudflare-moq')) && <p role="status">{t('controls.moqConnecting')}</p>}
      {moq.publisherFailed && <p role="alert">{t('controls.moqShareFailed')}</p>}
      {moq.remote && !screenState.stream && (moq.viewerError
        ? <p role="status">{t(moq.viewerError === 'unavailable' ? 'controls.moqViewFailed'
          : stageStream && viewerP2pState === 'turn' ? moq.viewerError === 'unsupported' ? 'controls.moqOnlyTurn' : 'controls.moqUsingTurn'
          : moq.viewerError === 'unsupported' ? 'controls.moqUnsupported' : 'controls.moqRelaying')}</p>
        : !moq.stream && <p role="status">{t('controls.moqConnecting')}</p>)}
      {projectMediaError && <p role="alert">{projectMediaError} — {t('controls.browserEncoding')} / SFU</p>}
      {(connectionError || notice) && <p role={connectionError ? 'alert' : 'status'}>{connectionError ?? notice}</p>}
      {nativeBrowserFallback && !notice && <p role="status">{t(nativeDisplayConsent ? 'native.desktopBrowserFallback' : 'native.browserFallback')}</p>}
      {isAndroidClient && state.microphoneEnabled && state.microphoneProcessingLimited && <p role="status">{t('audio.androidProcessingLimited')}</p>}
      {androidAudioUnavailable && <p role="status">{t(`client.androidAudio.${androidAudioUnavailable}`)}</p>}
      {screenState.audioGuidance && !(isAndroidClient && !androidSystemAudioEnabled) && <p role="status">{isAndroidClient ? t(clientInfo?.systemAudio ? 'client.androidDeviceAudioHint' : 'client.androidAudioHint') : localizedScreenGuidance(screenState.audioGuidance, t)}</p>}
      {browserCaptureUnsupported && <p role="status">{t('client.mobileShareUnsupported')} <a href="/#downloads" target="_blank" rel="noopener noreferrer">{t('client.getAndroid')}</a></p>}
      {audioDecisionPresence.value && <section
        className="system-audio-warning"
        data-state={audioDecisionPresence.exiting ? 'exiting' : 'open'}
        inert={audioDecisionPresence.exiting || undefined}
        aria-hidden={audioDecisionPresence.exiting || undefined}
        role="dialog"
        aria-modal={audioDecisionPresence.exiting ? undefined : true}
        aria-labelledby="system-audio-warning-title"
      >
        <h2 id="system-audio-warning-title">{t('audioWarning.heading')}</h2>
        <p>{t('audioWarning.description', { surface: audioDecisionPresence.value.displaySurface })}</p>
        <button type="button" onClick={() => resolveSystemAudioDecision('video-only')}>{t('audioWarning.videoOnly')}</button>
        <button type="button" onClick={() => resolveSystemAudioDecision('share-audio')}>{t('audioWarning.continue')}</button>
        <button type="button" onClick={() => resolveSystemAudioDecision('cancel')}>{t('audioWarning.cancel')}</button>
      </section>}
    </section>
    <div className="meeting-workspace">
      <div className="meeting-stage-column">
        <section className="meeting-stage-shell">
          <ScreenStage
            playbackRef={screenPlaybackRef}
            stream={stageStream}
            track={stageTrack}
            audioTrack={stageAudioTrack}
            muted={stageMuted}
            sharerName={sharerName}
            shareIdentity={activeSharer.identity}
            pipAllowed={!screenState.stream && hasActiveScreenShare}
            sourcePending={Boolean(cf.publication && !screenState.stream && stageStream === cf.stream && cfReadyStream !== cf.stream)}
            waitForVideoFrame={Boolean(cf.sourceIdentity || moq.remote)}
            improvingRoute={improvingViewerRoute && !!p2pViewerStream && stageStream === p2pViewerStream}
            onSourceReady={handleStageSourceReady}
            onPlaybackConfirmed={stream => {
              if (screenState.stream || stream !== stageStream) return;
              if (stream === viewerP2pRef.current?.getStream()) setControlPlaybackStream(stream);
              if (moq.remote && stream === moq.stream) releaseCloudRelay();
              if (cf.publication && stream === cf.stream && !cf.recovering && cf.viewer.current?.confirmPlayback(stream)) {
                setCfReadyStream(stream);
                releaseCloudRelay();
              }
            }}
            sharedAudioVolume={sharedAudioVolume / 100}
            remoteControl={showRemoteViewer && remoteViewerStatus ? { viewer: remoteViewer, status: remoteViewerStatus } : undefined}
            independentAudio
          />
    {displayedPanel === 'settings' && <MeetingDrawer
      modal={false}
      exiting={panelPresence.exiting}
      title={t('controls.settings')}
      closeLabel={t('controls.closePanel')}
      backLabel={displayedPanelParent === 'more' ? t('controls.backToMore') : undefined}
      onBack={displayedPanelParent === 'more' ? backToMore : undefined}
      onClose={closeMeetingPanel}
      returnFocusRef={displayedPanelParent === 'more' ? moreButtonRef : settingsButtonRef}
    ><p className="meeting-settings-description">{t('room.settingsDescription')}</p>
      <div className="meeting-general-language"><LanguageSelector /></div>
      <MeetingSettings {...meetingControlsProps} section="general" diagnosticsLabel={statsTitle} onOpenDiagnostics={() => { statsOpenerRef.current = settingsButtonRef; openMeetingPanel('stats'); }} />
      {clientHost && <div className="meeting-client-status"><ClientUpdateStatus />{isAndroidClient && <p>{t(clientInfo?.systemAudio ? 'client.androidDeviceAudioHint' : 'client.androidAudioHint')}</p>}</div>}
      <p className="meeting-settings-callout">{t('room.settingsHint')}</p></MeetingDrawer>}
    {displayedPanel === 'more' && <MeetingDrawer
      morePanel
      modal={false}
      exiting={panelPresence.exiting}
      title={t('controls.more')}
      closeLabel={t('controls.closePanel')}
      onClose={closeMeetingPanel}
      returnFocusRef={moreButtonRef}
    ><MeetingMenu items={[
      { action: 'participants', label: t('participants.label') },
      { action: 'audio-devices', label: t('controls.audioDevices') },
      { action: 'screen-settings', label: t('controls.screenSettings') },
      { action: 'webrtc-stats', label: statsTitle },
      { action: 'leave', label: t('controls.leave') }
    ]} label={t('controls.more')} onAction={handleMeetingMenuAction} /></MeetingDrawer>}
    {displayedPanel === 'stats' && <MeetingDrawer
      modal={false}
      exiting={panelPresence.exiting}
      title={statsTitle}
      closeLabel={t('controls.closePanel')}
      backLabel={displayedPanelParent === 'more' ? t('controls.backToMore') : undefined}
      onBack={displayedPanelParent === 'more' ? backToMore : undefined}
      onClose={closeMeetingPanel}
      returnFocusRef={displayedPanelParent === 'more' ? moreButtonRef : statsOpenerRef.current}
    ><WebRtcStatsPanel
      punch={signalingRef.current?.punch}
      inputTiming={showRemoteViewer ? remoteViewerStatus?.inputTiming : undefined}
      embedded
      active={hasActiveScreenShare || moqSharing}
      snapshot={screenStats}
      actualVideo={actualScreenVideo}
      moqStats={moqStats}
      encodingDiagnostics={screenState.status === 'sharing' ? encodingDiagnostics : undefined}
      requestedCodec={screenCodec}
      projectReceiver={projectReceiverStats}
      onProjectAudioResume={() => { void viewerP2pRef.current?.resumeProjectAudio(); }}
      mode={screenTransportMode}
      turnProvider={screenTurnProvider}
    /></MeetingDrawer>}
        </section>
      </div>
      {sessionActive && <MeetingChat key={join.participantIdentity} slug={slug} identity={join.participantIdentity}
        open={chatOpen} signaling={signalingConnected} revision={chatRevision} onClose={closeChat} />}
      <aside hidden={chatOpen} ref={membersSidebarRef} tabIndex={-1} className="meeting-members-sidebar" aria-label={t('participants.label')}>
        <button type="button" className="meeting-members-close" aria-label={t('controls.closePanel')} onClick={() => { setMembersExpanded(false); participantButtonRef.current?.focus(); }}><X size={20} aria-hidden="true" /></button>
        {!hostAuthorized && <ParticipantList participants={displayParticipants} hostIdentity={hostIdentity} />}
        {/* A change of authority must not animate the next role's controls
            inside the old open disclosure, even for one frame. */}
        <details key={hostAuthorized ? 'host' : 'member'} className="meeting-management" data-host={hostAuthorized || undefined}>
          <summary>
            {hostAuthorized && <ParticipantHeading count={displayParticipants.length} compact />}
            <span className="meeting-management-action" title={t('room.management')}>
              <SlidersHorizontal size={16} aria-hidden="true" />
              <span className={hostAuthorized && locale === 'en' ? 'sr-only' : undefined}>{t('room.management')}</span>
              {hostAuthorized && locale === 'en' && <span aria-hidden="true">{t('room.manageShort')}</span>}
              <ChevronDown size={15} aria-hidden="true" />
            </span>
          </summary>
          {hostAuthorized ? <>
        <HostMenu
          participants={hostParticipants}
          authorizeHost={authorizeHost}
          authorized={hostAuthorized}
          onTransferHost={transferHost}
          onGrantShare={(identity) => meetingApi.grantShare(slug, identity)}
          onRevokeShare={() => meetingApi.revokeShare(slug)}
          onKick={(identity) => meetingApi.kick(slug, identity)}
          onEndMeeting={() => meetingApi.end(slug)}
          onEnded={() => { setSessionActive(false); stopRecovery(); onTerminal?.('ended'); }}
        />
          </> : <>
        {hostAuthorization === 'unauthorized' && meetingApi.adminEnd && <section className="participant-admin-end">
          <h2>{t('adminEnd.heading')}</h2>
          <AdminEndMeetingForm
            compact
            onEnd={(password) => meetingApi.adminEnd!(slug, password)}
            onEnded={() => { setSessionActive(false); stopRecovery(); onTerminal?.('ended'); }}
          />
        </section>}

          </>}
        </details>
        {hostAuthorized && <ParticipantList participants={displayParticipants} hostIdentity={hostIdentity} externalHeading />}
        <MeetingBrandNote />
      </aside>
        <MeetingControls
          {...meetingControlsProps}
          className="meeting-control-dock"
          screenShareOccupied={hasActiveScreenShare && !screenState.stream && activeSharer.identity !== join.participantIdentity}
          includeSettings={false}
          audioSettingsButtonRef={audioSettingsButtonRef}
          shareSettingsButtonRef={shareSettingsButtonRef}
          quickPanel={quickPanel}
          onQuickPanelChange={(panel) => { setQuickPanel(panel); if (panel) closeMeetingPanel(); }}
          moreExpanded={meetingPanel === 'more'}
          onMore={() => meetingPanel === 'more' ? closeMeetingPanel() : openMeetingPanel('more')}
          moreButtonRef={moreButtonRef}
        />
    </div>
  </main>;
}

/**
 * Clones every track of the captured share so the LiveKit fallback publication
 * can be stopped (unpublish stops tracks) without ending the source that the
 * P2P sessions are sending.
 */
function cloneShareStream(stream: MediaStream): MediaStream {
  const tracks = stream.getTracks().map((track) => {
    const cloned = track.clone();
    if (track.contentHint) cloned.contentHint = track.contentHint;
    return cloned;
  });
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio')
  } as unknown as MediaStream;
}

function localizedScreenGuidance(message: string, t: Translate): string {
  const key: MessageKey = message.startsWith('No computer audio')
    ? 'screen.noAudio'
    : message.startsWith('The screen is being shared without')
      ? 'screen.videoOnly'
      : message.startsWith('The browser could not isolate')
        ? 'screen.echoRisk'
        : message.startsWith('Screen sharing was cancelled')
          ? 'screen.chooseTab'
          : 'error.generic';
  return t(key);
}

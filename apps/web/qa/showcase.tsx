/**
 * Local interactive UI preview for Babagan Proposal C (Bauhaus Porcelain & Print Cobalt).
 * Runs the real production App & pages against an in-memory API/WebSocket + real in-tab
 * WebRTC loopback remote-desktop host so every desktop AND Android mobile screen
 * (/devices, live PC remote control, live Android UU-style remote control windowed &
 * fullscreen, /client, /create, /m/:slug, /account, /, /native) works locally with zero
 * backend dependencies.
 */
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import type { ClientHostRequest, NativeCaptureVideoHeight, PersonalDevice } from '@meeting/contracts';

import { App } from '../src/app.js';
import { initializeClientHost } from '../src/client/client-host.js';
import type { ClientHostWindow } from '../src/client/host-bridge.js';
import {
  advertiseRemoteControl,
  advertiseRemoteCursor,
  advertiseRemoteMotion,
  parseRemoteControlMessage,
  parseRemoteMotionMessage,
  REMOTE_CONTROL_CHANNEL,
  REMOTE_CONTROL_CHANNEL_OPTIONS,
  REMOTE_MAX_COORDINATE,
  REMOTE_MOTION_CHANNEL,
  REMOTE_MOTION_CHANNEL_OPTIONS,
  type RemoteCursorShape,
  type RemoteInput
} from '../src/meeting/remote-control-protocol.js';
import '../src/styles.css';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'browser' ? 'browser' : params.get('mode') === 'android' ? 'android' : 'windows';
const initialRoute = params.get('route') || (mode === 'browser' ? '/' : '/devices');
const frameParam = params.get('frame');
const phoneFrame = frameParam === 'phone' || frameParam === 'landscape' ? frameParam : null;
const embedded = params.get('embedded') === '1';
const hideBar = embedded || params.get('bar') === '0';
const autoConnect = params.get('autoconnect') === '1';
const autoFullscreen = params.get('autofullscreen') === '1';
const emulatedFullscreen = params.get('fullscreen') === 'emulated' || autoFullscreen;

localStorage.setItem('babagan.locale', params.get('locale') === 'en' ? 'en' : 'zh-CN');

// Emulated fullscreen keeps fullscreen inside the browser tab or Android phone frame
// so users & QA scripts can inspect Android Landscape UU Fullscreen UI effortlessly.
if (emulatedFullscreen && !phoneFrame) {
  let fullscreenElement: Element | null = null;
  let fullscreenHome: Node | null = null;
  let fullscreenNext: ChildNode | null = null;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreenElement });
  HTMLElement.prototype.requestFullscreen = async function () {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    fullscreenElement = this;
    fullscreenHome = this.parentNode;
    fullscreenNext = this.nextSibling;
    document.getElementById('root')!.append(this);
    this.style.position = 'fixed';
    this.style.inset = '0';
    this.style.zIndex = '1000';
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  document.exitFullscreen = async () => {
    if (fullscreenElement instanceof HTMLElement) {
      fullscreenHome?.insertBefore(fullscreenElement, fullscreenNext);
      fullscreenElement.style.position = '';
      fullscreenElement.style.inset = '';
      fullscreenElement.style.zIndex = '';
    }
    fullscreenElement = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
}

// Wrap RTCPeerConnection so loopback preview works even when the user toggles
// "优先服务器中继" (relayOnly) without a live TURN server, while still reflecting
// direct P2P vs TURN relay state accurately in getStats().
const NativeRTCPeerConnection = window.RTCPeerConnection;
const activeViewerPcs = new Set<RTCPeerConnection>();

class ShowcaseRTCPeerConnection extends NativeRTCPeerConnection {
  private readonly simulatedRelay: boolean;
  constructor(config?: RTCConfiguration) {
    const simulatedRelay = config?.iceTransportPolicy === 'relay' && (!config.iceServers || config.iceServers.length === 0);
    super(simulatedRelay ? { ...config, iceTransportPolicy: 'all' } : config);
    this.simulatedRelay = simulatedRelay;
    activeViewerPcs.add(this);
    this.addEventListener('connectionstatechange', () => {
      if (this.connectionState === 'closed') activeViewerPcs.delete(this);
    });
  }
  override async getStats(selector?: MediaStreamTrack | null): Promise<RTCStatsReport> {
    const report = await super.getStats(selector);
    if (!this.simulatedRelay) return report;
    const patched = new Map<string, Record<string, unknown>>();
    report.forEach((value, key) => {
      const stat = value as Record<string, unknown>;
      if (stat.type === 'local-candidate') {
        patched.set(key, { ...stat, candidateType: 'relay', relayProtocol: 'udp' });
      } else {
        patched.set(key, stat);
      }
    });
    return patched as unknown as RTCStatsReport;
  }
  override close(): void {
    activeViewerPcs.delete(this);
    super.close();
  }
}

if (!phoneFrame) {
  Object.defineProperty(window, 'RTCPeerConnection', { configurable: true, value: ShowcaseRTCPeerConnection });
}

function currentViewerRtpTimestamp(): number {
  for (const pc of activeViewerPcs) {
    for (const receiver of pc.getReceivers()) {
      if (receiver.track?.kind !== 'video') continue;
      const sources = receiver.getSynchronizationSources?.() ?? [];
      const ts = sources[0]?.rtpTimestamp;
      if (typeof ts === 'number' && Number.isInteger(ts)) {
        return (ts - 1) >>> 0;
      }
    }
  }
  return 0;
}

const account = {
  id: '11111111-2222-4333-8444-555555555555',
  username: 'Owner',
  role: 'admin' as const
};

const currentDeviceId = 'aaaaaaaa-1111-4222-8333-000000000001';
let devices: PersonalDevice[] = [
  {
    id: 'bbbbbbbb-2222-4333-8444-000000000002',
    platform: 'windows',
    label: 'Office Workstation · RTX 4080',
    online: true,
    acceptsControl: true,
    lastSeenAt: Date.now()
  },
  {
    id: 'cccccccc-3333-4444-8555-000000000003',
    platform: 'windows',
    label: 'Home Desktop · 4K Studio',
    online: true,
    acceptsControl: true,
    lastSeenAt: Date.now() - 20_000
  },
  {
    id: currentDeviceId,
    platform: mode === 'browser' ? 'browser' : mode,
    label: mode === 'android' ? 'Pixel 9 Pro' : mode === 'browser' ? 'Edge Browser' : 'ThinkPad X1 Carbon',
    online: true,
    acceptsControl: mode === 'windows',
    lastSeenAt: Date.now()
  },
  {
    id: 'dddddddd-4444-4555-8666-000000000004',
    platform: 'windows',
    label: 'Lab Render Node 02',
    online: false,
    acceptsControl: false,
    lastSeenAt: Date.now() - 3_600_000
  }
];

const demoSlug = 'design-review-room-0001';
let openMeetings = [
  {
    slug: demoSlug,
    name: '产品设计评审 · Q4',
    status: 'active' as const,
    joinUrl: `${location.origin}/m/${demoSlug}`,
    requiresPassword: false,
    isFull: false
  },
  {
    slug: 'remote-debug-room-0002',
    name: '远程联调会议室',
    status: 'created' as const,
    joinUrl: `${location.origin}/m/remote-debug-room-0002`,
    requiresPassword: true,
    isFull: false
  }
];

// Simulated Windows Remote Desktop Loopback Host (live WebRTC MediaStream + DataChannel!)
interface Ripple { x: number; y: number; at: number; button: 0 | 1 | 2 }
interface ContextMenu { x: number; y: number }

class LoopbackRemoteHost {
  private readonly pc: RTCPeerConnection;
  private readonly control: RTCDataChannel;
  private readonly motion: RTCDataChannel;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly stream: MediaStream;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly generation = 'preview-gen-1';
  private closed = false;
  private grantId?: string;
  private cursorReady = false;
  private cursorShape: RemoteCursorShape = 'arrow';
  private cursorX = 0.56;
  private cursorY = 0.48;
  private videoHeight: NativeCaptureVideoHeight = 1080;
  private editorFocused = false;
  private editorLines = [
    '欢迎体验 Babagan 远程桌面实时交互',
    '· 悬停或点击此文本框会触发 PC I-Beam 光标信号',
    '· 安卓端底部「键盘」会自动高亮提示可输入',
    '· 可直接输入中英文或测试 Ctrl+V / 右键菜单：'
  ];
  private hostClipboard = 'https://babagan.cloud/review/design-proposal-c';
  private lastToast = '已建立低延迟远控通道';
  private lastToastAt = performance.now();
  private ripples: Ripple[] = [];
  private contextMenu?: ContextMenu;

  constructor(
    private readonly sessionId: string,
    private readonly peer: PersonalDevice,
    private readonly relayOnly: boolean,
    private readonly emit: (msg: Record<string, unknown>) => void
  ) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1600;
    this.canvas.height = 900;
    this.ctx = this.canvas.getContext('2d')!;
    this.drawFrame();
    this.stream = this.canvas.captureStream(30);
    this.timer = setInterval(() => this.drawFrame(), 100);

    this.pc = new NativeRTCPeerConnection();
    for (const track of this.stream.getVideoTracks()) {
      track.contentHint = 'text';
      const sender = this.pc.addTrack(track, this.stream);
      try {
        const params = sender.getParameters();
        params.degradationPreference = 'maintain-resolution';
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = 8_000_000;
        void sender.setParameters(params).catch(() => undefined);
      } catch { /* ignore unsupported params */ }
    }
    this.control = this.pc.createDataChannel(REMOTE_CONTROL_CHANNEL, REMOTE_CONTROL_CHANNEL_OPTIONS);
    this.motion = this.pc.createDataChannel(REMOTE_MOTION_CHANNEL, REMOTE_MOTION_CHANNEL_OPTIONS);

    this.pc.onicecandidate = event => {
      if (this.closed) return;
      const candidate = event.candidate ? JSON.stringify(event.candidate.toJSON()) : null;
      this.emit({ type: 'ice', sessionId: this.sessionId, candidate, generation: this.generation });
    };

    this.control.onopen = () => {
      if (this.closed) return;
      this.sendControl({ type: 'availability', available: true });
    };
    this.control.onmessage = event => this.handleControl(event.data);
    this.motion.onmessage = event => {
      const msg = parseRemoteMotionMessage(event.data);
      if (msg && msg.id === this.grantId) this.applyMove(msg.x, msg.y);
    };

    void this.negotiate();
  }

  private async negotiate(): Promise<void> {
    try {
      const offer = await this.pc.createOffer();
      if (this.closed || !offer.sdp) return;
      await this.pc.setLocalDescription(offer);
      const advertised = advertiseRemoteMotion(advertiseRemoteCursor(advertiseRemoteControl(offer.sdp)));
      this.emit({ type: 'offer', sessionId: this.sessionId, sdp: advertised, generation: this.generation });
      this.emit({ type: 'video-resolution-state', sessionId: this.sessionId, videoHeight: this.videoHeight, maxVideoHeight: 2160 });
    } catch { /* closed */ }
  }

  async handleSignal(msg: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    if (msg.type === 'answer' && typeof msg.sdp === 'string') {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    } else if (msg.type === 'ice') {
      if (msg.candidate === null) {
        await this.pc.addIceCandidate(null).catch(() => undefined);
      } else if (typeof msg.candidate === 'string') {
        try { await this.pc.addIceCandidate(JSON.parse(msg.candidate) as RTCIceCandidateInit); }
        catch { /* ignore malformed */ }
      }
    } else if (msg.type === 'video-resolution' && (msg.videoHeight === 1080 || msg.videoHeight === 2160)) {
      this.videoHeight = msg.videoHeight;
      this.toast(`画质已切换为 ${msg.videoHeight === 2160 ? '4K (2160p)' : '1080p'}`);
      this.emit({ type: 'video-resolution-state', sessionId: this.sessionId, videoHeight: this.videoHeight, maxVideoHeight: 2160 });
    }
  }

  private sendControl(payload: Record<string, unknown>): void {
    if (this.closed || this.control.readyState !== 'open') return;
    try { this.control.send(JSON.stringify(payload)); } catch { /* ignore */ }
  }

  private handleControl(raw: unknown): void {
    const msg = parseRemoteControlMessage(raw);
    if (!msg) return;
    if (msg.type === 'request') {
      this.grantId = msg.id;
      this.cursorReady = false;
      this.sendControl({ type: 'granted', id: msg.id });
      this.sendControl({ type: 'clipboard-ready', id: msg.id });
      this.toast('远程控制已就绪');
    } else if (msg.type === 'pulse' && msg.id === this.grantId) {
      this.sendControl({ type: 'ack', id: msg.id });
    } else if (msg.type === 'cursor-ready' && msg.id === this.grantId) {
      this.cursorReady = true;
      this.sendControl({
        type: 'cursor-mode',
        id: msg.id,
        epoch: 1,
        mode: 'local',
        rtpTimestamp: currentViewerRtpTimestamp(),
        shape: this.cursorShape
      });
    } else if (msg.type === 'input' && msg.id === this.grantId) {
      this.applyInput(msg.event);
    } else if (msg.type === 'clipboard-read' && msg.id === this.grantId) {
      this.toast('已读取远端主机剪贴板');
      this.sendControl({ type: 'clipboard-result', id: msg.id, requestId: msg.requestId, ok: true, text: this.hostClipboard });
    } else if (msg.type === 'clipboard-write' && msg.id === this.grantId) {
      this.hostClipboard = msg.text;
      this.toast(`已写入主机剪贴板：${msg.text.slice(0, 24)}`);
      this.sendControl({ type: 'clipboard-result', id: msg.id, requestId: msg.requestId, ok: true });
    } else if (msg.type === 'cancel' || msg.type === 'ended') {
      this.grantId = undefined;
    }
  }

  private inTextBox(fx: number, fy: number): boolean {
    return fx >= 0.54 && fx <= 0.93 && fy >= 0.22 && fy <= 0.74;
  }

  private updateCursorShape(shape: RemoteCursorShape): void {
    if (shape === this.cursorShape) return;
    this.cursorShape = shape;
    if (this.cursorReady && this.grantId) {
      this.sendControl({ type: 'cursor-state', id: this.grantId, epoch: 1, shape });
    }
  }

  private applyMove(x: number, y: number): void {
    this.cursorX = x / REMOTE_MAX_COORDINATE;
    this.cursorY = y / REMOTE_MAX_COORDINATE;
    this.updateCursorShape(this.inTextBox(this.cursorX, this.cursorY) ? 'text' : 'arrow');
  }

  private applyInput(event: RemoteInput): void {
    if (event.kind === 'move') {
      this.applyMove(event.x, event.y);
      return;
    }
    if (event.kind === 'button') {
      this.applyMove(event.x, event.y);
      if (event.down) {
        this.ripples.push({ x: this.cursorX, y: this.cursorY, at: performance.now(), button: event.button });
        if (event.button === 2) {
          this.contextMenu = { x: Math.min(0.84, Math.max(0.06, this.cursorX)), y: Math.min(0.68, Math.max(0.10, this.cursorY)) };
          this.toast('打开 Windows 右键上下文菜单');
        } else {
          this.contextMenu = undefined;
          this.editorFocused = this.inTextBox(this.cursorX, this.cursorY);
          this.toast(this.editorFocused ? '文本框已聚焦 · I-Beam 光标已通知移动端' : '左键点击远端桌面');
        }
      }
      return;
    }
    if (event.kind === 'wheel') {
      this.applyMove(event.x, event.y);
      this.toast(event.dy > 0 ? '向下滚动页面' : '向上滚动页面');
      return;
    }
    if (event.kind === 'text') {
      this.editorFocused = true;
      const last = this.editorLines.length - 1;
      this.editorLines[last] = (this.editorLines[last] + event.text).slice(-42);
      this.toast(`远端输入：${event.text.slice(0, 22)}`);
      return;
    }
    if (event.kind === 'key' && event.down) {
      if (event.code === 'Backspace') {
        const last = this.editorLines.length - 1;
        if (this.editorLines[last].length > 0) this.editorLines[last] = this.editorLines[last].slice(0, -1);
        else if (this.editorLines.length > 1) this.editorLines.pop();
        this.toast('按键：退格 Backspace');
      } else if (event.code === 'Enter') {
        this.editorLines.push('> ');
        if (this.editorLines.length > 9) this.editorLines.shift();
        this.toast('按键：回车 Enter');
      } else if (event.code === 'Escape') {
        this.contextMenu = undefined;
        this.toast('按键：Esc');
      } else {
        this.toast(`按键：${event.code}`);
      }
    }
  }

  private toast(message: string): void {
    this.lastToast = message;
    this.lastToastAt = performance.now();
  }

  private drawRoundedRect(x: number, y: number, w: number, h: number, r: number): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  private drawFrame(): void {
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const now = performance.now();
    const altHost = this.peer.label.includes('4K');

    // Clean Bauhaus light architectural desktop wallpaper
    const bg = ctx.createLinearGradient(0, 0, W, H);
    if (altHost) {
      bg.addColorStop(0, '#E8EFFC');
      bg.addColorStop(0.55, '#EEF4FB');
      bg.addColorStop(1, '#DFE8F7');
    } else {
      bg.addColorStop(0, '#E6EEFA');
      bg.addColorStop(0.5, '#F2F5FA');
      bg.addColorStop(1, '#E2E9F5');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // Subtle geometric wallpaper waves
    ctx.fillStyle = 'rgba(27, 78, 216, 0.05)';
    ctx.beginPath();
    ctx.arc(W * 0.16, H * 0.18, 340, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(21, 128, 61, 0.045)';
    ctx.beginPath();
    ctx.arc(W * 0.86, H * 0.72, 380, 0, Math.PI * 2);
    ctx.fill();

    // Left Window: Code Studio
    const lx = 64, ly = 68, lw = 720, lh = 690;
    ctx.save();
    ctx.shadowColor = 'rgba(17, 24, 39, 0.10)';
    ctx.shadowBlur = 28;
    ctx.shadowOffsetY = 10;
    this.drawRoundedRect(lx, ly, lw, lh, 14);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = '#D6DCE6';
    ctx.lineWidth = 1.5;
    this.drawRoundedRect(lx, ly, lw, lh, 14);
    ctx.stroke();

    // Left Window titlebar
    ctx.fillStyle = '#F7F8FB';
    this.drawRoundedRect(lx + 1, ly + 1, lw - 2, 46, 13);
    ctx.fill();
    ctx.fillStyle = '#111827';
    ctx.font = '600 17px "Segoe UI", "PingFang SC", sans-serif';
    ctx.fillText(`Code Studio — ${this.peer.label}`, lx + 20, ly + 30);

    // Window control dots
    const dotColors = ['#E5E7EB', '#E5E7EB', '#FCA5A5'];
    dotColors.forEach((c, i) => {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(lx + lw - 76 + i * 24, ly + 24, 6, 0, Math.PI * 2);
      ctx.fill();
    });

    // Telemetry chips inside left window
    const chips = [
      { label: this.relayOnly ? 'TURN 中继链路' : 'P2P 直连链路', bg: this.relayOnly ? '#EEF3FF' : '#EDF7F0', fg: this.relayOnly ? '#1B4ED8' : '#15803D' },
      { label: `${this.videoHeight === 2160 ? '4K · 2160p' : '1080p'} · 60 FPS`, bg: '#F4F5F8', fg: '#374151' },
      { label: `光标 ${Math.round(this.cursorX * 1920)}, ${Math.round(this.cursorY * 1080)}`, bg: '#F4F5F8', fg: '#374151' }
    ];
    let cx = lx + 22;
    for (const chip of chips) {
      ctx.font = '600 14px "Segoe UI", monospace';
      const w = ctx.measureText(chip.label).width + 24;
      this.drawRoundedRect(cx, ly + 64, w, 30, 15);
      ctx.fillStyle = chip.bg;
      ctx.fill();
      ctx.fillStyle = chip.fg;
      ctx.fillText(chip.label, cx + 12, ly + 84);
      cx += w + 10;
    }

    // Code lines
    const codeLines = [
      { n: '01', c: '#6B7280', text: '// Babagan Low-Latency Remote Desktop Pipeline' },
      { n: '02', c: '#1B4ED8', text: 'export const session = {' },
      { n: '03', c: '#111827', text: `  host: "${this.peer.label}",` },
      { n: '04', c: '#111827', text: `  transport: "${this.relayOnly ? 'turn-relay' : 'p2p-direct'}",` },
      { n: '05', c: '#111827', text: `  resolution: "${this.videoHeight}p",` },
      { n: '06', c: '#15803D', text: '  localCursorSync: "RTP-epoch-aligned",' },
      { n: '07', c: '#111827', text: '  motionChannel: "unordered-zero-retransmit",' },
      { n: '08', c: '#1B4ED8', text: '};' },
      { n: '09', c: '#6B7280', text: '' },
      { n: '10', c: '#6B7280', text: '// Interactive Demo: move pointer, click or type!' },
      { n: '11', c: '#111827', text: `const cursorShape = "${this.cursorShape}";` },
      { n: '12', c: '#111827', text: `const clipboard = "${this.hostClipboard.slice(0, 34)}";` }
    ];
    ctx.font = '500 16px "Cascadia Mono", Consolas, monospace';
    codeLines.forEach((line, idx) => {
      const y = ly + 136 + idx * 34;
      ctx.fillStyle = '#9CA3AF';
      ctx.fillText(line.n, lx + 24, y);
      ctx.fillStyle = line.c;
      ctx.fillText(line.text, lx + 64, y);
    });

    // Status toast bar at bottom of left window
    if (now - this.lastToastAt < 8000) {
      this.drawRoundedRect(lx + 22, ly + lh - 64, lw - 44, 42, 10);
      ctx.fillStyle = '#EEF3FF';
      ctx.fill();
      ctx.strokeStyle = '#B8CCFC';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#1640B3';
      ctx.font = '600 15px "Segoe UI", "PingFang SC", sans-serif';
      ctx.fillText(`●  ${this.lastToast}`, lx + 38, ly + lh - 38);
    }

    // Right Window: Interactive Remote Notepad (I-Beam Cursor + Live Typing Target!)
    const rx = 836, ry = 112, rw = 696, rh = 610;
    ctx.save();
    ctx.shadowColor = 'rgba(17, 24, 39, 0.11)';
    ctx.shadowBlur = 28;
    ctx.shadowOffsetY = 10;
    this.drawRoundedRect(rx, ry, rw, rh, 14);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = this.editorFocused || this.cursorShape === 'text' ? '#1B4ED8' : '#D6DCE6';
    ctx.lineWidth = this.editorFocused || this.cursorShape === 'text' ? 2.5 : 1.5;
    this.drawRoundedRect(rx, ry, rw, rh, 14);
    ctx.stroke();

    ctx.fillStyle = this.cursorShape === 'text' ? '#EEF3FF' : '#F7F8FB';
    this.drawRoundedRect(rx + 1, ry + 1, rw - 2, 48, 13);
    ctx.fill();
    ctx.fillStyle = '#111827';
    ctx.font = '600 17px "Segoe UI", "PingFang SC", sans-serif';
    ctx.fillText('远程输入记事本（移入或点击触发 I-Beam 输入法提示）', rx + 20, ry + 31);

    // Editable area inside right window
    const ex = rx + 24, ey = ry + 72, ew = rw - 48, eh = rh - 102;
    this.drawRoundedRect(ex, ey, ew, eh, 10);
    ctx.fillStyle = '#FAFBFD';
    ctx.fill();
    ctx.strokeStyle = '#DFE3EB';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.font = '500 18px "Segoe UI", "PingFang SC", sans-serif';
    this.editorLines.forEach((line, idx) => {
      ctx.fillStyle = idx === 0 ? '#1B4ED8' : '#111827';
      ctx.fillText(line, ex + 20, ey + 42 + idx * 38);
    });
    // Blinking text caret
    if (Math.floor(now / 520) % 2 === 0) {
      const lastIdx = this.editorLines.length - 1;
      const caretX = ex + 22 + ctx.measureText(this.editorLines[lastIdx]).width;
      const caretY = ey + 24 + lastIdx * 38;
      ctx.fillStyle = '#1B4ED8';
      ctx.fillRect(caretX, caretY, 2.5, 22);
    }

    // Simulated Windows Right-Click Context Menu
    if (this.contextMenu) {
      const mx = this.contextMenu.x * W;
      const my = this.contextMenu.y * H;
      ctx.save();
      ctx.shadowColor = 'rgba(17, 24, 39, 0.18)';
      ctx.shadowBlur = 20;
      ctx.shadowOffsetY = 8;
      this.drawRoundedRect(mx, my, 210, 184, 10);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.97)';
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = '#D6DCE6';
      ctx.lineWidth = 1;
      this.drawRoundedRect(mx, my, 210, 184, 10);
      ctx.stroke();
      const items = ['刷新桌面 (F5)', '粘贴剪贴板 (Ctrl+V)', '新建文档', '显示设置', '在终端中打开'];
      ctx.font = '500 15px "Segoe UI", "PingFang SC", sans-serif';
      items.forEach((item, i) => {
        if (i === 0) {
          this.drawRoundedRect(mx + 6, my + 8, 198, 32, 6);
          ctx.fillStyle = '#EEF3FF';
          ctx.fill();
          ctx.fillStyle = '#1B4ED8';
        } else {
          ctx.fillStyle = '#111827';
        }
        ctx.fillText(item, mx + 18, my + 29 + i * 34);
      });
    }

    // Tactile click ripples on simulated remote host
    this.ripples = this.ripples.filter(r => now - r.at < 520);
    for (const r of this.ripples) {
      const p = (now - r.at) / 520;
      ctx.strokeStyle = r.button === 2 ? `rgba(21, 128, 61, ${1 - p})` : `rgba(27, 78, 216, ${1 - p})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(r.x * W, r.y * H, 10 + p * 34, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Subtle host-side pointer halo (when local cursor is not active, guarantees clear feedback)
    if (!this.cursorReady) {
      const px = this.cursorX * W;
      const py = this.cursorY * H;
      ctx.fillStyle = '#111827';
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(px, py + 24);
      ctx.lineTo(px + 6, py + 18);
      ctx.lineTo(px + 12, py + 28);
      ctx.lineTo(px + 16, py + 26);
      ctx.lineTo(px + 10, py + 16);
      ctx.lineTo(px + 18, py + 16);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Windows 11 Light Taskbar at bottom
    const th = 58;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fillRect(0, H - th, W, th);
    ctx.fillStyle = '#DFE3EB';
    ctx.fillRect(0, H - th, W, 1);

    // Centered taskbar icons
    const icons = ['#1B4ED8', '#3B82F6', '#0EA5E9', '#15803D', '#374151'];
    icons.forEach((color, idx) => {
      const ix = W / 2 - 125 + idx * 54;
      const iy = H - th + 12;
      this.drawRoundedRect(ix, iy, 34, 34, 8);
      ctx.fillStyle = idx === 0 ? '#EEF3FF' : '#F4F5F8';
      ctx.fill();
      ctx.fillStyle = color;
      this.drawRoundedRect(ix + 9, iy + 9, 16, 16, 4);
      ctx.fill();
    });

    // Live system clock
    const d = new Date();
    const timeStr = d.toTimeString().slice(0, 8);
    ctx.fillStyle = '#111827';
    ctx.font = '600 16px "Segoe UI", monospace';
    ctx.fillText(timeStr, W - 118, H - 24);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const track of this.stream.getTracks()) track.stop();
    try { this.control.close(); } catch { /* ignore */ }
    try { this.motion.close(); } catch { /* ignore */ }
    this.pc.close();
  }
}

// Initialize simulated native client bridge when in windows/android preview mode.
if (!phoneFrame && mode !== 'browser') {
  const listeners = new Set<(event: { data: unknown }) => void>();
  const postMessage = (request: ClientHostRequest) => {
    let result: unknown = { state: 'current' };
    if (request.method === 'client.info') {
      result = {
        platform: mode,
        appVersion: '0.4.2',
        protocol: 1,
        screenCapture: true,
        maxScreenFrameRate: 60,
        systemAudio: true,
        personalDevices: mode === 'windows',
        deviceName: mode === 'android' ? 'Pixel 9 Pro' : 'ThinkPad X1 Carbon',
        updateState: 'current'
      };
    } else if (request.method === 'personal.status' || request.method === 'personal.enroll') {
      result = { enrolled: true, ready: true, privileged: true };
    }
    queueMicrotask(() => {
      const reply = { v: 1, id: request.id, ok: true, result };
      if (mode === 'android') android.onmessage?.({ data: JSON.stringify(reply) });
      else for (const listener of listeners) listener({ data: reply });
    });
  };
  const transport = {
    addEventListener: (_name: string, listener: (event: { data: unknown }) => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: { data: unknown }) => void) => listeners.delete(listener),
    postMessage
  };
  const android = {
    onmessage: null as ((event: { data: string }) => void) | null,
    postMessage: (value: string) => postMessage(JSON.parse(value) as ClientHostRequest)
  };
  const target = Object.assign(
    new EventTarget(),
    mode === 'android' ? { BabaganAndroid: android } : { chrome: { webview: transport } }
  );
  initializeClientHost(target as unknown as ClientHostWindow);
}

// In-memory WebSocket shim for /api/v1/personal/signal wired to LoopbackRemoteHost
class FakePersonalSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 1;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  private host?: LoopbackRemoteHost;

  constructor() {
    super();
    queueMicrotask(() => { this.onopen?.(); });
  }

  private emitMessage(payload: Record<string, unknown>): void {
    if (this.readyState !== 1) return;
    queueMicrotask(() => {
      if (this.readyState !== 1) return;
      this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
    });
  }

  send(raw: string): void {
    try {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg.type === 'hello') {
        this.emitMessage({ type: 'ready' });
      } else if (msg.type === 'connect' && typeof msg.targetId === 'string') {
        const peer = devices.find(d => d.id === msg.targetId && d.online && d.acceptsControl);
        if (!peer) {
          this.emitMessage({ type: 'error', code: 'offline' });
          return;
        }
        this.host?.close();
        const sessionId = crypto.randomUUID();
        const relayOnly = Boolean(msg.relayOnly);
        this.emitMessage({
          type: 'session',
          sessionId,
          role: 'viewer',
          peer,
          relayOnly,
          iceServers: []
        });
        this.host = new LoopbackRemoteHost(sessionId, peer, relayOnly, payload => this.emitMessage(payload));
      } else if (msg.type === 'end') {
        this.host?.close();
        this.host = undefined;
      } else if (this.host && (msg.type === 'answer' || msg.type === 'ice' || msg.type === 'video-resolution')) {
        void this.host.handleSignal(msg);
      }
    } catch { /* ignore */ }
  }

  close(): void {
    this.readyState = 3;
    this.host?.close();
    this.host = undefined;
  }
}

if (!phoneFrame) {
  Object.defineProperty(window, 'WebSocket', { configurable: true, value: FakePersonalSocket });
}

// Desktop-mouse-to-touch helper strictly for previewing Android touchpad on a PC mouse.
if (!phoneFrame && mode === 'android') {
  let activeTouchTarget: HTMLElement | null = null;
  const forwardAsTouch = (type: string, source: PointerEvent) => {
    const target = activeTouchTarget;
    if (!target) return;
    target.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 91,
      pointerType: 'touch',
      isPrimary: true,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: source.clientX,
      clientY: source.clientY
    }));
  };
  document.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const pad = (event.target as Element | null)?.closest<HTMLElement>('.remote-control-touchpad');
    if (!pad) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    activeTouchTarget = pad;
    forwardAsTouch('pointerdown', event);
  }, true);
  document.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || !activeTouchTarget) return;
    event.stopImmediatePropagation();
    forwardAsTouch('pointermove', event);
  }, true);
  document.addEventListener('pointerup', event => {
    if (event.pointerType !== 'mouse' || !activeTouchTarget) return;
    event.stopImmediatePropagation();
    forwardAsTouch('pointerup', event);
    activeTouchTarget = null;
  }, true);
}

let signedIn = true;
const realFetch = window.fetch.bind(window);
if (!phoneFrame) {
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.origin);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url.pathname.startsWith('/downloads/')) {
      if (url.pathname.endsWith('native-release.json')) {
        return Response.json({ version: '0.4.2', url: '/downloads/BabaganSetup-0.4.2.exe', bytes: 18_420_000, sha256: 'a'.repeat(64) });
      }
      return Response.json({
        schema: 1,
        releases: {
          windows: { available: true, version: '0.4.2', url: '/downloads/clients/windows/0.4.2/BabaganClientSetup-0.4.2.exe', bytes: 42_600_000, sha256: 'b'.repeat(64) },
          android: { available: true, version: '0.4.2', url: '/downloads/clients/android/0.4.2/Babagan.apk', bytes: 24_800_000, sha256: 'c'.repeat(64) }
        }
      });
    }
    if (!url.pathname.startsWith('/api/v1/')) return realFetch(input, init);
    if (url.pathname === '/api/v1/account/session') return Response.json({ account: signedIn ? account : null });
    if (url.pathname === '/api/v1/account/login' && method === 'POST') {
      signedIn = true;
      return Response.json({ account });
    }
    if (url.pathname === '/api/v1/account/logout' && method === 'POST') {
      signedIn = false;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/v1/account/invitations' && method === 'POST') {
      return Response.json({ code: 'BabaganDemoInviteCode1234567890abcdefghijkl', expiresAt: Date.now() + 86_400_000 });
    }
    if (url.pathname === '/api/v1/personal/devices/current' && method === 'PUT') {
      return Response.json({ device: devices.find(d => d.id === currentDeviceId) ?? devices[2] });
    }
    if (url.pathname === '/api/v1/personal/devices' && method === 'GET') {
      return Response.json({ devices });
    }
    if (url.pathname.startsWith('/api/v1/personal/devices/') && method === 'DELETE') {
      const id = decodeURIComponent(url.pathname.slice('/api/v1/personal/devices/'.length));
      devices = devices.filter(device => device.id !== id);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/v1/meetings/open') {
      return Response.json({ meetings: openMeetings, maxOpenMeetings: 3 });
    }
    if (url.pathname === '/api/v1/meetings' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; meetingPassword?: string };
      const slug = `demo-meeting-${String(Date.now()).slice(-6)}abcdef`;
      const created = {
        slug,
        name: body.name || '新会议',
        status: 'created' as const,
        joinUrl: `${location.origin}/m/${slug}`,
        requiresPassword: Boolean(body.meetingPassword),
        isFull: false
      };
      openMeetings = [...openMeetings, created];
      return Response.json({ slug, joinUrl: created.joinUrl }, { status: 201 });
    }
    if (url.pathname.endsWith('/admin-end') && method === 'POST') {
      const slug = url.pathname.split('/')[4];
      openMeetings = openMeetings.filter(room => room.slug !== slug);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.startsWith('/api/v1/meetings/')) {
      const slug = url.pathname.split('/')[4];
      const room = openMeetings.find(item => item.slug === slug);
      return Response.json({
        name: room?.name ?? '产品设计评审 · Q4',
        status: room?.status ?? 'active',
        requiresPassword: room?.requiresPassword ?? false,
        isFull: false
      });
    }
    return new Response(null, { status: 404 });
  };
}

function ShowcaseTopBar({ currentRoute, onNavigate }: { currentRoute?: string; onNavigate?: (to: string) => void }) {
  const items: Array<{ label: string; to: string; external?: boolean; active?: boolean }> = [
    { label: '我的设备', to: '/devices', external: Boolean(phoneFrame) || mode !== 'windows' || autoConnect, active: !phoneFrame && mode === 'windows' && !autoConnect && currentRoute === '/devices' },
    { label: '工作台', to: '/client', external: Boolean(phoneFrame) || mode !== 'windows' || autoConnect, active: !phoneFrame && mode === 'windows' && !autoConnect && currentRoute === '/client' },
    { label: '创建会议', to: '/create', external: Boolean(phoneFrame) || mode !== 'windows' || autoConnect, active: !phoneFrame && mode === 'windows' && !autoConnect && currentRoute === '/create' },
    { label: '账号', to: '/account', external: Boolean(phoneFrame) || mode !== 'windows' || autoConnect, active: !phoneFrame && mode === 'windows' && !autoConnect && currentRoute === '/account' },
    { label: 'PC 远控桌面', to: '/qa/showcase.html?mode=windows&route=/devices&autoconnect=1&fullscreen=emulated', external: true, active: !phoneFrame && mode === 'windows' && autoConnect },
    { label: '安卓端 · 设备库', to: '/qa/showcase.html?mode=android&route=/devices&frame=phone', external: true, active: phoneFrame === 'phone' && !autoConnect },
    { label: '安卓端 · 远控窗口', to: '/qa/showcase.html?mode=android&route=/devices&autoconnect=1&fullscreen=emulated&frame=phone', external: true, active: phoneFrame === 'phone' && autoConnect && !autoFullscreen },
    { label: '安卓端 · 远控全屏', to: '/qa/showcase.html?mode=android&route=/devices&autoconnect=1&fullscreen=emulated&autofullscreen=1&frame=landscape', external: true, active: phoneFrame === 'landscape' || (mode === 'android' && autoFullscreen) },
    { label: '会议室 (共享中)', to: '/qa/preview.html?scene=receiver', external: true }
  ];

  return <div style={{
    display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
    padding: '6px 14px', background: '#EEF3FF', borderBottom: '1px solid #B8CCFC',
    fontSize: '12px', color: '#1640B3'
  }}>
    <strong style={{ fontWeight: 650 }}>Babagan 本地交互预览（实时 WebRTC 远控回环 · PC & 安卓）</strong>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
      {items.map(item => {
        const href = item.external && !item.to.startsWith('/qa/') ? `/qa/showcase.html?mode=windows&route=${encodeURIComponent(item.to)}` : item.to;
        const baseStyle = {
          minHeight: '24px', padding: '2px 9px', fontSize: '12px', borderRadius: '6px',
          background: item.active ? '#1B4ED8' : '#FFFFFF',
          color: item.active ? '#FFFFFF' : '#1B4ED8',
          border: '1px solid #B8CCFC',
          textDecoration: 'none',
          fontWeight: item.active ? 600 : 550,
          display: 'inline-flex',
          alignItems: 'center'
        } as const;
        return item.external || !onNavigate
          ? <a key={item.label} href={href} data-external="true" style={baseStyle}>{item.label}</a>
          : <button key={item.label} type="button" onClick={() => onNavigate(item.to)} style={baseStyle}>{item.label}</button>;
      })}
    </div>
  </div>;
}

function AndroidDeviceSimulator() {
  const [orientation, setOrientation] = useState<'phone' | 'landscape'>(phoneFrame === 'landscape' ? 'landscape' : 'phone');
  const childParams = new URLSearchParams(location.search);
  childParams.delete('frame');
  childParams.set('embedded', '1');
  childParams.set('mode', 'android');
  if (!childParams.has('fullscreen')) childParams.set('fullscreen', 'emulated');
  const iframeSrc = `/qa/showcase.html?${childParams.toString()}`;
  const width = orientation === 'landscape' ? 844 : 390;
  const height = orientation === 'landscape' ? 390 : 844;

  return <div style={{ minHeight: '100dvh', background: '#F4F5F8', display: 'flex', flexDirection: 'column' }}>
    <ShowcaseTopBar />
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      gap: '14px', padding: '20px 16px 32px', flex: 1
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', justifyContent: 'center' }}>
        <span style={{ fontSize: '13px', fontWeight: 600, color: '#374151' }}>
          Android 客户端真机视口 ({width} × {height})
        </span>
        <div className="segmented-switch" data-active-index={orientation === 'landscape' ? 1 : 0} style={{ width: '220px' }}>
          <span className="segmented-switch-indicator" aria-hidden="true" />
          <button type="button" onClick={() => setOrientation('phone')}>竖屏 390×844</button>
          <button type="button" onClick={() => setOrientation('landscape')}>横屏 844×390</button>
        </div>
        <a href={iframeSrc.replace('&embedded=1', '')} style={{
          fontSize: '12px', color: '#1B4ED8', textDecoration: 'none', padding: '4px 10px',
          background: '#FFFFFF', border: '1px solid #DFE3EB', borderRadius: '6px'
        }}>新页全宽打开 ↗</a>
      </div>
      <div style={{
        width: `${width + 20}px`,
        maxWidth: '100%',
        padding: '10px',
        borderRadius: '34px',
        background: '#1E2430',
        boxShadow: '0 24px 60px rgba(17, 24, 39, 0.22), 0 0 0 1px rgba(255,255,255,0.08) inset'
      }}>
        <iframe
          title="Babagan Android Client Preview"
          src={iframeSrc}
          style={{
            width: `${width}px`,
            height: `${height}px`,
            maxWidth: '100%',
            border: 'none',
            borderRadius: '24px',
            display: 'block',
            background: '#F4F5F8'
          }}
        />
      </div>
      <p style={{ margin: 0, fontSize: '12.5px', color: '#6B7280', textAlign: 'center', maxWidth: '640px' }}>
        提示：在安卓预览中可直接用鼠标拖动触控板、点击「左键 / 右键」、切换「触控板 / 指哪点哪」、点击右侧记事本触发 I-Beam「键盘 · 可输入」提示，或点击视频右下角全屏图标体验 UU 风格边缘收起手柄与底部吸附输入法条。
      </p>
    </div>
  </div>;
}

function ShowcaseShell() {
  const navigate = useNavigate();
  const loc = useLocation();

  // Auto-connect first online remote Windows device when ?autoconnect=1 is requested.
  useEffect(() => {
    if (!autoConnect) return;
    let connected = false;
    let fullscreenEntered = false;
    const poll = setInterval(() => {
      if (!connected) {
        const btn = document.querySelector<HTMLButtonElement>('.personal-connect-btn:not(:disabled)');
        if (btn) {
          connected = true;
          btn.click();
        }
        return;
      }
      if (!autoFullscreen || fullscreenEntered) {
        clearInterval(poll);
        return;
      }
      const fsBtn = document.querySelector<HTMLButtonElement>('.screen-stage-fullscreen');
      const activeControl = document.querySelector('.remote-control-active');
      if (fsBtn && activeControl) {
        fullscreenEntered = true;
        fsBtn.click();
        clearInterval(poll);
      }
    }, 140);
    return () => clearInterval(poll);
  }, []);

  return <div onClick={event => {
    const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
    if (!anchor || anchor.dataset.external === 'true') return;
    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('#') || href.startsWith('/qa/')) return;
    const url = new URL(anchor.href, location.href);
    if (url.origin === location.origin) {
      event.preventDefault();
      navigate(url.pathname + url.search);
    }
  }}>
    {!hideBar && <ShowcaseTopBar currentRoute={loc.pathname} onNavigate={to => navigate(to)} />}
    <App />
  </div>;
}

const root = createRoot(document.getElementById('root')!);
root.render(phoneFrame
  ? <AndroidDeviceSimulator />
  : <MemoryRouter initialEntries={[initialRoute]}><ShowcaseShell /></MemoryRouter>
);
import.meta.hot?.dispose(() => root.unmount());

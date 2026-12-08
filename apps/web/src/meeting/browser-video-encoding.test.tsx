import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyBrowserVideoCodecPreference, negotiatedNativeScreenEncoding, setScreenVideoEncoding } from './browser-video-encoding.js';

afterEach(() => vi.unstubAllGlobals());
const cb = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' };
const baseline = { ...cb, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42001f' };
const high = { ...cb, sdpFmtpLine: 'packetization-mode=1;profile-level-id=640032' };
const main = { ...cb, sdpFmtpLine: 'packetization-mode=1;profile-level-id=4d0032' };
const av1 = { mimeType: 'video/AV1', clockRate: 90000, sdpFmtpLine: 'level-idx=5;profile=0;tier=0' };
const rtx = { mimeType: 'video/rtx', clockRate: 90000 };
const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
const options = { codec: 'h264' as const, maxBitrate: 8_000_000, frameRate: 60, degradationPreference: 'maintain-framerate' as const };

describe('Cloudflare hardware-first codec offer', () => {
  it('prevents an SFU preference for software-only CBP from overriding hardware H264', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, cb, baseline, high, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: vi.fn(async (config: MediaEncodingConfiguration) => ({
      supported: true, powerEfficient: !config.video!.contentType.includes('42e01f')
    })) } });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, options, 'hardware', { width: 5120, height: 2160 });
    expect(navigator.mediaCapabilities.encodingInfo).toHaveBeenCalledWith(expect.objectContaining({ video: expect.objectContaining({ width: 2560, height: 1080 }) }));
    const offered = setCodecPreferences.mock.calls[0][0] as RTCRtpCodec[];
    expect(offered).toEqual([high, baseline, rtx]);
    // Real SFU answer chooses CBP if present, regardless of its offer position.
    const chosen = offered.find(c => c.sdpFmtpLine?.includes('42e01f')) ?? offered[0];
    expect(chosen).toBe(high);
  });
  it('keeps the established fallback offer in compatibility mode', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, cb, high, rtx] }) });
    const encodingInfo = vi.fn(); vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo } });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, options, 'compatible', {});
    expect(setCodecPreferences).toHaveBeenCalledWith([high, cb, vp8, rtx]);
    expect(encodingInfo).not.toHaveBeenCalled();
  });
  it('preserves the existing hardware H264 non-High fallback order for an explicit codec', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [main, baseline, high, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async () => ({ supported: true, powerEfficient: true }) } });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, { ...options, nativeCapture: true }, 'hardware', {});
    expect(setCodecPreferences).toHaveBeenCalledWith([high, main, baseline, rtx]);
  });
  it.each(['unavailable', 'software', 'throws'])('falls back safely when hardware capability is %s', async mode => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, cb, high, rtx] }) });
    vi.stubGlobal('navigator', mode === 'unavailable' ? {} : { mediaCapabilities: { encodingInfo: async () => {
      if (mode === 'throws') throw new Error('unsupported capability query');
      return { supported: true, powerEfficient: false };
    } } });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, options, 'hardware', {});
    expect(setCodecPreferences).toHaveBeenCalledWith([high, cb, vp8, rtx]);
  });
  it('bounds an unresponsive capability probe and retains compatibility', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [cb, high, rtx] }) });
      vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: () => new Promise(() => {}) } });
      const setCodecPreferences = vi.fn();
      const pending = applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, options, 'hardware', {});
      await vi.advanceTimersByTimeAsync(1000); await pending;
      expect(setCodecPreferences).toHaveBeenCalledWith([high, cb, rtx]);
    } finally { vi.useRealTimers(); }
  });
});

describe('native capture Auto offer', () => {
  const nativeOptions = { ...options, codec: 'auto' as const, nativeCapture: true, maxBitrate: 20_000_000 };
  it('offers all efficient profiles before software AV1 and retains repair codecs', async () => {
    const softwareAv1 = { ...av1, sdpFmtpLine: 'level-idx=5;profile=1;tier=0' };
    const packetizationZero = { ...high, sdpFmtpLine: 'packetization-mode=0;profile-level-id=640032' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, main, softwareAv1, cb, baseline, av1, high, packetizationZero, rtx] }) });
    const encodingInfo = vi.fn(async (config: MediaEncodingConfiguration) => ({
      supported: true, powerEfficient: !/profile=1|42e01f/.test(config.video!.contentType)
    }));
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo } });
    const setCodecPreferences = vi.fn();
    const result = await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'hardware', { width: 3840, height: 2160 });
    expect(encodingInfo).toHaveBeenCalledWith({ type: 'webrtc', video: {
      contentType: 'video/AV1;level-idx=5;profile=0;tier=0', width: 1920, height: 1080, bitrate: 20_000_000, framerate: 60
    } });
    expect(encodingInfo.mock.calls.some(([config]) => config.video!.contentType.includes('packetization-mode=0'))).toBe(false);
    expect(setCodecPreferences).toHaveBeenCalledWith([av1, high, baseline, main, vp8, softwareAv1, cb, packetizationZero, rtx]);
    expect(result?.hardwareAv1Profiles).toEqual(['0']);
  });

  it('prefers hardware H264 and VP8 to software AV1', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, baseline, high, av1, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (config: MediaEncodingConfiguration) => ({ supported: true, powerEfficient: !config.video!.contentType.startsWith('video/AV1') }) } });
    const setCodecPreferences = vi.fn();
    expect((await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'hardware', {}))?.hardwareAv1Profiles).toEqual([]);
    expect(setCodecPreferences).toHaveBeenCalledWith([high, baseline, vp8, av1, rtx]);
  });

  it.each([true, false])('prefers mutually negotiated efficient HEVC over software AV1 (HEVC efficient: %s)', async efficient => {
    const hevc = { mimeType: 'video/H265', clockRate: 90000, sdpFmtpLine: 'profile-id=1;tier-flag=0' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, high, hevc, av1, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (config: MediaEncodingConfiguration) => ({
      supported: true, smooth: true, powerEfficient: efficient && config.video!.contentType.startsWith('video/H265')
    }) } });
    const setCodecPreferences = vi.fn();
    const selection = await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'hardware', {}, 'p2p');
    expect(setCodecPreferences).toHaveBeenCalledWith(efficient ? [hevc, av1, high, vp8, rtx] : [av1, high, vp8, rtx]);
    const h264 = { ...high, payloadType: 96 }, h265 = { ...hevc, payloadType: 97 }, a1 = { ...av1, payloadType: 98 };
    expect(negotiatedNativeScreenEncoding(selection!, [h264, h265, a1])).toEqual({ codec: efficient ? h265 : a1 });
    expect(negotiatedNativeScreenEncoding(selection!, [h264, h265])).toEqual({ codec: efficient ? h265 : h264 });
    expect(negotiatedNativeScreenEncoding(selection!, [h264])).toEqual({ codec: h264 });
  });

  it('keeps H.265 then H.264 ahead of AV1 through the browser fallback offer and answer', async () => {
    const hevc = { mimeType: 'video/H265', clockRate: 90000, sdpFmtpLine: 'profile-id=1;tier-flag=0' };
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [av1, vp8, high, hevc, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (config: MediaEncodingConfiguration) => ({
      supported: true, smooth: true, powerEfficient: config.video!.contentType !== vp8.mimeType
    }) } });
    const setCodecPreferences = vi.fn();
    const selection = await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver,
      { ...nativeOptions, encodingEngine: 'native-hevc-first' }, 'hardware', {}, 'p2p');
    const h264 = { ...high, payloadType: 96 }, h265 = { ...hevc, payloadType: 97 }, a1 = { ...av1, payloadType: 98 };
    expect(setCodecPreferences).toHaveBeenCalledWith([hevc, high, av1, vp8, rtx]);
    expect(negotiatedNativeScreenEncoding(selection!, [a1, h264, h265])).toEqual({ codec: h265 });
    expect(negotiatedNativeScreenEncoding(selection!, [a1, h264])).toEqual({ codec: h264 });
    expect(negotiatedNativeScreenEncoding(selection!, [a1])).toEqual({ codec: a1, scalabilityMode: 'L1T1' });
  });

  it.each(['absent', 'throws'])('orders advertised formats when the capability probe is %s', async mode => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, high, av1, rtx] }) });
    vi.stubGlobal('navigator', mode === 'absent' ? {} : { mediaCapabilities: { encodingInfo: async () => {
      throw new Error('Unsupported query');
    } } });
    const setCodecPreferences = vi.fn();
    expect((await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'hardware', {}))?.hardwareAv1Profiles).toEqual([]);
    expect(setCodecPreferences).toHaveBeenCalledWith([av1, high, vp8, rtx]);
  });

  it.each([true, false])('skips unavailable AV1 and falls back according to H264 support (%s)', async h264Supported => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, av1, high, rtx] }) });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: async (config: MediaEncodingConfiguration) => ({
      supported: h264Supported && config.video!.contentType.startsWith('video/H264'), powerEfficient: false
    }) } });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'hardware', {});
    expect(setCodecPreferences).toHaveBeenCalledWith(h264Supported ? [high, vp8, rtx] : [vp8, rtx]);
  });

  it.each(['h264', 'vp8'] as const)('preserves the explicit %s codec even for native capture', async codec => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [av1, baseline, high, vp8, rtx] }) });
    const encodingInfo = vi.fn<(config: MediaEncodingConfiguration) => Promise<{ supported: boolean; powerEfficient: boolean }>>().mockResolvedValue({ supported: true, powerEfficient: true });
    vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo } });
    const setCodecPreferences = vi.fn();
    const result = await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, { ...nativeOptions, codec }, 'hardware', {});
    expect((setCodecPreferences.mock.calls[0][0] as RTCRtpCodec[])[0].mimeType).toBe(codec === 'h264' ? 'video/H264' : 'video/VP8');
    expect(encodingInfo.mock.calls.some(([config]) => (config as MediaEncodingConfiguration).video!.contentType.startsWith('video/AV1'))).toBe(false);
    expect(result).toBeUndefined();
  });

  it('keeps the ordinary browser capture Auto policy', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [av1, high, rtx] }) });
    const encodingInfo = vi.fn(); vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo } });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, { ...nativeOptions, nativeCapture: false }, 'hardware', {});
    expect(encodingInfo).not.toHaveBeenCalled(); expect(setCodecPreferences).not.toHaveBeenCalled();
  });

  it('applies native Auto even after the user selected compatibility for manual H264', async () => {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, high, av1, rtx] }) });
    const setCodecPreferences = vi.fn();
    await applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'compatible', {});
    expect(setCodecPreferences).toHaveBeenCalledWith([av1, high, vp8, rtx]);
  });

  it('keeps completed probes at the deadline and ignores late results', async () => {
    vi.useFakeTimers();
    try {
      const lateAv1 = { ...av1, sdpFmtpLine: 'profile=1' };
      vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [vp8, lateAv1, cb, high, av1, rtx] }) });
      let finish!: (result: { supported: boolean; powerEfficient: boolean }) => void;
      const query = new Promise<{ supported: boolean; powerEfficient: boolean }>(resolve => { finish = resolve; });
      vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: (config: MediaEncodingConfiguration) => {
        const type = config.video!.contentType;
        if (type.includes('profile=1')) return query;
        return Promise.resolve({ supported: !type.includes('42e01f'), powerEfficient: true });
      } } });
      const setCodecPreferences = vi.fn();
      const pending = applyBrowserVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, nativeOptions, 'hardware', {});
      await vi.advanceTimersByTimeAsync(1000);
      expect((await pending)?.hardwareAv1Profiles).toEqual(['0']);
      expect(setCodecPreferences).toHaveBeenCalledWith([av1, high, vp8, lateAv1, rtx]);
      finish({ supported: true, powerEfficient: true }); await Promise.resolve(); await Promise.resolve();
      expect(setCodecPreferences).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('negotiated screen sender codec', () => {
  const hardware = { hardwareAv1Profiles: ['0'] };
  const hw = { ...av1, payloadType: 96 };
  const sw = { ...av1, sdpFmtpLine: 'profile=1', payloadType: 97 };
  const fallback = { ...high, payloadType: 98 };
  it('prefers the agreed hardware profile even when the receiver orders software AV1 first', () => {
    expect(negotiatedNativeScreenEncoding(hardware, [fallback, sw, hw])).toEqual({ codec: hw, scalabilityMode: 'L1T1' });
    expect(negotiatedNativeScreenEncoding(hardware, [fallback, sw])).toEqual({ codec: sw });
    expect(negotiatedNativeScreenEncoding(hardware, [fallback])).toEqual({ codec: fallback });
    expect(negotiatedNativeScreenEncoding(hardware, [{ ...rtx, payloadType: 99 }])).toBeUndefined();
  });
  it.each([1, 2])('keeps sender limits when optional codec parameters are rejected %i time(s)', async rejections => {
    let transaction = 0;
    const setParameters = vi.fn(async () => { if (transaction <= rejections) throw new Error('unsupported parameter'); });
    const sender = { setParameters, getParameters: () => ({
      transactionId: String(++transaction), encodings: [{ active: true }], codecs: [hw]
    }) } as unknown as RTCRtpSender;
    await setScreenVideoEncoding(sender, { maxBitrate: 10_000_000 }, hardware);
    expect(setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      transactionId: String(rejections + 1), degradationPreference: 'maintain-resolution',
      encodings: [{ active: true, maxBitrate: 10_000_000, ...(rejections === 1 ? { codec: hw } : {}) }]
    }));
  });
});

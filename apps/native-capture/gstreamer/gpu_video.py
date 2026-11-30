"""Windows DXGI to NVENC using Direct3D11 textures for every raw frame."""

from collections import deque
import ctypes
from ctypes import wintypes
from functools import cache
import re
import threading
import time


_D3D11 = 'memory:D3D11Memory'
_ENCODED_CAPS = {
    'av1': 'video/x-av1,profile=main,stream-format=obu-stream,alignment=tu',
    'h265': 'video/x-h265,profile=main,stream-format=byte-stream,alignment=au',
    'h264': 'video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au',
}


@cache
def _input_desktop_functions():
    user32 = ctypes.WinDLL('user32')
    open_desktop = user32.OpenInputDesktop
    open_desktop.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    open_desktop.restype = wintypes.HANDLE
    read_information = user32.GetUserObjectInformationW
    read_information.argtypes = (wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD)
    read_information.restype = wintypes.BOOL
    close_desktop = user32.CloseDesktop
    close_desktop.argtypes = (wintypes.HANDLE,)
    close_desktop.restype = wintypes.BOOL
    return open_desktop, read_information, close_desktop


def _ordinary_desktop_available():
    open_desktop, read_information, close_desktop = _input_desktop_functions()
    desktop = open_desktop(0, False, 1)  # DESKTOP_READOBJECTS
    if not desktop:
        return False
    try:
        name = ctypes.create_unicode_buffer(32)
        required = wintypes.DWORD()
        return bool(read_information(desktop, 2, name, ctypes.sizeof(name), ctypes.byref(required))  # UOI_NAME
                    and name.value == 'Default')
    finally:
        close_desktop(desktop)


def _video_rate(bitrate_bps):
    if type(bitrate_bps) is not int or not 100_000 <= bitrate_bps <= 40_000_000:
        raise ValueError('Invalid GPU video bitrate')
    # GStreamer's NVENC plugin converts these properties with a factor of 1024.
    return (bitrate_bps + 512) // 1024, (bitrate_bps + 10239) // 10240


def _libraries():
    import gi
    gi.require_version('GstD3D11', '1.0')
    gi.require_version('GstVideo', '1.0')
    from gi.repository import GLib, GstD3D11, GstVideo
    return GLib, GstD3D11, GstVideo


def _make(gst, name):
    factory = gst.ElementFactory.find(name)
    element = factory.create(None) if factory is not None else None
    if element is None:
        raise ValueError('Required GStreamer GPU video element is unavailable')
    return element


def _encoder(gst, codec, caps, adapter_luid):
    selector = re.compile(r'nvd3d11' + codec + r'(?:device[0-9]+)?enc')
    factories = sorted(gst.Registry.get().get_feature_list_by_plugin('nvcodec'),
                       key=lambda factory: factory.get_name())
    for factory in factories:
        if not selector.fullmatch(factory.get_name()):
            continue
        element = factory.create(None)
        if element is None or not element.get_static_pad('sink').get_pad_template_caps().can_intersect(caps):
            continue
        if adapter_luid is None or element.get_property('adapter-luid') == adapter_luid:
            return element
    raise ValueError('No matching Direct3D11 NVENC encoder for this display and format')


def probe(gst):
    """Report factory support without opening a monitor or encoder session."""
    try:
        _libraries()
    except (ImportError, ValueError, OSError):
        return []
    if not all(gst.ElementFactory.find(name) for name in ('d3d11screencapturesrc', 'd3d11convert')):
        return []
    supported = []
    caps = gst.Caps.from_string(f'video/x-raw({_D3D11}),format=NV12')
    for codec in _ENCODED_CAPS:
        try:
            _encoder(gst, codec, caps, None)
        except ValueError:
            continue
        supported.append(codec)
    return supported


def create(gst, pipeline, *, codec, width, height, fps, bitrate_bps, monitor_handle, adapter_luid=None):
    """Create an unlinked chain whose final element feeds the caller's RTP parser."""
    if type(monitor_handle) is not int or not 0 < monitor_handle < 2 ** 64:
        raise ValueError('A verified monitor handle is required for DXGI capture')
    if (codec not in _ENCODED_CAPS or type(width) is not int or type(height) is not int
            or min(width, height) < 2 or width % 2 or height % 2 or width * height > 8_294_400
            or type(fps) is not int or fps not in (30, 60)):
        raise ValueError('Unsupported GPU video codec or format')
    _video_rate(bitrate_bps)
    if adapter_luid is not None and (type(adapter_luid) is not int or not -(2 ** 63) <= adapter_luid < 2 ** 63):
        raise ValueError('Invalid GPU adapter')
    source = _make(gst, 'd3d11screencapturesrc')
    gst.util_set_object_arg(source, 'capture-api', 'dxgi')
    source.set_property('monitor-handle', monitor_handle)
    source.set_property('show-cursor', True)
    return _build(gst, pipeline, source, codec, width, height, fps, bitrate_bps, adapter_luid, verify_dxgi=True)


def _build(gst, pipeline, source, codec, width, height, fps, bitrate_bps, adapter_luid, *, verify_dxgi=False):
    glib, d3d11, video = _libraries()
    bgra_caps = gst.Caps.from_string(f'video/x-raw({_D3D11}),format=BGRA,framerate={fps}/1,pixel-aspect-ratio=1/1')
    nv12_caps = gst.Caps.from_string(f'video/x-raw({_D3D11}),format=NV12,width={width},height={height},'
                                    f'framerate={fps}/1,pixel-aspect-ratio=1/1,colorimetry=bt709')
    encoder = _encoder(gst, codec, nv12_caps, adapter_luid)
    luid = encoder.get_property('adapter-luid')
    device = d3d11.D3D11Device.new_for_adapter_luid(luid, 0)
    if device is None or not device.get_property('hardware') or device.get_property('vendor-id') != 0x10de:
        raise ValueError('The NVIDIA Direct3D11 adapter could not be initialized')
    rate, vbv = _video_rate(bitrate_bps)
    for name, value in {'gop-size': fps // 2, 'bframes': 0, 'rc-lookahead': 0, 'zerolatency': True,
                        'bitrate': rate, 'vbv-buffer-size': vbv}.items():
        encoder.set_property(name, value)
    for name, nick in (('preset', 'p3'), ('tune', 'ultra-low-latency'), ('rc-mode', 'cbr')):
        gst.util_set_object_arg(encoder, name, nick)
    if encoder.find_property('repeat-sequence-header') is not None:
        encoder.set_property('repeat-sequence-header', True)
    if not (int(encoder.find_property('bitrate').flags) & gst.PARAM_MUTABLE_PLAYING):
        raise ValueError('This NVENC encoder cannot change bitrate while streaming')

    bgra = _make(gst, 'capsfilter')
    bgra.set_property('caps', bgra_caps)
    convert = _make(gst, 'd3d11convert')
    convert.set_property('adapter', device.get_property('adapter'))
    if not verify_dxgi and source.find_property('adapter') is not None:
        source.set_property('adapter', device.get_property('adapter'))
    nv12 = _make(gst, 'capsfilter')
    nv12.set_property('caps', nv12_caps)
    queue = _make(gst, 'queue')
    queue.set_property('max-size-buffers', 2)
    queue.set_property('max-size-bytes', 0)
    queue.set_property('max-size-time', 0)
    gst.util_set_object_arg(queue, 'leaky', 'downstream')
    output = _make(gst, 'capsfilter')
    output.set_property('caps', gst.Caps.from_string(_ENCODED_CAPS[codec]))
    elements = (source, bgra, convert, nv12, queue, encoder, output)
    for element in elements:
        pipeline.add(element)
    # The converter and the encoder share a device on the monitor's adapter.
    # DXGI resolves the HMONITOR itself. The raw pad guards reject a display
    # that actually belongs to another adapter or falls back to WGC.
    pipeline.set_context(d3d11.d3d11_context_new(device))
    return GpuVideo(gst, glib, d3d11, video, device, elements, bitrate_bps, verify_dxgi)


class GpuVideo:
    def __init__(self, gst, glib, d3d11, video, device, elements, bitrate_bps, verify_dxgi):
        self.gst, self.glib, self.d3d11, self.video = gst, glib, d3d11, video
        self.device = device
        self.elements = elements
        self.source, _, _, nv12, _, self.encoder, _ = elements
        self.verify_dxgi = verify_dxgi
        self.encoder_pad = self.encoder.get_static_pad('src')
        self._luid = device.get_property('adapter-luid')
        self._lock = threading.Lock()
        self._failed = False
        self._bitrate = bitrate_bps
        self._capture = {}
        self._encode = {}
        self._force_count = 0
        self._key_pending = None
        self._rtp_pad = None
        self._rtp_capture = {}
        self._rtp_window = deque(maxlen=240)
        self._rtp_total_ns = 0
        self._stats = {'capturedFrames': 0, 'convertedFrames': 0, 'encoderInputFrames': 0,
                       'encodedFrames': 0, 'encodedBytes': 0, 'keyframes': 0,
                       'encoderKeyEvents': 0, 'captureToRtpMatchedFrames': 0}
        for pad, stage in ((self.source.get_static_pad('src'), 'capture'),
                           (nv12.get_static_pad('src'), 'convert'),
                           (self.encoder.get_static_pad('sink'), 'encoder')):
            pad.add_probe(gst.PadProbeType.BUFFER, self._raw_frame, stage)
        self.encoder_pad.add_probe(gst.PadProbeType.BUFFER, self._encoded_frame)
        self.encoder_pad.add_probe(gst.PadProbeType.EVENT_UPSTREAM, self._key_event)

    def observe_rtp(self, pad):
        """Measure the first actual RTP packet for each matched captured frame."""
        if self._rtp_pad is None:
            self._rtp_pad = pad
            pad.add_probe(self.gst.PadProbeType.BUFFER | self.gst.PadProbeType.BUFFER_LIST, self._rtp_submit)
        elif self._rtp_pad != pad:
            raise ValueError('GPU video already observes an RTP pad')

    def set_bitrate(self, bitrate_bps):
        rate, _ = _video_rate(bitrate_bps)
        if self.encoder.get_property('bitrate') != rate:
            self.encoder.set_property('bitrate', rate)
        with self._lock:
            self._bitrate = bitrate_bps

    def request_keyframe(self):
        with self._lock:
            self._force_count += 1
            count = self._force_count
            expected_event = self._stats['encoderKeyEvents'] + 1
        event = self.video.video_event_new_upstream_force_key_unit(self.gst.CLOCK_TIME_NONE, True, count)
        accepted = self.encoder_pad.send_event(event)
        if not accepted:
            with self._lock:
                if self._stats['encoderKeyEvents'] == expected_event:
                    self._key_pending = None
        return accepted

    def stats(self):
        encoder_rate = self.encoder.get_property('bitrate') * 1024
        with self._lock:
            result = {
                **self._stats,
                'bitrateTargetBps': self._bitrate,
                'encoderBitrateBps': encoder_rate,
                'encoderAdapterLuid': str(self._luid),
                'forceKeyRequests': self._force_count,
                'gpuVideoFailed': self._failed,
            }
            if self._rtp_window:
                window = sorted(self._rtp_window)
                rank = (len(window) * 95 + 99) // 100 - 1
                result.update(
                    captureToRtpMeanMs=round(self._rtp_total_ns / result['captureToRtpMatchedFrames'] / 1_000_000, 2),
                    captureToRtpP95Ms=round(window[rank] / 1_000_000, 2),
                    captureToRtpWindowFrames=len(window),
                )
            return result

    def _error(self, text):
        with self._lock:
            if self._failed:
                return self.gst.PadProbeReturn.DROP
            self._failed = True
        error = self.glib.Error.new_literal(self.gst.StreamError.quark(), text, self.gst.StreamError.FAILED)
        self.source.post_message(self.gst.Message.new_error(self.source, error, text))
        return self.gst.PadProbeReturn.DROP

    def _running_pts(self, pad, buffer):
        event = pad.get_sticky_event(self.gst.EventType.SEGMENT, 0)
        if event is None or buffer.pts == self.gst.CLOCK_TIME_NONE:
            return self.gst.CLOCK_TIME_NONE
        return event.parse_segment().to_running_time(self.gst.Format.TIME, buffer.pts)

    @staticmethod
    def _remember(store, pts, now):
        store[pts] = now
        if len(store) > 120:
            del store[next(iter(store))]

    def _raw_frame(self, pad, info, stage):
        if self._failed:
            return self.gst.PadProbeReturn.DROP
        buffer = info.get_buffer()
        if buffer is None:
            return self.gst.PadProbeReturn.OK
        if self.verify_dxgi:
            if self.source.get_property('capture-api').value_nick != 'dxgi':
                return self._error('The authorized monitor could not be captured using DXGI')
            # GStreamer retries lost DXGI duplication. Forward new frames only on the ordinary desktop.
            if stage == 'capture' and not _ordinary_desktop_available():
                return self.gst.PadProbeReturn.DROP
        if not buffer.n_memory():
            return self._error('GPU video did not produce a Direct3D11 texture')
        for index in range(buffer.n_memory()):
            memory = buffer.peek_memory(index)
            if not self.d3d11.is_d3d11_memory(memory):
                return self._error('GPU video negotiated a non-Direct3D11 memory buffer')
            device = getattr(memory.allocator, 'device', None)
            if device is None or device.get_property('adapter-luid') != self._luid:
                return self._error('The monitor and the NVIDIA encoder do not share a Direct3D11 adapter')

        now = time.perf_counter_ns()
        pts = self._running_pts(pad, buffer)
        with self._lock:
            self._stats[stage + 'Memory'] = self.d3d11.D3D11_MEMORY_NAME
            if stage == 'capture' and self.verify_dxgi:
                self._stats['captureApi'] = 'dxgi'
            self._stats[stage + 'SharedDevice'] = device == self.device
            if stage == 'capture':
                self._stats['capturedFrames'] += 1
                if pts != self.gst.CLOCK_TIME_NONE:
                    self._remember(self._capture, pts, now)
            elif stage == 'convert':
                self._stats['convertedFrames'] += 1
                self._record_latency('convertMaxMs', self._capture.get(pts), now)
            else:
                self._stats['encoderInputFrames'] += 1
                if pts != self.gst.CLOCK_TIME_NONE:
                    self._remember(self._encode, pts, now)
                    pending = self._key_pending
                    if pending and pending['input'] is None and (pending['pts'] is None or pts >= pending['pts']):
                        pending['input'] = pts
                        self._stats['lastKeyEventNextInputPtsNs'] = pts
        return self.gst.PadProbeReturn.OK

    def _record_latency(self, name, started, now):
        if started is not None:
            elapsed = round((now - started) / 1_000_000, 2)
            self._stats[name] = max(self._stats.get(name, 0), elapsed)

    def _encoded_frame(self, pad, info):
        buffer = info.get_buffer()
        if buffer is None:
            return self.gst.PadProbeReturn.OK
        pts = self._running_pts(pad, buffer)
        now = time.perf_counter_ns()
        with self._lock:
            self._stats['encodedFrames'] += 1
            self._stats['encodedBytes'] += buffer.get_size()
            self._record_latency('encodeMaxMs', self._encode.pop(pts, None), now)
            captured_at = self._capture.pop(pts, None)
            self._record_latency('captureToEncodeMaxMs', captured_at, now)
            if self._rtp_pad is not None and captured_at is not None:
                self._remember(self._rtp_capture, pts, captured_at)
            if not buffer.has_flags(self.gst.BufferFlags.DELTA_UNIT):
                self._stats['keyframes'] += 1
                if pts != self.gst.CLOCK_TIME_NONE:
                    self._stats['lastKeyframePtsNs'] = pts
                    pending = self._key_pending
                    if pending and pending['input'] is not None and pts >= pending['input']:
                        self._stats['lastKeyEventOutputPtsNs'] = pts
                        self._stats['lastForceKeyMs'] = round((now - pending['at']) / 1_000_000, 2)
                        self._key_pending = None
        return self.gst.PadProbeReturn.OK

    def _key_event(self, _pad, info):
        event = info.get_event()
        if event is None or event.type != self.gst.EventType.CUSTOM_UPSTREAM:
            return self.gst.PadProbeReturn.OK
        parsed, pts, headers, _ = self.video.video_event_parse_upstream_force_key_unit(event)
        if parsed:
            target = None if pts == self.gst.CLOCK_TIME_NONE else pts
            with self._lock:
                self._key_pending = {'at': time.perf_counter_ns(), 'pts': target, 'input': None}
                self._stats['encoderKeyEvents'] += 1
                self._stats['lastKeyEventAllHeaders'] = headers
                self._stats.pop('lastKeyEventNextInputPtsNs', None)
                self._stats.pop('lastKeyEventRequestedPtsNs', None)
                self._stats.pop('lastKeyEventOutputPtsNs', None)
                self._stats.pop('lastForceKeyMs', None)
                if target is not None:
                    self._stats['lastKeyEventRequestedPtsNs'] = target
        return self.gst.PadProbeReturn.OK

    def _rtp_submit(self, pad, info):
        if info.type & self.gst.PadProbeType.BUFFER_LIST:
            items = info.get_buffer_list()
            buffers = (items.get(index) for index in range(items.length())) if items else ()
        else:
            buffers = (info.get_buffer(),)
        now = time.perf_counter_ns()
        last_pts = None
        for buffer in buffers:
            if buffer is None:
                continue
            pts = self._running_pts(pad, buffer)
            if pts == last_pts:
                continue
            last_pts = pts
            with self._lock:
                started = self._rtp_capture.pop(pts, None)
                if started is not None:
                    elapsed = now - started
                    self._rtp_total_ns += elapsed
                    self._rtp_window.append(elapsed)
                    self._stats['captureToRtpMatchedFrames'] += 1
        return self.gst.PadProbeReturn.OK

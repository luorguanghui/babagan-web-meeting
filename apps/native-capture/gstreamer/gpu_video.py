"""Windows DXGI to NVENC using Direct3D11 textures for every raw frame."""

from collections import deque
import ctypes
from ctypes import wintypes
import json
import os
import re
import struct
import threading
import time


_D3D11 = 'memory:D3D11Memory'
_SECURE_MAGIC = 0x4247464D
_SECURE_STATE = 1
_SECURE_BGRA_FRAME = 2
_SECURE_HEADER = struct.Struct('>IBIIQI')
_SECURE_PIPE_RE = re.compile(r'^BabaganCapture\.[a-f0-9]{32}$')
_SECURE_TOKEN_RE = re.compile(r'^[a-f0-9]{64}$')
_ENCODED_CAPS = {
    'av1': 'video/x-av1,profile=main,stream-format=obu-stream,alignment=tu',
    'h265': 'video/x-h265,profile=main,stream-format=byte-stream,alignment=au',
    'h264': 'video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au',
}


def _validate_secure_capture(secure_capture):
    if secure_capture is None:
        return None
    if not isinstance(secure_capture, dict):
        raise ValueError('Invalid secure capture configuration')
    pipe = secure_capture.get('pipe')
    token = secure_capture.get('token')
    if (not isinstance(pipe, str) or not _SECURE_PIPE_RE.fullmatch(pipe)
            or not isinstance(token, str) or not _SECURE_TOKEN_RE.fullmatch(token)):
        raise ValueError('Invalid secure capture pipe or token')
    return {'pipe': pipe, 'token': token}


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


def create(gst, pipeline, *, codec, width, height, fps, bitrate_bps, monitor_handle, adapter_luid=None,
           secure_capture=None):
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
    secure = _validate_secure_capture(secure_capture)
    source = _make(gst, 'd3d11screencapturesrc')
    gst.util_set_object_arg(source, 'capture-api', 'dxgi')
    source.set_property('monitor-handle', monitor_handle)
    source.set_property('show-cursor', True)
    return _build(gst, pipeline, source, codec, width, height, fps, bitrate_bps, adapter_luid,
                  verify_dxgi=True, secure_capture=secure)


def _build(gst, pipeline, source, codec, width, height, fps, bitrate_bps, adapter_luid, *,
           verify_dxgi=False, secure_capture=None):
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
    for name, value in {'gop-size': fps * 2, 'bframes': 0, 'rc-lookahead': 0, 'zerolatency': True,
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

    secure_bridge = None
    if secure_capture is not None and gst.ElementFactory.find('input-selector') and gst.ElementFactory.find('d3d11upload'):
        selector = _make(gst, 'input-selector')
        selector.set_property('sync-streams', False)
        if selector.find_property('drop-backwards') is not None:
            selector.set_property('drop-backwards', False)

        secure_src = _make(gst, 'appsrc')
        secure_src.set_property('is-live', True)
        secure_src.set_property('format', gst.Format.TIME)
        secure_src.set_property('block', False)
        secure_src.set_property('max-buffers', 2)
        secure_src.set_property('max-bytes', 0)
        gst.util_set_object_arg(secure_src, 'leaky-type', 'downstream')
        secure_src.set_property('caps', gst.Caps.from_string(
            f'video/x-raw,format=BGRA,width={width},height={height},framerate={fps}/1,pixel-aspect-ratio=1/1'))
        secure_upload = _make(gst, 'd3d11upload')
        secure_bgra = _make(gst, 'capsfilter')
        secure_bgra.set_property('caps', gst.Caps.from_string(
            f'video/x-raw({_D3D11}),format=BGRA,width={width},height={height},framerate={fps}/1,pixel-aspect-ratio=1/1'))

        for element in (source, bgra, secure_src, secure_upload, secure_bgra, selector, convert, nv12, queue, encoder, output):
            pipeline.add(element)
        if not source.link(bgra) or not secure_src.link(secure_upload) or not secure_upload.link(secure_bgra):
            raise ValueError('Failed to link secure desktop capture branch')
        dxgi_pad = selector.request_pad_simple('sink_%u')
        secure_pad = selector.request_pad_simple('sink_%u')
        if (dxgi_pad is None or secure_pad is None
                or bgra.get_static_pad('src').link(dxgi_pad) != gst.PadLinkReturn.OK
                or secure_bgra.get_static_pad('src').link(secure_pad) != gst.PadLinkReturn.OK):
            raise ValueError('Failed to attach capture inputs to input-selector')
        selector.set_property('active-pad', dxgi_pad)
        elements = (selector, convert, nv12, queue, encoder, output)
        secure_bridge = {
            'config': secure_capture,
            'pipeline': pipeline,
            'selector': selector,
            'dxgi_pad': dxgi_pad,
            'secure_pad': secure_pad,
            'secure_src': secure_src,
            'secure_bgra': secure_bgra,
            'width': width,
            'height': height,
            'fps': fps,
        }
    else:
        elements = (source, bgra, convert, nv12, queue, encoder, output)
        for element in elements:
            pipeline.add(element)

    # The converter and the encoder share a device on the monitor's adapter.
    # DXGI resolves the HMONITOR itself. The raw pad guards reject a display
    # that actually belongs to another adapter or falls back to WGC.
    pipeline.set_context(d3d11.d3d11_context_new(device))
    return GpuVideo(gst, glib, d3d11, video, device, source, nv12, encoder, elements, bitrate_bps, verify_dxgi,
                    secure_bridge=secure_bridge)


class _WinPipeClient:
    """Cancellable Windows Named Pipe client for secure desktop BGRA frame streaming."""

    def __init__(self, pipe_name):
        self._kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        self._kernel32.CreateFileW.restype = wintypes.HANDLE
        self._kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        ]
        self._kernel32.ReadFile.restype = wintypes.BOOL
        self._kernel32.ReadFile.argtypes = [
            wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
        ]
        self._kernel32.WriteFile.restype = wintypes.BOOL
        self._kernel32.WriteFile.argtypes = [
            wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
        ]
        self._kernel32.CancelIoEx.restype = wintypes.BOOL
        self._kernel32.CancelIoEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
        self._kernel32.CloseHandle.restype = wintypes.BOOL
        self._kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

        path = r'\\.\pipe\\' + pipe_name
        GENERIC_READ_WRITE = 0xC0000000
        OPEN_EXISTING = 3
        INVALID_HANDLE = wintypes.HANDLE(-1).value
        handle = self._kernel32.CreateFileW(path, GENERIC_READ_WRITE, 0, None, OPEN_EXISTING, 0, None)
        if handle in (0, INVALID_HANDLE, -1):
            raise OSError(ctypes.get_last_error(), 'Unable to open secure capture pipe')
        self._handle = handle
        self._lock = threading.Lock()

    def write_all(self, data):
        view = memoryview(data)
        total = len(view)
        written_total = 0
        while written_total < total:
            chunk = view[written_total:].tobytes()
            written = wintypes.DWORD(0)
            ok = self._kernel32.WriteFile(self._handle, chunk, len(chunk), ctypes.byref(written), None)
            if not ok or written.value == 0:
                raise OSError(ctypes.get_last_error(), 'Secure capture pipe write failed')
            written_total += written.value

    def read_exact(self, size):
        if size == 0:
            return b''
        buf = bytearray(size)
        offset = 0
        while offset < size:
            chunk = (ctypes.c_char * (size - offset))()
            read = wintypes.DWORD(0)
            ok = self._kernel32.ReadFile(self._handle, chunk, size - offset, ctypes.byref(read), None)
            if not ok or read.value == 0:
                return None
            buf[offset:offset + read.value] = chunk[:read.value]
            offset += read.value
        return bytes(buf)

    def close(self):
        with self._lock:
            handle = self._handle
            self._handle = None
        if handle is not None:
            try:
                self._kernel32.CancelIoEx(handle, None)
            except Exception:
                pass
            try:
                self._kernel32.CloseHandle(handle)
            except Exception:
                pass


class GpuVideo:
    def __init__(self, gst, glib, d3d11, video, device, source, nv12, encoder, elements, bitrate_bps, verify_dxgi,
                 secure_bridge=None):
        self.gst, self.glib, self.d3d11, self.video = gst, glib, d3d11, video
        self.device = device
        self.elements = elements
        self.source, self.encoder = source, encoder
        self.verify_dxgi = verify_dxgi
        self.encoder_pad = self.encoder.get_static_pad('src')
        self._luid = device.get_property('adapter-luid')
        self._lock = threading.Lock()
        self._failed = False
        self._stopped = False
        self._bitrate = bitrate_bps
        self._capture = {}
        self._encode = {}
        self._force_count = 0
        self._key_pending = None
        self._rtp_pad = None
        self._rtp_capture = {}
        self._rtp_window = deque(maxlen=240)
        self._rtp_total_ns = 0
        self._secure_bridge = secure_bridge
        self._secure_active = False
        self._awaiting_dxgi_resume = False
        self._secure_pipe = None
        self._secure_thread = None
        self._last_secure_pts = -1
        self._stats = {'capturedFrames': 0, 'convertedFrames': 0, 'encoderInputFrames': 0,
                       'encodedFrames': 0, 'encodedBytes': 0, 'keyframes': 0,
                       'encoderKeyEvents': 0, 'captureToRtpMatchedFrames': 0,
                       'secureDesktopFrames': 0}
        for pad, stage in ((self.source.get_static_pad('src'), 'capture'),
                           (nv12.get_static_pad('src'), 'convert'),
                           (self.encoder.get_static_pad('sink'), 'encoder')):
            pad.add_probe(gst.PadProbeType.BUFFER, self._raw_frame, stage)
        if secure_bridge is not None:
            secure_bridge['secure_bgra'].get_static_pad('src').add_probe(
                gst.PadProbeType.BUFFER, self._raw_frame, 'secure_capture')
        self.encoder_pad.add_probe(gst.PadProbeType.BUFFER, self._encoded_frame)
        self.encoder_pad.add_probe(gst.PadProbeType.EVENT_UPSTREAM, self._key_event)

    def start_secure_bridge(self):
        if self._secure_bridge is None or self._secure_thread is not None or os.name != 'nt':
            return
        self._secure_thread = threading.Thread(target=self._run_secure_reader, daemon=True)
        self._secure_thread.start()

    def stop(self):
        with self._lock:
            self._stopped = True
            pipe = self._secure_pipe
        if pipe is not None:
            pipe.close()
        thread = self._secure_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

    def _switch_input_pad(self, use_secure):
        bridge = self._secure_bridge
        if bridge is None or self._stopped or self._failed:
            return False
        target = bridge['secure_pad'] if use_secure else bridge['dxgi_pad']
        if bridge['selector'].get_property('active-pad') != target:
            bridge['selector'].set_property('active-pad', target)
            self.request_keyframe()
        return False

    def _run_secure_reader(self):
        bridge = self._secure_bridge
        cfg = bridge['config']
        width, height = bridge['width'], bridge['height']
        expected_bytes = width * height * 4
        secure_fps = min(30, bridge['fps'])
        pipe = None
        try:
            pipe = _WinPipeClient(cfg['pipe'])
            with self._lock:
                if self._stopped:
                    pipe.close()
                    return
                self._secure_pipe = pipe
            req = json.dumps({
                'v': 1,
                'token': cfg['token'],
                'mode': 'secure_bgra',
                'width': width,
                'height': height,
                'fps': secure_fps,
                'onlySecureDesktop': True,
            }, separators=(',', ':')).encode('utf-8') + b'\n'
            pipe.write_all(req)

            while not self._stopped and not self._failed:
                header = pipe.read_exact(_SECURE_HEADER.size)
                if header is None:
                    break
                magic, pkt_type, pkt_w, pkt_h, _ts_us, payload_len = _SECURE_HEADER.unpack(header)
                if magic != _SECURE_MAGIC or payload_len > 64 * 1024 * 1024:
                    break
                payload = pipe.read_exact(payload_len)
                if payload is None:
                    break
                if pkt_type == _SECURE_STATE:
                    is_secure = len(payload) >= 1 and payload[0] != 0
                    with self._lock:
                        if is_secure:
                            self._secure_active = True
                            self._awaiting_dxgi_resume = False
                        elif self._secure_active:
                            self._awaiting_dxgi_resume = True
                    if is_secure:
                        self.glib.idle_add(self._switch_input_pad, True)
                    else:
                        # Switch back after a short grace window if DXGI has not already resumed on its own probe.
                        def fallback_back():
                            with self._lock:
                                if not self._awaiting_dxgi_resume:
                                    return False
                                self._awaiting_dxgi_resume = False
                                self._secure_active = False
                            return self._switch_input_pad(False)
                        self.glib.timeout_add(180, fallback_back)
                elif pkt_type == _SECURE_BGRA_FRAME:
                    if pkt_w != width or pkt_h != height or len(payload) != expected_bytes:
                        continue
                    with self._lock:
                        if not self._secure_active:
                            self._secure_active = True
                            self._awaiting_dxgi_resume = False
                            self.glib.idle_add(self._switch_input_pad, True)
                    clock = bridge['pipeline'].get_clock()
                    if clock is None:
                        continue
                    running_time = clock.get_time() - bridge['pipeline'].get_base_time()
                    if running_time < 0:
                        running_time = 0
                    pts = max(running_time, self._last_secure_pts + 1)
                    self._last_secure_pts = pts
                    buf = self.gst.Buffer.new_allocate(None, expected_bytes, None)
                    buf.fill(0, payload)
                    buf.pts = pts
                    buf.dts = pts
                    buf.duration = self.gst.SECOND // secure_fps
                    bridge['secure_src'].emit('push-buffer', buf)
        except OSError:
            # Secure desktop bridge is optional; never tear down the active DXGI pipeline.
            pass
        finally:
            with self._lock:
                was_secure = self._secure_active
                self._secure_active = False
                self._awaiting_dxgi_resume = False
                self._secure_pipe = None
            if pipe is not None:
                pipe.close()
            if was_secure and not self._stopped and not self._failed:
                self.glib.idle_add(self._switch_input_pad, False)

    def observe_rtp(self, pad):
        """Measure the first actual RTP packet for each matched captured frame."""
        if self._rtp_pad is None:
            self._rtp_pad = pad
            pad.add_probe(self.gst.PadProbeType.BUFFER | self.gst.PadProbeType.BUFFER_LIST, self._rtp_submit)
        elif self._rtp_pad != pad:
            raise ValueError('GPU video already observes an RTP pad')

    def set_bitrate(self, bitrate_bps):
        # Only update bitrate at runtime: changing vbv-buffer-size triggers an NVENC
        # reconfigure with forceIDR=1 in GStreamer nvcodec, causing IDR bursts under congestion.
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
        if self.verify_dxgi and self.source.get_property('capture-api').value_nick != 'dxgi':
            return self._error('The authorized monitor could not be captured using DXGI')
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
        resume_dxgi = False
        with self._lock:
            stat_stage = 'capture' if stage == 'secure_capture' else stage
            self._stats[stat_stage + 'Memory'] = self.d3d11.D3D11_MEMORY_NAME
            if stage == 'capture' and self.verify_dxgi:
                self._stats['captureApi'] = 'dxgi'
                if self._awaiting_dxgi_resume:
                    self._awaiting_dxgi_resume = False
                    self._secure_active = False
                    resume_dxgi = True
            self._stats[stat_stage + 'SharedDevice'] = device == self.device
            if stage in ('capture', 'secure_capture'):
                self._stats['capturedFrames'] += 1
                if stage == 'secure_capture':
                    self._stats['secureDesktopFrames'] += 1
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
        if resume_dxgi:
            self.glib.idle_add(self._switch_input_pad, False)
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

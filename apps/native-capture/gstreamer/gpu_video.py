"""Windows DXGI to NVENC using Direct3D11 textures for every raw frame."""

from collections import deque
import ctypes
from ctypes import wintypes
from itertools import count
import json
import math
import os
from pathlib import Path
import re
import struct
import sys
import threading
import time
from uuid import UUID


_D3D11 = 'memory:D3D11Memory'
_SECURE_MAGIC = 0x4247464D
_SECURE_STATE = 1
_SECURE_BGRA_FRAME = 2
_SECURE_NV12_FRAME = 3
_SECURE_SHARED_FRAME = 4
_SECURE_TEXTURE_TOKEN = re.compile(rb'Local\\BabaganSecureTexture\.[0-9a-f]{32}')
_SECURE_TEXTURE_TOKEN_SIZE = len(rb'Local\BabaganSecureTexture.') + 32
_SECURE_HEADER = struct.Struct('>IBIIQI')
_SECURE_FRAME_INFO = struct.Struct('>I')
_SECURE_BACKENDS = ('dxgi', 'dxgi-cached', 'gdi')
_SECURE_PIPE_RE = re.compile(r'^BabaganCapture\.[a-f0-9]{32}$')
_SECURE_TOKEN_RE = re.compile(r'^[a-f0-9]{64}$')
_SECURE_PIPE_PIXELS_PER_SECOND = 1920 * 1080 * 30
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


def _secure_capture_size(width, height, fps, nv12=True):
    # Full 1080p60 at 1.5 B/pixel costs less pipe bandwidth than the legacy BGRA path.
    pixel_budget = 1920 * 1080 * 60 if nv12 else _SECURE_PIPE_PIXELS_PER_SECOND
    scale = min(1.0, math.sqrt(pixel_budget / (width * height * fps)))
    return (max(160, int(width * scale) & ~1), max(64, int(height * scale) & ~1))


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


def _make_bridge_element(gst, glib, name):
    path = Path(__file__).with_name('gstbabaganadapterbridge.dll')
    if not path.is_file():
        return None
    try:
        gst.Plugin.load_file(str(path.resolve()))
        return _make(gst, name)
    except (glib.Error, OSError, ValueError):
        return None


def _make_adapter_bridge(gst, glib, source_device, destination_device):
    bridge = _make_bridge_element(gst, glib, 'babaganadapterbridge')
    if bridge is not None:
        bridge.set_property('source-device', source_device)
        bridge.set_property('destination-device', destination_device)
    return bridge


def _monitor_adapter_luid(monitor_handle):
    """Resolve the actual DXGI owner of the authorized HMONITOR."""
    if os.name != 'nt':
        return None

    class OutputDesc(ctypes.Structure):
        _fields_ = [('name', wintypes.WCHAR * 32), ('rect', wintypes.RECT),
                    ('attached', wintypes.BOOL), ('rotation', ctypes.c_int), ('monitor', wintypes.HMONITOR)]

    class AdapterDesc(ctypes.Structure):
        _fields_ = [('description', wintypes.WCHAR * 128), ('vendor_id', wintypes.UINT),
                    ('device_id', wintypes.UINT), ('subsystem_id', wintypes.UINT), ('revision', wintypes.UINT),
                    ('video_memory', ctypes.c_size_t), ('system_memory', ctypes.c_size_t),
                    ('shared_memory', ctypes.c_size_t), ('luid_low', wintypes.DWORD), ('luid_high', wintypes.LONG),
                    ('flags', wintypes.UINT)]

    pointer = ctypes.c_void_p
    hresult = ctypes.c_long

    def method(instance, slot, result, *types):
        vtable = ctypes.cast(instance, ctypes.POINTER(ctypes.POINTER(pointer))).contents
        return ctypes.WINFUNCTYPE(result, pointer, *types)(vtable[slot])

    def release(instance):
        method(instance, 2, wintypes.ULONG)(instance)  # IUnknown::Release

    factory = pointer()
    iid = (ctypes.c_ubyte * 16).from_buffer_copy(UUID('770aae78-f26f-4dba-a829-253c83d1b387').bytes_le)
    create_factory = ctypes.WinDLL('dxgi.dll', winmode=0x800).CreateDXGIFactory1  # System32
    create_factory.restype = hresult
    create_factory.argtypes = [pointer, ctypes.POINTER(pointer)]
    if create_factory(iid, ctypes.byref(factory)) < 0:
        return None
    try:
        enum_adapters = method(factory, 12, hresult, wintypes.UINT, ctypes.POINTER(pointer))
        for adapter_index in count():
            adapter = pointer()
            if enum_adapters(factory, adapter_index, ctypes.byref(adapter)) < 0:
                return None
            try:
                enum_outputs = method(adapter, 7, hresult, wintypes.UINT, ctypes.POINTER(pointer))
                for output_index in count():
                    output = pointer()
                    if enum_outputs(adapter, output_index, ctypes.byref(output)) < 0:
                        break
                    try:
                        desc = OutputDesc()
                        if method(output, 7, hresult, ctypes.POINTER(OutputDesc))(output, ctypes.byref(desc)) < 0:
                            continue
                        if desc.monitor == monitor_handle and desc.attached:
                            adapter_desc = AdapterDesc()
                            if method(adapter, 10, hresult, ctypes.POINTER(AdapterDesc))(adapter, ctypes.byref(adapter_desc)) < 0:
                                return None
                            return (adapter_desc.luid_high << 32) | adapter_desc.luid_low
                    finally:
                        release(output)
            finally:
                release(adapter)
    finally:
        release(factory)


def _encoder(gst, codec, caps, adapter_luid, *, monitor_luid=None):
    preferred_name = f'nvd3d11{codec}enc'
    selector = re.compile(r'nvd3d11' + codec + r'(?:device[0-9]+)?enc')
    factories = sorted(gst.Registry.get().get_feature_list_by_plugin('nvcodec'),
                       key=lambda factory: (factory.get_name() != preferred_name, factory.get_name()))
    alternate = None
    for factory in factories:
        if not selector.fullmatch(factory.get_name()):
            continue
        element = factory.create(None)
        if element is None or not element.get_static_pad('sink').get_pad_template_caps().can_intersect(caps):
            continue
        luid = element.get_property('adapter-luid')
        if adapter_luid is not None and luid != adapter_luid:
            continue
        if monitor_luid is None or luid == monitor_luid:
            return element
        if alternate is None:
            alternate = element
    if alternate is not None:
        return alternate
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


def _is_pinned_d3d11_capture(source):
    factory = source.get_factory()
    plugin = factory.get_plugin() if factory is not None else None
    return plugin is not None and plugin.get_version() == '1.28.9'


def _supports_cursor_control(source):
    if (os.name != 'nt' or sys.getwindowsversion().build < 19041
            or source.find_property('show-cursor') is None or source.find_property('capture-api') is None):
        return False
    # This WGC implementation disables OS cursor capture before StartCapture.
    return _is_pinned_d3d11_capture(source)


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
    monitor_luid = _monitor_adapter_luid(monitor_handle)
    if monitor_luid is None:
        raise ValueError('The authorized monitor has no active DXGI adapter')
    source = _make(gst, 'd3d11screencapturesrc')
    gst.util_set_object_arg(source, 'capture-api', 'dxgi')
    source.set_property('monitor-handle', monitor_handle)
    source.set_property('show-cursor', True)
    return _build(gst, pipeline, source, codec, width, height, fps, bitrate_bps, adapter_luid,
                  verify_dxgi=True, monitor_luid=monitor_luid, secure_capture=secure,
                  cursor_separation_verified=_supports_cursor_control(source))


def _build(gst, pipeline, source, codec, width, height, fps, bitrate_bps, adapter_luid, *,
           verify_dxgi=False, monitor_luid=None, secure_capture=None, cursor_separation_verified=False):
    glib, d3d11, video = _libraries()
    bgra_caps = gst.Caps.from_string(f'video/x-raw({_D3D11}),format=BGRA,framerate={fps}/1,pixel-aspect-ratio=1/1')
    nv12_fields = f'format=NV12,width={width},height={height},framerate={fps}/1,pixel-aspect-ratio=1/1,colorimetry=bt709'
    nv12_caps = gst.Caps.from_string(f'video/x-raw({_D3D11}),{nv12_fields}')
    encoder = _encoder(gst, codec, nv12_caps, adapter_luid, monitor_luid=monitor_luid)
    luid = encoder.get_property('adapter-luid')
    device = d3d11.D3D11Device.new_for_adapter_luid(luid, 0)
    if device is None or not device.get_property('hardware') or device.get_property('vendor-id') != 0x10de:
        raise ValueError('The NVIDIA Direct3D11 adapter could not be initialized')
    cross_adapter = monitor_luid is not None and monitor_luid != luid
    capture_device = device
    if cross_adapter:
        capture_device = d3d11.D3D11Device.new_for_adapter_luid(monitor_luid, 0)
        if capture_device is None or not capture_device.get_property('hardware'):
            raise ValueError('The display Direct3D11 adapter could not be initialized')
    rate, vbv = _video_rate(bitrate_bps)
    # A live viewer has its own encoder and can request a recovery keyframe.
    # Clock-driven intra frames discard useful prediction and briefly blur moving detail.
    for name, value in {'gop-size': -1, 'bframes': 0, 'rc-lookahead': 0, 'zerolatency': True,
                        'bitrate': rate, 'vbv-buffer-size': vbv}.items():
        encoder.set_property(name, value)
    # P4 preserved more moving text at the same AV1 rate in the 1080p
    # screen tests. Keep single-pass, zero-lookahead encoding and leave the
    # higher pixel rates and other codecs on their existing throughput preset.
    preset = 'p4' if codec == 'av1' and width * height <= 1920 * 1080 else 'p3'
    for name, nick in (('preset', preset), ('tune', 'ultra-low-latency'), ('rc-mode', 'cbr')):
        gst.util_set_object_arg(encoder, name, nick)
    if encoder.find_property('repeat-sequence-header') is not None:
        encoder.set_property('repeat-sequence-header', True)
    if not (int(encoder.find_property('bitrate').flags) & gst.PARAM_MUTABLE_PLAYING):
        raise ValueError('This NVENC encoder cannot change bitrate while streaming')

    bgra = _make(gst, 'capsfilter')
    bgra.set_property('caps', bgra_caps)
    convert = _make(gst, 'd3d11convert')
    convert.set_property('adapter', capture_device.get_property('adapter'))
    if not verify_dxgi and source.find_property('adapter') is not None:
        source.set_property('adapter', capture_device.get_property('adapter'))
    nv12 = _make(gst, 'capsfilter')
    nv12.set_property('caps', nv12_caps)
    ordinary_elements = (source, bgra, convert, nv12)
    capture_context_elements = (source, convert)
    bridge = None
    if cross_adapter:
        # D3D11 textures are local to their adapter. Resize and convert on the
        # display GPU before transferring just the NV12 planes to NVIDIA.
        bridge = _make_adapter_bridge(gst, glib, capture_device, device)
        if bridge is not None:
            ordinary_elements += (bridge,)
        else:
            download = _make(gst, 'd3d11download')
            download.set_property('adapter', capture_device.get_property('adapter'))
            staging = _make(gst, 'capsfilter')
            staging.set_property('caps', gst.Caps.from_string(f'video/x-raw,{nv12_fields}'))
            upload = _make(gst, 'd3d11upload')
            upload.set_property('adapter', device.get_property('adapter'))
            ordinary_elements += (download, staging, upload)
            capture_context_elements += (download,)
        uploaded = _make(gst, 'capsfilter')
        uploaded.set_property('caps', nv12_caps)
        ordinary_elements += (uploaded,)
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
        secure_src.set_property('max-buffers', 1)
        secure_src.set_property('max-bytes', 0)
        gst.util_set_object_arg(secure_src, 'leaky-type', 'downstream')
        secure_upload = _make(gst, 'd3d11upload')
        secure_upload.set_property('adapter', device.get_property('adapter'))
        secure_convert = _make(gst, 'd3d11convert')
        secure_convert.set_property('adapter', device.get_property('adapter'))
        secure_nv12 = _make(gst, 'capsfilter')
        secure_nv12.set_property('caps', nv12_caps)
        secure_elements = (secure_src, secure_upload, secure_convert, secure_nv12)

        for element in (*ordinary_elements, *secure_elements, selector, queue, encoder, output):
            pipeline.add(element)
        for branch in (ordinary_elements, secure_elements):
            if not all(before.link(after) for before, after in zip(branch, branch[1:])):
                raise ValueError('Failed to link a desktop capture branch')
        dxgi_pad = selector.request_pad_simple('sink_%u')
        secure_pad = selector.request_pad_simple('sink_%u')
        if (dxgi_pad is None or secure_pad is None
                or ordinary_elements[-1].get_static_pad('src').link(dxgi_pad) != gst.PadLinkReturn.OK
                or secure_nv12.get_static_pad('src').link(secure_pad) != gst.PadLinkReturn.OK):
            raise ValueError('Failed to attach capture inputs to input-selector')
        selector.set_property('active-pad', dxgi_pad)
        elements = (selector, queue, encoder, output)
        converted = selector
        secure_bridge = {
            'config': secure_capture,
            'pipeline': pipeline,
            'selector': selector,
            'dxgi_pad': dxgi_pad,
            'secure_pad': secure_pad,
            'secure_src': secure_src,
            'secure_upload': secure_upload,
            'width': width,
            'height': height,
            'fps': fps,
            'texture_reader': None if cross_adapter else _make_bridge_element(gst, glib, 'babagansecuretexture'),
            'device': device,
        }
    else:
        elements = (*ordinary_elements, queue, encoder, output)
        converted = ordinary_elements[-1]
        for element in elements:
            pipeline.add(element)

    # Keep the ordinary capture on its display adapter and give all NVIDIA-side
    # elements the encoding context. Same-adapter capture stays in GPU memory.
    pipeline.set_context(d3d11.d3d11_context_new(device))
    if cross_adapter:
        context = d3d11.d3d11_context_new(capture_device)
        for element in capture_context_elements:
            element.set_context(context)
    clean_capture = None
    if cursor_separation_verified:
        clean_capture = CursorFreeMonitor(gst, d3d11, capture_device, source.get_property('monitor-handle'), fps)
    return GpuVideo(gst, glib, d3d11, video, device, source, converted, encoder, elements, bitrate_bps, verify_dxgi,
                    monitor_luid=monitor_luid, adapter_bridge=bridge, secure_bridge=secure_bridge,
                    clean_capture=clean_capture)


class CursorFreeMonitor:
    """WGC supplies cursor-free textures even while WebView2 captures the same monitor."""
    def __init__(self, gst, d3d11, device, monitor, fps):
        self.gst, self.d3d11, self.device = gst, d3d11, device
        self.monitor, self.fps = monitor, fps
        self.pipeline = self.sink = self.sample = self.bus = None
        self.sample_number = 0
        self.failed = False

    def start(self):
        if self.pipeline is not None:
            return not self.failed
        gst = self.gst
        try:
            self.pipeline = gst.Pipeline.new(None)
            source = _make(gst, 'd3d11screencapturesrc')
            gst.util_set_object_arg(source, 'capture-api', 'wgc')
            if source.get_property('capture-api').value_nick != 'wgc':
                raise ValueError('WGC monitor capture unavailable')
            source.set_property('monitor-handle', self.monitor)
            source.set_property('adapter', self.device.get_property('adapter'))
            source.set_property('show-cursor', False)
            self.sink = _make(gst, 'appsink')
            self.sink.set_property('caps', gst.Caps.from_string(
                f'video/x-raw({_D3D11}),format=BGRA,framerate={self.fps}/1,pixel-aspect-ratio=1/1'))
            for name, value in (('sync', False), ('async', False), ('drop', True), ('max-buffers', 1),
                                ('enable-last-sample', False), ('wait-on-eos', False)):
                self.sink.set_property(name, value)
            self.pipeline.add(source)
            self.pipeline.add(self.sink)
            self.pipeline.set_context(self.d3d11.d3d11_context_new(self.device))
            self.bus = self.pipeline.get_bus()
            if not source.link(self.sink) or self.pipeline.set_state(gst.State.PLAYING) == gst.StateChangeReturn.FAILURE:
                raise ValueError('WGC monitor capture could not start')
            return True
        except (ValueError, RuntimeError, TypeError):
            self.failed = True
            self.stop()
            return False

    def stop(self):
        if self.pipeline is not None:
            self.pipeline.set_state(self.gst.State.NULL)
        self.pipeline = self.sink = self.sample = self.bus = None

    def pull_sample(self, caps):
        gst = self.gst
        if self.failed or self.sink is None:
            return None
        if self.bus.pop_filtered(gst.MessageType.ERROR | gst.MessageType.EOS):
            self.failed = True
            return None
        new_sample = self.sink.emit('try-pull-sample', 0)
        if new_sample is not None:
            self.sample_number += 1
            self.sample = new_sample
        if self.sample is None:
            return None
        if caps is None or not self.sample.get_caps().can_intersect(caps):
            self.sample = None
        return self.sample

    def frame(self, caps, timing):
        sample = self.pull_sample(caps)
        if sample is None:
            return None
        # WGC is change-driven. A static desktop reuses its last clean GPU texture
        # at the DXGI clock rate. Never reuse a texture across grants or a resize.
        clean = sample.get_buffer()
        flags = self.gst.BufferCopyFlags
        out = clean.copy_region(flags.MEMORY | flags.META, 0, clean.get_size())
        out.pts, out.dts, out.duration = timing.pts, timing.dts, timing.duration
        out.offset, out.offset_end = timing.offset, timing.offset_end
        out.set_flags(timing.get_flags())
        return out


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
        # Read directly into the payload passed to GStreamer. ctypes buffer.raw
        # would copy every multi-megabyte frame before the appsrc upload.
        payload = bytearray(size)
        buf = (ctypes.c_ubyte * size).from_buffer(payload)
        read = wintypes.DWORD()
        offset = 0
        while offset < size:
            ok = self._kernel32.ReadFile(self._handle, ctypes.byref(buf, offset), size - offset, ctypes.byref(read), None)
            if not ok or read.value == 0:
                return None
            offset += read.value
        return payload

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


class _FrameGate:
    """Capture never sleeps. Only a proven repeat at the encoder may be omitted."""

    # Leave margin below the native receiver's freeze threshold. One ms of
    # timestamp tolerance keeps the sixth 60 Hz frame from slipping a tick.
    REFRESH_NS = 100_000_000

    def __init__(self, detector):
        self.detector = detector
        self.last_capture = self.last_seen = self.last_sent = None
        self.pair = None
        self.probe_after = 0
        self.warm_until = None
        self.input_until = 0
        self.skipped = self.compared = self.unavailable = self.misses = 0

    def invalidate(self):
        self.last_capture = self.pair = None

    def submit(self, memory, pts, source, sample_number):
        # Called on the capture thread, after any cursor-free substitution.
        before = self.last_capture
        self.invalidate()
        if pts < self.probe_after:
            return
        self.last_capture = (pts, source, sample_number)
        same_source = before is not None and before[1] == source and pts > before[0]
        # WGC can submit the exact same sample with a fresh DXGI timestamp.
        # Track the sample across calls, including warm-up reads between frames.
        reused = same_source and sample_number is not None and sample_number == before[2]
        if not reused and self.detector is not None:
            try:
                if not self.detector.emit('submit-frame', memory, pts):
                    self.detector = None
            except Exception:
                self.detector = None
        if same_source:
            self.pair = (before[0], pts, reused)

    def check(self, pts):
        # Called downstream of the leaky queue. Never infer equality across an
        # input that did not reach the encoder, or from a previous GPU result.
        before, self.last_seen = self.last_seen, pts
        pair = self.pair
        if self.warm_until is None or (before is not None and pts <= before):
            self.warm_until = pts + 1_000_000_000
            self.probe_after = self.warm_until
            return False
        if (pts < self.warm_until or pair is None or pair[:2] != (before, pts)
                or self.last_sent is None or not 0 < pts - self.last_sent < self.REFRESH_NS - 1_000_000):
            return False
        result = 1 if pair[2] else -1
        detector = self.detector
        if not pair[2] and detector is not None:
            try:
                result = detector.emit('poll-frame', before, pts)
            except Exception:
                self.detector = None
        if result < 0:
            self.unavailable += 1
            self.misses += 1
            if self.misses >= 4:
                # Back off rather than taxing a busy adapter on every frame.
                self.probe_after = pts + 1_000_000_000
                self.misses = 0
            return False
        self.misses = 0
        self.compared += 1
        if result == 0:
            # During motion pass every frame and sample less frequently.
            self.probe_after = pts + 100_000_000
            return False
        return result == 1


class GpuVideo:
    def __init__(self, gst, glib, d3d11, video, device, source, converted, encoder, elements, bitrate_bps, verify_dxgi,
                 monitor_luid=None, adapter_bridge=None, secure_bridge=None, clean_capture=None):
        self.gst, self.glib, self.d3d11, self.video = gst, glib, d3d11, video
        self.device = device
        self.elements = elements
        self.source, self.encoder = source, encoder
        self.verify_dxgi = verify_dxgi
        self._wgc_monitor = (source.get_property('monitor-handle')
                             if verify_dxgi and _is_pinned_d3d11_capture(source) else 0)
        self.encoder_pad = self.encoder.get_static_pad('src')
        self._luid = device.get_property('adapter-luid')
        self._capture_luid = self._luid if monitor_luid is None else monitor_luid
        self._adapter_bridge = adapter_bridge
        self._lock = threading.Lock()
        self._failed = False
        self._stopped = False
        self._frame_gate = None
        self._bitrate = bitrate_bps
        self._capture = {}
        self._encode = {}
        self._force_count = 0
        self._key_pending = None
        self._rtp_pad = None
        self._rtp_capture = {}
        self._rtp_window = deque(maxlen=240)
        self._rtp_total_ns = 0
        self._clean_capture = clean_capture
        self._cursor_separation_verified = clean_capture is not None and verify_dxgi
        self._cursor_request = None
        self._cursor_frames = {}
        self._cursor_reported = None
        self._cursor_mode_applied = None
        self._secure_bridge = secure_bridge
        self._desktop_lock = threading.Lock()
        self._secure_desktop = False if secure_bridge is None else None
        self._ordinary_start_pending = secure_bridge is not None
        self._secure_selected = False
        self._pending_secure_frame = None
        self._secure_src_caps = None
        self._ordinary_frame_ready = False
        self._restart_clean_capture = False
        self._last_desktop_pts = -1
        self._secure_pipe = None
        self._secure_thread = None
        self._last_secure_pts = -1
        self._previous_secure_pts = -1
        self._stats = {'capturedFrames': 0, 'convertedFrames': 0, 'encoderInputFrames': 0,
                       'encodedFrames': 0, 'encodedBytes': 0, 'keyframes': 0,
                       'encoderKeyEvents': 0, 'captureToRtpMatchedFrames': 0,
                       'secureDesktopFrames': 0, 'secureFramesRead': 0, 'secureDesktopActive': False}
        for pad, stage in ((self.source.get_static_pad('src'), 'capture'),
                           (converted.get_static_pad('src'), 'convert'),
                           (self.encoder.get_static_pad('sink'), 'encoder')):
            pad.add_probe(gst.PadProbeType.BUFFER, self._raw_frame, stage)
        if secure_bridge is not None:
            # A new DXGI source can fail (or fall back to WGC) if its first
            # state change runs on Winlogon. Keep the encoder and the secure
            # branch live while the agent determines when Default is available.
            self.source.set_locked_state(True)
            secure_bridge['secure_upload'].get_static_pad('src').add_probe(
                gst.PadProbeType.BUFFER, self._raw_frame, 'secure_capture')
            secure_bridge['dxgi_pad'].add_probe(gst.PadProbeType.BUFFER, self._select_desktop_input, False)
            secure_bridge['secure_pad'].add_probe(gst.PadProbeType.BUFFER, self._select_desktop_input, True)
        self.encoder_pad.add_probe(gst.PadProbeType.BUFFER, self._encoded_frame)
        self.encoder_pad.add_probe(gst.PadProbeType.EVENT_UPSTREAM, self._key_event)

    def enable_idle_skip(self, *, shared_audio):
        # The remote A/V clock compares the latest rendered video and Opus
        # timestamps. Never let deliberate gaps affect that measurement.
        if shared_audio:
            return
        detector = _make_bridge_element(self.gst, self.glib, 'babaganframechange')
        self._frame_gate = _FrameGate(detector)

    def resume_for_input(self, *, grant=False):
        if self._frame_gate is not None:
            # On a new grant the receiver needs three healthy one-second
            # windows. Tiny H.264/HEVC repeats may fit into one RTP packet.
            duration = 5_000_000_000 if grant else 100_000_000
            gate = self._frame_gate
            gate.input_until = max(gate.input_until, time.perf_counter_ns() + duration)

    def start_secure_bridge(self):
        if self._secure_bridge is None or self._secure_thread is not None or os.name != 'nt':
            return
        self._secure_thread = threading.Thread(target=self._run_secure_reader, daemon=True)
        self._secure_thread.start()

    def stop(self):
        with self._lock:
            self._stopped = True
            pipe = self._secure_pipe
            if self._clean_capture is not None:
                self._clean_capture.stop()
        if pipe is not None:
            pipe.close()
        thread = self._secure_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

    def _select_desktop_input(self, pad, info, use_secure):
        buffer = info.get_buffer()
        if buffer is None:
            return self.gst.PadProbeReturn.OK
        pts = self._running_pts(pad, buffer)
        with self._desktop_lock:
            if self._stopped or self._failed or (self._secure_desktop is True) != use_secure:
                return self.gst.PadProbeReturn.DROP
            if use_secure and (pts == self.gst.CLOCK_TIME_NONE or pts <= self._previous_secure_pts):
                return self.gst.PadProbeReturn.DROP
            if pts != self.gst.CLOCK_TIME_NONE and pts <= self._last_desktop_pts:
                return self.gst.PadProbeReturn.DROP
            if use_secure and self._cursor_separation_verified:
                with self._lock:
                    request = self._cursor_request
                    if request is not None:
                        # The secure branch embeds its cursor. Wait for the viewer's reset
                        # before allowing any of its frames into this peer's RTP stream.
                        if not request[1]:
                            return self.gst.PadProbeReturn.DROP
                        if request != self._cursor_reported and pts != self.gst.CLOCK_TIME_NONE:
                            self._remember(self._cursor_frames, pts, request)
            if pts != self.gst.CLOCK_TIME_NONE:
                self._last_desktop_pts = pts
            if self._secure_selected != use_secure:
                # Switch on this frame's streaming thread. Deferring to the signaling
                # loop can lose the only updated frame of a static secure desktop.
                # Target its timestamp so older frames already queued cannot take the IDR.
                self.request_keyframe(pts)
                self._secure_bridge['selector'].set_property('active-pad', pad)
                self._secure_selected = use_secure
            if not use_secure:
                self._ordinary_frame_ready = True
        return self.gst.PadProbeReturn.OK

    def _set_secure_desktop(self, secure, *, state_packet=False):
        with self._desktop_lock:
            if self._secure_desktop != secure or (secure and state_packet):
                self._secure_desktop = secure
                self._pending_secure_frame = None
                with self._lock:
                    self._stats['secureDesktopActive'] = secure is True
                    for name in ('secureCaptureBackend', 'secureCaptureGrabMs', 'secureCaptureWidth',
                                 'secureCaptureHeight', 'secureCaptureTransfer'):
                        self._stats.pop(name, None)
                    if secure:
                        self._restart_clean_capture = self._cursor_separation_verified
                if secure:
                    # An upload queued on the previous secure desktop may still be in flight.
                    self._previous_secure_pts = self._last_secure_pts
                    self._ordinary_frame_ready = False
            start_ordinary = self._ordinary_start_pending and secure is not True and not self._stopped
        if start_ordinary:
            self.glib.idle_add(self._start_ordinary_capture)

    def _start_ordinary_capture(self):
        # Apply GStreamer state changes on the same loop as source startup and
        # shutdown. The desktop can have relocked while this callback was queued.
        with self._desktop_lock:
            if not self._ordinary_start_pending or self._secure_desktop is True or self._stopped or self._failed:
                return False
            self._ordinary_start_pending = False
        self.source.set_locked_state(False)
        if not self.source.sync_state_with_parent():
            self._error('The authorized DXGI source could not resume on the ordinary desktop')
        return False

    def _push_secure_frame(self, frame, caps, shared):
        # Serialize appsrc submissions and desktop changes under the desktop lock.
        bridge = self._secure_bridge
        if self._stopped or self._failed:
            return
        clock = bridge['pipeline'].get_clock()
        if clock is None:
            return
        running_time = clock.get_time() - bridge['pipeline'].get_base_time()
        pts = max(running_time, self._last_secure_pts + 1, self._last_desktop_pts + 1)
        self._last_secure_pts = pts
        if self._secure_src_caps != caps:
            bridge['secure_src'].set_property('caps', self.gst.Caps.from_string(caps))
            self._secure_src_caps = caps
        if shared:
            buffer = frame
        else:
            buffer = self.gst.Buffer.new_allocate(None, len(frame), None)
            buffer.fill(0, frame)
        buffer.pts = buffer.dts = pts
        buffer.duration = self.gst.SECOND // bridge['fps']
        bridge['secure_src'].emit('push-buffer', buffer)

    def _run_secure_reader(self):
        # Older installed services close unrecognized modes without sending state.
        modes = ('secure_dxgi', 'secure_nv12', 'secure_bgra') if self._secure_bridge.get('texture_reader') is not None else (
            'secure_nv12', 'secure_bgra')
        for mode in modes:
            if self._stopped or self._failed or self._read_secure_pipe(mode):
                break
        self._set_secure_desktop(None)

    def _read_secure_pipe(self, mode):
        bridge = self._secure_bridge
        cfg = bridge['config']
        nv12 = mode != 'secure_bgra'
        reader = bridge.get('texture_reader') if mode == 'secure_dxgi' else None
        secure_fps = bridge['fps']
        width, height = _secure_capture_size(bridge['width'], bridge['height'], secure_fps, nv12)
        info_size = _SECURE_FRAME_INFO.size if nv12 else 0
        expected_bytes = ((width + 3) & ~3) * height * 3 // 2 if nv12 else width * height * 4
        frame_type = _SECURE_NV12_FRAME if nv12 else _SECURE_BGRA_FRAME
        pixel_format = 'NV12,colorimetry=bt709' if nv12 else 'BGRA'
        cpu_caps = (f'video/x-raw,format={pixel_format},width={width},height={height},'
                    f'framerate={secure_fps}/1,pixel-aspect-ratio=1/1')
        received_state = False
        consecutive_import_misses = 0
        pipe = None
        try:
            pipe = _WinPipeClient(cfg['pipe'])
            with self._lock:
                if self._stopped:
                    pipe.close()
                    return False
                self._secure_pipe = pipe
            req = json.dumps({
                'v': 1,
                'token': cfg['token'],
                'mode': mode,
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
                if magic != _SECURE_MAGIC:
                    break
                if pkt_type == _SECURE_STATE and 1 <= payload_len <= 512:
                    payload = pipe.read_exact(payload_len)
                    if not payload or payload[0] not in (0, 1):
                        break
                    received_state = True
                    if reader is not None:
                        reader.emit('reset-reader')
                        consecutive_import_misses = 0
                    self._set_secure_desktop(payload[0] == 1, state_packet=True)
                    continue
                shared = pkt_type == _SECURE_SHARED_FRAME
                if shared:
                    if (not received_state or reader is None or self._secure_desktop is not True
                            or not 2 <= pkt_w <= 8192 or not 2 <= pkt_h <= 8192
                            or payload_len != info_size + _SECURE_TEXTURE_TOKEN_SIZE):
                        return False
                    sample_info = pipe.read_exact(info_size)
                    token = pipe.read_exact(_SECURE_TEXTURE_TOKEN_SIZE)
                    if sample_info is None or not token or not _SECURE_TEXTURE_TOKEN.fullmatch(token):
                        return False
                    with self._lock:
                        self._stats['secureFramesRead'] += 1
                    frame = reader.emit('read-texture', bridge['device'], token.decode('ascii'), pkt_w, pkt_h)
                    if frame is None:
                        # A short keyed-mutex conflict drops this frame. A missing
                        # surface or unsupported adapter falls back to raw NV12.
                        consecutive_import_misses += 1
                        if consecutive_import_misses >= 8:
                            return False
                        continue
                    consecutive_import_misses = 0
                    caps = (f'video/x-raw({_D3D11}),format=BGRA,width={pkt_w},height={pkt_h},'
                            f'framerate={secure_fps}/1,pixel-aspect-ratio=1/1')
                else:
                    if (not received_state or pkt_type != frame_type or pkt_w != width or pkt_h != height
                            or payload_len != expected_bytes + info_size):
                        break
                    sample_info = pipe.read_exact(info_size) if nv12 else None
                    if nv12 and sample_info is None:
                        break
                    frame = pipe.read_exact(expected_bytes)
                    if frame is None:
                        break
                    if reader is not None:
                        reader.emit('reset-reader')
                    caps = cpu_caps
                with self._desktop_lock:
                    if self._secure_desktop is not True:
                        continue
                    with self._lock:
                        stats = self._stats
                        if not shared:
                            stats['secureFramesRead'] += 1
                        stats['secureCaptureWidth'] = pkt_w
                        stats['secureCaptureHeight'] = pkt_h
                        stats['secureCaptureTransfer'] = 'gpu-shared' if shared else 'cpu-pipe'
                        if sample_info is not None:
                            value, = _SECURE_FRAME_INFO.unpack(sample_info)
                            source, elapsed_us = value >> 30, value & 0x3fffffff
                            if source < len(_SECURE_BACKENDS):
                                stats['secureCaptureBackend'] = _SECURE_BACKENDS[source]
                                stats['secureCaptureGrabMs'] = elapsed_us / 1000
                    if self._cursor_request is not None and not self._cursor_request[1]:
                        # A static prompt may not send another frame after the reset ACK.
                        self._pending_secure_frame = (frame, caps, shared)
                    else:
                        self._push_secure_frame(frame, caps, shared)
        except OSError:
            # Secure desktop bridge is optional; never tear down the active DXGI pipeline.
            pass
        finally:
            if reader is not None:
                reader.emit('reset-reader')
            with self._lock:
                self._secure_pipe = None
            if pipe is not None:
                pipe.close()
        return received_state and (reader is None or self._secure_desktop is not True)

    def observe_rtp(self, pad):
        """Measure the first actual RTP packet for each matched captured frame."""
        if self._rtp_pad is None:
            self._rtp_pad = pad
            pad.add_probe(self.gst.PadProbeType.BUFFER | self.gst.PadProbeType.BUFFER_LIST, self._rtp_submit)
        elif self._rtp_pad != pad:
            raise ValueError('GPU video already observes an RTP pad')

    @property
    def cursor_separation_supported(self):
        return (self._cursor_separation_verified and not self._stopped and not self._failed
                and self.source.get_property('capture-api').value_nick == 'dxgi')

    def _cursor_separation_on_dxgi(self):
        if (not self.cursor_separation_supported or self._secure_desktop is True or self._secure_selected
                or self._ordinary_start_pending):
            return False
        if self._restart_clean_capture:
            # If the secure desktop ended before the reset, still discard the
            # old WGC session once an ordinary frame has passed the selector.
            return self._ordinary_frame_ready and (self._cursor_request is None or self._cursor_request[1])
        return not self._clean_capture.failed

    @property
    def cursor_separation_available(self):
        with self._desktop_lock, self._lock:
            return self._cursor_separation_on_dxgi()

    def _start_clean_capture(self):
        if self._restart_clean_capture:
            self._clean_capture.stop()
            self._clean_capture.failed = False
            self._restart_clean_capture = False
        return self._clean_capture.start()

    def prepare_cursor_separation(self):
        """Warm up WGC while the peer is still sending embedded cursor video."""
        with self._desktop_lock, self._lock:
            if not self._cursor_separation_on_dxgi() or not self._start_clean_capture():
                return False
            caps = self.source.get_static_pad('src').get_current_caps()
            return self._clean_capture.pull_sample(caps) is not None

    def request_cursor_mode(self, show_cursor, epoch):
        """Select the source for this peer only, after its grant or reset handshake."""
        if type(show_cursor) is not bool or type(epoch) is not int or not 0 < epoch <= 0xffffffff:
            return False
        with self._desktop_lock:
            with self._lock:
                if (not self._cursor_separation_verified or self._stopped or self._failed
                        or (not show_cursor and not self._cursor_separation_on_dxgi())
                        or (self._cursor_request and epoch <= self._cursor_request[0])):
                    return False
                if show_cursor:
                    self._clean_capture.stop()
                elif not self._start_clean_capture():
                    return False
                self._cursor_request = (epoch, show_cursor)
                self._cursor_frames.clear()
                self._cursor_mode_applied = None
            if show_cursor and self._pending_secure_frame is not None:
                self._push_secure_frame(*self._pending_secure_frame)
                self._pending_secure_frame = None
            return True

    def take_cursor_mode_applied(self):
        """Consume the mode boundary only after its first matching RTP packet appears."""
        with self._desktop_lock, self._lock:
            result, self._cursor_mode_applied = self._cursor_mode_applied, None
            if result is None or not self.cursor_separation_supported:
                return None
            return result if result['showCursor'] or self._cursor_separation_on_dxgi() else None

    def set_bitrate(self, bitrate_bps, *, reset_rate_control=False):
        # Regular bitrate updates preserve VBV. A caller that has confirmed
        # recovery can request one full NVENC rate-control reconfigure and IDR.
        rate, vbv = _video_rate(bitrate_bps)
        if self.encoder.get_property('bitrate') != rate:
            self.encoder.set_property('bitrate', rate)
        vbv_changed = reset_rate_control and self.encoder.get_property('vbv-buffer-size') != vbv
        if vbv_changed:
            self.encoder.set_property('vbv-buffer-size', vbv)
        with self._lock:
            self._bitrate = bitrate_bps
        return vbv_changed

    def request_keyframe(self, running_time=None):
        with self._lock:
            self._force_count += 1
            count = self._force_count
            expected_event = self._stats['encoderKeyEvents'] + 1
        pts = self.gst.CLOCK_TIME_NONE if running_time is None else running_time
        event = self.video.video_event_new_upstream_force_key_unit(pts, True, count)
        accepted = self.encoder_pad.send_event(event)
        if not accepted:
            with self._lock:
                if self._stats['encoderKeyEvents'] == expected_event:
                    self._key_pending = None
        return accepted

    def stats(self):
        encoder_rate = self.encoder.get_property('bitrate') * 1024
        route = (self._adapter_bridge.get_property('route') if self._adapter_bridge is not None
                 else 'direct' if self._capture_luid == self._luid else 'staging')
        with self._lock:
            result = {
                **self._stats,
                'bitrateTargetBps': self._bitrate,
                'encoderBitrateBps': encoder_rate,
                'encoderAdapterLuid': str(self._luid),
                'captureAdapterLuid': str(self._capture_luid),
                'adapterTransfer': route,
                'forceKeyRequests': self._force_count,
                'gpuVideoFailed': self._failed,
            }
            if self._frame_gate is not None:
                gate = self._frame_gate
                result.update(duplicateFramesSkipped=gate.skipped, framesCompared=gate.compared,
                              comparisonUnavailable=gate.unavailable, gpuComparison=gate.detector is not None)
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
        capture_api = 'dxgi'
        sample_number = None
        if stage == 'capture' and self.verify_dxgi:
            capture_api = self.source.get_property('capture-api').value_nick
            if capture_api != 'dxgi':
                # GStreamer 1.28.9 retries the same HMONITOR on the same device
                # with WGC when DXGI Desktop Duplication is unsupported.
                if (capture_api != 'wgc' or not self._wgc_monitor
                        or self.source.get_property('monitor-handle') != self._wgc_monitor
                        or self.source.get_property('window-handle')):
                    return self._error('The authorized monitor could not be captured using DXGI or WGC')
                # An in-progress cursor reset still needs its RTP boundary before
                # the viewer can stop drawing its own cursor.
                with self._lock:
                    cursor_is_embedded = all(mode is None or mode[1]
                                             for mode in (self._cursor_request, self._cursor_reported))
                if not cursor_is_embedded:
                    return self._error('The desktop capture API changed while using a separate cursor')
        pts = self._running_pts(pad, buffer)
        if stage == 'capture' and capture_api == 'dxgi' and self._cursor_separation_verified:
            with self._lock:
                request = self._cursor_request
                if request and not request[1]:
                    if self._restart_clean_capture:
                        return self.gst.PadProbeReturn.DROP
                    # DXGI can contain an OS cursor in its pixels even with show-cursor off.
                    # Only pass WGC pixels for the entire local-cursor epoch.
                    try:
                        buffer = self._clean_capture.frame(pad.get_current_caps(), buffer)
                        sample_number = self._clean_capture.sample_number
                        if buffer is None:
                            return self.gst.PadProbeReturn.DROP
                        info.set_buffer(buffer)
                        capture_api = 'wgc'
                    except Exception:
                        self._clean_capture.failed = True
                        return self.gst.PadProbeReturn.DROP
                if request is not None and request != self._cursor_reported and pts != self.gst.CLOCK_TIME_NONE:
                    self._remember(self._cursor_frames, pts, request)
        if not buffer.n_memory():
            return self._error('GPU video did not produce a Direct3D11 texture')
        expected_luid = self._capture_luid if stage == 'capture' else self._luid
        for index in range(buffer.n_memory()):
            memory = buffer.peek_memory(index)
            if not self.d3d11.is_d3d11_memory(memory):
                return self._error('GPU video negotiated a non-Direct3D11 memory buffer')
            device = getattr(memory.allocator, 'device', None)
            if device is None and self._adapter_bridge is not None:
                device = self._adapter_bridge.emit('texture-device', memory)
            if device is None or device.get_property('adapter-luid') != expected_luid:
                return self._error('GPU video received a texture from an unexpected Direct3D11 adapter')

        now = time.perf_counter_ns()
        gate = self._frame_gate
        skip = False
        if gate is not None and stage != 'convert':
            if (pts == self.gst.CLOCK_TIME_NONE or self._secure_desktop is not False or self._secure_selected
                    or stage == 'secure_capture' or buffer.n_memory() != 1
                    or now < gate.input_until or self._key_pending is not None
                    or self._cursor_request != self._cursor_reported
                    or buffer.has_flags(self.gst.BufferFlags.DISCONT)):
                gate.invalidate()
            elif stage == 'capture':
                gate.submit(memory, pts, (capture_api, self._cursor_request), sample_number)
            elif stage == 'encoder':
                skip = gate.check(pts)
        with self._lock:
            stat_stage = 'capture' if stage == 'secure_capture' else stage
            self._stats[stat_stage + 'Memory'] = self.d3d11.D3D11_MEMORY_NAME
            if stage == 'capture' and self.verify_dxgi:
                self._stats['captureApi'] = capture_api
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
                if gate is not None:
                    if (skip and now >= gate.input_until and self._key_pending is None
                            and self._cursor_request == self._cursor_reported and self._secure_desktop is False
                            and not self._secure_selected):
                        self._capture.pop(pts, None)
                        gate.skipped += 1
                        return self.gst.PadProbeReturn.DROP
                    gate.last_sent = pts
                self._stats['encoderInputFrames'] += 1
                if pts != self.gst.CLOCK_TIME_NONE:
                    self._remember(self._encode, pts, time.perf_counter_ns() if gate is not None else now)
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
                if self._cursor_frames:
                    mode = self._cursor_frames.pop(pts, None)
                    if mode is not None and mode == self._cursor_request and mode != self._cursor_reported:
                        header = buffer.extract_dup(0, 8)
                        if len(header) == 8 and header[0] >> 6 == 2:
                            epoch, show_cursor = mode
                            timestamp, = struct.unpack_from('>I', header, 4)
                            self._cursor_mode_applied = {'epoch': epoch, 'showCursor': show_cursor, 'rtpTimestamp': timestamp}
                            self._cursor_reported = mode
                            self._cursor_frames.clear()
        return self.gst.PadProbeReturn.OK

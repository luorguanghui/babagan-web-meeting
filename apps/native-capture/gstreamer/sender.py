"""GStreamer sender for an already-authorized native-capture session."""
import ctypes
import hashlib
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import queue
import secrets
import socket
import struct
import sys
import threading
import time
from urllib.parse import quote, urlsplit

if __name__ == '__main__' and sys.flags.isolated:
    # Only load the packaged module next to this trusted entry point.
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import gpu_video

MAX_RECORD = 2 * 1024 * 1024 + 9
MAX_COMMAND_BYTES = 256 * 1024
MAX_EVENTS = 128
MAX_AUDIO_INBOX = 12
MAX_VIDEO_INBOX = 8
VIDEO_TAGS = (b'K', b'V')
VIDEO_LIMIT_BYTES = 4 * 1024 * 1024
MAX_BITRATE = 40_000_000
DIRECT_CANDIDATES = frozenset(('host', 'srflx', 'prflx'))
# Windows x64 gstwebrtc.dll built from 1.28.9 with upstream fbd5edbd6d63 backported.
FIXED_ICE_AGENT_DLL_SHA256 = '26ff8583b50432179821ab2a33b78ca7148c27fbf85e70f066c8cb0da44a6981'
CONTROL_LABEL = 'babagan-remote-control-v1'
TWCC_URI = 'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01'
CODECS = {
    'av1': ('av1parse', 'rtpav1pay', 'AV1', 'video/x-av1,stream-format=obu-stream,alignment=tu'),
    'h265': ('h265parse', 'rtph265pay', 'H265', 'video/x-h265,stream-format=byte-stream,alignment=au'),
    'h264': ('h264parse', 'rtph264pay', 'H264', 'video/x-h264,stream-format=byte-stream,alignment=au'),
}


def read_exact(stream, size):
    first = stream.read(size)
    if not first or len(first) == size:
        return first
    parts = [first]
    todo = size - len(first)
    while todo:
        part = stream.read(todo)
        if not part:
            break
        parts.append(part)
        todo -= len(part)
    return b''.join(parts)


def read_record(stream):
    header = read_exact(stream, 4)
    if not header:
        return None
    if len(header) != 4:
        raise ValueError('Incomplete sender record header')
    size, = struct.unpack('>I', header)
    if not 2 <= size <= MAX_RECORD:
        raise ValueError('Invalid sender record length')
    tag = stream.read(1)
    limit = {b'J': MAX_COMMAND_BYTES, b'V': MAX_RECORD - 1, b'K': MAX_RECORD - 1, b'A': 4096 + 8}.get(tag, 0)
    if not 0 < size - 1 <= limit or (tag != b'J' and size < 10):
        raise ValueError('Invalid sender record type or payload length')
    payload = read_exact(stream, size - 1)
    if len(payload) != size - 1:
        raise ValueError('Incomplete sender record payload')
    return tag, payload


class Inbox:
    """Bound work awaiting GLib while preserving encoded dependencies."""

    def __init__(self):
        self.records = []
        self.need_keyframe = False
        self.waiting_keyframe = True

    def put(self, tag, payload):
        if tag in VIDEO_TAGS:
            video = [record for record in self.records if record[0] in VIDEO_TAGS]
            if len(video) >= MAX_VIDEO_INBOX or sum(len(item[1]) for item in video) + len(payload) > VIDEO_LIMIT_BYTES:
                self.records = [record for record in self.records if record[0] not in VIDEO_TAGS]
                self.need_keyframe = True
                self.waiting_keyframe = True
            if tag == b'V' and self.waiting_keyframe:
                return
            self.waiting_keyframe = False
        elif tag == b'A':
            audio = [i for i, record in enumerate(self.records) if record[0] == b'A']
            if len(audio) >= MAX_AUDIO_INBOX:
                self.records.pop(audio[0])
        elif len(self.records) >= MAX_EVENTS:
            raise ValueError('Sender control queue overflow')
        self.records.append((tag, payload))

    def take(self):
        records = self.records
        self.records = []
        return records


def selected_candidate_types(pair):
    if pair is None:
        return None, None
    local = pair.local.stats if pair.local is not None else None
    remote = pair.remote.stats if pair.remote is not None else None
    return local.type if local else None, remote.type if remote else None


def is_direct_pair(local, remote):
    return local in DIRECT_CANDIDATES and remote in DIRECT_CANDIDATES


class LocalIceBindingError(ValueError):
    pass


def has_fixed_ice_agent(peer):
    plugin = peer.get_factory().get_plugin()
    filename = plugin.get_filename() if plugin is not None else None
    if not filename:
        return False
    try:
        with Path(filename).open('rb') as dll:
            return hashlib.file_digest(dll, 'sha256').hexdigest() == FIXED_ICE_AGENT_DLL_SHA256
    except OSError:
        return False


def is_physical_ipv4(address):
    if os.name != 'nt':
        return False

    # Windows SDK SOCKADDR_INET, MIB_UNICASTIPADDRESS_ROW/TABLE and MIB_IF_ROW2.
    u8, u16, u32, u64 = ctypes.c_uint8, ctypes.c_uint16, ctypes.c_uint32, ctypes.c_uint64

    class IpAddress(ctypes.Structure):
        _fields_ = [('family', u16), ('port', u16), ('ipv4', u8 * 4), ('remaining', u32 * 5)]

    class IpAddressRow(ctypes.Structure):
        _fields_ = [('address', IpAddress), ('luid', u64), ('index', u32),
                    ('prefix_origin', u32), ('suffix_origin', u32), ('valid_lifetime', u32),
                    ('preferred_lifetime', u32), ('prefix_length', u8), ('skip_as_source', u8),
                    ('dad_state', u32), ('scope_id', u32), ('created', ctypes.c_int64)]

    class IpAddressTable(ctypes.Structure):
        _fields_ = [('count', u32), ('entries', IpAddressRow * 1)]

    class InterfaceRow(ctypes.Structure):
        _fields_ = [('luid', u64), ('index', u32), ('guid', u32 * 4),
                    ('alias', u16 * 257), ('description', u16 * 257),
                    ('physical_address_length', u32), ('physical_address', u8 * 32),
                    ('permanent_physical_address', u8 * 32), ('mtu', u32), ('type', u32),
                    ('tunnel_type', u32), ('media_type', u32), ('physical_medium_type', u32),
                    ('access_type', u32), ('direction_type', u32), ('flags', u8),
                    ('oper_status', u32), ('admin_status', u32), ('media_connect_state', u32),
                    ('network_guid', u32 * 4), ('connection_type', u32), ('statistics', u64 * 20)]

    ip_helper = ctypes.WinDLL('iphlpapi.dll', winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    table = ctypes.POINTER(IpAddressTable)()
    if ip_helper.GetUnicastIpAddressTable(u16(socket.AF_INET), ctypes.byref(table)) != 0 or not table:
        return False
    try:
        packed = address.packed
        entries = (IpAddressRow * table.contents.count).from_address(
            ctypes.addressof(table.contents) + IpAddressTable.entries.offset)
        for entry in entries:
            if entry.address.family != socket.AF_INET or bytes(entry.address.ipv4) != packed or entry.dad_state != 4:
                continue  # IpDadStatePreferred
            interface = InterfaceRow(luid=entry.luid)
            if (ip_helper.GetIfEntry2(ctypes.byref(interface)) == 0
                    and interface.flags & 1 and interface.oper_status == 1 and interface.tunnel_type == 0):
                return True  # HardwareInterface, IfOperStatusUp, TUNNEL_TYPE_NONE
        return False
    finally:
        ip_helper.FreeMibTable(table)


def configure_local_ice_address(peer, policy):
    requested = os.environ.get('BABAGAN_GSTREAMER_ICE_LOCAL_IPV4')
    if requested is None or policy != 'all':
        return
    try:
        address = IPv4Address(requested)
    except ValueError:
        raise LocalIceBindingError('The configured native ICE address is not a valid IPv4 address') from None
    if not has_fixed_ice_agent(peer):
        raise LocalIceBindingError('Explicit native ICE binding requires the verified GStreamer WebRTC build')
    if not is_physical_ipv4(address):
        raise LocalIceBindingError('The configured native ICE address must belong to an active physical adapter')
    ice = peer.get_property('ice-agent')
    if ice is None or not ice.emit('add-local-ip-address', str(address)):
        raise LocalIceBindingError('GStreamer could not bind the configured native ICE address')


def load_gstreamer():
    from gstreamer_libs import setup_python_environment
    setup_python_environment()
    scanner = os.environ.get('GST_PLUGIN_SCANNER_1_0')
    if os.name == 'nt' and scanner and not Path(scanner).is_file() and Path(scanner + '.exe').is_file():
        os.environ['GST_PLUGIN_SCANNER_1_0'] = scanner + '.exe'
    import gi
    for name in ('Gst', 'GstRtp', 'GstSdp', 'GstWebRTC'):
        gi.require_version(name, '1.0')
    from gi.repository import GLib, Gst, GstRtp, GstSdp, GstWebRTC
    Gst.init(None)
    return GLib, Gst, GstRtp, GstSdp, GstWebRTC


def probe(gst):
    if not all(gst.ElementFactory.find(name) for name in ('webrtcbin', 'nicesrc', 'dtlssrtpenc',
                                                           'sctpenc', 'appsrc', 'rtpopuspay')):
        return []
    return [codec for codec, (parser, pay, _, _) in CODECS.items()
            if gst.ElementFactory.find(parser) and gst.ElementFactory.find(pay)]


def ice_uris(servers):
    for server in servers:
        urls = server.get('urls', [])
        if isinstance(urls, str):
            urls = [urls]
        for raw in urls:
            scheme, separator, address = raw.partition(':')
            if not separator or scheme not in ('stun', 'turn', 'turns'):
                continue
            address = address.removeprefix('//')
            parsed = urlsplit(f'{scheme}://{address}')
            if not parsed.hostname or parsed.username or parsed.path or parsed.fragment:
                raise ValueError('Invalid ICE server address')
            if scheme == 'stun':
                yield scheme, f'{scheme}://{address}'
            else:
                username = quote(server.get('username', ''), safe='')
                password = quote(server.get('credential', ''), safe='')
                yield scheme, f'{scheme}://{username}:{password}@{address}'




class Events:
    """Serialize output independently of GStreamer's worker callbacks."""

    def __init__(self):
        self.pending = queue.Queue(MAX_EVENTS)
        self.writer = threading.Thread(target=self.write, daemon=True)
        self.writer.start()

    def emit(self, kind, **fields):
        encoded = json.dumps({'type': kind, **fields}, separators=(',', ':')).encode('utf-8') + b'\n'
        if len(encoded) > MAX_COMMAND_BYTES:
            raise ValueError('Sender event exceeds protocol limit')
        self.pending.put_nowait(encoded)

    def write(self):
        try:
            with open(sys.stdout.fileno(), 'wb', buffering=0, closefd=False) as pipe:
                while (data := self.pending.get()) is not None:
                    remaining = memoryview(data)
                    while remaining:
                        remaining = remaining[pipe.write(remaining):]
        except OSError:
            return

    def close(self):
        try:
            self.pending.put_nowait(None)
        except queue.Full:
            return
        self.writer.join(timeout=1)


class Sender:
    def __init__(self, runtime, events):
        self.glib, self.gst, self.rtp, self.sdp, self.webrtc = runtime
        self.events = events
        self.loop = self.glib.MainLoop()
        self.inbox = Inbox()
        self.inbox_lock = threading.Lock()
        self.inbox_scheduled = False
        self.pipeline = None
        self.peer = None
        self.video_source = None
        self.gpu_video = None
        self.audio_source = None
        self.congestion = None
        self.channel = None
        self.control_state = 'closed'
        self.answer_received = False
        self.answer_pending = False
        self.offer_started = False
        self.offer_sent = False
        self.early_ice = []
        self.early_local_ice = []
        self.last_state = None
        self.direct = False
        self.ice_types = (None, None)
        self.ice_transport = None
        self.ice_pair_handler = None
        self.video_rtp_sender = None
        self.clock_offset = None
        self.last_pts = {}
        self.waiting_for_key = True
        self.last_key_request = 0
        self.last_estimate = None
        self.requested_bitrate = MAX_BITRATE
        self.failed = False

    def fail(self, message):
        if not self.failed:
            self.failed = True
            try:
                self.events.emit('error', message=message)
            except queue.Full:
                pass
            self.loop.quit()
        return False

    def read_input(self):
        error = None
        try:
            with open(sys.stdin.fileno(), 'rb', buffering=0, closefd=False) as pipe:
                while (record := read_record(pipe)) is not None:
                    with self.inbox_lock:
                        self.inbox.put(*record)
                        if not self.inbox_scheduled:
                            self.inbox_scheduled = True
                            self.glib.idle_add(self.drain)
        except (ValueError, OSError) as exc:
            error = str(exc)
        self.glib.idle_add(self.fail if error else self.stop, *([error] if error else []))

    def drain(self):
        with self.inbox_lock:
            records = self.inbox.take()
            self.inbox_scheduled = False
            keyframe_needed = self.inbox.need_keyframe
            self.inbox.need_keyframe = False
        try:
            if keyframe_needed:
                self.waiting_for_key = True
                self.request_keyframe()
            for tag, payload in records:
                if tag == b'J':
                    self.command(json.loads(payload))
                elif self.pipeline is not None:
                    self.push(tag, payload)
        except LocalIceBindingError as exc:
            return self.fail(str(exc))
        except (ValueError, TypeError, KeyError, queue.Full, self.glib.Error):
            return self.fail('Invalid or unsupported GStreamer sender input')
        return False

    def stop(self):
        self.loop.quit()
        return False

    def command(self, command):
        kind = command['type']
        if kind == 'start' and self.pipeline is None:
            self.start(command)
        elif self.pipeline is None:
            raise ValueError('Sender has not started')
        elif kind == 'answer' and not self.answer_received and not self.answer_pending and self.offer_sent:
            self.set_answer(command['sdp'])
        elif kind == 'candidate':
            candidate = command['candidate']
            if not self.answer_received:
                if len(self.early_ice) >= MAX_EVENTS:
                    raise ValueError('Remote ICE queue overflow')
                self.early_ice.append(candidate)
            else:
                self.add_ice(candidate)
        elif kind == 'bitrate':
            self.requested_bitrate = self.valid_bitrate(command['maxBitrate'])
            if self.congestion is not None:
                self.congestion.set_property('max-bitrate', self.requested_bitrate)
            self.publish_estimate()
        elif kind == 'video-bitrate' and self.gpu_video is not None:
            self.gpu_video.set_bitrate(self.valid_bitrate(command['videoBitrate']))
        elif kind == 'control':
            message = command['message']
            if isinstance(message, str) and len(message) <= 2048 and self.can_send_control():
                self.channel.send_string_full(message)
        else:
            raise ValueError('Unsupported or repeated sender command')

    @staticmethod
    def valid_bitrate(value):
        if type(value) is not int or not 100_000 <= value <= MAX_BITRATE:
            raise ValueError('Invalid sender bitrate')
        return value

    def start(self, options):
        gst = self.gst
        width, height, fps = options['width'], options['height'], options['frameRate']
        if (type(width) is not int or type(height) is not int or not 160 <= width <= 4096
                or not 64 <= height <= 4096 or width % 2 or height % 2 or width * height > 8_294_400
                or fps not in (30, 60)):
            raise ValueError('Unsupported native capture dimensions')
        codec = options['codec']
        parser_name, pay_name, encoding, media_caps = CODECS[codec]
        self.fps = fps
        self.requested_bitrate = self.valid_bitrate(options['maxBitrate'])
        self.pipeline = gst.Pipeline.new('babagan-native-rtp')
        self.peer = self.make('webrtcbin')
        self.peer.set_property('bundle-policy', self.webrtc.WebRTCBundlePolicy.MAX_BUNDLE)
        policy = options.get('iceTransportPolicy', 'all')
        if policy not in ('all', 'relay'):
            raise ValueError('Unsupported ICE transport policy')
        if policy == 'relay':
            self.peer.set_property('ice-transport-policy', self.webrtc.WebRTCICETransportPolicy.RELAY)
        configure_local_ice_address(self.peer, policy)
        stun = False
        for scheme, uri in ice_uris(options.get('iceServers', [])):
            if scheme == 'stun':
                if not stun:
                    self.peer.set_property('stun-server', uri)
                    stun = True
            elif not self.peer.emit('add-turn-server', uri):
                raise ValueError('Unable to configure TURN server')
        self.peer.connect('on-ice-candidate', self.local_ice)
        self.peer.connect('on-negotiation-needed', lambda *_: self.glib.idle_add(self.create_offer))
        for name in ('connection-state', 'ice-connection-state', 'ice-gathering-state'):
            self.peer.connect('notify::' + name, lambda *_: self.glib.idle_add(self.transport_changed))
        add_twcc = gst.ElementFactory.find('rtpgccbwe') is not None
        if add_twcc:
            self.peer.connect('request-aux-sender', self.make_congestion)

        gpu = options.get('gpu')
        if gpu is not None:
            handle = gpu['monitorHandle']
            if not isinstance(handle, str) or not handle.isascii() or not handle.isdecimal() or not 0 < int(handle) < 2**64:
                raise ValueError('Invalid authorized DXGI output')
            self.gpu_video = gpu_video.create(gst, self.pipeline, codec=codec, width=width, height=height, fps=fps,
                                              bitrate_bps=self.valid_bitrate(gpu['videoBitrate']), monitor_handle=int(handle))
            video_elements = self.gpu_video.elements
            self.glib.timeout_add_seconds(1, self.publish_gpu_stats)
        else:
            self.video_source = self.source(f'{media_caps},width={width},height={height},framerate={fps}/1',
                                            MAX_VIDEO_INBOX, leaky=False)
            self.video_source.get_static_pad('src').add_probe(gst.PadProbeType.EVENT_UPSTREAM, self.upstream_video)
            video_elements = (self.video_source,)
        parser = self.make(parser_name)
        pay = self.make(pay_name)
        pay.set_property('pt', 96)
        pay.set_property('mtu', 1200)
        if codec in ('h264', 'h265'):
            pay.set_property('config-interval', -1)
            gst.util_set_object_arg(pay, 'aggregate-mode', 'zero-latency')
        profile = ',packetization-mode=(string)1' if codec == 'h264' else ''
        self.attach_track((*video_elements, parser, pay),
                          'video', encoding, 96, 90000, profile, add_twcc)
        if options.get('audio') is True:
            self.audio_source = self.source('audio/x-opus,channel-mapping-family=0,rate=48000,channels=2', 10)
            opus = self.make('rtpopuspay')
            opus.set_property('pt', 111)
            self.attach_track((self.audio_source, opus), 'audio', 'OPUS', 111, 48000,
                              ',encoding-params=(string)2', add_twcc)
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect('message::error', self.pipeline_error)
        if self.pipeline.set_state(gst.State.PLAYING) == gst.StateChangeReturn.FAILURE:
            raise ValueError('GStreamer capture pipeline could not start')
        if options.get('remoteControl') is True and policy == 'all':
            channel_options = gst.Structure.new_empty('application/data-channel')
            for key, value in (('negotiated', True), ('ordered', True), ('id', 24)):
                channel_options.set_value(key, value)
            self.channel = self.peer.emit('create-data-channel', CONTROL_LABEL, channel_options)
            if self.channel is None:
                raise ValueError('GStreamer remote-control channel could not start')
            for signal in ('on-open', 'on-close'):
                self.channel.connect(signal, lambda *_: self.glib.idle_add(self.update_channel))
            self.channel.connect('on-message-string', self.receive_control)
        self.glib.timeout_add(500, self.poll_transport)
        self.create_offer()

    def pipeline_error(self, _bus, message):
        error, _ = message.parse_error()
        print(f'GStreamer pipeline error {error.domain}/{error.code} from {message.src.get_name()}',
              file=sys.stderr, flush=True)
        self.fail('GStreamer sender pipeline error')

    def make(self, name):
        item = self.gst.ElementFactory.make(name)
        if item is None:
            raise ValueError('Required GStreamer element is unavailable')
        self.pipeline.add(item)
        return item

    def source(self, caps, buffers, leaky=True):
        source = self.make('appsrc')
        source.set_property('is-live', True)
        source.set_property('format', self.gst.Format.TIME)
        source.set_property('block', False)
        source.set_property('max-buffers', buffers)
        source.set_property('max-bytes', 0)
        if leaky:
            self.gst.util_set_object_arg(source, 'leaky-type', 'downstream')
        source.set_property('caps', self.gst.Caps.from_string(caps))
        return source

    def attach_track(self, elements, media, encoding, pt, frequency, fmtp, add_twcc):
        gst = self.gst
        pay = elements[-1]
        # The initial offer may be created before FFmpeg produces its first IDR.
        # Declare the actual payloader SSRC so the offer can bind its MSID then.
        ssrc = 1 + secrets.randbelow(0xfffffffe)
        pay.set_property('ssrc', ssrc)
        caps_str = (f'application/x-rtp,media={media},encoding-name={encoding},payload={pt},'
                    f'clock-rate={frequency},ssrc=(uint){ssrc}{fmtp}')
        if add_twcc:
            extension = self.rtp.RTPHeaderExtension.create_from_uri(TWCC_URI)
            if extension is not None:
                extension.set_id(3)
                pay.emit('add-extension', extension)
                caps_str += f',extmap-3=(string){TWCC_URI},rtcp-fb-transport-cc=(boolean)true'
        caps = gst.Caps.from_string(caps_str)
        capsfilter = self.make('capsfilter')
        capsfilter.set_property('caps', caps)
        for source, dest in zip(elements, (*elements[1:], capsfilter)):
            if not source.link(dest):
                raise ValueError('GStreamer media pipeline could not link')
        sink = self.peer.request_pad_simple('sink_%u')
        if sink is None:
            raise ValueError('GStreamer WebRTC RTP track could not start')
        # Present screen video and authorized audio as one browser MediaStream.
        sink.set_property('msid', 'babagan-screen')
        transceiver = sink.get_property('transceiver')
        transceiver.set_property('direction', self.webrtc.WebRTCRTPTransceiverDirection.SENDONLY)
        transceiver.set_property('codec-preferences', caps)
        if media == 'video':
            transceiver.set_property('do-nack', True)
            self.video_rtp_sender = transceiver.get_property('sender')
        if capsfilter.get_static_pad('src').link(sink) != gst.PadLinkReturn.OK:
            raise ValueError('GStreamer WebRTC RTP track could not link')
        if media == 'video' and self.gpu_video is not None:
            self.gpu_video.observe_rtp(sink)

    def make_congestion(self, *_):
        estimator = self.gst.ElementFactory.make('rtpgccbwe')
        if estimator is None:
            return None
        estimator.set_property('min-bitrate', 100_000)
        estimator.set_property('estimated-bitrate', self.requested_bitrate)
        estimator.set_property('max-bitrate', self.requested_bitrate)
        self.congestion = estimator
        estimator.connect('notify::estimated-bitrate', lambda *_: self.glib.idle_add(self.publish_estimate))
        return estimator

    def publish_estimate(self):
        if self.congestion is not None:
            target = min(self.requested_bitrate, self.congestion.get_property('estimated-bitrate'))
            if target != self.last_estimate and target > 0:
                self.last_estimate = target
                self.events.emit('estimated-bitrate', bitsPerSecond=target)
        return False

    def request_keyframe(self):
        if self.gpu_video is not None:
            self.gpu_video.request_keyframe()
            return False
        now = time.monotonic()
        if now - self.last_key_request >= 0.15:
            self.last_key_request = now
            self.events.emit('keyframe')
        return False

    def publish_gpu_stats(self):
        if self.failed or self.gpu_video is None:
            return False
        self.events.emit('gpu-stats', **self.gpu_video.stats())
        return True

    def upstream_video(self, _pad, info, *_):
        structure = info.get_event().get_structure()
        if structure is not None and structure.get_name() == 'GstForceKeyUnit':
            self.glib.idle_add(self.request_keyframe)
        return self.gst.PadProbeReturn.OK

    def push(self, tag, payload):
        video = tag in VIDEO_TAGS
        source = self.video_source if video else self.audio_source
        if source is None or (tag == b'V' and self.waiting_for_key):
            return
        if video and (source.get_property('current-level-buffers') >= MAX_VIDEO_INBOX
                      or source.get_property('current-level-bytes') + len(payload) > VIDEO_LIMIT_BYTES):
            self.waiting_for_key = True
            self.request_keyframe()
            return
        timestamp, = struct.unpack_from('>Q', payload)
        data = payload[8:]
        clock = self.pipeline.get_clock()
        if clock is None:
            return
        running_time = clock.get_time() - self.pipeline.get_base_time()
        if self.clock_offset is None:
            self.clock_offset = running_time - time.time_ns()
        pts = timestamp * 1000 + self.clock_offset
        media = b'V' if video else b'A'
        # An already captured static key can predate the new RTP session.
        if tag == b'K' and media not in self.last_pts and pts < 0:
            pts = 0
        if pts < 0 or pts <= self.last_pts.get(media, -1):
            return
        self.last_pts[media] = pts
        gst = self.gst
        buffer = gst.Buffer.new_allocate(None, len(data), None)
        buffer.fill(0, data)
        buffer.pts = pts
        buffer.dts = pts
        if tag == b'V':
            buffer.set_flags(gst.BufferFlags.DELTA_UNIT)
        if tag == b'K' and self.waiting_for_key:
            buffer.set_flags(gst.BufferFlags.DISCONT)
            self.waiting_for_key = False
        buffer.duration = gst.SECOND // self.fps if video else 20 * gst.MSECOND
        result = source.emit('push-buffer', buffer)
        if result not in (gst.FlowReturn.OK, gst.FlowReturn.FLUSHING):
            raise ValueError('Unable to submit captured media')

    def promise(self, callback):
        return self.gst.Promise.new_with_change_func(
            lambda promise, *_: self.glib.idle_add(callback, promise), None, None)

    def create_offer(self):
        if self.peer is None or self.offer_started:
            return False
        self.offer_started = True
        self.peer.emit('create-offer', None, self.promise(self.offer_created))
        return False

    def offer_created(self, promise):
        reply = promise.get_reply()
        offer = reply.get_value('offer') if reply is not None else None
        if offer is None:
            return self.fail('GStreamer could not create an RTP offer')
        sdp = offer.sdp.as_text()
        self.peer.emit('set-local-description', offer, self.promise(
            lambda result: self.local_description_set(result, sdp)))
        return False

    def local_description_set(self, promise, sdp):
        if not self.description_succeeded(promise, 'local-description'):
            return self.fail('GStreamer could not set its RTP offer')
        self.events.emit('offer', sdp=sdp)
        self.offer_sent = True
        for candidate in self.early_local_ice:
            self.events.emit('candidate', candidate=candidate)
        self.early_local_ice.clear()
        return False

    def set_answer(self, sdp):
        if not isinstance(sdp, str) or len(sdp) > 65536:
            raise ValueError('Invalid SDP answer')
        result, message = self.sdp.SDPMessage.new_from_text(sdp)
        if result != self.sdp.SDPResult.OK:
            raise ValueError('Unable to parse SDP answer')
        video = message.get_media(0)
        if video is None or video.get_media() != 'video' or video.get_port() == 0:
            self.fail('The viewer declined the native RTP video codec.')
            return
        answer = self.webrtc.WebRTCSessionDescription.new(self.webrtc.WebRTCSDPType.ANSWER, message)
        self.answer_pending = True
        self.peer.emit('set-remote-description', answer, self.promise(self.remote_description_set))

    def description_succeeded(self, promise, property_name):
        reply = promise.get_reply()
        return not (reply and reply.has_field('error')) and self.peer.get_property(property_name) is not None

    def remote_description_set(self, promise):
        if not self.description_succeeded(promise, 'remote-description'):
            return self.fail('GStreamer could not set the RTP answer')
        self.answer_pending = False
        self.answer_received = True
        for candidate in self.early_ice:
            self.add_ice(candidate)
        self.early_ice.clear()
        return False

    def add_ice(self, candidate):
        if candidate is None or not candidate.get('candidate'):
            self.peer.emit('add-ice-candidate', 0, None)
            return
        text, index = candidate['candidate'], candidate['sdpMLineIndex']
        if not isinstance(text, str) or not text.startswith('candidate:') or type(index) is not int or not 0 <= index < 16:
            raise ValueError('Invalid ICE candidate')
        self.peer.emit('add-ice-candidate', index, text)

    def local_ice(self, _, index, candidate):
        def publish():
            record = {'candidate': candidate, 'sdpMLineIndex': index}
            if self.offer_sent:
                self.events.emit('candidate', candidate=record)
            elif len(self.early_local_ice) < MAX_EVENTS:
                self.early_local_ice.append(record)
            return False
        self.glib.idle_add(publish)

    def poll_transport(self):
        self.transport_changed()
        return not self.failed

    def refresh_selected_pair(self):
        dtls = self.video_rtp_sender.get_property('transport') if self.video_rtp_sender is not None else None
        transport = dtls.get_property('transport') if dtls is not None else None
        if transport != self.ice_transport:
            if self.ice_pair_handler is not None:
                self.ice_transport.disconnect(self.ice_pair_handler)
            self.ice_transport = transport
            self.ice_pair_handler = (transport.connect(
                'on-selected-candidate-pair-change', lambda *_: self.glib.idle_add(self.transport_changed)
            ) if transport is not None else None)
        pair = transport.get_selected_candidate_pair() if transport is not None else None
        return selected_candidate_types(pair)

    def transport_changed(self):
        if self.failed:
            return False
        connection = self.peer.get_property('connection-state').value_nick
        ice = self.peer.get_property('ice-connection-state').value_nick
        gathering = self.peer.get_property('ice-gathering-state').value_nick
        connected = connection == 'connected' and ice in ('connected', 'completed')
        self.ice_types = self.refresh_selected_pair() if connected else (None, None)
        self.direct = connected and is_direct_pair(*self.ice_types)
        state = connection, ice, gathering, self.direct, *self.ice_types
        if self.last_state != state:
            if self.gpu_video is not None and connected and (self.last_state is None
                    or self.last_state[0] != 'connected' or self.last_state[1] not in ('connected', 'completed')):
                self.request_keyframe()
            if gathering == 'complete' and (not self.last_state or self.last_state[2] != 'complete'):
                if self.offer_sent:
                    self.events.emit('candidate', candidate=None)
                else:
                    self.early_local_ice.append(None)
            self.last_state = state
            names = ('connectionState', 'iceConnectionState', 'iceGatheringState', 'direct',
                     'localCandidateType', 'remoteCandidateType')
            self.events.emit('state', **{name: value for name, value in zip(names, state) if value is not None})
        self.update_channel()
        return False

    def can_send_control(self):
        return (self.control_state == 'open'
                and self.peer.get_property('connection-state').value_nick == 'connected'
                and is_direct_pair(*self.refresh_selected_pair()))

    def update_channel(self):
        if self.channel is None:
            return False
        ready = self.channel.get_property('ready-state') == self.webrtc.WebRTCDataChannelState.OPEN
        state = 'open' if ready and self.direct else 'closed'
        if state != self.control_state:
            self.control_state = state
            self.events.emit('control-state', state=state)
        return False

    def receive_control(self, _, message):
        def publish():
            if self.can_send_control() and len(message) <= 2048:
                self.events.emit('control', message=message)
            return False
        self.glib.idle_add(publish)

    def run(self):
        reader = threading.Thread(target=self.read_input, daemon=True)
        reader.start()
        try:
            self.loop.run()
        finally:
            if self.pipeline is not None:
                self.pipeline.set_state(self.gst.State.NULL)
        return 1 if self.failed else 0


def main():
    if sys.argv[1:] == ['--probe']:
        try:
            gst = load_gstreamer()[1]
            codecs = probe(gst)
            gpu_codecs = [codec for codec in gpu_video.probe(gst) if codec in codecs]
        except (ImportError, ValueError, OSError):
            codecs, gpu_codecs = [], []
        print(json.dumps({'codecs': codecs, 'gpuCodecs': gpu_codecs}, separators=(',', ':')), flush=True)
        return 0
    events = Events()
    try:
        runtime = load_gstreamer()
    except (ImportError, ValueError, OSError):
        events.emit('error', message='GStreamer sender runtime is unavailable')
        events.close()
        return 1
    try:
        return Sender(runtime, events).run()
    finally:
        events.close()


if __name__ == '__main__':
    sys.exit(main())

"""GStreamer sender for an already-authorized native-capture session."""
from collections import deque
import ctypes
from ctypes import wintypes
import ipaddress
import json
import os
from pathlib import Path
import queue
import re
import secrets
import socket
from statistics import median
import struct
import sys
import threading
import time
from typing import NamedTuple
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

if __name__ == '__main__' and sys.flags.isolated:
    # Only load the packaged module next to this trusted entry point.
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import gpu_video
from cursor_bitmap import CursorBitmap
from hevc_data_channel import HEVC_START_BITRATE, HevcDataChannel
import rs_fec

MAX_RECORD = 2 * 1024 * 1024 + 9
MAX_COMMAND_BYTES = 256 * 1024
MAX_EVENTS = 128
MAX_AUDIO_INBOX = 12
AUDIO_PACKET_NS = 20_000_000
OPUS_RED_PT = 63
# One previous 320-byte packet + the 5-byte RED header at 50 packets/s.
OPUS_RED_RESERVE = 130_000
MAX_VIDEO_INBOX = 8
VIDEO_TAGS = (b'K', b'V')
VIDEO_LIMIT_BYTES = 4 * 1024 * 1024
MAX_BITRATE = 40_000_000
GCC_MIN_BITRATE = 100_000
VIDEO_RATE_HEADROOM_PERCENT = 3
BURST_RESERVE_PERCENT = 35
CLEAN_RESERVE_PERCENT = 10
INITIAL_PROBE_BITRATE = 2_500_000
RELAY_START_BITRATE = 2_000_000
VIDEO_PAYLOAD = 96
RTP_VIDEO_MTU = 1200
COMPACT_IPV6_VIDEO_MTU = 1160
DIRECT_CANDIDATES = frozenset(('host', 'srflx', 'prflx'))
CONTROL_CANDIDATES_WITH_RELAY = DIRECT_CANDIDATES | {'relay'}
CONTROL_LABEL = 'babagan-remote-control-v1'
MAX_REMOTE_CONTROL_MESSAGE_LENGTH = 16_384
MOTION_LABEL = 'babagan-remote-motion-v1'
MOTION_SDP_ATTRIBUTE = 'a=x-babagan-remote-motion:1'
MAX_REMOTE_MOTION_MESSAGE_LENGTH = 256
CURSOR_SDP_ATTRIBUTE = 'a=x-babagan-remote-cursor:1'
TWCC_URI = 'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01'
TWCC_EXTENSION_ID = 3
RTP_LOSS_WINDOW_MS = 2000
RTP_LOSS_FEEDBACK_GRACE_MS = 1000
_FAKE_IPV4_NET = ipaddress.IPv4Network('198.18.0.0/15')
_FAKE_IPV6_NET = ipaddress.IPv6Network('2001:2::/48')
_ULA_IPV6_NET = ipaddress.IPv6Network('fc00::/7')
_ICE_DNS_BUDGET_SECONDS = 2.0
_ICE_DNS_WORKERS = 4
_PUBLIC_DNS_SERVERS = ('223.5.5.5', '119.29.29.29', '8.8.8.8', '1.1.1.1')
_DOH_ENDPOINTS = (
    'https://223.5.5.5/resolve?name={host}&type=A',
    'https://doh.pub/resolve?name={host}&type=A',
)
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
        self.audio_drops = 0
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
                self.audio_drops += 1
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


def ice_pair_path(pair):
    if pair is None:
        return None
    endpoints = []
    for candidate in (pair.local, pair.remote):
        stats = candidate.stats if candidate is not None else None
        address = _parse_ip(getattr(stats, 'ipaddr', ''))
        port = getattr(stats, 'port', 0)
        if address is None or not 0 < port <= 65535:
            return None
        if address.version == 6 and address.ipv4_mapped is not None:
            address = address.ipv4_mapped
        endpoints.append((str(address), port, stats.proto, stats.type))
    return tuple(endpoints)


def ice_path_family(path):
    if path is not None:
        version = _parse_ip(path[0][0]).version
        if _parse_ip(path[1][0]).version == version:
            return f'IPv{version}'
    return None


def opus_section(sdp, offer):
    """The native screen stream has exactly one stereo Opus m-line, PT 111."""
    sections = re.split(r'(?m)(?=^m=)', sdp)
    audio = [part for part in sections if part.startswith('m=audio ')]
    if len(audio) != 1:
        return None
    lines = audio[0].splitlines()
    fields = lines[0].split()
    attributes = {line.strip().lower() for line in lines[1:]}
    if (len(fields) < 4 or fields[2] != 'UDP/TLS/RTP/SAVPF' or '111' not in fields[3:]
            or (fields[1] == '0' and not (offer and 'a=bundle-only' in attributes))
            or 'a=inactive' in attributes or 'a=rtpmap:111 opus/48000/2' not in attributes
            or any(str(OPUS_RED_PT) in part.splitlines()[0].split()[3:] for part in sections
                   if part.startswith('m=') and part != audio[0])):
        return None
    return lines[0], attributes


def has_opus_red(sdp, *, offer=False):
    section = opus_section(sdp, offer)
    if not section:
        return False
    media, attributes = section
    return (str(OPUS_RED_PT) in media.split()[3:]
            and {f'a=rtpmap:{OPUS_RED_PT} red/48000/2', f'a=fmtp:{OPUS_RED_PT} 111/111'} <= attributes)


def add_opus_red(sdp, *, answer=False):
    section = opus_section(sdp, not answer)
    if not section:
        return sdp
    media, attributes = section
    if str(OPUS_RED_PT) in media.split()[3:] or any(line.startswith(f'a=rtpmap:{OPUS_RED_PT} ') for line in attributes):
        return sdp
    newline = '\r\n' if '\r\n' in sdp else '\n'
    lines = [f'{media} {OPUS_RED_PT}', f'a=rtpmap:{OPUS_RED_PT} red/48000/2', f'a=fmtp:{OPUS_RED_PT} 111/111']
    if 'a=rtcp-fb:111 transport-cc' in attributes:
        lines.append(f'a=rtcp-fb:{OPUS_RED_PT} transport-cc')
    return sdp.replace(media + newline, newline.join(lines) + newline, 1)


def video_rtx_payloads(sdp):
    sections = re.split(r'(?m)^m=', sdp)
    video = next((section for section in sections[1:] if section.startswith('video ')), '')
    lines = video.splitlines()
    if not lines:
        return frozenset()
    formats = set(lines[0].split()[3:])
    rtx = set(re.findall(r'(?im)^a=rtpmap:(\d+) rtx/90000\s*$', video))
    apt = {pt for pt, parameters in re.findall(r'(?im)^a=fmtp:(\d+) ([^\r\n]+)', video)
           if any(field.strip().lower() == f'apt={VIDEO_PAYLOAD}' for field in parameters.split(';'))}
    return frozenset(int(pt) for pt in formats & rtx & apt if 0 <= int(pt) <= 127)


class RtpLossWindows:
    """Account for sends at the transport handoff and match TWCC by transport sequence."""

    def __init__(self, origin, started_at):
        self.origin = origin
        self.started_at = started_at
        self.stream_id = secrets.token_hex(8)
        self.lock = threading.Lock()
        self.windows = {}
        self.pending = {}
        self.closed_before = 0

    def sent(self, at, seq, kind):
        window = (at - self.origin) // RTP_LOSS_WINDOW_MS
        with self.lock:
            if window < self.closed_before:
                return
            if window not in self.windows:
                self.windows[window] = {
                    kind: {'sent': 0, 'lost': 0, 'unknown': 0} for kind in ('video', 'fec', 'rtx')
                }
            counts = self.windows[window][kind]
            counts['sent'] += 1
            counts['unknown'] += 1
            if seq is not None:
                self.pending[seq] = (window, counts, None)

    def feedback(self, packets):
        with self.lock:
            for seq, lost in packets:
                previous = self.pending.get(seq)
                if previous is None:
                    continue
                window, counts, was_lost = previous
                if was_lost is None:
                    counts['unknown'] -= 1
                    counts['lost'] += lost
                elif was_lost and not lost:
                    counts['lost'] -= 1
                else:
                    continue
                self.pending[seq] = (window, counts, lost)

    def finish(self, now):
        cutoff = (now - self.origin - RTP_LOSS_FEEDBACK_GRACE_MS) // RTP_LOSS_WINDOW_MS
        with self.lock:
            if cutoff <= self.closed_before:
                return []
            self.closed_before = cutoff
            ready = []
            for window in sorted(self.windows):
                if window >= cutoff:
                    break
                ready.append(dict(self.windows.pop(window), streamId=self.stream_id,
                                  startedAt=self.started_at + window * RTP_LOSS_WINDOW_MS,
                                  durationMs=RTP_LOSS_WINDOW_MS))
            self.pending = {seq: record for seq, record in self.pending.items() if record[0] >= cutoff}
        return ready


def read_twcc_feedback(packets, *, packetization=None, delivery_after=None, track_loss=False):
    """Cross the GStreamer/Python boundary once per field, even with all monitors active."""
    observations, delivery = [], []
    small = small_lost = large = large_lost = 0
    for packet in packets:
        # Loss accounting covers the whole transport. Path and delivery
        # measurements have separate cutoffs and require matching send records.
        sent = packet.get_value('local-ts')
        if type(sent) is not int or not 0 <= sent < (1 << 64) - 1:
            continue
        lost = packet.get_value('lost')
        if type(lost) is not bool:
            continue
        measure = delivery_after is not None and sent >= delivery_after
        seq = packet.get_value('seqnum') if track_loss or measure else None
        if track_loss and type(seq) is int:
            observations.append((seq, lost))
        check_mtu = packetization is not None and sent >= packetization[1]
        if not measure and not check_mtu:
            continue
        size = packet.get_value('size')
        if type(size) is not int or size <= 0:
            continue
        if measure and type(seq) is int:
            received = 0 if lost else packet.get_value('remote-ts')
            if type(received) is int and 0 <= received < (1 << 64) - 1:
                delivery.append((seq, sent, received, size, lost))
        if check_mtu:
            # GI can expose the unsigned payload type as a one-byte bytes object.
            pt = packet.get_value('payload-type')
            if isinstance(pt, bytes) and len(pt) == 1:
                pt = pt[0]
            if pt == VIDEO_PAYLOAD:
                if 32 <= size <= 1000:
                    small += 1
                    small_lost += lost
                elif size >= packetization[2] - 30:
                    large += 1
                    large_lost += lost
    return observations, (small, small_lost, large, large_lost), tuple(delivery)


def packet_size_loss(packets, sent_after=0, mtu=RTP_VIDEO_MTU):
    return read_twcc_feedback(packets, packetization=(0, sent_after, mtu))[1]


class PacketSizeLossEvidence:
    def __init__(self):
        self.window_start = None
        self.counts = (0, 0, 0, 0)
        self.matches = 0

    def record(self, now, counts):
        if self.window_start is None or now - self.window_start > 4:
            self.window_start = now
            self.counts = (0, 0, 0, 0)
            self.matches = 0
        self.counts = tuple(a + b for a, b in zip(self.counts, counts))
        if now - self.window_start < 2:
            return None
        completed = self.counts
        small, small_lost, large, large_lost = self.counts
        # Require independent two-second windows with working smaller
        # packets and at least half of near-MTU packets lost in each window.
        matched = small >= 24 and large >= 16 and 20 * small_lost <= small and 2 * large_lost >= large
        self.matches = self.matches + 1 if matched else 0
        self.window_start = now
        self.counts = (0, 0, 0, 0)
        return completed


class DeliveryWindow(NamedTuple):
    sent: int
    received: int
    packets: int
    lost: int
    delay: int
    queue_growth: int

    @property
    def loss(self):
        return self.lost / self.packets


def twcc_delivery_packets(packets, sent_after):
    return read_twcc_feedback(packets, delivery_after=sent_after)[2]


class DeliveryWindows:
    def __init__(self, sent_after=0):
        self.sent_after = sent_after
        self.packets = {}
        self.reason = 'no-feedback'

    def record(self, packets, clock_now=None):
        self.reason = None
        stale_feedback = False
        for seq, sent, received, size, lost in packets:
            if sent < self.sent_after:
                continue
            if clock_now is not None and not 0 <= clock_now - sent <= 1_000_000_000:
                stale_feedback = True
                continue
            if seq not in self.packets or not lost:
                self.packets[seq] = sent, received, size, lost
        if not self.packets:
            self.reason = 'stale-feedback' if stale_feedback else 'no-feedback'
            return None
        start = min(value[0] for value in self.packets.values())
        end = max(value[0] for value in self.packets.values())
        span = end - start
        stale_window = clock_now is not None and clock_now - end > 1_000_000_000
        if stale_window or len(self.packets) > 16_384:
            self.reason = 'stale-feedback' if stale_window else 'window-gap'
            self.packets.clear()
            self.sent_after = end + 1
            return None
        if span < 1_350_000_000:
            return None
        self.sent_after = end + 1
        packets, self.packets = self.packets.values(), {}
        if span > 3_000_000_000:
            self.reason = 'window-gap'
            return None
        if len(packets) < 48:
            self.reason = 'insufficient-packets'
            return None
        half = start + span // 2
        # The two clocks have different origins. Only changes between these
        # delay offsets on the same path are meaningful.
        early = [received - sent for sent, received, _, lost in packets if sent < half and not lost]
        late = [received - sent for sent, received, _, lost in packets if sent >= half and not lost]
        if min(len(early), len(late)) < 12:
            self.reason = 'insufficient-acks'
            return None
        sent = sum(size for _, _, size, _ in packets) * 8_000_000_000 // span
        received = sum(size for _, _, size, lost in packets if not lost) * 8_000_000_000 // span
        return DeliveryWindow(sent, received, len(packets), sum(p[3] for p in packets),
                              int(median(early + late)), int(median(late) - median(early)))


class LossRateAdjustment(NamedTuple):
    minimum: int | None = None
    estimate: int | None = None
    probe_bps: int = 0


class LossRateProbe:
    def __init__(self):
        self.minimum = GCC_MIN_BITRATE
        self.stock_estimate = GCC_MIN_BITRATE
        self.reference = None
        self.pressure_windows = 0
        self.proof_until = 0
        self.trial = None
        self.candidate = None
        self.samples = deque(maxlen=3)
        self.last_sample = 0
        self.next_probe = 0
        self.reason = 'collecting-baseline'
        self.trial_outcome = None

    @staticmethod
    def pressure_reason(window, reference):
        if window.queue_growth > 15_000_000 or window.delay - reference.delay > 20_000_000:
            return 'queue-pressure'
        if window.loss > reference.loss + 0.075:
            return 'loss-increased'
        if window.received * 10 < reference.received * 7:
            return 'acked-gain-low'
        return None

    def cancel_trial(self, now, outcome=None):
        self.trial_outcome = outcome
        self.trial = None
        self.samples.clear()
        self.next_probe = now + 9

    def withdraw(self, now, estimate=None, *, reason='floor-withdrawn', outcome=None):
        self.reason = reason
        if self.trial is not None:
            self.cancel_trial(now, outcome)
        else:
            self.cancel_trial(now, self.trial_outcome)
        self.reference = None
        self.candidate = None
        self.pressure_windows = 0
        if self.minimum == GCC_MIN_BITRATE:
            return None
        self.minimum = GCC_MIN_BITRATE
        return LossRateAdjustment(GCC_MIN_BITRATE, estimate)

    def expire(self, now):
        if self.trial is not None and now - self.trial[0] > 3:
            self.reason = 'feedback-timeout'
            self.cancel_trial(now, 'timed-out')
        if self.reference is not None:
            if now - self.last_sample > 3.5:
                return self.withdraw(now, self.stock_estimate, reason='feedback-timeout', outcome='timed-out')
            if now > self.proof_until:
                return self.withdraw(now, reason='proof-expired', outcome='proof-expired')
        return None

    def observe(self, now, window, estimate, cap):
        expired = self.expire(now)
        if expired is not None:
            return expired
        self.last_sample = now
        if self.reference is not None:
            reference = self.reference
            delay_rise = window.delay - reference.delay
            if delay_rise > 35_000_000 or window.queue_growth > 30_000_000 or window.loss > 0.42:
                outcome = 'loss-increased' if window.loss > 0.42 else 'queue-pressure'
                return self.withdraw(now, self.stock_estimate, outcome=outcome)
            # Use delivery efficiency after the trial. Removing its extra
            # packets, or a quieter screen, reduces goodput without adding congestion.
            worse_delivery = window.received * reference.sent * 10 < reference.received * window.sent * 7
            pressure = delay_rise > 20_000_000 or window.queue_growth > 15_000_000 or worse_delivery
            self.pressure_windows = self.pressure_windows + 1 if pressure else 0
            if self.pressure_windows >= 2:
                outcome = 'acked-gain-low' if worse_delivery else 'queue-pressure'
                return self.withdraw(now, self.stock_estimate, outcome=outcome)
            if window.loss < 0.04:
                return self.withdraw(now, reason='loss-cleared', outcome='loss-cleared')
            if not pressure and self.trial is None and window.sent * 10 >= self.minimum * 9:
                self.proof_until = now + 18
        if self.trial is not None:
            _, baseline, extra = self.trial
            self.cancel_trial(now)
            self.reason = 'retry-delay'
            offered_gain = window.sent - baseline.sent
            ack_gain = window.received - baseline.received
            # A real bottleneck cannot deliver most of the extra offered bytes.
            # The trial uses valid paced RTX while GCC keeps its normal budget.
            rejection = self.pressure_reason(window, baseline)
            if rejection is not None:
                self.trial_outcome = rejection
                return None
            if offered_gain < max(60_000, extra // 3):
                self.trial_outcome = 'offered-gain-low'
                return None
            if ack_gain * 100 < offered_gain * 55:
                self.trial_outcome = 'acked-gain-low'
                return None
            proven = min(cap, window.sent, baseline.sent + extra, baseline.sent + ack_gain * 5 // 4)
            if proven < max(350_000, self.minimum * 110 // 100, estimate * 110 // 100):
                self.trial_outcome = 'rate-gain-low'
                return None
            candidate = self.candidate
            self.candidate = (now, baseline.sent, proven)
            if (candidate is None or now - candidate[0] > 24
                    or 4 * max(baseline.sent, candidate[1]) > 5 * min(baseline.sent, candidate[1])):
                # A scene change can mimic one useful pulse. Recheck it
                # separately at a comparable measured sending rate.
                self.next_probe = now + 1.5
                self.trial_outcome = self.reason = 'needs-confirmation'
                return None
            proven = min(proven, candidate[2])
            if proven < max(self.minimum * 110 // 100, estimate * 110 // 100):
                self.trial_outcome = 'rate-gain-low'
                return None
            self.candidate = None
            self.minimum = proven
            self.reference = baseline
            self.pressure_windows = 0
            self.proof_until = now + 18
            self.next_probe = now + 2
            self.trial_outcome = 'confirmed'
            self.reason = 'floor-raised'
            return LossRateAdjustment(proven, proven)
        if now < self.next_probe:
            self.samples.clear()
            return None
        self.reason = self.baseline_reason(window)
        if self.reason != 'collecting-baseline':
            self.samples.clear()
            return None
        self.samples.append(window)
        if len(self.samples) < self.samples.maxlen:
            return None
        baseline = sorted(self.samples, key=lambda w: w.sent)[1]
        if any(self.pressure_reason(sample, baseline) for sample in self.samples):
            self.reason = 'unstable-baseline'
            return None
        if self.reference is None and (estimate > INITIAL_PROBE_BITRATE or estimate * 10 > baseline.sent * 9):
            self.reason = 'estimate-sufficient'
            return None
        extra = min(285_000, max(220_000, baseline.sent // 3), cap - max(estimate, baseline.sent))
        if extra < 80_000:
            self.reason = 'cap-headroom'
            return None
        if self.reference is None:
            self.stock_estimate = max(GCC_MIN_BITRATE, min(estimate, baseline.received))
        self.trial = (now, baseline, extra)
        self.reason = 'probe-running'
        return LossRateAdjustment(probe_bps=extra)

    @staticmethod
    def baseline_reason(window):
        if window.loss < 0.08:
            return 'loss-too-low'
        if window.loss > 0.32:
            return 'loss-too-high'
        if window.queue_growth > 10_000_000:
            return 'queue-growth'
        if window.sent < 250_000:
            return 'baseline-rate-low'
        return 'collecting-baseline'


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


def windows_cursor_shape_probe():
    """Return a read-only sampler of the interactive desktop's standard cursor."""
    if os.name != 'nt':
        return None

    class CursorInfo(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('flags', wintypes.DWORD), ('handle', wintypes.HANDLE),
                    ('position', wintypes.POINT)]

    try:
        user = ctypes.WinDLL('user32.dll', winmode=0x800)  # System32
        load, query = user.LoadCursorW, user.GetCursorInfo
        load.argtypes = (wintypes.HINSTANCE, ctypes.c_void_p)
        load.restype = wintypes.HANDLE
        query.argtypes = (ctypes.POINTER(CursorInfo),)
        query.restype = wintypes.BOOL
        bitmap = CursorBitmap(user)
    except (AttributeError, OSError):
        return None
    standard = ((32512, 'arrow'), (32513, 'text'), (32514, 'wait'), (32515, 'crosshair'), (32642, 'nwse-resize'),
                (32643, 'nesw-resize'), (32644, 'ew-resize'), (32645, 'ns-resize'), (32646, 'move'),
                (32648, 'not-allowed'), (32649, 'hand'), (32650, 'progress'))
    handles = {}
    for resource, shape in standard:
        handle = load(None, resource)
        if handle:
            handles[handle] = None if handle in handles else shape
    last_handle, last_shape, checked_at = None, None, 0.0

    def sample():
        nonlocal last_handle, last_shape, checked_at
        info = CursorInfo(size=ctypes.sizeof(CursorInfo))
        if not query(ctypes.byref(info)):
            return None
        if info.flags & 2:  # Touch/pen suppression does not signify an application-drawn cursor.
            return handles.get(info.handle) or 'arrow'
        if not (info.flags & 1) or not info.handle:
            return 'hidden'
        now = time.monotonic()
        if info.handle != last_handle or now - checked_at >= 1:
            visible = bitmap.visible(info.handle)
            if visible is None:
                return None
            last_handle, checked_at = info.handle, now
            last_shape = (handles.get(info.handle) or 'arrow') if visible else 'hidden'
        return last_shape

    return sample


def probe(gst):
    if not all(gst.ElementFactory.find(name) for name in ('webrtcbin', 'nicesrc', 'dtlssrtpenc',
                                                           'sctpenc', 'appsrc', 'rtpopuspay')):
        return []
    return [codec for codec, (parser, pay, _, _) in CODECS.items()
            if gst.ElementFactory.find(parser) and gst.ElementFactory.find(pay)]


def _parse_ip(text):
    try:
        return ipaddress.ip_address(text)
    except ValueError:
        return None


def is_fake_ip(text):
    addr = _parse_ip(text)
    if addr is None:
        return False
    if isinstance(addr, ipaddress.IPv4Address):
        return addr in _FAKE_IPV4_NET
    return addr in _FAKE_IPV6_NET


def is_usable_local_ip(text, *, allow_ula=False):
    addr = _parse_ip(text)
    if addr is None:
        return False
    if addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast:
        return False
    if isinstance(addr, ipaddress.IPv4Address):
        return addr not in _FAKE_IPV4_NET
    return (addr.ipv4_mapped is None and addr.scope_id is None and addr not in _FAKE_IPV6_NET
            and (allow_ula or addr not in _ULA_IPV6_NET))


def should_publish_local_candidate(candidate_text, trusted_local_ips=()):
    if not isinstance(candidate_text, str) or not candidate_text.startswith('candidate:'):
        return True
    parts = candidate_text.split()
    if len(parts) < 8 or parts[6] != 'typ':
        return True
    if parts[7] != 'host':
        return True
    addr = _parse_ip(parts[4])
    return addr is None or is_usable_local_ip(parts[4], allow_ula=str(addr) in trusted_local_ips)


def _select_windows_unicast(addresses):
    preferred = []
    for text, dad_state, suffix_origin, prefix_length in addresses:
        # IpDadStatePreferred: tentative, duplicate and deprecated addresses
        # can be listed even though they should not start an ICE connection.
        if dad_state == 4 and is_usable_local_ip(text, allow_ula=True):
            preferred.append((_parse_ip(text), suffix_origin, prefix_length))
    temporary = [ip for ip, origin, _ in preferred if ip.version == 6 and origin == 5]
    for ip, origin, length in preferred:
        # RFC 8445 excludes same-prefix stable addresses when a temporary
        # IPv6 address is available on this interface. Windows reports the
        # temporary address as /128, so use the stable address's prefix.
        if ip.version == 6 and origin != 5 and 0 < length < 128:
            prefix = ipaddress.IPv6Network((ip, length), strict=False)
            if any(item in prefix for item in temporary):
                continue
        yield ip


def _discover_windows_physical_ips():
    """Return IPv4 uplinks, host addresses, and families with an off-link route."""
    if os.name != 'nt':
        return [], [], frozenset()

    AF_UNSPEC = 0
    GAA_FLAGS = 0x0002 | 0x0004 | 0x0008 | 0x0080  # SKIP_ANYCAST|MULTICAST|DNS|INCLUDE_GATEWAYS
    IF_OPER_STATUS_UP = 1
    EXCLUDED_IF_TYPES = (24, 53, 131)  # LOOPBACK, PROP_VIRTUAL (Wintun/VPN TUN), TUNNEL

    class SOCKADDR_IN(ctypes.Structure):
        _fields_ = [('sin_family', ctypes.c_ushort), ('sin_port', ctypes.c_ushort),
                    ('sin_addr', ctypes.c_ubyte * 4), ('sin_zero', ctypes.c_char * 8)]

    class SOCKADDR_IN6(ctypes.Structure):
        _fields_ = [('sin6_family', ctypes.c_ushort), ('sin6_port', ctypes.c_ushort),
                    ('sin6_flowinfo', ctypes.c_uint32), ('sin6_addr', ctypes.c_ubyte * 16),
                    ('sin6_scope_id', ctypes.c_uint32)]

    class SOCKET_ADDRESS(ctypes.Structure):
        _fields_ = [('lpSockaddr', ctypes.c_void_p), ('iSockaddrLength', ctypes.c_int)]

    class IP_ADAPTER_UNICAST_ADDRESS_LH(ctypes.Structure):
        pass
    IP_ADAPTER_UNICAST_ADDRESS_LH._fields_ = [
        ('Length', wintypes.ULONG), ('Flags', wintypes.DWORD),
        ('Next', ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS_LH)),
        ('Address', SOCKET_ADDRESS), ('PrefixOrigin', ctypes.c_int),
        ('SuffixOrigin', ctypes.c_int), ('DadState', ctypes.c_int),
        ('ValidLifetime', wintypes.ULONG), ('PreferredLifetime', wintypes.ULONG),
        ('LeaseLifetime', wintypes.ULONG), ('OnLinkPrefixLength', ctypes.c_ubyte),
    ]

    class IP_ADAPTER_GATEWAY_ADDRESS_LH(ctypes.Structure):
        pass
    IP_ADAPTER_GATEWAY_ADDRESS_LH._fields_ = [
        ('Length', wintypes.ULONG), ('Reserved', wintypes.DWORD),
        ('Next', ctypes.POINTER(IP_ADAPTER_GATEWAY_ADDRESS_LH)),
        ('Address', SOCKET_ADDRESS),
    ]

    class IP_ADAPTER_ADDRESSES_LH(ctypes.Structure):
        pass
    IP_ADAPTER_ADDRESSES_LH._fields_ = [
        ('Length', wintypes.ULONG), ('IfIndex', wintypes.DWORD),
        ('Next', ctypes.POINTER(IP_ADAPTER_ADDRESSES_LH)),
        ('AdapterName', ctypes.c_char_p),
        ('FirstUnicastAddress', ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS_LH)),
        ('FirstAnycastAddress', ctypes.c_void_p), ('FirstMulticastAddress', ctypes.c_void_p),
        ('FirstDnsServerAddress', ctypes.c_void_p), ('DnsSuffix', ctypes.c_wchar_p),
        ('Description', ctypes.c_wchar_p), ('FriendlyName', ctypes.c_wchar_p),
        ('PhysicalAddress', ctypes.c_ubyte * 8), ('PhysicalAddressLength', wintypes.DWORD),
        ('Flags', wintypes.DWORD), ('Mtu', wintypes.DWORD), ('IfType', wintypes.DWORD),
        ('OperStatus', ctypes.c_int), ('Ipv6IfIndex', wintypes.DWORD),
        ('ZoneIndices', wintypes.DWORD * 16), ('FirstPrefix', ctypes.c_void_p),
        ('TransmitLinkSpeed', ctypes.c_uint64), ('ReceiveLinkSpeed', ctypes.c_uint64),
        ('FirstWinsServerAddress', ctypes.c_void_p),
        ('FirstGatewayAddress', ctypes.POINTER(IP_ADAPTER_GATEWAY_ADDRESS_LH)),
        ('Ipv4Metric', wintypes.ULONG), ('Ipv6Metric', wintypes.ULONG),
    ]

    def parse_sa(sa):
        if not sa.lpSockaddr or sa.iSockaddrLength < 2:
            return None
        fam = ctypes.c_ushort.from_address(sa.lpSockaddr).value
        if fam == socket.AF_INET and sa.iSockaddrLength >= ctypes.sizeof(SOCKADDR_IN):
            return ipaddress.IPv4Address(bytes(SOCKADDR_IN.from_address(sa.lpSockaddr).sin_addr))
        if fam == socket.AF_INET6 and sa.iSockaddrLength >= ctypes.sizeof(SOCKADDR_IN6):
            return ipaddress.IPv6Address(bytes(SOCKADDR_IN6.from_address(sa.lpSockaddr).sin6_addr))
        return None

    try:
        iphlpapi = ctypes.WinDLL('iphlpapi')
        iphlpapi.GetAdaptersAddresses.argtypes = [
            wintypes.ULONG, wintypes.ULONG, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.POINTER(wintypes.ULONG),
        ]
        iphlpapi.GetAdaptersAddresses.restype = wintypes.ULONG
        size = wintypes.ULONG(32768)
        buf = ctypes.create_string_buffer(size.value)
        ret = iphlpapi.GetAdaptersAddresses(AF_UNSPEC, GAA_FLAGS, None, buf, ctypes.byref(size))
        if ret == 111:  # ERROR_BUFFER_OVERFLOW
            buf = ctypes.create_string_buffer(size.value)
            ret = iphlpapi.GetAdaptersAddresses(AF_UNSPEC, GAA_FLAGS, None, buf, ctypes.byref(size))
        if ret != 0:
            return [], [], frozenset()
    except OSError:
        return [], [], frozenset()

    gw_v4 = []
    lan_v4 = []
    gw_v6 = []
    lan_v6 = []
    node = ctypes.cast(buf, ctypes.POINTER(IP_ADAPTER_ADDRESSES_LH))
    while node:
        adapter = node.contents
        node = adapter.Next
        if adapter.OperStatus != IF_OPER_STATUS_UP or adapter.IfType in EXCLUDED_IF_TYPES:
            continue
        has_v4_gw = False
        has_v6_gw = False
        gw = adapter.FirstGatewayAddress
        while gw:
            ip = parse_sa(gw.contents.Address)
            if isinstance(ip, ipaddress.IPv4Address) and not is_fake_ip(str(ip)):
                has_v4_gw = True
            elif isinstance(ip, ipaddress.IPv6Address) and not ip.is_unspecified:
                has_v6_gw = True
            gw = gw.contents.Next
        addresses = []
        uni = adapter.FirstUnicastAddress
        while uni:
            unicast = uni.contents
            ip = parse_sa(unicast.Address)
            if ip is not None:
                addresses.append((str(ip), unicast.DadState, unicast.SuffixOrigin, unicast.OnLinkPrefixLength))
            uni = unicast.Next
        for ip in _select_windows_unicast(addresses):
            if ip.version == 4:
                (gw_v4 if has_v4_gw else lan_v4).append((adapter.Ipv4Metric, str(ip)))
            else:
                # A gateway is only needed for off-link routes. A physical
                # IPv6 LAN still has usable on-link candidates without one.
                (gw_v6 if has_v6_gw else lan_v6).append((adapter.Ipv6Metric, str(ip)))

    gw_v4.sort()
    lan_v4.sort()
    gw_v6.sort()
    lan_v6.sort()
    uplink_v4 = list(dict.fromkeys(ip for _, ip in gw_v4))
    nice_ips = list(dict.fromkeys([
        *(ip for _, ip in gw_v4),
        *(ip for _, ip in gw_v6),
        *(ip for _, ip in lan_v4),
        *(ip for _, ip in lan_v6),
    ]))
    uplink_families = frozenset(version for version, uplinks in ((4, gw_v4), (6, gw_v6)) if uplinks)
    return uplink_v4, nice_ips, uplink_families


def _build_dns_a_query(hostname):
    labels = hostname.rstrip('.').split('.')
    if not labels or any(not 1 <= len(label) <= 63 for label in labels):
        return None, None
    txid = 1 + secrets.randbelow(0xfffe)
    header = struct.pack('>HHHHHH', txid, 0x0100, 1, 0, 0, 0)
    try:
        qname = b''.join(bytes([len(label)]) + label.encode('ascii') for label in labels) + b'\x00'
    except UnicodeEncodeError:
        return None, None
    return txid, header + qname + struct.pack('>HH', 1, 1)


def _parse_dns_a_response(data, txid):
    if len(data) < 12:
        return []
    r_txid, flags, qdcount, ancount, _, _ = struct.unpack_from('>HHHHHH', data, 0)
    if r_txid != txid or (flags & 0x8000) == 0 or (flags & 0x000F) != 0:
        return []
    offset = 12

    def skip_name(pos):
        hops = 0
        while pos < len(data) and hops < 128:
            length = data[pos]
            if length == 0:
                return pos + 1
            if (length & 0xC0) == 0xC0:
                return pos + 2
            pos += 1 + length
            hops += 1
        return len(data)

    for _ in range(qdcount):
        offset = skip_name(offset) + 4
        if offset > len(data):
            return []
    ips = []
    for _ in range(ancount):
        if offset >= len(data):
            break
        offset = skip_name(offset)
        if offset + 10 > len(data):
            break
        rtype, rclass, _ttl, rdlen = struct.unpack_from('>HHIH', data, offset)
        offset += 10
        if rtype == 1 and rclass == 1 and rdlen == 4 and offset + 4 <= len(data):
            ips.append(socket.inet_ntoa(data[offset:offset + 4]))
        offset += rdlen
    return ips


def _query_udp_dns_a_race(hostname, dns_servers=_PUBLIC_DNS_SERVERS, bind_ip=None, timeout=0.5):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        if bind_ip:
            sock.bind((bind_ip, 0))
        pending = {}
        for server in dns_servers:
            txid, packet = _build_dns_a_query(hostname)
            if packet is None:
                return []
            pending[txid] = server
            try:
                sock.sendto(packet, (server, 53))
            except OSError:
                pending.pop(txid, None)
        if not pending:
            return []
        deadline = time.monotonic() + timeout
        while pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            sock.settimeout(remaining)
            try:
                response, _ = sock.recvfrom(2048)
            except OSError:
                break
            if len(response) < 2:
                continue
            r_txid, = struct.unpack_from('>H', response, 0)
            if r_txid not in pending:
                continue
            pending.pop(r_txid, None)
            ips = _parse_dns_a_response(response, r_txid)
            usable = [ip for ip in ips
                      if isinstance(_parse_ip(ip), ipaddress.IPv4Address) and is_usable_local_ip(ip)]
            if usable:
                return usable
        return []
    except OSError:
        return []
    finally:
        sock.close()


def _query_doh_a(hostname, timeout=1.2, *, deadline=None):
    encoded = quote(hostname, safe='.-')
    for template in _DOH_ENDPOINTS:
        if deadline is not None:
            timeout = min(timeout, deadline - time.monotonic())
            if timeout <= 0:
                break
        try:
            req = Request(template.format(host=encoded), headers={'Accept': 'application/dns-json'})
            with urlopen(req, timeout=timeout) as resp:
                payload = json.loads(resp.read(16384).decode('utf-8'))
            answers = payload.get('Answer', []) if isinstance(payload, dict) else []
            ips = [item.get('data', '') for item in answers
                   if isinstance(item, dict) and item.get('type') == 1 and isinstance(item.get('data'), str)]
            usable = [ip for ip in ips if _parse_ip(ip) is not None and is_usable_local_ip(ip)]
            if usable:
                return usable[0]
        except Exception:
            continue
    return None


class IceHostResolution(NamedTuple):
    addresses: tuple[str, ...]
    families: frozenset[int]


def resolve_ice_hostname(hostname, uplink_ipv4s=(), getaddrinfo_fn=socket.getaddrinfo,
                         udp_query_fn=_query_udp_dns_a_race, doh_query_fn=_query_doh_a,
                         local_families=(), resolved_hosts=None, deadline=None):
    """Keep healthy DNS names for libnice's native dual-stack lookup."""
    addresses = {}
    synthetic_families = set()
    dns_failed = False
    try:
        for _, _, _, _, sockaddr in getaddrinfo_fn(hostname, None):
            ip = sockaddr[0]
            if is_fake_ip(ip):
                synthetic_families.add(_parse_ip(ip).version)
            elif is_usable_local_ip(ip):
                address = _parse_ip(ip)
                addresses.setdefault(address.version, str(address))
    except OSError:
        dns_failed = True
    if not synthetic_families and not dns_failed:
        if resolved_hosts is not None:
            resolved_hosts[hostname] = addresses
        return IceHostResolution((), frozenset(addresses))

    # The existing IPv4 fallback is only useful when the client can use IPv4.
    # Healthy AAAA data survives even when the A lookup returned a fake address.
    if 4 not in addresses and (not local_families or 4 in local_families) and (dns_failed or 4 in synthetic_families):
        for bind_ip in (uplink_ipv4s or (None,)):
            if deadline is not None and time.monotonic() >= deadline:
                break
            for ip in udp_query_fn(hostname, _PUBLIC_DNS_SERVERS, bind_ip=bind_ip):
                if isinstance(_parse_ip(ip), ipaddress.IPv4Address) and is_usable_local_ip(ip):
                    addresses[4] = ip
                    break
            if 4 in addresses:
                break
        if 4 not in addresses and (deadline is None or time.monotonic() < deadline):
            ip = doh_query_fn(hostname) if deadline is None else doh_query_fn(hostname, deadline=deadline)
            if isinstance(_parse_ip(ip), ipaddress.IPv4Address) and is_usable_local_ip(ip):
                addresses[4] = ip
    return IceHostResolution(tuple(addresses.values()), frozenset(addresses))


def _find_loaded_dll(prefix):
    for directory in os.environ.get('PATH', '').split(os.pathsep):
        if not directory or not os.path.isdir(directory):
            continue
        try:
            for name in os.listdir(directory):
                low = name.lower()
                if low.startswith(prefix) and low.endswith('.dll'):
                    return os.path.join(directory, name)
        except OSError:
            continue
    return None


def configure_nice_local_addresses(peer, local_ips, *, adapter_endpoint=None, extra_stun=None):
    """Bind GstWebRTCNice's NiceAgent to physical local IPs without sinking webrtcbin's floating ice-agent ref."""
    if os.name != 'nt' or (not local_ips and adapter_endpoint is None):
        return 0
    gobject_path = _find_loaded_dll('gobject-2.0')
    nice_path = _find_loaded_dll('nice-')
    if not gobject_path or not nice_path:
        return 0
    try:
        gobj = ctypes.CDLL(gobject_path)
        nice = ctypes.CDLL(nice_path)
        gobj.g_type_name_from_instance.argtypes = [ctypes.c_void_p]
        gobj.g_type_name_from_instance.restype = ctypes.c_char_p
        gobj.g_object_get.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p]
        gobj.g_object_unref.argtypes = [ctypes.c_void_p]
        gobj.g_object_set_data.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p]
        gobj.g_object_set_data.restype = None
        nice.nice_address_new.restype = ctypes.c_void_p
        nice.nice_address_free.argtypes = [ctypes.c_void_p]
        nice.nice_address_free.restype = None
        nice.nice_address_set_port.argtypes = [ctypes.c_void_p, ctypes.c_uint]
        nice.nice_address_set_port.restype = None
        nice.nice_address_set_from_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        nice.nice_address_set_from_string.restype = ctypes.c_int
        nice.nice_agent_add_local_address.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        nice.nice_agent_add_local_address.restype = ctypes.c_int
    except (OSError, AttributeError):
        return 0

    wb_ptr = hash(peer)
    if not wb_ptr or gobj.g_type_name_from_instance(wb_ptr) != b'GstWebRTCBin':
        return 0
    ice_ptr = ctypes.c_void_p(0)
    gobj.g_object_get(wb_ptr, b'ice-agent', ctypes.byref(ice_ptr), None)
    if not ice_ptr.value:
        return 0
    added = 0
    try:
        if gobj.g_type_name_from_instance(ice_ptr.value) != b'GstWebRTCNice':
            return 0
        agent_ptr = ctypes.c_void_p(0)
        gobj.g_object_get(ice_ptr.value, b'agent', ctypes.byref(agent_ptr), None)
        if not agent_ptr.value:
            return 0
        try:
            if gobj.g_type_name_from_instance(agent_ptr.value) != b'NiceAgent':
                return 0
            if adapter_endpoint is not None:
                glib_path = _find_loaded_dll('glib-2.0')
                if not glib_path:
                    return 0
                glib = ctypes.CDLL(glib_path)
                glib.g_quark_from_string.argtypes = [ctypes.c_char_p]
                glib.g_quark_from_string.restype = ctypes.c_uint32
                # Intern one immutable tuple for this sender process. The
                # NiceAgent's check thread can read it without pointer races.
                marker = glib.g_quark_from_string(adapter_endpoint.encode('ascii'))
                gobj.g_object_set_data(agent_ptr.value, b'babagan-checked-adapter-endpoint', marker)
                return 0
            if extra_stun:
                # Transfer ownership to this NiceAgent before it starts gathering.
                # A stock libnice simply ignores the extra GObject data.
                host, port = extra_stun
                gobj.g_object_set_data_full.argtypes = [ctypes.c_void_p, ctypes.c_char_p,
                                                        ctypes.c_void_p, ctypes.c_void_p]
                gobj.g_object_set_data_full.restype = None
                addr = nice.nice_address_new()
                if addr:
                    if nice.nice_address_set_from_string(addr, host.encode('ascii')):
                        nice.nice_address_set_port(addr, port)
                        gobj.g_object_set_data_full(agent_ptr.value, b'babagan-extra-stun', addr,
                                                    nice.nice_address_free)
                    else:
                        nice.nice_address_free(addr)
            for ip in local_ips:
                addr = nice.nice_address_new()
                if not addr:
                    continue
                try:
                    if nice.nice_address_set_from_string(addr, ip.encode('ascii')):
                        if nice.nice_agent_add_local_address(agent_ptr.value, addr):
                            added += 1
                finally:
                    nice.nice_address_free(addr)
        finally:
            gobj.g_object_unref(agent_ptr.value)
    finally:
        gobj.g_object_unref(ice_ptr.value)
    return added


def punch_adapter_endpoint(text, local_ips):
    fields = text.split()
    if (len(fields) < 8 or fields[0] != 'candidate:baba1' or fields[1] != '1'
            or fields[2].lower() != 'udp' or fields[6:8] != ['typ', 'host']
            or not fields[5].isascii() or not fields[5].isdigit() or len(fields[5]) > 5):
        return None
    port = int(fields[5])
    address = _parse_ip(fields[4])
    if not address or not 1024 <= port <= 65535 or address.is_multicast or address.is_unspecified:
        return None
    if not any(_parse_ip(ip) == address for ip in local_ips):
        # Windows may select a different temporary IPv6 address on the same
        # NIC for libnice. A local bind verifies ownership of the adapter IP.
        try:
            with socket.socket(socket.AF_INET6 if address.version == 6 else socket.AF_INET, socket.SOCK_DGRAM) as check:
                check.bind((str(address), 0))
        except OSError:
            return None
    return f'{address}:{port}'
    return None


def _rewrite_ice_address(parsed, replacement_ip):
    host = f'[{replacement_ip}]' if ':' in replacement_ip else replacement_ip
    netloc = f'{host}:{parsed.port}' if parsed.port is not None else host
    return f'{netloc}?{parsed.query}' if parsed.query else netloc


def ice_uris(servers, resolve_host=None):
    cache = {}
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
            if not parsed.hostname or parsed.username is not None or parsed.path or parsed.fragment:
                raise ValueError('Invalid ICE server address')
            ip = _parse_ip(parsed.hostname)
            # Never replace the hostname on turns: so TLS SNI and certificate verification stay valid.
            if ip is not None:
                alternatives = [(address, frozenset({ip.version}))]
            elif resolve_host is not None and scheme in ('stun', 'turn'):
                if parsed.hostname not in cache:
                    cache[parsed.hostname] = resolve_host(parsed.hostname)
                resolved = cache[parsed.hostname]
                alternatives = [(_rewrite_ice_address(parsed, ip), frozenset({_parse_ip(ip).version}))
                                for ip in resolved.addresses] if resolved.addresses else [(address, resolved.families)]
            else:
                alternatives = [(address, frozenset())]
            if scheme == 'stun':
                auth = ''
            else:
                username = quote(server.get('username', ''), safe='')
                password = quote(server.get('credential', ''), safe='')
                auth = f'{username}:{password}@'
            for endpoint, families in alternatives:
                yield scheme, f'{scheme}://{auth}{endpoint}', families


def preferred_stun_uri(uris, local_families, uplink_families=(), *, prefer_ipv6=False):
    """webrtcbin exposes one STUN server and libnice uses all DNS answers."""
    best_uri = None
    best_score = (0, 0, False)
    unknown_uri = None
    for scheme, uri, families in uris:
        if scheme != 'stun':
            continue
        if not local_families:
            return uri
        if not families and unknown_uri is None:
            unknown_uri = uri
        compatible = families & local_families
        score = (len(families & uplink_families) if uplink_families else 0, len(compatible),
                 (6 if prefer_ipv6 else 4) in compatible)
        if score > best_score:
            best_uri = uri
            best_score = score
    return best_uri or unknown_uri


def complementary_stun(uris, primary, uplinks, resolved_hosts):
    """Supply at most one numeric endpoint for the family missing from webrtcbin."""
    if not primary or not {4, 6}.issubset(uplinks):
        return None
    covered = next((families for scheme, uri, families in uris if scheme == 'stun' and uri == primary), ())
    if len(covered) != 1:
        return None
    missing = 6 if 4 in covered else 4
    for scheme, uri, families in uris:
        if scheme != 'stun' or missing not in families:
            continue
        parsed = urlsplit(uri)
        host = parsed.hostname
        ip = resolved_hosts.get(host, {}).get(missing, host)
        if is_usable_local_ip(ip) and _parse_ip(ip).version == missing and parsed.port != 0:
            return ip, parsed.port or 3478
    return None


def _resolve_ice_hosts(servers, uplink_ipv4s, local_families):
    # Family selection is an optimization. A slow OS lookup must not consume
    # the sender's entire offer deadline or stall the receiver's ready event.
    # Unfinished lookups retain their URI for libnice's own DNS resolution.
    unknown = IceHostResolution((), frozenset())
    results = dict.fromkeys((urlsplit(uri).hostname for scheme, uri, families in ice_uris(servers)
                             if scheme != 'turns' and not families), unknown)
    resolved_hosts = {}
    pending = deque(results)
    completed = queue.Queue()
    deadline = time.monotonic() + _ICE_DNS_BUDGET_SECONDS

    def worker():
        while time.monotonic() < deadline:
            try:
                host = pending.popleft()
            except IndexError:
                return
            # Never let a late resolver mutate addresses already used by ICE.
            addresses = {}
            try:
                result = resolve_ice_hostname(host, uplink_ipv4s=uplink_ipv4s, local_families=local_families,
                                              resolved_hosts=addresses, deadline=deadline)
            except (OSError, ValueError):
                result = unknown
            completed.put((host, result, addresses))

    # getaddrinfo has no cancellable timeout. Daemon workers keep a stalled
    # OS resolver from holding the sidecar open when the session closes.
    for _ in range(min(_ICE_DNS_WORKERS, len(results))):
        threading.Thread(target=worker, daemon=True).start()
    for _ in results:
        try:
            host, result, addresses = completed.get(timeout=max(0, deadline - time.monotonic()))
        except queue.Empty:
            break
        results[host] = result
        resolved_hosts.update(addresses)
    return results, resolved_hosts


def configure_ice_servers(peer, servers, allowed_ips=None):
    """Use the same physical candidates and DNS policy for both native roles."""
    uplink_ipv4s, nice_local_ips, uplink_families = _discover_windows_physical_ips()
    if allowed_ips is not None:
        # The signed desktop shell independently checks hardware flags and
        # authenticated PPPoE membership. Never trust an address from the page.
        allowed = frozenset(allowed_ips)
        nice_local_ips = [ip for ip in nice_local_ips if ip in allowed]
        uplink_ipv4s = [ip for ip in uplink_ipv4s if ip in allowed]
        if not nice_local_ips:
            raise RuntimeError('No physical media address')
    local_addresses = [_parse_ip(ip) for ip in nice_local_ips]
    local_families = {ip.version for ip in local_addresses}
    uplink_families = set(uplink_families) & local_families
    results, resolved_hosts = _resolve_ice_hosts(servers, uplink_ipv4s, uplink_families or local_families)
    uris = list(ice_uris(servers, resolve_host=results.__getitem__))
    # An IPv6 host behind NAT66 cannot advertise a public address without
    # IPv6 STUN. With a global host, keep gathering IPv4 on equal coverage.
    ula_only = 6 in uplink_families and all(ip in _ULA_IPV6_NET for ip in local_addresses if ip.version == 6)
    stun_uri = preferred_stun_uri(uris, local_families, uplink_families, prefer_ipv6=ula_only)
    extra = complementary_stun(uris, stun_uri, uplink_families, resolved_hosts)
    if nice_local_ips and not configure_nice_local_addresses(peer, nice_local_ips, extra_stun=extra):
        raise RuntimeError('Unable to bind physical media addresses')
    if stun_uri:
        peer.set_property('stun-server', stun_uri)
    for scheme, uri, _ in uris:
        if scheme != 'stun' and not peer.emit('add-turn-server', uri):
            raise ValueError('Unable to configure TURN server')
    return frozenset(nice_local_ips)


class Events:
    """Serialize output independently of GStreamer's worker callbacks."""

    def __init__(self):
        self.pending = queue.Queue(MAX_EVENTS)
        self.writer = threading.Thread(target=self.write, daemon=True)
        self.writer.start()

    def emit(self, kind, **fields):
        encoded = json.dumps({'type': kind, **fields}, separators=(',', ':'), ensure_ascii=False).encode('utf-8') + b'\n'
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


class RtxRateProbe:
    """Pace a bounded number of valid negotiated RTX packets on the current path."""

    _MAX_BYTES = 64 * 1024
    _ENVELOPE_BYTES = 96
    _TICK_MS = 17

    def __init__(self, glib, gst, peer, payloader, eligible, has_headroom=None):
        self.glib = glib
        self.gst = gst
        self.peer = peer
        self.eligible = eligible
        self.has_headroom = has_headroom
        self._packets = deque(maxlen=128)
        self._lock = threading.Lock()
        self._source = None
        self._pulse = None
        self._metrics = None
        self._rtx_meter = None
        payloader.get_static_pad('src').add_probe(gst.PadProbeType.BUFFER | gst.PadProbeType.BUFFER_LIST, self._remember)

    def diagnostics(self):
        if self._metrics is None:
            return None
        metrics = self._metrics.copy()
        if self._rtx_meter is not None:
            element, initial = self._rtx_meter
            count = element.get_property('num-rtx-packets')
            if type(count) is int and count >= initial:
                # This native counter includes RTX sent in response to NACKs.
                metrics['rtxPackets'] = count - initial
        return metrics

    def _finish_metrics(self):
        if self._rtx_meter is not None:
            self._metrics = self.diagnostics()
            self._rtx_meter = None

    def _remember(self, _pad, info):
        if info.type & self.gst.PadProbeType.BUFFER_LIST:
            buffers = info.get_buffer_list()
            if buffers is not None:
                for index in range(buffers.length()):
                    self._remember_packet(buffers.get(index))
        else:
            self._remember_packet(info.get_buffer())
        return self.gst.PadProbeReturn.OK

    def _remember_packet(self, buffer):
        if buffer is None:
            return
        size = buffer.get_size()
        if not 12 < size <= RTP_VIDEO_MTU + 32:
            return
        header = buffer.extract_dup(0, 12)
        if len(header) != 12 or header[0] >> 6 != 2 or header[1] & 127 != VIDEO_PAYLOAD:
            return
        _, _, sequence, _, ssrc = struct.unpack('>BBHII', header)
        with self._lock:
            self._packets.append((time.monotonic_ns(), size, ssrc, sequence))

    def _rtx_pad(self):
        elements = self.peer.iterate_recurse()
        for _ in range(128):
            status, element = elements.next()
            if status == self.gst.IteratorResult.RESYNC:
                elements.resync()
                continue
            if status != self.gst.IteratorResult.OK:
                return None
            factory = element.get_factory()
            if factory is not None and factory.get_name() == 'rtprtxsend':
                payloads = element.get_property('payload-type-map')
                if payloads is not None and type(payloads.get_value(str(VIDEO_PAYLOAD))) is int:
                    return element.get_static_pad('src')

    def start(self, extra_bps, epoch, duration_ms=1800):
        if self._pulse is not None:
            return False
        metrics = {'requestedBps': extra_bps if type(extra_bps) is int and extra_bps > 0 else 0,
                   'requests': 0, 'chargedBytes': 0}
        self._metrics = metrics
        if (type(extra_bps) is not int or extra_bps <= 0
                or type(duration_ms) is not int or not self._TICK_MS < duration_ms <= 1800 or not self.eligible(epoch)
                or (self.has_headroom is not None and not self.has_headroom(extra_bps))):
            metrics['startFailure'] = 'start-blocked'
            return False
        packet_limit = min(self._MAX_BYTES, extra_bps * duration_ms // 8000)
        if packet_limit <= self._ENVELOPE_BYTES + 12:
            metrics['startFailure'] = 'start-blocked'
            return False
        pad = self._rtx_pad()
        if pad is None:
            metrics['startFailure'] = 'no-rtx'
            return False
        rtx = pad.get_parent_element()
        initial = rtx.get_property('num-rtx-packets') if rtx is not None else None
        if type(initial) is int and initial >= 0:
            self._rtx_meter = (rtx, initial)
        started = time.monotonic_ns()
        duration = duration_ms * 1_000_000
        pulse = self._pulse = object()
        used = set()
        charged = 0

        def tick():
            nonlocal charged
            if self._pulse is not pulse:
                return False
            now = time.monotonic_ns()
            elapsed = now - started
            if (elapsed >= duration or charged >= packet_limit or not self.eligible(epoch)
                    or (self.has_headroom is not None and not self.has_headroom(extra_bps))):
                self._source = None
                self._pulse = None
                self._finish_metrics()
                return False
            allowance = min(packet_limit, extra_bps * elapsed // 8_000_000_000) - charged
            with self._lock:
                packets = tuple(self._packets)
            packet = max((entry for entry in packets if 40_000_000 <= now - entry[0] <= 480_000_000
                          and entry[2:] not in used and entry[1] + self._ENVELOPE_BYTES <= packet_limit - charged),
                         key=lambda entry: entry[1], default=None)
            if packet is None or packet[1] + self._ENVELOPE_BYTES > allowance:
                return True
            _, size, ssrc, seq = packet
            # A successfully consumed event is not proof of wire delivery. The
            # caller measures actual TWCC on the two pulse windows separately.
            charged += size + self._ENVELOPE_BYTES
            used.add((ssrc, seq))
            request = self.gst.Structure.new_from_string(f'GstRTPRetransmissionRequest,seqnum=(uint){seq},ssrc=(uint){ssrc}')
            metrics['requests'] += 1
            metrics['chargedBytes'] = charged
            pad.send_event(self.gst.Event.new_custom(self.gst.EventType.CUSTOM_UPSTREAM, request))
            return True

        self._source = self.glib.timeout_add(self._TICK_MS, tick)
        return True

    def cancel(self):
        self._pulse = None
        if self._source is not None:
            self.glib.source_remove(self._source)
            self._source = None
        self._finish_metrics()
        with self._lock:
            self._packets.clear()


class SfuVideoRate:
    """Absorb short GCC dips at the encoder without overriding RTP pacing."""
    HOLD_MS = 280
    RECOVER_MS = 150

    def __init__(self):
        self.deadline = 0
        self.blocked_until = 0

    def choose(self, now, current, budget):
        # All units here are encoder bps, after RTP, audio and FEC reservations.
        # Bound excess to 25% for at most 280 ms (70 ms of paced data).
        # A second dip during the drain period cannot start a fresh hold.
        if self.deadline and now >= self.deadline:
            self.deadline = 0
            self.blocked_until = now + .8
        if budget >= current:
            if self.deadline:
                self.deadline = 0
                self.blocked_until = now + .8
            return current, 0
        if budget * 2 < current or now < self.blocked_until:
            self.deadline = 0
            self.blocked_until = now + .8
            return budget, 0
        if not self.deadline:
            self.deadline = now + self.HOLD_MS / 1000
        remaining = max(1, int((self.deadline - now) * 1000 + .999))
        return min(current, budget * 5 // 4), remaining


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
        self.codec = None
        self.audio_source = None
        self.audio_red_available = self.audio_red_offered = self.audio_red_negotiated = False
        self.audio_red_encoder = None
        self.audio_red_active = False
        self.audio_control_grant = None
        self.congestion = None
        self.interactive_rtp = False
        self.fixed_rtp_rate = False
        self.fec_available = False
        self.fec_offered = False
        self.fec_negotiated = False
        self.fec_encoder = None
        self.gpu_delivery_windows = None
        self.gpu_delivery_previous = None
        self.clean_video_budget = False
        self.rtp_loss = None
        self.rtp_loss_payloads = {}
        self.channel = None
        self.motion_channel = None
        self.motion_negotiated = False
        self.control_state = 'closed'
        self.allow_relay_control = False
        self.cursor_offered = False
        self.cursor_negotiated = False
        self.cursor_epoch = 0
        self.cursor_hidden = False
        self.cursor_local_published = False
        self.cursor_transition = None
        self.cursor_timer_pending = False
        self.cursor_shape_probe = None
        self.cursor_shape = None
        self.cursor_shape_timer_pending = False
        self.cursor_fallback_pending = False
        self.cursor_recheck_epoch = None
        self.cursor_recheck_since = None
        self.cursor_recheck_pending = False
        self.answer_received = False
        self.answer_pending = False
        self.offer_started = False
        self.offer_sent = False
        self.early_ice = []
        self.early_local_ice = []
        self.trusted_local_ips = frozenset()
        self.last_state = None
        self.direct = False
        self.ice_types = (None, None)
        self.last_resolved_path = None
        self.ice_transport = None
        self.ice_pair_handler = None
        self.video_rtp_sender = None
        self.video_payloader = None
        self.last_video_seqnum = None
        self.selected_ice_path = None
        self.packetization_path = None
        self.last_packetization_path = None
        self.packetization_epoch = 0
        self.packetization_feedback = None
        self.packetization_compact = False
        self.packetization_evidence = PacketSizeLossEvidence()
        self.packetization_last_window = None
        self.loss_windows = DeliveryWindows()
        self.loss_probe = LossRateProbe()
        self.rtx_rate_probe = None
        self.loss_recovery_counts = dict.fromkeys(
            ('pathChanges', 'feedbackBatches', 'validWindows', 'trialsStarted', 'rateIncreases', 'vbvResets'), 0)
        self.loss_latest_window = None
        self.loss_last_trial = None
        self.video_low_since = None
        self.video_recovery_reset = False
        self.last_video_rate_reset = -float('inf')
        self.hevc_track = None
        self.hevc_data_channel = None
        self.last_hevc_video_us = None
        self.clock_offset = None
        self.audio_clock_correction = 0
        self.last_pts = {}
        self.waiting_for_key = True
        self.last_key_request = 0
        self.last_estimate = None
        self.requested_bitrate = MAX_BITRATE
        self.audio_enabled = False
        self.video_bitrate = 0
        self.video_increase_timer = None
        self.sfu_rate = None
        self.sfu_pacing = False
        self.sfu_recheck = None
        self.initial_wire_bitrate = INITIAL_PROBE_BITRATE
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
        except (ValueError, TypeError, KeyError, queue.Full, self.glib.Error):
            return self.fail('Invalid or unsupported GStreamer sender input')
        return False

    def stop(self):
        self.cancel_sfu_recheck()
        if self.rtx_rate_probe is not None:
            self.rtx_rate_probe.cancel()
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
            punch_adapter = command.get('punchAdapter') is True
            if not self.answer_received:
                if len(self.early_ice) >= MAX_EVENTS:
                    raise ValueError('Remote ICE queue overflow')
                self.early_ice.append((candidate, punch_adapter))
            else:
                self.add_ice(candidate, punch_adapter)
        elif kind == 'bitrate':
            self.requested_bitrate = self.valid_bitrate(command['maxBitrate'])
            if self.sfu_rate:
                self.cancel_sfu_recheck()
                self.sfu_rate = SfuVideoRate()
            if self.congestion is not None:
                if self.fixed_rtp_rate:
                    self.reset_gpu_delivery()
                    self.set_fixed_pacing_rate(self.congestion, self.requested_bitrate)
                else:
                    self.reset_loss_probe('cap-change')
                    self.congestion.set_property('max-bitrate', self.requested_bitrate)
            self.publish_estimate(immediate=True)
        elif kind == 'control':
            message = command['message']
            if isinstance(message, str) and len(message) <= MAX_REMOTE_CONTROL_MESSAGE_LENGTH and self.can_send_control():
                self.channel.send_string_full(message)
                self.observe_audio_control(message)
        elif kind == 'cursor-mode':
            epoch, show_cursor = command.get('epoch'), command.get('showCursor')
            if type(epoch) is not int or not 0 < epoch <= 0xffffffff or type(show_cursor) is not bool:
                raise ValueError('Invalid cursor mode')
            if self.cursor_negotiated and self.gpu_video is not None and self.can_send_control():
                if not show_cursor and not self.gpu_video.cursor_separation_available:
                    self.cursor_unavailable(epoch)
                    return
                self.cursor_epoch += 1
                if self.gpu_video.request_cursor_mode(show_cursor, self.cursor_epoch):
                    self.cursor_recheck_epoch = None
                    self.cursor_hidden = not show_cursor
                    if show_cursor:
                        self.cursor_local_published = False
                        self.cursor_shape = None
                    self.cursor_transition = (self.cursor_epoch, epoch, show_cursor, time.monotonic() + 2)
                    if not self.cursor_timer_pending:
                        self.cursor_timer_pending = True
                        self.glib.timeout_add(10, self.publish_cursor_mode)
                else:
                    self.cursor_unavailable(epoch)
        else:
            raise ValueError('Unsupported or repeated sender command')

    def publish_cursor_mode(self):
        transition = self.cursor_transition
        if transition is not None:
            native_epoch, epoch, show_cursor, deadline = transition
            if (self.can_send_control() and (show_cursor or self.gpu_video.cursor_separation_available)
                    and time.monotonic() < deadline):
                applied = self.gpu_video.take_cursor_mode_applied()
                if applied is None:
                    return True
                if applied['epoch'] == native_epoch:
                    self.cursor_transition = None
                    if applied['showCursor']:
                        self.events.emit('cursor-mode-applied', epoch=epoch, showCursor=True, rtpTimestamp=applied['rtpTimestamp'])
                        if self.cursor_fallback_pending:
                            self.cursor_fallback_pending = False
                            self.cursor_recheck_epoch = epoch
                            self.cursor_recheck_since = None
                            if not self.cursor_recheck_pending:
                                self.cursor_recheck_pending = True
                                self.glib.timeout_add(33, self.publish_cursor_available)
                    else:
                        shape = self.sample_cursor_shape() or 'arrow'
                        self.cursor_shape = (epoch, shape)
                        self.events.emit('cursor-mode-applied', epoch=epoch, showCursor=False,
                                         rtpTimestamp=applied['rtpTimestamp'], shape=shape)
                        self.cursor_local_published = True
                        if not self.cursor_shape_timer_pending:
                            self.cursor_shape_timer_pending = True
                            self.glib.timeout_add(33, self.publish_cursor_shape)
                else:
                    return True
            else:
                self.restore_or_fail_cursor()
                if not self.failed:
                    self.cursor_unavailable(epoch)
        self.cursor_timer_pending = False
        return False

    def cursor_unavailable(self, epoch):
        self.cursor_fallback_pending = True
        self.events.emit('cursor-unavailable', epoch=epoch)
        if not self.cursor_local_published:
            self.restore_video_cursor()
            return
        # Once local mode has been sent, the viewer must clear its local
        # cursor before this peer can resume sending embedded cursor frames.
        native_epoch = self.cursor_epoch

        def finish():
            if self.cursor_local_published and self.cursor_epoch == native_epoch:
                self.restore_or_fail_cursor()
            return False

        self.glib.timeout_add(5000, finish)

    def publish_cursor_available(self):
        epoch = self.cursor_recheck_epoch
        if epoch is not None and self.can_send_control():
            if not self.gpu_video.prepare_cursor_separation():
                self.cursor_recheck_since = None
                return True
            now = time.monotonic()
            if self.cursor_recheck_since is None:
                self.cursor_recheck_since = now
            if now - self.cursor_recheck_since < 0.2:
                return True
            self.events.emit('cursor-available', epoch=epoch)
        self.cursor_recheck_epoch = None
        self.cursor_recheck_pending = False
        return False

    def restore_or_fail_cursor(self):
        if self.cursor_local_published:
            self.fail('Native cursor session could not continue safely')
        else:
            self.restore_video_cursor()

    def restore_video_cursor(self):
        self.cursor_transition = None
        self.cursor_shape = None
        if self.cursor_hidden:
            self.cursor_hidden = False
            self.cursor_epoch += 1
            self.gpu_video.request_cursor_mode(True, self.cursor_epoch)

    def sample_cursor_shape(self):
        return self.cursor_shape_probe() if self.cursor_shape_probe is not None else None

    def publish_cursor_shape(self):
        if self.cursor_shape is not None:
            if not self.can_send_control():
                self.restore_or_fail_cursor()
                self.cursor_shape_timer_pending = False
                return False
            epoch, previous = self.cursor_shape
            if self.gpu_video.cursor_separation_available:
                shape = self.sample_cursor_shape()
                if shape is not None and shape != previous:
                    self.cursor_shape = (epoch, shape)
                    self.events.emit('cursor-shape', epoch=epoch, shape=shape)
                return True
            # The secure desktop branch needs the existing layout-confirmed reset.
            self.cursor_shape = None
            self.cursor_unavailable(epoch)
        self.cursor_shape_timer_pending = False
        return False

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
        hevc_data_channel = options.get('hevcDataChannel') is True
        if hevc_data_channel and codec != 'h265':
            raise ValueError('The WebCodecs data channel requires HEVC')
        parser_name, pay_name, encoding, media_caps = CODECS[codec]
        self.codec = codec
        self.fps = fps
        self.requested_bitrate = self.valid_bitrate(options['maxBitrate'])
        self.audio_enabled = options.get('audio') is True
        gpu = options.get('gpu')
        remote_control = options.get('remoteControl') is True
        if options.get('cloudflareSfu') is True and gpu is not None and not remote_control and not hevc_data_channel:
            self.sfu_rate = SfuVideoRate()
        self.fixed_rtp_rate = gpu is not None and remote_control and not hevc_data_channel
        self.pipeline = gst.Pipeline.new('babagan-native-rtp')
        self.peer = self.make('webrtcbin')
        self.peer.set_property('bundle-policy', self.webrtc.WebRTCBundlePolicy.MAX_BUNDLE)
        policy = options.get('iceTransportPolicy', 'all')
        self.allow_relay_control = options.get('allowRelayControl') is True
        if policy not in ('all', 'relay'):
            raise ValueError('Unsupported ICE transport policy')
        start_bitrate = HEVC_START_BITRATE if hevc_data_channel else INITIAL_PROBE_BITRATE
        self.initial_wire_bitrate = self.requested_bitrate if self.fixed_rtp_rate else min(
            self.requested_bitrate, RELAY_START_BITRATE if policy == 'relay' else start_bitrate)
        if policy == 'relay':
            self.peer.set_property('ice-transport-policy', self.webrtc.WebRTCICETransportPolicy.RELAY)
        try:
            self.trusted_local_ips = configure_ice_servers(self.peer, options.get('iceServers', []))
        except (RuntimeError, OSError, ValueError):
            # Fail closed on physical binding errors, before GPU startup.
            return self.fail('Native RTP ICE setup failed.')
        self.peer.connect('on-ice-candidate', self.local_ice)
        self.peer.connect('on-negotiation-needed', lambda *_: self.glib.idle_add(self.create_offer))
        # Only the GPU RTP path can adjust its own video budget in place.
        self.audio_red_available = (self.audio_enabled and gpu is not None and not hevc_data_channel
                                    and not options.get('cloudflareSfu') and gst.ElementFactory.find('rtpredenc') is not None)
        if self.audio_red_available:
            self.peer.connect('deep-element-added', self.on_red_encoder)
        for name in ('connection-state', 'ice-connection-state', 'ice-gathering-state'):
            self.peer.connect('notify::' + name, lambda *_: self.glib.idle_add(self.transport_changed))
        add_twcc = not hevc_data_channel and gst.ElementFactory.find('rtpgccbwe') is not None
        # A stock pacer flushes everything above 30 ms in a single burst.
        # Only plan larger SFU refresh frames with the matching pacing plugin.
        if self.sfu_rate is not None and codec in ('h264', 'h265') and add_twcc:
            probe = gst.ElementFactory.make('rtpgccbwe')
            self.sfu_pacing = probe is not None and probe.find_property('sfu-pacing') is not None
        # Native screen repair is a media capability. It must also work for
        # view-only meetings, independently of the input channel and its grant.
        self.interactive_rtp = add_twcc and (gpu is not None or
                                            (remote_control and (policy == 'all' or self.allow_relay_control)))
        if add_twcc:
            self.peer.connect('request-aux-sender', self.make_congestion)
            if remote_control:
                self.peer.connect('request-post-rtp-aux-sender', self.make_rtp_loss_probe)

        # Native GPU encoding can give back parity bandwidth in place. Leave
        # external encoders on their existing RTP path and replacement policy.
        self.fec_available = (gpu is not None and self.interactive_rtp
                              and gst.ElementFactory.find(rs_fec.ELEMENT) is not None)
        if gpu is not None:
            handle = gpu['monitorHandle']
            if not isinstance(handle, str) or not handle.isascii() or not handle.isdecimal() or not 0 < int(handle) < 2**64:
                raise ValueError('Invalid authorized DXGI output')
            self.video_bitrate = self.video_budget(self.initial_wire_bitrate if add_twcc or hevc_data_channel else self.requested_bitrate)
            self.gpu_video = gpu_video.create(gst, self.pipeline, codec=codec, width=width, height=height, fps=fps,
                                              bitrate_bps=self.video_bitrate, monitor_handle=int(handle),
                                              hdr=gpu.get('hdr') is True, secure_capture=gpu.get('secureCapture'),
                                              sfu=self.sfu_pacing)
            if self.gpu_video.cursor_separation_supported:
                self.cursor_shape_probe = windows_cursor_shape_probe()
            video_elements = self.gpu_video.elements
            self.glib.timeout_add_seconds(1, self.publish_gpu_stats)
        else:
            self.video_source = self.source(f'{media_caps},width={width},height={height},framerate={fps}/1',
                                            MAX_VIDEO_INBOX, leaky=False)
            self.video_source.get_static_pad('src').add_probe(gst.PadProbeType.EVENT_UPSTREAM, self.upstream_video)
            video_elements = (self.video_source,)
        parser = self.make(parser_name)
        if hevc_data_channel:
            parser.set_property('config-interval', -1)
            sink = self.make('appsink')
            sink.set_property('caps', gst.Caps.from_string(media_caps))
            sink.set_property('sync', False)
            sink.set_property('async', False)
            sink.set_property('max-buffers', 3)
            gst.util_set_object_arg(sink, 'leaky-type', 'downstream')
            elements = (*video_elements, parser, sink)
            if not all(source.link(target) for source, target in zip(elements, elements[1:])):
                raise ValueError('HEVC data channel encoder pipeline could not link')
        else:
            pay = self.make(pay_name)
            pay.set_property('pt', VIDEO_PAYLOAD)
            pay.set_property('mtu', RTP_VIDEO_MTU)
            if codec in ('h264', 'h265'):
                pay.set_property('config-interval', -1)
                gst.util_set_object_arg(pay, 'aggregate-mode', 'zero-latency')
            profile = ',packetization-mode=(string)1' if codec == 'h264' else ''
            track = self.attach_track((*video_elements, parser, pay),
                                      'video', encoding, VIDEO_PAYLOAD, 90000, profile, add_twcc)
            if codec == 'h265':
                self.hevc_track = track
        if self.audio_enabled:
            self.audio_source = self.source('audio/x-opus,channel-mapping-family=0,rate=48000,channels=2', 10)
            opus = self.make('rtpopuspay')
            opus.set_property('pt', 111)
            self.attach_track((self.audio_source, opus), 'audio', 'OPUS', 111, 48000,
                              ',encoding-params=(string)2', add_twcc)
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect('message::error', self.pipeline_error)
        bus.connect('message::latency', self.recalculate_latency)
        if self.pipeline.set_state(gst.State.PLAYING) == gst.StateChangeReturn.FAILURE:
            raise ValueError('GStreamer capture pipeline could not start')
        if hevc_data_channel:
            self.hevc_data_channel = HevcDataChannel(self, sink)
        if self.gpu_video is not None:
            self.gpu_video.start_secure_bridge()
        if remote_control and (policy == 'all' or self.allow_relay_control):
            channel_options = gst.Structure.new_empty('application/data-channel')
            for key, value in (('negotiated', True), ('ordered', True), ('id', 24)):
                channel_options.set_value(key, value)
            self.channel = self.peer.emit('create-data-channel', CONTROL_LABEL, channel_options)
            if self.channel is None:
                raise ValueError('GStreamer remote-control channel could not start')
            for signal in ('on-open', 'on-close'):
                self.channel.connect(signal, lambda *_: self.glib.idle_add(self.update_channel))
            self.channel.connect('on-message-string', self.receive_control)
            motion_options = gst.Structure.new_empty('application/data-channel')
            for key, value in (('negotiated', True), ('ordered', False), ('max-retransmits', 0), ('id', 25)):
                motion_options.set_value(key, value)
            try:
                self.motion_channel = self.peer.emit('create-data-channel', MOTION_LABEL, motion_options)
            except (TypeError, self.glib.Error):
                pass  # Keep the reliable channel if the runtime cannot open the optional motion channel.
            if self.motion_channel is not None:
                self.motion_channel.connect('on-message-string', self.receive_control, True)
        self.glib.timeout_add(500, self.poll_transport)
        if self.hevc_track is not None:
            self.glib.timeout_add(20, self.await_hevc_caps)
        else:
            self.create_offer()

    def pipeline_error(self, _bus, message):
        error, _ = message.parse_error()
        print(f'GStreamer pipeline error {error.domain}/{error.code} from {message.src.get_name()}',
              file=sys.stderr, flush=True)
        self.fail('GStreamer sender pipeline error')

    def recalculate_latency(self, *_):
        if self.pipeline is not None and not self.failed:
            self.pipeline.recalculate_latency()
        return False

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
                extension.set_id(TWCC_EXTENSION_ID)
                pay.emit('add-extension', extension)
                caps_str += f',extmap-{TWCC_EXTENSION_ID}=(string){TWCC_URI},rtcp-fb-transport-cc=(boolean)true'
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
            self.video_payloader = pay
        if capsfilter.get_static_pad('src').link(sink) != gst.PadLinkReturn.OK:
            raise ValueError('GStreamer WebRTC RTP track could not link')
        if media == 'video' and self.gpu_video is not None:
            self.gpu_video.observe_rtp(sink)
            if not self.fixed_rtp_rate:
                # Register original video packets before the RTP session caches them for RTX probes.
                self.rtx_rate_probe = RtxRateProbe(self.glib, self.gst, self.peer, pay, self.can_probe_rtx,
                                                  lambda extra: self.wire_budget() + extra <= self.requested_bitrate)
        return pay.get_static_pad('src'), transceiver, caps

    def make_congestion(self, *_):
        estimator = self.gst.ElementFactory.make('rtpgccbwe')
        if estimator is None:
            return None
        cap = self.requested_bitrate
        if self.fixed_rtp_rate:
            self.set_fixed_pacing_rate(estimator, cap)
        else:
            estimator.set_property('min-bitrate', GCC_MIN_BITRATE)
            estimator.set_property('max-bitrate', cap)
            estimator.set_property('estimated-bitrate', self.initial_wire_bitrate)
            estimator.connect('notify::estimated-bitrate', lambda *_: self.glib.idle_add(self.publish_estimate))
        if estimator.find_property('prioritize-retransmissions') is not None:
            estimator.set_property('prioritize-retransmissions', True)
        if self.sfu_pacing:
            estimator.set_property('sfu-pacing', True)
        if self.interactive_rtp and estimator.find_property('interactive-loss-tolerance') is not None:
            estimator.set_property('interactive-loss-tolerance', True)
        self.congestion = estimator
        if self.fixed_rtp_rate and cap != self.requested_bitrate:
            # Reconcile any cap update received before the RTP thread published the pacer.
            self.glib.idle_add(lambda: self.set_fixed_pacing_rate(estimator, self.requested_bitrate))
        estimator.get_static_pad('src').add_probe(self.gst.PadProbeType.EVENT_UPSTREAM, self.twcc_packet_sizes)
        if not self.fec_available:
            return estimator
        # webrtcbin places the AUX sender after rtprtxsend and ahead of RTPSession.
        # Media, repair packets and retransmissions share the same paced budget.
        aux = self.gst.Bin.new('babagan-video-protection')
        encoder = self.gst.ElementFactory.make(rs_fec.ELEMENT)
        aux.add(encoder)
        aux.add(estimator)
        if not (encoder.link(estimator)
                and aux.add_pad(self.gst.GhostPad.new('sink', encoder.get_static_pad('sink')))
                and aux.add_pad(self.gst.GhostPad.new('src', estimator.get_static_pad('src')))):
            self.fec_available = False
            aux.remove(estimator)
            return estimator
        if self.fixed_rtp_rate and encoder.find_property('burst-reserved') is not None:
            encoder.set_property('burst-reserved', True)
        encoder.connect('notify::protection-percent', lambda *_: self.glib.idle_add(self.publish_estimate))
        self.fec_encoder = encoder
        if self.fec_negotiated:
            self.glib.idle_add(self.apply_fec_mtu)
        return aux

    def apply_fec_mtu(self):
        if not self.failed and self.fec_encoder is not None:
            self.set_video_mtu(COMPACT_IPV6_VIDEO_MTU if self.packetization_compact else RTP_VIDEO_MTU)
        return False

    def make_rtp_loss_probe(self, *_):
        identity = self.gst.ElementFactory.make('identity')
        if identity is not None:
            identity.get_static_pad('src').add_probe(
                self.gst.PadProbeType.BUFFER | self.gst.PadProbeType.BUFFER_LIST, self.observe_rtp_send)
        return identity

    def observe_rtp_send(self, _pad, info):
        windows = self.rtp_loss
        if windows is None:
            return self.gst.PadProbeReturn.OK
        if info.type & self.gst.PadProbeType.BUFFER_LIST:
            batch = info.get_buffer_list()
            buffers = (batch.get(index) for index in range(batch.length()))
        else:
            buffers = (info.get_buffer(),)
        at = time.monotonic_ns() // 1_000_000
        for buffer in buffers:
            mapped, rtp = self.rtp.RTPBuffer.map(buffer, self.gst.MapFlags.READ)
            if not mapped:
                continue
            try:
                kind = self.rtp_loss_payloads.get(rtp.get_payload_type())
                if kind is not None:
                    found, extension = rtp.get_extension_onebyte_header(TWCC_EXTENSION_ID, 0)
                    seq = int.from_bytes(extension, 'big') if found and len(extension) == 2 else None
                    windows.sent(at, seq, kind)
            finally:
                rtp.unmap()
        return self.gst.PadProbeReturn.OK

    def publish_rtp_loss(self):
        if self.failed:
            return False
        for window in self.rtp_loss.finish(time.monotonic_ns() // 1_000_000):
            self.events.emit('rtp-loss-window', window=window)
        return True

    def twcc_packet_sizes(self, _pad, info):
        feedback = self.packetization_feedback
        windows = self.gpu_delivery_windows
        rtp_loss = self.rtp_loss
        if feedback is None and windows is None and rtp_loss is None:
            return self.gst.PadProbeReturn.OK
        structure = info.get_event().get_structure()
        if structure is None or structure.get_name() != 'RTPTWCCPackets':
            return self.gst.PadProbeReturn.OK
        packets = structure.get_value('packets')
        if not isinstance(packets, list):
            return self.gst.PadProbeReturn.OK
        cutoffs = []
        if feedback is not None and self.rtx_rate_probe is not None:
            cutoffs.append(feedback[1])
        if windows is not None:
            cutoffs.append(windows.sent_after)
        # DeliveryWindows.record filters the shared batch against each monitor's own cutoff.
        observations, counts, delivery = read_twcc_feedback(
            packets, packetization=feedback, delivery_after=min(cutoffs, default=None), track_loss=rtp_loss is not None)
        if rtp_loss is not None:
            rtp_loss.feedback(observations)
        if feedback is not None:
            epoch, _, mtu = feedback
            if counts[0] or counts[2]:
                self.glib.idle_add(self.observe_twcc_packet_sizes, epoch, mtu, time.monotonic(), counts)
            if self.rtx_rate_probe is not None:
                self.glib.idle_add(self.observe_loss_probe, epoch, mtu, delivery)
        if windows is not None and delivery:
            self.glib.idle_add(self.observe_gpu_delivery, windows, delivery)
        return self.gst.PadProbeReturn.OK

    def update_packetization_path(self, path):
        if path == self.packetization_path:
            return
        self.cancel_video_increase()
        if self.sfu_rate:
            self.cancel_sfu_recheck()
            self.sfu_rate = SfuVideoRate()
        self.loss_recovery_counts['pathChanges'] += 1
        self.packetization_path = path
        self.packetization_epoch += 1
        self.packetization_feedback = None
        self.packetization_evidence = PacketSizeLossEvidence()
        self.packetization_last_window = None
        self.reset_gpu_delivery()
        self.reset_loss_probe()
        if path is None:
            return
        if path != self.last_packetization_path:
            self.last_packetization_path = path
            self.packetization_compact = False
        if self.video_payloader is not None:
            desired = COMPACT_IPV6_VIDEO_MTU if self.packetization_compact else RTP_VIDEO_MTU
            # Reconcile on resume as a disconnect can cancel a queued pad write.
            if self.video_payloader.get_property('mtu') != desired:
                self.set_video_mtu(desired)
            else:
                self.arm_packetization_feedback(self.packetization_epoch, desired, self.gst.SystemClock.obtain().get_time())

    def arm_packetization_feedback(self, epoch, mtu, sent_after):
        path = self.packetization_path
        if (not self.failed and epoch == self.packetization_epoch and ice_path_family(path) == 'IPv6'
                and all(endpoint[2] == 'udp' and endpoint[3] in DIRECT_CANDIDATES for endpoint in path)):
            self.packetization_feedback = (epoch, sent_after, mtu)
            self.loss_windows = DeliveryWindows(sent_after)
        return False

    def observe_twcc_packet_sizes(self, epoch, mtu, now, counts):
        feedback = self.packetization_feedback
        if self.failed or feedback is None or epoch != feedback[0] or mtu != feedback[2]:
            return False
        completed = self.packetization_evidence.record(now, counts)
        if completed is not None:
            self.packetization_last_window = (mtu, completed)
        if not self.packetization_compact and self.packetization_evidence.matches >= 2:
            self.packetization_compact = True
            self.packetization_feedback = None
            self.packetization_evidence = PacketSizeLossEvidence()
            self.reset_loss_probe()
            self.set_video_mtu(COMPACT_IPV6_VIDEO_MTU)
        return False

    def can_probe_rtx(self, epoch):
        if (self.failed or not self.answer_received or not self.direct or self.packetization_feedback is None
                or epoch != self.packetization_epoch or self.ice_transport is None):
            return False
        if self.peer.get_property('ice-connection-state').value_nick not in ('connected', 'completed'):
            return False
        return ice_pair_path(self.ice_transport.get_selected_candidate_pair()) == self.packetization_path

    def apply_loss_adjustment(self, adjustment):
        if adjustment is None or adjustment.minimum is None or self.congestion is None:
            return
        self.congestion.set_property('min-bitrate', adjustment.minimum)
        now = time.monotonic()
        if adjustment.minimum == GCC_MIN_BITRATE:
            self.video_recovery_reset = False
        else:
            self.loss_recovery_counts['rateIncreases'] += 1
            if (self.codec in ('h265', 'av1') and self.video_low_since is not None and now - self.video_low_since >= 4
                    and now - self.last_video_rate_reset >= 30 and self.video_budget(adjustment.minimum) >= 450_000):
                self.video_recovery_reset = True
        if adjustment.estimate is not None:
            self.congestion.set_property('estimated-bitrate', min(adjustment.estimate, self.requested_bitrate))
        self.publish_estimate(immediate=True)

    def reset_loss_probe(self, outcome='path-reset'):
        if self.rtx_rate_probe is not None:
            self.rtx_rate_probe.cancel()
        if self.loss_probe.trial is not None:
            self.finish_loss_trial(self.loss_probe.trial, outcome)
        if self.loss_probe.minimum != GCC_MIN_BITRATE:
            self.apply_loss_adjustment(LossRateAdjustment(GCC_MIN_BITRATE, self.loss_probe.stock_estimate))
        self.loss_probe = LossRateProbe()
        self.loss_latest_window = None
        cutoff = self.gst.SystemClock.obtain().get_time() if self.packetization_feedback is not None else 0
        self.loss_windows = DeliveryWindows(cutoff)

    def observe_loss_probe(self, epoch, mtu, packets):
        if not self.can_probe_rtx(epoch) or self.packetization_feedback[2] != mtu:
            return False
        self.loss_recovery_counts['feedbackBatches'] += 1
        window = self.loss_windows.record(packets, self.gst.SystemClock.obtain().get_time())
        if window is None:
            return False
        self.loss_latest_window = window
        self.loss_recovery_counts['validWindows'] += 1
        now = time.monotonic()
        trial = self.loss_probe.trial
        adjustment = self.loss_probe.observe(now, window, self.wire_budget(), self.requested_bitrate)
        if trial is not None and self.loss_probe.trial is None:
            self.rtx_rate_probe.cancel()
            outcome = self.loss_probe.trial_outcome
            self.finish_loss_trial(trial, outcome, window if outcome != 'timed-out' else None)
            self.loss_windows = DeliveryWindows(self.gst.SystemClock.obtain().get_time())
        self.apply_loss_adjustment(adjustment)
        if adjustment is not None and adjustment.probe_bps:
            if self.rtx_rate_probe.start(adjustment.probe_bps, epoch):
                self.loss_recovery_counts['trialsStarted'] += 1
                self.loss_windows = DeliveryWindows(self.gst.SystemClock.obtain().get_time())
            else:
                diagnostics = self.rtx_rate_probe.diagnostics() or {}
                outcome = diagnostics.get('startFailure', 'start-blocked')
                self.finish_loss_trial(self.loss_probe.trial, outcome)
                self.loss_probe.cancel_trial(now, outcome)
                self.loss_probe.reason = 'retry-delay'
        return False

    def finish_loss_trial(self, trial, outcome, window=None):
        _, baseline, requested = trial
        diagnostics = self.rtx_rate_probe.diagnostics() or {}
        reported = {
            'outcome': outcome or 'start-blocked',
            'requestedBps': requested,
            'requests': min(65_535, diagnostics.get('requests', 0)),
            'chargedBytes': min(65_536, diagnostics.get('chargedBytes', 0)),
            'baselineSentBps': min(100_000_000, baseline.sent),
            'baselineAckedBps': min(100_000_000, baseline.received),
        }
        if 'rtxPackets' in diagnostics:
            reported['rtxPackets'] = min(65_535, diagnostics['rtxPackets'])
        if window is not None:
            reported.update(sentBps=min(100_000_000, window.sent), ackedBps=min(100_000_000, window.received),
                            delayRiseMs=self.report_delay_ms(window.delay - baseline.delay))
        self.loss_last_trial = reported

    @staticmethod
    def report_delay_ms(nanoseconds):
        return max(-60_000, min(60_000, nanoseconds // 1_000_000))

    def loss_recovery_stats(self, now):
        probe = self.loss_probe
        reason = probe.reason
        if not self.can_probe_rtx(self.packetization_epoch):
            phase, reason = 'inactive', 'path-ineligible'
        elif probe.trial is not None:
            phase, reason = 'probing', 'probe-running'
        elif probe.reference is not None:
            phase = 'holding'
        elif probe.candidate is not None and now - probe.candidate[0] <= 24:
            phase = 'confirming'
        elif now < probe.next_probe:
            phase = 'cooldown'
        elif now - probe.last_sample > 3.5:
            phase, reason = 'waiting-feedback', self.loss_windows.reason or 'no-feedback'
        else:
            phase = 'collecting'
            if self.loss_windows.reason not in (None, 'no-feedback'):
                reason = self.loss_windows.reason
        stats = dict(phase=phase, reason=reason, floorBps=probe.minimum,
                     **{field: min(65_535, count) for field, count in self.loss_recovery_counts.items()})
        window = self.loss_latest_window
        if window is not None:
            stats['window'] = dict(sentBps=min(100_000_000, window.sent), ackedBps=min(100_000_000, window.received),
                                   packets=min(65_535, window.packets), lostPackets=min(65_535, window.lost),
                                   queueGrowthMs=self.report_delay_ms(window.queue_growth))
        if self.loss_last_trial is not None:
            stats['lastTrial'] = self.loss_last_trial
        return stats

    def set_video_mtu(self, mtu):
        epoch = self.packetization_epoch

        def apply(_pad, _info):
            # Change the property outside of packetization on its streaming
            # pad, and skip decisions left behind by a path change.
            if not self.failed and epoch == self.packetization_epoch:
                use_fec = self.fec_negotiated and self.fec_encoder is not None
                payload_mtu = mtu - rs_fec.MTU_RESERVE if use_fec else mtu
                self.video_payloader.set_property('mtu', payload_mtu)
                self.glib.idle_add(self.arm_packetization_feedback, epoch, payload_mtu,
                                   self.gst.SystemClock.obtain().get_time())
                if use_fec and not self.fec_encoder.get_property('enabled'):
                    self.fec_encoder.set_property('paced-bitrate', self.wire_budget())
                    self.fec_encoder.set_property('enabled', True)
                    self.glib.idle_add(self.publish_estimate)
                if mtu == COMPACT_IPV6_VIDEO_MTU:
                    self.glib.idle_add(self.request_keyframe)
            elif (not self.failed and self.fec_negotiated and self.fec_encoder is not None
                  and not self.fec_encoder.get_property('enabled')):
                self.glib.idle_add(self.apply_fec_mtu)
            return self.gst.PadProbeReturn.REMOVE

        self.video_payloader.get_static_pad('sink').add_probe(self.gst.PadProbeType.IDLE, apply)

    def _seed_relay_bitrate(self):
        if self.congestion is None or self.fixed_rtp_rate:
            return
        relay_cap = min(self.requested_bitrate, RELAY_START_BITRATE)
        if self.congestion.get_property('estimated-bitrate') > relay_cap:
            self.congestion.set_property('estimated-bitrate', relay_cap)

    @staticmethod
    def set_fixed_pacing_rate(pacer, rate):
        # Keep both bounds equal so TWCC can still drive packet repair without lowering pacing.
        # Feedback can arrive between the property writes. Keep the bounds ordered.
        if rate < pacer.get_property('min-bitrate'):
            pacer.set_property('min-bitrate', rate)
            pacer.set_property('max-bitrate', rate)
        else:
            pacer.set_property('max-bitrate', rate)
            pacer.set_property('min-bitrate', rate)
        pacer.set_property('estimated-bitrate', rate)

    def wire_budget(self):
        if self.hevc_data_channel is not None:
            return min(self.requested_bitrate, self.hevc_data_channel.target_bitrate)
        if self.congestion is None or self.fixed_rtp_rate:
            return self.requested_bitrate
        return min(self.requested_bitrate, self.congestion.get_property('estimated-bitrate'))

    def on_red_encoder(self, _peer, _parent, element):
        # webrtcbin creates one RED encoder per transceiver. Never enable
        # redundancy on the video passthrough or before the matching answer.
        factory = element.get_factory()
        if factory and factory.get_name() == 'rtpredenc' and element.get_property('pt') == OPUS_RED_PT:
            self.audio_red_encoder = element
            self.glib.idle_add(self.publish_estimate)

    def observe_audio_control(self, message):
        # Observe only small, outgoing host notifications. This never grants
        # input or interprets incoming data from the remote participant.
        if not self.audio_red_negotiated or len(message) > 256:
            return
        try:
            event = json.loads(message)
        except ValueError:
            return
        if not isinstance(event, dict) or not isinstance(event.get('id'), str):
            return
        if event.get('type') == 'granted':
            self.audio_control_grant = event['id']
        elif event.get('type') == 'ended' and event['id'] == self.audio_control_grant:
            self.audio_control_grant = None
        else:
            return
        if self.audio_red_active:
            self.set_audio_protection()

    def set_audio_protection(self):
        # The native RS-FEC answer identifies receivers with our 100 ms
        # meeting window. A single copy 40 ms later also covers adjacent
        # erasures. Control has only 45 ms, so send its copy after 20 ms.
        interleave = self.fec_negotiated and self.audio_control_grant is None
        self.audio_red_encoder.set_property('distance', (2 if interleave else 1) if self.audio_red_active else 0)

    def video_budget(self, wire_bps):
        # Match screenVideoBitrateBudget in @meeting/contracts: 12% RTP overhead and Opus.
        audio_bps = 128_000 if self.audio_enabled else 0
        if self.audio_red_active:
            audio_bps += OPUS_RED_RESERVE
        video = wire_bps * 100 // 112 - audio_bps
        if self.fec_negotiated and self.fec_encoder is not None:
            # On a proven clean link put unused parity headroom into moving
            # detail. Active repair always takes priority within the same cap.
            protection = self.fec_encoder.get_property('protection-percent')
            if self.fixed_rtp_rate:
                reserve = CLEAN_RESERVE_PERCENT if self.clean_video_budget else BURST_RESERVE_PERCENT
                protection = max(reserve, protection)
            video = video * 100 // (100 + protection)
        return max(100_000, video)

    def set_video_bitrate(self, target, *, reset_rate_control=False):
        now = time.monotonic()
        if target <= 300_000:
            if self.video_low_since is None:
                self.video_low_since = now
        elif target >= 450_000:
            self.video_low_since = None
        if reset_rate_control:
            if self.gpu_video.set_bitrate(target, reset_rate_control=True):
                self.loss_recovery_counts['vbvResets'] += 1
            self.last_video_rate_reset = now
        else:
            self.gpu_video.set_bitrate(target)
        self.video_bitrate = target

    def apply_video_increase(self):
        self.video_increase_timer = None
        target = self.video_budget(self.wire_budget())
        if not self.failed and self.can_raise_video(target):
            self.set_video_bitrate(target, reset_rate_control=self.video_recovery_reset and target >= 450_000)
        self.video_recovery_reset = False
        return False

    def cancel_video_increase(self):
        if self.video_increase_timer is not None:
            self.glib.source_remove(self.video_increase_timer)
            self.video_increase_timer = None

    def can_raise_video(self, target):
        return target * 100 >= (105 if self.sfu_rate else 110) * self.video_bitrate

    def cancel_sfu_recheck(self):
        if self.sfu_recheck is not None:
            self.glib.source_remove(self.sfu_recheck)
            self.sfu_recheck = None

    def recheck_sfu_budget(self):
        self.sfu_recheck = None
        return self.publish_estimate()

    def publish_estimate(self, *, immediate=False):
        if self.failed:
            return False
        target = self.wire_budget()
        if self.audio_red_negotiated and self.audio_red_encoder is not None:
            # Hysteresis keeps bandwidth changes near the floor from repeatedly
            # reconfiguring the encoder. Distance zero still carries primary Opus.
            protect = target >= (1_000_000 if self.audio_red_active else 1_500_000)
            if protect != self.audio_red_active:
                self.audio_red_active = protect
                self.set_audio_protection()
                immediate = True
        if self.fec_negotiated and self.fec_encoder is not None:
            self.fec_encoder.set_property('paced-bitrate', target)
            if self.clean_video_budget and self.fec_encoder.get_property('protection-percent') > CLEAN_RESERVE_PERCENT:
                # The path did not change. Keep its delay baseline so an actual
                # bottleneck can be detected on the very next delivery report.
                self.clean_video_budget = False
        if self.gpu_video is not None:
            video = self.video_budget(target)
            if self.sfu_rate:
                # A cap change or explicit congestion response always wins.
                # Re-read the live estimate even if GCC sends no more events.
                if immediate:
                    self.cancel_sfu_recheck()
                else:
                    limited, delay = self.sfu_rate.choose(time.monotonic(), self.video_bitrate, video)
                    if delay:
                        self.cancel_video_increase()
                        if self.sfu_recheck is None:
                            self.sfu_recheck = self.glib.timeout_add(delay, self.recheck_sfu_budget)
                        if limited < self.video_bitrate:
                            self.set_video_bitrate(limited)
                        return False
                    self.cancel_sfu_recheck()
            if self.fixed_rtp_rate:
                if video != self.video_bitrate:
                    self.set_video_bitrate(video)
            elif self.can_raise_video(video):
                if self.video_increase_timer is None:
                    delay = SfuVideoRate.RECOVER_MS if self.sfu_rate else 300
                    self.video_increase_timer = self.glib.timeout_add(delay, self.apply_video_increase)
            else:
                self.cancel_video_increase()
                if video < self.video_bitrate:
                    # Follow the reduced pacing budget immediately. Leave a small
                    # margin for minor estimate variation before reconfiguring again.
                    if not immediate and self.congestion is not None:
                        video = max(100_000, video * (100 - VIDEO_RATE_HEADROOM_PERCENT) // 100)
                    self.set_video_bitrate(video)
        elif (self.congestion is not None or self.hevc_data_channel is not None) and target != self.last_estimate and target > 0:
            self.last_estimate = target
            self.events.emit('estimated-bitrate', bitsPerSecond=target)
        return False

    def reset_gpu_delivery(self):
        self.gpu_delivery_windows = None
        self.gpu_delivery_previous = None
        self.clean_video_budget = False

    def monitor_gpu_delivery(self):
        if self.sfu_rate:
            # The remote ICE endpoint is Cloudflare. TWCC measures only the
            # publishing leg. It does not require a peer-to-peer path label.
            if 'relay' in self.ice_types or self.wire_budget() >= self.requested_bitrate:
                self.reset_gpu_delivery()
            elif self.gpu_delivery_windows is None:
                self.gpu_delivery_windows = DeliveryWindows(self.gst.SystemClock.obtain().get_time())
            return
        if not self.direct or (not self.fixed_rtp_rate
                               and self.wire_budget() >= min(self.initial_wire_bitrate, self.requested_bitrate)):
            self.reset_gpu_delivery()
        elif self.gpu_delivery_windows is None:
            self.gpu_delivery_windows = DeliveryWindows(self.gst.SystemClock.obtain().get_time())

    def observe_gpu_delivery(self, windows, packets):
        if (self.failed or (not self.direct and not self.sfu_rate) or windows is not self.gpu_delivery_windows
                or self.loss_probe.minimum != GCC_MIN_BITRATE or self.loss_probe.trial is not None):
            return False
        now = self.gst.SystemClock.obtain().get_time()
        window = windows.record(packets, now)
        if window is None:
            if windows.reason is not None:
                self.gpu_delivery_previous = None
            return False
        current = self.wire_budget()
        if self.fixed_rtp_rate:
            previous = self.gpu_delivery_previous
            self.gpu_delivery_previous = now, window
            if not previous or now - previous[0] > 3_000_000_000:
                return False
            # Loss alone in the 20–30% range is not a bandwidth estimate.
            # Require a growing queue or repeated, severe delivery failure
            # before handing this sender back to the normal GCC controller.
            queued = window.queue_growth > 20_000_000 or window.delay - previous[1].delay > 20_000_000
            severe = min(previous[1].loss, window.loss) > .42
            if (severe or (queued and window.loss > .10)) and window.received < current * .85:
                seed = max(GCC_MIN_BITRATE, window.received * 9 // 10)
                self.reset_gpu_delivery()
                self.fixed_rtp_rate = False
                if self.fec_encoder is not None and self.fec_encoder.find_property('burst-reserved') is not None:
                    self.fec_encoder.set_property('burst-reserved', False)
                self.congestion.set_property('min-bitrate', GCC_MIN_BITRATE)
                self.congestion.set_property('estimated-bitrate', seed)
                self.congestion.connect('notify::estimated-bitrate', lambda *_: self.glib.idle_add(self.publish_estimate))
                self.publish_estimate(immediate=True)
            elif self.fec_negotiated and self.fec_encoder is not None:
                # Require two busy, loss-free windows before using the reserve.
                # Idle desktops are not evidence of spare capacity. Leave NVENC
                # alone when an already validated desktop becomes static.
                clean = (abs(window.delay - previous[1].delay) <= 6_000_000
                         and all(w.lost == 0 and w.queue_growth <= 6_000_000
                                 and w.received * 2 >= current for w in (previous[1], window)))
                if clean and not self.clean_video_budget:
                    self.clean_video_budget = True
                    self.publish_estimate()
                elif self.clean_video_budget and (queued or window.loss >= .005):
                    self.clean_video_budget = False
                    self.publish_estimate()
            return False
        if self.sfu_rate:
            # Never use delivery before a downshift to undo that downshift.
            # Two consecutive fresh, busy, clean windows can probe one step
            # beyond the startup rate. Empty desktops cannot earn a probe.
            previous = self.gpu_delivery_previous
            if ('relay' in self.ice_types or window.loss >= .01 or window.queue_growth > 6_000_000
                    or not current * .80 <= window.received <= current * 1.10):
                self.gpu_delivery_previous = None
                return False
            self.gpu_delivery_previous = now, window
            if (previous and 0 < now - previous[0] <= 3_000_000_000
                    and abs(window.delay - previous[1].delay) <= 6_000_000
                    and current * .80 <= previous[1].received <= current * 1.10
                    and self.wire_budget() == current and current < self.requested_bitrate):
                target = min(self.requested_bitrate, current * 6 // 5)
                self.congestion.set_property('estimated-bitrate', target)
                self.reset_gpu_delivery()
                self.publish_estimate()
            return False
        limit = min(self.initial_wire_bitrate, self.requested_bitrate)
        if current >= limit or window.loss >= .05 or window.queue_growth > 12_000_000:
            self.gpu_delivery_previous = None
            return False
        previous = self.gpu_delivery_previous
        self.gpu_delivery_previous = now, window
        if previous is None or now - previous[0] > 3_000_000_000 or window.delay - previous[1].delay > 12_000_000:
            return False
        # Complete packet windows let isolated feedback bursts settle before
        # deciding whether this path can sustain the observed delivery rate.
        delivered = min(window.received, previous[1].received)
        target = delivered * 9 // 10
        if target * 4 <= current * 5:
            if delivered * 10 < current * 9 or max(window.loss, previous[1].loss) >= .01:
                return False
            # A sender filling a low budget cannot demonstrate a higher rate
            # without a small step. Keep the regular GCC response to pressure.
            target = current + current * 15 // 100
        target = min(limit, target)
        if target > current and self.wire_budget() >= current:
            self.congestion.set_property('estimated-bitrate', target)
            self.reset_gpu_delivery()
            self.publish_estimate()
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
        now = time.monotonic()
        use_congestion_estimate = self.congestion is not None and not self.fixed_rtp_rate
        if self.congestion is not None and self.fixed_rtp_rate:
            self.monitor_gpu_delivery()
        if use_congestion_estimate:
            trial = self.loss_probe.trial
            self.apply_loss_adjustment(self.loss_probe.expire(now))
            if trial is not None and self.loss_probe.trial is None:
                self.finish_loss_trial(trial, self.loss_probe.trial_outcome)
            if self.loss_probe.minimum == GCC_MIN_BITRATE and self.loss_probe.trial is None:
                self.monitor_gpu_delivery()
            else:
                self.reset_gpu_delivery()
        stats = self.gpu_video.stats()
        if self.audio_enabled:
            stats['audioInboxDrops'] = self.inbox.audio_drops
            stats['audioRedActive'] = self.audio_red_active
        if use_congestion_estimate:
            stats['congestionEstimateBps'] = self.wire_budget()
        if self.rtx_rate_probe is not None:
            stats['rtpRateRecovery'] = self.loss_recovery_stats(now)
        if self.video_payloader is not None:
            packetization = {'mtuBytes': self.video_payloader.get_property('mtu')}
            if self.packetization_last_window is not None:
                window_mtu, counts = self.packetization_last_window
                packetization['windowMtuBytes'] = window_mtu
                packetization.update(zip(('smallSent', 'smallLost', 'largeSent', 'largeLost'), counts))
            stats['rtpPacketization'] = packetization
        self.events.emit('gpu-stats', **stats)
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
        # Opus has no startup keyframe. Sending pre-ICE samples in one
        # burst after DTLS opens can overflow the viewer's live audio queue.
        if not video and self.peer is not None and (not self.last_state or self.last_state[0] != 'connected'):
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
        if not video:
            # WebView's AudioContext can predate this peer or resume on a
            # different clock. Keep its sample spacing, but never tell RTP
            # that live Opus was captured seconds before/after the picture.
            pts += self.audio_clock_correction
            if not -AUDIO_PACKET_NS <= running_time - pts <= MAX_AUDIO_INBOX * AUDIO_PACKET_NS:
                live = max(0, running_time - AUDIO_PACKET_NS)
                self.audio_clock_correction += live - pts
                pts = live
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
        buffer.duration = gst.SECOND // self.fps if video else AUDIO_PACKET_NS
        result = source.emit('push-buffer', buffer)
        if result not in (gst.FlowReturn.OK, gst.FlowReturn.FLUSHING):
            raise ValueError('Unable to submit captured media')

    def promise(self, callback):
        return self.gst.Promise.new_with_change_func(
            lambda promise, *_: self.glib.idle_add(callback, promise), None, None)

    def await_hevc_caps(self):
        if self.failed or self.hevc_track is None:
            return False
        pad, transceiver, base_caps = self.hevc_track
        caps = pad.get_current_caps()
        if not caps or caps.is_empty():
            return True
        # Without the parsed SPS, the SDP defaults to HEVC level 3.1.
        # Match the profile, tier and level the encoder is actually sending.
        structure = caps.get_structure(0)
        params = {key: structure.get_string(key) for key in ('profile-id', 'tier-flag', 'level-id')}
        if not all(params.values()):
            return True
        offer_caps = base_caps.copy()
        for key, value in params.items():
            offer_caps.set_value(key, value)
        offer_caps.set_value('tx-mode', 'SRST')
        transceiver.set_property('codec-preferences', offer_caps)
        self.hevc_track = None
        return self.create_offer()

    def create_offer(self):
        if self.peer is None or self.offer_started or self.hevc_track is not None:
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
        protected = rs_fec.advertise_fec(sdp) if self.fec_available else sdp
        if self.audio_red_available:
            protected = add_opus_red(protected)
        if protected != sdp:
            status, message = self.sdp.SDPMessage.new_from_text(protected)
            if status == self.sdp.SDPResult.OK:
                offer = self.webrtc.WebRTCSessionDescription.new(self.webrtc.WebRTCSDPType.OFFER, message)
                self.fec_offered = self.fec_available and rs_fec.has_fec(protected)
                self.audio_red_offered = self.audio_red_available and has_opus_red(protected, offer=True)
                sdp = protected
        self.peer.emit('set-local-description', offer, self.promise(
            lambda result: self.local_description_set(result, sdp)))
        return False

    def local_description_set(self, promise, sdp):
        if not self.description_succeeded(promise, 'local-description'):
            return self.fail('GStreamer could not set its RTP offer')
        if (self.hevc_data_channel is None and self.channel is not None
                and self.gpu_video is not None and self.gpu_video.cursor_separation_supported):
            sdp = re.sub(r'(\r?\n)(?=m=)', lambda match: match[1] + CURSOR_SDP_ATTRIBUTE + match[1], sdp, count=1)
            self.cursor_offered = CURSOR_SDP_ATTRIBUTE in sdp.splitlines()
        if self.motion_channel is not None:
            sdp = re.sub(r'(\r?\n)(?=m=)', lambda match: match[1] + MOTION_SDP_ATTRIBUTE + match[1], sdp, count=1)
        # Local capability only. The SFU SDP stays unchanged, including PLI/FIR.
        if self.sfu_rate is not None:
            self.events.emit('offer', sdp=sdp, sfuKeyframeRefresh=True)
        else:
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
        if self.hevc_data_channel is not None:
            sections = (message.get_media(index) for index in range(message.medias_len()))
            if not any(section.get_media() == 'application' and section.get_port() != 0 for section in sections):
                return self.fail('The viewer declined the HEVC data channel.')
            needs_periodic_keyframe = False
        else:
            video = message.get_media(0)
            if video is None or video.get_media() != 'video' or video.get_port() == 0:
                return self.fail('The viewer declined the native RTP video codec.')
            # A late subscriber may miss an IDR even when the SFU accepts PLI.
            # Keep its safety refresh independent of negotiated RTCP feedback.
            needs_periodic_keyframe = self.gpu_video is not None and (
                self.sfu_rate is not None or not self.has_keyframe_feedback(video))
        answer = self.webrtc.WebRTCSessionDescription.new(self.webrtc.WebRTCSDPType.ANSWER, message)
        remote_cursor = self.cursor_offered and CURSOR_SDP_ATTRIBUTE in sdp.splitlines()
        remote_motion = self.motion_channel is not None and MOTION_SDP_ATTRIBUTE in sdp.splitlines()
        remote_fec = self.fec_offered and rs_fec.has_fec(sdp)
        self.audio_red_negotiated = self.audio_red_offered and has_opus_red(sdp)
        self.answer_pending = True
        self.peer.emit('set-remote-description', answer, self.promise(
            lambda done: self.remote_description_set(
                done, needs_periodic_keyframe, remote_cursor, remote_motion, remote_fec)))

    def description_succeeded(self, promise, property_name):
        reply = promise.get_reply()
        return not (reply and reply.has_field('error')) and self.peer.get_property(property_name) is not None

    def remote_description_set(self, promise, needs_periodic_keyframe, remote_cursor=False,
                               remote_motion=False, remote_fec=False):
        if not self.description_succeeded(promise, 'remote-description'):
            return self.fail('GStreamer could not set the RTP answer')
        self.answer_pending = False
        self.answer_received = True
        self.cursor_negotiated = remote_cursor
        self.motion_negotiated = remote_motion
        if remote_fec:
            self.fec_negotiated = True
            self.apply_fec_mtu()
            if self.audio_red_active:
                self.set_audio_protection()
        if self.congestion is not None and self.channel is not None:
            sdp = self.peer.get_property('remote-description').sdp.as_text()
            self.rtp_loss_payloads = {pt: 'rtx' for pt in video_rtx_payloads(sdp)}
            self.rtp_loss_payloads[VIDEO_PAYLOAD] = 'video'
            if remote_fec:
                self.rtp_loss_payloads[rs_fec.FEC_PAYLOAD] = 'fec'
            self.rtp_loss = RtpLossWindows(time.monotonic_ns() // 1_000_000, time.time_ns() // 1_000_000)
            self.glib.timeout_add(500, self.publish_rtp_loss)
        if needs_periodic_keyframe:
            if self.sfu_pacing:
                self.glib.timeout_add(100, self.refresh_video)
            else:
                self.glib.timeout_add_seconds(2, self.refresh_video)
        self.recalculate_latency()
        for candidate, punch_adapter in self.early_ice:
            self.add_ice(candidate, punch_adapter)
        self.early_ice.clear()
        return False

    @staticmethod
    def has_keyframe_feedback(media):
        for index in range(media.attributes_len()):
            attribute = media.get_attribute_val_n('rtcp-fb', index)
            if attribute is None:
                break
            fields = attribute.lower().split()
            if fields and fields[0] in ('*', str(VIDEO_PAYLOAD)) and fields[1:] in (['nack', 'pli'], ['ccm', 'fir']):
                return True
        return False

    def refresh_video(self):
        if self.failed:
            return False
        if self.last_state and self.last_state[0] == 'connected' and self.last_state[1] in ('connected', 'completed'):
            if self.sfu_pacing:
                # A short GCC hold must not give a new IDR more than the
                # current path can accommodate. Keep the live pacer in charge.
                self.gpu_video.refresh_sfu(min(self.video_bitrate, self.video_budget(self.wire_budget())))
            else:
                self.request_keyframe()
        return True

    def add_ice(self, candidate, punch_adapter=False):
        if candidate is None or not candidate.get('candidate'):
            self.peer.emit('add-ice-candidate', 0, None)
            return
        text, index = candidate['candidate'], candidate['sdpMLineIndex']
        if not isinstance(text, str) or not text.startswith('candidate:') or type(index) is not int or not 0 <= index < 16:
            raise ValueError('Invalid ICE candidate')
        endpoint = punch_adapter_endpoint(text, self.trusted_local_ips) if punch_adapter else None
        if endpoint is not None:
            configure_nice_local_addresses(self.peer, (), adapter_endpoint=endpoint)
        self.peer.emit('add-ice-candidate', index, text)

    def local_ice(self, _, index, candidate):
        if candidate and not should_publish_local_candidate(candidate, self.trusted_local_ips):
            return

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
        if self.hevc_data_channel is not None:
            sent_us = self.hevc_data_channel.last_sent_us
            if sent_us is not None and sent_us != self.last_hevc_video_us:
                self.last_hevc_video_us = sent_us
                self.events.emit('video-progress', runningTimeUs=sent_us)
        if self.video_payloader is not None:
            # Both GstRTPBasePayload and GstRtpBasePay2 publish this sequence
            # number. Sample on the GLib timer rather than on every RTP packet.
            seqnum = self.video_payloader.get_property('seqnum')
            previous, self.last_video_seqnum = self.last_video_seqnum, seqnum
            if previous is not None and seqnum != previous:
                clock = self.pipeline.get_clock()
                if clock is not None:
                    elapsed = clock.get_time() - self.pipeline.get_base_time()
                    if 0 <= elapsed < self.gst.CLOCK_TIME_NONE:
                        self.events.emit('video-progress', runningTimeUs=elapsed // 1000)
        return not self.failed

    def media_ice_transport(self):
        dtls = self.video_rtp_sender.get_property('transport') if self.video_rtp_sender is not None else None
        if self.hevc_data_channel is not None:
            sctp = self.peer.get_property('sctp-transport')
            dtls = sctp.get_property('transport') if sctp is not None else None
        return dtls.get_property('transport') if dtls is not None else None

    def ice_states(self):
        # With only SCTP, webrtcbin's aggregate ICE state can stay at "new".
        if self.hevc_data_channel is not None and self.answer_received:
            transport = self.media_ice_transport()
            if transport is not None:
                return transport.get_property('state').value_nick, transport.get_property('gathering-state').value_nick
        return (self.peer.get_property('ice-connection-state').value_nick,
                self.peer.get_property('ice-gathering-state').value_nick)

    def refresh_selected_pair(self):
        transport = self.media_ice_transport()
        if transport != self.ice_transport:
            if self.ice_pair_handler is not None:
                self.ice_transport.disconnect(self.ice_pair_handler)
            self.ice_transport = transport
            self.ice_pair_handler = (transport.connect(
                'on-selected-candidate-pair-change', lambda *_: self.glib.idle_add(self.transport_changed)
            ) if transport is not None else None)
        pair = transport.get_selected_candidate_pair() if transport is not None else None
        self.selected_ice_path = ice_pair_path(pair)
        return selected_candidate_types(pair)

    def transport_changed(self):
        if self.failed:
            return False
        connection = self.peer.get_property('connection-state').value_nick
        ice, gathering = self.ice_states()
        connected = connection == 'connected' and ice in ('connected', 'completed')
        self.ice_types = self.refresh_selected_pair() if connected else (None, None)
        self.direct = connected and is_direct_pair(*self.ice_types)
        path = self.selected_ice_path if connected else None
        self.update_packetization_path(path)
        state = (connection, ice, gathering, self.direct, *self.ice_types, ice_path_family(path),
                 path[1][0] if path else None, path[1][1] if path else None)
        if self.last_state != state:
            was_connected = (self.last_state is not None
                             and self.last_state[0] == 'connected'
                             and self.last_state[1] in ('connected', 'completed'))
            if 'relay' in self.ice_types:
                if self.last_resolved_path != 'relay':
                    self._seed_relay_bitrate()
                self.last_resolved_path = 'relay'
            elif self.direct:
                self.last_resolved_path = 'direct'
            if connected:
                self.publish_estimate(immediate=True)
            if connected and not was_connected:
                self.recalculate_latency()
                if self.gpu_video is not None:
                    self.request_keyframe()
            if gathering == 'complete' and (not self.last_state or self.last_state[2] != 'complete'):
                if self.offer_sent:
                    self.events.emit('candidate', candidate=None)
                else:
                    self.early_local_ice.append(None)
            self.last_state = state
            names = ('connectionState', 'iceConnectionState', 'iceGatheringState', 'direct',
                     'localCandidateType', 'remoteCandidateType', 'selectedAddressFamily', 'selectedRemoteIp', 'selectedRemotePort')
            self.events.emit('state', **{name: value for name, value in zip(names, state) if value is not None})
        self.update_channel()
        return False

    def control_pair_allowed(self, local, remote):
        allowed = CONTROL_CANDIDATES_WITH_RELAY if self.allow_relay_control else DIRECT_CANDIDATES
        return local in allowed and remote in allowed

    def can_send_control(self):
        return (self.control_state == 'open'
                and self.peer.get_property('connection-state').value_nick == 'connected'
                and self.ice_states()[0] in ('connected', 'completed')
                and self.control_pair_allowed(*self.refresh_selected_pair()))

    def update_channel(self):
        if self.channel is None:
            return False
        ready = self.channel.get_property('ready-state') == self.webrtc.WebRTCDataChannelState.OPEN
        state = 'open' if ready and self.control_pair_allowed(*self.ice_types) else 'closed'
        if state != self.control_state:
            self.control_state = state
            if state == 'closed':
                self.audio_control_grant = None
                if self.audio_red_active:
                    self.set_audio_protection()
                self.restore_or_fail_cursor()
                if self.failed:
                    return False
            self.events.emit('control-state', state=state)
        return False

    def receive_control(self, _, message, motion=False):
        limit = MAX_REMOTE_MOTION_MESSAGE_LENGTH if motion else MAX_REMOTE_CONTROL_MESSAGE_LENGTH
        if len(message) > limit or (motion and not message.isascii()):
            return

        def publish():
            if self.can_send_control() and (not motion or self.motion_negotiated):
                self.events.emit('control-motion' if motion else 'control', message=message)
            return False

        # Check the selected pair on the main context without waiting for media events to go idle.
        self.glib.idle_add(publish, priority=self.glib.PRIORITY_DEFAULT)

    def run(self):
        reader = threading.Thread(target=self.read_input, daemon=True)
        reader.start()
        try:
            self.loop.run()
        finally:
            if self.gpu_video is not None:
                self.gpu_video.stop()
            if self.pipeline is not None:
                self.pipeline.set_state(self.gst.State.NULL)
        return 1 if self.failed else 0


def main():
    if sys.argv[1:] == ['--probe']:
        try:
            gst = load_gstreamer()[1]
            codecs = probe(gst)
            gpu_codecs = [codec for codec in gpu_video.probe(gst) if codec in codecs]
            sink = gst.ElementFactory.make('appsink') if 'h265' in codecs else None
            hevc_data_channel = sink is not None and all(sink.find_property(name) for name in ('leaky-type', 'dropped'))
        except (ImportError, ValueError, OSError):
            codecs, gpu_codecs, hevc_data_channel = [], [], False
        result = {'codecs': codecs, 'gpuCodecs': gpu_codecs}
        if hevc_data_channel:
            result['hevcDataChannel'] = True
        print(json.dumps(result, separators=(',', ':')), flush=True)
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

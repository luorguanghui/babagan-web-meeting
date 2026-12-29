"""Windows screen-share WebRTC receiver. Its stdin and stdout belong to the desktop host."""
from collections import OrderedDict, deque
import json
import math
from pathlib import Path
import sys
from threading import Lock, Thread
from time import perf_counter_ns

if __name__ == '__main__' and sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from sender import (CONTROL_LABEL, MOTION_LABEL, INITIAL_PROBE_BITRATE, MAX_COMMAND_BYTES, MAX_REMOTE_CONTROL_MESSAGE_LENGTH,
                    MAX_REMOTE_MOTION_MESSAGE_LENGTH, TWCC_URI, add_opus_red, configure_ice_servers, has_opus_red,
                    load_gstreamer, should_publish_local_candidate)
from receiver_window import CURSORS, ReceiverWindow
import rs_fec


TWCC_FEEDBACK_INTERVAL_MS = 250
RTCP_REPORT_INTERVAL_MS = 55
RTCP_STARTUP_MS = 5_000
PLAYOUT_LATENCY_MS = 100
CONTROL_REORDER_MS = 45
CONTROL_REPAIR_MS = 80
# One refresh of video slack during repair. Opus needs room for the RTP
# deadline, a 20 ms lookahead packet and device scheduling even during input.
CONTROL_REPAIR_PRESENT_MS = 16
CONTROL_AUDIO_PRESENT_MS = 80
# Native low-delay Opus has no in-band FEC lookahead. Keep the whole
# reordering window and a further packet for device scheduling.
CONTROL_RED_AUDIO_MS = CONTROL_REORDER_MS + 20
# Repair deadlines and presentation waits share the same timeline. Never
# add the two budgets together. The queue holds the longest wait plus 30 ms.
VIEW_REPAIR_MS = 208
VIEW_RETRY_MS = 24
AUDIO_REORDER_MS = 80
MAX_VIDEO_CLOCK_WAIT_MS = 150
MAX_REPAIR_CLOCK_WAIT_MS = VIEW_REPAIR_MS + 6
SYNC_VIDEO_QUEUE_MS = MAX_REPAIR_CLOCK_WAIT_MS + 30
SYNC_VIDEO_QUEUE_FRAMES = 16
VIDEO_CLOCK_RESTORE_STEP_MS = 2
# A busy compositor can hold the sink for several refresh periods. Keep the
# queue bounded but let a short stall drain without discarding complete frames.
VIEW_LATE_MS = 65
INTERACTIVE_VIDEO_REPAIR_MS = 160
LOSS_RETRY_MS = 36
INTERACTIVE_VIDEO_QUEUE_MS = 48
KEYFRAME_RETRY_MS = 500
VIEW_KEYFRAME_RETRY_MS = 250
REPAIR_SAMPLE_NS = 100_000_000
REPAIR_HOLD_NS = 2_500_000_000
RETRY_BACKOFF_NS = 1_000_000_000


class DecoderCatalog:
    formats = {
        'H265': ('rtph265depay', 'h265parse', 'd3d11h265dec', 'avdec_h265'),
        'H264': ('rtph264depay', 'h264parse', 'd3d11h264dec', 'avdec_h264'),
        'AV1': ('rtpav1depay', 'av1parse', 'd3d11av1dec', 'dav1ddec'),
        'VP8': ('rtpvp8depay', None, 'd3d11vp8dec', 'vp8dec'),
        'VP9': ('rtpvp9depay', 'vp9parse', 'd3d11vp9dec', 'vp9dec'),
    }

    def __init__(self, available):
        self.available = available

    def chain(self, codec):
        return [name for name in self.formats[codec][:2] if name]

    def decoders(self, codec):
        return [name for name in self.formats[codec][2:] if self.available(name)]

    def codecs(self):
        return [codec for codec in self.formats if self.decoders(codec)
                and all(self.available(name) for name in self.chain(codec))]


class FrameTiming:
    """Cumulative matched timings in seconds, with bounded storage for dropped frames."""
    def __init__(self):
        self.pending = OrderedDict()
        self.count = 0
        self.seconds = 0.0

    def start(self, key, now):
        if key not in self.pending:
            self.pending[key] = now
            if len(self.pending) > 512:
                self.pending.popitem(last=False)

    def finish(self, key, now):
        start = self.pending.pop(key, None)
        if start is not None:
            self.count += 1
            self.seconds += (now - start) / 1e9


class VideoFrameTiming:
    """Match packets to access units that survived depayloading, using the jitter buffer PTS."""
    def __init__(self):
        self.lock = Lock()
        self.arrivals = OrderedDict()
        self.waiting = OrderedDict()
        self.completed = OrderedDict()
        self.received = self.multi_packet = 0
        self.assembly_seconds = 0.0

    @staticmethod
    def retain(entries, key, value):
        entries[key] = value
        if len(entries) > 512:
            entries.popitem(last=False)

    def packet(self, timestamp, sequence, now):
        with self.lock:
            arrival = self.arrivals.get(timestamp)
            if arrival is None:
                self.retain(self.arrivals, timestamp, (now, now, {sequence}))
                return
            first, _, sequences = arrival
            if sequence not in sequences and len(sequences) < 4096:
                sequences.add(sequence)
                self.retain(self.arrivals, timestamp, (first, now, sequences))

    def marker(self, timestamp, pts):
        with self.lock:
            arrival = self.arrivals.pop(timestamp, None)
            self.retain(self.waiting, pts, (timestamp, arrival))

    def complete(self, pts):
        with self.lock:
            if pts in self.completed:
                return
            timestamp, arrival = self.waiting.pop(pts, (None, None))
            self.retain(self.completed, pts, timestamp)
            self.received += 1
            if arrival is not None:
                first, last, packets = arrival
                if len(packets) > 1:
                    self.multi_packet += 1
                    self.assembly_seconds += (last - first) / 1e9

    def timestamp(self, pts):
        with self.lock:
            return self.completed.get(pts)

    def stats(self):
        with self.lock:
            return dict(framesReceived=self.received, framesAssembledFromMultiplePackets=self.multi_packet,
                        totalAssemblyTime=self.assembly_seconds)


class PlaybackTiming:
    def __init__(self):
        self.intervals = deque(maxlen=30)
        self.last = None
        self.freezes = 0
        self.freeze_seconds = 0.0

    def reset(self):
        self.intervals.clear()
        self.last = None

    def rendered(self, now, frames):
        if self.last is not None:
            elapsed = (now - self.last) / 1e9
            if self.intervals and frames == 1:
                average = sum(self.intervals) / len(self.intervals)
                if elapsed >= max(3 * average, average + .150):
                    self.freezes += 1
                    self.freeze_seconds += elapsed
            self.intervals.extend([elapsed / frames] * min(frames, self.intervals.maxlen))
        self.last = now


class VideoPlayoutClock:
    def __init__(self, gst, pipeline, queue, sink):
        self.gst, self.pipeline, self.sink = gst, pipeline, sink
        self.applied_offset = 0
        self.audio = None
        self.audio_lead = 0
        self.scheduled_lead = 0
        self.controlling = False
        self.control_audio_ms = CONTROL_AUDIO_PRESENT_MS
        self.paired_limit_ms = MAX_VIDEO_CLOCK_WAIT_MS
        self.wait_limit_ms = MAX_VIDEO_CLOCK_WAIT_MS
        self.decoded_lead = None
        self.presentation = FrameTiming()
        self.last_audio_latency = None
        self.next_pcm_pts = None
        self.refill_target = None
        queue.get_static_pad('sink').add_probe(gst.PadProbeType.BUFFER, self.observe_decoded_frame)
        queue.get_static_pad('src').add_probe(gst.PadProbeType.BUFFER, self.schedule_frame)

    def frame_lead(self, pad, info):
        gst = self.gst
        pts = info.get_buffer().pts
        event = pad.get_sticky_event(gst.EventType.SEGMENT, 0)
        if pts == gst.CLOCK_TIME_NONE or event is None:
            return None
        running_time = event.parse_segment().to_running_time(gst.Format.TIME, pts)
        now = self.pipeline.get_current_running_time()
        if running_time == gst.CLOCK_TIME_NONE or now == gst.CLOCK_TIME_NONE:
            return None
        return running_time - now

    def observe_decoded_frame(self, pad, info):
        pts = info.get_buffer().pts
        if pts != self.gst.CLOCK_TIME_NONE:
            self.presentation.start(pts, perf_counter_ns())
        self.decoded_lead = self.frame_lead(pad, info)
        return self.gst.PadProbeReturn.OK

    def set_paired_mode(self, audio, limit_ms, controlling):
        if self.audio is audio and self.controlling and not controlling and self.clocks_match():
            # Refill from the current video position, not the later PCM
            # position. Once video catches up, refill at the pace of audio.
            self.refill_target = audio.get_ts_offset()
        elif self.audio is not audio or controlling:
            self.refill_target = None
        self.paired_limit_ms = limit_ms
        self.controlling = controlling
        if self.audio is not audio:
            self.audio = audio
            self.last_audio_latency = None
            self.next_pcm_pts = None
            pad = audio.get_static_pad('sink')
            pad.add_probe(self.gst.PadProbeType.BUFFER, self.align_control_pcm)
            pad.add_probe(self.gst.PadProbeType.BUFFER, self.schedule_audio)
        self.sink.set_ts_offset(self.applied_offset)

    def align_control_pcm(self, _pad, info):
        # A burst can reset the short RTP jitter clock even when every Opus
        # sample is present. Follow the decoded sample count through a short
        # correction, including one still settling when control is released.
        gst = self.gst
        expected = self.next_pcm_pts
        if not self.controlling and expected is None:
            return gst.PadProbeReturn.OK
        buf = info.get_buffer()
        pts, duration = buf.pts, buf.duration
        self.next_pcm_pts = None
        if pts == gst.CLOCK_TIME_NONE or duration in (0, gst.CLOCK_TIME_NONE):
            return gst.PadProbeReturn.OK
        if expected is not None and not buf.has_flags(gst.BufferFlags.DISCONT):
            delta = pts - expected
            step = min(duration // 20, gst.MSECOND // 2)
            if step < abs(delta) <= PLAYOUT_LATENCY_MS * gst.MSECOND:
                pts = expected + (step if delta > 0 else -step)
                adjusted = buf.copy_deep()
                adjusted.pts = pts
                info.set_buffer(adjusted)
        if self.controlling or pts != buf.pts:
            self.next_pcm_pts = pts + duration
        return gst.PadProbeReturn.OK

    def clocks_match(self):
        # The PCM pad may be blocked for one presentation window. Larger
        # differences mean only one track has jumped into the future.
        return abs(self.scheduled_lead - self.audio_lead) <= SYNC_VIDEO_QUEUE_MS * self.gst.MSECOND

    def schedule_audio(self, pad, info):
        # A video-only jump must not move WASAPI's write position behind
        # its read cursor even though RTP is still flowing.
        gst, audio = self.gst, self.audio
        lead = self.frame_lead(pad, info)
        latency = audio.get_latency()
        if lead is None or latency == gst.CLOCK_TIME_NONE:
            return gst.PadProbeReturn.OK
        self.audio_lead = max(0, lead)
        previous = audio.get_ts_offset()
        offset = self.applied_offset if self.refill_target is None else self.refill_target
        # A video backlog or a switch between immediate display and repair
        # must not advance the audio device's write position.
        limit = (self.control_audio_ms if self.controlling else self.wait_limit_ms) * gst.MSECOND
        if self.controlling or (not self.shared_discontinuity()
                                and abs(self.scheduled_lead - self.audio_lead) > 20 * gst.MSECOND):
            offset = min(0, limit - latency - self.audio_lead)
        # A video-only jump during input must still allow compensation for
        # a change in pipeline latency on the unshifted audio track.
        if not self.clocks_match() and (not self.controlling or self.audio_lead > SYNC_VIDEO_QUEUE_MS * gst.MSECOND):
            # Keep the same origin across buffers. Re-anchoring every buffer
            # would add another full wait after each blocking audio write.
            margin = AUDIO_REORDER_MS * gst.MSECOND
            if -margin <= lead + latency + previous <= limit + margin:
                return gst.PadProbeReturn.OK
            offset = min(0, limit - latency - self.audio_lead)
        if self.last_audio_latency is not None and not self.shared_discontinuity():
            # Pipeline latency can change when the *video* repair budget
            # changes. Keep the effective PCM deadline continuous, then
            # slew by at most 1 ms per block (2 ms when draining on grant).
            effective = previous + self.last_audio_latency
            change = offset + latency - effective
            if abs(change) <= SYNC_VIDEO_QUEUE_MS * gst.MSECOND:
                step = (2 if self.controlling and change < 0 else 1) * gst.MSECOND
                offset = effective + max(-step, min(step, change)) - latency
        # The first preroll buffer may precede latency negotiation. Slewing
        # from zero would leave only 1 ms for the first live block.
        self.last_audio_latency = latency or None
        if offset != previous:
            audio.set_ts_offset(offset)
        return gst.PadProbeReturn.OK

    def shared_discontinuity(self):
        # If both tracks have crossed the entire queue horizon, restore their
        # shared origin immediately instead of spending seconds correcting it.
        return (max(self.audio_lead, self.scheduled_lead) > SYNC_VIDEO_QUEUE_MS * self.gst.MSECOND
                and self.clocks_match())

    def schedule_frame(self, pad, info):
        # Recompute from the original clock so scheduling corrections cannot accumulate.
        offset = 0
        if self.audio is not None:
            # RTP sender reports can move PTS into the future even with a
            # perfectly normal negotiated latency. Bound the actual wait of
            # the newest decoded frame before the decoded queue can overflow.
            latency = self.sink.get_latency()
            if latency != self.gst.CLOCK_TIME_NONE:
                lead = max(0, self.frame_lead(pad, info) or 0, self.decoded_lead or 0)
                self.scheduled_lead = lead
                limit = self.paired_limit_ms
                if self.controlling and limit:
                    # Only in clocked repair, absorb up to one extra frame
                    # when picture timestamps lead PCM by over two frames.
                    excess = (lead - self.audio_lead) // self.gst.MSECOND - 2 * CONTROL_REPAIR_PRESENT_MS
                    limit += max(0, min(CONTROL_REPAIR_PRESENT_MS, excess))
                self.wait_limit_ms = min(limit, self.wait_limit_ms + VIDEO_CLOCK_RESTORE_STEP_MS)
                offset = -max(0, lead + latency - self.wait_limit_ms * self.gst.MSECOND)
                if self.refill_target is not None:
                    # While the queue refills, let audio pace the transition.
                    # Video can still advance to avoid overflowing the queue.
                    audio_offset = self.audio.get_ts_offset()
                    if self.shared_discontinuity() or (self.wait_limit_ms == self.paired_limit_ms
                            and abs(offset - audio_offset) <= self.gst.MSECOND):
                        self.refill_target = None
                    else:
                        self.refill_target = max(offset, audio_offset)
                        offset = min(offset, audio_offset)
        elif not self.sink.get_sync():
            self.wait_limit_ms = 0
        else:
            lead = self.frame_lead(pad, info)
            if lead is not None:
                # Refill gradually after immediate presentation. Restoring the
                # entire clock delay in one frame looks like a freeze on loss.
                self.wait_limit_ms = min(self.paired_limit_ms, self.wait_limit_ms + VIDEO_CLOCK_RESTORE_STEP_MS)
                decoded_lead = self.decoded_lead
                # The dequeued frame can already be old. Use the decoder's current
                # lead as well so the rest of the queue fits before the deadline.
                if decoded_lead is not None:
                    lead = max(lead, decoded_lead)
                self.scheduled_lead = max(0, lead)
                wait = lead + self.sink.get_latency() - self.sink.get_render_delay()
                offset = -max(0, wait - self.wait_limit_ms * self.gst.MSECOND)
        if offset != self.applied_offset:
            self.sink.set_ts_offset(offset)
            self.applied_offset = offset
            if self.audio is not None and not self.controlling and self.shared_discontinuity():
                self.audio.set_ts_offset(offset)
        return self.gst.PadProbeReturn.OK


class RtpFrameRecovery:
    """Allow reference recovery only from a complete independent RTP access unit."""
    def __init__(self):
        self.lock = Lock()
        self.sequence = None
        self.timestamp = None
        self.damaged = False
        self._waiting = False
        self.complete = OrderedDict()

    @property
    def waiting_for_keyframe(self):
        with self.lock:
            return self._waiting

    def packet(self, sequence, timestamp, pts, marker, discontinuity=False):
        with self.lock:
            gap = self.sequence is not None and (discontinuity or sequence != ((self.sequence + 1) & 0xffff))
            started_recovery = gap and not self._waiting
            if gap:
                self._waiting = self.damaged = True
                self.complete.clear()
            elif timestamp != self.timestamp:
                self.damaged = False
            self.sequence, self.timestamp = sequence, timestamp
            if marker and pts is not None and not self.damaged:
                self.complete[pts] = None
                if len(self.complete) > 512:
                    self.complete.popitem(last=False)
            return started_recovery

    def accept(self, pts, keyframe, corrupted=False):
        with self.lock:
            if corrupted:
                self._waiting = True
                return False
            if self._waiting:
                # A depayloader can flag an incomplete IDR as a keyframe if
                # a later slice survived. Require both RTP continuity and its marker.
                if not keyframe or pts not in self.complete:
                    return False
                self._waiting = False
            return True


def plain_stats(source):
    def camel_case(field):
        first, *rest = field.split('-')
        return first + ''.join(word.capitalize() for word in rest)

    result = [{camel_case(key): value for key, value in stat.items()} for stat in source]
    pairs = {stat.get('selectedCandidatePairId') for stat in result if stat.get('type') == 'transport'}
    for stat in result:
        if stat.get('type') == 'candidate-pair' and stat.get('id') in pairs:
            stat['state'] = 'succeeded'
    return result


def stats_fields(structure):
    fields = {}
    for index in range(structure.n_fields()):
        key = structure.nth_field_name(index)
        if key.startswith('gst-'):
            continue
        value = structure.get_value(key)
        if hasattr(value, 'value_nick'):
            value = value.value_nick
        if isinstance(value, (str, int, bool)) or isinstance(value, float) and math.isfinite(value):
            fields[key] = value
    return fields


class SfuPlayout:
    """One Cloudflare subscription. All counters are local to its video jitter buffer."""
    MIN_MS = 70
    MAX_MS = 1000
    SAMPLE_NS = 250_000_000
    COUNTERS = ('num-pushed', 'num-lost', 'num-late', 'rtx-count', 'rtx-success-count')

    def __init__(self):
        self.target_ms = PLAYOUT_LATENCY_MS
        self.rtt_ms = None
        self.previous = None
        self.next_sample = 0
        self.hold_until = 0
        self.last_decrease = 0
        self.last_feedback = 0
        self.last_loss = None
        self.last_rtt = 0
        self.reserve_ms = 0
        self.reserve_decay = 0

    def sample(self, now, jitter):
        if now < self.next_sample:
            return False
        self.next_sample = now + self.SAMPLE_NS
        stats = jitter.get_property('stats')
        counts = tuple(stats.get_value(key) or 0 for key in self.COUNTERS)
        previous = self.previous
        self.previous = (now, jitter, counts)
        before = self.target_ms
        if (not previous or previous[1] is not jitter or now - previous[0] > 2_000_000_000
                or any(a < b for a, b in zip(counts, previous[2]))):
            self.target_ms = PLAYOUT_LATENCY_MS
            self.rtt_ms = None
            self.last_loss = None
            self.last_rtt = stats.get_value('rtx-rtt') or 0
            self.hold_until = self.last_decrease = now
            self.reserve_ms = 0
            return before != self.target_ms

        packets, lost, late, requests, repaired = (a - b for a, b in zip(counts, previous[2]))
        # rtx-rtt is in GstClockTime units. A cached measurement on a clean
        # path must not hold the buffer open indefinitely.
        measured = stats.get_value('rtx-rtt') or 0
        rtt = measured / 1_000_000
        if (repaired or late or (counts[3] > 0 and measured != self.last_rtt)) and 0 < rtt <= 3000:
            self.last_feedback = now
            self.rtt_ms = rtt if self.rtt_ms is None else max(rtt, .75 * self.rtt_ms + .25 * rtt)
        elif now - self.last_feedback > 25_000_000_000:
            self.rtt_ms = None
        self.last_rtt = measured
        if not (packets or lost or late or repaired):
            return False

        jitter_ms = min(60, max(0, (stats.get_value('avg-jitter') or 0) / 1_000_000))
        floor = self.MIN_MS + 3 * jitter_ms
        if lost or late or repaired:
            self.last_loss = now
        # A single late H.265 reference packet can cost an entire GOP. After
        # actual loss, keep one repair opportunity for sparse recurring loss.
        # Duplicate-only NACKs never start or renew this window.
        if self.rtt_ms and self.last_loss is not None and now - self.last_loss < 25_000_000_000:
            floor = max(floor, self.rtt_ms + 55 + 2 * jitter_ms)
        pressure = lost or late or repaired or (requests >= 3 and requests * 50 >= packets)
        if lost or late:
            self.reserve_decay = now + 6_000_000_000
        elif self.reserve_ms and now >= self.reserve_decay:
            # Even a path which still repairs packets may have recovered
            # enough to give back the extra margin for missed deadlines.
            self.reserve_ms = max(0, self.reserve_ms - 20)
            self.reserve_decay = now + 3_000_000_000
        if pressure:
            # Budget one measured round trip plus time for detection and
            # feedback. Grow a second margin only if packets still miss it.
            if self.rtt_ms is None:
                repair = min(500, before + 100) if lost or late else 150
            else:
                repair = self.rtt_ms * 1.18 + 70 + 2 * jitter_ms
                if (lost or late) and before >= repair - 15:
                    self.reserve_ms = min(320, self.reserve_ms + 60)
                repair += self.reserve_ms
            desired = max(floor, repair)
            if lost or late or repair > before - 10:
                self.hold_until = now + 2_500_000_000
        else:
            desired = floor
        desired = min(self.MAX_MS, 10 * math.ceil(desired / 10))
        if desired > before:
            self.target_ms = min(desired, before + 180)
        elif now >= self.hold_until and now - self.last_decrease >= 500_000_000:
            self.last_decrease = now
            self.reserve_ms = max(0, self.reserve_ms - 20)
            self.target_ms = max(desired, before - 20)
        return self.target_ms != before


class Receiver:
    sfu_playout = None
    audio_red_offered = False
    audio_red_recovered = 0
    native_lowdelay = False
    feedback_timer = None
    audio_input_queue = None
    viewing_repair = False
    control_rtp_repair = False
    repair_until = 0
    retry_backoff_until = 0
    repair_counters = None

    def __init__(self, options, emit, failure, *, audio_sink=None):
        self.glib, self.gst, self.rtp, self.sdp, self.webrtc = load_gstreamer()
        import gi
        gi.require_version('GstVideo', '1.0')
        from gi.repository import GstVideo
        self.video_overlay = GstVideo.VideoOverlay
        self.video_force_key_unit = GstVideo.video_event_new_upstream_force_key_unit
        self.emit = emit
        self.failure = failure
        self.audio_sink = audio_sink
        owner = int(options['window'])
        if not 0 < owner < 2 ** 64:
            raise ValueError('Invalid receiver window')

        self.catalog = DecoderCatalog(lambda name: self.gst.ElementFactory.find(name) is not None)
        self.codecs = self.catalog.codecs()
        for codec in self.codecs:
            for name in self.catalog.decoders(codec):
                rank = self.gst.Rank.PRIMARY + (100 if name.startswith('d3d11') else 50)
                self.gst.ElementFactory.find(name).set_rank(rank)

        self.pipeline = self.gst.Pipeline.new('babagan-screen-receiver')
        self.peer = self.make('webrtcbin')
        self.peer.set_property('bundle-policy', self.webrtc.WebRTCBundlePolicy.MAX_BUNDLE)
        if options.get('cloudflareSfu') is True:
            self.sfu_playout = SfuPlayout()
        self.peer.set_property('latency', PLAYOUT_LATENCY_MS)
        self.peer.set_property('ice-transport-policy',
                               self.webrtc.WebRTCICETransportPolicy.RELAY if options['policy'] == 'relay'
                               else self.webrtc.WebRTCICETransportPolicy.ALL)
        self.configure_servers(options.get('iceServers', []), options.get('physicalAddresses'))
        self.peer.connect('on-ice-candidate', self.on_candidate)
        for name in ('connection-state', 'ice-connection-state', 'ice-gathering-state'):
            self.peer.connect('notify::' + name, lambda *_: self.glib.idle_add(self.publish_state))
        self.peer.connect('pad-added', self.on_pad_added)
        self.peer.connect('on-data-channel', lambda _, channel: channel.close())
        rtpbin = self.peer.get_by_name('rtpbin')
        # Reject implausible inter-stream corrections from sender reports
        # before either jitter buffer retimes a live track (default up to 3 s).
        rtpbin.set_property('max-ts-offset', AUDIO_REORDER_MS * self.gst.MSECOND)
        rtpbin.connect('new-jitterbuffer', self.on_jitterbuffer)
        self.fec_offered = False
        self.fec_decoder = None
        self.peer.connect('deep-element-added', self.on_aux_receiver_added)

        self.channels = {}
        self.video = None
        self.video_input_queue = None
        self.video_output_queue = None
        self.video_clock = None
        self.audio = None
        self.audio_decoder = None
        self.audio_output = None
        self.audio_ssrc = None
        self.video_decoder = None
        self.keyframe_retry = None
        self.last_keyframe_request_ns = None
        self.video_transceiver = None
        self.video_ssrc = None
        self.video_nack = False
        self.decoded_frames = 0
        self.frame_size = None
        self.decode_timing = FrameTiming()
        self.video_frames = VideoFrameTiming()
        self.video_recovery = RtpFrameRecovery()
        self.jitter = {}
        self.interactive_playout = False
        self.remote_control_active = False
        self.visible = False
        self.selected = False
        self.volume = 1.0
        self.last_state = None
        self.rendered_before_visible = 0
        self.rendered_while_visible = 0
        self.sampled_rendered = 0
        self.playback_timing = PlaybackTiming()
        self.cursor_tracking = False
        self.last_cursor_timestamp = None

        self.bus = self.pipeline.get_bus()
        self.bus.add_signal_watch()
        self.bus.connect('message::error', self.pipeline_error)
        self.bus.connect('message::latency', lambda *_: self.recalculate_latency())
        self.window = ReceiverWindow(owner, lambda: self.glib.idle_add(
            self.failure, 'Could not move the native video surface'))
        if self.pipeline.set_state(self.gst.State.PLAYING) == self.gst.StateChangeReturn.FAILURE:
            self.window.close()
            raise RuntimeError('GStreamer receiver could not start')
        self.playback_sampling = self.glib.timeout_add(16, self.sample_playback)

    def make(self, name):
        element = self.gst.ElementFactory.make(name)
        if element is None:
            raise RuntimeError('Missing GStreamer element ' + name)
        self.pipeline.add(element)
        return element

    def configure_servers(self, servers, allowed_ips=None):
        self.trusted_local_ips = configure_ice_servers(self.peer, servers, allowed_ips)

    def on_candidate(self, _peer, index, candidate):
        if candidate and should_publish_local_candidate(candidate, self.trusted_local_ips):
            self.glib.idle_add(lambda: self.emit('candidate', candidate={'sdpMLineIndex': index, 'candidate': candidate}))

    def publish_state(self):
        state = tuple(self.peer.get_property(name).value_nick for name in (
            'connection-state', 'ice-connection-state', 'ice-gathering-state'))
        if self.last_state != state:
            self.emit('state', connection=state[0], ice=state[1], gathering=state[2])
            if state[2] == 'complete' and (self.last_state is None or self.last_state[2] != 'complete'):
                self.emit('candidate', candidate=None)
            self.last_state = state
        return False

    def promise(self, action, *args, extract=None):
        promise = self.gst.Promise.new()
        self.peer.emit(action, *args, promise)
        if promise.wait() != self.gst.PromiseResult.REPLIED:
            raise RuntimeError('GStreamer ' + action + ' did not complete')
        reply = promise.get_reply()
        if reply is not None and reply.has_field('error'):
            raise RuntimeError('GStreamer ' + action + ' was rejected')
        # The structure and the boxed SDP in it belong to the promise.
        return extract(reply) if extract is not None else None

    def description(self, action, sdp_type, text):
        if not isinstance(text, str) or not 1 <= len(text) <= 65_536:
            raise ValueError('Invalid receiver SDP')
        status, message = self.sdp.SDPMessage.new_from_text(text)
        if status != self.sdp.SDPResult.OK:
            raise ValueError('Invalid receiver SDP text')
        if sdp_type == self.webrtc.WebRTCSDPType.OFFER:
            self.audio_red_offered = (self.sfu_playout is None and has_opus_red(text, offer=True)
                                      and self.gst.ElementFactory.find('rtpreddec') is not None)
            self.fec_offered = rs_fec.has_fec(text) and self.gst.ElementFactory.find(rs_fec.ELEMENT) is not None
            self.configure_video_preferences(message)
        self.promise(action, self.webrtc.WebRTCSessionDescription.new(sdp_type, message))

    def configure_video_preferences(self, message):
        for index in range(message.medias_len()):
            media = message.get_media(index)
            if media.get_media() != 'video':
                continue
            allowed = self.gst.Caps.new_empty()
            payloads, retransmission = set(), []
            extension_caps = self.gst.Caps.new_empty_simple('application/x-rtp')
            message.attributes_to_caps(extension_caps)
            media.attributes_to_caps(extension_caps)
            extensions = extension_caps.get_structure(0)
            twcc = [key for index in range(extensions.n_fields())
                    if (key := extensions.nth_field_name(index)).startswith('extmap-')
                    and extensions.get_value(key) == TWCC_URI]
            for i in range(media.formats_len()):
                fmt = media.get_format(i)
                if not fmt.isascii() or not fmt.isdecimal() or int(fmt) > 127:
                    continue
                caps = media.get_caps_from_media(int(fmt))
                if caps is None or caps.is_empty():
                    continue
                structure = caps.get_structure(0).copy()
                structure.set_name('application/x-rtp')
                codec = (structure.get_string('encoding-name') or '').upper()
                if codec in self.codecs:
                    for extension in twcc:
                        structure.set_value(extension, TWCC_URI)
                    payloads.add(fmt)
                    allowed.append_structure(structure)
                elif codec == 'RTX':
                    retransmission.append(structure)
            if not payloads:
                raise ValueError('The offer has no available native video decoder')
            for structure in retransmission:
                if str(structure.get_value('apt')) in payloads:
                    allowed.append_structure(structure)
            if self.fec_offered and (caps := media.get_caps_from_media(rs_fec.FEC_PAYLOAD)) and not caps.is_empty():
                structure = caps.get_structure(0).copy()
                structure.set_name('application/x-rtp')
                for extension in twcc:
                    structure.set_value(extension, TWCC_URI)
                allowed.append_structure(structure)
            if self.video_transceiver is None:
                self.video_transceiver = self.peer.emit('add-transceiver',
                    self.webrtc.WebRTCRTPTransceiverDirection.RECVONLY, allowed)
            else:
                self.video_transceiver.set_property('codec-preferences', allowed)
            self.video_transceiver.set_property('do-nack', True)
            return
        raise ValueError('The offer has no video track')

    def on_aux_receiver_added(self, _peer, _parent, element):
        if self.audio_red_offered and (factory := element.get_factory()) and factory.get_name() == 'rtpreddec':
            flag = self.gst.BufferFlags(int(self.rtp.RTPBufferFlags.REDUNDANT))
            element.get_static_pad('src').add_probe(self.gst.PadProbeType.BUFFER, self.restore_opus, flag)
            return
        if not self.fec_offered or self.fec_decoder is not None or not isinstance(element, self.gst.Bin):
            return
        if not any(child.get_factory() and child.get_factory().get_name() == 'rtprtxreceive'
                   for child in element.children):
            return
        source = element.get_static_pad('src_0')
        if not isinstance(source, self.gst.GhostPad) or (original := source.get_target()) is None:
            return
        # GStreamer 1.28 exposes the RTX/RED receive bin before linking it.
        # Repair after TWCC has recorded wire arrivals and before SSRC demux and jitter buffering.
        decoder = self.gst.ElementFactory.make(rs_fec.ELEMENT)
        decoder.set_property('decode', True)
        decoder.set_property('enabled', True)
        element.add(decoder)
        sink = decoder.get_static_pad('sink')
        if (source.set_target(None) and original.link(sink) == self.gst.PadLinkReturn.OK
                and source.set_target(decoder.get_static_pad('src')) and decoder.sync_state_with_parent()):
            self.fec_decoder = decoder
            decoder.connect('notify::prefer-fec-grace', lambda *_: self.glib.idle_add(self.configure_fec_rtx))
            return
        if original.is_linked():
            original.unlink(sink)
        source.set_target(original)
        decoder.set_state(self.gst.State.NULL)
        element.remove(decoder)

    def restore_opus(self, _pad, info, redundant):
        # 1.28's rtpstorage consumes buffers marked REDUNDANT. rtpreddec has
        # already reconstructed the missing Opus sequence and sample timestamp.
        # Let the regular jitter buffer decide whether it is still in time.
        buf = info.get_buffer()
        if (buf.has_flags(redundant) and buf.get_size() >= 12 and buf.extract_dup(1, 1)[0] & 127 == 111
                and (self.audio_ssrc is None or int.from_bytes(buf.extract_dup(8, 4), 'big') == self.audio_ssrc)):
            restored = buf.copy_deep()
            restored.unset_flags(redundant)
            info.set_buffer(restored)
            self.audio_red_recovered += 1
        return self.gst.PadProbeReturn.OK

    def on_pad_added(self, _peer, pad):
        caps = pad.get_current_caps()
        if not caps or caps.is_empty():
            return
        caps = caps.get_structure(0)
        media, codec = caps.get_string('media'), (caps.get_string('encoding-name') or '').upper()
        try:
            if media == 'video' and codec in self.codecs and self.video is None:
                self.attach_video(pad, codec, caps)
            if media == 'audio' and codec == 'OPUS' and self.audio is None:
                self.audio_ssrc = caps.get_value('ssrc')
                self.attach_audio(pad)
        except (RuntimeError, self.glib.Error) as error:
            self.glib.idle_add(self.failure, str(error))

    def attach_video(self, pad, codec, caps):
        self.video_ssrc = caps.get_value('ssrc')
        self.video_nack = caps.get_value('rtcp-fb-nack') is True
        self.video = self.make('d3d11videosink')
        self.video.set_property('enable-navigation-events', False)
        self.video.set_property('force-aspect-ratio', True)
        self.video.set_property('enable-last-sample', True)
        self.video.set_property('max-lateness', 25 * self.gst.MSECOND)
        self.video_overlay.set_window_handle(self.video, self.window.hwnd)
        self.video_input_queue = self.make('queue')
        self.video_output_queue = self.make('queue')
        self.video_output_queue.set_property('max-size-bytes', 0)
        if not self.video_output_queue.link(self.video):
            raise RuntimeError('Could not link the native video output queue')
        self.configure_video_playout()
        self.video_input_queue.get_static_pad('src').add_probe(self.gst.PadProbeType.EVENT_UPSTREAM,
                                                              self.track_keyframe_request)
        decoder = self.make('decodebin')
        decoder.connect('element-added', self.on_decoder_element)
        decoder.connect('pad-added', lambda _, source: self.link_pad(source, self.video_output_queue))
        depay_chain = [self.make(name) for name in self.catalog.chain(codec)]
        depayloader = depay_chain[0]
        for prop in ('request-keyframe', 'wait-for-keyframe'):
            if depayloader.find_property(prop) is not None:
                depayloader.set_property(prop, True)
        if codec in ('H264', 'H265'):
            # H.26x depayloaders only wait for a keyframe in access-unit mode.
            aligned = self.make('capsfilter')
            aligned.set_property('caps', self.gst.Caps.from_string(f'video/x-{codec.lower()},alignment=au'))
            depay_chain.insert(1, aligned)
        if codec == 'AV1':
            # Send complete frames from av1parse to decodebin. Passing OBUs
            # through a second parser can discard the RTP PTS on fragmented frames.
            aligned = self.make('capsfilter')
            aligned.set_property('caps', self.gst.Caps.from_string('video/x-av1,alignment=frame,stream-format=obu-stream'))
            depay_chain.append(aligned)
            # GstAutoplugSelectResult: SKIP a second parser, TRY the available decoders.
            decoder.connect('autoplug-select', lambda _bin, _pad, _caps, factory: 2
                            if 'Parser' in (factory.get_metadata('klass') or '') else 0)
        chain = [self.video_input_queue, *depay_chain, decoder]
        self.link_track(pad, chain, (self.video_output_queue, self.video))

    def on_decoder_element(self, _bin, element):
        factory = element.get_factory()
        if factory is None or 'Decoder/Video' not in (factory.get_metadata('klass') or ''):
            return
        self.video_decoder = factory.get_name()
        if element.find_property('discard-corrupted-frames') is not None:
            element.set_property('discard-corrupted-frames', True)
        element.get_static_pad('sink').add_probe(self.gst.PadProbeType.BUFFER, self.measure_decode, True)
        element.get_static_pad('src').add_probe(self.gst.PadProbeType.BUFFER, self.measure_decode, False)

    def measure_decode(self, pad, info, entering):
        buffer = info.get_buffer()
        pts = buffer.pts
        now = perf_counter_ns()
        if entering:
            flags = buffer.get_flags()
            keyframe = not bool(flags & self.gst.BufferFlags.DELTA_UNIT)
            corrupted = bool(flags & self.gst.BufferFlags.CORRUPTED)
            if not self.video_recovery.accept(pts, keyframe, corrupted):
                if corrupted:
                    self.glib.idle_add(self.start_keyframe_retry, True)
                return self.gst.PadProbeReturn.DROP
            if pts != self.gst.CLOCK_TIME_NONE:
                self.video_frames.complete(pts)
            if keyframe:
                self.glib.idle_add(self.stop_keyframe_retry)
            self.decode_timing.start(pts, now)
        else:
            self.decode_timing.finish(pts, now)
            self.decoded_frames += 1
            caps = pad.get_current_caps()
            if caps is not None and not caps.is_empty():
                shape = caps.get_structure(0)
                size = shape.get_value('width'), shape.get_value('height')
                if size != self.frame_size:
                    self.frame_size = size
                    self.glib.idle_add(lambda: self.emit('video', width=size[0], height=size[1]))
        return self.gst.PadProbeReturn.OK

    def track_keyframe_request(self, _pad, info):
        structure = info.get_event().get_structure()
        if structure is not None and structure.get_name() == 'GstForceKeyUnit':
            self.last_keyframe_request_ns = perf_counter_ns()
            self.glib.idle_add(self.start_keyframe_retry)
        return self.gst.PadProbeReturn.OK

    def start_keyframe_retry(self, immediate=False):
        # A loss can also damage the first requested keyframe. Retry the PLI
        # at a bounded rate while the depayloader is waiting for recovery.
        if self.keyframe_retry is None:
            if immediate and self.video_recovery.waiting_for_keyframe:
                self.retry_keyframe()
            self.keyframe_retry = self.glib.timeout_add(VIEW_KEYFRAME_RETRY_MS, self.retry_keyframe)
        return False

    def retry_keyframe(self):
        now = perf_counter_ns()
        last = self.last_keyframe_request_ns
        interval = VIEW_KEYFRAME_RETRY_MS if self.viewing_repair or self.control_rtp_repair else KEYFRAME_RETRY_MS
        if last is not None and now - last < interval * self.gst.MSECOND:
            return True
        self.last_keyframe_request_ns = now
        event = self.video_force_key_unit(self.gst.CLOCK_TIME_NONE, True, 0)
        self.video_input_queue.get_static_pad('sink').push_event(event)
        return True

    def stop_keyframe_retry(self, force=False):
        if self.keyframe_retry is not None and (force or not self.video_recovery.waiting_for_keyframe):
            self.glib.source_remove(self.keyframe_retry)
            self.keyframe_retry = None
        return False

    def attach_audio(self, pad):
        self.audio = self.make('volume')
        self.apply_volume()
        sink_name = self.audio_sink or ('wasapi2sink' if self.gst.ElementFactory.find('wasapi2sink') else 'wasapisink')
        self.audio_output = self.make(sink_name)
        self.audio_output.set_property('enable-last-sample', True)
        self.audio_output.set_property('sync', True)
        self.audio_input_queue = self.make('queue')
        self.gst.util_set_object_arg(self.audio_input_queue, 'leaky', 'downstream')
        self.audio_queue_overruns = 0
        self.audio_input_queue.connect('overrun', self.on_audio_overrun)
        self.audio_decoder = self.make('opusdec')
        self.audio_decoder.set_property('plc', True)
        # The project GPU sender uses restricted-lowdelay Opus. Its missing
        # packets are restored before the decoder. Other senders can still
        # carry Opus in-band FEC, including browsers offering RED.
        self.native_lowdelay = self.audio_red_offered and self.fec_offered
        self.audio_decoder.set_property('use-inband-fec', not self.native_lowdelay)
        # Audio may arrive after a video-only session entered immediate mode.
        self.configure_video_playout()
        self.link_track(pad, [self.audio_input_queue, self.make('rtpopusdepay'), self.audio_decoder,
                              self.make('audioconvert'), self.make('audioresample'), self.audio, self.audio_output])

    def on_audio_overrun(self, _queue):
        self.audio_queue_overruns += 1

    def link_pad(self, pad, sink):
        if pad.link(sink.get_static_pad('sink')) != self.gst.PadLinkReturn.OK:
            self.glib.idle_add(self.failure, 'Could not link the incoming screen media')

    def link_track(self, pad, chain, tail=()):
        for left, right in zip(chain, chain[1:]):
            if not left.link(right):
                raise RuntimeError('Could not build the native screen playback pipeline')
        for element in reversed([*chain, *tail]):
            if not element.sync_state_with_parent():
                raise RuntimeError('Could not start the native screen playback pipeline')
        self.link_pad(pad, chain[0])
        self.glib.idle_add(self.recalculate_latency)

    def recalculate_latency(self):
        self.pipeline.recalculate_latency()
        self.configure_audio_playout()
        return False

    def on_jitterbuffer(self, rtpbin, jitterbuffer, session_index, ssrc):
        # A marker can arrive ahead of other packets in its frame. Batch TWCC
        # reports on the receive clock so more reordered packets can be acknowledged.
        session = rtpbin.emit('get-internal-session', session_index)
        interval = TWCC_FEEDBACK_INTERVAL_MS * self.gst.MSECOND
        if session is not None:
            # Before the first rate samples, the default 64 kbps RTP estimate
            # can delay RTCP feedback for seconds. Seed only the receiver's
            # report scheduler, once for the bundle. Keep media pacing intact.
            if not self.sfu_playout and not self.jitter and session.get_property('bandwidth') == 0:
                session.set_property('bandwidth', float(INITIAL_PROBE_BITRATE))

                def restore_bandwidth():
                    self.feedback_timer = None
                    if session.get_property('bandwidth') == INITIAL_PROBE_BITRATE:
                        session.set_property('bandwidth', 0.0)
                    return False

                self.feedback_timer = self.glib.timeout_add(RTCP_STARTUP_MS, restore_bandwidth)
            if session.get_property('twcc-feedback-interval') != interval:
                session.set_property('twcc-feedback-interval', interval)
            # AVPF can defer a NACK until the next regular RTCP report.
            # Keep that report within the repair horizon even on a new link.
            report_interval = RTCP_REPORT_INTERVAL_MS * self.gst.MSECOND
            if session.get_property('rtcp-min-interval') > report_interval:
                session.set_property('rtcp-min-interval', report_interval)
        timing = FrameTiming()
        self.jitter[ssrc] = jitterbuffer, timing
        for side, entering in (('sink', True), ('src', False)):
            jitterbuffer.get_static_pad(side).add_probe(self.gst.PadProbeType.BUFFER, self.measure_jitter,
                                                        timing, ssrc, entering)
        if ssrc == self.video_ssrc or ssrc == getattr(self, 'audio_ssrc', None):
            self.glib.idle_add(self.configure_video_playout)

    def paired_latency(self):
        if self.interactive_playout:
            return CONTROL_REORDER_MS
        if self.remote_control_active:
            return CONTROL_REPAIR_MS
        return PLAYOUT_LATENCY_MS

    def configure_audio_playout(self):
        limit = MAX_REPAIR_CLOCK_WAIT_MS if self.viewing_repair else MAX_VIDEO_CLOCK_WAIT_MS
        if self.sfu_playout:
            limit = self.sfu_playout.target_ms + 15
        # A clocked sink can hold the streaming thread for the whole paired
        # wait. Leave room for a burst released by the Opus jitter buffer too.
        # This is a ceiling, not a prefill. Keep it through repair transitions.
        if self.audio_input_queue is not None:
            capacity = max(MAX_REPAIR_CLOCK_WAIT_MS, limit) + PLAYOUT_LATENCY_MS
            self.audio_input_queue.set_property('max-size-time', capacity * self.gst.MSECOND)
        if self.video_clock is None:
            return
        if self.audio_output is None:
            self.video_clock.paired_limit_ms = limit
            return
        if self.remote_control_active:
            limit = 0 if self.interactive_playout else CONTROL_REPAIR_PRESENT_MS
        self.video_clock.control_audio_ms = CONTROL_RED_AUDIO_MS if self.native_lowdelay else CONTROL_AUDIO_PRESENT_MS
        self.video_clock.set_paired_mode(self.audio_output, limit, self.remote_control_active)

    def configure_video_playout(self):
        if self.video is None or self.video_input_queue is None or self.video_output_queue is None:
            self.configure_audio_playout()
            return False
        # A synced video sink would turn the RTX repair budget into a delay
        # on every decoded frame, even on a healthy link with no missing RTP.
        immediate = self.interactive_playout
        # Complete frames present on arrival in immediate mode. Reserve extra
        # time only for RTP gap repair and limit the queue ahead of the decoder.
        entry = self.jitter.get(self.video_ssrc)
        if entry is not None:
            jitterbuffer, _ = entry
            if self.video_nack:
                # The bundled webrtcbin can leave RTX disabled when the SSRC
                # is first mapped. Apply the negotiated video feedback here.
                jitterbuffer.set_property('do-retransmission', True)
                # Screen frames arrive in bursts. Request observed sequence
                # gaps without predicting a missing packet between frames.
                jitterbuffer.set_property('rtx-next-seqnum', False)
            # Bound stale RTP if the decoder itself cannot keep up.
            jitterbuffer.set_property('drop-on-latency', True)
            self.configure_fec_rtx(recalculate=False)
        input_ms = INTERACTIVE_VIDEO_QUEUE_MS if immediate else self.paired_latency()
        self.video_input_queue.set_property('max-size-time', input_ms * self.gst.MSECOND)
        # Clocked playback needs room for frames whose presentation time is
        # still ahead. On overload, discard old decoded frames so a blocked
        # display cannot back up the decoder and RTP receiver.
        queue_ms = SYNC_VIDEO_QUEUE_MS
        frames = SYNC_VIDEO_QUEUE_FRAMES
        if self.sfu_playout:
            queue_ms = max(queue_ms, self.sfu_playout.target_ms + 60)
            frames = max(frames, math.ceil(queue_ms * 60 / 1000) + 1)
        self.video_output_queue.set_property('max-size-buffers', 1 if immediate else frames)
        self.video_output_queue.set_property('max-size-time', 0 if immediate else queue_ms * self.gst.MSECOND)
        self.gst.util_set_object_arg(self.video_output_queue, 'leaky', 'downstream')
        if self.video_clock is None:
            self.video_clock = VideoPlayoutClock(self.gst, self.pipeline, self.video_output_queue, self.video)
        # A repaired frame may arrive after its normal interactive deadline.
        # Allow that existing repair margin when deciding whether to drop it.
        late_ms = 25 if self.remote_control_active else VIEW_LATE_MS
        if self.audio_output is not None and self.remote_control_active and not immediate:
            late_ms += VIEW_REPAIR_MS - CONTROL_REPAIR_PRESENT_MS
        # A near-immediate sink deadline is not a decoder throughput limit.
        # Upstream QoS can discard otherwise complete 60 fps decoder input.
        # The leaky decoded queue and the sink still discard stale output.
        if self.sfu_playout:
            late_ms = 60
        self.video.set_property('qos', not self.remote_control_active and not self.sfu_playout)
        self.video.set_property('max-lateness', late_ms * self.gst.MSECOND)
        self.video.set_property('sync', not immediate)
        self.configure_audio_playout()
        self.glib.idle_add(self.recalculate_latency)
        return False

    def sample_repair(self, now):
        # A burst reaches the local jitter buffer several feedback windows
        # before the sender can increase parity. Count actual repair requests
        # here and hold a single deadline across sparse/dense FEC transitions.
        entry = self.jitter.get(self.video_ssrc)
        if not self.video_nack or entry is None:
            self.repair_counters = None
            self.repair_until = self.retry_backoff_until = 0
            return
        previous = self.repair_counters
        if previous and now - previous[0] < REPAIR_SAMPLE_NS:
            return
        stats = entry[0].get_property('stats')
        pushed, lost, retries = (stats.get_value(key) or 0 for key in ('num-pushed', 'num-lost', 'rtx-count'))
        self.repair_counters = (now, entry[0], pushed, lost, retries)
        held = bool(self.repair_until)
        backed_off = bool(self.retry_backoff_until)
        if (previous and previous[1] is entry[0] and now - previous[0] <= 1_000_000_000
                and pushed >= previous[2] and lost >= previous[3] and retries >= previous[4]):
            packets = pushed - previous[2]
            requests = retries - previous[4]
            missing = lost - previous[3]
            if missing or (requests >= 4 and requests * 20 >= packets):
                self.repair_until = now + REPAIR_HOLD_NS
            # A quarter of packets still missing *after* FEC/RTX and more
            # requests than deliveries: retries compete with the next IDR.
            if missing >= 20 and 3 * missing >= packets and requests > packets:
                self.retry_backoff_until = now + RETRY_BACKOFF_NS
        else:
            self.repair_until = self.retry_backoff_until = 0
        if now >= self.repair_until:
            self.repair_until = 0
        if now >= self.retry_backoff_until:
            self.retry_backoff_until = 0
        if held != bool(self.repair_until) or backed_off != bool(self.retry_backoff_until):
            self.configure_fec_rtx()

    def configure_fec_rtx(self, recalculate=True):
        entry = self.jitter.get(self.video_ssrc)
        if entry is None:
            return False
        dense = self.fec_decoder is not None and self.fec_decoder.get_property('prefer-fec-grace')
        # Leave time for a retransmission on confirmed loss in both modes.
        # Only passive viewing extends the presentation wait as well.
        loss_repair = bool((dense or self.repair_until) and self.video_nack)
        self.viewing_repair = loss_repair and not self.remote_control_active
        self.control_rtp_repair = loss_repair and self.remote_control_active
        repair = self.interactive_playout or (self.video_nack and (self.remote_control_active or dense))
        jitter = entry[0]
        latency = INTERACTIVE_VIDEO_REPAIR_MS if repair else PLAYOUT_LATENCY_MS
        if loss_repair:
            latency = VIEW_REPAIR_MS
        elif self.audio_output is not None:
            latency = self.paired_latency()
        if self.sfu_playout:
            latency = self.sfu_playout.target_ms
            self.viewing_repair = latency > PLAYOUT_LATENCY_MS
        changed = jitter.get_property('latency') != latency
        if changed:
            jitter.set_property('latency', latency)
        audio_entry = self.jitter.get(getattr(self, 'audio_ssrc', None))
        if self.audio_output is not None and audio_entry is not None:
            audio_jitter = audio_entry[0]
            audio_jitter.set_property('do-lost', True)
            # A hard cap here can discard a pending loss event or repaired
            # packet and leave a PCM hole. Keep the original loss deadline
            # and let the bounded, leaky audio input queue handle overload.
            audio_jitter.set_property('drop-on-latency', False)
            audio_limit = AUDIO_REORDER_MS if self.sfu_playout else PLAYOUT_LATENCY_MS
            if self.remote_control_active:
                audio_limit = CONTROL_REORDER_MS
            audio_latency = min(latency, audio_limit)
            if audio_jitter.get_property('latency') != audio_latency:
                audio_jitter.set_property('latency', audio_latency)
                changed = True
        if self.sfu_playout and self.video_nack:
            # Allow reordering within a frame. A lost request gets another
            # chance without waiting a second full RTT on high-delay paths.
            jitter.set_property('rtx-delay', min(22, max(6, latency // 16)))
            jitter.set_property('rtx-delay-reorder', 16)
            jitter.set_property('rtx-retry-timeout', min(160, max(30, latency // 3)))
            jitter.set_property('rtx-max-retries', 3)
        elif self.fec_decoder is not None or self.video_nack:
            # Allow FEC time to arrive only when it is actually active.
            jitter.set_property('rtx-delay', rs_fec.REPAIR_GRACE_MS if dense else -1)
            jitter.set_property('rtx-delay-reorder', rs_fec.REPAIR_REORDER_PACKETS if dense else 3)
            # A second full RTT can miss the repair deadline if the first RTX
            # is also lost. Retry sooner only where another response can fit.
            rtt = jitter.get_property('stats').get_value('rtx-rtt') if loss_repair else None
            early = (isinstance(rtt, int) and 50 * self.gst.MSECOND <= rtt
                     < (latency - rs_fec.REPAIR_GRACE_MS - LOSS_RETRY_MS) * self.gst.MSECOND)
            # The first dense block often predates the first measured RTX RTT.
            # Don't wait until the next FEC transition to protect this burst.
            if loss_repair and self.retry_backoff_until:
                retry, attempts = -1, 1
            elif loss_repair and (not rtt or 45 * self.gst.MSECOND <= rtt < 165 * self.gst.MSECOND):
                retry, attempts = VIEW_RETRY_MS, 5
            else:
                retry, attempts = (LOSS_RETRY_MS, 3) if early else (-1, -1)
            jitter.set_property('rtx-retry-timeout', retry)
            jitter.set_property('rtx-max-retries', attempts)
        if recalculate and changed:
            self.recalculate_latency()
        return False

    def measure_jitter(self, _pad, info, timing, ssrc, entering):
        buffer = info.get_buffer()
        ok, packet = self.rtp.RTPBuffer.map(buffer, self.gst.MapFlags.READ)
        if ok:
            stamp, marker, sequence = packet.get_timestamp(), packet.get_marker(), packet.get_seq()
            packet.unmap()
            if entering:
                now = perf_counter_ns()
                timing.start(stamp, now)
                if ssrc == self.video_ssrc:
                    self.video_frames.packet(stamp, sequence, now)
            else:
                if marker:
                    timing.finish(stamp, perf_counter_ns())
                if ssrc == self.video_ssrc:
                    discontinuity = buffer.has_flags(self.gst.BufferFlags.DISCONT)
                    pts = buffer.pts if buffer.pts != self.gst.CLOCK_TIME_NONE else None
                    if self.video_recovery.packet(sequence, stamp, pts, marker, discontinuity):
                        self.glib.idle_add(self.start_keyframe_retry, True)
                    if marker and pts is not None:
                        self.video_frames.marker(stamp, pts)
        return self.gst.PadProbeReturn.OK

    def sample_playback(self):
        # A viewer cannot select a surface until the first frame is decoded.
        # Start protection during that first keyframe and keep it on while
        # temporary TURN playback hides the SFU surface.
        if self.sfu_playout and self.video is not None:
            entry = self.jitter.get(self.video_ssrc)
            if entry and self.sfu_playout.sample(perf_counter_ns(), entry[0]):
                self.configure_video_playout()
        if not self.visible or self.video is None:
            return True
        if not self.sfu_playout:
            self.sample_repair(perf_counter_ns())
        rendered = self.video.get_property('stats').get_value('rendered')
        progress = rendered - self.sampled_rendered
        if progress > 0:
            self.sampled_rendered = rendered
            self.playback_timing.rendered(perf_counter_ns(), progress)
        if rendered > self.rendered_before_visible and (progress > 0 or
                (self.cursor_tracking and self.last_cursor_timestamp is None)):
            sample = self.video.get_property('last-sample')
            # Match a genuinely presented sample to the decoded queue input.
            # A dropped picture has no endpoint. Polling resolution is 16 ms.
            if sample is not None and progress > 0 and self.video_clock is not None:
                self.video_clock.presentation.finish(sample.get_buffer().pts, perf_counter_ns())
            if not self.cursor_tracking:
                return True
            timestamp = self.video_frames.timestamp(sample.get_buffer().pts) if sample is not None else None
            if timestamp is not None and timestamp != self.last_cursor_timestamp:
                self.last_cursor_timestamp = timestamp
                self.emit('presented-frame', rtpTimestamp=timestamp)
        return True

    def stats(self):
        def collect(reply):
            if reply is None:
                return []
            return [stats_fields(value) for i in range(reply.n_fields())
                    if isinstance(value := reply.get_value(reply.nth_field_name(i)), self.gst.Structure)]

        report = plain_stats(self.promise('get-stats', None, extract=collect))
        if self.audio_ssrc is not None and self.audio_decoder is not None:
            audio = next((stat for stat in report if stat.get('type') == 'inbound-rtp'
                          and stat.get('ssrc') == self.audio_ssrc), None)
            if audio is not None:
                audio['nativeAudioQueueOverruns'] = self.audio_queue_overruns
                if self.audio_red_offered:
                    audio['nativeAudioRecoveredPackets'] = self.audio_red_recovered
                concealed = self.audio_decoder.get_property('stats').get_value('plc-duration')
                if concealed is not None:
                    audio['nativeAudioConcealedMs'] = concealed / self.gst.MSECOND
                entry = self.jitter.get(self.audio_ssrc)
                if entry is not None:
                    jitter_stats = entry[0].get_property('stats')
                    audio['nativeAudioLatePackets'] = jitter_stats.get_value('num-late')
                    audio['nativeAudioUnrecoveredPackets'] = jitter_stats.get_value('num-lost')
        if self.video is None:
            return report
        rendered = self.video.get_property('stats')
        video = next((stat for stat in report if stat.get('type') == 'inbound-rtp'
                      and stat.get('ssrc') == self.video_ssrc), None)
        if video is None:
            return report
        jitter = self.jitter.get(self.video_ssrc)
        video.update(kind='video', framesDecoded=self.decoded_frames,
                     decoderImplementation=self.video_decoder,
                     totalDecodeTime=self.decode_timing.seconds, decodeTimeSamples=self.decode_timing.count,
                     powerEfficientDecoder=bool(self.video_decoder and self.video_decoder.startswith('d3d11')),
                     framesDropped=rendered.get_value('dropped'),
                     freezeCount=self.playback_timing.freezes, totalFreezesDuration=self.playback_timing.freeze_seconds,
                     framesRendered=self.rendered_while_visible +
                     (max(0, rendered.get_value('rendered') - self.rendered_before_visible) if self.visible else 0))
        video.update(self.video_frames.stats())
        if self.video_clock is not None:
            timing = self.video_clock.presentation
            video.update(totalPresentationWait=timing.seconds, presentationSamples=timing.count)
        if self.remote_control_active:
            strategy = 'control' if self.interactive_playout else 'control-repair'
        elif self.sfu_playout:
            strategy = 'sfu-repair' if self.viewing_repair else 'sfu'
        else:
            strategy = 'view-repair' if self.viewing_repair else 'view'
        video['playoutStrategy'] = strategy
        if self.sfu_playout:
            video['sfuBufferTargetMs'] = self.sfu_playout.target_ms
            if self.sfu_playout.rtt_ms is not None:
                video['sfuRetransmissionRttMs'] = round(self.sfu_playout.rtt_ms, 1)
        if jitter is not None:
            buffer, timing = jitter
            video['playoutTargetMs'] = buffer.get_property('latency')
            video.update(jitterBufferDelay=timing.seconds, jitterBufferEmittedCount=timing.count)
        if self.frame_size:
            video.update(frameWidth=self.frame_size[0], frameHeight=self.frame_size[1])
        if self.visible and self.audio_output is not None:
            # These are media positions at the two native sinks. They do not
            # include monitor scanout or the audio device's physical output delay.
            video_sample = self.video.get_property('last-sample')
            audio_sample = self.audio_output.get_property('last-sample')
            if video_sample is not None and audio_sample is not None:
                video_pts, audio_pts = video_sample.get_buffer().pts, audio_sample.get_buffer().pts
                if video_pts != self.gst.CLOCK_TIME_NONE and audio_pts != self.gst.CLOCK_TIME_NONE:
                    video['nativeAudioVideoOffsetMs'] = (audio_pts - video_pts) / self.gst.MSECOND
        return report

    def create_channel(self, channel_id):
        label, ordered = {24: (CONTROL_LABEL, True), 25: (MOTION_LABEL, False)}[channel_id]
        configuration = self.gst.Structure.new_empty('application/data-channel')
        for key, value in (('negotiated', True), ('ordered', ordered), ('id', channel_id)):
            configuration.set_value(key, value)
        if not ordered:
            configuration.set_value('max-retransmits', 0)
        channel = self.peer.emit('create-data-channel', label, configuration)
        if channel is None:
            raise RuntimeError('Unable to create remote-control data channel')
        self.channels[channel_id] = channel
        for signal in ('on-open', 'on-close', 'on-error', 'on-buffered-amount-low'):
            channel.connect(signal, lambda *_, ident=channel_id: self.glib.idle_add(self.channel_state, ident))
        channel.connect('on-message-string', self.channel_message, channel_id)

    def channel_state(self, channel_id):
        channel = self.channels[channel_id]
        self.emit('channel', channel=channel_id, state=channel.get_property('ready-state').value_nick,
                  buffered=channel.get_property('buffered-amount'))
        return False

    def channel_message(self, _channel, message, channel_id):
        limit = MAX_REMOTE_MOTION_MESSAGE_LENGTH if channel_id == 25 else MAX_REMOTE_CONTROL_MESSAGE_LENGTH
        if isinstance(message, str) and len(message) <= limit and (channel_id != 25 or message.isascii()):
            self.glib.idle_add(lambda: self.emit('message', channel=channel_id, data=message))

    def send_channel(self, channel_id, data):
        channel = self.channels[channel_id]
        limit = MAX_REMOTE_MOTION_MESSAGE_LENGTH if channel_id == 25 else MAX_REMOTE_CONTROL_MESSAGE_LENGTH
        if not isinstance(data, str) or len(data) > limit or (channel_id == 25 and not data.isascii()):
            raise ValueError('Invalid data channel message')
        if channel.get_property('ready-state').value_nick != 'open' or not channel.send_string_full(data):
            raise RuntimeError('Remote-control data channel could not send')
        return channel.get_property('buffered-amount')

    def select(self, request):
        self.selected = request['selected'] is True
        layout = request.get('layout') if self.selected else None
        visible = layout is not None
        if visible != self.visible and self.video is not None:
            rendered = self.video.get_property('stats').get_value('rendered')
            if visible:
                self.rendered_before_visible = rendered
                self.sampled_rendered = rendered
            else:
                self.rendered_while_visible += max(0, rendered - self.rendered_before_visible)
            self.playback_timing.reset()
            self.last_cursor_timestamp = None
        self.visible = visible
        self.window.update(layout)
        self.volume = min(1.0, max(0.0, float(request['volume'])))
        self.apply_volume()

    def set_cursor(self, cursor):
        if cursor is None:
            self.window.update_cursor(None)
            return
        if not isinstance(cursor, dict) or not isinstance(cursor.get('shape'), str) or cursor['shape'] not in CURSORS or any(
                type(cursor.get(axis)) is not int or not 0 <= cursor[axis] <= 65_535 for axis in ('x', 'y')):
            raise ValueError('Invalid native cursor')
        if self.cursor_tracking and self.frame_size is not None:
            self.window.update_cursor((cursor['shape'], cursor['x'], cursor['y'], *self.frame_size))

    def apply_volume(self):
        if self.audio is not None:
            self.audio.set_property('volume', self.volume if self.selected else 0.0)

    def command(self, request):
        action = request['type']
        if action == 'offer':
            self.description('set-remote-description', self.webrtc.WebRTCSDPType.OFFER, request['sdp'])
        elif action == 'answer':
            answer = self.promise('create-answer', None, extract=lambda reply: reply.get_value('answer').sdp.as_text())
            # 1.28's automatic answer omits audio RED even though its bundled
            # receive bin unwraps negotiated RED before the jitter buffer.
            if self.audio_red_offered:
                answer = add_opus_red(answer, answer=True)
            return rs_fec.confirm_fec(answer) if self.fec_decoder is not None else answer
        elif action == 'local':
            self.description('set-local-description', self.webrtc.WebRTCSDPType.ANSWER, request['sdp'])
        elif action == 'candidate':
            candidate = request.get('candidate')
            if candidate is None or candidate.get('candidate') == '':
                self.peer.emit('add-ice-candidate', 0, None)
            elif (type(candidate['sdpMLineIndex']) is int and 0 <= candidate['sdpMLineIndex'] < 16
                  and candidate['candidate'].startswith('candidate:') and len(candidate['candidate']) <= 2048):
                self.peer.emit('add-ice-candidate', candidate['sdpMLineIndex'], candidate['candidate'])
            else:
                raise ValueError('Invalid receiver candidate')
        elif action == 'stats':
            return self.stats()
        elif action == 'select':
            self.select(request)
        elif action == 'interactive-playout':
            enabled = request['enabled']
            active = request.get('active', enabled)
            if type(enabled) is not bool or type(active) is not bool or (enabled and not active):
                raise ValueError('Invalid interactive playout setting')
            if self.interactive_playout != enabled or self.remote_control_active != active:
                self.interactive_playout = enabled
                self.remote_control_active = active
                self.repair_counters = None
                self.repair_until = self.retry_backoff_until = 0
                self.configure_audio_playout()
                self.configure_video_playout()
        elif action == 'cursor-tracking':
            self.cursor_tracking = request['enabled'] is True
            self.last_cursor_timestamp = None
            if not self.cursor_tracking:
                self.set_cursor(None)
        elif action == 'cursor':
            self.set_cursor(request.get('cursor'))
        elif action == 'channel':
            self.create_channel(request['channel'])
        elif action == 'data':
            return self.send_channel(request['channel'], request['data'])
        elif action == 'close-channel':
            self.channels[request['channel']].close()
        else:
            raise ValueError('Invalid receiver command')

    def pipeline_error(self, _bus, message):
        error, _ = message.parse_error()
        print(f'GStreamer receiver error {error.domain}/{error.code} from {message.src.get_name()}',
              file=sys.stderr, flush=True)
        self.failure('GStreamer receiver pipeline error')

    def close(self):
        self.glib.source_remove(self.playback_sampling)
        if self.feedback_timer is not None:
            self.glib.source_remove(self.feedback_timer)
            self.feedback_timer = None
        self.stop_keyframe_retry(force=True)
        self.pipeline.set_state(self.gst.State.NULL)
        self.bus.remove_signal_watch()
        self.window.close()


def main():
    def read():
        line = sys.stdin.buffer.readline(MAX_COMMAND_BYTES + 1)
        if len(line) > MAX_COMMAND_BYTES:
            raise ValueError('Receiver request too large')
        return json.loads(line) if line else None

    def emit(event, **data):
        print(json.dumps({'type': event, **data}, allow_nan=False), flush=True)
        return False

    try:
        options = read()
        if not isinstance(options, dict) or options.get('type') != 'start':
            return 1
        loop = None

        def failure(message):
            emit('error', message=message)
            if loop is not None:
                loop.quit()
            return False

        receiver = Receiver(options, emit, failure)
        loop = receiver.glib.MainLoop()

        def dispatch(request):
            try:
                result = receiver.command(request)
                if 'id' in request:
                    emit('reply', id=request['id'], ok=True, value=result)
            except (ValueError, TypeError, KeyError, AttributeError, RuntimeError, receiver.glib.Error):
                if 'id' in request:
                    emit('reply', id=request['id'], ok=False)
                elif request.get('type') == 'select':
                    failure('The native video surface could not be updated')
            return False

        def receive():
            while True:
                try:
                    request = read()
                    if not isinstance(request, dict):
                        break
                except (UnicodeError, ValueError):
                    break
                receiver.glib.idle_add(dispatch, request)
            receiver.glib.idle_add(loop.quit)

        Thread(target=receive, daemon=True).start()
        emit('ready')
        try:
            loop.run()
        finally:
            receiver.close()
        return 0
    except (OSError, ValueError, RuntimeError, KeyError):
        emit('error', message='The native screen receiver could not start')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

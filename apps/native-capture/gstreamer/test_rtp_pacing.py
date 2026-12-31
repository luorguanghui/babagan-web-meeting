"""Measure frame completion at the packaged RTP pacer's output, without a network."""
import argparse
import collections
import json
import math
from pathlib import Path
import random
import struct
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sender import load_gstreamer

VIDEO = 0xDECAFBAD
AUDIO = 0xF00DBABE
FPS = 60
KEY_INTERVAL = 120
VIDEO_PAYLOAD = 1188
OPUS_PAYLOAD = 160


def quantiles(values, scale=1):
    values = sorted(values)
    return {name: round(values[max(0, math.ceil(q * len(values)) - 1)] / scale, 3)
            for name, q in (('p50', .5), ('p95', .95), ('p99', .99), ('max', 1))}


def frame_plan(bps, fraction, frames):
    # Target roughly 65–92% of GCC, allowing room for headers, control, and
    # occasional bitrate variation. Alternate moving and light frames.
    expected_payload_per_frame = (bps * fraction / 8 - (OPUS_PAYLOAD + 12) * 50) / FPS
    key_bytes = expected_payload_per_frame * 7.5
    delta_bytes = (KEY_INTERVAL * expected_payload_per_frame - key_bytes) / (KEY_INTERVAL - 1)
    randomizer = random.Random(905)
    profile = []
    for frame in range(frames):
        key = frame % KEY_INTERVAL == 0
        phase = 0.82 + 0.28 * math.sin(frame * 0.19) ** 2
        motion = phase * (0.72 + 0.62 * randomizer.random())
        profile.append((round(key_bytes if key else delta_bytes * motion), key))
    return profile


def make_rtp(gst, sequence, ssrc, packet_time, payload_type, size, marker, offset):
    header = struct.pack('!BBHII', 0x80, payload_type | (0x80 if marker else 0),
                         sequence & 65535, packet_time & 0xffffffff, ssrc)
    packet = gst.Buffer.new_allocate(None, len(header) + size, None)
    packet.fill(0, header)
    packet.offset = offset
    return packet


def run(gst, plan, bps, *, sfu=False, downshift=None):
    pipeline = gst.parse_launch('appsrc name=input is-live=true format=time caps=application/x-rtp '
                               '! rtpgccbwe name=pacer '
                               '! fakesink name=output sync=false async=false signal-handoffs=true')
    source = pipeline.get_by_name('input')
    pacer = pipeline.get_by_name('pacer')
    plugin = pacer.get_factory().get_plugin()
    pacer.set_property('estimated-bitrate', bps)
    pacer.set_property('max-bitrate', bps)
    if sfu and pacer.find_property('sfu-pacing') is not None:
        pacer.set_property('sfu-pacing', True)
    complete = threading.Event()
    arrivals = []

    def probe(_sink, buffer, _pad):
        now = time.perf_counter_ns()
        header = buffer.extract_dup(0, 12)
        _, marker, _, _, ssrc = struct.unpack('!BBHII', header)
        arrivals.append((now, buffer.offset, marker & 128 != 0, ssrc, buffer.get_size()))
        complete.set()

    pipeline.get_by_name('output').connect('handoff', probe)
    assert pipeline.set_state(gst.State.PLAYING) != gst.StateChangeReturn.FAILURE
    pipeline.get_state(gst.SECOND)
    events = [(frame / FPS, frame, size, key) for frame, (size, key) in enumerate(plan)]
    events += [(index / 50, index, OPUS_PAYLOAD, None) for index in range(math.ceil(len(plan) * 50 / FPS))]
    events.sort(key=lambda event: event[0])
    frames, offsets, schedule_slip = {}, {}, []
    video_seq = audio_seq = packet_offset = 0
    try:
        start = time.perf_counter_ns() + 50_000_000
        for at, media_index, bytes_, key in events:
            requested = start + round(at * 1e9)
            while (remaining := requested - time.perf_counter_ns()) > 0:
                time.sleep(remaining / 1e9)
            if key is None:
                buffer = make_rtp(gst, audio_seq, AUDIO, media_index * 960, 111, bytes_, False, packet_offset)
                offsets[packet_offset] = (None, False)
                audio_seq += 1
                packet_offset += 1
                assert source.emit('push-buffer', buffer) == gst.FlowReturn.OK
                continue
            if downshift and media_index == downshift[0]:
                pacer.set_property('estimated-bitrate', downshift[1])
            prepared = []
            for read in range(0, bytes_, VIDEO_PAYLOAD):
                payload = min(bytes_ - read, VIDEO_PAYLOAD)
                marker = read + payload == bytes_
                prepared.append(make_rtp(gst, video_seq, VIDEO, media_index * 1500, 96, payload, marker, packet_offset))
                offsets[packet_offset] = (media_index, marker)
                video_seq += 1
                packet_offset += 1
            sent = time.perf_counter_ns()
            frames[media_index] = (sent, key, bytes_)
            schedule_slip.append(sent - requested)
            for buffer in prepared:
                assert source.emit('push-buffer', buffer) == gst.FlowReturn.OK
        deadline = time.perf_counter() + 4
        while len(arrivals) < packet_offset and time.perf_counter() < deadline:
            complete.wait(.05)
            complete.clear()
        assert len(arrivals) == packet_offset, (len(arrivals), packet_offset)
        assert [x[1] for x in arrivals] == list(range(packet_offset)), 'Packet ordering changed'
    finally:
        pipeline.set_state(gst.State.NULL)

    first, last = {}, {}
    wire_bytes = 0
    for time_ns, index, observed_marker, ssrc, size in arrivals:
        frame, expected_marker = offsets[index]
        wire_bytes += size
        assert expected_marker == observed_marker
        if frame is None:
            assert ssrc == AUDIO
        else:
            assert ssrc == VIDEO
            first.setdefault(frame, time_ns)
            if observed_marker:
                last[frame] = time_ns
    assert first.keys() == last.keys() == frames.keys()
    summary = {}
    for name, group in (('steadyDelta', [i for i, row in frames.items() if not row[1] and i % KEY_INTERVAL >= 5]),
                        ('postKeyDelta', [i for i, row in frames.items() if not row[1] and i % KEY_INTERVAL < 5]),
                        ('key', [i for i, row in frames.items() if row[1]])):
        summary[name] = {
            'frames': len(group),
            'frameBytes': quantiles([frames[i][2] for i in group]),
            'firstMs': quantiles([first[i] - frames[i][0] for i in group], 1e6),
            'completeMs': quantiles([last[i] - frames[i][0] for i in group], 1e6),
            'assemblyMs': quantiles([last[i] - first[i] for i in group], 1e6),
            'missed16.67ms': sum(last[i] - frames[i][0] > 1e9 / FPS for i in group),
        }
    groups = collections.deque()
    rolling = max_5ms = 0
    for now, _, _, _, size in arrivals:
        while groups and now - groups[0][0] >= 5_000_000:
            rolling -= groups.popleft()[1]
        rolling += size
        groups.append((now, size))
        max_5ms = max(rolling, max_5ms)
    return {'version': plugin.get_version(), 'pluginPath': plugin.get_filename(),
            'targetBps': bps, 'wireBps': round(wire_bytes * 8 * FPS / len(plan)), 'packets': packet_offset,
            'offeredDeadlineSlipMs': quantiles(schedule_slip, 1e6), 'max5msWireBytes': max_5ms, **summary}


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('--bps', type=int, default=3_620_000)
    cli.add_argument('--fraction', type=float, default=.92)
    cli.add_argument('--report-only', action='store_true', help='Report timing without applying the regression threshold')
    args = cli.parse_args()
    _, gst, *_ = load_gstreamer()
    report = run(gst, frame_plan(args.bps, args.fraction, 360), args.bps)
    print(json.dumps(report), flush=True)
    if not args.report_only:
        p50 = report['steadyDelta']['assemblyMs']['p50']
        assert p50 <= 5, f'Median steady delta frame assembly {p50} ms exceeds 5 ms'
        # A detailed SFU refresh after a quiet period must not be flushed as a
        # single burst. The existing run() checks packet order and audio too.
        profile = [(1_000, False)] * 24 + [(200_000, True)] + [(12_000, False)] * 59
        sfu = run(gst, profile, 10_000_000, sfu=True)
        print(json.dumps(sfu), flush=True)
        assert sfu['max5msWireBytes'] < 32_000, 'Large SFU keyframe bypassed pacing'
        assert 40 < sfu['key']['completeMs']['max'] < 125, 'Unexpected SFU keyframe delay after idle'
        assert sfu['steadyDelta']['completeMs']['p50'] < 35, 'SFU queue did not drain'
        # A bandwidth cut in the middle of the IDR must not dump the rest of
        # the frame on the congested path, or leave an indefinitely growing queue.
        cut = run(gst, [(200_000, True)] + [(2_000, False)] * 59, 10_000_000,
                  sfu=True, downshift=(2, 2_500_000))
        print(json.dumps(cut), flush=True)
        assert cut['max5msWireBytes'] < 32_000, 'SFU downshift flushed the keyframe'
        assert cut['steadyDelta']['completeMs']['p50'] < 80, 'SFU rate change left persistent delay'


if __name__ == '__main__':
    main()

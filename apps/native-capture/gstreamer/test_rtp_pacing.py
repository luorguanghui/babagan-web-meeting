"""Measure the Windows rtpgccbwe used by a packaged Python runtime."""

import argparse
from collections import deque
import json
from pathlib import Path
import statistics
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sender import load_gstreamer


def measure(gst, estimated_bitrate, batches, packets_per_batch, interval):
    pipeline = gst.parse_launch(
        'appsrc name=input is-live=true format=time caps=application/x-rtp '
        '! rtpgccbwe name=pacer ! fakesink name=output sync=false async=false signal-handoffs=true'
    )
    source = pipeline.get_by_name('input')
    pacer = pipeline.get_by_name('pacer')
    pacer.set_property('estimated-bitrate', estimated_bitrate)
    pacer.set_property('max-bitrate', max(estimated_bitrate, 40_000_000))
    samples = []
    total = batches * packets_per_batch
    complete = threading.Event()

    def observe(_sink, buffer, _pad):
        samples.append((time.perf_counter_ns(), buffer.offset, buffer.get_size()))
        if len(samples) == total:
            complete.set()

    pipeline.get_by_name('output').connect('handoff', observe)
    assert pipeline.set_state(gst.State.PLAYING) != gst.StateChangeReturn.FAILURE
    enqueued_at = []
    start = time.perf_counter()
    try:
        for batch in range(batches):
            delay = start + batch * interval - time.perf_counter()
            if delay > 0:
                time.sleep(delay)
            enqueued_at.append(time.perf_counter_ns())
            for packet in range(packets_per_batch):
                buffer = gst.Buffer.new_allocate(None, 1200, None)
                buffer.offset = batch * packets_per_batch + packet
                assert source.emit('push-buffer', buffer) == gst.FlowReturn.OK
        assert complete.wait(3), f'Received {len(samples)} of {total} packets'
        assert [sample[1] for sample in samples] == list(range(total)), 'RTP packet order changed'
    finally:
        assert pipeline.set_state(gst.State.NULL) != gst.StateChangeReturn.FAILURE

    windows = deque()
    bytes_in_window = peak_bytes = 0
    for stamp, offset, size in samples:
        while windows and stamp - windows[0][0] >= 5_000_000:
            bytes_in_window -= windows.popleft()[1]
        windows.append((stamp, size))
        bytes_in_window += size
        peak_bytes = max(peak_bytes, bytes_in_window)
    tail_ms = [
        (samples[(batch + 1) * packets_per_batch - 1][0] - stamp) / 1e6
        for batch, stamp in enumerate(enqueued_at)
    ]
    gaps_ms = [
        (samples[i][0] - samples[i - 1][0]) / 1e6
        for i in range(1, total)
        if samples[i][1] % packets_per_batch and samples[i][0] - samples[i - 1][0] > 300_000
    ]
    return {
        'packets': total,
        'installedPlugin': pacer.get_factory().get_plugin().get_version(),
        'burstBytes5Ms': peak_bytes,
        'medianPacingGapMs': round(statistics.median(gaps_ms), 3) if gaps_ms else None,
        'maxBatchTailMs': round(max(tail_ms), 3),
        'estimatedBitrate': pacer.get_property('estimated-bitrate'),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--report-only', action='store_true', help='Record baseline without asserting pacing')
    arguments = parser.parse_args()
    _, gst, *_ = load_gstreamer()
    keyframes = measure(gst, 10_000_000, 10, 100, 0.15)
    sustained = measure(gst, 40_000_000, 100, 40, 0.01)
    sparse = measure(gst, 100_000, 5, 1, 0.15)
    print(json.dumps({'keyframes': keyframes, 'sustained': sustained, 'sparse': sparse}), flush=True)
    if not arguments.report_only:
        assert keyframes['burstBytes5Ms'] <= 42_000, 'Keyframe burst exceeds 42 kB in 5 ms'
        assert keyframes['medianPacingGapMs'] < 4, 'Pacing is quantized to a coarse Windows timer'
        assert keyframes['maxBatchTailMs'] <= 50, 'Keyframe burst took over 50 ms to clear'
        assert sustained['maxBatchTailMs'] <= 100, 'Pacer cannot keep up with supported sustained throughput'
        assert sparse['maxBatchTailMs'] <= 20, 'Low-rate packet debt carried past an idle interval'
        assert keyframes['estimatedBitrate'] == 10_000_000 and sustained['estimatedBitrate'] == 40_000_000


if __name__ == '__main__':
    main()

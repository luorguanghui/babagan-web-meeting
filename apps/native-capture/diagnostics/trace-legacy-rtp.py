"""Observe the pinned, unmodified release sender's video RTP sink."""
import json
import os
import runpy
import threading
import time
from pathlib import Path


release = runpy.run_path(os.environ['BABAGAN_TEST_LEGACY_RTP_ORIGINAL'])
BaseSender = release['Sender']


class ObservedSender(BaseSender):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.trace_lock = threading.Lock()
        self.samples = []
        self.last_observed_pts = None
        self.trace_path = Path(os.environ['BABAGAN_TEST_LEGACY_RTP_TRACE_FILE'])

    def attach_track(self, elements, media, encoding, pt, frequency, fmtp, add_twcc):
        super().attach_track(elements, media, encoding, pt, frequency, fmtp, add_twcc)
        if media == 'video':
            sink = self.peer.get_static_pad('sink_0')
            if sink is None:
                raise ValueError('Cannot observe the legacy WebRTC video sink')
            probe = self.gst.PadProbeType.BUFFER | self.gst.PadProbeType.BUFFER_LIST
            sink.add_probe(probe, self.observe)
            self.glib.timeout_add(1000, self.flush_trace)

    def observe(self, _pad, info):
        if info.type & self.gst.PadProbeType.BUFFER_LIST:
            buffers = info.get_buffer_list()
            packet = buffers.get(0) if buffers is not None and buffers.length() else None
        else:
            packet = info.get_buffer()
        if packet is None or packet.pts == self.gst.CLOCK_TIME_NONE or self.clock_offset is None:
            return self.gst.PadProbeReturn.OK
        now = time.time_ns()
        with self.trace_lock:
            if packet.pts != self.last_observed_pts:
                self.last_observed_pts = packet.pts
                capture_ns = packet.pts - self.clock_offset
                if len(self.samples) < 600 and now >= capture_ns:
                    self.samples.append((now // 1_000_000, capture_ns // 1000))
        return self.gst.PadProbeReturn.OK

    def flush_trace(self):
        with self.trace_lock:
            samples, self.samples = self.samples, []
        if samples:
            with self.trace_path.open('a', encoding='utf-8') as output:
                output.writelines(json.dumps(sample, separators=(',', ':')) + '\n' for sample in samples)
        return True

    def run(self):
        try:
            return super().run()
        finally:
            self.flush_trace()


release['main'].__globals__['Sender'] = ObservedSender
raise SystemExit(release['main']())

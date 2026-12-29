import sys
import unittest
from itertools import product
from pathlib import Path
from statistics import median
from threading import Event, Thread
from time import perf_counter, sleep
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from receiver import DecoderCatalog, FrameTiming, PlaybackTiming, Receiver, RtpFrameRecovery, SfuPlayout, VideoFrameTiming, plain_stats


class SfuPlayoutTests(unittest.TestCase):
    def setUp(self):
        self.policy = SfuPlayout()
        self.jitter = Mock()
        self.counters = dict.fromkeys(SfuPlayout.COUNTERS, 0)
        self.jitter.get_property.return_value.get_value.side_effect = self.counters.get
        self.time = 0
        self.tick()

    def tick(self, lost=0, late=0, repaired=0, requests=0, rtt=0, variation=0, packets=250):
        for key, value in zip(SfuPlayout.COUNTERS, (packets, lost, late, requests, repaired)):
            self.counters[key] += value
        self.counters['rtx-rtt'] = int(rtt * 1_000_000)
        self.counters['avg-jitter'] = int(variation * 1_000_000)
        self.time += 250_000_000
        self.policy.sample(self.time, self.jitter)
        return self.policy.target_ms

    def test_low_jitter_and_no_loss_does_not_pay_a_whole_round_trip(self):
        for _ in range(30):
            self.tick(rtt=420)
        self.assertEqual(self.policy.target_ms, 70)
        self.assertIsNone(self.policy.rtt_ms)
        self.assertGreaterEqual(self.tick(variation=25), 140)

    def test_long_rtt_loss_grows_quickly_then_drains_without_oscillation(self):
        targets = [self.tick(lost=1, late=1, requests=6, rtt=414) for _ in range(6)]
        self.assertGreaterEqual(targets[2], 550)
        self.assertLessEqual(targets[-1], 1000)
        self.assertTrue(all(self.tick(rtt=414) == targets[-1] for _ in range(8)))
        last = targets[-1]
        for _ in range(150):
            target = self.tick(rtt=414)
            self.assertLessEqual(0, last - target)
            self.assertLessEqual(last - target, 20)
            last = target
        self.assertEqual(last, 70)
        self.assertIsNone(self.policy.rtt_ms)

    def test_sparse_loss_retains_one_repair_window_even_when_rtt_arrives_later(self):
        self.tick(lost=1, requests=2)
        for _ in range(30):
            self.tick()
        self.tick(rtt=208)
        for _ in range(48):
            self.tick(rtt=208)
        self.assertGreaterEqual(self.policy.target_ms, 260)
        for _ in range(60):
            self.tick(rtt=208)
        self.assertEqual(self.policy.target_ms, 70)

    def test_loss_without_rtt_is_bounded_and_replaced_by_measured_recovery(self):
        for _ in range(15):
            self.tick(lost=1, requests=2)
        self.assertEqual(self.policy.target_ms, 500)
        for _ in range(60):
            self.tick(repaired=1, rtt=60)
        self.assertLessEqual(self.policy.target_ms, 160)

    def test_long_round_trip_successful_repairs_keep_the_needed_deadline(self):
        for _ in range(20):
            self.tick(requests=4, repaired=2, rtt=420)
        self.assertGreaterEqual(self.policy.target_ms, 560)
        for _ in range(20):
            self.tick(lost=6, requests=6, rtt=2500)
        self.assertEqual(self.policy.target_ms, 1000)
        self.assertEqual(self.tick(packets=0), 1000)
        self.counters['num-pushed'] = 0
        self.assertEqual(self.tick(), 100)
        self.assertIsNone(self.policy.rtt_ms)

    def test_hidden_receiver_can_protect_first_frame_but_never_changes_p2p(self):
        rx = Receiver.__new__(Receiver)
        rx.visible = False
        rx.video, rx.video_ssrc = Mock(), 42
        rx.jitter = {42: (self.jitter, None)}
        rx.configure_video_playout = Mock()
        self.assertTrue(rx.sample_playback())
        rx.configure_video_playout.assert_not_called()
        rx.sfu_playout = self.policy
        self.counters['num-lost'] += 1
        with patch('receiver.perf_counter_ns', return_value=self.time + 300_000_000):
            self.assertTrue(rx.sample_playback())
        rx.configure_video_playout.assert_called_once()
        self.assertGreater(rx.sfu_playout.target_ms, 100)


class ReceiverTests(unittest.TestCase):
    def test_sfu_clock_and_queue_follow_video_deadline_without_extending_audio_reorder(self):
        rx = self.screen_with_audio(opus=True)
        rx.sfu_playout = SfuPlayout()
        rx.sfu_playout.target_ms = 610
        video, audio = rx.jitter[42][0], rx.jitter[43][0]
        rx.configure_video_playout()
        self.assertEqual(video.get_property('latency'), 610)
        self.assertEqual(audio.get_property('latency'), 80)
        self.assertGreater(rx.audio_input_queue.get_property('max-size-time'), 625 * rx.gst.MSECOND)
        self.assertEqual(rx.audio_input_queue.get_property('min-threshold-time'), 0)
        self.assertGreaterEqual(rx.video_output_queue.get_property('max-size-buffers'), 40)
        self.assertEqual(rx.video_clock.paired_limit_ms, 625)
        rx.sfu_playout.target_ms = 70
        rx.configure_video_playout()
        self.assertEqual(video.get_property('latency'), 70)
        self.assertEqual(audio.get_property('latency'), 70)
        self.assertLess(rx.audio_input_queue.get_property('max-size-time'), 625 * rx.gst.MSECOND)
        self.assertEqual(rx.video_clock.paired_limit_ms, 85)
        self.assertFalse(rx.viewing_repair)

    def test_pins_physical_addresses_before_configuring_relay(self):
        active = Receiver.__new__(Receiver)
        active.peer = Mock()
        active.peer.get_property.return_value = None
        with patch('sender._discover_windows_physical_ips', return_value=(['10.1.2.3'], ['10.1.2.3', '2400::7'], {4, 6})), \
                patch('sender.configure_nice_local_addresses', return_value=2) as bind, \
                patch('sender.resolve_ice_hostname') as resolve:
            from sender import IceHostResolution
            resolve.return_value = IceHostResolution(('47.110.43.33',), frozenset({4}))
            active.configure_servers([{'urls': ['stun:turn.example.test:3478', 'turn:turn.example.test:3478?transport=udp'],
                                       'username': 'demo', 'credential': 'temporary'}])
        bind.assert_called_once_with(active.peer, ['10.1.2.3', '2400::7'], extra_stun=None)
        active.peer.set_property.assert_called_with('stun-server', 'stun://47.110.43.33:3478')
        active.peer.emit.assert_called_with('add-turn-server', 'turn://demo:temporary@47.110.43.33:3478?transport=udp')

    def test_never_reverts_to_unrestricted_gathering_when_binding_fails(self):
        active = Receiver.__new__(Receiver)
        active.peer = Mock()
        with patch('sender._discover_windows_physical_ips', return_value=(['10.1.2.3'], ['10.1.2.3'], {4})), \
                patch('sender.configure_nice_local_addresses', return_value=0):
            with self.assertRaises(RuntimeError):
                active.configure_servers([])

    def screen_with_audio(self, *, opus=False, red=0, native=False):
        from sender import load_gstreamer
        try:
            glib, gst, *_ = load_gstreamer()
        except (ImportError, ValueError):
            self.skipTest('Run with the packaged GStreamer Python runtime')

        protection = (f'! rtpredenc pt=63 distance={red} ! rtpreddec name=red pt=63 '
                      '! capssetter caps="application/x-rtp,payload=(int)111" '
                      '! rtpstorage size-time=500000000 ' if red else '')
        sound = ('audiotestsrc is-live=true samplesperbuffer=960 ! audio/x-raw,rate=48000,channels=2 '
                 '! opusenc audio-type=restricted-lowdelay bitrate=128000 ! rtpopuspay pt=111 ssrc=43 seqnum-offset=0 '
                 + protection + '! rtpjitterbuffer name=rtp' if opus else
                 'audiotestsrc name=sound is-live=true wave=silence ! fakesink name=audio sync=true async=false')
        pipeline = gst.parse_launch(
            'videotestsrc name=picture is-live=true ! video/x-raw,width=32,height=32,framerate=60/1 '
            '! queue name=decoded max-size-bytes=0 ! fakesink name=video async=false signal-handoffs=true ' + sound)
        receiver = Receiver.__new__(Receiver)
        receiver.gst, receiver.glib, receiver.pipeline = gst, glib, pipeline
        receiver.video = pipeline.get_by_name('video')
        receiver.video.set_property('max-lateness', 25 * gst.MSECOND)
        receiver.audio_output = pipeline.get_by_name('audio')
        receiver.video_input_queue = gst.ElementFactory.make('queue')
        receiver.video_output_queue = pipeline.get_by_name('decoded')
        receiver.video_clock = None
        receiver.jitter, receiver.video_ssrc = {}, 42
        receiver.video_nack = True
        receiver.interactive_playout = receiver.remote_control_active = False
        if opus:
            receiver.audio_sink, receiver.audio_ssrc = 'fakesink', 43
            receiver.selected, receiver.volume = True, 1.0
            receiver.fec_decoder = None
            if red:
                from gi.repository import GstRtp
                receiver.rtp = GstRtp
                receiver.fec_offered = native
                receiver.audio_red_offered = True
                receiver.on_aux_receiver_added(None, None, pipeline.get_by_name('red'))
            rtp = pipeline.get_by_name('rtp')
            receiver.jitter = {42: (gst.ElementFactory.make('rtpjitterbuffer'), None), 43: (rtp, None)}
            receiver.attach_audio(rtp.get_static_pad('src'))
            return receiver
        receiver.configure_video_playout()
        return receiver

    def play_opus(self, rx, inject, latency_ms, until_ms, lost, before_red=False):
        pipeline, gst = rx.pipeline, rx.gst
        pipeline.set_latency(latency_ms * gst.MSECOND)
        rtp = pipeline.get_by_name('rtp')
        pcm, done = [], Event()

        def rendered(_sink, buf, _pad):
            pcm.append((buf.pts, buf.duration))
            if buf.pts >= until_ms * gst.MSECOND:
                done.set()

        wire = pipeline.get_by_name('red') if before_red else rtp
        wire.get_static_pad('sink').add_probe(gst.PadProbeType.BUFFER, inject)
        rx.audio_output.set_property('signal-handoffs', True)
        rx.audio_output.connect('handoff', rendered)
        self.addCleanup(pipeline.set_state, gst.State.NULL)
        self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
        self.assertTrue(done.wait(4))
        self.assertEqual(rtp.get_property('stats').get_value('num-lost'), lost)
        gaps = [b - a - duration for (a, duration), (b, _) in zip(pcm, pcm[1:])]
        self.assertLess(max(gaps), gst.MSECOND)

    def opus_burst(self, gst):
        def batch(_pad, info):
            # A short stall makes five consecutive packets arrive together.
            # Only arrival times move. Sequence and RTP sample clocks are intact.
            buf = info.get_buffer()
            seq = int.from_bytes(buf.extract_dup(2, 2), 'big')
            if 18 <= seq <= 22:
                buf = buf.copy_deep()
                buf.dts = buf.pts = buf.pts + (86 - 20 * (seq - 18)) * gst.MSECOND
                info.set_buffer(buf)
            return gst.PadProbeReturn.OK

        return batch

    def test_a_burst_of_in_order_opus_packets_does_not_jump_the_pcm_clock(self):
        rx = self.screen_with_audio(opus=True)
        self.play_opus(rx, self.opus_burst(rx.gst), latency_ms=150, until_ms=650, lost=0)

    def test_control_does_not_turn_an_opus_burst_into_a_skip(self):
        rx = self.screen_with_audio(opus=True)
        rx.command({'type': 'interactive-playout', 'enabled': True, 'active': True})
        self.play_opus(rx, self.opus_burst(rx.gst), latency_ms=150, until_ms=650, lost=0)

    def test_control_pcm_survives_a_clock_correction_and_release_but_preserves_real_discontinuities(self):
        rx = self.screen_with_audio()
        gst = rx.gst
        rx.command({'type': 'interactive-playout', 'enabled': True, 'active': True})
        pcm, shifted, resume, done = [], Event(), Event(), Event()

        def shift(_pad, info):
            buf = info.get_buffer().copy_deep()
            if len(pcm) == 11:
                shifted.set()
                resume.wait(3)
            if 8 <= len(pcm) < 12:
                buf.pts += 78 * gst.MSECOND
            if len(pcm) == 20:
                buf.pts += 500 * gst.MSECOND
                buf.set_flags(gst.BufferFlags.DISCONT)
            info.set_buffer(buf)
            return gst.PadProbeReturn.OK

        def observe(_pad, info):
            buf = info.get_buffer()
            pcm.append((buf.pts, buf.duration))
            if len(pcm) == 21:
                done.set()
            return gst.PadProbeReturn.OK

        rx.pipeline.get_by_name('sound').get_static_pad('src').add_probe(gst.PadProbeType.BUFFER, shift)
        rx.audio_output.get_static_pad('sink').add_probe(gst.PadProbeType.BUFFER, observe)
        self.addCleanup(rx.pipeline.set_state, gst.State.NULL)
        rx.pipeline.set_latency(150 * gst.MSECOND)
        self.assertNotEqual(rx.pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
        try:
            self.assertTrue(shifted.wait(3))
            rx.command({'type': 'interactive-playout', 'enabled': False, 'active': False})
        finally:
            resume.set()
        self.assertTrue(done.wait(3))
        errors = [abs(b - a - duration) for (a, duration), (b, _) in zip(pcm, pcm[1:])]
        self.assertLessEqual(max(errors[:19]), gst.MSECOND)
        self.assertGreater(errors[19], 450 * gst.MSECOND)

    def test_native_lowdelay_red_keeps_plc_without_waiting_for_nonexistent_opus_fec(self):
        rx = self.screen_with_audio(opus=True, red=1, native=True)
        self.assertFalse(rx.audio_decoder.get_property('use-inband-fec'))
        self.assertTrue(rx.audio_decoder.get_property('plc'))
        rx.command({'type': 'interactive-playout', 'active': True, 'enabled': True})
        audio = Mock()
        rx.video_clock.audio = audio
        rx.video_clock.frame_lead = Mock(return_value=0)
        audio.get_latency.return_value = 150 * rx.gst.MSECOND
        audio.get_ts_offset.return_value = 0
        rx.video_clock.schedule_audio(None, None)
        deadline = audio.get_latency.return_value + audio.set_ts_offset.call_args.args[0]
        self.assertGreaterEqual(deadline, 60 * rx.gst.MSECOND)
        self.assertLessEqual(deadline, 70 * rx.gst.MSECOND)
        browser = self.screen_with_audio(opus=True, red=1)
        self.assertTrue(browser.audio_decoder.get_property('use-inband-fec'))

    def test_restores_interleaved_opus_before_jitter_and_conceals_only_remaining_loss(self):
        self.check_red_bursts(distance=2, restored=7)

    def test_restores_next_packet_opus_before_jitter_and_conceals_only_remaining_loss(self):
        self.check_red_bursts(distance=1, restored=4)

    def test_red_loss_notifications_survive_a_short_output_stall(self):
        self.check_red_bursts(distance=2, restored=7, stall=True)

    def test_plain_opus_loss_notifications_survive_a_short_output_stall(self):
        self.check_red_bursts(distance=0, restored=0, stall=True)

    def test_sfu_opus_loss_notifications_survive_a_short_output_stall(self):
        self.check_red_bursts(distance=0, restored=0, stall=True, sfu=True)

    def check_red_bursts(self, distance, restored, stall=False, sfu=False):
        rx = self.screen_with_audio(opus=True, red=distance, native=True)
        if sfu:
            rx.sfu_playout = SfuPlayout()
            rx.configure_video_playout()
        gst = rx.gst
        losses = {10, 15, 16, 22, 23, 24, 31, 32, 33, 34, 35}

        def drop(_pad, info):
            seq = int.from_bytes(info.get_buffer().extract_dup(2, 2), 'big')
            return gst.PadProbeReturn.DROP if seq in losses else gst.PadProbeReturn.OK

        stalled = Event()

        def delay_event(_pad, info):
            event = info.get_event()
            structure = event.get_structure()
            if (structure is not None and structure.get_name() == 'GstRTPPacketLost'
                    and structure.get_value('seqnum') == 32):
                stalled.set()
                sleep(.065)
            return gst.PadProbeReturn.OK

        if stall:
            pad = rx.pipeline.get_by_name('rtp').get_static_pad('src')
            pad.add_probe(gst.PadProbeType.EVENT_DOWNSTREAM, delay_event)
        lost = len(losses) - restored
        self.play_opus(rx, drop, latency_ms=150, until_ms=970, lost=lost, before_red=bool(distance))
        self.assertEqual(stalled.is_set(), stall)
        self.assertEqual(rx.audio_queue_overruns, 0)
        self.assertEqual(rx.audio_decoder.get_property('stats').get_value('plc-duration'), lost * 20 * gst.MSECOND)
        self.assertEqual(rx.audio_red_recovered, restored)
        rx.promise = Mock(return_value=[{'type': 'inbound-rtp', 'ssrc': 43}])
        audio, = rx.stats()
        self.assertEqual(audio.get('nativeAudioUnrecoveredPackets'), lost)
        self.assertEqual(audio.get('nativeAudioRecoveredPackets'), restored if distance else None)

    def test_video_repair_does_not_evict_good_opus_packets_after_loss(self):
        rx = self.screen_with_audio(opus=True)
        gst = rx.gst
        rx.repair_until = 1
        rx.configure_video_playout()

        def drop_pair(_pad, info):
            seq = int.from_bytes(info.get_buffer().extract_dup(2, 2), 'big')
            return gst.PadProbeReturn.DROP if seq in (69, 70) else gst.PadProbeReturn.OK

        self.play_opus(rx, drop_pair, latency_ms=214, until_ms=1700, lost=2)
        rx.promise = Mock(return_value=[{'type': 'inbound-rtp', 'ssrc': ssrc} for ssrc in (44, 43)])
        other, audio = rx.stats()
        self.assertNotIn('nativeAudioConcealedMs', other)
        self.assertEqual(audio.get('nativeAudioConcealedMs'), 40)
        self.assertEqual(audio.get('nativeAudioLatePackets'), 0)
        self.assertEqual(audio.get('nativeAudioQueueOverruns'), 0)

    def test_preroll_with_no_latency_does_not_leave_first_live_audio_without_a_repair_window(self):
        rx = self.screen_with_audio()
        clock, gst = rx.video_clock, rx.gst
        clock.audio = Mock()
        clock.audio.get_ts_offset.return_value = 0
        clock.frame_lead = Mock(return_value=0)
        clock.audio.get_latency.return_value = 0
        clock.schedule_audio(None, None)
        clock.sink = Mock()
        clock.sink.get_latency.return_value = clock.audio.get_latency.return_value = 240 * gst.MSECOND
        clock.schedule_frame(None, None)
        clock.schedule_audio(None, None)
        offset = clock.audio.set_ts_offset.call_args.args[0]
        self.assertEqual(240 * gst.MSECOND + offset, 150 * gst.MSECOND)

    def test_control_video_and_repair_switches_cannot_retime_the_pcm_cursor(self):
        rx = self.screen_with_audio()
        clock, gst = rx.video_clock, rx.gst
        clock.sink = Mock()
        clock.audio = rx.audio_output = Mock()
        offset = 0
        clock.audio.get_ts_offset.side_effect = lambda: offset

        def adjust(value):
            nonlocal offset
            offset = value

        clock.audio.set_ts_offset.side_effect = adjust
        clock.frame_lead = Mock(return_value=0)
        previous = None
        for enabled, active, latency, video_lead in (
                (False, False, 150, 0), (False, True, 240, 0),
                (True, True, 180, 70), (False, True, 240, 300),
                (False, True, 268, 120), (True, True, 180, 0)):
            rx.command({'type': 'interactive-playout', 'enabled': enabled, 'active': active})
            clock.audio.get_latency.return_value = clock.sink.get_latency.return_value = latency * gst.MSECOND
            clock.decoded_lead = video_lead * gst.MSECOND
            for _ in range(90):
                before = offset
                clock.schedule_frame(None, None)
                self.assertEqual(offset, before)
                clock.schedule_audio(None, None)
                effective = offset + latency * gst.MSECOND
                if previous is not None:
                    self.assertLessEqual(abs(effective - previous), 2 * gst.MSECOND)
                previous = effective
            if active:
                self.assertGreaterEqual(effective, 70 * gst.MSECOND)
                self.assertLessEqual(effective, 90 * gst.MSECOND)

    def test_control_repair_only_spends_an_extra_frame_on_large_video_clock_lead(self):
        rx = self.screen_with_audio()
        clock, gst = rx.video_clock, rx.gst
        clock.sink = Mock()
        clock.sink.get_latency.return_value = 200 * gst.MSECOND
        clock.frame_lead = Mock(return_value=0)
        rx.command({'type': 'interactive-playout', 'enabled': False, 'active': True})
        for lead, expected in ((0, 16), (15, 16), (54, 32), (120, 32), (0, 16)):
            clock.decoded_lead = lead * gst.MSECOND
            for _ in range(10):
                clock.schedule_frame(None, None)
            self.assertEqual((lead + 200) * gst.MSECOND + clock.applied_offset, expected * gst.MSECOND)

    def test_interactive_video_can_present_immediately_while_audio_stays_clocked(self):
        receiver = self.screen_with_audio()
        pipeline, gst = receiver.pipeline, receiver.gst
        decoded, waits, presented = {}, [], []
        audio_phase, video_phase = [], []
        receiver.audio_output.set_property('signal-handoffs', True)
        receiver.audio_output.connect('handoff', lambda _, buf, pad: audio_phase.append(perf_counter() - buf.pts / gst.SECOND))

        def decode(_pad, info):
            decoded[info.get_buffer().pts] = perf_counter()
            return gst.PadProbeReturn.OK

        def present(_sink, buffer, _pad):
            presented.append(perf_counter())
            video_phase.append(presented[-1] - buffer.pts / gst.SECOND)
            waits.append(presented[-1] - decoded.pop(buffer.pts))

        receiver.video_output_queue.get_static_pad('sink').add_probe(gst.PadProbeType.BUFFER, decode)
        receiver.video.connect('handoff', present)
        try:
            pipeline.set_latency(180 * gst.MSECOND)
            self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
            sleep(.5)
            receiver.command({'type': 'interactive-playout', 'enabled': True, 'active': True})
            sleep(1.3)
            start = len(waits)
            audio = receiver.audio_output.get_property('stats').get_value('rendered')
            sleep(.6)
            self.assertGreaterEqual(len(waits) - start, 24)
            self.assertFalse(receiver.video.get_sync())
            self.assertFalse(receiver.video.get_property('qos'))
            self.assertLess(median(waits[start:]), .008)
            self.assertLess(abs(median(video_phase[-20:]) - median(audio_phase[-12:])), .100)
            self.assertTrue(receiver.audio_output.get_sync())
            self.assertGreater(receiver.audio_output.get_property('stats').get_value('rendered'), audio)
            last = len(waits) - 1
            receiver.command({'type': 'interactive-playout', 'enabled': False, 'active': True})
            self.assertTrue(receiver.video.get_sync())
            sleep(1.8)
            self.assertGreater(len(waits) - last, 80)
            self.assertLess(max(b - a for a, b in zip(presented[last:], presented[last + 1:])), .090)
            self.assertLess(median(waits[-10:]), .030)
            self.assertLess(abs(median(video_phase[-20:]) - median(audio_phase[-12:])), .090)
            receiver.command({'type': 'interactive-playout', 'enabled': False, 'active': False})
            sleep(2)
            self.assertTrue(receiver.video.get_sync())
            self.assertLess(abs(median(video_phase[-20:]) - median(audio_phase[-12:])), .025)
            self.assertTrue(receiver.video.get_property('qos'))
        finally:
            pipeline.set_state(gst.State.NULL)

    def test_clocked_playout_keeps_presenting_when_latency_exceeds_the_decoded_queue(self):
        receiver = self.screen_with_audio()
        pipeline, gst = receiver.pipeline, receiver.gst

        def presented():
            return receiver.video.get_property('stats').get_value('rendered')

        try:
            self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
            for latency in (110, 300, 450, 1000, 110):
                with self.subTest(latency=latency):
                    pipeline.set_latency(latency * gst.MSECOND)
                    self.assertTrue(pipeline.recalculate_latency())
                    sleep(.65)
                    before = presented()
                    sleep(.75)
                    self.assertGreaterEqual(presented() - before, 36)
                    self.assertTrue(receiver.video.get_sync())
                    self.assertEqual(receiver.audio_output.get_ts_offset(), receiver.video.get_ts_offset())
                    if latency == 110:
                        self.assertEqual(receiver.video.get_ts_offset(), 0)
        finally:
            pipeline.set_state(gst.State.NULL)

    def test_future_segment_does_not_reduce_a_live_60fps_paired_stream_to_three_fps(self):
        for shift_ms in (350, 900):
            with self.subTest(shift_ms=shift_ms):
                receiver = self.screen_with_audio()
                pipeline, gst = receiver.pipeline, receiver.gst
                # A forward mapping of the sender clock to running time is
                # independent from a pipeline latency event. Exercise both.
                for name in ('picture', 'sound'):
                    pipeline.get_by_name(name).get_static_pad('src').set_offset(shift_ms * gst.MSECOND)
                presented = []
                receiver.video.connect('handoff', lambda *_: presented.append(perf_counter()))
                try:
                    pipeline.set_latency(150 * gst.MSECOND)
                    self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
                    sleep(1.2)
                    start = len(presented)
                    sleep(1)
                    self.assertGreaterEqual(len(presented) - start, 50)
                    self.assertLess(max(b - a for a, b in zip(presented[start:], presented[start+1:])), .150)
                    self.assertEqual(receiver.audio_output.get_ts_offset(), receiver.video.get_ts_offset())
                finally:
                    pipeline.set_state(gst.State.NULL)

    def test_one_track_clock_jump_cannot_starve_live_audio_or_schedule_it_in_the_past(self):
        for track in ('picture', 'sound'):
            with self.subTest(shifted=track):
                receiver = self.screen_with_audio()
                pipeline, gst = receiver.pipeline, receiver.gst
                pipeline.set_latency(240 * gst.MSECOND)
                pipeline.get_by_name(track).get_static_pad('src').set_offset(3000 * gst.MSECOND)
                deadlines = []

                def check_deadline(pad, info):
                    lead = receiver.video_clock.frame_lead(pad, info)
                    if lead is not None:
                        deadlines.append((lead + receiver.audio_output.get_latency()
                                          + receiver.audio_output.get_ts_offset()) / gst.MSECOND)
                    return gst.PadProbeReturn.OK

                receiver.audio_output.get_static_pad('sink').add_probe(gst.PadProbeType.BUFFER, check_deadline)
                try:
                    self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
                    sleep(.7)
                    deadlines.clear()
                    sleep(.7)
                    self.assertGreater(len(deadlines), 20)
                    self.assertGreater(min(deadlines), -80)
                    self.assertLess(max(deadlines), 230)
                    self.assertGreater(receiver.video.get_property('stats').get_value('rendered'), 50)
                finally:
                    pipeline.set_state(gst.State.NULL)

    def test_passive_viewing_survives_a_brief_compositor_stall_without_retiming_pcm(self):
        receiver = self.screen_with_audio()
        pipeline, gst = receiver.pipeline, receiver.gst
        offsets, frames = [], []
        receiver.audio_output.set_property('signal-handoffs', True)
        receiver.audio_output.connect('handoff', lambda sink, *_: offsets.append(sink.get_ts_offset()))

        def present(_sink, buffer, _pad):
            frames.append(buffer.pts)
            if len(frames) in (25, 52):
                sleep(.075)

        receiver.video.connect('handoff', present)
        try:
            pipeline.set_latency(100 * gst.MSECOND)
            self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
            sleep(1.6)
            self.assertGreater(len(frames), 65)
            self.assertGreater(len(offsets), 45)
            self.assertEqual(receiver.video.get_property('max-lateness'), 65 * gst.MSECOND)
            self.assertLessEqual(max(abs(a - b) for a, b in zip(offsets, offsets[1:])), gst.MSECOND)
        finally:
            pipeline.set_state(gst.State.NULL)

    def test_video_only_jitter_cannot_move_audio_write_position(self):
        receiver = self.screen_with_audio()
        clock, gst = receiver.video_clock, receiver.gst
        clock.sink = Mock()
        clock.sink.get_latency.return_value = 130 * gst.MSECOND
        clock.audio = Mock()
        clock.audio.get_latency.return_value = 130 * gst.MSECOND
        clock.audio.get_ts_offset.return_value = 0
        clock.frame_lead = Mock(return_value=0)
        for video_ms in (0, 32, 80, 120, 30, 0):
            clock.decoded_lead = video_ms * gst.MSECOND
            clock.schedule_frame(None, None)
            clock.schedule_audio(None, None)
        clock.audio.set_ts_offset.assert_not_called()
        clock.audio.get_latency.return_value = 208 * gst.MSECOND
        clock.schedule_audio(None, None)
        offset = clock.audio.set_ts_offset.call_args.args[0]
        self.assertLessEqual(abs(offset + 78 * gst.MSECOND), gst.MSECOND)

    def test_future_pts_cannot_starve_the_paired_sink_or_stack_corrections(self):
        receiver = self.screen_with_audio()
        clock = receiver.video_clock
        gst = receiver.gst
        clock.sink = Mock()
        clock.sink.get_latency.return_value = 110 * gst.MSECOND
        clock.sink.get_render_delay.return_value = 0
        clock.frame_lead = Mock(return_value=0)
        for lead in (1000, 1000, 1100, 400, 0):
            clock.decoded_lead = lead * gst.MSECOND
            clock.schedule_frame(None, None)
            self.assertLessEqual(lead + 110 + clock.applied_offset / gst.MSECOND, 150)
            self.assertEqual(clock.applied_offset, min(0, 150 - lead - 110) * gst.MSECOND)
            clock.frame_lead.return_value = lead * gst.MSECOND
            clock.schedule_audio(None, None)
            self.assertEqual(clock.audio.get_ts_offset(), clock.applied_offset)
            clock.frame_lead.return_value = 0

    def test_late_audio_joins_a_shifted_video_and_resumes_shared_timing(self):
        receiver = self.screen_with_audio()
        clock, gst = receiver.video_clock, receiver.gst
        clock.sink = Mock()
        clock.sink.get_latency.return_value = 150 * gst.MSECOND
        clock.sink.get_render_delay.return_value = 0
        clock.audio = None
        clock.frame_lead = Mock(return_value=3000 * gst.MSECOND)
        clock.schedule_frame(None, None)
        self.assertEqual(clock.applied_offset, -3000 * gst.MSECOND)
        audio = gst.ElementFactory.make('fakesink')
        clock.set_paired_mode(audio, 150, False)
        clock.frame_lead.return_value = 0
        clock.schedule_audio(None, None)
        self.assertEqual(audio.get_ts_offset(), 0)
        clock.frame_lead.return_value = 3000 * gst.MSECOND
        clock.schedule_audio(None, None)
        self.assertEqual(audio.get_ts_offset(), clock.applied_offset)
        clock.frame_lead.return_value = 0
        clock.schedule_frame(None, None)
        clock.schedule_audio(None, None)
        self.assertEqual(audio.get_ts_offset(), 0)

    def test_loss_window_is_bounded_and_leaves_control_and_clean_links_alone(self):
        receiver = self.screen_with_audio()
        receiver.fec_decoder = Mock()
        receiver.fec_decoder.get_property.return_value = True
        video = Mock()
        audio = Mock()
        receiver.audio_ssrc = 43
        receiver.jitter = {42: (video, None), 43: (audio, None)}
        video.get_property.return_value.get_value.return_value = 83_000_000
        receiver.configure_video_playout()
        video.set_property.assert_any_call('latency', 208)
        video.set_property.assert_any_call('rtx-max-retries', 5)
        video.set_property.assert_any_call('rtx-retry-timeout', 24)
        audio.set_property.assert_any_call('drop-on-latency', False)
        audio.set_property.assert_any_call('latency', 100)
        self.assertEqual(receiver.video_clock.paired_limit_ms, 214)
        receiver.command({'type': 'interactive-playout', 'enabled': False, 'active': True})
        video.set_property.assert_any_call('latency', 208)
        self.assertTrue(receiver.control_rtp_repair)
        video.set_property.assert_any_call('rtx-retry-timeout', 24)
        audio.set_property.assert_any_call('latency', 45)
        self.assertEqual(receiver.video_clock.paired_limit_ms, 16)
        receiver.fec_decoder.get_property.return_value = False
        receiver.command({'type': 'interactive-playout', 'enabled': False, 'active': False})
        video.set_property.assert_any_call('latency', 100)
        self.assertEqual(receiver.video_clock.paired_limit_ms, 150)

    def test_synchronized_playout_keeps_decoding_while_display_is_blocked(self):
        from sender import load_gstreamer
        try:
            glib, gst, *_ = load_gstreamer()
        except (ImportError, ValueError):
            self.skipTest('Run with the packaged GStreamer Python runtime')

        pipeline = gst.parse_launch(
            'queue name=decoded max-size-buffers=1 max-size-bytes=0 max-size-time=0 '
            '! fakesink name=video async=false signal-handoffs=true')
        receiver = Receiver.__new__(Receiver)
        receiver.gst, receiver.glib, receiver.pipeline = gst, glib, pipeline
        receiver.video = pipeline.get_by_name('video')
        receiver.audio_output = gst.ElementFactory.make('fakesink')
        receiver.video_input_queue = gst.ElementFactory.make('queue')
        receiver.video_output_queue = pipeline.get_by_name('decoded')
        receiver.video_clock = None
        receiver.jitter, receiver.video_ssrc = {}, 42
        receiver.interactive_playout = receiver.remote_control_active = False
        receiver.configure_video_playout()

        source = gst.Pad.new('decoded-frames', gst.PadDirection.SRC)
        self.assertTrue(source.set_active(True))
        self.assertEqual(source.link(receiver.video_output_queue.get_static_pad('sink')), gst.PadLinkReturn.OK)
        display_blocked, release_display, newest_rendered = Event(), Event(), Event()
        rendered, pushed = [], []
        frame_duration = gst.SECOND // 60
        last_frame = 30

        def render(_sink, buffer, _pad):
            rendered.append(buffer.pts)
            if buffer.pts == 0:
                display_blocked.set()
                release_display.wait(5)
            if buffer.pts == last_frame * frame_duration:
                newest_rendered.set()

        def push(frame):
            buffer = gst.Buffer.new()
            buffer.pts = frame * frame_duration
            buffer.duration = frame_duration
            return source.push(buffer)

        def submit_frames():
            for frame in range(1, last_frame + 1):
                pushed.append(push(frame))

        producer = Thread(target=submit_frames, daemon=True)
        receiver.video.connect('handoff', render)
        try:
            self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
            source.push_event(gst.Event.new_stream_start('screen'))
            segment = gst.Segment.new()
            segment.init(gst.Format.TIME)
            source.push_event(gst.Event.new_segment(segment))
            self.assertEqual(push(0), gst.FlowReturn.OK)
            self.assertTrue(display_blocked.wait(2))
            producer.start()
            producer.join(2)
            self.assertFalse(producer.is_alive(), 'The renderer is backpressuring the decoder')
            self.assertEqual(pushed, [gst.FlowReturn.OK] * last_frame)
            # Clocked playback needs room to schedule consecutive frames.
            queued = receiver.video_output_queue.get_property('current-level-buffers')
            self.assertGreater(queued, 1)
            self.assertLess(queued, last_frame)
            self.assertTrue(receiver.video.get_property('sync'))
            release_display.set()
            self.assertTrue(newest_rendered.wait(2))
            self.assertGreater(rendered[1], frame_duration)
        finally:
            release_display.set()
            pipeline.set_state(gst.State.NULL)
            source.set_active(False)
            if producer.ident is not None:
                producer.join(2)

    def test_fec_grace_keeps_retransmission_quick_without_recent_dense_repair(self):
        receiver = Receiver.__new__(Receiver)
        receiver.video_ssrc = 91
        receiver.gst = Mock(MSECOND=1_000_000)
        receiver.video_nack = True
        receiver.interactive_playout = receiver.remote_control_active = False
        receiver.pipeline = Mock()
        receiver.audio_output = receiver.video_clock = None
        jitter = Mock()
        receiver.jitter = {91: (jitter, None)}
        receiver.fec_decoder = Mock()
        receiver.fec_decoder.get_property.return_value = False
        receiver.configure_fec_rtx()
        self.assertIn(('rtx-delay', -1), [call.args for call in jitter.set_property.call_args_list])
        self.assertIn(('rtx-delay-reorder', 3), [call.args for call in jitter.set_property.call_args_list])
        jitter.set_property.reset_mock()
        receiver.fec_decoder.get_property.return_value = True
        jitter.get_property.return_value.get_value.return_value = 70_000_000
        receiver.configure_fec_rtx()
        self.assertIn(('rtx-delay', 10), [call.args for call in jitter.set_property.call_args_list])
        jitter.set_property.assert_any_call('latency', 208)
        jitter.set_property.assert_any_call('rtx-retry-timeout', 24)
        jitter.set_property.assert_any_call('rtx-max-retries', 5)
        jitter.set_property.reset_mock()
        jitter.get_property.return_value.get_value.return_value = 28_000_000
        receiver.configure_fec_rtx()
        jitter.set_property.assert_any_call('rtx-retry-timeout', -1)
        jitter.set_property.assert_any_call('rtx-max-retries', -1)
        receiver.fec_decoder.get_property.return_value = False
        receiver.configure_fec_rtx()
        jitter.set_property.assert_any_call('latency', 100)

    def test_partial_recovery_idr_never_releases_dependent_frames(self):
        recovery = RtpFrameRecovery()
        recovery.packet(65535, 100, 10, True)
        recovery.packet(0, 200, 20, True)
        self.assertTrue(recovery.accept(20, False))
        # Sequence 1 carried the first slice of the recovery IDR.
        self.assertTrue(recovery.packet(2, 300, 30, True))
        self.assertFalse(recovery.accept(30, True))
        recovery.packet(3, 400, 40, True)
        self.assertFalse(recovery.accept(40, False))
        recovery.packet(4, 500, 50, False)
        self.assertFalse(recovery.accept(50, True))
        recovery.packet(5, 500, 50, True)
        self.assertTrue(recovery.accept(50, True))
        recovery.packet(6, 600, 60, True)
        self.assertTrue(recovery.accept(60, False))

    def test_repair_starts_on_nacks_before_fec_and_expires_without_further_reports(self):
        receiver = self.screen_with_audio()
        receiver.fec_decoder = None
        receiver.audio_ssrc = 43
        video = Mock()
        receiver.jitter = {42: (video, None), 43: (Mock(), None)}
        counters = {'num-pushed': 120, 'rtx-count': 10, 'num-lost': 1}
        stats = Mock()
        stats.get_value.side_effect = counters.get
        video.get_property.side_effect = lambda key: stats if key == 'stats' else 100
        receiver.sample_repair(1_000_000_000)
        self.assertFalse(receiver.viewing_repair)
        counters.update({'num-pushed': 180, 'rtx-count': 24})
        receiver.sample_repair(1_100_000_000)
        self.assertTrue(receiver.viewing_repair)
        video.set_property.assert_any_call('latency', 208)
        receiver.sample_repair(2_000_000_000)
        self.assertTrue(receiver.viewing_repair)
        # Many packets still missing after RTX signals a bottleneck. Keep
        # the presentation window but stop amplifying the retransmissions.
        counters.update({'num-pushed': 220, 'rtx-count': 154, 'num-lost': 36})
        receiver.sample_repair(2_150_000_000)
        video.set_property.assert_any_call('rtx-max-retries', 1)
        self.assertTrue(receiver.viewing_repair)
        receiver.sample_repair(3_000_000_000)
        video.set_property.reset_mock()
        receiver.sample_repair(3_350_000_000)
        video.set_property.assert_any_call('rtx-max-retries', 5)
        receiver.sample_repair(5_000_000_000)
        self.assertFalse(receiver.viewing_repair)
        counters.update({'num-pushed': 10, 'rtx-count': 1, 'num-lost': 0})
        receiver.sample_repair(5_200_000_000)
        self.assertFalse(receiver.viewing_repair)
        receiver.remote_control_active = True
        counters.update({'num-pushed': 110, 'rtx-count': 60})
        receiver.sample_repair(5_500_000_000)
        self.assertFalse(receiver.viewing_repair)

    def test_damaged_keyframe_gets_a_bounded_early_retry_during_viewing_repair(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst, receiver.glib = Mock(MSECOND=1_000_000), Mock()
        receiver.video_input_queue, receiver.video_force_key_unit = Mock(), Mock()
        receiver.video_recovery = RtpFrameRecovery()
        receiver.keyframe_retry = None
        receiver.last_keyframe_request_ns = 1_000_000_000
        receiver.viewing_repair = True
        receiver.start_keyframe_retry()
        period, retry = receiver.glib.timeout_add.call_args.args
        self.assertLessEqual(period, 250)
        with patch('receiver.perf_counter_ns', side_effect=[1_120_000_000, 1_250_000_000]):
            retry()
            retry()
        receiver.video_input_queue.get_static_pad.return_value.push_event.assert_called_once()

    def test_unanswered_keyframe_request_retries_until_recovery(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst = Mock(MSECOND=1_000_000)
        receiver.glib = Mock()
        receiver.video_input_queue = Mock()
        receiver.video_force_key_unit = Mock()
        receiver.video_recovery = RtpFrameRecovery()
        receiver.keyframe_retry = None
        receiver.last_keyframe_request_ns = None
        first_request = Mock()
        first_request.get_event.return_value.get_structure.return_value.get_name.return_value = 'GstForceKeyUnit'

        receiver.track_keyframe_request(None, first_request)
        receiver.glib.idle_add.assert_called_once_with(receiver.start_keyframe_retry)
        receiver.start_keyframe_retry()
        receiver.start_keyframe_retry()
        receiver.glib.timeout_add.assert_called_once()
        _, retry = receiver.glib.timeout_add.call_args.args
        with patch('receiver.perf_counter_ns', return_value=receiver.last_keyframe_request_ns + 500_000_000):
            self.assertTrue(retry())
        receiver.video_input_queue.get_static_pad.return_value.push_event.assert_called_once_with(
            receiver.video_force_key_unit.return_value)
        receiver.video_recovery.packet(1, 100, 10, True)
        receiver.video_recovery.packet(3, 200, 20, True)
        receiver.stop_keyframe_retry()
        receiver.glib.source_remove.assert_not_called()
        receiver.video_recovery.packet(4, 300, 30, True)
        self.assertTrue(receiver.video_recovery.accept(30, True))
        receiver.stop_keyframe_retry()
        receiver.glib.source_remove.assert_called_once_with(receiver.glib.timeout_add.return_value)
        self.assertIsNone(receiver.keyframe_retry)

    def test_confirmed_gap_starts_keyframe_recovery_without_waiting_for_the_retry_timer(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst, receiver.glib = Mock(MSECOND=1_000_000), Mock()
        receiver.video_input_queue, receiver.video_force_key_unit = Mock(), Mock()
        receiver.video_recovery = RtpFrameRecovery()
        receiver.keyframe_retry = receiver.last_keyframe_request_ns = None
        receiver.video_recovery.packet(1, 100, 10, True)
        receiver.video_recovery.packet(3, 200, 20, True)

        receiver.start_keyframe_retry(immediate=True)
        upstream = receiver.video_input_queue.get_static_pad.return_value
        upstream.push_event.assert_called_once()
        receiver.start_keyframe_retry(immediate=True)
        upstream.push_event.assert_called_once()
        receiver.glib.timeout_add.assert_called_once()

    def test_interactive_playout_keeps_retransmission_window_and_bounds_video_queues(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst = Mock(MSECOND=1_000_000, CLOCK_TIME_NONE=2**64 - 1)
        receiver.glib = Mock()
        receiver.video = Mock()
        receiver.audio_output = None
        receiver.video_input_queue = Mock()
        receiver.video_output_queue = Mock()
        receiver.video_clock = Mock()
        receiver.fec_decoder = None
        receiver.video_ssrc = 42
        receiver.video_nack = True
        video_buffer, audio_buffer = Mock(), Mock()
        receiver.jitter = {42: (video_buffer, FrameTiming()), 43: (audio_buffer, FrameTiming())}
        receiver.interactive_playout = False
        receiver.remote_control_active = False

        receiver.command({'type': 'interactive-playout', 'enabled': True})
        video_buffer.set_property.assert_any_call('latency', 160)
        video_buffer.set_property.assert_any_call('drop-on-latency', True)
        video_buffer.set_property.assert_any_call('do-retransmission', True)
        video_buffer.set_property.assert_any_call('rtx-next-seqnum', False)
        receiver.video.set_property.assert_called_with('sync', False)
        receiver.video_input_queue.set_property.assert_called_once_with('max-size-time', 48_000_000)
        receiver.video_output_queue.set_property.assert_any_call('max-size-buffers', 1)
        audio_buffer.set_property.assert_not_called()

        video_buffer.set_property.reset_mock()
        receiver.video_output_queue.set_property.reset_mock()
        receiver.audio_output = Mock()
        receiver.audio_output.get_latency.return_value = 100_000_000
        receiver.configure_audio_playout()
        receiver.audio_ssrc = 43
        receiver.configure_video_playout()
        receiver.video.set_property.assert_called_with('sync', False)
        video_buffer.set_property.assert_any_call('latency', 45)
        audio_buffer.set_property.assert_any_call('latency', 45)
        audio_buffer.set_property.assert_any_call('do-lost', True)

        video_buffer.set_property.reset_mock()
        receiver.command({'type': 'interactive-playout', 'enabled': False, 'active': True})
        receiver.pipeline = Mock()
        receiver.audio_output.get_latency.return_value = 180_000_000
        receiver.recalculate_latency()
        video_buffer.set_property.assert_any_call('latency', 80)
        receiver.video.set_property.assert_called_with('sync', True)
        receiver.video_input_queue.set_property.assert_called_with('max-size-time', 80_000_000)
        audio_buffer.set_property.assert_any_call('latency', 45)

        video_buffer.set_property.reset_mock()
        receiver.command({'type': 'interactive-playout', 'enabled': False, 'active': False})
        video_buffer.set_property.assert_any_call('latency', 100)
        audio_buffer.set_property.assert_any_call('latency', 100)

    def test_h26x_assembles_access_units_and_applies_negotiated_feedback(self):
        for codec, nack in product(('H264', 'H265'), (True, None)):
            with self.subTest(codec=codec, nack=nack):
                receiver = Receiver.__new__(Receiver)
                receiver.gst = Mock(MSECOND=1_000_000)
                receiver.glib = Mock()
                receiver.pipeline = Mock()
                receiver.audio_output = None
                receiver.video_clock = None
                receiver.interactive_playout = False
                receiver.remote_control_active = False
                receiver.fec_decoder = None
                jitterbuffer = Mock()
                receiver.jitter = {42: (jitterbuffer, FrameTiming())}
                receiver.video_overlay = Mock()
                receiver.window = Mock()
                receiver.catalog = DecoderCatalog(lambda _: True)
                elements = {}
                receiver.make = lambda name: elements.setdefault(name, Mock())
                receiver.link_track = Mock()

                caps = Mock()
                caps.get_value.side_effect = {'ssrc': 42, 'rtcp-fb-nack': nack, 'rtcp-fb-nack-pli': True}.get
                receiver.attach_video(Mock(), codec, caps)

                fmt = codec.lower()
                depay = elements[f'rtp{fmt}depay']
                depay.set_property.assert_any_call('request-keyframe', True)
                depay.set_property.assert_any_call('wait-for-keyframe', True)
                receiver.gst.Caps.from_string.assert_called_once_with(f'video/x-{fmt},alignment=au')
                chain = receiver.link_track.call_args.args[1]
                self.assertEqual(chain[1:4], [depay, elements['capsfilter'], elements[f'{fmt}parse']])
                if nack:
                    jitterbuffer.set_property.assert_any_call('do-retransmission', True)
                else:
                    self.assertNotIn(('do-retransmission', True),
                                     [call.args for call in jitterbuffer.set_property.call_args_list])

    def test_initial_feedback_budget_is_shared_across_ssrcs_and_returns_to_auto(self):
        rx = Receiver.__new__(Receiver)
        rx.gst = Mock(MSECOND=1_000_000)
        rx.glib, rx.jitter, rx.video_ssrc = Mock(), {}, 12
        rtpbin = Mock()
        session = rtpbin.emit.return_value
        properties = {'twcc-feedback-interval': 0, 'rtcp-min-interval': 5_000_000_000, 'bandwidth': 0.0}
        session.get_property.side_effect = properties.__getitem__
        session.set_property.side_effect = properties.__setitem__
        rx.on_jitterbuffer(rtpbin, Mock(), 0, 43)
        rx.on_jitterbuffer(rtpbin, Mock(), 0, 12)
        self.assertGreaterEqual(properties['bandwidth'], 1_000_000)
        rx.glib.timeout_add.assert_called_once()
        duration, restore = rx.glib.timeout_add.call_args.args
        self.assertLessEqual(duration, 5000)
        self.assertFalse(restore())
        self.assertEqual(properties['bandwidth'], 0)
        rx.on_jitterbuffer(rtpbin, Mock(), 0, 51)
        self.assertEqual(properties['bandwidth'], 0)
        # A configured session has its own feedback policy.
        properties['bandwidth'] = 500_000
        rx.jitter.clear()
        rx.on_jitterbuffer(rtpbin, Mock(), 0, 52)
        self.assertEqual(properties['bandwidth'], 500_000)

    def test_batches_twcc_and_schedules_regular_rtcp_for_timely_rtx(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst = Mock(MSECOND=1_000_000)
        receiver.jitter = {}
        receiver.video_ssrc = None
        rtpbin = Mock()
        session = rtpbin.emit.return_value
        session.get_property.return_value = (1 << 64) - 1

        receiver.on_jitterbuffer(rtpbin, Mock(), 2, 42)

        rtpbin.emit.assert_called_once_with('get-internal-session', 2)
        session.set_property.assert_any_call('twcc-feedback-interval', 250_000_000)
        session.set_property.assert_any_call('rtcp-min-interval', 55_000_000)

    def test_only_advertises_codecs_with_a_depayloader_and_decoder(self):
        available = {
            'rtph265depay', 'h265parse', 'd3d11h265dec', 'avdec_h265',
            'rtpvp8depay', 'vp8dec', 'd3d11av1dec',
            'rtph264depay', 'h264parse',
        }
        catalog = DecoderCatalog(available.__contains__)
        self.assertEqual(catalog.codecs(), ['H265', 'VP8'])
        self.assertEqual(catalog.chain('H265'), ['rtph265depay', 'h265parse'])
        self.assertEqual(catalog.decoders('H265'), ['d3d11h265dec', 'avdec_h265'])
        self.assertEqual(catalog.decoders('VP8'), ['vp8dec'])

    def test_timings_match_by_timestamp_and_exclude_unmatched_samples(self):
        timing = FrameTiming()
        timing.start(10, 1_000_000)
        timing.start(20, 1_000_200)
        timing.finish(20, 2_000_200)
        timing.finish(30, 5_000_000)
        timing.finish(10, 3_000_000)
        self.assertEqual(timing.count, 2)
        self.assertAlmostEqual(timing.seconds, 0.003)

    def test_stats_preserve_route_and_rtp_counter_names(self):
        source = [
            {'id': 'transport', 'type': 'transport', 'selected-candidate-pair-id': 'pair'},
            {'id': 'pair', 'type': 'candidate-pair', 'local-candidate-id': 'local'},
            {'id': 'local', 'type': 'local-candidate', 'candidate-type': 'relay'},
            {'id': 'inbound', 'type': 'inbound-rtp', 'packets-received': 42, 'codec-id': 'h265'},
        ]
        result = {stat['id']: stat for stat in plain_stats(source)}
        self.assertEqual(result['transport']['selectedCandidatePairId'], 'pair')
        self.assertEqual(result['pair']['state'], 'succeeded')
        self.assertEqual(result['local']['candidateType'], 'relay')
        self.assertEqual(result['inbound']['codecId'], 'h265')
        self.assertEqual(result['inbound']['packetsReceived'], 42)

    def test_counts_only_assembled_frames_and_keeps_their_presentation_timestamps(self):
        timing = VideoFrameTiming()
        timing.packet(100, 1, 1_000_000)
        timing.packet(100, 2, 3_000_000)
        timing.packet(100, 2, 6_000_000)  # A duplicate does not extend assembly time.
        timing.marker(100, 10_000_000)
        timing.marker(101, 20_000_000)  # A depayloader may discard an incomplete frame.
        timing.packet(102, 3, 7_000_000)
        timing.marker(102, 30_000_000)
        timing.complete(10_000_000)
        timing.complete(10_000_000)
        timing.complete(30_000_000)
        self.assertEqual(timing.received, 2)
        self.assertEqual(timing.multi_packet, 1)
        self.assertAlmostEqual(timing.assembly_seconds, .002)
        self.assertEqual(timing.timestamp(10_000_000), 100)
        self.assertIsNone(timing.timestamp(20_000_000))

    def test_counts_a_completed_stall_without_counting_hidden_time(self):
        timing = PlaybackTiming()
        for index in range(31):
            timing.rendered(index * 17_000_000, 1)
        timing.rendered(770_000_000, 1)
        timing.reset()
        timing.rendered(3_000_000_000, 1)
        timing.rendered(3_017_000_000, 1)
        self.assertEqual(timing.freezes, 1)
        self.assertAlmostEqual(timing.freeze_seconds, .26)


if __name__ == '__main__':
    unittest.main()

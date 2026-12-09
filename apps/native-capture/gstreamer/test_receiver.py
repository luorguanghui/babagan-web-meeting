import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from receiver import DecoderCatalog, FrameTiming, PlaybackTiming, Receiver, VideoFrameTiming, plain_stats


class ReceiverTests(unittest.TestCase):
    def test_interactive_playout_changes_only_video_and_restores_normal_playback(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst = Mock(MSECOND=1_000_000)
        receiver.glib = Mock()
        receiver.video = Mock()
        receiver.audio_output = None
        receiver.video_input_queue = Mock()
        receiver.video_output_queue = Mock()
        receiver.video_ssrc = 42
        video_buffer, audio_buffer = Mock(), Mock()
        receiver.jitter = {42: (video_buffer, FrameTiming()), 43: (audio_buffer, FrameTiming())}
        receiver.interactive_playout = False

        receiver.command({'type': 'interactive-playout', 'enabled': True})
        self.assertIn(('latency', 24), [call.args for call in video_buffer.set_property.call_args_list])
        self.assertIn(('drop-on-latency', True), [call.args for call in video_buffer.set_property.call_args_list])
        receiver.video.set_property.assert_called_with('sync', False)
        receiver.video_input_queue.set_property.assert_called_once_with('max-size-time', 48_000_000)
        audio_buffer.set_property.assert_not_called()

        receiver.audio_output = Mock()
        receiver.configure_video_playout()
        self.assertIn(('ts-offset', -30_000_000), [call.args for call in receiver.video.set_property.call_args_list])
        receiver.video.set_property.assert_called_with('sync', True)
        video_buffer.set_property.assert_any_call('latency', 80)
        receiver.audio_output.set_property.assert_not_called()
        audio_buffer.set_property.assert_not_called()

        receiver.command({'type': 'interactive-playout', 'enabled': False})
        self.assertIn(('latency', 80), [call.args for call in video_buffer.set_property.call_args_list])
        self.assertIn(('drop-on-latency', False), [call.args for call in video_buffer.set_property.call_args_list])
        receiver.video.set_property.assert_called_with('sync', True)
        receiver.video.set_property.assert_any_call('ts-offset', 0)
        receiver.video_input_queue.set_property.assert_called_with('max-size-time', 1_000_000_000)
        audio_buffer.set_property.assert_not_called()

    def test_batches_transport_feedback_for_the_active_rtp_session(self):
        receiver = Receiver.__new__(Receiver)
        receiver.gst = Mock(MSECOND=1_000_000)
        receiver.jitter = {}
        receiver.video_ssrc = None
        rtpbin = Mock()
        session = rtpbin.emit.return_value
        session.get_property.return_value = (1 << 64) - 1

        receiver.on_jitterbuffer(rtpbin, Mock(), 2, 42)

        rtpbin.emit.assert_called_once_with('get-internal-session', 2)
        session.set_property.assert_called_once_with('twcc-feedback-interval', 150_000_000)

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

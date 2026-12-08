import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from receiver import DecoderCatalog, FrameTiming, plain_stats


class ReceiverTests(unittest.TestCase):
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


if __name__ == '__main__':
    unittest.main()

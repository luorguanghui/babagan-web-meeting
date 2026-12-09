import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from rs_fec import advertise_fec, confirm_fec


OFFER = ('v=0\r\na=group:BUNDLE video audio\r\n'
         'm=video 9 UDP/TLS/RTP/SAVPF 96 97\r\na=mid:video\r\n'
         'a=rtpmap:96 H265/90000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\n'
         'm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\na=rtpmap:111 opus/48000/2\r\n')


class FecNegotiationTests(unittest.TestCase):
    def test_advertises_a_separate_payload_on_native_video(self):
        result = advertise_fec(OFFER)
        self.assertIn('m=video 9 UDP/TLS/RTP/SAVPF 96 97 126\r\n', result)
        self.assertIn('a=rtpmap:126 BABAGAN-RS-FEC/90000\r\n', result)
        self.assertIn('a=x-babagan-rs-fec:1\r\n', result)
        self.assertEqual(result.split('m=audio')[1], OFFER.split('m=audio')[1])
        self.assertEqual(advertise_fec(result), result)

    def test_declines_payload_collision_or_incompatible_media(self):
        for sdp in (OFFER.replace('111', '126'), OFFER.replace(' 96 97', ' 100 97'),
                    OFFER.replace('m=video 9', 'm=video 0')):
            self.assertEqual(advertise_fec(sdp), sdp)

    def test_answer_confirms_only_if_the_peer_kept_the_fec_payload(self):
        single = advertise_fec(OFFER).replace('a=x-babagan-rs-fec:1\r\n', '')
        self.assertIn('a=x-babagan-rs-fec:1\r\n', confirm_fec(single))
        self.assertEqual(confirm_fec(OFFER), OFFER)
        malformed = single.replace('BABAGAN-RS-FEC/90000', 'BABAGAN-RS-FEC/48000')
        self.assertEqual(confirm_fec(malformed), malformed)

import io
import struct
import unittest
from types import SimpleNamespace

import sender


class SenderProtocolTest(unittest.TestCase):
    def test_accepts_binary_and_json_records(self):
        body = b'K' + struct.pack('>Q', 1790000000000000) + b'\x01\x02'
        stream = io.BytesIO(struct.pack('>I', len(body)) + body)
        self.assertEqual(sender.read_record(stream), (b'K', body[1:]))
        self.assertIsNone(sender.read_record(stream))

    def test_reads_complete_record_from_partial_pipe_reads(self):
        class PartialPipe(io.BytesIO):
            def read(self, size):
                return super().read(min(size, 2))
        command = b'J{}'
        pipe = PartialPipe(struct.pack('>I', len(command)) + command)
        self.assertEqual(sender.read_record(pipe), (b'J', b'{}'))

    def test_rejects_truncated_and_overlong_records(self):
        with self.assertRaises(ValueError):
            sender.read_record(io.BytesIO(b'\x00\x01'))
        with self.assertRaises(ValueError):
            sender.read_record(io.BytesIO(struct.pack('>I', sender.MAX_RECORD + 1)))
        with self.assertRaises(ValueError):
            sender.read_record(io.BytesIO(struct.pack('>I', 6) + b'J{}'))

    def test_video_overflow_waits_for_independent_key_without_dropping_audio(self):
        pending = sender.Inbox()
        pending.put(b'K', b'first')
        pending.put(b'A', b'audio')
        for _ in range(sender.MAX_VIDEO_INBOX):
            pending.put(b'V', b'delta')
        self.assertTrue(pending.need_keyframe)
        pending.put(b'V', b'discard')
        pending.put(b'J', b'{}')
        pending.put(b'K', b'new')
        pending.put(b'V', b'dependent')
        self.assertEqual(pending.take(), [(b'A', b'audio'), (b'J', b'{}'),
                                          (b'K', b'new'), (b'V', b'dependent')])

    def test_only_explicit_selected_non_relay_pairs_allow_control(self):
        def candidate(kind):
            return SimpleNamespace(stats=SimpleNamespace(type=kind))
        pair = SimpleNamespace(local=candidate('host'), remote=candidate('relay'))
        self.assertEqual(sender.selected_candidate_types(pair), ('host', 'relay'))
        self.assertFalse(sender.is_direct_pair(*sender.selected_candidate_types(pair)))
        pair.remote = candidate('srflx')
        self.assertTrue(sender.is_direct_pair(*sender.selected_candidate_types(pair)))
        self.assertEqual(sender.selected_candidate_types(None), (None, None))

    def test_filters_fake_ip_tun_apipa_and_link_local_host_candidates(self):
        self.assertTrue(sender.is_fake_ip('198.18.1.204'))
        self.assertTrue(sender.is_fake_ip('198.19.255.1'))
        self.assertTrue(sender.is_fake_ip('2001:2::121'))
        self.assertFalse(sender.is_fake_ip('47.110.43.33'))
        self.assertFalse(sender.is_fake_ip('10.110.107.153'))

        dropped = [
            'candidate:1 1 UDP 2015363327 198.18.0.1 60661 typ host',
            'candidate:4 1 UDP 2015363583 fdfe:dcba:9876::1 60662 typ host',
            'candidate:7 1 UDP 2015363839 fe80::1333:1c49:c4f0:a734 60663 typ host',
            'candidate:10 1 UDP 2015364095 169.254.201.213 60664 typ host',
        ]
        for line in dropped:
            self.assertFalse(sender.should_publish_local_candidate(line), line)

        kept = [
            'candidate:22 1 UDP 2015365119 10.110.107.153 60668 typ host',
            'candidate:13 1 UDP 2015364351 240e:608:702:8000:6d6b:f669:cf37:800e 60666 typ host',
            'candidate:25 1 UDP 1679820799 221.212.116.6 59503 typ srflx raddr 10.110.107.153 rport 59503',
            'candidate:30 1 UDP 16777215 47.110.43.33 49152 typ relay raddr 221.212.116.6 rport 59503',
            '',
        ]
        for line in kept:
            self.assertTrue(sender.should_publish_local_candidate(line), line)

    def test_ice_uris_rewrites_stun_and_turn_but_preserves_turns_hostname(self):
        calls = []

        def resolver(host):
            calls.append(host)
            return '47.110.43.33' if host == 'turn.babagan.cloud' else None

        servers = [
            {'urls': ['stun:turn.babagan.cloud:3478']},
            {
                'urls': [
                    'turn:turn.babagan.cloud:3478?transport=udp',
                    'turn:turn.babagan.cloud:3478?transport=tcp',
                    'turns:turn.babagan.cloud:5349?transport=tcp',
                ],
                'username': 'u:1',
                'credential': 'p/2',
            },
        ]
        result = list(sender.ice_uris(servers, resolve_host=resolver))
        self.assertEqual(calls, ['turn.babagan.cloud'])
        self.assertEqual(result, [
            ('stun', 'stun://47.110.43.33:3478'),
            ('turn', 'turn://u%3A1:p%2F2@47.110.43.33:3478?transport=udp'),
            ('turn', 'turn://u%3A1:p%2F2@47.110.43.33:3478?transport=tcp'),
            ('turns', 'turns://u%3A1:p%2F2@turn.babagan.cloud:5349?transport=tcp'),
        ])

    def test_resolve_ice_hostname_bypasses_fake_ip_and_falls_back_to_doh(self):
        # Real OS DNS result: no bypass needed.
        udp_called = []
        self.assertIsNone(sender.resolve_ice_hostname(
            'turn.babagan.cloud',
            uplink_ipv4s=('10.110.107.153',),
            getaddrinfo_fn=lambda host, port: [(2, 2, 17, '', ('47.110.43.33', 0))],
            udp_query_fn=lambda *a, **kw: udp_called.append(a) or [],
            doh_query_fn=lambda host: '1.2.3.4',
        ))
        self.assertEqual(udp_called, [])

        # Fake-IP OS DNS result: uses direct physical UDP DNS first.
        resolved = sender.resolve_ice_hostname(
            'turn.babagan.cloud',
            uplink_ipv4s=('10.110.107.153',),
            getaddrinfo_fn=lambda host, port: [(2, 2, 17, '', ('198.18.1.204', 0))],
            udp_query_fn=lambda host, servers, bind_ip=None: ['198.18.1.204', '47.110.43.33'],
            doh_query_fn=lambda host: None,
        )
        self.assertEqual(resolved, '47.110.43.33')

        # UDP blocked: falls back to DoH.
        resolved_doh = sender.resolve_ice_hostname(
            'turn.babagan.cloud',
            uplink_ipv4s=('10.110.107.153',),
            getaddrinfo_fn=lambda host, port: [(2, 2, 17, '', ('198.18.1.204', 0))],
            udp_query_fn=lambda host, servers, bind_ip=None: [],
            doh_query_fn=lambda host: '47.110.43.33',
        )
        self.assertEqual(resolved_doh, '47.110.43.33')

    def test_dns_a_query_and_response_parser(self):
        txid, query = sender._build_dns_a_query('turn.babagan.cloud')
        self.assertIsNotNone(query)
        qname = query[12:-4]
        # Build a valid DNS response with one A record for 47.110.43.33.
        answer = b'\xc0\x0c' + struct.pack('>HHIH', 1, 1, 60, 4) + bytes([47, 110, 43, 33])
        response = struct.pack('>HHHHHH', txid, 0x8180, 1, 1, 0, 0) + qname + struct.pack('>HH', 1, 1) + answer
        self.assertEqual(sender._parse_dns_a_response(response, txid), ['47.110.43.33'])
        self.assertEqual(sender._parse_dns_a_response(response, txid ^ 1), [])


if __name__ == '__main__':
    unittest.main()

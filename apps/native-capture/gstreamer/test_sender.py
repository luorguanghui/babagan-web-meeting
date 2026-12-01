import io
import struct
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call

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
            'candidate:12 1 UDP 2015364095 ::ffff:192.168.1.2 60664 typ host',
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

    def test_publishes_private_ipv6_only_from_a_selected_physical_interface(self):
        candidate = 'candidate:13 1 UDP 2015364351 fd00:12:0:0::4 60666 typ host'
        self.assertTrue(sender.should_publish_local_candidate(candidate, {'fd00:12::4'}))
        self.assertFalse(sender.should_publish_local_candidate(candidate, {'fd00:12::5'}))

    def test_windows_keeps_ipv6_lan_and_prefers_temporary_addresses_per_prefix(self):
        candidates = [
            ('192.168.1.2', 4, 0, 24),  # Preferred address
            ('2606:4700:41:a::1', 4, 4, 64),  # Link-derived identifier
            ('2606:4700:41:a:54d2:3eab:9:10', 4, 5, 128),  # Temporary address
            ('2606:4700:41:b::2', 4, 4, 64),
            ('2606:4700:41:c::2', 1, 5, 64),  # DAD still tentative
            ('fd00:89::4', 4, 1, 64),
            ('fe80::4', 4, 0, 64),
            ('2001:2::4', 4, 0, 64),
        ]
        self.assertEqual([str(ip) for ip in sender._select_windows_unicast(candidates)], [
            '192.168.1.2', '2606:4700:41:a:54d2:3eab:9:10', '2606:4700:41:b::2', 'fd00:89::4',
        ])

    def test_healthy_aaaa_never_invokes_an_ipv4_dns_fallback(self):
        udp_query, doh_query = Mock(), Mock()
        result = sender.resolve_ice_hostname(
            'ice.example.com', local_families={6},
            getaddrinfo_fn=lambda *args: [(sender.socket.AF_INET6, 2, 17, '', ('2606:4700:41::1', 0, 0, 0))],
            udp_query_fn=udp_query, doh_query_fn=doh_query,
        )
        self.assertEqual(result, sender.IceHostResolution((), frozenset({6})))
        udp_query.assert_not_called()
        doh_query.assert_not_called()

    def test_prefers_dual_stack_stun_or_a_compatible_literal_for_ipv6_only(self):
        servers = [{'urls': [
            'stun:1.2.3.4:3478', 'stun:[2606:4700:41::1]:3478', 'stun:both.example.com:3478',
        ]}]
        def resolve(_host):
            return sender.IceHostResolution((), frozenset({4, 6}))
        uris = list(sender.ice_uris(servers, resolve_host=resolve))
        self.assertEqual(sender.preferred_stun_uri(uris, {4, 6}), 'stun://both.example.com:3478')
        self.assertEqual(sender.preferred_stun_uri(uris[:2], {6}), 'stun://[2606:4700:41::1]:3478')
        self.assertEqual(sender.preferred_stun_uri(uris[:2], {4, 6}, {6}), 'stun://[2606:4700:41::1]:3478')
        self.assertIsNone(sender.preferred_stun_uri(uris[:1], {6}))

    def test_mixed_fake_and_real_dns_keeps_real_ipv6_available_to_turn(self):
        ipv6 = '2606:4700:41::1'
        ipv4 = '47.110.43.33'
        result = sender.resolve_ice_hostname(
            'ice.example.com', local_families={4, 6},
            getaddrinfo_fn=lambda *args: [
                (sender.socket.AF_INET, 2, 17, '', ('198.18.0.1', 0)),
                (sender.socket.AF_INET6, 2, 17, '', (ipv6, 0, 0, 0)),
            ],
            udp_query_fn=lambda *args, **kwargs: [ipv4], doh_query_fn=Mock(),
        )
        uris = list(sender.ice_uris([{'urls': ['turn:ice.example.com:3478?transport=udp'],
                                    'username': 'u', 'credential': 'p'}], resolve_host=lambda _: result))
        self.assertEqual({uri for _, uri, _ in uris}, {
            'turn://u:p@47.110.43.33:3478?transport=udp',
            'turn://u:p@[2606:4700:41::1]:3478?transport=udp',
        })

    def test_ice_uris_rewrites_stun_and_turn_but_preserves_turns_hostname(self):
        calls = []

        def resolver(host):
            calls.append(host)
            return sender.IceHostResolution(('47.110.43.33',), frozenset({4}))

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
        result = [(scheme, uri) for scheme, uri, _ in sender.ice_uris(servers, resolve_host=resolver)]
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
        self.assertEqual(sender.resolve_ice_hostname(
            'turn.babagan.cloud',
            uplink_ipv4s=('10.110.107.153',),
            getaddrinfo_fn=lambda host, port: [(2, 2, 17, '', ('47.110.43.33', 0))],
            udp_query_fn=lambda *a, **kw: udp_called.append(a) or [],
            doh_query_fn=lambda host: '1.2.3.4',
        ), sender.IceHostResolution((), frozenset({4})))
        self.assertEqual(udp_called, [])

        # Fake-IP OS DNS result: uses direct physical UDP DNS first.
        resolved = sender.resolve_ice_hostname(
            'turn.babagan.cloud',
            uplink_ipv4s=('10.110.107.153',),
            getaddrinfo_fn=lambda host, port: [(2, 2, 17, '', ('198.18.1.204', 0))],
            udp_query_fn=lambda host, servers, bind_ip=None: ['198.18.1.204', '47.110.43.33'],
            doh_query_fn=lambda host: None,
        )
        self.assertEqual(resolved, sender.IceHostResolution(('47.110.43.33',), frozenset({4})))

        # UDP blocked: falls back to DoH.
        resolved_doh = sender.resolve_ice_hostname(
            'turn.babagan.cloud',
            uplink_ipv4s=('10.110.107.153',),
            getaddrinfo_fn=lambda host, port: [(2, 2, 17, '', ('198.18.1.204', 0))],
            udp_query_fn=lambda host, servers, bind_ip=None: [],
            doh_query_fn=lambda host: '47.110.43.33',
        )
        self.assertEqual(resolved_doh, sender.IceHostResolution(('47.110.43.33',), frozenset({4})))

    def test_dns_a_query_and_response_parser(self):
        txid, query = sender._build_dns_a_query('turn.babagan.cloud')
        self.assertIsNotNone(query)
        qname = query[12:-4]
        # Build a valid DNS response with one A record for 47.110.43.33.
        answer = b'\xc0\x0c' + struct.pack('>HHIH', 1, 1, 60, 4) + bytes([47, 110, 43, 33])
        response = struct.pack('>HHHHHH', txid, 0x8180, 1, 1, 0, 0) + qname + struct.pack('>HH', 1, 1) + answer
        self.assertEqual(sender._parse_dns_a_response(response, txid), ['47.110.43.33'])
        self.assertEqual(sender._parse_dns_a_response(response, txid ^ 1), [])


class SenderOfferTest(unittest.TestCase):
    def test_hevc_offer_waits_for_encoder_level_and_uses_the_actual_profile(self):
        runtime = sender.Sender((Mock(), None, None, None, None), Mock())
        runtime.peer = Mock()
        runtime.promise = Mock()
        payloader_pad, transceiver, base_caps = Mock(), Mock(), Mock()
        runtime.hevc_track = (payloader_pad, transceiver, base_caps)
        payloader_pad.get_current_caps.return_value = None
        self.assertTrue(runtime.await_hevc_caps())
        runtime.peer.emit.assert_not_called()

        params = {'profile-id': '1', 'tier-flag': '0', 'level-id': '123'}
        payloader_pad.get_current_caps.return_value = Mock()
        payloader_pad.get_current_caps.return_value.is_empty.return_value = False
        payloader_pad.get_current_caps.return_value.get_structure.return_value.get_string.side_effect = params.get
        self.assertFalse(runtime.await_hevc_caps())
        self.assertEqual(base_caps.copy.return_value.set_value.call_args_list,
                         [call(key, value) for key, value in (*params.items(), ('tx-mode', 'SRST'))])
        transceiver.set_property.assert_called_once_with('codec-preferences', base_caps.copy.return_value)
        runtime.peer.emit.assert_called_once_with('create-offer', None, runtime.promise.return_value)


class SenderCongestionTest(unittest.TestCase):
    def setUp(self):
        self.sender = sender.Sender((Mock(), None, None, None, None), Mock())
        self.sender.requested_bitrate = 10_000_000
        self.sender.gpu_video = Mock()
        self.sender.audio_enabled = True
        self.sender.video_bitrate = 2_000_000
        self.sender.congestion = Mock()

    def test_applies_each_tighter_wire_budget_before_a_rebound(self):
        self.sender.congestion.get_property.return_value = 1_500_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(1_211_285)
        self.sender.gpu_video.set_bitrate.reset_mock()

        self.sender.congestion.get_property.return_value = 4_000_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_not_called()
        _, apply_increase = self.sender.glib.timeout_add.call_args.args

        self.sender.congestion.get_property.return_value = 1_420_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(1_139_857)
        self.sender.gpu_video.set_bitrate.reset_mock()

        apply_increase()
        self.sender.gpu_video.set_bitrate.assert_not_called()

    def test_applies_an_explicit_reduced_cap_without_transport_feedback(self):
        self.sender.pipeline = object()
        self.sender.congestion = None
        self.sender.command({'type': 'bitrate', 'maxBitrate': 1_000_000})
        self.sender.gpu_video.set_bitrate.assert_called_once_with(764_857)

    def test_raises_video_bitrate_to_the_current_stable_wire_budget(self):
        self.sender.audio_enabled = False
        self.sender.congestion.get_property.return_value = 5_000_000
        self.sender.publish_estimate()
        self.sender.congestion.get_property.return_value = 4_000_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_not_called()
        self.sender.glib.timeout_add.assert_called_once()
        _, apply_increase = self.sender.glib.timeout_add.call_args.args
        apply_increase()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(3_571_428)

    def test_preserves_the_estimate_when_the_same_relay_reconnects(self):
        transport = {'connection-state': 'connected', 'ice-connection-state': 'connected',
                     'ice-gathering-state': 'complete'}
        self.sender.peer = Mock()
        self.sender.peer.get_property.side_effect = lambda key: SimpleNamespace(value_nick=transport[key])
        self.sender.refresh_selected_pair = Mock(return_value=('host', 'relay'))
        self.sender.congestion.get_property.return_value = 3_000_000
        self.sender.transport_changed()
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 2_000_000)

        self.sender.congestion.set_property.reset_mock()
        transport['connection-state'] = 'disconnected'
        self.sender.transport_changed()
        transport['connection-state'] = 'connected'
        self.sender.transport_changed()
        self.sender.congestion.set_property.assert_not_called()


class SenderVideoRecoveryTest(unittest.TestCase):
    def remote_answer(self, feedback):
        sdp = Mock()
        active = sender.Sender((Mock(), None, None, sdp, Mock()), Mock())
        active.gpu_video = Mock()
        active.peer = Mock()
        message = Mock()
        sdp.SDPMessage.new_from_text.return_value = (sdp.SDPResult.OK, message)
        media = message.get_media.return_value
        media.get_media.return_value = 'video'
        media.get_port.return_value = 9
        media.attributes_len.return_value = len(feedback)
        media.get_attribute_val_n.side_effect = lambda _, index: feedback[index]
        active.promise = lambda callback: callback
        active.description_succeeded = Mock(return_value=True)
        active.recalculate_latency = Mock()
        active.set_answer('v=0\r\n')
        _, _, finish_answer = active.peer.emit.call_args.args
        finish_answer(Mock())
        return active

    def test_no_periodic_keyframes_when_the_video_payload_negotiates_recovery_feedback(self):
        for feedback in (['96 nack pli'], ['96 ccm fir'], ['* nack pli']):
            with self.subTest(feedback=feedback):
                self.remote_answer(feedback).glib.timeout_add_seconds.assert_not_called()

    def test_preserves_periodic_recovery_when_the_answer_has_no_keyframe_feedback(self):
        active = self.remote_answer(['96 transport-cc', '97 nack pli'])
        active.glib.timeout_add_seconds.assert_called_once()
        _, refresh = active.glib.timeout_add_seconds.call_args.args
        self.assertTrue(refresh())
        active.gpu_video.request_keyframe.assert_not_called()
        active.last_state = ('connected', 'completed')
        self.assertTrue(refresh())
        active.gpu_video.request_keyframe.assert_called_once()


if __name__ == '__main__':
    unittest.main()

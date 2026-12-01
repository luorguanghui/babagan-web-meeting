import io
import json
import queue
import struct
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

import sender


class EncodedDesktopOutputTest(unittest.TestCase):
    def test_writes_control_then_the_exact_frame_as_one_queued_job(self):
        output = object.__new__(sender.EncodedDesktopEvents)
        output.pending = queue.Queue(sender.MAX_EVENTS)
        output._lock = threading.Lock()
        output._pending_video = 0
        output._pending_bytes = 0
        timestamp = 1780000000000011
        boundary = {'type': 'cursor-boundary', 'epoch': 2, 'showCursor': False, 'shape': 'arrow', 'captureUs': timestamp}
        output.emit('ready', cursorSeparation=True)
        self.assertTrue(output.frame(True, timestamp, b'\x00\x00\x00\x01\x65', boundary))
        _, ready = output.pending.get_nowait()
        size, frame = output.pending.get_nowait()
        records = io.BytesIO(b''.join((*ready, *frame)))
        tag, record = sender.read_record(records)
        self.assertEqual((tag, json.loads(record)), (b'J', {'type': 'ready', 'cursorSeparation': True}))
        tag, record = sender.read_record(records)
        self.assertEqual((tag, json.loads(record)), (b'J', boundary))
        tag, record = sender.read_record(records)
        self.assertEqual((tag, struct.unpack('>Q', record[:8])[0], record[8:]), (b'K', timestamp, b'\x00\x00\x00\x01\x65'))
        self.assertEqual(size, 5)
        self.assertIsNone(sender.read_record(records))

    def test_bounds_frame_queue_without_publishing_an_unpaired_mode_event(self):
        output = object.__new__(sender.EncodedDesktopEvents)
        output.pending = queue.Queue(sender.MAX_EVENTS)
        output._lock = threading.Lock()
        output._pending_video = sender.MAX_VIDEO_INBOX
        output._pending_bytes = 0
        self.assertFalse(output.frame(False, 10, b'test', {'type': 'cursor-boundary', 'captureUs': 10}))
        self.assertTrue(output.pending.empty())

    def test_sample_waits_for_a_recovery_key_and_attaches_boundary_to_emitted_capture_timestamp(self):
        gst = SimpleNamespace(FlowReturn=SimpleNamespace(OK='ok'), BufferFlags=SimpleNamespace(HEADER=1, DELTA_UNIT=2),
                              CLOCK_TIME_NONE=2**64 - 1)
        events = Mock()
        events.frame.side_effect = [False, True]
        producer = sender.EncodedDesktopSender((Mock(), gst, None, None, None), events)
        producer.gpu_video = Mock()
        mode = (1, False)
        producer.gpu_video.take_encoded_capture.side_effect = [(1000, mode, 1), (1010, mode, 2), (2000, mode, 3)]
        producer.output_ready = True
        producer.waiting_for_key = False
        producer.capture_clock_offset_ns = 1_000_000
        producer.cursor_transition = (1, 7, 100)
        producer.cursor_shape_probe = lambda: 'text'
        sink = Mock()
        buffer = sink.emit.return_value.get_buffer.return_value
        buffer.has_flags.side_effect = [True, True, False]
        buffer.get_size.return_value = 2
        buffer.extract_dup.return_value = b'au'

        self.assertEqual(producer.output_sample(sink), 'ok')
        producer.gpu_video.confirm_encoded_cursor_mode.assert_not_called()
        self.assertEqual(producer.output_sample(sink), 'ok')
        events.frame.assert_called_once()
        self.assertEqual(producer.output_sample(sink), 'ok')
        self.assertEqual(events.frame.call_args.args, (True, 1002, b'au', {
            'type': 'cursor-boundary', 'captureUs': 1002, 'epoch': 7, 'showCursor': False, 'shape': 'text',
        }))
        self.assertEqual(producer.last_capture_us, 1002)
        producer.gpu_video.confirm_encoded_cursor_mode.assert_called_once_with(mode)

    def test_reports_handoff_stage_counts_and_paired_pts_capture_intervals(self):
        gst = SimpleNamespace(FlowReturn=SimpleNamespace(OK='ok'), BufferFlags=SimpleNamespace(HEADER=1, DELTA_UNIT=2),
                              CLOCK_TIME_NONE=2**64 - 1)
        events = Mock()
        events.frame.side_effect = [False, True, True]
        producer = sender.EncodedDesktopSender((Mock(), gst, None, None, None), events)
        producer.gpu_video = Mock()
        producer.gpu_video.stats.return_value = {'encodedFrames': 6}
        producer.output_ready = True
        producer.waiting_for_key = False
        producer.capture_clock_offset_ns = 1_000_000_000
        producer.gpu_video.take_encoded_capture.side_effect = [
            (None, None, 0), (1_000_000, None, 1_000_000), (2_000_000, None, 2_000_000),
            (3_000_000, None, 3_000_000), (5_000_000, None, 4_000_000), (25_000_000, None, 20_667_000),
        ]
        sink = Mock()
        buffer = sink.emit.return_value.get_buffer.return_value
        buffer.has_flags.side_effect = [False, False, False, True, False, True]
        buffer.get_size.side_effect = [0, 2, 2, 2]
        buffer.extract_dup.return_value = b'au'

        for _ in range(6):
            self.assertEqual(producer.output_sample(sink), 'ok')
        self.assertTrue(producer.publish_gpu_stats())
        self.assertEqual(events.emit.call_args.kwargs, {
            'encodedFrames': 6,
            'encodedHandoffAcceptedFrames': 2,
            'encodedHandoffMissingCaptureFrames': 1,
            'encodedHandoffInvalidSizeFrames': 1,
            'encodedHandoffQueueRefusals': 1,
            'encodedHandoffWaitingForKeyDrops': 1,
            'encodedHandoffIntervals': {
                'samples': 1, 'sourcePtsP95Ms': 16.667, 'observedCaptureP95Ms': 20.0, 'exportedCaptureP95Ms': 16.667,
            },
        })

    def test_wire_timestamps_follow_regular_pts_despite_capture_delays_and_reanchor_on_discontinuities(self):
        gst = SimpleNamespace(FlowReturn=SimpleNamespace(OK='ok'), BufferFlags=SimpleNamespace(HEADER=1, DELTA_UNIT=2),
                              CLOCK_TIME_NONE=2**64 - 1)
        events = Mock()
        producer = sender.EncodedDesktopSender((Mock(), gst, None, None, None), events)
        producer.gpu_video = Mock()
        producer.output_ready = True
        producer.capture_clock_offset_ns = 0
        producer.cursor_transition = (1, 3, 100)
        producer.cursor_shape_probe = lambda: 'arrow'
        producer.gpu_video.take_encoded_capture.side_effect = [
            (1_000_000_000, None, 0),
            (1_030_700_000, (1, False), 16_666_667),
            (1_031_500_000, None, 33_333_333),
            (1_032_000_000, None, 5_000_000),
            (1_050_000_000, None, gst.CLOCK_TIME_NONE),
            (1_068_000_000, None, 20_000_000),
            (1_090_000_000, None, 36_666_667),
        ]
        sink = Mock()
        buffer = sink.emit.return_value.get_buffer.return_value
        buffer.has_flags.return_value = False
        buffer.get_size.return_value = 2
        buffer.extract_dup.return_value = b'au'

        for _ in range(7):
            self.assertEqual(producer.output_sample(sink), 'ok')
        timestamps = [call.args[1] for call in events.frame.call_args_list]
        self.assertEqual(timestamps, [1_000_000, 1_016_666, 1_033_333, 1_033_334, 1_050_000, 1_068_000, 1_084_666])
        self.assertEqual(events.frame.call_args_list[1].args[3], {
            'type': 'cursor-boundary', 'captureUs': 1_016_666, 'epoch': 3, 'showCursor': False, 'shape': 'arrow',
        })


class SenderProtocolTest(unittest.TestCase):
    def test_cursor_mode_is_advertised_only_by_the_verified_capture_and_accepted_only_after_negotiation(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.description_succeeded = Mock(return_value=True)
        active.channel = Mock()
        active.pipeline = Mock()
        active.can_send_control = Mock(return_value=True)
        active.gpu_video = Mock(cursor_separation_available=False)
        active.cursor_shape_probe = Mock(return_value='arrow')
        sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n'
        active.local_description_set(Mock(), sdp)
        active.events.emit.assert_called_once_with('offer', sdp=sdp)

        active.events.emit.reset_mock()
        active.gpu_video.cursor_separation_available = True
        active.local_description_set(Mock(), sdp)
        marked = active.events.emit.call_args.kwargs['sdp']
        self.assertIn('a=x-babagan-remote-cursor:1', marked.splitlines())

        command = {'type': 'cursor-mode', 'epoch': 5, 'showCursor': False}
        active.command(command)
        active.gpu_video.request_cursor_mode.assert_not_called()
        active.cursor_negotiated = True
        active.gpu_video.request_cursor_mode.return_value = True
        active.command(command)
        active.gpu_video.request_cursor_mode.assert_called_once_with(False, 1)
        active.gpu_video.take_cursor_mode_applied.return_value = {'epoch': 1, 'showCursor': False, 'rtpTimestamp': 8000}
        active.events.emit.reset_mock()
        self.assertFalse(active.publish_cursor_mode())
        active.events.emit.assert_called_once_with('cursor-mode-applied', epoch=5, showCursor=False, rtpTimestamp=8000, shape='arrow')

        active.events.emit.reset_mock()
        self.assertTrue(active.publish_cursor_shape())
        active.events.emit.assert_not_called()
        active.cursor_shape_probe.return_value = 'text'
        self.assertTrue(active.publish_cursor_shape())
        active.events.emit.assert_called_once_with('cursor-shape', epoch=5, shape='text')

        active.events.emit.reset_mock()
        active.cursor_shape_probe.return_value = None
        self.assertFalse(active.publish_cursor_shape())
        active.events.emit.assert_called_once_with('cursor-unavailable', epoch=5)
        active.gpu_video.request_cursor_mode.assert_called_once_with(False, 1)
        active.restore_video_cursor()
        active.gpu_video.request_cursor_mode.assert_called_with(True, 2)

    def test_unrecognized_initial_cursor_keeps_embedded_video(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.gpu_video = Mock()
        active.cursor_negotiated = True
        active.can_send_control = Mock(return_value=True)
        active.cursor_shape_probe = Mock(return_value=None)
        active.command({'type': 'cursor-mode', 'epoch': 8, 'showCursor': False})
        active.gpu_video.request_cursor_mode.assert_not_called()
        active.events.emit.assert_called_once_with('cursor-unavailable', epoch=8)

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


class SenderPacketizationTest(unittest.TestCase):
    def setUp(self):
        self.gst = SimpleNamespace(PadProbeType=SimpleNamespace(IDLE='idle'), PadProbeReturn=SimpleNamespace(REMOVE='remove'),
                                   SystemClock=SimpleNamespace(obtain=lambda: SimpleNamespace(get_time=lambda: 1)))
        self.sender = sender.Sender((Mock(), self.gst, None, None, None), Mock())
        self.sender.glib.idle_add.side_effect = lambda callback, *args: callback(*args)
        self.sender.video_payloader = Mock()
        self.mtu = 1200
        self.sender.video_payloader.get_property.side_effect = lambda _: self.mtu
        self.sender.video_payloader.set_property.side_effect = lambda _, mtu: setattr(self, 'mtu', mtu)
        pad = self.sender.video_payloader.get_static_pad.return_value
        pad.add_probe.side_effect = lambda _, apply: apply(pad, None)
        self.sender.request_keyframe = Mock()
        self.path = (('2606:4700::1', 5000, 'udp', 'host'), ('2606:4700::2', 6000, 'udp', 'prflx'))
        self.select_path(self.path)

    def select_path(self, path):
        self.sender.update_packetization_path(path)
        return self.sender.packetization_epoch

    def test_native_recovery_report_keeps_rejected_trial_and_uses_relative_window_values(self):
        self.sender.can_probe_rtx = Mock(return_value=True)
        self.sender.rtx_rate_probe = Mock()
        self.sender.rtx_rate_probe.diagnostics.return_value = {'requests': 18, 'chargedBytes': 15_200,
                                                               'rtxPackets': 21, 'ssrc': 42}
        baseline = sender.DeliveryWindow(800_000, 680_000, 200, 30, 13_000_000_000, 0)
        trial = sender.DeliveryWindow(900_000, 690_000, 250, 44, 13_010_500_000, 3_000_000)
        self.sender.loss_latest_window = trial
        self.sender.loss_probe.last_sample = 8
        self.sender.loss_probe.reason = 'retry-delay'
        self.sender.loss_probe.next_probe = 17
        self.sender.finish_loss_trial((6, baseline, 240_000), 'acked-gain-low', trial)
        stats = self.sender.loss_recovery_stats(8)
        self.assertEqual((stats['phase'], stats['floorBps'], stats['pathChanges']), ('cooldown', 100_000, 1))
        self.assertEqual(stats['window'], {'sentBps': 900_000, 'ackedBps': 690_000, 'packets': 250,
                                           'lostPackets': 44, 'queueGrowthMs': 3})
        self.assertEqual(stats['lastTrial'], {
            'outcome': 'acked-gain-low', 'requestedBps': 240_000, 'requests': 18,
            'chargedBytes': 15_200, 'rtxPackets': 21, 'baselineSentBps': 800_000,
            'baselineAckedBps': 680_000, 'sentBps': 900_000, 'ackedBps': 690_000, 'delayRiseMs': 10,
        })

    def test_gpu_stats_report_feedback_gap_and_keep_last_result_after_cap_change(self):
        self.sender.can_probe_rtx = Mock(return_value=True)
        self.sender.rtx_rate_probe = Mock()
        self.sender.rtx_rate_probe.diagnostics.return_value = {'requests': 3, 'chargedBytes': 2000}
        self.sender.gpu_video = Mock()
        self.sender.gpu_video.stats.return_value = {'encodedBytes': 130_000}
        self.sender.loss_probe.trial = (2, sender.DeliveryWindow(650_000, 510_000, 100, 20, 400_000_000, 0), 220_000)
        self.sender.reset_loss_probe('cap-change')
        self.sender.loss_windows.reason = 'stale-feedback'
        with patch('sender.time.monotonic', return_value=8):
            self.sender.publish_gpu_stats()
        published = self.sender.events.emit.call_args.kwargs['rtpRateRecovery']
        self.assertEqual((published['phase'], published['reason']), ('waiting-feedback', 'stale-feedback'))
        self.assertEqual(published['lastTrial']['outcome'], 'cap-change')
        self.assertEqual(published['lastTrial']['chargedBytes'], 2000)
        self.assertNotIn('window', published)

    def test_relay_switch_stops_probes_before_the_cached_path_updates(self):
        self.sender.answer_received = self.sender.direct = True
        self.sender.peer = Mock()
        self.sender.peer.get_property.return_value.value_nick = 'connected'
        transport = self.sender.ice_transport = Mock()
        def pair(path):
            local, remote = [SimpleNamespace(stats=SimpleNamespace(ipaddr=ip, port=port, proto=proto, type=kind))
                             for ip, port, proto, kind in path]
            return SimpleNamespace(local=local, remote=remote)
        transport.get_selected_candidate_pair.return_value = pair(self.path)
        self.assertTrue(self.sender.can_probe_rtx(self.sender.packetization_epoch))
        transport.get_selected_candidate_pair.return_value = pair((self.path[0], (*self.path[1][:3], 'relay')))
        self.assertFalse(self.sender.can_probe_rtx(self.sender.packetization_epoch))

    def reports(self, reports, epoch=None):
        if epoch is None:
            epoch = self.sender.packetization_epoch
        for now, counts in reports:
            self.sender.observe_twcc_packet_sizes(epoch, self.mtu, now, counts)

    def test_only_repeated_large_packet_loss_changes_mtu_once(self):
        large_only_loss = (60, 1, 40, 34)
        self.reports([(0, large_only_loss), (2, large_only_loss)])
        self.sender.video_payloader.set_property.assert_not_called()
        self.reports([(4, large_only_loss), (6, large_only_loss), (8, large_only_loss)])
        self.sender.video_payloader.set_property.assert_called_once_with('mtu', 1160)
        self.sender.request_keyframe.assert_called_once()

    def test_gpu_stats_distinguish_packet_size_windows_before_and_after_mtu_adjustment(self):
        self.sender.gpu_video = Mock()
        self.sender.gpu_video.stats.return_value = {}
        selective_loss = (60, 1, 40, 34)
        self.reports([(0, selective_loss), (2, selective_loss), (4, selective_loss)])
        self.sender.publish_gpu_stats()
        self.sender.events.emit.assert_called_once_with('gpu-stats', rtpPacketization={
            'mtuBytes': 1160, 'windowMtuBytes': 1200, 'smallSent': 60, 'smallLost': 1, 'largeSent': 40, 'largeLost': 34,
        })
        self.reports([(5, (60, 0, 40, 0)), (7, (60, 0, 40, 0))])
        self.sender.publish_gpu_stats()
        self.assertEqual(self.sender.events.emit.call_args, call('gpu-stats', rtpPacketization={
            'mtuBytes': 1160, 'windowMtuBytes': 1160, 'smallSent': 120, 'smallLost': 0, 'largeSent': 80, 'largeLost': 0,
        }))
        self.sender.video_payloader.set_property.assert_called_once_with('mtu', 1160)
        self.select_path((self.path[0], ('2606:4700::2', 6001, 'udp', 'prflx')))
        self.sender.publish_gpu_stats()
        self.assertEqual(self.sender.events.emit.call_args, call('gpu-stats', rtpPacketization={'mtuBytes': 1200}))

    def test_healthy_general_loss_and_missing_small_samples_do_not_shrink_packets(self):
        samples = [(60, 0, 40, 0), (60, 10, 40, 9), (0, 0, 40, 40)]
        for counts in samples:
            self.reports([(0, counts), (2, counts), (4, counts)])
            self.select_path(None)
            self.select_path(self.path)
        self.sender.video_payloader.set_property.assert_not_called()

    def test_evidence_cannot_follow_a_new_pair_or_adjust_a_relay(self):
        selective_loss = (60, 0, 40, 36)
        old_epoch = self.sender.packetization_epoch
        self.reports([(0, selective_loss), (2, selective_loss)])
        self.select_path((self.path[0], ('2606:4700::2', 6001, 'udp', 'prflx')))
        self.reports([(4, selective_loss), (6, selective_loss)], old_epoch)
        self.reports([(4, selective_loss), (6, selective_loss)])
        self.sender.video_payloader.set_property.assert_not_called()
        self.reports([(8, selective_loss)])
        self.sender.video_payloader.set_property.assert_called_once_with('mtu', 1160)
        self.select_path((self.path[0], ('2606:4700::2', 6100, 'udp', 'relay')))
        self.reports([(10, selective_loss), (12, selective_loss), (14, selective_loss)])
        self.assertEqual(self.sender.video_payloader.set_property.call_args_list,
                         [call('mtu', 1160), call('mtu', 1200)])

    def test_same_new_pair_restores_default_after_disconnect_cancels_pending_write(self):
        selective_loss = (60, 0, 40, 36)
        self.reports([(0, selective_loss), (2, selective_loss), (4, selective_loss)])
        self.assertEqual(self.mtu, 1160)
        pad = self.sender.video_payloader.get_static_pad.return_value
        pad.add_probe.side_effect = None
        next_path = (self.path[0], ('2606:4700::2', 6001, 'udp', 'prflx'))
        self.select_path(next_path)
        _, cancelled = pad.add_probe.call_args.args
        self.select_path(None)
        cancelled(pad, None)
        self.assertEqual(self.mtu, 1160)
        self.select_path(next_path)
        _, restored = pad.add_probe.call_args.args
        restored(pad, None)
        self.assertEqual(self.mtu, 1200)

    def test_twcc_size_stats_use_only_known_video_packets(self):
        def packet(size, pt, lost, sent=2):
            fields = {'size': size, 'payload-type': pt, 'lost': lost, 'local-ts': sent}
            return SimpleNamespace(get_value=fields.get)
        packets = [packet(1188, bytes((96,)), True), packet(1188, 96, False), packet(400, 96, False),
                   packet(125, 111, True), packet(1188, 97, True), packet(0, 96, True),
                   packet(1188, None, True), packet(1100, 96, True), packet(700, 96, None),
                   packet(1188, 96, True, sent=0), packet(1188, 96, True, sent=(1 << 64) - 1)]
        self.assertEqual(sender.packet_size_loss(packets, sent_after=1), (1, 0, 2, 1))
        self.assertEqual(sender.packet_size_loss([packet(1155, 96, False)], sent_after=1, mtu=1160), (0, 0, 1, 0))


class DeliveryWindowDiagnosticsTest(unittest.TestCase):
    def test_distinguishes_missing_feedback_from_a_window_still_gathering(self):
        collector = sender.DeliveryWindows()
        self.assertEqual(collector.reason, 'no-feedback')
        self.assertIsNone(collector.record([(1, 0, 1, 1200, False)], clock_now=1))
        self.assertIsNone(collector.reason)

    def test_reports_stale_feedback_even_when_no_packet_enters_the_window(self):
        collector = sender.DeliveryWindows()
        self.assertIsNone(collector.record([(1, 0, 1, 1200, False)], clock_now=1_100_000_000))
        self.assertEqual(collector.reason, 'stale-feedback')

    def test_distinguishes_a_sparse_window_from_a_timing_gap(self):
        for span_ms, reason in ((1500, 'insufficient-packets'), (3100, 'window-gap')):
            with self.subTest(reason=reason):
                collector = sender.DeliveryWindows()
                end = span_ms * 1_000_000
                self.assertIsNone(collector.record([(1, 0, 1, 1200, False)], clock_now=1))
                self.assertIsNone(collector.record([(2, end, end + 1, 1200, False)], clock_now=end))
                self.assertEqual(collector.reason, reason)

    def test_reports_insufficient_acknowledgements_in_either_half(self):
        collector = sender.DeliveryWindows()
        packets = [(index, index * 30_000_000, index * 30_000_000 + 1, 1200, index < 18)
                   for index in range(50)]
        self.assertIsNone(collector.record(packets[:25], clock_now=720_000_000))
        self.assertIsNone(collector.record(packets[25:], clock_now=1_470_000_000))
        self.assertEqual(collector.reason, 'insufficient-acks')


class LossRateProbeTest(unittest.TestCase):
    def setUp(self):
        self.probe = sender.LossRateProbe()

    def observe(self, now, sent=600_000, received=492_000, lost=18, delay=0, growth=0, estimate=100_000):
        window = sender.DeliveryWindow(sent, received, 100, lost, delay, growth)
        return self.probe.observe(now, window, estimate, 10_000_000)

    def start_probe(self):
        self.assertIsNone(self.observe(1))
        self.assertIsNone(self.observe(2))
        self.assertEqual(self.observe(3), sender.LossRateAdjustment(probe_bps=220_000))
        self.assertEqual(self.probe.minimum, 100_000)

    def prove_rate(self):
        self.start_probe()
        self.assertIsNone(self.observe(4.4, 775_000, 632_000, 19))
        self.assertEqual(self.probe.minimum, 100_000)
        self.assertIsNone(self.observe(6))
        self.assertIsNone(self.observe(7.5))
        self.assertEqual(self.observe(9), sender.LossRateAdjustment(probe_bps=220_000))
        return self.observe(10.4, 775_000, 632_000, 19)

    def test_requires_two_trials_with_added_acknowledged_delivery_at_the_higher_offer(self):
        self.assertEqual(self.prove_rate(), sender.LossRateAdjustment(775_000, 775_000))
        self.assertEqual(self.probe.minimum, 775_000)

    def test_stalled_goodput_restores_default_and_waits_before_retrying(self):
        self.start_probe()
        self.assertIsNone(self.observe(4.4, 775_000, 496_000, 24))
        self.assertEqual(self.probe.minimum, 100_000)
        self.assertEqual(self.probe.trial_outcome, 'acked-gain-low')
        self.assertIsNone(self.observe(6, 600_000, 492_000, estimate=100_000))

    def test_trial_feedback_arriving_past_deadline_cannot_confirm_the_rate(self):
        self.start_probe()
        self.observe(4.4, 775_000, 632_000, 19)
        self.observe(6)
        self.observe(7.5)
        self.observe(9)
        self.assertIsNone(self.observe(12.4, 775_000, 632_000, 19))
        self.assertEqual(self.probe.minimum, 100_000)
        self.assertEqual(self.probe.trial_outcome, 'timed-out')

    def test_queue_growth_or_loss_spike_withdraws_a_trial_immediately(self):
        self.start_probe()
        self.assertIsNone(self.observe(4.4, 775_000, 608_000, 20, growth=25_000_000))
        self.assertIsNone(self.probe.trial)
        self.setUp()
        self.start_probe()
        self.assertIsNone(self.observe(4.4, 775_000, 608_000, 33))
        self.assertIsNone(self.probe.trial)

    def test_verified_rate_is_revoked_on_new_congestion_or_feedback_timeout(self):
        self.prove_rate()
        self.assertIsNone(self.observe(11.8, 766_000, 394_000, 36, estimate=775_000))
        self.assertEqual(self.observe(13.2, 766_000, 394_000, 36, estimate=775_000), sender.LossRateAdjustment(100_000, 100_000))
        self.setUp()
        self.prove_rate()
        self.assertEqual(self.probe.expire(14), sender.LossRateAdjustment(100_000, 100_000))

    def test_still_accepts_a_clean_path_after_withdrawing_override(self):
        self.prove_rate()
        self.assertEqual(self.observe(11.8, 770_000, 760_000, 1, estimate=775_000), sender.LossRateAdjustment(100_000))

    def test_quieter_content_has_lower_goodput_without_signalling_congestion(self):
        self.prove_rate()
        for now in (11.8, 13.2, 14.6):
            self.assertIsNone(self.observe(now, 425_000, 351_000, 18, estimate=775_000))
        self.assertEqual(self.probe.minimum, 775_000)

    def test_clean_delivery_does_not_take_over_gcc(self):
        for now in range(1, 7):
            self.assertIsNone(self.observe(now, received=600_000, lost=0, estimate=500_000))
        self.assertEqual(self.probe.reason, 'loss-too-low')

    def test_feedback_windows_deduplicate_and_measure_relative_delay(self):
        windows = sender.DeliveryWindows(1_000_000_000)
        packets = [(seq, 1_000_000_000 + seq * 20_000_000,
                    4_000_000_000 + seq * 20_000_000 + (20_000_000 if seq >= 35 else 0), 1000, seq % 10 == 0)
                   for seq in range(71)]
        self.assertIsNone(windows.record(packets[:30]))
        closed = windows.record(packets[20:])
        self.assertEqual((closed.packets, closed.lost, closed.queue_growth), (71, 8, 20_000_000))
        self.assertEqual(closed.received, 360_000)
        self.assertIsNone(windows.record(packets[50:]))
        delayed = sender.DeliveryWindows()
        self.assertIsNone(delayed.record(packets, 5_000_000_000))
        self.assertFalse(delayed.packets)


class SenderCongestionTest(unittest.TestCase):
    def setUp(self):
        self.sender = sender.Sender((Mock(), None, None, None, None), Mock())
        self.sender.requested_bitrate = 10_000_000
        self.sender.gpu_video = Mock()
        self.sender.audio_enabled = True
        self.sender.video_bitrate = 2_000_000
        self.sender.congestion = Mock()

    def test_recovered_h265_refreshes_vbv_once_after_sustained_low_target(self):
        self.sender.codec = 'h265'
        with patch('sender.time.monotonic', return_value=1):
            self.sender.set_video_bitrate(100_000)
        self.sender.gpu_video.set_bitrate.reset_mock()
        self.sender.congestion.get_property.return_value = 1_000_000
        with patch('sender.time.monotonic', return_value=8):
            self.sender.apply_loss_adjustment(sender.LossRateAdjustment(1_000_000, 1_000_000))
            self.sender.apply_video_increase()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(self.sender.video_budget(1_000_000), reset_rate_control=True)
        self.sender.gpu_video.set_bitrate.reset_mock()
        self.sender.congestion.get_property.return_value = 1_500_000
        with patch('sender.time.monotonic', return_value=12):
            self.sender.apply_loss_adjustment(sender.LossRateAdjustment(1_500_000, 1_500_000))
            self.sender.apply_video_increase()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(self.sender.video_budget(1_500_000))

    def test_recovered_av1_also_refreshes_vbv_but_h264_uses_normal_rate_control(self):
        for codec in ('av1', 'h264'):
            with self.subTest(codec=codec):
                self.setUp()
                self.sender.codec = codec
                with patch('sender.time.monotonic', return_value=1):
                    self.sender.set_video_bitrate(100_000)
                self.sender.gpu_video.set_bitrate.reset_mock()
                self.sender.congestion.get_property.return_value = 1_000_000
                with patch('sender.time.monotonic', return_value=8):
                    self.sender.apply_loss_adjustment(sender.LossRateAdjustment(1_000_000, 1_000_000))
                    self.sender.apply_video_increase()
                options = {'reset_rate_control': True} if codec == 'av1' else {}
                self.sender.gpu_video.set_bitrate.assert_called_once_with(self.sender.video_budget(1_000_000), **options)

    def sample_recovery(self, reports, delivered=650_000, estimates=None, reset_at=None):
        self.sender.direct = True
        self.sender.congestion.get_property.return_value = 100_000
        self.sender.gpu_video.stats.return_value = {'encodedFrames': 100}
        self.sender.peer = Mock()
        session = self.sender.peer.get_by_name.return_value.emit.return_value
        values = {'bitrate-sent': delivered, 'bitrate-recv': delivered, 'packets-recv': 8,
                  'packet-loss-pct': 0, 'avg-delta-of-delta': 0}
        session.get_property.return_value.has_field.side_effect = lambda key: key in values
        session.get_property.return_value.get_value.side_effect = values.get
        with patch('sender.time.monotonic') as clock:
            clock.return_value = 9
            self.sender.publish_gpu_stats()
            for now, loss, poll in reports:
                clock.return_value = now
                if estimates is not None and now in estimates:
                    self.sender.congestion.get_property.return_value = estimates[now]
                if now == reset_at:
                    self.sender.reset_gpu_delivery()
                if loss is not None and session.connect.call_args:
                    values['packet-loss-pct'] = loss
                    _, callback = session.connect.call_args.args
                    callback(session, None)
                if poll:
                    self.sender.publish_gpu_stats()

    def test_recovers_to_less_than_the_rate_already_delivered_without_loss(self):
        self.sample_recovery([(10, 0, True), (11, 0, True), (12, 0, True)])
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 585_000)
        self.assertIn('congestionEstimateBps', self.sender.events.emit.call_args.kwargs)

    def test_recent_packet_loss_blocks_rate_recovery_even_if_latest_report_was_clean(self):
        self.sample_recovery([(10, 0, True), (11, 0, True), (11.9, 13, False), (12, 0, True)])
        self.sender.congestion.set_property.assert_not_called()

    def test_fresh_congestion_decrease_discards_prior_delivery_samples(self):
        self.sample_recovery([(10, 0, True), (11, 0, True), (12, 0, True)], estimates={11: 400_000, 12: 100_000})
        self.sender.congestion.set_property.assert_not_called()

    def test_recovery_cannot_exceed_the_selected_session_limit(self):
        self.sender.requested_bitrate = 500_000
        self.sample_recovery([(10, 0, True), (11, 0, True), (12, 0, True)])
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 500_000)

    def test_new_path_cannot_reuse_previous_delivery_windows(self):
        self.sample_recovery([(10, 0, True), (11, 0, True), (11.5, None, False), (12, 0, True)], reset_at=11.5)
        self.sender.congestion.set_property.assert_not_called()

    def test_feedback_callback_crossing_a_path_change_does_not_publish_old_delivery(self):
        session = Mock()
        fields = {'bitrate-sent': 650_000, 'bitrate-recv': 650_000, 'packets-recv': 8,
                  'packet-loss-pct': 0, 'avg-delta-of-delta': 0}
        session.get_property.return_value.get_value.side_effect = fields.get

        def switched_path(_key):
            self.sender.packetization_epoch += 1
            self.sender.reset_gpu_delivery()
            return session.get_property.return_value

        session.get_property.side_effect = switched_path
        self.sender.observe_twcc_feedback(session, None)
        self.assertIsNone(self.sender.twcc_feedback)

    def test_stale_or_underused_delivery_is_not_evidence_for_rate_recovery(self):
        self.sample_recovery([(10, 0, True), (11, None, True), (12, None, True)])
        self.sender.congestion.set_property.assert_not_called()

        self.setUp()
        self.sample_recovery([(10, 0, True), (11, 0, True), (12, 0, True)], delivered=45_000)
        self.sender.congestion.set_property.assert_not_called()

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


class RtxRateProbeTest(unittest.TestCase):
    def setUp(self):
        self.glib = Mock()
        self.gst = SimpleNamespace(PadProbeType=SimpleNamespace(BUFFER=1, BUFFER_LIST=2),
                                   PadProbeReturn=SimpleNamespace(OK='ok'), IteratorResult=SimpleNamespace(OK='ok', RESYNC='resync'),
                                   EventType=SimpleNamespace(CUSTOM_UPSTREAM='upstream'), Structure=Mock(), Event=Mock())
        self.payloader = Mock()
        self.peer = Mock()
        self.rtx = Mock()
        self.rtx.get_factory.return_value.get_name.return_value = 'rtprtxsend'
        self.rtx.get_property.return_value.get_value.return_value = 97
        self.rtx.get_static_pad.return_value.get_parent_element.return_value = self.rtx
        self.peer.iterate_recurse.return_value.next.return_value = ('ok', self.rtx)
        self.eligible = Mock(return_value=True)
        self.probe = sender.RtxRateProbe(self.glib, self.gst, self.peer, self.payloader, self.eligible)

    def record(self, seq, size=1200):
        _, callback = self.payloader.get_static_pad.return_value.add_probe.call_args.args
        buffer = Mock()
        buffer.get_size.return_value = size
        buffer.extract_dup.return_value = struct.pack('>BBHII', 0x80, 96, seq, 100, 400)
        callback(None, SimpleNamespace(type=1, get_buffer=lambda: buffer))

    def test_needs_the_current_path_and_negotiated_video_rtx(self):
        self.eligible.return_value = False
        self.assertFalse(self.probe.start(200_000, 3))
        self.peer.iterate_recurse.assert_not_called()
        self.eligible.return_value = True
        self.rtx.get_property.return_value = None
        self.assertFalse(self.probe.start(200_000, 3))
        self.glib.timeout_add.assert_not_called()

    def test_caps_paced_rtx_with_fresh_distinct_original_packets(self):
        with patch('sender.time.monotonic_ns') as clock:
            clock.return_value = 1_000_000_000
            self.assertTrue(self.probe.start(10_000_000, 3))
            self.assertFalse(self.probe.start(10_000_000, 3))
            tick_ms, tick = self.glib.timeout_add.call_args.args
            self.assertGreaterEqual(tick_ms, 15)
            for index in range(100):
                clock.return_value = 1_000_000_000 + index * tick_ms * 1_000_000
                self.record(index)
                tick()
        requests = self.gst.Structure.new_from_string.call_args_list
        self.assertGreater(len(requests), 20)
        self.assertLessEqual(len(requests) * (1200 + 96), 64 * 1024)
        self.assertEqual(len(requests), len({item.args[0] for item in requests}))

    def test_canceled_trial_cannot_send_or_use_stale_packets(self):
        with patch('sender.time.monotonic_ns') as clock:
            clock.return_value = 1_000_000_000
            self.record(12)
            self.assertTrue(self.probe.start(300_000, 3))
            _, tick = self.glib.timeout_add.call_args.args
            self.probe.cancel()
            clock.return_value = 1_050_000_000
            self.assertFalse(tick())
            self.glib.source_remove.assert_called_once()
            self.assertTrue(self.probe.start(300_000, 4))
            _, new_tick = self.glib.timeout_add.call_args.args
            clock.return_value = 1_100_000_000
            self.assertTrue(new_tick())
        self.rtx.get_static_pad.return_value.send_event.assert_not_called()

    def test_a_path_becoming_ineligible_stops_a_running_trial(self):
        self.assertTrue(self.probe.start(300_000, 3))
        _, tick = self.glib.timeout_add.call_args.args
        self.eligible.return_value = False
        self.assertFalse(tick())
        self.rtx.get_static_pad.return_value.send_event.assert_not_called()

    def test_diagnostics_distinguish_blocked_start_and_missing_rtx(self):
        self.assertIsNone(self.probe.diagnostics())
        self.eligible.return_value = False
        self.assertFalse(self.probe.start(200_000, 3))
        self.assertEqual(self.probe.diagnostics(), {
            'requestedBps': 200_000, 'requests': 0, 'chargedBytes': 0, 'startFailure': 'start-blocked',
        })
        self.probe.cancel()
        self.assertEqual(self.probe.diagnostics()['startFailure'], 'start-blocked')
        self.eligible.return_value = True
        self.rtx.get_property.return_value = None
        self.assertFalse(self.probe.start(220_000, 3))
        self.assertEqual(self.probe.diagnostics(), {
            'requestedBps': 220_000, 'requests': 0, 'chargedBytes': 0, 'startFailure': 'no-rtx',
        })

    def test_diagnostics_freeze_dispatched_requests_and_all_rtx_on_cancel(self):
        payloads = self.rtx.get_property.return_value
        count = 12
        self.rtx.get_property.side_effect = lambda prop: payloads if prop == 'payload-type-map' else count
        with patch('sender.time.monotonic_ns') as clock:
            clock.return_value = 1_000_000_000
            self.record(7)
            self.assertTrue(self.probe.start(285_000, 3))
            self.assertFalse(self.probe.start(200_000, 3))
            _, tick = self.glib.timeout_add.call_args.args
            clock.return_value = 1_050_000_000
            self.assertTrue(tick())
            self.rtx.get_static_pad.return_value.send_event.assert_called_once()
            count += 3  # The native element counter also includes peer NACK repairs.
            metrics = {'requestedBps': 285_000, 'requests': 1, 'chargedBytes': 1296, 'rtxPackets': 3}
            self.assertEqual(self.probe.diagnostics(), metrics)
            self.probe.cancel()
        count += 7
        self.assertEqual(self.probe.diagnostics(), metrics)

    def test_diagnostics_snapshot_rtx_on_normal_pulse_completion(self):
        payloads = self.rtx.get_property.return_value
        count = 100
        self.rtx.get_property.side_effect = lambda prop: payloads if prop == 'payload-type-map' else count
        with patch('sender.time.monotonic_ns') as clock:
            clock.return_value = 1_000_000_000
            self.assertTrue(self.probe.start(285_000, 3))
            _, tick = self.glib.timeout_add.call_args.args
            count += 16
            clock.return_value = 3_000_000_000
            self.assertFalse(tick())
        count += 2
        self.assertEqual(self.probe.diagnostics(), {
            'requestedBps': 285_000, 'requests': 0, 'chargedBytes': 0, 'rtxPackets': 16,
        })


if __name__ == '__main__':
    unittest.main()

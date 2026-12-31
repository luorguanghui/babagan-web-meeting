import io
import struct
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

import sender
from hevc_data_channel import fragments


class RtpLossWindowsTest(unittest.TestCase):
    def test_transport_feedback_shares_native_reads_without_mixing_counter_scopes(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.packetization_feedback = (1, 100, 1200)
        active.gpu_delivery_windows = sender.DeliveryWindows(200)
        active.rtp_loss = sender.RtpLossWindows(0, 1000)
        active.rtp_loss.sent(0, 10, 'video')
        active.rtp_loss.sent(0, 11, 'rtx')
        active.rtp_loss.sent(0, 12, 'video')
        reads = []

        def record(seq, sent, received, size, pt, lost):
            fields = {'seqnum': seq, 'local-ts': sent, 'remote-ts': received, 'size': size, 'payload-type': pt, 'lost': lost}
            def read(key):
                reads.append((seq, key))
                return fields.get(key)
            return SimpleNamespace(get_value=read)

        packets = [record(10, 120, 190, 1188, b'\x60', False),
                   record(11, 220, 250, 1176, 97, False), record(12, 240, None, 512, 96, True)]
        info = Mock()
        report = info.get_event.return_value.get_structure.return_value
        report.get_name.return_value = 'RTPTWCCPackets'
        report.get_value.return_value = packets
        active.twcc_packet_sizes(None, info)
        self.assertEqual(active.rtp_loss.finish(3100)[0]['video'], {'sent': 2, 'lost': 1, 'unknown': 0})
        sizes, delivered = active.glib.idle_add.call_args_list
        self.assertEqual(sizes.args[-1], (1, 1, 1, 0))
        self.assertEqual(delivered.args[-1], ((11, 220, 250, 1176, False), (12, 240, 0, 512, True)))
        self.assertEqual(len(reads), len(set(reads)), 'Avoid duplicate native field reads on the feedback thread')

    def test_same_send_window_counts_each_packet_type_and_missing_feedback(self):
        windows = sender.RtpLossWindows(10000, 1_800_000_000_000)
        for seq, kind in [(65535, 'video'), (0, 'fec'), (1, 'rtx'), (2, 'video'), (None, 'fec')]:
            windows.sent(11999, seq, kind)
        windows.sent(12000, 3, 'video')
        windows.feedback([(65535, True), (0, True), (1, True), (1, False), (3, True), (99, True)])
        windows.feedback([(1, True)])
        self.assertEqual(windows.finish(12999), [])
        first, = windows.finish(13000)
        self.assertEqual(first['startedAt'], 1_800_000_000_000)
        self.assertEqual(first['durationMs'], 2000)
        self.assertEqual(first['video'], {'sent': 2, 'lost': 1, 'unknown': 1})
        self.assertEqual(first['fec'], {'sent': 2, 'lost': 1, 'unknown': 1})
        self.assertEqual(first['rtx'], {'sent': 1, 'lost': 0, 'unknown': 0})
        windows.feedback([(65535, False)])
        next_window, = windows.finish(15000)
        self.assertEqual(next_window['streamId'], first['streamId'])
        self.assertEqual(next_window['startedAt'], first['startedAt'] + 2000)
        self.assertEqual(next_window['video'], {'sent': 1, 'lost': 1, 'unknown': 0})
        self.assertEqual(windows.finish(20000), [])

    def test_rtx_payload_is_the_negotiated_mapping_for_primary_video(self):
        sdp = ('m=video 9 UDP/TLS/RTP/SAVPF 96 112 113 114\r\n'
               'a=rtpmap:112 rtx/90000\r\na=fmtp:112 apt=96;rtx-time=200\r\n'
               'a=rtpmap:113 rtx/90000\r\na=fmtp:113 apt=98\r\n'
               'a=fmtp:114 apt=96\r\n'
               'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:114 rtx/90000\r\n')
        self.assertEqual(sender.video_rtx_payloads(sdp), {112})


class SharedOpusTest(unittest.TestCase):
    offer = ('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96 97\r\na=rtpmap:96 H264/90000\r\n'
             'm=audio 0 UDP/TLS/RTP/SAVPF 111\r\na=bundle-only\r\na=rtpmap:111 OPUS/48000/2\r\n'
             'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n')
    answer = offer.replace('audio 0', 'audio 9').replace('a=bundle-only\r\n', '')

    def test_native_offer_and_answer_can_protect_only_the_screen_opus_track(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.peer = Mock()
        active.audio_red_available = True
        active.sdp.SDPMessage.new_from_text.return_value = active.sdp.SDPResult.OK, Mock()
        active.description_succeeded = Mock(return_value=True)
        active.promise = lambda callback: callback
        promise = Mock()
        promise.get_reply.return_value.get_value.return_value.sdp.as_text.return_value = self.offer
        active.offer_created(promise)
        active.peer.emit.call_args.args[-1](Mock())
        offer = active.events.emit.call_args.kwargs['sdp']
        self.assertIn('m=audio 0 UDP/TLS/RTP/SAVPF 111 63\r\n', offer)
        self.assertIn('a=fmtp:63 111/111\r\n', offer)
        self.assertTrue(sender.has_opus_red(offer, offer=True))
        self.assertEqual(sender.add_opus_red(offer), offer)
        self.assertFalse(sender.has_opus_red(self.answer))
        answer = sender.add_opus_red(self.answer, answer=True)
        self.assertTrue(sender.has_opus_red(answer.replace('OPUS', 'opus').replace('\r\n', '\n')))
        self.assertFalse(sender.has_opus_red(answer.replace('111/111', '112/112')))
        self.assertFalse(sender.has_opus_red(answer.replace('audio 9', 'audio 0')))
        self.assertFalse(sender.has_opus_red(answer.replace('a=rtpmap:63', 'm=video 9 UDP/TLS/RTP/SAVPF 63\r\na=rtpmap:63')))
        for sdp in [self.offer.replace('96 97', '96 63'), self.answer.replace('OPUS', 'PCMU'),
                    self.answer.replace('audio 9', 'audio 0'), self.answer.replace('m=audio', 'm=video')]:
            self.assertEqual(sender.add_opus_red(sdp), sdp)

    def test_only_a_compatible_audio_encoder_spends_the_reserve_and_releases_it_on_congestion(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.audio_enabled = True
        active.requested_bitrate = 5_000_000
        active.glib.idle_add.side_effect = lambda callback, *args: callback(*args)
        active.audio_red_negotiated = True
        encoder = Mock()
        encoder.get_factory.return_value.get_name.return_value = 'rtpredenc'
        encoder.get_property.return_value = 0  # video passthrough
        active.on_red_encoder(None, None, encoder)
        active.publish_estimate()
        self.assertEqual(active.video_budget(5_000_000), 4_336_285)
        encoder.set_property.assert_not_called()
        encoder.get_property.return_value = 63
        active.on_red_encoder(None, None, encoder)
        active.publish_estimate()
        self.assertEqual(active.video_budget(5_000_000), 4_206_285)
        encoder.set_property.assert_called_with('distance', 1)
        active.requested_bitrate = 600_000
        active.publish_estimate()
        encoder.set_property.assert_called_with('distance', 0)
        self.assertEqual(active.video_budget(600_000), 407_714)
        active.requested_bitrate = 5_000_000
        active.publish_estimate()
        encoder.set_property.assert_called_with('distance', 1)

    def test_native_viewer_interleaves_burst_protection_but_control_uses_the_next_packet(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.audio_enabled = active.audio_red_negotiated = active.fec_negotiated = True
        active.pipeline = Mock()
        active.audio_red_encoder = Mock()
        active.requested_bitrate = 5_000_000
        active.channel = Mock()
        active.can_send_control = Mock(return_value=True)
        active.publish_estimate()
        active.audio_red_encoder.set_property.assert_called_with('distance', 2)
        active.command({'type': 'control', 'message': '{"type":"granted","id":"one"}'})
        active.audio_red_encoder.set_property.assert_called_with('distance', 1)
        active.command({'type': 'control', 'message': '{"type":"ended","id":"other"}'})
        active.audio_red_encoder.set_property.assert_called_with('distance', 1)
        active.command({'type': 'control', 'message': '{"type":"ended","id":"one"}'})
        active.audio_red_encoder.set_property.assert_called_with('distance', 2)


class SenderProtocolTest(unittest.TestCase):
    def test_waits_for_transport_before_queuing_shared_audio_at_join_or_reconnect(self):
        gst = Mock()
        active = sender.Sender((Mock(), gst, Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.pipeline.get_clock.return_value.get_time.return_value = 120_000_000
        active.pipeline.get_base_time.return_value = active.clock_offset = 0
        active.peer = Mock()
        active.audio_source = Mock()
        active.audio_source.emit.return_value = gst.FlowReturn.OK
        for i, state in enumerate([None, ('connecting', 'checking'), ('connected', 'completed'),
                                   ('disconnected', 'disconnected'), ('connected', 'connected')]):
            active.last_state = state
            active.push(b'A', struct.pack('>Q', 40_000 + 20_000 * i) + b'opus')
        self.assertEqual(active.audio_source.emit.call_count, 2)
        self.assertEqual(active.last_pts[b'A'], 120_000_000)

    def test_live_opus_reanchors_only_bad_capture_clocks_and_keeps_sample_spacing(self):
        gst = Mock(MSECOND=1_000_000)
        active = sender.Sender((Mock(), gst, Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.pipeline.get_base_time.return_value = 0
        active.clock_offset = -10_000_000_000
        active.audio_source = Mock()
        active.audio_source.emit.return_value = gst.FlowReturn.OK
        active.last_pts[b'V'] = 123

        def push(now_ms, captured_ms):
            active.pipeline.get_clock.return_value.get_time.return_value = now_ms * gst.MSECOND
            active.push(b'A', struct.pack('>Q', (10_000 + captured_ms) * 1000) + b'opus')
            return active.last_pts.get(b'A')

        # WebView capture and the new native sender need not start together.
        self.assertEqual(push(100, -2900), 80 * gst.MSECOND)
        self.assertEqual(push(124, -2880), 100 * gst.MSECOND)
        self.assertEqual(push(141, -2860), 120 * gst.MSECOND)
        self.assertEqual(push(160, 3160), 140 * gst.MSECOND)
        self.assertEqual(push(182, 3180), 160 * gst.MSECOND)
        self.assertEqual(active.audio_source.emit.call_count, 5)
        self.assertEqual(active.last_pts[b'V'], 123)
        self.assertEqual(active.clock_offset, -10_000_000_000)

    def test_normal_opus_capture_time_and_real_gaps_are_preserved(self):
        gst = Mock(MSECOND=1_000_000)
        active = sender.Sender((Mock(), gst, Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.pipeline.get_base_time.return_value = 0
        active.clock_offset = 0
        active.audio_source = Mock()
        active.audio_source.emit.return_value = gst.FlowReturn.OK
        for now, capture in [(100, 65), (118, 85), (201, 165), (215, 165)]:
            active.pipeline.get_clock.return_value.get_time.return_value = now * gst.MSECOND
            active.push(b'A', struct.pack('>Q', capture * 1000) + b'opus')
            self.assertEqual(active.last_pts[b'A'], capture * gst.MSECOND)
        self.assertEqual(active.audio_source.emit.call_count, 3)

    def test_prioritizes_retransmissions_even_without_negotiated_fec(self):
        gst = Mock()
        active = sender.Sender((Mock(), gst, Mock(), Mock(), Mock()), Mock())
        active.fec_available = False
        estimator = active.make_congestion()
        estimator.set_property.assert_any_call('prioritize-retransmissions', True)

    def test_hevc_data_channel_fragments_match_the_browser_screen_media_header(self):
        keyframe = bytes(range(256)) * 17
        first, second = fragments(keyframe, 3, 12, 96000, True)
        self.assertEqual(len(first), 4096)
        self.assertEqual(first[0:4], b'MS\x01\x00')
        self.assertEqual(struct.unpack_from('<IIdIHH', first, 4), (3, 12, 96000, len(keyframe), 0, 2))
        self.assertEqual(first[28:32], b'\x01\0\0\0')
        self.assertEqual(struct.unpack_from('<HH', second, 24), (1, 2))
        self.assertEqual(first[32:] + second[32:], keyframe)

    def test_hevc_data_channel_reports_feedback_bitrate_for_external_nvenc(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.hevc_data_channel = SimpleNamespace(target_bitrate=5_000_000)
        active.requested_bitrate = 4_000_000
        active.publish_estimate()
        active.publish_estimate()
        active.events.emit.assert_called_once_with('estimated-bitrate', bitsPerSecond=4_000_000)

    def test_control_delivery_does_not_wait_for_the_media_loop_to_go_idle(self):
        try:
            glib, *_ = sender.load_gstreamer()
        except ImportError:
            self.skipTest('Run with the packaged GStreamer Python runtime')
        context = glib.MainContext.default()
        media_turns = 0
        delivered = []

        def media_ready():
            nonlocal media_turns
            media_turns += 1
            return media_turns < 32

        media = glib.idle_add(media_ready, priority=glib.PRIORITY_DEFAULT)
        active = sender.Sender((glib, Mock(), Mock(), Mock(), Mock()),
                               Mock(emit=lambda *_args, **_kwargs: delivered.append(media_turns)))
        active.can_send_control = Mock(return_value=True)
        try:
            active.receive_control(None, '{"type":"pulse"}')
            for _ in range(96):
                context.iteration(False)
                if delivered:
                    break
            self.assertEqual(len(delivered), 1)
            self.assertLessEqual(delivered[0], 1)
        finally:
            if context.find_source_by_id(media) is not None:
                glib.source_remove(media)

    def test_renomination_is_scoped_to_the_native_adapter_on_a_local_address(self):
        candidate = 'candidate:baba1 1 udp 1677721599 10.0.0.2 45000 typ host'
        self.assertEqual(sender.punch_adapter_endpoint(candidate, {'10.0.0.2'}), '10.0.0.2:45000')
        with patch.object(sender.socket, 'socket', side_effect=OSError('unassigned address')):
            self.assertIsNone(sender.punch_adapter_endpoint(candidate, {'10.0.0.3'}))
        # A NIC can have a different Windows temporary IPv6 address for each
        # ICE socket. Accept the injected address only if the OS can bind it.
        with patch.object(sender.socket, 'socket') as create:
            v6 = candidate.replace('10.0.0.2', '2001:db8:1::20')
            self.assertEqual(sender.punch_adapter_endpoint(v6, {'2001:db8:1::21'}), '2001:db8:1::20:45000')
            create.return_value.__enter__.return_value.bind.assert_called_once_with(('2001:db8:1::20', 0))
        for text in (candidate.replace('baba1', 'normal'), candidate.replace('host', 'relay'),
                     candidate.replace('45000', '0'), candidate.replace('udp', 'tcp')):
            self.assertIsNone(sender.punch_adapter_endpoint(text, {'10.0.0.2'}))

    def test_control_forwarding_allows_clipboard_payloads_and_keeps_a_size_limit(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.channel = Mock()
        active.can_send_control = Mock(return_value=True)
        active.glib.idle_add.side_effect = lambda action, **_kwargs: action()
        message = 'a' * 12288
        active.command({'type': 'control', 'message': message})
        active.receive_control(active.channel, message)
        oversized = 'a' * 16385
        active.command({'type': 'control', 'message': oversized})
        active.receive_control(active.channel, oversized)
        active.channel.send_string_full.assert_called_once_with(message)
        active.events.emit.assert_called_once_with('control', message=message)

    def test_motion_uses_a_separate_small_event_after_negotiation(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.glib.idle_add.side_effect = lambda action, **_kwargs: action()
        active.can_send_control = Mock(return_value=True)
        message = '{"type":"motion","after":0,"sequence":1,"x":300,"y":200}'
        active.receive_control(None, message, True)
        active.events.emit.assert_not_called()
        active.motion_negotiated = True
        active.receive_control(None, message, True)
        active.receive_control(None, 'a' * 257, True)
        active.events.emit.assert_called_once_with('control-motion', message=message)
        active.can_send_control.return_value = False
        active.receive_control(None, message, True)
        self.assertEqual(active.events.emit.call_count, 1)

    def test_cursor_mode_is_advertised_only_by_the_verified_capture_and_accepted_only_after_negotiation(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.description_succeeded = Mock(return_value=True)
        active.channel = Mock()
        active.pipeline = Mock()
        active.can_send_control = Mock(return_value=True)
        active.gpu_video = Mock(cursor_separation_supported=False, cursor_separation_available=False)
        active.cursor_shape_probe = Mock(return_value=None)
        sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n'
        active.local_description_set(Mock(), sdp)
        active.events.emit.assert_called_once_with('offer', sdp=sdp)

        active.events.emit.reset_mock()
        active.gpu_video.cursor_separation_supported = True
        active.local_description_set(Mock(), sdp)
        marked = active.events.emit.call_args.kwargs['sdp']
        self.assertIn('a=x-babagan-remote-cursor:1', marked.splitlines())

        command = {'type': 'cursor-mode', 'epoch': 5, 'showCursor': False}
        active.command(command)
        active.gpu_video.request_cursor_mode.assert_not_called()
        active.cursor_negotiated = True
        active.gpu_video.cursor_separation_available = True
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
        self.assertTrue(active.publish_cursor_shape())
        active.events.emit.assert_not_called()
        active.cursor_shape_probe.return_value = 'hidden'
        self.assertTrue(active.publish_cursor_shape())
        self.assertTrue(active.publish_cursor_shape())
        active.events.emit.assert_called_once_with('cursor-shape', epoch=5, shape='hidden')
        active.cursor_shape_probe.return_value = 'arrow'
        self.assertTrue(active.publish_cursor_shape())
        self.assertEqual(active.events.emit.call_args, call('cursor-shape', epoch=5, shape='arrow'))
        active.events.emit.reset_mock()
        active.gpu_video.cursor_separation_available = False
        self.assertFalse(active.publish_cursor_shape())
        active.events.emit.assert_called_once_with('cursor-unavailable', epoch=5)
        active.gpu_video.request_cursor_mode.assert_called_once_with(False, 1)
        delay, restore = active.glib.timeout_add.call_args.args
        self.assertEqual(delay, 5000)
        active.loop = Mock()
        self.assertFalse(restore())
        active.gpu_video.request_cursor_mode.assert_called_once_with(False, 1)
        self.assertTrue(active.failed)
        active.loop.quit.assert_called_once()

    def test_acknowledged_cursor_reset_reembeds_without_failing_the_viewer(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.loop = Mock()
        active.gpu_video = Mock()
        active.cursor_negotiated = True
        active.can_send_control = Mock(return_value=True)
        active.cursor_hidden = True
        active.cursor_local_published = True
        active.cursor_epoch = 1

        active.cursor_unavailable(1)
        _, on_timeout = active.glib.timeout_add.call_args.args
        active.command({'type': 'cursor-mode', 'epoch': 2, 'showCursor': True})
        self.assertFalse(on_timeout())
        self.assertFalse(active.failed)
        active.gpu_video.request_cursor_mode.assert_called_once_with(True, 2)
        active.loop.quit.assert_not_called()

    def test_cursor_reset_boundary_can_be_published_on_the_secure_branch(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.loop = Mock()
        active.gpu_video = Mock(cursor_separation_available=False)
        active.cursor_negotiated = True
        active.can_send_control = Mock(return_value=True)
        active.cursor_hidden = True
        active.cursor_local_published = True
        active.cursor_epoch = 1

        active.command({'type': 'cursor-mode', 'epoch': 2, 'showCursor': True})
        active.gpu_video.take_cursor_mode_applied.return_value = {'epoch': 2, 'showCursor': True, 'rtpTimestamp': 3200}
        self.assertFalse(active.publish_cursor_mode())
        self.assertFalse(active.failed)
        active.events.emit.assert_called_once_with('cursor-mode-applied', epoch=2, showCursor=True, rtpTimestamp=3200)

    def test_cursor_becomes_available_once_after_video_mode_and_dxgi_resumes(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.gpu_video = Mock(cursor_separation_available=False)
        active.gpu_video.prepare_cursor_separation.side_effect = lambda: active.gpu_video.cursor_separation_available
        active.cursor_shape_probe = Mock(return_value='arrow')
        active.cursor_negotiated = True
        active.can_send_control = Mock(return_value=True)
        active.cursor_unavailable(5)
        active.command({'type': 'cursor-mode', 'epoch': 6, 'showCursor': True})
        active.gpu_video.take_cursor_mode_applied.return_value = {'epoch': 1, 'showCursor': True, 'rtpTimestamp': 3200}
        self.assertFalse(active.publish_cursor_mode())
        self.assertEqual(active.events.emit.call_args_list, [
            call('cursor-unavailable', epoch=5),
            call('cursor-mode-applied', epoch=6, showCursor=True, rtpTimestamp=3200),
        ])
        _, recheck = active.glib.timeout_add.call_args.args
        self.assertTrue(recheck())
        active.gpu_video.cursor_separation_available = True
        with patch.object(sender.time, 'monotonic', side_effect=(1.0, 1.1, 1.31, 1.53)):
            self.assertTrue(recheck())
            active.gpu_video.cursor_separation_available = False
            self.assertTrue(recheck())
            active.gpu_video.cursor_separation_available = True
            self.assertTrue(recheck())
            self.assertFalse(recheck())
        self.assertFalse(recheck())
        self.assertEqual(active.events.emit.call_args_list[-1], call('cursor-available', epoch=6))

    def test_cursor_recovery_keeps_video_mode_while_wgc_is_starting(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.gpu_video = Mock(cursor_separation_available=True)
        active.gpu_video.prepare_cursor_separation.return_value = False
        active.cursor_negotiated = True
        active.can_send_control = Mock(return_value=True)
        active.cursor_unavailable(5)
        active.command({'type': 'cursor-mode', 'epoch': 6, 'showCursor': True})
        active.gpu_video.take_cursor_mode_applied.return_value = {'epoch': 1, 'showCursor': True, 'rtpTimestamp': 3200}
        self.assertFalse(active.publish_cursor_mode())

        _, recheck = active.glib.timeout_add.call_args.args
        with patch.object(sender.time, 'monotonic', side_effect=(1.0, 1.25)):
            self.assertTrue(recheck())
            self.assertTrue(recheck())
        self.assertEqual(active.events.emit.call_args_list[-1],
                         call('cursor-mode-applied', epoch=6, showCursor=True, rtpTimestamp=3200))

    def test_relay_only_creates_control_channels_for_personal_capture(self):
        for allowed in (False, True):
            with self.subTest(allow_relay_control=allowed):
                active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
                peer = Mock()
                active.make = Mock(side_effect=lambda name: peer if name == 'webrtcbin' else Mock())
                active.attach_track = Mock()
                active.create_offer = Mock()
                with patch.object(sender, '_discover_windows_physical_ips', return_value=((), (), ())):
                    active.start({'width': 160, 'height': 90, 'frameRate': 60, 'codec': 'h264',
                                  'maxBitrate': 8_000_000, 'remoteControl': True,
                                  'iceTransportPolicy': 'relay', 'allowRelayControl': allowed})

                emitted = [action.args[1] for action in peer.emit.call_args_list if action.args[0] == 'create-data-channel']
                self.assertEqual(emitted, [sender.CONTROL_LABEL, sender.MOTION_LABEL] if allowed else [])

    def test_only_approved_personal_capture_uses_a_selected_relay_for_control(self):
        for allowed in (False, True):
            with self.subTest(allow_relay_control=allowed):
                active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
                active.peer = Mock()
                active.peer.get_property.return_value = SimpleNamespace(value_nick='connected')
                active.channel = Mock()
                active.channel.get_property.return_value = active.webrtc.WebRTCDataChannelState.OPEN
                active.allow_relay_control = allowed
                active.ice_types = ('relay', 'host')
                active.refresh_selected_pair = Mock(return_value=active.ice_types)

                active.update_channel()
                self.assertEqual(active.control_state, 'open' if allowed else 'closed')
                self.assertEqual(active.can_send_control(), allowed)
                self.assertFalse(active.direct)

                active.refresh_selected_pair.return_value = ('relay', None)
                self.assertFalse(active.can_send_control())

                active.ice_types = ('host', 'srflx')
                active.refresh_selected_pair.return_value = active.ice_types
                active.update_channel()
                self.assertTrue(active.can_send_control())

    def test_direct_loss_retires_existing_viewer_only_after_local_cursor_publication(self):
        for published in (False, True):
            active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
            active.loop = Mock()
            active.channel = Mock()
            active.control_state = 'open'
            active.gpu_video = Mock()
            active.cursor_hidden = True
            active.cursor_local_published = published
            active.cursor_epoch = 1
            active.direct = False
            self.assertFalse(active.update_channel())
            self.assertEqual(active.failed, published)
            if published:
                active.gpu_video.request_cursor_mode.assert_not_called()
                active.loop.quit.assert_called_once()
            else:
                active.gpu_video.request_cursor_mode.assert_called_once_with(True, 2)
                active.loop.quit.assert_not_called()

    def test_cursor_lost_before_publication_restores_the_embedded_frame(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.gpu_video = Mock()
        active.cursor_hidden = True
        active.cursor_epoch = 1
        active.cursor_unavailable(1)
        self.assertFalse(active.failed)
        active.gpu_video.request_cursor_mode.assert_called_once_with(True, 2)
        active.glib.timeout_add.assert_not_called()

    def test_grant_inside_game_starts_hidden_at_first_clean_frame(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.pipeline = Mock()
        active.gpu_video = Mock()
        active.cursor_negotiated = True
        active.can_send_control = Mock(return_value=True)
        active.cursor_shape_probe = Mock(return_value='hidden')
        active.command({'type': 'cursor-mode', 'epoch': 8, 'showCursor': False})
        active.gpu_video.request_cursor_mode.assert_called_once_with(False, 1)
        active.gpu_video.take_cursor_mode_applied.return_value = {'epoch': 1, 'showCursor': False, 'rtpTimestamp': 9000}
        self.assertFalse(active.publish_cursor_mode())
        active.events.emit.assert_called_once_with('cursor-mode-applied', epoch=8, showCursor=False, rtpTimestamp=9000, shape='hidden')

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

    def test_audio_overflow_counts_only_pre_rtp_evictions_and_keeps_the_newest_packets(self):
        pending = sender.Inbox()
        pending.put(b'J', b'{}')
        for i in range(15):
            pending.put(b'A', bytes([i]))
        batch = pending.take()
        self.assertEqual(batch[0], (b'J', b'{}'))
        self.assertEqual([packet[0] for tag, packet in batch if tag == b'A'], list(range(3, 15)))
        self.assertEqual(pending.audio_drops, 3)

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

    def test_ice_binding_failure_is_reported_before_any_encoder_starts(self):
        active = sender.Sender((Mock(), Mock(), Mock(), Mock(), Mock()), Mock())
        active.make = Mock()
        active.create_offer = Mock()
        with (patch.object(sender, '_discover_windows_physical_ips', return_value=(['10.0.0.1'], ['10.0.0.1'], {4})),
              patch.object(sender, 'configure_nice_local_addresses', return_value=0),
              patch.object(sender.gpu_video, 'create') as encoder):
            active.start({'width': 160, 'height': 90, 'frameRate': 60, 'codec': 'av1',
                          'maxBitrate': 8_000_000, 'remoteControl': True, 'gpu': {'monitorHandle': '1'}})
        active.events.emit.assert_called_once_with('error', message='Native RTP ICE setup failed.')
        active.loop.quit.assert_called_once()
        encoder.assert_not_called()
        active.create_offer.assert_not_called()

    def test_slow_ice_dns_cannot_block_other_hosts_or_replace_a_working_literal(self):
        peer = Mock()
        release, finished = threading.Event(), threading.Event()
        def lookup(host, **_):
            if host == 'slow.test':
                release.wait(2)
                finished.set()
                return sender.IceHostResolution(('47.110.43.33',), frozenset({4}))
            return sender.IceHostResolution(('2606:4700:41::1',), frozenset({6}))

        ips = ['192.168.1.2', '2606:4700:41::2']
        servers = [{'urls': ['stun:slow.test:3478', 'stun:1.2.3.4:3478', 'stun:fast.test:3478',
                             'turn:slow.test:3478?transport=udp', 'turns:tls.test:5349?transport=tcp'],
                    'username': 'u', 'credential': 'p'}]
        try:
            with (patch.object(sender, '_ICE_DNS_BUDGET_SECONDS', 0.2),
                  patch.object(sender, '_discover_windows_physical_ips', return_value=(ips[:1], ips, {4, 6})),
                  patch.object(sender, 'configure_nice_local_addresses', return_value=2) as bind,
                  patch.object(sender, 'resolve_ice_hostname', side_effect=lookup) as resolve):
                sender.configure_ice_servers(peer, servers)
                self.assertFalse(finished.is_set())
                self.assertCountEqual([c.args[0] for c in resolve.call_args_list], ['slow.test', 'fast.test'])
                peer.set_property.assert_called_once_with('stun-server', 'stun://1.2.3.4:3478')
                self.assertEqual(bind.call_args.kwargs['extra_stun'], ('2606:4700:41::1', 3478))
                self.assertEqual(peer.emit.call_args_list, [
                    call('add-turn-server', 'turn://u:p@slow.test:3478?transport=udp'),
                    call('add-turn-server', 'turns://u:p@tls.test:5349?transport=tcp'),
                ])
        finally:
            release.set()
            self.assertTrue(finished.wait(2))

    def test_dns_expiry_does_not_launch_more_network_requests(self):
        udp_query, doh_query = Mock(), Mock()
        result = sender.resolve_ice_hostname(
            'slow.test', deadline=0, getaddrinfo_fn=Mock(side_effect=OSError()),
            udp_query_fn=udp_query, doh_query_fn=doh_query,
        )
        self.assertEqual(result, sender.IceHostResolution((), frozenset()))
        udp_query.assert_not_called()
        doh_query.assert_not_called()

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

    def test_stun_tie_prefers_ipv6_only_for_an_ula_only_ipv6_uplink(self):
        v4, v6 = 'stun:1.2.3.4:3478', 'stun:[2606:4700:41::1]:3478'
        for addresses, uplinks, allowed, expected in [
            (['fd83::4'], {4, 6}, None, v6),
            (['fd83::4'], {4, 6}, ['192.168.1.2', 'fd83::4'], v6),
            (['fd83::4'], {4, 6}, ['192.168.1.2'], v4),
            (['fd83::4'], {4}, None, v4),
            (['fd83::4', '2606:4700::4'], {4, 6}, None, v4),
        ]:
            peer = Mock()
            interfaces = (['192.168.1.2'], ['192.168.1.2', *addresses], uplinks)
            with (self.subTest(interfaces=interfaces, allowed=allowed),
                  patch.object(sender, '_discover_windows_physical_ips', return_value=interfaces),
                  patch.object(sender, 'configure_nice_local_addresses', return_value=1) as bind):
                sender.configure_ice_servers(peer, [{'urls': [v4, v6]}], allowed)
                peer.set_property.assert_called_once_with('stun-server', expected.replace('stun:', 'stun://'))
                extra = None
                if 6 in uplinks and (allowed is None or 'fd83::4' in allowed):
                    extra = ('1.2.3.4', 3478) if expected == v6 else ('2606:4700:41::1', 3478)
                self.assertEqual(bind.call_args.kwargs.get('extra_stun'), extra)

    def test_parallel_stun_preserves_dns_and_only_uses_the_missing_family(self):
        ips = ['192.168.1.2', 'fd83::4']
        for answers, expected in [
            (['47.110.43.33'], ('47.110.43.33', 3480)),
            (['47.110.43.33', '2606:4700:41::2'], None),
        ]:
            peer = Mock()
            def lookup(host, port):
                return [(0, 2, 17, '', (ip, 0)) for ip in answers]
            resolve = sender.resolve_ice_hostname
            with (self.subTest(answers=answers),
                  patch.object(sender, '_discover_windows_physical_ips', return_value=(ips[:1], ips, {4, 6})),
                  patch.object(sender, 'configure_nice_local_addresses', return_value=2) as bind,
                  patch.object(sender, 'resolve_ice_hostname',
                               side_effect=lambda *a, **kw: resolve(*a, getaddrinfo_fn=lookup, **kw))):
                sender.configure_ice_servers(peer, [{'urls': ['stun:both.example.com:3480',
                    'stun:[2606:4700:41::1]:3478', 'stun:8.8.8.8:3478']}])
                self.assertEqual(bind.call_args.kwargs.get('extra_stun'), expected)
                if len(answers) == 2:
                    peer.set_property.assert_called_once_with('stun-server', 'stun://both.example.com:3480')

    def test_parallel_stun_never_uses_turn_or_an_unusable_address(self):
        uris = list(sender.ice_uris([{'urls': ['stun:[2606:4700::1]', 'turn:1.2.3.4:3478',
                                               'stun:198.18.0.1:3478', 'stun:127.0.0.1:3478']}]))
        self.assertIsNone(sender.complementary_stun(uris, uris[0][1], {4, 6}, {}))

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

    def sample_recovery(self, reports, delivered=650_000, current=100_000, reset_at=None, queue_growth=0):
        self.sender.direct = True
        self.sender.congestion.get_property.return_value = current
        self.sender.gst = Mock()
        clock = self.sender.gst.SystemClock.obtain.return_value
        windows = Mock()
        self.sender.gpu_delivery_windows = windows
        for now, lost in reports:
            clock.get_time.return_value = now * 1_000_000_000
            if now == reset_at:
                self.sender.reset_gpu_delivery()
            windows.record.return_value = sender.DeliveryWindow(delivered, delivered, 1000, lost, 1000, queue_growth)
            self.sender.observe_gpu_delivery(windows, ())

    def test_recovers_to_less_than_the_rate_already_delivered_without_loss(self):
        self.sample_recovery([(10, 0), (12, 0)])
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 585_000)

    def test_recovers_to_a_confirmed_rate_with_minor_loss_and_stable_delay(self):
        self.sample_recovery([(10, 16), (12, 28)])
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 585_000)

    def test_minor_loss_allows_recovery_to_proven_capacity_only(self):
        self.sample_recovery([(10, 20), (12, 20)], delivered=940_000, current=1_000_000)
        self.sender.congestion.set_property.assert_not_called()

    def test_fully_utilized_low_rate_can_recover_after_two_clean_windows(self):
        self.sample_recovery([(10, 0), (12, 0)], delivered=940_000, current=1_000_000)
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 1_150_000)

    def test_recent_packet_loss_blocks_rate_recovery_even_if_latest_report_was_clean(self):
        self.sample_recovery([(10, 0), (12, 130), (14, 0)])
        self.sender.congestion.set_property.assert_not_called()

    def test_rising_queue_delay_blocks_rate_recovery(self):
        self.sample_recovery([(10, 0), (12, 0)], queue_growth=13_000_000)
        self.sender.congestion.set_property.assert_not_called()

    def test_recovery_cannot_exceed_the_selected_session_limit(self):
        self.sender.requested_bitrate = 500_000
        self.sample_recovery([(10, 0), (12, 0)])
        self.sender.congestion.set_property.assert_called_once_with('estimated-bitrate', 500_000)

    def test_new_path_cannot_reuse_previous_delivery_windows(self):
        self.sample_recovery([(10, 0), (12, 0)], reset_at=12)
        self.sender.congestion.set_property.assert_not_called()

    def test_stale_or_underused_delivery_is_not_evidence_for_rate_recovery(self):
        self.sample_recovery([(10, 0), (14, 0)])
        self.sender.congestion.set_property.assert_not_called()

        self.setUp()
        self.sample_recovery([(10, 0), (12, 0)], delivered=45_000)
        self.sender.congestion.set_property.assert_not_called()

    def test_sfu_short_dip_rebounds_without_reprogramming_the_encoder(self):
        s = self.sender
        s.sfu_rate = sender.SfuVideoRate()
        s.congestion.get_property.return_value = 2_200_000
        with patch('sender.time.monotonic', return_value=1):
            s.publish_estimate()
        self.assertEqual(s.glib.timeout_add.call_args.args[0], 280)
        s.congestion.get_property.return_value = 2_400_000
        with patch('sender.time.monotonic', return_value=1.2):
            s.publish_estimate()
        s.glib.source_remove.assert_called_once()
        s.gpu_video.set_bitrate.assert_not_called()
        s.congestion.set_property.assert_not_called()

    def test_sfu_settles_even_if_no_more_gcc_notifications_arrive(self):
        s = self.sender
        s.sfu_rate = sender.SfuVideoRate()
        s.congestion.get_property.return_value = 2_200_000
        with patch('sender.time.monotonic', return_value=1):
            s.publish_estimate()
        with patch('sender.time.monotonic', return_value=1.3):
            s.glib.timeout_add.call_args.args[1]()
        self.assertLessEqual(s.video_bitrate, s.video_budget(2_200_000))
        self.assertIsNone(s.sfu_recheck)
        s.congestion.get_property.return_value = 3_000_000
        s.publish_estimate()
        self.assertEqual(s.glib.timeout_add.call_args.args[0], 150)

    def test_sfu_caps_excess_and_respects_congestion_and_manual_caps(self):
        rate = sender.SfuVideoRate()
        self.assertEqual(rate.choose(1, 8_000_000, 5_000_000), (6_250_000, 280))
        self.assertEqual(rate.choose(1.1, 6_250_000, 800_000), (800_000, 0))
        self.assertEqual(rate.choose(1.2, 800_000, 780_000), (780_000, 0))
        s = self.sender
        s.sfu_rate = sender.SfuVideoRate()
        s.congestion.get_property.return_value = 2_200_000
        s.publish_estimate(immediate=True)
        self.assertEqual(s.video_bitrate, s.video_budget(2_200_000))
        s.glib.timeout_add.assert_not_called()

    def test_sfu_recovery_requires_two_busy_clean_windows_and_respects_cap(self):
        s = self.sender
        s.sfu_rate = sender.SfuVideoRate()
        s.gst = Mock()
        s.gst.SystemClock.obtain.return_value.get_time.side_effect = [i * 1_500_000_000 for i in range(1, 7)]
        s.congestion.get_property.return_value = 9_000_000
        s.gpu_delivery_windows = windows = Mock()
        clean = sender.DeliveryWindow(8_600_000, 8_600_000, 500, 0, 500, 0)
        for window in (clean, clean._replace(lost=30), clean, clean._replace(queue_growth=15_000_000), clean):
            windows.record.return_value = window
            s.observe_gpu_delivery(windows, [])
        s.congestion.set_property.assert_not_called()
        s.observe_gpu_delivery(windows, [])
        s.congestion.set_property.assert_called_once_with('estimated-bitrate', 10_000_000)

    def test_applies_each_tighter_wire_budget_before_a_rebound(self):
        self.sender.congestion.get_property.return_value = 1_500_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(1_211_285 * 97 // 100)
        self.sender.gpu_video.set_bitrate.reset_mock()

        self.sender.congestion.get_property.return_value = 4_000_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_not_called()
        _, apply_increase = self.sender.glib.timeout_add.call_args.args

        self.sender.congestion.get_property.return_value = 1_420_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(1_139_857 * 97 // 100)
        self.sender.gpu_video.set_bitrate.reset_mock()

        apply_increase()
        self.sender.gpu_video.set_bitrate.assert_not_called()

    def test_direct_downshift_follows_pacer_with_headroom_instead_of_waiting(self):
        self.sender.direct = True
        self.sender.congestion.get_property.return_value = 2_200_000
        self.sender.publish_estimate()
        expected = self.sender.video_budget(2_200_000) * 97 // 100
        self.sender.gpu_video.set_bitrate.assert_called_once_with(expected)
        self.sender.glib.timeout_add.assert_not_called()
        self.sender.gpu_video.set_bitrate.reset_mock()
        # The margin absorbs a second, smaller decrease without another reconfigure.
        self.sender.congestion.get_property.return_value = 2_150_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_not_called()

    def test_increase_wait_restarts_if_estimate_loses_headroom(self):
        self.sender.direct = True
        self.sender.glib.timeout_add.side_effect = (1, 2)
        self.sender.congestion.get_property.return_value = 3_500_000
        self.sender.publish_estimate()
        self.sender.congestion.get_property.return_value = 2_500_000
        self.sender.publish_estimate()
        self.sender.glib.source_remove.assert_called_once_with(1)
        self.sender.congestion.get_property.return_value = 3_500_000
        self.sender.publish_estimate()
        self.assertEqual(self.sender.glib.timeout_add.call_count, 2)
        self.sender.gpu_video.set_bitrate.assert_not_called()
        self.sender.apply_video_increase()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(self.sender.video_budget(3_500_000))

    def test_large_direct_drop_and_explicit_cap_are_applied_immediately(self):
        self.sender.direct = True
        self.sender.congestion.get_property.return_value = 1_000_000
        self.sender.publish_estimate()
        self.sender.gpu_video.set_bitrate.assert_called_once_with(self.sender.video_budget(1_000_000) * 97 // 100)
        self.sender.glib.timeout_add.assert_not_called()

        self.sender.video_bitrate = 2_000_000
        self.sender.pipeline = object()
        self.sender.gst = Mock()
        self.sender.congestion.get_property.return_value = 4_000_000
        self.sender.gpu_video.set_bitrate.reset_mock()
        self.sender.command({'type': 'bitrate', 'maxBitrate': 2_200_000})
        self.sender.gpu_video.set_bitrate.assert_called_once_with(self.sender.video_budget(2_200_000))
        self.sender.glib.timeout_add.assert_not_called()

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


class SenderFixedRtpRateTest(unittest.TestCase):
    def start_sender(self, *, policy='all', fec=False, remote_control=True, cap_during_setup=None,
                     sfu=False, pacing_support=True):
        gst = Mock()
        properties = {'min-bitrate': 1_000, 'max-bitrate': 8_192_000}
        estimator = Mock()
        if not pacing_support:
            estimator.find_property.side_effect = lambda name: None if name == 'sfu-pacing' else Mock()
        estimator.get_property.side_effect = properties.__getitem__

        def set_property(name, value):
            nonlocal cap_during_setup
            properties[name] = value
            self.assertLessEqual(properties['min-bitrate'], properties['max-bitrate'])
            if cap_during_setup is not None:
                cap, cap_during_setup = cap_during_setup, None
                active.command({'type': 'bitrate', 'maxBitrate': cap})

        estimator.set_property.side_effect = set_property
        repair = Mock()
        repair.find_property.return_value.maximum = 35
        gst.ElementFactory.find.side_effect = lambda name: name == 'rtpgccbwe' or (fec and name == sender.rs_fec.ELEMENT)
        gst.ElementFactory.make.side_effect = {'rtpgccbwe': estimator, sender.rs_fec.ELEMENT: repair}.__getitem__
        active = sender.Sender((Mock(), gst, Mock(), Mock(), Mock()), Mock())
        active.make = Mock(side_effect=lambda _: Mock())
        active.attach_track = Mock()
        active.create_offer = Mock()
        active.glib.idle_add.side_effect = lambda callback, *args: callback(*args)
        with (patch.object(sender, '_discover_windows_physical_ips', return_value=((), (), ())),
              patch.object(sender.gpu_video, 'create') as create):
            active.start({'width': 1920, 'height': 1080, 'frameRate': 60, 'codec': 'h265' if sfu else 'av1',
                          'cloudflareSfu': sfu, 'audio': True,
                          'maxBitrate': 5_000_000, 'remoteControl': remote_control, 'iceTransportPolicy': policy,
                          'allowRelayControl': True, 'gpu': {'monitorHandle': '1'}})
            self.assertEqual(create.call_args.kwargs.get('sfu', False), sfu and pacing_support and not remote_control)
        active.make_congestion()
        return active, properties

    def test_sfu_pacing_is_opt_in_and_leaves_congestion_control_active(self):
        for sfu, remote, support in [(True, False, True), (True, False, False), (False, False, True), (False, True, True)]:
            active, props = self.start_sender(remote_control=remote, sfu=sfu, pacing_support=support)
            self.assertEqual(props.get('sfu-pacing', False), sfu and support)
            if sfu:
                self.assertEqual((props['min-bitrate'], active.wire_budget()), (100_000, 2_500_000))
                props['estimated-bitrate'] = 800_000
                active.publish_estimate()
                self.assertLessEqual(active.video_bitrate, active.video_budget(800_000))

    def test_starts_at_the_allocated_rate_and_keeps_it_when_feedback_is_low(self):
        for policy in ('all', 'relay'):
            with self.subTest(policy=policy):
                active, pacer = self.start_sender(policy=policy)
                self.assertEqual(active.video_bitrate, 4_336_285)
                if policy == 'relay':
                    active._seed_relay_bitrate()
                self.assertEqual([pacer[name] for name in ('min-bitrate', 'max-bitrate', 'estimated-bitrate')],
                                 [5_000_000] * 3)
                # A low estimate can persist after receiver feedback shows delivery has recovered.
                pacer['estimated-bitrate'] = 360_000
                active.publish_estimate()
                self.assertEqual(active.video_bitrate, 4_336_285)
                active.gpu_video.set_bitrate.assert_not_called()

    def test_budget_for_negotiated_repair_is_stable_as_loss_feedback_changes(self):
        active, _ = self.start_sender(fec=True)
        active.fec_encoder.set_property.assert_any_call('burst-reserved', True)
        active.fec_negotiated = True
        active.fec_encoder.get_property.return_value = 6
        active.publish_estimate()
        self.assertEqual(active.video_bitrate, 3_212_062)
        active.fec_encoder.get_property.return_value = 35
        active.publish_estimate()
        self.assertEqual(active.video_bitrate, 3_212_062)
        active.gpu_video.set_bitrate.assert_called_once_with(3_212_062)

    def test_heavy_repair_borrows_only_its_active_budget_and_returns_it_after_recovery(self):
        active, pacer = self.start_sender(fec=True)
        active.fec_negotiated = True
        active.fec_encoder.find_property.return_value.maximum = 90
        for protection, target in [(7, 3_212_062), (60, 2_710_178), (90, 2_282_255), (20, 3_212_062)]:
            active.fec_encoder.get_property.return_value = protection
            active.publish_estimate()
            self.assertEqual(active.video_bitrate, target)
            self.assertEqual(pacer['estimated-bitrate'], 5_000_000)

    def test_meeting_video_can_negotiate_loss_protection_without_granting_input(self):
        active, pacer = self.start_sender(fec=True, remote_control=False)
        self.assertTrue(active.fec_available)
        self.assertIsNotNone(active.fec_encoder)
        self.assertNotIn(call('burst-reserved', True), active.fec_encoder.set_property.call_args_list)
        self.assertIsNone(active.channel)
        self.assertIsNone(active.motion_channel)
        self.assertTrue(pacer['interactive-loss-tolerance'])
        self.assertLess(pacer['min-bitrate'], pacer['max-bitrate'])

    def test_direct_rate_ignores_random_loss_but_yields_to_a_confirmed_bottleneck(self):
        active, pacer = self.start_sender()
        active.direct = True
        clock = active.gst.SystemClock.obtain.return_value
        windows = active.gpu_delivery_windows = Mock()

        def observe(second, lost, received, growth=0):
            clock.get_time.return_value = second * 1_000_000_000
            windows.record.return_value = sender.DeliveryWindow(5_000_000, received, 1000, lost, 0, growth)
            active.observe_gpu_delivery(windows, ())

        observe(2, 200, 4_000_000)
        observe(4, 300, 3_500_000)
        observe(6, 310, 3_450_000)
        self.assertEqual(active.wire_budget(), 5_000_000)
        observe(8, 560, 2_200_000)
        self.assertEqual(active.wire_budget(), 5_000_000)
        observe(10, 550, 2_250_000)
        self.assertLessEqual(active.wire_budget(), 2_250_000)
        self.assertGreater(active.video_bitrate, 1_000_000)
        self.assertLess(pacer['min-bitrate'], pacer['max-bitrate'])
        self.assertEqual(pacer['max-bitrate'], 5_000_000)
        self.assertIsNone(active.gpu_delivery_windows)

    def test_route_change_discards_old_overload_evidence(self):
        active, _ = self.start_sender()
        active.direct = True
        active.gst.SystemClock.obtain.return_value.get_time.return_value = 2_000_000_000
        active.monitor_gpu_delivery()
        self.assertIsNotNone(active.gpu_delivery_windows)
        previous = active.gpu_delivery_windows
        active.update_packetization_path((('10.0.0.1', 123, 'udp', 'host'), ('10.0.0.2', 456, 'udp', 'host')))
        active.observe_gpu_delivery(previous, ())
        self.assertIsNone(active.gpu_delivery_previous)
        self.assertEqual(active.wire_budget(), 5_000_000)

    def test_queue_growth_can_identify_congestion_even_at_moderate_loss(self):
        active, pacer = self.start_sender()
        active.direct = True
        clock = active.gst.SystemClock.obtain.return_value
        windows = active.gpu_delivery_windows = Mock()
        windows.record.side_effect = [
            sender.DeliveryWindow(5_000_000, 4_950_000, 1000, 10, 0, 0),
            sender.DeliveryWindow(5_000_000, 3_800_000, 1000, 240, 25_000_000, 23_000_000)
        ]
        for second in (2, 4):
            clock.get_time.return_value = second * 1_000_000_000
            active.observe_gpu_delivery(windows, ())
        self.assertEqual(active.wire_budget(), 3_420_000)
        self.assertLess(pacer['min-bitrate'], pacer['max-bitrate'])
        active.command({'type': 'bitrate', 'maxBitrate': 2_500_000})
        self.assertEqual(active.wire_budget(), 2_500_000)

    def test_busy_clean_direct_link_can_use_idle_repair_budget_without_increasing_pacing(self):
        active, pacer = self.start_sender(fec=True)
        active.fec_negotiated = active.direct = True
        active.fec_encoder.get_property.return_value = 7
        active.publish_estimate()
        clock = active.gst.SystemClock.obtain.return_value
        windows = active.gpu_delivery_windows = Mock()

        def observe(second, sent=3_600_000, lost=0, growth=0):
            clock.get_time.return_value = second * 1_000_000_000
            windows.record.return_value = sender.DeliveryWindow(sent, sent, 1000, lost, 0, growth)
            active.observe_gpu_delivery(windows, ())

        observe(2, sent=200_000)
        observe(4)
        observe(6, growth=25_000_000)
        observe(8)
        self.assertEqual(active.video_bitrate, 3_212_062)
        observe(10)
        self.assertEqual(active.video_bitrate, 3_942_077)
        self.assertEqual(pacer['estimated-bitrate'], 5_000_000)
        active.fec_encoder.get_property.return_value = 35
        active.publish_estimate()
        self.assertEqual(active.video_bitrate, 3_212_062)
        active.fec_encoder.get_property.return_value = 7
        active.publish_estimate()
        self.assertEqual(active.video_bitrate, 3_212_062)
        observe(12, lost=20)
        observe(14)
        self.assertEqual(active.video_bitrate, 3_212_062)
        observe(16)
        self.assertEqual(active.video_bitrate, 3_942_077)
        active.command({'type': 'bitrate', 'maxBitrate': 4_800_000})
        self.assertEqual(pacer['estimated-bitrate'], 4_800_000)
        self.assertEqual(active.video_bitrate, 3_079_788)

    def test_returning_spare_bandwidth_keeps_the_last_network_delay_for_congestion_detection(self):
        active, pacer = self.start_sender(fec=True)
        active.fec_negotiated = active.direct = True
        active.fec_encoder.get_property.return_value = 7
        windows = active.gpu_delivery_windows = Mock()
        clock = active.gst.SystemClock.obtain.return_value
        windows.record.return_value = sender.DeliveryWindow(4_000_000, 4_000_000, 500, 0, 5_000_000, 0)
        for second in (2, 4):
            clock.get_time.return_value = second * 1_000_000_000
            active.observe_gpu_delivery(windows, ())
        active.fec_encoder.get_property.return_value = 60
        active.publish_estimate()
        # Feedback may reach the repair encoder before the next complete delivery window.
        clock.get_time.return_value = 6_000_000_000
        windows.record.return_value = sender.DeliveryWindow(5_000_000, 3_000_000, 500, 200, 55_000_000, 0)
        active.observe_gpu_delivery(windows, ())
        self.assertEqual(active.wire_budget(), 2_700_000)
        self.assertLess(pacer['min-bitrate'], pacer['max-bitrate'])
        active.fec_encoder.set_property.assert_any_call('burst-reserved', False)

    def test_small_budget_changes_update_the_encoder_and_both_pacer_bounds(self):
        active, pacer = self.start_sender()
        for cap, expected_video in ((5_200_000, 4_514_857), (4_800_000, 4_157_714)):
            with self.subTest(cap=cap):
                active.command({'type': 'bitrate', 'maxBitrate': cap})
                self.assertEqual(active.video_bitrate, expected_video)
                self.assertEqual([pacer[name] for name in ('min-bitrate', 'max-bitrate', 'estimated-bitrate')],
                                 [cap] * 3)

    def test_cap_change_during_pacer_setup_uses_the_latest_budget(self):
        active, pacer = self.start_sender(cap_during_setup=8_000_000)
        self.assertEqual(active.video_bitrate, 7_014_857)
        self.assertEqual([pacer[name] for name in ('min-bitrate', 'max-bitrate', 'estimated-bitrate')],
                         [8_000_000] * 3)

    def test_native_rtp_without_remote_control_still_uses_the_bandwidth_estimate(self):
        active, pacer = self.start_sender(remote_control=False)
        self.assertEqual(pacer['min-bitrate'], 100_000)
        self.assertEqual(active.wire_budget(), 2_500_000)
        pacer['estimated-bitrate'] = 1_500_000
        active.publish_estimate()
        self.assertEqual(active.video_bitrate, 1_174_946)


class SenderVideoRecoveryTest(unittest.TestCase):
    def remote_answer(self, feedback, sfu=False, paced=False):
        sdp = Mock()
        active = sender.Sender((Mock(), None, None, sdp, Mock()), Mock())
        if sfu:
            active.sfu_rate = sender.SfuVideoRate()
            active.sfu_pacing = paced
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

    def test_sfu_keeps_periodic_idrs_alongside_negotiated_pli_and_fir(self):
        active = self.remote_answer(['96 nack', '96 nack pli', '96 ccm fir'], sfu=True)
        active.glib.timeout_add_seconds.assert_called_once()
        seconds, refresh = active.glib.timeout_add_seconds.call_args.args
        self.assertEqual(seconds, 2)
        active.last_state = ('connected', 'completed')
        self.assertTrue(refresh())
        active.gpu_video.request_keyframe.assert_called_once()
        active.local_description_set(Mock(), 'v=0\r\n')
        active.events.emit.assert_called_with('offer', sdp='v=0\r\n', sfuKeyframeRefresh=True)

    def test_paced_sfu_only_refreshes_connected_video_within_the_live_estimate(self):
        active = self.remote_answer(['96 nack pli'], sfu=True, paced=True)
        active.glib.timeout_add_seconds.assert_not_called()
        interval, check = active.glib.timeout_add.call_args.args
        self.assertLessEqual(interval, 200)
        active.video_bitrate = 8_000_000
        active.congestion = Mock()
        active.congestion.get_property.return_value = 2_500_000
        self.assertTrue(check())
        active.gpu_video.refresh_sfu.assert_not_called()
        active.last_state = ('connected', 'completed')
        self.assertTrue(check())
        active.gpu_video.refresh_sfu.assert_called_once_with(active.video_budget(2_500_000))
        active.failed = True
        self.assertFalse(check())
        active.gpu_video.request_keyframe.assert_not_called()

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

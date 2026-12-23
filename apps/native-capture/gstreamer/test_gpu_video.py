import ctypes
import importlib.util
import json
import os
from pathlib import Path
from threading import Event, Thread
from time import monotonic, sleep
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


module_path = Path(__file__).with_name('gpu_video.py')
spec = importlib.util.spec_from_file_location('gpu_video', module_path)
gpu_video = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu_video)


class FrameGateTest(unittest.TestCase):
    def setUp(self):
        self.detector = Mock()
        self.detector.emit.return_value = 1
        self.gate = gpu_video._FrameGate(self.detector)

    def frame(self, index, source='dxgi', sample=None, queued=True):
        pts = index * 1_000_000_000 // 60
        self.gate.submit(None, pts, source, sample)
        if not queued:
            return
        skip = self.gate.check(pts)
        if not skip:
            self.gate.last_sent = pts
        return skip

    def test_preserves_warmup_and_caps_the_gap_without_delaying_changed_frames(self):
        self.assertFalse(any([self.frame(i) for i in range(61)]))
        self.assertEqual([self.frame(i) for i in range(61, 67)], [True] * 5 + [False])
        self.detector.emit.side_effect = lambda action, *_: action == 'submit-frame'
        self.assertFalse(self.frame(67))
        self.assertFalse(self.frame(68))
        self.assertEqual(self.gate.compared, 6)

    def test_thirty_hz_capture_keeps_every_third_frame(self):
        self.frame(0)
        self.assertEqual([self.frame(i) for i in range(60, 74, 2)], [False, True, True] * 2 + [False])

    def test_queue_loss_source_change_and_clock_restart_force_a_fresh_frame(self):
        self.frame(0)
        self.frame(60)
        self.frame(61, queued=False)
        self.assertFalse(self.frame(62))
        self.assertTrue(self.frame(63))
        self.assertFalse(self.frame(64, 'wgc'))
        self.assertFalse(self.frame(64, 'wgc'))
        self.assertFalse(self.frame(1))
        self.assertFalse(self.frame(2))

    def test_late_result_never_suppresses_a_frame_and_backs_off(self):
        self.detector.emit.side_effect = lambda action, *_: 1 if action == 'submit-frame' else -1
        self.frame(0)
        self.assertFalse(any([self.frame(i) for i in range(60, 70)]))
        self.assertEqual(self.gate.unavailable, 4)

    def test_lost_plugin_keeps_video_and_only_exact_wgc_reuse_can_skip(self):
        self.detector.emit.side_effect = RuntimeError('device unavailable')
        self.frame(0)
        self.assertFalse(self.frame(60))
        self.assertIsNone(self.gate.detector)
        self.assertFalse(self.frame(61))
        self.assertFalse(self.frame(62, 'wgc', 7))
        self.assertTrue(self.frame(63, 'wgc', 7))
        self.assertFalse(self.frame(64, 'wgc', 8))
        self.gate.invalidate()
        self.assertFalse(self.frame(65, 'wgc', 8))


class GpuVideoSettingsTest(unittest.TestCase):
    def test_secure_pipe_reads_fragments_into_the_same_frame_buffer(self):
        pipe = object.__new__(gpu_video._WinPipeClient)
        pipe._handle = 1
        parts = iter((b'ABCD', b'EF', b'GH'))
        addresses = []

        def read(_handle, target, count, written, _overlapped):
            data = next(parts)
            self.assertLessEqual(len(data), count)
            addresses.append(ctypes.cast(target, ctypes.c_void_p).value)
            ctypes.memmove(target, data, len(data))
            written._obj.value = len(data)
            return True

        pipe._kernel32 = SimpleNamespace(ReadFile=read)
        self.assertEqual(pipe.read_exact(8), b'ABCDEFGH')
        self.assertEqual([address - addresses[0] for address in addresses], [0, 4, 6])

    def test_secure_capture_size_bounds_pipe_bandwidth_at_the_session_frame_rate(self):
        self.assertEqual(gpu_video._secure_capture_size(1920, 1080, 30), (1920, 1080))
        self.assertEqual(gpu_video._secure_capture_size(1920, 1080, 60), (1920, 1080))
        self.assertEqual(gpu_video._secure_capture_size(1920, 1080, 60, nv12=False), (1356, 762))
        self.assertEqual(gpu_video._secure_capture_size(320, 180, 60), (320, 180))
        width, height = gpu_video._secure_capture_size(3440, 1440, 60)
        self.assertLessEqual(((width + 3) & ~3) * height * 60, 1920 * 1080 * 60)
        self.assertAlmostEqual(width / height, 3440 / 1440, delta=0.01)

    def cursor_source(self, *, verified=True, dxgi=True, secure_bridge=None, plugin_version='1.28.9', locked_start=False):
        gst = SimpleNamespace(CLOCK_TIME_NONE=-1, PadProbeReturn=SimpleNamespace(OK='ok', DROP='drop'),
                              PadProbeType=SimpleNamespace(BUFFER=1, BUFFER_LIST=2, EVENT_UPSTREAM=4))
        source, device = Mock(), Mock()
        source.get_property.return_value.value_nick = 'dxgi'
        source.get_property.side_effect = {
            'capture-api': source.get_property.return_value,
            'monitor-handle': 42,
            'window-handle': 0,
        }.__getitem__
        source.get_factory.return_value.get_plugin.return_value.get_version.return_value = plugin_version
        gpu = gpu_video.GpuVideo(gst, Mock(), None, None, device, source, Mock(), Mock(), (), 1_000_000, dxgi,
                                 clean_capture=Mock(failed=False) if verified else None, secure_bridge=secure_bridge)
        gpu._running_pts = lambda _pad, frame: frame.pts
        if secure_bridge is not None and not locked_start:
            gpu._set_secure_desktop(False)
            gpu.glib.idle_add.call_args.args[0]()
        return gpu

    def capture_frame(self, gpu, pts):
        gpu.d3d11 = Mock(D3D11_MEMORY_NAME='D3D11Memory')
        memory = SimpleNamespace(allocator=SimpleNamespace(device=gpu.device))
        frame = Mock(pts=pts, n_memory=Mock(return_value=1), peek_memory=Mock(return_value=memory))
        self.info = Mock(get_buffer=lambda: frame)
        return gpu._raw_frame(Mock(), self.info, 'capture')

    def test_cursor_switch_is_off_by_default_and_excludes_non_dxgi_sources(self):
        for gpu in (self.cursor_source(verified=False), self.cursor_source(dxgi=False)):
            self.assertFalse(gpu.cursor_separation_available)
            self.assertFalse(gpu.request_cursor_mode(False, 1))
            self.assertIsNone(gpu.take_cursor_mode_applied())
            gpu.source.set_property.assert_not_called()

    def test_shared_audio_bypasses_comparison_and_keeps_the_original_clock(self):
        gpu = self.cursor_source()
        with patch.object(gpu_video, '_make_bridge_element') as create:
            gpu.enable_idle_skip(shared_audio=True)
            gpu.resume_for_input()
        create.assert_not_called()
        self.assertIsNone(gpu._frame_gate)

    def test_fresh_grant_preserves_full_rate_for_playout_health_sampling(self):
        gpu = self.cursor_source()
        gpu._frame_gate = gpu_video._FrameGate(None)
        with patch.object(gpu_video.time, 'perf_counter_ns', return_value=1_000_000_000):
            gpu.resume_for_input(grant=True)
            gpu.resume_for_input()
        self.assertEqual(gpu._frame_gate.input_until, 6_000_000_000)

    def test_input_key_cursor_and_secure_frames_bypass_comparison(self):
        gpu = self.cursor_source()
        gpu.gst.BufferFlags = SimpleNamespace(DISCONT=1)
        detector = Mock()
        detector.emit.return_value = 1
        gpu._frame_gate = gate = gpu_video._FrameGate(detector)

        def encode(index):
            pts = index * 1_000_000_000 // 60
            memory = SimpleNamespace(allocator=SimpleNamespace(device=gpu.device))
            gpu.d3d11 = Mock(D3D11_MEMORY_NAME='D3D11Memory')
            frame = Mock(pts=pts, n_memory=Mock(return_value=1), peek_memory=Mock(return_value=memory),
                         has_flags=Mock(return_value=False))
            info = SimpleNamespace(get_buffer=lambda: frame)
            self.assertEqual(gpu._raw_frame(None, info, 'capture'), 'ok')
            return gpu._raw_frame(None, info, 'encoder')

        self.assertEqual(encode(0), 'ok')
        self.assertEqual(encode(60), 'ok')
        self.assertEqual(encode(61), 'drop')
        detector.reset_mock()
        with patch.object(gpu_video.time, 'perf_counter_ns', return_value=5_000_000_000):
            gpu.resume_for_input()
            self.assertEqual(encode(62), 'ok')
        gate.input_until = 0
        gpu._key_pending = {'input': None, 'pts': None}
        self.assertEqual(encode(63), 'ok')
        self.assertEqual(gpu._key_pending['input'], 1_050_000_000)
        gpu._key_pending = None
        gpu._cursor_request = (1, True)
        self.assertEqual(encode(64), 'ok')
        gpu._cursor_reported = gpu._cursor_request
        gpu._secure_desktop = True
        self.assertEqual(encode(65), 'ok')
        detector.emit.assert_not_called()
        self.assertEqual(gpu._stats['encoderInputFrames'], 6)
        self.assertEqual(gate.skipped, 1)

    def test_authorized_monitor_wgc_fallback_keeps_the_embedded_cursor(self):
        gpu = self.cursor_source()
        source = gpu.source
        source.get_property.side_effect = {
            'capture-api': SimpleNamespace(value_nick='wgc'),
            'monitor-handle': 42,
            'window-handle': 0,
        }.__getitem__
        gpu._error = Mock(return_value='drop')

        self.assertEqual(self.capture_frame(gpu, 120), 'ok')
        self.assertEqual(gpu._stats['captureApi'], 'wgc')
        self.assertFalse(gpu.cursor_separation_supported)
        self.assertFalse(gpu.request_cursor_mode(False, 1))
        gpu._clean_capture.frame.assert_not_called()

        gpu._capture_luid = 77
        self.assertEqual(self.capture_frame(gpu, 121), 'drop')
        gpu._error.assert_called_once_with('GPU video received a texture from an unexpected Direct3D11 adapter')

    def test_capture_rejects_other_apis_and_unverified_wgc(self):
        for api, version, monitor, window in (
            ('unknown', '1.28.9', 42, 0),
            ('wgc', '1.28.8', 42, 0),
            ('wgc', '1.28.9', 0, 0),
            ('wgc', '1.28.9', 43, 0),
            ('wgc', '1.28.9', 42, 31),
        ):
            with self.subTest(api=api, version=version, monitor=monitor, window=window):
                gpu = self.cursor_source(plugin_version=version)
                gpu.source.get_property.side_effect = {
                    'capture-api': SimpleNamespace(value_nick=api),
                    'monitor-handle': monitor,
                    'window-handle': window,
                }.__getitem__
                gpu._error = Mock(return_value='drop')

                self.assertEqual(self.capture_frame(gpu, 120), 'drop')
                gpu._error.assert_called_once()

    def test_local_cursor_requires_a_windows_version_with_wgc_cursor_exclusion(self):
        source = Mock()
        plugin = source.get_factory.return_value.get_plugin.return_value
        with (patch.object(gpu_video.os, 'name', 'nt'),
              patch.object(gpu_video.sys, 'getwindowsversion', create=True) as version):
            plugin.get_version.return_value = '1.28.9'
            version.return_value.build = 18363
            self.assertFalse(gpu_video._supports_cursor_control(source))
            version.return_value.build = 19041
            self.assertTrue(gpu_video._supports_cursor_control(source))
            source.find_property.return_value = None
            self.assertFalse(gpu_video._supports_cursor_control(source))

    def test_cursor_switch_uses_an_ordinary_dxgi_branch_of_a_secure_capable_capture(self):
        bridge = {key: Mock() for key in ('secure_upload', 'dxgi_pad', 'secure_pad', 'selector')}
        gpu = self.cursor_source(secure_bridge=bridge)
        self.assertTrue(gpu.cursor_separation_supported)
        # The agent has reported Default and the DXGI source is running.
        self.assertTrue(gpu.cursor_separation_available)
        self.assertTrue(gpu.request_cursor_mode(False, 1))

        # Entering secure desktop must hold the first embedded cursor frame
        # while the old view can still have a local cursor.
        gpu._secure_desktop = True
        gpu.request_keyframe = Mock()
        info = SimpleNamespace(get_buffer=lambda: SimpleNamespace(pts=120))
        self.assertFalse(gpu.cursor_separation_available)
        self.assertEqual(gpu._select_desktop_input(bridge['secure_pad'], info, True), 'drop')
        bridge['selector'].set_property.assert_not_called()

        # Accepting the viewer's reset allows the secure frame and marks its RTP boundary.
        self.assertTrue(gpu.request_cursor_mode(True, 2))
        self.assertEqual(gpu._select_desktop_input(bridge['secure_pad'], info, True), 'ok')
        bridge['selector'].set_property.assert_called_once_with('active-pad', bridge['secure_pad'])
        header = b'\x80\x61\x00\x01' + (3200).to_bytes(4, 'big')
        packet = SimpleNamespace(pts=120, extract_dup=lambda offset, size: header[offset:offset + size])
        gpu._rtp_submit(None, SimpleNamespace(type=1, get_buffer=lambda: packet))
        self.assertEqual(gpu.take_cursor_mode_applied(), {'epoch': 2, 'showCursor': True, 'rtpTimestamp': 3200})

        # A signal that Default returned is insufficient before the DXGI selector really switches.
        gpu._secure_desktop = False
        self.assertFalse(gpu.request_cursor_mode(False, 3))
        resumed = SimpleNamespace(get_buffer=lambda: SimpleNamespace(pts=140))
        self.assertEqual(gpu._select_desktop_input(bridge['dxgi_pad'], resumed, False), 'ok')
        self.assertTrue(gpu.request_cursor_mode(False, 3))

    def test_secure_capture_switches_without_waiting_if_no_local_cursor_was_requested(self):
        bridge = {key: Mock() for key in ('secure_upload', 'dxgi_pad', 'secure_pad', 'selector')}
        gpu = self.cursor_source(secure_bridge=bridge)
        gpu._secure_desktop = True
        gpu.request_keyframe = Mock()
        info = SimpleNamespace(get_buffer=lambda: SimpleNamespace(pts=120))
        self.assertEqual(gpu._select_desktop_input(bridge['secure_pad'], info, True), 'ok')
        bridge['selector'].set_property.assert_called_once_with('active-pad', bridge['secure_pad'])

    @staticmethod
    def secure_packet(kind, width, height, data):
        return (gpu_video._SECURE_HEADER.pack(gpu_video._SECURE_MAGIC, kind, width, height, 0, len(data)), data)

    @staticmethod
    def nv12_packet(pixel):
        metadata = gpu_video._SECURE_FRAME_INFO.pack((2 << 30) | 14000)
        payload = bytes([pixel]) * (164 * 64 * 3 // 2)
        return (gpu_video._SECURE_HEADER.pack(gpu_video._SECURE_MAGIC, 3, 162, 64, 0,
                                              len(metadata) + len(payload)), metadata, payload)

    def secure_pipe_bridge(self, *, locked_start=False):
        bridge = {key: Mock() for key in ('secure_upload', 'dxgi_pad', 'secure_pad', 'selector', 'pipeline', 'secure_src')}
        bridge.update(config={'pipe': 'test pipe', 'token': 'test token'}, width=162, height=64, fps=60)
        clock = bridge['pipeline'].get_clock.return_value
        clock.get_time.return_value = 200
        bridge['pipeline'].get_base_time.return_value = 100
        gpu = self.cursor_source(secure_bridge=bridge, locked_start=locked_start)
        gpu.gst.SECOND = 1_000_000_000
        gpu.gst.Buffer = Mock()
        gpu.gst.Caps = Mock()
        return gpu, bridge, clock

    def read_secure_packets(self, gpu, packets):
        with patch.object(gpu_video, '_WinPipeClient') as pipe:
            pipe.return_value.read_exact.side_effect = lambda _size: next(packets, None)
            gpu._run_secure_reader()

    def test_locked_start_uses_secure_frames_then_starts_dxgi_in_the_same_pipeline(self):
        gpu, bridge, _clock = self.secure_pipe_bridge(locked_start=True)
        gpu.request_keyframe = Mock()
        gpu.source.set_locked_state.assert_called_once_with(True)
        self.assertTrue(gpu.cursor_separation_supported)
        self.assertFalse(gpu.cursor_separation_available)

        def packets():
            yield from self.secure_packet(1, 0, 0, b'\x01Winlogon')
            yield from self.nv12_packet(1)
            secure_frame = bridge['secure_src'].emit.call_args.args[1]
            info = SimpleNamespace(get_buffer=lambda: secure_frame)
            self.assertEqual(gpu._select_desktop_input(bridge['secure_pad'], info, True), 'ok')
            gpu.source.sync_state_with_parent.assert_not_called()
            gpu.glib.idle_add.assert_not_called()
            self.assertFalse(gpu.cursor_separation_available)
            self.assertEqual(gpu._stats['secureCaptureBackend'], 'gdi')
            self.assertEqual(gpu._stats['secureCaptureGrabMs'], 14)
            self.assertTrue(gpu._stats['secureDesktopActive'])
            self.assertEqual(gpu._stats['secureFramesRead'], 1)

            yield from self.secure_packet(1, 0, 0, b'\x00Default')
            self.assertFalse(gpu._stats['secureDesktopActive'])
            self.assertNotIn('secureCaptureBackend', gpu._stats)
            resume = gpu.glib.idle_add.call_args.args[0]
            self.assertFalse(resume())
            gpu.source.set_locked_state.assert_called_with(False)
            gpu.source.sync_state_with_parent.assert_called_once_with()
            self.assertFalse(gpu.cursor_separation_available)
            self.assertEqual(self.capture_frame(gpu, secure_frame.pts + 1), 'ok')
            self.assertEqual(gpu._select_desktop_input(bridge['dxgi_pad'], self.info, False), 'ok')
            bridge['selector'].set_property.assert_called_with('active-pad', bridge['dxgi_pad'])
            self.assertTrue(gpu.request_cursor_mode(False, 1))

        self.read_secure_packets(gpu, packets())

    def test_shared_dxgi_frame_uses_a_gpu_buffer_and_falls_back_after_import_failure(self):
        gpu, bridge, _clock = self.secure_pipe_bridge(locked_start=True)
        imported = Mock()
        reader = bridge['texture_reader'] = Mock()
        bridge['device'] = Mock()
        reader.emit.side_effect = lambda command, *_: imported if command == 'read-texture' else None
        state = self.secure_packet(1, 0, 0, b'\x01Winlogon')
        name = rb'Local\BabaganSecureTexture.' + b'a' * 32
        metadata = gpu_video._SECURE_FRAME_INFO.pack(1500)
        header, _ = self.secure_packet(4, 1920, 1080, metadata + name)
        descriptor = (header, metadata, name)
        first, fallback = Mock(), Mock()

        def shared_packets():
            yield from state
            yield from descriptor
            bridge['secure_src'].emit.assert_called_once_with('push-buffer', imported)
            self.assertEqual(gpu._stats['secureCaptureTransfer'], 'gpu-shared')
            gpu.gst.Buffer.new_allocate.assert_not_called()
            reader.emit.side_effect = None
            reader.emit.return_value = None
            for _ in range(8):
                yield from descriptor

        def cpu_packets():
            yield from state
            yield from self.nv12_packet(1)
            self.assertEqual(gpu._stats['secureCaptureTransfer'], 'cpu-pipe')

        shared_frames, cpu_frames = shared_packets(), cpu_packets()
        first.read_exact.side_effect = lambda _size: next(shared_frames, None)
        fallback.read_exact.side_effect = lambda _size: next(cpu_frames, None)
        with patch.object(gpu_video, '_WinPipeClient', side_effect=[first, fallback]) as pipe:
            gpu._run_secure_reader()
        self.assertEqual(pipe.call_count, 2)
        self.assertEqual(json.loads(first.write_all.call_args.args[0])['mode'], 'secure_dxgi')
        self.assertEqual(json.loads(fallback.write_all.call_args.args[0])['mode'], 'secure_nv12')
        self.assertEqual(bridge['secure_src'].emit.call_count, 2)

    def test_relock_invalidates_a_queued_dxgi_start(self):
        gpu, _, _ = self.secure_pipe_bridge(locked_start=True)
        gpu._set_secure_desktop(True)
        gpu._set_secure_desktop(False)
        resume = gpu.glib.idle_add.call_args.args[0]
        gpu._set_secure_desktop(True)
        self.assertFalse(resume())
        gpu.source.sync_state_with_parent.assert_not_called()

        gpu._set_secure_desktop(False)
        self.assertFalse(gpu.glib.idle_add.call_args.args[0]())
        gpu.source.sync_state_with_parent.assert_called_once_with()

    def test_secure_pipe_keeps_the_latest_frame_until_the_viewer_resets_its_cursor(self):
        gpu, bridge, clock = self.secure_pipe_bridge()
        self.assertTrue(gpu.request_cursor_mode(False, 1))

        def packets():
            yield from self.secure_packet(1, 0, 0, b'\x01Winlogon')
            yield from self.nv12_packet(1)
            yield from self.nv12_packet(2)
            bridge['secure_src'].emit.assert_not_called()

            clock.get_time.return_value = 300
            self.assertTrue(gpu.request_cursor_mode(True, 2))
            frame = gpu.gst.Buffer.new_allocate.return_value
            bridge['secure_src'].emit.assert_called_once_with('push-buffer', frame)
            frame.fill.assert_called_once_with(0, self.nv12_packet(2)[2])
            self.assertEqual(frame.pts, 200)

        self.read_secure_packets(gpu, packets())

    def test_late_cursor_reset_does_not_release_a_frame_after_secure_desktop_ends(self):
        gpu, bridge, _clock = self.secure_pipe_bridge()
        self.assertTrue(gpu.request_cursor_mode(False, 1))

        def packets():
            yield from self.secure_packet(1, 0, 0, b'\x01Winlogon')
            yield from self.nv12_packet(1)
            yield from self.secure_packet(1, 0, 0, b'\x00Default')
            self.assertFalse(gpu.cursor_separation_available)
            self.assertTrue(gpu.request_cursor_mode(True, 2))
            bridge['secure_src'].emit.assert_not_called()

        self.read_secure_packets(gpu, packets())

    def test_selector_rejects_a_queued_frame_from_an_earlier_secure_desktop(self):
        gpu, bridge, _clock = self.secure_pipe_bridge()
        gpu.request_keyframe = Mock()

        def packets():
            yield from self.secure_packet(1, 0, 0, b'\x01Winlogon')
            yield from self.nv12_packet(1)
            previous_frame = bridge['secure_src'].emit.call_args.args[1]
            # A stalled subscriber can replace the pending Default packet with
            # the next Winlogon packet before the reader receives either.
            yield from self.secure_packet(1, 0, 0, b'\x01Winlogon')
            info = SimpleNamespace(get_buffer=lambda: previous_frame)
            self.assertEqual(gpu._select_desktop_input(bridge['secure_pad'], info, True), 'drop')

        self.read_secure_packets(gpu, packets())

    def test_secure_capture_recovery_waits_for_a_fresh_cursor_free_sample(self):
        gpu, bridge, _clock = self.secure_pipe_bridge()
        gpu.request_keyframe = Mock()
        self.assertTrue(gpu.request_cursor_mode(False, 1))
        gpu._clean_capture.frame.side_effect = RuntimeError('lost capture')
        self.assertEqual(self.capture_frame(gpu, 100), 'drop')
        gpu._clean_capture.frame.side_effect = None

        def packets():
            yield from self.secure_packet(1, 0, 0, b'\x01Winlogon')
            self.assertFalse(gpu.cursor_separation_available)
            self.assertTrue(gpu.request_cursor_mode(True, 2))
            yield from self.secure_packet(1, 0, 0, b'\x00Default')
            self.assertFalse(gpu.prepare_cursor_separation())

        self.read_secure_packets(gpu, packets())

        self.assertFalse(gpu.prepare_cursor_separation())
        self.assertEqual(self.capture_frame(gpu, 120), 'ok')
        self.assertEqual(gpu._select_desktop_input(bridge['dxgi_pad'], self.info, False), 'ok')
        gpu._clean_capture.pull_sample.return_value = None
        self.assertFalse(gpu.prepare_cursor_separation())
        gpu._clean_capture.pull_sample.return_value = Mock()
        self.assertTrue(gpu.prepare_cursor_separation())
        self.assertTrue(gpu.request_cursor_mode(False, 3))

    def test_failed_clean_frame_never_substitutes_the_embedded_dxgi_frame(self):
        gpu = self.cursor_source()
        self.assertTrue(gpu.request_cursor_mode(False, 1))
        gpu._clean_capture.frame.side_effect = RuntimeError('lost capture')
        self.assertEqual(self.capture_frame(gpu, 100), 'drop')
        self.info.set_buffer.assert_not_called()
        self.assertFalse(gpu.cursor_separation_available)
        self.assertIsNone(gpu.take_cursor_mode_applied())
        self.assertFalse(gpu.request_cursor_mode(False, 2))
        self.assertTrue(gpu.request_cursor_mode(True, 3))
        self.assertEqual(self.capture_frame(gpu, 120), 'ok')
        self.info.set_buffer.assert_not_called()

    def test_cursor_switch_reports_first_matching_rtp_frame_and_skips_superseded_epochs(self):
        gpu = self.cursor_source()

        def rtp(pts, timestamp):
            header = b'\x80\x61\x00\x01' + timestamp.to_bytes(4, 'big')
            packet = SimpleNamespace(pts=pts, extract_dup=lambda offset, size: header[offset:offset + size])
            info = SimpleNamespace(type=1, get_buffer=lambda: packet)
            self.assertEqual(gpu._rtp_submit(None, info), 'ok')

        self.assertTrue(gpu.cursor_separation_available)
        self.assertFalse(gpu.request_cursor_mode(False, 0))
        self.assertTrue(gpu.request_cursor_mode(False, 1))
        self.assertFalse(gpu.request_cursor_mode(True, 1))
        gpu._clean_capture.frame.return_value = None
        self.assertEqual(self.capture_frame(gpu, 100), 'drop')
        self.info.set_buffer.assert_not_called()
        rtp(100, 1600)
        self.assertIsNone(gpu.take_cursor_mode_applied())
        clean = Mock(n_memory=lambda: 1)
        clean.peek_memory.return_value.allocator.device = gpu.device
        gpu._clean_capture.frame.return_value = clean
        self.assertEqual(self.capture_frame(gpu, 120), 'ok')
        self.info.set_buffer.assert_called_once_with(clean)
        rtp(120, 3200)
        self.assertEqual(gpu.take_cursor_mode_applied(), {'epoch': 1, 'showCursor': False, 'rtpTimestamp': 3200})
        self.assertIsNone(gpu.take_cursor_mode_applied())

        self.assertTrue(gpu.request_cursor_mode(True, 2))
        gpu._clean_capture.stop.assert_called_once()
        self.capture_frame(gpu, 140)
        self.capture_frame(gpu, 160)
        self.assertTrue(gpu.request_cursor_mode(False, 3))
        rtp(160, 4800)
        self.assertIsNone(gpu.take_cursor_mode_applied())
        self.capture_frame(gpu, 180)
        self.capture_frame(gpu, 200)
        self.info.set_buffer.assert_called_once_with(clean)
        rtp(200, 6400)
        self.assertEqual(gpu.take_cursor_mode_applied(), {'epoch': 3, 'showCursor': False, 'rtpTimestamp': 6400})
        gpu.stop()
        self.assertFalse(gpu.cursor_separation_available)

    def test_capture_backend_change_rejects_the_frame_before_updating_cursor(self):
        gpu = self.cursor_source()
        self.assertTrue(gpu.request_cursor_mode(False, 1))
        gpu._clean_capture.frame.return_value = None
        self.capture_frame(gpu, 100)
        gpu._clean_capture.start.assert_called_once()

        gpu.source.get_property.return_value.value_nick = 'wgc'
        gpu._error = Mock(return_value='drop')
        info = SimpleNamespace(get_buffer=lambda: Mock())
        self.assertEqual(gpu._raw_frame(None, info, 'capture'), 'drop')
        gpu._error.assert_called_once()
        gpu.source.set_property.assert_not_called()
        self.assertFalse(gpu.cursor_separation_available)
        self.assertFalse(gpu.request_cursor_mode(False, 2))

    def test_encoder_prefers_monitor_adapter_but_can_use_another_nvidia_adapter(self):
        caps = Mock()
        factories = []
        for name, luid in (('nvd3d11av1enc', 7), ('nvd3d11av1device1enc', 12)):
            factory = Mock()
            factory.get_name.return_value = name
            factory.create.return_value.get_property.return_value = luid
            factories.append(factory)
        gst = Mock()
        gst.Registry.get.return_value.get_feature_list_by_plugin.return_value = factories

        self.assertEqual(gpu_video._encoder(gst, 'av1', caps, None, monitor_luid=12)
                         .get_property('adapter-luid'), 12)
        self.assertEqual(gpu_video._encoder(gst, 'av1', caps, None, monitor_luid=9)
                         .get_property('adapter-luid'), 7)

    def test_capture_frames_belong_to_the_monitor_and_encoder_frames_to_nvidia(self):
        gv = object.__new__(gpu_video.GpuVideo)
        gv._failed = False
        gv._luid = 7
        gv._capture_luid = 9
        gv._adapter_bridge = None
        gv._cursor_separation_verified = False
        gv.verify_dxgi = True
        gv.source = Mock()
        gv.source.get_property.return_value.value_nick = 'dxgi'
        gv.gst = SimpleNamespace(PadProbeReturn=SimpleNamespace(OK='ok'), CLOCK_TIME_NONE=-1)
        gv.d3d11 = Mock()
        gv.device = Mock()
        gv._lock = gpu_video.threading.Lock()
        gv._stats = {'capturedFrames': 0, 'encoderInputFrames': 0}
        gv._frame_gate = None
        gv._running_pts = Mock(return_value=-1)
        gv._error = Mock(return_value='dropped')
        info = Mock()
        buffer = info.get_buffer.return_value
        buffer.n_memory.return_value = 1
        device = buffer.peek_memory.return_value.allocator.device
        device.get_property.return_value = 9

        self.assertEqual(gv._raw_frame(None, info, 'capture'), 'ok')
        self.assertEqual(gv._stats['capturedFrames'], 1)
        self.assertFalse(gv._stats['captureSharedDevice'])
        self.assertEqual(gv._raw_frame(None, info, 'encoder'), 'dropped')
        device.get_property.return_value = 7
        self.assertEqual(gv._raw_frame(None, info, 'encoder'), 'ok')
        self.assertEqual(gv._stats['encoderInputFrames'], 1)

    def test_vbv_uses_nvenc_binary_units_for_a_100ms_rate_budget(self):
        self.assertEqual(gpu_video._video_rate(8_000_000), (7813, 782))
        self.assertEqual(gpu_video._video_rate(100_999), (99, 10))

    def test_invalid_capture_is_rejected_before_selecting_any_desktop(self):
        for handle in (0, None, -1, True, 2 ** 64):
            with self.subTest(handle=handle), self.assertRaises(ValueError):
                gpu_video.create(None, None, codec='av1', width=1920, height=1080,
                                 fps=60, bitrate_bps=8_000_000, monitor_handle=handle)

    def test_bitrate_and_frame_geometry_are_bounded(self):
        for invalid in (True, 99_999, 40_000_001, 9.5):
            with self.subTest(value=invalid), self.assertRaises(ValueError):
                gpu_video._video_rate(invalid)
        with self.assertRaises(ValueError):
            gpu_video.create(None, None, codec='av1', width=1921, height=1080,
                             fps=60, bitrate_bps=8_000_000, monitor_handle=1)

    def test_secure_capture_config_validation(self):
        valid = {'pipe': 'BabaganCapture.' + 'a' * 32, 'token': '0' * 64}
        self.assertEqual(gpu_video._validate_secure_capture(valid), valid)
        self.assertIsNone(gpu_video._validate_secure_capture(None))
        for invalid in (
            'not-a-dict',
            {'pipe': 'BabaganCapture.short', 'token': '0' * 64},
            {'pipe': '..\\evil', 'token': '0' * 64},
            {'pipe': 'BabaganCapture.' + 'a' * 32, 'token': 'z' * 64},
            {'pipe': 'BabaganCapture.' + 'a' * 32, 'token': '0' * 63},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                gpu_video._validate_secure_capture(invalid)

    def test_set_bitrate_updates_bitrate_without_mutating_vbv_buffer_size(self):
        class FakeEncoder:
            def __init__(self):
                self.props = {'bitrate': 1000, 'vbv-buffer-size': 100}
                self.changes = []

            def get_property(self, name):
                return self.props[name]

            def set_property(self, name, value):
                self.props[name] = value
                self.changes.append((name, value))

        gv = object.__new__(gpu_video.GpuVideo)
        gv.encoder = FakeEncoder()
        gv._lock = gpu_video.threading.Lock()
        gv._bitrate = 1_000_000
        gv.set_bitrate(2_000_000)
        self.assertEqual(gv.encoder.props['bitrate'], 1953)
        self.assertEqual(gv.encoder.props['vbv-buffer-size'], 100)
        self.assertEqual(gv.encoder.changes, [('bitrate', 1953)])
        self.assertEqual(gv._bitrate, 2_000_000)

    def test_set_bitrate_can_reset_vbv_to_the_new_rate_when_requested(self):
        gv = object.__new__(gpu_video.GpuVideo)
        gv.encoder = Mock()
        gv.encoder.get_property.side_effect = {'bitrate': 98, 'vbv-buffer-size': 218}.get
        gv._lock = gpu_video.threading.Lock()
        gv._bitrate = 100_000

        gv.set_bitrate(1_670_144, reset_rate_control=True)

        self.assertEqual([call.args for call in gv.encoder.set_property.call_args_list],
                         [('bitrate', 1631), ('vbv-buffer-size', 164)])
        self.assertEqual(gv._bitrate, 1_670_144)

    def test_set_bitrate_can_reset_vbv_after_the_target_was_already_applied(self):
        gv = object.__new__(gpu_video.GpuVideo)
        gv.encoder = Mock()
        gv.encoder.get_property.side_effect = {'bitrate': 1631, 'vbv-buffer-size': 218}.get
        gv._lock = gpu_video.threading.Lock()
        gv._bitrate = 1_670_144

        gv.set_bitrate(1_670_144, reset_rate_control=True)

        gv.encoder.set_property.assert_called_once_with('vbv-buffer-size', 164)


@unittest.skipUnless(os.name == 'nt', 'Direct3D11 needs Windows')
class GpuVideoRecoveryTest(unittest.TestCase):
    def test_gpu_compares_the_last_pixel_and_rejects_stale_pairs(self):
        from sender import load_gstreamer
        try:
            glib, gst, *_ = load_gstreamer()
        except ImportError:
            self.skipTest('Run with the packaged GStreamer Python runtime')
        if not Path(gpu_video.__file__).with_name('gstbabaganadapterbridge.dll').is_file():
            self.skipTest('Run alongside the built adapter bridge')
        detector = gpu_video._make_bridge_element(gst, glib, 'babaganframechange')
        self.assertIsNotNone(detector)
        # Width and height are intentionally not multiples of the group size.
        pipeline = gst.parse_launch(
            'appsrc name=source format=time caps=video/x-raw,format=BGRA,width=322,height=182,framerate=60/1 '
            '! d3d11upload ! video/x-raw(memory:D3D11Memory) ! appsink name=out sync=false')
        source, sink = pipeline.get_by_name('source'), pipeline.get_by_name('out')
        try:
            pipeline.set_state(gst.State.PLAYING)
            for index, (blue, expected) in enumerate(((0, None), (0, 1), (1, 0), (1, 1), (0, 0))):
                pixels = bytes(322 * 182 * 4 - 4) + bytes([blue, 0, 0, 0])
                frame = gst.Buffer.new_wrapped(pixels)
                frame.pts = index * gst.SECOND // 60
                self.assertEqual(source.emit('push-buffer', frame), gst.FlowReturn.OK)
                sample = sink.emit('try-pull-sample', 2 * gst.SECOND)
                self.assertIsNotNone(sample)
                memory = sample.get_buffer().peek_memory(0)
                self.assertTrue(detector.emit('submit-frame', memory, index))
                self.assertEqual(detector.emit('poll-frame', index, index + 1), -1)
                if expected is None:
                    continue
                deadline = monotonic() + 1
                result = -1
                while result < 0 and monotonic() < deadline:
                    result = detector.emit('poll-frame', index - 1, index)
                    if result < 0:
                        sleep(.001)
                self.assertEqual(result, expected)
                self.assertEqual(detector.emit('poll-frame', index + 2, index), -1)
        finally:
            pipeline.set_state(gst.State.NULL)

    def test_keeps_inter_frames_until_a_keyframe_is_requested(self):
        from sender import load_gstreamer
        try:
            _glib, gst, *_ = load_gstreamer()
        except ImportError:
            self.skipTest('Run with the packaged GStreamer Python runtime')
        codecs = gpu_video.probe(gst)
        if not codecs or not gst.ElementFactory.find('d3d11testsrc'):
            self.skipTest('The Direct3D11 NVENC test requirements are unavailable')

        for codec in codecs:
            with self.subTest(codec=codec):
                source = gst.ElementFactory.make('d3d11testsrc')
                gst.util_set_object_arg(source, 'pattern', 'ball')
                source.set_property('is-live', True)
                source.set_property('num-buffers', 120)
                pipeline = gst.Pipeline.new()
                capture = gpu_video._build(gst, pipeline, source, codec, 320, 180, 30, 2_500_000, None)
                sink = gst.ElementFactory.make('fakesink')
                sink.set_property('sync', True)
                pipeline.add(sink)
                for src, dst in zip(capture.elements, (*capture.elements[1:], sink)):
                    self.assertTrue(src.link(dst))
                got_initial_key = Event()

                def observe(_pad, info):
                    frame = info.get_buffer()
                    if frame is not None and not frame.has_flags(gst.BufferFlags.DELTA_UNIT):
                        got_initial_key.set()
                    return gst.PadProbeReturn.OK

                capture.encoder_pad.add_probe(gst.PadProbeType.BUFFER, observe)
                try:
                    self.assertNotEqual(pipeline.set_state(gst.State.PLAYING), gst.StateChangeReturn.FAILURE)
                    self.assertTrue(got_initial_key.wait(5), 'The encoder never emitted its initial keyframe')
                    self.assertTrue(capture.request_keyframe())
                    message = pipeline.get_bus().timed_pop_filtered(8 * gst.SECOND,
                                                                   gst.MessageType.EOS | gst.MessageType.ERROR)
                    self.assertIsNotNone(message, 'The synthetic input did not finish')
                    self.assertEqual(message.type, gst.MessageType.EOS)
                    stats = capture.stats()
                    self.assertGreater(stats['encodedFrames'], 90)
                    self.assertEqual(stats['encoderKeyEvents'], 1)
                    self.assertEqual(stats['keyframes'], 2)
                finally:
                    capture.stop()
                    pipeline.set_state(gst.State.NULL)


@unittest.skipUnless(os.name == 'nt', 'Direct3D11 needs Windows')
class SecureDesktopHandoffTest(unittest.TestCase):
    def test_decodes_a_single_secure_frame_without_running_the_signaling_loop(self):
        self._check_secure_handoff(1920, 1080)

    def test_keeps_2160p_during_secure_capture_handoff(self):
        self._check_secure_handoff(3840, 2160)

    def test_older_service_negotiates_bgra_and_resumes_ordinary_capture(self):
        self._check_secure_handoff(1920, 1080, legacy=True)

    def test_dynamic_secure_nv12_through_nvenc_and_rtp(self):
        self._check_secure_handoff(1920, 1080, dynamic=True)

    def _check_secure_handoff(self, width, height, legacy=False, dynamic=False):
        try:
            from gstreamer_libs import setup_python_environment
        except ImportError:
            self.skipTest('Run with the packaged GStreamer Python runtime')
        setup_python_environment()
        import gi
        gi.require_version('Gst', '1.0')
        from gi.repository import Gst
        Gst.init(None)

        factories = ('d3d11testsrc', 'h265parse', 'rtph265pay', 'rtph265depay', 'avdec_h265')
        if not all(Gst.ElementFactory.find(name) for name in factories) or 'h265' not in gpu_video.probe(Gst):
            self.skipTest('The Direct3D11 H.265 NVENC and RTP test requirements are unavailable')

        ordinary_seen, secure_seen, ordinary_resumed, resume = (Event() for _ in range(4))
        secure_sizes = set()
        secure_samples = []
        ordinary_source = Gst.ElementFactory.make('d3d11testsrc')
        ordinary_source.set_property('is-live', True)
        Gst.util_set_object_arg(ordinary_source, 'pattern', 'black')
        pipeline = Gst.Pipeline.new()
        capture = gpu_video._build(Gst, pipeline, ordinary_source, 'h265', width, height, 60, 2_500_000,
                                   None, secure_capture={'pipe': 'test pipe', 'token': 'test token'})
        capture.enable_idle_skip(shared_audio=False)
        shared_reader = capture._secure_bridge['texture_reader'] is not None

        def element(name):
            item = Gst.ElementFactory.make(name)
            pipeline.add(item)
            return item

        payloader = element('rtph265pay')
        payloader.set_property('config-interval', -1)
        Gst.util_set_object_arg(payloader, 'aggregate-mode', 'zero-latency')
        output = element('capsfilter')
        output.set_property('caps', Gst.Caps.from_string('video/x-raw,format=RGB'))
        sink = element('appsink')
        sink.set_property('async', False)
        sink.set_property('sync', False)
        sink.set_property('emit-signals', True)
        elements = (*capture.elements, element('h265parse'), payloader, element('rtph265depay'),
                    element('h265parse'), element('avdec_h265'), element('videoconvert'), output, sink)
        for upstream, downstream in zip(elements, elements[1:]):
            self.assertTrue(upstream.link(downstream))

        def consume_frame(appsink):
            sample = appsink.emit('pull-sample')
            buffer = sample.get_buffer()
            pixel = buffer.extract_dup((height // 2 * width + width // 2) * 3, 3)
            if pixel[1] > 180 and max(pixel[0], pixel[2]) < 50:
                geometry = sample.get_caps().get_structure(0)
                secure_sizes.add((geometry.get_value('width'), geometry.get_value('height')))
                secure_samples.append((monotonic(), bytes(pixel)))
                secure_seen.set()
            elif secure_seen.is_set():
                ordinary_resumed.set()
            else:
                ordinary_seen.set()
            return Gst.FlowReturn.OK

        class SecurePipe:
            def __init__(self, _name):
                self.packets = None

            @staticmethod
            def capture_packets(frame_width, frame_height, nv12):
                def packet(kind, width, height, data):
                    return (gpu_video._SECURE_HEADER.pack(gpu_video._SECURE_MAGIC, kind, width, height, 0, len(data)), data)

                yield from packet(1, 0, 0, b'\x00Default')
                if ordinary_seen.wait(5):
                    yield from packet(1, 0, 0, b'\x01Winlogon')
                    if nv12:
                        stride = (frame_width + 3) & ~3
                        metadata = gpu_video._SECURE_FRAME_INFO.pack(8000)
                        chroma = bytes((41, 26)) * (stride * frame_height // 4)
                        pictures = [bytes((luma,)) * stride * frame_height + chroma for luma in (158, 172)]
                        header = gpu_video._SECURE_HEADER.pack(gpu_video._SECURE_MAGIC, 3, frame_width,
                                                               frame_height, 0, len(metadata) + len(pictures[0]))
                        start = monotonic()
                        for index in range(120 if dynamic else 1):
                            sleep(max(0, start + index / 60 - monotonic()))
                            yield header
                            yield metadata
                            yield pictures[index % 2]
                    else:
                        yield from packet(2, frame_width, frame_height, bytes((0, 255, 0, 255)) * frame_width * frame_height)
                    resume.wait(5)
                    yield from packet(1, 0, 0, b'\x00Default')

            def read_exact(self, _size):
                return next(self.packets, None)

            def write_all(self, request):
                configuration = json.loads(request)
                mode = configuration['mode']
                capture_profile.append((mode, configuration['width'], configuration['height'], configuration['fps']))
                # The synthetic service has CPU frames only. Reject a shared
                # texture probe the same way an older installed service does.
                self.packets = (iter(()) if mode == 'secure_dxgi' or (legacy and mode == 'secure_nv12') else
                                self.capture_packets(configuration['width'], configuration['height'], mode == 'secure_nv12'))

            def close(self):
                pass

        sink.connect('new-sample', consume_frame)
        capture_profile = []
        with patch.object(gpu_video, '_WinPipeClient', SecurePipe):
            reader = Thread(target=capture._run_secure_reader, daemon=True)
            try:
                self.assertNotEqual(pipeline.set_state(Gst.State.PLAYING), Gst.StateChangeReturn.FAILURE)
                reader.start()
                # Let the confirmed Default state start the ordinary source.
                # Subsequent handoffs have to work with this loop idle.
                context = capture.glib.MainContext.default()
                deadline = monotonic() + 5
                while not ordinary_seen.is_set() and monotonic() < deadline:
                    if not context.iteration(False):
                        ordinary_seen.wait(.01)
                self.assertTrue(ordinary_seen.is_set(), 'The ordinary desktop frame never decoded')
                self.assertTrue(secure_seen.wait(5), 'The only secure desktop frame was lost')
                self.assertEqual(secure_sizes, {(width, height)})
                self.assertEqual(capture_profile, ([('secure_dxgi', 1920, 1080, 60)] if shared_reader else []) +
                                 [('secure_nv12', 1920, 1080, 60)] +
                                 ([('secure_bgra', 1356, 762, 60)] if legacy else []))
                secure_stats = capture.stats()
                self.assertEqual(secure_stats['lastKeyEventOutputPtsNs'], secure_stats['lastKeyEventRequestedPtsNs'])
                if dynamic:
                    deadline = monotonic() + 4
                    while len(secure_samples) < 120 and monotonic() < deadline:
                        sleep(.01)
                    changes = sum(left[1] != right[1] for left, right in zip(secure_samples, secure_samples[1:]))
                    self.assertGreaterEqual(changes, 100)
                    fps = (len(secure_samples) - 1) / (secure_samples[-1][0] - secure_samples[0][0])
                    print(f'Synthetic secure NV12/NVENC/RTP at {width}x{height}: '
                          f'{len(secure_samples)}/120 decoded, {changes} changes, {fps:.2f} fps')
                    self.assertGreaterEqual(fps, 50)
                resume.set()
                self.assertTrue(ordinary_resumed.wait(5), 'The ordinary desktop did not resume')
            finally:
                resume.set()
                if reader.ident is not None:
                    reader.join(timeout=6)
                capture.stop()
                pipeline.set_state(Gst.State.NULL)


if __name__ == '__main__':
    unittest.main()

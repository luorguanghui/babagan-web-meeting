import importlib.util
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


module_path = Path(__file__).with_name('gpu_video.py')
spec = importlib.util.spec_from_file_location('gpu_video', module_path)
gpu_video = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu_video)


class GpuVideoSettingsTest(unittest.TestCase):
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


class GpuVideoDesktopTest(unittest.TestCase):
    def test_unavailable_desktop_drops_capture_and_same_pipeline_resumes(self):
        sender = gpu_video.GpuVideo.__new__(gpu_video.GpuVideo)
        sender.gst = SimpleNamespace(PadProbeReturn=SimpleNamespace(DROP='drop', OK='ok'),
                                     EventType=SimpleNamespace(SEGMENT='segment'), CLOCK_TIME_NONE=-1)
        sender.verify_dxgi = True
        sender._failed = False
        sender._luid = 42
        sender._lock = threading.Lock()
        sender._stats = {'capturedFrames': 0, 'convertedFrames': 0}
        sender._capture = {}
        sender.source = SimpleNamespace(get_property=lambda _: SimpleNamespace(value_nick='dxgi'))
        sender.device = SimpleNamespace(get_property=lambda _: sender._luid)
        sender.d3d11 = SimpleNamespace(D3D11_MEMORY_NAME='d3d11', is_d3d11_memory=lambda _: True)
        memory = SimpleNamespace(allocator=SimpleNamespace(device=sender.device))
        buffer = SimpleNamespace(n_memory=lambda: 1, peek_memory=lambda _: memory, pts=-1)
        info = SimpleNamespace(get_buffer=lambda: buffer)
        pad = SimpleNamespace(get_sticky_event=lambda *_: None)
        with patch.object(gpu_video, '_ordinary_desktop_available', side_effect=[False, True], create=True) as probe:
            self.assertEqual(sender._raw_frame(pad, info, 'capture'), 'drop')
            self.assertEqual(sender._stats['capturedFrames'], 0)
            self.assertEqual(sender._raw_frame(pad, info, 'convert'), 'ok')
            self.assertEqual(sender._raw_frame(pad, info, 'capture'), 'ok')
            self.assertEqual(sender._stats['capturedFrames'], 1)
            self.assertEqual(probe.call_count, 2)

    def test_only_confirmed_default_desktop_is_available(self):
        for handle, read_ok, name, expected in [(0, False, '', False), (1, False, '', False),
                                                 (1, True, 'Winlogon', False), (1, True, 'Default', True)]:
            with self.subTest(handle=handle, read_ok=read_ok, name=name):
                open_desktop = Mock(return_value=handle)
                close_desktop = Mock()

                def read_name(_desktop, _attribute, buffer, _size, _needed):
                    buffer.value = name
                    return read_ok

                with patch.object(gpu_video, '_input_desktop_functions',
                                  return_value=(open_desktop, read_name, close_desktop), create=True):
                    self.assertEqual(gpu_video._ordinary_desktop_available(), expected)
                open_desktop.assert_called_once_with(0, False, 1)
                if handle:
                    close_desktop.assert_called_once_with(handle)
                else:
                    close_desktop.assert_not_called()


if __name__ == '__main__':
    unittest.main()

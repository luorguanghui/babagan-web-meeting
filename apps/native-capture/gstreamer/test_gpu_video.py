import importlib.util
from pathlib import Path
import unittest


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


if __name__ == '__main__':
    unittest.main()

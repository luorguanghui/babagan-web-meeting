import ctypes
from ctypes import wintypes as w
import os
import unittest

from cursor_bitmap import CursorBitmap


@unittest.skipUnless(os.name == 'nt', 'Requires Win32 cursor handles')
class CursorBitmapTest(unittest.TestCase):
    def test_transparent_black_white_and_inverting_native_cursors(self):
        user = ctypes.WinDLL('user32.dll', winmode=0x800)
        create = user.CreateCursor
        create.argtypes = (w.HINSTANCE, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                           ctypes.c_void_p, ctypes.c_void_p)
        create.restype = w.HANDLE
        user.DestroyCursor.argtypes = (w.HANDLE,)
        probe = CursorBitmap(user)
        for name, and_byte, xor_byte, visible in [('transparent', 255, 0, False), ('black', 0, 0, True),
                                                  ('white', 0, 255, True), ('invert', 255, 255, True)]:
            with self.subTest(name=name):
                cursor = create(None, 0, 0, 32, 32, bytes([and_byte]) * 128, bytes([xor_byte]) * 128)
                self.assertTrue(cursor)
                try:
                    self.assertIs(probe.visible(cursor), visible)
                finally:
                    user.DestroyCursor(cursor)

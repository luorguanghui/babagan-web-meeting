"""Read a Windows cursor's visual coverage without touching the desktop."""
import ctypes
from ctypes import wintypes as w


class IconInfo(ctypes.Structure):
    _fields_ = [('icon', w.BOOL), ('x', w.DWORD), ('y', w.DWORD), ('mask', w.HBITMAP), ('color', w.HBITMAP)]


class Bitmap(ctypes.Structure):
    _fields_ = [('type', w.LONG), ('width', w.LONG), ('height', w.LONG), ('stride', w.LONG),
                ('planes', w.WORD), ('depth', w.WORD), ('bits', ctypes.c_void_p)]


class DibHeader(ctypes.Structure):
    _fields_ = [('size', w.DWORD), ('width', w.LONG), ('height', w.LONG), ('planes', w.WORD),
                ('depth', w.WORD), ('compression', w.DWORD), ('image_size', w.DWORD),
                ('x_ppm', w.LONG), ('y_ppm', w.LONG), ('colors', w.DWORD), ('used', w.DWORD)]


def _bind(dll, name, result, *arguments):
    function = getattr(dll, name)
    function.argtypes = arguments
    function.restype = result
    return function


class CursorBitmap:
    def __init__(self, user):
        gdi = ctypes.WinDLL('gdi32.dll', winmode=0x800)
        self.info = _bind(user, 'GetIconInfo', w.BOOL, w.HANDLE, ctypes.POINTER(IconInfo))
        self.describe = _bind(gdi, 'GetObjectW', ctypes.c_int, w.HANDLE, ctypes.c_int, ctypes.POINTER(Bitmap))
        self.create_dc = _bind(gdi, 'CreateCompatibleDC', w.HDC, w.HDC)
        self.create_dib = _bind(gdi, 'CreateDIBSection', w.HBITMAP, w.HDC, ctypes.POINTER(DibHeader), w.UINT,
                                ctypes.POINTER(ctypes.c_void_p), w.HANDLE, w.DWORD)
        self.select = _bind(gdi, 'SelectObject', w.HANDLE, w.HDC, w.HANDLE)
        self.draw = _bind(user, 'DrawIconEx', w.BOOL, w.HDC, ctypes.c_int, ctypes.c_int, w.HANDLE,
                          ctypes.c_int, ctypes.c_int, w.UINT, w.HBRUSH, w.UINT)
        self.flush = _bind(gdi, 'GdiFlush', w.BOOL)
        self.delete = _bind(gdi, 'DeleteObject', w.BOOL, w.HANDLE)
        self.delete_dc = _bind(gdi, 'DeleteDC', w.BOOL, w.HDC)

    def visible(self, cursor):
        icon = IconInfo()
        if not self.info(cursor, ctypes.byref(icon)):
            return None
        try:
            bitmap = Bitmap()
            if not self.describe(icon.color or icon.mask, ctypes.sizeof(bitmap), ctypes.byref(bitmap)):
                return None
            # Monochrome cursors stack the AND and XOR masks in a single bitmap.
            width, height = bitmap.width, bitmap.height if icon.color else bitmap.height // 2
        finally:
            for owned in (icon.color, icon.mask):
                if owned:
                    self.delete(owned)
        if not (0 < width <= 1024 and 0 < height <= 1024):
            return None
        header = DibHeader(size=ctypes.sizeof(DibHeader), width=width, height=-height, planes=1, depth=32)
        bits = ctypes.c_void_p()
        dc = self.create_dc(None)
        if not dc:
            return None
        dib = self.create_dib(dc, ctypes.byref(header), 0, ctypes.byref(bits), None, 0)
        previous = self.select(dc, dib) if dib else None
        try:
            if not previous or not bits.value:
                return None
            pixels = (ctypes.c_uint32 * (width * height)).from_address(bits.value)
            # Both backgrounds are necessary for black, white and invert-only cursors.
            for fill in (0, 255):
                ctypes.memset(bits, fill, ctypes.sizeof(pixels))
                if not self.draw(dc, 0, 0, cursor, width, height, 0, None, 3) or not self.flush():
                    return None
                rgb = fill * 0x010101
                if any((pixel & 0xffffff) != rgb for pixel in pixels):
                    return True
            return False
        finally:
            if previous:
                self.select(dc, previous)
            if dib:
                self.delete(dib)
            self.delete_dc(dc)

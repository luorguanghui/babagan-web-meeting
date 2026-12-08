"""A non-activating video HWND on the receiver process's Win32 message thread."""
import ctypes
from ctypes import wintypes
from threading import Event, Thread


CURSORS = {
    'arrow': 32512, 'text': 32513, 'wait': 32514, 'crosshair': 32515, 'hand': 32649,
    'nwse-resize': 32642, 'nesw-resize': 32643, 'ew-resize': 32644, 'ns-resize': 32645,
    'move': 32646, 'not-allowed': 32648, 'progress': 32650,
}
CURSOR_COLOR_KEY = 0x030201


class PaintStruct(ctypes.Structure):
    _fields_ = [('dc', wintypes.HDC), ('erase', wintypes.BOOL), ('rect', wintypes.RECT),
                ('restore', wintypes.BOOL), ('incremental', wintypes.BOOL), ('reserved', wintypes.BYTE * 32)]


class IconInfo(ctypes.Structure):
    _fields_ = [('is_icon', wintypes.BOOL), ('x', wintypes.DWORD), ('y', wintypes.DWORD),
                ('mask', wintypes.HBITMAP), ('color', wintypes.HBITMAP)]


class ReceiverWindow:
    layout_message = 0x8001
    cursor_message = 0x8002

    def __init__(self, parent, layout_failed):
        self.inline_parent = parent
        self.parent = parent
        self.layout_failed = layout_failed
        self.hwnd = None
        self.layout = None
        self.cursor = None
        self.cursor_hwnd = None
        self.cursor_paint = None
        self.cursor_icon = None
        self.cursor_image_key = None
        self.ready = Event()
        self.error = None
        self.thread = Thread(target=self.run, daemon=True)
        self.thread.start()
        if not self.ready.wait(4) or self.error is not None or not self.hwnd:
            raise RuntimeError('Could not create the native video window') from self.error

    def run(self):
        try:
            self.prepare()
            self.ready.set()
            message = wintypes.MSG()
            while self.user.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
                self.user.TranslateMessage(ctypes.byref(message))
                self.user.DispatchMessageW(ctypes.byref(message))
        except (OSError, AttributeError) as error:
            self.error = error
            self.ready.set()

    @staticmethod
    def define(dll, name, result, *arguments):
        function = getattr(dll, name)
        function.restype = result
        function.argtypes = arguments
        return function

    def prepare(self):
        self.user = user = ctypes.WinDLL('user32', use_last_error=True)
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        self.gdi = gdi = ctypes.WinDLL('gdi32', use_last_error=True)
        handle, hwnd, integer, uint, string = wintypes.HANDLE, wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.LPCWSTR
        long_result = ctypes.c_ssize_t
        wndproc_type = ctypes.WINFUNCTYPE(long_result, hwnd, uint, wintypes.WPARAM, wintypes.LPARAM)

        class WindowClass(ctypes.Structure):
            _fields_ = [('style', uint), ('proc', wndproc_type), ('class_extra', integer), ('window_extra', integer),
                        ('instance', handle), ('icon', handle), ('cursor', handle), ('background', handle),
                        ('menu', string), ('name', string)]

        self.wndproc = wndproc_type(self.window_proc)
        self.cursor_proc = wndproc_type(self.paint_cursor_window)
        define = self.define
        dpi_context = define(user, 'GetWindowDpiAwarenessContext', handle, hwnd)(self.parent)
        define(user, 'SetThreadDpiAwarenessContext', handle, handle)(dpi_context)
        define(user, 'PostMessageW', wintypes.BOOL, hwnd, uint, wintypes.WPARAM, wintypes.LPARAM)
        define(user, 'DefWindowProcW', long_result, hwnd, uint, wintypes.WPARAM, wintypes.LPARAM)
        define(user, 'DestroyWindow', wintypes.BOOL, hwnd)
        define(user, 'GetMessageW', integer, ctypes.POINTER(wintypes.MSG), hwnd, uint, uint)
        define(user, 'TranslateMessage', wintypes.BOOL, ctypes.POINTER(wintypes.MSG))
        define(user, 'DispatchMessageW', long_result, ctypes.POINTER(wintypes.MSG))
        define(user, 'SetWindowPos', wintypes.BOOL, hwnd, hwnd, integer, integer, integer, integer, uint)
        define(user, 'SetParent', hwnd, hwnd, hwnd)
        define(user, 'ShowWindow', wintypes.BOOL, hwnd, integer)
        define(user, 'SetWindowRgn', integer, hwnd, handle, wintypes.BOOL)
        define(gdi, 'CreateRectRgn', handle, integer, integer, integer, integer)
        define(gdi, 'CombineRgn', integer, handle, handle, handle, integer)
        define(gdi, 'DeleteObject', wintypes.BOOL, handle)

        self.instance = instance = define(kernel, 'GetModuleHandleW', handle, string)(None)
        name = 'BabaganNativeScreenReceiver'
        window_class = WindowClass(0, self.wndproc, 0, 0, instance, None, None, None, None, name)
        register = define(user, 'RegisterClassW', wintypes.WORD, ctypes.POINTER(WindowClass))
        if not register(ctypes.byref(window_class)):
            raise ctypes.WinError(ctypes.get_last_error())
        self.create = define(user, 'CreateWindowExW', hwnd, wintypes.DWORD, string, string, wintypes.DWORD,
                             integer, integer, integer, integer, hwnd, handle, handle, ctypes.c_void_p)
        # This is a child of the WebView host, above its Chromium children.
        # Layering lets pointer input pass to those children.
        self.hwnd = self.create(0x00080020, name, 'Babagan Screen', 0x44000000, 0, 0, 16, 16,
                                self.parent, None, instance, None)
        if not self.hwnd or not define(user, 'SetLayeredWindowAttributes', wintypes.BOOL, hwnd,
                                      wintypes.DWORD, wintypes.BYTE, wintypes.DWORD)(self.hwnd, 0, 255, 2):
            error = ctypes.WinError(ctypes.get_last_error())
            if self.hwnd:
                user.DestroyWindow(self.hwnd)
                self.hwnd = None
            raise error
        self.cursor_class = 'BabaganNativeRemoteCursor'
        cursor_class = WindowClass(0, self.cursor_proc, 0, 0, instance, None, None, None, None, self.cursor_class)
        self.cursor_available = bool(register(ctypes.byref(cursor_class)))
        define(gdi, 'CreateSolidBrush', handle, wintypes.DWORD)
        define(user, 'GetDpiForWindow', uint, hwnd)
        define(user, 'GetSystemMetricsForDpi', integer, integer, uint)
        define(user, 'LoadImageW', handle, handle, ctypes.c_void_p, uint, integer, integer, uint)
        define(user, 'GetIconInfo', wintypes.BOOL, handle, ctypes.POINTER(IconInfo))
        define(user, 'InvalidateRect', wintypes.BOOL, hwnd, ctypes.POINTER(wintypes.RECT), wintypes.BOOL)
        define(user, 'BeginPaint', wintypes.HDC, hwnd, ctypes.POINTER(PaintStruct))
        define(user, 'EndPaint', wintypes.BOOL, hwnd, ctypes.POINTER(PaintStruct))
        define(user, 'FillRect', integer, wintypes.HDC, ctypes.POINTER(wintypes.RECT), handle)
        define(user, 'DrawIconEx', wintypes.BOOL, wintypes.HDC, integer, integer, handle,
               integer, integer, uint, handle, uint)

    def update_cursor(self, cursor):
        self.cursor = cursor
        self.user.PostMessageW(self.hwnd, self.cursor_message, 0, 0)

    def update(self, layout):
        self.layout = layout
        if not self.user.PostMessageW(self.hwnd, self.layout_message, 0, 0):
            raise RuntimeError('Could not update the native video window')

    def window_proc(self, hwnd, message, wparam, lparam):
        if message == 0x0002:  # WM_DESTROY
            if self.cursor_hwnd:
                self.user.DestroyWindow(self.cursor_hwnd)
            if self.cursor_paint:
                self.gdi.DeleteObject(self.cursor_paint)
            self.user.PostQuitMessage(0)
        elif message == 0x0084:  # WM_NCHITTEST
            return -1
        elif message == self.layout_message:
            try:
                self.apply_layout(hwnd)
            except OSError:
                self.layout_failed()
            self.apply_cursor()
            return 0
        elif message == self.cursor_message:
            self.apply_cursor()
            return 0
        return self.user.DefWindowProcW(hwnd, message, wparam, lparam)

    def apply_layout(self, hwnd):
        layout = self.layout
        if layout is None:
            self.user.ShowWindow(hwnd, 0)
            return
        parent = int(layout.get('parent', self.inline_parent))
        if parent != self.parent:
            if not self.user.SetParent(hwnd, parent):
                raise ctypes.WinError(ctypes.get_last_error())
            self.parent = parent
        x, y, width, height = (layout[key] for key in ('x', 'y', 'width', 'height'))
        self.user.SetWindowPos(hwnd, None, x, y, width, height, 0x0210)

        def region(rect):
            left, top, width, height = (rect[key] for key in ('x', 'y', 'width', 'height'))
            return self.gdi.CreateRectRgn(left, top, left + width, top + height)

        clip = region(layout['clip'])
        for hole in layout['holes']:
            exclusion = region(hole)
            self.gdi.CombineRgn(clip, clip, exclusion, 4)
            self.gdi.DeleteObject(exclusion)
        if not self.user.SetWindowRgn(hwnd, clip, True):
            self.gdi.DeleteObject(clip)
        self.user.ShowWindow(hwnd, 4)

    def paint_cursor_window(self, hwnd, message, wparam, lparam):
        if message == 0x0084:  # WM_NCHITTEST
            return -1
        if message == 0x000F:  # WM_PAINT
            paint = PaintStruct()
            dc = self.user.BeginPaint(hwnd, ctypes.byref(paint))
            if dc:
                self.user.FillRect(dc, ctypes.byref(paint.rect), self.cursor_paint)
                if self.cursor_icon:
                    self.user.DrawIconEx(dc, 0, 0, self.cursor_icon, *self.cursor_size, 0, None, 3)
                self.user.EndPaint(hwnd, ctypes.byref(paint))
            return 0
        return self.user.DefWindowProcW(hwnd, message, wparam, lparam)

    def apply_cursor(self):
        layout, cursor = self.layout, self.cursor
        if not layout or not cursor or self.parent != self.inline_parent:
            if self.cursor_hwnd:
                self.user.ShowWindow(self.cursor_hwnd, 0)
            return
        if not self.cursor_available:
            return
        shape, u, v, width, height = cursor
        w, h = layout['width'], layout['height']
        scale = min(w / width, h / height)
        x = min(w - 1, round((w - width * scale) / 2 + width * scale * u / 65_535))
        y = min(h - 1, round((h - height * scale) / 2 + height * scale * v / 65_535))

        def contains(rect):
            return (rect['x'] <= x < rect['x'] + rect['width'] and rect['y'] <= y < rect['y'] + rect['height'])

        if not contains(layout['clip']) or any(contains(hole) for hole in layout['holes']):
            if self.cursor_hwnd:
                self.user.ShowWindow(self.cursor_hwnd, 0)
            return
        dpi = self.user.GetDpiForWindow(self.inline_parent) or 96
        if self.cursor_image_key != (shape, dpi):
            self.cursor_size = tuple(self.user.GetSystemMetricsForDpi(index, dpi) for index in (13, 14))
            icon = self.user.LoadImageW(None, CURSORS[shape], 2, *self.cursor_size, 0x8000)
            info = IconInfo()
            if not icon or not self.user.GetIconInfo(icon, ctypes.byref(info)):
                return
            for bitmap in (info.mask, info.color):
                if bitmap:
                    self.gdi.DeleteObject(bitmap)
            self.cursor_icon = icon
            self.cursor_hotspot = info.x, info.y
            self.cursor_image_key = (shape, dpi)
            if self.cursor_hwnd:
                self.user.InvalidateRect(self.cursor_hwnd, None, False)
        if not self.cursor_hwnd:
            self.cursor_paint = self.gdi.CreateSolidBrush(CURSOR_COLOR_KEY)
            self.cursor_hwnd = self.create(0x00080020, self.cursor_class, '', 0x44000000, 0, 0,
                                           *self.cursor_size, self.inline_parent, None, self.instance, None)
            if not self.cursor_hwnd or not self.user.SetLayeredWindowAttributes(self.cursor_hwnd, CURSOR_COLOR_KEY, 255, 1):
                if self.cursor_hwnd:
                    self.user.DestroyWindow(self.cursor_hwnd)
                    self.cursor_hwnd = None
                self.cursor_available = False
                return
        left, top = self.cursor_hotspot
        self.user.SetWindowPos(self.cursor_hwnd, None, layout['x'] + x - left, layout['y'] + y - top,
                               *self.cursor_size, 0x0210)
        self.user.ShowWindow(self.cursor_hwnd, 4)

    def close(self):
        self.user.PostMessageW(self.hwnd, 0x0010, 0, 0)  # WM_CLOSE
        self.thread.join(1)

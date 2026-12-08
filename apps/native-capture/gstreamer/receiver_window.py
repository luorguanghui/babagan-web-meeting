"""A non-activating video HWND on the receiver process's Win32 message thread."""
import ctypes
from ctypes import wintypes
from threading import Event, Thread


class ReceiverWindow:
    layout_message = 0x8001

    def __init__(self, parent, layout_failed):
        self.inline_parent = parent
        self.parent = parent
        self.layout_failed = layout_failed
        self.hwnd = None
        self.layout = None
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

        instance = define(kernel, 'GetModuleHandleW', handle, string)(None)
        name = 'BabaganNativeScreenReceiver'
        window_class = WindowClass(0, self.wndproc, 0, 0, instance, None, None, None, None, name)
        if not define(user, 'RegisterClassW', wintypes.WORD, ctypes.POINTER(WindowClass))(ctypes.byref(window_class)):
            raise ctypes.WinError(ctypes.get_last_error())
        create = define(user, 'CreateWindowExW', hwnd, wintypes.DWORD, string, string, wintypes.DWORD,
                        integer, integer, integer, integer, hwnd, handle, handle, ctypes.c_void_p)
        # This is a child of the WebView host, above its Chromium children.
        # Layering lets pointer input pass to those children.
        self.hwnd = create(0x00080020, name, 'Babagan Screen', 0x44000000, 0, 0, 16, 16,
                           self.parent, None, instance, None)
        if not self.hwnd or not define(user, 'SetLayeredWindowAttributes', wintypes.BOOL, hwnd,
                                      wintypes.DWORD, wintypes.BYTE, wintypes.DWORD)(self.hwnd, 0, 255, 2):
            error = ctypes.WinError(ctypes.get_last_error())
            if self.hwnd:
                user.DestroyWindow(self.hwnd)
                self.hwnd = None
            raise error

    def update(self, layout):
        self.layout = layout
        if not self.user.PostMessageW(self.hwnd, self.layout_message, 0, 0):
            raise RuntimeError('Could not update the native video window')

    def window_proc(self, hwnd, message, wparam, lparam):
        if message == 0x0002:  # WM_DESTROY
            self.user.PostQuitMessage(0)
        elif message == 0x0084:  # WM_NCHITTEST
            return -1
        elif message == self.layout_message:
            try:
                self.apply_layout(hwnd)
            except OSError:
                self.layout_failed()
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

    def close(self):
        self.user.PostMessageW(self.hwnd, 0x0010, 0, 0)  # WM_CLOSE
        self.thread.join(1)

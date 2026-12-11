using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Babagan {
  internal sealed class RemoteInput {
    internal const int IdcArrow = 32512;
    internal const int IdcIBeam = 32513;
    internal const int IdcWait = 32514;
    internal const int IdcCross = 32515;
    internal const int IdcUpArrow = 32516;
    internal const int IdcSizeNwse = 32642;
    internal const int IdcSizeNesw = 32643;
    internal const int IdcSizeWe = 32644;
    internal const int IdcSizeNs = 32645;
    internal const int IdcSizeAll = 32646;
    internal const int IdcNo = 32648;
    internal const int IdcHand = 32649;
    internal const int IdcAppStarting = 32650;
    internal const int IdcHelp = 32651;
    internal const int IdcPin = 32671;
    internal const int IdcPerson = 32672;

    internal struct MonitorLayout {
      internal int ScreenId;
      internal int Left;
      internal int Top;
      internal int Width;
      internal int Height;
    }

    internal struct CursorSemanticSnapshot {
      internal int CursorType; // -1=hidden, 0=custom, 32512..32672=standard Win32 IDC_*
      internal string Shape;
      internal int ScreenId;
      internal double ScaleX;
      internal double ScaleY;
      internal int NormX;
      internal int NormY;
      internal bool Locked;
    }

    static readonly int[] StandardCursorIds = {
      IdcArrow, IdcIBeam, IdcWait, IdcCross, IdcUpArrow,
      IdcSizeNwse, IdcSizeNesw, IdcSizeWe, IdcSizeNs, IdcSizeAll,
      IdcNo, IdcHand, IdcAppStarting, IdcHelp, IdcPin, IdcPerson
    };
    static readonly object StandardCursorMapLock = new object();
    static Dictionary<IntPtr, int> standardCursorMap;

    const uint KeyUp = 2, Unicode = 4, Extended = 1, ScanCode = 8;
    const uint MoveAbsolute = 0x8001, MoveVirtualDeskAbsolute = 0xC001, VerticalWheel = 0x0800, HorizontalWheel = 0x1000;
    const int EsPassword = 0x0020;
    const uint WmImeControl = 0x0283;
    const int ImcGetOpenStatus = 0x0005;
    const ushort VkShift = 0x10, VkCapital = 0x14;
    static readonly uint[] ButtonFlags = { 0x0002, 0x0020, 0x0008 };
    // KeyboardEvent.code names physical positions. Windows translates the
    // matching set-1 scan code through the layout of the remote application.
    // The 0x100 bit marks the E0 prefix.
    static readonly ushort[] Letters = { 0x1E, 0x30, 0x2E, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32,
      0x31, 0x18, 0x19, 0x10, 0x13, 0x1F, 0x14, 0x16, 0x2F, 0x11, 0x2D, 0x15, 0x2C };
    static readonly ushort[] NumberPad = { 0x52, 0x4F, 0x50, 0x51, 0x4B, 0x4C, 0x4D, 0x47, 0x48, 0x49 };
    static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort>(StringComparer.Ordinal) {
      { "Backspace", 0x0E }, { "Tab", 0x0F }, { "Enter", 0x1C }, { "NumpadEnter", 0x11C },
      { "Escape", 0x01 }, { "Space", 0x39 }, { "PageUp", 0x149 }, { "PageDown", 0x151 },
      { "End", 0x14F }, { "Home", 0x147 }, { "ArrowLeft", 0x14B }, { "ArrowUp", 0x148 },
      { "ArrowRight", 0x14D }, { "ArrowDown", 0x150 }, { "PrintScreen", 0x137 }, { "Insert", 0x152 }, { "Delete", 0x153 },
      { "ShiftLeft", 0x2A }, { "ShiftRight", 0x36 }, { "ControlLeft", 0x1D }, { "ControlRight", 0x11D },
      { "AltLeft", 0x38 }, { "AltRight", 0x138 }, { "MetaLeft", 0x15B }, { "MetaRight", 0x15C }, { "ContextMenu", 0x15D },
      { "CapsLock", 0x3A }, { "NumLock", 0x45 }, { "ScrollLock", 0x46 },
      { "NumpadMultiply", 0x37 }, { "NumpadAdd", 0x4E }, { "NumpadSubtract", 0x4A }, { "NumpadDecimal", 0x53 }, { "NumpadDivide", 0x135 },
      { "Semicolon", 0x27 }, { "Equal", 0x0D }, { "Comma", 0x33 }, { "Minus", 0x0C }, { "Period", 0x34 },
      { "Slash", 0x35 }, { "Backquote", 0x29 }, { "BracketLeft", 0x1A }, { "Backslash", 0x2B },
      { "BracketRight", 0x1B }, { "Quote", 0x28 }, { "IntlBackslash", 0x56 }
    };
    readonly Func<NativeInput[], uint> inject;
    readonly Func<int, bool> modifierDown;
    readonly Action<int> sleep;
    readonly bool liveInjector;
    readonly HashSet<ushort> heldKeys = new HashSet<ushort>();
    readonly HashSet<int> heldButtons = new HashSet<int>();
    NativeInput? pendingTextRelease;

    internal RemoteInput(Func<NativeInput[], uint> send = null, Func<int, bool> modifierDown = null, Action<int> sleep = null) {
      liveInjector = send == null;
      inject = send ?? (events => SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(NativeInput))));
      this.modifierDown = modifierDown ?? (key => GetAsyncKeyState(key) < 0);
      this.sleep = sleep ?? Thread.Sleep;
    }
    internal bool HasHeldInput { get { return pendingTextRelease.HasValue || heldKeys.Count != 0 || heldButtons.Count != 0; } }

    internal static bool IsAbsoluteMove(Dictionary<string, object> input) {
      string kind;
      int x, y;
      return input != null && input.Count == 3 && StringValue(input, "kind", out kind) && kind == "move"
        && IntegerValue(input, "x", 0, 65535, out x) && IntegerValue(input, "y", 0, 65535, out y);
    }

    internal bool Apply(Dictionary<string, object> input, bool protectStopHotkey = false) {
      string kind;
      if (input == null || !StringValue(input, "kind", out kind)) return false;
      switch (kind) {
        case "release": return input.Count == 1 && Release();
        case "key":
          string code; bool keyDown; ushort key;
          if (input.Count != 3 || !StringValue(input, "code", out code) || !TryKey(code, out key) || !BooleanValue(input, "down", out keyDown)) return false;
          // Reserve the local stop chord, including mixed local and remote modifiers.
          if (protectStopHotkey && keyDown && code == "F11"
              && (heldKeys.Contains(Keys["ControlLeft"]) || heldKeys.Contains(Keys["ControlRight"]) || modifierDown(0x11))
              && (heldKeys.Contains(Keys["AltLeft"]) || heldKeys.Contains(Keys["AltRight"]) || modifierDown(0x12))) return true;
          if (!keyDown && !heldKeys.Contains(key)) return true;
          if (!Send(Key(key, keyDown))) return false;
          if (keyDown) heldKeys.Add(key); else heldKeys.Remove(key);
          return true;
        case "text":
          string text;
          return input.Count == 2 && StringValue(input, "text", out text) && text.Length > 0 && text.Length <= 256 && text.IndexOf('\0') < 0 && SendText(text);
      }
      int x, y;
      if (!IntegerValue(input, "x", 0, 65535, out x) || !IntegerValue(input, "y", 0, 65535, out y)) return false;
      var move = Mouse(MoveAbsolute, x, y);
      switch (kind) {
        case "move": return input.Count == 3 && Send(move);
        case "drag-drop-paste": return input.Count == 3 && ExecDragDropPaste(x, y);
        case "button":
          int button; bool buttonDown;
          if (input.Count != 5 || !IntegerValue(input, "button", 0, 2, out button) || !BooleanValue(input, "down", out buttonDown)) return false;
          if (!buttonDown && !heldButtons.Contains(button)) return true;
          if (!Send(move, Mouse(buttonDown ? ButtonFlags[button] : ButtonFlags[button] << 1))) return false;
          if (buttonDown) heldButtons.Add(button); else heldButtons.Remove(button);
          return true;
        case "wheel":
          int dx, dy;
          if (input.Count != 5 || !IntegerValue(input, "dx", -1200, 1200, out dx) || !IntegerValue(input, "dy", -1200, 1200, out dy) || dx == 0 && dy == 0) return false;
          if (dy == 0) return Send(move, Mouse(HorizontalWheel, data: dx));
          if (dx == 0) return Send(move, Mouse(VerticalWheel, data: -dy));
          return Send(move, Mouse(VerticalWheel, data: -dy), Mouse(HorizontalWheel, data: dx));
        default: return false;
      }
    }

    internal bool Release() {
      if (!HasHeldInput) return true;
      var keys = new List<ushort>(heldKeys);
      var buttons = new List<int>(heldButtons);
      var events = new List<NativeInput>(1 + keys.Count + buttons.Count);
      if (pendingTextRelease.HasValue) events.Add(pendingTextRelease.Value);
      var keyStart = events.Count;
      foreach (var key in keys) events.Add(Key(key, false));
      foreach (var button in buttons) events.Add(Mouse(ButtonFlags[button] << 1));
      uint sent = inject(events.ToArray());
      if (keyStart != 0 && sent != 0) pendingTextRelease = null;
      for (var i = 0; i < keys.Count && i + keyStart < sent; i++) heldKeys.Remove(keys[i]);
      for (var i = 0; i < buttons.Count && i + keyStart + keys.Count < sent; i++) heldButtons.Remove(buttons[i]);
      return !HasHeldInput;
    }

    bool SendText(string text) {
      var normalized = text.Replace("\r\n", "\n").Replace('\r', '\n');
      // 3-level text injection compatibility (16 §1.4 & 02 §5.3):
      // Level 1: Winlogon / secure desktop -> direct KEYEVENTF_UNICODE.
      // Level 2: Protected password edit controls -> VkKeyScanExW physical scan codes with throttling.
      // Level 3: Third-party Chinese IME conflict -> CapsLock sandwich bypass when IME is open.
      if (liveInjector && IsOrdinaryDesktop()) {
        if (IsProtectedPasswordFocus() && IsPureAsciiPrintable(normalized)) {
          return SendProtectedPasswordText(normalized);
        }
        bool toggleCaps = ShouldUseCapsLockSandwich(normalized);
        if (toggleCaps) {
          return SendTextWithCapsLockSandwich(normalized);
        }
      }
      return SendUnicodeBatch(normalized);
    }

    internal bool ExecDragDropPaste(int normX, int normY) {
      if (normX < 0 || normX > 65535 || normY < 0 || normY > 65535) return false;
      var click = new[] {
        Mouse(MoveAbsolute, normX, normY),
        Mouse(ButtonFlags[0]),
        Mouse(ButtonFlags[0] << 1)
      };
      if (!Send(click)) return false;
      sleep(100);
      var pasteDown = new[] {
        Key(Keys["ControlLeft"], true),
        Key(Letters['V' - 'A'], true)
      };
      if (!Send(pasteDown)) return false;
      sleep(50);
      var pasteUp = new[] {
        Key(Letters['V' - 'A'], false),
        Key(Keys["ControlLeft"], false)
      };
      return Send(pasteUp);
    }

    internal static NativeInput[] BuildUnicodeTextInputs(string normalized) {
      var events = new List<NativeInput>(normalized.Length * 2);
      for (int i = 0; i < normalized.Length; i++) {
        char character = normalized[i];
        if (character == '\n' || character == '\t') {
          ushort key = Keys[character == '\n' ? "Enter" : "Tab"];
          events.Add(Key(key, true));
          events.Add(Key(key, false));
        } else if (Char.IsHighSurrogate(character) && i + 1 < normalized.Length && Char.IsLowSurrogate(normalized[i + 1])) {
          // Pair surrogate keydowns before keyups so emoji/CJK Ext-B stay intact (02 §5.3).
          char high = character;
          char low = normalized[++i];
          events.Add(Keyboard(0, high, Unicode));
          events.Add(Keyboard(0, low, Unicode));
          events.Add(Keyboard(0, high, Unicode | KeyUp));
          events.Add(Keyboard(0, low, Unicode | KeyUp));
        } else {
          events.Add(Keyboard(0, character, Unicode));
          events.Add(Keyboard(0, character, Unicode | KeyUp));
        }
      }
      return events.ToArray();
    }

    bool SendUnicodeBatch(string normalized) {
      var batch = BuildUnicodeTextInputs(normalized);
      uint sent = inject(batch);
      // SendInput can insert only part of a sequence. Release the final down if its up was dropped.
      if (sent < batch.Length && (sent & 1) != 0 && !Send(batch[sent])) pendingTextRelease = batch[sent];
      return sent == batch.Length;
    }

    internal static bool IsProtectedPasswordWindowClass(string className, int style) {
      if (String.IsNullOrEmpty(className)) return false;
      if ((style & EsPassword) != 0) return true;
      string upper = className.ToUpperInvariant();
      return upper == "QQEDIT" || upper == "ATL:EDIT" || upper.Contains("PASSWORD");
    }

    static bool IsProtectedPasswordFocus() {
      var gui = new GuiThreadInfo { Size = Marshal.SizeOf(typeof(GuiThreadInfo)) };
      IntPtr target = GetGUIThreadInfo(0, ref gui) && gui.Focus != IntPtr.Zero ? gui.Focus : GetForegroundWindow();
      if (target == IntPtr.Zero) return false;
      var className = new StringBuilder(64);
      if (RealGetWindowClass(target, className, (uint)className.Capacity) == 0) return false;
      return IsProtectedPasswordWindowClass(className.ToString(), GetWindowLong(target, -16));
    }

    static bool IsPureAsciiPrintable(string text) {
      for (int i = 0; i < text.Length; i++) {
        char c = text[i];
        if (c == '\n' || c == '\t') continue;
        if (c < 0x20 || c > 0x7E) return false;
      }
      return true;
    }

    internal static bool TryBuildProtectedPasswordCharInputs(char character, IntPtr layout, out NativeInput[] inputs) {
      inputs = null;
      if (character == '\n' || character == '\t') {
        ushort special = Keys[character == '\n' ? "Enter" : "Tab"];
        inputs = new[] { Key(special, true), Key(special, false) };
        return true;
      }
      short packed = VkKeyScanEx(character, layout);
      if (packed == -1) return false;
      byte vk = (byte)(packed & 0xFF);
      byte shiftState = (byte)((packed >> 8) & 0xFF);
      // Skip Alt/Ctrl combinations to avoid invoking unintended shortcuts in password controls.
      if ((shiftState & 0x06) != 0) return false;
      uint scan = MapVirtualKeyEx(vk, 0, layout);
      if (scan == 0) return false;
      bool needShift = (shiftState & 0x01) != 0;
      var seq = new List<NativeInput>(needShift ? 4 : 2);
      if (needShift) seq.Add(Key(Keys["ShiftLeft"], true));
      seq.Add(Key((ushort)scan, true));
      seq.Add(Key((ushort)scan, false));
      if (needShift) seq.Add(Key(Keys["ShiftLeft"], false));
      inputs = seq.ToArray();
      return true;
    }

    bool SendProtectedPasswordText(string normalized) {
      IntPtr fg = GetForegroundWindow();
      uint unusedPid;
      uint tid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out unusedPid) : 0;
      IntPtr layout = GetKeyboardLayout(tid);
      for (int i = 0; i < normalized.Length; i++) {
        NativeInput[] charInputs;
        if (TryBuildProtectedPasswordCharInputs(normalized[i], layout, out charInputs)) {
          if (!Send(charInputs)) return false;
        } else {
          if (!Send(Keyboard(0, normalized[i], Unicode), Keyboard(0, normalized[i], Unicode | KeyUp))) return false;
        }
        if (i + 1 < normalized.Length) sleep(20);
      }
      return true;
    }

    static bool ShouldUseCapsLockSandwich(string normalized) {
      bool hasAsciiLetter = false;
      for (int i = 0; i < normalized.Length; i++) {
        char c = normalized[i];
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) { hasAsciiLetter = true; break; }
      }
      if (!hasAsciiLetter) return false;
      // Only toggle CapsLock if CapsLock is currently OFF and a CJK IME is actively open.
      if ((GetKeyState(VkCapital) & 1) != 0) return false;
      IntPtr fg = GetForegroundWindow();
      if (fg == IntPtr.Zero) return false;
      uint unusedPid;
      uint tid = GetWindowThreadProcessId(fg, out unusedPid);
      int langId = (int)(GetKeyboardLayout(tid).ToInt64() & 0xFFFF);
      int primaryLang = langId & 0x3FF;
      // Primary language 0x04 = Chinese, 0x11 = Japanese, 0x12 = Korean.
      if (primaryLang != 0x04 && primaryLang != 0x11 && primaryLang != 0x12) return false;
      IntPtr imeWnd = ImmGetDefaultIMEWnd(fg);
      if (imeWnd == IntPtr.Zero) return false;
      IntPtr openStatus;
      return SendMessageTimeout(imeWnd, WmImeControl, new IntPtr(ImcGetOpenStatus), IntPtr.Zero, 0x0002 /* SMTO_ABORTIFHUNG */, 40, out openStatus) != IntPtr.Zero
        && openStatus != IntPtr.Zero;
    }

    bool SendTextWithCapsLockSandwich(string normalized) {
      ushort caps = Keys["CapsLock"];
      if (!Send(Key(caps, true), Key(caps, false))) return SendUnicodeBatch(normalized);
      try {
        sleep(5);
        return SendUnicodeBatch(normalized);
      } finally {
        Send(Key(caps, true), Key(caps, false));
      }
    }

    bool Send(params NativeInput[] events) { return inject(events) == events.Length; }
    static bool TryKey(string code, out ushort scan) {
      if (Keys.TryGetValue(code, out scan)) return true;
      if (code.Length == 4 && code.StartsWith("Key", StringComparison.Ordinal) && code[3] >= 'A' && code[3] <= 'Z') { scan = Letters[code[3] - 'A']; return true; }
      if (code.Length == 6 && code.StartsWith("Digit", StringComparison.Ordinal) && code[5] >= '0' && code[5] <= '9') { scan = code[5] == '0' ? (ushort)0x0B : (ushort)(1 + code[5] - '0'); return true; }
      if (code.Length == 7 && code.StartsWith("Numpad", StringComparison.Ordinal) && code[6] >= '0' && code[6] <= '9') { scan = NumberPad[code[6] - '0']; return true; }
      int number;
      if (code.Length >= 2 && code.Length <= 3 && code[0] == 'F' && Int32.TryParse(code.Substring(1), NumberStyles.None, CultureInfo.InvariantCulture, out number) && number >= 1 && number <= 12) {
        scan = (ushort)(number <= 10 ? 0x3A + number : 0x57 + number - 11); return true;
      }
      return false;
    }

    static bool StringValue(Dictionary<string, object> fields, string name, out string result) {
      object value; result = fields.TryGetValue(name, out value) ? value as string : null;
      return result != null;
    }
    static bool BooleanValue(Dictionary<string, object> fields, string name, out bool result) {
      object value; result = false;
      if (!fields.TryGetValue(name, out value) || !(value is bool)) return false;
      result = (bool)value; return true;
    }
    static bool IntegerValue(Dictionary<string, object> fields, string name, int min, int max, out int result) {
      object value; result = 0;
      if (!fields.TryGetValue(name, out value) || !(value is int)) return false;
      result = (int)value; return result >= min && result <= max;
    }

    static NativeInput Key(ushort encodedKey, bool down) {
      return Keyboard(0, (ushort)(encodedKey & 0xFF), ScanCode | (down ? 0u : KeyUp) | (encodedKey > 0xFF ? Extended : 0u));
    }
    static NativeInput Keyboard(ushort vk, ushort scan, uint flags) {
      return new NativeInput { Type = 1, Data = new InputData { Keyboard = new KeyboardInput { Vk = vk, Scan = scan, Flags = flags } } };
    }
    static NativeInput Mouse(uint flags, int x = 0, int y = 0, int data = 0) {
      return new NativeInput { Type = 0, Data = new InputData { Mouse = new MouseInput { X = x, Y = y, Flags = flags, Data = data } } };
    }

    internal static bool IsOrdinaryDesktop() {
      var desktop = OpenInputDesktop(0, false, 0x0001);
      if (desktop == IntPtr.Zero) return false;
      try {
        var name = new StringBuilder(128); uint needed;
        return GetUserObjectInformation(desktop, 2, name, 256, out needed) && name.ToString() == "Default";
      } finally { CloseDesktop(desktop); }
    }

    internal static int LookupStandardCursorId(IntPtr handle) {
      if (handle == IntPtr.Zero) return -1;
      var map = GetStandardCursorIdMap();
      int id;
      return map.TryGetValue(handle, out id) ? id : 0;
    }

    static Dictionary<IntPtr, int> GetStandardCursorIdMap() {
      var map = standardCursorMap;
      if (map != null) return map;
      lock (StandardCursorMapLock) {
        if (standardCursorMap != null) return standardCursorMap;
        var built = new Dictionary<IntPtr, int>(StandardCursorIds.Length);
        for (int i = 0; i < StandardCursorIds.Length; i++) {
          int id = StandardCursorIds[i];
          IntPtr h = LoadCursor(IntPtr.Zero, new IntPtr(id));
          if (h != IntPtr.Zero && !built.ContainsKey(h)) built[h] = id;
        }
        standardCursorMap = built;
        return built;
      }
    }

    internal static string CursorShapeFromId(int cursorType) {
      switch (cursorType) {
        case -1: return "hidden";
        case IdcIBeam: return "text";
        case IdcWait: return "wait";
        case IdcCross: return "crosshair";
        case IdcSizeNwse: return "nwse-resize";
        case IdcSizeNesw: return "nesw-resize";
        case IdcSizeWe: return "ew-resize";
        case IdcSizeNs: return "ns-resize";
        case IdcSizeAll: return "move";
        case IdcNo: return "not-allowed";
        case IdcHand: return "hand";
        case IdcAppStarting: return "progress";
        default: return "arrow";
      }
    }

    // Multi-monitor & single-monitor normalized coordinate projection (16 §2.1), supporting negative monitor offsets.
    internal static bool PopulateCursorNormalizedCoords(IList<MonitorLayout> monitors, MonitorLayout activeRect,
        int cursorX, int cursorY, out int screenId, out double scaleX, out double scaleY) {
      screenId = activeRect.ScreenId;
      scaleX = 0.5;
      scaleY = 0.5;
      if (monitors == null || monitors.Count < 2) {
        if (activeRect.Width > 0 && activeRect.Height > 0
            && cursorX >= activeRect.Left && cursorX <= activeRect.Left + activeRect.Width
            && cursorY >= activeRect.Top && cursorY <= activeRect.Top + activeRect.Height) {
          scaleX = Clamp01((double)(cursorX - activeRect.Left) / activeRect.Width);
          scaleY = Clamp01((double)(cursorY - activeRect.Top) / activeRect.Height);
          return true;
        }
        return false;
      }
      for (int i = 0; i < monitors.Count; i++) {
        var mon = monitors[i];
        if (mon.Width > 0 && mon.Height > 0
            && cursorX >= mon.Left && cursorX <= mon.Left + mon.Width
            && cursorY >= mon.Top && cursorY <= mon.Top + mon.Height) {
          screenId = mon.ScreenId;
          scaleX = Clamp01((double)(cursorX - mon.Left) / mon.Width);
          scaleY = Clamp01((double)(cursorY - mon.Top) / mon.Height);
          return true;
        }
      }
      return false;
    }

    static double Clamp01(double value) {
      return value < 0.0 ? 0.0 : value > 1.0 ? 1.0 : value;
    }

    internal static bool TrySampleCursorSemantic(out CursorSemanticSnapshot snapshot) {
      snapshot = new CursorSemanticSnapshot { CursorType = IdcArrow, Shape = "arrow", ScreenId = 0, ScaleX = 0.5, ScaleY = 0.5, NormX = 32768, NormY = 32768 };
      var cursor = new CursorInfo { Size = Marshal.SizeOf(typeof(CursorInfo)) };
      int width = GetSystemMetrics(0), height = GetSystemMetrics(1);
      if (width <= 1 || height <= 1 || !GetCursorInfo(ref cursor)) return false;

      bool showing = (cursor.Flags & 1) != 0;
      bool suppressed = (cursor.Flags & 2) != 0;
      int cursorType;
      if (suppressed && cursor.Handle != IntPtr.Zero) {
        cursorType = LookupStandardCursorId(cursor.Handle);
        if (cursorType == 0) cursorType = IdcArrow;
      } else if (!showing || cursor.Handle == IntPtr.Zero) {
        cursorType = -1;
      } else {
        cursorType = LookupStandardCursorId(cursor.Handle);
      }

      bool locked = false;
      Rect clip;
      if (GetClipCursor(out clip)) {
        int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
        if (vw > 0 && vh > 0 && (clip.Left > vx || clip.Top > vy || (clip.Right - clip.Left) < vw || (clip.Bottom - clip.Top) < vh)) {
          locked = true;
        }
      }

      var primary = new MonitorLayout { ScreenId = 0, Left = 0, Top = 0, Width = width, Height = height };
      int screenId;
      double sx, sy;
      if (!PopulateCursorNormalizedCoords(null, primary, cursor.Position.X, cursor.Position.Y, out screenId, out sx, out sy)) {
        sx = Clamp01((double)cursor.Position.X / (width - 1));
        sy = Clamp01((double)cursor.Position.Y / (height - 1));
      }
      snapshot = new CursorSemanticSnapshot {
        CursorType = cursorType,
        Shape = CursorShapeFromId(cursorType),
        ScreenId = screenId,
        ScaleX = sx,
        ScaleY = sy,
        NormX = (int)Math.Round(sx * 65535.0),
        NormY = (int)Math.Round(sy * 65535.0),
        Locked = locked || cursorType == -1
      };
      return true;
    }

    // Zero-blocking cursor semantic text focus check (16 §1.1-1.3 & §2.1):
    // Uses IDC_IBEAM (32513) + spatial consistency + unlocked cursor gate so modern browsers,
    // Electron apps, WeChat, VS Code, terminals and Win32 edits all trigger mobile IME reliably.
    internal static bool TryGetTextFocus(int x, int y, out int focusX, out int focusY) {
      focusX = focusY = 0;
      CursorSemanticSnapshot snap;
      if (!TrySampleCursorSemantic(out snap) || snap.Locked || snap.CursorType != IdcIBeam) return false;
      double tapU = x / 65535.0, tapV = y / 65535.0;
      double du = snap.ScaleX - tapU, dv = snap.ScaleY - tapV;
      // Spatial consistency guard (epsilon = 0.04 normalized screen distance).
      if (du * du + dv * dv > 0.04 * 0.04) return false;

      // Default anchor is the authoritative normalized cursor position; refine with Win32 caret if available and nearby.
      focusX = snap.NormX;
      focusY = snap.NormY;
      int width = GetSystemMetrics(0), height = GetSystemMetrics(1);
      var gui = new GuiThreadInfo { Size = Marshal.SizeOf(typeof(GuiThreadInfo)) };
      if (width > 1 && height > 1 && GetGUIThreadInfo(0, ref gui) && gui.Focus != IntPtr.Zero && gui.Caret == gui.Focus) {
        var caret = new NativePoint { X = gui.CaretRect.Left, Y = gui.CaretRect.Bottom };
        if (ClientToScreen(gui.Focus, ref caret) && caret.X >= 0 && caret.X < width && caret.Y >= 0 && caret.Y < height) {
          double cu = (double)caret.X / (width - 1), cv = (double)caret.Y / (height - 1);
          double cdu = cu - tapU, cdv = cv - tapV;
          if (cdu * cdu + cdv * cdv <= 0.12 * 0.12) {
            focusX = (int)Math.Round(cu * 65535.0);
            focusY = (int)Math.Round(cv * 65535.0);
          }
        }
      }
      return true;
    }

    [StructLayout(LayoutKind.Sequential)] internal struct NativeInput { internal uint Type; internal InputData Data; }
    [StructLayout(LayoutKind.Explicit)] internal struct InputData {
      [FieldOffset(0)] internal MouseInput Mouse;
      [FieldOffset(0)] internal KeyboardInput Keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct MouseInput {
      internal int X, Y, Data;
      internal uint Flags, Time;
      internal UIntPtr ExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct KeyboardInput {
      internal ushort Vk, Scan;
      internal uint Flags, Time;
      internal UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)] struct NativePoint { internal int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { internal int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct CursorInfo {
      internal int Size;
      internal uint Flags;
      internal IntPtr Handle;
      internal NativePoint Position;
    }
    [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo {
      internal int Size;
      internal uint Flags;
      internal IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
      internal Rect CaretRect;
    }

    [DllImport("user32.dll")] static extern uint SendInput(uint count, NativeInput[] input, int size);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern short GetKeyState(int key);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint threadId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanEx(char ch, IntPtr layout);
    [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint code, uint mapType, IntPtr layout);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("imm32.dll")] static extern IntPtr ImmGetDefaultIMEWnd(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int length, out uint requiredLength);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo cursor);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr LoadCursor(IntPtr instance, IntPtr resource);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool GetClipCursor(out Rect rect);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RealGetWindowClass(IntPtr window, StringBuilder name, uint size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref NativePoint point);
  }
}

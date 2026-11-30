using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace Babagan {
  internal sealed class RemoteInput {
    const uint KeyUp = 2, Unicode = 4, Extended = 1, ScanCode = 8;
    const uint MoveRelative = 0x0001, MoveAbsolute = 0x8001, VerticalWheel = 0x0800, HorizontalWheel = 0x1000;
    const int MaxRelativeDelta = 2048;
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
    readonly HashSet<ushort> heldKeys = new HashSet<ushort>();
    readonly HashSet<int> heldButtons = new HashSet<int>();
    NativeInput? pendingTextRelease;

    internal RemoteInput(Func<NativeInput[], uint> send = null, Func<int, bool> modifierDown = null) {
      inject = send ?? (events => SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(NativeInput))));
      this.modifierDown = modifierDown ?? (key => GetAsyncKeyState(key) < 0);
    }
    internal bool HasHeldInput { get { return pendingTextRelease.HasValue || heldKeys.Count != 0 || heldButtons.Count != 0; } }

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
        case "move-relative":
          int dx, dy;
          return input.Count == 3 && IntegerValue(input, "dx", -MaxRelativeDelta, MaxRelativeDelta, out dx)
            && IntegerValue(input, "dy", -MaxRelativeDelta, MaxRelativeDelta, out dy) && (dx != 0 || dy != 0) && Send(Mouse(MoveRelative, dx, dy));
        case "button-relative": return input.Count == 3 && SendButton(input);
        case "wheel-relative": return input.Count == 3 && SendWheel(input);
      }
      int x, y;
      if (!IntegerValue(input, "x", 0, 65535, out x) || !IntegerValue(input, "y", 0, 65535, out y)) return false;
      var move = Mouse(MoveAbsolute, x, y);
      switch (kind) {
        case "move": return input.Count == 3 && Send(move);
        case "button": return input.Count == 5 && SendButton(input, move);
        case "wheel": return input.Count == 5 && SendWheel(input, move);
        default: return false;
      }
    }

    bool SendButton(Dictionary<string, object> input, NativeInput? move = null) {
      int button; bool down;
      if (!IntegerValue(input, "button", 0, 2, out button) || !BooleanValue(input, "down", out down)) return false;
      if (!down && !heldButtons.Contains(button)) return true;
      var press = Mouse(down ? ButtonFlags[button] : ButtonFlags[button] << 1);
      if (!(move.HasValue ? Send(move.Value, press) : Send(press))) return false;
      if (down) heldButtons.Add(button); else heldButtons.Remove(button);
      return true;
    }

    bool SendWheel(Dictionary<string, object> input, NativeInput? move = null) {
      int dx, dy;
      if (!IntegerValue(input, "dx", -1200, 1200, out dx) || !IntegerValue(input, "dy", -1200, 1200, out dy) || dx == 0 && dy == 0) return false;
      var events = new NativeInput[(move.HasValue ? 1 : 0) + (dy != 0 ? 1 : 0) + (dx != 0 ? 1 : 0)];
      int index = 0;
      if (move.HasValue) events[index++] = move.Value;
      if (dy != 0) events[index++] = Mouse(VerticalWheel, data: -dy);
      if (dx != 0) events[index] = Mouse(HorizontalWheel, data: dx);
      return Send(events);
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
      var events = new List<NativeInput>(text.Length * 2);
      foreach (char character in text.Replace("\r\n", "\n").Replace('\r', '\n')) {
        if (character == '\n' || character == '\t') {
          ushort key = Keys[character == '\n' ? "Enter" : "Tab"];
          events.Add(Key(key, true));
          events.Add(Key(key, false));
        } else {
          events.Add(Keyboard(0, character, Unicode));
          events.Add(Keyboard(0, character, Unicode | KeyUp));
        }
      }
      var batch = events.ToArray();
      uint sent = inject(batch);
      // SendInput can insert only part of a sequence. Release the final down if its up was dropped.
      if (sent < batch.Length && (sent & 1) != 0 && !Send(batch[sent])) pendingTextRelease = batch[sent];
      return sent == batch.Length;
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

    [DllImport("user32.dll")] static extern uint SendInput(uint count, NativeInput[] input, int size);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int length, out uint requiredLength);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  }
}

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;

namespace Babagan {
  internal static class RemoteControlTests {
    const string First = "3b907392-8626-4dc3-93c7-e24c8efe6f9c";
    const string Second = "bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d";
    static int assertions;

    static void Check(bool condition, string message) {
      if (!condition) throw new Exception(message);
      assertions++;
    }

    public static void Main() {
      long now = 100;
      bool desktop = true;
      int stopped = 0;
      var lease = new RemoteControlLease(() => desktop, () => now, id => stopped++);
      Check(lease.Request(First), "May request an eligible desktop");
      Check(!lease.AcceptsInput(First) && !lease.Pulse(First), "Pending consent never admits input");
      Check(!lease.Request(Second) && !lease.Approve(Second), "A second session cannot reuse consent");
      Check(lease.Approve(First) && lease.AcceptsInput(First) && !lease.AcceptsInput(Second), "Approval only enables its own session");
      now += 4000;
      Check(lease.Pulse(First), "Current controller can renew its lease");
      now += 5001;
      Check(!lease.AcceptsInput(First) && stopped == 1, "Expired heartbeat revokes before applying input");
      Check(lease.Request(Second), "A new request needs fresh consent");
      lease.Stop(First);
      Check(lease.Approve(Second), "A late stop cannot revoke a newer session");
      desktop = false;
      lease.Check();
      Check(stopped == 2 && !lease.AcceptsInput(Second) && !lease.Request(First), "An unavailable desktop revokes and refuses input");
      desktop = true;
      Check(lease.Request(First), "May request after returning to the desktop");
      now += 25001;
      Check(!lease.Approve(First) && stopped == 3, "An expired prompt cannot be approved");

      var pointer = new RemotePointerMode();
      var foreground = new IntPtr(1);
      var center = new Point(960, 540);
      pointer.Observe(foreground, 2, true, true, center);
      pointer.Observe(foreground, 2, true, true, center);
      Check(!pointer.Relative, "Windows touch/pen suppression never activates relative mouse input");
      pointer.Observe(foreground, 1, true, true, center);
      pointer.Observe(foreground, 1, true, true, center);
      Check(!pointer.Relative, "A visible Windows cursor remains absolute regardless of its shape");
      pointer.Observe(foreground, 0, true, true, center);
      Check(!pointer.Relative, "One hidden and confined sample cannot switch modes");
      pointer.Observe(foreground, 0, true, true, center);
      Check(pointer.Relative, "Sustained hidden and confined cursor enters relative mode");
      pointer.Observe(foreground, 0, false, true, center);
      pointer.Observe(foreground, 0, false, true, center);
      Check(!pointer.Relative, "Releasing confinement restores absolute even in the same hidden fullscreen window");
      pointer.Observe(foreground, 0, true, true, center);
      pointer.Observe(foreground, 0, true, true, center);
      pointer.Observe(foreground, 1, true, true, center);
      Check(pointer.Relative, "One visible cursor sample cannot end a game gesture");
      pointer.Observe(foreground, 1, false, false, center);
      Check(!pointer.Relative, "A sustained visible cursor returns to desktop format");

      pointer.Observe(foreground, 0, false, true, center);
      pointer.Observe(foreground, 0, false, true, center);
      Check(!pointer.Relative, "An idle hidden foreground fullscreen cursor is inconclusive");
      pointer.AbsoluteMove(new Point(840, 500));
      pointer.Observe(foreground, 0, false, true, new Point(840, 500));
      pointer.AbsoluteMove(new Point(800, 500));
      pointer.Observe(foreground, 0, false, true, new Point(800, 500));
      Check(!pointer.Relative, "Fullscreen absolute movement that reaches its destination stays in desktop mode");
      pointer.Observe(foreground, 0, false, true, center);
      pointer.AbsoluteMove(new Point(700, 600));
      pointer.Observe(foreground, 0, false, true, center);
      Check(!pointer.Relative, "A single recentered absolute movement is inconclusive");
      pointer.AbsoluteMove(new Point(1200, 600));
      pointer.Observe(foreground, 0, false, true, center);
      Check(pointer.Relative, "Distinct absolute targets snapping to the same point trigger relative format");
      pointer.Observe(foreground, 0, false, true, center);
      Check(pointer.Relative, "Relative input maintains game format after absolute attempts stop");
      pointer.Observe(new IntPtr(2), 0, false, true, center);
      pointer.Observe(new IntPtr(2), 0, false, true, center);
      Check(!pointer.Relative, "A different fullscreen foreground is evaluated independently");
      pointer.Reset();
      Check(!pointer.Relative, "A new grant starts in desktop format");

      var injected = new List<RemoteInput.NativeInput>();
      var input = new RemoteInput(events => { injected.AddRange(events); return (uint)events.Length; });
      Check(Marshal.SizeOf(typeof(RemoteInput.NativeInput)) == 40, "Win32 INPUT is 40 bytes on x64");
      Check(!input.Apply(new Dictionary<string, object> { { "kind", "move" }, { "x", -1 }, { "y", 10 } }), "Reject out-of-bounds input at the native boundary");
      Check(!input.Apply(Key("Bad", true)) && injected.Count == 0, "Reject unsupported key codes");
      Check(input.Apply(Key("KeyA", false)) && injected.Count == 0, "Ignore unmatched key-up");
      Check(input.Apply(Key("ControlRight", true)), "Control down succeeds");
      Check(input.Apply(new Dictionary<string, object> { { "kind", "button" }, { "button", 0 }, { "down", true }, { "x", 65535 }, { "y", 0 } }), "Mouse moves and presses in order");
      Check(injected[0].Data.Keyboard.Flags == 9 && injected[0].Data.Keyboard.Scan == 0x1D
        && injected[1].Data.Mouse.X == 65535 && injected[2].Data.Mouse.Flags == 2, "Native input fields match the Windows ABI");
      Check(input.Release() && (injected[3].Data.Keyboard.Flags & 2) != 0 && injected[4].Data.Mouse.Flags == 4, "Revocation releases only remotely held inputs");
      Check(input.Release() && injected.Count == 5, "Releasing twice injects no more input");
      injected.Clear();
      Check(input.Apply(new Dictionary<string, object> { { "kind", "move-relative" }, { "dx", -2048 }, { "dy", 2048 } })
        && injected.Count == 1 && injected[0].Data.Mouse.Flags == 1 && injected[0].Data.Mouse.X == -2048 && injected[0].Data.Mouse.Y == 2048,
        "Relative motion reaches SendInput as signed deltas");
      Check(!input.Apply(new Dictionary<string, object> { { "kind", "move-relative" }, { "dx", 2049 }, { "dy", 0 } })
        && !input.Apply(new Dictionary<string, object> { { "kind", "move-relative" }, { "dx", 0 }, { "dy", 0 } })
        && !input.Apply(new Dictionary<string, object> { { "kind", "move-relative" }, { "dx", 1.25 }, { "dy", 0 } })
        && !input.Apply(new Dictionary<string, object> { { "kind", "move-relative" }, { "dx", 1 }, { "dy", 0 }, { "x", 1 } })
        && injected.Count == 1, "Reject invalid deltas at the native boundary");
      Check(input.Apply(new Dictionary<string, object> { { "kind", "button-relative" }, { "button", 2 }, { "down", true } })
        && input.Apply(new Dictionary<string, object> { { "kind", "wheel-relative" }, { "dx", -120 }, { "dy", 240 } })
        && !input.Apply(new Dictionary<string, object> { { "kind", "wheel-relative" }, { "dx", 1201 }, { "dy", 0 } })
        && injected.Count == 4 && injected[1].Data.Mouse.Flags == 8
        && injected[2].Data.Mouse.Flags == 0x0800 && injected[2].Data.Mouse.Data == -240
        && injected[3].Data.Mouse.Flags == 0x1000 && injected[3].Data.Mouse.Data == -120,
        "Relative right click and wheel never reposition the cursor");
      Check(input.Release() && injected.Count == 5 && injected[4].Data.Mouse.Flags == 0x0010,
        "Revocation releases buttons pressed in relative mode");
      Check(input.Apply(new Dictionary<string, object> { { "kind", "move" }, { "x", 10 }, { "y", 20 } })
        && injected.Count == 6 && injected[5].Data.Mouse.Flags == 0x8001, "A desktop coordinate after relative mode still moves absolutely");
      injected.Clear();
      Check(input.Apply(new Dictionary<string, object> { { "kind", "text" }, { "text", "你🙂" } }), "Unicode text succeeds");
      Check(injected.Count == 6 && injected[0].Data.Keyboard.Scan == '你' && injected[1].Data.Keyboard.Flags == 6, "Unicode input emits UTF-16 down/up pairs");

      injected.Clear();
      var reservedShortcut = new RemoteInput(events => { injected.AddRange(events); return (uint)events.Length; }, key => key == 0x11);
      Check(reservedShortcut.Apply(Key("F11", true), true) && reservedShortcut.Apply(Key("F11", false), true)
        && injected.Count == 2, "Remote F11 remains available outside the local stop chord");
      Check(reservedShortcut.Apply(Key("AltRight", true), true) && reservedShortcut.Apply(Key("F11", true), true)
        && reservedShortcut.Apply(Key("F11", false), true) && injected.Count == 3,
        "Remote input cannot trigger the local shortcut with mixed physical and injected modifiers");
      Check(reservedShortcut.Apply(Key("ControlRight", true), true) && reservedShortcut.Apply(Key("F11", true), true)
        && injected.Count == 4, "The active local stop hotkey consumes remote Ctrl+Alt+F11");
      Check(reservedShortcut.Apply(Key("F11", true)) && reservedShortcut.Release() && injected.Count == 8,
        "Without a registered shortcut F11 passes through and all remotely held keys release");

      bool canInject = true;
      var recovery = new RemoteInput(events => canInject ? (uint)events.Length : 0);
      Check(recovery.Apply(Key("KeyB", true)), "Records a pressed key after successful injection");
      canInject = false;
      Check(!recovery.Release() && recovery.HasHeldInput, "Preserves releases if Windows temporarily blocks input");
      canInject = true;
      Check(recovery.Release() && !recovery.HasHeldInput, "Completes pending release when input is permitted again");

      int textCalls = 0;
      var partialText = new RemoteInput(events => {
        textCalls++;
        if (textCalls == 1) return 1;
        if (textCalls <= 3) return 0;
        Check(events.Length == 1 && events[0].Data.Keyboard.Scan == 0x1C && events[0].Data.Keyboard.Flags == 10, "Retries the matching Enter release");
        return 1;
      });
      Check(!partialText.Apply(new Dictionary<string, object> { { "kind", "text" }, { "text", "\n" } }) && partialText.HasHeldInput, "Retains an incomplete text key-up");
      Check(!partialText.Release() && partialText.HasHeldInput, "Preserves the matching release across another failure");
      Check(partialText.Release() && !partialText.HasHeldInput, "Clears the text key-up after it is delivered");

      Console.WriteLine("Remote control tests passed (" + assertions + " assertions).");
    }

    static Dictionary<string, object> Key(string code, bool down) {
      return new Dictionary<string, object> { { "kind", "key" }, { "code", code }, { "down", down } };
    }
  }
}

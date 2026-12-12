using System;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  internal static class VirtualDisplayTests {
    static int checks;
    static void Check(bool condition, string message) {
      if (!condition) { Console.Error.WriteLine(message); throw new Exception(message); }
      checks++;
    }

    sealed class Handle : IDisposable {
      internal int Closed;
      public void Dispose() { Interlocked.Increment(ref Closed); }
    }

    static DisplayOutput Output(long adapter, uint target) {
      return new DisplayOutput(adapter, target, @"\\.\DISPLAY1", new Rectangle(0, 0, 1920, 1080));
    }

    static async Task Run() {
      var screen = Output(1, 9);
      var fake = Output(2, 10);
      var current = screen;
      int calls = 0;
      var owner = new Handle();
      Func<CancellationToken, Task<DisplayLease>> attach = token => {
        calls++;
        return Task.FromResult(new DisplayLease(2, 10, owner));
      };
      Func<PersonalDisplay> begin = () => new PersonalDisplay(current, () => current, attach, 700);
      Check(PersonalDisplay.CanStart(null, true) == false, "Multiple or ambiguous outputs are not a headless machine");
      Check(!PersonalDisplay.CanStart(DisplayOutput.None, false), "No driver and no screen must not advertise readiness");
      Check(PersonalDisplay.CanStart(DisplayOutput.None, true), "An installed driver can supply the sole missing output");
      Check(PersonalDisplay.CanStart(screen, false), "Physical capture does not require the optional driver");
      Check(WindowsDisplay.TopologyFallback(5, false) == null, "An inaccessible topology must not be treated as headless");
      Check(WindowsDisplay.TopologyFallback(87, true) == null, "Invalid configuration never permits a fallback display");
      var locked = DisplayOutput.Existing(@"\\.\DISPLAY1", new Rectangle(0, 0, 1920, 1080));
      Check(locked.Matches(screen) && !screen.Matches(locked), "A locked physical session can revalidate by name and bounds, but an identified output never loses its binding");
      using (var lease = new DisplayLease(0, 0, new Handle()))
        Check(!lease.Owns(locked), "A GDI-only identity can never prove virtual display ownership");
      using (var display = begin()) {
        Check(await display.Prepare(() => true) && display.Matches() && calls == 0, "Keep an existing display unchanged");
        current = fake;
        Check(!display.Matches(), "Do not follow another monitor with the same GDI name and dimensions");
      }
      current = DisplayOutput.None;
      using (var display = begin()) {
        Check(!await display.Prepare(() => false) && calls == 0, "Authorization must precede driver activation");
      }
      using (var display = begin()) {
        current = screen;
        Check(!await display.Prepare(() => true) && calls == 0, "Do not plug a monitor after a physical display returned");
      }
      current = DisplayOutput.None;
      using (var display = begin()) {
        var pending = display.Prepare(() => true);
        Check(!pending.IsCompleted && calls == 1 && display.Preparing, "Wait for the OS to publish the new output");
        current = fake;
        Check(await pending && display.Matches() && !display.Preparing, "Adopt only the driver-reported display");
        Check(owner.Closed == 0, "Hold the monitor throughout the grant");
        current = screen;
        Check(!display.Matches(), "Stop on a different adapter or target");
      }
      Check(owner.Closed == 1, "Closing the session releases the virtual monitor exactly once");
      current = DisplayOutput.None;
      owner = new Handle();
      using (var display = begin()) {
        var pending = display.Prepare(() => true);
        current = Output(2, 11);
        Check(!await pending, "A different target on the same adapter cannot take over");
      }
      Check(owner.Closed == 1, "A failed arrival is rolled back");
      current = DisplayOutput.None;
      owner = new Handle();
      using (var display = begin()) {
        bool valid = true;
        var pending = display.Prepare(() => valid);
        valid = false;
        current = fake;
        Check(!await pending, "Revoke during hotplug must prevent capture");
      }
      Check(owner.Closed == 1, "Revocation releases the monitor");
      current = DisplayOutput.None;
      owner = new Handle();
      using (var display = new PersonalDisplay(current, () => current, attach, 90)) {
        Check(!await display.Prepare(() => true), "No endless wait for an inactive output");
      }
      Check(owner.Closed == 1, "Timeout closes the owning handle");
      var delayed = new TaskCompletionSource<DisplayLease>();
      owner = new Handle();
      CancellationToken driverToken = CancellationToken.None;
      using (var display = new PersonalDisplay(current, () => current, token => { driverToken = token; return delayed.Task; }, 700)) {
        var pending = display.Prepare(() => true);
        display.Dispose();
        Check(!await pending, "A stop interrupts an outstanding attach");
        Check(driverToken.IsCancellationRequested, "Stop cancels any queued driver work");
        delayed.SetResult(new DisplayLease(2, 10, owner));
        Check(SpinWait.SpinUntil(() => owner.Closed == 1, 1000), "Discard late driver completion after cancellation");
      }
      Check(owner.Closed == 1, "Duplicate stop is harmless");

      current = DisplayOutput.None;
      var attachments = 0;
      var blocked = new TaskCompletionSource<DisplayLease>();
      using (var display = new PersonalDisplay(current, () => current, token => {
        attachments++; return blocked.Task;
      }, 700)) {
        var first = display.Prepare(() => true);
        var repeated = display.Prepare(() => true);
        blocked.SetResult(null);
        Check(!await first && !await repeated && attachments == 1, "A pending request can own only one driver operation");
      }
    }

    static void Main() {
      Run().GetAwaiter().GetResult();
      var detected = WindowsDisplay.Read();
      Console.WriteLine("Local topology: {0}; project driver present: {1}",
        detected == null ? "ambiguous or inaccessible" : detected == DisplayOutput.None ? "headless" : "single monitor",
        WindowsDisplay.Present);
      Console.WriteLine("Virtual display lifecycle passed ({0} assertions).", checks);
    }
  }
}

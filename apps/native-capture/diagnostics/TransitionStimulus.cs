// Visible synthetic content for the opt-in Windows DWM transition diagnostic.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

class TransitionStimulus {
  [StructLayout(LayoutKind.Sequential)] struct Animation { public uint size; public int enabled; }
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("dwmapi.dll")] static extern int DwmIsCompositionEnabled(out bool enabled);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, ref Animation value, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr handle, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr handle, int command);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr handle);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr handle);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr handle, uint command);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr handle, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr SetCursor(IntPtr cursor);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr handle, int attr, out int value, int bytes);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)] struct CursorInfo { public uint size, flags; public IntPtr cursor; public Point position; }
  static readonly Color backdropColor = Color.FromArgb(24, 23, 62);
  static readonly Color marker = Color.FromArgb(40, 223, 90);
  static Form back, subject;
  static Rectangle screen, normal;
  static bool armed;
  static Stopwatch drag;
  static int lastDragStep;
  static int dragDuration;
  static string coverageFailure;
  static bool cursorComparison, cursorMoved;
  static Point originalCursor;
  static IntPtr originalForeground;
  class DocumentWindow : Form {
    readonly Bitmap document = new Bitmap(1440, 960);
    public DocumentWindow() {
      DoubleBuffered=true;
      using (var g=Graphics.FromImage(document))
      using (var font=new Font("Segoe UI",12))
      using (var title=new Font("Segoe UI",23,FontStyle.Bold))
      using (var pen=new Pen(Color.FromArgb(62,109,177),2)) {
        g.Clear(Color.FromArgb(238,241,246));
        g.FillRectangle(Brushes.MidnightBlue,0,0,1440,65);
        g.DrawString("Synthetic workspace    |    Component inventory",title,Brushes.White,20,12);
        var random=new Random(1701);
        for (int column=0;column<3;column++) {
          int x=14+column*474;
          for(int row=0;row<25;row++) {
            int y=77+row*35;
            g.FillRectangle(row%2==0 ? Brushes.White : Brushes.Lavender,x,y,460,32);
            g.FillRectangle(row%3==0 ? Brushes.RoyalBlue : Brushes.SlateBlue,x+6,y+4,7,24);
            g.DrawString(String.Format("Panel {0:D2}    {1:D3}    {2:F2} ms",row+column*25,random.Next(100,999),random.NextDouble()*64),font,Brushes.Black,x+19,y+4);
            int lastY=y+16;
            for(int j=0;j<29;j++) { int nextY=y+5+random.Next(23);g.DrawLine(pen,x+274+j*6,lastY,x+280+j*6,nextY);lastY=nextY; }
          }
        }
      }
    }
    protected override void OnPaint(PaintEventArgs e) {
      base.OnPaint(e);
      // Leave a measurable green border around a real GDI-rendered, static, moderately detailed application surface.
      int x=ClientSize.Width/14,y=ClientSize.Height/13;
      if(ClientSize.Width>2*x && ClientSize.Height>2*y)
        e.Graphics.DrawImage(document,x,y,ClientSize.Width-2*x,ClientSize.Height-2*y);
    }
    protected override void Dispose(bool disposing) { if(disposing) document.Dispose(); base.Dispose(disposing); }
  }
  static void Say(string eventName) {
    string reason = eventName == "uncovered" && coverageFailure != null ? ",\"reason\":\"" + coverageFailure + "\"" : "";
    Console.WriteLine("{\"event\":\"" + eventName + "\",\"at\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + reason + "}");
    Console.Out.Flush();
  }
  static bool Uncovered(string reason) { coverageFailure=reason; return false; }
  static bool WindowUncovered(string reason, IntPtr window) {
    if (!cursorComparison) return Uncovered(reason);
    uint processId;
    GetWindowThreadProcessId(window, out processId);
    var processName = "unknown";
    try { using (var process = Process.GetProcessById((int)processId)) processName = process.ProcessName; } catch {}
    // Window titles and pixels are not needed to identify an obstructing native process.
    var detail = System.Text.RegularExpressions.Regex.Replace(processName, "[^a-zA-Z0-9_. -]", "_");
    return Uncovered(reason+"/"+detail);
  }
  static bool Covered() {
    coverageFailure=null;
    if (!back.Visible || Screen.AllScreens.Length != 1 || Screen.PrimaryScreen.Bounds != screen || back.Bounds != screen) return Uncovered("monitor-or-cover-changed");
    // Walk the actual top-level Z order, including any thin windows a grid of points could miss.
    IntPtr current = GetWindow(back.Handle, 0);
    while (current != IntPtr.Zero && current != back.Handle) {
      if (current != subject.Handle && IsWindowVisible(current) && !IsIconic(current)) {
        int cloaked; Rect rect;
        if (!(DwmGetWindowAttribute(current, 14, out cloaked, 4) == 0 && cloaked != 0) && GetWindowRect(current, out rect) &&
            rect.right > rect.left && rect.bottom > rect.top &&
            Rectangle.FromLTRB(rect.left, rect.top, rect.right, rect.bottom).IntersectsWith(screen)) return WindowUncovered("another-window-above-cover", current);
      }
      current = GetWindow(current, 2);
    }
    if (current == IntPtr.Zero) return Uncovered("cover-z-order");
    foreach (int x in new [] {1, screen.Width/2, screen.Width-2})
      foreach (int y in new [] {1, screen.Height/2, screen.Height-2}) {
        IntPtr root = GetAncestor(WindowFromPoint(new Point(screen.X+x, screen.Y+y)), 2);
        if (root != back.Handle && root != subject.Handle) return WindowUncovered("cover-point-obscured", root);
      }
    return true;
  }
  static void Command(string command) {
    if (command == "stop") { armed=false; back.Close(); return; }
    if (command == "check") { armed=Covered(); Say(armed ? "covered" : "uncovered"); return; }
    if (!armed || !Covered()) { armed=false; Say("uncovered"); return; }
    if (cursorComparison && (command == "cursor-arrow" || command == "cursor-unsupported")) {
      var point = new Point(screen.X+screen.Width/10, screen.Y+screen.Height/3);
      if (GetAncestor(WindowFromPoint(point),2) != back.Handle) { Uncovered("cursor-probe-outside-backdrop"); Say("uncovered"); return; }
      Cursor cursor = command == "cursor-arrow" ? Cursors.Arrow : Cursors.UpArrow;
      back.Cursor = cursor;
      cursorMoved = true;
      Cursor.Position = point;
      SetCursor(cursor.Handle);
      var info = new CursorInfo { size=(uint)Marshal.SizeOf(typeof(CursorInfo)) };
      bool valid = GetCursorInfo(ref info) && (info.flags & 1) != 0 && info.cursor == cursor.Handle && info.position == point;
      Console.WriteLine("{\"event\":\""+command+"\",\"x\":"+(point.X-screen.X)+",\"y\":"+(point.Y-screen.Y)
        +",\"width\":"+screen.Width+",\"height\":"+screen.Height+",\"valid\":"+(valid?"true":"false")+"}");
      Console.Out.Flush();
      return;
    }
    if (command == "normal") {
      drag=null;
      ShowWindow(subject.Handle, 9); subject.Bounds=normal;
      SetWindowPos(subject.Handle,new IntPtr(-1),0,0,0,0,0x43); subject.Activate();
      var center=new Point(normal.Left+normal.Width/2,normal.Top+normal.Height/2);
      Say(GetAncestor(WindowFromPoint(center),2) == subject.Handle ? "normal" : "uncovered");return;
    }
    if (command == "pulse") {
      subject.BackColor = subject.BackColor == marker ? Color.FromArgb(62,190,105) : marker;
      subject.Refresh(); Say("pulse"); return;
    }
    if (command == "drag" || command == "drag-long") {
      dragDuration=command=="drag-long" ? 26000 : 8000;
      lastDragStep=-1; drag=Stopwatch.StartNew(); Say("drag"); Tick(); return;
    }
    if (command == "maximize" || command == "minimize" || command == "restore") {
      Say(command);
      ShowWindow(subject.Handle, command == "maximize" ? 3 : command == "minimize" ? 6 : 9);
      if (command != "minimize") subject.Activate();
      return;
    }
    Say("invalid");
  }
  static void Tick() {
    if (!armed) return;
    if (!Covered()) { armed=false; drag=null; Say("uncovered"); return; }
    if (drag == null) return;
    if (drag.ElapsedMilliseconds >= dragDuration) { drag=null; Say("dragDone"); return; }
    int step=(int)(drag.Elapsed.TotalSeconds*60);
    if (step == lastDragStep) return;
    lastDragStep=step;
    int leg=step%120;
    int position=leg<60 ? leg : 120-leg;
    int x=normal.X+position*(screen.Width/4)/60;
    // Move only the synthetic top-level window. The user's cursor, mouse
    // input and system display settings are untouched.
    if (!SetWindowPos(subject.Handle,IntPtr.Zero,x,normal.Y,0,0,0x15)) {
      armed=false; drag=null; Uncovered("synthetic-move-failed"); Say("uncovered");
    }
  }
  [STAThread] static void Main(string[] args) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    bool composition; Animation animation = new Animation(); animation.size=(uint)Marshal.SizeOf(animation);
    if (Screen.AllScreens.Length != 1 || DwmIsCompositionEnabled(out composition)!=0 || !composition ||
        !SystemParametersInfo(0x48,animation.size,ref animation,0) || animation.enabled == 0) { Say("unavailable"); return; }
    cursorComparison = Array.IndexOf(args, "--cursor-comparison") >= 0;
    if (cursorComparison) { originalCursor=Cursor.Position; originalForeground=GetForegroundWindow(); }
    Application.EnableVisualStyles(); screen = Screen.PrimaryScreen.Bounds;
    normal=new Rectangle(screen.X+screen.Width/5,screen.Y+screen.Height/5,screen.Width/2,screen.Height/2);
    back = new Form { FormBorderStyle=FormBorderStyle.None, StartPosition=FormStartPosition.Manual, Bounds=screen,
      BackColor=backdropColor, TopMost=true, ShowInTaskbar=false, Text="DWM synthetic backdrop" };
    subject = new DocumentWindow { StartPosition=FormStartPosition.Manual, Bounds=normal, BackColor=marker, TopMost=true,
      ShowInTaskbar=true, Text="Synthetic transition test" };
    back.Shown += delegate {
      subject.Show(); subject.Activate(); Say("shown");
      var timer = new System.Windows.Forms.Timer { Interval=12 };
      timer.Tick += delegate { Tick(); }; timer.Start();
      var commands = new Thread(delegate() {
        string line;
        while ((line=Console.ReadLine()) != null) {
          string command=line;
          try { back.BeginInvoke(new Action(delegate { Command(command); })); } catch { break; }
        }
        try { back.BeginInvoke(new Action(delegate { armed=false; back.Close(); })); } catch {}
      }); commands.IsBackground=true; commands.Start();
    };
    back.FormClosed += delegate {
      armed=false; subject.Close();
      if (cursorMoved) Cursor.Position=originalCursor;
      if (cursorComparison && originalForeground!=IntPtr.Zero) SetForegroundWindow(originalForeground);
      if (cursorComparison) Say(Cursor.Position==originalCursor ? "cursor-restored" : "cursor-restore-failed");
    };
    Application.Run(back);
  }
}

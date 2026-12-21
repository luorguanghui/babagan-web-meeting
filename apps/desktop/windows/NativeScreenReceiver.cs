using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Linq;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Babagan {
  internal sealed class NativeScreenReceiver : IDisposable {
    const int MaxCommandLength = 131072;
    readonly Form owner;
    readonly Control viewport;
    readonly Action<Action> ui;
    readonly Action<object> reply;
    readonly Action restoreOwner;
    readonly string python, script;
    readonly Dictionary<string, Peer> peers = new Dictionary<string, Peer>(StringComparer.Ordinal);
    Peer selected;
    PictureInPictureWindow pictureInPicture;
    string pictureInPictureId;

    sealed class PictureInPictureWindow : Form {
      internal readonly Panel VideoHost = new Panel { Dock = DockStyle.Fill, BackColor = Color.Black };
      readonly Button returnButton = new Button {
        AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Anchor = AnchorStyles.Right,
        FlatStyle = FlatStyle.Flat, UseMnemonic = false, Margin = Padding.Empty
      };
      readonly Label brand = new Label {
        Text = "Babagan", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true,
        Margin = Padding.Empty
      };
      readonly TableLayoutPanel controls = new TableLayoutPanel {
        AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Dock = DockStyle.Bottom,
        ColumnCount = 2, RowCount = 1
      };

      [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
      static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

      protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        if (SystemInformation.HighContrast) return;
        int dark = 1;
        // Retain the system caption, drag region, close button and resize grips.
        DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
      }

      protected override bool ShowWithoutActivation { get { return true; } }

      internal PictureInPictureWindow(Action returnToMeeting, Action closeWindow) {
        FormBorderStyle = FormBorderStyle.SizableToolWindow;
        MinimizeBox = false;
        MaximizeBox = false;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        TopMost = true;
        Font = SystemFonts.MessageBoxFont;
        if (!SystemInformation.HighContrast) {
          BackColor = Color.FromArgb(25, 25, 27);
          brand.ForeColor = Color.FromArgb(216, 213, 210);
          returnButton.BackColor = Color.FromArgb(52, 52, 56);
          returnButton.ForeColor = Color.White;
          returnButton.FlatAppearance.BorderColor = Color.FromArgb(79, 79, 83);
          returnButton.FlatAppearance.MouseOverBackColor = Color.FromArgb(73, 73, 78);
          returnButton.FlatAppearance.MouseDownBackColor = Color.FromArgb(173, 65, 9);
        }
        controls.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        controls.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        controls.Controls.Add(brand, 0, 0);
        controls.Controls.Add(returnButton, 1, 0);
        Controls.Add(VideoHost);
        Controls.Add(controls);
        returnButton.Click += (_, e) => returnToMeeting();
        FormClosing += (_, e) => {
          if (e.CloseReason != CloseReason.UserClosing) return;
          // Keep the parent HWND until every receiver using it can be disposed.
          e.Cancel = true;
          closeWindow();
        };
      }

      internal void SetLabels(string title, string returnLabel) {
        Text = title;
        returnButton.Text = returnLabel;
      }

      internal void Place(Form owner, int videoWidth, int videoHeight) {
        var area = Screen.FromControl(owner).WorkingArea;
        double scale = owner.DeviceDpi / 96.0;
        int unit = (int)Math.Round(4 * scale);
        controls.Padding = new Padding(4 * unit, 2 * unit, 3 * unit, 2 * unit);
        returnButton.Padding = new Padding(2 * unit, unit, 2 * unit, unit);
        MinimumSize = new Size((int)Math.Round(248 * scale), (int)Math.Round(160 * scale));
        int margin = (int)Math.Round(20 * scale);
        int width = Math.Max(1, Math.Min((int)Math.Round(440 * scale), area.Width - 2 * margin));
        double aspect = Math.Max(.5, Math.Min(3, (double)videoWidth / videoHeight));
        int videoHeightOnScreen = (int)Math.Round(Math.Min(width / aspect, .55 * area.Height));
        ClientSize = new Size(width, videoHeightOnScreen + controls.PreferredSize.Height);
        Location = new Point(Math.Max(area.Left, area.Right - Width - margin),
                             Math.Max(area.Top, area.Bottom - Height - margin));
      }
    }

    sealed class Peer : IDisposable {
      readonly BlockingCollection<string> commands = new BlockingCollection<string>(128);
      readonly Process process;
      readonly Action<string> receive;
      bool disposed;
      internal Rectangle? View;
      internal Rectangle[] Holes = new Rectangle[0];
      internal double Volume;
      string lastPresentation;

      internal Peer(string python, string script, Action<string> receive) {
        this.receive = receive;
        try {
          process = new Process {
            StartInfo = new ProcessStartInfo {
              FileName = python, Arguments = "-I -B -X faulthandler \"" + script + "\"",
              UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(script),
              RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
              StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            }
          };
          process.OutputDataReceived += (_, e) => { if (e.Data != null && e.Data.Length <= MaxCommandLength) receive(e.Data); };
          process.ErrorDataReceived += (_, e) => { if (e.Data != null) Trace.TraceInformation("Babagan native screen receiver: " + e.Data); };
          process.Exited += (_, e) => receive(null);
          if (!process.Start()) throw new IOException("Native screen receiver could not start.");
          process.EnableRaisingEvents = true;
          process.BeginOutputReadLine();
          process.BeginErrorReadLine();
          Task.Run((Action)WriteCommands);
        } catch {
          Dispose();
          throw;
        }
      }

      void WriteCommands() {
        try {
          using (var writer = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false))) {
            writer.AutoFlush = true;
            foreach (var command in commands.GetConsumingEnumerable()) writer.WriteLine(command);
          }
        } catch (IOException) { receive(null); }
          catch (InvalidOperationException) { receive(null); }
      }

      internal void Send(object command) {
        SendJson(Package.Json().Serialize(command));
      }

      void SendJson(string json) {
        if (disposed) throw new InvalidOperationException();
        if (Encoding.UTF8.GetByteCount(json) > MaxCommandLength || !commands.TryAdd(json)) throw new InvalidDataException();
      }

      internal void SetPresentation(bool active, object layout) {
        var command = Package.Json().Serialize(new { type = "select", selected = active, layout, volume = Volume });
        if (command == lastPresentation) return;
        SendJson(command);
        lastPresentation = command;
      }

      public void Dispose() {
        if (disposed) return;
        disposed = true;
        commands.CompleteAdding();
        if (process != null) {
          try { if (!process.HasExited) process.Kill(); } catch (InvalidOperationException) {} catch (System.ComponentModel.Win32Exception) {}
          process.Dispose();
        }
      }
    }

    internal NativeScreenReceiver(string directory, Form owner, Control viewport, Action<Action> ui, Action<object> reply,
                                  Action restoreOwner = null) {
      this.owner = owner;
      this.viewport = viewport;
      this.ui = ui;
      this.reply = reply;
      this.restoreOwner = restoreOwner ?? (() => {
        owner.Show();
        if (owner.WindowState == FormWindowState.Minimized) owner.WindowState = FormWindowState.Normal;
        owner.Activate();
      });
      python = Package.Child(directory, "runtime/gstreamer/python.exe");
      script = Package.Child(directory, "apps/native-capture/gstreamer/receiver.py");
      owner.LocationChanged += UpdateLayout;
      owner.Resize += UpdateLayout;
      owner.VisibleChanged += UpdateLayout;
      viewport.SizeChanged += UpdateLayout;
    }

    internal bool Available { get { return File.Exists(python) && File.Exists(script); } }

    static object Get(Dictionary<string, object> values, string key) {
      object value;
      return values != null && values.TryGetValue(key, out value) ? value : null;
    }

    internal void Request(string method, Dictionary<string, object> values, bool enabled) {
      if (method == "nativeReceiver.pip.close") {
        string id = ReadId(values, "pipId");
        if (pictureInPictureId == id) ClosePictureInPicture(Object.Equals(Get(values, "returnToMeeting"), true));
        return;
      }
      if (method == "nativeReceiver.pip.labels") {
        string id = ReadId(values, "pipId");
        if (enabled && pictureInPictureId == id)
          pictureInPicture.SetLabels(ReadLabel(values, "title", 160), ReadLabel(values, "returnLabel", 80));
        return;
      }
      string peerId = ReadId(values, "peerId");
      if (method == "nativeReceiver.close") { Remove(peerId); return; }
      if (!enabled || !Available) throw new InvalidOperationException();
      if (method == "nativeReceiver.start") {
        var policy = Get(values, "policy") as string;
        var servers = Get(values, "iceServers") as IList;
        if (peers.Count >= 3 || peers.ContainsKey(peerId) || (policy != "all" && policy != "relay") ||
            servers == null || servers.Count > 16) throw new InvalidDataException();
        Peer peer = null;
        peer = new Peer(python, script, line => ui(() => Receive(peerId, peer, line)));
        peers.Add(peerId, peer);
        try {
          peer.Send(new {
            type = "start", window = viewport.Handle.ToInt64().ToString(CultureInfo.InvariantCulture),
            policy, iceServers = servers, cloudflareSfu = true.Equals(Get(values, "cloudflareSfu")),
            physicalAddresses = PhysicalUpdateConnection.BoundAdapters()
              .Where(a => a.IsCurrent()).SelectMany(a => a.TransportSources()).Select(a => a.ToString()).Distinct().ToArray()
          });
        } catch { Remove(peerId); throw; }
        return;
      }
      Peer current;
      if (!peers.TryGetValue(peerId, out current)) throw new InvalidOperationException();
      if (method == "nativeReceiver.pip.open") {
        if (current != selected) throw new InvalidOperationException();
        OpenPictureInPicture(values);
        return;
      }
      if (method == "nativeReceiver.command") {
        var command = Get(values, "command") as Dictionary<string, object>;
        var type = Get(command, "type") as string;
        switch (type) {
          case "offer": case "answer": case "local": case "candidate": case "stats":
          case "channel": case "data": case "close-channel":
          case "cursor-tracking": case "cursor": case "interactive-playout":
            if (!(Get(command, "id") is int)) throw new InvalidDataException();
            current.Send(command);
            return;
          default: throw new InvalidDataException();
        }
      }
      if (method != "nativeReceiver.surface") throw new InvalidDataException();
      object active = Get(values, "selected"), volume = Get(values, "volume");
      if (!(active is bool) || (!(volume is double) && !(volume is decimal) && !(volume is int))) throw new InvalidDataException();
      double level = Convert.ToDouble(volume, CultureInfo.InvariantCulture);
      if (!(level >= 0 && level <= 1)) throw new InvalidDataException();
      current.Volume = level;
      current.View = ReadRectangle(Get(values, "rect"));
      var holes = Get(values, "holes") as IList;
      if (holes == null || holes.Count > 32) throw new InvalidDataException();
      var excluded = new List<Rectangle>();
      foreach (var hole in holes) {
        var rect = ReadRectangle(hole);
        if (rect.HasValue) excluded.Add(rect.Value);
      }
      current.Holes = excluded.ToArray();
      if ((bool)active) {
        if (selected != null && selected != current) Hide(selected);
        selected = current;
      } else {
        if (selected == current) selected = null;
        Hide(current);
      }
      UpdateLayout(null, EventArgs.Empty);
    }

    static string ReadId(Dictionary<string, object> values, string name) {
      var value = Get(values, name) as string;
      Guid parsed;
      if (!Guid.TryParseExact(value, "D", out parsed)) throw new InvalidDataException();
      return value;
    }

    static string ReadLabel(Dictionary<string, object> values, string name, int limit) {
      var value = Get(values, name) as string;
      if (String.IsNullOrWhiteSpace(value) || value.Length > limit) throw new InvalidDataException();
      return value.Replace('\r', ' ').Replace('\n', ' ');
    }

    void OpenPictureInPicture(Dictionary<string, object> values) {
      string id = ReadId(values, "pipId");
      string title = ReadLabel(values, "title", 160), returnLabel = ReadLabel(values, "returnLabel", 80);
      object width = Get(values, "width"), height = Get(values, "height");
      if (!(width is int) || !(height is int) || (int)width < 1 || (int)height < 1) throw new InvalidDataException();
      if (pictureInPictureId != null && pictureInPictureId != id) ClosePictureInPicture(false);
      if (pictureInPicture == null || pictureInPicture.IsDisposed) {
        pictureInPicture = new PictureInPictureWindow(() => ClosePictureInPicture(true), () => ClosePictureInPicture(false));
        pictureInPicture.VideoHost.SizeChanged += UpdateLayout;
      }
      pictureInPicture.SetLabels(title, returnLabel);
      pictureInPictureId = id;
      if (!pictureInPicture.Visible) {
        pictureInPicture.Place(owner, (int)width, (int)height);
        pictureInPicture.Show();
      }
      UpdateLayout(null, EventArgs.Empty);
    }

    void ClosePictureInPicture(bool returnToMeeting) {
      string id = pictureInPictureId;
      if (id == null) return;
      pictureInPictureId = null;
      if (!pictureInPicture.IsDisposed) pictureInPicture.Hide();
      if (returnToMeeting) restoreOwner();
      UpdateLayout(null, EventArgs.Empty);
      reply(new { v = 1, @event = "nativeReceiver.pip.state", sessionId = id, active = false });
    }

    static Rectangle? ReadRectangle(object value) {
      if (value == null) return null;
      var rect = value as Dictionary<string, object>;
      var x = Get(rect, "x"); var y = Get(rect, "y");
      var width = Get(rect, "width"); var height = Get(rect, "height");
      if (!(x is int) || !(y is int) || !(width is int) || !(height is int)) throw new InvalidDataException();
      if ((int)x < -32768 || (int)x > 32768 || (int)y < -32768 || (int)y > 32768 ||
          (int)width <= 0 || (int)width > 32768 || (int)height <= 0 || (int)height > 32768) throw new InvalidDataException();
      return new Rectangle((int)x, (int)y, (int)width, (int)height);
    }

    void UpdateLayout(object sender, EventArgs e) {
      var peer = selected;
      if (peer == null) return;
      try {
        if (pictureInPictureId != null && pictureInPicture.Visible) {
          var host = pictureInPicture.VideoHost;
          var bounds = host.ClientRectangle;
          bool visible = pictureInPicture.WindowState != FormWindowState.Minimized && bounds.Width > 0 && bounds.Height > 0;
          peer.SetPresentation(true, visible ? Layout(host, bounds, bounds, new object[0]) : null);
          return;
        }
        var view = peer.View;
        var clip = view.HasValue ? Rectangle.Intersect(view.Value, viewport.ClientRectangle) : Rectangle.Empty;
        object layout = null;
        if (owner.Visible && owner.WindowState != FormWindowState.Minimized && clip.Width > 0 && clip.Height > 0) {
          clip.Offset(-view.Value.X, -view.Value.Y);
          var holes = new List<object>();
          foreach (var hole in peer.Holes) {
            var exclusion = hole;
            exclusion.Offset(-view.Value.X, -view.Value.Y);
            holes.Add(Geometry(exclusion));
          }
          layout = Layout(viewport, view.Value, clip, holes);
        }
        peer.SetPresentation(true, layout);
      } catch (InvalidOperationException) { Hide(peer); }
        catch (InvalidDataException) { Hide(peer); }
    }

    static object Geometry(Rectangle value) {
      return new { x = value.X, y = value.Y, width = value.Width, height = value.Height };
    }

    static object Layout(Control host, Rectangle view, Rectangle clip, IEnumerable<object> holes) {
      return new { parent = host.Handle.ToInt64().ToString(CultureInfo.InvariantCulture),
        x = view.X, y = view.Y, width = view.Width, height = view.Height, clip = Geometry(clip), holes };
    }

    static void Hide(Peer peer) {
      try { peer.SetPresentation(false, null); } catch (InvalidOperationException) {} catch (InvalidDataException) {}
    }

    void Receive(string id, Peer expected, string line) {
      Peer peer;
      if (!peers.TryGetValue(id, out peer) || peer != expected) return;
      if (line == null) {
        Remove(id);
        reply(new { v = 1, @event = "nativeReceiver.event", sessionId = id, data = new { type = "error" } });
        return;
      }
      try {
        var data = Package.Json().Deserialize<Dictionary<string, object>>(line);
        reply(new { v = 1, @event = "nativeReceiver.event", sessionId = id, data });
      } catch (ArgumentException) {} catch (InvalidOperationException) {}
    }

    void Remove(string id) {
      Peer peer;
      if (!peers.TryGetValue(id, out peer)) return;
      peers.Remove(id);
      if (selected == peer) selected = null;
      peer.Dispose();
    }

    internal void Reset() {
      selected = null;
      foreach (var peer in peers.Values) peer.Dispose();
      peers.Clear();
      ClosePictureInPicture(false);
    }

    public void Dispose() {
      owner.LocationChanged -= UpdateLayout;
      owner.Resize -= UpdateLayout;
      owner.VisibleChanged -= UpdateLayout;
      viewport.SizeChanged -= UpdateLayout;
      Reset();
      if (pictureInPicture != null) pictureInPicture.Dispose();
    }
  }
}

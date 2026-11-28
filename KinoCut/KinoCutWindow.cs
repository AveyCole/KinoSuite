using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class KinoCutWindow : Form
{
    private readonly Uri home;
    private readonly string profile;
    private readonly WebView2 view;
    private AudioPreview audio;
    private PhoneRelay phone;
    private Form detachedPreview;
    private Rectangle editorBounds;
    private FormWindowState editorWindowState;
    private bool editorFullscreen;

    private KinoCutWindow(Uri home, string profile)
    {
        this.home = home;
        this.profile = profile;
        Text = "KinoCut";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Size = new Size(1280, 850);
        MinimumSize = new Size(640, 460);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(17, 20, 23);
        view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor, AllowExternalDrop = true };
        Controls.Add(view);
        Shown += async (sender, args) => await OpenEditor();
    }

    private bool IsLocal(string value)
    {
        Uri uri;
        return Uri.TryCreate(value, UriKind.Absolute, out uri) &&
            uri.Scheme == home.Scheme && uri.Host == home.Host && uri.Port == home.Port;
    }

    private async Task OpenEditor()
    {
        try
        {
            var options = new CoreWebView2EnvironmentOptions(
                "--disable-background-networking --no-proxy-server " +
                "\"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost\"");
            var environment = await CoreWebView2Environment.CreateAsync(null, profile, options);
            if (IsDisposed || Disposing) return;
            await view.EnsureCoreWebView2Async(environment);
            if (IsDisposed || Disposing) return;
            var browser = view.CoreWebView2;
            browser.NavigationStarting += (sender, args) => args.Cancel = !IsLocal(args.Uri);
            browser.NewWindowRequested += (sender, args) => OpenDetachedPreview(environment,args);
            browser.ContainsFullScreenElementChanged += (sender,args) => SetEditorFullscreen(browser.ContainsFullScreenElement);
            browser.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                CoreWebView2WebResourceRequestSourceKinds.All);
            browser.WebResourceRequested += (sender, args) =>
            {
                if (!IsLocal(args.Request.Uri))
                    args.Response = environment.CreateWebResourceResponse(Stream.Null, 403, "Local resources only", "");
            };
            browser.DownloadStarting += SaveVideo;
            string workspace = Directory.GetParent(profile).FullName;
            audio = new AudioPreview(workspace, browser);
            phone = new PhoneRelay(workspace, browser);
            browser.WebMessageReceived += (sender, args) =>
            {
                if (!IsLocal(args.Source)) return;
                var message = new System.Web.Script.Serialization.JavaScriptSerializer()
                    .Deserialize<System.Collections.Generic.Dictionary<string,object>>(args.WebMessageAsJson);
                if (message == null || !message.ContainsKey("type")) return;
                string type = Convert.ToString(message["type"]);
                if (type.StartsWith("phone",StringComparison.Ordinal))
                {
                    phone.Handle(type,message);
                }
                else if (type == "externalLink")
                {
                    Uri target;
                    if (Uri.TryCreate(Convert.ToString(message["url"]),UriKind.Absolute,out target) && target.Scheme == "https")
                        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(target.AbsoluteUri) { UseShellExecute=true });
                }
                else audio.OnMessage(args.WebMessageAsJson);
            };
            view.Source = home;
        }
        catch (Exception error)
        {
            if (IsDisposed || Disposing) return;
            MessageBox.Show(this, "KinoCut could not start its local window. " + error.Message,
                "KinoCut", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private void SetEditorFullscreen(bool enabled)
    {
        if (editorFullscreen == enabled) return;
        editorFullscreen = enabled;
        if (enabled)
        {
            var screen = Screen.FromControl(this);
            editorWindowState = WindowState;
            editorBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = screen.Bounds;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = editorBounds;
            WindowState = editorWindowState;
        }
    }

    private async void OpenDetachedPreview(CoreWebView2Environment environment, CoreWebView2NewWindowRequestedEventArgs args)
    {
        args.Handled = true;
        if (!IsLocal(args.Uri) || new Uri(args.Uri).AbsolutePath != "/preview-window" || detachedPreview != null) return;
        var deferral = args.GetDeferral();
        var current = Screen.FromControl(this);
        var monitor = Screen.AllScreens.FirstOrDefault(screen => screen.DeviceName != current.DeviceName) ?? current;
        var window = new Form
        {
            Text = "KinoCut Preview", Icon = Icon, FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual, Bounds = monitor.Bounds, BackColor = Color.Black
        };
        detachedPreview = window;
        var display = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black, AllowExternalDrop = false };
        window.Controls.Add(display);
        window.FormClosed += (sender,eventArgs) => { if (detachedPreview == window) detachedPreview = null; };
        try
        {
            await display.EnsureCoreWebView2Async(environment);
            if (IsDisposed || Disposing || window.IsDisposed) { window.Dispose(); return; }
            var child = display.CoreWebView2;
            args.NewWindow = child;
            child.NavigationStarting += (sender,eventArgs) => eventArgs.Cancel = !IsLocal(eventArgs.Uri)
                || new Uri(eventArgs.Uri).AbsolutePath != "/preview-window";
            child.NewWindowRequested += (sender,eventArgs) => eventArgs.Handled = true;
            child.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All,CoreWebView2WebResourceRequestSourceKinds.All);
            child.WebResourceRequested += (sender,eventArgs) =>
            {
                if (!IsLocal(eventArgs.Request.Uri))
                    eventArgs.Response = environment.CreateWebResourceResponse(Stream.Null,403,"Local resources only","");
            };
            child.WindowCloseRequested += (sender,eventArgs) => window.Close();
            window.Show();
        }
        catch (Exception)
        {
            window.Dispose();
            if (detachedPreview == window) detachedPreview = null;
            if (!IsDisposed && !Disposing)
                view.CoreWebView2.PostWebMessageAsJson("{\"type\":\"previewWindowError\"}");
        }
        finally { deferral.Complete(); }
    }

    protected override void OnFormClosed(FormClosedEventArgs args)
    {
        if (detachedPreview != null) detachedPreview.Close();
        if (phone != null) phone.Dispose();
        if (audio != null) audio.Dispose();
        base.OnFormClosed(args);
    }

    private void SaveVideo(object sender, CoreWebView2DownloadStartingEventArgs args)
    {
        args.Handled = true;
        var deferral = args.GetDeferral();
        BeginInvoke((Action)(() =>
        {
            try
            {
                bool project = string.Equals(Path.GetExtension(args.ResultFilePath),".kino",StringComparison.OrdinalIgnoreCase);
                using (var dialog = new SaveFileDialog
                {
                    Title = project ? "Save KinoCut project" : "Save MP4",
                    Filter = project ? "KinoCut project (*.kino)|*.kino" : "MP4 video (*.mp4)|*.mp4",
                    DefaultExt = project ? "kino" : "mp4",
                    AddExtension = true,
                    OverwritePrompt = true,
                    FileName = Path.GetFileName(args.ResultFilePath)
                })
                {
                    if (dialog.ShowDialog(this) == DialogResult.OK)
                        args.ResultFilePath = dialog.FileName;
                    else
                        args.Cancel = true;
                }
            }
            finally
            {
                deferral.Complete();
            }
        }));
    }

    [STAThread]
    private static void Main(string[] args)
    {
        Uri home;
        if (args.Length != 2 || !Uri.TryCreate(args[0], UriKind.Absolute, out home) ||
            home.Scheme != "http" || home.Host != "127.0.0.1" || Console.ReadLine() != "start") return;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new KinoCutWindow(home, args[1]))
            Application.Run(form);
    }
}

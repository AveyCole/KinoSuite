using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;
using NAudio.CoreAudioApi;
using NAudio.Wave;
using Row = System.Collections.Generic.Dictionary<string, object>;

internal sealed class NativeEditor : Window
{
    private static readonly Brush Panel = new SolidColorBrush(Color.FromRgb(26, 24, 30));
    private static readonly Brush Page = new SolidColorBrush(Color.FromRgb(17, 16, 20));
    private static readonly Brush Ink = new SolidColorBrush(Color.FromRgb(237, 232, 242));
    private static readonly Brush Violet = new SolidColorBrush(Color.FromRgb(198, 156, 247));
    private const string AssetDrag = "KinoCut.Media";
    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
    private readonly NativeApi api;
    private readonly string ffmpeg;
    private readonly Dictionary<string, Row> media = new Dictionary<string, Row>();
    private readonly HashSet<string> usedProjectMedia = new HashSet<string>();
    private readonly List<Row> video = new List<Row>(), audio = new List<Row>();
    private readonly ListBox library = new ListBox();
    private readonly TextBlock status = new TextBlock(), selection = new TextBlock();
    private readonly TextBox sourceIn = new TextBox(), sourceOut = new TextBox(), speed = new TextBox();
    private readonly CheckBox stretch = new CheckBox { Content = "Stretch to fill frame" };
    private readonly CheckBox loop = new CheckBox { Content = "Loop preview", Margin = new Thickness(10,6,0,0) };
    private readonly ComboBox format = new ComboBox();
    private readonly NativeTimeline timeline;
    private readonly VideoSurface preview = new VideoSurface();
    private MMDevice outputDevice;
    private WasapiOut audition;
    private WaveFileReader auditionFile;
    private double audioOffset;
    private bool repeats;
    private readonly DispatcherTimer clock = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(33) };
    private Row project = new Row(), selected, visibleClip;
    private string loadedAsset, previewPath, token;
    private double time, visibleStart, desiredSourceTime;
    private bool busy, playing, rebuilding, mediaOpened;
    private int previewVersion, shownFrame=-1;
    private bool decoding;
    private Point dragStart;
    private static readonly int[][] Formats = { new[] {1080,1920}, new[] {1920,1080}, new[] {1080,1080}, new[] {720,1280} };

    private NativeEditor(Uri origin,string ffmpeg)
    {
        api = new NativeApi(origin);
        this.ffmpeg=ffmpeg;
        Title = "KinoCut · Native Preview";
        Width = 1240; Height = 820; MinWidth = 760; MinHeight = 580;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        Background = Page; Foreground = Ink;
        Icon = System.Windows.Interop.Imaging.CreateBitmapSourceFromHIcon(
            System.Drawing.Icon.ExtractAssociatedIcon(System.Reflection.Assembly.GetExecutingAssembly().Location).Handle,
            Int32Rect.Empty, System.Windows.Media.Imaging.BitmapSizeOptions.FromEmptyOptions());
        Resources.Add(SystemColors.ControlBrushKey, Panel);
        Resources.Add(SystemColors.ControlTextBrushKey, Ink);
        Resources.Add(SystemColors.WindowBrushKey, Panel);
        Resources.Add(SystemColors.WindowTextBrushKey, Ink);

        var root = new DockPanel { Margin = new Thickness(14) };
        Content = root;
        var toolbar = new WrapPanel { Margin = new Thickness(0, 0, 0, 12) };
        toolbar.Children.Add(new TextBlock { Text = "KinoCut", FontSize = 25, FontWeight = FontWeights.SemiBold, Foreground = Violet, Margin = new Thickness(2,0,18,0) });
        AddButton(toolbar,"Import media",async () => await Import());
        AddButton(toolbar,"Open project",async () => await OpenProject());
        AddButton(toolbar,"Save project",async () => await SaveProject());
        AddButton(toolbar,"Export MP4",async () => await Export());
        DockPanel.SetDock(toolbar,Dock.Top); root.Children.Add(toolbar);
        status.Foreground = Violet; status.Margin = new Thickness(2,8,2,0); status.TextWrapping = TextWrapping.Wrap;
        DockPanel.SetDock(status,Dock.Bottom); root.Children.Add(status);

        var edit = new StackPanel { Margin = new Thickness(0,12,0,0) };
        var tools = new WrapPanel();
        AddButton(tools,"Play / Pause",async () => await TogglePlayback());
        AddButton(tools,"Split at playhead",() => { Split(); return Task.FromResult(0); });
        AddButton(tools,"Delete clip",() => { DeleteSelection(); return Task.FromResult(0); });
        loop.Foreground=Ink; tools.Children.Add(loop);
        edit.Children.Add(tools);
        timeline = new NativeTimeline(this) { Height = 134, Focusable = true, AllowDrop = true };
        timeline.DragOver += (sender,args) => {
            args.Effects = args.Data.GetDataPresent(AssetDrag) && !busy ? DragDropEffects.Copy : DragDropEffects.None;
            args.Handled = true;
        };
        timeline.Drop += (sender,args) => {
            var id = args.Data.GetData(AssetDrag) as string;
            var point = args.GetPosition(timeline);
            if (id != null && !busy) Insert(id,point.Y >= 83,TimelineTime(point.X));
        };
        edit.Children.Add(timeline); DockPanel.SetDock(edit,Dock.Bottom); root.Children.Add(edit);

        var body = new Grid();
        body.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(210) });
        body.ColumnDefinitions.Add(new ColumnDefinition());
        body.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(212) });
        root.Children.Add(body);
        var shelf = new DockPanel { Background = Panel, Margin = new Thickness(0,0,12,0) };
        var mediaTitle = new TextBlock { Text = "Media", FontSize = 16, Margin = new Thickness(10) };
        DockPanel.SetDock(mediaTitle,Dock.Top); shelf.Children.Add(mediaTitle);
        library.BorderThickness = new Thickness(0); library.Background = Panel; library.Foreground = Ink;
        library.PreviewMouseLeftButtonDown += (sender,args) => dragStart = args.GetPosition(library);
        library.PreviewMouseMove += (sender,args) => {
            var item = library.SelectedItem as ListBoxItem;
            if (args.LeftButton == MouseButtonState.Pressed && item != null &&
                (args.GetPosition(library)-dragStart).Length > 6)
                DragDrop.DoDragDrop(library,new DataObject(AssetDrag,item.Tag),DragDropEffects.Copy);
        };
        library.MouseDoubleClick += (sender,args) => {
            var item = library.SelectedItem as ListBoxItem;
            if (!busy && item != null) Insert((string)item.Tag,Text(media[(string)item.Tag],"kind")=="audio",Total);
        };
        shelf.Children.Add(library); body.Children.Add(shelf);
        Grid.SetColumn(preview,1); body.Children.Add(preview);

        var inspector = new StackPanel { Background = Panel, Margin = new Thickness(12,0,0,0) };
        Grid.SetColumn(inspector,2); body.Children.Add(inspector);
        selection.TextWrapping = TextWrapping.Wrap; selection.Margin = new Thickness(9); inspector.Children.Add(selection);
        AddField(inspector,"Source in (s)",sourceIn); AddField(inspector,"Source out (s)",sourceOut);
        AddField(inspector,"Speed (×)",speed);
        stretch.Margin = new Thickness(9); stretch.Foreground = Ink; inspector.Children.Add(stretch);
        AddButton(inspector,"Apply clip settings",() => { ApplyClip(); return Task.FromResult(0); });
        AddField(inspector,"Output size",format);
        foreach (var size in Formats) format.Items.Add(size[0]+" × "+size[1]);
        format.SelectionChanged += (sender,args) => {
            if (!rebuilding && format.SelectedIndex >= 0) { project["size"]=Formats[format.SelectedIndex]; preview.InvalidateVisual(); UpdateVideo(); }
        };
        clock.Tick += (sender,args) => {
            if (!playing) return;
            double elapsed=audioOffset+audition.GetPosition()/(double)audition.OutputWaveFormat.AverageBytesPerSecond;
            time=Math.Min(Total,repeats ? elapsed%auditionFile.TotalTime.TotalSeconds : elapsed);
            UpdateVideo(); timeline.InvalidateVisual();
        };
        PreviewKeyDown += (sender,args) => {
            if (args.OriginalSource is TextBox || args.OriginalSource is ComboBox || busy) return;
            if (args.Key==Key.Delete) { DeleteSelection(); args.Handled=true; }
            if (args.Key==Key.S && Keyboard.Modifiers==ModifierKeys.None) { Split(); args.Handled=true; }
        };
        ResetProject(new Row());
        Loaded += async (sender,args) => await Run(async () => {
            var session = await api.Get("api/session");
            token = Text(session,"token"); api.Token=token;
            AddMedia(Rows(session,"media"));
            status.Text = "Drag media to the timeline, or double-click to append.";
        });
        Closed += (sender,args) => { Pause(); previewVersion++; api.Dispose(); };
    }

    private void AddButton(Panel parent,string caption,Func<Task> action)
    {
        var button = new Button { Content = caption, Padding = new Thickness(12,5,12,5), Margin = new Thickness(2), MinHeight = 29 };
        button.Click += async (sender,args) => await Run(action);
        parent.Children.Add(button);
    }

    private static void AddField(Panel parent,string caption,FrameworkElement field)
    {
        parent.Children.Add(new TextBlock { Text=caption, Margin=new Thickness(9,7,9,3) });
        field.Margin=new Thickness(9,0,9,3);
        parent.Children.Add(field);
    }

    private async Task Run(Func<Task> action)
    {
        if (busy) return;
        busy=true;
        try { await action(); }
        catch (Exception error) { status.Text=error.Message; }
        finally { busy=false; }
    }

    private async Task Import()
    {
        var dialog = new OpenFileDialog { Title="Import media",Multiselect=true };
        if (dialog.ShowDialog(this)!=true) return;
        foreach (var path in dialog.FileNames)
        {
            status.Text="Importing "+Path.GetFileName(path)+"…";
            AddMedia(new[] { await api.Upload("api/media",path,true) });
        }
        status.Text="Added to Media.";
    }

    private void AddMedia(IEnumerable<Row> items)
    {
        foreach (var item in items)
        {
            string id=Text(item,"id");
            if (media.ContainsKey(id)) continue;
            media.Add(id,item);
            library.Items.Add(new ListBoxItem { Tag=id,Content=(Text(item,"kind")=="audio" ? "♫  " : "▸  ")+Text(item,"name"),ToolTip=Text(item,"name") });
        }
    }

    private void ResetProject(Row edit)
    {
        Pause(); project=edit; selected=null; time=0;
        video.Clear(); video.AddRange(Rows(edit,"clips"));
        audio.Clear(); audio.AddRange(Rows(edit,"audioClips"));
        rebuilding=true;
        var size=Values(edit,"size").Select(Convert.ToInt32).ToArray();
        int index=Array.FindIndex(Formats,possible=>possible.SequenceEqual(size));
        format.SelectedIndex=Math.Max(0,index); project["size"]=Formats[format.SelectedIndex];
        loop.IsChecked=Flag(project,"loopPreview");
        rebuilding=false;
        Refresh();
    }

    private async Task OpenProject()
    {
        var dialog=new OpenFileDialog { Filter="KinoCut projects (*.kino)|*.kino" };
        if (dialog.ShowDialog(this)!=true) return;
        Pause(); status.Text="Opening project…";
        var result=await api.Upload("api/project/open",dialog.FileName,false);
        var retained=media.Values.Where(item=>Flag(item,"library")||Flag(item,"pinned")).ToList();
        media.Clear(); library.Items.Clear(); AddMedia(retained);
        var restored=Rows(result,"media").ToList();
        AddMedia(restored); usedProjectMedia.Clear(); foreach (var item in restored) usedProjectMedia.Add(Text(item,"id"));
        var edit=(Row)result["project"]; ResetProject(edit);
        Seek(Number(edit,"playhead",0));
        status.Text=RequiresWebEditor() ? "Project opened. Use the WebView edition to render its text, Temporal Loom FX, or video fade curves." : "Project opened.";
    }

    private async Task SaveProject()
    {
        var dialog=new SaveFileDialog { Title="Save KinoCut project",Filter="KinoCut projects (*.kino)|*.kino",FileName=Text(project,"title") };
        if (dialog.ShowDialog(this)!=true) return;
        string name=Path.GetFileNameWithoutExtension(dialog.FileName);
        var edit=new Row(project);
        edit["title"]=name; edit["clips"]=video; edit["audioClips"]=audio; edit["playhead"]=time;
        edit["loopPreview"]=loop.IsChecked==true;
        edit["assets"]=media.Values.Where(item=>usedProjectMedia.Contains(Text(item,"id")) ||
            (!Flag(item,"library")&&!Flag(item,"pinned")) ||
            video.Concat(audio).Any(clip=>Text(clip,"asset")==Text(item,"id"))).Select(item=>Text(item,"id")).ToArray();
        status.Text="Packing project…";
        string id=Text(await api.Post("api/project/save",edit),"id");
        await api.Wait(id);
        await api.Download("download/"+id,dialog.FileName);
        project["title"]=name;
        status.Text="Saved "+Path.GetFileName(dialog.FileName)+".";
    }

    private bool RequiresWebEditor()
    {
        var curves=Get(project,"automation") as Row;
        return Rows(project,"overlays").Any() || video.Any(clip=>Get(clip,"fx") is Row) ||
            (curves!=null && Values(curves,"video").Any());
    }

    private Row PlaybackPlan()
    {
        var mix=Get(project,"trackMix") as Row ?? new Row();
        var gains=new Row();
        foreach (string lane in new[] {"video","audio"})
        {
            var settings=Get(mix,lane) as Row ?? new Row();
            gains[lane]=Flag(settings,"muted") ? 0 : Number(settings,"volume",100)/100;
        }
        return new Row { {"clips",video},{"audioClips",audio},{"mix",gains},{"automation",Get(project,"automation")??new Row()} };
    }

    private async Task Export()
    {
        if (Total<=0) { status.Text="Add media to the timeline first."; return; }
        if (RequiresWebEditor()) { status.Text="Open this project in the WebView edition to export its text, Loom FX, or video fades."; return; }
        var dialog=new SaveFileDialog { Title="Export MP4",Filter="MP4 video (*.mp4)|*.mp4",FileName=Text(project,"videoName") };
        if (dialog.ShowDialog(this)!=true) return;
        Pause();
        string name=Path.GetFileNameWithoutExtension(dialog.FileName);
        var plan=PlaybackPlan(); plan["size"]=project["size"]; plan["overlays"]=new object[0]; plan["name"]=name;
        status.Text="Rendering MP4…";
        string id=Text(await api.Post("api/export",plan),"id");
        await api.Wait(id,progress=>status.Text="Rendering MP4 · "+progress+"%");
        await api.Download("download/"+id,dialog.FileName);
        project["videoName"]=name;
        status.Text="Exported "+Path.GetFileName(dialog.FileName)+".";
    }

    private async Task TogglePlayback()
    {
        if (playing) { Pause(); return; }
        if (Total<=0) return;
        if (time>=Total-.01) Seek(0);
        status.Text="Preparing audio…";
        var request=PlaybackPlan();
        request["loop"]=loop.IsChecked==true;
        string id=Text(await api.Post("api/audio-preview",request),"id");
        await api.Wait(id);
        string path=await api.LocalFile("audio/"+id);
        try
        {
            auditionFile=new WaveFileReader(path);
            var format=auditionFile.WaveFormat;
            long bytes=(long)(time*format.AverageBytesPerSecond);
            auditionFile.Position=bytes-bytes%format.BlockAlign;
            audioOffset=auditionFile.CurrentTime.TotalSeconds;
            repeats=loop.IsChecked==true;
            using(var devices=new MMDeviceEnumerator())
                outputDevice=devices.GetDefaultAudioEndpoint(DataFlow.Render,Role.Multimedia);
            audition=new WasapiOut(outputDevice,AudioClientShareMode.Shared,true,220);
            audition.Init(new LoopSource(auditionFile,repeats));
            var player=audition;
            player.PlaybackStopped+=(sender,args) => {
                if (audition!=player) return;
                Pause();
                if(args.Exception!=null)status.Text=args.Exception.Message;
            };
            playing=true;
            audition.Play();clock.Start();status.Text="Playing";
        }
        catch { Pause(); throw; }
    }

    private void Pause()
    {
        playing=false; clock.Stop();
        var player=audition;audition=null;
        if(player!=null)player.Dispose();
        if(auditionFile!=null){auditionFile.Dispose();auditionFile=null;}
        if(outputDevice!=null){outputDevice.Dispose();outputDevice=null;}
        if (status.Text=="Playing") status.Text="";
    }

    private double Total { get { return Math.Max(video.Sum(clip=>Length(clip)),audio.Select(clip=>Number(clip,"at",0)+Length(clip)).DefaultIfEmpty(0).Max()); } }
    private static double Length(Row clip) { return (Number(clip,"end",0)-Number(clip,"start",0))/Number(clip,"speed",1); }
    private double Begin(Row clip) { return audio.Contains(clip) ? Number(clip,"at",0) : video.TakeWhile(other=>other!=clip).Sum(other=>Length(other)); }
    private double TimelineTime(double x) { return Math.Max(0,Math.Min(1,(x-76)/Math.Max(1,timeline.ActualWidth-86)))*Total; }

    private void Insert(string id,bool audioLane,double at)
    {
        Row item=media[id]; Pause();
        if ((audioLane&&!Flag(item,"audio")) || (!audioLane&&Text(item,"kind")=="audio"))
        { status.Text="Drop this file onto its matching lane."; return; }
        double length=Number(item,audioLane?"audioDuration":"duration",0);
        if (length<.033) return;
        var clip=new Row { {"asset",id},{"start",0},{"end",length},{"speed",1},{"crop",new[]{0,0,0,0}} };
        if (audioLane)
        {
            foreach (var prior in audio.OrderBy(Begin))
                if (at<Begin(prior)+Length(prior) && at+length>Begin(prior)) at=Begin(prior)+Length(prior);
            clip["at"]=at; audio.Add(clip);
        }
        else
        {
            int index=video.FindIndex(other=>at<Begin(other)+Length(other)/2);
            if (index<0) video.Add(clip); else video.Insert(index,clip);
        }
        selected=clip; Seek(Begin(clip)); Refresh();
    }

    private void Split()
    {
        if (selected==null) return;
        Pause();
        double rate=Number(selected,"speed",1), cut=Number(selected,"start",0)+(time-Begin(selected))*rate;
        if (cut-Number(selected,"start",0)<.02 || Number(selected,"end",0)-cut<.02)
        { status.Text="Move the playhead inside the selected clip."; return; }
        var right=new Row(selected); right["start"]=cut; selected["end"]=cut;
        var lane=audio.Contains(selected)?audio:video;
        if (lane==audio) right["at"]=time;
        lane.Insert(lane.IndexOf(selected)+1,right); selected=right; Seek(time); Refresh();
    }

    private void DeleteSelection()
    {
        if (selected==null) return;
        Pause(); if (!video.Remove(selected)) audio.Remove(selected);
        selected=null; Seek(time); Refresh();
    }

    private void ApplyClip()
    {
        if (selected==null) return;
        var item=media[Text(selected,"asset")];
        double lo,hi,rate;
        bool isAudio=audio.Contains(selected);
        if (!double.TryParse(sourceIn.Text,NumberStyles.Float,Invariant,out lo) ||
            !double.TryParse(sourceOut.Text,NumberStyles.Float,Invariant,out hi) ||
            !double.TryParse(speed.Text,NumberStyles.Float,Invariant,out rate) || double.IsNaN(lo+hi+rate) ||
            lo<0 || hi-lo<.02 || hi>Number(item,isAudio?"audioDuration":"duration",0) || rate<.1 || rate>8)
        { status.Text="Enter a valid clip range and a speed from 0.1× to 8×."; return; }
        if (isAudio && audio.Any(clip=>clip!=selected && Begin(clip)<Begin(selected)+hi-lo-.00001 &&
            Begin(clip)+Length(clip)>Begin(selected)+.00001)) { status.Text="Audio clips cannot overlap."; return; }
        Pause(); selected["start"]=lo; selected["end"]=hi; selected["speed"]=isAudio?1:rate;
        if (!isAudio) selected["stretch"]=stretch.IsChecked==true;
        Seek(Math.Max(Begin(selected),Math.Min(time,Begin(selected)+Length(selected)))); Refresh();
    }

    private void Refresh()
    {
        selection.Text=selected==null?"Select a clip":Text(media[Text(selected,"asset")],"name");
        sourceIn.IsEnabled=sourceOut.IsEnabled=selected!=null;
        speed.IsEnabled=stretch.IsEnabled=selected!=null&&!audio.Contains(selected);
        sourceIn.Text=selected==null?"":Number(selected,"start",0).ToString("0.#####",Invariant);
        sourceOut.Text=selected==null?"":Number(selected,"end",0).ToString("0.#####",Invariant);
        speed.Text=selected==null?"1":Number(selected,"speed",1).ToString("0.##",Invariant);
        stretch.IsChecked=selected!=null&&Flag(selected,"stretch");
        timeline.InvalidateVisual();
    }

    private void Seek(double position)
    {
        time=Math.Max(0,Math.Min(position,Total));
        UpdateVideo(); timeline.InvalidateVisual();
    }

    private async void UpdateVideo()
    {
        double at=0;
        Row clip=null;
        foreach (var candidate in video)
        {
            if (time<at+Length(candidate) || (time==Total && candidate==video.Last() && time<=at+Length(candidate)))
            { clip=candidate; break; }
            at+=Length(candidate);
        }
        visibleClip=clip; visibleStart=at;
        if (clip==null)
        {
            if (loadedAsset!=null) { previewVersion++; loadedAsset=null; previewPath=null; mediaOpened=false; preview.Frame=null; }
            preview.InvalidateVisual(); return;
        }
        double rate=Number(clip,"speed",1);
        desiredSourceTime=Math.Max(Number(clip,"start",0),Math.Min(Number(clip,"end",0)-.001,Number(clip,"start",0)+(time-visibleStart)*rate));
        string id=Text(clip,"asset");
        if (loadedAsset!=id)
        {
            int version=++previewVersion; loadedAsset=id; mediaOpened=false; previewPath=null; shownFrame=-1;
            try
            {
                var result=await api.PostEmpty("api/preview/"+id);
                string job=Text(result,"id"); if (job.Length>0) await api.Wait(job);
                string path=await api.LocalFile("media/"+id);
                if (version!=previewVersion) return;
                previewPath=path;
            }
            catch (Exception error) { if (version==previewVersion) { loadedAsset=null; status.Text=error.GetBaseException().Message; } }
        }
        preview.SetClip(clip,Formats[Math.Max(0,format.SelectedIndex)]);
        DecodePreviewFrame();
    }

    private async void DecodePreviewFrame()
    {
        if (decoding || previewPath==null || visibleClip==null) return;
        int frame=(int)Math.Floor(desiredSourceTime*30),version=previewVersion;
        if(frame==shownFrame)return;
        var item=media[loadedAsset];
        double sourceWidth=Number(item,"width",0),sourceHeight=Number(item,"height",0);
        if(sourceWidth<=0||sourceHeight<=0)return;
        double scale=Math.Min(1,640/Math.Max(sourceWidth,sourceHeight));
        int width=Math.Max(2,(int)Math.Round(sourceWidth*scale/2)*2);
        int height=Math.Max(2,(int)Math.Round(sourceHeight*scale/2)*2);
        string path=previewPath;
        double at=desiredSourceTime;
        decoding=true;
        try
        {
            byte[] pixels=await Task.Run(() => {
                var buffer=new byte[width*height*3];
                var info=new ProcessStartInfo(ffmpeg,"-v error -nostdin -threads 2 -ss "+at.ToString("0.000000",Invariant)+
                    " -i \""+path+"\" -an -vf scale="+width+":"+height+
                    " -frames:v 1 -pix_fmt bgr24 -f rawvideo -threads 1 -")
                    {UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true};
                using(var process=Process.Start(info))
                {
                    int used=0;
                    while(used<buffer.Length)
                    {
                        int read=process.StandardOutput.BaseStream.Read(buffer,used,buffer.Length-used);
                        if(read==0)break;
                        used+=read;
                    }
                    process.WaitForExit();
                    return used==buffer.Length && process.ExitCode==0 ? buffer : null;
                }
            });
            if(version==previewVersion)
            {
                shownFrame=frame;
                if(pixels!=null)
                {
                    preview.Frame=BitmapSource.Create(width,height,96,96,PixelFormats.Bgr24,null,pixels,width*3);
                    mediaOpened=true;
                    preview.InvalidateVisual();
                }
                else if(!mediaOpened) status.Text="No video frame is available at this position.";
            }
        }
        catch(Exception error) { if(version==previewVersion)status.Text=error.Message; }
        finally
        {
            decoding=false;
            if(!playing && previewPath!=null && (version!=previewVersion || (int)Math.Floor(desiredSourceTime*30)!=frame))
                DecodePreviewFrame();
        }
    }

    private static object Get(Row row,string key) { object value; return row.TryGetValue(key,out value)?value:null; }
    private static string Text(Row row,string key) { return Convert.ToString(Get(row,key),Invariant)??""; }
    private static double Number(Row row,string key,double fallback) { var value=Get(row,key); return value==null?fallback:Convert.ToDouble(value,Invariant); }
    private static bool Flag(Row row,string key) { return Equals(Get(row,key),true); }
    private static IEnumerable<object> Values(Row row,string key) { return (Get(row,key) as IEnumerable ?? new object[0]).Cast<object>(); }
    private static IEnumerable<Row> Rows(Row row,string key) { return Values(row,key).OfType<Row>(); }

    private sealed class VideoSurface : FrameworkElement
    {
        internal BitmapSource Frame;
        private Row clip;
        private int[] frame=Formats[0];
        internal void SetClip(Row value,int[] size) { clip=value;frame=size;InvalidateVisual(); }
        protected override void OnRender(DrawingContext dc)
        {
            var area=new Rect(RenderSize); dc.DrawRectangle(Brushes.Black,null,area);
            if (clip==null || Frame==null) return;
            double frameScale=Math.Min(ActualWidth/frame[0],ActualHeight/frame[1]);
            var output=new Rect((ActualWidth-frame[0]*frameScale)/2,(ActualHeight-frame[1]*frameScale)/2,frame[0]*frameScale,frame[1]*frameScale);
            double[] crop=Values(clip,"crop").Select(Convert.ToDouble).ToArray();
            if(crop.Length!=4) crop=new double[4];
            double w=Frame.PixelWidth*(1-crop[0]-crop[2]), h=Frame.PixelHeight*(1-crop[1]-crop[3]);
            if (w<=0 || h<=0) return;
            double scale=Math.Min(output.Width/w,output.Height/h);
            double sx=Flag(clip,"stretch")?output.Width/w:scale,sy=Flag(clip,"stretch")?output.Height/h:scale;
            var region=new Rect(output.X+(output.Width-w*sx)/2,output.Y+(output.Height-h*sy)/2,w*sx,h*sy);
            dc.PushClip(new RectangleGeometry(region));
            dc.DrawImage(Frame,new Rect(region.X-Frame.PixelWidth*crop[0]*sx,region.Y-Frame.PixelHeight*crop[1]*sy,Frame.PixelWidth*sx,Frame.PixelHeight*sy));
            dc.Pop();
        }
    }

    private sealed class NativeTimeline : FrameworkElement
    {
        private readonly NativeEditor app;
        private static readonly Brush VideoColor=new SolidColorBrush(Color.FromRgb(64,53,83));
        private static readonly Brush AudioColor=new SolidColorBrush(Color.FromRgb(40,67,70));
        internal NativeTimeline(NativeEditor app) { this.app=app; }
        protected override void OnMouseLeftButtonDown(MouseButtonEventArgs args)
        {
            if (app.busy) return;
            Focus(); app.Pause();
            var point=args.GetPosition(this); double at=app.TimelineTime(point.X);
            if (point.Y>=39)
                app.selected=(point.Y>=83?app.audio:app.video).FirstOrDefault(clip=>at>=app.Begin(clip)&&at<app.Begin(clip)+Length(clip));
            app.Seek(at); app.Refresh();
        }
        protected override void OnRender(DrawingContext dc)
        {
            dc.DrawRectangle(Panel,null,new Rect(RenderSize));
            double total=app.Total, width=Math.Max(1,ActualWidth-86), scale=total>0?width/total:0;
            DrawLabel(dc,"Video",10,54,Ink); DrawLabel(dc,"Audio",10,97,Ink);
            for(int i=0;i<=8;i++)
            {
                double x=76+width*i/8;
                dc.DrawLine(new Pen(Page,1),new Point(x,30),new Point(x,123));
                if(i<8) DrawLabel(dc,TimeSpan.FromSeconds(total*i/8).ToString(@"hh\:mm\:ss"),x+4,9,Ink);
            }
            foreach(var lane in new[]{app.video,app.audio})
            foreach(var clip in lane)
            {
                double x=76+app.Begin(clip)*scale, y=lane==app.video?39:83, w=Math.Max(2,Length(clip)*scale-2);
                var bounds=new Rect(x,y,w,38);
                dc.DrawRoundedRectangle(lane==app.video?VideoColor:AudioColor,new Pen(clip==app.selected?Violet:Page,1.5),bounds,4,4);
                dc.PushClip(new RectangleGeometry(bounds));
                DrawLabel(dc,Text(app.media[Text(clip,"asset")],"name"),x+7,y+11,Ink);
                dc.Pop();
            }
            dc.DrawLine(new Pen(Violet,1.5),new Point(76+app.time*scale,26),new Point(76+app.time*scale,128));
        }
        private void DrawLabel(DrawingContext dc,string label,double x,double y,Brush ink)
        {
            dc.DrawText(new FormattedText(label,Invariant,FlowDirection.LeftToRight,new Typeface("Segoe UI"),12,ink,VisualTreeHelper.GetDpi(this).PixelsPerDip),new Point(x,y));
        }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        Uri origin;
        if (args.Length!=2 || !Uri.TryCreate(args[0],UriKind.Absolute,out origin) ||
            origin.Scheme!="http" || origin.Host!="127.0.0.1" || Console.ReadLine()!="start") return;
        string install=Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar)).FullName;
        new Application { ShutdownMode=ShutdownMode.OnMainWindowClose }.Run(new NativeEditor(origin,Path.Combine(install,"ffmpeg.exe")));
    }

    private sealed class LoopSource : IWaveProvider
    {
        private readonly WaveFileReader reader;
        private readonly bool repeat;
        internal LoopSource(WaveFileReader reader,bool repeat){this.reader=reader;this.repeat=repeat;}
        public WaveFormat WaveFormat { get { return reader.WaveFormat; } }
        public int Read(byte[] buffer,int offset,int count)
        {
            int used=0;
            while(used<count)
            {
                int read=reader.Read(buffer,offset+used,count-used);
                if(read==0)
                {
                    if(!repeat||reader.Position==0)break;
                    reader.Position=0;
                }
                used+=read;
            }
            return used;
        }
    }
}

internal sealed class NativeApi : IDisposable
{
    private readonly HttpClient client;
    private readonly JavaScriptSerializer json=new JavaScriptSerializer { MaxJsonLength=32*1024*1024 };
    internal string Token;
    internal NativeApi(Uri address)
    {
        client=new HttpClient(new HttpClientHandler { UseProxy=false,AllowAutoRedirect=false });
        client.BaseAddress=address; client.Timeout=TimeSpan.FromHours(2);
        client.DefaultRequestHeaders.ConnectionClose=true;
    }
    internal Task<Row> Get(string path) { return Request(HttpMethod.Get,path,null); }
    internal Task<Row> PostEmpty(string path) { return Request(HttpMethod.Post,path,new ByteArrayContent(new byte[0])); }
    internal Task<Row> Post(string path,Row data) { return Request(HttpMethod.Post,path,new StringContent(json.Serialize(data),Encoding.UTF8,"application/json")); }
    internal async Task<Row> Upload(string path,string file,bool media)
    {
        using(var stream=File.OpenRead(file))
        using(var payload=new StreamContent(stream))
        {
            if (media) payload.Headers.Add("X-Media-Name",Uri.EscapeDataString(Path.GetFileName(file)));
            return await Request(HttpMethod.Post,path,payload);
        }
    }
    private async Task<Row> Request(HttpMethod method,string path,HttpContent payload)
    {
        using (var request=new HttpRequestMessage(method,path) { Content=payload })
        {
            if (Token!=null) request.Headers.Add("X-Editor-Token",Token);
            using (var reply=await client.SendAsync(request))
            {
                var data=json.Deserialize<Row>(await reply.Content.ReadAsStringAsync());
                if (!reply.IsSuccessStatusCode) throw new IOException(Convert.ToString(data["error"]));
                return data;
            }
        }
    }
    internal async Task Wait(string job,Action<string> update=null)
    {
        while(true)
        {
            var state=await Get("api/jobs/"+job);
            string status=Convert.ToString(state["state"]);
            if (status=="done") return;
            if (status=="error") throw new IOException(Convert.ToString(state["error"]));
            if (update!=null && state.ContainsKey("progress")) update(Convert.ToString(state["progress"]));
            await Task.Delay(150);
        }
    }
    internal async Task Download(string path,string destination)
    {
        string temp=Path.Combine(Path.GetDirectoryName(destination),".kinocut-"+Guid.NewGuid().ToString("N"));
        try
        {
            string local=await LocalFile(path);
            using (var source=File.OpenRead(local))
            using (var target=File.Create(temp))
            {
                await source.CopyToAsync(target);
            }
            if (File.Exists(destination)) File.Replace(temp,destination,null);
            else File.Move(temp,destination);
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }
    internal async Task<string> LocalFile(string path)
    {
        return (string)(await Get("api/native-file/"+path))["path"];
    }
    public void Dispose() { client.Dispose(); }
}

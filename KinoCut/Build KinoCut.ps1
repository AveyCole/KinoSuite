param(
    [string]$FFmpegRoot = $env:KINOCUT_FFMPEG_ROOT,
    [string]$WebViewSdk = $env:KINOCUT_WEBVIEW_SDK,
    [string]$AudioSdk = $env:KINOCUT_AUDIO_SDK,
    [string]$Python = 'python',
    [string]$Output = $PSScriptRoot,
    [switch]$Native
)
$ErrorActionPreference = 'Stop'
$bundledVendors = Join-Path $PSScriptRoot 'vendor/windows'
if (!$FFmpegRoot) { $FFmpegRoot = "$bundledVendors/ffmpeg" }
if (!$WebViewSdk) { $WebViewSdk = "$bundledVendors/webview2" }
if (!$AudioSdk) { $AudioSdk = "$bundledVendors/audio" }
foreach ($tool in 'ffmpeg','ffprobe') {
    if (!(Test-Path -LiteralPath "$FFmpegRoot/bin/$tool.exe")) {
        throw "Set -FFmpegRoot to an FFmpeg build folder containing bin/ffmpeg.exe and bin/ffprobe.exe."
    }
}
$stage = Join-Path $env:TEMP ("kinocut-build-" + [guid]::NewGuid().ToString('N'))
$window = Join-Path $stage 'window'
New-Item -ItemType Directory -Path $window -Force | Out-Null
$wv = "$WebViewSdk/lib/net462"
$libs = @("$AudioSdk/NAudio.Core.dll","$AudioSdk/NAudio.Wasapi.dll")
if (!$Native) {
    $libs += @("$wv/Microsoft.Web.WebView2.Core.dll","$wv/Microsoft.Web.WebView2.WinForms.dll")
}
$refs = 'C:/Program Files (x86)/Reference Assemblies/Microsoft/Framework/.NETFramework/v4.7.2'
$compiler = "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe"
$framework = @('mscorlib','System','System.Core','System.Drawing','System.Windows.Forms','System.Web.Extensions')
$audioSource = Join-Path $PSScriptRoot 'AudioPreview.cs'
$references = @($framework | ForEach-Object { "/reference:$refs/$_.dll" }) + @($libs | ForEach-Object { "/reference:$_" })
$hostSource = Join-Path $PSScriptRoot 'KinoCutWindow.cs'
$phoneSource = Join-Path $PSScriptRoot 'PhoneRelay.cs'
$relaySource = Join-Path $PSScriptRoot 'RelayClient.cs'
$pairingSource = Join-Path $PSScriptRoot 'RelayPairing.cs'
$hostOutput = Join-Path $window 'KinoCutWindow.exe'
$icon = Join-Path $PSScriptRoot "KinoCut.ico"
if ($Native) {
    $hostOutput = Join-Path $window 'KinoCutNative.exe'
    $nativeSource = Join-Path $PSScriptRoot 'KinoCutNative.cs'
    $wpf = @('System.Xaml','WindowsBase','PresentationCore','PresentationFramework','System.Net.Http' | ForEach-Object { "/reference:$refs/$_.dll" })
    & $compiler /nologo "/win32icon:$icon" /noconfig /nostdlib /langversion:5 /platform:x64 /target:winexe /optimize "/out:$hostOutput" @references @wpf "/reference:$refs/Facades/netstandard.dll" $nativeSource
} else {
    & $compiler /nologo "/win32icon:$icon" /noconfig /nostdlib /langversion:5 /platform:x64 /target:winexe /optimize "/out:$hostOutput" @references "/reference:$refs/Facades/netstandard.dll" $hostSource $audioSource $phoneSource $relaySource $pairingSource
}
if ($LASTEXITCODE -ne 0) { throw "KinoCut's Windows host could not be compiled." }
Copy-Item -LiteralPath $libs -Destination $window
if (!$Native) {
    Copy-Item -LiteralPath "$WebViewSdk/runtimes/win-x64/native/WebView2Loader.dll" -Destination $window
}

$assets = @('index.html','preview-window.html','kinocut.png','grain.png','editor.css','editor.js','sequence-genie.js','audition.js','excavator.js','projects.js','phone.js','loom-editor.js','loom-extra.js','loom-organic.js',
    'loom-rack.js','loom-transitions.js','loom-variants.js','type-fonts','type-licenses')
$options = foreach ($asset in $assets) {
    $destination = if ($asset.StartsWith('type-')) { $asset } else { '.' }
    '--add-data'
    "$PSScriptRoot/$asset;$destination"
}
$name = 'KinoCut'
$webLicenses = @('--add-data',"$WebViewSdk/LICENSE.txt;legal/webview2",'--add-data',"$WebViewSdk/NOTICE.txt;legal/webview2")
$youtubeTools = @()
if ($Native) { $name = 'KinoCut Native Preview'; $options = @(); $webLicenses = @() }
else {
    & $Python -c "import cv2; assert hasattr(cv2, 'CascadeClassifier')"
    if ($LASTEXITCODE -ne 0) { throw 'Install opencv-python-headless==4.13.0.92 before building face detection.' }
    $youtubeCache = if (Test-Path -LiteralPath "$bundledVendors/YouTube") {
        "$bundledVendors/YouTube"
    } else {
        Join-Path $env:LOCALAPPDATA 'KinoCut/BuildTools/YouTube'
    }
    $youtubeRoot = & "$PSScriptRoot/Get KinoCut YouTube Tools.ps1" $youtubeCache
    $youtubeTools = @('--add-data',"$youtubeRoot/yt-dlp.exe;downloader",
        '--add-data',"$youtubeRoot/deno.exe;downloader",
        '--add-data',"$youtubeRoot/licenses;legal/youtube")
    $whisperCache = if (Test-Path -LiteralPath "$bundledVendors/Whisper") {
        "$bundledVendors/Whisper"
    } else {
        Join-Path $env:LOCALAPPDATA 'KinoCut/BuildTools/Whisper'
    }
    $whisperRoot = & "$PSScriptRoot/Get KinoCut Whisper.ps1" $whisperCache
    foreach ($file in 'whisper-cli.exe','whisper.dll','ggml.dll','ggml-base.dll','ggml-cpu.dll') {
        $youtubeTools += @('--add-data',"$whisperRoot/Release/$file;whisper")
    }
    $youtubeTools += @('--add-data',"$whisperRoot/ggml-tiny.en.bin;whisper",'--add-data',"$whisperRoot/LICENSE.txt;legal/whisper")
    $alignRoot = & "$PSScriptRoot/Get KinoCut Word Alignment.ps1" (Join-Path $env:LOCALAPPDATA 'KinoCut/BuildTools/WordAlignment')
    & $Python -c "import onnxruntime"
    if ($LASTEXITCODE -ne 0) { throw 'Install requirements-windows-build.txt before packaging word alignment.' }
    $youtubeTools += @('--add-data',"$alignRoot;word-alignment",'--collect-data','cv2')
}
$package = @('--noconfirm','--onefile','--windowed','--noupx','--name',$name,
    '--icon',$icon,'--distpath',$Output,'--workpath',"$stage/work",'--specpath',$stage,
    '--add-data',"$window;window",
    '--add-binary',"$FFmpegRoot/bin/ffmpeg.exe;.",'--add-binary',"$FFmpegRoot/bin/ffprobe.exe;.",
    '--add-data',"$FFmpegRoot/LICENSE;legal",'--add-data',"$FFmpegRoot/README.txt;legal",
    '--add-data',"$AudioSdk/NAudio.LICENSE.txt;legal/naudio") + $webLicenses
& $Python -m PyInstaller @package @options @youtubeTools "$PSScriptRoot/editor.py"
if ($LASTEXITCODE -ne 0) { throw "KinoCut could not be packaged." }


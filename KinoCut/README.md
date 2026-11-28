# KinoCut for Windows

KinoCut is KinoSuite's non-linear video editor. This directory includes the
editor, its Windows host, Phone panel, assets, and standalone build scripts.
The [KinoSuite release](https://github.com/AveyCole/KinoSuite/releases/latest)
includes the prebuilt `KinoCut.exe`.

## Build

Use 64-bit Windows, Python 3.10 or later, PowerShell 7, and the .NET Framework
4.7.2 Developer Pack. Install the Python build dependencies from the suite root.

```powershell
python -m pip install -r KinoCut/requirements-windows-build.txt
```

Stage the following Windows x64 dependencies. Set the corresponding environment
variable to use a different directory.

| Default directory | Override | Required files |
| --- | --- | --- |
| `KinoCut/vendor/windows/ffmpeg` | `KINOCUT_FFMPEG_ROOT` | FFmpeg Windows Essentials build with `bin/ffmpeg.exe`, `bin/ffprobe.exe`, `LICENSE` and `README.txt` |
| `KinoCut/vendor/windows/webview2` | `KINOCUT_WEBVIEW_SDK` | Extracted Microsoft.Web.WebView2 1.0.3595.46 NuGet package |
| `KinoCut/vendor/windows/audio` | `KINOCUT_AUDIO_SDK` | NAudio 2.2.1 `NAudio.Core.dll`, `NAudio.Wasapi.dll` and the NAudio license as `NAudio.LICENSE.txt` |

Run `python build_releases.py kinocut` from the suite root. The builder caches
the downloader and offline speech models, then writes `release_assets/KinoCut.exe`
and updates `release_assets/SHA256SUMS.txt`. Place the EXE next to
`KinoSuite.exe` to launch it from the Hub. The editor uses the Windows WebView2
Runtime.

For source development, put FFmpeg and FFprobe on PATH and run
`python KinoCut/editor.py` from the suite root.

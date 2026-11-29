# KinoSuite — Unified Creative Studio Platform

**KinoSuite** is an integrated suite of sleek, deep-slate desktop creative applications unified under the **KinoSuite Hub** launcher, Universal File Router, process monitor, and cross-app studio workflows.

## Included Applications

| Badge | Application | Category | Highlights |
| :---: | :--- | :--- | :--- |
| **`Kc`** | [**KinoCut**](KinoCut/) | Video & Motion | Non-linear video editing, timeline compositing, color grading & motion export |
| **`Ks`** | **KinoShop** | Photo & Raster | Non-destructive raster editing, layers, smart filters, brushes & export |
| **`Kd`** | **KinoDraw** | Vector & Graphics | Precision Bezier vector illustration, artboards, typography, image trace & SVG |
| **`Kw`** | **KinoWave** | Audio & Mastering | 32-bit float multitrack audio studio, 46+ DSP FX, spectrogram, MIDI & VST3/VST2 host |
| **`Kf`** | **KinoFill** | PDF & Documents | PDF editing, interactive form filling, e-signatures, OCR, redaction & merging |
| **`Kdo`** | [**KinoDoc**](KinoDoc/) | Documents | Word-style word processor |
| **`Ksh`** | [**KinoSheet**](KinoSheet/) | Spreadsheets | Spreadsheet with 267 functions, Solver, pivots, Power Query & `.xlsx` round-trip |
| **`Kp`** | [**KinoPoint**](KinoPoint/) | Presentations | Slide presentation app |
| **`Km`** | [**KinoMotion**](KinoMotion/) | Video & Motion | Motion graphics studio |
| **`Kco`** | [**KinoComic**](KinoComic/) | Comics | Comic & manga page maker |
| **`Kpo`** | [**KinoPose**](KinoPose/) | 3D & Posing | Poser-style posing studio with an on-disk content library |

## Prebuilt Windows Downloads (No Python Required)

Download from [**GitHub Releases**](https://github.com/AveyCole/KinoSuite/releases/latest):

1. **`KinoSuite-v1.1.0-Windows.zip`**: the KinoSuite Hub plus KinoCut, KinoShop, KinoDraw, KinoWave, KinoFill and KinoPortal.
2. Any of the web apps you want, one zip each, with the WebView2 runtime included:
   `KinoSuite-v1.1.0-KinoComic.zip`, `-KinoDoc.zip`, `-KinoMotion.zip`, `-KinoPoint.zip`, `-KinoPose.zip`, `-KinoSheet.zip`.
3. Extract every zip into the same place. They all unpack into one `KinoSuite` folder.
4. Run `KinoSuite\KinoSuite.exe`. The hub lists every app you extracted.

No Python install is needed.

### WebView2 apps (KinoDoc, KinoSheet, KinoPoint, KinoMotion, KinoComic, KinoPose)

These are native Windows apps built on WebView2 — no Python required. Unzip the
app's folder anywhere and double-click its `Kino*.exe`. They need .NET Framework
4.7.2+ (built into Windows 10/11) and the WebView2 Runtime (bundled, or the one
already on your PC). See each app's `README.md` and `RUN-ME.txt` for details.

## Quick Start (From Source)

```powershell
# Install core dependencies
pip install PySide6 numpy Pillow sounddevice

# Launch the unified KinoSuite Hub
python main.py
```

Or launch any studio directly:

```powershell
python KinoShop/main.py
python KinoDraw/main.py
python KinoWave/main.py
python KinoFill/main.py
```

### Build KinoCut for Windows

KinoCut uses a dedicated Windows host and bundles the editor, codecs, and
offline transcription tools. Set up the [KinoCut build dependencies](KinoCut/README.md)
and run `python build_releases.py kinocut` to produce `release_assets/KinoCut.exe`.

### Build Native Windows `.exe` Launchers

Each app (and the Hub itself) includes a lightweight `.NET` launcher builder (`build_launcher.ps1`) that generates its custom multi-resolution `.ico` badge and compiles a native Windows `.exe`:

```powershell
.\build_launcher.ps1
```

## Verification Tests

```powershell
python tests/test_kinosuite.py
```

## Phone transfers with KinoPortal

Install the bundled `KinoPortal.apk` on Android and open **KinoPortal** from the
KinoSuite Hub. In the phone app, start sharing a folder or tap **Send files**.
You can also choose **Send to KinoSuite** from the Android share sheet. Paste
the phone's pairing link into the Windows receiver.

Browse the shared folder or select **Phone queue**. Select files and click
**Open in KinoSuite**. If several apps can use a file, choose the destination.
Photos can become editable images or vector tracing references.
Videos and audio can go to KinoCut's media library, audio and MIDI to KinoWave,
and PDFs to KinoFill.

**Pull files…** on the phone queue saves to **Portal Inbox**, which the Hub can
open. Downloads are acknowledged after the file is saved, and reconnecting
does not pull previously acknowledged files. Opening in an editor is optional.

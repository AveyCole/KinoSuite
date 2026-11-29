# KinoMotion — standalone Windows build (INTEGRATION.md)

For the agent folding these apps into the full KinoSuite hub. KinoMotion is
Motion graphics studio. Parity: 39/8/0 of 47 implemented/part/missing (see the
in-app Parity panel). Version 1.0.0, built 2026-11-28.

## How to launch

- Double-click `KinoMotion.exe`. No installer, no build step, no PowerShell,
  no SDK, no arguments needed. Portable folder — copy it anywhere.
- Command-line arguments (all optional):
  - Common: none. The exe takes no file argument in this build; open
    files from inside the app.

- Environment overrides: `KINOMOTION_APP_DIR` (app folder, for dev),
  `KINOMOTION_DATA_ROOT` (user data root).

## Files it needs next to it

Everything in this folder travels together; the exe alone does not work:

- `KinoMotion.exe` + `Microsoft.Web.WebView2.Core.dll`,
  `Microsoft.Web.WebView2.WinForms.dll`, `WebView2Loader.dll`
  (WebView2 1.0.3595.46) — must sit next to the exe.
- `app/index.html` — the app. Served to WebView2 through the virtual
  host `https://kinomotion.local/` mapped onto `app/`; there is no server,
  no localhost port, no internet. External navigation and external
  resources are blocked (403) by the host; `https:` links open in the
  default browser.
- `webview2-runtime/` — the bundled Fixed Version runtime (see below).
- `INTEGRATION.md` (this file), `RUN-ME.txt`, `README.md`,
  `legal/webview2/` (LICENSE.txt, NOTICE.txt).

- Source of the host: `src/KinoMotionWindow.cs` in the kinosuite-windows
  project (kept outside this zip with the build script). Rebuild on
  Windows with `Build.ps1 -App KinoMotion` (csc.exe, .NET Framework 4.7.2
  Developer Pack, WebView2 SDK 1.0.3595.46 — see that script).

## What changed vs the web app (packaging only)

- `app/index.html` is a copy of the web build
  (source SHA-256 `3d678e27bbf5630bbb46b4e323dd10b447d36f5687dd9125e62433a6ce357f4e`, staged copy SHA-256 `6b89548d8277a0ad6f15a539babea5811c5d0058f186494c671606b94f7f117c`,
  197196 bytes).
- KinoMotion only: the `window.__KM` debug/test handle was stripped
  from the staged copy (it was used by headless verification only;
  nothing in the app references it). The source file is untouched.
- The host injects a small script before page load
  (`AddScriptToExecuteOnDocumentCreatedAsync`) only to pass the LAN
  co-edit URL into the page — see Co-editing below. No other app code
  was modified.
- The host itself is SHA-256 `99b8aa7c2f3289d985695e8adc92115b3977c62c795ae0919527a78cdfb9bd6e` (`KinoMotion.exe`, PE32+ GUI x64,
  Mono-compiled, unsigned — SmartScreen is expected on first launch).

## WebView2 — bundled Fixed Version (not Evergreen)

- The `webview2-runtime/` folder is the Microsoft Fixed Version
  WebView2 Runtime **158.0.4370.45 (x64)**, the same trimmed runtime the
  KinoBlend standalone ships (non-en-US locales, Widevine DRM and
  Copilot files removed — this app plays no DRM video and never opens
  the Copilot sidebar). The host uses it whenever the folder sits next
  to the exe (`CoreWebView2Environment.CreateAsync(browserExecutableFolder, …)`).
- Consequence for Austin's PC: **no Edge and no separate WebView2
  install is needed**; the app runs on a bare Windows 10/11 machine.
  Cost: the runtime dominates the download (~777 MB on disk, ~365 MB
  in this zip). If the folder is deleted or damaged, the host falls
  back to the machine's Evergreen runtime (preinstalled on Windows 11
  and most Windows 10 PCs); only if neither exists does the app show
  an error instead of starting.
- .NET Framework 4.7.2+ is still borrowed from Windows (built into
  Windows 10/11) — that is the only thing not in this folder.

## Where its data / settings live

- User data: `%USERPROFILE%\Documents\KinoMotion\`
  (Projects created on first run).
  This is where the user should keep their files; it survives
  replacing the app folder.
- App settings / localStorage / IndexedDB (if the app uses them) live
  in the WebView2 profile at
  `%LOCALAPPDATA%\KinoMotion\WebView2` — per-app, so the four apps do not
  share storage. Deleting it resets the app to defaults.
- No registry writes, no files outside those two locations (plus the
  co-editing relay files noted below).

## Co-editing

None — this app is single-user in this build. No relay, no LAN
listener, no extra ports.

## Host bridge (for the hub)

The host answers `chrome.webview.postMessage` messages (the page does
not currently use this except as documented above; the hub can adopt it):

- `nativeInfo` → `{appName, version, appRoot, dataRoot, …}` (includes
  the live LAN/relay URL when one is running).
- `openFile` / `saveFile` → native Win32 file dialogs (text or base64).
- `revealInExplorer`, `externalLink` (https only).
- Exports started by the page (anchor downloads) are routed through a
  native Save dialog by the host's `DownloadStarting` handler.

## Verification status — read before trusting the build

- The C# host compiles with Mono `mcs` on Linux and the exe is a valid
  PE32+ GUI x64 binary (checked by parsing the PE header). The host
  was NOT compiled with `csc.exe` on Windows and has NOT been run on a
  real Windows PC — the first Windows run is still the verification
  step. The WebView2 virtual-host mapping and the `DownloadStarting` →
  Save dialog flow are the same APIs the KinoBlend/KinoPose hosts use.
- Wine is present on this Linux VM but only 64-bit (`wine32` missing),
  and Wine cannot run a real WebView2 runtime, so no launch smoke test
  was possible here beyond the PE check. A Wine launch attempt was made
  and is reported separately; do not treat it as a Windows test.
- The bundled runtime is the same trimmed Fixed Version runtime the
  KinoBlend standalone ships; the trims (locales, Widevine, Copilot)
  are unproven on real Windows for these apps until first run.
- Exes are unsigned: expect a SmartScreen warning on first launch
  ("More info" → "Run anyway"). No installer/MSI, no auto-update,
  no code signing yet.

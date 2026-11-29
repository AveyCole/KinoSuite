# KinoDoc — standalone Windows build (INTEGRATION.md)

For the agent folding these apps into the full KinoSuite hub. KinoDoc is
Word-style word processor. Parity: 36/3/0 of 39 implemented/part/missing (see the
in-app Parity panel). Version 1.0.0, built 2026-11-28.
New in this build: Freeform drawing (Insert → Drawing: pen/line/rect/ellipse/arrow/eraser, saved as SVG, embedded as a PNG image in .docx), offline dictionary spellcheck (~10,000-word list + your added words, with suggestions), per-page numbers (paginated print/PDF footers + real PAGE field in .docx), per-change track-changes review, named version history (up to 10 snapshots in the .json file), and a 344-rule grammar checker with style checks (passive voice, long sentences/paragraphs, repeated words, weak intensifiers). Fonts: 103 families in the picker — 84 Google fonts embedded offline (latin subset, woff2, weight 400 only, so bold/italic are synthesised by the browser) + 19 system fonts, zero external font requests; verified offline in headless Chromium with network blocked (84/84 document.fonts.check + 84/84 canvas-width tests). Verified headlessly in Chromium (52/52 + 11/11 checks); still not run on a real Windows PC.

## How to launch

- Double-click `KinoDoc.exe`. No installer, no build step, no PowerShell,
  no SDK, no arguments needed. Portable folder — copy it anywhere.
- Command-line arguments (all optional):
  - Common: none. The exe takes no file argument in this build; open
    files from inside the app.
  - `--lan-port N` — co-edit relay port (default 17831).
  - `--no-lan` — do not start the co-edit relay (same-machine tabs only).

- Environment overrides: `KINODOC_APP_DIR` (app folder, for dev),
  `KINODOC_DATA_ROOT` (user data root).
- `KINODOC_LAN_PORT` (relay port).

## Files it needs next to it

Everything in this folder travels together; the exe alone does not work:

- `KinoDoc.exe` + `Microsoft.Web.WebView2.Core.dll`,
  `Microsoft.Web.WebView2.WinForms.dll`, `WebView2Loader.dll`
  (WebView2 1.0.3595.46) — must sit next to the exe.
- `app/index.html` — the app. Served to WebView2 through the virtual
  host `https://kinodoc.local/` mapped onto `app/`; there is no server,
  no localhost port, no internet. External navigation and external
  resources are blocked (403) by the host; `https:` links open in the
  default browser.
- `webview2-runtime/` — the bundled Fixed Version runtime (see below).
- `INTEGRATION.md` (this file), `RUN-ME.txt`, `README.md`,
  `legal/webview2/` (LICENSE.txt, NOTICE.txt).

- Source of the host: `src/KinoDocWindow.cs` in the kinosuite-windows
  project (kept outside this zip with the build script). Rebuild on
  Windows with `Build.ps1 -App KinoDoc` (csc.exe, .NET Framework 4.7.2
  Developer Pack, WebView2 SDK 1.0.3595.46 — see that script).

## What changed vs the web app (packaging only)

- `app/index.html` is a copy of the web build
  (source SHA-256 `cda3a73f591da4a59f986b023f0e877c2fb03d876aec06147d6c9d51f0fb46aa`, staged copy SHA-256 `cda3a73f591da4a59f986b023f0e877c2fb03d876aec06147d6c9d51f0fb46aa`,
  2803066 bytes).
- The host injects a small script before page load
  (`AddScriptToExecuteOnDocumentCreatedAsync`) only to pass the LAN
  co-edit URL into the page — see Co-editing below. No other app code
  was modified.
- The host itself is SHA-256 `857e51f402c820cfca9c807c1075c2cb911538d4aa9c2bb64003ef1e58d181ac` (`KinoDoc.exe`, PE32+ GUI x64,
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

- User data: `%USERPROFILE%\Documents\KinoDoc\`
  (Documents created on first run).
  This is where the user should keep their files; it survives
  replacing the app folder.
- App settings / localStorage / IndexedDB (if the app uses them) live
  in the WebView2 profile at
  `%LOCALAPPDATA%\KinoDoc\WebView2` — per-app, so the four apps do not
  share storage. Deleting it resets the app to defaults.
- No registry writes, no files outside those two locations (plus the
  co-editing relay files noted below).

## Co-editing (LAN, no cloud)

Implemented in the host, WebSocket-relay path (the app's preferred
`window.KinoSuiteHost` bridge path is NOT implemented — a bridge alone
cannot reach another machine, so the relay is the real transport):

- On startup the host starts a dumb WebSocket relay server in-process
  (`TcpListener` on `0.0.0.0:17831`, plain sockets so no admin URL
  reservation is needed; tries 17832–17834 if 17831 is busy) and
  injects its URL as `window.KinoDocLan={wsUrl:'ws://<this-PC-LAN-IP>:17831'}`
  before the page loads, via `AddScriptToExecuteOnDocumentCreatedAsync`.
  The app's Share dialog shows that URL prefilled.
- Peers on the same network open the same build, enter the same session
  code, and join: the app appends `?code=<SESSION>` to the URL, the
  relay puts each connection in that room and forwards every complete
  text message to the other peers in the room, verbatim.
- The relay never stores, reads or modifies the document. A plain HTTP
  GET on the port returns a status page listing room codes and peer
  counts only (no content). The live URL is also written to
  `%USERPROFILE%\Documents\KinoDoc\lan-url.txt` on every start.
- Sync is last-write-wins on the whole document (350 ms debounce);
  presence is a 2-second heartbeat. No per-character merge — same limit
  as the web build, stated in the app's Parity panel.
- Same-machine tabs fall back to BroadcastChannel only when the relay
  is not running (injected URL absent).
- First run: Windows Firewall will prompt about the listener — allow
  it on private networks, or peers cannot connect.
- Overrides: `KinoDoc.exe --lan-port N`, `--no-lan`; env `KINODOC_LAN_PORT`.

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

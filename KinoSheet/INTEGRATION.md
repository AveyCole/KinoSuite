# KinoSheet — standalone Windows build (INTEGRATION.md)

For the agent folding these apps into the full KinoSuite hub. KinoSheet is
Spreadsheet. Parity: 37/5/0 of 42 implemented/part/missing (see the
in-app Parity panel). Version 1.0.0, rebuilt 2026-11-28 (gap-closing round).

## What changed in the 2026-11-28 gap-closing rebuild

- Function library 192 -> 267 distinct names, incl. direct `=LAMBDA(...)(...)`
  calls (with lexical closure capture, so curried lambdas work), MAP/BYROW
  helpers, and corrected IPMT/PPMT/CUMIPMT signatures.
- Solver: two-phase simplex for linear problems, GRG-style BFGS for
  nonlinear, with constraints, bounds and per-iteration diagnostics.
- Power Query: live step engine (filter/sort/split/add-column/...) with
  refresh on open and on a timer while the app is open; local files must
  be re-picked after a reload.
- Macros record paste and insert/delete row/column steps as well as edits
  and formatting.
- Print: real in-app PDF export (header/footer, pagination, fit-to-width).
- Conditional formatting: formula rules, data bars, colour scales, icon
  sets - all five types also written to .xlsx export.
- Pivot: drag-and-drop fields (rows/columns/values/filters) with a live
  preview; multiple value fields and grand totals.
- Headless verification on this build: gap suite 91/91, full suite 92/92
  (Playwright/Chromium, incl. openpyxl .xlsx round-trips).
- Rebuild note: the host .exe is byte-identical to the 2026-11-28 build
  (SHA-256 `714da57aca4dcb11b766d0b2d7d2da201a58100ecee0121e3e1c30472d065c59` - the C# host source was not touched in this round,
  so the exe was reused rather than recompiled; Mono `mcs` was
  unavailable on the build VM after a runtime restart). Only
  `app/index.html` and this file changed.

## How to launch

- Double-click `KinoSheet.exe`. No installer, no build step, no PowerShell,
  no SDK, no arguments needed. Portable folder — copy it anywhere.
- Command-line arguments (all optional):
  - Common: none. The exe takes no file argument in this build; open
    files from inside the app.
  - `--relay-url ws://<ip>:8765` — use a relay already running on the LAN
    instead of starting one.
  - `--relay-port N` — relay port (default 8765).
  - `--no-relay` — do not start the relay (same-machine tabs only).

- Environment overrides: `KINOSHEET_APP_DIR` (app folder, for dev),
  `KINOSHEET_DATA_ROOT` (user data root).
- `KINOSHEET_RELAY_URL` / `KINOSHEET_RELAY_PORT`.

## Files it needs next to it

Everything in this folder travels together; the exe alone does not work:

- `KinoSheet.exe` + `Microsoft.Web.WebView2.Core.dll`,
  `Microsoft.Web.WebView2.WinForms.dll`, `WebView2Loader.dll`
  (WebView2 1.0.3595.46) — must sit next to the exe.
- `app/index.html` — the app. Served to WebView2 through the virtual
  host `https://kinosheet.local/` mapped onto `app/`; there is no server,
  no localhost port, no internet. External navigation and external
  resources are blocked (403) by the host; `https:` links open in the
  default browser.
- `webview2-runtime/` — the bundled Fixed Version runtime (see below).
- `INTEGRATION.md` (this file), `RUN-ME.txt`, `README.md`,
  `legal/webview2/` (LICENSE.txt, NOTICE.txt).
- `lan-relay.mjs` — the LAN co-edit relay (Node stdlib only). Must sit
  next to the exe; the host starts it as `node lan-relay.mjs 8765`.

- Source of the host: `src/KinoSheetWindow.cs` in the kinosuite-windows
  project (kept outside this zip with the build script). Rebuild on
  Windows with `Build.ps1 -App KinoSheet` (csc.exe, .NET Framework 4.7.2
  Developer Pack, WebView2 SDK 1.0.3595.46 — see that script).

## What changed vs the web app (packaging only)

- `app/index.html` is a copy of the web build
  (source SHA-256 `8027704c739b94254e4e6141be0d5f768e43f2485c7ce3759efbef27c6509fa5`, staged copy SHA-256 `9b66d8c28400aecf8edca3ea6ee37ac17348a665b9c63109acfe57c772d46d67`,
  325275 bytes).
- KinoSheet only: `app/native-bridge.js` was added to the staged copy
  and referenced from the staged `index.html` before `</body>`; it only
  prefills the Co-editing dialog's relay field from
  `window.KinoSheetLan`. The source file is untouched.
- The host injects a small script before page load
  (`AddScriptToExecuteOnDocumentCreatedAsync`) only to pass the LAN
  co-edit URL into the page — see Co-editing below. No other app code
  was modified.
- The host itself is SHA-256 `714da57aca4dcb11b766d0b2d7d2da201a58100ecee0121e3e1c30472d065c59` (`KinoSheet.exe`, PE32+ GUI x64,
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

- User data: `%USERPROFILE%\Documents\KinoSheet\`
  (Workbooks created on first run).
  This is where the user should keep their files; it survives
  replacing the app folder.
- App settings / localStorage / IndexedDB (if the app uses them) live
  in the WebView2 profile at
  `%LOCALAPPDATA%\KinoSheet\WebView2` — per-app, so the four apps do not
  share storage. Deleting it resets the app to defaults.
- No registry writes, no files outside those two locations (plus the
  co-editing relay files noted below).

## Co-editing (LAN, no cloud)

Implemented in the host, Node-relay path:

- On startup the host starts the bundled relay as a child process —
  `node lan-relay.mjs 8765` (Node stdlib only, no dependencies), working
  directory next to the exe, no console window, stdout/stderr appended
  to `%USERPROFILE%\Documents\KinoSheet\relay.log`. It is killed when
  the window closes. The host injects `window.KinoSheetLan` with the
  relay URL before the page loads, and the injected `app/native-bridge.js`
  (staged copy only) prefills the Co-editing dialog's relay field with
  `ws://<this-PC-LAN-IP>:8765`, so the user only picks a session code.
  It also seeds `Collab.wsUrl` when reachable.
- Session = a short code (4–12 letters/digits); presence via a 2-second
  heartbeat; conflicts resolve last-writer-wins per cell; remote edits
  do not enter the local undo stack. Same-machine tabs need no relay
  (BroadcastChannel + storage events).
- To use a relay already running on the LAN instead of starting one:
  `KinoSheet.exe --relay-url ws://<ip>:8765` or env `KINOSHEET_RELAY_URL`.
  Other overrides: `--relay-port N` / `KINOSHEET_RELAY_PORT` (default
  8765), `--no-relay`.
- Node.js is required for the relay. The host looks for `node.exe` next
  to the exe first, then `node` on PATH. If Node is not installed, no
  relay starts, the dialog's relay field stays blank, and co-editing
  still works between tabs on the same machine. The relay's own status
  page is at `http://<host-ip>:8765/` (sessions + peer names, no content).
  The live URL is also written to
  `%USERPROFILE%\Documents\KinoSheet\relay-url.txt` on every start.
- `lan-relay.mjs` is bundled at the package root (next to the exe), NOT
  inside `app/` — the host runs it from there. Keep it next to the exe.
- The relay never reads, stores or modifies workbook content; it only
  forwards messages between peers in the same room.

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

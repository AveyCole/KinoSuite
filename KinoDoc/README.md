# KinoDoc for Windows

KinoDoc is a native Windows app — Word-style word processor. It is **not a web page**:
the UI runs from local files on disk inside a real Windows window,
with native file dialogs and local files on disk.

## How it works

- **Host:** `KinoDoc.exe` — a WinForms window with a WebView2 control
  (.NET Framework 4.7.2, no .NET SDK needed to run it).
- **UI:** `app/index.html` — a copy of the KinoDoc web app. WebView2 maps
  the virtual host `https://kinodoc.local` onto the `app/` folder, so
  the page loads from disk. No server, no localhost port, no internet:
  external navigation and external resources are blocked by the host.
- **Runtime:** `webview2-runtime/` is the bundled Fixed Version WebView2
  Runtime 158.0.4370.45 (x64), so no Edge / Evergreen install is needed.
  If the folder is deleted, the app falls back to the Evergreen runtime
  already on the PC; only if neither exists will it fail to start.

## Run / user data

- Unzip anywhere, double-click `KinoDoc.exe`. Your files go in
  `%USERPROFILE%\Documents\KinoDoc\`.
- WebView2's profile lives in `%LOCALAPPDATA%\KinoDoc\WebView2`.
- Overrides: `KINODOC_DATA_ROOT` (user data),
  `KINODOC_APP_DIR` (app folder, for dev).
- Exports open a native Windows Save dialog instead of a browser download.

See INTEGRATION.md for the hub agent's notes (launch arguments,
co-editing/LAN setup, file layout, verification status).

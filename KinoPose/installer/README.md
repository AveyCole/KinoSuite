# KinoPose installer & updates

## Installer (Inno Setup, not MSI)

There is no MSI and no code signing yet. The closest practical step
is a real installer spec: `KinoPose.iss` (Inno Setup 6), which builds
`KinoPose-Setup-1.0.0.exe` from the portable folder `.\Build.ps1`
produces. It installs the exe, WebView2 DLLs, `app\` and the seed
`Runtime\` into `{autopf}\KinoPose`, adds Start Menu (and optional
Desktop) shortcuts, and registers a standard uninstaller. Uninstalling
never deletes the user's content library in
`%USERPROFILE%\Documents\KinoPose\Runtime\` — that folder is the
user's content, not the app's.

**Status: untested on Windows.** No Setup exe has been built from
this script yet — this Linux VM has no Inno Setup and cannot run one.
The first ISCC run on Windows is the verification step.

### Build it (on Windows)

1. Install [Inno Setup 6](https://jrsoftware.org/isinfo.php).
2. Build the portable folder first: `.\Build.ps1`
3. Compile the installer, either:
   - `.\Build.ps1 -Installer` (finds `ISCC.exe`; warns instead of
     failing if Inno Setup is not installed), or
   - `"C:\Program Files (x86)\Inno Setup 6\ISCC.exe" installer\KinoPose.iss`

The output is `dist\KinoPose-Setup-1.0.0.exe`. Keep the version in the
`.iss` (`#define AppVersion`) in sync with the `Version` const in
`src/KinoPoseWindow.cs`.

### Code signing

Not set up — there is no certificate. The `SignTool` lines in the
`.iss` are commented out until one exists; with a certificate, set the
signtool path in Inno Setup (Tools > Configure Sign Tools) and
uncomment them. Until then Windows SmartScreen will warn on first run
of an unsigned installer — that is expected, not a defect.

## Auto-update (stub)

There is no auto-updater. What exists is a check, wired end to end
but not configured:

- The Native Library panel has a **Check for updates** button
  (`native-bridge.js` → `checkForUpdates` message).
- The host (`src/KinoPoseWindow.cs`, `ReplyCheckForUpdates`) answers
  it. With the `UpdateUrl` const empty (the default) it replies
  `configured: false` and the panel says checking is not set up.
- To enable it, set `UpdateUrl` to a `version.json` served over
  https, e.g. `{ "version": "1.1.0" }`, and rebuild. The check only
  reads that file and compares versions; it never downloads or
  installs anything. When an update is available the user downloads
  the new installer and runs it — that is the whole update flow for
  now.
- This has not been run on Windows either: the first `.\Build.ps1`
  is still the verification step for the host, including this stub.

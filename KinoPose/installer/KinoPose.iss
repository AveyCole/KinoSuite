; KinoPose for Windows — Inno Setup installer script.
;
; Builds KinoPose-Setup-1.0.0.exe from the portable folder that
; .\Build.ps1 produces (dist\KinoPose\). It installs the exe, the
; WebView2 DLLs, app\ and the seed Runtime\ into
; {autopf}\KinoPose, adds Start Menu (and optional Desktop) shortcuts,
; and registers a standard uninstaller. It does NOT touch the user's
; content library: %USERPROFILE%\Documents\KinoPose\Runtime\ is created
; by the app itself on first run, and uninstalling never deletes it.
;
; Status: UNTESTED ON WINDOWS. No MSI or Setup exe has been built from
; this script yet — this Linux VM has no Inno Setup and cannot run one.
; First run of ISCC.exe on Windows is the verification step; expect to
; fix a path or a directive there and report back what ISCC says.
;
; Build it (on Windows, after .\Build.ps1):
;   "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" installer\KinoPose.iss
; or .\Build.ps1 -Installer (finds ISCC.exe, warns instead of failing
; if Inno Setup is not installed).
;
; Code signing: the [Setup] SignTool lines below are commented out until
; a code-signing certificate exists. With one, uncomment them, set the
; signtool path in Inno Setup's Tools > Configure Sign Tools, and the
; installer (and the exe, via the [Files] sign flag) will be signed.
; Until then Windows SmartScreen will warn on first run — that is
; expected for an unsigned build, not a defect in the installer.

#ifndef SourceDir
  #define SourceDir "..\dist\KinoPose"
#endif
#define AppName "KinoPose"
#define AppVersion "1.0.0"
; Keep AppVersion in sync with the Version const in src/KinoPoseWindow.cs.

[Setup]
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
OutputDir=..\dist
OutputBaseFilename={#AppName}-Setup-{#AppVersion}
ArchitecturesInstallIn64BitMode=x64
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\KinoPose.exe
; SignTool=signtool $f
; SignedUninstaller=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceDir}\KinoPose.exe"; DestDir: "{app}"; Flags: ignoreversion
; Source: "{#SourceDir}\KinoPose.exe"; DestDir: "{app}"; Flags: ignoreversion signonce
Source: "{#SourceDir}\*.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\webview2-runtime\*"; DestDir: "{app}\webview2-runtime"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
Source: "{#SourceDir}\app\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\Runtime\*"; DestDir: "{app}\Runtime"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\KinoPose.exe"
Name: "{group}\{cm:UninstallProgram,{#AppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\KinoPose.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\KinoPose.exe"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

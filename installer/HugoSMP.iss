#define AppName "HugoSMP Bot Launcher"
#define AppVersion GetEnv("HUGO_APP_VERSION")
#define AppPublisher "HugoSMP Bot Launcher"
#define AppExeName "Start.bat"

[Setup]
AppId={{BAEEC5C0-61E6-4DFB-B5E1-D4CBFA153FF2}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\HugoSMP Bot Launcher
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64
OutputDir=..\release
OutputBaseFilename=HugoSMP-{#AppVersion}-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\runtime\node.exe
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked

[Files]
Source: "..\release\package\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"
Name: "{autoprograms}\{#AppName}\Stop"; Filename: "{app}\Stop.bat"; WorkingDir: "{app}"
Name: "{autoprograms}\{#AppName}\Restart"; Filename: "{app}\Restart.bat"; WorkingDir: "{app}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\Start.bat"; Description: "Start HugoSMP Bot Launcher"; Flags: postinstall shellexec skipifsilent

[UninstallRun]
Filename: "{sys}\cmd.exe"; Parameters: "/C ""{app}\Stop.bat"""; Flags: runhidden waituntilterminated skipifdoesntexist

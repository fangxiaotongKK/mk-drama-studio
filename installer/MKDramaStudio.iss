#ifndef AppVersion
  #define AppVersion "1.5.0"
#endif
#ifndef StageDir
  #define StageDir "..\.installer_build\stage"
#endif
#ifndef OutputDirPath
  #define OutputDirPath "..\.."
#endif

[Setup]
AppId={{7E8C2F41-9B14-4F62-B35A-91D8A6E40C21}
AppName=MK 短剧工坊
AppVersion={#AppVersion}
AppVerName=MK 短剧工坊 v{#AppVersion}
AppPublisher=MK 短剧工坊
AppPublisherURL=https://github.com/fangxiaotongKK/mk-drama-studio
AppSupportURL=https://github.com/fangxiaotongKK/mk-drama-studio
DefaultDirName={localappdata}\MK短剧工坊
DefaultGroupName=MK 短剧工坊
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
AllowNoIcons=yes
OutputDir={#OutputDirPath}
OutputBaseFilename=MK短剧工坊_安装程序
SetupIconFile=..\mk_drama_studio_v2.ico
UninstallDisplayIcon={app}\MK短剧工坊.exe
UninstallDisplayName=MK 短剧工坊
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[Messages]
chinesesimplified.WelcomeLabel1=欢迎安装 [name]
chinesesimplified.WelcomeLabel2=本程序将为您一键安装 [name/ver] 及全部内置运行环境（Python、FFmpeg 与视觉引擎），无需手动配置任何插件。%n%n安装完成后，双击桌面图标即可直接打开使用。
chinesesimplified.FinishedLabelNoIcons=安装程序已完成在您电脑上安装 [name]。
chinesesimplified.FinishedLabel=安装程序已完成在您电脑上安装 [name]。以后只需双击桌面「MK 短剧工坊」图标即可打开使用。

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式（推荐）"; GroupDescription: "快捷方式："

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autodesktop}\MK 短剧工坊"; Filename: "{app}\MK短剧工坊.exe"; WorkingDir: "{app}"; IconFilename: "{app}\MK短剧工坊.exe"; Tasks: desktopicon
Name: "{group}\MK 短剧工坊"; Filename: "{app}\MK短剧工坊.exe"; WorkingDir: "{app}"; IconFilename: "{app}\MK短剧工坊.exe"
Name: "{group}\停止 MK 短剧工坊后台服务"; Filename: "{app}\MK短剧工坊.exe"; Parameters: "--stop"; WorkingDir: "{app}"; IconFilename: "{app}\MK短剧工坊.exe"
Name: "{group}\卸载 MK 短剧工坊"; Filename: "{uninstallexe}"

[Run]
Filename: "{app}\MK短剧工坊.exe"; Description: "立即启动 MK 短剧工坊"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\MK短剧工坊.exe"; Parameters: "--stop"; Flags: runhidden waituntilterminated; RunOnceId: "StopMKDramaStudio"

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  LauncherPath: String;
  ResultCode: Integer;
begin
  Result := '';
  LauncherPath := ExpandConstant('{app}\MK短剧工坊.exe');
  if FileExists(LauncherPath) then
  begin
    Exec(LauncherPath, '--stop', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(500);
  end;
end;

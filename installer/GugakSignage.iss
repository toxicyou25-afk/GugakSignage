; SPDX-License-Identifier: Apache-2.0
; Build installer\build\payload with build-installer.ps1 before compiling.

#define MyAppName "열린안내판"
#define MyAppVersion "0.1.0"
#define MyAppPublisher "GugakSignage contributors"

[Setup]
AppId={{8E862C71-0C8D-4F00-9AA4-75C6A03E5F18}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\GugakSignage
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=build\inno
OutputBaseFilename=GugakSignage-Setup-{#MyAppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
PrivilegesRequiredOverridesAllowed=commandline
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no
RestartApplications=no
SetupLogging=yes
Uninstallable=yes
UsePreviousAppDir=yes

[Files]
Source: "build\payload\app\*"; DestDir: "{app}"; Excludes: "runtime\*"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "build\payload\app\runtime\*"; DestDir: "{app}\runtime"; Flags: ignoreversion recursesubdirs createallsubdirs onlyifdoesntexist
Source: "ops\*"; DestDir: "{app}\ops"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "ops\install-common.ps1"; DestName: "resolver-common.ps1"; Flags: dontcopy
Source: "ops\resolve-data-dir.ps1"; DestName: "resolve-data-dir.ps1"; Flags: dontcopy
Source: "install.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "uninstall.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "set-autostart.ps1"; DestDir: "{app}\tools"; Flags: ignoreversion
Source: "..\docs\install\README.md"; DestDir: "{app}\docs"; Flags: ignoreversion

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -ExecutionPolicy Bypass -File ""{app}\tools\uninstall.ps1"" -InnoUninstall"; Flags: runhidden waituntilterminated; RunOnceId: "GugakSignageCleanup"

[UninstallDelete]
Type: files; Name: "{app}\install.json"
Type: files; Name: "{app}\ops\watchdog-launch.vbs"

[Code]
var
  DataDirPage: TInputDirWizardPage;
  PortPage: TInputQueryWizardPage;
  ModePage: TInputOptionWizardPage;
  TlsPage: TInputQueryWizardPage;
  PlayerLanPage: TInputQueryWizardPage;
  PreviousDataDir: String;
  DataDirChangeConfirmed: Boolean;
  DataDirWasSpecified: Boolean;
  DataDirResolutionIsExisting: Boolean;
  ModeInitialIndex: Integer;
  ModeSelectionChanged: Boolean;
  SetupFailed: Boolean;

function ReadExistingDataDir(AppDir: String): String;
  forward;

procedure ModePageClick(Sender: TObject);
  forward;

function GetDefaultDataDir(): String;
begin
  if IsAdminInstallMode then
    Result := ExpandConstant('{commonappdata}\GugakSignage')
  else
    Result := ExpandConstant('{localappdata}\GugakSignage');
end;

function ExistingInstallConfigPath(): String;
begin
  Result := AddBackslash(WizardDirValue) + 'install.json';
end;

function ExistingLanMode(): Boolean;
var
  Content: AnsiString;
begin
  Result := False;
  if LoadStringFromFile(ExistingInstallConfigPath, Content) then
    Result := (Pos('"mode"', String(Content)) > 0) and (Pos('"lan"', String(Content)) > 0);
end;

function ExistingManagerBaseUrl(): String;
var
  Content: AnsiString;
  JsonText, Marker: String;
  StartAt, EndAt: Integer;
begin
  Result := '';
  if LoadStringFromFile(ExistingInstallConfigPath, Content) then
  begin
    JsonText := String(Content);
    Marker := '"managerBaseUrl"';
    StartAt := Pos(Marker, JsonText);
    if StartAt > 0 then
    begin
      StartAt := StartAt + Length(Marker);
      while (StartAt <= Length(JsonText)) and ((JsonText[StartAt] = ' ') or (JsonText[StartAt] = #9) or (JsonText[StartAt] = ':')) do StartAt := StartAt + 1;
      if (StartAt <= Length(JsonText)) and (JsonText[StartAt] = '"') then StartAt := StartAt + 1;
      EndAt := StartAt;
      while (EndAt <= Length(JsonText)) and (JsonText[EndAt] <> '"') do EndAt := EndAt + 1;
      Result := Copy(JsonText, StartAt, EndAt - StartAt);
    end;
  end;
end;

function ExistingInstallString(Key: String): String;
var
  Content: AnsiString;
  JsonText, Marker: String;
  StartAt, Cursor: Integer;
begin
  Result := '';
  if not LoadStringFromFile(ExistingInstallConfigPath, Content) then exit;
  JsonText := String(Content);
  Marker := '"' + Key + '"';
  StartAt := Pos(Marker, JsonText);
  if StartAt = 0 then exit;
  StartAt := StartAt + Length(Marker);
  while (StartAt <= Length(JsonText)) and ((JsonText[StartAt] = ' ') or (JsonText[StartAt] = #9) or (JsonText[StartAt] = ':')) do StartAt := StartAt + 1;
  if (StartAt > Length(JsonText)) or (JsonText[StartAt] <> '"') then exit;
  Cursor := StartAt + 1;
  while Cursor <= Length(JsonText) do
  begin
    if JsonText[Cursor] = '"' then exit;
    if (JsonText[Cursor] = '\') and (Cursor < Length(JsonText)) then
    begin
      Cursor := Cursor + 1;
      Result := Result + JsonText[Cursor];
    end
    else
      Result := Result + JsonText[Cursor];
    Cursor := Cursor + 1;
  end;
  Result := '';
end;

procedure InitializeWizard;
begin
  DataDirPage := CreateInputDirPage(
    wpSelectDir,
    'Data folder',
    'Where should {#MyAppName} keep its database, uploads, logs, and environment file?',
    'The data folder is preserved by default during uninstall.',
    False,
    ''
  );
  DataDirPage.Add('Data folder:');
  DataDirWasSpecified := ExpandConstant('{param:DATADIR|}') <> '';
  PreviousDataDir := '';
  DataDirResolutionIsExisting := False;
  if DataDirWasSpecified then
    DataDirPage.Values[0] := ExpandConstant('{param:DATADIR|}')
  else
    DataDirPage.Values[0] := GetDefaultDataDir;

  PortPage := CreateInputQueryPage(
    DataDirPage.ID,
    'Server port',
    'Which TCP port should the {#MyAppName} server listen on?',
    'The player and browser watchdog use this port on the local computer.'
  );
  PortPage.Add('Port:', False);
  PortPage.Values[0] := ExpandConstant('{param:PORT|3000}');

  ModePage := CreateInputOptionPage(PortPage.ID, '네트워크 연결', 'Manager를 내부망에서 사용할 예정인가요?', '새 설치는 Manager와 Player를 기본으로 함께 시작하며 설정에서 각각 변경할 수 있습니다. LAN을 선택하면 LAN 설정을 적용합니다.', True, False);
  ModePage.Add('단독 실행 (이 PC에서 사용, 인증서 불필요)');
  ModePage.Add('내부망 연결 (HTTPS 인증서 필요)');
  if ExistingLanMode then ModePage.SelectedValueIndex := 1 else ModePage.SelectedValueIndex := 0;
  if ExpandConstant('{param:MODE|}') = 'lan' then ModePage.SelectedValueIndex := 1;
  { The saved runtime preferences own the network choice. Only an operator change
    to this wizard page becomes an explicit -Mode override, so an upgrade cannot
    replace a preference changed later in local settings. }
  ModeInitialIndex := ModePage.SelectedValueIndex;
  ModeSelectionChanged := ExpandConstant('{param:MODE|}') <> '';
  ModePage.CheckListBox.OnClickCheck := @ModePageClick;

  TlsPage := CreateInputQueryPage(ModePage.ID, 'LAN connections', 'Configure local Manager TLS or an existing remote Manager', 'For this PC’s Manager, enter certificate, private key, HTTPS base URL, and its existing administrator password. For a Player that connects to another PC, enter that Manager’s HTTPS URL and CA certificate; these connection fields do not select an install role.');
  TlsPage.Add('Local Manager certificate (leave blank for remote Player only):', False);
  TlsPage.Add('Local Manager private key:', False);
  TlsPage.Values[0] := ExpandConstant('{param:TLSCERT|}');
  if TlsPage.Values[0] = '' then TlsPage.Values[0] := ExistingInstallString('tlsCertFile');
  TlsPage.Values[1] := ExpandConstant('{param:TLSKEY|}');
  if TlsPage.Values[1] = '' then TlsPage.Values[1] := ExistingInstallString('tlsKeyFile');
  TlsPage.Add('Local Manager HTTPS base URL:', False);
  TlsPage.Values[2] := ExpandConstant('{param:MANAGERBASEURL|}');
  if TlsPage.Values[2] = '' then TlsPage.Values[2] := ExistingManagerBaseUrl;
  TlsPage.Add('Local Manager administrator password (not 0000):', True);
  TlsPage.Values[3] := ExpandConstant('{param:ADMINPASSWORD|}');
  PlayerLanPage := CreateInputQueryPage(TlsPage.ID, 'Player Manager connection', 'Connect Player to a Manager', 'Use the local Manager HTTPS URL and certificate for Combined/LAN, or enter an existing remote Manager HTTPS URL and its CA certificate. These settings configure a connection and do not select an install role.');
  PlayerLanPage.Add('Existing remote Manager HTTPS URL (optional):', False);
  PlayerLanPage.Values[0] := ExpandConstant('{param:MANAGERURL|}');
  if PlayerLanPage.Values[0] = '' then PlayerLanPage.Values[0] := ExistingInstallString('managerUrl');
  if PlayerLanPage.Values[0] = '' then PlayerLanPage.Values[0] := TlsPage.Values[2];
  PlayerLanPage.Add('CA certificate:', False);
  PlayerLanPage.Values[1] := ExpandConstant('{param:MANAGERCA|}');
  if PlayerLanPage.Values[1] = '' then PlayerLanPage.Values[1] := ExistingInstallString('managerCaFile');
  if PlayerLanPage.Values[1] = '' then PlayerLanPage.Values[1] := TlsPage.Values[0];
end;

function ReadExistingDataDir(AppDir: String): String;
var
  ResolverScript, ResolverCommon, OutputFile, Parameters: String;
  Output: TArrayOfString;
  ResultCode: Integer;
begin
  ResolverScript := ExpandConstant('{tmp}\resolve-data-dir.ps1');
  ResolverCommon := ExpandConstant('{tmp}\resolver-common.ps1');
  OutputFile := ExpandConstant('{tmp}\gugak-data-dir-result.txt');
  if not FileExists(ResolverCommon) then ExtractTemporaryFile('resolver-common.ps1');
  if not FileExists(ResolverScript) then ExtractTemporaryFile('resolve-data-dir.ps1');
  if FileExists(OutputFile) then DeleteFile(OutputFile);
  Parameters := '-NoLogo -NoProfile -ExecutionPolicy Bypass -File "' + ResolverScript +
    '" -InstallDir "' + AppDir + '" -DefaultDataDir "' +
    GetDefaultDataDir + '" -OutputFile "' + OutputFile + '"';
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Parameters,
      ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    RaiseException('Could not start the shared GugakSignage data path resolver.');
  if not LoadStringsFromFile(OutputFile, Output) then
    RaiseException('The shared GugakSignage data path resolver did not return a result.');
  if GetArrayLength(Output) <> 2 then
    RaiseException('The shared GugakSignage data path resolver returned an incomplete result.');
  if Output[0] = 'ERR' then
    RaiseException(Output[1]);
  if ResultCode <> 0 then
    RaiseException('The shared GugakSignage data path resolver failed.');
  if (Output[0] <> 'OK|0') and (Output[0] <> 'OK|1') then
    RaiseException('The shared GugakSignage data path resolver returned an invalid result.');
  DataDirResolutionIsExisting := Output[0] = 'OK|1';
  Result := Output[1];
end;

function NormalizePathForCompare(Path: String): String;
begin
  Result := UpperCase(RemoveBackslashUnlessRoot(ExpandFileName(Path)));
end;

function GetDataDir(Param: String): String;
begin
  if DataDirWasSpecified then
    Result := ExpandConstant('{param:DATADIR|}')
  else if DataDirChangeConfirmed and Assigned(DataDirPage) then
    Result := DataDirPage.Values[0]
  else
    Result := '';
end;

function GetPort(Param: String): String;
begin
  Result := PortPage.Values[0];
end;

function GetRoleArg(Param: String): String;
begin
  Result := 'all';
end;

function GetModeArg(Param: String): String;
begin
  if ModePage.SelectedValueIndex = 1 then Result := 'lan' else Result := 'standalone';
end;

procedure ModePageClick(Sender: TObject);
begin
  { The saved runtime preferences own the network choice. Record an operator change
    so only that becomes an explicit -Mode override for install.ps1. }
  ModeSelectionChanged := ModePage.SelectedValueIndex <> ModeInitialIndex;
end;

function IsHttpsBaseUrl(Value: String): Boolean;
var
  Normalized, Authority, Scheme: String;
  AuthorityEnd: Integer;
begin
  Normalized := Lowercase(Trim(Value));
  Scheme := 'https://';
  Result := False;
  if Copy(Normalized, 1, Length(Scheme)) <> Scheme then exit;
  Authority := Copy(Normalized, Length(Scheme) + 1, Length(Normalized));
  if (Pos('@', Authority) > 0) or (Pos('?', Authority) > 0) or (Pos('#', Authority) > 0) then exit;
  AuthorityEnd := Pos('/', Authority);
  if AuthorityEnd > 0 then
  begin
    if Copy(Authority, AuthorityEnd, Length(Authority)) <> '/' then exit;
    Authority := Copy(Authority, 1, AuthorityEnd - 1);
  end;
  Result := (Authority <> '') and (Pos(' ', Authority) = 0);
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if (PageID = TlsPage.ID) and (GetModeArg('') <> 'lan') then Result := True;
  if (PageID = PlayerLanPage.ID) and (GetModeArg('') <> 'lan') then Result := True;
end;

function GetTaskName(Param: String): String;
begin
  Result := ExpandConstant('{param:WATCHDOGTASK|GugakSignage-Watchdog}');
end;

function GetDesktopDir(Param: String): String;
begin
  Result := ExpandConstant('{param:DESKTOPDIR|{userdesktop}}');
end;

function GetStartMenuDir(Param: String): String;
begin
  Result := ExpandConstant('{param:STARTMENUDIR|{group}}');
end;

function GetProfileDir(Param: String): String;
begin
  Result := ExpandConstant('{param:PLAYERPROFILE|{localappdata}\GugakSignagePlayer}');
end;

function GetDataDirChangeFlag(Param: String): String;
begin
  if DataDirChangeConfirmed then
    Result := ' -AllowDataDirChange'
  else
    Result := '';
end;

function GetNoStartFlag(Param: String): String;
begin
  if ExpandConstant('{param:NOSTART|0}') = '1' then
    Result := ' -NoStart'
  else
    Result := '';
end;

function GetHeadlessFlag(Param: String): String;
begin
  if ExpandConstant('{param:HEADLESS|0}') = '1' then
    Result := ' -HeadlessBrowser'
  else
    Result := '';
end;

function PathEqualsOrInside(Path, Parent: String): Boolean;
var
  Candidate, Container, Prefix: String;
begin
  Candidate := NormalizePathForCompare(Path);
  Container := NormalizePathForCompare(Parent);
  if (Container <> '') and (Copy(Container, Length(Container), 1) = '\') then
    Prefix := Container
  else
    Prefix := Container + '\';
  Result := (Candidate = Container) or (Copy(Candidate, 1, Length(Prefix)) = Prefix);
end;

function GetSelectedDataDirForValidation(): String;
var
  ExistingDataDir: String;
begin
  if DataDirWasSpecified then
    Result := ExpandConstant('{param:DATADIR|}')
  else if DataDirChangeConfirmed and Assigned(DataDirPage) then
    Result := DataDirPage.Values[0]
  else
  begin
    ExistingDataDir := ReadExistingDataDir(ExpandConstant('{app}'));
    if DataDirResolutionIsExisting then
      Result := ExistingDataDir
    else
      Result := GetDefaultDataDir;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExistingDataDir, SelectedDataDir, InstallDir: String;
begin
  Result := '';
  ExistingDataDir := ReadExistingDataDir(ExpandConstant('{app}'));
  if DataDirResolutionIsExisting then
  begin
    PreviousDataDir := ExistingDataDir;
    if (not DataDirWasSpecified) and (not DataDirChangeConfirmed) then
      DataDirPage.Values[0] := ExistingDataDir;
  end;
  SelectedDataDir := GetSelectedDataDirForValidation();
  InstallDir := ExpandConstant('{app}');
  if DataDirResolutionIsExisting and (PreviousDataDir <> '') and
     (SelectedDataDir <> '') and
     (NormalizePathForCompare(SelectedDataDir) <> NormalizePathForCompare(PreviousDataDir)) and
     (not DataDirChangeConfirmed) then
    RaiseException('The data folder cannot be changed without explicit confirmation. Existing: ' + PreviousDataDir + ', selected: ' + SelectedDataDir);
  if (SelectedDataDir <> '') and
     (PathEqualsOrInside(SelectedDataDir, InstallDir) or
      PathEqualsOrInside(InstallDir, SelectedDataDir)) then
    RaiseException('The data folder and install folder cannot be the same or contain each other. Install: ' + InstallDir + ', data: ' + SelectedDataDir);
end;

function GetCustomSetupExitCode(): Integer;
begin
  if SetupFailed then
    Result := 1
  else
    Result := 0;
end;

function CreateAdminSecretFile(const Password: String): String;
var
  SecretPath: String;
  PasswordLines: TArrayOfString;
begin
  SecretPath := ExpandConstant('{tmp}\gugak-admin-' + GetDateTimeString('yyyymmddhhnnsszzz', '', '') + '.txt');
  SetArrayLength(PasswordLines, 1);
  PasswordLines[0] := Password;
  if not SaveStringsToUTF8FileWithoutBOM(SecretPath, PasswordLines, False) then
    RaiseException('Could not prepare the administrator password for setup.');
  { Inno's per-setup temp directory inherits the current user's restricted ACL. }
  Result := SecretPath;
end;

procedure DeleteAdminSecretFile(SecretPath: String);
begin
  if SecretPath <> '' then
    DeleteFile(SecretPath);
end;

procedure RunInstallScript;
var
  Parameters, AdminSecretFile: String;
  ResultCode: Integer;
begin
  Parameters := '-NoLogo -NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\tools\install.ps1') +
    '" -ConfigureOnly -ForceServiceRestart -InstallDir "' + ExpandConstant('{app}') +
    '" -DataDir "' + GetDataDir('') +
    '" -Port ' + GetPort('') +
    ' -TaskName "' + GetTaskName('') +
    '" -DesktopDir "' + GetDesktopDir('') +
    '" -StartMenuDir "' + GetStartMenuDir('') +
    '" -ProfileDir "' + GetProfileDir('') + '"' +
    ' -NodePath "' + ExpandConstant('{app}\runtime\node-v24.22.3-win-x64\node.exe') + '"' +
    GetDataDirChangeFlag('') + GetNoStartFlag('') + GetHeadlessFlag('');
  Parameters := Parameters + ' -Role "' + GetRoleArg('') + '"';
  if ModeSelectionChanged then
    Parameters := Parameters + ' -Mode "' + GetModeArg('') + '"';
  AdminSecretFile := '';
  try
    if GetModeArg('') = 'lan' then
    begin
      Parameters := Parameters + ' -ManagerUrl "' + PlayerLanPage.Values[0] + '" -ManagerCaFile "' + PlayerLanPage.Values[1] + '"';
      if (Trim(TlsPage.Values[0]) <> '') and (Trim(TlsPage.Values[1]) <> '') then
        Parameters := Parameters + ' -TlsCertFile "' + TlsPage.Values[0] + '" -TlsKeyFile "' + TlsPage.Values[1] + '" -ManagerBaseUrl "' + TlsPage.Values[2] + '"';
      if TlsPage.Values[3] <> '' then
      begin
        AdminSecretFile := CreateAdminSecretFile(TlsPage.Values[3]);
        Parameters := Parameters + ' -AdminPasswordFile "' + AdminSecretFile + '"';
      end;
    end;
    if (not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Parameters,
        ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode)) or (ResultCode <> 0) then
    begin
      SetupFailed := True;
      Abort;
    end;
  finally
    DeleteAdminSecretFile(AdminSecretFile);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResolvedDataDir: String;
begin
  if CurStep = ssInstall then
  begin
    ResolvedDataDir := ReadExistingDataDir(ExpandConstant('{app}'));
    if DataDirResolutionIsExisting and not DataDirWasSpecified then
    begin
      PreviousDataDir := ResolvedDataDir;
      if Assigned(DataDirPage) then
        DataDirPage.Values[0] := ResolvedDataDir;
    end;
  end;
  if CurStep = ssPostInstall then
    RunInstallScript;
  if CurStep = ssDone then
    if not FileExists(ExpandConstant('{app}\install.json')) then
    begin
      SetupFailed := True;
      Abort;
    end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  PortNumber: Integer;
  ManagerUrlText: String;
begin
  Result := True;
  if CurPageID = wpSelectDir then
  begin
    if not DataDirWasSpecified then
      PreviousDataDir := ReadExistingDataDir(WizardDirValue);
    DataDirChangeConfirmed := False;
    if DataDirResolutionIsExisting then
      DataDirPage.Values[0] := PreviousDataDir
    else if not DataDirWasSpecified then
      DataDirPage.Values[0] := GetDefaultDataDir;
  end;
  if (CurPageID = wpSelectDir) and (not WizardSilent) and (ExpandConstant('{param:MODE|}') = 'lan') then
    ModePage.SelectedValueIndex := 1;
  if CurPageID = PortPage.ID then
  begin
    PortNumber := StrToIntDef(PortPage.Values[0], 0);
    if (PortNumber < 1) or (PortNumber > 65535) then
    begin
      MsgBox('Enter a TCP port from 1 to 65535.', mbError, MB_OK);
      Result := False;
    end;
  end;
  if (CurPageID = TlsPage.ID) and (ModePage.SelectedValueIndex = 1) then
  begin
    if ((Trim(TlsPage.Values[0]) = '') <> (Trim(TlsPage.Values[1]) = '')) or
       ((Trim(TlsPage.Values[0]) <> '') and
        ((not FileExists(TlsPage.Values[0])) or (not FileExists(TlsPage.Values[1])) or
         (not IsHttpsBaseUrl(TlsPage.Values[2])) or (Trim(TlsPage.Values[3]) = '') or
         (Trim(TlsPage.Values[3]) = '0000'))) then
    begin
      MsgBox('For local Manager TLS, provide both existing certificate and key files, a valid HTTPS base URL, and a non-0000 administrator password. Leave both files blank for remote Player-only setup.', mbError, MB_OK);
      Result := False;
    end;
  end;
  if (CurPageID = PlayerLanPage.ID) and (ModePage.SelectedValueIndex = 1) then
  begin
    if (Trim(PlayerLanPage.Values[0]) = '') and (Trim(TlsPage.Values[2]) <> '') then
      PlayerLanPage.Values[0] := TlsPage.Values[2];
    if (Trim(PlayerLanPage.Values[1]) = '') and (Trim(TlsPage.Values[0]) <> '') then
      PlayerLanPage.Values[1] := TlsPage.Values[0];
    ManagerUrlText := Lowercase(Trim(PlayerLanPage.Values[0]));
    if (not IsHttpsBaseUrl(PlayerLanPage.Values[0])) or (not FileExists(PlayerLanPage.Values[1])) then
    begin
      MsgBox('Enter an HTTPS Manager URL and select its existing CA certificate. For Combined/LAN, the local Manager URL and certificate can be used.', mbError, MB_OK);
      Result := False;
    end;
  end;
  if (CurPageID = DataDirPage.ID) and (Trim(DataDirPage.Values[0]) = '') then
  begin
    MsgBox('Enter a data folder.', mbError, MB_OK);
    Result := False;
  end;
  if (CurPageID = DataDirPage.ID) and Result and (not WizardSilent) and
     (NormalizePathForCompare(DataDirPage.Values[0]) <> NormalizePathForCompare(GetDefaultDataDir)) then
    DataDirChangeConfirmed := True;
  if (CurPageID = DataDirPage.ID) and Result and DataDirResolutionIsExisting and (PreviousDataDir <> '') and
     (NormalizePathForCompare(DataDirPage.Values[0]) <> NormalizePathForCompare(PreviousDataDir)) then
  begin
    if MsgBox(
      'A different data folder was selected.' + #13#10#13#10 +
      'Existing installation: ' + PreviousDataDir + #13#10 +
      'Selected folder: ' + DataDirPage.Values[0] + #13#10#13#10 +
      'The original database will not be moved. Continue with the selected folder?',
      mbConfirmation, MB_YESNO) = IDYES then
    begin
      DataDirChangeConfirmed := True;
    end
    else
    begin
      DataDirChangeConfirmed := False;
      Result := False;
    end;
  end;
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
end;


# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [string]$SourceDir = "",
    [string]$InstallDir = "",
    [string]$DataDir = "",
    [int]$Port = 3000,
    [ValidateSet("all", "manager", "player")][string]$Role = "",
    [ValidateSet("standalone", "lan")][string]$Mode = "",
    [string]$TlsCertFile = "",
    [string]$TlsKeyFile = "",
    [string]$ManagerUrl = "",
    [string]$ManagerCaFile = "",
    [string]$ManagerBaseUrl = "",
    [string]$AdminPassword = "",
    [string]$AdminPasswordFile = "",
    [string]$PlayerUrl = "",
    [string]$BrowserPath = "",
    [string]$NodePath = "",
    [string]$TaskName = "",
    [string]$FirewallRuleName = "",
    [string]$DesktopDir = "",
    [string]$StartMenuDir = "",
    [string]$ProfileDir = "",
    [string]$LogDir = "",
    [int]$DebugPort = 0,
    [switch]$OpenFirewall,
    [switch]$NoAutoStart,
    [switch]$NoStart,
    [switch]$ConfigureOnly,
    [switch]$ForceServiceRestart,
    [switch]$AllowDataDirChange,
    [switch]$HeadlessBrowser,
    [switch]$NoAdminAutoOpen,
    [switch]$OpenAdminOnStartup
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Net.Http
$commonPath = Join-Path $PSScriptRoot "ops\install-common.ps1"
if (-not (Test-Path -LiteralPath $commonPath)) {
    $commonPath = Join-Path $PSScriptRoot "..\ops\install-common.ps1"
}
. $commonPath

if ($AdminPasswordFile) {
    $passwordTempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    $passwordFilePath = [IO.Path]::GetFullPath($AdminPasswordFile)
    if (-not $passwordFilePath.StartsWith($passwordTempRoot, [StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $passwordFilePath -PathType Leaf)) {
        throw "관리자 비밀번호 임시 파일 경로가 유효하지 않습니다."
    }
    try {
        $filePassword = [IO.File]::ReadAllText($passwordFilePath, [Text.UTF8Encoding]::new($false, $true))
        $filePassword = $filePassword.TrimEnd([char]13, [char]10)
        if ([string]::IsNullOrWhiteSpace($filePassword) -or $filePassword -eq "0000" -or $filePassword -match "[\r\n]") {
            throw "Manager LAN 설치에는 비어 있지 않은 관리자 비밀번호가 필요하며 0000은 사용할 수 없습니다."
        }
        $AdminPassword = $filePassword
    } finally {
        Remove-Item -LiteralPath $passwordFilePath -Force -ErrorAction SilentlyContinue
        $filePassword = $null
    }
}

$script:TranscriptStarted = $false
$script:InstallLogPath = $null

function Write-Step {
    param([string]$Message)
    Write-Host "[GugakSignage] $Message"
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Copy-DirectoryContents {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    Get-ChildItem -LiteralPath $Source -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force
    }
}

function New-RandomSecret {
    param([int]$ByteCount = 32)
    $bytes = [byte[]]::new($ByteCount)
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

function Protect-EnvironmentFile {
    param([string]$Path)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $Path /inheritance:r /grant:r "*$($sid):(R,W)" "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "환경 설정 파일의 ACL을 보호하지 못했습니다: $Path"
    }
}

function Copy-EnvironmentFilePreservingAcl {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    $sourceAcl = Get-Acl -LiteralPath $Source
    Copy-Item -LiteralPath $Source -Destination $Destination -Force
    Set-Acl -LiteralPath $Destination -AclObject $sourceAcl
}

function ConvertTo-EnvSetting {
    param([string]$Name, [string]$Value)
    if ($Value.Contains([char]13) -or $Value.Contains([char]10)) {
        throw "환경 변수 값에 줄바꿈이 있습니다: $Name"
    }
    $delimiter = if (-not $Value.Contains("'")) { "'" } elseif (-not $Value.Contains([char]96)) { [string][char]96 } else {
        throw "환경 변수 값에 지원되지 않는 인용 문자가 있습니다: $Name"
    }
    return $Name + "=" + $delimiter + $Value + $delimiter
}

function Test-ServiceRestartRequired {
    param(
        $PreviousConfig,
        [bool]$RoleWasExplicit,
        [string]$RequestedRole,
        [string]$RequestedMode,
        [string]$RequestedManagerUrl = "",
        [string]$RequestedManagerCaFile = "",
        [string]$RequestedTlsCertFile = "",
        [string]$RequestedTlsKeyFile = "",
        [string]$RequestedManagerBaseUrl = "",
        [string]$RequestedNodePath = "",
        [switch]$ForceServiceRestart
    )
    if (-not $PreviousConfig) { return $false }
    if ($ForceServiceRestart) { return $true }
    if ([int]$PreviousConfig.runtimeSettingsVersion -ne 1) { return $true }
    if ($RequestedNodePath -and
        -not [string]::Equals([string]$PreviousConfig.nodePath, $RequestedNodePath, [StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }
    if ($RoleWasExplicit -and [string]$PreviousConfig.role -ne $RequestedRole) { return $true }
    if ($RequestedRole -in @("manager", "integrated")) {
        if ([string]$PreviousConfig.mode -ne $RequestedMode) { return $true }
        if ($RequestedMode -eq "lan" -and (
            -not [string]::Equals([string]$PreviousConfig.tlsCertFile, $RequestedTlsCertFile, [StringComparison]::OrdinalIgnoreCase) -or
            -not [string]::Equals([string]$PreviousConfig.tlsKeyFile, $RequestedTlsKeyFile, [StringComparison]::OrdinalIgnoreCase) -or
            -not [string]::Equals([string]$PreviousConfig.managerBaseUrl, $RequestedManagerBaseUrl, [StringComparison]::OrdinalIgnoreCase)
        )) { return $true }
    }
    if ($RequestedRole -in @("integrated", "player", "player-host") -and (
        -not [string]::Equals([string]$PreviousConfig.managerUrl, $RequestedManagerUrl, [StringComparison]::OrdinalIgnoreCase) -or
        -not [string]::Equals([string]$PreviousConfig.managerCaFile, $RequestedManagerCaFile, [StringComparison]::OrdinalIgnoreCase)
    )) { return $true }
    return $false
}

function Test-ManagerTlsCertificate {
    param(
        [Security.Cryptography.X509Certificates.X509Certificate]$Certificate,
        [System.Net.Security.SslPolicyErrors]$SslPolicyErrors,
        [Security.Cryptography.X509Certificates.X509Certificate2[]]$TrustedCertificates
    )
    if (($SslPolicyErrors -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateNameMismatch) -ne 0 -or
        ($SslPolicyErrors -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateNotAvailable) -ne 0) { return $false }
    if ($SslPolicyErrors -eq [System.Net.Security.SslPolicyErrors]::None) { return $true }
    if (($SslPolicyErrors -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors) -eq 0) { return $false }
    $customChain = [Security.Cryptography.X509Certificates.X509Chain]::new()
    try {
        $customChain.ChainPolicy.RevocationMode = [Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
        $customChain.ChainPolicy.VerificationFlags = [Security.Cryptography.X509Certificates.X509VerificationFlags]::AllowUnknownCertificateAuthority
        foreach ($trustedCertificate in $TrustedCertificates) { [void]$customChain.ChainPolicy.ExtraStore.Add($trustedCertificate) }
        $built = $customChain.Build([Security.Cryptography.X509Certificates.X509Certificate2]::new($Certificate))
        $hasOnlyConfiguredTrustBoundaryErrors = @($customChain.ChainStatus | Where-Object {
            $_.Status -notin @(
                [Security.Cryptography.X509Certificates.X509ChainStatusFlags]::UntrustedRoot,
                [Security.Cryptography.X509Certificates.X509ChainStatusFlags]::PartialChain
            )
        }).Count -eq 0
        $chainRootThumbprint = if ($customChain.ChainElements.Count -gt 0) { $customChain.ChainElements[$customChain.ChainElements.Count - 1].Certificate.Thumbprint } else { "" }
        return (($built -or $hasOnlyConfiguredTrustBoundaryErrors) -and $TrustedCertificates.Thumbprint -contains $chainRootThumbprint)
    } finally {
        $customChain.Dispose()
    }
}

function Set-EnvSetting {
    param([string]$Path, [string]$Name, [string]$Value)
    $text = [IO.File]::ReadAllText($Path)
    $line = ConvertTo-EnvSetting -Name $Name -Value $Value
    if ($text -match "(?m)^$([regex]::Escape($Name))=.*$") {
        $text = [regex]::Replace($text, "(?m)^$([regex]::Escape($Name))=.*$", [System.Text.RegularExpressions.MatchEvaluator]{ param($match) $line })
    } else {
        $text = $text.TrimEnd() + [Environment]::NewLine + $line + [Environment]::NewLine
    }
    [IO.File]::WriteAllText($Path, $text, [Text.UTF8Encoding]::new($false))
}

function Find-Browser {
    $programFilesX86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
    $candidates = @(
        (Join-Path $programFilesX86 "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
        (Join-Path $programFilesX86 "Google\Chrome\Application\chrome.exe")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    throw "Microsoft Edge 또는 Google Chrome을 찾지 못했습니다. 브라우저를 설치한 뒤 다시 실행하세요."
}

function Test-TcpPortAvailable {
    param([int]$PortNumber)
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $PortNumber)
    try {
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        try { $listener.Stop() } catch { }
    }
}

function Find-DebugPort {
    for ($candidate = 9222; $candidate -le 9322; $candidate++) {
        if (Test-TcpPortAvailable -PortNumber $candidate) { return $candidate }
    }
    throw "브라우저 감시용 로컬 포트를 찾지 못했습니다."
}

function Get-InstallManifestMode {
    param(
        [Parameter(Mandatory = $true)][string]$WizardMode,
        [Parameter(Mandatory = $true)]$RuntimePreferences,
        [Parameter(Mandatory = $true)][bool]$LocalManagerTlsConfigured
    )
    if (-not $RuntimePreferences.lanEnabled) { return 'standalone' }
    if ($RuntimePreferences.managerEnabled -and -not $LocalManagerTlsConfigured) {
        throw 'Saved LAN preference requires local Manager TLS certificate, key, and HTTPS base URL before install.json can remain in LAN mode.'
    }
    return 'lan'
}

function Resolve-RoleRuntimeDefaults {
    param(
        [Parameter(Mandatory = $true)][string]$Role,
        [Parameter(Mandatory = $true)][bool]$RemotePlayerOnlySetup
    )
    # A fresh install must derive its initial Manager/Player roles from the explicitly
    # selected setup role instead of assuming an integrated Manager+Player install.
    switch ($Role) {
        'player' { return [pscustomobject][ordered]@{ managerEnabled = $false; playerEnabled = $true } }
        'manager' { return [pscustomobject][ordered]@{ managerEnabled = $true; playerEnabled = $false } }
        'all' { return [pscustomobject][ordered]@{ managerEnabled = (-not $RemotePlayerOnlySetup); playerEnabled = $true } }
    }
    throw "Cannot derive runtime defaults: unsupported setup role '$Role'."
}

function Resolve-RemotePlayerOnlySetup {
    param(
        [Parameter(Mandatory = $true)][bool]$LanSelected,
        [Parameter(Mandatory = $true)][bool]$LocalManagerTlsConfigured,
        $SavedPreferences,
        [Parameter(Mandatory = $true)][bool]$HasPreviousInstall,
        [string]$ManagerUrl = '',
        [string]$ManagerCaFile = ''
    )
    if (-not $LanSelected -or $LocalManagerTlsConfigured) { return $false }
    if ($HasPreviousInstall) {
        if (-not $SavedPreferences -or $SavedPreferences.managerEnabled) {
            throw 'Saved Manager-enabled LAN preference cannot be downgraded to remote Player-only mode without local TLS.'
        }
        return $true
    }
    if ([string]::IsNullOrWhiteSpace($ManagerUrl) -or [string]::IsNullOrWhiteSpace($ManagerCaFile) -or
        -not (Test-Path -LiteralPath $ManagerCaFile -PathType Leaf)) {
        throw 'LAN setup without local Manager TLS requires an existing remote Manager HTTPS URL and CA certificate.'
    }
    return $true
}

function Write-InstallConfig {
    param(
        [string]$ConfigPath,
        [string[]]$Shortcuts,
        [string[]]$AdminShortcuts,
        [bool]$AdminAutoOpenEnabled,
        $PreviousConfig,
        [bool]$AutoStartRegistered,
        [string]$WatchdogRole,
        [Parameter(Mandatory = $true)]$RuntimePreferences,
        [Parameter(Mandatory = $true)][bool]$LocalManagerTlsConfigured
    )
    $manifestMode = Get-InstallManifestMode -WizardMode $Mode -RuntimePreferences $RuntimePreferences -LocalManagerTlsConfigured $LocalManagerTlsConfigured
    $createdAt = if ($PreviousConfig -and $PreviousConfig.createdAt) {
        [string]$PreviousConfig.createdAt
    } else {
        [DateTime]::UtcNow.ToString("o")
    }
    $config = [ordered]@{
        schemaVersion       = 2
        product             = "GugakSignage"
        ownershipMarker     = "GugakSignage installer"
        installDir          = $InstallDir
        dataDir             = $DataDir
        envFile             = $envFile
        logDir              = $LogDir
        port                = $Port
        role                = $WatchdogRole
        setupRole           = $Role
        mode                = $manifestMode
        tlsCertFile         = $TlsCertFile
        tlsKeyFile          = $TlsKeyFile
        managerUrl          = $ManagerUrl
        managerCaFile       = $ManagerCaFile
        managerBaseUrl      = $ManagerBaseUrl
        # The legacy Player Host role always owns playback startup; a runtime-settings
        # install that keeps Player enabled without a local Manager must also open it,
        # because no Manager remains to send /api/player/launch.
        playerAutoStart     = [bool](($WatchdogRole -eq "player-host") -or
            ($RuntimePreferences.playerEnabled -and -not $RuntimePreferences.managerEnabled))
        adminUrl            = if (-not $RuntimePreferences.managerEnabled -or $Role -eq "player") { $null } elseif ($manifestMode -eq "lan" -and $ManagerBaseUrl) { $ManagerBaseUrl.TrimEnd('/') + "/admin/" } else { "http://127.0.0.1:$Port/admin/" }
        playerUrl           = "http://127.0.0.1:43127/player/"
        browserPath         = $BrowserPath
        nodePath            = $NodePath
        profileDir          = $ProfileDir
        taskName            = $TaskName
        firewallRuleName    = $FirewallRuleName
        debugPort           = $DebugPort
        runtimeSettingsVersion = 1
        playerHostPort      = 43127
        localSettingsPort   = 43128
        browserHeadless     = $useHeadlessBrowser
        shortcuts           = $Shortcuts
        adminShortcuts      = $AdminShortcuts
        adminAutoOpen       = [ordered]@{
            enabled = $AdminAutoOpenEnabled
        }
        autoStartRegistered = $AutoStartRegistered
        autoStartEnabled    = [bool]$RuntimePreferences.autoStartEnabled
        createdAt           = $createdAt
        updatedAt           = [DateTime]::UtcNow.ToString("o")
        watchdog            = [ordered]@{
            healthIntervalMs              = 5000
            browserCheckIntervalMs        = 15000
            serverStartupGraceMs          = 120000
            browserStartupGraceMs         = 120000
            browserTargetMissingGraceMs   = 15000
            serverHealthFailureThreshold  = 5
            browserHealthFailureThreshold = 3
            serverHeartbeatMaxAgeMs       = 90000
            serverBackoffInitialMs        = 2000
            serverBackoffMaxMs            = 60000
            browserBackoffInitialMs       = 3000
            browserBackoffMaxMs           = 60000
            maxConsecutiveFailures        = 8
            stableResetMs                 = 60000
            logMaxBytes                   = 5242880
        }
    }
    $json = $config | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText($ConfigPath, $json, [Text.UTF8Encoding]::new($false))
}

function Get-OrCreateRuntimePreferences {
    param(
        [Parameter(Mandatory = $true)][string]$PreferencesPath,
        $PreviousConfig,
        [Parameter(Mandatory = $true)][bool]$EffectiveAutoStartEnabled,
        [bool]$DefaultManagerEnabled = $true,
        [bool]$DefaultPlayerEnabled = $true,
        [bool]$DefaultLanEnabled = $false,
        [switch]$ReadOnly,
        [switch]$NetworkModeWasExplicit,
        [bool]$RequestedLanEnabled = $false
    )

    function Read-ValidatedPreferences {
        param([string]$Path)
        try {
            $value = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($Path, [Text.UTF8Encoding]::new($false, $true))) -ErrorAction Stop
        } catch {
            throw "Invalid runtime-preferences.json: $($_.Exception.Message)"
        }
        $expected = @('version', 'managerEnabled', 'playerEnabled', 'lanEnabled', 'autoStartEnabled')
        $actual = @($value.PSObject.Properties.Name)
        if ($null -eq $value -or $value -is [Array] -or $actual.Count -ne $expected.Count -or
            @($actual | Where-Object { $_ -notin $expected }).Count -gt 0 -or
            @($expected | Where-Object { $_ -notin $actual }).Count -gt 0 -or
            $value.version -ne 1 -or $value.managerEnabled -isnot [bool] -or
            $value.playerEnabled -isnot [bool] -or $value.lanEnabled -isnot [bool] -or
            $value.autoStartEnabled -isnot [bool]) {
            throw 'Invalid runtime-preferences.json: expected version 1 and four boolean settings.'
        }
        return [pscustomobject][ordered]@{
            version = 1
            managerEnabled = $value.managerEnabled
            playerEnabled = $value.playerEnabled
            lanEnabled = $value.lanEnabled
            autoStartEnabled = $value.autoStartEnabled
        }
    }

    if (Test-Path -LiteralPath $PreferencesPath -PathType Leaf) {
        $preferences = Read-ValidatedPreferences -Path $PreferencesPath
        if ($NetworkModeWasExplicit -and $preferences.lanEnabled -ne $RequestedLanEnabled) {
            $preferences.lanEnabled = $RequestedLanEnabled
            if (-not $ReadOnly) {
                $temporary = $PreferencesPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
                $backup = $PreferencesPath + '.' + [guid]::NewGuid().ToString('N') + '.bak'
                try {
                    [IO.File]::WriteAllText($temporary, ($preferences | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
                    [IO.File]::Replace($temporary, $PreferencesPath, $backup)
                } finally {
                    Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
                    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
                }
            }
        }
        return $preferences
    }
    $legacyRole = if ($PreviousConfig -and $PreviousConfig.setupRole) { [string]$PreviousConfig.setupRole } elseif ($PreviousConfig -and $PreviousConfig.role) { [string]$PreviousConfig.role } elseif ($PreviousConfig) { 'integrated' } else { '' }
    switch ($legacyRole) {
        '' { $managerEnabled = $DefaultManagerEnabled; $playerEnabled = $DefaultPlayerEnabled; break }
        { $_ -in @('all', 'integrated') } { $managerEnabled = $true; $playerEnabled = $true; break }
        'manager' { $managerEnabled = $true; $playerEnabled = $false; break }
        { $_ -in @('player', 'player-host') } { $managerEnabled = $false; $playerEnabled = $true; break }
        default { throw "Cannot migrate runtime preferences: unsupported legacy role '$legacyRole'." }
    }
    $preferences = [pscustomobject][ordered]@{
        version = 1
        managerEnabled = [bool]$managerEnabled
        playerEnabled = [bool]$playerEnabled
        lanEnabled = if ($NetworkModeWasExplicit) { $RequestedLanEnabled } elseif ($PreviousConfig) { [bool]($PreviousConfig.mode -eq 'lan') } else { $DefaultLanEnabled }
        autoStartEnabled = $EffectiveAutoStartEnabled
    }
    if ($ReadOnly) { return $preferences }
    $parent = Split-Path -Parent $PreferencesPath
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    $temporary = $PreferencesPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temporary, ($preferences | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
        try { [IO.File]::Move($temporary, $PreferencesPath) }
        catch {
            if (Test-Path -LiteralPath $PreferencesPath -PathType Leaf) { return Read-ValidatedPreferences -Path $PreferencesPath }
            throw
        }
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
    return $preferences
}

function New-Shortcut {
    param(
        [string]$ShortcutPath,
        [string]$Description
    )
    $parent = Split-Path -Parent $ShortcutPath
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    return Save-WindowsShortcut -ShortcutPath $ShortcutPath `
        -TargetPath (Join-Path $env:SystemRoot "System32\wscript.exe") `
        -Arguments ('//B //NoLogo "' + (Join-Path $InstallDir "ops\watchdog-launch.vbs") + '"') `
        -WorkingDirectory $InstallDir -Description $Description -IconPath $BrowserPath
}

function New-AdminShortcut {
    param(
        [string]$ShortcutPath,
        [string]$Description
    )
    $parent = Split-Path -Parent $ShortcutPath
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    return Save-WindowsShortcut -ShortcutPath $ShortcutPath `
        -TargetPath (Join-Path $env:SystemRoot "System32\wscript.exe") `
        -Arguments ('//B //NoLogo "' + (Join-Path $InstallDir "ops\admin-launch.vbs") + '"') `
        -WorkingDirectory $InstallDir -Description $Description -IconPath $BrowserPath
}

function Test-AdminShortcutOwnedByInstall {
    param([string]$ShortcutPath, [string]$InstallDir)
    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { return $true }
    $targetPath = [GugakShortcutNative]::GetTargetPath($ShortcutPath)
    $arguments = [GugakShortcutNative]::GetArguments($ShortcutPath)
    $workingDirectory = [GugakShortcutNative]::GetWorkingDirectory($ShortcutPath)
    $wscript = Join-Path $env:SystemRoot "System32\wscript.exe"
    $launcher = Join-Path $InstallDir "ops\admin-launch.vbs"
    if ((Test-PathEqual -Left $targetPath -Right $wscript) -and
        $arguments.IndexOf($launcher, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
        (Test-PathEqual -Left $workingDirectory -Right $InstallDir)) { return $true }
    return $false
}

function Test-SettingsShortcutOwnedByInstall {
    param([string]$ShortcutPath, [string]$InstallDir)
    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { return $true }
    $targetPath = [GugakShortcutNative]::GetTargetPath($ShortcutPath)
    $arguments = [GugakShortcutNative]::GetArguments($ShortcutPath).Trim()
    $workingDirectory = [GugakShortcutNative]::GetWorkingDirectory($ShortcutPath)
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $settingsScript = Join-Path $InstallDir 'ops\open-settings.ps1'
    $expectedArguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $settingsScript + '"'
    return ((Test-PathEqual -Left $targetPath -Right $powershell) -and
        [string]::Equals($arguments, $expectedArguments, [StringComparison]::OrdinalIgnoreCase) -and
        (Test-PathEqual -Left $workingDirectory -Right $InstallDir))
}

function New-SettingsShortcut {
    param([string]$ShortcutPath, [string]$Description)
    $parent = Split-Path -Parent $ShortcutPath
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    return Save-WindowsShortcut -ShortcutPath $ShortcutPath `
        -TargetPath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
        -Arguments ('-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $InstallDir 'ops\open-settings.ps1') + '"') `
        -WorkingDirectory $InstallDir -Description $Description -IconPath $BrowserPath
}

function Register-WatchdogTask {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing -and -not (Test-ScheduledTaskOwnedByInstall -Task $existing -InstallDir $InstallDir)) {
        throw "같은 이름의 다른 작업 스케줄러 항목이 있습니다. 덮어쓰지 않았습니다: $TaskName"
    }
    $wscript = Join-Path $env:SystemRoot "System32\wscript.exe"
    $launcher = Join-Path $InstallDir "ops\watchdog-launch.vbs"
    $taskArguments = '//B //NoLogo "' + $launcher + '"'
    $action = New-ScheduledTaskAction -Execute $wscript -Argument $taskArguments -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
    $trigger.Delay = "PT15S"
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
    $settings.Hidden = $true
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description "GugakSignage installer; installDir=$InstallDir; Watchdog auto-start" -Force | Out-Null
}

function Get-InstallHealthTarget {
    param(
        [Parameter(Mandatory = $true)]$RuntimePreferences,
        [Parameter(Mandatory = $true)][string]$WatchdogRole,
        [Parameter(Mandatory = $true)][string]$NetworkMode,
        [Parameter(Mandatory = $true)][int]$ManagerPort,
        [string]$HttpsManagerBaseUrl = ""
    )
    if (-not $RuntimePreferences.managerEnabled) {
        return [pscustomobject]@{ url = 'http://127.0.0.1:43128/api/health'; service = 'gugak-local-settings' }
    }
    if ($WatchdogRole -in @('integrated', 'manager') -and $NetworkMode -eq 'lan') {
        return [pscustomobject]@{
            url = $HttpsManagerBaseUrl.TrimEnd('/') + '/api/health'
            service = 'gugak-signage'
            fallbackUrl = 'http://127.0.0.1:43128/api/health'
            fallbackService = 'gugak-local-settings'
        }
    }
    if ($WatchdogRole -in @('integrated', 'manager')) {
        return [pscustomobject]@{
            url = "http://127.0.0.1:$ManagerPort/api/health"
            service = 'gugak-signage'
            fallbackUrl = 'http://127.0.0.1:43128/api/health'
            fallbackService = 'gugak-local-settings'
        }
    }
    if ($WatchdogRole -eq 'player-host') {
        return [pscustomobject]@{ url = 'http://127.0.0.1:43127/api/health'; service = 'gugak-player-host' }
    }
    return [pscustomobject]@{
        url = "http://127.0.0.1:$ManagerPort/api/health"
        service = 'gugak-signage'
        fallbackUrl = 'http://127.0.0.1:43128/api/health'
        fallbackService = 'gugak-local-settings'
    }
}

function Resolve-InstallHealthStatus {
    param(
        [Parameter(Mandatory = $true)][bool]$ManagerEnabled,
        [Parameter(Mandatory = $true)][bool]$ManagerHealthy,
        [Parameter(Mandatory = $true)][bool]$SettingsHealthy,
        [string]$PrimaryService = 'gugak-signage'
    )
    if ($PrimaryService -eq 'gugak-local-settings' -and $SettingsHealthy) { return 'settings-ready' }
    if ($ManagerHealthy) {
        if ($PrimaryService -eq 'gugak-local-settings') { return 'settings-ready' }
        if ($PrimaryService -eq 'gugak-signage' -and $ManagerEnabled) { return 'manager-ready' }
        return 'service-ready'
    }
    if ($ManagerEnabled -and $PrimaryService -eq 'gugak-signage' -and $SettingsHealthy) { return 'settings-recovery' }
    return 'unhealthy'
}

function Wait-ServerHealth {
    param([int]$TimeoutSeconds = 150)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $trustedCertificates = @()
    $tlsValidationError = ''
    if ($watchdogRole -in @("integrated", "manager") -and $Mode -eq "lan" -and $TlsCertFile -and (Test-Path -LiteralPath $TlsCertFile -PathType Leaf)) {
        try {
            $pemText = [IO.File]::ReadAllText($TlsCertFile)
            foreach ($certificateMatch in [regex]::Matches($pemText, '(?s)-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----')) {
                $certificateBytes = [Convert]::FromBase64String(($certificateMatch.Groups[1].Value -replace '\s', ''))
                $trustedCertificates += [Security.Cryptography.X509Certificates.X509Certificate2]::new($certificateBytes)
            }
            if ($trustedCertificates.Count -eq 0) { throw "Manager HTTPS certificate contains no readable PEM certificates: $TlsCertFile" }
        } catch {
            $tlsValidationError = $_.Exception.Message
            foreach ($trustedCertificate in $trustedCertificates) { $trustedCertificate.Dispose() }
            $trustedCertificates = @()
        }
        if ($trustedCertificates.Count -gt 0) {
            $certificateValidator = (Get-Command Test-ManagerTlsCertificate -CommandType Function -ErrorAction Stop).ScriptBlock
            $handler.ServerCertificateCustomValidationCallback = {
                param($request, $certificate, $chain, $sslPolicyErrors)
                return (& $certificateValidator -Certificate $certificate -SslPolicyErrors $sslPolicyErrors -TrustedCertificates $trustedCertificates)
            }.GetNewClosure()
        }
    }
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    $savedRuntimePreferences = Get-OrCreateRuntimePreferences -PreferencesPath (Join-Path $DataDir 'control\runtime-preferences.json') -PreviousConfig $previousConfig -EffectiveAutoStartEnabled $false -DefaultManagerEnabled $roleRuntimeDefaults.managerEnabled -DefaultPlayerEnabled $roleRuntimeDefaults.playerEnabled -DefaultLanEnabled ($networkModeSelected -eq 'lan') -ReadOnly
    $healthTarget = Get-InstallHealthTarget -RuntimePreferences $savedRuntimePreferences -WatchdogRole $watchdogRole -NetworkMode $Mode -ManagerPort $Port -HttpsManagerBaseUrl $ManagerBaseUrl
    $healthUrl = $healthTarget.url
    $healthService = $healthTarget.service
    $currentInstallConfig = if (Test-Path -LiteralPath $configPath -PathType Leaf) { Read-JsonFile -Path $configPath } else { $null }
    $runtimeSettingsEnabled = $currentInstallConfig -and $currentInstallConfig.runtimeSettingsVersion -eq 1
    $settingsRecoveryAfter = [DateTime]::UtcNow.AddSeconds([Math]::Min(20, $TimeoutSeconds))
    try {
        while ([DateTime]::UtcNow -lt $deadline) {
            $primaryHealthy = $false
            $settingsHealthy = $false
            try {
                $content = $client.GetStringAsync($healthUrl).GetAwaiter().GetResult()
                $response = $content | ConvertFrom-Json
                $primaryHealthy = [bool]($response.ok -and $response.service -eq $healthService)
                if ($tlsValidationError -and $healthService -eq 'gugak-signage' -and $Mode -eq 'lan') { $primaryHealthy = $false }
            } catch {
            }
            if ($healthService -eq 'gugak-local-settings') { $settingsHealthy = $primaryHealthy }
            if ($primaryHealthy) {
                $status = Resolve-InstallHealthStatus -ManagerEnabled $savedRuntimePreferences.managerEnabled -ManagerHealthy $true -SettingsHealthy $settingsHealthy -PrimaryService $healthService
                if ($status -eq 'manager-ready' -or $status -eq 'settings-ready' -or $status -eq 'service-ready') { return $status }
            }
            if ($runtimeSettingsEnabled -and $healthService -eq 'gugak-signage' -and
                [DateTime]::UtcNow -ge $settingsRecoveryAfter -and $healthTarget.fallbackUrl) {
                try {
                    $settingsContent = $client.GetStringAsync([string]$healthTarget.fallbackUrl).GetAwaiter().GetResult()
                    $settingsResponse = $settingsContent | ConvertFrom-Json
                    $settingsHealthy = [bool]($settingsResponse.ok -and $settingsResponse.service -eq [string]$healthTarget.fallbackService)
                } catch {
                    $settingsHealthy = $false
                }
                $status = Resolve-InstallHealthStatus -ManagerEnabled $savedRuntimePreferences.managerEnabled -ManagerHealthy $false -SettingsHealthy $settingsHealthy -PrimaryService $healthService
                if ($status -eq 'settings-recovery') {
                    $detail = if ($tlsValidationError) { " TLS validation detail: $tlsValidationError" } else { '' }
                    Write-Step "SETTINGS RECOVERY ONLY: Manager health failed and Manager is not ready. Use local settings to disable Manager/LAN; repair TLS setup before enabling LAN again.$detail"
                    return $status
                }
            }
            Start-Sleep -Milliseconds 500
        }
    } finally {
        $client.Dispose()
        foreach ($trustedCertificate in $trustedCertificates) { $trustedCertificate.Dispose() }
    }
    if ($tlsValidationError) { Write-Step "Manager TLS health validation did not complete: $tlsValidationError" }
    return 'unhealthy'
}

$isAdmin = Test-IsAdministrator
if (-not $InstallDir) {
    $InstallDir = if ($isAdmin) {
        Join-Path $env:ProgramFiles "GugakSignage"
    } else {
        Join-Path $env:LOCALAPPDATA "Programs\GugakSignage"
    }
}
$InstallDir = Get-NormalizedPath -Path $InstallDir

$configPath = Join-Path $InstallDir "install.json"
$previousConfig = if (Test-Path -LiteralPath $configPath) {
    Read-JsonFile -Path $configPath
} else {
    $null
}
$preInstallRuntimePreferences = $null
if ($previousConfig -and $previousConfig.dataDir) {
    $priorAutoStartEnabled = if ($previousConfig.PSObject.Properties.Name -contains 'autoStartEnabled') {
        [bool]$previousConfig.autoStartEnabled
    } else {
        [bool]$previousConfig.autoStartRegistered
    }
    $priorPreferencesPath = Join-Path ([string]$previousConfig.dataDir) 'control\runtime-preferences.json'
    $preInstallRuntimePreferences = Get-OrCreateRuntimePreferences -PreferencesPath $priorPreferencesPath `
        -PreviousConfig $previousConfig -EffectiveAutoStartEnabled $priorAutoStartEnabled -ReadOnly
}
$roleExplicit = $PSBoundParameters.ContainsKey("Role") -and $Role
$modeExplicit = $PSBoundParameters.ContainsKey("Mode") -and -not [string]::IsNullOrWhiteSpace($Mode)
if (-not $roleExplicit) { $Role = "all" }
if (-not $Mode) { $Mode = if ($previousConfig -and $previousConfig.mode) { [string]$previousConfig.mode } else { "standalone" } }
$networkModeSelected = $Mode
$remotePlayerOnlySetup = $false
if (-not $TlsCertFile -and $previousConfig) { $TlsCertFile = [string]$previousConfig.tlsCertFile }
if (-not $TlsKeyFile -and $previousConfig) { $TlsKeyFile = [string]$previousConfig.tlsKeyFile }
if (-not $ManagerUrl -and $previousConfig) { $ManagerUrl = [string]$previousConfig.managerUrl }
if (-not $ManagerCaFile -and $previousConfig) { $ManagerCaFile = [string]$previousConfig.managerCaFile }
if (-not $ManagerBaseUrl -and $previousConfig) { $ManagerBaseUrl = [string]$previousConfig.managerBaseUrl }
if ($Role -eq "player" -and $Mode -ne "lan") { throw "Player-only installs require LAN mode and an HTTPS Manager." }
if ($Role -in @("all", "manager") -and $Mode -eq "lan") {
    $hasLocalTlsCert = -not [string]::IsNullOrWhiteSpace($TlsCertFile)
    $hasLocalTlsKey = -not [string]::IsNullOrWhiteSpace($TlsKeyFile)
    if ($hasLocalTlsCert -ne $hasLocalTlsKey) { throw "Local Manager LAN TLS requires both a certificate and private key." }
    if (-not $hasLocalTlsCert) {
        $remotePlayerOnlySetup = Resolve-RemotePlayerOnlySetup -LanSelected $true `
            -LocalManagerTlsConfigured $false -SavedPreferences $preInstallRuntimePreferences `
            -HasPreviousInstall ([bool]$previousConfig) -ManagerUrl $ManagerUrl -ManagerCaFile $ManagerCaFile
        if ($remotePlayerOnlySetup) {
            $Mode = "standalone"
            Write-Step "Remote Player-only LAN setup selected; local Manager remains disabled until TLS is configured."
        }
    } else {
        if (!(Test-Path -LiteralPath $TlsCertFile -PathType Leaf) -or !(Test-Path -LiteralPath $TlsKeyFile -PathType Leaf)) { throw "LAN setup requires existing TLS certificate and key files." }
        if (-not $ManagerUrl) { $ManagerUrl = $ManagerBaseUrl }
        if (-not $ManagerCaFile) { $ManagerCaFile = $TlsCertFile }
    }
}
if ($ManagerUrl -or $ManagerCaFile) {
    $remoteManagerUri = $null
    if (-not [Uri]::TryCreate($ManagerUrl, [UriKind]::Absolute, [ref]$remoteManagerUri) -or
        $remoteManagerUri.Scheme -ne "https" -or $remoteManagerUri.UserInfo -or $remoteManagerUri.Query -or $remoteManagerUri.Fragment -or
        ($remoteManagerUri.AbsolutePath -ne "/" -and $remoteManagerUri.AbsolutePath -ne "") -or
        -not $ManagerCaFile -or -not (Test-Path -LiteralPath $ManagerCaFile -PathType Leaf)) {
        throw "Remote Player Manager setup requires an HTTPS base URL and an existing CA certificate file."
    }
    $ManagerUrl = $remoteManagerUri.GetLeftPart([UriPartial]::Authority).TrimEnd('/')
    $ManagerCaFile = (Resolve-Path -LiteralPath $ManagerCaFile).Path
}
if ($Role -in @("all", "manager") -and $Mode -eq "lan") {
    $TlsCertFile = (Resolve-Path -LiteralPath $TlsCertFile).Path
    $TlsKeyFile = (Resolve-Path -LiteralPath $TlsKeyFile).Path
    $managerBaseUri = $null
    if (-not [Uri]::TryCreate($ManagerBaseUrl, [UriKind]::Absolute, [ref]$managerBaseUri) -or
        $managerBaseUri.Scheme -ne "https" -or $managerBaseUri.UserInfo -or $managerBaseUri.Query -or $managerBaseUri.Fragment -or
        ($managerBaseUri.AbsolutePath -ne "/" -and $managerBaseUri.AbsolutePath -ne "")) {
        throw "LAN Manager requires an HTTPS base URL with no path, query, or fragment."
    }
    $ManagerBaseUrl = $managerBaseUri.GetLeftPart([UriPartial]::Authority).TrimEnd('/')
}
if ($Role -eq "player" -and $Mode -eq "lan") {
    $managerUri = $null
    if (-not [Uri]::TryCreate($ManagerUrl, [UriKind]::Absolute, [ref]$managerUri) -or $managerUri.Scheme -ne "https") { throw "LAN Player requires an HTTPS Manager URL." }
    if (-not $ManagerCaFile -or !(Test-Path -LiteralPath $ManagerCaFile -PathType Leaf)) { throw "LAN Player requires an existing CA certificate file." }
    $ManagerCaFile = (Resolve-Path -LiteralPath $ManagerCaFile).Path
}
if ($Role -eq "player" -and $ManagerUrl) {
    $managerUri = $null
    if (-not [Uri]::TryCreate($ManagerUrl, [UriKind]::Absolute, [ref]$managerUri)) { throw "Player Host Manager URL must be an absolute HTTP(S) URL." }
    $managerAddress = $null
    $isLoopbackManager = $managerUri.Host -eq "localhost" -or
        ([Net.IPAddress]::TryParse($managerUri.Host, [ref]$managerAddress) -and [Net.IPAddress]::IsLoopback($managerAddress))
    if ($managerUri.Scheme -ne "https" -and -not $isLoopbackManager) { throw "Player Host requires HTTPS for every non-loopback Manager URL." }
}
$watchdogRole = switch ($Role) { "all" { "integrated" } "manager" { "manager" } "player" { "player-host" } }
if ($previousConfig -and -not (Test-PathEqual -Left ([string]$previousConfig.installDir) -Right $InstallDir)) {
    throw "기존 install.json의 설치 경로가 현재 대상과 다릅니다. 다른 설치를 덮어쓰지 않습니다: $($previousConfig.installDir)"
}
$useHeadlessBrowser = if ($PSBoundParameters.ContainsKey("HeadlessBrowser")) {
    [bool]$HeadlessBrowser
} elseif ($previousConfig -and $previousConfig.browserHeadless -eq $true) {
    $true
} else {
    $false
}

$adminAutoOpenEnabled = if ($NoAdminAutoOpen) {
    $false
} elseif ($useHeadlessBrowser) {
    $false
} elseif ($OpenAdminOnStartup) {
    $true
} elseif ($previousConfig -and ($previousConfig.PSObject.Properties.Name -contains "adminAutoOpen") -and
    $null -ne $previousConfig.adminAutoOpen -and
    ($previousConfig.adminAutoOpen.PSObject.Properties.Name -contains "enabled")) {
    [bool]$previousConfig.adminAutoOpen.enabled
} else {
    $true
}
if ($Role -eq "player") { $adminAutoOpenEnabled = $false }
$defaultDataDir = if ($isAdmin) {
    Join-Path $env:ProgramData "GugakSignage"
} else {
    Join-Path $env:LOCALAPPDATA "GugakSignage"
}
$resolvedData = Resolve-InstallerDataDir -InstallDir $InstallDir -DefaultDataDir $defaultDataDir
$previousDataDir = if ($resolvedData.HasPreviousEvidence) { [string]$resolvedData.DataDir } else { "" }

$dataDirWasExplicit = -not [string]::IsNullOrWhiteSpace($DataDir)
if (-not $dataDirWasExplicit) {
    $DataDir = [string]$resolvedData.DataDir
}
$DataDir = Get-NormalizedPath -Path $DataDir
$dataDirChanged = $previousDataDir -and -not (Test-PathEqual -Left $previousDataDir -Right $DataDir)
if ($dataDirChanged -and -not $AllowDataDirChange) {
    throw "기존 데이터 폴더와 다른 경로가 지정되었습니다. 새 빈 데이터 폴더가 생길 수 있으므로 -AllowDataDirChange로 명시 확인한 경우에만 변경합니다. 기존: $previousDataDir, 요청: $DataDir"
}

Assert-DataDirOutsideInstall -InstallDir $InstallDir -DataDir $DataDir
$roleRuntimeDefaults = Resolve-RoleRuntimeDefaults -Role $Role -RemotePlayerOnlySetup $remotePlayerOnlySetup
$preinstallRuntimePreferences = Get-OrCreateRuntimePreferences -PreferencesPath (Join-Path $DataDir 'control\runtime-preferences.json') `
    -PreviousConfig $previousConfig -EffectiveAutoStartEnabled $false `
    -DefaultManagerEnabled $roleRuntimeDefaults.managerEnabled -DefaultPlayerEnabled $roleRuntimeDefaults.playerEnabled `
    -DefaultLanEnabled ($networkModeSelected -eq 'lan') -ReadOnly
$effectiveRuntimeMode = if ($modeExplicit) { $networkModeSelected } elseif ($preinstallRuntimePreferences.lanEnabled) { 'lan' } else { 'standalone' }

$preferencesPath = Join-Path $DataDir 'control\runtime-preferences.json'
$preInstallRuntimePreferences = Get-OrCreateRuntimePreferences -PreferencesPath $preferencesPath -PreviousConfig $previousConfig `
    -EffectiveAutoStartEnabled $false -DefaultManagerEnabled $roleRuntimeDefaults.managerEnabled -DefaultPlayerEnabled $roleRuntimeDefaults.playerEnabled `
    -DefaultLanEnabled (($networkModeSelected -eq 'lan') -and -not $remotePlayerOnlySetup) -ReadOnly
$Mode = if ($modeExplicit) { $networkModeSelected } elseif ($preInstallRuntimePreferences.lanEnabled) { 'lan' } else { 'standalone' }
$managerLanSettingsEnabled = [bool]($preInstallRuntimePreferences.managerEnabled -and
    ($Role -in @('all', 'manager')) -and $Mode -eq 'lan')

if ($managerLanSettingsEnabled) {
    $bootstrapEnvFile = Join-Path $DataDir ".env"
    if (-not (Test-Path -LiteralPath $bootstrapEnvFile -PathType Leaf)) {
        $legacyBootstrapEnv = Join-Path $InstallDir ".env"
        if (Test-Path -LiteralPath $legacyBootstrapEnv -PathType Leaf) { $bootstrapEnvFile = $legacyBootstrapEnv }
    }
    $existingAdminPassword = if (Test-Path -LiteralPath $bootstrapEnvFile -PathType Leaf) {
        Get-EnvValue -EnvFile $bootstrapEnvFile -Name "ADMIN_PASSWORD"
    } else {
        ""
    }
    if ([string]::IsNullOrWhiteSpace($existingAdminPassword) -or $existingAdminPassword -eq "0000") {
        if ([string]::IsNullOrWhiteSpace($AdminPassword) -and -not $ConfigureOnly) {
            $AdminPassword = Read-Host "Manager LAN 관리자 비밀번호 (0000 제외)"
        }
        if ([string]::IsNullOrWhiteSpace($AdminPassword) -or $AdminPassword -eq "0000" -or $AdminPassword -match "[\r\n]") {
            throw "Manager LAN 설치에는 비어 있지 않은 관리자 비밀번호가 필요하며 0000은 사용할 수 없습니다."
        }
    }
}

$existingDataDetected = [bool]$resolvedData.HasPreviousEvidence
if (Test-Path -LiteralPath (Join-Path $DataDir "signage.sqlite")) { $existingDataDetected = $true }
if (Test-Path -LiteralPath (Join-Path $DataDir ".env")) { $existingDataDetected = $true }
if ($previousDataDir -and (Test-Path -LiteralPath (Join-Path $previousDataDir "signage.sqlite"))) {
    $existingDataDetected = $true
}

if (-not $TaskName) {
    $TaskName = if ($previousConfig -and $previousConfig.taskName) { [string]$previousConfig.taskName } else { "GugakSignage-Watchdog" }
}
if (-not $FirewallRuleName) {
    $FirewallRuleName = if ($previousConfig -and $previousConfig.firewallRuleName) { [string]$previousConfig.firewallRuleName } else { "GugakSignage-Server" }
}
if (-not $ProfileDir) {
    $ProfileDir = if ($previousConfig -and $previousConfig.profileDir) {
        [string]$previousConfig.profileDir
    } else {
        Join-Path $env:LOCALAPPDATA "GugakSignagePlayer"
    }
}
$ProfileDir = Get-NormalizedPath -Path $ProfileDir

$previousShortcuts = @()
if ($previousConfig -and $previousConfig.shortcuts -and -not $dataDirChanged) {
    $previousShortcuts = @($previousConfig.shortcuts | ForEach-Object { [string]$_ })
}
$previousAdminShortcuts = @()
if ($previousConfig -and $previousConfig.adminShortcuts -and -not $dataDirChanged) {
    $previousAdminShortcuts = @($previousConfig.adminShortcuts | ForEach-Object { [string]$_ })
}
$settingsShortcutPaths = @()
if ($DesktopDir -or $StartMenuDir -or $previousShortcuts.Count -lt 2) {
    if (-not $DesktopDir) { $DesktopDir = [Environment]::GetFolderPath("Desktop") }
    if (-not $StartMenuDir) {
        $StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\열린안내판"
    }
    $shortcutPaths = @(
        (Join-Path (Get-NormalizedPath -Path $DesktopDir) "열린안내판.lnk"),
        (Join-Path (Get-NormalizedPath -Path $StartMenuDir) "열린안내판.lnk")
    )
    $adminShortcutPaths = @(
        (Join-Path (Get-NormalizedPath -Path $DesktopDir) "열린안내판 관리자.lnk"),
        (Join-Path (Get-NormalizedPath -Path $StartMenuDir) "열린안내판 관리자.lnk")
    )
    $settingsShortcutPaths = @(
        (Join-Path (Get-NormalizedPath -Path $DesktopDir) "열린안내판 설정.lnk"),
        (Join-Path (Get-NormalizedPath -Path $StartMenuDir) "열린안내판 설정.lnk")
    )
} else {
    $shortcutPaths = @($previousShortcuts | Where-Object { [IO.Path]::GetFileName($_) -ne "열린안내판 설정.lnk" } | ForEach-Object { Join-Path (Split-Path -Parent $_) "열린안내판.lnk" } | Select-Object -Unique)
    $settingsShortcutPaths = @($previousShortcuts | ForEach-Object { Join-Path (Split-Path -Parent $_) "열린안내판 설정.lnk" } | Select-Object -Unique)
    $adminShortcutPaths = if ($previousAdminShortcuts.Count -eq 2) {
        @($previousAdminShortcuts | ForEach-Object { Join-Path (Split-Path -Parent $_) "열린안내판 관리자.lnk" })
    } else {
        @(
            (Join-Path (Split-Path -Parent $previousShortcuts[0]) "열린안내판 관리자.lnk"),
            (Join-Path (Split-Path -Parent $previousShortcuts[1]) "열린안내판 관리자.lnk")
        )
    }
}

$bundledInstallNode = Join-Path $InstallDir 'runtime\node-v24.22.3-win-x64\node.exe'
if ($previousConfig -and $NodePath -and
    (Test-PathEqual -Left $NodePath -Right $bundledInstallNode) -and
    $previousConfig.nodePath -and (Test-Path -LiteralPath ([string]$previousConfig.nodePath) -PathType Leaf)) {
    # Preserve existing executable-scoped firewall rules and running service identity.
    $NodePath = [string]$previousConfig.nodePath
}
$roleChanged = $previousConfig -and $roleExplicit -and ([string]$previousConfig.role -ne $watchdogRole)
$serviceRestartRequired = Test-ServiceRestartRequired -PreviousConfig $previousConfig -RoleWasExplicit $roleExplicit -RequestedRole $watchdogRole -RequestedMode $effectiveRuntimeMode `
    -RequestedManagerUrl $ManagerUrl -RequestedManagerCaFile $ManagerCaFile -RequestedTlsCertFile $TlsCertFile -RequestedTlsKeyFile $TlsKeyFile -RequestedManagerBaseUrl $ManagerBaseUrl -RequestedNodePath $NodePath `
    -ForceServiceRestart:$ForceServiceRestart
if ($roleChanged -and $dataDirChanged) { throw "Role changes cannot be combined with a data-folder change." }
if ($Role -eq "manager") { $shortcutPaths = @(); $adminShortcutPaths = @($adminShortcutPaths) }
if ($Role -eq "player") {
    $shortcutPaths = @($shortcutPaths | ForEach-Object { Join-Path (Split-Path -Parent $_) "열린안내판 재생기.lnk" })
    $adminShortcutPaths = @()
}

if (-not $LogDir) {
    $LogDir = if ($previousConfig -and $previousConfig.logDir -and -not $dataDirChanged) {
        [string]$previousConfig.logDir
    } else {
        Join-Path $DataDir "logs"
    }
}
$LogDir = Get-NormalizedPath -Path $LogDir

New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "control") -Force | Out-Null
$stamp = [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss")
$script:InstallLogPath = Join-Path $LogDir "install-$stamp.log"
Start-Transcript -LiteralPath $script:InstallLogPath -Append | Out-Null
$script:TranscriptStarted = $true

try {
    Write-Step "설치 시작"
    Write-Step "설치 폴더: $InstallDir"
    Write-Step "데이터 폴더: $DataDir"
    if ($previousDataDir) {
        Write-Step "기존 데이터 경로를 기본값으로 사용: $previousDataDir"
    }
    if ($dataDirChanged) {
        Write-Step "명시 확인에 따라 데이터 경로 변경: $previousDataDir -> $DataDir"
    }

    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and -not (Test-ScheduledTaskOwnedByInstall -Task $task -InstallDir $InstallDir)) {
        throw "같은 이름의 다른 작업 스케줄러 항목이 있습니다. 덮어쓰지 않았습니다: $TaskName"
    }
    foreach ($shortcutPath in $shortcutPaths) {
        if (-not (Test-ShortcutOwnedByInstall -ShortcutPath $shortcutPath -InstallDir $InstallDir)) {
            throw "기존 GugakSignage 바로가기가 이 설치의 것이 아닙니다. 덮어쓰지 않았습니다: $shortcutPath"
        }
    }
    foreach ($settingsShortcutPath in $settingsShortcutPaths) {
        if (-not (Test-SettingsShortcutOwnedByInstall -ShortcutPath $settingsShortcutPath -InstallDir $InstallDir)) {
            throw "기존 설정 바로가기가 이 설치의 것이 아닙니다. 덮어쓰지 않았습니다: $settingsShortcutPath"
        }
    }
    foreach ($adminShortcutPath in $adminShortcutPaths) {
        if (-not (Test-AdminShortcutOwnedByInstall -ShortcutPath $adminShortcutPath -InstallDir $InstallDir)) {
            throw "기존 GugakSignage 관리자 바로가기가 이 설치의 것이 아닙니다. 덮어쓰지 않았습니다: $adminShortcutPath"
        }
    }

    if (-not $NodePath) {
        $nodeCommand = Get-Command "node.exe" -ErrorAction SilentlyContinue
        if (-not $nodeCommand) {
            throw "Node.js 24 이상을 찾지 못했습니다. https://nodejs.org/ 에서 LTS 또는 24 이상을 설치한 뒤 다시 실행하세요."
        }
        $NodePath = $nodeCommand.Source
    }
    $NodePath = (Resolve-Path -LiteralPath $NodePath).Path
    $bundledNodePath = Join-Path $InstallDir 'runtime\node-v24.22.3-win-x64\node.exe'
    if (Test-PathEqual -Left $NodePath -Right $bundledNodePath) {
        $bundledLicense = Join-Path (Split-Path -Parent $bundledNodePath) 'LICENSE'
        if ((Get-FileHash -LiteralPath $bundledNodePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6' -or
            (Get-FileHash -LiteralPath $bundledLicense -Algorithm SHA256).Hash.ToLowerInvariant() -ne 'ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9') {
            throw '설치된 Node.js 실행 파일 또는 라이선스가 패키지와 다릅니다.'
        }
    }
    $nodeVersion = (& $NodePath --version).Trim()
    $nodeMajor = [int](($nodeVersion.TrimStart("v") -split "\.")[0])
    if ($nodeMajor -lt 24) {
        throw "Node.js 24 이상이 필요합니다. 현재 버전: $nodeVersion"
    }
    Write-Step "Node.js 확인: $nodeVersion"

    if (-not $BrowserPath) { $BrowserPath = Find-Browser }
    $BrowserPath = (Resolve-Path -LiteralPath $BrowserPath).Path
    Write-Step "재생 브라우저: $BrowserPath"

    if (-not $SourceDir) {
        $packagedApp = Join-Path $PSScriptRoot "..\app"
        $SourceDir = if (Test-Path -LiteralPath (Join-Path $packagedApp "dist\server.js")) {
            $packagedApp
        } else {
            Join-Path $PSScriptRoot ".."
        }
    }
    $SourceDir = Get-NormalizedPath -Path $SourceDir

    if (-not $ConfigureOnly) {
        $required = @(
            (Join-Path $SourceDir "dist\server.js"),
            (Join-Path $SourceDir "package.json"),
            (Join-Path $SourceDir "public"),
            (Join-Path $SourceDir "poc\packages\engine\index.js"),
            (Join-Path $SourceDir "seed"),
            (Join-Path $SourceDir "node_modules")
        )
        foreach ($item in $required) {
            if (-not (Test-Path -LiteralPath $item)) {
                throw "설치 패키지가 불완전합니다: $item. build-installer.ps1로 패키지를 만든 뒤 실행하세요."
            }
        }
        if (Test-PathEqual -Left $SourceDir -Right $InstallDir) {
            throw "원본과 설치 폴더가 같습니다. 별도 설치 폴더를 지정하세요."
        }
    } elseif (-not (Test-Path -LiteralPath (Join-Path $InstallDir "ops\watchdog.mjs"))) {
        throw "ConfigureOnly 실행에 필요한 ops\watchdog.mjs가 없습니다."
    }

    if ($serviceRestartRequired) {
        $stopScript = Join-Path $InstallDir "ops\stop.ps1"
        $stopScriptSource = @(
            (Join-Path $PSScriptRoot "ops\stop.ps1"),
            (Join-Path $PSScriptRoot "..\ops\stop.ps1"),
            (Join-Path $InstallDir "ops\stop.ps1")
        ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        if (-not $stopScriptSource) {
            throw "현재 GugakSignage 프로세스를 안전하게 중지할 stop.ps1을 찾지 못했습니다."
        }
        New-Item -ItemType Directory -Path (Split-Path -Parent $stopScript) -Force | Out-Null
        if (-not (Test-PathEqual -Left $stopScriptSource -Right $stopScript)) {
            Copy-Item -LiteralPath $stopScriptSource -Destination $stopScript -Force
        }
        Write-Step "서비스 역할/모드 전환: 기존 watchdog과 소유 프로세스를 중지 (service restart)"
        & $stopScript -Quiet
        if (-not $NoAutoStart) {
            $staleTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            if ($staleTask -and (Test-ScheduledTaskOwnedByInstall -Task $staleTask -InstallDir $InstallDir)) {
                Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
                Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
            }
        }
    }

    if (-not $ConfigureOnly) {
        Write-Step "서버 파일 복사"
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
        foreach ($directory in @("dist", "public", "poc\packages\engine", "seed", "node_modules")) {
            Copy-DirectoryContents -Source (Join-Path $SourceDir $directory) -Destination (Join-Path $InstallDir $directory)
        }
        foreach ($file in @("package.json", "package-lock.json", "LICENSE", "NOTICE")) {
            $sourceFile = Join-Path $SourceDir $file
            if (Test-Path -LiteralPath $sourceFile) {
                Copy-Item -LiteralPath $sourceFile -Destination (Join-Path $InstallDir $file) -Force
            }
        }
        Copy-DirectoryContents -Source (Join-Path $PSScriptRoot "ops") -Destination (Join-Path $InstallDir "ops")
    }

    $toolsDir = Join-Path $InstallDir "tools"
    New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
    foreach ($tool in @("install.ps1", "uninstall.ps1", "set-autostart.ps1")) {
        $sourceTool = Join-Path $PSScriptRoot $tool
        $destinationTool = Join-Path $toolsDir $tool
        if ((Test-Path -LiteralPath $sourceTool) -and -not (Test-PathEqual -Left $sourceTool -Right $destinationTool)) {
            Copy-Item -LiteralPath $sourceTool -Destination $destinationTool -Force
        }
    }
    $installedOpsDir = Join-Path $InstallDir "ops"
    New-Item -ItemType Directory -Path $installedOpsDir -Force | Out-Null
    foreach ($opsFile in @("admin-launch.vbs", "open-admin.ps1", "open-settings.ps1", "admin-startup.mjs", "player-state.mjs", "player-adoption.mjs")) {
        $destination = Join-Path $installedOpsDir $opsFile
        if ((Test-Path -LiteralPath $destination -PathType Leaf) -and $opsFile -ne "open-settings.ps1") { continue }
        $candidates = @(
            (Join-Path $PSScriptRoot "ops\$opsFile"),
            (Join-Path $PSScriptRoot "..\ops\$opsFile")
        )
        if ($SourceDir) {
            $candidates += @(
                (Join-Path $SourceDir "installer\ops\$opsFile"),
                (Join-Path $SourceDir "ops\$opsFile")
            )
        }
        $source = $candidates | Where-Object {
            $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) -and
                -not (Test-PathEqual -Left $_ -Right $destination)
        } | Select-Object -First 1
        if (-not $source) {
            if (Test-Path -LiteralPath $destination -PathType Leaf) { continue }
            throw "운영 도구를 찾지 못했습니다: ops\$opsFile. 설치 패키지를 다시 준비하세요."
        }
        Copy-Item -LiteralPath $source -Destination $destination -Force
    }

    $envFile = Join-Path $DataDir ".env"
    $legacyEnvFile = Join-Path $InstallDir ".env"
    $copiedLegacyEnv = $false
    if (-not (Test-Path -LiteralPath $envFile -PathType Leaf) -and
        (Test-Path -LiteralPath $legacyEnvFile -PathType Leaf)) {
        Copy-EnvironmentFilePreservingAcl -Source $legacyEnvFile -Destination $envFile
        $copiedLegacyEnv = $true
        Write-Step "legacy 환경 설정을 데이터 폴더로 복사하고 원본을 보존"
    }
    if (-not (Test-Path -LiteralPath $envFile)) {
        Write-Step "환경 설정과 임의 비밀번호 생성"
        $newEnvAdminPassword = "0000"
        if ($managerLanSettingsEnabled) {
            if ([string]::IsNullOrWhiteSpace($AdminPassword) -and -not $ConfigureOnly) {
                $AdminPassword = Read-Host "Manager LAN 관리자 비밀번호 (0000 제외)"
            }
            if ([string]::IsNullOrWhiteSpace($AdminPassword) -or $AdminPassword -eq "0000" -or $AdminPassword -match "[\r\n]") {
                throw "Manager LAN 설치에는 비어 있지 않은 관리자 비밀번호가 필요하며 0000은 사용할 수 없습니다."
            }
            $newEnvAdminPassword = $AdminPassword
        }
        $sessionSecret = New-RandomSecret -ByteCount 48
        $seedSamples = if ($existingDataDetected) { "false" } else { "true" }
        $lines = @(
            "# Generated by GugakSignage installer. Do not commit this file.",
            (ConvertTo-EnvSetting -Name "ADMIN_PASSWORD" -Value $newEnvAdminPassword),
            [string]::Concat("SESSION_SECRET=", $sessionSecret),
            [string]::Concat("PORT=", $Port),
            $(if ($managerLanSettingsEnabled) { "HOST=0.0.0.0" } else { "HOST=127.0.0.1" }),
            "GUGAK_ROLE=$Role",
            "GUGAK_MODE=$Mode",
            (ConvertTo-EnvSetting -Name "DATA_DIR" -Value $DataDir),
            (ConvertTo-EnvSetting -Name "DB_PATH" -Value (Join-Path $DataDir "signage.sqlite")),
            (ConvertTo-EnvSetting -Name "UPLOAD_DIR" -Value (Join-Path $DataDir "uploads")),
            "MAX_UPLOAD_MB=300",
            [string]::Concat("SEED_SAMPLES=", $seedSamples)
        )
        [IO.File]::WriteAllLines($envFile, [string[]]$lines, [Text.UTF8Encoding]::new($false))
        Protect-EnvironmentFile -Path $envFile
        if ($newEnvAdminPassword -eq "0000") {
            Write-Step "경고: 테스트 기본 비밀번호 0000 · 설정에서 변경 필요"
        }
    } else {
        $existingDevAdminPassword = Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
        $existingDevSessionSecret = Get-EnvValue -EnvFile $envFile -Name "SESSION_SECRET"
        if ($existingDevAdminPassword -eq "gugak1234" -or
            $existingDevSessionSecret -eq "change-this-to-a-long-random-string") {
            throw "기존 .env에 개발용 기본 비밀값이 있습니다. 파일을 보존한 상태로 관리자 비밀번호와 세션 시크릿을 교체한 뒤 다시 설치하세요."
        }
        $existingPort = Get-EnvValue -EnvFile $envFile -Name "PORT"
        if ($existingPort) {
            $Port = [int]$existingPort
            Write-Step "기존 환경 설정 보존: PORT=$Port"
        } else {
            Write-Step "기존 환경 설정 보존"
        }
        if ($managerLanSettingsEnabled) {
            $existingAdminPassword = Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
            if ([string]::IsNullOrWhiteSpace($existingAdminPassword) -or $existingAdminPassword -eq "0000") {
                if ([string]::IsNullOrWhiteSpace($AdminPassword) -and -not $ConfigureOnly) {
                    $AdminPassword = Read-Host "Manager LAN 관리자 비밀번호 (0000 제외)"
                }
                if ([string]::IsNullOrWhiteSpace($AdminPassword) -or $AdminPassword -eq "0000" -or $AdminPassword -match "[\r\n]") {
                    throw "Manager LAN 설치에는 비어 있지 않은 관리자 비밀번호가 필요하며 0000은 사용할 수 없습니다."
                }
                Set-EnvSetting -Path $envFile -Name "ADMIN_PASSWORD" -Value $AdminPassword
            }
        }
    }

    $writeModeEnv = ($Role -ne "all") -or $roleExplicit -or ($previousConfig -and ([string]$previousConfig.role -ne "integrated"))
    if ($writeModeEnv) {
        Set-EnvSetting -Path $envFile -Name "GUGAK_ROLE" -Value $Role
        Set-EnvSetting -Path $envFile -Name "GUGAK_MODE" -Value $Mode
    }
    if ($managerLanSettingsEnabled) {
        Set-EnvSetting -Path $envFile -Name "HOST" -Value "0.0.0.0"
        Set-EnvSetting -Path $envFile -Name "GUGAK_TLS_CERT_FILE" -Value $TlsCertFile
        Set-EnvSetting -Path $envFile -Name "GUGAK_TLS_KEY_FILE" -Value $TlsKeyFile
        Set-EnvSetting -Path $envFile -Name "GUGAK_MANAGER_BASE_URL" -Value $ManagerBaseUrl
    } elseif ($Role -in @("all", "manager") -and $Mode -eq "standalone") {
        $existingHost = Get-EnvValue -EnvFile $envFile -Name "HOST"
        # An omitted HOST already defaults to loopback; preserve legacy .env bytes unless it exposes a wider listener.
        if (-not [string]::IsNullOrWhiteSpace($existingHost) -and $existingHost -notin @("127.0.0.1", "localhost", "::1")) {
            Set-EnvSetting -Path $envFile -Name "HOST" -Value "127.0.0.1"
        }
    } elseif ($Role -eq "player") {
        Set-EnvSetting -Path $envFile -Name "HOST" -Value "127.0.0.1"
        Set-EnvSetting -Path $envFile -Name "GUGAK_PLAYER_HOST_PORT" -Value "43127"
        if ($ManagerUrl) { Set-EnvSetting -Path $envFile -Name "GUGAK_MANAGER_URL" -Value $ManagerUrl }
        if ($ManagerCaFile) { Set-EnvSetting -Path $envFile -Name "GUGAK_TLS_CA_FILE" -Value $ManagerCaFile }
    }
    if ($managerLanSettingsEnabled) {
        $managerBaseUri = [Uri]$ManagerBaseUrl
        if ($managerBaseUri.Port -ne $Port) { throw "Manager HTTPS base URL port must match the effective listener port from the preserved .env." }
    }

    if ($Role -eq "player") {
        $requiredPlayerUrl = "http://127.0.0.1:43127/player/"
        if ($PlayerUrl -and $PlayerUrl -ne $requiredPlayerUrl) { throw "Player Host must use $requiredPlayerUrl." }
        $PlayerUrl = $requiredPlayerUrl
    } elseif (-not $PlayerUrl) {
        $PlayerUrl = if ($previousConfig -and $previousConfig.playerUrl) {
            [string]$previousConfig.playerUrl
        } else {
            "http://127.0.0.1:$Port/player/?code=GUGAK1&reconnect=1"
        }
    }
    if ($DebugPort -le 0) {
        $DebugPort = if ($previousConfig -and $previousConfig.debugPort) { [int]$previousConfig.debugPort } else { Find-DebugPort }
    }

    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
    $launcherLines = @(
        'Option Explicit',
        'Dim shell, nodeExe, watchdog',
        'Set shell = CreateObject("WScript.Shell")',
        [string]::Concat('nodeExe = "', $NodePath, '"'),
        [string]::Concat('watchdog = "', (Join-Path $InstallDir "ops\watchdog.mjs"), '"'),
        'shell.Run Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & watchdog & Chr(34), 0, False'
    )
    Set-Content -LiteralPath (Join-Path $InstallDir "ops\watchdog-launch.vbs") -Value $launcherLines -Encoding ascii

    foreach ($shortcutPath in $shortcutPaths) {
        if (-not (Test-ShortcutOwnedByInstall -ShortcutPath $shortcutPath -InstallDir $InstallDir)) {
            throw "기존 바로가기가 이 설치의 것이 아닙니다. 덮어쓰지 않았습니다: $shortcutPath"
        }
        $null = New-Shortcut -ShortcutPath $shortcutPath -Description "열린안내판 서버와 관리자 페이지를 시작합니다."
    }
    foreach ($settingsShortcutPath in $settingsShortcutPaths) {
        $null = New-SettingsShortcut -ShortcutPath $settingsShortcutPath -Description "열린안내판 기능과 네트워크 설정을 엽니다."
    }
    if ($adminShortcutPaths.Count -gt 0 -and -not (Test-Path -LiteralPath (Join-Path $InstallDir "ops\admin-launch.vbs") -PathType Leaf)) {
        throw "관리자 실행 파일이 없습니다. 설치 패키지를 다시 준비하세요: ops\admin-launch.vbs"
    }
    foreach ($adminShortcutPath in $adminShortcutPaths) {
        $null = New-AdminShortcut -ShortcutPath $adminShortcutPath -Description "열린안내판 관리자 페이지를 기본 브라우저로 엽니다."
    }
    Write-Step "바탕화면·시작 메뉴 바로가기 생성"

    if ($OpenFirewall) {
        if (-not $isAdmin) {
            throw "방화벽 규칙 생성에는 관리자 PowerShell이 필요합니다. -OpenFirewall 없이 다시 실행하거나 관리자로 실행하세요."
        }
        $existingRule = Get-NetFirewallRule -DisplayName $FirewallRuleName -ErrorAction SilentlyContinue
        if ($existingRule) {
            $description = [string]$existingRule.Description
            if (-not $description.Contains("GugakSignage installer")) {
                throw "같은 이름의 다른 방화벽 규칙이 있습니다. -FirewallRuleName으로 다른 이름을 지정하세요: $FirewallRuleName"
            }
            Remove-NetFirewallRule -DisplayName $FirewallRuleName
        }
        New-NetFirewallRule -DisplayName $FirewallRuleName -Description "GugakSignage installer; installDir=$InstallDir" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Program $NodePath -Profile Private, Domain | Out-Null
        Write-Step "방화벽 인바운드 규칙 생성: TCP $Port"
    }

    $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $effectiveTaskEnabled = if ($existingTask) {
        $existingTask.State -ne "Disabled"
    } elseif ($previousConfig -and ($previousConfig.PSObject.Properties.Name -contains 'autoStartRegistered')) {
        [bool]$previousConfig.autoStartRegistered
    } else {
        -not $NoAutoStart
    }
    $preferencesPath = Join-Path $DataDir 'control\runtime-preferences.json'
    $runtimePreferences = Get-OrCreateRuntimePreferences -PreferencesPath $preferencesPath -PreviousConfig $previousConfig `
        -EffectiveAutoStartEnabled $effectiveTaskEnabled `
        -DefaultManagerEnabled $roleRuntimeDefaults.managerEnabled -DefaultPlayerEnabled $roleRuntimeDefaults.playerEnabled `
        -DefaultLanEnabled ($networkModeSelected -eq 'lan') -NetworkModeWasExplicit:$modeExplicit `
        -RequestedLanEnabled ($networkModeSelected -eq 'lan')

    Register-WatchdogTask
    if ($runtimePreferences.autoStartEnabled) {
        Enable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
        $autoStartRegistered = $true
    } else {
        Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
        $autoStartRegistered = $false
    }
    Write-Step "install-owned task registered; autostart=$(if ($autoStartRegistered) { 'enabled' } else { 'disabled' }): $TaskName"

    $localManagerTlsConfigured = [bool]($TlsCertFile -and $TlsKeyFile -and $ManagerBaseUrl -and
        (Test-Path -LiteralPath $TlsCertFile -PathType Leaf) -and (Test-Path -LiteralPath $TlsKeyFile -PathType Leaf))
    Write-InstallConfig -ConfigPath $configPath -Shortcuts @($shortcutPaths + $settingsShortcutPaths) -AdminShortcuts $adminShortcutPaths `
        -AdminAutoOpenEnabled $adminAutoOpenEnabled -PreviousConfig $previousConfig -AutoStartRegistered $autoStartRegistered `
        -WatchdogRole $watchdogRole -RuntimePreferences $runtimePreferences -LocalManagerTlsConfigured $localManagerTlsConfigured

    # Remove only recorded legacy links owned by this installation, after new links and config exist.
    if ($previousConfig) {
        foreach ($oldPath in @($previousConfig.shortcuts)) {
            if ($oldPath -and $shortcutPaths -notcontains [string]$oldPath -and $settingsShortcutPaths -notcontains [string]$oldPath -and
                (Test-Path -LiteralPath $oldPath -PathType Leaf) -and
                ((Test-ShortcutOwnedByInstall -ShortcutPath $oldPath -InstallDir $InstallDir) -or
                 (Test-SettingsShortcutOwnedByInstall -ShortcutPath $oldPath -InstallDir $InstallDir))) { Remove-Item -LiteralPath $oldPath -Force }
        }
        foreach ($oldPath in @($previousConfig.adminShortcuts)) {
            if ($oldPath -and $adminShortcutPaths -notcontains [string]$oldPath -and
                (Test-Path -LiteralPath $oldPath -PathType Leaf) -and
                (Test-AdminShortcutOwnedByInstall -ShortcutPath $oldPath -InstallDir $InstallDir)) { Remove-Item -LiteralPath $oldPath -Force }
        }
        foreach ($legacyPath in @($previousConfig.shortcuts)) {
            if ($legacyPath -and [IO.Path]::GetFileName([string]$legacyPath) -eq "GugakSignage.lnk" -and
                (Test-Path -LiteralPath $legacyPath -PathType Leaf) -and
                (Test-ShortcutOwnedByInstall -ShortcutPath $legacyPath -InstallDir $InstallDir)) {
                Remove-Item -LiteralPath $legacyPath -Force
            }
        }
        foreach ($legacyPath in @($previousConfig.adminShortcuts)) {
            if ($legacyPath -and [IO.Path]::GetFileName([string]$legacyPath) -eq "GugakSignage 관리자.lnk" -and
                (Test-Path -LiteralPath $legacyPath -PathType Leaf) -and
                (Test-AdminShortcutOwnedByInstall -ShortcutPath $legacyPath -InstallDir $InstallDir)) {
                Remove-Item -LiteralPath $legacyPath -Force
            }
        }
    }


    if (-not $NoStart) {
        if ($runtimePreferences.autoStartEnabled) {
            Start-ScheduledTask -TaskName $TaskName
        } else {
            $launchArgs = @{
                FilePath = (Join-Path $env:SystemRoot "System32\wscript.exe")
                ArgumentList = @("//B", "//NoLogo", (Join-Path $InstallDir "ops\watchdog-launch.vbs"))
                WorkingDirectory = $InstallDir
                WindowStyle = "Hidden"
            }
            Start-Process @launchArgs
        }
        Write-Step "watchdog 시작 후 서버 상태 확인"
        $readinessOutcome = Wait-ServerHealth -TimeoutSeconds 150
        if ($readinessOutcome -eq 'unhealthy') {
            $watchdogLog = Join-Path $LogDir "watchdog.log"
            $tail = if (Test-Path -LiteralPath $watchdogLog) {
                (Get-Content -LiteralPath $watchdogLog -Tail 30) -join [Environment]::NewLine
            } else {
                "watchdog.log가 아직 생성되지 않았습니다."
            }
            throw "서버가 150초 안에 준비되지 않았습니다.$([Environment]::NewLine)$tail"
        }
        $healthUrl = if ($watchdogRole -in @("integrated", "manager") -and $Mode -eq "lan") { $ManagerBaseUrl.TrimEnd('/') + "/api/health" } elseif ($watchdogRole -eq "player-host") { "http://127.0.0.1:43127/api/health" } else { "http://127.0.0.1:$Port/api/health" }
        if ($readinessOutcome -eq 'manager-ready') {
            Write-Step "Manager 준비 완료: $healthUrl"
        } elseif ($readinessOutcome -eq 'settings-ready') {
            Write-Step "Local settings is available at http://127.0.0.1:43128/local-settings/; Manager is disabled and is not reported ready."
        } elseif ($readinessOutcome -eq 'service-ready') {
            Write-Step "서비스 준비 완료: $healthUrl"
        }
    }

    Write-Step "설치 완료"
    $effectiveAdminPassword = if ($null -ne $newEnvAdminPassword) {
        $newEnvAdminPassword
    } else {
        Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
    }
    if ($effectiveAdminPassword -eq "0000") {
        Write-Step "경고: 테스트 기본 비밀번호 0000 · 설정에서 변경 필요"
    }
    if ($Role -eq "player") {
        Write-Step "재생기 화면: $PlayerUrl"
        Write-Step "중앙 Manager: $ManagerUrl"
    } else {
        $adminUrl = if ($Mode -eq "lan" -and $Role -in @("all", "manager")) { $ManagerBaseUrl.TrimEnd('/') + "/admin/" } else { "http://127.0.0.1:$Port/admin/" }
        Write-Step "관리자 화면: $adminUrl"
        Write-Step "관리자 바로가기: $($adminShortcutPaths -join ', ')"
        Write-Step "관리자 페이지 자동 열기: $(if ($adminAutoOpenEnabled) { '사용' } else { '사용 안 함' })"
    }
    Write-Step "초기 비밀번호: $envFile 의 ADMIN_PASSWORD (로그에는 기록하지 않음)"
    Write-Step "설치 로그: $script:InstallLogPath"
    Write-Step "watchdog 로그: $(Join-Path $LogDir "watchdog.log")"
} catch {
    Write-Host "[GugakSignage] 설치 실패: $($_.Exception.Message)" -ForegroundColor Red
    throw
} finally {
    if ($script:TranscriptStarted) {
        Stop-Transcript | Out-Null
    }
}

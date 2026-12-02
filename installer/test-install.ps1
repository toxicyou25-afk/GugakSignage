# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [switch]$KeepTestArtifacts,
    [switch]$RegressionOnly,
    [switch]$LifecycleOnly,
    [string]$EvidenceDir = ""
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Net.Http
. (Join-Path $PSScriptRoot "ops\install-common.ps1")
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$installScript = Join-Path $PSScriptRoot "install.ps1"
$installerDefinition = [IO.File]::ReadAllText((Join-Path $PSScriptRoot "GugakSignage.iss"))
if ($LifecycleOnly) {
    $tokens = $null
    $parseErrors = $null
    $installAst = [Management.Automation.Language.Parser]::ParseFile($installScript, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw "Could not parse installer for runtime preference lifecycle tests." }
    $installerSettingsOwnership = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Test-SettingsShortcutOwnedByInstall" }, $true)
    if (-not $installerSettingsOwnership) { throw "Installer Settings shortcut ownership helper is missing." }
    $installerSettingsOwnershipText = $installerSettingsOwnership.Extent.Text -replace 'function Test-SettingsShortcutOwnedByInstall', 'function Test-InstallerSettingsShortcutOwnedByInstall'
    . ([scriptblock]::Create($installerSettingsOwnershipText))
    $preferenceFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Get-OrCreateRuntimePreferences" }, $true)
    if (-not $preferenceFunction) { throw "Installer runtime preference migration helper is missing." }
    . ([scriptblock]::Create($preferenceFunction.Extent.Text))
    $healthFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Get-InstallHealthTarget" }, $true)
    if (-not $healthFunction) { throw "Installer settings health target helper is missing." }
    . ([scriptblock]::Create($healthFunction.Extent.Text))
    $healthStatusFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Resolve-InstallHealthStatus" }, $true)
    if (-not $healthStatusFunction) { throw "Installer Manager/settings recovery health status helper is missing." }
    . ([scriptblock]::Create($healthStatusFunction.Extent.Text))
    $manifestModeFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Get-InstallManifestMode" }, $true)
    if (-not $manifestModeFunction) { throw "Installer effective manifest mode helper is missing." }
    . ([scriptblock]::Create($manifestModeFunction.Extent.Text))
    $remotePlayerSetupFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Resolve-RemotePlayerOnlySetup" }, $true)
    if (-not $remotePlayerSetupFunction) { throw "Installer legacy Player-only LAN setup resolver is missing." }
    . ([scriptblock]::Create($remotePlayerSetupFunction.Extent.Text))
    $roleDefaultsFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Resolve-RoleRuntimeDefaults" }, $true)
    if (-not $roleDefaultsFunction) { throw "Installer role-derived runtime default helper is missing." }
    . ([scriptblock]::Create($roleDefaultsFunction.Extent.Text))
    $restartFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Test-ServiceRestartRequired" }, $true)
    if (-not $restartFunction) { throw "Installer service restart predicate is missing." }
    . ([scriptblock]::Create($restartFunction.Extent.Text))

    $lifecycleRoot = Join-Path ([IO.Path]::GetTempPath()) ("GugakSignage-lifecycle-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $lifecycleRoot -Force | Out-Null
    try {
        $taskInstall = Join-Path $lifecycleRoot 'task-install'
        $taskLauncher = Join-Path $taskInstall 'ops\watchdog-launch.vbs'
        $taskWscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $ownedTask = [pscustomobject]@{
            TaskPath = '\'
            Description = "GugakSignage installer; installDir=$taskInstall"
            Actions = @([pscustomobject]@{
                Execute = $taskWscript
                Arguments = '//B //NoLogo "' + $taskLauncher + '"'
                WorkingDirectory = $taskInstall
            })
        }
        if (-not (Test-ScheduledTaskOwnedByInstall -Task $ownedTask -InstallDir $taskInstall)) {
            throw 'The exact owned watchdog task definition must be recognized.'
        }
        $extraArgumentTask = [pscustomobject]@{
            TaskPath = '\'
            Description = $ownedTask.Description
            Actions = @([pscustomobject]@{
                Execute = $taskWscript
                Arguments = $ownedTask.Actions[0].Arguments + ' -malicious-extra-argument'
                WorkingDirectory = $taskInstall
            })
        }
        if (Test-ScheduledTaskOwnedByInstall -Task $extraArgumentTask -InstallDir $taskInstall) {
            throw 'A same-name task with extra arguments must not be treated as this install-owned task.'
        }
        $extraActionTask = [pscustomobject]@{
            TaskPath = '\'
            Description = $ownedTask.Description
            Actions = @($ownedTask.Actions[0], [pscustomobject]@{
                Execute = $taskWscript; Arguments = '//B //NoLogo "C:\OtherApp\watchdog.vbs"'; WorkingDirectory = 'C:\OtherApp'
            })
        }
        if (Test-ScheduledTaskOwnedByInstall -Task $extraActionTask -InstallDir $taskInstall) {
            throw 'A same-name task with additional actions must not be overwritten or removed.'
        }

        $ownedInstallDir = Join-Path $lifecycleRoot 'shortcut-install'
        $ownedOpsDir = Join-Path $ownedInstallDir 'ops'
        New-Item -ItemType Directory -Path $ownedOpsDir -Force | Out-Null
        $watchdogLauncher = Join-Path $ownedOpsDir 'watchdog-launch.vbs'
        $adminLauncher = Join-Path $ownedOpsDir 'admin-launch.vbs'
        [IO.File]::WriteAllText($watchdogLauncher, '# test', [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($adminLauncher, '# test', [Text.UTF8Encoding]::new($false))
        $mainShortcut = Join-Path $lifecycleRoot 'owned-main.lnk'
        $mainArguments = '//B //NoLogo "' + $watchdogLauncher + '"'
        Save-WindowsShortcut -ShortcutPath $mainShortcut -TargetPath $taskWscript -Arguments $mainArguments -WorkingDirectory $ownedInstallDir | Out-Null
        if (-not (Test-ShortcutOwnedByInstall -ShortcutPath $mainShortcut -InstallDir $ownedInstallDir)) { throw 'Exact watchdog shortcut ownership was not recognized.' }
        $maliciousMainShortcut = Join-Path $lifecycleRoot 'foreign-main.lnk'
        Save-WindowsShortcut -ShortcutPath $maliciousMainShortcut -TargetPath $taskWscript -Arguments ($mainArguments + ' -malicious-extra-argument') -WorkingDirectory $ownedInstallDir | Out-Null
        if (Test-ShortcutOwnedByInstall -ShortcutPath $maliciousMainShortcut -InstallDir $ownedInstallDir) { throw 'A main shortcut with extra arguments must not be treated as owned.' }
        $adminShortcut = Join-Path $lifecycleRoot 'owned-admin.lnk'
        $adminArguments = '//B //NoLogo "' + $adminLauncher + '"'
        Save-WindowsShortcut -ShortcutPath $adminShortcut -TargetPath $taskWscript -Arguments $adminArguments -WorkingDirectory $ownedInstallDir | Out-Null
        if (-not (Test-AdminShortcutOwnedByInstall -ShortcutPath $adminShortcut -InstallDir $ownedInstallDir)) { throw 'Exact admin shortcut ownership was not recognized.' }
        $maliciousAdminShortcut = Join-Path $lifecycleRoot 'foreign-admin.lnk'
        Save-WindowsShortcut -ShortcutPath $maliciousAdminShortcut -TargetPath $taskWscript -Arguments ($adminArguments + ' -malicious-extra-argument') -WorkingDirectory $ownedInstallDir | Out-Null
        if (Test-AdminShortcutOwnedByInstall -ShortcutPath $maliciousAdminShortcut -InstallDir $ownedInstallDir) { throw 'An admin shortcut with extra arguments must not be treated as owned.' }

        $preferencesPath = Join-Path $lifecycleRoot "control\runtime-preferences.json"
        $newPreferencesPath = Join-Path $lifecycleRoot "new-install\control\runtime-preferences.json"
        $newPreferences = Get-OrCreateRuntimePreferences -PreferencesPath $newPreferencesPath -PreviousConfig $null -EffectiveAutoStartEnabled $true -DefaultLanEnabled $false
        if ($newPreferences.managerEnabled -ne $true -or $newPreferences.playerEnabled -ne $true -or
            $newPreferences.lanEnabled -ne $false -or $newPreferences.autoStartEnabled -ne $true) {
            throw "Ordinary new installs must enable Manager, Player, and autostart while keeping LAN off in standalone mode."
        }
        $newLanPreferences = Get-OrCreateRuntimePreferences -PreferencesPath (Join-Path $lifecycleRoot "new-lan\control\runtime-preferences.json") -PreviousConfig $null -EffectiveAutoStartEnabled $true -DefaultLanEnabled $true
        if ($newLanPreferences.managerEnabled -ne $true -or $newLanPreferences.playerEnabled -ne $true -or -not $newLanPreferences.lanEnabled) {
            throw "New LAN installs must start Manager and Player with LAN enabled."
        }
        $remoteOnlyPreferences = Get-OrCreateRuntimePreferences -PreferencesPath (Join-Path $lifecycleRoot "remote-only\control\runtime-preferences.json") -PreviousConfig $null -EffectiveAutoStartEnabled $true -DefaultManagerEnabled $false -DefaultPlayerEnabled $true -DefaultLanEnabled $true
        if ($remoteOnlyPreferences.managerEnabled -or -not $remoteOnlyPreferences.playerEnabled -or -not $remoteOnlyPreferences.lanEnabled) {
            throw "Explicit remote-only setup must remain separate from ordinary Manager+Player defaults."
        }
        $playerRoleDefaults = Resolve-RoleRuntimeDefaults -Role 'player' -RemotePlayerOnlySetup $false
        $managerRoleDefaults = Resolve-RoleRuntimeDefaults -Role 'manager' -RemotePlayerOnlySetup $false
        $integratedRoleDefaults = Resolve-RoleRuntimeDefaults -Role 'all' -RemotePlayerOnlySetup $false
        $remoteRoleDefaults = Resolve-RoleRuntimeDefaults -Role 'all' -RemotePlayerOnlySetup $true
        if ($playerRoleDefaults.managerEnabled -or -not $playerRoleDefaults.playerEnabled) {
            throw "A fresh Player-only install must start with Manager disabled and Player enabled."
        }
        if (-not $managerRoleDefaults.managerEnabled -or $managerRoleDefaults.playerEnabled) {
            throw "A fresh Manager-only install must start with Manager enabled and no local Player."
        }
        if (-not $integratedRoleDefaults.managerEnabled -or -not $integratedRoleDefaults.playerEnabled) {
            throw "A fresh integrated install must enable both Manager and Player."
        }
        if ($remoteRoleDefaults.managerEnabled -or -not $remoteRoleDefaults.playerEnabled) {
            throw "A fresh remote Player-only wizard install must not enable a local Manager."
        }
        $playerOnlyPreferences = Get-OrCreateRuntimePreferences -PreferencesPath (Join-Path $lifecycleRoot "player-only\control\runtime-preferences.json") -PreviousConfig $null -EffectiveAutoStartEnabled $true -DefaultManagerEnabled $playerRoleDefaults.managerEnabled -DefaultPlayerEnabled $playerRoleDefaults.playerEnabled -DefaultLanEnabled $true
        if ($playerOnlyPreferences.managerEnabled -or -not $playerOnlyPreferences.playerEnabled -or -not $playerOnlyPreferences.lanEnabled) {
            throw "Fresh Player-only LAN preferences must keep Manager disabled, Player enabled, and LAN selected."
        }
        if ((Get-InstallManifestMode -WizardMode 'lan' -RuntimePreferences $playerOnlyPreferences -LocalManagerTlsConfigured $false) -ne 'lan') {
            throw "A fresh Player-only LAN install must persist a LAN manifest without a local Manager TLS identity."
        }
        if ([IO.File]::ReadAllText($installScript) -notmatch '\$RuntimePreferences\.playerEnabled -and -not \$RuntimePreferences\.managerEnabled') {
            throw "install.json playerAutoStart must follow the saved preferences so Player-only installs open the signage browser."
        }
        $installerRoleDefaultsText = [IO.File]::ReadAllText($installScript)
        if ([regex]::Matches($installerRoleDefaultsText, '-DefaultManagerEnabled \$roleRuntimeDefaults\.managerEnabled').Count -lt 4 -or
            [regex]::Matches($installerRoleDefaultsText, '-DefaultPlayerEnabled \$roleRuntimeDefaults\.playerEnabled').Count -lt 4) {
            throw "Every installer runtime preference default must come from the selected setup role, including the readiness read."
        }
        if ($installerRoleDefaultsText -match '-DefaultManagerEnabled\s+\(-not\s+\$remotePlayerOnlySetup\)') {
            throw "An installer preference default still ignores the explicit Player-only role."
        }
        $explicitModePath = Join-Path $lifecycleRoot "explicit-mode\control\runtime-preferences.json"
        $explicitModeBefore = Get-OrCreateRuntimePreferences -PreferencesPath $explicitModePath -PreviousConfig $null -EffectiveAutoStartEnabled $true -DefaultManagerEnabled $true -DefaultPlayerEnabled $true -DefaultLanEnabled $false
        $explicitModeAfter = Get-OrCreateRuntimePreferences -PreferencesPath $explicitModePath -PreviousConfig $null -EffectiveAutoStartEnabled $false -DefaultManagerEnabled $false -DefaultPlayerEnabled $false -DefaultLanEnabled $false -NetworkModeWasExplicit -RequestedLanEnabled $true
        if (-not $explicitModeBefore.managerEnabled -or -not $explicitModeBefore.playerEnabled -or $explicitModeBefore.lanEnabled -or
            -not $explicitModeAfter.managerEnabled -or -not $explicitModeAfter.playerEnabled -or -not $explicitModeAfter.lanEnabled -or
            -not $explicitModeAfter.autoStartEnabled) {
            throw "An explicit installer LAN choice must update only LAN preference and preserve saved roles and autostart."
        }
        $remoteCaPath = Join-Path $lifecycleRoot 'remote-ca.pem'
        [IO.File]::WriteAllText($remoteCaPath, 'test-ca', [Text.UTF8Encoding]::new($false))
        if (-not (Resolve-RemotePlayerOnlySetup -LanSelected $true -LocalManagerTlsConfigured $false -SavedPreferences $remoteOnlyPreferences -HasPreviousInstall $true -ManagerUrl 'https://manager.example' -ManagerCaFile $remoteCaPath)) {
            throw "Existing Player-only LAN preferences must survive upgrade without a local Manager identity."
        }
        $managerLanError = $null
        try { $null = Resolve-RemotePlayerOnlySetup -LanSelected $true -LocalManagerTlsConfigured $false -SavedPreferences $newLanPreferences -HasPreviousInstall $true -ManagerUrl 'https://manager.example' -ManagerCaFile $remoteCaPath }
        catch { $managerLanError = $_.Exception.Message }
        if (-not $managerLanError -or $managerLanError -notmatch 'Manager') { throw "A saved Manager-enabled LAN role must not silently migrate to Player-only." }
        if ((Get-InstallManifestMode -WizardMode 'lan' -RuntimePreferences ([pscustomobject]@{ managerEnabled = $true; lanEnabled = $true }) -LocalManagerTlsConfigured $true) -ne 'lan' -or
            (Get-InstallManifestMode -WizardMode 'standalone' -RuntimePreferences $remoteOnlyPreferences -LocalManagerTlsConfigured $false) -ne 'lan' -or
            (Get-InstallManifestMode -WizardMode 'lan' -RuntimePreferences ([pscustomobject]@{ lanEnabled = $false }) -LocalManagerTlsConfigured $false) -ne 'standalone') {
            throw "install.json mode must follow the effective saved LAN preference rather than the wizard selection."
        }
        $missingLocalTlsError = $null
        try { $null = Get-InstallManifestMode -WizardMode 'lan' -RuntimePreferences ([pscustomobject]@{ managerEnabled = $true; lanEnabled = $true }) -LocalManagerTlsConfigured $false }
        catch { $missingLocalTlsError = $_.Exception.Message }
        if (-not $missingLocalTlsError -or $missingLocalTlsError -notmatch 'TLS') { throw "LAN manifest mode without a local TLS identity must fail clearly." }

        $legacyIntegrated = [pscustomobject]@{ role = 'integrated'; mode = 'standalone'; tlsCertFile = ''; tlsKeyFile = ''; managerBaseUrl = '' }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $legacyIntegrated -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'standalone')) {
            throw "Upgrading a legacy integrated watchdog to runtime settings must restart the old process."
        }
        $previousIntegrated = [pscustomobject]@{ role = 'integrated'; runtimeSettingsVersion = 1; mode = 'standalone'; tlsCertFile = 'C:\\certs\\old.pem'; tlsKeyFile = 'C:\\certs\\old-key.pem'; managerBaseUrl = 'https://manager.example:3000' }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousIntegrated -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'lan' -RequestedTlsCertFile 'C:\\certs\\old.pem' -RequestedTlsKeyFile 'C:\\certs\\old-key.pem' -RequestedManagerBaseUrl 'https://manager.example:3000')) {
            throw "Integrated Manager mode changes must restart the existing watchdog."
        }
        $previousIntegratedLan = [pscustomobject]@{ role = 'integrated'; runtimeSettingsVersion = 1; mode = 'lan'; tlsCertFile = 'C:\\certs\\old.pem'; tlsKeyFile = 'C:\\certs\\old-key.pem'; managerBaseUrl = 'https://manager.example:3000' }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousIntegratedLan -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'lan' -RequestedTlsCertFile 'C:\\certs\\new.pem' -RequestedTlsKeyFile 'C:\\certs\\new-key.pem' -RequestedManagerBaseUrl 'https://new-manager.example:3000')) {
            throw "Integrated local TLS identity/base URL changes must restart the existing watchdog."
        }
        if (Test-ServiceRestartRequired -PreviousConfig $previousIntegrated -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'standalone' -RequestedTlsCertFile 'C:\\certs\\old.pem' -RequestedTlsKeyFile 'C:\\certs\\old-key.pem' -RequestedManagerBaseUrl 'https://manager.example:3000') {
            throw "An unchanged integrated standalone configuration must not require a restart."
        }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousIntegrated -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'standalone' -ForceServiceRestart)) {
            throw "An installer upgrade must restart the watchdog even when role and network settings are unchanged."
        }
        if ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'GugakSignage.iss')) -notmatch 'ForceServiceRestart') {
            throw "The EXE upgrade must request a watchdog restart after replacing runtime files."
        }
        $previousRemoteIntegrated = [pscustomobject]@{ role = 'integrated'; runtimeSettingsVersion = 1; mode = 'lan'; managerUrl = 'https://old-manager.example'; managerCaFile = 'C:\\ca\\old.pem'; tlsCertFile = 'C:\\manager\\cert.pem'; tlsKeyFile = 'C:\\manager\\key.pem'; managerBaseUrl = 'https://manager.local:3000' }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousRemoteIntegrated -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'lan' -RequestedManagerUrl 'https://new-manager.example' -RequestedManagerCaFile 'C:\\ca\\old.pem' -RequestedTlsCertFile 'C:\\manager\\cert.pem' -RequestedTlsKeyFile 'C:\\manager\\key.pem' -RequestedManagerBaseUrl 'https://manager.local:3000')) {
            throw "An integrated Player Manager endpoint change must restart its watchdog-owned Player Host."
        }
        $readOnlyPath = Join-Path $lifecycleRoot "read-only\control\runtime-preferences.json"
        $null = Get-OrCreateRuntimePreferences -PreferencesPath $readOnlyPath -PreviousConfig $null -EffectiveAutoStartEnabled $true -ReadOnly
        if (Test-Path -LiteralPath $readOnlyPath) { throw "A readiness-only preference read created runtime-preferences.json before task registration." }
        $managerLegacy = [pscustomobject]@{ role = "manager"; setupRole = "manager"; mode = "lan"; autoStartRegistered = $false }
        $managerPreferences = Get-OrCreateRuntimePreferences -PreferencesPath $preferencesPath -PreviousConfig $managerLegacy -EffectiveAutoStartEnabled $false
        if ($managerPreferences.version -ne 1 -or $managerPreferences.managerEnabled -ne $true -or
            $managerPreferences.playerEnabled -ne $false -or $managerPreferences.lanEnabled -ne $true -or
            $managerPreferences.autoStartEnabled -ne $false) {
            throw "Legacy Manager LAN settings were not migrated with the effective disabled task state."
        }
        $integratedPreferences = Get-OrCreateRuntimePreferences -PreferencesPath (Join-Path $lifecycleRoot "integrated\control\runtime-preferences.json") -PreviousConfig ([pscustomobject]@{ role = "integrated"; mode = "standalone" }) -EffectiveAutoStartEnabled $true
        if ($integratedPreferences.managerEnabled -ne $true -or $integratedPreferences.playerEnabled -ne $true) {
            throw "Legacy integrated installs must preserve both enabled roles during migration."
        }
        $managerOffHealth = Get-InstallHealthTarget -RuntimePreferences $remoteOnlyPreferences -WatchdogRole 'integrated' -NetworkMode 'lan' -ManagerPort 3000 -HttpsManagerBaseUrl 'https://manager.example'
        if ($managerOffHealth.url -ne 'http://127.0.0.1:43128/api/health' -or $managerOffHealth.service -ne 'gugak-local-settings') {
            throw "Manager-off readiness must probe the loopback settings service on port 43128."
        }
        $managerOnHealth = Get-InstallHealthTarget -RuntimePreferences ([pscustomobject]@{ managerEnabled = $true }) -WatchdogRole 'integrated' -NetworkMode 'lan' -ManagerPort 3000 -HttpsManagerBaseUrl 'https://manager.example'
        if ($managerOnHealth.url -ne 'https://manager.example/api/health' -or $managerOnHealth.service -ne 'gugak-signage' -or
            $managerOnHealth.fallbackUrl -ne 'http://127.0.0.1:43128/api/health' -or $managerOnHealth.fallbackService -ne 'gugak-local-settings') {
            throw "Manager LAN readiness must retain HTTPS health validation."
        }
        $standaloneManagerHealth = Get-InstallHealthTarget -RuntimePreferences ([pscustomobject]@{ managerEnabled = $true }) -WatchdogRole 'integrated' -NetworkMode 'standalone' -ManagerPort 3000
        if ($standaloneManagerHealth.url -ne 'http://127.0.0.1:3000/api/health' -or $standaloneManagerHealth.service -ne 'gugak-signage' -or
            $standaloneManagerHealth.fallbackUrl -ne 'http://127.0.0.1:43128/api/health' -or $standaloneManagerHealth.fallbackService -ne 'gugak-local-settings') {
            throw "Standalone Manager readiness must also offer local settings recovery."
        }
        if ((Resolve-InstallHealthStatus -ManagerEnabled $true -ManagerHealthy $true -SettingsHealthy $true) -ne 'manager-ready' -or
            (Resolve-InstallHealthStatus -ManagerEnabled $true -ManagerHealthy $false -SettingsHealthy $true) -ne 'settings-recovery' -or
            (Resolve-InstallHealthStatus -ManagerEnabled $true -ManagerHealthy $false -SettingsHealthy $false) -ne 'unhealthy' -or
            (Resolve-InstallHealthStatus -ManagerEnabled $false -ManagerHealthy $false -SettingsHealthy $true -PrimaryService 'gugak-local-settings') -ne 'settings-ready') {
            throw "Manager and recoverable settings readiness must remain distinct outcomes."
        }
        $firstBytes = [IO.File]::ReadAllBytes($preferencesPath)
        $saved = [pscustomobject]@{ version = 1; managerEnabled = $false; playerEnabled = $true; lanEnabled = $false; autoStartEnabled = $false }
        [IO.File]::WriteAllText($preferencesPath, ($saved | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
        $savedBytes = [IO.File]::ReadAllBytes($preferencesPath)
        $preserved = Get-OrCreateRuntimePreferences -PreferencesPath $preferencesPath -PreviousConfig $managerLegacy -EffectiveAutoStartEnabled $true
        if ($preserved.managerEnabled -ne $false -or $preserved.playerEnabled -ne $true -or $preserved.autoStartEnabled -ne $false -or
            -not [Linq.Enumerable]::SequenceEqual([byte[]]$savedBytes, [byte[]][IO.File]::ReadAllBytes($preferencesPath))) {
            throw "Existing runtime preferences were overwritten instead of preserved."
        }
        $invalidText = '{"version":1,"managerEnabled":"yes","playerEnabled":true,"lanEnabled":false,"autoStartEnabled":false}'
        [IO.File]::WriteAllText($preferencesPath, $invalidText, [Text.UTF8Encoding]::new($false))
        $invalidError = $null
        try { $null = Get-OrCreateRuntimePreferences -PreferencesPath $preferencesPath -PreviousConfig $managerLegacy -EffectiveAutoStartEnabled $true }
        catch { $invalidError = $_.Exception.Message }
        if (-not $invalidError -or $invalidError -notmatch "runtime-preferences" -or
            [IO.File]::ReadAllText($preferencesPath) -cne $invalidText) { throw "Invalid existing preferences were silently replaced or accepted." }

        if ($installerDefinition -match "RolePage|설치할 기능" -or
            [IO.File]::ReadAllText($installScript) -notmatch "open-settings\.ps1" -or
            [IO.File]::ReadAllText((Join-Path $PSScriptRoot "ops\open-settings.ps1")) -notmatch "http://127\.0\.0\.1:43128/local-settings/") {
            throw "EXE setup must omit role choice and provide the loopback local settings shortcut."
        }
        if ($installerDefinition -match 'Manager는 처음에 꺼져' -or $installerDefinition -notmatch 'Manager와 Player를 기본으로 함께 시작') {
            throw "The ordinary fresh install must describe its Manager+Player enabled default."
        }
        if ($installerDefinition -notmatch '(?m)^Source: "ops\\\*"; DestDir: "\{app\}\\ops"' -or
            $installerDefinition -match '(?m)^Source: "ops\\open-settings\.ps1"') {
            throw "The settings shortcut script must be included by the recursive ops payload rule without a duplicate explicit file entry."
        }
        $installDefinition = [IO.File]::ReadAllText($installScript)
        if ($installDefinition.LastIndexOf('Get-OrCreateRuntimePreferences -PreferencesPath', [StringComparison]::Ordinal) -gt
            $installDefinition.IndexOf('Write-InstallConfig -ConfigPath', [StringComparison]::Ordinal)) {
            throw "Legacy preferences must be created or validated before install.json is rewritten."
        }
        if ($installDefinition -notmatch '(?s)Write-InstallConfig\s+-ConfigPath.*?-RuntimePreferences\s+\$runtimePreferences.*?-LocalManagerTlsConfigured\s+\$localManagerTlsConfigured') {
            throw "install.json generation must receive the effective runtime preference and Manager TLS identity state."
        }
        foreach ($manifestDefault in @(
            'runtimeSettingsVersion\s*=\s*1',
            'playerHostPort\s*=\s*43127',
            'localSettingsPort\s*=\s*43128',
            'playerUrl\s*=\s*"http://127\.0\.0\.1:43127/player/"'
        )) {
            if ($installDefinition -notmatch $manifestDefault) { throw "Installer manifest is missing watchdog runtime default: $manifestDefault" }
        }
        $settingsLauncherPath = Join-Path $PSScriptRoot "ops\open-settings.ps1"
        $launcherTokens = $null
        $launcherErrors = $null
        $launcherAst = [Management.Automation.Language.Parser]::ParseFile($settingsLauncherPath, [ref]$launcherTokens, [ref]$launcherErrors)
        if ($launcherErrors.Count) { throw "Could not parse settings shortcut launcher." }
        $bootstrapFunction = $launcherAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Ensure-LocalSettingsService" }, $true)
        if (-not $bootstrapFunction) { throw "Settings shortcut service bootstrap helper is missing." }
        . ([scriptblock]::Create($bootstrapFunction.Extent.Text))
        $launcherState = [pscustomobject]@{ starts = 0; probes = 0 }
        $started = Ensure-LocalSettingsService -Probe { $launcherState.probes += 1; $launcherState.probes -ge 2 } -Start { $launcherState.starts += 1 } -TimeoutSeconds 1 -PollMilliseconds 5
        if (-not $started -or $launcherState.starts -ne 1) { throw "Settings shortcut did not start its watchdog launcher after a failed health probe." }
        $launcherState.starts = 0
        $alreadyStarted = Ensure-LocalSettingsService -Probe { $true } -Start { $launcherState.starts += 1 } -TimeoutSeconds 1 -PollMilliseconds 5
        if ($alreadyStarted -or $launcherState.starts -ne 0) { throw "Settings shortcut tried to launch a second watchdog while settings was already healthy." }
        $timeoutStartCalls = [pscustomobject]@{ count = 0 }
        $timeoutError = $null
        try { $null = Ensure-LocalSettingsService -Probe { $false } -Start { $timeoutStartCalls.count += 1 } -TimeoutSeconds 1 -PollMilliseconds 10 }
        catch { $timeoutError = $_.Exception.Message }
        if (-not $timeoutError -or $timeoutError -notmatch "timed out" -or $timeoutStartCalls.count -ne 1) {
            throw "Settings shortcut did not report its bounded startup timeout after one launch attempt."
        }
        $launcherDefinition = [IO.File]::ReadAllText($settingsLauncherPath)
        if ($launcherDefinition -notmatch "127\.0\.0\.1:43128/api/health" -or
            $launcherDefinition -notmatch "watchdog-launch\.vbs" -or
            $launcherDefinition -notmatch "System32\\wscript\.exe") {
            throw "Settings shortcut must probe and start only this install's watchdog launcher on the local machine."
        }
        if ($launcherDefinition -notmatch '\[int\]\$TimeoutSeconds\s*=\s*300') {
            throw "Settings shortcut startup wait must cover the watchdog's bounded Manager readiness period."
        }
        $uninstallScript = Join-Path $PSScriptRoot "uninstall.ps1"
        $uninstallTokens = $null
        $uninstallErrors = $null
        $uninstallAst = [Management.Automation.Language.Parser]::ParseFile($uninstallScript, [ref]$uninstallTokens, [ref]$uninstallErrors)
        if ($uninstallErrors.Count) { throw "Could not parse uninstall shortcut lifecycle." }
        $settingsOwnershipFunction = $uninstallAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Test-SettingsShortcutOwnedByInstall" }, $true)
        $removeShortcutFunction = $uninstallAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Remove-ExactShortcut" }, $true)
        if (-not $settingsOwnershipFunction -or -not $removeShortcutFunction) { throw "Uninstaller settings shortcut ownership/removal functions are missing." }
        . ([scriptblock]::Create($settingsOwnershipFunction.Extent.Text))
        . ([scriptblock]::Create($removeShortcutFunction.Extent.Text))
        function Write-Step { param([string]$Message) }
        $installDir = Join-Path $lifecycleRoot "settings-shortcut-install"
        $installOps = Join-Path $installDir "ops"
        $shortcutRoot = Join-Path $lifecycleRoot "settings-shortcuts"
        New-Item -ItemType Directory -Path $installOps,$shortcutRoot -Force | Out-Null
        $settingsScript = Join-Path $installOps "open-settings.ps1"
        [IO.File]::WriteAllText($settingsScript, "# test", [Text.UTF8Encoding]::new($false))
        $settingsName = "열린안내판 설정.lnk"
        $powershellPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
        $settingsArguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $settingsScript + '"'
        $ownedSettingsLink = Join-Path $shortcutRoot $settingsName
        Save-WindowsShortcut -ShortcutPath $ownedSettingsLink -TargetPath $powershellPath -Arguments $settingsArguments -WorkingDirectory $installDir | Out-Null
        if (-not (Test-InstallerSettingsShortcutOwnedByInstall -ShortcutPath $ownedSettingsLink -InstallDir $installDir)) { throw "Installer did not recognize its exact Settings shortcut." }
        if (-not (Test-SettingsShortcutOwnedByInstall -ShortcutPath $ownedSettingsLink -InstallDir $installDir)) { throw "Exact Settings shortcut ownership was not recognized." }
        Remove-ExactShortcut -ShortcutPath $ownedSettingsLink
        if (Test-Path -LiteralPath $ownedSettingsLink) { throw "Owned Settings shortcut was left behind during uninstall." }

        $wrongTargetLink = Join-Path $shortcutRoot ("wrong-target-" + $settingsName)
        Save-WindowsShortcut -ShortcutPath $wrongTargetLink -TargetPath (Join-Path $env:SystemRoot "System32\wscript.exe") -Arguments $settingsArguments -WorkingDirectory $installDir | Out-Null
        $wrongArgumentsLink = Join-Path $shortcutRoot ("wrong-arguments-" + $settingsName)
        Save-WindowsShortcut -ShortcutPath $wrongArgumentsLink -TargetPath $powershellPath -Arguments '-File "C:\OtherApp\open-settings.ps1"' -WorkingDirectory $installDir | Out-Null
        $extraArgumentsLink = Join-Path $shortcutRoot ("extra-arguments-" + $settingsName)
        Save-WindowsShortcut -ShortcutPath $extraArgumentsLink -TargetPath $powershellPath -Arguments ($settingsArguments + ' -malicious-extra-argument') -WorkingDirectory $installDir | Out-Null
        $wrongWorkingDirectoryLink = Join-Path $shortcutRoot ("wrong-working-directory-" + $settingsName)
        Save-WindowsShortcut -ShortcutPath $wrongWorkingDirectoryLink -TargetPath $powershellPath -Arguments $settingsArguments -WorkingDirectory $shortcutRoot | Out-Null
        foreach ($unrelatedShortcut in @($wrongTargetLink, $wrongArgumentsLink, $extraArgumentsLink, $wrongWorkingDirectoryLink)) {
            if (Test-InstallerSettingsShortcutOwnedByInstall -ShortcutPath $unrelatedShortcut -InstallDir $installDir) { throw "Installer accepted an unrelated Settings shortcut: $unrelatedShortcut" }
            if (Test-SettingsShortcutOwnedByInstall -ShortcutPath $unrelatedShortcut -InstallDir $installDir) { throw "An unrelated Settings-named shortcut was treated as install-owned: $unrelatedShortcut" }
        }
        $userDataMarker = Join-Path $lifecycleRoot "settings-shortcut-user-data.marker"
        [IO.File]::WriteAllText($userDataMarker, "preserve", [Text.UTF8Encoding]::new($false))
        Remove-ExactShortcut -ShortcutPath $wrongArgumentsLink
        if (-not (Test-Path -LiteralPath $wrongArgumentsLink) -or -not (Test-Path -LiteralPath $userDataMarker)) {
            throw "Uninstall removed an unrelated shortcut or user data."
        }
        if ($firstBytes.Length -eq 0) { throw "Migrated runtime preferences were not written." }
        Write-Output "Focused installer lifecycle tests passed."
    } finally {
        Remove-Item -LiteralPath $lifecycleRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    exit 0
}
$verifyScript = Join-Path $PSScriptRoot "verify-browser.mjs"
$guardScript = Join-Path $PSScriptRoot "test-guards.ps1"
$watchdogTestScript = Join-Path $PSScriptRoot "test-watchdog.mjs"
$watchdogHealthTest = Join-Path $PSScriptRoot "test-watchdog-health.mjs"
$setupModeValidationRoot = Join-Path ([IO.Path]::GetTempPath()) ("GugakSignage-mode-validation-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $setupModeValidationRoot -Force | Out-Null
$legacyRoleFixture = Join-Path $setupModeValidationRoot "legacy-role"
$legacyInstall = Join-Path $legacyRoleFixture "app"
$legacyRoleOps = Join-Path $legacyInstall "ops"
New-Item -ItemType Directory -Path $legacyRoleOps -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "ops\install-common.ps1") -Destination $legacyRoleOps
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "ops\stop.ps1") -Destination $legacyRoleOps
$legacyData = Join-Path $legacyRoleFixture "data"
$legacyLogs = Join-Path $legacyData "logs"
$legacyProfile = Join-Path $legacyRoleFixture "profile"
New-Item -ItemType Directory -Path $legacyInstall,$legacyLogs,$legacyData,$legacyProfile,(Join-Path $legacyInstall "tools") -Force | Out-Null
$legacyConfigPath = Join-Path $legacyInstall "install.json"
$legacyConfig = @{
    product = "GugakSignage"; installDir = $legacyInstall; dataDir = $legacyData
    logDir = $legacyLogs; profileDir = $legacyProfile; nodePath = (Get-Command node.exe).Source
    browserPath = ""; shortcuts = @(); adminShortcuts = @()
}
[IO.File]::WriteAllText($legacyConfigPath, ($legacyConfig | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$legacyStopError = $null
try { & (Join-Path $legacyRoleOps "stop.ps1") -Quiet } catch { $legacyStopError = $_.Exception.Message }
if ($legacyStopError) { throw "Legacy stop.ps1 rejected install.json with a missing role: $legacyStopError" }
$legacyConfig.role = "unknown-role"
[IO.File]::WriteAllText($legacyConfigPath, ($legacyConfig | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$invalidLegacyStopError = $null
try { & (Join-Path $legacyRoleOps "stop.ps1") -Quiet } catch { $invalidLegacyStopError = $_.Exception.Message }
if (-not $invalidLegacyStopError -or $invalidLegacyStopError -notmatch "역할이 유효하지") { throw "stop.ps1 did not fail closed for an explicit invalid legacy role." }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot "uninstall.ps1") -Destination (Join-Path $legacyInstall "tools\uninstall.ps1")
$invalidLegacyUninstallError = $null
try { & (Join-Path $legacyInstall "tools\uninstall.ps1") -KeepInstallFiles -Quiet } catch { $invalidLegacyUninstallError = $_.Exception.Message }
if (-not $invalidLegacyUninstallError -or $invalidLegacyUninstallError -notmatch "역할이 유효하지") { throw "uninstall.ps1 did not fail closed for an explicit invalid legacy role." }
$legacyConfig.Remove("role")
$playerShortcutDir = Join-Path $legacyRoleFixture "shortcuts"
New-Item -ItemType Directory -Path $playerShortcutDir -Force | Out-Null
    $playerShortcutName = [string]::Concat([char]0xC5F4, [char]0xB9B0, [char]0xC548, [char]0xB0B4, [char]0xD310, " ", [char]0xC7AC, [char]0xC0DD, [char]0xAE30, ".lnk")
    $playerShortcutPath = Join-Path $playerShortcutDir $playerShortcutName
    $playerShortcutTarget = Join-Path $env:SystemRoot "System32\wscript.exe"
    Save-WindowsShortcut -ShortcutPath $playerShortcutPath -TargetPath $playerShortcutTarget `
        -Arguments ('//B //NoLogo "' + (Join-Path $legacyInstall "ops\watchdog-launch.vbs") + '"') `
        -WorkingDirectory $legacyInstall -Description "GugakSignage Player test shortcut" -IconPath $playerShortcutTarget | Out-Null
$legacyConfig.shortcuts = @($playerShortcutPath)
[IO.File]::WriteAllText($legacyConfigPath, ($legacyConfig | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$legacyUninstallError = $null
try { & (Join-Path $legacyInstall "tools\uninstall.ps1") -KeepInstallFiles -Quiet } catch { $legacyUninstallError = $_.Exception.Message }
if ($legacyUninstallError -or (Test-Path -LiteralPath $playerShortcutPath)) { throw "Uninstall did not accept and remove its owned Player shortcut: $legacyUninstallError" }
$openAdminScript = Join-Path $PSScriptRoot "ops\open-admin.ps1"
$openAdminFixture = Join-Path $setupModeValidationRoot "admin-opener"
New-Item -ItemType Directory -Path $openAdminFixture -Force | Out-Null
$openAdminConfig = Join-Path $openAdminFixture "install.json"
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "manager"; mode = "lan"; port = 31415; adminUrl = "https://gugak.internal:31415/admin/" } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$adminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File $openAdminScript -InstallDir $openAdminFixture -PrintOnly)
if ($LASTEXITCODE -ne 0 -or [string]$adminUrlOutput[-1] -ne "https://gugak.internal:31415/admin/") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "Manager LAN admin opener did not use the configured HTTPS URL."
}
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "manager"; mode = "standalone"; port = 31415; adminUrl = "http://127.0.0.1:31415/admin/" } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$standaloneManagerAdminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File $openAdminScript -InstallDir $openAdminFixture -PrintOnly)
if ($LASTEXITCODE -ne 0 -or [string]$standaloneManagerAdminUrlOutput[-1] -ne "http://127.0.0.1:31415/admin/") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "Standalone Manager admin opener did not use the configured loopback HTTP URL."
}
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "integrated"; port = 31415; adminUrl = "http://127.0.0.1:31415/admin/" } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$legacyAdminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File $openAdminScript -InstallDir $openAdminFixture -PrintOnly)
if ($LASTEXITCODE -ne 0 -or [string]$legacyAdminUrlOutput[-1] -ne "http://127.0.0.1:31415/admin/") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "Legacy admin opener no longer defaults to localhost HTTP."
}
$invalidAdminConfigs = @(
    @{ role = "manager"; mode = "lan"; port = 31415; adminUrl = "http://127.0.0.1:31415/admin/"; expected = "invalid adminUrl" },
    @{ role = "manager"; mode = "standalone"; port = 31415; adminUrl = "http://manager.example:31415/admin/"; expected = "invalid adminUrl" },
    @{ role = "manager"; port = 31415; adminUrl = "https://gugak.internal:31416/admin/"; expected = "port does not match" },
    @{ role = "player-host"; setupRole = "player"; port = 43127; adminUrl = ""; expected = "Player-only install" }
)
foreach ($invalidConfig in $invalidAdminConfigs) {
    [IO.File]::WriteAllText($openAdminConfig, ($invalidConfig | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    $stdoutPath = Join-Path $setupModeValidationRoot "admin-opener.stdout.txt"
    $stderrPath = Join-Path $setupModeValidationRoot "admin-opener.stderr.txt"
    $adminArguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $openAdminScript + '" -InstallDir "' + $openAdminFixture + '" -PrintOnly'
    $adminProcess = Start-Process -FilePath (Get-Command powershell.exe).Source -ArgumentList $adminArguments -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
    $adminError = if (Test-Path -LiteralPath $stderrPath) { [IO.File]::ReadAllText($stderrPath) } else { '' }
    if ($adminProcess.ExitCode -eq 0 -or $adminError -notmatch [regex]::Escape([string]$invalidConfig.expected)) {
        Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
        throw "Invalid configured admin URL was accepted or produced an unexpected error for role $($invalidConfig.role): $($invalidConfig.adminUrl)"
    }
}
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "manager"; mode = "lan"; port = 31415 } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$missingManagerAdminStdout = Join-Path $setupModeValidationRoot "manager-missing-admin.stdout.txt"
$missingManagerAdminStderr = Join-Path $setupModeValidationRoot "manager-missing-admin.stderr.txt"
$missingManagerAdminArgs = '-NoProfile -ExecutionPolicy Bypass -File "' + $openAdminScript + '" -InstallDir "' + $openAdminFixture + '" -PrintOnly'
$missingManagerAdminProcess = Start-Process -FilePath (Get-Command powershell.exe).Source -ArgumentList $missingManagerAdminArgs -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $missingManagerAdminStdout -RedirectStandardError $missingManagerAdminStderr
$missingManagerAdminError = if (Test-Path -LiteralPath $missingManagerAdminStderr) { [IO.File]::ReadAllText($missingManagerAdminStderr) } else { '' }
if ($missingManagerAdminProcess.ExitCode -eq 0 -or $missingManagerAdminError -notmatch "no adminUrl") { throw "LAN Manager without adminUrl fell back to HTTP or returned an unexpected error." }
$adminPreferenceDataDir = Join-Path $openAdminFixture "data"
$adminPreferenceFile = Join-Path $adminPreferenceDataDir "control\runtime-preferences.json"
New-Item -ItemType Directory -Path (Split-Path -Parent $adminPreferenceFile) -Force | Out-Null
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "integrated"; mode = "lan"; port = 31415; dataDir = $adminPreferenceDataDir; managerBaseUrl = "https://gugak.internal:31415"; adminUrl = "https://gugak.internal:31415/admin/" } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$combinedLanAdminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File $openAdminScript -InstallDir $openAdminFixture -PrintOnly)
if ($LASTEXITCODE -ne 0 -or [string]$combinedLanAdminUrlOutput[-1] -ne "https://gugak.internal:31415/admin/") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "Combined LAN admin opener rejected the HTTPS administrator URL of an integrated install."
}
$lanPreference = @{ version = 1; managerEnabled = $true; playerEnabled = $true; lanEnabled = $false; autoStartEnabled = $true }
[IO.File]::WriteAllText($adminPreferenceFile, ($lanPreference | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
$savedLanOffAdminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File $openAdminScript -InstallDir $openAdminFixture -PrintOnly)
if ($LASTEXITCODE -ne 0 -or [string]$savedLanOffAdminUrlOutput[-1] -ne "http://127.0.0.1:31415/admin/") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "Admin opener ignored a saved LAN-off preference and kept the stale HTTPS URL."
}
$lanPreference.lanEnabled = $true
[IO.File]::WriteAllText($adminPreferenceFile, ($lanPreference | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "integrated"; mode = "standalone"; port = 31415; dataDir = $adminPreferenceDataDir; managerBaseUrl = "https://gugak.internal:31415"; adminUrl = "http://127.0.0.1:31415/admin/" } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$savedLanOnAdminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File $openAdminScript -InstallDir $openAdminFixture -PrintOnly)
if ($LASTEXITCODE -ne 0 -or [string]$savedLanOnAdminUrlOutput[-1] -ne "https://gugak.internal:31415/admin/") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "Admin opener ignored a saved LAN-on preference and kept the stale HTTP URL."
}
$lanPreference.managerEnabled = $false
[IO.File]::WriteAllText($adminPreferenceFile, ($lanPreference | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($openAdminConfig, (@{ role = "integrated"; mode = "lan"; port = 31415; dataDir = $adminPreferenceDataDir } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$remotePlayerStdout = Join-Path $setupModeValidationRoot "remote-player-admin.stdout.txt"
$remotePlayerStderr = Join-Path $setupModeValidationRoot "remote-player-admin.stderr.txt"
$remotePlayerArgs = '-NoProfile -ExecutionPolicy Bypass -File "' + $openAdminScript + '" -InstallDir "' + $openAdminFixture + '" -PrintOnly'
$remotePlayerProcess = Start-Process -FilePath (Get-Command powershell.exe).Source -ArgumentList $remotePlayerArgs -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $remotePlayerStdout -RedirectStandardError $remotePlayerStderr
$remotePlayerError = if (Test-Path -LiteralPath $remotePlayerStderr) { [IO.File]::ReadAllText($remotePlayerStderr) } else { '' }
if ($remotePlayerProcess.ExitCode -eq 0 -or $remotePlayerError -notmatch "Player-only install") {
    Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    throw "A Manager-disabled remote Player install still opened a local administrator page."
}
Remove-Item -LiteralPath $adminPreferenceDataDir -Recurse -Force -ErrorAction SilentlyContinue

$powershellExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$invalidModeCases = @(
    @{ args = @("-Role", "manager", "-Mode", "lan"); name = "manager-missing-cert-key" },
    @{ args = @("-Role", "manager", "-Mode", "lan", "-TlsCertFile", $PSCommandPath); name = "manager-missing-key" },
    @{ args = @("-Role", "manager", "-Mode", "lan", "-TlsKeyFile", $PSCommandPath); name = "manager-missing-cert" },
    @{ args = @("-Role", "manager", "-Mode", "lan", "-TlsCertFile", $PSCommandPath, "-TlsKeyFile", $PSCommandPath, "-ManagerBaseUrl", "https://gugak.internal:31415", "-ConfigureOnly"); name = "manager-lan-requires-bootstrap-password"; expected = "0000" },
    @{ args = @("-Role", "manager", "-Mode", "lan", "-TlsCertFile", $PSCommandPath, "-TlsKeyFile", $PSCommandPath, "-ManagerBaseUrl", "https://gugak.internal:31415", "-AdminPassword", "0000"); name = "manager-lan-rejects-default-password"; expected = "0000" },
    @{ args = @("-Role", "manager", "-Mode", "lan", "-TlsCertFile", $PSCommandPath, "-TlsKeyFile", $PSCommandPath, "-ManagerBaseUrl", "http://gugak.internal:31415"); name = "manager-http-base-url" },
    @{ args = @("-Role", "player", "-Mode", "standalone", "-ManagerUrl", "http://127.0.0.1:3000"); name = "player-standalone" },
    @{ args = @("-Role", "player", "-Mode", "lan", "-ManagerUrl", "https://manager.example"); name = "player-missing-ca" },
    @{ args = @("-Role", "player", "-Mode", "lan", "-ManagerCaFile", $PSCommandPath); name = "player-missing-manager-url" },
    @{ args = @("-Role", "player", "-Mode", "lan", "-ManagerUrl", "http://manager.example", "-ManagerCaFile", $PSCommandPath); name = "player-http-url" }
)
foreach ($case in $invalidModeCases) {
    $installProbe = Join-Path $setupModeValidationRoot $case.name
    $probeArgs = @("-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $installScript, "-InstallDir", $installProbe, "-DataDir", (Join-Path $setupModeValidationRoot ($case.name + "-data"))) + $case.args
    $probeArgumentLine = [string]::Join(' ', @($probeArgs | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }))
    $probeStdout = Join-Path $setupModeValidationRoot ($case.name + ".stdout.txt")
    $probeStderr = Join-Path $setupModeValidationRoot ($case.name + ".stderr.txt")
    $probeProcess = Start-Process -FilePath $powershellExe -ArgumentList $probeArgumentLine -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $probeStdout -RedirectStandardError $probeStderr
    $probeOutput = [IO.File]::ReadAllText($probeStdout) + [IO.File]::ReadAllText($probeStderr)
    if ($probeProcess.ExitCode -eq 0 -or (Test-Path -LiteralPath $installProbe) -or
        ($case.expected -and $probeOutput -notmatch [regex]::Escape([string]$case.expected))) {
        Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
        throw "Invalid setup mode was not rejected before mutation: $($case.name)"
    }
}
if ($RegressionOnly) {
    $regressionRoot = Join-Path ([IO.Path]::GetTempPath()) ("GugakSignage-pr35-regression-" + [guid]::NewGuid().ToString("N"))
    $regressionInstall = Join-Path $regressionRoot "app"
    $regressionData = Join-Path $regressionRoot "new-certs-data"
    New-Item -ItemType Directory -Path (Join-Path $regressionInstall "ops") -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "ops\watchdog.mjs") -Destination (Join-Path $regressionInstall "ops\watchdog.mjs")
    $regressionPassword = 'Fixture-#"''-Password'
    $regressionListener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $regressionListener.Start()
    try { $regressionPort = ([Net.IPEndPoint]$regressionListener.LocalEndpoint).Port } finally { $regressionListener.Stop() }
    try {
        $programFilesX86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
        $regressionArgs = @{
            InstallDir = $regressionInstall; DataDir = $regressionData; Port = $regressionPort; NodePath = (Get-Command node.exe).Source
            BrowserPath = (Join-Path $programFilesX86 "Microsoft\Edge\Application\msedge.exe")
            DesktopDir = (Join-Path $regressionRoot "desktop"); StartMenuDir = (Join-Path $regressionRoot "start-menu")
            ProfileDir = (Join-Path $regressionRoot "profile")
            Role = "manager"; Mode = "lan"; TlsCertFile = $PSCommandPath; TlsKeyFile = $PSCommandPath
            ManagerBaseUrl = "https://localhost:$regressionPort"; AdminPassword = $regressionPassword
            ConfigureOnly = $true; NoStart = $true; NoAutoStart = $true
        }
        $regressionInstallOutput = @(& $installScript @regressionArgs 2>&1)
        if (($regressionInstallOutput -join " ") -match "경고: 테스트 기본 비밀번호 0000") {
            throw "Fresh LAN Manager with a nondefault bootstrap password emitted the default-password warning."
        }
        $regressionEnv = Join-Path $regressionData ".env"
        $parseProbe = Join-Path $regressionRoot "parse-env.cjs"
        [IO.File]::WriteAllText($parseProbe, @'
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const env = parseEnv(fs.readFileSync(process.argv[2], "utf8"));
if (env.ADMIN_PASSWORD !== Buffer.from(process.argv[3], "base64").toString("utf8")) throw new Error("fresh Manager ADMIN_PASSWORD did not round-trip");
if (env.GUGAK_TLS_CERT_FILE !== process.argv[4]) throw new Error("Windows certificate path did not round-trip");
'@, [Text.UTF8Encoding]::new($false))
        $encodedRegressionPassword = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($regressionPassword))
        $serializedRegressionPassword = [string]::Concat([char]96, $regressionPassword, [char]96)
        if ((ConvertFrom-EnvScalarValue -Value $serializedRegressionPassword) -cne $regressionPassword) {
            throw "PowerShell .env parser did not round-trip a backtick-quoted administrator password."
        }
        & (Get-Command node.exe).Source $parseProbe $regressionEnv $encodedRegressionPassword $PSCommandPath
        if ($LASTEXITCODE -ne 0) { throw "Node 24 parseEnv rejected fresh Manager .env values." }

        # A normal EXE upgrade passes Role=all. A pre-runtime-settings Player Host
        # must keep its remote Manager connection without requiring local Manager TLS.
        $legacyPlayerRoot = Join-Path $regressionRoot "legacy-remote-player"
        $legacyPlayerInstall = Join-Path $legacyPlayerRoot "app"
        $legacyPlayerData = Join-Path $legacyPlayerRoot "data"
        $legacyPlayerProfile = Join-Path $legacyPlayerRoot "profile"
        $legacyPlayerTask = "GugakSignage-LegacyPlayer-$([guid]::NewGuid().ToString('N'))"
        $legacyPlayerCa = Join-Path $legacyPlayerRoot "manager-ca.pem"
        $legacyPlayerLogs = Join-Path $legacyPlayerData "logs"
        $legacyPlayerCredentials = Join-Path $legacyPlayerData "control\player-host\credential.marker"
        $legacyPlayerDatabase = Join-Path $legacyPlayerData "signage.sqlite"
        $legacyPlayerUpload = Join-Path $legacyPlayerData "uploads\legacy-player-upload.marker"
        New-Item -ItemType Directory -Path (Join-Path $legacyPlayerInstall "ops"),$legacyPlayerLogs,(Split-Path -Parent $legacyPlayerCredentials),(Split-Path -Parent $legacyPlayerUpload),$legacyPlayerProfile -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "ops\watchdog.mjs") -Destination (Join-Path $legacyPlayerInstall "ops\watchdog.mjs")
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "ops\install-common.ps1") -Destination (Join-Path $legacyPlayerInstall "ops\install-common.ps1")
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "ops\stop.ps1") -Destination (Join-Path $legacyPlayerInstall "ops\stop.ps1")
        [IO.File]::WriteAllText($legacyPlayerCa, "legacy remote Manager CA", [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($legacyPlayerDatabase, "legacy database bytes", [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($legacyPlayerCredentials, "legacy Player credential bytes", [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($legacyPlayerUpload, "legacy Player upload bytes", [Text.UTF8Encoding]::new($false))
        $legacyPlayerDatabaseHash = (Get-FileHash -LiteralPath $legacyPlayerDatabase -Algorithm SHA256).Hash
        $legacyPlayerManifest = [ordered]@{
            product = "GugakSignage"
            installDir = $legacyPlayerInstall
            dataDir = $legacyPlayerData
            logDir = $legacyPlayerLogs
            profileDir = $legacyPlayerProfile
            nodePath = (Get-Command node.exe).Source
            browserPath = Join-Path $programFilesX86 "Microsoft\Edge\Application\msedge.exe"
            port = 3000
            role = "player-host"
            setupRole = "player"
            mode = "lan"
            managerUrl = "https://manager.example"
            managerCaFile = $legacyPlayerCa
            managerBaseUrl = ""
            tlsCertFile = ""
            tlsKeyFile = ""
            taskName = $legacyPlayerTask
            firewallRuleName = "GugakSignage-LegacyPlayer-Firewall"
            debugPort = 9331
            autoStartRegistered = $false
            autoStartEnabled = $false
            shortcuts = @()
            adminShortcuts = @()
        }
        [IO.File]::WriteAllText((Join-Path $legacyPlayerInstall "install.json"), ($legacyPlayerManifest | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText((Join-Path $legacyPlayerData ".env"), "SESSION_SECRET=legacy-player-session-secret`nPORT=3000`n", [Text.UTF8Encoding]::new($false))
        $legacyPlayerArgs = @{
            SourceDir = $repoRoot
            InstallDir = $legacyPlayerInstall
            NodePath = (Get-Command node.exe).Source
            BrowserPath = Join-Path $programFilesX86 "Microsoft\Edge\Application\msedge.exe"
            TaskName = $legacyPlayerTask
            DesktopDir = Join-Path $legacyPlayerRoot "desktop"
            StartMenuDir = Join-Path $legacyPlayerRoot "start-menu"
            ProfileDir = $legacyPlayerProfile
            ConfigureOnly = $true
            NoStart = $true
            NoAutoStart = $true
            HeadlessBrowser = $true
            Role = "all"
        }
        & $installScript @legacyPlayerArgs *> $null
        if ($LASTEXITCODE -ne 0) { throw "Legacy remote Player upgrade with the default integrated role failed." }
        $legacyPlayerManifestAfter = Read-JsonFile -Path (Join-Path $legacyPlayerInstall "install.json")
        $legacyPlayerPreferencesAfter = Read-JsonFile -Path (Join-Path $legacyPlayerData "control\runtime-preferences.json")
        if ($legacyPlayerPreferencesAfter.managerEnabled -ne $false -or
            $legacyPlayerPreferencesAfter.playerEnabled -ne $true -or
            $legacyPlayerPreferencesAfter.lanEnabled -ne $true -or
            $legacyPlayerManifestAfter.mode -ne "lan" -or
            $legacyPlayerManifestAfter.tlsCertFile -or $legacyPlayerManifestAfter.tlsKeyFile -or
            $legacyPlayerManifestAfter.managerUrl -ne "https://manager.example" -or
            -not (Test-PathEqual -Left ([string]$legacyPlayerManifestAfter.managerCaFile) -Right $legacyPlayerCa) -or
            -not [string]::IsNullOrEmpty((Get-EnvValue -EnvFile (Join-Path $legacyPlayerData ".env") -Name "ADMIN_PASSWORD")) -or
            (Get-EnvValue -EnvFile (Join-Path $legacyPlayerData ".env") -Name "SESSION_SECRET") -ne "legacy-player-session-secret" -or
            (Get-FileHash -LiteralPath $legacyPlayerDatabase -Algorithm SHA256).Hash -ne $legacyPlayerDatabaseHash -or
            [IO.File]::ReadAllText($legacyPlayerCredentials) -cne "legacy Player credential bytes" -or
            [IO.File]::ReadAllText($legacyPlayerUpload) -cne "legacy Player upload bytes") {
            throw "Legacy Player upgrade changed the remote Manager connection, disabled role, credentials, or existing data."
        }
        Write-Output "Legacy remote Player upgrade and data-preservation checks passed."

        $tokens = $null
        $parseErrors = $null
        $installAst = [Management.Automation.Language.Parser]::ParseFile($installScript, [ref]$tokens, [ref]$parseErrors)
        if ($parseErrors.Count) { throw "Could not parse installer for restart predicate test." }
        $restartFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Test-ServiceRestartRequired" }, $true)
        if (-not $restartFunction) { throw "Manager restart predicate is missing." }
        . ([scriptblock]::Create($restartFunction.Extent.Text))
        $previousManager = [pscustomobject]@{ role = "manager"; runtimeSettingsVersion = 1; mode = "lan" }
        $previousIntegratedNode = [pscustomobject]@{ role = "integrated"; runtimeSettingsVersion = 1; mode = "standalone"; nodePath = 'C:\old\node.exe' }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousIntegratedNode -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'standalone' -RequestedNodePath 'C:\new\node.exe') -or
            (Test-ServiceRestartRequired -PreviousConfig $previousIntegratedNode -RoleWasExplicit $false -RequestedRole 'integrated' -RequestedMode 'standalone' -RequestedNodePath 'C:\old\node.exe')) {
            throw 'A changed Node runtime path must restart the existing service; an unchanged path must not.'
        }
        if (-not (Test-ServiceRestartRequired $previousManager $true "manager" "standalone") -or
            (Test-ServiceRestartRequired $previousManager $true "manager" "lan") -or
            -not (Test-ServiceRestartRequired $previousManager $true "player-host" "lan")) {
            throw "Service restart predicate did not distinguish Manager mode changes, unchanged mode, and role changes."
        }
        $previousPlayer = [pscustomobject]@{
            role = "player-host"; runtimeSettingsVersion = 1; mode = "lan"; managerUrl = "https://old-manager.example"; managerCaFile = "C:\old-ca.pem"
        }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousPlayer -RoleWasExplicit $false -RequestedRole "player-host" -RequestedMode "lan" -RequestedManagerUrl "https://new-manager.example" -RequestedManagerCaFile "C:\old-ca.pem") -or
            (Test-ServiceRestartRequired -PreviousConfig $previousPlayer -RoleWasExplicit $false -RequestedRole "player-host" -RequestedMode "lan" -RequestedManagerUrl "https://old-manager.example" -RequestedManagerCaFile "C:\old-ca.pem")) {
            throw "Player Host service restart predicate did not distinguish changed and unchanged Manager URLs when role is inherited."
        }
        $previousLanManager = [pscustomobject]@{
            role = "manager"; runtimeSettingsVersion = 1; mode = "lan"; managerBaseUrl = "https://manager.example:3000"; tlsCertFile = "C:\old-cert.pem"; tlsKeyFile = "C:\old-key.pem"
        }
        if (-not (Test-ServiceRestartRequired -PreviousConfig $previousLanManager -RoleWasExplicit $false -RequestedRole "manager" -RequestedMode "lan" -RequestedTlsCertFile "C:\new-cert.pem" -RequestedTlsKeyFile "C:\old-key.pem" -RequestedManagerBaseUrl "https://manager.example:3000")) {
            throw "Manager service restart predicate did not detect changed TLS identity when role is inherited."
        }
        $certificateFunction = $installAst.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Test-ManagerTlsCertificate" }, $true)
        if (-not $certificateFunction) { throw "Manager TLS certificate validation function is missing." }
        . ([scriptblock]::Create($certificateFunction.Extent.Text))
        $trustedRsa = [Security.Cryptography.RSACryptoServiceProvider]::new(2048)
        $rogueRsa = [Security.Cryptography.RSACryptoServiceProvider]::new(2048)
        $trustedCert = $null
        $rogueCert = $null
        try {
            $trustedRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=manager.local", $trustedRsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
            $rogueRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=rogue.local", $rogueRsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
            $trustedCert = $trustedRequest.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddDays(1))
            $rogueCert = $rogueRequest.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddDays(1))
            if (-not (Test-ManagerTlsCertificate -Certificate $trustedCert -SslPolicyErrors ([System.Net.Security.SslPolicyErrors]::None) -TrustedCertificates @()) -or
                -not (Test-ManagerTlsCertificate -Certificate $trustedCert -SslPolicyErrors ([System.Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors) -TrustedCertificates @($trustedCert)) -or
                (Test-ManagerTlsCertificate -Certificate $rogueCert -SslPolicyErrors ([System.Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors) -TrustedCertificates @($trustedCert)) -or
                (Test-ManagerTlsCertificate -Certificate $trustedCert -SslPolicyErrors ([System.Net.Security.SslPolicyErrors]::RemoteCertificateNameMismatch) -TrustedCertificates @($trustedCert))) {
                throw "Manager TLS validation did not honor the configured trust certificate and hostname validation."
            }
            $probeHandler = [System.Net.Http.HttpClientHandler]::new()
            try {
                $trustedCertificates = @($trustedCert)
                $certificateValidator = (Get-Command Test-ManagerTlsCertificate -CommandType Function -ErrorAction Stop).ScriptBlock
                $probeHandler.ServerCertificateCustomValidationCallback = {
                    param($request, $certificate, $chain, $sslPolicyErrors)
                    return (& $certificateValidator -Certificate $certificate -SslPolicyErrors $sslPolicyErrors -TrustedCertificates $trustedCertificates)
                }.GetNewClosure()
                $validationCallback = $probeHandler.ServerCertificateCustomValidationCallback
                if (-not $validationCallback.Invoke($null, $trustedCert, $null, [System.Net.Security.SslPolicyErrors]::None)) {
                    throw "Configured Manager CA was not honored by the HttpClient handler callback."
                }
            } finally {
                $probeHandler.Dispose()
            }
        } finally {
            if ($trustedCert) { $trustedCert.Dispose() }
            if ($rogueCert) { $rogueCert.Dispose() }
            $trustedRsa.Dispose()
            $rogueRsa.Dispose()
        }
        Write-Output "PR #35 focused installer regression checks passed."
    } finally {
        Remove-Item -LiteralPath $regressionRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    exit 0
}
Remove-Item -LiteralPath $setupModeValidationRoot -Recurse -Force -ErrorAction SilentlyContinue
$evidenceDir = if ($EvidenceDir) { [IO.Path]::GetFullPath($EvidenceDir) } else { Join-Path $repoRoot "docs\install\evidence" }
New-Item -ItemType Directory -Path $evidenceDir -Force | Out-Null

function Normalize-AclAutoInheritedFlag {
    param([Parameter(Mandatory = $true)][string]$Sddl)
    return [regex]::Replace($Sddl, '(?<=D:)([A-Z]*?)AI(?=[A-Z(])', '$1')
}

function Get-FreePort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return ([Net.IPEndPoint]$listener.LocalEndpoint).Port } finally { $listener.Stop() }
}

function Wait-Until {
    param(
        [scriptblock]$Condition,
        [int]$TimeoutSeconds,
        [string]$Description
    )
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            if (& $Condition) { return $true }
        } catch {
        }
        Start-Sleep -Milliseconds 400
    }
    throw "시간 초과: $Description"
}

function Read-WatchdogState {
    param([string]$StatePath)
    return Read-JsonFile -Path $StatePath
}

function Test-ServerHealth {
    param([int]$PortNumber)
    $client = [System.Net.Http.HttpClient]::new()
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    try {
        $content = $client.GetStringAsync("http://127.0.0.1:$PortNumber/api/health").GetAwaiter().GetResult()
        $health = $content | ConvertFrom-Json
        return ($health.ok -and $health.service -eq "gugak-signage")
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Test-PlayerHostHealth {
    $client = [System.Net.Http.HttpClient]::new()
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    try {
        $content = $client.GetStringAsync("http://127.0.0.1:43127/api/health").GetAwaiter().GetResult()
        $health = $content | ConvertFrom-Json
        return ($health.ok -and $health.service -eq "gugak-player-host")
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Get-DatabaseRowCounts {
    param([Parameter(Mandatory = $true)][string]$Path)
    $scriptPath = Join-Path $testRoot ("role-db-rowcount-" + [guid]::NewGuid().ToString("N") + ".cjs")
    $script = @'
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
  const counts = {};
  for (const name of names) {
    const safeName = name.replaceAll('"', '""');
    counts[name] = db.prepare(`SELECT COUNT(*) AS count FROM "${safeName}"`).get().count;
  }
  console.log(JSON.stringify(counts));
} finally {
  db.close();
}
'@
    $lastFailure = ""
    try {
        [IO.File]::WriteAllText($scriptPath, $script, [Text.UTF8Encoding]::new($false))
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            $output = & $nodePath --no-warnings $scriptPath $Path 2>&1
            $exitCode = $LASTEXITCODE
            if ($exitCode -eq 0) {
                $jsonLine = @($output | ForEach-Object { [string]$_ } | Where-Object { $_.TrimStart().StartsWith("{") } | Select-Object -Last 1)
                if ($jsonLine.Count -gt 0) { return ([string]$jsonLine[0]).Trim() }
                $lastFailure = "Node SQLite returned no row-count JSON."
            } else {
                $lastFailure = ($output | ForEach-Object { [string]$_ }) -join " "
            }
            Start-Sleep -Milliseconds 250
        }
    } finally {
        Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue
    }
    throw "Database row-count snapshot did not become available: $lastFailure"
}

function Test-OwnedProcess {
    param([int]$ProcessId)
    if (-not $ProcessId) { return $false }
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return [bool]$process
}

function Invoke-AdminPlayerControl {
    param(
        [Parameter(Mandatory = $true)][System.Net.Http.HttpClient]$Client,
        [Parameter(Mandatory = $true)][int]$PortNumber,
        [Parameter(Mandatory = $true)][ValidateSet("launch", "stop")][string]$Action,
        [string]$DeviceId = ""
    )
    $payload = if ($Action -eq "launch") { @{ deviceId = $DeviceId } | ConvertTo-Json -Compress } else { "{}" }
    $content = [System.Net.Http.StringContent]::new($payload, [Text.Encoding]::UTF8, "application/json")
    $response = $Client.PostAsync("http://127.0.0.1:$PortNumber/api/player/$Action", $content).GetAwaiter().GetResult()
    if ([int]$response.StatusCode -ne 202) {
        throw "재생기 $Action API가 실패했습니다: HTTP $([int]$response.StatusCode)"
    }
}

function Invoke-PlayerCheck {
    param(
        [string]$Expect,
        [string]$Screenshot,
        [string]$Output
    )
    $arguments = @(
        $verifyScript,
        "--debug-port", [string]$debugPort,
        "--expect", $Expect,
        "--timeout-ms", "45000",
        "--output", $Output
    )
    if ($Screenshot) { $arguments += @("--screenshot", $Screenshot) }
    & $nodePath @arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "재생기 확인 실패: $Expect" }
    return Read-JsonFile -Path $Output
}

function Get-SafePairingDiagnostic {
    param($Before, $After, $Preferences, $Watchdog, [bool]$TokenFilePresent, [bool]$IdentityFilePresent)
    $allowedPlayerStates = @('connected', 'playing', 'offline', 'error', 'idle', 'stopped')
    $allowedBrowserStates = @('playing', 'cached', 'pairing', 'waiting', 'error', 'unknown')
    $playerState = if ($null -eq $After) { 'unavailable' } elseif ([string]$After.playerState -in $allowedPlayerStates) { [string]$After.playerState } else { 'other' }
    $browserState = if ($null -eq $Watchdog) { 'unavailable' } elseif ([string]$Watchdog.lastBrowserStateKind -in $allowedBrowserStates) { [string]$Watchdog.lastBrowserStateKind } else { 'other' }
    return [ordered]@{
        managerResponseAvailable = ($null -ne $After)
        beforePaired = if ($null -ne $Before) { [bool]$Before.paired } else { $null }
        afterPaired = if ($null -ne $After) { [bool]$After.paired } else { $null }
        lastSeenChanged = if ($null -ne $Before -and $null -ne $After) { [string]$Before.lastSeen -ne [string]$After.lastSeen } else { $null }
        lastHeartbeatChanged = if ($null -ne $Before -and $null -ne $After) { [string]$Before.lastHeartbeatAt -ne [string]$After.lastHeartbeatAt } else { $null }
        playerState = $playerState
        browserState = $browserState
        playerHostProcessRecorded = if ($null -ne $Watchdog) { [bool]$Watchdog.playerHostPid } else { $null }
        managerEnabled = if ($null -ne $Preferences) { [bool]$Preferences.managerEnabled } else { $null }
        playerEnabled = if ($null -ne $Preferences) { [bool]$Preferences.playerEnabled } else { $null }
        lanEnabled = if ($null -ne $Preferences) { [bool]$Preferences.lanEnabled } else { $null }
        tokenFilePresent = $TokenFilePresent
        identityFilePresent = $IdentityFilePresent
    }
}

function Sanitize-Evidence {
    param(
        [string]$Source,
        [string]$Destination
    )
    if (-not (Test-Path -LiteralPath $Source)) { return }
    $text = Get-Content -LiteralPath $Source -Raw
    $testRootVariants = @($testRoot, $testRoot.Replace("\", "\\"), $testRoot.Replace("\", "/"))
    $repoRootVariants = @($repoRoot, $repoRoot.Replace("\", "\\"), $repoRoot.Replace("\", "/"))
    $homeVariants = @($env:USERPROFILE, $env:USERPROFILE.Replace("\", "\\"), $env:USERPROFILE.Replace("\", "/"))
    $replacements = @(
        @("$env:USERDOMAIN\$env:USERNAME", "<user>"),
        @($env:USERNAME, "<user>"),
        @($env:COMPUTERNAME, "<computer>")
    )
    foreach ($variant in $testRootVariants) { $text = $text.Replace([string]$variant, "<test-root>") }
    foreach ($variant in $repoRootVariants) { $text = $text.Replace([string]$variant, "<repo>") }
    foreach ($variant in $homeVariants) { $text = $text.Replace([string]$variant, "<home>") }
    foreach ($pair in $replacements) {
        if ($pair[0]) { $text = $text.Replace([string]$pair[0], [string]$pair[1]) }
    }
    $text = [regex]::Replace($text, 'http://127\.0\.0\.1:\d+', "<test-url>")
    $text = [regex]::Replace($text, "[ \t]+\r?\n", [Environment]::NewLine).TrimEnd()
    Set-Content -LiteralPath $Destination -Value $text -Encoding utf8
}

if (-not (Test-Path -LiteralPath (Join-Path $repoRoot "dist\server.js"))) {
    throw "dist\server.js가 없습니다. 먼저 npm run build를 실행하세요."
}
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot "node_modules"))) {
    throw "node_modules가 없습니다. 먼저 npm ci를 실행하세요."
}
$nodePath = (Get-Command "node.exe").Source
$stamp = [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss")
$suffix = [Guid]::NewGuid().ToString("N").Substring(0, 8)
$taskName = "GugakSignage-Test-$suffix"
$testRoot = Join-Path ([IO.Path]::GetTempPath()) "GugakSignage-install-test-$stamp-$suffix"
$installDir = Join-Path $testRoot "app"
$dataDir = Join-Path $testRoot "data"
$desktopDir = Join-Path $testRoot "desktop"
$startMenuDir = Join-Path $testRoot "start-menu"
$profileDir = Join-Path $testRoot "browser-profile"
$rawLog = Join-Path $testRoot "test-transcript.log"
$port = Get-FreePort
$debugPort = Get-FreePort
$statePath = Join-Path $dataDir "logs\watchdog-state.json"
$report = [ordered]@{
    startedAt = [DateTime]::UtcNow.ToString("o")
    baseSha = (& git -C $repoRoot rev-parse HEAD).Trim()
    nodeVersion = (& $nodePath --version).Trim()
    port = $port
    debugPort = $debugPort
    taskName = $taskName
    result = "running"
    checks = [ordered]@{}
    screenshots = @()
    notRun = @(
        "실제 현장 물리 장비",
        "실제 Windows 재부팅 및 자동 로그인",
        "24시간 연속 운영",
        "방화벽 규칙 생성(권한/시스템 변경을 피하기 위해 선택 옵션 미실행)",
        "프로세스는 살아 있으나 CDP가 멈춘 실제 renderer hang 재현"
    )
}
$uninstallCompleted = $false
$transcriptStarted = $false

New-Item -ItemType Directory -Path $testRoot -Force | Out-Null
Start-Transcript -LiteralPath $rawLog -Append | Out-Null
$transcriptStarted = $true

try {
    Write-Host "[install-test] 경로·소유권 안전 가드 회귀 시험"
    $guardStdoutPath = Join-Path $testRoot "guard-output.txt"
    $guardStderrPath = Join-Path $testRoot "guard-error.txt"
    $guardArguments = '-NoLogo -NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $guardScript
    $guardProcess = Start-Process -FilePath (Join-Path $PSHOME "powershell.exe") -ArgumentList $guardArguments -Wait -PassThru -NoNewWindow -RedirectStandardOutput $guardStdoutPath -RedirectStandardError $guardStderrPath
    $guardOutput = @()
    if (Test-Path -LiteralPath $guardStdoutPath) { $guardOutput += Get-Content -LiteralPath $guardStdoutPath }
    if (Test-Path -LiteralPath $guardStderrPath) { $guardOutput += Get-Content -LiteralPath $guardStderrPath }
    $guardOutput | Out-Host
    if ($guardProcess.ExitCode -ne 0) { throw "경로·소유권 안전 가드 시험이 실패했습니다 (exit $($guardProcess.ExitCode)): $($guardOutput -join [Environment]::NewLine)" }
    $guardJson = @(Get-Content -LiteralPath $guardStdoutPath | Where-Object { ([string]$_).TrimStart().StartsWith("{") }) | Select-Object -Last 1
    if (-not $guardJson) { throw "안전 가드 시험 결과 JSON이 없습니다." }
    $report.checks.guardTests = $guardJson | ConvertFrom-Json

    Write-Host "[install-test] watchdog 건강 판정·영구 중단 회귀 시험"
    $healthOutput = & $nodePath --test $watchdogHealthTest 2>&1 | Tee-Object -Variable healthLines
    $healthLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "watchdog 건강 판정 시험이 실패했습니다." }
    $report.checks.watchdogHealthClassificationTests = $true
    $watchdogOutput = & $nodePath $watchdogTestScript 2>&1 | Tee-Object -Variable watchdogLines
    $watchdogLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "watchdog 영구 중단·로그 회전 시험이 실패했습니다." }
    $watchdogJson = @($watchdogOutput | Where-Object { ([string]$_).TrimStart().StartsWith("{") }) | Select-Object -Last 1
    if (-not $watchdogJson) { throw "watchdog 중단 시험 결과 JSON이 없습니다." }
    $report.checks.watchdogFailureLifecycle = $watchdogJson | ConvertFrom-Json

    Write-Host "[install-test] install.json 없는 PowerShell legacy 업그레이드"
    $hangulDataName = [string]::Concat([char]0xAE30, [char]0xAD00, " ", [char]0xB370, [char]0xC774, [char]0xD130)
    $legacyPsRoot = Join-Path $testRoot "legacy-powershell"
    $legacyPsApp = Join-Path $legacyPsRoot "app"
    $legacyPsData = Join-Path (Join-Path $legacyPsRoot $hangulDataName) "Gugak Signage"
    $legacyPsUploads = Join-Path $legacyPsData "uploads"
    $legacyPsDb = Join-Path $legacyPsData "signage.sqlite"
    $legacyPsEnv = Join-Path $legacyPsApp ".env"
    $currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $currentPrincipal = [Security.Principal.WindowsPrincipal]::new($currentIdentity)
    $isCurrentAdmin = $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $legacyPsDefault = if ($isCurrentAdmin) { Join-Path $env:ProgramData "GugakSignage" } else { Join-Path $env:LOCALAPPDATA "GugakSignage" }
    $legacyPsDefaultExisted = Test-Path -LiteralPath $legacyPsDefault
    New-Item -ItemType Directory -Path (Join-Path $legacyPsApp "ops"), $legacyPsUploads -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $legacyPsApp "ops\watchdog.mjs") -Value "// legacy fixture" -Encoding ascii
    [IO.File]::WriteAllText($legacyPsDb, "legacy-db-marker")
    $legacyPsUpload = Join-Path $legacyPsUploads "preserve-me.txt"
    [IO.File]::WriteAllText($legacyPsUpload, "legacy upload marker")
    $escapedLegacyPsData = $legacyPsData.Replace("\", "\\")
    $legacyPsEnvBuilder = [Text.StringBuilder]::new()
    [void]$legacyPsEnvBuilder.AppendLine("ADMIN_PASSWORD=0000")
    [void]$legacyPsEnvBuilder.AppendLine("SESSION_SECRET=legacy-session-secret-preserve-this-value")
    [void]$legacyPsEnvBuilder.AppendLine("PORT=3000")
    [void]$legacyPsEnvBuilder.Append('DATA_DIR="').Append($escapedLegacyPsData).AppendLine('"')
    [void]$legacyPsEnvBuilder.AppendLine("SEED_SAMPLES=true")
    [IO.File]::WriteAllText($legacyPsEnv, $legacyPsEnvBuilder.ToString(), [Text.UTF8Encoding]::new($false))
    $legacyPsEnvBytesBefore = [IO.File]::ReadAllBytes($legacyPsEnv)
    $legacyPsEnvAclSddl = (Get-Acl -LiteralPath $legacyPsEnv).Sddl
    $legacyPsEnvHashBefore = (Get-FileHash -LiteralPath $legacyPsEnv -Algorithm SHA256).Hash
    $legacyPsDbHashBefore = (Get-FileHash -LiteralPath $legacyPsDb -Algorithm SHA256).Hash
    $legacyPsUploadHashBefore = (Get-FileHash -LiteralPath $legacyPsUpload -Algorithm SHA256).Hash
    $legacyPsDataEnv = Join-Path $legacyPsData ".env"
    [IO.File]::WriteAllText($legacyPsDataEnv, $legacyPsEnvBuilder.ToString(), [Text.UTF8Encoding]::new($false))
    $legacyPsDataEnvBytesBefore = [IO.File]::ReadAllBytes($legacyPsDataEnv)
    $legacyPsDataEnvHashBefore = (Get-FileHash -LiteralPath $legacyPsDataEnv -Algorithm SHA256).Hash
    $legacyPsDataEnvAclBefore = (Get-Acl -LiteralPath $legacyPsDataEnv).Sddl
    $legacyPsTask = "GugakSignage-LegacyPowerShell-$suffix"
    $legacyPsDesktop = Join-Path $legacyPsRoot "desktop"
    $legacyPsStartMenu = Join-Path $legacyPsRoot "start-menu"
    $legacyPsProfile = Join-Path $legacyPsRoot "profile"
    & $installScript -SourceDir $repoRoot -InstallDir $legacyPsApp -DataDir $legacyPsData -TaskName $legacyPsTask -DesktopDir $legacyPsDesktop -StartMenuDir $legacyPsStartMenu -ProfileDir $legacyPsProfile -ConfigureOnly -NoStart -NoAutoStart 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "기존 데이터 .env 업그레이드가 실패했습니다." }
    if (-not [Linq.Enumerable]::SequenceEqual([byte[]]$legacyPsDataEnvBytesBefore, [byte[]][IO.File]::ReadAllBytes($legacyPsDataEnv))) {
        throw "업그레이드가 기존 .env 바이트를 변경했습니다."
    }
    if ((Get-Acl -LiteralPath $legacyPsDataEnv).Sddl -ne $legacyPsDataEnvAclBefore) {
        throw "업그레이드가 기존 .env ACL을 변경했습니다."
    }
    if ((Get-FileHash -LiteralPath $legacyPsDataEnv -Algorithm SHA256).Hash -ne $legacyPsDataEnvHashBefore) {
        throw "업그레이드가 기존 .env SHA-256을 변경했습니다."
    }
    $report.checks.existingEnvBytesAndAclPreserved = $true
    Remove-Item -LiteralPath (Join-Path $legacyPsApp "install.json") -Force
    Remove-Item -LiteralPath $legacyPsDataEnv -Force

    $legacyPsPort = Get-FreePort
    $legacyPsOutput = & $installScript -SourceDir $repoRoot -InstallDir $legacyPsApp -Port $legacyPsPort -TaskName $legacyPsTask -DesktopDir $legacyPsDesktop -StartMenuDir $legacyPsStartMenu -ProfileDir $legacyPsProfile -ConfigureOnly -NoStart -NoAutoStart 2>&1 | Tee-Object -Variable legacyPsLines
    $legacyPsLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "PowerShell legacy 업그레이드가 실패했습니다." }
    $legacyPsConfig = Read-JsonFile -Path (Join-Path $legacyPsApp "install.json")
    if (-not (Test-PathEqual -Left ([string]$legacyPsConfig.dataDir) -Right $legacyPsData)) { throw "PowerShell legacy 업그레이드가 .env DATA_DIR를 기본 경로로 대체했습니다." }
    if (-not (Test-PathEqual -Left ([string]$legacyPsConfig.envFile) -Right $legacyPsDataEnv)) { throw "PowerShell legacy .env를 데이터 폴더로 복사하지 않았습니다." }
    if ((Get-EnvValue -EnvFile $legacyPsDataEnv -Name "ADMIN_PASSWORD") -ne "0000" -or
        (Get-EnvValue -EnvFile $legacyPsDataEnv -Name "SESSION_SECRET") -ne "legacy-session-secret-preserve-this-value" -or
        (Get-EnvValue -EnvFile $legacyPsDataEnv -Name "SEED_SAMPLES") -ne "true") {
        throw "PowerShell legacy 업그레이드가 .env 값을 보존하지 않았습니다."
    }
    if (-not [Linq.Enumerable]::SequenceEqual([byte[]]$legacyPsEnvBytesBefore, [byte[]][IO.File]::ReadAllBytes($legacyPsDataEnv))) {
        throw "PowerShell legacy 업그레이드가 복사한 .env 바이트를 변경했습니다."
    }
    $legacyCopiedAclSddl = (Get-Acl -LiteralPath $legacyPsDataEnv).Sddl
    if ((Normalize-AclAutoInheritedFlag $legacyCopiedAclSddl) -ne (Normalize-AclAutoInheritedFlag $legacyPsEnvAclSddl)) {
        throw "PowerShell legacy .env ACL differs. source=$legacyPsEnvAclSddl; destination=$legacyCopiedAclSddl"
    }
    if ((Get-FileHash -LiteralPath $legacyPsEnv -Algorithm SHA256).Hash -ne $legacyPsEnvHashBefore -or
        (Get-FileHash -LiteralPath $legacyPsDb -Algorithm SHA256).Hash -ne $legacyPsDbHashBefore -or
        (Get-FileHash -LiteralPath $legacyPsUpload -Algorithm SHA256).Hash -ne $legacyPsUploadHashBefore) {
        throw "PowerShell legacy 업그레이드가 원본 .env, DB 또는 uploads를 변경했습니다."
    }
    if (-not $legacyPsDefaultExisted -and (Test-Path -LiteralPath $legacyPsDefault)) { throw "PowerShell legacy 업그레이드가 새 기본 데이터 경로를 만들었습니다." }
    $report.checks.powerShellLegacyNoManifestUsesEnvDataDir = $true
    $report.checks.powerShellLegacyPreservesEnvAclAndValues = $true
    $report.checks.powerShellLegacyPreservesEnvBytes = $true
    $report.checks.powerShellLegacyPreservesDbAndUploads = $true

    Write-Host "[install-test] 임시 설치 시작: <test-root>"
    $originalLocalAppData = $env:LOCALAPPDATA
    $isolatedLocalAppData = Join-Path $testRoot "local-appdata"
    New-Item -ItemType Directory -Path $isolatedLocalAppData -Force | Out-Null
    $env:LOCALAPPDATA = $isolatedLocalAppData
    try {
        $installOutput = & $installScript -SourceDir $repoRoot -InstallDir $installDir -DataDir $dataDir -Port $port -DebugPort $debugPort -TaskName $taskName -DesktopDir $desktopDir -StartMenuDir $startMenuDir -ProfileDir $profileDir -HeadlessBrowser 2>&1 | Tee-Object -Variable installLines
    } finally {
        $env:LOCALAPPDATA = $originalLocalAppData
    }
    $installLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "설치 스크립트가 실패했습니다." }

    Wait-Until -TimeoutSeconds 20 -Description "설치 폴더" -Condition { Test-Path -LiteralPath (Join-Path $installDir "install.json") }
    Wait-Until -TimeoutSeconds 30 -Description "서버 상태" -Condition { Test-ServerHealth -PortNumber $port }
    Wait-Until -TimeoutSeconds 60 -Description "watchdog 상태" -Condition { Test-Path -LiteralPath $statePath }
    $report.checks.installed = $true
    $report.checks.serverHealthy = $true
    $report.checks.headlessTestBrowser = $true
    $report.checks.evidenceUrlsSanitized = $true
    $freshInstallPassword = Get-EnvValue -EnvFile (Join-Path $dataDir ".env") -Name "ADMIN_PASSWORD"
    if ($freshInstallPassword -ne "0000") { throw "Fresh integrated test install did not retain its documented local test password." }
    $report.checks.testAdminPassword0000 = $true

    $preflightArgs = @(
        "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $installScript,
        "-SourceDir", $installDir, "-InstallDir", $installDir, "-DataDir", $dataDir,
        "-Role", "player", "-Mode", "lan", "-ManagerUrl", "https://manager.example",
        "-ManagerCaFile", $PSCommandPath, "-TaskName", $taskName, "-DesktopDir", $desktopDir,
        "-StartMenuDir", $startMenuDir, "-ProfileDir", $profileDir
    )
    $preflightArgumentLine = [string]::Join(' ', @($preflightArgs | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }))
    $preflightStdout = Join-Path $testRoot "role-change-preflight.stdout.txt"
    $preflightStderr = Join-Path $testRoot "role-change-preflight.stderr.txt"
    $preflightProcess = Start-Process -FilePath $powershellExe -ArgumentList $preflightArgumentLine -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $preflightStdout -RedirectStandardError $preflightStderr
    $preflightConfig = Read-JsonFile -Path (Join-Path $installDir "install.json")
    $preflightLogDir = [string]$preflightConfig.logDir
    if ([string]::IsNullOrWhiteSpace($preflightLogDir)) { throw "Existing install.json does not record an install log directory." }
    $preflightLog = Get-ChildItem -LiteralPath $preflightLogDir -Filter "install-*.log" -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
    $preflightLogText = if ($preflightLog) { [IO.File]::ReadAllText($preflightLog.FullName) } else { "" }
    if ($preflightProcess.ExitCode -eq 0 -or $preflightLogText -notmatch "원본과 설치 폴더가 같습니다") {
        throw "A role change with identical source and install paths was not rejected by preflight."
    }
    if (-not (Test-ServerHealth -PortNumber $port)) {
        throw "The incumbent service stopped after a role change failed source-path preflight."
    }
    $report.checks.roleChangePathPreflightLeavesIncumbentHealthy = $true

    # Exercise each supported role in ConfigureOnly mode while preserving the fixture database/uploads.
    & (Join-Path $installDir "tools\set-autostart.ps1") -Disable | Out-Host
    $roleDbPath = Join-Path $dataDir "signage.sqlite"
    $roleDbHash = (Get-FileHash -LiteralPath $roleDbPath -Algorithm SHA256).Hash
    $roleUploadMarker = Join-Path $dataDir "uploads\p05-role-preservation.txt"
    New-Item -ItemType Directory -Path (Split-Path -Parent $roleUploadMarker) -Force | Out-Null
    [IO.File]::WriteAllText($roleUploadMarker, "preserve role upgrade data")
    $roleCommon = @{
        SourceDir = $repoRoot
        InstallDir = $installDir
        DataDir = $dataDir
        Port = $port
        TaskName = $taskName
        DesktopDir = $desktopDir
        StartMenuDir = $startMenuDir
        ProfileDir = $profileDir
        NodePath = $nodePath
        BrowserPath = [string](Read-JsonFile -Path (Join-Path $installDir "install.json")).browserPath
        ConfigureOnly = $true
        NoStart = $true
        NoAutoStart = $true
        HeadlessBrowser = $true
    }
    $managerRoleCommon = @{} + $roleCommon
    $managerRoleCommon.HeadlessBrowser = $false
    $managerRoleCommon.OpenAdminOnStartup = $true
    $managerRoleCommon.AdminPassword = 'Fixture-Manager-#"''-Password-31415!'
    $tlsCertDir = Join-Path $testRoot "new-certs"
    New-Item -ItemType Directory -Path $tlsCertDir -Force | Out-Null
    $tlsCertFixture = Join-Path $tlsCertDir "manager-test-cert.pem"
    $tlsKeyFixture = Join-Path $testRoot "manager-test-key.pem"
    $caFixture = Join-Path $testRoot "manager-test-ca.pem"
    foreach ($fixture in @($tlsCertFixture, $tlsKeyFixture)) { [IO.File]::WriteAllText($fixture, "configure-only TLS fixture") }
    $testCaRsa = [Security.Cryptography.RSACryptoServiceProvider]::new(2048)
    $testCaCert = $null
    try {
        $testCaRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
            "CN=manager.example",
            $testCaRsa,
            [Security.Cryptography.HashAlgorithmName]::SHA256,
            [Security.Cryptography.RSASignaturePadding]::Pkcs1
        )
        $testCaRequest.CertificateExtensions.Add(
            [Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $true, 0, $true)
        )
        $testCaCert = $testCaRequest.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddDays(2))
        $testCaBase64 = [Convert]::ToBase64String($testCaCert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert), [Base64FormattingOptions]::InsertLineBreaks)
        $testCaPem = "-----BEGIN CERTIFICATE-----`n$testCaBase64`n-----END CERTIFICATE-----`n"
        [IO.File]::WriteAllText($caFixture, $testCaPem, [Text.UTF8Encoding]::new($false))
    } finally {
        if ($testCaCert) { $testCaCert.Dispose() }
        $testCaRsa.Dispose()
    }
    try {
        & $installScript @roleCommon -Role all -Mode standalone *> $null
        if ($LASTEXITCODE -ne 0) { throw "Integrated role configuration failed." }
        $roleConfig = Read-JsonFile -Path (Join-Path $installDir "install.json")
        if ($roleConfig.role -ne "integrated" -or $roleConfig.setupRole -ne "all" -or $roleConfig.mode -ne "standalone") { throw "Integrated role mapping is incorrect." }
        $report.checks.integratedRoleContract = $true

        & $installScript @managerRoleCommon -Role manager -Mode lan -TlsCertFile $tlsCertFixture -TlsKeyFile $tlsKeyFixture -ManagerBaseUrl "https://gugak.internal:$port" *> $null
        if ($LASTEXITCODE -ne 0) { throw "Manager LAN role configuration failed." }
        $roleConfig = Read-JsonFile -Path (Join-Path $installDir "install.json")
        if ($roleConfig.role -ne "manager" -or $roleConfig.setupRole -ne "manager" -or
            -not (Test-PathEqual -Left ([string]$roleConfig.tlsCertFile) -Right $tlsCertFixture) -or
            -not (Test-PathEqual -Left ([string]$roleConfig.tlsKeyFile) -Right $tlsKeyFixture) -or
            [string]$roleConfig.adminUrl -ne "https://gugak.internal:$port/admin/" -or
            [string]$roleConfig.managerBaseUrl -ne "https://gugak.internal:$port" -or
            $roleConfig.adminAutoOpen.enabled -ne $true) { throw "Manager LAN role mapping/TLS paths/admin URL/autostart are incorrect." }
        $roleRuntimePreferences = Read-JsonFile -Path (Join-Path $dataDir "control\runtime-preferences.json")
        if (-not $roleRuntimePreferences.managerEnabled -or -not $roleRuntimePreferences.lanEnabled) {
            throw "An explicit Manager LAN installer selection was not persisted in runtime preferences."
        }
        if (@($roleConfig.shortcuts).Count -ne 2 -or @($roleConfig.adminShortcuts).Count -ne 2) { throw "Manager role settings/admin shortcuts are incorrect." }
        $report.checks.managerLanRoleContract = $true
        $savedManagerPassword = Get-EnvValue -EnvFile (Join-Path $dataDir ".env") -Name "ADMIN_PASSWORD"
        $managerUpgradeWithoutPassword = @{} + $managerRoleCommon
        $null = $managerUpgradeWithoutPassword.Remove("AdminPassword")
        & $installScript @managerUpgradeWithoutPassword -Role manager -Mode lan -TlsCertFile $tlsCertFixture -TlsKeyFile $tlsKeyFixture -ManagerBaseUrl "https://gugak.internal:$port" *> $null
        if ($LASTEXITCODE -ne 0 -or (Get-EnvValue -EnvFile (Join-Path $dataDir ".env") -Name "ADMIN_PASSWORD") -ne $savedManagerPassword) {
            throw "An unattended Manager LAN reconfiguration without a new password did not preserve the saved credential."
        }
        $report.checks.managerLanUpgradeWithoutPasswordPreservesCredential = $true
        $managerEnvPath = Join-Path $dataDir ".env"
        $parseEnvProbe = Join-Path $testRoot "parse-manager-env.cjs"
        [IO.File]::WriteAllText($parseEnvProbe, @'
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const parsed = parseEnv(fs.readFileSync(process.argv[2], "utf8"));
if (parsed.ADMIN_PASSWORD !== Buffer.from(process.argv[3], "base64").toString("utf8")) throw new Error("ADMIN_PASSWORD did not round-trip through Node 24 parseEnv");
if (parsed.GUGAK_TLS_CERT_FILE !== process.argv[4]) throw new Error("GUGAK_TLS_CERT_FILE did not round-trip through Node 24 parseEnv");
'@, [Text.UTF8Encoding]::new($false))
        $encodedManagerPassword = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($managerRoleCommon.AdminPassword))
        $envRoundTrip = & $nodePath $parseEnvProbe $managerEnvPath $encodedManagerPassword $tlsCertFixture 2>&1
        if ($LASTEXITCODE -ne 0) { throw "Fresh LAN Manager .env failed Node parseEnv round-trip: $($envRoundTrip -join ' ')" }
        $report.checks.managerEnvNodeParseEnvRoundTrip = $true

        $savedPortConfigPath = Join-Path $installDir "install.json"
        $savedPortEnvPath = Join-Path $dataDir ".env"
        $savedPortConfigBytes = [IO.File]::ReadAllBytes($savedPortConfigPath)
        $savedPortEnvBytes = [IO.File]::ReadAllBytes($savedPortEnvPath)
        try {
            $savedPortConfig = Read-JsonFile -Path $savedPortConfigPath
            $savedPortConfig.port = 443
            $savedPortConfig.managerBaseUrl = "https://gugak.internal:443"
            $savedPortConfig.adminUrl = "https://gugak.internal:443/admin/"
            [IO.File]::WriteAllText($savedPortConfigPath, ($savedPortConfig | ConvertTo-Json -Depth 16), [Text.UTF8Encoding]::new($false))
            $savedPortEnvText = [IO.File]::ReadAllText($savedPortEnvPath, [Text.UTF8Encoding]::new($false, $true))
            $savedPortEnvText = [regex]::Replace($savedPortEnvText, '(?m)^PORT=\d+\s*$', 'PORT=443')
            if ($savedPortEnvText -notmatch '(?m)^PORT=443\s*$') { throw "The saved-port fixture did not set PORT=443." }
            [IO.File]::WriteAllText($savedPortEnvPath, $savedPortEnvText, [Text.UTF8Encoding]::new($false))

            & $installScript -SourceDir $repoRoot -InstallDir $installDir -DataDir $dataDir -ConfigureOnly -NoStart -NoAutoStart *> $null
            if ($LASTEXITCODE -ne 0) { throw "Upgrade rejected the saved Manager URL port when -Port was omitted." }
            $savedPortConfigAfterUpgrade = Read-JsonFile -Path $savedPortConfigPath
            $savedPortEnvAfterUpgrade = [IO.File]::ReadAllText($savedPortEnvPath, [Text.UTF8Encoding]::new($false, $true))
            $savedManagerUri = [Uri]$savedPortConfigAfterUpgrade.managerBaseUrl
            $savedAdminUrl = $savedManagerUri.GetLeftPart([UriPartial]::Authority).TrimEnd('/') + "/admin/"
            $savedEnvManagerUri = [Uri](Get-EnvValue -EnvFile $savedPortEnvPath -Name "GUGAK_MANAGER_BASE_URL")
            if ($savedPortConfigAfterUpgrade.port -ne 443 -or
                $savedManagerUri.Port -ne 443 -or
                [string]$savedPortConfigAfterUpgrade.adminUrl -ne $savedAdminUrl -or
                $savedEnvManagerUri.Port -ne 443 -or
                $savedPortEnvAfterUpgrade -notmatch '(?m)^PORT=443\s*$') {
                throw "Upgrade did not preserve the saved Manager listener port and HTTPS URL."
            }
            $report.checks.savedNondefaultManagerPortUpgrade = $true

            $validSavedPortConfigBytes = [IO.File]::ReadAllBytes($savedPortConfigPath)
            $validSavedPortEnvBytes = [IO.File]::ReadAllBytes($savedPortEnvPath)
            try {
                $mismatchedPortConfig = Read-JsonFile -Path $savedPortConfigPath
                $mismatchedPortConfig.managerBaseUrl = "https://gugak.internal:444"
                $mismatchedPortConfig.adminUrl = "https://gugak.internal:444/admin/"
                [IO.File]::WriteAllText($savedPortConfigPath, ($mismatchedPortConfig | ConvertTo-Json -Depth 16), [Text.UTF8Encoding]::new($false))
                $mismatchArgs = @(
                    "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $installScript,
                    "-SourceDir", $repoRoot, "-InstallDir", $installDir, "-DataDir", $dataDir,
                    "-ConfigureOnly", "-NoStart", "-NoAutoStart"
                )
                $mismatchArgumentLine = [string]::Join(' ', @($mismatchArgs | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }))
                $mismatchStdout = Join-Path $testRoot "saved-port-mismatch.stdout.txt"
                $mismatchStderr = Join-Path $testRoot "saved-port-mismatch.stderr.txt"
                $mismatchProcess = Start-Process -FilePath $powershellExe -ArgumentList $mismatchArgumentLine -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $mismatchStdout -RedirectStandardError $mismatchStderr
                $mismatchOutput = [IO.File]::ReadAllText($mismatchStdout) + [IO.File]::ReadAllText($mismatchStderr)
                if ($mismatchProcess.ExitCode -eq 0 -or $mismatchOutput -notmatch "effective listener port") {
                    throw "A Manager URL using the wrong port was not rejected against the preserved .env port."
                }
                $report.checks.managerPortMismatchRejectedAfterEnvRestore = $true
            } finally {
                [IO.File]::WriteAllBytes($savedPortConfigPath, $validSavedPortConfigBytes)
                [IO.File]::WriteAllBytes($savedPortEnvPath, $validSavedPortEnvBytes)
            }
        } finally {
            [IO.File]::WriteAllBytes($savedPortConfigPath, $savedPortConfigBytes)
            [IO.File]::WriteAllBytes($savedPortEnvPath, $savedPortEnvBytes)
        }

        $adminUrlOutput = @(& (Get-Command powershell.exe).Source -NoProfile -ExecutionPolicy Bypass -File (Join-Path $installDir "ops\open-admin.ps1") -InstallDir $installDir -PrintOnly)
        if ([string]$adminUrlOutput[-1] -ne "https://gugak.internal:$port/admin/") { throw "Manager LAN startup opener did not use the configured DNS URL." }
        $report.checks.managerLanAdminOpenerUsesConfiguredDns = $true

        & $installScript @roleCommon -Role player -Mode lan -ManagerUrl "https://manager.example" -ManagerCaFile $caFixture *> $null
        if ($LASTEXITCODE -ne 0) { throw "Player LAN role configuration failed." }
        $roleConfig = Read-JsonFile -Path (Join-Path $installDir "install.json")
        if ($roleConfig.role -ne "player-host" -or $roleConfig.setupRole -ne "player" -or
            -not (Test-PathEqual -Left ([string]$roleConfig.managerCaFile) -Right $caFixture) -or $roleConfig.playerAutoStart -ne $true -or
            $roleConfig.adminAutoOpen.enabled -ne $false -or
            [string]$roleConfig.playerUrl -ne "http://127.0.0.1:43127/player/") { throw "Player Host role/CA/URL/auto-start configuration is incorrect." }
        if (@($roleConfig.adminShortcuts).Count -ne 0 -or @($roleConfig.shortcuts).Count -ne 4) { throw "Player Host and settings shortcuts are incorrect." }
        $modeEnvFile = Join-Path $dataDir ".env"
        $modeHost = Get-EnvValue -EnvFile $modeEnvFile -Name "HOST"
        $modePlayerPort = Get-EnvValue -EnvFile $modeEnvFile -Name "GUGAK_PLAYER_HOST_PORT"
        $modeCaFile = Get-EnvValue -EnvFile $modeEnvFile -Name "GUGAK_TLS_CA_FILE"
        $modeManagerUrl = Get-EnvValue -EnvFile $modeEnvFile -Name "GUGAK_MANAGER_URL"
        if ($modeHost -ne "127.0.0.1" -or $modePlayerPort -ne "43127" -or
            -not (Test-PathEqual -Left $modeCaFile -Right $caFixture) -or
            $modeManagerUrl -ne "https://manager.example") { throw "Player Host did not keep loopback binding/port or HTTPS Manager CA configuration." }
        $report.checks.playerHostRoleContractAndLoopback = $true
    } finally {
        & $installScript @roleCommon -Role all -Mode standalone *> $null
        if ($LASTEXITCODE -ne 0) { throw "Could not restore the legacy integrated test configuration." }
        if ((Get-FileHash -LiteralPath $roleDbPath -Algorithm SHA256).Hash -ne $roleDbHash -or
            -not (Test-Path -LiteralPath $roleUploadMarker -PathType Leaf)) { throw "Role changes failed to preserve the test database or uploads." }
        & (Join-Path $installDir "tools\set-autostart.ps1") -Enable | Out-Host
    }
    $report.checks.roleChangesPreserveData = $true
    Wait-Until -TimeoutSeconds 60 -Description "role fixture restored watchdog" -Condition { Test-ServerHealth -PortNumber $port }

    $liveRoleDbCounts = Get-DatabaseRowCounts -Path $roleDbPath
    $livePlayerRoleArgs = @{} + $roleCommon
    $null = $livePlayerRoleArgs.Remove("ConfigureOnly")
    $null = $livePlayerRoleArgs.Remove("NoStart")
    $livePlayerRoleArgs.Role = "player"
    $livePlayerRoleArgs.Mode = "lan"
    $livePlayerRoleArgs.ManagerUrl = "https://manager.example"
    $livePlayerRoleArgs.ManagerCaFile = $caFixture
    & $installScript @livePlayerRoleArgs 2>&1 | Tee-Object -Variable livePlayerRoleLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "실행 중인 통합 설치를 Player Host 역할로 전환하지 못했습니다." }
    Wait-Until -TimeoutSeconds 20 -Description "role-change Manager shutdown" -Condition { -not (Test-ServerHealth -PortNumber $port) }
    Wait-Until -TimeoutSeconds 60 -Description "role-change Player Host health" -Condition { Test-PlayerHostHealth }
    $livePlayerConfig = Read-JsonFile -Path (Join-Path $installDir "install.json")
    if ($livePlayerConfig.role -ne "player-host" -or $livePlayerConfig.setupRole -ne "player" -or
        (Get-DatabaseRowCounts -Path $roleDbPath) -ne $liveRoleDbCounts -or
        -not (Test-Path -LiteralPath $roleUploadMarker -PathType Leaf)) {
        throw "실행 중 역할 전환이 Player Host를 시작하지 못했거나 사용자 데이터를 바꿨습니다."
    }

    $liveIntegratedRoleArgs = @{} + $roleCommon
    $null = $liveIntegratedRoleArgs.Remove("ConfigureOnly")
    $null = $liveIntegratedRoleArgs.Remove("NoStart")
    $liveIntegratedRoleArgs.Role = "all"
    $liveIntegratedRoleArgs.Mode = "standalone"
    & $installScript @liveIntegratedRoleArgs 2>&1 | Tee-Object -Variable liveIntegratedRoleLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Player Host 역할에서 통합 역할로 되돌리지 못했습니다." }
    Wait-Until -TimeoutSeconds 60 -Description "role-change integrated Manager health" -Condition { Test-ServerHealth -PortNumber $port }
    Wait-Until -TimeoutSeconds 60 -Description "role-change integrated Player Host health" -Condition { Test-PlayerHostHealth }
    $restoredRuntimePreferences = Read-JsonFile -Path (Join-Path $dataDir "control\runtime-preferences.json")
    if (-not $restoredRuntimePreferences.managerEnabled -or -not $restoredRuntimePreferences.playerEnabled -or
        $restoredRuntimePreferences.lanEnabled) {
        throw "Integrated standalone role must keep Manager and Player enabled with LAN disabled."
    }
    $report.checks.integratedManagerAndPlayerRemainEnabledAfterRoleRestore = $true
    if ((Get-DatabaseRowCounts -Path $roleDbPath) -ne $liveRoleDbCounts -or
        -not (Test-Path -LiteralPath $roleUploadMarker -PathType Leaf)) {
        throw "실행 중 역할 복원이 데이터베이스나 업로드를 변경했습니다."
    }
    $report.checks.liveRoleChangeRestartsServicesAndPreservesData = $true

    $envFile = Join-Path $dataDir ".env"
    $envText = [IO.File]::ReadAllText($envFile, [Text.UTF8Encoding]::new($false, $true))
    $adminPasswordValue = Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
    $sessionSecretValue = Get-EnvValue -EnvFile $envFile -Name "SESSION_SECRET"
    if ([string]::IsNullOrWhiteSpace($adminPasswordValue) -or [string]::IsNullOrWhiteSpace($sessionSecretValue)) { throw "환경 비밀값이 없습니다." }
    if ($adminPasswordValue -eq "gugak1234" -or $sessionSecretValue -eq "change-this-to-a-long-random-string") {
        throw "개발용 기본 비밀값이 설치되었습니다."
    }
    if ($adminPasswordValue -ne [string]$managerRoleCommon.AdminPassword) {
        throw "Manager LAN role setup did not replace the test default with its configured administrator password."
    }
    if ($sessionSecretValue.Length -lt 48) {
        throw "생성된 세션 시크릿 길이가 충분하지 않습니다."
    }
    if ($envText -notmatch "(?m)^SEED_SAMPLES=true\s*$") {
        throw "신규 설치가 샘플 시드를 활성화하지 않았습니다."
    }
    $acl = Get-Acl -LiteralPath $envFile
    if (-not $acl.AreAccessRulesProtected) { throw "환경 파일 ACL 상속이 차단되지 않았습니다." }
    $report.checks.sessionSecretRandom = $true
    $report.checks.managerLanPasswordConfigured = $true
    $report.checks.environmentAclProtected = $true
    $report.checks.newInstallSeedSamples = $true

    $cookieContainer = [System.Net.CookieContainer]::new()
    $httpHandler = [System.Net.Http.HttpClientHandler]::new()
    $httpHandler.CookieContainer = $cookieContainer
    $adminApiClient = [System.Net.Http.HttpClient]::new($httpHandler)
    $adminApiClient.DefaultRequestHeaders.Add("X-Gugak-Request", "1")
    $loginContent = [System.Net.Http.StringContent]::new((@{ password = $freshInstallPassword } | ConvertTo-Json -Compress), [Text.Encoding]::UTF8, "application/json")
    $loginResponse = $adminApiClient.PostAsync("http://127.0.0.1:$port/api/auth/login", $loginContent).GetAwaiter().GetResult()
    if (-not $loginResponse.IsSuccessStatusCode) { throw "Manager login with the existing database password failed after role changes: HTTP $([int]$loginResponse.StatusCode)" }
    $baseUri = [Uri]::new("http://127.0.0.1:$port/")
    if ($cookieContainer.GetCookies($baseUri).Count -lt 1) {
        throw "관리자 로그인 세션 쿠키를 받지 못했습니다."
    }
    $report.checks.testAdminPasswordLogin = $true
    $report.checks.managerLoginAfterRoleChanges = $true

    $installedConfig = Read-JsonFile -Path (Join-Path $installDir "install.json")
    if (@($installedConfig.adminShortcuts).Count -ne 2) { throw "install.json에 관리자 바로가기 두 개가 기록되지 않았습니다." }
    if ($installedConfig.browserHeadless -ne $true -or $installedConfig.adminAutoOpen.enabled -ne $false) {
        throw "headless 설치의 관리자 페이지 자동 열기 설정이 꺼지지 않았습니다."
    }
    $report.checks.adminShortcutsRecorded = $true
    $report.checks.headlessDisablesAdminAutoOpen = $true

    $shell = New-Object -ComObject WScript.Shell
    $shortcuts = @(
        (Join-Path $desktopDir "열린안내판.lnk"),
        (Join-Path $startMenuDir "열린안내판.lnk")
    )
    foreach ($shortcutPath in $shortcuts) {
        if (-not (Test-Path -LiteralPath $shortcutPath)) { throw "바로가기가 없습니다: $shortcutPath" }
        $shortcut = [pscustomobject]@{
            TargetPath = [GugakShortcutNative]::GetTargetPath($shortcutPath)
            Arguments = [GugakShortcutNative]::GetArguments($shortcutPath)
            IconLocation = [GugakShortcutNative]::GetIconLocation($shortcutPath)
        }
        if ($shortcut.TargetPath -notlike "*wscript.exe") { throw "바로가기 대상이 wscript.exe가 아닙니다." }
        if ($shortcut.Arguments -notlike "*watchdog-launch.vbs*") { throw "바로가기 인자가 watchdog 실행 파일을 가리키지 않습니다." }
    }
    $report.checks.desktopShortcut = $true
    $report.checks.startMenuShortcut = $true
    $adminShortcuts = @(
        (Join-Path $desktopDir "열린안내판 관리자.lnk"),
        (Join-Path $startMenuDir "열린안내판 관리자.lnk")
    )
    foreach ($shortcutPath in $adminShortcuts) {
        if (-not (Test-Path -LiteralPath $shortcutPath)) { throw "관리자 바로가기가 없습니다: $shortcutPath" }
        $shortcut = [pscustomobject]@{
            TargetPath = [GugakShortcutNative]::GetTargetPath($shortcutPath)
            Arguments = [GugakShortcutNative]::GetArguments($shortcutPath)
            IconLocation = [GugakShortcutNative]::GetIconLocation($shortcutPath)
        }
        if ($shortcut.TargetPath -notlike "*wscript.exe") { throw "관리자 바로가기 대상이 wscript.exe가 아닙니다: $shortcutPath" }
        if ($shortcut.Arguments -notlike "*admin-launch.vbs*") { throw "관리자 바로가기 인자가 admin-launch.vbs를 가리키지 않습니다: $($shortcut.Arguments)" }
        if ($shortcut.IconLocation -notlike "*msedge.exe*" -and $shortcut.IconLocation -notlike "*chrome.exe*") {
            throw "관리자 바로가기 아이콘이 설치된 브라우저를 가리키지 않습니다: $($shortcut.IconLocation)"
        }
        if (-not (Test-AdminShortcutOwnedByInstall -ShortcutPath $shortcutPath -InstallDir $installDir)) {
            throw "관리자 바로가기 소유권 확인 실패: $shortcutPath"
        }
    }
    $report.checks.adminDesktopShortcut = $true
    $report.checks.adminStartMenuShortcut = $true
    $report.checks.adminShortcutIcon = $true

    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    if (@($task.Triggers).Count -ne 1) { throw "자동 실행 트리거 수가 예상과 다릅니다." }
    if (-not ([string]$task.Triggers[0].CimClass.CimClassName).Contains("LogonTrigger")) { throw "At log on 트리거가 아닙니다." }
    $taskLogonType = [string]$task.Principal.LogonType
    $currentIdentityToken = [Security.Principal.WindowsIdentity]::GetCurrent()
    $currentIdentity = [string]$currentIdentityToken.Name
    $currentIdentitySid = if ($currentIdentityToken.User) { [string]$currentIdentityToken.User.Value } else { "" }
    if ($currentIdentity -eq "NT AUTHORITY\LOCAL SERVICE" -or $currentIdentitySid -eq "S-1-5-19") {
        if ($taskLogonType -ne "ServiceAccount") { throw "격리 Runner 작업이 service-account 모드가 아닙니다: $taskLogonType" }
        $report.notRun += "실제 대화형 사용자 세션에서 로그온 자동 실행 작업 시작 검증 (Runner가 LOCAL SERVICE로 실행됨)"
    } elseif ($taskLogonType -notin @("Interactive", "InteractiveToken")) {
        throw "Interactive 사용자 작업이 아닙니다: logonType=$taskLogonType, identity=$currentIdentity, sid=$currentIdentitySid"
    }
    $report.checks.scheduledTaskLogonType = $taskLogonType
    $report.checks.scheduledTask = $true

    $initialState = Read-WatchdogState -StatePath $statePath
    if (-not (Test-OwnedProcess -ProcessId ([int]$initialState.serverPid))) { throw "초기 서버 프로세스가 없습니다." }
    if ($initialState.browserPid) { throw "자동 실행이 사용자 동작 없이 재생기를 시작했습니다." }
    $initialPlayerState = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
    if ($initialPlayerState.desired -ne "stopped" -or $initialPlayerState.running) {
        throw "새 설치의 재생기 의도 상태가 stopped가 아닙니다."
    }
    $report.checks.playerOffUntilRequested = $true

    $deviceList = ConvertFrom-Json ($adminApiClient.GetStringAsync("http://127.0.0.1:$port/api/devices").GetAwaiter().GetResult())
    $deviceBeforeLaunch = @($deviceList.devices)[0]
    $deviceId = [string]$deviceBeforeLaunch.id
    if (-not $deviceId) { throw "관리자 API에서 기기 ID를 얻지 못했습니다." }
    Invoke-AdminPlayerControl -Client $adminApiClient -PortNumber $port -Action launch -DeviceId $deviceId
    Wait-Until -TimeoutSeconds 25 -Description "관리자 요청에 따른 재생기 프로세스" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return [bool]($current.browserPid -and (Test-OwnedProcess -ProcessId ([int]$current.browserPid)))
    }
    $initialState = Read-WatchdogState -StatePath $statePath
    $startedPlayerState = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
    if ($startedPlayerState.desired -ne "running" -or -not $startedPlayerState.running -or -not $startedPlayerState.pid) {
        throw "관리자 실행 요청의 재생기 상태가 기록되지 않았습니다."
    }
    $report.checks.playerLaunchedFromAdminApi = $true
    $playerOnlinePath = Join-Path $evidenceDir "player-installed.json"
    $playerScreenshot = Join-Path $evidenceDir "player-installed.png"
    try {
        $playerInitial = Invoke-PlayerCheck -Expect "online" -Screenshot $playerScreenshot -Output $playerOnlinePath
    } catch {
        $playerCheckFailure = $_
        try {
            $after = $null
            $cancellation = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(5))
            try {
                $response = $adminApiClient.GetAsync("http://127.0.0.1:$port/api/devices", $cancellation.Token).GetAwaiter().GetResult()
                if ($response.IsSuccessStatusCode) {
                    $afterList = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
                    $after = @($afterList.devices | Where-Object { $_.id -eq $deviceId } | Select-Object -First 1)[0]
                }
            } catch { $after = $null } finally { $cancellation.Dispose() }
            $prefs = $null
            $watchdog = $null
            try { $prefs = Read-JsonFile -Path (Join-Path $dataDir 'control\runtime-preferences.json') } catch {}
            try { $watchdog = Read-WatchdogState -StatePath $statePath } catch {}
            $diagnostic = Get-SafePairingDiagnostic -Before $deviceBeforeLaunch -After $after -Preferences $prefs -Watchdog $watchdog `
                -TokenFilePresent (Test-Path -LiteralPath (Join-Path $dataDir 'control\player-token.dpapi') -PathType Leaf) `
                -IdentityFilePresent (Test-Path -LiteralPath (Join-Path $dataDir 'control\player-identity.dpapi') -PathType Leaf)
            Write-Host ('[pairing-diagnostic] ' + ($diagnostic | ConvertTo-Json -Compress -Depth 4))
        } catch { Write-Warning 'Pairing diagnostic unavailable.' }
        throw $playerCheckFailure
    }
    $report.checks.browserProcess = $true
    $report.checks.playerRendering = $true
    $report.checks.playerInitialState = $playerInitial.state
    $report.screenshots += "docs/install/evidence/player-installed.png"

    Wait-Until -TimeoutSeconds 30 -Description "브라우저 실제 재생 상태" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.lastBrowserStateKind -in @("playing", "cached"))
    }

    Invoke-AdminPlayerControl -Client $adminApiClient -PortNumber $port -Action stop
    Wait-Until -TimeoutSeconds 15 -Description "재생기 중지" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return (-not $current.browserPid)
    }
    Start-Sleep -Seconds 2
    $stoppedPlayerState = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
    $stoppedWatchdogState = Read-WatchdogState -StatePath $statePath
    if ($stoppedPlayerState.desired -ne "stopped" -or $stoppedPlayerState.running -or $stoppedWatchdogState.browserPid) {
        throw "명시적 중지 뒤 재생기가 자동 재실행되었습니다."
    }
    $report.checks.playerStopsOnRequest = $true

    Invoke-AdminPlayerControl -Client $adminApiClient -PortNumber $port -Action launch -DeviceId $deviceId
    Wait-Until -TimeoutSeconds 25 -Description "재생기 재실행" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return [bool]($current.browserPid -and (Test-OwnedProcess -ProcessId ([int]$current.browserPid)))
    }
    $playerReopened = Invoke-PlayerCheck -Expect "online" -Output (Join-Path $evidenceDir "player-relaunch-installed.json")
    $report.checks.playerRelaunchesOnRequest = $true
    $report.checks.playerRelaunchState = $playerReopened.state

    & $nodePath (Join-Path $PSScriptRoot "close-player-window.mjs") ([string]$debugPort) | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "재생기 창 닫기 검증 스크립트가 실패했습니다." }
    Wait-Until -TimeoutSeconds 35 -Description "사용자 재생기 창 닫기" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        $player = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
        return (-not $current.browserPid -and $player.desired -eq "stopped" -and -not $player.running)
    }
    Start-Sleep -Seconds 3
    $closedWatchdogState = Read-WatchdogState -StatePath $statePath
    $closedPlayerState = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
    if ($closedWatchdogState.browserPid -or $closedPlayerState.running) {
        throw "사용자가 재생기 창을 닫은 뒤 watchdog이 재생기를 다시 실행했습니다."
    }
    $report.checks.userClosedPlayerStaysStopped = $true

    $configBeforeUpgrade = Read-JsonFile -Path (Join-Path $installDir "install.json")
    $databasePath = Join-Path $dataDir "signage.sqlite"
    $shortcutPathsBefore = @($configBeforeUpgrade.shortcuts)
    $adminShortcutPathsBefore = @($configBeforeUpgrade.adminShortcuts)
    $taskNameBefore = [string]$configBeforeUpgrade.taskName
    $watchdogPidBeforeUpgrade = [int](Read-WatchdogState -StatePath $statePath).watchdogPid

    & (Join-Path $installDir "ops\stop.ps1") -Quiet
    Wait-Until -TimeoutSeconds 20 -Description "업그레이드 전 서비스 중지" -Condition { -not (Test-ServerHealth -PortNumber $port) }
    $databaseHashBefore = (Get-FileHash -LiteralPath $databasePath -Algorithm SHA256).Hash
    $envBytesBeforeUpgrade = [IO.File]::ReadAllBytes($envFile)
    $adminPasswordBeforeUpgrade = Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
    $envAclBeforeUpgrade = (Get-Acl -LiteralPath $envFile).Sddl
    & $installScript -SourceDir $repoRoot -InstallDir $installDir -NoStart 2>&1 | Tee-Object -Variable upgradeLines | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "기존 설치 업그레이드가 실패했습니다." }
    $configAfterUpgrade = Read-JsonFile -Path (Join-Path $installDir "install.json")
    $envAfterUpgrade = [IO.File]::ReadAllText($envFile, [Text.UTF8Encoding]::new($false, $true))
    if (-not (Test-PathEqual -Left ([string]$configAfterUpgrade.dataDir) -Right $dataDir)) {
        throw "업그레이드가 기존 데이터 경로를 보존하지 않았습니다."
    }
    if (-not (Test-PathEqual -Left ([string]$configAfterUpgrade.installDir) -Right $installDir)) {
        throw "업그레이드가 설치 경로를 변경했습니다."
    }
    if ([string]$configAfterUpgrade.taskName -ne $taskNameBefore) {
        throw "업그레이드가 작업 이름을 기본값으로 덮어썼습니다."
    }
    $shortcutPathsAfter = @($configAfterUpgrade.shortcuts)
    if ($shortcutPathsAfter.Count -ne $shortcutPathsBefore.Count) { throw "업그레이드가 바로가기 구성 수를 변경했습니다." }
    for ($index = 0; $index -lt $shortcutPathsBefore.Count; $index++) {
        if (-not (Test-PathEqual -Left ([string]$shortcutPathsBefore[$index]) -Right ([string]$shortcutPathsAfter[$index]))) {
            throw "업그레이드가 바로가기 경로를 기본값으로 덮어썼습니다."
        }
    }
    $adminShortcutPathsAfter = @($configAfterUpgrade.adminShortcuts)
    if ($adminShortcutPathsAfter.Count -ne $adminShortcutPathsBefore.Count) { throw "업그레이드가 관리자 바로가기 구성 수를 변경했습니다." }
    for ($index = 0; $index -lt $adminShortcutPathsBefore.Count; $index++) {
        if (-not (Test-PathEqual -Left ([string]$adminShortcutPathsBefore[$index]) -Right ([string]$adminShortcutPathsAfter[$index]))) {
            throw "업그레이드가 관리자 바로가기 경로를 기본값으로 덮어썼습니다."
        }
    }
    if (-not [Linq.Enumerable]::SequenceEqual([byte[]]$envBytesBeforeUpgrade, [byte[]][IO.File]::ReadAllBytes($envFile))) {
        throw "업그레이드가 기존 .env의 바이트를 변경했습니다."
    }
    if ((Get-Acl -LiteralPath $envFile).Sddl -ne $envAclBeforeUpgrade) {
        throw "업그레이드가 기존 .env의 ACL을 변경했습니다."
    }
    $adminPasswordAfterUpgrade = Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
    if ($adminPasswordAfterUpgrade -ne [string]$adminPasswordBeforeUpgrade) {
        throw "업그레이드가 기존 .env의 관리자 비밀번호를 변경했습니다."
    }
    if ($configAfterUpgrade.browserHeadless -ne $true) {
        throw "업그레이드가 테스트 headless 브라우저 설정을 보존하지 않았습니다."
    }
    $databaseHashAfter = (Get-FileHash -LiteralPath $databasePath -Algorithm SHA256).Hash
    if ($databaseHashAfter -ne $databaseHashBefore) {
        throw "업그레이드가 기존 데이터베이스를 변경했습니다."
    }
    $report.checks.upgradePreservesDataDir = $true
    $report.checks.upgradePreservesDatabase = $true
    $report.checks.upgradePreservesShortcutsAndTask = $true
    $report.checks.upgradePreservesEnvBytesAndAcl = $true
    $report.checks.existingEnvPreserved = $true
    $report.checks.headlessSettingPreservedOnUpgrade = $true

    $changedDataDir = Join-Path $testRoot "changed-data"
    $changeError = $null
    try {
        & $installScript -SourceDir $repoRoot -InstallDir $installDir -DataDir $changedDataDir -NoStart -NoAutoStart 2>&1 | Out-Null
    } catch {
        $changeError = $_.Exception.Message
    }
    if (-not $changeError -or $changeError -notmatch "AllowDataDirChange") {
        throw "기존 데이터 경로 변경이 명시 확인 없이 허용되었습니다."
    }
    if (Test-Path -LiteralPath $changedDataDir) { throw "거부된 데이터 경로 변경에서 새 폴더가 생성되었습니다." }
    $report.checks.dataDirChangeRequiresExplicitConfirmation = $true

    Start-ScheduledTask -TaskName $taskName
    Wait-Until -TimeoutSeconds 90 -Description "업그레이드 후 서버 시작" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.watchdogPid -and [int]$current.watchdogPid -ne $watchdogPidBeforeUpgrade -and
            (Test-OwnedProcess -ProcessId ([int]$current.watchdogPid)) -and
            (Test-ServerHealth -PortNumber $port))
    }
    $afterUpgradeState = Read-WatchdogState -StatePath $statePath
    if ($afterUpgradeState.browserPid) { throw "업그레이드 후 watchdog 재시작이 재생기를 자동 실행했습니다." }
    Invoke-AdminPlayerControl -Client $adminApiClient -PortNumber $port -Action launch -DeviceId $deviceId
    Wait-Until -TimeoutSeconds 25 -Description "업그레이드 후 관리자 재생기 실행" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return [bool]($current.browserPid -and (Test-OwnedProcess -ProcessId ([int]$current.browserPid)))
    }
    $initialState = Read-WatchdogState -StatePath $statePath
    Wait-Until -TimeoutSeconds 30 -Description "업그레이드 후 브라우저 재생 상태" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.lastBrowserStateKind -in @("playing", "cached"))
    }
    $initialState = Read-WatchdogState -StatePath $statePath
    if (-not $initialState.watchdogStartedAt -or -not $initialState.serverStartedAt -or -not $initialState.browserStartedAt) {
        throw "PID 소유권 검증에 필요한 프로세스 시작 시각이 상태 파일에 없습니다."
    }
    $report.checks.pidIdentityMetadataRecorded = $true

    $serverPidBefore = [int]$initialState.serverPid
    $serverKillAt = [DateTime]::UtcNow
    Stop-VerifiedOwnedProcess -ProcessId $serverPidBefore -ExpectedExecutable ([string]$configAfterUpgrade.nodePath) -ExpectedStartTime ([string]$initialState.serverStartedAt) -CommandLineContains @($installDir, "dist\server.js") -InstallDir $installDir | Out-Null
    Wait-Until -TimeoutSeconds 40 -Description "서버 자동 재시작" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.serverPid -and [int]$current.serverPid -ne $serverPidBefore -and (Test-OwnedProcess -ProcessId ([int]$current.serverPid)) -and (Test-ServerHealth -PortNumber $port))
    }
    $serverRestartState = Read-WatchdogState -StatePath $statePath
    $report.checks.serverRestartedAfterKill = $true
    $report.checks.serverRestartSeconds = [Math]::Round(([DateTime]::UtcNow - $serverKillAt).TotalSeconds, 1)
    $report.checks.serverPidBefore = $serverPidBefore
    $report.checks.serverPidAfter = [int]$serverRestartState.serverPid

    $browserPidBefore = [int]$serverRestartState.browserPid
    $browserKillAt = [DateTime]::UtcNow
    Stop-VerifiedOwnedProcess -ProcessId $browserPidBefore -ExpectedExecutable ([string]$configAfterUpgrade.browserPath) -ExpectedStartTime ([string]$serverRestartState.browserStartedAt) -CommandLineContains @([string]$configAfterUpgrade.profileDir) -InstallDir $installDir | Out-Null
    Wait-Until -TimeoutSeconds 45 -Description "브라우저 자동 재시작" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.browserPid -and [int]$current.browserPid -ne $browserPidBefore -and (Test-OwnedProcess -ProcessId ([int]$current.browserPid)))
    }
    $browserAfterPath = Join-Path $evidenceDir "player-after-browser-restart.json"
    $playerAfterBrowser = Invoke-PlayerCheck -Expect "online" -Screenshot "" -Output $browserAfterPath
    $browserRestartState = Read-WatchdogState -StatePath $statePath
    $report.checks.browserRestartedAfterKill = $true
    $report.checks.browserRestartSeconds = [Math]::Round(([DateTime]::UtcNow - $browserKillAt).TotalSeconds, 1)
    $report.checks.browserPidBefore = $browserPidBefore
    $report.checks.browserPidAfter = [int]$browserRestartState.browserPid

    $watchdogPidBeforeDisable = [int](Read-WatchdogState -StatePath $statePath).watchdogPid
    & (Join-Path $installDir "tools\set-autostart.ps1") -Disable | Out-Host
    Wait-Until -TimeoutSeconds 25 -Description "자동 실행 비활성화" -Condition {
        $taskNow = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        return ($taskNow.State -eq "Disabled" -and -not (Test-ServerHealth -PortNumber $port))
    }
    $report.checks.autostartCanBeDisabled = $true

    $stoppedServerInstance = Read-JsonFile -Path (Join-Path $dataDir "control\server-instance.json")
    $commandPath = Join-Path $dataDir "control\player-command.json"
    $staleCommand = [ordered]@{
        schemaVersion = 1
        id = [guid]::NewGuid().ToString()
        serverInstanceId = [string]$stoppedServerInstance.id
        action = "launch"
        deviceId = $deviceId
        deviceName = "stale"
        playerUrl = "http://127.0.0.1:$port/player/?code=GUGAK1&reconnect=1"
        requestedAt = [DateTime]::UtcNow.ToString("o")
    }
    [IO.File]::WriteAllText($commandPath, ($staleCommand | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))

    & (Join-Path $installDir "tools\set-autostart.ps1") -Enable | Out-Host
    Wait-Until -TimeoutSeconds 60 -Description "자동 실행 재활성화 서버" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.watchdogPid -and [int]$current.watchdogPid -ne $watchdogPidBeforeDisable -and
            (Test-OwnedProcess -ProcessId ([int]$current.watchdogPid)) -and
            (Test-ServerHealth -PortNumber $port))
    }
    $reenabledState = Read-WatchdogState -StatePath $statePath
    if ($reenabledState.browserPid) { throw "자동 실행 재활성화가 재생기를 자동 실행했습니다." }
    Wait-Until -TimeoutSeconds 15 -Description "이전 서버 인스턴스 명령 제거" -Condition {
        return -not (Test-Path -LiteralPath $commandPath)
    }
    $staleCommandState = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
    if ($staleCommandState.running -or $staleCommandState.desired -ne "stopped") {
        throw "이전 서버 인스턴스의 launch 명령이 재생기를 시작했습니다."
    }
    $report.checks.staleServerCommandIgnored = $true

    $currentServerInstance = Read-JsonFile -Path (Join-Path $dataDir "control\server-instance.json")
    $expiredCommand = [ordered]@{
        schemaVersion = 1
        id = [guid]::NewGuid().ToString()
        serverInstanceId = [string]$currentServerInstance.id
        action = "launch"
        deviceId = $deviceId
        deviceName = "expired"
        playerUrl = "http://127.0.0.1:$port/player/?code=GUGAK1&reconnect=1"
        requestedAt = [DateTime]::UtcNow.AddSeconds(-31).ToString("o")
    }
    [IO.File]::WriteAllText($commandPath, ($expiredCommand | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
    Wait-Until -TimeoutSeconds 15 -Description "TTL 만료 명령 제거" -Condition {
        return -not (Test-Path -LiteralPath $commandPath)
    }
    if ((Read-WatchdogState -StatePath $statePath).browserPid) { throw "TTL 만료 launch 명령이 재생기를 시작했습니다." }
    $report.checks.expiredServerCommandIgnored = $true

    Invoke-AdminPlayerControl -Client $adminApiClient -PortNumber $port -Action launch -DeviceId $deviceId
    Wait-Until -TimeoutSeconds 60 -Description "자동 실행 재활성화" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.watchdogPid -and [int]$current.watchdogPid -ne $watchdogPidBeforeDisable -and
            (Test-OwnedProcess -ProcessId ([int]$current.watchdogPid)) -and
            (Test-OwnedProcess -ProcessId ([int]$current.browserPid)) -and
            (Test-ServerHealth -PortNumber $port))
    }
    $report.checks.autostartCanBeReenabled = $true

    & (Join-Path $installDir "tools\set-autostart.ps1") -Disable -KeepRunning | Out-Host
    if ((Get-ScheduledTask -TaskName $taskName -ErrorAction Stop).State -ne "Disabled") {
        throw "서버 단절 시험 전에 자동 재시작 작업을 비활성화하지 못했습니다."
    }
    $enabledState = Read-WatchdogState -StatePath $statePath
    $watchdogProcess = Get-VerifiedOwnedProcess -ProcessId ([int]$enabledState.watchdogPid) -ExpectedExecutable ([string]$configAfterUpgrade.nodePath) -ExpectedStartTime ([string]$enabledState.watchdogStartedAt) -CommandLineContains @($installDir, "watchdog.mjs") -InstallDir $installDir
    if (-not $watchdogProcess) { throw "강제 종료 대상 watchdog의 소유권을 확인하지 못했습니다." }
    $watchdogKill = Invoke-TaskkillProcessTree -ProcessId ([int]$enabledState.watchdogPid) -RootOnly
    if ($watchdogKill.ExitCode -ne 0 -and (Test-OwnedProcess -ProcessId ([int]$enabledState.watchdogPid))) {
        throw "watchdog 강제 종료에 실패했습니다: $($watchdogKill.Output)"
    }
    Wait-Until -TimeoutSeconds 15 -Description "watchdog 프로세스 종료" -Condition {
        return -not (Test-OwnedProcess -ProcessId ([int]$enabledState.watchdogPid))
    }
    Wait-Until -TimeoutSeconds 15 -Description "서버 단절" -Condition { -not (Test-ServerHealth -PortNumber $port) }
    Wait-Until -TimeoutSeconds 15 -Description "watchdog 강제 종료 시 서버 고아 정리" -Condition {
        return -not (Test-OwnedProcess -ProcessId ([int]$enabledState.serverPid))
    }
    $report.checks.watchdogKillDoesNotOrphanServer = $true
    if (-not (Test-OwnedProcess -ProcessId ([int]$enabledState.browserPid))) {
        throw "watchdog 종료 후에도 유지되어야 할 브라우저가 함께 종료되었습니다."
    }
    $offlinePath = Join-Path $evidenceDir "player-offline-installed.json"
    $offlineScreenshot = Join-Path $evidenceDir "player-offline-installed.png"
    $offlineStart = Invoke-PlayerCheck -Expect "offline" -Screenshot $offlineScreenshot -Output $offlinePath
    Start-Sleep -Seconds 13
    $offlineProgressPath = Join-Path $evidenceDir "player-offline-progress.json"
    $offlineProgress = Invoke-PlayerCheck -Expect "offline" -Screenshot "" -Output $offlineProgressPath
    if ($offlineStart.state.currentContentId -eq $offlineProgress.state.currentContentId) {
        throw "서버 단절 중 재생 위치가 진행되지 않았습니다."
    }
    $report.checks.playerContinuesCachedPlayback = $true
    $report.checks.offlineContentBefore = $offlineStart.state.currentContentId
    $report.checks.offlineContentAfter = $offlineProgress.state.currentContentId
    $report.screenshots += "docs/install/evidence/player-offline-installed.png"

    & (Join-Path $installDir "tools\set-autostart.ps1") -Enable | Out-Host
    Wait-Until -TimeoutSeconds 60 -Description "서버 연결 자동 복구" -Condition { Test-ServerHealth -PortNumber $port }
    Wait-Until -TimeoutSeconds 30 -Description "정상 재생기 PID 소유권 채택" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        $player = Read-JsonFile -Path (Join-Path $dataDir "control\player-state.json")
        return ($current.browserPid -and [int]$current.browserPid -eq [int]$enabledState.browserPid -and $player.running)
    }
    $report.checks.verifiedExistingPlayerAdopted = $true
    $recoveryPath = Join-Path $evidenceDir "player-recovered-installed.json"
    $recovered = Invoke-PlayerCheck -Expect "online" -Screenshot "" -Output $recoveryPath
    $report.checks.playerRecoveredAfterServerReturn = $true
    $report.checks.playerRecoveredState = $recovered.state

    $watchdogBeforeManualRestart = [int](Read-WatchdogState -StatePath $statePath).watchdogPid
    & (Join-Path $installDir "tools\set-autostart.ps1") -Restart | Out-Host
    Wait-Until -TimeoutSeconds 60 -Description "수동 watchdog 재시작" -Condition {
        $current = Read-WatchdogState -StatePath $statePath
        return ($current.watchdogPid -and [int]$current.watchdogPid -ne $watchdogBeforeManualRestart -and
            (Test-OwnedProcess -ProcessId ([int]$current.watchdogPid)) -and
            (Test-ServerHealth -PortNumber $port))
    }
    $report.checks.manualRestartRecoversWatchdog = $true

    & (Join-Path $installDir "tools\uninstall.ps1") | Out-Host
    $uninstallCompleted = $true
    if (Test-Path -LiteralPath $installDir) { throw "제거 후 설치 폴더가 남아 있습니다." }
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw "제거 후 자동 실행 작업이 남아 있습니다." }
    foreach ($shortcutPath in $shortcuts) {
        if (Test-Path -LiteralPath $shortcutPath) { throw "제거 후 바로가기가 남아 있습니다." }
    }
    foreach ($shortcutPath in $adminShortcuts) {
        if (Test-Path -LiteralPath $shortcutPath) { throw "제거 후 관리자 바로가기가 남아 있습니다." }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $dataDir ".env"))) { throw "제거가 데이터 환경 파일을 삭제했습니다." }
    if (-not (Test-Path -LiteralPath (Join-Path $dataDir "signage.sqlite"))) { throw "제거가 데이터베이스를 삭제했습니다." }
    $report.checks.uninstallRemovedApplication = $true
    $report.checks.uninstallPreservedDataByDefault = $true
    $report.result = "passed"
} catch {
    $report.result = "failed"
    $report.error = $_.Exception.Message
    throw
} finally {
    $report.finishedAt = [DateTime]::UtcNow.ToString("o")
    try {
        if (-not $uninstallCompleted -and (Test-Path -LiteralPath (Join-Path $installDir "tools\uninstall.ps1"))) {
            & (Join-Path $installDir "tools\uninstall.ps1") -KeepInstallFiles -Quiet | Out-Host
        }
    } catch {
        Write-Warning "실패 정리 중 제거 오류: $($_.Exception.Message)"
    }
    if ($transcriptStarted) { Stop-Transcript | Out-Null }

    $reportPath = Join-Path $evidenceDir "installer-verification.json"
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding utf8
    foreach ($jsonFile in Get-ChildItem -LiteralPath $evidenceDir -Filter "*.json") {
        Sanitize-Evidence -Source $jsonFile.FullName -Destination $jsonFile.FullName
    }

    $installLog = Get-ChildItem -LiteralPath (Join-Path $dataDir "logs") -Filter "install-*.log" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
    $uninstallLog = Get-ChildItem -LiteralPath (Join-Path $dataDir "logs") -Filter "uninstall-*.log" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
    if ($installLog) { Sanitize-Evidence -Source $installLog.FullName -Destination (Join-Path $evidenceDir "installer-run.txt") }
    if ($uninstallLog) { Sanitize-Evidence -Source $uninstallLog.FullName -Destination (Join-Path $evidenceDir "uninstaller-run.txt") }
    Sanitize-Evidence -Source (Join-Path $dataDir "logs\watchdog.log") -Destination (Join-Path $evidenceDir "watchdog-run.txt")
    Sanitize-Evidence -Source (Join-Path $dataDir "logs\player-host.stderr.log") -Destination (Join-Path $evidenceDir "player-host-error.txt")
    Sanitize-Evidence -Source $rawLog -Destination (Join-Path $evidenceDir "verification-run.txt")

    if (-not $KeepTestArtifacts) {
        $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
        $resolvedTestRoot = [IO.Path]::GetFullPath($testRoot)
        if ($resolvedTestRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
            ([IO.Path]::GetFileName($resolvedTestRoot).StartsWith("GugakSignage-install-test-"))) {
            Remove-Item -LiteralPath $resolvedTestRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    } else {
        Write-Host "[install-test] 테스트 산출물 보존: $testRoot"
    }
}


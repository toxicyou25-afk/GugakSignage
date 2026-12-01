# SPDX-License-Identifier: Apache-2.0
$ErrorActionPreference = "Stop"
$scriptPath = Join-Path $PSScriptRoot "ops\runtime-autostart.ps1"
. $scriptPath

$fixture = Join-Path ([IO.Path]::GetTempPath()) ("gugak-autostart-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $fixture | Out-Null
try {
    $dataDir = Join-Path $fixture "data"
    New-Item -ItemType Directory -Path (Join-Path $dataDir "control") -Force | Out-Null
    $fixtureConfig = [pscustomobject]@{ taskName = "GugakSignage-Watchdog"; dataDir = $dataDir }
    Set-Content -LiteralPath (Join-Path $fixture "install.json") -Value ($fixtureConfig | ConvertTo-Json -Compress) -Encoding utf8
    $script:mockState = "Ready"
    $script:mockOwned = $true
    $script:mockNoApply = $false
    $script:mockActions = [Collections.Generic.List[string]]::new()
    function Read-JsonFile { param([string]$Path) Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
    $script:mockArguments = '//B //NoLogo "' + (Join-Path $fixture 'ops\watchdog-launch.vbs') + '"'
    function Get-ScheduledTask { param([string]$TaskName, $ErrorAction) if ($script:mockState -eq "Missing") { return $null }; [pscustomobject]@{ TaskName = $TaskName; TaskPath = '\'; State = $script:mockState; Marker = $script:mockOwned; Actions = @([pscustomobject]@{ Arguments = $script:mockArguments }) } }
    function Test-ScheduledTaskOwnedByInstall { param($Task, [string]$InstallDir) return [bool]$Task.Marker }
    function Enable-ScheduledTask { param($InputObject, $ErrorAction) $script:mockActions.Add("enable") | Out-Null; if (-not $script:mockNoApply) { $script:mockState = "Ready" } }
    function Disable-ScheduledTask { param($InputObject, $ErrorAction) $script:mockActions.Add("disable") | Out-Null; if (-not $script:mockNoApply) { $script:mockState = "Disabled" } }

    $status = Invoke-RuntimeAutostart -RequestedAction status -TargetInstallDir $fixture
    if ($status.requested -ne "status" -or -not $status.effectiveEnabled) { throw "Status did not report the observed enabled state." }
    $off = Invoke-RuntimeAutostart -RequestedAction disable -TargetInstallDir $fixture
    if ($off.requestedEnabled -ne $false -or $off.effectiveEnabled -or -not $off.applied) { throw "Disable state report is incorrect." }
    $on = Invoke-RuntimeAutostart -RequestedAction enable -TargetInstallDir $fixture
    if ($on.requestedEnabled -ne $true -or -not $on.effectiveEnabled -or -not $on.applied) { throw "Enable state report is incorrect." }
    if (($script:mockActions -join ",") -ne "disable,enable") { throw "Unexpected scheduler calls: $($script:mockActions -join ',')" }

    $script:mockNoApply = $true
    $before = $script:mockActions.Count
    try { Invoke-RuntimeAutostart -RequestedAction disable -TargetInstallDir $fixture | Out-Null; throw "Expected unapplied scheduler request to fail." }
    catch { if ($_.Exception.Message -notmatch "did not take effect") { throw } }
    if ($script:mockActions.Count -ne ($before + 1)) { throw "Disable request was not issued exactly once." }
    $script:mockNoApply = $false

    $script:mockState = "Mystery"
    $unknownStateRejected = $false
    try { Invoke-RuntimeAutostart -RequestedAction status -TargetInstallDir $fixture | Out-Null }
    catch { $unknownStateRejected = $_.Exception.Message -match "unrecognized|unknown|state" }
    if (-not $unknownStateRejected) { throw "Expected unknown scheduler state to fail closed." }

    foreach ($case in @(@{ Name = "foreign"; State = "Ready"; Owned = $false }, @{ Name = "missing"; State = "Missing"; Owned = $true })) {
        $script:mockState = $case.State; $script:mockOwned = $case.Owned
        $before = $script:mockActions.Count
        try { Invoke-RuntimeAutostart -RequestedAction disable -TargetInstallDir $fixture | Out-Null; throw "Expected $($case.Name) task rejection." }
        catch { if ($_.Exception.Message -notmatch "not owned|missing") { throw } }
        if ($script:mockActions.Count -ne $before) { throw "Rejected task triggered a scheduler change." }
    }
    $script:mockState = 'Ready'; $script:mockOwned = $true
    $script:mockArguments += ' -malicious-extra-argument'
    try { Invoke-RuntimeAutostart -RequestedAction disable -TargetInstallDir $fixture | Out-Null; throw 'Expected unexpected task argument rejection.' }
    catch { if ($_.Exception.Message -notmatch 'not owned') { throw } }
    $preferencesPath = Join-Path $dataDir "control\runtime-preferences.json"
    $savedPreferences = '{"version":1,"managerEnabled":false,"playerEnabled":true,"lanEnabled":true,"autoStartEnabled":false}'
    [IO.File]::WriteAllText($preferencesPath, $savedPreferences, [Text.UTF8Encoding]::new($false))
    $synced = Set-RuntimeAutoStartPreference -TargetInstallDir $fixture -Enabled $true
    $syncedValue = [IO.File]::ReadAllText($preferencesPath, [Text.UTF8Encoding]::new($false, $true)) | ConvertFrom-Json
    if ($synced.autoStartEnabled -ne $true -or $syncedValue.autoStartEnabled -ne $true -or
        $syncedValue.version -ne 1 -or $syncedValue.managerEnabled -ne $false -or
        -not $syncedValue.playerEnabled -or -not $syncedValue.lanEnabled) {
        throw "Enabling autostart did not persist only autoStartEnabled in runtime-preferences.json."
    }
    $syncedBytes = [IO.File]::ReadAllBytes($preferencesPath)
    $null = Set-RuntimeAutoStartPreference -TargetInstallDir $fixture -Enabled $true
    if (-not [Linq.Enumerable]::SequenceEqual([byte[]]$syncedBytes, [byte[]][IO.File]::ReadAllBytes($preferencesPath))) {
        throw "An already-matching autostart preference rewrote runtime-preferences.json."
    }
    $null = Set-RuntimeAutoStartPreference -TargetInstallDir $fixture -Enabled $false
    if ((([IO.File]::ReadAllText($preferencesPath, [Text.UTF8Encoding]::new($false, $true)) | ConvertFrom-Json).autoStartEnabled) -ne $false) {
        throw "Disabling autostart did not persist autoStartEnabled=false."
    }
    $invalidText = '{"version":1,"managerEnabled":"yes","playerEnabled":true,"lanEnabled":true,"autoStartEnabled":true}'
    [IO.File]::WriteAllText($preferencesPath, $invalidText, [Text.UTF8Encoding]::new($false))
    $invalidRejected = $false
    try { $null = Set-RuntimeAutoStartPreference -TargetInstallDir $fixture -Enabled $false } catch { $invalidRejected = $_.Exception.Message -match "runtime-preferences" }
    if (-not $invalidRejected -or [IO.File]::ReadAllText($preferencesPath, [Text.UTF8Encoding]::new($false, $true)) -cne $invalidText) {
        throw "An invalid runtime-preferences.json was silently overwritten by the autostart tool."
    }
    $extraKeyText = '{"version":1,"managerEnabled":false,"playerEnabled":true,"lanEnabled":true,"autoStartEnabled":true,"remoteManager":"https://manager.example"}'
    [IO.File]::WriteAllText($preferencesPath, $extraKeyText, [Text.UTF8Encoding]::new($false))
    $extraKeyRejected = $false
    try { $null = Set-RuntimeAutoStartPreference -TargetInstallDir $fixture -Enabled $false } catch { $extraKeyRejected = $_.Exception.Message -match "runtime-preferences" }
    if (-not $extraKeyRejected -or [IO.File]::ReadAllText($preferencesPath, [Text.UTF8Encoding]::new($false, $true)) -cne $extraKeyText) {
        throw "An unexpected extra preference key was silently dropped by the autostart tool."
    }
    Remove-Item -LiteralPath $preferencesPath -Force
    if ($null -ne (Set-RuntimeAutoStartPreference -TargetInstallDir $fixture -Enabled $true) -or (Test-Path -LiteralPath $preferencesPath)) {
        throw "Autostart preference sync created a missing runtime-preferences.json."
    }
    Write-Host "runtime-autostart mocked scheduler tests passed"
} finally {
    Remove-Item -LiteralPath $fixture -Recurse -Force
}

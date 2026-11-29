# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [string]$InstallDir = "",
    [switch]$PrintOnly
)

$ErrorActionPreference = 'Stop'
$settingsUrl = 'http://127.0.0.1:43128/local-settings/'
$settingsHealthUrl = 'http://127.0.0.1:43128/api/health'

function Ensure-LocalSettingsService {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Probe,
        [Parameter(Mandatory = $true)][scriptblock]$Start,
        [ValidateRange(1, 300)][int]$TimeoutSeconds = 300,
        [ValidateRange(1, 5000)][int]$PollMilliseconds = 500
    )
    if (& $Probe) { return $false }
    & $Start
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        Start-Sleep -Milliseconds $PollMilliseconds
        if (& $Probe) { return $true }
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out after $TimeoutSeconds seconds waiting for the local settings service to become healthy."
}

if ($PrintOnly) {
    Write-Output $settingsUrl
    return
}

if (-not $InstallDir) {
    $InstallDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir)
$watchdogLauncher = Join-Path $InstallDir 'ops\watchdog-launch.vbs'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$probe = {
    try {
        $health = Invoke-RestMethod -Uri $settingsHealthUrl -Method Get -TimeoutSec 2
        return ($health.ok -eq $true -and $health.service -eq 'gugak-local-settings')
    } catch {
        return $false
    }
}.GetNewClosure()
$start = {
    if (-not (Test-Path -LiteralPath $watchdogLauncher -PathType Leaf)) {
        throw "This install's watchdog launcher is missing: $watchdogLauncher"
    }
    if (-not (Test-Path -LiteralPath $wscript -PathType Leaf)) {
        throw "Windows Script Host is missing: $wscript"
    }
    Start-Process -FilePath $wscript -ArgumentList @('//B', '//NoLogo', ('"' + $watchdogLauncher + '"')) `
        -WorkingDirectory $InstallDir -WindowStyle Hidden | Out-Null
}.GetNewClosure()
$null = Ensure-LocalSettingsService -Probe $probe -Start $start

Start-Process -FilePath $settingsUrl | Out-Null

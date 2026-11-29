# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [Parameter(Position = 0)][ValidateSet("status", "enable", "disable")][string]$Action = "status",
    [string]$InstallDir = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = "Stop"
$commonPath = Join-Path $PSScriptRoot "install-common.ps1"
if (Test-Path -LiteralPath $commonPath -PathType Leaf) { . $commonPath }

function Test-RuntimeAutostartTask {
    param($Task, [string]$TargetInstallDir)
    if (-not (Test-ScheduledTaskOwnedByInstall -Task $Task -InstallDir $TargetInstallDir)) { return $false }
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1 -or [string]$Task.TaskPath -ne '\') { return $false }
    $launcher = Join-Path $TargetInstallDir 'ops\watchdog-launch.vbs'
    $expectedArguments = '//B //NoLogo "' + $launcher + '"'
    return [string]::Equals(([string]$actions[0].Arguments).Trim(), $expectedArguments, [StringComparison]::OrdinalIgnoreCase)
}

function Invoke-RuntimeAutostart {
    param(
        [Parameter(Mandatory = $true)][ValidateSet("status", "enable", "disable")][string]$RequestedAction,
        [Parameter(Mandatory = $true)][string]$TargetInstallDir
    )

    $configPath = Join-Path $TargetInstallDir "install.json"
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
        throw "install.json is missing: $configPath"
    }
    $config = Read-JsonFile -Path $configPath
    $taskName = [string]$config.taskName
    if ([string]::IsNullOrWhiteSpace($taskName)) { throw "install.json has no fixed taskName." }

    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) { throw "Owned scheduled task is missing: $taskName" }
    if (-not (Test-RuntimeAutostartTask -Task $task -TargetInstallDir $TargetInstallDir)) {
        throw "Scheduled task is not owned by this install: $taskName"
    }

    $requestedEnabled = switch ($RequestedAction) {
        "enable" { $true }
        "disable" { $false }
        default { $null }
    }

    if ($RequestedAction -eq "enable") {
        Enable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
    } elseif ($RequestedAction -eq "disable") {
        Disable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
    }

    $effectiveTask = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    if (-not (Test-RuntimeAutostartTask -Task $effectiveTask -TargetInstallDir $TargetInstallDir)) {
        throw "Task ownership changed while applying the request: $taskName"
    }
    $effectiveState = [string]$effectiveTask.State
    if ($effectiveState -notin @("Disabled", "Queued", "Ready", "Running")) {
        throw "Task scheduler returned an unrecognized state '$effectiveState' for '$taskName'."
    }
    $effectiveEnabled = $effectiveState -in @("Queued", "Ready", "Running")
    $result = [ordered]@{
        taskName = $taskName
        requested = $RequestedAction
        requestedEnabled = $requestedEnabled
        effectiveEnabled = $effectiveEnabled
        effectiveState = $effectiveState
        applied = if ($null -eq $requestedEnabled) { $true } else { $effectiveEnabled -eq $requestedEnabled }
    }
    if (-not $result.applied) { throw "Requested state '$RequestedAction' did not take effect; effective state is '$($result.effectiveState)'." }
    return [pscustomobject]$result
}

if ($MyInvocation.InvocationName -ne ".") {
    try {
        Invoke-RuntimeAutostart -RequestedAction $Action -TargetInstallDir ([IO.Path]::GetFullPath($InstallDir)) | ConvertTo-Json -Compress
    } catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        exit 1
    }
}

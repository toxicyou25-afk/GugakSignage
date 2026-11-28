# SPDX-License-Identifier: Apache-2.0
$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "ops\install-common.ps1")

$result = Invoke-TaskkillProcessTree -ProcessId 0
if ($result.ExitCode -eq 0) {
    throw "taskkill unexpectedly reported success for protected PID 0."
}
if ([string]::IsNullOrWhiteSpace([string]$result.Output)) {
    throw "taskkill failure output was not captured."
}

$script:mockProcessAlive = $true
$script:mockProcessChecks = 0
$script:mockExitAfterFirstCheck = $false
$script:mockVerifyCount = 0
$script:mockVerifiedResults = @($true, $true)
$script:mockTaskkillCalls = @()
$script:mockTreeExitCode = 128
function Get-CimInstance {
    [CmdletBinding()]
    param([string]$ClassName, [string]$Filter)
    [pscustomobject]@{
        ProcessId = 424242
        ExecutablePath = "C:\Program Files\Node\node.exe"
        CreationDate = [DateTime]::UtcNow
        CommandLine = '"C:\Program Files\Node\node.exe" "C:\GugakSignage\dist\server.js"'
    }
}
function Get-VerifiedOwnedProcess {
    [CmdletBinding()]
    param(
        [int]$ProcessId,
        [string]$ExpectedExecutable,
        [string]$ExpectedStartTime,
        [string[]]$CommandLineContains = @(),
        [string]$InstallDir = ""
    )
    $index = $script:mockVerifyCount
    $script:mockVerifyCount++
    if ($index -lt $script:mockVerifiedResults.Count -and $script:mockVerifiedResults[$index]) {
        return [pscustomobject]@{ ProcessId = $ProcessId }
    }
    return $null
}
function Get-Process {
    [CmdletBinding()]
    param([int]$Id)
    $script:mockProcessChecks++
    if ($script:mockExitAfterFirstCheck -and $script:mockProcessChecks -gt 1) { return $null }
    if ($script:mockProcessAlive) { return [pscustomobject]@{ Id = $Id } }
    return $null
}
function Invoke-TaskkillProcessTree {
    [CmdletBinding()]
    param([int]$ProcessId, [switch]$RootOnly)
    $script:mockTaskkillCalls += [pscustomobject]@{ ProcessId = $ProcessId; RootOnly = [bool]$RootOnly }
    if (-not $RootOnly) { return [pscustomobject]@{ ExitCode = $script:mockTreeExitCode; Output = "tree result" } }
    $script:mockProcessAlive = $false
    return [pscustomobject]@{ ExitCode = 0; Output = "" }
}

$stopped = Stop-VerifiedOwnedProcess -ProcessId 424242 -ExpectedExecutable "C:\Program Files\Node\node.exe" -ExpectedStartTime ([DateTime]::UtcNow.ToString("o")) -CommandLineContains @("C:\GugakSignage", "dist\server.js")
if (-not $stopped -or $script:mockTaskkillCalls.Count -ne 2 -or $script:mockTaskkillCalls[0].RootOnly -or -not $script:mockTaskkillCalls[1].RootOnly) {
    throw "Tree termination failure must retry only the freshly verified root process."
}

$script:mockProcessAlive = $true
$script:mockVerifyCount = 0
$script:mockVerifiedResults = @($true, $false)
$script:mockTaskkillCalls = @()
$identityChangedError = ""
try {
    Stop-VerifiedOwnedProcess -ProcessId 424242 -ExpectedExecutable "C:\Program Files\Node\node.exe" -ExpectedStartTime ([DateTime]::UtcNow.ToString("o")) -CommandLineContains @("C:\GugakSignage", "dist\server.js") | Out-Null
} catch {
    $identityChangedError = $_.Exception.Message
}
if ($identityChangedError -notmatch "IDENTITY_CHANGED" -or $script:mockTaskkillCalls.Count -ne 1 -or $script:mockTaskkillCalls[0].RootOnly) {
    throw "Root-only retry must fail closed when the PID no longer matches the installed process."
}

$script:mockProcessAlive = $true
$script:mockProcessChecks = 0
$script:mockExitAfterFirstCheck = $true
$script:mockVerifyCount = 0
$script:mockVerifiedResults = @($true, $false)
$script:mockTaskkillCalls = @()
$exited = Stop-VerifiedOwnedProcess -ProcessId 424242 -ExpectedExecutable "C:\Program Files\Node\node.exe" -ExpectedStartTime ([DateTime]::UtcNow.ToString("o")) -CommandLineContains @("C:\GugakSignage", "dist\server.js")
if (-not $exited -or $script:mockTaskkillCalls.Count -ne 1) {
    throw "A process that exits during identity recheck must succeed without a second kill."
}

# A successful tree termination can race with PID exit or identity recheck.
$script:mockTreeExitCode = 0
$script:mockProcessAlive = $true
$script:mockProcessChecks = 0
$script:mockExitAfterFirstCheck = $true
$script:mockVerifyCount = 0
$script:mockVerifiedResults = @($true, $false)
$script:mockTaskkillCalls = @()
$exitedAfterSuccess = Stop-VerifiedOwnedProcess -ProcessId 424242 -ExpectedExecutable "C:\Program Files\Node\node.exe" -ExpectedStartTime ([DateTime]::UtcNow.ToString("o")) -CommandLineContains @("C:\GugakSignage", "dist\server.js")
if (-not $exitedAfterSuccess -or $script:mockTaskkillCalls.Count -ne 1) {
    throw "A PID that disappears after successful tree termination must be treated as stopped."
}

$script:mockProcessAlive = $true
$script:mockProcessChecks = 0
$script:mockExitAfterFirstCheck = $false
$script:mockVerifyCount = 0
$script:mockVerifiedResults = @($true, $false)
$script:mockTaskkillCalls = @()
$identityChangedAfterSuccess = ""
try {
    Stop-VerifiedOwnedProcess -ProcessId 424242 -ExpectedExecutable "C:\Program Files\Node\node.exe" -ExpectedStartTime ([DateTime]::UtcNow.ToString("o")) -CommandLineContains @("C:\GugakSignage", "dist\server.js") | Out-Null
} catch {
    $identityChangedAfterSuccess = $_.Exception.Message
}
if ($identityChangedAfterSuccess -notmatch "IDENTITY_CHANGED" -or $script:mockTaskkillCalls.Count -ne 1) {
    throw "A PID whose identity cannot be verified after successful tree termination must never be killed again."
}

[pscustomobject]@{
    result = "passed"
    nonZeroExitPreserved = $true
    diagnosticCaptured = $true
    verifiedRootRetry = $true
    pidReuseBlockedAfterTreeFailure = $true
    exitDuringRecheckHandled = $true
    successThenExitHandled = $true
    successThenUnverifiedIdentityBlocked = $true
} | ConvertTo-Json -Compress



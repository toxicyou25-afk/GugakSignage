# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [Parameter(Mandatory = $true)][string]$DefaultDataDir,
    [Parameter(Mandatory = $true)][string]$OutputFile
)

$ErrorActionPreference = "Stop"
$commonCandidates = @(
    (Join-Path $PSScriptRoot "resolver-common.ps1"),
    (Join-Path $PSScriptRoot "install-common.ps1")
)
$commonPath = $commonCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $commonPath) { throw "install-common.ps1을 찾지 못했습니다." }
. $commonPath

try {
    $resolved = Resolve-InstallerDataDir -InstallDir $InstallDir -DefaultDataDir $DefaultDataDir
    # Only an install manifest or legacy InstallDir\.env proves a previous
    # installation. A plain default data folder alone must not block a fresh
    # install with an explicit DATADIR.
    $isExisting = [int]$resolved.HasPreviousEvidence
    $payload = @("OK|$isExisting", [string]$resolved.DataDir)
    [IO.File]::WriteAllLines($OutputFile, [string[]]$payload, [Text.UTF8Encoding]::new($true))
    exit 0
} catch {
    $message = $_.Exception.Message -replace '[\r\n]+', ' '
    [IO.File]::WriteAllLines($OutputFile, [string[]]@('ERR', $message), [Text.UTF8Encoding]::new($true))
    exit 1
}


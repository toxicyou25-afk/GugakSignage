# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'ops\install-common.ps1')

# Execute the installer's actual ops-copy loop with isolated paths. Replacing
# its script-root variable lets the fixture reproduce an installed tools folder.
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'install.ps1'), [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Installer parse failed.' }
$copyLoop = $ast.Find({ param($node)
    $node -is [Management.Automation.Language.ForEachStatementAst] -and $node.Variable.VariablePath.UserPath -eq 'opsFile'
}, $true)
if (-not $copyLoop) { throw 'Installer ops-copy loop was not found.' }
$loopText = $copyLoop.Extent.Text.Replace('$PSScriptRoot', '$ScriptRootUnderTest')
$runCopy = [scriptblock]::Create($loopText)

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('GugakSignage-ops-copy-' + [guid]::NewGuid().ToString('N'))
$InstallDir = Join-Path $testRoot 'app'
$installedOpsDir = Join-Path $InstallDir 'ops'
$ScriptRootUnderTest = Join-Path $InstallDir 'tools'
$SourceDir = $InstallDir
$opsFiles = @('admin-launch.vbs', 'open-admin.ps1', 'open-settings.ps1', 'admin-startup.mjs', 'player-state.mjs', 'player-adoption.mjs')
New-Item -ItemType Directory -Path $installedOpsDir,$ScriptRootUnderTest -Force | Out-Null
try {
    foreach ($file in $opsFiles) {
        [IO.File]::WriteAllText((Join-Path $installedOpsDir $file), "installed-$file")
    }
    & $runCopy
    if ([IO.File]::ReadAllText((Join-Path $installedOpsDir 'open-settings.ps1')) -ne 'installed-open-settings.ps1') {
        throw 'Self-source must leave the installed settings launcher intact.'
    }

    $SourceDir = Join-Path $testRoot 'new-source'
    $newOpsDir = Join-Path $SourceDir 'installer\ops'
    New-Item -ItemType Directory -Path $newOpsDir -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $newOpsDir 'open-settings.ps1'), 'updated-settings')
    & $runCopy
    if ([IO.File]::ReadAllText((Join-Path $installedOpsDir 'open-settings.ps1')) -ne 'updated-settings') {
        throw 'An available distinct source must update the settings launcher.'
    }

    Remove-Item -LiteralPath (Join-Path $installedOpsDir 'open-settings.ps1') -Force
    Remove-Item -LiteralPath (Join-Path $newOpsDir 'open-settings.ps1') -Force
    $rejected = $false
    try { & $runCopy } catch { $rejected = $_.Exception.Message -match 'open-settings\.ps1' }
    if (-not $rejected) { throw 'A missing required settings launcher must fail.' }
    Write-Output 'Installed ops source, update source, and missing-source checks passed.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $testRoot).ProviderPath
    $expectedParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($expectedParent, [StringComparison]::OrdinalIgnoreCase) -or
        -not [IO.Path]::GetFileName($resolved).StartsWith('GugakSignage-ops-copy-')) {
        throw "Refusing to remove an unexpected fixture path: $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

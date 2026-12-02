# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'test-install.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Installer verifier could not be parsed.' }
$function = $ast.Find({ param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-SafePairingDiagnostic'
}, $true)
if (-not $function) { throw 'The safe pairing diagnostic helper is missing.' }
. ([scriptblock]::Create($function.Extent.Text))

$secret = 'SENSITIVE-MUST-NOT-APPEAR'
$before = [pscustomobject]@{ paired = $false; lastSeen = 'before'; lastHeartbeatAt = $null; pairingCode = $secret }
$after = [pscustomobject]@{ paired = $true; lastSeen = 'after'; lastHeartbeatAt = 'after'; playerState = $secret; pairingCode = $secret; playerUrl = $secret }
$preferences = [pscustomobject]@{ managerEnabled = $true; playerEnabled = $true; lanEnabled = $false; managerUrl = $secret }
$watchdog = [pscustomobject]@{ playerHostPid = 123; lastBrowserStateKind = 'pairing'; playerUrl = $secret }
$result = Get-SafePairingDiagnostic -Before $before -After $after -Preferences $preferences -Watchdog $watchdog -TokenFilePresent $true -IdentityFilePresent $false
$json = $result | ConvertTo-Json -Compress -Depth 4
if ($json.Contains($secret)) { throw 'Pairing diagnostic exposed a sensitive field.' }
if ($result.beforePaired -ne $false -or -not $result.afterPaired -or -not $result.lastSeenChanged -or
    -not $result.lastHeartbeatChanged -or -not $result.tokenFilePresent -or $result.identityFilePresent -or
    $result.playerState -ne 'other' -or $result.browserState -ne 'pairing' -or -not $result.managerEnabled -or $result.lanEnabled) {
    throw "Unexpected diagnostic values: $json"
}
$missing = Get-SafePairingDiagnostic -Before $before -After $null -Preferences $null -Watchdog $null -TokenFilePresent $false -IdentityFilePresent $false
if ($missing.managerResponseAvailable -or $null -ne $missing.afterPaired) { throw 'Missing Manager response must remain unknown.' }
Write-Output 'Pairing diagnostic allowlist and unavailable-response checks passed.'

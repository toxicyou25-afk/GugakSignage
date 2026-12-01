# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [string]$InstallDir = "",
    [ValidateRange(0, 65535)][int]$Port = 0,
    [switch]$PrintOnly
)

$ErrorActionPreference = "Stop"

function Resolve-AdminPort {
    param([string]$ConfigPath, [int]$RequestedPort)
    if ($RequestedPort -ge 1 -and $RequestedPort -le 65535) { return $RequestedPort }
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        try {
            $config = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($ConfigPath, [Text.UTF8Encoding]::new($false, $true)))
            $configuredPort = 0
            if ($config.port -and [int]::TryParse([string]$config.port, [ref]$configuredPort) -and
                $configuredPort -ge 1 -and $configuredPort -le 65535) {
                return $configuredPort
            }
        } catch {
            # A damaged manifest must not stop the operator from opening the default admin URL.
        }
    }
    return 3000
}

function Read-RuntimePreferences {
    param([string]$DataDir)
    if ([string]::IsNullOrWhiteSpace($DataDir)) { return $null }
    $preferencesPath = Join-Path $DataDir "control\runtime-preferences.json"
    if (-not (Test-Path -LiteralPath $preferencesPath -PathType Leaf)) { return $null }
    try {
        $value = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($preferencesPath, [Text.UTF8Encoding]::new($false, $true)))
        if (($value.PSObject.Properties.Name -contains 'lanEnabled') -and ($value.lanEnabled -is [bool]) -and
            ($value.PSObject.Properties.Name -contains 'managerEnabled') -and ($value.managerEnabled -is [bool])) {
            return $value
        }
    } catch {
        # An unreadable preference file leaves the manifest as the only network source.
    }
    return $null
}

function Resolve-AdminUrl {
    param([string]$ConfigPath, [int]$RequestedPort)
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        try {
            $config = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($ConfigPath, [Text.UTF8Encoding]::new($false, $true)))
            if ($config.role -eq "player-host" -or $config.setupRole -eq "player") {
                throw "Player-only install has no local Manager admin page."
            }
            $manifestLan = [bool]($config.mode -eq "lan")
            $runtimePreferences = Read-RuntimePreferences -DataDir ([string]$config.dataDir)
            if ($null -ne $runtimePreferences -and $runtimePreferences.managerEnabled -eq $false) {
                throw "Player-only install has no local Manager admin page."
            }
            $runtimeLan = if ($null -ne $runtimePreferences) { [bool]$runtimePreferences.lanEnabled } else { $null }
            # Local settings persist the authoritative network choice. When it disagrees
            # with the manifest, the saved preference wins so the shortcut keeps working
            # after a supported LAN on/off transition.
            $effectiveLan = if ($null -ne $runtimeLan) { [bool]$runtimeLan } else { $manifestLan }
            $networkPreferenceChanged = ($null -ne $runtimeLan) -and ($runtimeLan -ne $manifestLan)
            $manifestPort = 0
            $hasManifestPort = [bool]($config.port -and [int]::TryParse([string]$config.port, [ref]$manifestPort) -and
                $manifestPort -ge 1 -and $manifestPort -le 65535)
            if ($config.adminUrl -and -not $networkPreferenceChanged) {
                $uri = $null
                $validUri = [Uri]::TryCreate([string]$config.adminUrl, [UriKind]::Absolute, [ref]$uri)
                $managerRuntime = $validUri -and ($config.role -eq "integrated" -or $config.role -eq "manager")
                $loopbackHost = $validUri -and ($uri.Host -eq "127.0.0.1" -or $uri.Host -eq "localhost" -or $uri.Host -eq "::1")
                $validIntegratedHttp = $managerRuntime -and $config.role -eq "integrated" -and $uri.Scheme -eq "http" -and $loopbackHost
                $validStandaloneManagerHttp = $managerRuntime -and $config.role -eq "manager" -and $config.mode -eq "standalone" -and
                    $uri.Scheme -eq "http" -and $loopbackHost
                $validManagerHttps = $managerRuntime -and $uri.Scheme -eq "https"
                if (-not ($validIntegratedHttp -or $validStandaloneManagerHttp -or $validManagerHttps) -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
                    ($uri.AbsolutePath -ne "/admin/" -and $uri.AbsolutePath -ne "/admin")) {
                    throw "install.json contains an invalid adminUrl for its install role. Refusing to open a fallback URL."
                }
                if ($hasManifestPort -and $uri.Port -ne $manifestPort) {
                    throw "install.json adminUrl port does not match the Manager listener port."
                }
                if ($RequestedPort -ge 1 -and $RequestedPort -le 65535 -and $uri.Port -ne $RequestedPort) {
                    throw "Requested admin port does not match the configured HTTPS Manager URL."
                }
                return $uri.AbsoluteUri
            }
            if (-not $effectiveLan) {
                $port = Resolve-AdminPort -ConfigPath $ConfigPath -RequestedPort $RequestedPort
                return "http://127.0.0.1:$port/admin/"
            }
            if ($config.managerBaseUrl) {
                $baseUrl = ([string]$config.managerBaseUrl).TrimEnd('/')
                if ($baseUrl -notmatch '^https://') {
                    throw "install.json contains an invalid adminUrl for its install role. Refusing to open a fallback URL."
                }
                return "$baseUrl/admin/"
            }
            if ($networkPreferenceChanged -and $hasManifestPort) {
                # LAN was enabled later in local settings, which keeps the manifest's
                # loopback port as the only reliable listener address.
                return "https://127.0.0.1:$manifestPort/admin/"
            }
            throw "LAN Manager install.json has no adminUrl. Refusing to open a fallback URL."
        } catch {
            if ($_.Exception.Message -match "invalid adminUrl|does not match|has no adminUrl|Player-only install") { throw }
            # Older/corrupt manifests without an adminUrl retain the legacy localhost default.
        }
    }
    $port = Resolve-AdminPort -ConfigPath $ConfigPath -RequestedPort $RequestedPort
    return "http://127.0.0.1:$port/admin/"
}

if (-not $InstallDir) {
    $InstallDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
$configPath = Join-Path $InstallDir "install.json"
$adminUrl = Resolve-AdminUrl -ConfigPath $configPath -RequestedPort $Port

if ($PrintOnly) {
    Write-Output $adminUrl
    return
}

# Start-Process with a URL hands the address to the current user's default browser.
# This script intentionally never requests elevation.
Start-Process -FilePath $adminUrl | Out-Null

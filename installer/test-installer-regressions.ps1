# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [string]$EvidenceDir = "",
    [switch]$KeepArtifacts
)

$ErrorActionPreference = "Stop"
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$installScript = Join-Path $PSScriptRoot "install.ps1"
$powershell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
. (Join-Path $PSScriptRoot "ops\install-common.ps1")

$stamp = [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss")
if (-not $EvidenceDir) {
    $EvidenceDir = Join-Path $repoRoot ".omo\evidence\installer-role-regressions-$stamp"
}
$EvidenceDir = [IO.Path]::GetFullPath($EvidenceDir)
New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("GugakSignage-regression-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
$results = [ordered]@{
    evidenceDir = $EvidenceDir
    tempRoot = $tempRoot
    checks = [ordered]@{}
}

function Get-FreePort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return ([Net.IPEndPoint]$listener.LocalEndpoint).Port } finally { $listener.Stop() }
}

function Invoke-Installer {
    param(
        [Parameter(Mandatory = $true)][hashtable]$Arguments,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $stdout = Join-Path $EvidenceDir ($Name + ".stdout.log")
    $stderr = Join-Path $EvidenceDir ($Name + ".stderr.log")
    $argumentLine = @("-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $installScript)
    foreach ($entry in $Arguments.GetEnumerator()) {
        if ($entry.Value -is [switch] -or $entry.Value -is [bool]) {
            if ([bool]$entry.Value) { $argumentLine += ("-" + $entry.Key) }
        } else {
            $argumentLine += ("-" + $entry.Key)
            $argumentLine += [string]$entry.Value
        }
    }
    $argumentText = [string]::Join(" ", @($argumentLine | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }))
    $process = Start-Process -FilePath $powershell -ArgumentList $argumentText -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    while (-not $process.HasExited) { Start-Sleep -Milliseconds 200 }
    $result = [ordered]@{
        name = $Name
        exitCode = $process.ExitCode
        stdout = $stdout
        stderr = $stderr
        arguments = $argumentLine
    }
    if ($process.ExitCode -ne 0) {
        throw "Installer scenario failed: $Name (exit $($process.ExitCode)); see $stdout and $stderr"
    }
    return [pscustomobject]$result
}

function Assert-ProcessStopped {
    param([int]$ProcessId, [string]$Description)
    if ($ProcessId -gt 0 -and (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
        throw "$Description process is still running: $ProcessId"
    }
}

function Assert-ProcessRunning {
    param([int]$ProcessId, [string]$Description)
    if ($ProcessId -le 0 -or -not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
        throw "$Description process is not running: $ProcessId"
    }
}

function Read-WatchdogState {
    param([string]$Path)
    return Read-JsonFile -Path $Path
}

function Wait-Health {
    param([string]$Url, [int]$TimeoutSeconds = 45)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $content = if ($Url.StartsWith("https:", [StringComparison]::OrdinalIgnoreCase)) {
                (& curl.exe -k --silent --show-error --max-time 2 $Url)
            } else {
                (Invoke-WebRequest -Uri $Url -TimeoutSec 2).Content
            }
            $health = $content | ConvertFrom-Json
            if ($health.ok -and $health.service -eq "gugak-signage") { return $health }
        } catch {
        }
        Start-Sleep -Milliseconds 250
    }
    throw "Health endpoint did not become ready: $Url"
}

function Stop-Fixture {
    param([string]$InstallDir)
    if (-not $InstallDir) { return }
    $stopScript = Join-Path $InstallDir "ops\stop.ps1"
    if (Test-Path -LiteralPath $stopScript -PathType Leaf) {
        & $powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File $stopScript -Quiet 2>&1 | Out-Null
    }
}

try {
    $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
    $nodeVersion = (& $nodePath --version).Trim()
    if ([int](($nodeVersion.TrimStart("v") -split "\.")[0]) -lt 24) { throw "Node.js 24 or newer is required: $nodeVersion" }
    $openssl = @(
        "C:\Program Files\Git\usr\bin\openssl.exe",
        "C:\Program Files\Git\bin\openssl.exe",
        "C:\Program Files\OpenSSL-Win64\bin\openssl.exe"
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $openssl) { throw "openssl.exe is required to create the isolated HTTPS fixture certificate." }

    $port = Get-FreePort
    $installDir = Join-Path $tempRoot "app"
    $dataDir = Join-Path $tempRoot "data"
    $desktopDir = Join-Path $tempRoot "desktop"
    $startMenuDir = Join-Path $tempRoot "start-menu"
    $profileDir = Join-Path $tempRoot "profile"
    $sourceDir = Join-Path $tempRoot "source"
    foreach ($directory in @("dist", "public", "poc\packages\engine", "seed", "node_modules")) {
        New-Item -ItemType Directory -Path (Join-Path $sourceDir $directory) -Force | Out-Null
    }
    [IO.File]::WriteAllText((Join-Path $sourceDir "poc\packages\engine\index.js"), "module.exports = {};", [Text.UTF8Encoding]::new($false))
    $certFile = Join-Path $tempRoot "manager-cert.pem"
    $keyFile = Join-Path $tempRoot "manager-key.pem"
    $wrongCertFile = Join-Path $tempRoot "wrong-name-cert.pem"
    $wrongKeyFile = Join-Path $tempRoot "wrong-name-key.pem"
    $opensslOutput = @(& $openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -keyout $keyFile -out $certFile -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" 2>&1)
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $certFile) -or -not (Test-Path -LiteralPath $keyFile)) {
        throw "Failed to create HTTPS fixture certificate: $($opensslOutput -join [Environment]::NewLine)"
    }
    $wrongCertOutput = @(& $openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -keyout $wrongKeyFile -out $wrongCertFile -subj "/CN=wrong-host.example" -addext "subjectAltName=DNS:wrong-host.example" 2>&1)
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $wrongCertFile) -or -not (Test-Path -LiteralPath $wrongKeyFile)) {
        throw "Failed to create mismatched HTTPS fixture certificate: $($wrongCertOutput -join [Environment]::NewLine)"
    }
    $certSubject = (& $openssl x509 -in $certFile -noout -subject).Trim()
    $typeProbeInstall = Join-Path $tempRoot "type-probe-app"
    $typeProbeData = Join-Path $tempRoot "type-probe-data"
    $typeProbeFailed = $false
    try {
        & $installScript -InstallDir $typeProbeInstall -DataDir $typeProbeData -Role manager -Mode lan 2>$null | Out-Null
    } catch {
        $typeProbeFailed = $true
    }
    if (-not $typeProbeFailed -or -not ([System.Management.Automation.PSTypeName]'GugakSignageInstaller.HealthHttp').Type) {
        throw "Could not load the production HealthHttp certificate validator for the mismatch assertion."
    }
    $expectedCertificate = [IO.File]::ReadAllBytes($certFile)
    $differentCertificate = [IO.File]::ReadAllBytes($wrongCertFile)
    $policyNone = [System.Net.Security.SslPolicyErrors]::None
    $policyChain = [System.Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors
    $policyNameAndChain = [System.Net.Security.SslPolicyErrors]([int]$policyChain -bor [int][System.Net.Security.SslPolicyErrors]::RemoteCertificateNameMismatch)
    if (-not [GugakSignageInstaller.HealthHttp]::IsCertificateTrusted($expectedCertificate, $expectedCertificate, $policyNone)) {
        throw "A matching certificate with no policy errors was rejected."
    }
    if (-not [GugakSignageInstaller.HealthHttp]::IsCertificateTrusted($expectedCertificate, $expectedCertificate, $policyChain)) {
        throw "A matching self-signed certificate with only a chain error was rejected."
    }
    if ([GugakSignageInstaller.HealthHttp]::IsCertificateTrusted($expectedCertificate, $expectedCertificate, $policyNameAndChain)) {
        throw "A matching pinned certificate with a hostname mismatch was accepted."
    }
    if ([GugakSignageInstaller.HealthHttp]::IsCertificateTrusted($expectedCertificate, $differentCertificate, $policyNone)) {
        throw "A different certificate with no policy errors bypassed exact certificate pinning."
    }
    $results.checks.healthNameMismatchRejected = $true
    $results.checks.healthDifferentCertificateRejected = $true
    [IO.File]::WriteAllText((Join-Path $sourceDir "package.json"), '{"name":"gugak-installer-regression-fixture","private":true}', [Text.UTF8Encoding]::new($false))
    $serverSource = @'
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const envFile = process.env.GUGAK_ENV_FILE || '';
const values = {};
if (envFile && fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^"|"$/g, '').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}
const tls = values.GUGAK_ROLE === 'manager' && values.GUGAK_MODE && values.GUGAK_MODE !== 'standalone';
const handler = (request, response) => {
  if (request.url === '/api/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, service: 'gugak-signage' }));
    return;
  }
  response.writeHead(404);
  response.end();
};
const server = tls
  ? https.createServer({ cert: fs.readFileSync(__CERT__), key: fs.readFileSync(__KEY__) }, handler)
  : http.createServer(handler);
server.listen(__PORT__, '127.0.0.1');
process.once('SIGTERM', () => server.close(() => process.exit(0)));
'@
    $serverSource = $serverSource.Replace('__CERT__', ($certFile | ConvertTo-Json -Compress)).Replace('__KEY__', ($keyFile | ConvertTo-Json -Compress)).Replace('__PORT__', [string]$port)
    [IO.File]::WriteAllText((Join-Path $sourceDir "dist\server.js"), $serverSource, [Text.UTF8Encoding]::new($false))

    $common = @{
        SourceDir = $sourceDir
        InstallDir = $installDir
        DataDir = $dataDir
        Port = $port
        TaskName = "GugakSignage-Regression-$stamp"
        DesktopDir = $desktopDir
        StartMenuDir = $startMenuDir
        ProfileDir = $profileDir
        NodePath = $nodePath
        BrowserPath = $PSCommandPath
        NoAutoStart = $true
        NoAdminAutoOpen = $true
        HeadlessBrowser = $true
    }
    $freshArguments = $common.Clone()
    $freshArguments.Role = "manager"
    $freshArguments.Mode = "standalone"
    $fresh = Invoke-Installer -Arguments $freshArguments -Name "01-manager-standalone-install"
    $envFile = Join-Path $dataDir ".env"
    $configPath = Join-Path $installDir "install.json"
    $statePath = Join-Path $dataDir "logs\watchdog-state.json"
    $adminPassword = Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD"
    if (-not $adminPassword -or $adminPassword -eq "0000" -or $adminPassword.Length -lt 16) {
        throw "Manager bootstrap password was not generated as a nondefault value."
    }
    $initialConfig = Read-JsonFile -Path $configPath
    if ([string]$initialConfig.role -ne "manager" -or [string]$initialConfig.mode -ne "standalone") {
        throw "Fresh Manager install did not record the expected role and mode."
    }
    $freshState = Read-WatchdogState -Path $statePath
    Wait-Health -Url "http://127.0.0.1:$port/api/health" | Out-Null
    $results.checks.managerBootstrapPasswordNondefault = $true
    $results.checks.freshManagerStarted = $true
    $results.managerPasswordLength = $adminPassword.Length

    $oldWatchdog = [int]$freshState.watchdogPid
    $oldServer = [int]$freshState.serverPid
    $modeArguments = $common.Clone()
    $modeArguments.ConfigureOnly = $true
    $modeArguments.Role = "manager"
    $modeArguments.Mode = "lan"
    $modeArguments.TlsCertFile = $certFile
    $modeArguments.TlsKeyFile = $keyFile
    $modeArguments.ManagerBaseUrl = "https://127.0.0.1:$port"
    $modeTransition = Invoke-Installer -Arguments $modeArguments -Name "02-manager-mode-transition"
    Assert-ProcessStopped -ProcessId $oldWatchdog -Description "Previous watchdog"
    Assert-ProcessStopped -ProcessId $oldServer -Description "Previous server"
    $modeState = Read-WatchdogState -Path $statePath
    Assert-ProcessRunning -ProcessId ([int]$modeState.watchdogPid) -Description "Restarted watchdog"
    Assert-ProcessRunning -ProcessId ([int]$modeState.serverPid) -Description "Restarted server"
    if ([int]$modeState.watchdogPid -eq $oldWatchdog -or [int]$modeState.serverPid -eq $oldServer) {
        throw "Mode transition restarted the incumbent processes instead of replacing them."
    }
    if ((Get-EnvValue -EnvFile $envFile -Name "HOST") -ne "0.0.0.0" -or
        -not (Test-PathEqual -Left (Get-EnvValue -EnvFile $envFile -Name "GUGAK_TLS_CERT_FILE") -Right $certFile)) {
        throw "Mode transition did not apply the Manager LAN listener and certificate configuration."
    }
    $health = Wait-Health -Url "https://127.0.0.1:$port/api/health"
    ([ordered]@{
        ok = [bool]$health.ok
        service = [string]$health.service
        url = "https://127.0.0.1:$port/api/health"
        certificateSubject = $certSubject
    } | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath (Join-Path $EvidenceDir "manager-lan-health.json") -Encoding UTF8
    $results.checks.modeTransitionStoppedVerifiedIncumbent = $true
    $results.checks.modeTransitionRestartedWhenAllowed = $true
    $results.checks.managerHealthAcceptedConfiguredCertificate = $true

    $modeWatchdog = [int]$modeState.watchdogPid
    $modeServer = [int]$modeState.serverPid
    $roleArguments = $common.Clone()
    $roleArguments.ConfigureOnly = $true
    $roleArguments.Role = "all"
    $roleArguments.Mode = "standalone"
    $roleTransition = Invoke-Installer -Arguments $roleArguments -Name "03-role-transition"
    Assert-ProcessStopped -ProcessId $modeWatchdog -Description "Manager mode watchdog"
    Assert-ProcessStopped -ProcessId $modeServer -Description "Manager mode server"
    $roleState = Read-WatchdogState -Path $statePath
    Assert-ProcessRunning -ProcessId ([int]$roleState.watchdogPid) -Description "Integrated watchdog"
    Assert-ProcessRunning -ProcessId ([int]$roleState.serverPid) -Description "Integrated server"
    Wait-Health -Url "http://127.0.0.1:$port/api/health" | Out-Null
    $roleConfig = Read-JsonFile -Path $configPath
    if ([string]$roleConfig.role -ne "integrated" -or [string]$roleConfig.mode -ne "standalone") {
        throw "Role transition did not record integrated standalone configuration."
    }
    if ((Get-EnvValue -EnvFile $envFile -Name "ADMIN_PASSWORD") -ne $adminPassword) {
        throw "Role and mode transitions did not preserve the nondefault Manager bootstrap password."
    }
    $results.checks.roleTransitionStoppedVerifiedIncumbent = $true
    $results.checks.roleTransitionRestartedWhenAllowed = $true
    $results.checks.nondefaultManagerPasswordPreserved = $true
    $results.transitions = [ordered]@{
        initial = @{ watchdogPid = $oldWatchdog; serverPid = $oldServer }
        managerLan = @{ watchdogPid = $modeWatchdog; serverPid = $modeServer }
        integrated = @{ watchdogPid = [int]$roleState.watchdogPid; serverPid = [int]$roleState.serverPid }
    }
    $results.installLogs = @($fresh, $modeTransition, $roleTransition)
    $results.result = "passed"
} catch {
    $results.result = "failed"
    $results.error = $_.Exception.ToString()
    throw
} finally {
    if ($results.Contains("checks")) {
        $results | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $EvidenceDir "result.json") -Encoding UTF8
    }
    Stop-Fixture -InstallDir $installDir
    if (-not $KeepArtifacts -and (Test-Path -LiteralPath $tempRoot)) {
        $fixtureEnvFile = Join-Path $dataDir ".env"
        if (Test-Path -LiteralPath $fixtureEnvFile -PathType Leaf) {
            $fixtureSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            & icacls.exe $fixtureEnvFile /grant:r "*$($fixtureSid):(F)" | Out-Null
        }
        $tempBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
        $resolvedTempRoot = [IO.Path]::GetFullPath($tempRoot)
        if ($resolvedTempRoot.StartsWith($tempBase, [StringComparison]::OrdinalIgnoreCase) -and
            [IO.Path]::GetFileName($resolvedTempRoot).StartsWith("GugakSignage-regression-")) {
            Remove-Item -LiteralPath $resolvedTempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

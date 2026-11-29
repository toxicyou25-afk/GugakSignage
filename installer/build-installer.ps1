# SPDX-License-Identifier: Apache-2.0
[CmdletBinding()]
param(
    [string]$OutputDir = "",
    [switch]$SkipInstall,
    [switch]$SkipCompile
)

$ErrorActionPreference = "Stop"
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
if (-not $OutputDir) { $OutputDir = Join-Path $PSScriptRoot "build" }
$OutputDir = [IO.Path]::GetFullPath($OutputDir)
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "build"))
if (-not ($OutputDir.Equals($allowedRoot, [StringComparison]::OrdinalIgnoreCase) -or $OutputDir.StartsWith($allowedRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase))) {
    throw "빌드 출력 경로는 installer\build 아래여야 합니다: $OutputDir"
}

function Write-Step {
    param([string]$Message)
    Write-Host "[build-installer] $Message"
}

function Copy-DirectoryContents {
    param([string]$Source, [string]$Destination)
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    Get-ChildItem -LiteralPath $Source -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force
    }
}

$nodeCommand = Get-Command "node.exe" -ErrorAction SilentlyContinue
$npmCommand = Get-Command "npm.cmd" -ErrorAction SilentlyContinue
if (-not $nodeCommand -or -not $npmCommand) {
    throw "Node.js 24 이상과 npm이 필요합니다."
}
$nodeVersion = (& $nodeCommand.Source --version).Trim()
$nodeMajor = [int](($nodeVersion.TrimStart("v") -split "\.")[0])
if ($nodeMajor -lt 24) { throw "Node.js 24 이상이 필요합니다. 현재 버전: $nodeVersion" }

if (-not $SkipInstall) {
    Write-Step "npm ci"
    Push-Location $repoRoot
    try { & $npmCommand.Source ci } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "npm ci 실패" }
}

Write-Step "TypeScript 빌드"
Push-Location $repoRoot
try { & $npmCommand.Source run build } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "npm run build 실패" }

if (Test-Path -LiteralPath $OutputDir) {
    Remove-Item -LiteralPath $OutputDir -Recurse -Force
}
$payloadApp = Join-Path $OutputDir "payload\app"
New-Item -ItemType Directory -Path $payloadApp -Force | Out-Null
$nodeRuntimeVersion = '24.22.3'
$nodeArchiveSha256 = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
$nodeExecutableSha256 = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
$nodeLicenseSha256 = 'ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9'
$nodeTempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
$nodeTemp = [IO.Path]::GetFullPath((Join-Path $nodeTempRoot ('gugak-node-build-' + [guid]::NewGuid().ToString('N'))))
if (-not $nodeTemp.StartsWith($nodeTempRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Node.js 임시 경로가 시스템 임시 폴더 밖에 있습니다.'
}
try {
    New-Item -ItemType Directory -Path $nodeTemp -Force | Out-Null
    $nodeArchive = Join-Path $nodeTemp 'node.zip'
    $nodeUrl = "https://nodejs.org/dist/v$nodeRuntimeVersion/node-v$nodeRuntimeVersion-win-x64.zip"
    Invoke-WebRequest -UseBasicParsing -Uri $nodeUrl -OutFile $nodeArchive
    if ((Get-FileHash -LiteralPath $nodeArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $nodeArchiveSha256) {
        throw '공식 Node.js 배포본의 SHA-256이 예상값과 다릅니다.'
    }
    Expand-Archive -LiteralPath $nodeArchive -DestinationPath $nodeTemp
    $nodeSource = Join-Path $nodeTemp "node-v$nodeRuntimeVersion-win-x64"
    $nodeExecutable = Join-Path $nodeSource 'node.exe'
    $nodeLicense = Join-Path $nodeSource 'LICENSE'
    if ((Get-FileHash -LiteralPath $nodeExecutable -Algorithm SHA256).Hash.ToLowerInvariant() -ne $nodeExecutableSha256 -or
        (Get-FileHash -LiteralPath $nodeLicense -Algorithm SHA256).Hash.ToLowerInvariant() -ne $nodeLicenseSha256) {
        throw 'Node.js 실행 파일 또는 라이선스 원문의 SHA-256이 예상값과 다릅니다.'
    }
    $nodeSignature = Get-AuthenticodeSignature -FilePath $nodeExecutable
    if ($nodeSignature.Status -ne 'Valid' -or $nodeSignature.SignerCertificate.Subject -notmatch 'CN=OpenJS Foundation(?:,|$)') {
        throw "공식 Node.js 실행 파일 서명을 확인하지 못했습니다: $($nodeSignature.Status)"
    }
    $nodePayload = Join-Path $payloadApp "runtime\node-v$nodeRuntimeVersion-win-x64"
    New-Item -ItemType Directory -Path $nodePayload -Force | Out-Null
    Copy-Item -LiteralPath $nodeExecutable, $nodeLicense -Destination $nodePayload
    if ((Get-FileHash -LiteralPath (Join-Path $nodePayload 'node.exe') -Algorithm SHA256).Hash.ToLowerInvariant() -ne $nodeExecutableSha256 -or
        (Get-FileHash -LiteralPath (Join-Path $nodePayload 'LICENSE') -Algorithm SHA256).Hash.ToLowerInvariant() -ne $nodeLicenseSha256) {
        throw 'Windows payload의 Node.js 실행 파일 또는 라이선스가 검증된 배포본과 다릅니다.'
    }
} finally {
    if (Test-Path -LiteralPath $nodeTemp) { Remove-Item -LiteralPath $nodeTemp -Recurse -Force }
}
foreach ($directory in @("dist", "public", "poc\packages\engine", "seed")) {
    Copy-DirectoryContents -Source (Join-Path $repoRoot $directory) -Destination (Join-Path $payloadApp $directory)
}
foreach ($file in @("package.json", "package-lock.json", "LICENSE", "NOTICE")) {
    Copy-Item -LiteralPath (Join-Path $repoRoot $file) -Destination (Join-Path $payloadApp $file) -Force
}
$payloadLegal = Join-Path $payloadApp "docs\legal"
New-Item -ItemType Directory -Path $payloadLegal -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $repoRoot "docs\legal\dependency-licenses.md") -Destination $payloadLegal -Force

Write-Step "프로덕션 의존성 설치"
Push-Location $payloadApp
try { & $npmCommand.Source ci --omit=dev --ignore-scripts } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "프로덕션 의존성 설치 실패" }

Write-Step "실제 payload 라이선스 파일 검증"
$licenseVerifier = Join-Path $repoRoot "scripts\verify-license-payload.mjs"
& $nodeCommand.Source $licenseVerifier $repoRoot $payloadApp
if ($LASTEXITCODE -ne 0) { throw "Windows payload 라이선스 검증 실패" }

$portableRoot = Join-Path $OutputDir "portable\GugakSignage"
Copy-DirectoryContents -Source $payloadApp -Destination (Join-Path $portableRoot "app")
$portableInstaller = Join-Path $portableRoot "installer"
New-Item -ItemType Directory -Path $portableInstaller -Force | Out-Null
foreach ($file in @("install.ps1", "uninstall.ps1", "set-autostart.ps1", "GugakSignage.iss")) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $portableInstaller -Force
}
Copy-DirectoryContents -Source (Join-Path $PSScriptRoot "ops") -Destination (Join-Path $portableInstaller "ops")
$portableDocs = Join-Path $portableRoot "docs"
New-Item -ItemType Directory -Path $portableDocs -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $repoRoot "docs\install\README.md") -Destination $portableDocs -Force

$zipPath = Join-Path $OutputDir "GugakSignage-Portable-0.1.0.zip"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Write-Step "이식용 ZIP 생성"
Compress-Archive -Path (Join-Path $portableRoot "*") -DestinationPath $zipPath -CompressionLevel Optimal
$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -LiteralPath ($zipPath + ".sha256") -Value "$hash  $(Split-Path -Leaf $zipPath)" -Encoding ascii

$isccPath = $null
if (-not $SkipCompile) {
    $iscc = Get-Command "iscc.exe" -ErrorAction SilentlyContinue
    if ($iscc) {
        $isccPath = $iscc.Source
    } else {
        $programFilesX86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
        $candidates = @(
            (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
            (Join-Path $programFilesX86 "Inno Setup 6\ISCC.exe"),
            (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe")
        )
        foreach ($candidate in $candidates) {
            if ($candidate -and (Test-Path -LiteralPath $candidate)) {
                $isccPath = $candidate
                break
            }
        }
    }
    if (-not $isccPath) {
        Write-Warning "Inno Setup 6 ISCC.exe가 없어 .iss를 컴파일하지 않았습니다. PowerShell 설치 ZIP은 생성되었습니다."
    }
    if ($isccPath) {
        Write-Step "Inno Setup 컴파일"
        & $isccPath (Join-Path $PSScriptRoot "GugakSignage.iss")
        if ($LASTEXITCODE -ne 0) { throw "Inno Setup 컴파일 실패" }
    }
}

Write-Step "완료"
Write-Step "PowerShell 설치 ZIP: $zipPath"
Write-Step "SHA-256: $hash"
if ($isccPath) { Write-Step "Inno Setup: $(Join-Path $OutputDir 'inno')" }


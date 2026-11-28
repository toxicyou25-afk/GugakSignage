# SPDX-License-Identifier: Apache-2.0
param(
  [Parameter(Mandatory = $true)]
  [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$null = [System.IO.Directory]::CreateDirectory($OutputDirectory)

function New-TemporaryRsaKey {
  $parameters = [System.Security.Cryptography.CngKeyCreationParameters]::new()
  $parameters.Provider = [System.Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider
  $parameters.KeyCreationOptions = [System.Security.Cryptography.CngKeyCreationOptions]::None
  $keyLength = [BitConverter]::GetBytes([int]2048)
  $parameters.Parameters.Add(
    [System.Security.Cryptography.CngProperty]::new(
      'Length',
      $keyLength,
      [System.Security.Cryptography.CngPropertyOptions]::Persist
    )
  )
  $parameters.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::AllUsages
  $parameters.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::AllowExport -bor
    [System.Security.Cryptography.CngExportPolicies]::AllowPlaintextExport
  $keyName = 'GugakSignageTest-' + [Guid]::NewGuid().ToString('N')
  $key = [System.Security.Cryptography.CngKey]::Create(
    [System.Security.Cryptography.CngAlgorithm]::Rsa,
    $keyName,
    $parameters
  )
  return [System.Security.Cryptography.RSACng]::new($key)
}

function ConvertTo-Pem {
  param(
    [string]$Label,
    [byte[]]$Bytes
  )

  $encoded = [Convert]::ToBase64String($Bytes)
  $lines = [System.Collections.Generic.List[string]]::new()
  for ($offset = 0; $offset -lt $encoded.Length; $offset += 64) {
    $length = [Math]::Min(64, $encoded.Length - $offset)
    $lines.Add($encoded.Substring($offset, $length))
  }
  $newline = [Environment]::NewLine
  return '-----BEGIN ' + $Label + '-----' + $newline +
    [string]::Join($newline, $lines) + $newline +
    '-----END ' + $Label + '-----' + $newline
}

$notBefore = [DateTimeOffset]::UtcNow.AddMinutes(-5)
$notAfter = [DateTimeOffset]::UtcNow.AddDays(1)
$caKey = $null
$leafKey = $null
$caCertificate = $null
$leafCertificate = $null

try {
  $caKey = New-TemporaryRsaKey
  $leafKey = New-TemporaryRsaKey
  $caRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=GugakSignage Temporary Test CA',
    $caKey,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $caRequest.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true)
  ) | Out-Null
  $caKeyUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign
  $caRequest.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($caKeyUsage, $true)
  ) | Out-Null
  $caCertificate = $caRequest.CreateSelfSigned($notBefore, $notAfter)

  $leafRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=localhost',
    $leafKey,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $leafRequest.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true)
  ) | Out-Null
  $leafKeyUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature -bor
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment
  $leafRequest.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($leafKeyUsage, $true)
  ) | Out-Null
  $extendedUsage = [System.Security.Cryptography.OidCollection]::new()
  $extendedUsage.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1')) | Out-Null
  $leafRequest.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($extendedUsage, $true)
  ) | Out-Null
  $subjectAltName = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $subjectAltName.AddIpAddress([System.Net.IPAddress]::Parse('127.0.0.1'))
  $subjectAltName.AddDnsName('localhost')
  $leafRequest.CertificateExtensions.Add($subjectAltName.Build()) | Out-Null

  $serial = [byte[]]::new(16)
  $random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $random.GetBytes($serial)
  } finally {
    $random.Dispose()
  }
  $serial[0] = $serial[0] -band 0x7f
  $leafCertificate = $leafRequest.Create($caCertificate, $notBefore, $notAfter, $serial)
  $leafPrivateKey = $leafKey.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
  $utf8 = [System.Text.UTF8Encoding]::new($false)
  [System.IO.File]::WriteAllText(
    (Join-Path $OutputDirectory 'ca.pem'),
    (ConvertTo-Pem 'CERTIFICATE' $caCertificate.RawData),
    $utf8
  )
  [System.IO.File]::WriteAllText(
    (Join-Path $OutputDirectory 'manager.pem'),
    (ConvertTo-Pem 'CERTIFICATE' $leafCertificate.RawData),
    $utf8
  )
  [System.IO.File]::WriteAllText(
    (Join-Path $OutputDirectory 'manager-key.pem'),
    (ConvertTo-Pem 'PRIVATE KEY' $leafPrivateKey),
    $utf8
  )
} finally {
  if ($leafCertificate) { $leafCertificate.Dispose() }
  if ($caCertificate) { $caCertificate.Dispose() }
  if ($leafKey) {
    $leafKey.Key.Delete()
    $leafKey.Dispose()
  }
  if ($caKey) {
    $caKey.Key.Delete()
    $caKey.Dispose()
  }
}


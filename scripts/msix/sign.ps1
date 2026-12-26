<#
.SYNOPSIS
Signs a test package with a certificate made for this one run.

.DESCRIPTION
Nothing is added to any certificate store, and the private key is deleted as soon
as the package is signed. The public certificate is written beside the package: a
test machine must trust it before Windows will install the package. The Store
signs its own copy, so this signature never reaches a user.
#>
param(
  [Parameter(Mandatory = $true)][string]$Package,
  [Parameter(Mandatory = $true)][string]$Publisher,
  [Parameter(Mandatory = $true)][string]$SignTool,
  [Parameter(Mandatory = $true)][string]$Certificate
)
$ErrorActionPreference = "Stop"

$key = [System.Security.Cryptography.RSA]::Create(3072)
$request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  $Publisher, $key,
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
# Code signing only, and not a certificate authority: trusting it trusts nothing else.
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
$usage = [System.Security.Cryptography.OidCollection]::new()
[void]$usage.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $true))
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true))
$now = [DateTimeOffset]::UtcNow
$cert = $request.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(30))

$pfx = Join-Path ([System.IO.Path]::GetTempPath()) ("talaris-test-" + [guid]::NewGuid().ToString("N") + ".pfx")
try {
  [System.IO.File]::WriteAllBytes($pfx, $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx))
  [System.IO.File]::WriteAllBytes($Certificate, $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  & $SignTool sign /q /fd SHA256 /f $pfx $Package
  if ($LASTEXITCODE -ne 0) { throw "SignTool could not sign $Package." }
}
finally {
  if (Test-Path -LiteralPath $pfx) { Remove-Item -Force -LiteralPath $pfx }
}

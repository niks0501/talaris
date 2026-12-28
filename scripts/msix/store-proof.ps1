# Writes what Windows reports about the installed Talaris, for the release
# record. It reads only and needs no administrator.
param(
  [Parameter(Mandatory)] [string] $IdentityName,
  [Parameter(Mandatory)] [string] $Out
)
$ErrorActionPreference = "Stop"
$found = @(Get-AppxPackage -Name $IdentityName)
if ($found.Count -ne 1) { throw "Expected one installed package named $IdentityName, found $($found.Count)." }
$package = $found[0]
[ordered]@{
  name              = $package.Name
  publisher         = $package.Publisher
  version           = "$($package.Version)"
  packageFamilyName = $package.PackageFamilyName
  # Who signed the package, not how or by whom it was acquired.
  signatureKind     = "$($package.SignatureKind)"
} | ConvertTo-Json | Set-Content -LiteralPath $Out -Encoding ascii
Get-Content -LiteralPath $Out

**This is an unsigned alpha test build for technical testers. It is not the released Talaris, and it is not on the Microsoft Store.**

Talaris {{version}}, shown by Windows as **Talaris Preview** {{windows}}. Built from commit `{{commit}}`.

## Download

| File | Size | SHA-256 |
| --- | --- | --- |
| `{{file}}` | {{size}} | `{{sha256}}` |

## Before you install

- **Use made-up interviews only.** Never put a real participant's recording in a test build.
- Windows cannot tell who published an unsigned package. Matching the SHA-256 shows the file arrived whole, not who made it.
- Installing needs an administrator, and can affect every user of the PC.
- Talaris Preview has access to your desktop. It is not sandboxed.
- If you tried an earlier test build, save any recording and close it first. Opening a newer one can repair or encrypt the older test files.
- **Uninstalling deletes its interviews, settings and speech files.** A recovery key cannot bring deleted interviews back. Never force an uninstall or a downgrade.

## Install

Windows 11, 64-bit. Check the file first, in the folder you downloaded it to:

```powershell
(Get-FileHash .\{{file}} -Algorithm SHA256).Hash -eq "{{sha256}}"
```

Only if that answers `True`, run this in PowerShell **as administrator**:

```powershell
Add-AppxPackage -Path .\{{file}} -AllowUnsigned
```

A newer alpha installed the same way keeps your test data. Talaris does not update itself.

## Speech files

The package carries no speech model. Download them in your browser, then add them in Talaris. Recording works before that.

{{models}}

## Changes

{{changes}}

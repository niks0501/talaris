# Windows package (MSIX)

`package.mjs` builds the Windows 11 x64 package that the Microsoft Store takes.
It needs no account and uploads nothing.

```
cd apps/desktop
npm ci
cd ../..
node scripts/msix/package.mjs --sign
```

You need what the [build](../../README.md#build) needs, the Windows SDK, and about
7 GB of free disk. The result is in `target/msix/`:

| File | What |
| --- | --- |
| `Talaris_<version>_x64.msix` | The package |
| `Talaris_<version>_x64.appxsym` | Debug symbols, for reading crash reports |
| `Talaris_<version>_x64.report.json` | Commit, sizes and SHA-256 of the package, symbols and every file in it |
| `Talaris_<version>_x64.cer` | With `--sign`, the throwaway certificate the package is signed with |

`--download-dir <dir>` keeps the downloads for the next run. `--skip-build` packs
again from the last build.

## Identity

Without options the package is `Talaris.LocalTest` from `CN=Talaris Local Test`:
a disposable identity that reserves no name. `--identity-name`, `--publisher` and
`--publisher-display-name` take the values the Store gives a reserved app. The
Store signs what is submitted to it, so a submitted package needs no `--sign`.

The version comes from `tauri.conf.json`, `src-tauri/Cargo.toml` and
`package.json`, which must agree. Its first part is 1 or more and the package adds
a fourth part of zero, as the Store requires.

## What stops a build

Every download is pinned by SHA-256 in [release-inputs.json](../release-inputs.json),
which also lists each file the package may hold and the licence notices it must
travel with. No package is made when:

- a download or a shipped model or notice differs from its pin;
- a file is not listed, a listed one is absent, or its notice is;
- a program needs a DLL that is neither part of Windows 11 nor beside it;
- a Rust or npm dependency has a licence outside those in `licences.mjs`, or ships
  no licence text and is not named in `notices.mjs`;
- the versions differ.

To change an input, change its address and SHA-256 together, and read the new
file's licence.

## Capabilities the Store asks about

- `runFullTrust`: Talaris is a desktop program. It puts an icon in the tray,
  registers global shortcuts, records through the Windows audio interface, keeps
  interview files under the user's profile, and starts its own local speech
  programs. It does not ask for administrator rights.
- `microphone`: to record the interview the user starts.

## Where an installed package keeps files

Windows keeps what a packaged app writes under `%LOCALAPPDATA%` in the package's
own folder, `%LOCALAPPDATA%\Packages\<package>\LocalCache\Local\Talaris`, unless
the folder was already there. **Uninstalling the package deletes that folder, the
interviews in it included.** Upgrading keeps it.

## Proving an install

`verify-install.ps1` installs a signed package, transcribes with it, upgrades it
and removes it. It needs administrator rights and changes the machine, so it runs
only in the **Release build** workflow, on a hosted runner that is thrown away.
That proves a Windows Server machine, not a freshly set up Windows 11 PC.

Start the workflow by hand to keep the built package as an artifact.

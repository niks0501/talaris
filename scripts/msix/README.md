# Windows package (MSIX)

`package.mjs` builds the Windows 11 x64 package that the Microsoft Store takes.
It needs no account and uploads nothing.

```
cd apps/desktop
npm ci
cd ../..
node scripts/msix/package.mjs
```

You need what the [build](../../README.md#build) needs, the Windows SDK, and about
7 GB of free disk. The result is in `target/msix/`:

| File | What |
| --- | --- |
| `Talaris_<version>_x64.msix` | The package |
| `Talaris_<version>_x64.appxsym` | Debug symbols, for reading crash reports |
| `Talaris_<version>_x64.report.json` | Commit, sizes and SHA-256 of the package, symbols and every file in it |

`--download-dir <dir>` keeps the downloads for the next run.
`--upgrade-fixture` also writes the same files one version up to
`target/msix/upgrade/`, for trying an upgrade with the test identity.

## Identity

Without options the package is `Talaris.LocalTest` from `CN=Talaris Local Test`:
a disposable identity that reserves no name. `--identity-name`, `--publisher` and
`--publisher-display-name` take the values the Store gives a reserved app. The
Store signs what is submitted to it, so nothing here signs a package or needs a
certificate. Windows installs the unsigned test package only from an
administrator prompt, with `Add-AppxPackage -AllowUnsigned`. The publisher that
allows this is accepted only with the name `Talaris.LocalTest`, whose package
keeps to its own folder and ignores `TALARIS_DATA_DIR`.

The version comes from `tauri.conf.json`, `src-tauri/Cargo.toml` and
`package.json`, which must agree. Its first part is 1 or more and the package adds
a fourth part of zero, as the Store requires. [release-notes.md](release-notes.md)
needs a section for that version; the report carries it.

## What stops a build

Every download is pinned by SHA-256 in [release-inputs.json](../release-inputs.json),
which also lists each file the package may hold and the licence notices it must
travel with. No package is made when:

- a download or a shipped model or notice differs from its pin;
- a file is not listed, a listed one is absent, or its notice is;
- a program needs a DLL that is neither part of Windows 11 nor beside it;
- a Rust or npm dependency has a licence outside those in `licences.mjs`, or ships
  no licence text and is not named in `notices.mjs`;
- the versions differ, or the release notes say nothing about the version;
- the source of a part under the Mozilla Public License cannot be downloaded, or
  is not the version built in.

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
the folder was already there. The test identity uses a folder named
`Talaris.LocalTest` instead of `Talaris`, so trying it never opens your
interviews. **Uninstalling the package deletes that folder, the
interviews in it included.** Upgrading keeps it.

## Proving an install

`verify-install.ps1` installs the unsigned package, transcribes with it, upgrades it
and removes it. It needs administrator rights and changes the machine, so it runs
only in the **Release build** workflow, on a hosted runner that is thrown away.
That proves a Windows Server machine, not a freshly set up Windows 11 PC.
It records the installed size and the disk each install takes, at its peak and
afterwards. The disk figures are observed estimates: they are sampled from the
whole drive, so other writes count in them and a short peak can be missed. The
later version differs only in its number.

Start the workflow by hand to keep the built package as an artifact.

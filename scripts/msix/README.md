# Windows package (MSIX)

`package.mjs` builds the Windows 11 x64 package that the Microsoft Store takes.
It needs no account and uploads nothing.

The package carries the speech engine and the speaker files but no speech model.
The people who install it add the models under **Speech files**.

You need the [build prerequisites](../../CONTRIBUTING.md#build), the Windows SDK and
about 7 GB of free disk for the build. See the [release workflow](../../.github/workflows/release.yml)
for the build commands and [package.mjs](package.mjs) for options and outputs.

## Identity

Without options the package is `Talaris.LocalTest` from `CN=Talaris Local Test`:
a disposable identity that reserves no name. `--identity-name`, `--publisher` and
`--publisher-display-name` take the values the Store gives a reserved app. The
Store signs what is submitted to it, so nothing here signs a package or needs a
certificate. Windows installs the unsigned test package only from an
administrator prompt, with `Add-AppxPackage -AllowUnsigned`. The publisher that
allows this is accepted only with the name `Talaris.LocalTest`, whose package
keeps to its own folder and ignores `TALARIS_DATA_DIR`.

The Store requires a major version of at least 1 and a fourth part of zero.
`--preview-version X.Y.Z.N`, where X.Y.Z is the version in the source and N is 1
to 65535, makes a numbered preview that Windows names **Talaris Preview**. It is
accepted only with the test identity and publisher above, so it is never a Store
package.

The package report includes the matching [release notes](release-notes.md).

## Publishing an alpha

The **Alpha release** workflow publishes one unsigned preview as a GitHub
pre-release, never as Latest. Nothing publishes on a merge or a schedule. In
Actions, run it from `main` and give:

- **commit**: all 40 characters of a commit on `main`. **CI** and **Release
  build** must have passed for its push, it must be no older than preview
  packaging, and `.github/workflows` must not have changed since (GitHub refuses
  the workflow a tag on such a commit).
- **version**: `X.Y.Z-alpha.N`, where X.Y.Z is the version in that commit and N is
  1 to 65535. It must be higher than every alpha before it. Windows shows
  `X.Y.Z.N`.
- **publish**: leave unticked to run every check and publish nothing.

It builds the package, installs, upgrades and removes it on a hosted runner, and
also upgrades to it from the last published alpha when there is one. Only then
does a separate job make a draft, compare what GitHub holds byte for byte, create
the tag `vX.Y.Z-alpha.N` and show the pre-release, with the notes from
[alpha-notes.md](alpha-notes.md).

A rerun is refused: start a new run. So is a run that `main` has moved past,
checked at the start and again before publishing: nothing should merge while a
run is under way. If publishing stops partway, the error names
the draft or tag left behind. Nothing is deleted or overwritten, so look before
asking again, with a higher number if the tag exists. A tag `vX.Y.Z` marks that
version as released: it takes no more alphas.

## What stops a build

[checks.mjs](checks.mjs) checks versions and DLLs. It verifies files and SHA-256 pins against
the [release inputs](../release-inputs.json). See [licences.mjs](licences.mjs)
and [notices.mjs](notices.mjs) for dependency rules. The build must be able to
download the exact source of each part under the Mozilla Public License 2.0.

To change an input, change its address and SHA-256 together, and read the new
file's licence.

## Publishing a stable release

The **Stable release** workflow builds the Store package and sends the one you
choose to the Store. **Stable certification** publishes the matching GitHub
release once the Store serves it. [STABLE.md](STABLE.md) walks through it.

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

`verify-install.ps1` installs the unsigned package, checks that it came with no
speech model, refuses damaged ones, adds the pinned ones that
[fetch-models.mjs](fetch-models.mjs) downloads, transcribes with its programs
blocked from the network, upgrades it and removes it. It needs administrator rights and changes the machine, so it runs
only in the **Release build** and **Alpha release** workflows, on hosted runners
that are thrown away.
That proves a Windows Server machine, not a freshly set up Windows 11 PC.
It records the installed size and the disk each install takes, at its peak and
afterwards. The disk figures are observed estimates: they are sampled from the
whole drive, so other writes count in them and a short peak can be missed. The
later version differs only in its number.

Start the workflow by hand to keep the built package as an artifact.

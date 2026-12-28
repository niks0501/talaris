# Publishing a stable release

Talaris ships through the Microsoft Store. The GitHub release of the same
version holds the source, the notes and a Store link, and no installer.

## Automatic or manual?

- **Checks run by themselves** on every pull request and every push to `main`
  (**CI** and **Release build**). Nothing is published by them.
- **A release is started by hand**, with the **Stable release** workflow.
  Microsoft certifies and serves a submission on its own schedule, and a public
  submission needs a person, so a merge or tag that published by itself would
  announce a version nobody can get yet.

Both the Store package and the GitHub release come from one commit on `main`.
The Store goes first; GitHub follows once a Store install is on record.

```text
merge to main -> checks pass -> candidate -> Partner Center -> certified and released
   -> install from the Store -> release record merged -> promote -> GitHub Latest
```

Every run is a rehearsal unless **live** is ticked. A rehearsal writes nothing
and keeps nothing.

## Once, before the first release

1. **Publisher.** A verified Microsoft Store developer account, and the Talaris
   name reserved. Partner Center shows three values under **Product identity**.
2. **Key.** Built packages wait in a workflow artifact, which anyone signed in to
   GitHub can download from a public repository, so they are encrypted. Make the
   key pair outside the repository and keep the private half, with a backup:

   ```powershell
   node scripts/msix/stable.mjs keygen $HOME\talaris-release-key
   ```

3. **Repository variables** (Settings, Secrets and variables, Actions,
   Variables). None is a secret.

   | Variable | Value |
   | --- | --- |
   | `STORE_IDENTITY_NAME` | Package/Identity/Name |
   | `STORE_PUBLISHER` | Package/Identity/Publisher, `CN=…` |
   | `STORE_PUBLISHER_DISPLAY_NAME` | Publisher display name |
   | `STORE_CANDIDATE_KEY` | all of `candidate-public.pem` |

4. **Environment** named `stable-release` (Settings, Environments), with all of:
   - a required reviewer. With a single maintainer, leave **Prevent self-review**
     off, or nobody can approve;
   - **Allow administrators to bypass** off;
   - deployment branches limited to the one branch `main`.

   Promotion is refused while any of these is missing.

## Each release

### 1. Choose the version

In a pull request, set the same `X.Y.Z` in `apps/desktop/package.json`,
`apps/desktop/src-tauri/Cargo.toml` and
`apps/desktop/src-tauri/tauri.conf.json` (with `Cargo.lock`), and give it a
section in [release-notes.md](release-notes.md). Merge it and let **CI** and
**Release build** pass on `main`. Copy the merge commit's 40 characters.

### 2. Build the candidate

In Actions, run **Stable release** from `main`: step **candidate**, the commit and
the version. Rehearse first, then run it again with **live** ticked.

One version is built once. To retry anything later, download the same candidate
again. If the package itself must change, raise the version. The artifact is kept
for 90 days.

Download it and open it, from a clone of the repository into a private folder
outside it:

```powershell
$release = "$HOME\talaris-release\X.Y.Z"
gh run download <run-id> --dir "$release\download"
node scripts/msix/stable.mjs open (Get-ChildItem "$release\download" -Recurse -Filter *.candidate).FullName "$HOME\talaris-release-key\candidate-private.pem" "$release\opened"
```

`opened` holds the `.msixupload` for Partner Center, with its symbols.

### 3. Submit to the Store

In Partner Center, upload the `.msixupload`, review the submission and submit it
with **Don't publish this submission until I select Publish now**. Note the
submission ID and the product's Store ID. After certification, select **Publish
now** when you decide to launch.

Before the first public submission, prove a private baseline and a higher private
upgrade with a private audience. Those versions are never promoted. A public
submission cannot go back to a private audience.

### 4. Record the Store install

On a Windows 11 PC, install Talaris from the Store, check that it opens, and run
this from a copy of this folder:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\msix\store-proof.ps1 -IdentityName <STORE_IDENTITY_NAME> -Out proof.json
```

Copy `proof.json` into the release folder if that was another PC. Then, in the
clone:

```powershell
node scripts/msix/stable.mjs record "$release\opened" "$release\proof.json" <store-id> <submission-id> <candidate-run-id> <market>
```

`<market>` is the two-letter market of the install, such as `PH`. The command
writes `release-records/vX.Y.Z.json`. Open a pull request with only that file,
read it against Partner Center, and merge it. A web page that answers is not
proof; an install the Store signed is.

### 5. Promote

Run **Stable release** from `main`: step **promote**, the same commit and
version. The rehearsal runs every check and shows the notes. Then run it with
**live** ticked and approve the `stable-release` deployment.

The workflow makes a draft, creates the tag `vX.Y.Z` on the commit and publishes
the release as Latest. It attaches no file.

Then point the website at the Store: set `storeUrl` in
`apps/site/src/settings.ts` in a pull request.

**Between building a candidate and promoting it, merge no change to
`.github/workflows`.** GitHub would refuse the run a tag on the older commit. If
one was merged, revert it until the release is out.

## When something stops

| What you see | What to do |
| --- | --- |
| A check refuses the request | Read the reason, fix that, start a new run. A rerun is refused |
| Certification fails | Fix, raise the version and build a new candidate |
| Promotion stopped partway | Run the same promotion again. It does only the missing step |
| A tag or release differs | Nothing is moved or replaced. Look at it by hand, or raise the version |
| The candidate artifact expired | Promotion can no longer be checked against it. Raise the version |

## What is and is not proven

The workflow checks that the record names the commit, version, identity, notes
and the package its own run built, and that it reached `main` through a pull
request. It holds no Store sign-in, so it cannot ask Microsoft what the Store
serves: the install and the submission ID are what the person who merged the
record says. The Store signs the package again, so its bytes differ from the
upload.

An installer downloaded from GitHub would need its own signing and update design
first. The unsigned [alpha](README.md#publishing-an-alpha) builds are never part
of a stable release.

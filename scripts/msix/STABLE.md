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
and keeps nothing, and checks less than the live run:

- a **candidate** rehearsal does not check the Store identity, the key or whether
  the version was built before;
- a **promote** rehearsal cannot see a draft release, which only a token that may
  write can;
- a pull request's trial builds, seals with a throwaway key, prints sample notes
  and says whether the `stable-release` environment is protected. It checks no
  commit, Store value or release record.

## Once, before the first release

1. **Publisher.** A verified Microsoft Store developer account, and the Talaris
   name reserved. Partner Center shows these values under **Product identity**.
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
   | `STORE_PRODUCT_ID` | Store ID, 12 characters starting with 9 |

4. **Environment** named `stable-release` (Settings, Environments), with all of:
   - a required reviewer. With a single maintainer, leave **Prevent self-review**
     off, or nobody can approve;
   - **Allow administrators to bypass** off;
   - deployment branches limited to the one branch `main`.

   Promotion is refused while any of these is missing.

5. **Retention** (Settings, Actions, General): keep artifacts and logs for 90
   days. A version's earlier build is found in that history.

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

One version is built once, within 80 days of the commit that set it. To retry
anything later, download the same candidate again. If the package itself must change, raise the version. The artifact is kept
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
upgrade with a private audience. The baseline is never promoted. Submit the
tested upgrade to the public unchanged, launch it free in the Philippines, then
promote that version. A public submission cannot go back to a private audience.

### 4. Record the public install

After **Publish now**, on a Windows 11 PC in the Philippines signed in with an
account outside the private audience, get Talaris free from its public Store
page and check that it opens. From the root of a clone:

```powershell
$release = "$HOME\talaris-release\X.Y.Z"
New-Item -ItemType Directory -Force $release | Out-Null
powershell -ExecutionPolicy Bypass -File scripts\msix\store-proof.ps1 -IdentityName <STORE_IDENTITY_NAME> -Out "$release\proof.json"
```

If that was another PC, copy `proof.json` into the release folder. Then, in the
clone that holds it:

```powershell
node scripts/msix/stable.mjs record "$release\opened" "$release\proof.json" --product-id <store-id> --submission-id <submission-id> --run-id <candidate-run-id> --market PH --audience public --price free --availability published
```

`--market`, `--audience`, `--price` and `--availability` state what you saw. Do
not write them for a private or held submission. The command writes
`release-records/vX.Y.Z.json`. Open a pull request with only that file, read it
against Partner Center, and merge it. A web page that answers is not proof, and a
Store signature alone is not either: a private install has one too.

### 5. Promote

Run **Stable release** from `main`: step **promote**, the same commit and
version. The rehearsal checks the request and the record and shows the notes, but
cannot see a draft an earlier attempt left. Then run it with **live** ticked and
approve the `stable-release` deployment.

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

The workflow checks that the record names the commit and its passing checks, the
version, identity, product, notes and the package its own run built, and that it
reached `main` through a pull request. It holds no Store sign-in, so it cannot ask
Microsoft what the Store serves: the submission ID, market, audience, price and
availability are what the person who merged the record says. The Store signs the
package again, so its bytes differ from the upload.

An installer downloaded from GitHub would need its own signing and update design
first. The unsigned [alpha](README.md#publishing-an-alpha) builds are never part
of a stable release.

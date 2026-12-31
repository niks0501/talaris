# Publishing a stable release

Talaris ships through the Microsoft Store. The GitHub release of the same
version holds the source, the notes and a Store link, and no installer.

## Automatic or manual?

- **Checks run by themselves** on every pull request and every push to `main`
  (**CI** and **Release build**). Nothing is published by them.
- **A release is started by hand**, with **Run workflow** on the **Stable
  release** workflow from `main`. No push, merge, tag or schedule builds a Store
  package or submits one. You choose the commit and version, and later which
  built candidate is submitted.
- **After you submit an update, GitHub follows by itself.** **Stable
  certification** checks twice an hour and, once the Store reports that
  submission published, tags the commit and publishes the GitHub release. It
  never starts a build or a submission.

Both the Store package and the GitHub release come from one commit on `main`.
The Store goes first.

## Shipping an update

1. Merge a pull request that sets the new version and its release notes
   ([Choose the version](#1-choose-the-version)). Wait for **CI** and **Release
   build** to pass on `main`, and copy the commit's 40 characters.
2. Actions, **Stable release**, **Run workflow** on `main`: step **candidate**,
   the commit, the version, **live** ticked. Note the run's ID: the digits after
   `/actions/runs/` in its address, not its `#` number.
3. Run it again: step **submit**, the same commit and version, that ID in
   **candidate**, **live** ticked.
4. For the first update sent this way, select **Publish now** in Partner Center
   once it is certified. Later updates need nothing more.

The submit step makes a submission through Microsoft's
[submission API](https://learn.microsoft.com/windows/uwp/monetize/manage-app-submissions),
uploads the package, sets the en-us release notes from
[release-notes.md](release-notes.md) (1500 characters at most) and commits the
submission. It leaves the price and markets as they are, and commits nothing if
they would change or the price is not Free.

Leave **live** unticked to rehearse a step. A rehearsal writes nothing and keeps
nothing, and checks less than the live run:

- a **candidate** rehearsal does not check the Store identity, the key or whether
  the version was built before;
- a **submit** rehearsal checks the chosen candidate run, but does not open the
  package or sign in to the Store;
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

   The submit step also signs its record of a submission with the private half,
   and nothing trusts a record it cannot check. Do not replace the pair while a
   submission is waiting, and after replacing it the next update waits for
   **Publish now** once more.

3. **Repository variables** (Settings, Secrets and variables, Actions,
   Variables). None is a secret.

   | Variable | Value |
   | --- | --- |
   | `STORE_IDENTITY_NAME` | Package/Identity/Name |
   | `STORE_PUBLISHER` | Package/Identity/Publisher, `CN=…` |
   | `STORE_PUBLISHER_DISPLAY_NAME` | Publisher display name |
   | `STORE_CANDIDATE_KEY` | all of `candidate-public.pem` |
   | `STORE_PRODUCT_ID` | Store ID, 12 characters starting with 9 |

4. **Environment** named `stable-release` (Settings, Environments), with:
   - deployment branches limited to the one branch `main`;
   - **Allow administrators to bypass** off;
   - no required reviewer: you start each submission yourself;
   - the variables `STORE_TENANT_ID` and `STORE_CLIENT_ID`;
   - the secret `STORE_CANDIDATE_PRIVATE_KEY`, all of `candidate-private.pem`:

     ```powershell
     Get-Content -Raw $HOME\talaris-release-key\candidate-private.pem | gh secret set STORE_CANDIDATE_PRIVATE_KEY --env stable-release
     ```

   Submitting and promoting are refused while the branch or bypass rule is
   missing.

5. **Store sign-in.** It uses no password or client secret. In Microsoft Entra,
   register an application and give it a federated credential for GitHub Actions:
   this repository, entity type **Environment**, `stable-release`. The credential's
   subject must be the one GitHub issues. A repository with immutable subjects adds
   IDs to it, as in `repo:OWNER@OWNER-ID/REPOSITORY@REPOSITORY-ID:environment:stable-release`;
   `gh api repos/OWNER/REPOSITORY/actions/oidc/customization/sub` says which. In Partner
   Center, add that application to the account's users with the **Manager** role.
   Its tenant ID and client ID are the two environment variables above.

6. **Retention** (Settings, Actions, General): keep artifacts and logs for 90
   days. A version's earlier build is found in that history.

The first public release is still [made by hand](#releasing-by-hand), because
the workflow only updates a product the Store already serves.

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
anything later, use the same candidate again. If the package itself must change,
raise the version. The artifact is kept for 90 days.

**No change to `.github/workflows` may reach `main` between building a candidate
and its GitHub release.** GitHub would refuse the workflow a tag on the older
commit. If one was merged, revert it until the release is out.

### 3. Submit it

Run **Stable release** from `main`: step **submit**, the same commit and version,
the candidate run's ID, **live** ticked. Do not edit the submission in Partner
Center, and leave no other submission open there: the workflow changes nothing
while one it did not make is pending.

The run leaves a draft GitHub release that only maintainers see. **Stable
certification** publishes it when the Store reports the submission published; to
check sooner, run that workflow from `main`. If certification fails, that run
fails and says so, and nothing is published.

## Releasing by hand

For the first public release, or a package submitted in Partner Center.

### Submit in Partner Center

Download the candidate and open it, from a clone of the repository into a private folder
outside it:

```powershell
$release = "$HOME\talaris-release\X.Y.Z"
gh run download <run-id> --dir "$release\download"
node scripts/msix/stable.mjs open (Get-ChildItem "$release\download" -Recurse -Filter *.candidate).FullName "$HOME\talaris-release-key\candidate-private.pem" "$release\opened"
```

`opened` holds the `.msixupload` for Partner Center, with its symbols.

In Partner Center, upload the `.msixupload`, review the submission and submit it
with **Don't publish this submission until I select Publish now**. Note the
submission ID and the product's Store ID. After certification, select **Publish
now** when you decide to launch.

Before the first public submission, prove a private baseline and a higher private
upgrade with a private audience. The baseline is never promoted. Submit the
tested upgrade to the public unchanged, launch it free in the Philippines, then
promote that version. A public submission cannot go back to a private audience.

### Record the public install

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

### Promote

Run **Stable release** from `main`: step **promote**, the same commit and
version. The rehearsal checks the request and the record and shows the notes, but
cannot see a draft an earlier attempt left. Then run it with **live** ticked.

The workflow makes a draft, creates the tag `vX.Y.Z` on the commit and publishes
the release as Latest. It attaches no file.

Then point the website at the Store: set `storeUrl` in
`apps/site/src/settings.ts` in a pull request.

## When something stops

| What you see | What to do |
| --- | --- |
| A check refuses the request | Read the reason, fix that, start a new run. A rerun is refused |
| Submit stopped partway | Start a new submit run with the same inputs. It replaces only a submission it made and had not sent for certification |
| Partner Center holds a submission the workflow did not make | Never send it for certification unless you know who made it and what it holds. Finish your own, or delete it there, then submit again |
| The same, after a submit run stopped right after making its submission | The draft GitHub release's hidden line reads `"submission":null` and the pending submission is an unchanged copy of the published one. Neither proves the run made it: a draft opened by hand at that moment looks the same. Delete it, then submit again, only once everyone who can use Partner Center confirms they did not open it. If you cannot tell, leave it untouched |
| It is unknown whether the Store committed the submission | Open it in Partner Center. If certification has started, **Stable certification** follows it. If not, submit again |
| The submit step did not sign a release's hidden line | The line was edited, or the key pair replaced. Look at the release and Partner Center by hand, and delete the draft release once you know its submission is finished with |
| The Store did not commit the submission | Look at it in Partner Center before any new run |
| The price or markets would change | Delete that submission in Partner Center and check the product's pricing |
| Certification fails | Fix, raise the version and build a new candidate |
| A submission was deleted or cancelled | Stable certification says so once. Submit again |
| Published in the Store but not on GitHub | Run **Stable certification**. It does only the missing step |
| Promotion stopped partway | Run the same promotion again. It does only the missing step |
| A tag or release differs | Nothing is moved or replaced. Look at it by hand, or raise the version |
| The candidate artifact expired | It can no longer be submitted or checked. Raise the version |

## What is and is not proven

For a submitted update, the workflow opens the chosen candidate and holds it to
its run, commit, version, identity, package and notes, then asks the Store itself
whether that submission is published. It does not install it from the Store.

For a hand-made release, the workflow checks that the record names the commit and
its passing checks, the version, identity, product, notes and the package its own
run built, and that it reached `main` through a pull request. Promotion holds no
Store sign-in: the submission ID, market, audience, price and availability are
what the person who merged the record says.

The Store signs the package again, so its bytes differ from the upload.

An installer downloaded from GitHub would need its own signing and update design
first. The unsigned [alpha](README.md#publishing-an-alpha) builds are never part
of a stable release.

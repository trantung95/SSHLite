# Release channels

Every version goes to **both** extension stores on the same day, with the **same `.vsix` file**. A version that is only in one store leaves the users of the other store on old bugs.

| Channel | Who installs from it | Address | On every version |
|---|---|---|---|
| Visual Studio Marketplace | VS Code | <https://marketplace.visualstudio.com/items?itemName=hybr8.ssh-lite> | **Yes** |
| Open VSX (registry of the Eclipse Foundation) | VSCodium, Windsurf, Cursor and other editors built on VS Code | <https://open-vsx.org/extension/hybr8/ssh-lite> | **Yes** |
| GitHub `master` | README images and `docs/guide/` are served from here | <https://github.com/trantung95/SSHLite> | **Yes, push before the upload** |
| Extension Show and Tell | Extension authors and VS Code users | <https://github.com/microsoft/vscode-discussions/discussions/categories/extension-show-and-tell> | No. One post; comment there only for a large feature |
| awesome-vscode list | Readers of the list (29,000 stars) | <https://github.com/viatsko/awesome-vscode> | No. One entry. The owner closes the pull requests and adds entries by hand in batches, last on 2026-06-21, and removes entries with little use |
| dev.to article | Developers | Text: `docs/marketing/remote-ssh-on-small-servers.md` | No. Correct it when a statement stops being true |

State on 2026-12-30: the one-time setup is complete for both stores. 1.0.13 was the first version published by the workflow; both stores serve the same file (sha256 `213a70d9...`).

## Release steps

A release needs a browser only, so it can be started from any computer or phone. No access token is stored anywhere: both stores check that the request comes from this repository, from `.github/workflows/release.yml` and from the environment `release` ("trusted publishing").

1. Do the version bump of `AGENTS.md` ("Version Bump - All Locations"), run the tests, commit and push to `master`. Wait until the "CI" run of that commit is green; it has the tests against real servers.
2. Open <https://github.com/trantung95/SSHLite/actions/workflows/release.yml>, choose **Run workflow**, tick **Publish to the stores** and start it. Leave both stores ticked. **Commit to release** may stay empty: the run then takes the newest commit of `master` at that moment and keeps it, also when `master` moves on.
3. When the package is built, check the version and commit in the title and summary of the run, then approve the environment `release` (**Review deployments**).
4. Check that both stores show the new version. Each may need some minutes to check the package:
   ```bash
   npx vsce show hybr8.ssh-lite
   npx ovsx show hybr8.ssh-lite
   ```

The release is done when step 4 shows the same version twice.

- **Trial run**: start it without **Publish to the stores**. It tests and builds, and the package is under **Artifacts** of the run. Nothing is published.
- **Release an older commit**, for example when other sessions have already merged new code: put its full hash of 40 characters in **Commit to release** (find the commit by its message in the [list of commits](https://github.com/trantung95/SSHLite/commits/master) and use the copy button next to it; GitHub cannot fill a selection list with commits). It must be on `master`. Leave **Use workflow from** on `master`, because the upload jobs run from there only. The page of the run shows the newest commit of `master`; the title shows the hash and the summary shows the hash and message of the one that is released.
- **A test failed that has nothing to do with the change**: choose **Re-run failed jobs** on the same run. It keeps the commit; a new run takes the newest one.
- **One store failed**: choose **Re-run failed jobs**, or fix the cause and start the workflow again with the same version. A store that already has the version is skipped.
- **A store refuses the package itself**: release a **new** version to both. Neither store accepts the same number again.

### What the workflow does

| Job | Work | May publish |
|---|---|---|
| `package` | Takes the chosen commit, `scripts/check-release.js` (release notes exist, version is new), all unit tests, one `.vsix`, check of its files | No |
| `marketplace`, `open-vsx` | Upload that same `.vsix`. They run no code of this repository | Yes, after the approval, from `master` only |

Dependencies are installed with `npm ci --ignore-scripts`. Do not remove the option: without it `ssh2` and `cpu-features` are compiled for the Node.js of the build machine. VS Code cannot load those files (checked 2026-12-29 with VS Code on Electron 43) and uses the JavaScript code of `ssh2`, so they only make the package four times larger and put folder paths of the build machine in it. Packages up to 1.0.12 have them.

### By hand, when the button does not work

Build in a clean copy, not in a folder where another session has unfinished edits:

```bash
git clone https://github.com/trantung95/SSHLite.git <temporary folder>
cd <temporary folder> && npm ci --ignore-scripts && npx vsce package
```

Upload the file at <https://marketplace.visualstudio.com/manage>, and drop the same file on <https://open-vsx.org/publish>. Neither needs a token.

## One-time setup (owner only)

The owner does these steps because they change account settings, create an account and accept an agreement.

### GitHub: the approval step

In **Settings > Environments** of the repository, create the environment `release`. Add `trantung95` under **Required reviewers**, leave **Prevent self-review** off, and allow only the branch `master` under **Deployment branches and tags**. Without this the workflow still runs, but does not wait for an approval.

### Visual Studio Marketplace

At <https://marketplace.visualstudio.com/manage>, open the publisher `hybr8`, choose **Trusted Publishing > Create** and enter:

| Field | Value |
|---|---|
| Policy name | `Release workflow` |
| Repository owner | `trantung95` |
| Repository | `SSHLite` |
| Workflow | `release.yml` |
| Environment | `release` |

Source: [Publishing Extensions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension).

### Open VSX

The first version is uploaded in the browser, because Open VSX accepts a workflow only for an extension that it already has. No token is needed.

1. Create an account at <https://accounts.eclipse.org/user/register> with **Sign up with GitHub**. **GitHub Username** must be `trantung95`. The "Eclipse Contributor Agreement" is not needed.
2. Sign in to <https://open-vsx.org> with that GitHub account. In **Settings > Profile**, choose **Log in with Eclipse**, then read and accept the **Publisher Agreement**.
3. Drop the `.vsix` on <https://open-vsx.org/publish>. The upload starts at once, there is no save button, and the namespace `hybr8` is created. The card then says **Namespace not verified** and the extension stays hidden, because a publisher with this name exists on the Visual Studio Marketplace and Open VSX wants proof that it is the same person.
4. Ask for the ownership with the issue form [Claim namespace ownership](https://github.com/EclipseFdn/open-vsx.org/issues/new?template=claim-namespace-ownership.yml). Tick **Ownership**, **Account Age** and **Option 1**, and give the Marketplace and repository addresses as evidence. The 16 newest requests closed by their staff took 3 to 24 hours (measured 2026-12-29).
5. When the ownership is granted, check that the extension is public. Then open <https://open-vsx.org/user-settings/trusted-publishers> and enter the same owner, repository, workflow and environment as in the table above.

If a token is ever needed for the command line tool `ovsx`, never write it in a file of this repository, in a chat or on a command line. An assistant never handles it.

Sources: [Publishing Extensions](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions), [Namespace Access](https://github.com/eclipse/openvsx/wiki/Namespace-Access), [Trusted Publishing](https://github.com/eclipse/openvsx/wiki/Trusted-Publishing).

## Not used

- **Hacker News "Show HN"**: does not take articles, and asks for no generated text. The owner would have to write it.
- **Viblo**: its terms forbid commercial promotion.

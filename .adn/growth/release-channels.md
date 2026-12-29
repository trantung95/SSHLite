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

State on 2026-12-29: Marketplace has 1.0.12. Open VSX has nothing yet; the first upload needs the one-time setup below.

## Release steps

1. Do the version bump of `AGENTS.md` ("Version Bump - All Locations"), run the tests, commit and push.
2. Build **one** package from a clean copy of the pushed commit, not from a folder where another session has unfinished edits:
   ```bash
   git clone https://github.com/trantung95/SSHLite.git <temporary folder>
   cd <temporary folder> && npm ci && npx vsce package
   ```
3. **Marketplace**: upload the file at <https://marketplace.visualstudio.com/manage> (the owner does this by hand).
4. **Open VSX**: publish the same file:
   ```bash
   npx ovsx publish ssh-lite-X.X.X.vsix
   ```
5. Check that both stores show the new version. Each may need some minutes to check the package:
   ```bash
   npx vsce show hybr8.ssh-lite
   npx ovsx show hybr8.ssh-lite
   ```

The release is done when step 5 shows the same version twice. If one store refuses the package, fix the cause and release a **new** version to both; neither store accepts the same number again.

## Open VSX: one-time setup (owner only)

The owner does these steps because they create an account and accept an agreement. Source: [Publishing Extensions](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions).

1. Create an account at <https://accounts.eclipse.org/user/register>. Fill in **GitHub Username** with `trantung95`.
2. Sign in to <https://open-vsx.org> with that GitHub account. In **Settings > Profile**, choose **Log in with Eclipse**, then read and accept the **Publisher Agreement**.
3. In **Settings > Access Tokens**, generate a token.
4. In a terminal, run `npx ovsx create-namespace hybr8`, then `npx ovsx login hybr8`. Give the token only when the tool asks for it.

Never write the token in a file of this repository, in a chat or on a command line. An assistant never handles it. Delete it at **Settings > Access Tokens** if it may have leaked.

The namespace has no verified owner at first. To get the verified mark, follow [Namespace Access](https://github.com/eclipse/openvsx/wiki/Namespace-Access).

## Not used

- **Hacker News "Show HN"**: does not take articles, and asks for no generated text. The owner would have to write it.
- **Viblo**: its terms forbid commercial promotion.

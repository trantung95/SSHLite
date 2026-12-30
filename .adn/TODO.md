# SSH Lite -- Planned / TODO

## Known bugs, not fixed yet (found 2026-12-28 while recording the README images)
1. `src/services/FileService.ts` near line 3905: the status "Downloading ..." has a 30 s timeout and is never disposed, so it keeps spinning after the download is done. Same pattern with 5 s near line 3423 ("Refreshing ...").
2. `src/services/FileService.ts` near line 3138: on a server without `inotifywait` or `fswatch` the open file is polled every second, and each poll shows "Refreshing ..." for 2 s, so the spinner never stops.
3. `src/providers/FileTreeProvider.ts` near line 524: a row drawn during such a poll stays at "Loading /path...", because nothing redraws it when loading ends. A full refresh is avoided there on purpose (it loses the expansion state and tooltips), so redraw only that row.
4. The file name filter `*.js` also shows `package.json`. Seen in the Remote Files tree; cause not confirmed, probably a substring match.

5. `src/services/FileService.ts` near line 4915: on an FTP server the delete question offers "Delete with Backup" and says a backup will be created, but no backup is made and the file is deleted without a warning (`supportsServerBackup` is false, so the "Could not back up" question is skipped).
6. `sshLite.largeFileSizeThreshold` has no effect: the 100 MB limit is a constant in `src/services/FileService.ts`.
7. `src/extension.ts` `sshLite.pasteRemoteItem`: after Paste on a server row the new file is on the server but the tree does not show it until Refresh. The home folder is cached under the key `~`, while `refreshFolder` gets the resolved path (`/home/<user>`), so nothing is marked for reload. Pasting on a folder row works. Seen 2026-12-29 while recording docs/guide.

To reproduce 2 and 3 with the servers of `docs/screenshots`, remove `inotifywait` from the container first.

## Native search tools -- SHIPPED (core) in this change
- Per-connection auto-detection of ripgrep / fd / parallel-grep / plocate (`sshLite.searchNativeTools`, default `auto`). Content search uses `rg --no-ignore --hidden` (grep parity) or `find -print0 | xargs -0 -P grep` on multi-core/busybox; filename search uses `fd` or `find -prune`; macOS uses `mdfind`. Universal `find -prune` + guarded `LC_ALL=C` apply on every server. Three-tier runtime fallback (detection / execution-stderr / degrade-and-remember) guarantees grep/find is always the safety net. Pure builders in `src/connection/searchCommandBuilder.ts`; fixed a latent busybox `grep --include` silent-0-results bug. Unit-tested (`searchCommandBuilder.test.ts` + SSHConnection native-tools tests); docker regression suite in `src/integration/docker-ssh-search-tools.test.ts` (run `npm run test:docker:search-tools`, needs Docker).

### FOLLOW-UP A -- Opt-in indexed filename search UI (plocate/locate) -- SHIPPED
- Webview toggle (`useIndexBtn`, ⚡) next to find-files in `webview-src/search/`, shown only in filename mode, default OFF per tab, NOT a persisted setting. `useIndex` flows through the `search` postMessage.
- `SSHConnection.searchIndexed(basePath, pattern, opts)` runs `buildLocateCommand`, anchors with `startsWith(basePath+'/')` AND a basename filter (matches live `find -iname`), returns the DB mtime (`stat -c %Y`). Returns null when no locate/DB → caller falls back. `SearchPanel.createSearchTask` surfaces the index age / "no file index — used live find" in the activity detail.
- Verified on the docker `search-tools` server (plocate + updatedb at build): indexed search finds seeded files, anchored + basename-matched, returns DB age; busybox returns null → falls back. Unit-tested in `SSHConnection.test.ts` ("searchIndexed").

### FOLLOW-UP B -- Client-side snapshot index (FilenameIndexService) -- SHIPPED
- `src/services/FilenameIndexService.ts` (singleton). Command `sshLite.indexFolder` ("Index Folder for Fast Filename Search", folder/connection context menu) runs ONE remote listing, gzips the path list into `globalStorage` keyed by stable `host:port:user::basePath`. Later filename searches (when ⚡ is on) match LOCALLY — 0 round-trips, works on ANY server incl. busybox. Snapshot age shown; live search stays default; a build that would hit `sshLite.filenameIndexMaxEntries` (default 2,000,000) is REFUSED, never truncated. Precedence in search: client snapshot → server plocate → live find. Command count 114→115 (synced across the 5 files). Unit-tested in `FilenameIndexService.test.ts`.

### FOLLOW-UP C -- Worker-pool sizing + future ideas
- (Considered, intentionally NOT done) clamp worker pool to server `nproc`: dropped as questionable-correctness — concurrent SSH channels hide latency regardless of server cores, and `xargs -P` already scales grep to cores server-side.
- Upload a static `rg` binary to opt-in hosts (VS Code Remote style) — only if a real request appears; conflicts with the "no server footprint" selling point.
- Self-learn the fastest strategy per host from logged `durationMs` — needs the broader "Improve Diagnostic Logging" timing work first.

## FTP Support (issue #9)
- Add FTP as a second connection type alongside SSH/SFTP
- Reuse existing file tree UI (FileTreeProvider is protocol-agnostic)
- Transport: `basic-ftp` npm package (or similar)
- New: FTPConnection class parallel to SSHConnection, FTP host config type, auth (user/password, anonymous)
- No VS Code server required on remote -- fits the server-lite philosophy

## Import / Export Connections (issue #11) -- SHIPPED in 0.10.0
- Export all connections (saved + ~/.ssh/config) to a JSON file. DONE.
- Import from a JSON file with a git-diff-style review UI (Current vs From file, per-connection radio, conflicts on top). DONE.
- Credentials excluded from export (only non-secret metadata + pinned folders); imported password credentials prompt on first connect. DONE.

## Google Drive sync (issue #11, part 2) -- COMING SOON (commands grayed out)
The full OAuth + Drive REST implementation is already in the codebase (`GoogleDriveSyncService`, `src/sync/googleOAuth.ts`, loopback + PKCE, raw Drive REST) and mock-tested. It is **disabled** (`isDriveConfigured()` is false; the four `*GoogleDrive*` / `*Drive` commands have `enablement: false` and a "(coming soon)" title) because it needs a one-time provisioning step:
- Create a Google Cloud project, enable the Google Drive API.
- Create an OAuth client of type **Desktop app**; configure the consent screen with ONLY the `drive.file` scope; publish to **In production** (while in "Testing", Google expires refresh tokens after 7 days).
- Paste the real `client_id` / `client_secret` into `src/sync/googleClient.ts` (replace the `__SET_ME__` placeholders).
- Then re-enable the commands: drop `enablement: false` + the "(coming soon)" title suffix in `package.json`, run `npm run docs:commands` + `npm run chaos:catalog`.
- Live-test the end-to-end sign-in (loopback browser consent), push, and pull on a second machine.
- See `.adn/features/connection-portability.md` for the full design.

## Improve Diagnostic Logging
- Log all parameters and return values at entry/exit points of key functions
- Covers: connection lifecycle, file operations, command execution, tree provider updates
- Use `diagLog` (gated by `sshLite.diagnosticLogging`) for high-frequency paths; `infoLog` for state transitions
- Include timing (duration ms) for every async operation: connect, file read/write, command exec, SFTP ops
- Log command execution time per command so slow/timeout-prone servers are visible in the output channel

## Roadmap: the best next steps, in order (collected 2026-12-29)
Proposal, not started. Sources: the known bugs above, the 18 issues of this repository, open issues of vscode-sshfs, vscode-sftp and Remote Edit, and the README files of 709 Marketplace extensions that mention SSH (Secure Shell). A number such as "90 of 709" is how many of those README files mention the word. It shows how common a feature is, not how much users want it. Every gap was checked in the code of this repository. Size: S = small, M = medium, L = large.

### Step 1: finish what is started
1. Release the search rewrite (the "Unreleased" part of `CHANGELOG.md`, 43 changed files not committed on 2026-12-29). New features touch the same files, so it goes first.
2. Known bug 5 before all other bugs (S): on FTP (File Transfer Protocol) "Delete with Backup" deletes without a backup. Do not offer a backup where `supportsServerBackup` is false. The bulk delete in `src/extension.ts` (`sshLite.deleteRemote`) promises the same and offers nothing else, so fix both.
3. Known bugs 1, 2, 3, 4, 6 and 7 (S each).

### Step 2: connect to every server that `ssh` can reach
1. **Jump hosts** (M, 90 of 709; asked for in Remote Edit issue 36): `ProxyJump` in `~/.ssh/config` is ignored today, so the connection goes straight to an address that cannot be reached. Support several hops, and a field in Add Host. ssh2 can do it with `forwardOut` and the `sock` option.
   - Solve first: the connection id is `host:port:user`. Two servers with the same private address behind different jump hosts would share one id, and with it saved passwords, host keys and backups. Existing ids must stay as they are.
2. **`Include` in `~/.ssh/config`** (S): hosts in included files are not listed. The `ssh-config` package does not follow `Include` (checked by running it).
3. **All `IdentityFile` lines** (S): only the first one is used.
4. **Read `~/.ssh/known_hosts`** (S to M): host keys are kept only in the extension's own storage, so a server that `ssh` already trusts asks again. Read only, never write.
5. **`ProxyCommand` and proxies: SOCKS5 and HTTP** (M, 34 of 709 mention SOCKS): after jump hosts. `ProxyCommand` runs a local program, so ask before the first run.

### Step 3: daily file work
1. **Drop files from the computer on the tree, and upload several files or a folder** (M, 98 of 709 mention dragging): Upload File takes one file, and the tree accepts only its own rows. Download already handles folders.
2. **Change permissions** (S, 130 of 709): Properties only shows them.
3. **Follow a log file from its menu** (S to M, 25 of 709): it exists only in the preview of large files.
4. **Extract and create archives on the server** (S; asked for in Remote Edit issue 30).
5. **Warn before an upload overwrites a newer file on the server**: check first what the present conflict check covers.

### Step 4: many servers
1. **Folders or groups for servers** (M, 163 of 709): only grouping by protocol exists. Batch Command, search and monitor could then take a group.
2. **Reverse port forwarding, `-R`** (M, 47 of 709) and **SOCKS, `-D`** (M).
3. **Import from PuTTY, WinSCP and FileZilla** (M, 29 of 709): helps people who switch. Never import passwords without asking.

### Step 5: consider, only when users ask
- **Docker containers** (L, 182 of 709): list, logs, shell, restart. Fits "do it with a click", but it is a new area.
- **Access for AI agents** through MCP (Model Context Protocol) (L, 77 of 709): off by default, allowed servers only, every change confirmed. A mistake here runs commands on real servers.
- **Translated interface** (M, 69 of 709).

### Do not build
- **Folder synchronisation in both directions**: a large source of lost data, against "true data", and other tools do it.
- **Dashboards that refresh by themselves**: against "no polling by default".
- **Anything installed on the server.**
- **X11 forwarding, ZModem, terminal triggers**: few users, much upkeep.

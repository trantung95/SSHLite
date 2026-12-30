# Lessons Learned

AI assistants should skim this file and apply the lessons relevant to the current task. The `prompt-context-injector` hook also surfaces matching entries automatically.
Add new entries as bugs are found, mistakes are made, or better approaches are discovered.

---

## 2026-12-29 - Server monitor written from scratch

LESSONS:
1. The processor column of `ps aux` is an average since the process started. A process that worked an hour ago and sleeps now is still shown as busy, and one that is busy only now looks idle. Read `/proc/[pid]/stat` twice and take the difference.
2. `/proc/meminfo` and `/proc/loadavg` in a container describe the host. The limits are in `/sys/fs/cgroup`, with other file names in versions 1 and 2.
3. `df` hangs for ever on a network disk that is gone. Run it on a channel of its own with a deadline, never in the command that measures the rest.
4. Closing a channel does not free the caller that still waits for one: whoever cancels a command that has not started must leave the queue at once and give back a channel that arrives late (`acquireUnlessAborted()` in `CommandGuard.ts`).
5. `netstat -p` prints nothing useful without root and does not exist in every BusyBox. Fall back to `netstat -tuln`, and say "hidden" for the process instead of leaving the port out.
6. On a busy Windows computer with a virus scanner, `powershell -Command 1` alone took 11 seconds and a real script 21. A deadline of 20 or 25 seconds reports a healthy server as silent.
7. `exec()` in a scratch test must close the input as `SSHConnection` does, or PowerShell waits for it.
8. A menu of nine similar entries grew because each new idea got its own entry. Ask which question an entry answers; entries with the same question belong on one screen.
9. A question to the user can stay open for hours. Check what it was about again **after** the answer, on the connection of that moment: a process number can belong to another program by then, and a service can be repaired. A process is its number, name and start time, never its command line, which programs change.
10. A status such as "ready" after a reconnect says nothing about the age of the numbers. Keep a separate `old` flag that only a successful check clears.
11. When two commands share a deadline and there may be one free channel, ask for the important one first.
12. A build in the background that ends with `; echo "exit $?"` always reports success. Read the printed code, not the state of the task.
13. Two sessions share the test servers: container names and ports are fixed (2201-2216, 2230-2234), and 2207 and 2208 are used by both the FTP and the search servers. When one port is taken, `compose up` fails as a whole and no test runs. Agree with the other session who uses which servers. Chaos needs all eight: with the five of `docker-compose.multios.yml` stopped it fails with "sessions that checked nothing", which is not a fault of the product.
14. Look at the recordings of a new screen as a user would. They showed that the folders and ports a click asks for appeared below the window; no test had noticed.
15. `kill -9` does not end a process in state D, for example `df` on an sshfs or rclone disk whose program no longer answers. A shell that then runs `wait` hangs with it, and each new check adds one more. Let a trapped signal interrupt the `wait`, look for the stuck process before asking that disk again, and test with a real one (`test-docker/monitor/stuck-disk.py`).
16. An SSH channel stays open while any process on the server still holds its output. When the answer has a known last line, stop at that line instead of waiting for the channel to close.
17. Two Jest runs in one folder lock its files on Windows, and an edit during that time fails with `OSError 22`. One run per folder.
18. `systemd` in a test container works without `privileged`: `SYS_ADMIN`, a private cgroup that is mounted writable again, and `/dev/fuse` when the test needs a FUSE disk.
19. Do not search for a process with `ps` in a script for unknown servers: slim images have none, and under `LC_ALL=C` it prints `?` for letters that are not ASCII. `/proc/PID/stat` and `/proc/PID/cmdline` have both. Look only at the names you want: reading the command line of any stuck process can hang too.
20. Marks between parts of an answer need a random word in every script, not only where a name is printed today. `===SCANNED===` could be the name of a folder, and a login banner moved the first mark.
21. `du` separates entries with line breaks, and names can hold line breaks and digits. A name cannot hold a slash, so only a line with the folder in front is a new entry.
22. A container with lxcfs has its own `/proc/uptime` and `/proc/meminfo` while `/proc/PID/stat` still counts from the start of the host. Never subtract one from the other without the shift between the two clocks.
23. `df` does not know how full a ZFS pool is: volumes and datasets without a mount are missing. A kernel without the feature is no reason to skip the test: a virtual machine in a container (`/dev/kvm`, not privileged) found nine faults that recorded answers had not.
24. The servers of `docker-compose.ci.yml` need `bash test-docker/generate-test-keys.sh` first, also in a new worktree. Without it Docker makes an empty key folder, the key tests are skipped and copying a public key fails with `Permission denied`.
25. A shell loses a signal that arrives right after `&`: the new process is still a copy of the shell with its traps, and `s=$!` has not run yet. A watchdog that was called off at once left its `sleep` behind in 23% to 50% of the runs. `trap 'kill -9 $!; exit' TERM` left none in 6000.
26. Never decode `/proc/mounts` with `printf %b`: `\0401` is a space and a 1 there, but one letter for `%b`. Test names with a digit after the space, a percent sign and letters that are not ASCII.
27. Two measurements of a busy system are never equal. ZFS datasets were matched to their pool by equal free space, which failed in half of the checks while a program wrote. Test with a load, not only at rest.
28. A test that cleans up with `pkill -x sleep` or `pkill -u admin` can end what another test needs. Match the exact command line that the test started, and use the clock of the server to measure a script: `docker exec` alone took up to two seconds.

---

## 2026-12-29 - Jump hosts, proxies, uploads, groups: tested on a lab of 17 containers

LESSONS:
1. **Run every regression test once without the fix.** Two tests for "the server is gone but the row stays connected" passed without it: background commands still in flight noticed the loss, and the test server closed channels in a way that OpenSSH does not. Reverse the fix with `git apply -R`, see the test fail, apply it again.
2. A channel through a jump host (`forwardOut`) can end with `end` only, never `close`. Everything built on a stream that is not a socket (`sock` option of ssh2) must be closed by us on `end`.
3. When ssh2 throws from `connect()` (for example an unreadable private key), the `sock` that was passed in stays open. Destroy it in the catch.
4. An id made of `host:port:user` is not enough once routes exist: the same private address behind two jump hosts is two servers. The route is part of the id, and old saved data is not guessed over to a new id.
5. A list of host keys from outside (`known_hosts`) may answer "never seen before", but must never silence "the key has changed".
6. vsftpd as the first process of a container ends when a session process dies in an unlucky moment. Give it an init process (`init: true`).
7. A suite that stops a shared container (jump host) must not run next to a suite that uses it.
8. A container image is not the file in the repository: a lab check failed because four images were built from an older start script. Rebuild before believing a failure or a success.
9. **A job on a server that ends its own helper process must use `kill -KILL`.** dash and BusyBox `sh` lost a `TERM` that reached a process they had only just started; the `wait` after it never ended. It showed only on a busy server: 27 to 75 of 400 to 1200 jobs. Test such scripts with 100 at once.
10. Two suites that run side by side must not start containers on the same port. `docker run` with `stdio: 'ignore'` hid that reason; keep its error output.
11. A file drop from the operating system can be tested in a real VS Code: `Input.dispatchDragEvent` of the Chrome DevTools Protocol with `files` and `dragOperationsMask: 19`. With mask 1 (copy only) VS Code ignores the drop.
12. Docker layers are found again only with the same build arguments. Leaving out the mirror argument turned a build of 10 seconds into hours.
13. A nested git worktree inside the repository ends up in the `.vsix` (89 MB instead of 5 MB). Look at the size that `vsce package` prints.

---

## 2026-12-23 - Hosts panel sweep: every feature, real servers, several operating systems

LESSONS:
1. **Setting `HOME` or `USERPROFILE` inside a Jest test does not change `os.homedir()`**: Jest hands tests a copy of `process.env`. A test that activates the extension then reads the developer's real `~/.ssh/config` and can connect to real servers. Every Jest configuration must require `scripts/test-isolation.js` first; it moves the home and temporary folders before Jest starts, and `scripts/test-network-guard.js` blocks every address that is not local. `src/__tests__/testIsolation.test.ts` fails when a configuration forgets it. Use it for scratch tests too.
2. An SSH server may close a command without an exit status. ssh2 reports a lost connection the same way. `code ?? 0` turns a cut command into success, and `code ?? 255` breaks servers that never send a status. `SSHConnection.hasNoResult()` calls it a failure only when the connection is gone or this server has sent a status before.
3. A context-menu or hover button receives the **tree item**, while a click passes `TreeItem.command.arguments`. A handler used by both must accept both.
4. Never assume the login shell is `sh`. fish, tcsh and csh reject `2>&1 |`, `VAR=x cmd` and `$(...)` in places. Wrap commands in `sh -c` and quote with `quoteForAnyShell()` (`src/utils/remoteShell.ts`). It also handles `!`, which csh expands inside single quotes.
5. Never parse `ls -l`: dates have no year or no time, group names contain spaces, file names contain ` -> ` and line breaks. Use `stat -c` (GNU, BusyBox) or `stat -f` (BSD, macOS) with the name as the last field.
6. BusyBox differs in `ps`, `df`, `xargs` (it runs `LC_ALL=C` as a program name; write `env LC_ALL=C`), `netstat` and `grep`. Test each new server command on `sshlite-search-busybox` or Alpine.
7. A command that waits for input hangs forever, unless `exec()` closes the input. `ssh-keygen` asks before it overwrites a file.
8. `basic-ftp` removes every socket listener before it closes the socket, so a `close` listener does not see an idle connection being closed by the server. The loss shows at the next command.
9. A `TextDocumentContentProvider` document is read-only: a test that calls the save function directly stays green while nobody can type. An editable virtual document needs a real file or a `FileSystemProvider`, and one check in real VS Code.
10. `showInputBox` closes the input box that is already open and answers it with `undefined`, the same as Escape. Anything that can ask in parallel goes through `askInTurn()` (`src/utils/loginQuestions.ts`).
11. To know which command a server refused, read it **before** closing the client: `basic-ftp` sends `QUIT` in `close()`. A mock whose `close()` does nothing hid this; the live test found it.
12. `CancellationTokenSource.cancel()` in the `vscode` mock did not fire its event, so no test could see a question being closed.
13. `ssh2.utils.generateKeyPair('ed25519')` strips leading zero bytes from the public key, so about 1 pair in 256 is accepted by no program. Read every generated pair back before writing it, above all before replacing a working key.
14. `FileSystemProvider.writeFile()` is not told why VS Code saves. Where a half-typed text must not be stored (a crontab), note the reason in `onWillSaveTextDocument` and refuse everything that is not a manual save.
15. State kept in memory (`fileMappings`, `failedUploadFiles`) knows only this window and session. Before deleting a local file, decide from what is on disk.
16. A queue of questions needs a cancellation token in **every** question. One question left open after its login ended blocks all later logins (the first version of `askInTurn()` in the FTP login did this).
17. A server that wants a key and then a password (`AuthenticationMethods publickey,password`) refuses a password sent first without looking at it. A refusal says something about the password only if the server listed that method.
18. `workbench.action.files.revert` ignores its argument and always acts on the active editor. Reverting a background document deleted the unsaved text of the tab the user was typing in. Checked in VS Code 1.116. The mocks accepted the call for years: a mock of an editor command must act on the active editor too.
19. Never append the new end of a remote file to a local copy unless the old part is proven unchanged (hash it on the server). Record the number of bytes read, not the size from `stat`: the file may have grown in between.
20. Never hold a file lock or an upload queue while a question to the user is open: an ignored notification blocks every later save.
21. A menu condition in `package.json` that matches a file name breaks silently when the naming changes. Test the condition against the path that the code builds (`src/extension.reconnect.test.ts`).
22. Local copies must have names that differ in more than letter case: Windows and macOS open `README` for `readme`. Compare with `readdirSync`, not `existsSync`.
23. The size that `stat` reports and the number of bytes read are two values, and can differ forever (a link on FTP, files in `/sys`). Keep both when a size decides whether to download again.
24. A question to the user takes time: after the answer, look up the connection and the text again before you write.
25. Parallel `grep -l` processes that write into one pipe need `--line-buffered`, or they cut each other's names. `grep -a` reads a run of zero bytes as one line and can use gigabytes of memory: drop binary files first.
26. Parse the output of a remote command only after an output marker (`src/utils/remoteShell.ts`), because login scripts can print text. An SFTP `stat` callback may never come after a lost connection: always add a way out.
27. A killed remote command arrives as a signal name or as exit code 128 plus the signal, and in a pipe it does not arrive at all. Say it on stderr where it happens. ripgrep 14.0 prints regular expression errors without `rg: `.
28. A search has two code paths, one worker and several. Every fix, notice, error and limit must be checked with 1, 2 and 5 workers and with native tools `auto` and `off`; compare the rows, `hitLimit` and the notices.
29. Measure the length of a command on the quoted text in bytes: an apostrophe grows at each quoting level. Filter the notes of a tool before `head`, or they use up the result limit.
30. A test that compares the number of activities is a race: finished ones remove themselves after 3 seconds. Look for the activity itself.
31. Docker suites run at the same time: two suites that change the same thing on one server (the crontab of root, `/tmp/sshlite-*`) need a server each; suites that test a wrong `sudo` password need an account each (`sudo` with `timestamp_type=global` takes a wrong password right after a correct one); and a fixed wait of 50 ms for a server answer is a race. Wait for the answer itself.
32. Random test keys: `generateKeyPairSync('ed25519')` of ssh2 returns an unusable pair about once in 290 calls (measured: 69 of 20000), which fails every login in a test file. Use `newKeyPair()` from `src/__mocks__/testHelpers.ts`.

## 2026-12-22 - "Fixed" GitHub issues that were not: Expand All (#16), move and paste (#14, #18)

LESSONS:
1. Check that a built-in command exists before calling it version-gated. `list.expandRecursively` was documented here as "VS Code 1.94+", but it is in no version (checked 1.85 and 1.94 source, 1.116 and 1.151 builds). The fallback always ran, so Expand All opened only the first level, and unit tests that mocked the command stayed green. Verify with `vscode.commands.getCommands()`.
2. VS Code matches `onDidChangeTreeData.fire(element)` by object, not by `id`. Creating a new root item on every `getChildren()` orphans the row on screen: a listing that took 0.4 s appeared only at the next 10 s auto-refresh. Reuse the object, and never call `provider.getChildren()` from a command for elements the view owns.
3. SFTP rename across filesystems answers a bare "Failure". Fall back to `mv` on the server, but check that both parent folders are writable first: `mv` copies everything and only then fails to delete the source. In the docker servers `/tmp` and `/dev/shm` are different filesystems, which makes this testable.
4. `listFiles(dest).catch(() => [])` before a write means "empty folder", so a clash is silently overwritten. A failed listing must stop or ask.
5. After any move, repoint `FileService.fileMappings`, or the next save re-creates the file at its old path. Repointing alone is not enough (an independent review found the rest): a save DURING the move is deleted with the source, the on-disk metadata still names the old path after a restart, the file watcher watches the old path, and a new file at the old path maps to the same local copy. Run every move through `FileService.whileMoving`, and upload one save per file at a time. A lost connection closes an exec channel with no exit code, which our helpers read as 0: for a move, require a success marker on standard output.
   Also: a "Permission denied" from a half-finished `mv` must not reach the sudo retry, because `mv src dest` with an existing `dest` folder nests the rest inside it. Quote for fish too: it treats a backslash inside single quotes as an escape (`quoteForAnyShell`).
6. Real VS Code runs without a display: `code --ozone-platform=headless --remote-debugging-port=9333 --extensionDevelopmentPath=... --extensionTestsPath=...` in a container; read the tree through the debugging port. In test mode dialogs are refused automatically, so replace `vscode.window.showInformationMessage` for the host key prompt.
7. New `docker-*.test.ts` names need BOTH `testMatch` in `jest.docker.config.js` and `testPathIgnorePatterns` in `jest.config.js`, or the unit run tries to reach containers.
8. The `vscode` mock returns the default passed to `config.get`, not the one in `package.json`. `sshLite.confirmUpload` is `false` in the call but `true` in `package.json`, so no test had ever run the save path users really get. Queueing uploads looked right in tests and gave real users one question per save. Check `package.json` defaults, and drive the packaged `.vsix` in real VS Code before calling a save or move change done. To override dialogs of an INSTALLED extension, get its own API object with `createRequire(extensionMain)('vscode')`.
9. "List the folder, pick a free name, write" is a race between two operations of ours. Hold the picked names while the operation runs (`withDestinationNames`).
10. Random moves plus saves, checked against the last text saved (`docker-move-random.test.ts`), fail on the old code for every seed tried, and found the rename race within 12 seeds. Rename (`renameRemote`) had the same gap as move, on SSH and on File Transfer Protocol (FTP) servers. Anything that changes the path of an open file must run through `FileService.whileMoving`.
11. A green chaos run can be empty. When a session ended while a fault was still being injected, the server was never unfrozen, and every later session on it was skipped but counted as passed (50 of 100 in one run). `ChaosEngine` now waits for the injection before recovering, and the run fails when more than 10% of the sessions checked nothing.
12. Docker suites run in parallel, so a test that cuts or slows a shared proxy breaks the others. `docker-move-network-cut.test.ts` creates its own Toxiproxy proxy on port 2226.
13. Known limit: a server with sshd `MaxSessions 1` fails the first listing ("Channel open failure"), because the SFTP channel and a command channel cannot be open together. `MaxSessions 2` works.

---

## 2026-11-20 - Old-feature sweep on real servers: shell quoting, PTY close, silent suites

A sweep of long-shipped features against the docker Secure Shell (SSH) servers found 18 bugs that unit tests with mocks never saw.

LESSONS:
1. A suite that "exits 0" through `| tail` hides failures: the pipe returns tail's exit code. Read the `Tests:` line, or run without the pipe. The end-to-end (e2e) suite also skipped silently when its container was down; it now has its own globalSetup/globalTeardown.
2. ssh2 `channel.end()` on a pseudo-terminal (PTY) shell only sends end-of-file (EOF). sshd keeps the shell alive, so `close` never fires, the CommandGuard slot leaks and a bash process stays on the server. Call `end()` then `close()`.
3. An ssh2 exec stream that nobody reads stays paused and never emits `close`. In tests, attach `stream.on('data', () => {})`.
4. `ps ... | grep -c pattern` counts its own `sh -c` line. Anchor the pattern (`^grep -rnH`) or use `pgrep -f` with a bracket trick.
5. Real `vscode.Uri.parse` percent-decodes `.path`; the mock must too, or code that decodes `Uri.path` a second time looks correct in unit tests. Fixing the mock exposed the same bug in `createPreviewUri`/`parsePreviewUri` (a preview of `a%41.txt` opened `aA.txt`). Build custom-scheme URIs with `Uri.from({ path })` and never decode `uri.path`.
6. Never put a remote path in double quotes in a shell command: `$(...)` and backticks still run. Use single quotes with `'\''` escaping (`FileService.shellPath`). No shell expands `~` inside quotes, so map a leading `~/` to `"$HOME"/'rest'`.
7. A delete the user asked to back up must never proceed when the backup fails. Ask with a modal "Delete Without Backup", default to abort.
8. Backup globs like `name_*ext` match other files' backups (`app.js` vs `app.js.map`, `my_app.js`). Filter with an exact regex and keep a name-to-original-path index for same-name files in other directories.
9. `sftp.stat` follows symlinks; use `lstat` before deciding `rmdir` vs `unlink`. Folder download must skip links to folders (like `sftp get -r`) and report them, not abort.
10. Alpine sshd ships `AllowTcpForwarding no`; a port-forward test needs its own container with forwarding enabled.
11. Never probe sudo by sending an empty password to `sudo -S`: sudo records it as a failed login (auth.log, pam_faillock) and can lock the account. Probe with `sudo -n true`, prompt first when it fails.
12. Fixing quoting in one command of a flow is not enough: when a helper later in the same flow quotes the path differently (restore check vs pre-restore backup), the two disagree and a promised backup silently fails. Resolve `~` to the real home path once at the start of the flow, and abort when a promised backup returns nothing.
13. Heredoc Python edit scripts: `\n` inside a JS/TS string literal becomes a real newline and breaks the file. Use the Edit tool for any replacement containing escapes.
14. Several agents can share one running docker stack with a jest config that spreads the docker config and sets `globalSetup`/`globalTeardown` to `undefined`. Never run `docker compose down` while another agent uses the stack.

---

## 2026-08-11 - Diagnose Docker image-build failures separately from chaos scenarios

Quick chaos starts Docker stacks before it executes any scenario. This release attempt reached Docker successfully, but Ubuntu 22.04 `apt-get update` received inconsistent package indexes and failed with `Hash Sum mismatch`, so the multi-operating-system image build stopped before Jest ran a chaos case.

LESSONS:
1. When `npm run test:chaos` fails during global setup, inspect the underlying `docker compose` command and its build output before attributing the result to extension behavior.
2. Record the Docker and package-manager exit codes plus the exact failing stage. A repository-index integrity failure is an environment blocker, not passing evidence and not an application regression.
3. Re-run chaos only after the external package mirror provides consistent indexes; do not bypass the multi-operating-system setup or report chaos as passed.

---

## 2026-08-11 - Native dialog steps describe concepts, not prompt count

The Create Port Forward flow uses four native Visual Studio Code controls but
only three conceptual steps: choose a Secure Shell (SSH) server, enter the
destination host and service port, then choose the local listening port.

LESSONS:
1. A multi-prompt native flow may reuse one step title for related fields; do not renumber steps merely because one concept needs two input boxes.
2. Validate a local listening port against forwards from every active connection because the local bind namespace is shared across servers.
3. Destructive confirmation copy must name the scope and consequence separately. Deleting a saved forward removes persistence but does not delete server data.
4. Offer `Retry` for a multi-stage action only after rollback succeeds. Persist a candidate snapshot before replacing in-memory state so durable-write failure cannot leave the interface claiming one state while restart restores another.
5. Validate numeric syntax before conversion. JavaScript `Number()` accepts whitespace, signs, hexadecimal notation, and exponent notation that a decimal-only native input must reject.
6. Mark an external mutation as attempted before calling an operation that mutates state and then emits a refresh event. If the refresh listener throws, rollback must still remove the partially added state before offering `Retry`.
7. Permanent-action copy must describe all future sessions, not only the next session, and state how the user can recreate the deleted item.
8. Sentence-formatting helpers must preserve existing terminal punctuation instead of appending a second mark.

---

## 2026-08-11 - Assert mocked MarkdownString content through value

The Visual Studio Code (VS Code) `MarkdownString` test mock stores rendered text in `.value` and does not implement a meaningful `toString()`. Tooltip tests that call `toString()` inspect `[object Object]` instead of the user-visible text.

LESSONS:
1. Cast a tree item tooltip to `vscode.MarkdownString` and assert `.value` when unit tests use `src/__mocks__/vscode.ts`.
2. Keep production tooltips as `MarkdownString`; changing presentation code to satisfy a mock would weaken the extension contract.

---

## 2026-08-11 - Folder refresh must preserve the last successful listing until replacement succeeds

Deleting a directory cache entry before starting an explicit refresh made the tree discard valid rows during loading and after a transient listing failure. The safer pattern is stale-while-refresh: keep the last successful rows visible, add a path-specific loading row while the forced request runs, replace the cache only on success, and add an error row beside the cached data on failure.

LESSONS:
1. A refresh is not permission to erase known-good user data before replacement data exists.
2. Track pending forced refreshes separately from cached listings so normal cache reads and explicit reloads retain distinct semantics.
3. Regression tests must assert the old rows remain visible during both loading and failure, not only that the error stops retrying.
4. A title-bar refresh that clears a cached failure must also queue its replacement load; otherwise it hides the error without recovering connection-root rows that have no inline refresh action.
5. Consume a pending refresh only after confirming no load is active. A refresh requested during an active load must remain queued so the older response cannot become the final visible snapshot.
6. Keep state-only redraw and explicit remote recovery as separate provider operations. Reusing a retrying refresh from cached-only filter changes silently turns local presentation work into server input/output.

---

## 2026-08-11 - Asynchronous rollback must not use a lifecycle-replaced collaborator

A port-forward creation could add a row, wait behind a persistence write, then resume after extension disposal and reactivation. Its failure handler read the mutable current tree provider and could remove a same-key row owned by the new lifecycle. Capture the collaborator and lifecycle generation when the operation starts, and apply rollback only while both still match the current lifecycle. A stale operation may clean up resources it owns, but it must never mutate replacement interface state.

---

## 2026-08-11 - Quote the upstream revision expression in PowerShell

PowerShell can interpret `@{upstream}` as hashtable syntax when it appears unquoted in a Git revision expression, causing Git to receive a corrupted argument. Use an explicit remote branch such as `origin/master`, or quote the complete expression as `'HEAD...@{upstream}'`, when checking branch divergence.

---

## 2026-08-11 - Chaos setup can fail before tests when an Ubuntu mirror serves inconsistent indexes

`npm run test:chaos` can fail in `Dockerfile.ubuntu` during `apt-get update` with `Hash Sum mismatch` and exit code 100. This is an Advanced Package Tool (APT) mirror or intermediary-cache consistency failure during container build, before Jest or any SSH Lite scenario starts; do not attribute it to the code change under test. Re-run the affected Docker build with plain progress to capture the exact package-index error, then retry after the mirror converges. Report chaos as infrastructure-blocked until an actual scenario runs.

---

## 2026-08-10 - PowerShell verification commands must stop the script before commit

PowerShell continues to the next statement after a native command returns a nonzero exit code. A script that runs `git diff --cached --check; git commit` can therefore commit known whitespace errors. After each required native verification, inspect `$LASTEXITCODE` and `throw` or `exit` before any commit, packaging, or release action.

---

## 2026-08-10 - User Interface redesign must audit every icon, module, and zone

The SSH Lite User Interface (UI) redesign is not a cosmetic pass. Preserve familiar locations and core workflows so releases do not overwhelm existing users, but audit every command icon, title action, inline action, context action, module layout, and state. Each version must include structural refactoring where inline HyperText Markup Language (HTML), Cascading Style Sheets (CSS), or rendering logic prevents consistent tokens, reusable components, responsive behavior, accessibility, and focused tests. TODO items must be nested by version, screen or module, zone, and then icon, interaction, state, and test. Cross-screen layout and component patterns must pass one consistency gate before each release.

---

## 2026-08-10 - Version roadmaps must continue the verified release sequence

Before assigning version numbers to a roadmap, read the current version from `package.json` and inspect recent headings in `.adn/CHANGELOG.md` to confirm the repository's release cadence. SSH Lite was at `1.0.5` and was releasing patch versions, so a phased User Interface (UI) roadmap must continue with `1.0.6`, `1.0.7`, and later patch versions unless the scope explicitly requires a minor-version change.

---

## 2026-07-19 - Codex hook adapters must use Codex JSON and keep helper output off standard output

Codex project hooks belong in `.codex/hooks.json` and may use the same lifecycle names as Claude Code, but they are not binary-compatible. Codex command hooks receive JSON through standard input and hook-visible output must be valid JSON; a helper command such as `node scripts/generate-commands-doc.js` writing to standard output corrupts the hook response. Send helper output to `Out-Null` or standard error, then emit only the documented Codex response object. Do not use `CLAUDE_PROJECT_DIR`: resolve the repository from the hook script location or `git rev-parse --show-toplevel`. Codex `PostCompact` does not expose the Claude transcript payload, so persist only documented fields such as `turn_id` and `trigger` and use a reminder rather than claiming full context reinjection.

---

## 2026-06-22 - `extensionKind` must be `["ui"]` only for an SSH client; `"workspace"` re-opened the "host list empty in a Remote-SSH window" bug

**Applies to all client OSes** — Windows, macOS, Linux. This is about *which extension host* SSH Lite runs in, not the user's OS.

**What happened**: A user's colleague used VS Code's built-in Remote-SSH to open a server. In their **local** VS Code, SSH Lite listed saved hosts and Add Host worked; inside the **Remote-SSH window**, SSH Lite showed **no host list and could not add a host**. This was a recurrence of the v0.8.17 placement bug (the 2026-05-22 entry below) — a backward-compatibility regression, the worst kind for a host-config extension.

**Root cause**: SSH Lite's host list lives in VS Code user settings (`getConfiguration('sshLite').get('hosts')`, written with `ConfigurationTarget.Global`) and it reads `~/.ssh/config` via `os.homedir()` — both only meaningful on the user's own machine. `package.json` declared `extensionKind: ["ui", "workspace"]`. The `"workspace"` entry only makes the local (UI) host *preferred*, not *enforced*. Any copy that ended up on the remote workspace extension host — installed via the Marketplace "Install in SSH: \<host\>" button, or carried over from before v0.8.17 when "workspace" was the default — reads the **server's** settings (empty) and the **server's** home, so the local host list is invisible and Add Host writes to the wrong scope.

**Why one user hit it and another didn't**: identical build. The symptom depends on per-user, per-machine install state — only the colleague had a Remote-SSH window whose *active* SSH Lite copy lived on the server. "Works on my machine" proves nothing about extension-host placement; it is decided by where each user installed the copy, not by the vsix.

**Lesson**:
- For an extension whose configuration/identity lives on the user's machine (SSH/FTP clients, anything reading local `~/.ssh`, local secrets, or `ConfigurationTarget.Global`), declare `extensionKind: ["ui"]` — **a lone `"ui"`, never `["ui","workspace"]`**. A *preference* is not *enforcement*: as long as `"workspace"` is allowed, a remote-host copy can be the active instance and will read the wrong machine's state. The "chained SSH from a remote server" use case `"workspace"` was meant to enable is fundamentally incompatible with "saved hosts always visible" — drop it.
- **A user's `remote.extensionKind` setting overrides the shipped manifest.** Even when SSH Lite v1.0.5 declares exactly `["ui"]`, an entry such as `"hybr8.ssh-lite": ["workspace"]` can force it back onto the Remote - SSH server and recreate the empty-host symptom. The activation field `platform: process.platform` identifies only the operating system, not the extension-host location; it distinguishes local Windows from remote Linux, but is inconclusive when both machines run Linux. For a same-version discrepancy, run the built-in **Developer: Show Running Extensions** command (available in every normal VS Code installation; no developer mode required), inspect `remote.extensionKind` in both local and Remote settings, then remove the SSH Lite override or set it to `["ui"]` before reinstalling or reloading. Do not conclude that `["ui"]` alone makes remote placement impossible without checking this user override.
- **A backward-compat regression test belongs at the manifest level too.** `src/__tests__/manifest/extensionKind.test.ts` reads `package.json` and asserts `extensionKind` deep-equals `["ui"]` and never contains `"workspace"`. Behavioural unit tests that *mock* `extensionKind` (like `extension.activate.test.ts`) cannot catch a manifest value drifting — assert the shipped manifest constant directly.
- `extensionKind` placement is decided by VS Code from the manifest plus any user override; it is **not** reproducible on a Docker SSH server. Do not expect Docker or chaos tests to cover it — the manifest unit test is the regression net. On upgrade, VS Code normally re-evaluates `extensionKind` and self-heals existing remote-host installs, but an explicit `remote.extensionKind` override can prevent that relocation and must be cleared separately.

---

## 2026-06-16 - Making a positional-composite-key field optional is a whole-codebase change, not a type tweak

**Context**: design to make `IHostConfig.username` optional (an "endpoint" host = `host:port` with no account yet, accounts added later via "Add User"). A 5-agent full-source audit found the change ripples far past `types.ts`. Reusable gotchas for ANY time a field that participates in a composite id/key (`a:b:c`) becomes optional or gains an empty/sentinel value:

- **`${undefined}` interpolates to the literal text `"undefined"`, not an empty segment.** ids built as `` `${host}:${port}:${username}` `` become `"host:port:undefined"` — poisoning credential keys, tab prefixes (`connectionPrefix.ts`), and import conflict detection. Fix: normalise the optional field to `''` and centralise build/parse in ONE helper (`buildHostId`/`parseHostId`) that splits from the RIGHT (last segment may be empty; first segment may itself contain `:` for IPv6). This also fixes the pre-existing IPv6 `split(':')` corruption that was already latent at `HostService` removeHost/renameHost/setTabLabel, `FileDecorationProvider`, `PortForwardTreeProvider`.
- **Empty string is falsy, so existing `!x` guards silently DROP the record.** `if (!h.username) continue;` at load/export/import quietly deletes every endpoint with no error. Audit every truthy guard on the field and make it intent-aware (`!h.username && !h.isEndpoint`). Add an explicit boolean flag rather than detecting "emptiness" — the flag is self-documenting and survives round-trips.
- **`.toLowerCase()` / string ops on the now-optional field crash at runtime** (`HostTreeProvider.matchesFilter`). TypeScript only catches these once the type is actually `string | undefined`; until then they are landmines.
- **Collapse the blast radius with ONE chokepoint.** Most cosmetic `undefined@host` bugs lived on the "connected" path. A single guard that makes an endpoint un-connectable (at `ConnectionManager`/`ConnectionFactory`, plus the empty-username guard `SSHConnection` already had but `FTPConnection` did NOT — FTP `client.access({user:''})` silently logs in anonymous) makes all of them unreachable. Find the one boundary that gates the whole class before fixing N call sites.
- **VS Code settings schema** (`package.json contributes.configuration`) independently declares the field required — an optional runtime value flags the whole settings array invalid in the Settings UI. Update the schema too.
- **Export/import is the highest-risk surface**: types (`ExportedHost`), per-entry validation, envelope version + a `containsEndpoints` flag for forward-compat, and any module with its OWN local id builder (`connectionSyncCommands.ts` had a private `hostId()`) must all be updated or conflict detection silently breaks. Full checklist: `docs/specs/2026-06-16-connect-time-accounts-audit.md`.

---

## 2026-06-14 - Running the FTP docker suites: containers are torn down between separate jest runs

**Gotcha**: `jest.docker.config.js` shares one `globalSetup`/`globalTeardown` for ALL docker tests (SSH and FTP). The teardown runs `docker compose -f test-docker/docker-compose.yml down`, which removes **every** service in that compose file - including the manually-started `ftp` (vsftpd, 2207) and `ftp-pure` (pure-ftpd, 2208) containers. So each separate `npx jest --config jest.docker.config.js -- docker-ftp` invocation leaves the FTP containers gone; the NEXT FTP run must `docker compose -f test-docker/docker-compose.yml up -d ftp ftp-pure` again and re-pay the pure-ftpd cold-boot warmup (30-90s of cert + DH-param generation, absorbed by `connectWithRetry` in `ftpTestHelpers.ts`). The SSH containers (2201-2204) auto-start via `globalSetup`, but the FTP ones do not - only the teardown touches them. **Rule when re-running FTP tests N times**: restart `ftp ftp-pure` before each run, or run all FTP suites in ONE jest invocation (`-- docker-ftp` matches all four) so the single teardown happens once at the end.

**Verification result (issue #9 FTP feature)**: full audit found NO bugs and backward-compat SAFE. compile 0 errors; unit 1863 pass (x2, stable); docker-ftp 71 pass (real vsftpd + pure-ftpd + explicit FTPS); docker-ssh 140 pass (proves the shared `IConnection` refactor did not regress SSH at runtime); stress+fileservice re-run 52 pass (serialization queue is not flaky). Backward compat rests on: optional `connectionType` defaults to `'ssh'` (`getConnectionType` in HostService), SSH `contextValue`s unchanged with FTP getting a `.ftp` suffix, SSH-only menu `when` clauses using `(?!\.ftp)` negative-lookahead, and `capabilityGuard` (`ensureCapability`/`assertCapability`) backstopping every SSH-only service sink so an SSH-only call on an FTP connection warns/throws instead of a TypeError.

---

## 2026-06-13 - Design skills (frontend-design + canvas-design) vendored for webview / NPC work

**Infra**: two Anthropic design skills are vendored under `.claude/skills/` (committed; `.vscodeignore` `.claude/**` keeps them out of the `.vsix`). Use them - do not hand-roll UI aesthetics:

- **`frontend-design`** when building or reshaping ANY webview UI - the 5 webviews: Search, Support/NPC, Connection Import, Donate, Server Monitor (each = panel/view `.ts` + `webview-src/` where applicable). Outputs working HTML/CSS/JS; its description triggers on "building new UI or reshaping an existing one".
- **`canvas-design`** when crafting static visual art or picking type: the pixel-art **NPC** coder mascot (Support view), marketplace screenshots, donate art, icons. Outputs PNG/PDF (NOT web UI, NOT the HTML5 `<canvas>` API) and bundles a pixel/display font library (`.claude/skills/canvas-design/canvas-fonts/`, e.g. Pixelify Sans, Silkscreen). Use it for art direction + fonts, then port the look into the webview code.
- Source / re-sync: upstream `anthropics/skills`; full provenance + clone commands in `.claude/skills/porting-ai-docs/references/catalog.md`. CLAUDE.md "Webview / UI & Visual Design Skills" has the per-webview map. Keywords: webview, UI, NPC, mascot, panel, donate, search panel, monitor, design, font, giao dien.

---

## 2026-06-11 - Native remote search tools (ripgrep/fd/parallel-grep/plocate) with per-server auto-detection + 3-tier fallback

**Feature**: remote search/filter now detects and uses faster OS-native tools per connection instead of hardcoding `grep -rnHI` / `find`. See `.adn/features/search-system.md` ("Native tool selection"). Pure command construction lives in `src/connection/searchCommandBuilder.ts` (no ssh2/vscode — fully unit-testable); `SSHConnection.searchFiles()` probes once per connection, selects a strategy, executes, and falls back. Reusable lessons:

- **busybox `grep` silently returns 0 results with `--include`/`--exclude-dir`.** busybox grep does NOT support those GNU flags: it exits 2 and prints to stderr, but the legacy command's `2>/dev/null | head` swallowed both → a content search WITH a file filter returned an empty result set and looked like "no matches" (a latent LITE "true data, no missing" violation that the docker images masked because `Dockerfile.sshd`/Alpine all `apk add grep findutils coreutils`). **Rule**: when shelling out with GNU-only flags, detect the tool flavor (`grep --version` → "GNU grep") and use a portable construction for non-GNU (`find -print0 | xargs -0 grep -nH`); add a busybox docker image (no GNU userland) so the gap can't hide. Never let `2>/dev/null` hide a tool-incompatibility that yields wrong (fewer) results.

- **ripgrep needs `--no-ignore --hidden` to match `grep -r` semantics.** `grep -r` respects no ignore files and walks hidden files; rg by default skips `.gitignore`d and hidden files. Swapping grep→rg WITHOUT those two flags silently returns FEWER results. The flag presence is asserted by an un-deletable unit test with a comment explaining why. rg may return a SUPERSET (it matches UTF-16-BOM files grep -I skips) — that is allowed under "true data" (more true results, never fewer) and documented.

- **rg can emit non-`file:line:text` lines** ("path: binary file matches ...") that grep -I silently skips. The content parser drops lines whose second colon-field is not numeric ONLY on the rg path (`requireLineNumber` flag on `BuiltSearchCommand`); the legacy grep path keeps its exact behavior.

- **`LC_ALL=C` speeds grep but can drop matches — guard it.** Only safe when NOT regex, query is pure ASCII, AND (case-sensitive OR no letters). GNU grep `-i` in a UTF-8 locale Unicode-case-folds (U+212A KELVIN matches `k`); C locale would silently miss those lines. `shouldUseCLocale()` encodes the predicate; case-sensitive ASCII fixed-string is provably byte-identical (UTF-8 self-synchronizing).

- **find `! -path '*/dir/*'` still DESCENDS the excluded dir, then filters.** Switching to `\( -name 'dir' \) -prune -o <match> -print` stops descent entirely (big win on node_modules/.git) and is busybox-safe. Explicit `-print` is mandatory once `-prune` is present, else the pruned branch also prints. Equivalent-or-identical result set to the old excludes.

- **Three-tier fallback so a native tool can never make search worse than grep/find:** (1) detection — missing tool/probe failure → legacy from the start; (2) execution — native commands omit `2>/dev/null` so stderr is visible; `shouldFallbackToLegacy({resultCount, stderrText, aborted, execError})` re-runs the legacy command ONCE when the native one errored or returned 0-with-stderr (the silent-exit-2 class), but NOT on a clean 0 (genuinely no matches — re-running would double server load, LITE) nor on user-abort; (3) memory — after a fallback the tool is marked degraded on the connection's `RemoteSearchTools` cache so later searches skip it. Reconnect re-probes (a fresh `SSHConnection` is created per connect).

- **Detection is lazy + user-triggered (LITE).** The probe (`buildToolProbeCommand()` — one POSIX/busybox-safe exec returning tool paths + grep/xargs flavor + `uname -s` + `nproc`) runs INSIDE the first `nativeTools:'auto'` search, memoized via `_remoteToolsPromise` (same pattern as `_sftpPromise`), never at connect time. `parseToolProbeOutput()` never throws on garbage/partial output and requires absolute paths (rejects shell-builtin names from `command -v`).

- **Refactor proof = exact-string tests stay green.** The byte-identical-grep unit tests (`SSHConnection.test.ts` "searchFiles") were the contract for extracting the builders; only the find tests changed (for `-prune`). Setting default: `sshLite.searchNativeTools` defaults to `'auto'`, but the `searchFiles` option defaults to `'off'` so any caller that doesn't pass it (and every existing unit test) stays on the legacy path with no probe — callers (`SearchPanel`, `FileTreeProvider`) read the setting and pass it explicitly.

- **Indexed-search gotchas (opt-in plocate + client snapshot, found in code review):**
  - **A prefix `grep -F -- '<basePath>'` must carry a trailing slash.** `grep -F -- '/home/alice'` ALSO matches `/home/alice2/...`; with a `| head -N` after it, those sibling false-positives eat the budget and silently drop real `/home/alice/...` results (LITE no-missing break) — even though a later client-side `startsWith('/home/alice/')` filter would have removed them, the data was already lost at `head`. Anchor BOTH the server prune and the client filter with `basePath + '/'`. (`buildLocateCommand`.)
  - **Distinguish user-abort from a real refusal in a result code.** A long index build returned `{refused:'too-large'}` on `signal.aborted`, so cancelling showed a bogus "folder too large" warning. Give abort its own `'aborted'` code and have the command no-op silently on it. Any cancellable long task that returns a status union needs a dedicated cancelled state, distinct from failure states.
  - **`stat -c %y` is unparseable by `Date.parse` (nanoseconds + ` +0000`); use `%Y`** (integer epoch seconds) for any mtime you'll compute an age from.
  - **A filename index must REFUSE rather than truncate.** `buildIndex` passes `maxResults = cap` and treats `rows.length >= cap` as "possibly truncated → refuse" — never store a partial filename index (it would silently miss files). Surface the cap to the user.
  - **Client snapshot key must be host-stable, not connection-id.** `connectionId` changes every reconnect; key snapshots by `host:port:user::basePath` so they survive reconnects. (`FilenameIndexService.hostKey`.)

---

## 2026-06-10 - Connection Import/Export/Sync + Google Drive OAuth (issue #11): secret-free exports, drive.file scope, loopback+PKCE, async-return-unwrap

**Feature**: see `.adn/features/connection-portability.md` for the full design. Key reusable lessons:

- **Export what the user SEES, not just what you store.** The SSH Hosts panel shows `getAllHosts()` = `~/.ssh/config` hosts + saved hosts (merged, deduped). The first cut of export read saved-only (`sshLite.hosts`), so a real user with 19 saved + 82 ssh-config hosts got an export of 19 and a "19 connections" popup — silent data loss + a count that didn't match the panel (LITE "true data, no loss" violation). **Rule**: any export/backup/sync of a list the user perceives must be sourced from the SAME function that builds the panel/visible view, not from one underlying store. Here: `getAllHostsForExport()` returns the full deduped `getAllHosts()` set. Confirm the count by reading the user's actual `sshLite.hosts` (in `%APPDATA%/Code/User/settings.json`) AND `~/.ssh/config` Host entries — don't trust a single source.
- **Export the unexpanded path, not the resolved one.** `getAllHosts()`/`loadSSHConfigHosts()` run `expandPath()` (`~/.ssh/id_rsa` -> `/home/alice/.ssh/id_rsa`), machine/OS-specific and broken on another box. For portability: saved hosts read the RAW stored value (`getSavedHostsForExport()` reads `sshLite.hosts` directly so `~` survives); ssh-config hosts get their expanded path **collapsed back to `~`** (`expandPath` is just `p.replace('~', os.homedir())`, so reverse it with `startsWith(home)`). On import all hosts become `source: 'saved'`; dedup-by-id keeps the panel clean on the same machine and restores hosts whose `~/.ssh/config` is absent on a new machine.
- **Secrets never leave SecretStorage.** Exports carry only credential metadata (label/type/key-path) + pinned folders; an imported password credential has no stored secret, so `SSHConnection.buildAuthConfig` prompts on first connect (proven in `docker-ssh-import.test.ts`). The "no secret" guarantee is enforced two ways: a whitelist in `CredentialService.exportMetadata()` (strips any planted field) AND a `CredentialType` allowlist on import (`importCredentialMetadata` drops creds whose `type` isn't `password`/`privateKey`, so a crafted file can't pollute the credential index). Regression: `ConnectionPortabilityService.test.ts` plants a secret and asserts it is stripped.
- **Google Drive from an extension = loopback + PKCE (S256), Desktop client, `drive.file` scope.** `drive.file` and `drive.appdata` are NON-sensitive scopes — they avoid Google's costly CASA security assessment that the broad `drive`/`drive.readonly` scopes trigger. Use `drive.file` for a user-visible synced file. A Desktop client's "client secret" is NOT confidential (it ships in the extension); PKCE is the real protection, so shipping it is fine. While the OAuth consent screen is in "Testing", Google expires refresh tokens after 7 days — must publish to "In production". Do it all with raw `fetch` (Node 18+/global) — do NOT add `googleapis` (~30 MB). Upload host is `/upload/drive/v3/...`; metadata/list/download is `/drive/v3/...`; download needs `alt=media`. Tokens go in `vscode.SecretStorage`, refresh-then-retry once on HTTP 401.
- **`return somePromise` inside an `async` function is auto-unwrapped** — the async wrapper adopts the inner promise, so a caller's `await fn()` gets the resolved value, NOT a (truthy) Promise. So `async ensureSignedIn() { ...; return drive.isSignedIn(); }` is correct even without an inner `await`. Don't "fix" a missing `await` on a returned promise inside an async function as if it were a truthy-Promise bug — write a test first; it'll pass. (Add `return await` only for clearer stack traces, not correctness.)

## 2026-06-10 - Error handlers that fire a refresh must record the failure FIRST (issue #13); keybindings pass no tree-item args (issue #10)

**Issue #13 (infinite loop, frozen UI, notification spam)**: `loadDirectoryAndRefresh()`'s `.catch()` deleted the `loadingItems` key and then fired `_onDidChangeTreeData`. The refresh re-entered `getChildren()`, which saw "not cached, not loading" and started the load again → fail → notify → refresh → load, forever. **Rule**: in any retry-able async flow where the FAILURE handler itself triggers the code path that starts the work (here: tree refresh → `getChildren`), the handler must persist a "this failed, do not auto-retry" marker BEFORE triggering it, and the entry point must check that marker. Clearing the in-flight flag alone re-arms the loop. Retry must be tied to an explicit user action (refresh button, navigation, reconnect) — which also matches LITE (user-triggered only). Implemented as `failedLoads` map + `LoadErrorTreeItem` in `FileTreeProvider`; regression: `FileTreeProvider.issue13.test.ts`.

**Issue #10 follow-up ("SSH clipboard is empty")**: VS Code passes tree-item arguments to a command ONLY for context-menu invocations (`(item)`, or `(item, items[])` with multi-select). A **keybinding** invocation passes NO arguments, so `copy/cut/rename/paste` handlers guarded by `if (!item) return;` silently did nothing — the v0.9.11 fix made the hotkeys FIRE but they still no-oped, and paste then reported an empty SSH clipboard. **Rule**: every tree-view command that has a keybinding must fall back to `treeView.selection` (the `TreeView` instance from `createTreeView()` — keep it in scope) when its args are undefined, and should give feedback (status bar) instead of returning silently. Shared helper: `resolveTreeSelection()` in `src/utils/treeSelection.ts` (priority: `items[]` > `item` > selection). Audit the OTHER commands when adding a new keybinding — this class of bug recurs per keybinding added.

**Process note**: both bugs were reported by the same user minutes after a release. Hotkey/keybinding fixes need testing via the actual keybinding path (no args), not just the context menu path — unit-test the pure fallback logic and manually drive the hotkey.

**Docker coverage (issue #13 + #12)**: the SFTP-touching fixes got docker integration tests, not just mocks. `docker-ssh-listing-failure.test.ts` seeds a real `chmod 000` dir and proves (a) `listFiles()` actually REJECTS on it (the whole #13 fix depends on that — if it returned `[]` the loop fix would be untested), (b) the real `FileTreeProvider` renders the error item and a `jest.spyOn(conn,'listFiles')` confirms zero re-listing across repeated `getChildren`, (c) the notification fires once, (d) recovery after `chmod 755` + refresh. `docker-ssh-image-open.test.ts` writes a real PNG and a 1.5MB binary, opens through the real `FileService`, and SHA256-compares the on-disk temp file to prove the FULL bytes survived the SFTP round-trip (no truncation) while `vscode.open` was called and `showTextDocument` was not. Both files MUST be added to the `testMatch` array in `jest.docker.config.js` or they silently never run. Wiring a real connection into a provider: `(ConnectionManager.getInstance() as any)._connections.set(conn.id, conn)` (template: `docker-ssh-reveal.test.ts`).

**Tooling gotcha — stale containers block `globalSetup`**: `globalSetup.ts` runs `docker compose up -d --build`, which fails with "container name already in use" if a previous manual run (or the multi-OS / windows-client stack) left fixed-name containers (`sshlite-manual`, `sshlite-test-sudo`, `sshlite-os-*`, `sshlite-test-server-*`) around. Clean slate before a docker run: `docker compose -f test-docker/docker-compose.yml down --remove-orphans`, then `docker rm -f <leftover names>`.

**Feedback (workflow)**: if a task needs docker (real-server tests) and Docker Desktop is not running, ASK the user to start it BEFORE attempting the run — do not silently skip the docker step. The user wants the real-server coverage and will start Docker on request.

---

## 2026-06-10 - Verify a fix against the real INTERACTION/DESIGN model, not just the code path (issue #10, design flaw caught by user)

**Context**: the issue #10 fix made copy/cut/paste/rename fall back to `fileTreeView.selection` when a keybinding passes no tree-item argument. Unit tests passed, the code was correct — but it does NOT fix the reporter's actual scenario. The reporter copies a file by **mouse single-click then Ctrl/Cmd+C**. In VS Code a `FileTreeItem` with `this.command = { command: 'sshLite.openFile' }` (FileTreeProvider.ts ~342) means a single click OPENS the file, and `openRemoteFile()` calls `showTextDocument(doc, { preview: false })` with no `preserveFocus`, so focus moves to the **editor**. The copy keybinding is gated `when: focusedView == sshLite.fileExplorer`, which is now false, so Ctrl+C never reaches the SSH command at all — and even if it did, the tree is no longer focused. The selection-fallback only helps the cases where focus STAYS in the tree: clicking a folder (no editor opens) or arrow-key navigation (preview opens but tree keeps focus).

**Lesson — when fixing a UI bug, model the real user interaction end to end before declaring the root cause, and check for DESIGN flaws, not just code bugs:**

1. **A passing unit test that calls the command with synthetic args proves the handler logic, NOT that the feature is reachable in the real UI.** The keybinding `when` context, focus ownership, and what a click/keypress actually does to focus are part of the bug. Trace: input event → does the `when` clause hold? → which view has focus? → does the command even fire? Only then the handler logic.
2. **Enumerate the input modalities** (mouse single-click, double-click, arrow-key navigation, context menu, command palette, keybinding) and check the fix under EACH. They differ in focus behavior. A fix that works for keyboard navigation can be dead for mouse click.
3. **Distinguish a code bug from a design flaw.** Here the real issue is an interaction-design conflict: "single-click opens + steals focus" vs "Ctrl+C needs the tree focused + an item selected." No amount of handler-side patching fixes that; it needs a design decision (e.g. open with `preserveFocus: true` so the tree keeps focus like VS Code's native Explorer preview, vs. accepting that keyboard-copy requires arrow-key selection or right-click). Surface the design tension to the user instead of shipping a code patch that can't reach the bug.
4. **Reproduce in the real product, not just tests, for any UI/UX bug** — the docker manual-test setup (real server + the actual extension build) would have exposed this immediately. Manual repro is part of "prove it works," especially for focus/keybinding/WebView behavior that mocks cannot capture.

**Resolution (v0.9.13)**: closed by giving `openRemoteFile()` a `preserveFocus` option and passing `preserveFocus: true` from the tree-click `openFile` command — the file opens (permanent tab unchanged) without stealing focus, so the tree keeps focus + selection and Ctrl/Cmd+C/X/F2 work right after a click (matches VS Code's native Explorer). Callers that should land in the editor (create-file, new-file-as-root, search go-to-line) omit the option and keep focus-the-editor. The selection-fallback from layer 1 still does the actual copy off `fileTreeView.selection`. Two layers, both needed: the command must (a) be reachable with the tree focused AND (b) find the item — fixing only one leaves the bug.

---

## 2026-06-07 - Changing code that backs a past fix: re-prove the old invariant (issue #8)

**Context**: GitHub issue #8 asked for compact editor tabs (drop the `[user@host]` prefix). The fix edits `buildLocalTempPath()` in `src/utils/connectionPrefix.ts` - the SAME function that carries the issue #6 collision-free-temp-path fix. The user's standing instruction: *when fixing a bug, do not let previously-fixed bugs recur; verify carefully.*

**Lesson**: Editing a function that implements a past fix is the highest-risk place for silent regressions. Before changing it:

1. **Find what it backs.** Grep the file and its tests for issue numbers / read the related `.adn/` doc. `connectionPrefix.ts` backs issue #6 (collision-free paths) and feeds issue #7 (reveal). The change must touch ONLY the new concern (the filename prefix) and leave the load-bearing part (the `connHash`/`dirHash` directory layout) untouched.
2. **Add a regression assertion for the OLD invariant under the NEW behavior.** The new test "keeps temp paths collision-free across folders regardless of prefix mode (issue #6 invariant)" proves dropping the prefix still gives same-named files in different folders distinct temp paths.
3. **Re-run the prior regression tests**, not just the new ones - unit (`connectionPrefix.test.ts`) and docker (`docker-ssh-collision.test.ts`, which calls `getLocalFilePath` in the default mode).

**Design note (issue #8 itself)**: SSH Lite opens a remote file as a local temp file, so the temp filename IS the editor tab title (no API to set a custom label for a plain text editor). The prefix is therefore baked into the filename. `setTabPrefixMode()` + `buildTabPrefix()` keep the pure path builder decoupled from vscode settings (extension.ts pushes the `sshLite.editorTabPrefix` value in on activation + on change, validated against the known modes), mirroring the existing `registerTabLabel()` pattern. The prefix is cosmetic only: save-to-upload keys on `normalizeLocalPath(localPath)` via `getFileMapping()` and the save listener fires on `isInSshTempDir()` (path-based), so no prefix change can misroute an upload.

**Latent bug the prefix-in-filename design hides (found + fixed during issue #8)**: because the prefix is part of the temp filename, `openRemoteFile`'s path-keyed "already open" check (`textDocuments.find(d => d.uri.fsPath === localPath)`) breaks the moment the prefix CHANGES while a file is open. Change `editorTabPrefix` (or a host `tabLabel`), re-open the same remote file, and the recomputed local path no longer matches the open tab -> a SECOND editable temp copy of one remote file opens. Edit both, save both, and they overwrite each other on upload (silent lost edit). This was already reachable pre-issue-#8 through the `tabLabel` command. Fix: `findOpenLocalPathForRemote(connectionId, remotePath)` scans `fileMappings` for a still-open doc matching the remote file by connection+path (NOT filename) and `openRemoteFile` focuses it first. **General rule**: if a temp filename encodes mutable display state, never use that filename as the identity key for "is this already open / is this the same resource" - key on the stable identity (connection + remote path) instead. This bug lives only in in-memory mapping + editor state (no SSH/SFTP/event-loop), so a unit test in `FileService.crud.test.ts` is the correct and sufficient level; docker/chaos do not apply.

**Pre-existing latent bug found during review (NOT introduced by issue #8, not fixed here - out of scope)**: cross-restart orphaned-file recovery (`sshLite.reconnectOrphanedFile` + `detectOrphanedSshFiles`) is already dead code in the current temp-path layout. It depends on `parseHostInfoFromPath()` (`extensionHelpers.ts`) finding a literal `[SSH]` segment and reading the segment *before* it as the host hash. But (a) `getConnectionPrefix()` returns `'SSH'` only when the connectionId has fewer than 3 colon-parts, and real ids are always `host:port:username`, so files are `[user@host]`, never `[SSH]` - `parseHostInfoFromPath` returns null and recovery bails with "Cannot determine server from file path"; and (b) post-issue-#6 the segment before the filename is `<dirLabel>_<dirHash>`, not `<connHash>`, so even the hash it would extract is wrong. `none` mode (issue #8) does not regress this because the default `userAndHost` mode is equally affected. Proper fix (future): drive recovery off the `.sshLite-metadata.json` sidecar (`getRemotePathFromMetadata` already exists and is filename-independent) instead of parsing the filename.

---

## 2026-06-06 - Temp-file path must encode the remote FOLDER, not just the basename (issue #6); plus tooling gotchas

**Context**: GitHub issue #6 — two remote files with the same basename in different folders (`/var/www/domainA/index.php` and `/var/www/domainB/index.php`) opened the wrong content, and saving one could upload to the other. Root cause + reusable gotchas:

- **`getLocalFilePath` derived the temp path from `connHash + basename` only**, so same-named files on one server mapped to ONE temp file (`<tempDir>/<connHash>/[user@host] index.php`). The in-memory `fileMappings` (keyed by localPath), the on-disk `.sshLite-metadata.json` (keyed by basename), and VS Code's "already open" check all then collapsed both files together → wrong content shown, and `handleFileSave` could upload edits to the wrong `remotePath`. Fix: a per-remote-folder subdirectory `<tempDir>/<connHash>/<dirLabel>_<dirHash>/[prefix] <basename>` (hash of `path.posix.dirname(remotePath)`), and move metadata INTO that subdir so its basename key is unique per folder. The path builder is now one shared helper `buildLocalTempPath()` in `src/utils/connectionPrefix.ts`. **Rule**: any local cache/temp path that must be 1:1 with a remote file has to include the full remote path (or a hash of it), never just the basename. **And check EVERY operation, not just open/edit** — the same basename-only collision existed in 7 auxiliary temp paths (read-only view, large-file preview, server-backup diff, local-backup diff, upload diff, remote diff, backup view) that lived FLAT in `tempDir` with no folder AND no connection hash, so they collided across folders and across servers. They now use `buildAuxTempFileName(kind, connectionId, remotePath)` = `<kind>-<hash(connId:remotePath)>-<basename>`. Audited the rest: cross-host copy/paste is in-memory (no temp), `RemoteDiffService` uses `fs.mkdtempSync` (unique dir/call), download-to-user writes a user-chosen URI, backup storage hashes `connId:remotePath` — all already safe. CRUD (rename/move/delete/copy) is remote-to-remote and never stages a basename temp file.

- **TWO copies of the temp-path logic existed** — `FileService.getLocalFilePath` AND `ProgressiveDownloadManager.getLocalFilePath` (large-file path). A fix to one alone leaves large files still colliding. They MUST stay byte-identical, so unify into one helper that both import. And **both must apply the same `normalizeLocalPath`** — PDM previously returned an un-normalized path, so on Windows its uppercase drive letter never matched VS Code's lowercased URI `fsPath` (silently breaking `cancelDownloadByUri` and cross-service reopen). When two code paths build "the same" path, route them through one function and normalize identically.

- **Don't trust a single Grep to prove an import is unused.** After removing `crypto` from two methods, a `Grep "crypto\."` returned "No matches found", so the import was deleted — but a `crypto.createHash` in `saveBackupToDisk` (line ~1201) remained and only `tsc` caught it. Confirm dead imports with the compiler, not one grep.

- **A regex char class can hide a control-char RANGE that the Read tool renders as a space.** `getLocalFilePath`'s original sanitizer was `/[...* -]/` but Read displayed the ` -` as `* -]`, so the `Edit` tool could never match the line and the regex silently failed to strip spaces. Tell with `(Get-Content file)[N].ToCharArray() | %{ [int][char]$_ }` — the "space" was code `0` then `45 31` (NUL, `-`, US). When an Edit "string not found" makes no sense, dump the byte codes.

- **`npm run test:docker` tears the containers DOWN at the end** (globalTeardown runs `docker compose down`, which removes containers). Any fixtures you `docker exec`-seeded for manual UI testing are gone after the suite runs. Re-seed (`up -d web` + `docker exec`) AFTER running docker tests if you still need the data live. Bug-fix regression tests now also live at the docker level — see the `## Testing` bug-fix policy in `CLAUDE.md` and `src/integration/docker-ssh-collision.test.ts`.

---

## 2026-06-06 - VS Code reveal() race: event-driven synchronization + IPC ordering (issue #7)

**Context**: GitHub issue #7 — "reveal in file tree selects the folder, not the file". Root cause: `revealFile()` called `refreshConnection()` (fires `onDidChangeTreeData`) then immediately returned; the caller called `fileTreeView.reveal()` before VS Code's renderer processed the tree refresh, so reveal selected the deepest item in the OLD tree (the folder).

**Fix approach**: event-driven synchronization with IPC ordering guarantee.

1. **`waitUntilVisible(connectionId, remotePath): Promise<void>`** — registers a resolver in `revealReadyCallbacks` keyed by `"connId:path"`. Returns a promise that resolves when `resolveRevealReady()` fires or after a 5-second safety timeout. Mark the timeout with `.unref()` (or `typeof timer === 'object' && timer !== null && 'unref' in timer` guard) so it doesn't prevent the Node process from exiting in tests.

2. **`resolveRevealReady(connectionId, remotePath)`** — fires the resolver for a specific path via `Promise.resolve().then(...)` (deferred microtask). This is the KEY mechanism: called in `revealFile()` AFTER `refreshConnection()` but BEFORE `await visiblePromise`. Because `refreshConnection()` sends its IPC to the renderer synchronously (or as a micro-batch), and `reveal()` is called only after the microtask resolves, the renderer always receives the refresh IPC BEFORE the reveal IPC — guaranteed by FIFO IPC ordering.

3. **`notifyVisible(connectionId, files: IRemoteFile[])`** — called from `getChildren()` as a secondary mechanism. Iterates the files returned by `getChildren()` and calls `resolveRevealReady(connectionId, file.path)` for each. Handles the case where VS Code calls `getChildren()` and the target file appears in the result BEFORE `resolveRevealReady()` fires from `revealFile()` (e.g., if VS Code is very fast).

4. **In `revealFile()` Case A and B**: call `waitUntilVisible()` before any loading, do all loading + `refreshConnection()`, then call `resolveRevealReady()` to release the `await visiblePromise`, then return `createFileTreeItem()`.

**Why not `setTimeout(N)`**: a fixed delay breaks on high-latency servers where N is too short.

**Why `resolveRevealReady()` from `revealFile()` not just `notifyVisible()` from `getChildren()`**: tests don't run VS Code so `getChildren()` is never triggered. Also, when the parent directory is EMPTY (`[]`), `notifyVisible([])` iterates nothing and never fires — the promise would hang until the 5s timeout.

**Test fix**: the `waitUntilVisible` callbacks are now resolved directly by `resolveRevealReady()` called from within `revealFile()` after all loading completes. Tests don't need fake timers or `getChildren()` simulation.

---

## 2026-06-06 - A context-menu command receives the TREE ITEM, not your domain object - normalize the arg

**Context**: `sshLite.editRemoteCron` (and its siblings env / processes / service / run-snippet / push-key) threw "Cannot read properties of undefined (reading 'name')" when launched from a host's right-click menu. Root cause + rule:

- **VS Code passes the tree element as the first command argument for a `view/item/context` menu.** For `view == sshLite.hosts` a connected host row is a **`ServerTreeItem`** (has `.hosts`: an array of host configs, each with `.id` - NOT a singular `.host`, and NO `.exec`); a credential/file-explorer connection row is a **`ConnectionTreeItem`** (has `.connection`: the live `SSHConnection`); file rows are `FileTreeItem`. A handler that assumes the arg is an `SSHConnection` and does `conn.host.name` reads `.name` off `undefined` and the command crashes with the generic "Error running command ...".

- **The shared `pickConnection(prompt, preselect)` helper had `if (preselect) return preselect`** - it trusted the menu arg blindly, so every SSH-Tools command on a `connectedServer` row was broken. Fix (one choke point, `src/commands/sshToolsCommands.ts`): a `resolvePreselect()` that duck-types the arg - real `SSHConnection` (`typeof a.exec === 'function' && a.host`), `ConnectionTreeItem` (`a.connection.exec` is a function), or `ServerTreeItem` (`Array.isArray(a.hosts)` → `ConnectionManager.getConnection(host.id)`); anything else falls back to the quick-pick. Duck-typed on purpose so the commands module does not import the tree-provider classes (avoids a cycle). The alternative pattern (used by `sshLite.monitor` / `quickStatus` in `extension.ts`) is an explicit `instanceof ServerTreeItem | ConnectionTreeItem` check then read `.hosts`/`.connection`.

- **Audit rule**: when adding a command to a `view/item/context` menu, never treat the first arg as your service object. Route host/connection commands through `pickConnection` (now safe) or copy the `instanceof` extraction. Regression covered in `sshToolsCommands.test.ts` ("pickConnection - tree item arguments").

---

## 2026-06-05 - Webview NPC cheering banner: CSS @keyframes overwrite the base transform; `npm run lint` has no config (use `tsc`)

**Context**: added the Vietnam-flag cheering banner above the Support-view NPC (`webview-src/support/`). Reusable gotchas:

- **A CSS `@keyframes` step that sets `transform` REPLACES the element's base `transform` for the animation's duration.** The `.vnbanner` base is `translate(-50%,-50%) rotate(var(--tilt))`; the zoom in/out keyframes animate `scale()`. If a keyframe writes only `transform: scale(...)`, the centring + tilt vanish mid-animation (the banner jumps to top-left and un-tilts). Fix: every keyframe step restates the FULL transform `translate(-50%,-50%) rotate(var(--tilt)) scale(...)`, and the dynamic tilt is an inline CSS var (`--tilt`) so the static keyframes can reference it. General rule: when animating one transform function via keyframes on an element that already has a base transform, restate all the other functions in every step.

- **Separate "animated" from "positioned" transforms onto different elements so they don't fight.** OUTER `.vnbanner` owns the keyframe scale + rotate (+ its `top` is updated per-frame to follow the head bob, independent of `transform`); INNER `.vnbanner-inner` owns `translateX(var(--shift)) scale(var(--fit))` for the random horizontal shift + overflow fit. One element can't host two competing `transform` sources (a per-frame JS write would stomp the keyframe), so split them across parent/child. Writing `el.style.top` each frame is fine — `top` and `transform` are independent properties.

- **`npm run lint` now works (added the root `.eslintrc.js` in v0.9.5).** The deps (`eslint@^8`, `@typescript-eslint/*@^6`) were always installed but there was no root config, so `eslint src --ext ts` errored with "couldn't find a configuration file". The config is eslintrc-format (not flat) and deliberately relaxes rules the codebase relies on — most importantly **`no-var` is OFF only for test/mock files** because `@swc/jest` requires `var` in `jest.mock()` factories (do NOT make `no-var` global), plus `no-constant-condition:{checkLoops:false}` for guarded `while(true)`, and `no-explicit-any`/`no-non-null-assertion` off. Lint is green (0 errors); ~62 pre-existing unused-var findings remain as **warnings** (don't fail the build). `tsc` (`npm run compile`) is still the type gate. Editing `webview-src/support/*` has no runtime effect until `compile:webview` rebundles `media/support/`.
- **Don't "fix" a lint error in core ssh code by tightening a non-null assertion blindly.** Changing `map.get(id)?.host!` → `map.get(id)!.host` LOOKS equivalent but is NOT at runtime: `?.host` returns `undefined` safely when the entry is absent, while `!.host` throws (the `!` is compile-only). It broke the "disconnect non-existent connection" test. The lint-safe AND behaviour-preserving form is `map.get(id)?.host as IHostConfig` (keep the optional chain, cast instead of assert).

---

## 2026-06-05 - SSHConnection log tests were host-dependent (real `fs`); and "broken lock" was really a stale `node_modules`

**Context**: after a fresh `npm install` let the unit suite run, 3 `SSHConnection.logs.test.ts` tests failed (`auth-methods`, `error`, `close` all saw 0 logs). Misdiagnosed twice before finding root cause. Reusable gotchas:

- **`buildAuthConfig()` throws `"No authentication method available"` when there's no key + no agent + no password — and `fs` is NOT mocked in these tests.** So on a machine with no default `~/.ssh/id_rsa|id_ed25519|id_ecdsa`, the no-credential path collects nothing, throws at the empty-check *before* setting `tryKeyboard`, and `connect()` rejects — so `auth-methods` never logs and the `error`/`close` handlers (registered later in `connect()`) never exist. The tests passed or failed **by accident of the host's `~/.ssh`**. Fix: mock `CredentialService.getOrPrompt` to resolve a password so an auth method always exists, independent of the host. Anything that calls `connect()`/`buildAuthConfig()` in a unit test must provide an auth method or mock `fs`.

- **Don't assume a fixed microtask-tick count to observe async effects.** The old `await Promise.resolve()` ×2 assumed `buildAuthConfig()` resolved within 2 ticks; that's brittle (the auth path can gain awaits). Poll the observable effect instead — a `flushUntil(cond, maxTicks)` helper that yields microtasks until the log appears / handler is registered. NOTE: polling only works once the awaited call actually resolves — if it *throws* (as above), no amount of flushing helps, which is the tell that the cause is logical, not timing.

- **A lockfile that "looks broken" is usually a stale `node_modules`, not a bad lock.** Symptom was "`@swc/jest` not found" → I assumed `package-lock.json` was missing devDeps. It wasn't: the committed lock (v3) already listed them; `node_modules` was just physically incomplete (interrupted install). Test of truth: **`npm ci`** — it errors if the lock is out of sync with `package.json`, and succeeds (without modifying the lock) if the lock is sound. `npm install` can rewrite the lock cosmetically (re-resolving patch versions) even when it's fine, so an `M package-lock.json` after `npm install` is NOT evidence the lock was broken. Use `npm ci` to repair `node_modules`; revert opportunistic `npm install` lock churn.

---

## 2026-06-05 - Docker test server identity is asserted in 3 files; `test:docker` removes containers on exit; verifying a remote shell prompt on Windows hits Git-Bash path mangling

**Context**: renamed the 3 basic test-server hostnames to production-style (`hybr8-prod-web-01` / `-api-01` / `-db-01`) and layered a rich seed tree (`test-docker/seed-showcase.sh`, run from `Dockerfile.sshd` via a `SERVER_FLAVOR` build arg) for screenshots + richer tests. Reusable gotchas:

- **A test server's hostname is coupled across 3+ files — rename them together or the suite goes red.** The container hostname (`docker-compose.yml` `hostname:`) is hard-asserted in `src/integration/docker-ssh.test.ts` (`expect(h).toBe('hybr8-prod-web-01')`, multiple sites + an `toEqual([...])` array), mirrored in `src/chaos/ChaosConfig.ts` (`BASIC_SERVERS[].hostname` **and** `.label`) and keyed in `src/chaos/ContainerHealthMonitor.ts` (`SERVER_CONTAINER_MAP` label→container). Cosmetic-only labels live in `docker-ssh-tools.test.ts` / `docker-ssh-download.test.ts`; `ServerMonitorService.test.ts` has a *parser fixture* string (not a live server). Grep the old name repo-wide before changing.

- **`npm run test:docker` (jest.docker.config.js) has a globalTeardown that STOPS AND REMOVES the containers.** If you brought servers up for manual use / screenshots, running the docker suite deletes them — re-run `docker compose -f test-docker/docker-compose.yml up -d web api db` afterward. Images are pre-built so it's fast.

- **Seed additively — never drop the legacy fixtures.** `docker-ssh.test.ts` / multios assertions depend on exact paths+content: `projects/src/app.ts` (contains `console.log`+`hello world`), `projects/src/todo.ts` (`TODO`+`fix bug`), `projects/package.json` (valid JSON, `name:"test"`), `logs/app.log`, `big/huge.log`, `admin/configs/server.conf` (`server.port`)+`db.conf`. The showcase seed only ADDS `showcase/`+`workspace/`+dotfiles; keep the Dockerfile's original RUN blocks.

- **SSH Lite's terminal is a non-login interactive shell → it sources `~/.bashrc`, NOT `~/.profile`/`~/.bash_profile`.** `TerminalService` calls ssh2 `.shell({term},{env})` with no `bash -l` / leading-`-` argv (see `SSHConnection.shell()`). So a custom prompt/env/aliases for the remote box go in `~/.bashrc`. (sshd sets `HOME` from `/etc/passwd`, so `~` resolves to `/home/<user>`.)

- **Windows verification trap: `docker exec -e HOME=/home/testuser ...` gets path-mangled by Git-Bash/MSYS** into `HOME=C:/Program Files/Git/home/testuser`, so the shell can't find `~/.bashrc` and you wrongly conclude the rcfile isn't sourced. Prefix the command with `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'` (or run via the `Bash` tool / WSL) when passing absolute Unix paths as args to native `.exe`s. Also note `bash -i -c '...'` does NOT source `~/.bashrc` (PS1 resets under `-c`); to inspect a real interactive PS1, pipe commands to `bash -i` on **stdin** instead.

---

## 2026-06-05 - `onDidChangeTextDocument` can't tell the user from another extension; attribute by change SHAPE + selection KIND, not timing. Popups over a zoomed canvas need a CSS scale var

**Context**: the NPC showed the local user's name label when **Claude Code (or a formatter) edited a file** — `onDidChangeTextDocument` fires identically for user typing and another extension's programmatic edit. A timing guard ("AI active within 2s") was unreliable (the AI's transcript write and its file edit don't always overlap → name still leaked). Reusable gotchas:

- **There is no "who edited this" API.** Distinguish by **intrinsic** signals: a document change is the user only when it is **keystroke-shaped** (`contentChanges.length === 1 && text.length <= 2 && rangeLength <= 2`) — bulk/multi-range inserts are programmatic (Claude/formatter). For cursor moves use **`TextEditorSelectionChangeKind`** (1=Keyboard, 2=Mouse = user; 3=Command = programmatic) — the one place VS Code *does* tell you. Use numeric literals (`e.kind === 1 || e.kind === 2`), the enum may be absent in the test mock. Keep an "AI active" timing check only as a secondary guard, never the primary signal. SSH Lite's own terminal input is always the user (another tool can't type into it).

- **Floating DOM popups over a CSS-scaled canvas don't scale with it.** The canvas internal res is fixed (160px) and CSS scales the display width; popups positioned by `offsetWidth` fractions move correctly but their `font-size`/padding stay fixed → they look huge when the art is zoomed out. Fix: publish `--npc-scale = canvas.offsetWidth / canvas.width` as a CSS var on the popups' container (update on zoom + `resize`), and size popups with `font-size: calc(8px * var(--npc-scale))` + `em` padding.

---

## 2026-06-05 - AI tools have NO real-time activity API, but most expose installable prompt-submit HOOKS — push to a beacon instead of reading transcripts; write the user's config defensively

**Context**: a user relayed a claim that "Claude Code publishes an API so an external extension knows when it is typing/thinking/implementing." Verified false. First built a transcript-tail-reading "Mode B" (`npcAiState`, v0.9.2), then — after verifying every tool — replaced it with an opt-in **hook installer** (v0.9.3) and reverted Mode B. Reusable facts:

- **No published AI-tool VS Code API, no real-time activity surface for third parties.** `vscode.extensions.getExtension('anthropic.claude-code').exports` carries no activity object. A web page is one shared sandbox (any script sees all events); VS Code isolates every extension (separate Extension Host process) and webview (sandboxed iframe), so cross-extension visibility requires a published API the other side does not provide. Unaided, the only signal is the tool's **transcript file changing** (`AiActivityWatchService` watches it via mtime only — never reads content).

- **The better signal is the tool's own prompt-submit HOOK, not reading its files.** 6 of the AI tools SSH Lite supports expose user-installable hooks that run a shell command on prompt-submit and pipe the prompt JSON on stdin. **Verified, safely-writable** for Claude Code (`~/.claude/settings.json`, `UserPromptSubmit`), Codex (`~/.codex/hooks.json`, `UserPromptSubmit`), Gemini (`~/.gemini/settings.json`, **`BeforeAgent`** — no `UserPromptSubmit`), Cursor (`~/.cursor/hooks.json`, `beforeSubmitPrompt`), Copilot (`~/.copilot/hooks/*.json`, `userPromptSubmitted`). The prompt-text field is **`prompt`** on stdin in all five. **Cline** is UI-only (script-in-directory + in-app toggle, macOS/Linux only — nothing safe to auto-write); **Aider/Roo** ship no hooks. Have the hook write a tiny beacon and watch that one file — you read nothing the tool owns.

- **BIG caveat — the Claude Code VS Code EXTENSION does NOT run hooks at all (any scope).** Hooks only fire in the Claude Code **CLI** (including `claude` in VS Code's integrated terminal), NOT in the native VS Code extension panel. It is scope-agnostic: user-global `~/.claude/settings.json`, project `.claude/settings.json`, and `.claude/settings.local.json` all fail in the extension — its debug log literally shows `Found 0 hook matchers` (it never parses the `hooks` section). Documented as anthropics/claude-code #15021, #16114; feature request #21736 open, no timeline. Consequence for any "react to the AI" feature: a settings.json hook is useless for the Claude extension; you only have the transcript-file watch (fires when Claude WRITES output, not during the "thinking" phase, which has no observable signal at all). Cursor/Copilot **do** run their in-IDE hooks; Codex/Gemini are CLIs. So: don't promise prompt-text reaction for the Claude VS Code extension — only for terminal CLI usage + Cursor/Copilot.

- **Schema families differ — do NOT reuse one shape across tools.** Claude/Codex/Gemini are **nested** (`hooks → event → [{hooks:[{type:'command',command}]}]`); Cursor is **flat** (`version:1`, `hooks → event → [{command}]`, no `type`); Copilot is its **own file** with `{type, bash, powershell}` (per-shell commands). Writing the wrong shape produces dead or broken config.

- **Writing into a user's config: be paranoid (it's outward-facing).** Rules that became `HookInstallerService`: **parse-or-abort** (if `JSON.parse` fails, leave the file byte-for-byte untouched — never clobber), **append-only merge** (preserve all other keys + the user's existing hooks), **idempotent** (dedup by a marker substring in the command), **backup + atomic** (`copyFileSync` → `<file>.sshlite.bak`, write `<file>.sshlite.tmp`, `renameSync` over), **presence-gated** (only write where the tool's home dir exists), and uninstall removes only your entry (own-file tools just delete the file). Hooks **merge** across scopes in every tool, so appending one entry never erases the user's — but dedup or you double-fire.

- **The hook command + script must be update-proof and never break the host tool.** VS Code extension install paths contain the version, so a hook pointing at `<ext-dir>/script.js` breaks on update — copy the script to a **stable globalStorage path** at install and point the hook there. The bundled `npc-beacon.js` always exits 0, never writes stdout (some tools parse it), and fails silently. Use bare `node` in the command (anyone running these CLIs has node); if absent the hook just no-ops.

- **Webview↔extension sync needs a `ready` handshake.** A panel that mirrors settings/state can't rely on the extension posting at resolve time (race with webview load). Webview posts `{type:'ready'}` after wiring listeners (and on each panel-open); the extension echoes current values (here `settings` + `hookStatus`); also echo on `onDidChangeConfiguration`. Guard webview→extension setting writes with a key **allowlist** (mirror `ACTION_COMMANDS`) and `ConfigurationTarget.Global`.

## 2026-06-05 - Native-parity terminal PTY: ssh2 `shell()` defaults `TERM=vt100`; forward locale like OpenSSH `SendEnv`; env is server-gated

**Context**: made SSH Lite's terminal behave like a native `ssh user@host` session so fzf-tab and the whole class of remote shell plugins / TUI apps render correctly (v0.9.2). Reusable gotchas:

- **ssh2's `client.shell()` defaults `$TERM` to `vt100`** (`node_modules/ssh2/lib/client.js`, `let term = 'vt100'`). A bare `shell()` gives remote TUIs a near-useless terminal type — 256-color menus, box-drawing, and prompts (powerlevel10k, fzf-tab, vim, tmux, htop) render wrong. Pass `shell({ term: 'xterm-256color' }, opts, cb)`. ssh2 signature is `shell(window, options, cb)` where `window` is `PseudoTtyOptions` (`term`/`rows`/`cols`) and `options` is `ShellOptions` (`env`). Keep a bare `shell(cb)` branch for backward-compat so non-terminal callers (the chaos suite) are unchanged.

- **A faithful PTY is all that's needed for remote plugins — SSH Lite does NOT implement fzf-tab/vim/tmux.** They run on the remote and "just work" over a raw byte-pass-through Pseudoterminal (input → `shell.write`, output → `writeEmitter.fire`, plus `setWindow` on resize). Mouse reporting, alternate screen, bracketed paste, arrow/F-keys, Ctrl-C/Z/D, and 24-bit truecolor escapes all transit untouched. The only levers the extension controls are `term`, `env`, window size, and login-shell rc sourcing (interactive shell ⇒ `~/.zshrc`/`~/.bashrc` sourced ⇒ plugins load).

- **Forward locale like native ssh, but know it's server-gated.** OpenSSH's default is `SendEnv LANG LC_*`; without it the remote falls back to `C`/`POSIX` and UTF-8 glyphs (powerline / nerd fonts, box-drawing) break. Forward `LANG`, `LC_*`, `COLORTERM` via `ShellOptions.env` — but the request only takes effect if the remote `sshd` lists them under `AcceptEnv`. **Verified on docker**: with `AcceptEnv LANG LC_* COLORTERM`, `$LANG`/`$COLORTERM` arrive; without it they are silently dropped (server keeps its default) — harmless. So: only forward vars that actually exist locally (never fabricate a locale → avoids remote `setlocale` warnings), gate with a setting (`sshLite.terminal.forwardEnv`), and document the `AcceptEnv` dependency rather than trying to force it.

- **Extension-side autocomplete is a LITE non-starter; native shell completion is the answer.** Intercepting TAB and querying the server per keystroke = automatic server commands + polling. The remote shell's own completion (and fzf-tab) already cover it for free over the faithful PTY — the correct move is to make the PTY faithful, not to reimplement completion in the extension.

- **Verifying PTY/ssh2 behaviour without driving the VS Code UI**: a tiny Node script using the project's own `ssh2` to `client.shell({term},{env}, …)` against the docker server reproduces the exact request the extension issues and reads `$TERM`/`$LANG` back — enough to prove the contract that determines whether TUIs render. To toggle `AcceptEnv` on the running container without killing it, append to `sshd_config` and `kill -HUP 1` (sshd re-execs as PID 1); do **not** `pkill sshd` — that stops the container whose CMD is the foreground sshd.

## 2026-06-05 - Support coder "liveliness": cross-window IPC via globalStorageUri, watching paths outside the workspace, the diff temp-dir leak, and the keylogger boundary

**Context**: built the v0.9.1 "NPC liveliness" upgrade for the Support view; the coder now reacts to SSH Lite terminals, AI coding assistants, and other VS Code windows, follows the cursor, and dozes when idle, plus a `HousekeepingService` that fixes a real temp-dir leak. Reusable gotchas:

- **`globalStorageUri` is shared across all windows of the same VS Code install, so a small file there + `createFileSystemWatcher` is a no-polling cross-window IPC / activity channel.** That is how `BeaconService` lets the coder react to another window: one window writes a tiny `npc-beacon.json` (`{ v, ts, kind, from:<instanceId> }`: timestamp, coarse category, instance id; **no keystrokes/paths/host names**), other windows watch the file. Suppress self-echo by ignoring writes where `from === your instanceId`; ignore malformed and stale (older than ~10s) beacons; debounce the writer (here 250ms); delete the file on deactivate. This is the sanctioned cross-window signal; there is no VS Code API to observe other windows directly.

- **Watching paths OUTSIDE the open workspace REQUIRES `new vscode.RelativePattern(vscode.Uri.file(base), glob)`.** A plain string glob passed to `createFileSystemWatcher` only watches inside the workspace folder(s). To watch e.g. `~/.claude/projects/**/*.jsonl` or a global-storage path, build a `RelativePattern` rooted at an explicit base `Uri`. Needs `engines.vscode >= 1.64` (we are `^1.85`). Also **skip non-existent directories** before creating a watcher (the AI tools' transcript dirs may not exist) and dispose watchers on hide / disable / deactivate.

- **The vscode test mock needed new surface, and old hand-rolled mock contexts needed `globalStorageUri`.** `src/__mocks__/vscode.ts` had to gain `createFileSystemWatcher`, `RelativePattern`, and `globalStorageUri`; older hand-rolled mock `ExtensionContext` objects in tests (e.g. `extension.activate.test.ts`) also needed `globalStorageUri` added or the new services threw on init. When adding a service that uses a new vscode API or a new `context` field, grep every test that constructs a mock context and patch them too.

- **`RemoteDiffService` created `sshlite-diff-*` temp dirs that were never cleaned** (the "Diff with Local" feature). Fixed **at the root**: `RemoteDiffService` now tracks its temp directories and removes them when the diff tab closes (and all remaining ones on dispose), **plus** a `HousekeepingService` safety-net sweep for any left behind by a crash. The sweep **rides FileService's existing hourly cleanup timer** via a new `FileService.registerCleanupHook(cb)` rather than adding a new `setInterval` (LITE: no new polling loop). New setting `sshLite.diffTempRetentionHours` (default 24) controls the safety-net age. Pattern to reuse: when a feature creates temp artifacts, clean them at the lifecycle boundary first, and add a timer-riding safety net second, never a fresh polling loop.

- **A sandboxed VS Code extension cannot see keystrokes outside its own window without a native keylogger**: not in other VS Code windows, not in terminals it did not create, not anywhere in the OS. That is a privacy / Marketplace / LITE non-starter and was intentionally not built. The workaround for "react when X is busy" is to **watch the on-disk transcript / history files the tool writes** (file-change events only, never content). Granularity is therefore **per turn / per tool-call, not per keystroke** (the tool's chat input is a webview; typed chars aren't on disk until submit). Some signals are undetectable this way (inline Copilot completions are never written to disk; only Copilot Chat sessions are). State this boundary explicitly in user-facing docs so the "why isn't it truly global" question is pre-answered.

- **Local user display name: use `os.userInfo().username`** (synchronous, always available, local, no git or network call) and default to "You" in a try/catch. Good enough for a presence label; avoid `vscode.authentication` (intrusive auth prompt) and a git child-process spawn unless a human-friendly name is truly required. We pass it from `extension.ts` into the webview on the activity message (`{type:'typed', src, user}`) and render it with the same floating-label + TTL mechanism as the AI labels.

- **On webview re-resolve, signal "not visible" BEFORE re-wiring** so visibility-gated watchers stop cleanly. A `WebviewViewProvider` with `retainContextWhenHidden:false` can be re-resolved; the provider clears its old `disposables` at the top of `resolveWebviewView`, which also removes the old `onDidDispose` listener that would have fired the "hidden" signal. So fire `_onDidChangeVisible.fire(false)` explicitly at the top of `resolveWebviewView` (and on dispose), and in services flip the enabled/visible flags before disposing watchers + guard the async watcher callback (`if (!enabled || !visible) return`) so an event queued before teardown does nothing.

- **Competitor `pablodelucca.pixel-agents` (v1.3.0, MIT, open source) detects AI activity two ways — and the LITE-aligned upgrade path for our `AiActivityWatchService` is the second one with content-reading added.** (1) **Claude Code hooks (push, accurate):** it writes catch-all hook entries (`matcher:""`) into `~/.claude/settings.json` pointing at a Node script; the script reads the hook JSON from stdin and `POST`s it to a **Fastify HTTP server embedded in the extension host** (listens `127.0.0.1:0` = OS-assigned port; publishes `~/.pixel-agents/server.json` `{port,pid,token}` chmod 600 as the discovery/IPC channel, bearer-token auth). Gives exact `PreToolUse/PostToolUse/Stop/Notification/PermissionRequest/Subagent*/Session*` events with tool name + input — but **only for Claude Code**, and it **violates our LITE rules** (auto HTTP server + edits the user's global `~/.claude/settings.json`). (2) **JSONL transcript tailing (pull, heuristic):** polls `~/.claude/projects/<cwd with [^a-zA-Z0-9-]→'-'>/*.jsonl` and **byte-offset tails** the delta (`fs.readSync(fd, buf, 0, len, fileOffset)`, cap 64KB, advance `fileOffset`; no `fs.watch`), parses `tool_use.name` → display/animation states (`Read`→"Reading", `Edit`→"Editing", `Bash`→"Running", `Glob/Grep`→"Searching", `Task/Agent`→"Subtask", `EnterPlanMode`→"Planning", `AskUserQuestion`→"Waiting for your answer"); `type:"system", subtype:"turn_duration"` / `Stop` marks turn end. Their README admits the heuristic "often misfires". **Our `AiActivityWatchService` already has the right trigger** (event-driven `createFileSystemWatcher` `onDidChange` on the same `~/.claude/projects/**/*.jsonl` + 9 other tools) but reads **no content** — so the NPC only knows "something changed", not what/when-done. The improvement that stays inside LITE: on the existing `onDidChange`, byte-offset-tail the JSONL delta (no new poll loop, no server, no config injection — unlike pixel-agents) and parse `tool_use.name` to drive real coder states + clear the label on the `Stop`/`turn_duration` record. Decided NOT to pursue the hook path (LITE conflict + Claude-only).

## 2026-06-07 - VS Code keybindings only fire when the target panel is focused

**Context**: GitHub issue #10 reported that copy/paste hotkeys (Cmd+C / Cmd+V on macOS) don't work unless using the context menu.

**Lesson**: This is expected VS Code behavior, NOT a bug. The keybindings for `sshLite.copyRemoteItem` and `sshLite.pasteRemoteItem` are registered with `when: focusedView == sshLite.fileExplorer && listFocus`, which means the SSH Lite file tree panel must have keyboard focus. Clicking into the panel gives it focus; then the hotkeys work. The context menu always works regardless of focus because clicking it activates the right view implicitly.

**Rule**: When diagnosing "hotkey X doesn't work" reports, always check if the relevant panel has focus first before treating it as a bug. The `when` clause with `listFocus` is intentional and correct.

---

## 2026-06-04 - Ported AI infrastructure (skills + context hooks) from the 3in1 project via a new `porting-ai-docs` skill

Brought a curated slice of `D:\CT\Repos\3in1`'s AI-doc infrastructure into SSH Lite and captured the method as a reusable skill (`.claude/skills/porting-ai-docs/`). Generalizable points:

- **Classify before copying.** Every source artifact is PORTABLE (generic AI-workflow value), PERSONAL (about the user, not the project), or SOURCE-SPECIFIC (the source's domain: its database, ticket system, build, reviewers). Only the first two install; the third is dropped. Full decision list in `.claude/skills/porting-ai-docs/references/catalog.md`.
- **Injector hooks must match the target's lessons format.** 3in1 splits lessons on `- **` bullets; SSH Lite lessons are `## YYYY-MM-DD` blocks, so the ported `prompt-context-injector.ps1` splits on `^## ` instead. A mismatched split silently returns zero matches (the hook still exits 0, so the failure is invisible).
- **Relax strict enforcement for a solo repo.** Per-action git approval, mandatory multi-file read gates, and "restart from root" framing fit a team / production source, not a solo target. Kept the substance (LITE, sub-agents-first, verify-before-done), dropped the ceremony. Policy in `.claude/skills/porting-ai-docs/references/relaxation-policy.md`.
- **Windows hook wiring:** `$env:CLAUDE_PROJECT_DIR` is expanded PowerShell-side (`powershell.exe -Command & "$env:CLAUDE_PROJECT_DIR\.claude\hooks\x.ps1"`), not by Claude Code inside JSON args.
- **Augment, never clobber:** the port ADDS `.claude/skills`, `.claude/hooks`, and a slim `.claude/critical-rules.md`; it leaves SSH Lite's own `CLAUDE.md` / `.adn/` content intact. Ported skills cross-reference existing rules instead of duplicating them.
- Hook runtime artifacts (`.claude_hook_report/`, `.claude/_session_state.json`, `.claude/_context_checkpoint.md`) are gitignored; the rest of `.claude/` is committable.

## 2026-06-04 — Adding a command requires `npm run chaos:catalog` too; and `jest.spyOn(fs)` can't stub a SUT's `import * as fs`

**Context**: built v0.9.0 "Support SSH Lite" WebviewView (first `WebviewViewProvider`; promo banner + 5 link commands). Two process gotchas bit during verification, both generalizable:

- **Command/`.adn`-doc changes drift the chaos catalog — regenerate it.** After adding 5 commands the full `jest` run failed on `src/__tests__/chaos/catalogDrift.test.ts`: `src/chaos/catalog/commands.json` no longer matched what the parser produces from `package.json`. Fix: `npm run chaos:catalog` (rebuilds `commands.json` + `actions.json` + `flows.json`). **Editing `.adn/flow/*` or `.adn/configuration/*` also changes `actions.json`/`flows.json`** — the catalog parser derives actions from `.adn` and flows from `.adn/flow`, so doc edits drift the catalog exactly like command edits. The "Commands Count — All Locations" checklist in `CLAUDE.md` covered `docs:commands` but not `chaos:catalog`; now patched. Whenever you touch `contributes.commands` OR `.adn/` structure, run BOTH `npm run docs:commands` and `npm run chaos:catalog` before claiming done.

- **`jest.spyOn(fs, 'readFileSync')` does NOT stub the value the SUT calls under `@swc/jest`.** `SupportViewProvider` does `import * as fs from 'fs'` then `fs.readFileSync(...)`. The test's `jest.spyOn(fs, 'readFileSync')` (on its own `import * as fs`) had no effect — the provider kept calling the real `fs` and threw `ENOENT` on the not-yet-built `media/support/index.html`. Cause: `@swc/jest` compiles `import * as fs` to an interop-wildcard **copy** of the module namespace; the test's copy and the SUT's copy are different objects, so spying on one doesn't touch the other. **Fix: `jest.mock('fs')`** at the top of the test (registry-level — both interop copies wrap the same mocked module), then `(fs.readFileSync as jest.Mock).mockReturnValue(FIXTURE)` in `beforeEach` (after `jest.clearAllMocks()`). This is the reliable way to stub any core/3rd-party module a SUT imports as a namespace. Pairs with the existing `CLAUDE.md` "Mock hoisting" note for `@swc/jest`.

**Also confirmed for future WebviewView work** (not a mistake, just reusable facts): `vscode.window.registerWebviewViewProvider` is wrapped in `safeStep` like `createTreeView` (an unguarded throw breaks the tree views — see 2026-05-19); with `retainContextWhenHidden:false` VS Code tears the webview down when hidden and **may call `resolveWebviewView` again** on re-show — so clear the provider's `disposables` at the **top** of `resolveWebviewView` (defensive) rather than assuming a single call, and guard any `postMessage` with the live `view.visible`. **A WebviewView cannot see editor keystrokes** (sandboxed iframe) — to make a webview react to the user typing in an editor, bridge it: subscribe to `vscode.workspace.onDidChangeTextDocument` in the extension and `postMessage` a pulse to the webview (gate on `view.visible`, throttle to coalesce paste/multi-cursor bursts). For an **animated promo** there are two routes, both valid in the Chromium webview: (a) a bundled image via `webview.asWebviewUri` — needs NO CSP change (`img-src ${cspSource} data:` covers it), and a SMIL/CSS-animated SVG loaded via `<img>` animates without scripts; (b) **script-drawn on a `<canvas>`** — richer/controllable, no image asset, needs no `img-src` (just `enableScripts` + the nonce'd `main.js`). We shipped (b): a `requestAnimationFrame` loop **throttled to ~14fps**, paused while hidden, with a single-frame `prefers-reduced-motion` fallback — keeps it LITE. See `.adn/features/support-view.md`.

## 2026-06-01 — Upload showed the remote filesystem because the dialog had no local `defaultUri` — NOT because of host placement (corrected diagnosis)

**Applies to all OSes** (Windows/macOS/Linux clients equally). A user on **Remote-SSH** reported: SSH Lite **Download works** (file lands on their local machine) but **Upload** opens a picker showing the **remote server's** paths, not their own machine.

**My first diagnosis was WRONG and I shipped it.** I assumed the symptom meant SSH Lite was running on the **workspace (remote) extension host**, and built a whole "Install in Local" guidance story around it. The user then gave one decisive fact: *download works*. That single fact **disproves** the host-placement theory — if the extension were on the remote host, `showSaveDialog` would also land on the remote and download would NOT reach the local machine. Working download ⇒ the extension is on the **UI (local) host**. So the cause had to be something that makes *only the upload dialog* point at the remote while *download* points local, **with the extension on the same (local) host**.

**Actual root cause — asymmetric `defaultUri`.** A `showOpenDialog` / `showSaveDialog` with **no `defaultUri`** opens at the *window's* current folder. In a Remote-SSH window that folder is on the **remote server**, even when the calling extension runs on the UI (local) host. The dialog location follows the supplied `defaultUri`, not the extension host.

- `downloadFileTo` set `defaultUri: vscode.Uri.file(path.join(os.homedir(), name))` → a local `file:` path → dialog opens **local** → worked.
- `uploadFileTo` (v0.8.17) set `defaultUri: this.lastUploadUri`, which is **`undefined`** on first use → dialog fell back to the **remote workspace folder** → showed server paths.

**The fix is one line** (v0.8.18): seed a local default — `defaultUri: this.lastUploadUri ?? vscode.Uri.file(os.homedir())`. Now upload opens at the local home, exactly like download.

**Lessons** (carry forward):

- **A `file:` `defaultUri` is what pins a dialog to the local machine in a Remote-SSH window — not the extension host.** Any `showOpenDialog`/`showSaveDialog` that must target the user's own machine MUST pass an explicit local `file:` `defaultUri`. An `undefined` default silently follows the remote workspace. Audit every dialog call for a seeded local default; never rely on the implicit one.
- **One decisive contradicting fact beats a whole plausible theory — go back to root immediately.** "Download works but upload doesn't, same install" was incompatible with my host-placement story. The moment a user fact contradicts the diagnosis, discard the diagnosis AND everything built on it (I had written hint copy, a `warnRemoteWorkspaceUpload` gate, and docs around the wrong cause). The differential test for this class: **does Download land locally?** Yes ⇒ extension is local ⇒ the bug is in the *upload-specific* code (here: `defaultUri`), not host placement.
- **Host placement is a genuinely *different* scenario, kept separate.** If SSH Lite really IS installed on the workspace/remote host, then *both* download and upload browse the server and the remedy is "Install in Local" — that is real, but it was NOT this report. The `onRemoteWorkspaceHost` warning + broadened activation hint added in v0.8.18 only fire when `extensionKind === Workspace`, so they are harmless no-ops for the (common) local install and do not affect this fix.
- **Scheme-safe upload read was hardening, not the cause.** `readUserSelectedUri()` → `vscode.workspace.fs.stat`/`readFile` (replacing raw `fs.statSync`/`readFileSync(uri.fsPath)`) is correct defense-in-depth for non-`file:` URIs, but a local `file:` pick read fine under the old code — it did not cause this user's symptom. Don't let a real-but-secondary fix masquerade as the root cause.
- **Decode URI leaf names with a guard, never bare `decodeURIComponent`.** A parsed `vscode-remote:` path may be percent-encoded (`my%20file.txt`); a `file:` path may contain a *literal* `%` that is invalid encoding (`100%.txt`) and makes `decodeURIComponent` throw. `decodeUriComponentSafe` (in `utils/helpers.ts`) try/catches and falls back to the raw segment.
- **Reads before the `try/catch` must surface their own errors.** The upload read runs before `startActivity`; a failed `vscode.workspace.fs.readFile` would otherwise only be `logResult`'d by the caller with no user-visible message. Wrapped in its own try/catch → `showErrorMessage` + early return, matching the download path's UX.
- **Regression net**: `src/services/FileService.uploadUri.test.ts` asserts upload passes a **local `file:` `defaultUri`** when `lastUploadUri` is unset (the actual fix), plus the scheme-safe read across `file:` / `vscode-remote:` / `mem:` (asserts `vscode.workspace.fs.readFile` used, raw `fs.readFileSync` NOT), read-failure → `showErrorMessage`, and percent-decoded / literal-`%` leaf names.
- **Still-open identical scheme-safety gaps** (raw `fs` on a dialog `.fsPath`): `AuditService.exportLogs`, `keyCommands.pushPubkey`, `diffCommand`. Fix with the same `readUserSelectedUri`/`writeUserSelectedUri` + `decodeUriComponentSafe` shape — and seed a local `defaultUri` — when next touching those areas.

---

## 2026-05-22 — Never default to one-OS framing when the extension supports all OSes

**What happened**: While writing v0.8.17 docs (README "Remote-SSH compatibility" section, `.adn/lessons.md` entry, `.adn/CHANGELOG.md` "Why" paragraph), the reporter was on Windows and I anchored every sentence on Windows: "user's local Windows machine", `C:\Users\<user>\...` as the only example, "files downloading to Windows". The actual extension runs on Windows + macOS + Linux clients identically; framing it as a Windows-only flow misleads mac / Linux users into thinking the extension or the fix doesn't apply to them, and trains future AI sessions to assume Windows-as-default.

**Lesson — applies to every doc, comment, lesson entry, README section, and changelog blurb from now on**:

- **Start from the OS-agnostic statement**, then list the per-OS examples. "SSH Lite installs on the user's local machine" — **then** "Windows: `C:\Users\<user>\...`, macOS: `/Users/<user>/...`, Linux: `/home/<user>/...`". Never just one of the three.
- **The reporter's OS is a trigger, not a scope**. If a bug only repros on one OS, say so explicitly (`reproduces on Windows only because …`). Otherwise, the lesson body must be OS-neutral and the reporter's OS goes in a single contextual note up front, not woven into every sentence.
- **Audit doc edits** with a 30-second `Grep` for `Windows|C:\\Users|/home/|/Users/|macOS|Linux` before commit. If any one OS dominates without the other two appearing, rewrite. (Historical entries describing OS-specific work — e.g. v0.7.5/v0.7.6 Windows-portable chaos — are exempt; that work *was* OS-specific.)
- **Code stays OS-agnostic by design**: `os.homedir()`, `vscode.workspace.fs`, `vscode.Uri.joinPath`, `SecretStorage` all dispatch correctly across OSes. If a future change adds `process.platform === 'win32'` branches, that is a code smell — escalate before merging.
- **Activation hint message wording**: the v0.8.17 hint in `extension.ts:3712` says "your local machine", not "your Windows machine". Keep this neutral phrasing for any future user-visible notification about extension-host placement.

**Why this matters**: SSH Lite's value proposition is "talk to remote servers from where the user sits" — that is identical whether the user sits at Windows, macOS, or Linux. Docs that privilege one OS make the project look like a Windows tool that happens to also work elsewhere, which is the opposite of the truth.

---

## 2026-05-22 — `fs.writeFileSync(uri.fsPath, …)` is unsafe; declare `extensionKind` when an extension belongs on the user's machine

**Applies to all OSes the user can run VS Code from** — Windows, macOS, Linux. The bug below is about *which extension host* the extension lands in, not the user's OS. The reporter happened to be on Windows; the same failure mode reproduces from a macOS or Linux client whose Remote-SSH target is a different machine.

**What happened**: A user on a client OS (Windows in the original report; same applies to macOS / Linux clients) used VS Code's built-in **Remote-SSH** extension to connect to a remote server, then installed SSH Lite from the Marketplace inside that session. Because `package.json` did not declare `extensionKind`, VS Code placed SSH Lite on the **workspace** extension host (running on the remote machine), not on the user's own machine. When the user clicked **Download** on a remote file:

- The save dialog defaulted to `/tmp/<vscode-tmp-id>/<name>` (a VS Code session-temp on the *remote* Unix-like host), not the user's actual home on their own machine.
- The download silently failed — `fs.writeFileSync(saveUri.fsPath, content)` either landed in a hidden VS Code temp dir or threw `EACCES`, depending on the Remote-SSH setup.
- The user expected behaviour like the PDF Viewer extension: an **Install in Local** button, with SSH Lite running on their own machine and the file landing in their own home (`C:\Users\<user>\...` on Windows, `/Users/<user>/...` on macOS, `/home/<user>/...` on Linux).

**Root cause** (two stacked layers):

- **Manifest layer**: `extensionKind` was undeclared. Marketplace falls back to "wherever VS Code prefers", which for a Remote-SSH session is the workspace host. SSH Lite was already designed as a UI-only client (all I/O via `vscode.SecretStorage`, `showSaveDialog`, `ssh2` native client; no `process.platform` branches; no local-file assumptions) but it never *told* VS Code that.
- **Code layer**: `FileService.downloadFileTo` and `downloadFolder` used `fs.writeFileSync(saveUri.fsPath, content)` / `fs.mkdirSync(folderUri.fsPath, ...)`. The dialog can return a URI whose scheme is **not** `file:` — on Remote-SSH workspace host it returns `vscode-remote://ssh-remote+host/...`, and `.fsPath` on that URI resolves to a path the raw Node `fs` module cannot reach (or writes to the wrong host's filesystem). The unit + integration suites only ever exercised `file:` URIs, so this latent bug shipped.

**Lesson** (mandatory checks for any future feature touching save/open dialogs OR extension hosts):

- **Declare `extensionKind` explicitly** for any extension whose semantic is "talk to remote servers from where the user actually sits". Never rely on VS Code's default placement — it varies by VS Code version and remote backend. **CORRECTION (2026-06-22): the value first chosen here, `["ui", "workspace"]`, was wrong and caused this bug to recur — see the 2026-06-22 entry below. The correct value for SSH Lite is exactly `["ui"]`.** `["ui","workspace"]` only makes the local host *preferred*, not enforced; a copy on the workspace (remote) extension host could still be the active instance, and there the host list (local settings) and `~/.ssh/config` (local home) are invisible. For an SSH client whose config lives on the user's machine, allow only `["ui"]`.
- **Never call `fs.writeFileSync(uri.fsPath, …)`** (or `fs.readFileSync(uri.fsPath)`, `fs.mkdirSync`, etc.) on a URI returned by `showSaveDialog` / `showOpenDialog`. The URI scheme is **not** guaranteed to be `file:` — it can be `vscode-remote:`, `vscode-vfs:` (GitHub Codespaces, virtual workspaces), `untitled:`, or any registered `FileSystemProvider` scheme. Use `vscode.workspace.fs.{readFile,writeFile,createDirectory,delete,stat,readDirectory}` — they dispatch via the URI provider system and respect the scheme. `vscode.workspace.fs.createDirectory` is idempotent; drop the `if (!fs.existsSync(...)) fs.mkdirSync(...)` guard.
- The same rule applies to `vscode.workspace.workspaceFolders[*].uri`, not only dialog results. A user interface extension inside a Remote-SSH window receives a `vscode-remote:` workspace URI; calling raw Node.js `fs` on its `.fsPath` accesses that path on the local machine. Never derive a local audit/cache/storage path from a remote workspace URI. Use `ExtensionContext.globalStorageUri` for extension-owned local state, or use `vscode.workspace.fs` when the data intentionally belongs beside the remote workspace.
- **Use `vscode.Uri.joinPath(baseUri, ...segments)`** to build child URIs inside a folder dialog result. `path.join(folderUri.fsPath, name)` produces a *string*, dropping the scheme — when you later feed that string back into a URI you lose `vscode-remote:` / `vscode-vfs:`.
- **Surface a one-time hint** when an extension lands on the wrong host. Detection combo: `vscode.env.remoteName === 'ssh-remote'` plus `context.extension.extensionKind === vscode.ExtensionKind.Workspace`. Offer "Install in Local" + a dismissible "Don't show again" backed by a settings key (`sshLite.suppressLocalInstallHint`). "Download failed silently to a path I've never heard of" is a hostile experience; the user does not know which host the extension ran on.
- **Regression net**: every dialog-write path needs a unit test that exercises **at least three URI schemes** — `file:`, `vscode-remote:`, and one arbitrary custom scheme (`mem:`, etc.). The test asserts `vscode.workspace.fs.writeFile` was called AND `fs.writeFileSync` was NOT called on the dialog URI. See `src/services/FileService.downloadUri.test.ts` for the template.
- **Remaining dialog call sites with the same latent bug** (still using `.fsPath` with raw `fs`): `AuditService.exportLogs`, `keyCommands.pushPubkey`, `diffCommand`. (`FileService.uploadFileTo` read side was fixed in v0.8.18 — see the 2026-06-01 entry below.) Lower user impact but track as a known gap — fix when the next change touches that area.

---

## 2026-05-19 — `activate()` init steps MUST be wrapped in `safeStep`; an unguarded throw silently kills all tree views

**What happened**: A user on v0.8.10 reported all 4 SSH Lite tree views ("SSH HOSTS", "REMOTE FILES", "ACTIVITY", "PORT FORWARDS") showed *"There is no data provider registered"* and their saved hosts looked gone. We traced it to `src/extension.ts` `activate()`: it ran ~18 sequential init steps (service inits, virtual-doc providers, tree-provider constructors, then four `vscode.window.createTreeView` calls) **with no try/catch and minimal logging**. A single throw in any step — `credentialService.initialize`, `connectionManager.initialize`, `portForwardService.initialize`, `folderHistoryService.initialize`, `SnippetService.initialize`, or any tree-provider constructor — aborted the whole function before reaching `createTreeView`. Result: no view ever registered, no log to tell us which step failed, no way to recover without an extension reinstall. (Hosts were not actually deleted — they remained in VS Code User `settings.json` under `sshLite.hosts` — but with no tree to render them, the user thought they were lost and was on the verge of re-adding everything from memory.)

**Root cause**: VS Code's extension activation has no implicit safety net. If `activate()` throws, VS Code marks the extension as broken AND any `contributes.views` declared in `package.json` show the "no data provider registered" placeholder — which looks identical to "the tree provider isn't implemented yet" rather than "activation crashed". The user has no way to distinguish "my hosts were deleted" from "the extension never loaded". And without per-step logging, even reproducing the bug locally doesn't tell you which step is the culprit.

**Lesson — for any activation code added from v0.8.11 forward**:

- **Wrap each init step in `safeStep(name, fn)`** (defined at the top of `src/extension.ts`). The helper logs `lifecycle / activate/<name>-ok` on success, `activate/<name>-failed` with the error name + message + 3-line stack on throw, pushes the name onto `_activateFailures`, and returns `undefined` so subsequent steps still run. This is non-negotiable for service inits and `createTreeView` calls.
- **Tree-view variables become `TreeView<T> | undefined`** — guard every downstream usage (`if (view) { view.reveal(...) }`, `if (view) treeViewDisposables.push(view)` etc.). TypeScript will surface every missing guard via `'x' is possibly undefined` compile errors — fix them iteratively, don't skip with `!`.
- **Tree-provider constructors are intentionally NOT wrapped** because their downstream usages number in the hundreds (every command handler does `fileTreeProvider.refreshFolder(...)` etc.) and making the providers nullable would require guards in every handler. The bug in practice was in service inits, not provider constructors; if a provider ever does throw in the future, the throw propagates and VS Code marks the extension as broken — better than silently leaving the user with no UI.
- **End every activate with a summary**: if `_activateFailures.length > 0`, fire one `vscode.window.showErrorMessage` listing the failed step names so the user sees which feature is degraded and can open Output → SSH Lite for the per-step log. Always emit `infoLog('lifecycle', 'activate/complete', { failedSteps, failedNames })`.
- **Regression net**: `src/extension.activate.test.ts` asserts the happy path (4 trees register) AND the degraded path (one service throws, OTHER 3 trees still register, the failure is recorded, user gets one error notification). If a future refactor moves a throw-prone call outside `safeStep`, these tests fail.
- **The recovery path for users hit by an old version of this bug**: their saved hosts are still in `~/.../User/settings.json` under `sshLite.hosts`. The 0.8.11 release notes tell them where to look so they don't re-add everything by hand.

**Don't conflate "no UI rendered" with "data lost".** Always ask "did the storage layer actually delete anything, or did the rendering layer just fail?" before assuming the worst. SSH Lite saved hosts live in VS Code workspace configuration (`vscode.workspace.getConfiguration('sshLite').hosts` in `hostService.ts:154`), not in extension-managed JSON files — they survive even a totally broken extension.

---

## 2026-05-19 — Never transcribe a crypto address from a screenshot by eye; always decode the source QR

**What happened**: While building the donate section in `README.md`, I read the TON address from the wallet-app screenshot (`IMG_5389.png`) character by character — three times, even — and recorded it as `UQBbbIS1-F3ufPBPD13EKfp28G_A_j10kXNn-XuuxQUwoIEs` (uppercase `I` at position 6). v0.8.9 was committed and published with that string and a QR generated from it. User then asked me to verify carefully against the screenshots again, this time by decoding the source QR with `jsqr`. The QR actually encoded `UQBbblS1-…` — lowercase `l`, not uppercase `I`. The published donate page would have routed TON donations to a *different valid TON address* (or nowhere) — irrecoverable funds.

**Root cause**: iOS's sans-serif (SF Pro) renders uppercase `I`, lowercase `l`, and digit `1` as essentially the same vertical stroke at small sizes. Same applies to `0`/`O`/`o`, and `B`/`8` in some fonts. Visual transcription cannot reliably distinguish them. I performed the "triple-check" but all three checks used the same flawed input (my eyes on the same pixels), so they all returned the same wrong answer with growing confidence.

Compounding factor: my generator script then *encoded* my mistranscribed string into a QR, and when I "verified" by decoding that generated QR with `jsqr`, of course it round-tripped correctly — I was checking that the QR matched my string, not that my string matched the source. That's a tautology, not a verification.

**Lesson**:

- **For any address that came from a QR code (crypto wallets, payment links, anything money- or auth-critical):** decode the source QR with `jsqr` (or another decoder) and use the decoded bytes as ground truth. Never transcribe by eye, no matter how many times.
- **"Verification by re-encoding then decoding" is a tautology.** It only proves the generator round-trips, not that the encoded value matches the source. The verification chain must be: `source screenshot → decode → string A`; `our string → string B`; assert `A === B`.
- **Watch for these character pairs in any base64/base64url payload** (the alphabet TON, GitHub gist IDs, JWTs, etc. use): `I`/`l`/`1`/`i`, `O`/`0`/`o`, `B`/`8`, `S`/`5`, `Z`/`2`. base58 (used by Solana, Bitcoin) deliberately excludes most of these (`0`, `O`, `I`, `l`) — that's a feature, not an accident. Hex (used by EVM chains) is also unambiguous.
- **When a verification step succeeds, ask "what input did this verification consume?"** If the answer is "the same input I'm trying to verify", it's not a verification.

---

## 2026-05-07 — Tab state defaults must be overwritten by every payload that carries the value

**What happened**: User configured `sshLite.searchMaxResults: 10000`. The search correctly returned 10000 results (extension-side cap was honored), but the UI banner read "⚠️ Limit 2000 reached" instead of 10000. The displayed value did not match the configured setting.

**Root cause**: `createTabState()` initializes `tab.limit: 2000` as a hardcoded default. The `'searchBatch'` message handler (and its kept-tab branch) updated `results`, `hitLimit`, and `searching` on each batch but never assigned `tab.limit = message.limit`, even though every batch payload carries the extension's `maxResults` value. So `tab.limit` stayed at 2000 forever, and `renderResults()` read `tab.limit || limit` and rendered "2000" in the warning text. Behavior was correct (10000 results stopped the search at the right point); only the displayed cap value was stale. The `'results'` handler (a different message path) did update `tab.limit`, which is why the bug was inconsistent and easy to miss.

**Lesson**:
- When a tab/state object has fields with hardcoded defaults (`limit: 2000`, `viewMode: 'list'`, etc.), audit every message handler that produces or refreshes that state. Each handler must overwrite every default-bearing field whose canonical value is in the payload — not just `results`/`hitLimit`/`searching`. A field that's only set in *one* of several handlers will display the default everywhere else.
- For settings that surface in user-visible text (limit warnings, banner counts), the source of truth should be the live payload, not a tab-state default. Default fields should be invariant skeletons, not values used as fallbacks.
- When a config value flows extension→webview, run a focused check: search for everywhere `tab.<field>` is read in the renderer, and confirm every message handler that affects that tab updates `<field>` from the payload.

## 2026-05-07 — `vsce package --no-dependencies` strips ssh2 and breaks activation

**What happened**: The Phase 1 `scripts/verify-package.js` ran `vsce package --no-dependencies`. The flag tells vsce to omit `node_modules/` from the .vsix. The 4-entry `REQUIRED_ENTRIES` check verified `media/search/*` and `out/extension.js` were present and reported success. But the shipped .vsix was missing the entire `node_modules/` tree — including `ssh2` and `ssh-config`, both runtime dependencies. On install, `require('ssh2')` failed at module load, `activate()` never ran, and every tree view showed "no data provider registered for this view." The user had to surface the error from the DevTools console; the verify-package smoke test gave a green light.

**Root cause**:
- `--no-dependencies` is appropriate ONLY when an extension uses a bundler (esbuild/webpack) to inline all runtime deps into a single output file. SSH Lite does not bundle the extension itself — only the search webview is bundled. The extension's `out/extension.js` still does `require('ssh2')` at runtime.
- The verify script's required-entries list checked the webview bundle but not runtime deps. A green check on the webview said nothing about activation viability.
- The shipped .vsix was 1 MB instead of the expected ~5 MB. A size sanity check would have caught this immediately.

**Lesson**:
- `vsce package` (no flags) is the correct release command for SSH Lite. The standard behavior bundles `dependencies` from `package.json` (not `devDependencies`) and that is exactly what we want.
- Any packaging-smoke script must verify production deps ship: include `extension/node_modules/<runtime-dep>/package.json` in REQUIRED_ENTRIES for every entry in `package.json`'s `dependencies`. Currently: `ssh2`, `ssh-config`.
- A .vsix sanity-size check is cheap and effective: SSH Lite's expected size is ≥ 4 MB. Anything substantially smaller indicates missing deps.
- Reviewers cannot catch packaging bugs by reading code — they manifest only at install/runtime. The packaging-smoke script IS the test; its assertions must be specific enough to fail on broken artifacts.

## 2026-05-07 — Lifting JS out of a template literal needs a THREE-step unescape, not two

**What happened**: Phase 1 of the search-render-overhaul (v0.8.1) lifted the inline `<script>` body from `SearchPanel.getWebviewContent()` (a template literal) into `webview-src/search/index.ts`. The unescape pass handled `` \` → ` `` and `\${ → ${` but missed `\\u → \u` (and `\\u{` → `\u{`). After the lift, every emoji and special character (server status icons 🔄 ❌ 🟢 ⚡ ⚫, path icons 📄 📁, warning ⚠️, remove/close ×, sort ↑, tooltip em-dashes —) rendered as literal escape text like `\u{1F504}` in the UI. Three reviewers (Task 6 spec + quality, then a holistic Phase 1 review) examined the lift; only the holistic final review caught this. Manual smoke test (Task 11) was skipped per user request — that gate would have caught it in 30 seconds.

**Root cause**: A string literal inside a template literal is double-evaluated: once by the template literal itself, then again by the inner JS engine when the template's string is loaded as code. So the original `'\\u{1F504}'` in the template-literal source produced `'\u{1F504}'` at template-output time, which the webview's JS engine then parsed as the emoji. After lifting to a real `.ts` file, only one level of evaluation happens — `'\\u{1F504}'` becomes literal text `\u{1F504}` (9 chars), never interpreted as a unicode escape.

**Lesson**:
- When lifting any JS body out of a template literal into a real source file, the unescape pass must include **all** template-literal escape sequences, not just backticks and `${`. At minimum: `` \` ``, `\${`, `\\u`, `\\u{`, `\\xHH`, `\\n`, `\\r`, `\\t`, `\\\\` (literal backslash). Run a grep for `\\\\` in the source after the lift; every hit is a candidate for the same regression.
- Per-task code reviewers can miss UI-rendering bugs because they don't run the UI. The **manual smoke test** is the only reliable gate for this class of bug. If the user opts to skip manual smoke, flag the unicode/escape-sequence risk explicitly in the report so they can run a targeted check (e.g. open the panel and verify icons render).
- Add a one-liner check to any future webview-lift plan: `grep -nE '\\\\[a-zA-Z0-9{]' webview-src/<dir>/index.ts` should return zero hits after the unescape; any hit is a regression risk.

## 2026-06-06 — Keyboard-shortcut hints in tooltips: read keybindings from package.json at runtime, not a second copy

**REVERTED (same day)**: the user asked to remove the tooltip shortcut-hint feature; `src/utils/keybindingHints.ts` and its tooltip footers were deleted. The keybinding scheme itself (the `Ctrl+Alt+D`/`Ctrl+Alt+K` chords) was kept. The notes below are retained only for the reusable VS Code API knowledge — the file paths no longer exist.

**What happened**: Added keyboard shortcuts to tree-item hover tooltips (file rows, connection root, host/credential items). Built `src/utils/keybindingHints.ts` that reads `contributes.keybindings` once from this extension's own manifest via `vscode.extensions.getExtension('hybr8.ssh-lite')?.packageJSON`, prettifies keys (`ctrl+shift+r` → `Ctrl+Shift+R`, platform-aware mac vs win/linux), and caches the result.

**Lesson**:
- Do NOT hardcode a `command → shortcut` map in code — it drifts from `package.json`. Reading the live manifest via the extensions API is zero-drift and needs no sync test.
- Importing `package.json` directly fails compile: `tsconfig` has `rootDir: "src"`, so `import '../../package.json'` is "not under rootDir" (TS6059). The extensions-API read sidesteps this entirely.
- In unit tests the vscode mock's `extensions.getExtension` is `jest.fn()` returning `undefined` by default, so the helper yields empty footers — existing exact-string/`toContain` tooltip assertions keep passing unchanged. New tests mock `getExtension` to return a fake `{ packageJSON: { contributes: { keybindings } } }` and call `resetKeybindingHintsCache()` in `beforeEach`.
- Provide both `buildShortcutFooter()` (markdown `\n\n---\n⌨ Rename \`F2\` · …` for MarkdownString tooltips) and `buildShortcutTextSuffix()` (`\n⌨ Connect: Ctrl+Shift+C` for plain-string tooltips). Both skip unbound commands and return `''` when nothing applies, so call sites concatenate unconditionally without `if` guards.
- The keyboard glyph is `⌨` (U+2328) and the separator is `·` (U+00B7) — neither is the banned em-dash (U+2014); the markdown rule uses plain hyphens `---`.

## 2026-06-06 — Keyboard-invoked tree commands DON'T receive the selection as an arg (the "shortcut does nothing" bug)

**What happened**: After adding keyboard-shortcut hints to tooltips, the user reported the file-row shortcuts (Ctrl+C / Ctrl+X / F2 / Ctrl+V → copyRemoteItem / cutRemoteItem / renameRemote / pasteRemoteItem) "don't work — I press the key and nothing happens." Root cause: those handlers were written for context-menu invocation, where VS Code passes the right-clicked tree item as the first argument. When the SAME command is invoked via a **keyboard shortcut**, VS Code passes **no arguments** — it does NOT auto-pass the tree view's selection. So every handler hit its `if (!item) return;` guard and silently no-op'd. The keybindings existed in package.json and the `when`/context keys were correct; the handlers just had no target.

**Lesson**:
- A `view/item/context` command handler that only reads its `item` argument is BROKEN when the same command is given a keybinding. Keyboard invocation passes nothing.
- Fix pattern: fall back to the tree view's live selection. Capture the `vscode.TreeView` from `createTreeView` and, when no arg is passed, read `treeView?.selection`:
  ```ts
  const fromArgs = (items?.length ? items : (item ? [item] : []));
  const source = fromArgs.length ? fromArgs : (fileTreeView?.selection ?? []);
  const fileItems = source.filter((i): i is FileTreeItem => i instanceof FileTreeItem);
  ```
  For single-target commands (rename/paste): `const target = item ?? (fileTreeView?.selection ?? []).find(i => i instanceof FileTreeItem)`.
- The view must have `canSelectMany`/focus for `.selection` to be populated; the keybinding `when` (`focusedView == sshLite.fileExplorer && listFocus`) already guarantees the tree is focused when the key fires.
- **Focus-steal caveat**: `FileTreeItem` sets `command: openFile`, so single-clicking a FILE opens it and moves focus to the editor — then `focusedView == sshLite.fileExplorer` is false and Ctrl+C/F2 act on the editor, not the tree. The reliable gesture is to keep focus in the tree (arrow-key navigation does NOT trigger the open-on-click), or use a folder row. Worth knowing before claiming "the shortcut works" — it works only while the file explorer has keyboard focus.
- **Verification gotcha (the real miss)**: I originally shipped the tooltips and claimed done after testing only that the tooltip STRING rendered — never that the shortcut FIRES. You cannot prove a keybinding works from a string-render test. Prove it by invoking the REAL registered handler with no arg through `executeCommand(id)` (the vscode mock's `executeCommand` dispatches to the real registry) with a controlled `treeView.selection`, and assert the operation happened. See `src/extension.keyboardShortcuts.test.ts`.
- The 6 view-level shortcuts (connect, openTerminal, refreshFiles, goToPath, filterFiles, showSearch) were already fine: they either need no target or fall back to a quick-pick when invoked with no arg.

## 2026-06-06 — SSH Lite shortcut scheme: global two-key chord with dual leaders + first-letter keys

**Final design** (after iterating through several rejected forms — record the destination AND the dead-ends):
- The **view-level** commands use a **two-key chord** with **two interchangeable leaders**: `Ctrl+Alt+D` (left-hand, home row) and `Ctrl+Alt+K` (right-hand) — mac `Cmd+Alt+D` / `Cmd+Alt+K`. The second key is the command's **first letter**. So Connect = `Ctrl+Alt+D C` *or* `Ctrl+Alt+K C`, etc. Each command has 2 keybinding entries (one per leader). The covered set grew over the session to 15 global view-level commands (C connect, T terminal, R refresh, G go-to-path, F filter, S search, A add-host, H home, U up/parent, P port, M monitor, E env, B batch, Q quick-status, K gen-key) → 30 chord entries + 5 file-row (F2/Ctrl+C/Ctrl+X/Ctrl+V/Delete) = 35 total.
- **Leader must not be a global OS hotkey**: `Ctrl+Alt+S` was rejected as a leader because a common screenshot tool registers it as a system-wide hotkey, and the OS intercepts global hotkeys *before* VS Code sees them — so VS Code can never override it and the chord would never start. Any `Ctrl+Alt+<letter>` can be grabbed by an installed app; the user is the authority on which letter is free on their machine. `Ctrl+Alt+D` was the chosen free left leader.
- These are **global** (`when: sshLite.hasConnections`, except `connect` which has no `when`). They are NOT scoped to panel focus — that was the key correction.
- File-row ops (F2 / Ctrl+C / Ctrl+X / Ctrl+V) stay tree-scoped (`focusedView == sshLite.fileExplorer && listFocus`) because they act on a selected remote row; there is no such target while the editor is focused.

**The journey (each step was rejected for a concrete reason — don't repeat them)**:
1. `Ctrl+Shift+<letter>` (original): collided with VS Code defaults (Find in Files, Save As, Reopen Closed Editor, Source Control).
2. Single `Ctrl+Alt+<letter>`, scoped to view focus: **wrong because not global** — the user is usually in the editor when they want to refresh/search/connect, and a focus-scoped binding does nothing there. *The scoping that makes a binding "safe" also makes it useless for global actions.*
3. `Alt+<letter>` (single): **bad on Windows** — bare `Alt+<letter>` triggers menu-bar mnemonics (Alt+S=Selection, Alt+T=Terminal, Alt+R=Run, Alt+G=Go, Alt+F=File...).
4. Two-key chord (final): a chord prefix never shadows any single common shortcut, so it can be global AND conflict-free. Two leaders give both-hand ergonomics; the right-side `Ctrl+Alt+K` leader keeps the left-side first-letter keys comfortable (hands alternate).

**Conflict reality to remember**: no combo is "reserved" on the Marketplace. VS Code resolves by `when` + load order; a view-scoped binding wins in-context and doesn't break other extensions' global bindings. So cross-extension conflict is rarely the real constraint — *focus scope* (does it fire where the user is?) and *menu mnemonics / AltGr* are.

**Mechanics**:
- Only `package.json` `contributes.keybindings` changed. Tooltips update automatically because `src/utils/keybindingHints.ts` reads the shortcut live from the manifest and `prettifyKey` renders chords (`ctrl+alt+d c` → `Ctrl+Alt+D C`); `getShortcut` returns the first binding, so tooltips show the `Ctrl+Alt+D` leader. No tooltip code touched.
- `docs/COMMANDS.md` is generated; its hardcoded shortcut mentions live in `scripts/generate-commands-doc.js` (not the .md). Update the generator, then `npm run docs:commands`.
- swc/jest does NOT type-check, so a test that violates a required interface field (e.g. `IRemoteFile.connectionId`) passes under jest but fails `tsc`/`npm run compile`. Always run `npx tsc -p ./ --noEmit` after adding test fixtures, not just jest.

---

## Reveal-in-tree (issue #7): getParent() must resolve `~` before comparing paths

**Symptom**: "Reveal in File Tree" navigates to the folder but does NOT select the file. Hits the DEFAULT home (`~`) view.

**Two independent root causes** (fix both):
1. **getParent() `~` mismatch (main cause).** SFTP resolves `~` via `realpath('.')`, so `listFiles('~')` returns ABSOLUTE child paths (`/home/user/...`). But `currentPath` stays the literal `'~'`. `getParent()` compared an absolute `dirname(file.path)` against `'~'`, never matched the root, and emitted phantom `/home`, `/home/user` nodes that are NOT rendered in the tree. VS Code's `TreeView.reveal()` walks `getParent()` to build the ancestor chain and matches each node by `TreeItem.id`; a phantom node it can't find as a child aborts the walk, so the file is never selected. **Fix**: `resolveCurrentPathSync()` expands a leading `~` using a cached absolute home (from `echo ~` in revealFile, or derived from the cached `~` listing's `dirname`), and getParent compares `parentPath === rootAbs`. See `FileTreeProvider.ts` getParent + `resolvedHomePaths`.
2. **Timing race.** Old code revealed after a fixed `setTimeout(300)`; on a slow link the folder was not listed yet so reveal() silently no-oped. Fix: `waitUntilVisible()` makes revealFile() resolve only after the children are in the tree model.

**Test levels**: unit `FileTreeProvider.test.ts` "issue #7" (getParent chain has no phantom nodes at `~`); integration `docker-ssh-reveal.test.ts` (real laggy server, real SFTP-resolved home).

**Gotcha for reveal()**: any TreeDataProvider with a synthetic `getParent()` (constructing parent items rather than returning cached refs) MUST produce ids that match what `getChildren()` actually renders at the current root. "Same relative slot" is not enough; the chain depth must match the rendered depth.

## Docker netem does NOT work on Docker Desktop (WSL2) — use Toxiproxy for latency on Windows/macOS

`tc qdisc add dev eth0 root netem ...` fails with `Error: Specified qdisc kind is unknown.` on Docker Desktop even with `cap_add: [NET_ADMIN]` — the WSL2 / LinuxKit kernel (`*-microsoft-standard-WSL2`) is built WITHOUT `sch_netem` (NET_ADMIN bit 12 IS set in CapEff; the cap is not the problem, the missing module is). netem only works on a Linux host / CI runner whose kernel has `CONFIG_NET_SCH_NETEM`. For cross-platform latency/jitter/down simulation use **Toxiproxy** (userspace TCP proxy, no kernel module): add toxics via its HTTP API on 8474. See `test-docker/SLOW-SERVERS.md` (slow server port 2205 netem, 2206 via Toxiproxy). Quick kernel check: `docker exec <c> tc qdisc add dev eth0 root netem delay 100ms` -> exit 2 = module absent.

## Adding a connection protocol: gate the file-OPEN path, and integration-test through FileService (not just the connection): issue #9

When FTP was added as a second connection type, mock unit tests + a docker test of `FTPConnection.readFile` directly all passed, but a code review found four crash bugs in SHARED file-operation paths that still called shell-only methods on the connection at runtime (FTP has no `exec`/`shell`/`readFileChunked`):

- `FileService.openRemoteFile` routes files >= 1MB to a progressive download (`ProgressiveDownloadManager.readFileChunked`, SFTP-only) and >= 100MB to a head/tail handler (`exec`). Neither has a fallback, so opening any non-trivial FTP file crashed. Fix: gate both branches on `connection.capabilities.supportsExec` so FTP falls through to the plain `connection.readFile` path.
- `showProperties` (`getRemoteProperties` runs `stat`/`file` via `exec`) matched `viewItem =~ /^(file|folder)/`, which also matches `file.ftp`/`folder.ftp`. Fix: add `(?!\.ftp)`.
- The Ctrl+V paste keybinding has no `viewItem` guard, and `deleteRemotePath` (rm -rf) / `copyRemoteSameHost` (cp) run shell commands. Fix: capability-guard the methods (FTP delete -> `deleteDirectoryRecursive` via listFiles+deleteFile; FTP same-host copy -> throw a clear error), not just the menu.
- `isPermissionDenied(err) && !connection.sudoMode` permission-retry blocks call `commandGuard.sudo*` (exec). FTP `sudoMode` is `undefined` (falsy) so the block could be entered; add `&& connection.capabilities.supportsSudo`.

Lessons: (1) `package.json` `when` gating only hides MENU entries; KEYBINDINGS and AUTO-TRIGGERED paths (open-on-click, save-on-edit, watch-poll) bypass it and must be capability-gated in code. (2) `grep` every `connection.exec(`/`readFileChunked`/`readFileTail`/`shell(`/`sudo*` reachable from a SHARED command and confirm each is capability-gated or has a non-shell fallback. (3) Integration-test the real editor-open path (`FileService.openRemoteFile`), not just `connection.readFile`; the bug lived between them. (4) A real server beats mocks: the live vsftpd container also exposed that the test hardcoded `/home/testuser` while the chrooted FTP user's `pwd` (home) is `/`, and that `pure-ftpd:hardened` denies RNFR/RNTO (switched to `delfer/alpine-ftp-server`).

## FTP listFiles must confirm existence on an empty result (SSH parity) + pure-ftpd cold-start warmup (issue #9)

Two findings while stress-testing FTP against live containers (vsftpd 2207 + pure-ftpd 2208):

1. **basic-ftp swallows 550 on LIST of a missing dir.** `client.list('/missing')` resolves to `[]` on BOTH vsftpd and pure-ftpd instead of throwing, unlike SFTP `readdir` which throws "No such file". So a deleted/renamed folder rendered as a misleading empty folder over FTP while erroring over SSH. Fix: `FTPConnection.listFiles` confirms existence ONLY when the listing is empty (via `statRaw`, which lists the parent + matches basename, short-circuiting home/root with no network call) and throws `FTPError('No such directory')` only when it can PROVE absence. Conservative on failure: if the existence probe itself throws (unreadable parent on a non-chrooted server like vsftpd 2207), trust the successful empty listing and return `[]` rather than surface a misleading error. Cost: one extra round-trip only for empty/missing dirs; populated dirs and home/root cost nothing. Also normalize `_homePath` (strip trailing `/` from `pwd()`) so the home short-circuit compares cleanly on servers that append a slash.

2. **pure-ftpd blocks ALL connections (plain AND FTPS) for ~30-90s on first boot** while it generates a self-signed cert + 2048-bit DH params ("Generating DH parameters ... going to take a long time"). A cold container answers connect with "Server sent FIN packet unexpectedly" (plain) or a TLS handshake error (FTPS). vsftpd (2207) has no such delay. The FTP docker suites are a MANUAL prerequisite (`docker compose up -d ftp ftp-pure`) that globalSetup does NOT manage or warm, so running immediately after `up` flaked. Fix: shared `connectWithRetry` (`src/integration/ftpTestHelpers.ts`) retries connect for up to ~90s in every FTP suite `beforeAll` (with the jest `beforeAll` timeout bumped to 120-130s). Warm containers connect first try, so it costs nothing once running. Proven from a COLD start: all 71 docker FTP tests pass, pure-ftpd suites taking ~77s (waiting out warmup), vsftpd-only fileops in ~7s.

Process notes: (a) the "A worker process has failed to exit gracefully" warning is a GENERAL jest artifact in this repo (it also appears in the no-docker unit suite of 1832 tests), NOT an FTP socket leak: `--detectOpenHandles` (which forces runInBand) on the FTP suites reports ZERO open handles, and `FTPConnection.disconnect()` closes the control socket. (b) A wrong test assumption ("listFiles of a missing dir throws") surfaced the real behavior; per the plan-first rule, the wrong assumption was discarded and the actual contract was decided deliberately rather than patched. (c) `statRaw` runs on the already-held client INSIDE the same enqueued op, so the second `client.list` does NOT violate basic-ftp's one-command-at-a-time constraint.

## SSH-only features must be capability-gated in CODE, not just menus, or they crash on FTP (issue #9)

FTPConnection implements only the file-ops subset of IConnection; it has no `exec`, `shell`, `forwardPort`, `stopForward`, `client`, `readFileChunked`, `readFileLastLines`, search, sudo, native watch, or server backup. ConnectionManager hands connections out typed as `SSHConnection` via a downcast (`asSSH`), so the COMPILER does not catch an SSH-only call landing on FTP - it throws a runtime "x is not a function" TypeError. Menu `when` clauses gate FTP rows with `(?!\.ftp)`, but that ONLY hides menu items: keybindings, the Command Palette, connection pickers, the active-connection path, and auto-restore all bypass menu gating and reach the handler/service directly.

A four-agent audit found ~40 reachable crash sites: openTerminal/openTerminalHere (shell), monitor/quickStatus/diagnoseSlowness (exec), all SSH Tools (snippet/cron/env/process/service/key/batch via exec, reachable from the palette through `pickConnection`), searchInScope/showSearch/searchServerForFilter/indexFolder + per-folder filename filter (search), forwardPort/stopForward, FileService server-backup x9 + large-file preview/view + properties + progressive download/preview. `selectConnection` and the SSH Tools `getConnectedConnections` picker offered FTP connections to shell-only commands. The per-folder `filterFileNames` inline icon is even shown ON FTP rows (canonical inline slots use `(\.ftp)?`), so it was a menu-reachable crash.

Fix = a two-layer guard (`src/utils/capabilityGuard.ts`):
1. `ensureCapability(conn, cap, action?)` at command-handler entry - shows a friendly warning and returns false (early-return). Plus FILTER the pickers: `selectConnection(cm, requireCapability?)`, SSH Tools `getConnectedConnections` (require supportsExec), `PortForwardService.promptForwardPort`, and exclude FTP hosts from `buildServerSearchEntries` (cross-server search list).
2. `assertCapability(conn, cap, action?)` at the SERVICE SINK (throws a clear Error) as a backstop, so the SSH-only method is never invoked even via a path the handler guard missed: CommandGuard.openShell/exec/searchFiles, TerminalService.createTerminal, PortForwardService.forwardPort, SystemToolsService.*, SshKeyService.pushPublicKey, FilenameIndexService.buildIndex, FileService backup/large-file/properties methods, ProgressiveDownloadManager/ProgressiveFileContentProvider.

CRITICAL gotcha: `hasCapability` must be LENIENT - block ONLY when a capability is explicitly `false` (real FTP), and treat a connection with NO `capabilities` object as capable. Real SSHConnection/FTPConnection always populate `capabilities`; the only objects without it are legacy/test stubs, and the repo convention is "unknown connection kind defaults to SSH". A strict `!!caps?.[cap]` broke 66 existing tests whose mock connections have no `capabilities` (they got filtered out / threw). With the lenient rule, mocks pass and only real FTP is blocked.

Regression tests: `src/utils/capabilityGuard.test.ts` (helper) and `src/__tests__/ftp-capability-guards.test.ts` (feeds each guarded sink an FTP-capability object and asserts it throws `/not available over FTP/i` - proving the SSH-only method was never reached, i.e. no TypeError). The docker-ftp suites prove the SUPPORTED file ops still work. Note: search/exec calls that go DIRECT on the connection (FileTreeProvider, SearchPanel, FilenameIndexService, ServerMonitorService, FileService) bypass CommandGuard, so guarding CommandGuard alone is NOT enough - each direct sink needs its own guard.

Follow-up (not done, no crash either way): `filterFileNames` on FTP currently shows a "not available" message; it could instead filter the already-listed folder client-side (no recursion) so the icon is useful on FTP.

RESIDUAL GAP found in a later audit (the search gate was believed complete): `showSearch` has TWO ways an FTP connection becomes a search scope, and only one was guarded. The cross-server picker is filtered (`buildServerSearchEntries` excludes FTP, `extension.ts:184`) and the serverList branch has a `hasCapability(...,'supportsSearch')` backstop (`SearchPanel.ts:1081`). But the LEGACY default-scope path is NOT: `extension.ts:2396-2400` (`if (!searchPanel.hasScopes())`) adds EVERY `getAllConnections()` entry as a scope with no `supportsSearch` filter, and the legacy `performSearch` branch (`SearchPanel.ts:1431`) calls `connection.searchFiles(...)` with no backstop (its sibling at 1081 has one). On an FTP connection that is `connection.searchFiles is not a function` -> caught per-scope (1458) -> surfaces as a "searchFiles is not a function" failed-scope warning (not a hard crash, but leaks an SSH-only call onto FTP and contradicts "FTP excluded from search"). Fix = mirror the two guarded sites: filter at `extension.ts:2397` (`getAllConnections().filter(c => hasCapability(c,'supportsSearch'))`) AND add a `hasCapability(connection,'supportsSearch')` skip in the legacy scope loop near `SearchPanel.ts:1413`. LESSON: when a capability has MULTIPLE entry points (picker + auto/default path + per-item backstop), gate every one - auditing the picker and the primary backstop is not enough; grep for ALL call sites of the SSH-only method (`searchFiles`) and confirm each has its own guard.

## FTP correctness gotchas: empty-password discrimination + control-socket drop detection (issue #9)

Two `FTPConnection` defects found in a follow-up audit and fixed (each with a unit regression in `FTPConnection.test.ts`):

1. **`!password` discards a legitimately-empty stored password.** `_resolvePassword`'s stored-credential arm used `if (!password)` to decide "no secret -> prompt", but `getCredentialSecret` returns `''` for a saved EMPTY password (valid on some FTP accounts) and `undefined` only when truly absent. `''` is falsy, so the user was re-prompted every connect and a valid empty secret was thrown away. Fix: discriminate on `=== undefined` (mirror the no-stored-credential arm, which already did). RULE: when a stored value can be a legitimately-empty string, test for `undefined`/`null`, never truthiness. Same trap applies to the post-prompt check (`showInputBox` returns `''` for empty-typed vs `undefined` for Escape).

2. **A cached control-socket `close` listener misses a swapped socket.** `attachCloseHandler` caches `client.ftp.socket` once at connect and attaches `.once('close')`. basic-ftp's `socket` is a GETTER returning the CURRENT socket and it calls `removeAllListeners()` on the old socket when it swaps it (explicit-FTPS `AUTH TLS` upgrade, or a reconnect), so after a swap the listener is on a discarded object and a server-initiated drop never flips state to `Disconnected` - the connection sits "Connected" forever until the next op throws. Fix: ALSO reconcile state from the failed-operation path in `runOp`'s catch - basic-ftp exposes `client.closed` (true after any timeout/connection error), so `if (client.closed && state===Connected && !_closing) setState(Disconnected)`. RULE: don't rely solely on a one-time cached-socket event for drop detection on a library that can swap its socket; treat a failed op on a `closed` client as the authoritative drop signal. Verified: all 71 live docker FTP tests (vsftpd 2207 + pure-ftpd 2208 incl. FTPS) still pass.

3. **Companion gating fixes shipped same pass:** added `assertCapability(connection,'supportsExec'|'supportsShell')` to every `ServerMonitorService` entry method (the one exec-bearing service that lacked a sink backstop - safe today but inconsistent), and passed `'supportsServerBackup'` to `selectConnection` in the `showAllBackups`/`openServerBackupFolder` pickers so FTP is filtered out of the palette picker (it previously appeared then failed at the sink). Regression: `ftp-capability-guards.test.ts` now feeds an FTP connection to all nine ServerMonitorService methods and asserts each throws `/not available over FTP/i` (no TypeError).

## Auth UX: password prompt must be a LAST RESORT, not an unconditional fallback (connect button)

Reported bug: after setting a private key path on a host, the FIRST connect still popped a "Password for user@host" box. Root cause: there are TWO connect entry points and they reach `SSHConnection.buildAuthConfig` differently. `sshLite.connectWithCredential` (extension.ts:3341) builds a `privateKey` SavedCredential and hits the FIRST branch of buildAuthConfig (`if (this._credential)`), which for `privateKey` never asks for a password. But the plain `sshLite.connect` tree button (extension.ts:909) calls `connectionManager.connect(host)` -> `createConnection(host)` with NO credential -> `_credential === undefined` -> the LEGACY branch of buildAuthConfig (SSHConnection.ts ~564-622). That branch read the key correctly AND then UNCONDITIONALLY ran `creds.getOrPrompt(id,'password',...)` ("always include for fallback"), so a password box appeared even though key auth was already set up.

Fix (SSHConnection.ts): in the legacy branch, only PROMPT for a password when there is no other auth method — `haveKey || haveAgent ? await creds.get(id,'password') : await creds.getOrPrompt(...)`. `creds.get` returns a saved password without prompting, so a key/agent host gets a silent password fallback (true backward compat for users who had both) but is never bugged. Encrypted-key passphrase prompting (lines 575-578) is untouched — passphrase != login password.

LESSONS:
1. When a setting (privateKeyPath) is supposed to change auth behaviour, trace EVERY connect entry point — a fix/feature applied only to `connectWithCredential` silently misses the main `connect` button which goes through a different (legacy) code path. Grep all callers of `connectionManager.connect` vs `connectWithCredential`.
2. "Always include for fallback" by PROMPTING is an anti-pattern: a fallback you collect up-front by interrupting the user defeats the primary method's UX. Collect fallbacks silently (saved value), prompt only when nothing else can authenticate.
3. Test-mock gap caught the change: `SSHConnection.logs.test.ts` does NOT mock `fs` (reads the dev machine's real `~/.ssh/id_*`) and its CredentialService mock lacked `get`. On a dev box WITH a default key, `haveKey` became true and the new `creds.get` call hit an undefined mock method. When adding a new CredentialService method call in production, add it to every test mock of CredentialService (grep `jest.mock('../services/CredentialService'`). Regression unit test: `SSHConnection.auth.test.ts` (mocks fs + CredentialService) asserts: key present -> no password prompt; key+saved password -> attached silently, no prompt; agent only -> no prompt; no key/no agent -> prompt; encrypted key -> passphrase prompt only.

## Auth UX part 2: prompt for a key passphrase ONLY when the key is actually encrypted (detect via ssh2.utils.parseKey)

Follow-up to the password-prompt fix. After the login-password box was suppressed for key hosts, a SECOND prompt was exposed: the `sshLite.connectWithCredential` command (the connect icon on a user row) ran `vscode.window.showInputBox({ prompt: 'Passphrase for <path> (leave empty if the key has no passphrase)' })` UNCONDITIONALLY whenever the host had a `privateKeyPath` and no saved credential yet (extension.ts ~3373). So an UNENCRYPTED key (the common case, e.g. a passwordless `id_ed25519`) still popped a passphrase box on first connect.

Root issue is "prompt for something you don't need". Fix: only prompt when the key is genuinely encrypted, decided by `isPrivateKeyEncrypted()` in the new `src/connection/keyEncryption.ts`. It calls **ssh2's own `utils.parseKey(keyData)`** — the exact parser the live connection uses — which RETURNS (does not throw) an Error "Encrypted private OpenSSH key detected, but no passphrase given" for an encrypted key with no passphrase, and parses fine for an unencrypted one. We match `/passphrase|encrypted/i` on the error message; any other parse failure (malformed key) returns false so the real connection error surfaces instead of a misleading passphrase prompt.

This ALSO fixed a latent correctness bug in the legacy `buildAuthConfig` path: it used `privateKey.toString().includes('ENCRYPTED')`, which only matches legacy PEM headers (`Proc-Type: 4,ENCRYPTED`). A modern OpenSSH-format encrypted key (`ssh-keygen` default; cipher e.g. `aes256-ctr` lives INSIDE the base64 body, no "ENCRYPTED" text) was misdetected as unencrypted -> no passphrase collected -> ssh2 connect failed. Both legacy-path checks now use `isPrivateKeyEncrypted`. Verified empirically: `node -e` with ssh2 parseKey on a real encrypted ed25519 returns the encrypted Error; the key text contains no "ENCRYPTED".

LESSONS:
1. `ssh-keygen` produces NEW OpenSSH format by default — encryption is a cipher name in the binary body, NOT a `Proc-Type: ENCRYPTED` header. Never sniff key encryption with a substring match; use a real parser (ssh2 `utils.parseKey`) so your decision matches what the connection layer will actually do.
2. When suppressing one unnecessary prompt, look for EVERY other one in the same family — THREE separate sites each had their own unconditional passphrase prompt: the legacy `buildAuthConfig` path (`sshLite.connect`), the `connectWithCredential` first-connect credential setup, and `promptPrivateKeyAuth` (the "add user with key" command). Fixing one left the other two visible. Grep all `showInputBox` prompts containing "Passphrase"/"Password" and trace every connect entry point (`connect`, `connectWithCredential`, `connectToPinnedFolder`, auto-reconnect, add-user) before declaring an auth-UX fix complete. `connectToPinnedFolder` and auto-reconnect reuse an EXISTING credential (no prompt), so they were already safe.
3. Test mocks: a new shared module imported by `SSHConnection.ts` (`./keyEncryption`) breaks tests that `jest.mock('ssh2')` with only `Client` (no `utils`). Mock the new module directly in those suites (`jest.mock('./keyEncryption', () => ({ isPrivateKeyEncrypted: () => false }))`) instead of widening the ssh2 mock. Real-parser coverage lives in `keyEncryption.test.ts` (unmocked ssh2 + embedded throwaway fixture keys, incl. a modern-format encrypted key proving the old substring heuristic would have failed).

## Auth UX part 3: a wrong INITIAL passphrase must surface a clear notice (ssh2 reports it as a client-side parse error, not a server auth error)

A wrong/empty/missing key passphrase does NOT come back as a server auth rejection — ssh2 fails to decrypt the key locally and throws a client-side `Cannot parse privateKey: ...` error. The `connectWithCredential` catch handler classified auth failures only by server keywords (`isAuthError` = /authentication|password|Permission denied|All configured authentication methods failed|Invalid username/). None of those appear in the parse error, so a wrong passphrase fell through to the generic `else` branch: an opaque "Connection failed: Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?" with NO "Re-enter Passphrase" option.

The three exact ssh2 messages (captured live against the encrypted docker key on port 2216):
- wrong:   `Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?`
- empty:   `Cannot parse privateKey: Failed to generate information to decrypt key`
- missing: `Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given`

Fix: `isKeyPassphraseError(message)` in `src/connection/keyEncryption.ts` matches `/bad passphrase|integrity check|decrypt key|no passphrase given/i` (passphrase-specific signals — a malformed non-encrypted key fails with a different `Cannot parse privateKey` detail that intentionally does NOT match, so it is not mislabeled). The catch handler now enters the privateKey recovery branch on `isAuthError || isPassphraseError`, and for the passphrase case shows a clear notice: `Incorrect passphrase for private key "<path>". The passphrase you entered could not decrypt the key.` plus a `Re-enter Passphrase` action; the retry's own failure is likewise specific (`Still an incorrect passphrase ...`).

LESSONS:
1. Client-side key-decrypt failures and server-side auth rejections are DIFFERENT error classes with disjoint message vocabularies. A keyword sniff tuned for server auth ("Permission denied", "authentication") silently misses a wrong passphrase. Classify both.
2. Don't show users the raw `Cannot parse privateKey: ...` string — translate the known passphrase failures into a plain-language notice with the actionable recovery (re-enter), and keep the raw text only for unclassified errors.
3. Capture the ACTUAL error strings from a real server (docker, encrypted key) before writing the matcher — guessing the wording is how these classifiers drift. Verified end-to-end: real ssh2 error -> compiled `isKeyPassphraseError` -> true for all three cases. Unit coverage in `keyEncryption.test.ts` pins the exact strings.

## Auth UX part 4: file picker (mouse) for the private-key PATH; recovery re-prompts password/passphrase keeping the key path

Two related UX asks. (a) Typing the private-key path by hand is clumsy — users want to browse and click the key file. (b) After a connect with saved/default credentials fails, the user must be able to re-enter the password or passphrase (not just see an error).

(a) New shared helper `src/utils/keyFilePicker.ts` → `pickPrivateKeyPath({ title, initialPath?, optional? })`. It shows a QuickPick with "Browse for key file…" (opens `vscode.window.showOpenDialog`, defaulting to `~/.ssh` when it exists) and "Type the path (supports ~)" (the old `showInputBox`, kept so power users retain `~`-portable paths). When `optional`, it also offers "No key — use password auth" and treats an empty answer as valid (returns ''). Return contract: non-empty string = chosen path; '' = explicit "no key"; undefined = cancelled. Wired into ALL three key-path entry points — HostService add-host (~666), HostService edit-host (~824), and `promptPrivateKeyAuth` (the "add user with key" command). Browse returns an absolute fsPath (loses `~`); Type preserves `~` — that is the intended trade-off (user picked the input mode). Cancelling on the optional host flows maps to "no key" to preserve the legacy non-aborting behaviour.

(b) Recovery already keeps the key path and re-prompts: the `connectWithCredential` catch handler offers "Enter New Password" (password creds) or "Re-enter Passphrase" (privateKey creds) on auth/passphrase failure, then `updateCredentialPassword` + reconnect. The key PATH is never re-asked there (user confirmed: keep key path, only re-enter the secret) — so no file picker in the recovery step, only in the key-path setup steps.

LESSONS:
1. For any file/path the user must supply, offer BOTH a browser (showOpenDialog, mouse) AND manual typing — a pure file dialog loses `~`-portable paths and quick keyboard entry; a pure text box is clumsy for mouse users. A QuickPick that branches to either is the cleanest VS Code pattern. Centralise it in one helper so add/edit/other flows stay identical.
2. Separate "where do I get the credential" (path/secret SETUP) from "the secret was wrong" (RECOVERY). Recovery should re-ask only the thing that can be wrong (the secret), keeping stable inputs (the key path) untouched — re-prompting everything is annoying.
3. The vscode test mock already stubs `showOpenDialog`/`showQuickPick`/`showInputBox`/`Uri.file`; a picker helper is unit-testable by resolving showQuickPick to `items[i]` by index (don't hard-code the label/icon strings in the test). See `keyFilePicker.test.ts`.

---

## 2026-06-16 - FTP feature: first user reports (issues #14/#15/#16) + latent-bug cluster

Three issues filed against the freshly-shipped 1.0.0 FTP feature, all rooted in FTP differing from SSH/SFTP. Fixing them surfaced a wider cluster of "SSH defaults leaking onto FTP" bugs.

- **#14 same-host copy threw**: FTP has no shell `cp`. The fix reuses the existing `copyFileCrossHost`/`copyFolderCrossHost` with src === dest (download then re-upload); the FTP serialization queue makes read->write on one connection safe. MUST guard "copy a folder into its own subtree" - the recursive copy re-lists the just-created dest and loops forever; SSH `cp -r` is protected by the shell, the FTP streaming path is not.
- **#15 timestamps all 1970 ("56 years ago")**: `basic-ftp` only fills `FileInfo.modifiedAt` for MLSD servers; LIST-mode servers (most) expose only `rawModifiedAt` (`"Jun 11 14:35"`, `"Mar 3 2021"`, DOS `"06-16-24 10:30AM"`). The old `modifiedAt ? getTime() : 0` collapsed everything to epoch. Parse `rawModifiedAt` (`src/connection/ftpDate.ts`). Watch the unit contract: `IRemoteFile.modifiedTime` is Unix MS - `SSHConnection.sudoListFiles` had the mirror bug (`getTime() / 1000` -> seconds -> also 1970).
- **#16 expandAll "command not found"**: (CORRECTED 2026-12-22: `list.expandRecursively` exists in NO VS Code version; see the 2026-12-22 entry.) `list.expandRecursively` is VS Code 1.94+ only, but `engines.vscode` is `^1.85.0`. Any built-in command gated by a newer engine than your floor will throw on older hosts. Wrap in try/catch and fall back (here: `TreeView.reveal`, since 1.40), narrowing the catch to the "not found" message so a real mid-run error does not double-expand.

LESSONS:
1. When a new connection type implements an existing interface (FTP vs SSH), the bugs cluster where callers assume the OLD type's defaults: SSH-only methods (`sudoWriteFile`, `enableSudoMode`) called without a `capabilities` guard -> TypeError; the SSH default port 22 hard-coded as `port || 22` -> FTP-on-21 host lookups silently miss (remove/rename do nothing, import duplicates). Grep the WHOLE repo for the old default (`|| 22`) and SSH-only method names after adding a protocol - one shared helper (`effectiveHostPort`) beats N inline copies.
2. Menus hide via `when` clauses, but keybindings, the command palette, and programmatic calls BYPASS them. A feature that is "hidden for FTP" in `package.json` is still reachable - guard in CODE (`ensureCapability` at the handler, `assertCapability` at the service sink), never rely on menu gating for correctness. (issue #14 was hit via Ctrl+V; the saveAsRoot crash via the palette.)
3. Don't trust a sub-agent's bug list wholesale - verify each against the real code. Of 9 "latent bugs" reported, 2 were non-bugs (symlink DELE is correct; recursive dir-delete matches SSH `rm -rf`) and 1 (handlePermissionDenied) was already guarded at every caller (kept as a cheap backstop, not billed as a live fix).
4. Inject `now` into any date parser so year-rollover / relative-time logic is deterministic under test, and reject calendar overflow explicitly (`new Date(2025, 1, 29)` silently becomes Mar 1 - round-trip the components and return undefined if they don't match).

---

## 2026-06-17 - FTP "550 ... operation failed" is a SERVER refusal, not our bug (issue #17)

A user on shared hosting reported three errors at once (screenshot only, no body text): "FTP delete failed: 550 Delete operation failed.", "FTP read failed: 550 Failed to open file.", "FTP delete failed: 550 Remove directory operation failed." The tree listed files fine but every file op failed.

Reproduced on docker vsftpd (`src/integration/docker-ftp-permission.test.ts`) with root-owned fixtures planted via `docker exec`: a directory chmod 755 owned by root (FTP user can LIST + enter) whose contents the FTP user cannot delete (DELE -> "550 Delete operation failed."), read (RETR of a 0600 file -> "550 Failed to open file."), or rmdir (RMD in a non-writable parent -> "550 Remove directory operation failed."). All three exact messages matched the screenshot; a file the FTP user OWNS deletes cleanly (control).

Fix is NOT functional - the server legitimately refuses (no FTP client could override, and FTP has no sudo). `describeFtpFailure(label, error)` in `FTPConnection` classifies reply code 550 (via `error.code`, the numeric code basic-ftp's FTPError sets) and appends a permission/ownership explanation while keeping the raw server text. Applied once in `runOp`, so every op (delete/read/write/rename/mkdir/list/stat) benefits.

LESSONS:
1. FTP reply-code taxonomy is the reliable signal, not the message text (which is server-specific): 530 = auth (already mapped), 550 = access/permission/not-found, 553 = filename not allowed. Classify on `error.code`, never on substring-matching the human reply. vsftpd's DELE-fail vs RMD-fail messages differ ("Delete operation failed." vs "Remove directory operation failed.") - both are 550, so code-based gating catches both.
2. "LIST works but every mutation 550s" = the account can browse but not modify (files owned by another user / non-writable parent), the classic shared-hosting layout, NOT a path bug. Prove it by checking that the SAME path lists fine and that an OWNED item deletes - if so, the server is refusing and the honest fix is a transparent, actionable message, not code that pretends to make a forbidden op succeed.
3. When the issue body is just a screenshot, READ the screenshot (download the GitHub user-attachments asset with curl, copy into the repo dir so the path is a Windows path, open with the image reader) - it carried THREE errors, not just the one in the title, which together pinned the root cause to permissions rather than any single failing command.

---

## 2026-06-19 - Drag-and-drop file move was never implemented; only connection reorder was (issue #18)

A user posted a screen recording titled "no move file" (a capster.io link, no body text): they dragged `index-copy.html` from one server's folder onto a `test` folder on a DIFFERENT server, several times, and nothing happened - no move, no error, no notification. Root cause: `FileTreeProvider` is its own `TreeDragAndDropController` but only ever handled connection REORDER - `dragMimeTypes`/`dropMimeTypes` listed one connection MIME type, `handleDrag` set no transfer data for a `FileTreeItem`, and `handleDrop` only read the connection MIME and early-returned. So dragging any file/folder was a complete silent no-op. Fix: a second `application/vnd.code.tree.sshlite.file` MIME carrying the dragged entries, plus `handleFileDrop` that MOVES into the drop target reusing the same `FileService` primitives as cut+paste (same-host `moveRemoteSameHost` rename; cross-host `copyRemoteCrossHost` + `deleteRemotePath`). Proven end-to-end in `src/integration/docker-ssh-dnd-move.test.ts`.

LESSONS:
1. When the issue is a VIDEO link (capster.io, Loom, a GitHub user-attachments .mp4), DOWNLOAD and READ it - do not guess from the title. capster.io exposes the raw file via the `og:video` / `og:video:secure_url` meta tag (`.../api/capture/<id>/<vid>.mp4`); fetch the page HTML with curl, grep for the mp4, download it, then extract frames. No ffmpeg on this machine: `python -m pip install imageio-ffmpeg` ships a static ffmpeg binary (`imageio_ffmpeg.get_ffmpeg_exe()`), then `ffmpeg -i v.mp4 -vf fps=1 f_%03d.jpg` gives one frame per second; dispatch a sub-agent to read the frames into a timeline. The video pinned the bug as a CROSS-SERVER drag, which the title alone never said. (Extends the issue #17 "read the screenshot" lesson to video.)
2. A VS Code `TreeDragAndDropController` is shared across ALL drag intents on one view. When adding a new drag behavior, carry it on a DISTINCT MIME type and branch in `handleDrop` (check the more-specific payload first) so the pre-existing behavior (here, connection reorder) stays untouched. Set each MIME in `handleDrag` only when matching items exist, so a connection drag and a file drag never collide. End-to-end testing of the provider is possible in docker: register live connections via `(ConnectionManager.getInstance() as any)._connections.set(id, conn)`, `new FileTreeProvider()`, then call `handleDrag`/`handleDrop` with a real `vscode.DataTransfer` (added to the mock) and assert the file relocated on the server.
3. EOL gotcha (cost real debugging time): this repo's blobs are LF but the working tree is CRLF (`core.autocrlf=true`). Editing a CRLF working file with a tool that writes LF lines makes a MIXED-eol file; git then flags it `w/-text`, refuses to autocrlf-normalize it, and stores the CRLF verbatim, so the COMMIT shows the WHOLE file changed (thousands of lines) and destroys `git blame`. Detect: `git diff --stat` huge vs `git diff --stat --ignore-cr-at-eol` small, and `git ls-files --eol` showing `-text`. Fix: normalize the file to pure LF (`tr -d '\r'`) so it matches the LF blob - the diff collapses to the real change. Always verify the COMMITTED result with `git add` then `git diff --cached --stat`, not just the unstaged diff (autocrlf can behave differently once staged).
## 2026-08-10 - Codicon phải được kiểm tra với Visual Studio Code tối thiểu, không chỉ catalog mới nhất

SSH Lite khai báo `engines.vscode` là `^1.85.0`, nhưng command `sshLite.importConnections` dùng `$(import)`. Đối chiếu toàn bộ 67 icon identifier đang dùng với source Visual Studio Code 1.85.2 phát hiện `import` là icon duy nhất không tồn tại ở phiên bản tối thiểu, dù catalog Codicon hiện tại đã có.

LESSONS:
1. Khi thêm hoặc đổi command icon, kiểm tra identifier với source/tag của phiên bản Visual Studio Code tối thiểu; catalog web mới nhất không chứng minh khả năng tương thích ngược.
2. Icon audit phải kiểm tra cả ngữ nghĩa và compatibility. Một icon hợp nghĩa nhưng không tồn tại ở engine floor có thể hiện trống hoặc sai trên máy người dùng cũ.
3. Không nâng engine floor chỉ để lấy icon mới. Ưu tiên Codicon tương đương đã tồn tại hoặc giữ icon cũ có label và tooltip rõ.
## 2026-08-10 - `rg` trên Windows không mở rộng wildcard trong path argument

Lệnh `rg ... content/v106-*.html` thất bại với lỗi path syntax trên Windows vì wildcard trong path argument không được shell mở rộng như Bash.

LESSONS:
1. Dùng `rg -g 'v106-*.html' <pattern> <directory>` hoặc truyền directory rồi lọc bằng `-g`; không đặt wildcard trực tiếp trong path argument trên PowerShell.

## 2026-08-10 - Action liền kề cần glyph khác nhau

Mockup Remote Files đặt `showSearch` và `searchServerForFilter` cạnh nhau nhưng cùng dùng kính lúp. Tooltip khác nhau vẫn buộc người dùng dừng lại và rê chuột để phân biệt.

LESSONS:
1. Hai action khác chức năng đứng cạnh nhau phải phân biệt được bằng glyph, không chỉ bằng tooltip.
2. Dùng `search` cho màn hình tìm kiếm, `remote-explorer` cho tìm trực tiếp trên máy chủ và `filter` hình phễu cho lọc tệp.
3. Action cây phải dùng `expand-all`, `fold-down` hoặc `collapse-all` theo trạng thái hiện tại; tránh một icon gộp “mở rộng hoặc thu gọn”.

## 2026-08-10 - Xóa danh sách hoạt động không hủy tác vụ

`sshLite.clearActivities` gọi `ActivityService.clearAll()`, chỉ xóa các mục theo dõi khỏi bộ nhớ. Callback hủy không được gọi, vì vậy tác vụ Secure Shell (SSH) đang chạy vẫn tiếp tục nhưng biến mất khỏi bảng Hoạt động.

LESSONS:
1. Không dùng copy hoặc tooltip khiến “Xóa hoạt động” bị hiểu thành “Hủy hoạt động”.
2. Tooltip phải nói rõ việc xóa chỉ bỏ mục khỏi danh sách và tác vụ đang chạy vẫn tiếp tục.
3. Nếu sau này đổi hành vi, phải tách rõ `cancelAll()` và `clearAll()`; không âm thầm ghép hai thao tác có hậu quả khác nhau.

## 2026-08-10 - Expand/collapse phải có cấu trúc để điều khiển

Port Forwards phiên bản 1.0.5 là danh sách phẳng nhưng vẫn hiện action expand/collapse theo shared tree toolbar, nên action gần như không có hiệu quả nhìn thấy.

LESSONS:
1. Không giữ control mở rộng/thu gọn trên một danh sách không có node con chỉ để đạt consistency hình thức.
2. Khi phải giữ đúng số action icon để bảo toàn thói quen, tạo cấu trúc có nghĩa — ở đây là nhóm rule theo máy chủ — để action hiện có điều khiển state thật.
3. Kiểm tra consistency gồm cả hiệu quả của action, không chỉ icon, slot và tooltip.

## 2026-08-11 - Jest không dùng `toHaveLength` cho JavaScript `Set`

Một cổng regression gom slot inline theo command bằng JavaScript `Set`. Matcher `toHaveLength` của Jest chỉ nhận giá trị có property `length`; `Set` dùng `size`.

LESSONS:
1. Khi assert số phần tử của JavaScript `Set` hoặc `Map`, dùng `expect(collection.size).toBe(...)`; chỉ dùng `toHaveLength` cho array hoặc object có `length`.

## 2026-08-11 - Cổng Codicon và inline menu phải giữ ngữ nghĩa đầy đủ

Codicon có modifier như `$(sync~spin)`, nhưng catalog compatibility lưu base identifier. Một parity test chỉ so command với `inline@N` có thể bỏ lọt action bị chuyển sang row khác.

LESSONS:
1. Trước khi so Codicon với supported set, tách base identifier trước modifier `~`; modifier chỉ thay đổi cách vẽ, không đổi khả năng tương thích của Codicon gốc.
2. Cổng inline menu phải so chính xác command, điều kiện `when` của row, và group. Kiểm tra slot riêng lẻ không phát hiện được action bị chuyển connection, folder hoặc file mà vẫn giữ cùng `inline@N`.
3. Chỉ chấp nhận cú pháp Codicon `$(base)` hoặc `$(base~spin)`. Không tách `~` một cách mù quáng, vì `$(base~)`, `$(base~bogus)` và nhiều modifier có thể che giấu manifest sai.

## 2026-08-11 - Không mutate trực tiếp dữ liệu đọc từ Workspace Configuration

`HostService` tạo signature để gộp event cấu hình nội bộ và bên ngoài của Visual Studio Code (VS Code). Khi code sửa trực tiếp array hoặc object trả về từ `WorkspaceConfiguration.get()`, signature “trước” đã mang giá trị mới, làm event rename bị nuốt.

LESSONS:
1. Coi mọi giá trị từ `WorkspaceConfiguration.get()` là immutable. Clone array và từng object trước khi upsert, rename hoặc xóa field.
2. Khi gộp event bằng snapshot hoặc signature, phải chụp dữ liệu cũ trước bất kỳ mutation nào; test cả external change và internal write phát đúng một notification.

## 2026-11-19 - Gỡ extension phải dọn mọi thứ đã ghi ra ngoài storage của nó

SSH Lite ghi hook vào config của các công cụ AI (Claude Code, Codex, Gemini, Cursor, Copilot). Gỡ extension không xóa các entry này, nên mỗi prompt chạy `node "<script đã mất>"` và báo lỗi. Script `vscode:uninstall` chạy bằng Node.js thuần, không có module `vscode`.

LESSONS:
1. Mọi tính năng ghi file ra ngoài globalStorage (config người dùng, thư mục home) phải có đường dọn trong `src/uninstall.ts` (`vscode:uninstall`), kèm test và mục bắt buộc trong `scripts/verify-package.js`.
2. Code chạy trong uninstall không được import module phụ thuộc `vscode` ở top-level; dùng `require` lười trong `try/catch` (xem logger của `HookInstallerService`).
3. Khi ghi đè có backup, snapshot backup sạch cũ trước khi ghi lần nữa; nếu không, lần ghi gỡ hook sẽ đè backup gốc bằng bản còn chứa hook. Kiểm chứng end-to-end bằng HOME giả (`USERPROFILE`/`HOME`) và `node out/uninstall.js`.
4. Script `vscode:uninstall` không có API nên không biết globalStorage nằm đâu. Lúc activate hãy ghi `thư mục extension → globalStorage` ra một file mà Node thuần đọc được (`~/.ssh-lite/installs.json`, `InstallRegistry`), và dùng tombstone trong file đó để lần activate sau biết là cài lại. Không dựa vào `globalState`: Visual Studio Code (VS Code) có thể giữ nó qua lần gỡ, làm cờ "đã làm một lần" chặn hành vi cài mới.
5. Test gọi `activate()` phải mock mọi module ghi vào home thật (ví dụ `jest.mock('./services/InstallRegistry')` trong `extension.activate.test.ts`).
6. Hành vi phía VS Code (có gọi `vscode:uninstall` không, gọi lúc nào) chỉ chứng minh được bằng VS Code thật: `npm run test:vscode-uninstall` (Docker Linux + Xvfb) và `node scripts/test-vscode-uninstall.js --windows` (VS Code bản zip chạy portable, `USERPROFILE` giả). Đã thấy: VS Code chạy hook ở lần khởi động **sau** `code --uninstall-extension`. Xem `.adn/testing/vscode-uninstall-e2e.md`.
7. Windows container không dùng được cho test có giao diện: phải chuyển Docker Desktop khỏi chế độ Linux (các container Linux đang chạy, ví dụ VPN, sẽ không quản lý được), image nặng nhiều GB, và Electron cần desktop mà Server Core không có. Dùng VS Code portable trên host trong thư mục tạm.
8. Trên Windows, script Node gọi `tar` / `curl` từ Git Bash sẽ trúng GNU tar (hiểu `C:` là máy từ xa: "Cannot connect to C: resolve failed"). Gọi thẳng `%SystemRoot%\System32\tar.exe` / `curl.exe`.
9. Docker Desktop sau VPN: mỗi request apt treo đúng ~30 s. `Acquire::ForceIPv4 "true"` + `Acquire::http::Pipeline-Depth "0"` trong `/etc/apt/apt.conf.d/` giảm `apt-get update` từ 67 s xuống 9 s.

## 2026-11-19 - GitHub issues already fixed but never closed; FTP drag-move test gap

Checked every open issue on trantung95/SSHLite: #14 (FTP same-server copy, fixed v1.0.1), #16 (Expand All, fixed v1.0.1), #18 (drag-to-move, fixed v1.0.4). All three were fixed and released, but stayed open. #18 was reported over FTP, yet only an SSH docker test existed.

LESSONS:
1. Before treating an open issue as a bug, search the CHANGELOG and `git log --grep "#<n>"` for the fix. Close or reply on the issue when the fix ships, citing the version.
2. Match the regression test to the reporter's protocol: a fix proven over SSH is not proven over FTP. `docker-ftp-dnd-move.test.ts` now covers #18 over vsftpd, pure-ftpd and mixed FTP/SSH.
3. `gh` may be unauthenticated on this machine: read public issues with `curl https://api.github.com/repos/<owner>/<repo>/issues?state=open` into a file, then parse with a script file (inline `node -e` with templates got blocked).
4. The multi-OS Debian/Ubuntu Dockerfiles need the same apt fix as lesson 9 above (ForceIPv4 + no pipelining), and the multi-OS globalSetup needs a long `up --build` timeout (30 minutes; cold build measured 21 minutes) for the first build, or it fails with `spawnSync ... ETIMEDOUT` / apt exit 100.
5. Chaos setup ran `docker compose up -d` on the WHOLE `docker-compose.yml` (FTP, keys, sudo, toxiproxy, slow), but chaos teardown removes only its 8 named containers, so 8 containers stayed up after every chaos run. Setup now starts only `web api db` (the servers in `src/chaos/ChaosConfig.ts`). Rule: setup must start exactly what teardown stops. After any suite, check `docker ps` for leftovers.
6. Never tear down with `docker stop X` + `docker rm X` under an `execSync` timeout of 10 s or less: `docker stop` waits a 10 s grace period, the CLI gets killed, `rm` hits a still-running container and fails silently, leaving `Exited (137)` containers. Use `docker rm -f -v X` (one step, also drops anonymous volumes).
7. Chaos `backgroundIdle` reported 27 "background readFile leak" violations in one deep run, all false: sessions on several servers run concurrently (`Promise.all` in `ChaosEngine.executeSession`), and the invariant measured the GLOBAL `SSHConnection.chaosReadFileCount`, so it counted the reads of servers still running chains. Proof: 0 of 134 single-server sessions violated, 27 of 63 multi-server ones did. Now it uses the per-connection `conn.chaosReadFileCount`. Rule: an "after-session" invariant must measure state scoped to its own connection, never a process-wide counter. A passing chaos run can still log violations: always read `invariant_violations` in `logs/chaos-results.jsonl`.
8. Flaky 53 FTP failures (`ECONNREFUSED 127.0.0.1:2207`) came from the `delfer/alpine-ftp-server` image itself: its start script backgrounds vsftpd, guesses the pid with `pgrep vsftpd | tail -n 1`, and when it picks the short-lived fork `pidproxy` logs "process has died, quitting" and the container exits **0** ~3 s after start (so `restart: on-failure` never fires). Fix in `test-docker/docker-compose.yml`: pass a `command` (the script's `exec "$@"` branch, users still created) running `vsftpd /etc/vsftpd/vsftpd.conf -obackground=NO ...`. The config file must come FIRST: vsftpd applies arguments in order and a trailing config file re-enables `background=YES` (container exits 0 every time). `globalSetup.ts` now also waits for the `220` greeting on 2207, restarts once, and fails with `docker logs` instead of letting suites fail blind. Rule: when a whole protocol's suites fail with connection refused, check `docker inspect -f '{{.State.Status}} {{.State.ExitCode}}'` and `docker logs` before touching test code.

## 2026-12-28 - Servers that run Windows

1. A Unix command must never reach a Windows server, not even one that would only fail. PowerShell takes the typographic quotes U+2018 to U+201B for `'`, so `quoteForAnyShell()` does not protect a file name there. When a new server type is added, list EVERY `exec(` / `runScript(` call and check that a branch comes before it; two were missed by reading feature by feature (Smart refresh and `readFileTail`).
2. SFTP on Windows does not refuse odd names, it takes another file: `end.` becomes `end`, `a:b` becomes a hidden stream of `a`. Deleting the one deleted its neighbour. Check the whole path before the call, and use PowerShell with the prefix `\\?\` for the real one.
3. A junction whose type cannot be read has the link attribute but no `LinkType`. "Not a link" must be proved, never assumed, before code goes into a folder to delete or overwrite.
4. `New-Item -ItemType Junction -Value` expands `[ ]` in the target: escape it with `[Management.Automation.WildcardPattern]::Escape()`.
5. sshd started by a user (not as a service) opens a console window on the desktop for every command. `SSH_TEST_ENVIRONMENT=1` stops it at the source. A hidden desktop does not: the console host opens a window whenever it cannot look up the window station.
6. Never wrap an integration run in `timeout N`: it kills sshd and PowerShell in the middle and gives failures that look like bugs in the extension.
7. The Claude desktop app is a Microsoft Store app, so its child processes see a changed `AppData`: `CreateDirectory` through a junction there reports success and the folder is not in the target. Before blaming the code, run the same script on another drive.
8. Virus scanners hold a gzip-packed PowerShell command about half a second longer than the same script in plain Base64: pack only what is too long.
9. .NET Framework has no shortcut for an expression that begins with `.*` or `[^x]*`: it tries from every character, which took minutes for logs with long lines. For a search by line, `^` or `(?<!X)` in front gives the same lines.
10. Never match the lines of two decodings of the same bytes by their index: in code pages 932, 936, 949 and 950 a lead byte swallows the line feed. Split the bytes (Latin-1) first, then decode one line.
11. A test that replaces `stream.end` of an ssh2 channel must allow a call without arguments: ssh2 calls it on close. The test was red for that reason, not for the bug. Always read WHY a new test is red.
12. In Windows PowerShell 5.1 `[Console]::In` and `[Console]::OpenStandardInput()` stop in the middle of an input longer than one SSH packet (32 KB), at random, without an error: 4 of 4 runs with 960 KB, but only about half with 80 KB. A `FileStream` over the same handle read everything, 2 of 2 (a pipe stream 4 of 4). The test with 80 KB had been green for hours and turned red once on a busy computer.
13. A red run on a busy computer is a finding until shown otherwise. Here "No response from server" and a cascade of 50 failures looked like overload; the first failure was a real hang.
14. .NET regular expressions differ from grep in quiet ways: `IgnoreCase` does not treat the final sigma as a sigma, and a range such as `[\t- ]` also holds the line break. Checking a .NET pattern with JavaScript's `RegExp` rejects class subtraction `[a-[b]]`.
15. A buffer that grew for one huge file made the time limit of every later file stricter. Limits that depend on a reused object need a test with a second file.
16. SSH Lite writes `.vscode/ssh-lite-audit.json` into the open folder. It was committed here in April 2026 with real server names and was removed from the whole history on 2026-12-28. Before a push, scan every tracked file for real hosts, not only the added lines, and look at the file list of a search-and-replace before running it.

## 2026-12-28 - Marketplace listing metadata

1. Marketplace search rank follows the share of the search term in `displayName`. Measured 2026-12-29 on the top 200 results: rank correlation 0.80 for `ssh` and 0.91 for `sftp`; the term in the description or tags about 0, installs about 0.2. Name, description and tags decide whether the extension is found at all; words that are only in the README are not searched. Renaming "SSH Lite (SSH Tools)" (2 of 4 words) to "SSH Lite: Visual Server Browser (SSH, SFTP, FTP)" (2 of 8) in 1.0.9 moved `ssh` from 15 to 123 and `ssh terminal` from 10 to 19; `ftp` rose from 177 to 34 and `sftp` from outside the top 200 to 109. 1.0.10 has the old name again. Before a rename, compare the share of the main term with the old name. In a longer name the top 5 for `ssh` need 200,000 installs or more; only the exact name got there with fewer. Repeating the term does not help; a name that is exactly the term does. Proven the same day with the same program and about 5,930 installs: `ssh` was 116-133 as "SSH Lite: Visual Server Browser (SSH, SFTP, FTP)", 15-16 as "SSH Lite (SSH Tools)" and 2 as "SSH". With "SSH" the ranks for `ssh client` (4 to 3), `ssh terminal` (10 to 2) and `remote ssh` (35 to 6) rose too, and `ssh lite` stayed 1. The new rank shows within minutes of a release.
2. `keywords` is documented as 30 at most. Version 1.0.8 was published with 101, so nothing local or remote stopped it, but a later publish may be refused. Keep 30 or fewer.
3. The display name is `SSH` since 1.0.11 (`package.json` only). The README title is `SSH Lite (SSH Tools)` and the description starts with "SSH Lite", so existing users recognise it. Everywhere else the product is called "SSH Lite". The extension identifier `hybr8.ssh-lite` never changes.
4. Do not link `github.com/sponsors/trantung95` anywhere until it stops redirecting (302) to the plain profile. Then add `sponsor.url` in `package.json`, `.github/FUNDING.yml`, the README and the Donate page (data in `src/donate/donateInfo.ts`).
5. The first screen of the Marketplace page is the title, one bold sentence with the search words, and `docs/images/demo.gif`. Keep that order. The shields.io `visual-studio-marketplace` badges are retired and render as "retired badge".
6. The Marketplace loads README images from GitHub `master`. Push new images before or with the release, and delete an old image only after the release whose README no longer uses it.

## 2026-12-28 - Real images from VS Code in a container

1. `docs/screenshots/capture.sh` takes every README image: real VS Code with the packaged extension, three demo SSH servers and an FTP server on a network without internet access. Look at each image before committing it.
2. Docker Desktop on Windows runs on a WSL kernel, so VS Code asks to install itself on Windows and hangs. Set `DONT_PROMPT_WSL_INSTALL=1`.
3. Page captures do not contain native dialogs. Set `window.dialogStyle` to `custom` so that the host key question can be seen and clicked.
4. The integrated browser pauses while a notification touches it. Put notifications at `top-right` for a recording.
5. The demo servers need `ss` (connections in the monitor), a volume (a normal disk in the monitor) and `inotifywait` (files are watched instead of polled).
6. The slow part of the image build is the Debian mirror. Pass `DEBIAN_MIRROR`.

## 2026-12-28 - Search screen audit

1. One SSH command per directory costs a round trip each. One recursive command is more than a hundred times faster at 30 ms delay on a tree with a thousand directories. Put the parallelism inside the command (`xargs -P`).
2. A debounce that restarts with each batch shows nothing while batches keep coming. Use a throttle for live results.
3. Keyboard shortcuts know `focusedView`, not `view`. A `when` clause with `view ==` in `contributes.keybindings` never matches.
4. Bytes that are not UTF-8 always leave U+FFFD in the decoded text. That is the test for "an upload would change this file".
5. Check a search against answers computed apart from it: generate a tree, compute the rows in Python, compare on several servers. This found a wrong row that all hand-written tests had missed (a ripgrep note on a binary file named `x:12:y`).
6. Before a Docker suite starts, take down stacks started by hand that use the same ports or container names. The suite fails in its setup and runs no test.

### A test that sets the wrong element proves nothing (search page, 2026-12-28)
The page kept the scroll position of `#resultsContainer`, but `.results-section` around it scrolls. jsdom has no layout, so the unit test set and read the same wrong element and was green. Rules: look up which element scrolls in the style sheet, and try anything about layout, focus or scrolling once in real VS Code.

### `TreeView.reveal()` does not fail when it fails (2026-12-28)
For a tree that was never shown, VS Code logs "Cannot resolve tree item" and resolves the promise. Show the view first (`<viewId>.focus`), then reveal.

### A regular expression of the user can run for ever (2026-12-28)
`(\w+\s?)+;` answers at once in grep and blocks JavaScript for hours. In the extension run it under `withinTime()` (`searchMatch.ts`), with the whole loop in one call, because each call costs. A page has no such limit: leave such expressions out.

### Servers do not always pass signals on: end a remote command by its input (2026-12-29)
OpenSSH refuses a signal for root, and before 7.9 for every user, so `stream.signal('TERM')` left searches running. Every server closes the input of a command together with its channel. Let a watcher in the command wait for the end of the input and stop only the processes that the command started (`endWithInput()`). Check with a login as root, not only as a user.

### ssh2 closes a busy connection (2026-12-29)
ssh2 counts only answers to its pings. On a slow link they wait behind megabytes of output, and the connection is closed although data arrives. Received output has to count as an answer.

### Never let several `rg -l` or `grep -l` write into one pipe without `--line-buffered` (2026-12-29)
Their names cut each other: with several `rg -l` side by side 499,890 of 500,000 files came out. Count the rows against a plain single process before trusting a parallel command. One ripgrep with several threads lost none.

### A test that kills a program must hit a moment it controls (2026-12-29)
"says that rows can be missing when a tool is killed" failed now and then: the kill came before grep had printed a row. Waiting 0.5 s made it worse, because the whole search took 0.34 s. Give the program work for many seconds, kill it in the middle, and assert that the kill hit something. Measure how long the program runs before choosing a wait.

### BusyBox writes 1,024 bytes at a time (2026-12-29)
Processes that share a pipe mix their output when one of them needs more than one write. A `printf` of 1,990 bytes was one write in dash and bash and two in BusyBox, and Alpine servers lost 1 of 100 files. Keep what a parallel process prints below 1,024 bytes. The suites had missed it: with `nativeTools: "off"` a search always runs one process, and the Alpine test server has ripgrep. Hide a tool from the probed list to test the path behind it.

### A shell loop over file names can cost more than the search (2026-12-29)
A `for` loop over 1,000 names takes about 2 ms in dash and 9 ms in bash, once per batch: 2 to 4 seconds on 2,000,000 files. Skip it with one `case "$*"` when a batch needs no sorting. Compare old and new commands in changing order and several times: the first run reads from the disk, and a single pair of runs showed the wrong winner.

### Long lists in a page: test with a real browser engine and 200,000 rows (2026-12-29)
jsdom has no layout, so tests there were green while the page stopped for 8 seconds, jumped to the top or could not leave its end. Measure the longest time without an answer, scroll with the smallest wheel steps, hide the panel while rows arrive, and add folders between two drawings. A test script that ends the browser with a time limit looks like a crash of the page: run it without a limit before you search for the fault.

### `xargs -r` ends with 0 when it got no input (2026-12-29)
`grep -l "" file | xargs -0r grep query` therefore says "found" for a file that the first `grep` left out (binary, unreadable). To decide by the exit code, join two commands with `&&`; do not use a pipe into `xargs -r`. Found by the test of an unreadable file with a line break in its name, which was then read and reported twice.

### Only a real Mac showed that Spotlight finds nothing (2026-12-29)
`mdfind` ends with code 0 and no rows where indexing is off or the folder is not indexed, so the file name search said "No results found". BSD tools in a container and unit tests with a made-up probe were green. A tool that may know only a part of the files must not answer a live search.

### sudo passes a signal only to the program it started, not to that one's children (2026-12-29)
To end a pipeline that runs under sudo, close its input and let the command watch for that.

### find, tr and head keep rows back until they have 4 KB (2026-12-29)
In a pipe few matches only show at the end: 72 seconds on 50,000,000 files. `stdbuf` (GNU) on every stage shows each one at once, but costs up to 80 % more time with a million matches. Use it for a search, not for a listing.

### `setInterval` gaps do not measure a frozen page (2026-12-29)
While many messages arrive, timers starve though the page still draws and answers clicks. Measure frames and the time from click to handler.

### Out of memory looks like a product bug (2026-12-29)
With 1 GB free, 13 tests on a Windows server failed with "Connection lost" and "Not connected". Alone all passed. Look at the free memory before reading such failures, and do not run a suite next to large containers.

### Measure Marketplace demand by new installs per day, not by the total (2026-12-29)
The install count only grows, so it hides a fall. Archived Marketplace pages contain the exact count: read `https://web.archive.org/web/<yyyymmdd>id_/https://marketplace.visualstudio.com/items?itemName=<id>` with `curl --compressed`, match `([\d,]+) installs`, take the real date from the `memento-datetime` header, and send requests one at a time. Compare the same quarter of two years, because December is always slow. New installs are not active users. An extension that becomes part of VS Code (Copilot Chat in 1.116) also drops without losing users. For the last days, the public gallery query returns `trendingweekly` and `trendingmonthly`: growth in percent of the total, so `install * trendingmonthly / 100 / 30` is installs per day. Always compare with rivals over the same days: in the week of 2026-12-22 Remote-SSH, SFTP and SSH FS were all 51 to 58% below late summer, and SSH Lite (5,936 installs) had 4.4 a day in that week and 8.1 a day over 30 days.

### Survey competing extensions from their manifests, then read the README (2026-12-29)
The Marketplace query API returns the `Manifest` and `Details` (README) asset of every result, so commands and features can be compared without installing anything. Keyword matching only finds candidates: it misses features under other names ("Quick Tasks" are snippets) and counts words such as `backup.service` in an example, so read the README before claiming that a feature exists or not. A survey of about 960 extensions that mention SSH (Secure Shell) or SFTP (SSH File Transfer Protocol) found none in the top 20 for `ssh` with the same scope as SSH Lite. The closest are `kopensource.dari-ssh` (first published 2026-12-07) and `josegrabelha.remoteedit` (2026-05-23). Both document jump hosts, proxies and remote port forwarding, which SSH Lite does not have. `SherlockNolan.resources` credits SSH Lite for its file workflow and search command builders.

### Similar features do not prove copied code: compare the source with a control (2026-12-29)
`josegrabelha.remoteedit` looked like a copy of SSH Lite. Its whole git history (866 source versions) and its published 1.14.3 package were compared with the whole SSH Lite history: runs of 30 equal tokens, runs of 70 tokens with names ignored, comments, strings and lines. Only common boilerplate matched, and no comment did. The control was `SherlockNolan.resources`, which openly reuses the search command builders: the same comparison found 96 equal comments and 221 equal lines in its current version alone. Always run such a control, compare the published package as well as the public source, and check the dates of each feature in both directions. This method cannot show whether someone took an idea or rewrote the code.
## 2026-12-29 - Guides: one page per task, and no privileged demo server

1. A link to a section lands in the wrong place when images above it load late: GitHub does not reserve their height, and the section moved down by 1,300 pixels. Keep `docs/FEATURES.md` free of images, and link images and buttons to a page in `docs/guide/`.
2. Released README versions link to old anchors of `docs/FEATURES.md`. Keep every `<a id>` there when you rename a heading.
3. GitHub does not support `{#id}` after a heading. It shows the text and the anchor breaks.
4. Never run a demo server with `privileged`. Its systemd cleared the `binfmt_misc` table of the Windows Subsystem for Linux virtual machine, which all containers share, so Ubuntu could not start Windows programs and Docker lost its emulators for other processors. Use `SYS_ADMIN` with a private cgroup and masked units, as `docs/screenshots/docker-compose.yml` does, and compare `/proc/sys/fs/binfmt_misc` before and after.
5. Check a guide against the code and by clicking through it for a recording. Reading the old text only repeats its mistakes.

## 2026-12-30 - Monitor and search merged

1. Windows PowerShell writes `Microsoft\Windows\PowerShell\ModuleAnalysisCache` into its current folder when the home folder has no `AppData\Local`, as in the isolated Jest environment. A test that starts it needs a temporary folder as `cwd`, or the repository gets an untracked `Microsoft/` folder.
2. A search closes the servers that it connected itself as soon as nobody uses them. It sees use by the connection in the activity list or by `SearchPanel.keepConnection`. A feature that works on several servers in one activity (its connection is `all`) must report each server itself, as `MonitorFleetPanel` does with `onUse`.
3. After a release commit on `master`, a merge puts unreleased notes under the released version without a conflict. Look at the first 20 lines of `.adn/CHANGELOG.md` after each merge.

4. A new screen that is written on a branch misses the rules that `master` got in the meantime. After the merge, look for the new guards (`unlinked()` for notifications, `describeRoute()` for addresses, the account in the name of a virtual document) in the new files too; `notificationLinks.test.ts` found two places that a search by hand had missed.
5. Compare a measured value with the truth that the measured program tells itself. The busy process in `localMachine.test.ts` reports the processor time it got, so the test also holds on a busy computer, and it failed three of three times with the old clock.

## 2026-12-30 - A release stopped at a test that failed only sometimes

LESSON: Do not compare a real timer with `Date.now()` in a unit test. `setTimeout(40)` measured with `Date.now()` gave 39 in about 7 to 12 % of the tries on Linux with Node 22, and the clock of a virtual machine can even step back (-32 was measured). It passed CI and then stopped the release of the same commit. Use `jest.useFakeTimers()` with `advanceTimersByTime()`, as `ChannelSemaphore.test.ts` does, and expect the exact value.

Second case, same day: Node 20 on Windows lists a deleted file until its last reader has closed it (Node 22 removes the name at once). A test that counts files right after a delete must wait for the count, as `FilenameIndexService.test.ts` does.

## 2026-12-29 - Notifications and special files

1. VS Code shows the `detail` of a message only when it is modal. In a normal notification it is dropped without a warning, so names belong in the text itself or behind a button.
2. A listing uses `lstat`, so a link to `/dev/zero` looks like a file there. Check the target with `stat` in `SSHConnection` before a read (`assertReadEnds`), not in each caller. Opening a pipe already blocks the SFTP server, so the check comes before the open.
3. After Docker restarts, one container can run without its published port (`docker port` prints nothing) and refuse connections. Create that container again before looking for a bug in the extension.

## 2026-12-29 - Independent review before the merge: 20 findings that green tests had missed

1. VS Code decodes the authority of a URI once. A second `decodeURIComponent(uri.authority)` breaks ids that are encoded themselves, such as those of servers with a route. The mock now decodes as the real class does; a mock that is easier than the real thing hides the bug.
2. VS Code compares authorities without regard to upper and lower case. Put what must differ into the path.
3. `zip -r` leaves out folders it cannot read, and pipes and sockets, and still exits with 0. Look with `find` first.
4. A server with several host keys must be asked for the type of the stored key. Otherwise it shows another one, and a warning of a changed key is false. A false one teaches users to click "Accept".
5. An FTP server empties a file at `STOR`, before the first byte. Read the first piece of the local file before.
6. `$(...)` drops line breaks at the end, which can belong to a file name.
7. `describe` with `process.platform === 'win32'` runs on the computer of the developer. A test that writes to its registry must be asked for with a variable (`SSHLITE_TEST_REGISTRY=1`).
8. `vsce package` packs git worktrees inside the repository (`.wt/`) and stops at a linked `node_modules`. Remove them before packaging.
9. Before `git worktree remove`, unlink a `node_modules` junction with `cmd //c rmdir <link>`, so that nothing can delete through it.

## 2026-12-29 - Two branches that pass alone can break each other after a merge

1. Review the combination, not only the conflicts. Git merged these without a conflict: a filter pattern that now also matched everything below a folder of that name, and a "is the server alive" check that read `bytesRead`, which the stream of a jump host does not have.
2. An `expect` inside a mock can be swallowed by the error handling of the code under test. Record the value in the mock and check it at the end. Then run the test without the fix: it has to fail.
3. Tests that run on a copy with other ports and container names need every spelling replaced, also `srv2201` and names built from a template string. A name that was missed can reach the container of somebody else.
4. A repair needs its own review: the one for the filter pattern found nothing on Windows, because the script there puts a `/` before the name. Every test of it used `*.js`, which hid that.
5. `FileTreeProvider.getCurrentPath()` can return `~`. `searchFiles()` takes that for a name, so resolve it first.
6. Run the Windows server suite with nothing else on the computer. Its limits of time and processor use fail under load, also under its own: seven files side by side failed four tests that pass in turn.
7. `busybox nc -ll` is no echo server for many clients at the same time: its short queue leaves some with no data, also without SSH. Measure the helper alone before blaming the tunnel.
8. A test that fails only in the whole file is not random: look at what runs before it. After minutes of commands, OpenSSH for Windows once took 12 seconds to greet a new connection, a plain TCP client too.
9. "The computer was busy" is a guess until it is measured. The CPU test of Windows servers failed in four rounds with 36 to 50 for a process that uses a whole processor. The clock started before the first reading, and that one loads a module for a second.
10. On Windows, a program can listen on a port of `127.0.0.1` that Docker already has on `0.0.0.0`. A free port is one that also does not answer.
11. PowerShell compares text by the rules of a language: invisible characters (U+200F, U+200D, U+00AD, U+FEFF) count as nothing. `"a/<U+200F>".EndsWith('/')` and `".<U+200F>" -eq "."` are true, and `LastIndexOf('/')` misses a `/` before a separate accent. So **Extract Here** made an empty folder of such a file. For names use `.Equals()`, `[StringComparison]::Ordinal` or `[char]`. A test with random names found it after many rounds; it prints its seed, so the failure could be repeated.
12. A test must not install packages while it runs: `dnf install` took longer than 180 seconds with a slow mirror, and with its output hidden a failed install made the test pass with the wrong shell. Put the program into the image, and let the test check that it is there.
13. Many clean rounds on a Windows computer say nothing about Linux: after the push, unit tests failed there and on macOS. Before a push, run `npx jest` in a Linux container too, as a normal user, with other work on the processor. Start it with `docker run --init`: without that, nothing removes ended processes, `kill(pid, 0)` still finds them, and tests fail that have no fault.
14. An inode and a modification time do not identify a file on Linux. Of 3000 files made and deleted in turn, 2935 had both in common with an earlier one. So a window took the lock of a dead process for that of a living one, waited for 30 seconds, and could lose the last entries of the audit log at the end. Compare the content.
15. "Is anything left?" after "delete all" also finds what another program made in between. Look only at the files that were to be deleted. Docker test files run at the same time on the same accounts: a test must not clear all backups of an account that other files use.
16. Docker Desktop at times opens no port for a container: 4 of 538 starts, with the server inside running and the port still closed a minute later. A test that starts its own server uses `startServer()` in `src/integration/labServers.ts`, which makes a new container then. Before calling a server slow, ask it from inside with `docker exec`.

## 2026-12-30 - A suite that hangs once in three runs is a finding

1. The monitor suite once took more than nine minutes instead of five, and two later runs were clean. "The computer was busy" would have hidden a fault of the product: beside a stuck disk, bash can lose the only signal that ends its `wait`, and then the script stays on the server for ever. Give every helper of a test a limit of time, so that the next hang has a line number.
2. A shell that waits for a signal must get it more than once: `while kill -USR1 $$; do sleep 1 & wait $!; done`, until the receiver ends the sender. Bash lost it in 1 to 4 of 100 cases when the sender ended right after sending; dash never did.
3. Repeat a rare race with everything around it removed and with short limits. 780 rounds of the whole script gave 2 hangs; 500 rounds of the few lines in question gave 21.
4. Run a new test against the old code. This one passed there, because `xargs -I{}` skips empty lines and nothing had run. Let a test also count what it did.
5. A number measured on a real system moves with what ran before it. The ZFS memory check failed in one of three rounds, only on a new virtual machine: after writing, ZFS holds up to 45 MB that no counter of Linux shows. Record the counters during a failing run before you choose a limit, and let the limit say what must never happen (promise memory that is not there), not how quiet the machine was.

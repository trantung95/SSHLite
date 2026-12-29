# File Operations

Covers `FileService` — the largest service (~4097 lines) handling file open/edit/save, upload state machine, auto-refresh, backups, and preloading.

---

## FileService (`src/services/FileService.ts`)

Singleton service managing all file operations between local temp files and remote servers.

### Core Responsibilities

1. **File Mapping**: Track local temp file → remote file associations
2. **Auto-Upload**: Debounced upload on Ctrl+S
3. **Auto-Refresh**: Periodic refresh of open files from server
4. **Smart Refresh**: Tail-based incremental refresh for large/growing files
5. **Backup Management**: Server-side backups for file revert
6. **Preloading**: Background preload of frequently accessed directories/files

---

## File Mapping

Maps local temp file paths to remote file info:

```typescript
private fileMappings: Map<string, FileMapping>;
// Key: normalizeLocalPath(localPath) — lowercase drive letter on Windows
// Value: { remotePath, remoteFile, connection, connectionId }
```

**Path normalization is critical**: Windows drive letters differ between APIs (`C:\` vs `c:\`). ALL Map lookups use `normalizeLocalPath()` from `utils/helpers.ts`.

### Open File Flow

```
1. User clicks file in tree → sshLite.openFile command
2. FileService.openRemoteFile(connection, remoteFile)
3. Build temp path: os.tmpdir()/ssh-lite/{connHash}/{dirLabel}_{dirHash}/[prefix] {basename}
4. Download file: CommandGuard.readFile(connection, remotePath)
5. Write to local temp: fs.writeFile(localPath, content)
6. Create file mapping: localPath → { remotePath, connection }
7. Open in editor: vscode.window.showTextDocument(uri)
```

**Focus on tree-click open (issue #10)**: `openRemoteFile()` takes an optional
`{ preserveFocus }`. The tree single-click path (`sshLite.openFile`) passes
`preserveFocus: true` so the file opens without stealing focus from the file
explorer — the tree keeps focus and selection, so the copy/cut/rename/delete
hotkeys (gated `when: focusedView == sshLite.fileExplorer`) still target the tree
right after a click, like VS Code's native Explorer. Tabs stay permanent
(`preview: false`). Callers that should land in the editor (create-file,
new-file-as-root, search go-to-line) omit the option (default focus-the-editor).

**File-explorer hotkeys** (all gated `when: focusedView == sshLite.fileExplorer`,
all fall back to the tree selection via `resolveTreeSelection()` when invoked by
key with no argument): `F2` rename, `Ctrl/Cmd+C` copy, `Ctrl/Cmd+X` cut,
`Ctrl/Cmd+V` paste (also `&& sshLite.hasClipboard`), and `Delete` /
`Cmd+Backspace` delete. Delete still routes through the per-item / bulk confirm
dialog (with backup), so a stray keypress cannot delete without confirmation —
LITE data-correctness holds.

**Drag to move (issue #18)**: dragging a file/folder onto another folder,
connection node, or `..` moves it there — same-host via `rename`, cross-host via
copy+delete. This is a third way to invoke a move (alongside `Ctrl/Cmd+X` then
`Ctrl/Cmd+V` and the right-click **Move** command) and shares the same
`FileService` move primitives. See `features/tree-providers.md` → "Drag & Drop".

**Image files (issue #12)**: `isImageFile()` (`src/types/progressive.ts`, `IMAGE_EXTENSIONS`:
jpg/jpeg/png/gif/svg/webp/bmp/ico/tiff/tif) branches `openRemoteFile()` into
`openImageFile()` BEFORE the progressive-download check: the image is downloaded in
FULL (progress notification at ≥1MB via `IMAGE_PROGRESS_THRESHOLD`), written to the same
temp path, then opened with `vscode.commands.executeCommand('vscode.open', uri)` so
VS Code routes it to its built-in image viewer. The text-editor path rendered image
bytes as garbage, and a placeholder/partial download corrupts the image even in the
viewer. Images are read-only here: no file mapping, no watcher, no upload-on-save.
**SVG** opens in the viewer too, but "Reopen Editor With... Text Editor" can edit it. It
therefore gets a file mapping and a sync record (`storeSvg()`), so that save is uploaded and
the next click does not replace an edit that is not on the server. It has no watcher, and
refresh skips it unless a text editor shows it. Its temp file stays after a disconnect.
Regression tests: `FileService.image.test.ts`.

**Temp path layout (issue #6)**: the path includes a per-remote-folder subdirectory
`{dirLabel}_{dirHash}` (hash of `path.posix.dirname(remotePath)`), not just the basename.
Without it, two files sharing a basename in different folders (e.g. `domainA/index.php`
and `domainB/index.php`) collapsed onto ONE temp file — opening one showed the other's
content and saving could upload to the wrong remote file. The single source of truth is
`buildLocalTempPath()` in `src/utils/connectionPrefix.ts`, used by **both** `FileService`
and `ProgressiveDownloadManager` (large files), and the recovery metadata
(`.sshLite-metadata.json`) lives inside that same subdirectory so its basename key is
unique per folder.

**Tab title prefix (issue #8)**: the `[prefix] ` part of the temp filename is what
VS Code renders as the editor tab title (SSH Lite opens remote files as local temp
files, so the filename *is* the tab label, and there is no API to set a custom label for a
plain text editor). `buildTabPrefix(connectionId)` in `connectionPrefix.ts` decides it
from the `sshLite.editorTabPrefix` setting: `userAndHost` (default) gives `[user@host]` or a
per-host `[tabLabel]`; `label` gives `[tabLabel]` only when set, else no prefix; `none` gives no
prefix at all (filename only, for compact tabs). The prefix is purely cosmetic: the
save-to-upload mapping keys on `normalizeLocalPath(localPath)` via `getFileMapping()`, and
the save listener fires on `isInSshTempDir()` (path-based), so dropping the prefix never
affects which remote file an edit uploads to. The per-folder `{dirHash}` subdirectory
still disambiguates same-named files regardless of mode.

Because the prefix is part of the temp filename, changing it (via `editorTabPrefix` or a
host `tabLabel`) changes the local path of a file that is already open. To stop that from
opening a second editable copy of the same remote file, `openRemoteFile()` calls
`findOpenLocalPathForRemote(connectionId, remotePath)` first: it matches an already-open
document by connection + remote path (not by filename) and focuses that tab. Identity is
the stable `(connectionId, remotePath)`, never the prefix-bearing filename.

The same collision class existed in every **auxiliary** temp file: read-only file view,
large-file preview, and the four diff/backup-compare flows (server-backup diff, local-backup
diff, upload diff, remote diff). Those are transient flat files in `tempDir`; they now use
`buildAuxTempFileName(kind, connectionId, remotePath)` which produces
`<kind>-<hash(connId:remotePath)>-<basename>`, unique per connection + remote path, so
viewing or diffing two same-named files in different folders (or the same path on two
servers) no longer reuses one temp file. CRUD operations (rename/move via SFTP, delete,
same/cross-host copy/paste) are remote-to-remote or in-memory and never stage through a
basename temp file, so they are not affected. `RemoteDiffService` already uses
`fs.mkdtempSync` (a unique dir per call) and is safe.

---

## Upload State Machine

Three `Set<string>` track upload state (keyed by normalized local path):

```typescript
uploadingFiles: Set<string>     // Currently uploading
failedUploadFiles: Set<string>  // Last upload failed
skipNextSave: Set<string>       // Skip next save event (programmatic writes)
```

### State Transitions

```
User saves (Ctrl+S)
  │
  ├─ In skipNextSave? → Remove from set, return (don't upload)
  │
  └─ Normal save:
     1. Capture document content
     2. Add to uploadingFiles
     3. Fire _onUploadStateChanged → FileDecorationProvider shows ↑ badge
     4. Start debounced upload (uploadDebounceMs, default 1000ms)
     │
     ├─ More saves arrive? → Reset debounce timer
     │
     └─ Debounce expires (60s timeout):
        5. Upload via CommandGuard.writeFile()
        │
        ├─ Success:
        │   a. Remove from uploadingFiles
        │   b. Fire _onUploadStateChanged → badge clears
        │   c. Log to AuditService
        │
        └─ Failure:
            a. Remove from uploadingFiles
            b. Add to failedUploadFiles
            c. Fire _onUploadStateChanged → ✗ badge
            d. Show error message
```

- Every save goes through `queueUpload()`: one write at a time per file, in the order saved, after a move that is running.
- "Permission denied" offers sudo (`offerSudoSave`) without holding that queue, so later saves are uploaded while the question is open. There is one question per file, always about the latest refused text (`deniedSaves`). Once the text reached the server another way, the answer does nothing.
- "Save as root" keeps a newer text that was saved while it ran; that text is uploaded by its own save.

### Debounce Implementation

```typescript
private uploadTimers: Map<string, NodeJS.Timeout>;
// Key: normalizeLocalPath(localPath)
// Value: setTimeout handle

// Each save resets the timer. Final timer triggers actual upload.
// Timeout: 60 seconds (ensures upload eventually happens)
```

---

## Auto-Refresh

### File Refresh (open files)

Periodically re-downloads open files to detect remote changes:

```
Timer fires (fileRefreshIntervalSeconds, default: 3s)
  │
  ├─ For each open file mapping:
  │   ├─ Skip if dirty (unsaved local changes)
  │   ├─ Skip if uploading (in uploadingFiles set)
  │   ├─ Prioritize focused editor first
  │   ├─ Check remote stat → compare modifiedTime
  │   │
  │   ├─ File unchanged → skip
  │   └─ File changed:
  │       ├─ Saved or uploaded while the file was read → result dropped
  │       ├─ Small file → full download + replace content
  │       └─ Large file (> smartRefreshThreshold) → tail-based refresh
  │
  └─ LITE: Focused file refreshed first, others batched
```

### Smart Tail Refresh

For files larger than `smartRefreshThreshold` (default 512KB) that are growing:

```
1. stat() → get current size
2. Local copy still has exactly the recorded size, and the file did not shrink? Otherwise full download
3. Read only the new bytes (tail)
4. Hash the old part on the server (head -c N | sha256sum, nothing is transferred) and compare with the local copy
5. Same: append the new bytes. Different, no hash tool, or any error: full download
```

`readGrownFile()` never appends on a guess: a file changed near the top that also grew would become a mix of old and new text. `lastRemoteSize` is the number of bytes really read, not the size of the folder listing or of `stat()`: a log grows between the two. `lastStatSize` is what `stat()` said for that content; an FTP link or a file in `/sys` reports another size than it has, and would otherwise be read on every check. An upload clears it, because nothing was reported for the new content yet. FTP has no commands and always downloads the whole file.

### Reload and Reconnect

- A question never holds the file lock. "Reload" uploads a pending save first, then reads the file fresh, and keeps the text when it was changed during the read (`reloadRemoteFile`).
- A tab that stayed open while disconnected gets its mapping back with the next click or with `sshLite.reconnectOrphanedFile` (`registerExistingFile`). Size and text of the server count as unknown, so it is read: an unchanged tab shows the version of the server, typed or saved text stays and the user is told.
- `sshLite.reconnectOrphanedFile` finds server and remote path in `.sshLite-metadata.json`, then the server by the folder hash, and asks only for what is still unknown.
- Its button on a tab depends on the path (`package.json`: `resourcePath =~ /ssh-lite.<folder hash>./`) and on the context key `sshLite.isConnectedFile`. That key follows `onFileMappingsChanged`, so add a mapping only together with `_onFileMappingsChanged.fire()`.

---

## Backup Management

Server-side file backups for revert functionality:

```
Before upload:
  1. Read current remote file content
  2. Store as backup: /tmp/.ssh-lite-backups-<user id>/<name>_<timestamp><ext> (folder readable by its owner only)
  3. Keep max N backups per file (sshLite.maxBackupsPerFile, default: 10)
  4. Oldest backups auto-deleted when limit exceeded

Revert:
  1. Show backup list (sshLite.showFileBackups)
  2. User selects backup
  3. Upload backup content to remote
  4. Diff view available (sshLite.showChanges)
```

Server backup rules (`FileService`):

- Each account has its own private folder. The shared folder of older versions, `/tmp/.ssh-lite-backups`, is still read for files the account owns; nothing new is written there.
- Restore goes to the original path from the index; when that is unknown it asks. A file open in the editor shows the restored content, unless it has unsaved changes: then a warning is shown.
- Clearing backups reports an error when some could not be removed.
- Every remote path in a shell command goes through `shellPath()`: single-quoted, with a leading `~/` mapped to `"$HOME"/'rest'` (no shell expands `~` inside quotes).
- `listServerBackups` lists `'<folder>/<base>_'*'<ext>'` and keeps only names matching `^<base>_<timestamp><ext>$`, so `app.js` never shows `app.js.map` or `my_app.js` backups. The same exec reads `.ssh-lite-index` (`backupName|/original/path`); a backup owned by another path (same file name in another folder) is hidden, one missing from the index is kept.
- Directory backups tar `./<name>` so a folder named `-x` is not read as an option; restore runs `mkdir -p -- <parent> && tar -xzf <backup> -C <parent>`.
- Restore from the backup picker resolves a `~/` target to the real home folder first, and if the promised pre-restore backup fails it asks "Overwrite Without Backup" (default: abort).
- A file backup copies regular files only: reading a pipe or a device never ends. `tar` stores pipes and devices without reading them and leaves sockets out, so a folder that holds some is backed up.
- Delete with backup: if the server supports backups and the backup fails (also for a pipe, socket or device), a modal asks "Delete Without Backup"; anything else aborts the delete. Applies to bulk delete too.
- Clear Temp Files and Clear Cache (`clearTempFilesForConnection`) upload pending edits first, then delete. Files that are open or could not be uploaded are kept and named (`showTempFilesCleared`).
- `workbench.action.files.revert` acts on the **active** editor and ignores a file passed to it. Never call it directly: use `showDiskVersion(document)`. VS Code reloads an unchanged background editor by itself when it becomes visible.
- Every download that would replace a local copy asks `wouldLoseEdit()` first, or goes through `openKeptEdit()`, which opens the kept text and offers the server version.
- Whether a temp file holds an edit is read from disk, because the edit may come from another window or an earlier session: `.sshLite-metadata.json` stores a hash of the last text the server had (`synced`). Every upload and refresh must call `markSynced()`, or the file is kept forever. Files from 1.0.7 have no hash; the clear commands keep them, the cleanup by age removes them. The cleanup never removes a file that is open.
- Sudo Mode: an operation refused with "Permission denied" is repeated with the password already given (`withSudoMode`), without a question. `SSHConnection.listFiles` does the same for a folder through `sudoListFiles`, which reads `stat` output.
- `deleteFile` uses `lstat`, so a symlink (also to a folder, also dangling) is unlinked, never `rmdir`-ed.
- Folder download skips links to folders (like `sftp get -r`) and broken links, then lists them in one warning instead of aborting.

---

## Upload File To Server (`uploadFileTo`)

Upload a local file to a remote directory via the tree context menu.

```
1. (If on remote workspace host) warn the picker browses the server, offer Install in Local
2. Show file picker dialog (defaultUri = last upload folder ?? home, remembered in-memory)
3. Read selected file scheme-safely via readUserSelectedUri() → vscode.workspace.fs.{stat,readFile}
4. Upload file via SFTP writeFile
5. Targeted tree refresh: refreshFolder(connectionId, remoteFolderPath) clears cache + refreshes
```

**URI-scheme safety (v0.8.18)**: the selected file is read through `vscode.workspace.fs`
(respects `file:`, `vscode-remote:`, `vscode-vfs:`, custom schemes) — never raw `fs.readFileSync(uri.fsPath)`,
which breaks on a Remote-SSH workspace host. The leaf name comes from `decodeUriComponentSafe(path.posix.basename(uri.path))`
(not `fsPath`), and the remembered parent folder uses `vscode.Uri.joinPath(uri, '..')`. A read failure surfaces
via `showErrorMessage` and returns early. This mirrors the v0.8.17 download write fix (`writeUserSelectedUri`).
When SSH Lite runs on the workspace (remote) extension host, file dialogs browse the *server*, not the user's
machine — so `uploadFileTo` warns at the point of action and points to **Install in Local**
(`FileService.onRemoteWorkspaceHost`, set from `activate()`; opt out via `sshLite.suppressLocalInstallHint`).

Delete and create-folder commands also use `refreshFolder()` for targeted cache invalidation.

---

## Upload Of Several Files And Folders (`UploadService`)

**Upload Files...**, **Upload Folders...** and a drop from outside the tree all end in `UploadService`:

```
1. droppedItems.ts / the open dialog: file addresses, or a file that exists only in memory
2. localUpload.ts: walk the local folders, skip links that lead back into themselves, collect problems
3. List the folders of the server that exist, ask once: Overwrite All / Skip Existing
4. Create folders, then send up to 4 files at a time (FTP: one connection)
5. One notification with progress and Cancel, one activity, one audit entry per file
```

A file gets its name only when it is complete, so a cancelled or cut upload leaves the old one. The same holds when the local file changes while it is read, and when the disk of the server is full.

Exception (`moreThanMode.ts`): a file with an access control list or with hard links is written in place, because a new file under the name would lose them. FTP writes in place when the server refuses the temporary name, for a link, and when the listing shows another user or group for the temporary file than for the old one: a rename would take the file away from its owner. In that last case the temporary file is deleted only after the old one was written, and named in the error if that failed. The first piece of the local file is read before the server is asked to store, because it empties the file first. A cut upload can leave such a file incomplete, and the error says so. BusyBox `ls` does not show access control lists, so on Alpine only hard links are recognised.
Addresses of other schemes than `file:` are refused and named. Upload commands are on folder rows; a server row takes a drop.

## Change Permissions (`changePermissions.ts`)

A quick pick with one tick for each bit; the title shows the octal mode. After setting, the mode is read again: a server may drop set user or set group without an error, and that is reported. "Everything in it" runs `chmod` through `find`; files get "run" only if they had it and links are left alone. File Transfer Protocol (FTP) uses `SITE CHMOD`. Windows servers are refused.

## Archives And Follow Log

- `archives.ts`: **Compress...** and **Extract Here** run `tar`, `zip` and `unzip` of the server through `serverJob.ts`. The work happens in a folder next to the result, which is moved to its name at the end, so nothing is overwritten and a cancel leaves nothing. One unreadable file means no archive. `zip` says nothing about folders it cannot read or enter, nor about pipes, sockets and devices it leaves out, so `find` looks for both first.
- `serverJob.ts`: a script that ends when its input ends. That covers both Cancel and a lost connection, so no job goes on unseen. It ends its own processes with `KILL`: dash and BusyBox `sh` can lose a `TERM` that reaches a process just started, and the job then never ends.
- `followLog.ts`: types `tail -n 200 -F <file>` in a normal terminal (`Get-Content -Wait` on Windows), so `Ctrl+C` works as everywhere. With Sudo Mode, `sudo` asks in the terminal.

---

## Devices, Pipes And Sockets

`IRemoteFile.isSpecial` marks them in a listing and in `stat()`. `SSHConnection` refuses to read one (`assertReadEnds`, and a test in the shell command of `sudoReadFile`), because `/dev/zero` never ends and opening a pipe blocks the SFTP server. The check uses `stat`, so it also covers a link. A listing uses `lstat`: a link to a device still looks like a file there.

## Preloading

Background preloading of directories and files for faster navigation:

```
On connection established:
  1. FolderHistoryService provides frequently accessed paths
  2. PriorityQueueService queues paths by access frequency
  3. FileTreeProvider preloads directory listings (max concurrency: maxPreloadingConcurrency)
  4. FileService preloads frequently opened files

LITE compliance:
  - Default ON but user can disable (sshLite.enablePreloading)
  - Max 5 concurrent operations (configurable)
  - Preload status shown in status bar
  - User can cancel via sshLite.cancelPreloading
```

---

## Events

| Event | Fires When | Used By |
|-------|-----------|---------|
| `onUploadStateChanged` | File starts/finishes uploading | FileDecorationProvider (badges) |
| `onFileContentChanged` | Remote file content changed | FileTreeProvider (refresh) |
| `onWatchedFileChanged` | Watched file detected change | FileTreeProvider (highlight) |
| `onFileMappingChanged` | File mapping added/removed | extension.ts (status bar) |

---

## Change Tracking

Modified file detection with "M" badge and diff icon:

```
1. On file open: store original content hash
2. On upload: compare current content with original
3. If different: mark as modified → "M" badge via FileDecorationProvider
4. Diff icon in tree → sshLite.showChanges command
5. Server backup stores original for comparison
```

Setting: `sshLite.enableChangeTracking` (not in package.json — may be internal)

## User Actions

| Action | Primitives | Notes |
|---|---|---|
| Browse files | listFiles, stat, fileExists | |
| Edit a file | readFile, writeFile | Write usually follows read |
| Open remote file | openRemoteFile | Triggers FileService.startFileWatch → 1Hz poll loop on servers without inotifywait. Background pressure from a watcher leak is caught by the backgroundIdle invariant. |
| Rename a file | rename, listFiles | |
| Delete a file | deleteFile, listFiles | |
| Bulk upload | mkdir, writeFile, writeFile, writeFile, listFiles | unordered |
| Save as root | sudoWriteFile | Exercises the v0.8.15 stderr-sync protocol under chaos faults. Graceful skip when the connected user lacks sudo. |
| Read as root | sudoReadFile | Same protocol, read path. Targets read-only system files (/etc/hostname etc.). |
| Sudo exec | sudoExec | Runs a small set of safe commands (whoami, true, id -un) via sudo to validate the protocol against `sudoExec` callers, not just file ops. |

---

## Save as root protocol (v0.8.14)

`SSHConnection._sudoExecRaw()` ([src/connection/SSHConnection.ts](../../src/connection/SSHConnection.ts)) drives every sudo-elevated file op (`sudoWriteFile`, `sudoReadFile`, `sudoDeleteFile`, `sudoMkdir`, `sudoRename`, `sudoListFiles`, generic `sudoExec`).

### Wire format

```sh
sudo [-u <runAsUser>] -S -p 'SSHLITE_SUDO_PASS:<nonce>:' -- \
  sh -c 'echo "SSHLITE_SUDO_READY:<nonce>:" >&2; <inner_cmd>'
```

The 16-hex-char `<nonce>` (8 random bytes per call) binds the PROMPT and READY tokens to this single invocation so the inner command's own output cannot synthesize a fake sentinel.

### State machine (reading stderr)

| State | Trigger | Action |
|-------|---------|--------|
| `WAIT_PROMPT_OR_READY` | `PROMPT` token | Write `password\n` to stdin. → `WAIT_READY`. |
| `WAIT_PROMPT_OR_READY` | `READY` token (sudo cached or `NOPASSWD`) | Do NOT write password. Write payload, end stdin. → `STREAMING`. |
| `WAIT_READY` | `READY` token | Write payload, end stdin. → `STREAMING`. |
| `STREAMING` | stderr data | Captured as the real inner-command stderr. |

Early-reject (before READY) when stderr contains `incorrect password` / `sorry, try again` / `not in the sudoers` / `sudo: not found`. PROMPT seen a second time without an intervening READY also early-rejects as auth failure (no retry loop).

### Why this protocol

The previous implementation (`sudo -S -p '' -- <cmd>` + unconditional `stream.write(password+'\n')` + payload + `end()`) leaked the password into the file's first line whenever sudo skipped its prompt — that is, every time the user had `NOPASSWD` or sudo's 5–15 min credential cache was warm. The stderr-sync sentinel pattern guarantees:

1. **No password write unless sudo asks** — invariant for the file-content correctness fix.
2. **No payload write before sudo authenticates** — guarantees payload reaches the inner shell, not a sudo error stream.
3. **Real-command stderr is cleanly separated** from sudo banners and prompt noise.

### `runAsUser`

Every public sudo method takes an optional 4th `runAsUser?: string` argument (validated `^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$`). The manual `sshLite.saveAsUser` command exposes this; the auto-fallback path always defaults to root.

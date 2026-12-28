# Search System

Cross-server search via `SearchPanel` webview: server checkboxes, auto-connect/disconnect, redundancy detection, find-files mode.

## Architecture

```
SearchPanel (TS, extension) ←postMessage/onMessage→ Webview (bundled from webview-src/search/)
                                                     │
                                                     ├─ index.ts    (bootstrap + runtime; phase-2 split coming)
                                                     ├─ log.ts      (postMessage-based logger)
                                                     ├─ styles.css  (lifted from old inline <style>)
                                                     └─ index.html  (HTML skeleton; URIs + nonce injected at load)
```

**Extension → Webview**: `updateState`, `searching`, `searchBatch` (progressive results), `updateServerConnection`
**Webview → Extension**: `search`, `toggleServer`, `openResult`, `cancelSearch`, `keepSearch`, `removeServerPath`, `setServerMaxProcesses`

### Logging

All search webview events land in the single **SSH Lite** Output channel:

- Extension side: `infoLog('search-panel', ...)` for show/dispose/webview-error; `diagLog('search-panel', ...)` for every `post`/`recv`.
- Webview side: posts `{type:'log', level, scope, event, payload}` back to the extension via the `log.ts` helper. The extension forwards via `infoLog`/`diagLog`.
- Triage: enable `sshLite.diagnosticLogging` → reproduce → View → Output → select **SSH Lite** → Select All → Copy.

## Server List Management

Each `ServerSearchEntry`: `id`, `hostConfig`, `credential`, `connected`, `checked`, `disabled`, `searchPaths[]`, `maxSearchProcesses?`.

Key APIs: `setServerList()`, `addScope()`, `removeServerPath()`, `toggleServer()`, `updateServerConnection()`.

### Redundancy Detection

Same-user child paths are grayed out and skipped (e.g., `/` covers `/home/user`). Uses `isChildPath()` with root `/` handling. Implicit root: adding path to checked server with no paths auto-inserts `/` first.

## Search Execution

### Search Options (VS Code-style)

| Toggle | Grep Flag | Description |
|--------|-----------|-------------|
| `Aa` Match Case | `-i` (off) | Case-sensitive |
| `Ab\|` Whole Word | `-w` | Word boundary (content only) |
| `.*` Regex | `-F` (off) | Regex vs literal |
| `📄` Find Files | — | `find` instead of `grep` |

Default exclusions (`searchUseDefaultExcludes`): `.git, node_modules, .svn`, etc.

### Rules That Hold on Every Server

The rows for a query do not depend on the server's tools, the worker count or the file name index:

- **`find` picks the files, `grep` or ripgrep only reads them** (`buildFind()`), so include, exclude, links and hidden files behave alike with GNU, BusyBox and BSD tools.
- **Links:** a link to a file is searched. A link to a folder is not entered (as `grep -r` does), except when it is the search folder itself, so link loops cannot happen.
- **Patterns:** comma-separated, with `{a,b}`. Without `/` a pattern is a file or folder name at any depth; with `/` it is a path at any depth below the search folder, or directly in it when it starts with `/` or `./`. The server applies them with `find -name` / `-path` / `-regex`; `createPathFilter()` is the same rule for the worker pool and the index. `?` and `[...]` stand for one character of any language, so listing and search run in a UTF-8 locale and the JavaScript side uses the `u` flag.
- **Regular expressions:** `translateRegex()` writes one syntax for `grep -E` and ripgrep (`\d`, `\w`, `\s`, `\b`, `(?:...)`, lazy quantifiers). What both cannot do, such as lookahead, is refused with a message.
- **`/`:** a search that starts there leaves out `/proc`, `/sys` and `/dev`, and says so. Add one of them as a folder to search it.
- **`searchMaxResults: 0`** means no limit.
- **Nothing is left out silently:** missing folders, unreadable files and folders (`parseSearchStderr()`, message `searchNotice`) and refused expressions are reported. A search whose connection is lost fails instead of showing the rows that had arrived. When a tool is killed or fails after a part of the rows, the rows are shown with the notice "the search was cut short, so results can be missing" (`onSkipped({ failed })`); a tool stopped by the result limit is no failure. The folder lists of the worker pool follow the same rule: `listEntries()` reads the messages of `find` and checks the marker that ends the list, and refuses a list that is not whole.
- **Only the output of our own command is read:** search, listing and tool probe use `shCommandWithMarker()` / `outputAfterMarker()`, so text printed by `~/.bashrc` is no result. The marker is on stderr too (`MARK_STDERR`), so a complaint of the login script is no failure of the search.
- **File names are separated by NUL bytes** in the listing and in the file name search (there `tr` swaps NUL and line break, so `head` can count names; the parser swaps them back). A folder with a name that is not UTF-8 or that holds a line break makes `listEntries()` fail, and the panel searches that folder with one recursive command. It gets the patterns unchanged plus `patternRoot`, the folder they start at, so the server applies them (and leaves out `/proc`, `/sys` and `/dev`) before it cuts at the limit.
- **File details (size, date) never hold up the rows:** `_enrichAndSort()` gives up on a lost connection, on Cancel and after 5 seconds.

Known limits: a text file with a zero byte far behind its start can return different rows per server (grep and ripgrep look for it at different places); `\s` matches a no-break space only in ripgrep; BusyBox grep refuses expressions with back-references such as `(.)\1` where it does not know them (reported), also reports matches in binary files, and with a regular expression it can miss lines that are not UTF-8; UTF-16 files are found only by ripgrep; search does not use Sudo Mode.

### Content Search

`find ... -print0 | xargs -0 grep -nH ...` (or ripgrep), run by `SSHConnection.searchFiles()` through `shCommand()`, because the login shell can be fish or tcsh. A NUL byte separates path and line number where the tool can print one. With GNU grep a first stage (`LC_ALL=C grep -lIZ -- ''`) drops files with NUL bytes: a long run of zeros would be one line of any length in memory. Every parallel stage only names files and needs `--line-buffered`, or the names cut each other. Progressive `searchBatch` delivery. Stop at `searchMaxResults`.

**Data correctness**: `Buffer.concat()` for UTF-8 safety. **Channel retry**: `_execChannel()` with exponential backoff (5 retries, 200ms–3200ms) for "Channel open failure".

### Find Files Mode

`find <paths> <typeFlag> -iname "<pattern>"` with `typeFlag`: `-type f`, `-type d`, or both. Progressive results via `searchBatch`. Excludes use `-prune` (stops descent into excluded dirs) with an explicit `-print0`. Patterns with a path use `-path` where that means the same (plain text and `**`), else `-regex`; OpenBSD's `find` has no `-regex`, so there such a search ends with an error.

## Native Tool Selection (`sshLite.searchNativeTools`, default `auto`)

Remote command construction is factored into the pure module `src/connection/searchCommandBuilder.ts` (no ssh2/vscode — fully unit-testable). `SSHConnection.searchFiles()` picks the fastest available strategy **per connection** instead of hardcoding grep/find.

**Detection** — lazy, user-triggered (LITE: no auto server commands). On the first `nativeTools:'auto'` search, `getRemoteSearchTools()` runs ONE probe exec (`buildToolProbeCommand()`) returning tool paths + grep/xargs flavor + `uname -s` + `nproc`, parsed by `parseToolProbeOutput()` into a `RemoteSearchTools` profile, memoized for the connection lifetime (reset on disconnect / re-probed on reconnect). `'off'` skips the probe entirely and always uses grep/find.

**Strategy matrix** (chosen in the builder from the probe profile):

| Server profile | Filename search | Content search |
|----------------|-----------------|----------------|
| has `rg` | `fd` if present, else `find -prune` | `find -print0 \| xargs -0 rg --no-ignore --hidden ...` |
| GNU, `nproc ≥ 2`, GNU xargs, no rg | `fd` if present, else `find -prune` | `find -print0 \| xargs -0 -P min(nproc,8) grep` |
| GNU, 1 core, no rg | `find -prune` | `find -print0 \| xargs -0 grep` (guarded `LC_ALL=C` prefix) |
| non-GNU grep (busybox) | `find -prune` | `find -print0 \| xargs -0 grep` (fixes busybox `--include` silent-0 bug) |
| macOS (Darwin) | `mdfind -onlyin <path> -name` (Spotlight; falls back to find if disabled; never for a list of files or for building the filename index, because Spotlight does not know every file) | `rg` if present, else grep |
| has plocate/locate + user opts in | `locate`/`plocate` (indexed, may be stale) | — |

**Result-correctness guarantees** (LITE "true data, no missing"):
- rg uses `--no-ignore --hidden --no-config` and reads the files `find` picked. It may return a superset (UTF-16 files grep -I skips), which is allowed.
- Lines without a line number (notes on binary files) are dropped by the parser; with a limit, the notes of ripgrep are removed on the server before `head` counts.
- A batch of files is in the command once (`set -- files`, then `"$@"`), and its 32 KB are measured on the quoted text.
- `LC_ALL=C` only when `shouldUseCLocale()` allows (not regex, pure ASCII, case-sensitive or no letters) — avoids Unicode case-fold misses.
- `find -prune` is equivalent-or-identical to the old `! -path`/`! -name` excludes, just stops descending.

**Three-tier runtime fallback** — a native tool can never make search worse than grep/find:
1. **Detection**: missing tool or probe failure → legacy from the start.
2. **Execution**: stderr is read by `parseSearchStderr()`; unreadable folders are not a tool failure. `shouldFallbackToLegacy({resultCount, stderrText, aborted, execError})` re-runs the legacy command ONCE on exec-error or 0-results-with-stderr (the silent-exit-2 class), but NOT on a clean 0 (genuinely no matches — re-running doubles server load) nor on user-abort.
3. **Memory**: after a fallback the tool is marked degraded on the connection's profile so later searches skip it.

Manual override: `sshLite.searchNativeTools: "off"` forces grep/find everywhere (no probe). The `find -prune` and guarded `LC_ALL=C` improvements apply on BOTH settings — they change speed, not results.

**Diagnostic logging** (scopes `search-tools`, `search-exec`, `search-fallback`): probe start/result/error, `strategy-selected` (tool + reason), `command-built`, `exec-done` (durationMs, bytes, lineCount, resultCount, truncated), `zero-results` (stderr-empty classifier), `native-tool-fallback`, `tool-degraded`. Enable `sshLite.diagnosticLogging` → reproduce → copy the SSH Lite Output channel.

## Indexed filename search (opt-in ⚡)

A second toggle (`useIndexBtn`, ⚡) appears beside the find-files button, ONLY in filename mode. Default OFF, per tab, deliberately NOT a persisted setting — an index is stale by nature, and staleness must never be a silent default. When on, each per-server filename search resolves in this precedence (`SearchPanel.createSearchTask`):

1. **Client snapshot** (`FilenameIndexService`) — if the folder was indexed via the `sshLite.indexFolder` command ("Index Folder for Fast Filename Search", folder/connection context menu). One remote listing is gzipped into `globalStorage` (names end with a NUL byte; older snapshots with one name per line are still read) keyed by stable `host:port:user::basePath`; later searches match LOCALLY (0 round-trips, instant, works on ANY server including busybox). A build that would exceed `sshLite.filenameIndexMaxEntries` (default 2,000,000, 0 = unlimited) is REFUSED, never truncated (a partial filename index would silently miss files).
2. **Server index** (`SSHConnection.searchIndexed` → `buildLocateCommand`) — plocate/locate. The lookup uses the real path of a linked folder, keeps only files that still exist, and searches what `updatedb` leaves out live: `PRUNEPATHS`, folders named in `PRUNENAMES`, and mounts without entries in the index (`PRUNEFS`, `PRUNE_BIND_MOUNTS`). A start folder without entries in the index gets a live search. Results are anchored to `basePath + '/'` and filtered by name, include and exclude like the live search. The locate DB mtime (`stat -c %Y`) drives a staleness hint.
3. **Live find/fd** — the fallback when no index exists.

The chosen path + its age are shown in the search activity detail (e.g. `42 results [client index, 2h old]`, `[plocate index, 5h old]`, or `[no file index — used live find]`). `searchIndexed` returns null (never a wrong-empty) whenever no index is available, so the caller always falls back. Logging: `filename-index` scope (`build-start/done/rejected`, `used`) and `search-tools`/`search-exec` (`indexed-search`, `locate-anchor-filter`).

### Progressive Results (searchBatch)

Incremental delivery per task completion. Cross-batch dedup via `globalSeen` set. Webview debounces re-renders (100ms) with scroll preservation. Progress header: `"42 results in 8 files (3/7 done...)"`. Expanded file's match list scrolls horizontally per-file when lines exceed the panel width (no ellipsis truncation).

### Parallel Search (Worker Pool)

For large directories, file-level worker pool balances load:

1. Seed queue with root dir → worker lists entries → batch files by 32KB path size → add subdirs to queue
2. Workers pick from shared queue: grep file batches or list more dirs
3. Each batch sends `searchBatch` progressively

**Properties**: Zero duplication, zero missed files, perfect load balance. `listEntries()` returns links to files with the files and only real subfolders. If it fails, that folder is searched with one recursive command. `pendingDirListings` counter prevents premature worker exit.

Skip pool when: `parallelProcesses === 1` or path is a file.

### Auto-Connect / Auto-Disconnect

Search start: disconnected servers with credentials auto-connect. Search end: auto-connected servers with 0 results auto-disconnect; servers with results stay connected.

### Search Cancellation

New search only cancels un-kept searches. Cancel, closing the panel and reaching the limit end the commands on the server (not for a login as root: there a running command goes on to its end). Both `.then()` and `.catch()` check `signal.aborted` to prevent stale messages.

## Per-Server Search Processes

Inline "Workers" control per server, persisted in `globalState` (`sshLite.serverSearchSettings`). Clamped 1–50. `null` = global default.

### Dynamic Worker Adjustment (Mid-Search)

`activeWorkerPools` Map tracks pools. On change: find pools for server → update `fullWorkerCount` → `_updateSearchPriority()` recalculates `desiredWorkerCount` (accounting for throttling + multi-search). Workers self-terminate when `activeWorkerCount > desiredWorkerCount` (min 1). Pool cleanup is per-search.

## Concurrent Searches (searchId)

Monotonic `currentSearchId` counter. `activeSearches: Map<searchId, { abortController, activityIds, kept }>`. Only un-kept searches aborted on new search. All messages guarded by `signal.aborted || !activeSearches.has(searchId)`. Counters are local to `performSearch()`.

## Keep Results (Tab Bar)

Pin search results as tabs (session-only, max 10). Each tab: isolated state (query, options, results, expand state, searchId, searching).

**Pin flow**: Save current state → move to `resultTabs` → register `tabSearchIdMap[searchId] = tabId` → send `keepSearch` → create fresh current tab. Kept searches continue, workers redistributed.

**Tab switch**: `saveCurrentInputState()` → `restoreTabState()` → update search/cancel visibility.

**searchBatch routing**: Check `tabSearchIdMap[searchId]` → append to kept tab → if active tab re-render, else update count. On `done`, remove routing.

**Tab close (LITE)**: Cancel active search → remove routing → free memory → switch to Current tab.

## Search Priority Throttling

`_setupSearchPriorityThrottling()` subscribes to `ActivityService.onDidChangeActivities`:
1. Divide `fullWorkerCount` by concurrent search count per connection (ceil, min 1)
2. If user has active non-search ops (`download`, `upload`, `directory-load`, `file-refresh`, `terminal`, `monitor`, `connect`) → force 1 worker
3. Workers self-terminate when over limit

Throttle listener created on first search, disposed when all searches complete.

## Sort Order

Toggle checked-first vs alphabetical. Persisted in `globalState` (`sshLite.searchSortOrder`).

## User Actions

| Action | Primitives | Notes |
|---|---|---|
| Cross-file search | listFiles, readFile, runShort | |

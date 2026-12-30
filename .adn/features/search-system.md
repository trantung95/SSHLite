# Search System

Cross-server search via `SearchPanel` webview: server checkboxes, folders per server, auto-connect/disconnect, live rows, find-files mode.

## Architecture

```
SearchPanel (TS, extension) ←postMessage/onMessage→ Webview (bundled from webview-src/search/)
                                                     │
                                                     ├─ index.ts    (bootstrap + runtime; phase-2 split coming)
                                                     ├─ log.ts      (postMessage-based logger)
                                                     ├─ styles.css  (lifted from old inline <style>)
                                                     └─ index.html  (HTML skeleton; URIs + nonce injected at load)
```

**Extension → Webview**: `state`, `searching`, `searchBatch` (rows, counts, `filesRead`, `done`), `searchNotice` (`notices[]`, `notSearched[]`), `searchCancelled` (always sent before the `state` that ends the search), `error`, `focusInput`
**Webview → Extension**: `search`, `toggleServer`, `toggleServers` (several at once, one answer), `openResult` (with the query and options of its own tab), `cancelSearch`, `keepSearch`, `addServerPath`, `removeServerPath`, `setServerMaxProcesses`, `toggleSort`, `increaseLimit`

### Logging

All search webview events land in the single **SSH Lite** Output channel:

- Extension side: `infoLog('search-panel', ...)` for show/dispose/webview-error; `diagLog('search-panel', ...)` for every `post`/`recv`.
- Webview side: posts `{type:'log', level, scope, event, payload}` back to the extension via the `log.ts` helper. The extension forwards via `infoLog`/`diagLog`.
- Triage: enable `sshLite.diagnosticLogging` → reproduce → View → Output → select **SSH Lite** → Select All → Copy.

## Server List Management

Each `ServerSearchEntry`: `id`, `hostConfig`, `credential`, `connected`, `checked`, `disabled`, `searchPaths[]`, `maxSearchProcesses?`.

Key APIs: `setServerList()`, `addScope()`, `removeServerPath()`, `toggleServer()`, `updateServerConnection()`.

### Folders of a Server

- A ticked server without folders is searched from `/`. As soon as a folder is added, only the picked folders are searched. No `/` is added to the list.
- Every picked folder is searched, also one inside another. A row found twice is shown once.
- `~` and relative paths start at the home folder. The same folder written in two ways is searched once.
- `detectOverlaps()` only warns when two users of the same host search the same folders, because their permissions can differ.

## Search Execution

### Search Options (VS Code-style)

| Toggle | Grep Flag | Description |
|--------|-----------|-------------|
| `Aa` Match Case | `-i` (off) | Case-sensitive |
| `Ab\|` Whole Word | `\b` | As in VS Code: an end of the query that is a letter, digit or `_` must be at the edge of a word, so `foo(` finds `foo(bar)` (content only, `withWordEdges()`) |
| `.*` Regex | `-F` (off) | Regex vs literal |
| `📄` Find Files | — | `find` instead of `grep` |

Default exclusions (`searchUseDefaultExcludes`): `.git, node_modules, .svn`, etc.

### Rules That Hold on Every Server

The rows for a query do not depend on the server's tools, the worker count or the file name index:

- **`find` picks the files, `grep` or ripgrep only reads them** (`buildFind()`), so include, exclude, links and hidden files behave alike with GNU, BusyBox and BSD tools.
- **Links:** a link to a file is searched. A link to a folder is not entered (as `grep -r` does), except when it is the search folder itself, so link loops cannot happen.
- **Patterns:** as in VS Code. Comma-separated, with `{a,b}`. Without `/` a pattern is a file or folder name at any depth; with `/` it is a path at any depth below the search folder, or directly in it when it starts with `/` or `./`. An include pattern that names a folder means everything below it, `.ts` means `*.ts`, and a pattern that starts with the path of the search folder is taken from there. The server applies them with `find -name` / `-path` / `-regex`; `createPathFilter()` is the same rule for the file name index. `?` and `[...]` stand for one character of any language, so such a search runs in a UTF-8 locale and the JavaScript side uses the `u` flag.
- **Regular expressions:** `translateRegex()` writes one syntax for `grep -E` and ripgrep (`\d`, `\w`, `\s`, `\b`, `(?:...)`, lazy quantifiers). What both cannot do, such as lookahead, is refused with a message. `$` matches before CR LF, and a byte order mark at the start of a file is no text.
- **`/`:** a search that starts there leaves out `/proc`, `/sys` and `/dev`, and says so. Add one of them as a folder to search it.
- **`searchMaxResults: 0`** means no limit.
- **Nothing is left out silently:** missing folders, unreadable files and folders (`parseSearchStderr()`, message `searchNotice`) and refused expressions are reported. A search whose connection is lost fails instead of showing the rows that had arrived. When a tool is killed or fails after a part of the rows, the rows are shown with the notice "the search was cut short, so results can be missing" (`onSkipped({ failed })`); a tool stopped by the result limit is no failure. A folder that does not exist, a link that leads nowhere and a start path that is no file and no folder are named (`checkStarts()`).
- **Only the output of our own command is read:** search and tool probe use `shCommandWithMarker()` / `outputAfterMarker()`, so text printed by `~/.bashrc` is no result. The marker is on stderr too (`MARK_STDERR`), so a complaint of the login script is no failure of the search.
- **File names are separated by NUL bytes.** In the file name search `tr` swaps NUL and line break, so `head` can count names; the parser swaps them back. A `grep` without that option (BusyBox) reads a file whose name holds `:12` on its own, because nobody could tell which number is the line. Names that are not UTF-8 or hold a line break pass the patterns on the server and are checked by the client (`accepts` in `searchFiles()`).
- **Long lines:** of a line over 1,000 characters the row holds about 500 around the match (`cutLongText()`), with `cutStart` / `cutEnd` set. JavaScript can need for ever for an expression that grep answers at once (`(\w+\s?)+;`), so the match is looked for under `withinTime()` (`searchMatch.ts`): 50 ms per row, 2 seconds per search, after that the row shows the start of the line. Nothing can stop an expression in the page, so `highlightRegex()` marks nothing when a repeated group has a repeat in it.
- **File details (size, date) never hold up the rows:** a search that delivers rows while it runs does not fetch them; else `_enrichAndSort()` gives up on a lost connection, on Cancel and after 5 seconds.

- **Names at once:** `find`, `tr` and `head` keep rows back until they have 4 KB. Where the server has `stdbuf` (GNU), `WRITE_AT_ONCE` makes each write every name, so the first of a few names in millions of files does not wait for the end. Not for a listing of all files, which this makes slower. With `fd` the names still come in batches, because `xargs` collects them for the check of links.
- **Long paths on BusyBox:** its `printf` and `xargs` print 1,024 bytes at a time, so names that can come out in parts are marked by `buildFind()` and read by a process that shares the pipe with no other.
- **Sudo Mode:** when it is on, `searchFiles()` and `searchIndexed()` run the same command through sudo (`_openSudoChannel()`). Of ripgrep, fd and locate only those in `/usr/bin`, `/bin` and their `sbin` folders are started as root (`toolsForRoot()`); a user may be able to write to the others, `/usr/local/bin` with Homebrew included. The other programs go by the `secure_path` of sudo. The password goes to the input of sudo, never into the command. sudo passes no signal on to the pipeline, so a cancel closes the input.
- **A server that stops answering:** `_whileAnswering()` pings when a search is silent. It ends the search only when the pings get no answer either; a slow `grep` on a healthy server goes on.

Known limits: GNU grep takes a file for text by its first part (32 to 96 KB, by version), so a log with a zero byte further on is searched; ripgrep leaves such a file out, as VS Code does; `\s` matches a no-break space only in ripgrep; BusyBox grep also searches binary files and refuses expressions with back-references such as `(.)\1` where it does not know them (reported), also reports matches in binary files, and with a regular expression it can miss lines that are not UTF-8; UTF-16 files are found only by ripgrep; excluding `src/` also leaves out a file named `src`; the whole word option follows VS Code (no word boundary next to a letter outside ASCII), while the mark in the page is stricter, so such a row can come without a mark; of a line over 64 MB only the first 64 MB are searched for the text to show.

### Content Search

`find ... -print0 | xargs -0 grep -nH ...` (or ripgrep), run by `SSHConnection.searchFiles()` through `shCommand()`, because the login shell can be fish or tcsh. A NUL byte separates path and line number where the tool can print one. With GNU grep a first stage (`LC_ALL=C grep -lIZ -- ''`) drops files with NUL bytes: a long run of zeros would be one line of any length in memory. Every parallel stage only names files and needs `--line-buffered`, or the names cut each other. For plain ASCII text that stage and the first one are one `LC_ALL=C grep -lI` pass, with the letters that `grep -i` also takes in a UTF-8 locale written out (`withFoldedLetters()`); it may name too many files, and the grep that prints the rows is exact. Reading each file once instead of twice halves the processor time on a tree of millions of files. Regular expressions and other letters keep the two stages. Progressive `searchBatch` delivery. Stop at `searchMaxResults`.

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
| GNU, `nproc ≥ 2`, GNU xargs, no rg | `fd` if present, else `find -prune` | `find -print0 \| xargs -0 -P min(nproc,workers) grep` |
| GNU, 1 core, no rg | `find -prune` | `find -print0 \| xargs -0 grep` (guarded `LC_ALL=C` prefix) |
| non-GNU grep (busybox) | `find -prune` | `find -print0 \| xargs -0 grep` (fixes busybox `--include` silent-0 bug) |
| macOS (Darwin) | `fd` if present, else `find -prune` (never Spotlight: it does not know every file, and finds nothing, without a word, where it is off) | `rg` if present, else grep |
| has plocate/locate + user opts in | `locate`/`plocate` (indexed, may be stale) | — |

**Result-correctness guarantees** (LITE "true data, no missing"):
- rg uses `--no-ignore --hidden --no-config` and reads the files `find` picked. It may return a superset (UTF-16 files grep -I skips), which is allowed.
- Notes on binary files are dropped by the parser (a row of ripgrep always holds a NUL byte, so a file name such as `x:12:y` cannot pass for a row); with a limit, the notes of ripgrep are removed on the server before `head` counts.
- `LC_ALL=C` only when `shouldUseCLocale()` allows (not regex, pure ASCII, case-sensitive or no letters) — avoids Unicode case-fold misses.
- `find -prune` is equivalent-or-identical to the old `! -path`/`! -name` excludes, just stops descending.

**Three-tier runtime fallback** — a native tool can never make search worse than grep/find:
1. **Detection**: missing tool or probe failure → legacy from the start.
2. **Execution**: stderr is read by `parseSearchStderr()`; unreadable folders are not a tool failure. `shouldFallbackToLegacy({resultCount, stderrText, aborted, execError})` re-runs the legacy command ONCE on exec-error or 0-results-with-stderr (the silent-exit-2 class), but NOT on a clean 0 (genuinely no matches — re-running doubles server load) nor on user-abort.
3. **Memory**: after a fallback the tool is marked degraded on the connection's profile so later searches skip it.

Manual override: `sshLite.searchNativeTools: "off"` forces grep/find everywhere (no probe). The `find -prune` and guarded `LC_ALL=C` improvements apply on BOTH settings — they change speed, not results.

**Diagnostic logging** (scopes `search-tools`, `search-exec`, `search-fallback`): probe start/result/error, `strategy-selected` (tool + reason), `command-built`, `exec-done` (durationMs, bytes, lineCount, resultCount, truncated), `zero-results` (stderr-empty classifier), `native-tool-fallback`, `tool-degraded`. Enable `sshLite.diagnosticLogging` → reproduce → copy the SSH Lite Output channel.

## Indexed filename search (opt-in ⚡)

A second toggle (`useIndexBtn`, ⚡) appears beside the find-files button, ONLY in filename mode. Default OFF, per tab, deliberately NOT a persisted setting — an index is stale by nature, and staleness must never be a silent default. When on, each per-server filename search resolves in this precedence (`searchIndex()` in `SearchPanel.performSearch`):

1. **Client snapshot** (`FilenameIndexService`) — if the folder was indexed via the `sshLite.indexFolder` command ("Index Folder for Fast Filename Search", folder/connection context menu). One remote listing is gzipped into `globalStorage` (names end with a NUL byte; older snapshots with one name per line are still read) keyed by stable `host:port:user::basePath`; later searches match LOCALLY (0 round-trips, instant, works on ANY server including busybox). A build that would exceed `sshLite.filenameIndexMaxEntries` (default 2,000,000, 0 = unlimited) is REFUSED, never truncated (a partial filename index would silently miss files). Building and searching work in parts, so an index of millions of names does not stop the editor. A failed build keeps the old index, and the next build removes files that a killed one left behind.
2. **Server index** (`SSHConnection.searchIndexed` → `buildLocateCommand`) — plocate/locate. The lookup uses the real path of a linked folder, keeps only files that still exist, and searches what `updatedb` leaves out live: `PRUNEPATHS`, folders named in `PRUNENAMES`, and mounts without entries in the index (`PRUNEFS`, `PRUNE_BIND_MOUNTS`). A start folder without entries in the index gets a live search. Results are anchored to `basePath + '/'` and filtered by name, include and exclude like the live search. The locate DB mtime (`stat -c %Y`) drives a staleness hint.
3. **Live find/fd** — the fallback when no index exists.

The chosen path + its age are shown in the search activity detail (e.g. `42 results [client index, 2h old]`, `[plocate index, 5h old]`, or `[no file index — used live find]`). `searchIndexed` returns null (never a wrong-empty) whenever no index is available, so the caller always falls back. Logging: `filename-index` scope (`build-start/done/rejected`, `used`) and `search-tools`/`search-exec` (`indexed-search`, `locate-anchor-filter`).

### Progressive Results (searchBatch)

Rows go to the page while the command still runs: `searchFiles()` calls `onResults(rows)`, and the panel sends them every 100 ms or as soon as 500 are waiting, never more than 500 in one message. The panel takes the rows from a queue in small parts (`takeRows()`), so that hundreds of thousands of rows at once do not stop the extension host. Live rows come in the order in which the server finds them and are not sorted again; the page sorts them. The page draws at most once per 100 ms, or three times as long as the last drawing took. This is a throttle, not a debounce: a timer that starts again with every batch shows nothing while batches keep coming.

The limit `searchMaxResults` is exact over all servers. The search ends as soon as there is one row more, and `searchNotice.notSearched` names the servers and folders that were not searched to the end, with the reason. A server whose rows all came after the limit is named too.

### A Million Results in the Page

A list of any length has to open without a stop, so the page builds only what is near the visible part:

- `renderResults()` keeps a tree of nodes with a height for each. A long list is cut into parts, and `drawVisibleParts()` builds the rows of the parts near the view; the others are empty boxes of the right height. A list over the largest height that a browser allows is scaled (`maxListHeight`).
- New rows change only the nodes that they belong to. The row at the top of the view stays where it is.
- Every tab keeps its own scroll position. The list follows its end only after the user has scrolled down to it.
- While the panel is not on the screen it has no size. Then drawing waits (`rendered.postponed`), or the place would be lost.
- Heights are measured, never assumed: the font and the zoom of the user change them.

Test a change here in a real browser engine with 200,000 rows and look at the longest time without an answer. jsdom has no layout and shows none of these faults.

### Commands per Server

One picked folder or file is ONE command on the server. The number of workers is the number of parallel processes inside that command, so the time does not grow with the number of folders or with the delay of the network. (Until 1.0.9 a worker pool listed every folder with a command of its own: 3,321 folders took 6,321 commands and 239 s at 30 ms delay, and one command takes under a second.)

With several processes on a GNU server (`parallelBatches()`) a process gets 1,000 files, and a file over 16 MB gets a process of its own; for smaller ones the start of a process takes longer than the reading. These processes only name the files with a match; one grep after them prints the rows, for 100 files at a time, because parallel processes cut each other's long lines. `find` marks a file over 32 KB with one more `/` before its path: a small file needs one read, a larger one is first checked for being text. A batch of only small files skips the shell loop that sorts the names, which took longer than the reading on a tree of millions of files. The filler `/dev/null` completes a group after the small and after the large files of a process, so that a row never waits for later files.

`SearchPanel.runCommands()` runs at most five commands at once per server, because servers refuse more than about ten channels, and shares the workers out among them. The first command of a new search starts even if kept searches use all five: two more places are kept for that. Servers do not wait for each other.

### Auto-Connect / Auto-Disconnect

- A search logs in to ticked servers that are not connected. Searches that need the same server wait for the same login, and also for a login or a reconnect that is already running.
- A server that a search connected is disconnected when the search found nothing there. It stays connected when the user connects it too (`keepConnection()`), works on it (`noteUse()` watches the activities), has a terminal or a port forward on it, or another search uses it.
- A failed login shows the real reason in the server list and in `notSearched`.
- A host without a saved password or key file can be ticked when this computer has a default key or an SSH agent, as in the Hosts panel.
- ssh2 ends a connection when three pings get no answer. On a slow link the answer waits behind the rows, so received rows count as an answer too.

### Search Cancellation

New search only cancels un-kept searches. Cancel, closing the panel, reaching the limit and a lost connection end the commands on the server. A signal is not enough: OpenSSH refuses it for root, and before 7.9 for everybody. So `endWithInput()` starts a watcher in front of each search command. It reads the input of the command, which the server closes together with the channel, and then ends the processes that this command started and no others. Both `.then()` and `.catch()` check `signal.aborted` to prevent stale messages.

## Per-Server Search Processes

Inline "Workers" control per server, persisted in `globalState` (`sshLite.serverSearchSettings`), 1 to 10. `null` = the setting `sshLite.searchParallelProcesses` (default 2). A new number counts for the folders that a running search has not started yet.

## Concurrent Searches (searchId)

Monotonic `currentSearchId` counter. `activeSearches: Map<searchId, { abortController, activityIds, kept }>`. Only un-kept searches aborted on new search. All messages guarded by `signal.aborted || !activeSearches.has(searchId)`. Counters are local to `performSearch()`.

## Keep Results (Tab Bar)

Pin search results as tabs (session-only, max 10). Each tab: isolated state (query, options, results, expand state, searchId, searching).

**Pin flow**: Save current state → move to `resultTabs` → register `tabSearchIdMap[searchId] = tabId` → send `keepSearch` → create fresh current tab. Kept searches continue.

**Tab switch**: `saveCurrentInputState()` → `restoreTabState()` → update search/cancel visibility.

**searchBatch routing**: Check `tabSearchIdMap[searchId]` → append to kept tab → if active tab re-render, else update count. On `done`, remove routing.

**Tab close (LITE)**: Cancel active search → remove routing → free memory → switch to Current tab.

## Sort Order

Toggle checked-first vs alphabetical. Persisted in `globalState` (`sshLite.searchSortOrder`).

## User Actions

| Action | Primitives | Notes |
|---|---|---|
| Cross-file search | listFiles, readFile, runShort | |

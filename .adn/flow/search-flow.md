# Search Flow

Complete flow from opening the search panel to displaying results.

---

## Flow Diagram

```
User opens search (sshLite.showSearch or Ctrl+Shift+F)
    │
    ▼
extension.ts: sshLite.showSearch handler
    │
    ├─ Get SearchPanel singleton
    ├─ Build server search entries (all known hosts)
    ├─ searchPanel.setServerList(entries)
    ├─ searchPanel.show()
    │
    ▼
SearchPanel creates/reveals WebviewPanel
    │
    ├─ Generate HTML (search input, server checkboxes, results area)
    ├─ Set retainContextWhenHidden: true
    ├─ Setup message handlers
    │
    ▼
User configures search:
    ├─ Toggle server checkboxes
    ├─ Add search paths (via tree context menu → sshLite.searchInScope)
    ├─ Type query in search box
    ├─ Set include/exclude patterns
    ├─ Choose mode: Content search (grep) or Find files (find)
    │
    ▼
User presses Enter or clicks Search
    │
    ▼
Webview sends: { type: 'search', query, include, exclude, findFiles, useIndex, options }
    │
    ▼
SearchPanel.performSearch()
    │
    ├─ Cancel any un-kept running search (kept searches continue in parallel)
    │
    ├─ For each checked server, all at the same time:
    │   ├─ Connect if needed (saved credential, key file, default key or SSH agent)
    │   ├─ Folders: the picked ones, or / if there are none
    │   ├─ One command per folder, at most five at once per server
    │   │     searchFiles(folder, query, { workers, onResults, onProgress, onLimit, signal })
    │   ├─ Rows arrive live → searchBatch every 100 ms or 500 rows:
    │   │     { searchId, results, totalResults, completedCount, totalCount,
    │   │       filesRead, hitLimit, limit, done }
    │   └─ One row more than searchMaxResults → end what still runs
    │
    ├─ searchNotice: what was skipped, unreadable or not searched, with the reason
    ├─ Last searchBatch with done: true
    │
    ▼
Webview displays results progressively (list or tree view)
    │
    ├─ Results appended as each searchBatch arrives
    ├─ Drawn at most every 100 ms, at once on done; only the rows near the visible part
    ├─ Progress header: "42 results in 8 files (3/7 done...)"
    ├─ Grouped by server (tree) or flat (list)
    ├─ Click result → webview sends: { type: 'openResult', result, line, query, options }
    │
    ▼
SearchPanel handles openResult:
    │
    ├─ Call openFileCallback(connectionId, path, line, query, options)
    │   → Opens file in editor at specific line
    └─ File opens in VS Code editor with cursor at match line
```

---

## Auto-Connect / Auto-Disconnect

### Auto-Connect (before search)

```
For each checked server:
  ├─ Connected? → Use directly
  ├─ Disconnected + has a saved credential, a key or an SSH agent? → Auto-connect
  │   → Track server as "auto-connected"
  ├─ Login or reconnect already running? → Wait for it
  └─ Disconnected + no credential? → Not searched, with the reason
```

### Auto-Disconnect (after search)

```
For each auto-connected server:
  ├─ Had results? → Keep connected (user may open files)
  ├─ Used by the user or by another search? → Keep connected
  └─ No results? → Disconnect (clean up)
```

---

## Search Scope Management

### Adding Scopes

Paths are added to servers via tree context menus:

```typescript
// From file tree: right-click folder → "Search in Scope"
searchPanel.addScope(remotePath, connection, isFile);

// Additive: multiple paths per server
// Server: 192.168.1.100:22:root
//   paths: ["/home/user", "/var/log", "/etc"]
```

### Which Folders Are Searched

```
Server checked, no folders      → /
Folders added                   → exactly these folders, no / is added
Folder inside another folder    → both searched, each row shown once
Same folder, two users          → both searched, with a warning (permissions can differ)
```

---

## Search Cancellation & searchId Safety

```
1. New search only aborts un-kept searches (kept searches continue in parallel)
2. Cancel button in webview → postMessage({ type: 'cancelSearch', searchId? })
3. Extension aborts AbortController for targeted search → signal propagates to its tasks
4. SSHConnection sends SIGTERM and closes the channel; a watcher in the command (endWithInput)
   sees its input end and stops the grep/find processes, also for root and old servers
5. searchId guard: every postMessage and counter mutation checks:
   if (signal.aborted || !this.activeSearches.has(searchId)) return
6. cancelSearch(searchId) cancels a specific search; cancelSearch() cancels all
7. finally block removes this search from activeSearches
8. Webview routes searchBatch to kept tabs via tabSearchIdMap[searchId]
9. Prevents: stale results, corrupted progress, activity leaks, cross-search interference
```

---

## Configuration

| Setting | Default | Effect |
|---------|---------|--------|
| `searchMaxResults` | `2000` | Max results before stopping |
| `filterMaxResults` | `1000` | Max results for file filter |
| `searchParallelProcesses` | `2` | Parallel search processes per server, 1 to 10. Each server can override it |

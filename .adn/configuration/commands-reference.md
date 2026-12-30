# Commands Reference

All 130 commands registered by Secure Shell (SSH) Lite, organized by category.

---

## Command Categories

### Connection Commands

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.connect` | Connect to Host | Tree / Palette |
| `sshLite.disconnect` | Disconnect | Tree / Palette |
| `sshLite.enableSudoMode` | Enable Sudo Mode | Connected host context |
| `sshLite.disableSudoMode` | Disable Sudo Mode | Connected host context |
| `sshLite.connectWithCredential` | Connect with Credential | Tree context |
| `sshLite.reconnectOrphanedFile` | Reconnect to Server | Editor title / context |

### Connection Portability — Import / Export / Sync (issue #11)

All grouped under the **Import / Export / Sync** submenu (`$(sync)`) on the Hosts toolbar, and in the Palette. See [connection-portability.md](../features/connection-portability.md).

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.exportConnections` | Export Connections... | Submenu / Palette |
| `sshLite.importConnections` | Import Connections... | Submenu / Palette |
| `sshLite.importFromProgram` | Import from PuTTY, WinSCP or FileZilla... | Submenu / Palette |
| `sshLite.connectGoogleDrive` | Connect Google Drive (coming soon) | Submenu / Palette |
| `sshLite.disconnectGoogleDrive` | Disconnect Google Drive (coming soon) | Submenu / Palette |
| `sshLite.syncPushToDrive` | Sync: Push Connections to Google Drive (coming soon) | Submenu / Palette |
| `sshLite.syncPullFromDrive` | Sync: Pull Connections from Google Drive (coming soon) | Submenu / Palette |

### Host Management

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.addHost` | Add SSH Host | View title |
| `sshLite.editHost` | Edit Host | Tree context |
| `sshLite.removeHost` | Remove Host | Tree context |
| `sshLite.renameHost` | Rename Host | Tree context |
| `sshLite.setTabLabel` | Set Tab Label | Tree context |
| `sshLite.refreshHosts` | Refresh Hosts | View title |
| `sshLite.filterHosts` | Filter Hosts | View title |
| `sshLite.clearHostFilter` | Clear Host Filter | View title |
| `sshLite.hostsViewAsList` | View Hosts as List | View title (when grouped) |
| `sshLite.hostsViewAsTree` | View Hosts as Tree (group by protocol) | View title (when flat) |
| `sshLite.copyHost` | Copy Host | Tree context |
| `sshLite.setConnectionRoute` | Set Connection Route... (directly, jump host, proxy, proxy command) | Server row |

### Server Groups

See [server-groups.md](../features/server-groups.md).

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.moveToGroup` | Move to Group... | Server row |
| `sshLite.renameGroup` | Rename Group... | Group row |
| `sshLite.removeGroup` | Remove Group | Group row (the servers stay) |
| `sshLite.runCommandOnGroup` | Run Command on Group... | Group row |
| `sshLite.searchInGroup` | Search in Group... | Group row |

### Credential Management

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.addCredential` | Add Credential | Palette |
| `sshLite.deleteCredential` | Remove User | Tree context |
| `sshLite.savePassword` | Save Password | Tree context |
| `sshLite.clearCredentials` | Clear Saved Credentials | Tree context |

### Navigation

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.goToPath` | Go to Path... | View title / Keybinding |
| `sshLite.goToParent` | Go to Parent Folder | View title |
| `sshLite.goToHome` | Go to Home (~) | View title |
| `sshLite.goToRoot` | Go to Root (/) | View title |
| `sshLite.showTreeFromRoot` | Show Tree From Root | Parent-folder context |

### File Operations

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.openFile` | Open File | Tree context |
| `sshLite.downloadFile` | Download File | Tree context |
| `sshLite.uploadFile` | Upload Files... (one or more) | Folder context |
| `sshLite.uploadFolder` | Upload Folders... | Folder context |
| `sshLite.changePermissions` | Change Permissions... | File / folder context |
| `sshLite.followLog` | Follow Log | File context, Secure Shell only |
| `sshLite.compress` | Compress... | File / folder context, Secure Shell only |
| `sshLite.extractHere` | Extract Here | `file.archive` context, Secure Shell only |
| `sshLite.deleteRemote` | Delete | Tree context / Keybinding (`Delete`, mac `Cmd+Backspace`) |
| `sshLite.renameRemote` | Rename | Tree context / Keybinding |
| `sshLite.moveRemote` | Move To... | Tree context |
| `sshLite.createFolder` | New Folder | Tree context |
| `sshLite.createFile` | New File | Tree context |
| `sshLite.saveAsRoot` | Save File as Root | Palette |
| `sshLite.saveAsUser` | Save File as User… | Palette |
| `sshLite.newFileAsRoot` | New File as Root… | Tree context (folder / connection) / Palette |
| `sshLite.refreshFiles` | Refresh Files | View title / Keybinding |
| `sshLite.refreshItem` | Refresh | Tree context |
| `sshLite.clearCache` | Clear Cache (Factory Reset) | View title |
| `sshLite.copyPath` | Copy Path | Tree context |
| `sshLite.revealInTree` | Reveal in File Tree | View title / Editor title |
| `sshLite.showProperties` | Properties | File / folder context for Secure Shell connections |

### Remote Clipboard (SSH Tools)

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.copyRemoteItem` | Copy | Tree context / `Ctrl+C` in file explorer |
| `sshLite.cutRemoteItem` | Cut | Tree context / `Ctrl+X` in file explorer |
| `sshLite.pasteRemoteItem` | Paste | Tree context on folder or connection root / `Ctrl+V` (gated on `sshLite.hasClipboard`) |
| `sshLite.clearRemoteClipboard` | Clear SSH Clipboard | Palette |

Backed by `RemoteClipboardService` (in-memory singleton). Paste handles same-host (`cp -r`) and cross-host (Secure File Transfer Protocol (SFTP) stream, recursive for folders); auto-renames conflicts as `name (copy).ext`, cancellable via progress notification.

### SSH Tools Utilities (v0.7.0)

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.showRemoteProcesses` | Show Remote Processes | Host context (connected) / Palette |
| `sshLite.manageRemoteService` | Manage Remote Service | Host context (connected) / Palette |
| `sshLite.showRemoteEnv` | Show Remote Environment | Host context (connected) / Palette |
| `sshLite.editRemoteCron` | Edit Remote Crontab | Host context (connected) / Palette |
| `sshLite.saveRemoteCron` | Save Remote Crontab | Palette (while a `sshlite-cron://` doc is active) |
| `sshLite.runSnippet` | Run Snippet | Host context (connected) / Palette |
| `sshLite.addSnippet` | Add Snippet | Palette |
| `sshLite.manageSnippets` | Manage Snippets | Palette |
| `sshLite.batchRun` | Batch Command on Hosts | Palette (requires ≥2 active connections) |
| `sshLite.runLocalScriptRemote` | Run Local Script on Remote | Host context (connected) / Palette |
| `sshLite.generateSshKey` | Generate SSH Key | Palette |
| `sshLite.pushPubKeyToHost` | Push Public Key to Host | Host context (connected) / Palette |
| `sshLite.diffWithLocal` | Diff with Local File | File tree context |

Backing services: `SystemToolsService` (processes + systemctl), `SnippetService` (globalState), `SshKeyService` (keys made with ssh2 + remote `authorized_keys`), `RemoteDiffService` (SFTP read → temp file → `vscode.diff`). Virtual documents use the `sshlite-env://` and `sshlite-cron://` schemes.

### Pinned Folders

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.pinFolder` | Pin Folder to Credential | Tree context |
| `sshLite.connectToPinnedFolder` | Connect to Pinned Folder | Tree context |
| `sshLite.deletePinnedFolder` | Remove Pinned Folder | Tree context |
| `sshLite.renamePinnedFolder` | Rename Pinned Folder | Tree context |

### Terminal & Port Forward

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.openTerminal` | Open Terminal | Tree context / Keybinding |
| `sshLite.openTerminalHere` | Open Terminal Here | Tree context |
| `sshLite.forwardPort` | Create Port Forward — Automatically Save Rule | View title |
| `sshLite.stopForward` | Stop Port Forward — Keep Saved Rule | Tree context (active forward) |
| `sshLite.activateSavedForward` | Start Saved Forward | Tree context (saved forward) |
| `sshLite.deleteSavedForward` | Delete Saved Rule Permanently | Tree context (saved forward); confirms persistence-only deletion |

### Search & Filter

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.showSearch` | Advanced Search — Content, Filenames, Scopes, and Servers | View title / Keybinding |
| `sshLite.searchInScope` | Search Here | Tree context |
| `sshLite.cancelSearch` | Cancel Search | Palette |
| `sshLite.filterFiles` | Filter Loaded Files by Name | View title / Keybinding |
| `sshLite.clearFilter` | Clear Filter | View title |
| `sshLite.filterFileNames` | Filter by Name | Tree context (connection + folder) |
| `sshLite.clearFilenameFilter` | Clear Filename Filter | View title / Tree context |
| `sshLite.indexFolder` | Index Folder for Fast Filename Search | Tree context (connection + folder) |
| `sshLite.searchServerForFilter` | Deep Scan Current Filter — Add Matches to Remote Files | View title |
| `sshLite.revealSearchResultInTree` | Reveal Search Result in File Tree | Context |

### Change Tracking & Backups

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.revertFile` | Revert File to Previous Version | Palette |
| `sshLite.showFileBackups` | Show File Backup History | Tree context |
| `sshLite.showServerBackups` | Show Server Backups | Tree context |
| `sshLite.showChanges` | Show Changes | Tree context |
| `sshLite.clearServerBackups` | Clear Server Backups | Palette |
| `sshLite.showBackupLogs` | Show Backup Logs | Tree context |
| `sshLite.openServerBackupFolder` | Open Server Backup Folder | Tree context |
| `sshLite.showAllBackups` | View All Backups | Tree context |

### Server Monitoring

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.monitor` | Monitor Server | Tree inline, Palette |
| `sshLite.monitorAll` | Monitor All Connected Servers | Title menu of Hosts, Palette |
| `sshLite.quickStatus` | Quick Status (opens Monitor Server) | Key bindings of users only; hidden from the Palette |
| `sshLite.diagnoseSlowness` | Diagnose Slowness (opens Monitor Server) | Key bindings of users only; hidden from the Palette |

See [`../features/server-monitor.md`](../features/server-monitor.md).

### Audit

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.showAuditLog` | Show Audit Log | Palette |
| `sshLite.exportAuditLog` | Export Audit Log | Palette |
| `sshLite.clearAuditLog` | Clear Audit Log | Palette |

### Activity Panel

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.cancelActivity` | Cancel Activity | Tree context |
| `sshLite.cancelAllActivities` | Cancel All Activities | View title |
| `sshLite.cancelServerActivities` | Cancel Server Activities | Tree context |
| `sshLite.clearActivities` | Clear Activity List — Running Operations Continue | View title; confirms when running operations would leave the list |
| `sshLite.toggleActivityGrouping` | Toggle Grouping (Server/Type) | View title |

### Temp Files

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.clearAllTempFiles` | Clear All Temp Files | View title |
| `sshLite.clearTempFilesForConnection` | Clear Temp Files for Server | Tree context |
| `sshLite.openTempFolder` | Open Temp Files Folder | View title |

### Tree Expand/Collapse

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.expandAll` | Expand All | View title |
| `sshLite.expandFirstLevel` | Expand to First Level | View title |
| `sshLite.collapseAll` | Collapse All | View title |
| `sshLite.cancelPreloading` | Cancel Preloading | Status bar |

### Support Commands

Surfaced as buttons in the `sshLite.support` WebviewView (and via the Command Palette). Secondary purposes — not SSH Lite's core function. See `features/support-view.md`.

| Command | Title | Source |
|---------|-------|--------|
| `sshLite.reportIssue` | Report a Bug or Suggest a Feature | Support view / palette |
| `sshLite.donate` | Donate (Keep This Project Independent) | Support view / palette; opens Bánh Mì panel |
| `sshLite.starGithub` | Star on GitHub | Support view / palette |
| `sshLite.rateMarketplace` | Rate on Marketplace | Support view / palette |
| `sshLite.shareExtension` | Share Extension | Support view / palette |

---

## Context Value Reference

Tree item `contextValue` determines which menu items appear. These values are matched by regex in package.json `when` clauses.

### Host Tree

| contextValue | Represents |
|-------------|------------|
| `hostGroup` | Server group made with Move to Group... |
| `server` | Disconnected SSH config server |
| `savedServer` | Disconnected saved server |
| `connectedServer.saved` | Connected saved server |
| `connectedServer.config` | Connected SSH config server |
| `credential` | Disconnected user/credential |
| `credentialConnected` | Connected user/credential |
| `pinnedFolder` | Pinned folder (disconnected) |
| `pinnedFolderConnected` | Pinned folder (connected) |
| `addCredential` | "+ Add User..." item |

### File Tree

| contextValue | Represents |
|-------------|------------|
| `connection` | Connection root item |
| `folder` | Regular folder |
| `folder.filtered` | Folder with filename filter |
| `file` | Regular file |
| `file.filtered` | File matching filter |
| `file.archive` | Archive that Extract Here knows |
| `file.ftp`, `folder.ftp` | Row of a File Transfer Protocol (FTP) server, without the entries that need a command on the server |

### Activity Tree

| contextValue | Represents |
|-------------|------------|
| `activity.inProgress` | Running activity |
| `activity.completed` | Finished activity |
| `activity.failed` | Failed activity |
| `serverGroup` | Server group header |

### Port Forward Tree

| contextValue | Represents |
|-------------|------------|
| `portForwardServerGroup` | Server group containing active or saved rules |
| `forward` | Active port forward |
| `savedForward` | Saved inactive, disconnected, or restore-failed rule |
| `noPortForwards` | Explicit empty row with no item action |

---

## Keybindings

| Key | Command | When |
|-----|---------|------|
| `Ctrl+Shift+P` | (default) | VS Code command palette |
| `Ctrl+Shift+C` | Connect | Hosts view has the focus |
| `Ctrl+Shift+T` | Open Terminal | Any place, while a server is connected |
| `Ctrl+Shift+R` | Refresh | Remote Files has the focus |
| `Ctrl+Shift+G` | Go to Path | Remote Files has the focus, connected |
| `Ctrl+Shift+F` | Filter Loaded Files by Name | Remote Files has the focus, connected |
| `Ctrl+Shift+S` | Advanced Search | Remote Files has the focus, connected |
| `F2`, `Ctrl+C`, `Ctrl+X`, `Ctrl+V`, `Delete` | Rename, copy, cut, paste, delete | Remote Files has the focus |

On macOS `Cmd` takes the place of `Ctrl`, and delete is `Cmd+Backspace`. A `when` clause must use `focusedView`: `view` is only set in menus.

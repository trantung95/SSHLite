# Project Structure

Complete file listing for SSH Lite, organized by component.

---

## Solution Layout

```
SSHLite/
  package.json                            # Extension manifest, commands, settings, menus
  tsconfig.json                           # TypeScript config (ES2022, CommonJS)
  jest.config.js                          # Jest test config (unit tests)
  AGENTS.md                               # Canonical AI assistant entry point
  CLAUDE.md                               # Claude Code compatibility entry point
  .codex/                                 # Trusted Codex project hooks and adapters
  .adn/                                   # Deep documentation (this folder)
  src/
    extension.ts                          # Activation, command registration, wiring (~2877 lines)
    uninstall.ts                          # `vscode:uninstall` (plain Node, no vscode API): purge AI hooks + staged files, leave reinstall tombstone
    types.ts                              # Core interfaces and error types (171 lines)
    connection/
      ConnectionManager.ts                # Multi-connection orchestration, auto-reconnect (~613 lines)
      ConnectionManager.test.ts           # Connection lifecycle, reconnect tests
      ConnectionFactory.ts                # createConnection(): SSH vs FTP by host.connectionType (issue #9)
      ConnectionFactory.test.ts           # Factory branch tests
      SSHConnection.ts                    # SSH/SFTP operations, host key verify, search tool probe + fallback
      SSHConnection.test.ts               # SSH operation tests
      FTPConnection.ts                    # FTP/FTPS operations via basic-ftp, serialization queue (issue #9)
      FTPConnection.test.ts               # FTP operation tests (mocked basic-ftp)
      searchCommandBuilder.ts             # Pure remote-search command builders (grep/rg/fd/find/xargs/locate) + probe parse + fallback decision (no ssh2/vscode)
      searchCommandBuilder.test.ts        # Builder/strategy-matrix/escaping unit tests
    services/
      FileService.ts                      # File ops, upload state, auto-sync, backups (~4097 lines)
      FileService.test.ts                 # File service unit tests
      FileService.crud.test.ts            # CRUD operation tests
      FileService.uploadstate.test.ts     # Upload state machine tests
      HostService.ts                      # SSH config parsing, host management
      HostService.test.ts                 # Host service tests
      CredentialService.ts                # SecretStorage credentials, pinned folders, import/export metadata
      CredentialService.test.ts           # Credential tests
      CredentialService.pinned.test.ts    # Pinned folder tests
      CredentialService.import.test.ts    # importCredentialMetadata (never writes secrets)
      ConnectionPortabilityService.ts     # Import/Export/Sync JSON format authority (issue #11)
      GoogleDriveSyncService.ts           # Native Google Drive OAuth + Drive REST sync (issue #11)
      TerminalService.ts                  # SSH terminal creation
      TerminalService.test.ts             # Terminal tests
      PortForwardService.ts               # Local/remote port forwarding
      PortForwardService.test.ts          # Port forward tests
      AuditService.ts                     # Scheme-safe local JSON audit logging
      AuditService.test.ts                # Audit and Remote-SSH storage tests
      AuditService.processes.test.ts      # Several real processes write one audit log, some are killed
      ActivityService.ts                  # Operation tracking, grouping
      ActivityService.test.ts             # Activity tests
      ServerMonitorService.ts             # Opens htop or its replacement in a terminal
      ServerMonitorService.test.ts        # Tests of the command line for that terminal
      monitor/                            # Server monitor: scripts, parsers, verdict (see features/server-monitor.md)
      CommandGuard.ts                     # Man-in-the-middle activity tracking
      CommandGuard.test.ts                # CommandGuard tests
      FolderHistoryService.ts             # Folder access history for preloading
      FolderHistoryService.test.ts        # Folder history tests
      ProgressiveDownloadManager.ts       # Large file progressive download
      ProgressiveDownloadManager.test.ts  # Progressive download tests
      PriorityQueueService.ts             # Priority queue for preloading
      PriorityQueueService.test.ts        # Priority queue tests
      RemoteClipboardService.ts           # In-memory SSH clipboard (copy/cut/paste state)
      RemoteClipboardService.test.ts      # Remote clipboard tests
      FileService.copy.test.ts            # Remote copy/paste tests
      SnippetService.ts                   # Command snippet library (SSH Tools)
      SnippetService.test.ts              # Snippet library tests
      SshKeyService.ts                    # SSH keygen + remote authorized_keys install
      SshKeyService.test.ts               # Key service tests
      SystemToolsService.ts               # Interactive process kill + systemctl actions
      SystemToolsService.test.ts          # System tools parsers + input validation tests
      RemoteDiffService.ts                # Remote file ↔ local file diff (tracks + cleans its sshlite-diff-* temp dirs)
      RemoteDiffService.test.ts           # Diff service tests
      AiActivityWatchService.ts           # Watches AI-assistant transcript files → Support coder name labels
      AiActivityWatchService.test.ts      # AI activity watcher tests
      BeaconService.ts                    # Cross-window activity beacon via globalStorageUri file
      BeaconService.test.ts               # Beacon service tests
      HousekeepingService.ts              # Stale temp-dir sweep (rides FileService hourly timer)
      HousekeepingService.test.ts         # Housekeeping tests
    commands/
      sshToolsCommands.ts                 # Entry point + helpers for SSH Tools commands
      processAndServiceCommands.ts        # showRemoteProcesses + manageRemoteService handlers
      envAndCronCommands.ts               # Env inspector + crontab editor handlers
      snippetCommands.ts                  # Snippet run/add/manage handlers
      batchAndScriptCommands.ts           # Batch run + local-script runner handlers
      keyCommands.ts                      # Generate + push SSH key handlers
      diffCommand.ts                      # Diff-with-local handler
      hostAccounts.ts                     # Edit/remove/clear accounts together with their saved credentials
    providers/
      HostTreeProvider.ts                 # SSH hosts tree (Server > User > PinnedFolder)
      HostTreeProvider.test.ts            # Host tree tests
      FileTreeProvider.ts                 # Remote file browser tree (~2013 lines)
      FileTreeProvider.test.ts            # File tree tests
      FileDecorationProvider.ts           # Tab badges (↑ ✗ M), filter decorations
      FileDecorationProvider.test.ts      # Decoration tests
      ActivityTreeProvider.ts             # Activity panel tree
      ActivityTreeProvider.test.ts        # Activity tree tests
      PortForwardTreeProvider.ts          # Port forward panel tree
      PortForwardTreeProvider.test.ts     # Port forward tree tests
      SearchResultsProvider.ts            # Search results tree (deprecated - webview used)
      SearchResultsProvider.test.ts       # Search results tests
      ProgressiveFileContentProvider.ts   # Custom URI scheme for previews
      ProgressiveFileContentProvider.test.ts
      VirtualDocProviders.ts              # sshlite-env:// and sshlite-cron:// providers
    webviews/
      SearchPanel.ts                      # Cross-server search webview
      SearchPanel.test.ts                 # Search panel tests
    types/
      progressive.ts                      # Progressive download types
      progressive.test.ts                 # Progressive type tests
    ui/
      nativeFeedback.ts                    # Native dialog titles, port validation, and recovery copy
      nativeFeedback.test.ts               # Native feedback helper tests
    utils/
      fileLock.ts                         # Lock between VS Code windows, for the audit log
      helpers.ts                          # formatFileSize, formatRelativeTime, normalizeLocalPath
      helpers.test.ts                     # Helper tests
      connectionPrefix.ts                 # Connection ID prefix utilities
      remoteShell.ts                      # quoteForAnyShell: one argument, safe in sh, bash, zsh, fish and csh
      loginQuestions.ts                   # Asks login questions one at a time
      extensionHelpers.ts                 # parseHostInfoFromPath, isInSshTempDir, hasSshPrefix
    __mocks__/
      vscode.ts                           # Mock VS Code API for tests
      testHelpers.ts                      # Factory functions for test data
      hostsPanel.ts                       # Activates the real extension for Hosts panel tests
      webviewDom.ts                       # Small page model for webview script tests
    integration/
      docker-ssh.test.ts                  # Docker-based SSH integration tests
      docker-hosts-*.test.ts              # Hosts panel features on real servers (crud, connection, files, terminal, tools, search)
      docker-ftp-fileops.test.ts          # FTP smoke: file round-trip vs vsftpd (issue #9)
      docker-ftp-servers.test.ts          # FTPConnection matrix: vsftpd + pure-ftpd + FTPS/TLS (issue #9)
      docker-ftp-fileservice.test.ts      # Real FileService vs live FTP: openRemoteFile/delete/cross-host (issue #9)
      multi-server.test.ts                # Multi-server integration tests
      multi-os-ssh.test.ts                # Multi-OS SSH tests
      multios-monitor.test.ts             # Multi-OS monitor tests
      docker-monitor.test.ts              # Monitor on systemd, limited container, BusyBox (npm run test:docker:monitor)
      docker-monitor-vm.test.ts           # Monitor on ZFS, btrfs, Open vSwitch, control groups version 1, lxcfs (npm run test:docker:monitor-vm)
      multios-commandguard.test.ts        # Multi-OS CommandGuard tests
      multios-auth.test.ts                # Multi-OS auth tests
      multios-connection.test.ts          # Multi-OS connection tests
      multios-fileops.test.ts             # Multi-OS file operation tests
      multios-helpers.ts                  # Multi-OS test helper utilities
  test-docker/                            # Docker compose for integration tests
  images/                                 # Extension icon
  out/                                    # Compiled JavaScript output
  webview-src/search/                     # Source for the search webview (since v0.8.1)
  build/                                  # Build orchestration scripts (esbuild webview)
  scripts/                                # One-off scripts (verify-package, generate-commands-doc, run-chaos)
  media/search/                           # Built webview bundle (gitignored, packaged in .vsix)
```

---

## File Counts

| Category | Files | Test Files |
|----------|-------|------------|
| Connection | 2 | 2 |
| Services | 15 | 17 |
| Providers | 6 | 6 |
| Webviews | 1 | 1 |
| Types | 2 | 1 |
| Utils | 3 | 1 |
| Mocks | 2 | -- |
| Integration | -- | 8 |
| Entry point | 1 | 1 |
| **Total** | **32** | **37** |

---

## Key File Sizes (by complexity)

| File | Approx Lines | Role |
|------|-------------|------|
| `extension.ts` | ~2877 | Largest: all command handlers, wiring |
| `FileService.ts` | ~4097 | File operations, upload state, backups |
| `FileTreeProvider.ts` | ~2013 | File browser tree, caching, filtering |
| `SSHConnection.ts` | ~1481 | SSH/SFTP operations |
| `ConnectionManager.ts` | ~613 | Multi-connection management |
| `SearchPanel.ts` | — | Webview HTML generation + messaging |
| `HostTreeProvider.ts` | — | Host tree hierarchy |
| `CredentialService.ts` | — | Credential storage |

---

## Tree Views (4 panels)

| View ID | Provider | Panel Name |
|---------|----------|------------|
| `sshLite.hosts` | HostTreeProvider | SSH Connections |
| `sshLite.fileExplorer` | FileTreeProvider | File Explorer |
| `sshLite.activity` | ActivityTreeProvider | Activity |
| `sshLite.portForwards` | PortForwardTreeProvider | Port Forwards |

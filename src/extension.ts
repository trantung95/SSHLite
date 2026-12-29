import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { ConnectionManager } from './connection/ConnectionManager';
import { SSHConnection, setGlobalState, hasAgentOrDefaultKey } from './connection/SSHConnection';
import { setProxyCommandApprovals } from './connection/route';
import { isRouteError } from './connection/routeErrors';
import { isPrivateKeyEncrypted, isKeyPassphraseError } from './connection/keyEncryption';
import { askLoginInput } from './utils/loginQuestions';
import { pickPrivateKeyPath } from './utils/keyFilePicker';
import { HostService } from './services/HostService';
import { FileService } from './services/FileService';
import { TerminalService, cdCommand } from './services/TerminalService';
import { PortForwardService } from './services/PortForwardService';
import { forwardLabel } from './utils/portForwardRules';
import { CredentialService } from './services/CredentialService';
import { GoogleDriveSyncService } from './services/GoogleDriveSyncService';
import { AuditService } from './services/AuditService';
import { ServerMonitorService, showMonitorQuickPick } from './services/ServerMonitorService';
import { FolderHistoryService } from './services/FolderHistoryService';
import { FilenameIndexService } from './services/FilenameIndexService';
import { RemoteClipboardService } from './services/RemoteClipboardService';
import { SnippetService } from './services/SnippetService';
import { CommandGuard } from './services/CommandGuard';
import { RemoteEnvDocumentProvider, RemoteCronDocumentProvider, ENV_SCHEME, CRON_SCHEME } from './providers/VirtualDocProviders';
import { registerSshToolsCommands } from './commands/sshToolsCommands';
import { registerFileActionCommands } from './commands/fileActionCommands';
import { registerConnectionSyncCommands } from './commands/connectionSyncCommands';
import { registerGroupCommands } from './commands/groupCommands';
import { registerProgramImportCommands } from './commands/programImportCommands';
import {
  applyHostEdit,
  applyTabLabel,
  askSudoPassword,
  clearServerSecrets,
  disconnectAccounts,
  forgetRemovedAccounts,
  liveAccounts,
  pickSudoConnection,
  removalConsequences,
  saveNewCredential,
} from './commands/hostAccounts';
import { askRoute, lostRoutes, mayChange, setConnectionRoute } from './commands/connectionRoute';
import { ProgressiveDownloadManager } from './services/ProgressiveDownloadManager';
import { BeaconService } from './services/BeaconService';
import { AiActivityWatchService } from './services/AiActivityWatchService';
import { HookInstallerService } from './services/HookInstallerService';
import { recordInstall } from './services/InstallRegistry';
import { HookBeaconService } from './services/HookBeaconService';
import { HousekeepingService } from './services/HousekeepingService';
import { RemoteDiffService, DIFF_TMP_PREFIX } from './services/RemoteDiffService';
import { HostTreeProvider, ServerTreeItem, UserCredentialTreeItem, CredentialTreeItem, PinnedFolderTreeItem, setExtensionPath } from './providers/HostTreeProvider';
import { SavedCredential, PinnedFolder } from './services/CredentialService';
import { IHostConfig, ConnectionState, SSHError } from './types';
import { FileTreeProvider, FileTreeItem, ConnectionTreeItem, ReconnectingConnectionTreeItem, ParentFolderTreeItem, setFileTreeExtensionPath, FilterMode } from './providers/FileTreeProvider';
import { PortForwardTreeProvider, PortForwardTreeItem, SavedForwardTreeItem } from './providers/PortForwardTreeProvider';
import { ActivityTreeProvider, ActivityTreeItem, ServerGroupTreeItem } from './providers/ActivityTreeProvider';
import { ActivityService } from './services/ActivityService';
import { SearchPanel, ServerSearchEntry } from './webviews/SearchPanel';
import { SupportViewProvider } from './webviews/SupportViewProvider';
import { DonatePanel } from './webviews/DonatePanel';
import { SSHFileDecorationProvider } from './providers/FileDecorationProvider';
import { ProgressiveFileContentProvider } from './providers/ProgressiveFileContentProvider';
import { PROGRESSIVE_PREVIEW_SCHEME, parsePreviewUri } from './types/progressive';
import { formatFileSize, formatRelativeTime, normalizeLocalPath, expandPath } from './utils/helpers';
import { parseHostInfoFromPath as parseHostInfo, isInSshTempDir, hasSshPrefix } from './utils/extensionHelpers';
import { setDiagOutputChannel, refreshDiagEnabled, infoLog, diagLog } from './utils/diagnosticLog';
import { setTabPrefixMode, TabPrefixMode } from './utils/connectionPrefix';
import { buildHostId, describeHostId, describeRoute, routeFields } from './utils/hostId';
import { bulkDeleteQuestion } from './utils/deleteQuestion';
import { resolveTreeSelection } from './utils/treeSelection';
import { findSearchMatch, SearchMatchOptions, withinTime } from './utils/searchMatch';
import { normalizeTypedPath, withServerCase } from './utils/windowsServer';
import { ensureCapability, hasCapability, ConnectionCapabilityKey } from './utils/capabilityGuard';
import { withDestinationNames, withoutNested } from './utils/destinationNames';
import { collapseViews, expandAllInViews, expandFirstLevelInViews, ExpandableTreeView, SSH_LITE_TREE_VIEWS } from './utils/treeExpand';
import { formatErrorMessage } from './ui/nativeFeedback';
import { unlinked } from './utils/notificationText';

let outputChannel: vscode.OutputChannel;

// Activation hardening (v0.8.11): tracks which `activate()` init steps failed
// so we can show one summary notification at the end + a structured log.
const _activateFailures: string[] = [];

/**
 * Wrap a single `activate()` init step. On throw: record the step name,
 * log to the SSH Lite output channel via `infoLog`, and return `undefined`
 * so other steps still run. Without this wrapper a single service init
 * throw would abort activate() and leave all 4 tree views unregistered
 * (the v0.8.10 regression).
 */
function safeStep<T>(name: string, fn: () => T): T | undefined {
  try {
    const result = fn();
    infoLog('lifecycle', `activate/${name}-ok`);
    return result;
  } catch (error) {
    const err = error as Error;
    _activateFailures.push(name);
    infoLog('lifecycle', `activate/${name}-failed`, {
      errorName: err.name,
      errorMessage: err.message,
      stack: err.stack?.split('\n').slice(0, 3).join(' | '),
    });
    log(`[activate] ${name} FAILED: ${err.message}`);
    return undefined;
  }
}

/**
 * Test-only accessor for the failure list. Production code reads
 * `_activateFailures` directly; tests use this to avoid touching the module
 * internal.
 */
export function __testGetActivateFailures(): readonly string[] {
  return [..._activateFailures];
}

/**
 * Prompt the user for a private-key path, and for a passphrase ONLY when the
 * key is actually encrypted. Returns `undefined` if the user cancels or if the
 * file cannot be read. Encryption is detected with ssh2's own parser
 * (`isPrivateKeyEncrypted`), so modern OpenSSH-format encrypted keys are handled
 * too — not just the legacy PEM `ENCRYPTED` armor — which is why we no longer
 * need to prompt unconditionally "just in case".
 */
async function promptPrivateKeyAuth(
  options: { initialPath?: string; promptLabel: string }
): Promise<{ privateKeyPath: string; passphrase: string } | undefined> {
  const keyPathInput = await pickPrivateKeyPath({
    title: options.promptLabel,
    initialPath: options.initialPath,
  });

  if (!keyPathInput) return undefined;

  const expanded = expandPath(keyPathInput);
  if (!fs.existsSync(expanded)) {
    vscode.window.showErrorMessage(unlinked(`Private key not found: ${keyPathInput}`));
    return undefined;
  }

  // Read the key so we can (a) fail fast with a clear error and (b) decide
  // whether it is actually encrypted.
  let keyData: Buffer;
  try {
    keyData = fs.readFileSync(expanded);
  } catch (err) {
    vscode.window.showErrorMessage(unlinked(`Cannot read private key: ${(err as Error).message}`));
    return undefined;
  }

  // Only ask for a passphrase when the key is genuinely encrypted. An
  // unencrypted key needs no passphrase at all — prompting for one was a UX wart.
  let passphrase = '';
  if (isPrivateKeyEncrypted(keyData)) {
    const entered = await vscode.window.showInputBox({
      prompt: `Passphrase for ${keyPathInput}`,
      password: true,
      ignoreFocusOut: true,
    });
    if (entered === undefined) return undefined; // user cancelled
    passphrase = entered;
  }

  // Store the un-expanded path so `~` stays portable across machines.
  return { privateKeyPath: keyPathInput, passphrase };
}

/**
 * Helper to select a connection from quick pick
 */
async function selectConnection(
  connectionManager: ConnectionManager,
  requireCapability?: ConnectionCapabilityKey
) {
  let connections = connectionManager.getAllConnections();
  if (requireCapability) {
    // SSH-only feature: never offer an FTP connection to the picker, so the user
    // cannot pick a connection the action would crash on.
    connections = connections.filter((c) => hasCapability(c, requireCapability));
  }
  if (connections.length === 0) {
    if (requireCapability) {
      void vscode.window.showWarningMessage('No SSH connection is available for this action.');
    }
    return undefined;
  }

  if (connections.length === 1) {
    return connections[0];
  }

  const selected = await vscode.window.showQuickPick(
    connections.map((c) => ({
      label: c.host.name,
      description: `${c.host.username}@${c.host.host}`,
      connection: c,
    })),
    {
      placeHolder: 'Select connection',
      ignoreFocusOut: true,
    }
  );

  return selected?.connection;
}

/** Stands for the key file of a host that has no saved credential; it is never saved itself. */
const HOST_KEY_CREDENTIAL_ID = 'host-key-file';

function hostKeyCredential(privateKeyPath: string): SavedCredential {
  return { id: HOST_KEY_CREDENTIAL_ID, label: 'SSH Key', type: 'privateKey', privateKeyPath };
}

/** Connect for a search. A failure is thrown: the search panel shows the reason. */
function connectForSearch(
  connectionManager: ConnectionManager,
  host: IHostConfig,
  credential: SavedCredential
): Promise<SSHConnection> {
  // Without a credential the login uses the key file of the host and asks for its passphrase if it has one
  return credential.id === HOST_KEY_CREDENTIAL_ID
    ? connectionManager.connect(host)
    : connectionManager.connectWithCredential(host, credential);
}

/** Where the last click on a result of each file wants to go; it waits here while the file is downloaded. */
const searchJumps = new Map<string, { line: number; query?: string; options?: SearchMatchOptions }>();
const searchJumpKey = (connectionId: string, remotePath: string): string => JSON.stringify([connectionId, remotePath]);

function setSearchJump(connectionId: string, remotePath: string, line?: number, query?: string, options?: SearchMatchOptions): void {
  if (line) {
    searchJumps.set(searchJumpKey(connectionId, remotePath), { line, query, options });
  } else {
    searchJumps.delete(searchJumpKey(connectionId, remotePath));
  }
}

/**
 * Select the match in the editor of the clicked result, and in no other one: the file may have
 * failed to load, may still be downloading, or the user may be somewhere else by now.
 */
function jumpToSearchResult(fileService: FileService, connectionId: string, remotePath: string): void {
  const key = searchJumpKey(connectionId, remotePath);
  const jump = searchJumps.get(key);
  const { activeTextEditor, visibleTextEditors } = vscode.window;
  const editor = [activeTextEditor, ...visibleTextEditors].find((e) => {
    const shown = e && fileService.getMappingForLocalPath(normalizeLocalPath(e.document.uri.fsPath));
    return shown?.connectionId === connectionId && shown.remotePath === remotePath;
  });
  if (!jump || !editor) {
    diagLog('search-open', 'no-jump', { remotePath, hasTarget: !!jump });
    return;
  }
  searchJumps.delete(key);

  const line = Math.min(jump.line, editor.document.lineCount) - 1;
  const match = line === jump.line - 1
    ? withinTime(100, () => findSearchMatch(editor.document.lineAt(line).text, jump.query ?? '', jump.options))
    : undefined;
  const start = new vscode.Position(line, match?.start ?? 0);
  const end = new vscode.Position(line, match?.end ?? 0);
  editor.selection = new vscode.Selection(start, end);
  editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter);
  if (line !== jump.line - 1) {
    vscode.window.showInformationMessage(
      unlinked(`${path.basename(remotePath)} has changed since the search: line ${jump.line} no longer exists. Search again to find the text.`)
    );
  }
}

/**
 * Build server search entries from all available hosts for cross-server search.
 */
function buildServerSearchEntries(
  hostService: HostService,
  connectionManager: ConnectionManager,
  credentialService: CredentialService
): ServerSearchEntry[] {
  // Cross-server search runs remote find/grep, which FTP cannot do. Exclude FTP
  // hosts so they are never offered as a search target (would crash the worker).
  const hosts = hostService.getAllHosts().filter((h) => (h.connectionType ?? 'ssh') !== 'ftp');
  const connections = connectionManager.getAllConnections();
  // Connection IDs are "host:port:username" format — build a Set of host config IDs
  // that have active connections, so we can match against host.id
  const connectedHostIds = new Set(connections.map((c) => c.host.id));

  // The key file of the host, a default key and an SSH agent log in without anything saved
  const canTryKeys = hasAgentOrDefaultKey();

  return hosts.map((host) => {
    const credentials = credentialService.listCredentials(host.id);
    const firstCredential = credentials[0]
      ?? (host.privateKeyPath || canTryKeys ? hostKeyCredential(host.privateKeyPath ?? '') : null);
    const isConnected = connectedHostIds.has(host.id);
    return {
      id: host.id,
      hostConfig: host,
      credential: firstCredential,
      connected: isConnected,
      checked: false,
      disabled: firstCredential === null && !isConnected,
      searchPaths: [],
    };
  });
}

/**
 * Resolve a folder/connection tree item to (connection, absolute basePath,
 * displayName) for folder-scoped commands (filterFileNames, indexFolder).
 * Expands a leading `~` to the absolute home path. Returns null (after a warning)
 * when the selection is not a folder or connection row.
 */
async function resolveFolderTreeTarget(
  item: FileTreeItem | ConnectionTreeItem | undefined,
  fileTreeProvider: FileTreeProvider,
  warnMsg: string,
): Promise<{ connection: SSHConnection; basePath: string; displayName: string } | null> {
  if (item instanceof ConnectionTreeItem) {
    const connection = item.connection;
    // Read fresh path from the provider — ConnectionTreeItem instances are reused
    // across targeted refreshes, so item.currentPath goes stale after navigation.
    const livePath = fileTreeProvider.getCurrentPath(connection.id);
    let basePath = livePath;
    // Resolve ~ (tilde doesn't expand in single-quoted find/grep).
    if (basePath === '~' || basePath.startsWith('~/')) {
      try {
        const homePath = await connection.resolveHomePath();
        basePath = basePath === '~' ? homePath : homePath + basePath.substring(1);
      } catch {
        basePath = livePath;
      }
    }
    return { connection, basePath, displayName: connection.host.name };
  } else if (item instanceof FileTreeItem && item.file.isDirectory) {
    return { connection: item.connection, basePath: item.file.path, displayName: item.file.name };
  }
  vscode.window.showWarningMessage(unlinked(warnMsg));
  return null;
}

/** Clear Activity history without conflating list removal with operation cancellation. */
export async function handleClearActivities(
  activityService: Pick<ActivityService, 'hasRunningActivities' | 'clearAll'>
): Promise<boolean> {
  const hasRunningActivities = activityService.hasRunningActivities();
  infoLog('activity-list', 'clear-requested', { hasRunningActivities });

  if (hasRunningActivities) {
    const confirm = await vscode.window.showWarningMessage(
      'Clear the activity list? Running operations will continue but will no longer appear in Activity.',
      { modal: true },
      'Clear Activity List'
    );
    if (confirm !== 'Clear Activity List') {
      infoLog('activity-list', 'clear-cancelled', { hasRunningActivities: true });
      return false;
    }
  }

  try {
    activityService.clearAll();
    infoLog('activity-list', 'clear-completed', { hadRunningActivities: hasRunningActivities });
    vscode.window.setStatusBarMessage('$(clear-all) Activity list cleared', 2000);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    infoLog('activity-list', 'clear-failed', { reason });
    vscode.window.showErrorMessage(
      unlinked(formatErrorMessage('Clear activity list', reason, 'Try again'))
    );
    return false;
  }
}

/** Confirm and delete one persisted port-forward rule without touching server data. */
export async function handleDeleteSavedForward(
  item: SavedForwardTreeItem | undefined,
  portForwardService: Pick<PortForwardService, 'deleteSavedRule'>
): Promise<boolean> {
  if (!item) {
    return false;
  }

  infoLog('port-forward', 'delete-requested', {
    hostId: item.hostId,
    ruleId: item.rule.id,
    localPort: item.rule.localPort,
    remoteHost: item.rule.remoteHost,
    remotePort: item.rule.remotePort,
  });
  const confirm = await vscode.window.showWarningMessage(
    `Delete saved rule ${forwardLabel(item.rule, item.hostName)}? ` +
      'It will not restore on future connections unless recreated. No server data will be deleted.',
    { modal: true },
    'Delete Saved Rule'
  );
  if (confirm !== 'Delete Saved Rule') {
    infoLog('port-forward', 'delete-cancelled', { hostId: item.hostId, ruleId: item.rule.id });
    return false;
  }

  try {
    await portForwardService.deleteSavedRule(item.hostId, item.rule.id);
    infoLog('port-forward', 'delete-completed', { hostId: item.hostId, ruleId: item.rule.id });
    vscode.window.setStatusBarMessage('$(trash) Saved port forward deleted', 3000);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    infoLog('port-forward', 'delete-failed', {
      hostId: item.hostId,
      ruleId: item.rule.id,
      reason,
    });
    vscode.window.showErrorMessage(
      unlinked(formatErrorMessage('Delete saved rule', reason, 'Check storage access and try again'))
    );
    return false;
  }
}

/**
 * Extension activation
 */
export function activate(context: vscode.ExtensionContext): void {
  // Reset activation-failure tracking (test isolation + clean state per activation).
  _activateFailures.length = 0;

  outputChannel = vscode.window.createOutputChannel('SSH Lite');
  setDiagOutputChannel(outputChannel);

  // Apply the editor-tab prefix setting (issue #8) so remote files open with the
  // chosen tab style. Read once on activation, then keep in sync on change.
  // `get<T>` is an unchecked cast, so validate against the known modes: a
  // hand-edited settings.json value falls back to the default instead of
  // silently becoming an unhandled mode string.
  const validTabPrefixModes: readonly TabPrefixMode[] = ['userAndHost', 'label', 'none'];
  const applyEditorTabPrefix = (): void => {
    const raw = vscode.workspace
      .getConfiguration('sshLite')
      .get<string>('editorTabPrefix', 'userAndHost');
    const mode: TabPrefixMode = validTabPrefixModes.includes(raw as TabPrefixMode)
      ? (raw as TabPrefixMode)
      : 'userAndHost';
    setTabPrefixMode(mode);
  };
  applyEditorTabPrefix();

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sshLite.diagnosticLogging')) {
        refreshDiagEnabled();
        infoLog('config', 'diagnosticLogging changed', {
          enabled: vscode.workspace.getConfiguration('sshLite').get<boolean>('diagnosticLogging', false),
        });
      }
      if (e.affectsConfiguration('sshLite.editorTabPrefix')) {
        applyEditorTabPrefix();
        infoLog('config', 'editorTabPrefix changed', {
          mode: vscode.workspace.getConfiguration('sshLite').get<string>('editorTabPrefix', 'userAndHost'),
        });
      }
    })
  );
  log('SSH Lite extension activating...');
  infoLog('lifecycle', 'extension activating', {
    version: context.extension?.packageJSON?.version,
    vscode: vscode.version,
    platform: process.platform,
    diagnosticLogging: vscode.workspace.getConfiguration('sshLite').get<boolean>('diagnosticLogging', false),
  });

  // Get service instances
  const connectionManager = ConnectionManager.getInstance();
  const hostService = HostService.getInstance();
  const fileService = FileService.getInstance();
  const terminalService = TerminalService.getInstance();
  const portForwardService = PortForwardService.getInstance();
  const credentialService = CredentialService.getInstance();
  const auditService = AuditService.getInstance();
  const monitorService = ServerMonitorService.getInstance();
  const commandGuard = CommandGuard.getInstance();

  // Initialize each service via safeStep so one bad init doesn't kill the
  // others (the v0.8.10 regression). Output channel shows exactly which step
  // failed so users can file precise bug reports.
  safeStep('credential-svc',   () => credentialService.initialize(context));
  safeStep('global-state',     () => {
    setGlobalState(context.globalState);
    setProxyCommandApprovals(context.globalState);
  });
  safeStep('connection-mgr',   () => connectionManager.initialize(context));
  // Before Search is opened: a server whose port or route changes keeps its number of workers
  safeStep('search-panel',     () => SearchPanel.getInstance().loadSortOrder(context));
  safeStep('port-forward-svc', () => portForwardService.initialize(context));

  const folderHistoryService = FolderHistoryService.getInstance();
  safeStep('folder-history-svc', () => folderHistoryService.initialize(context));
  safeStep('filename-index-svc', () => FilenameIndexService.getInstance().initialize(context));
  safeStep('snippet-svc',        () => SnippetService.getInstance().initialize(context));
  safeStep('drive-sync-svc',     () => GoogleDriveSyncService.getInstance().initialize(context.secrets));

  // Register virtual-doc providers for env + cron viewers (SSH Tools)
  const envProvider = new RemoteEnvDocumentProvider();
  const cronProvider = new RemoteCronDocumentProvider();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(ENV_SCHEME, envProvider),
    vscode.workspace.registerFileSystemProvider(CRON_SCHEME, cronProvider, { isCaseSensitive: true }),
    vscode.workspace.onWillSaveTextDocument((e) => cronProvider.willSave(e)),
    { dispose: () => envProvider.dispose() },
    { dispose: () => cronProvider.dispose() },
  );

  // Set extension path for custom icons
  setExtensionPath(context.extensionPath);
  setFileTreeExtensionPath(context.extensionPath);

  // Create tree providers
  const hostTreeProvider = new HostTreeProvider();
  // Restore the persisted Hosts view mode (grouped by protocol vs flat list) and
  // seed the context key the view-title toggle button reads. Default: grouped.
  const hostsGrouped = context.globalState.get<boolean>('sshLite.hostsGrouped', true);
  hostTreeProvider.setGrouped(hostsGrouped);
  void vscode.commands.executeCommand('setContext', 'sshLite.hostsGrouped', hostsGrouped);
  const setHostsViewMode = async (grouped: boolean): Promise<void> => {
    await context.globalState.update('sshLite.hostsGrouped', grouped);
    await vscode.commands.executeCommand('setContext', 'sshLite.hostsGrouped', grouped);
    hostTreeProvider.setGrouped(grouped);
  };
  const fileTreeProvider = new FileTreeProvider();
  const portForwardTreeProvider = new PortForwardTreeProvider();
  const activityTreeProvider = new ActivityTreeProvider();
  const activityService = ActivityService.getInstance();

  // Initialize progressive download system for large files
  const progressiveContentProvider = ProgressiveFileContentProvider.getInstance();
  const progressiveDownloadManager = ProgressiveDownloadManager.getInstance();
  progressiveDownloadManager.initialize(progressiveContentProvider);

  // Register progressive file content provider for preview URIs
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      PROGRESSIVE_PREVIEW_SCHEME,
      progressiveContentProvider
    )
  );

  // Wire up port forward service with its tree provider
  portForwardService.setTreeProvider(portForwardTreeProvider);

  // Register the "Support SSH Lite" webview view (top of the container,
  // collapsed by default). Wrapped in safeStep so a registration failure
  // doesn't cascade and leave the tree views unrendered (v0.8.11 hardening).
  // retainContextWhenHidden:false keeps it LITE — VS Code tears the webview down
  // when collapsed and may re-resolve it on re-show (the provider clears its
  // disposables at the top of resolveWebviewView to stay leak-safe).
  // Resolve a display name for the "you are working" label (mirrors the AI name
  // labels). The OS login name is always available and local; default to 'You'.
  const npcUserName = (() => {
    try {
      return os.userInfo().username || 'You';
    } catch {
      return 'You';
    }
  })();
  const supportViewProvider = new SupportViewProvider(context.extensionUri, context.extensionPath, npcUserName);
  safeStep('support-webview-view', () =>
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(SupportViewProvider.viewType, supportViewProvider, {
        webviewOptions: { retainContextWhenHidden: false },
      })
    )
  );
  context.subscriptions.push({ dispose: () => supportViewProvider.dispose() });

  // ── NPC liveliness: external activity sources ────────────────────────────
  // Cross-window beacon (nudge the NPC when another VS Code window is active)
  // and AI-assistant activity watcher (show a name label when a coding
  // assistant is working). Both only do work while the Support view is visible
  // (gated via onDidChangeVisible below), so the NPC costs nothing while collapsed.
  const beaconUri = vscode.Uri.joinPath(context.globalStorageUri, 'npc-beacon.json');
  const beaconService = new BeaconService(beaconUri, () => supportViewProvider.notifyTyped('beacon'));
  const aiActivityService = new AiActivityWatchService(
    {
      home: os.homedir(),
      workspaceFolders: vscode.workspace.workspaceFolders ?? [],
      globalStorageParent: vscode.Uri.joinPath(context.globalStorageUri, '..'),
    },
    (id, name) => supportViewProvider.notifyAiActive(id, name)
  );

  // AI prompt hooks (opt-in, set up from the NPC settings panel): each AI tool's
  // hook writes a tiny beacon we watch here, letting the coder fly the user's
  // actual prompt text instead of us reading any transcript.
  const hookBeaconUri = vscode.Uri.joinPath(context.globalStorageUri, 'npc-ai-hook-beacon.json');
  const hookBeaconService = new HookBeaconService(hookBeaconUri, (e) =>
    supportViewProvider.notifyAiActive(e.id, e.name, e.prompt)
  );
  const hookInstaller = new HookInstallerService(os.homedir(), {
    assetScriptPath: path.join(context.extensionPath, 'assets', 'hooks', 'npc-beacon.js'),
    scriptPath: vscode.Uri.joinPath(context.globalStorageUri, 'hooks', 'npc-beacon.js').fsPath,
    beaconPath: hookBeaconUri.fsPath,
  });
  supportViewProvider.setHookController(hookInstaller);

  // Install registry (`~/.ssh-lite/installs.json`): lets the `vscode:uninstall`
  // script (plain Node, no VS Code API) find THIS editor's globalStorage to clean
  // up the staged hook script. Its tombstone tells us the extension was
  // uninstalled since the last run: VS Code may keep globalState across an
  // uninstall, so reset the one-time hook auto-setup flag to behave like a fresh
  // install (hooks get set up again when the NPC panel opens).
  safeStep('install-registry', () => {
    const { reinstalled } = recordInstall(os.homedir(), context.extensionPath, context.globalStorageUri.fsPath);
    if (reinstalled) {
      void context.globalState.update('npcAutoHooksDone', undefined);
      infoLog('npc-hooks', 'reinstall-reset', {});
    }
  });

  // Auto-setup AI hooks (default on via `sshLite.npcAutoSetupHooks`): the first
  // time the user opens the NPC panel, install hooks for the AI tools present on
  // this machine. Lazy (only when the panel is shown) so it never writes configs
  // during activation/tests; once-only (globalState flag) so a later manual
  // "Remove" is respected. installAll() is idempotent + presence-gated + backed up.
  let autoHooksAttempted = false;
  const maybeAutoSetupHooks = (): void => {
    const cfg = vscode.workspace.getConfiguration('sshLite');
    if (!cfg.get<boolean>('npcAutoSetupHooks', true)) {
      return;
    }
    if (context.globalState.get<boolean>('npcAutoHooksDone')) {
      return; // already auto-set-up once — don't re-add after a manual removal
    }
    safeStep('npc-auto-hooks', () => {
      hookInstaller.installAll();
      void context.globalState.update('npcAutoHooksDone', true);
      supportViewProvider.postHookStatus();
    });
  };

  const applyNpcSettings = (): void => {
    const cfg = vscode.workspace.getConfiguration('sshLite');
    const npcAiActivity = cfg.get<boolean>('npcAiActivity', true);
    const npcCrossWindowBeacon = cfg.get<boolean>('npcCrossWindowBeacon', true);
    const npcBannerText = (cfg.get<string>('npcBannerText', 'VN') ?? 'VN').trim().slice(0, SupportViewProvider.BANNER_TEXT_MAX);
    const npcBannerMode = SupportViewProvider.bannerMode(cfg.get<string>('npcBannerMode', 'never'));
    beaconService.setEnabled(npcCrossWindowBeacon);
    aiActivityService.setEnabled(npcAiActivity);
    aiActivityService.setToolFilter(cfg.get<string[]>('npcAiActivityTools', []) ?? []);
    supportViewProvider.postSettings({ npcAiActivity, npcCrossWindowBeacon, npcBannerText, npcBannerMode }); // keep the panel in sync
  };
  safeStep('npc-external-sources', applyNpcSettings);

  // Boundary rate-limit for the terminal-driven beacon write (server output can
  // fire per data chunk).
  let lastTerminalBeaconAt = 0;

  // Make the promo coder "type" when the user is active, and (if enabled) write
  // a cross-window beacon so other VS Code windows' NPCs react too. The webview
  // can't see raw keystrokes (sandboxed — no VS Code API for keys in other
  // windows/extensions/terminals; that would need an OS keylogger), so we use
  // the broadest *supported* signals: editing a document, moving the cursor,
  // running a terminal command, and SSH Lite's own terminal I/O. notifyTyped()
  // is a no-op unless the Support view is visible, and it self-throttles.
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0) {
        // The change carries the inserted text, so the coder can fly the actual
        // characters typed (empty for a pure deletion → webview flies a word).
        const inserted = e.contentChanges.map((c) => c.text).join('');
        // Only a keystroke-shaped change (one small ≤2-char edit) is treated as the
        // LOCAL USER typing — so another extension editing a file (Claude Code, a
        // formatter) does NOT show the user's name. Bulk/multi-range edits fall
        // through to a plain pulse.
        const cc = e.contentChanges;
        const isKeystroke = cc.length === 1 && cc[0].text.length <= 2 && cc[0].rangeLength <= 2;
        supportViewProvider.notifyTyped('editor', inserted, isKeystroke);
        void beaconService.writeActivity('editor');
      }
    }),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      // TextEditorSelectionChangeKind: 1=Keyboard, 2=Mouse, 3=Command (programmatic).
      // A Keyboard/Mouse selection is the user; a Command selection (Claude/another
      // extension moving the cursor) is not — so it won't show the user's name.
      const userSel = !!e && (e.kind === 1 || e.kind === 2);
      supportViewProvider.notifyTyped('editor', undefined, userSel);
      void beaconService.writeActivity('editor');
    }),
    // SSH Lite's own terminal keystrokes / server output (coarse, no content).
    // Terminal input is always the local user (Claude can't type in SSH Lite's own
    // terminal). notifyTyped self-throttles per source; rate-limit the beacon write
    // at the boundary so high-throughput server output doesn't schedule a microtask
    // per data chunk.
    terminalService.onActivity((kind) => {
      const isInput = kind === 'input';
      supportViewProvider.notifyTyped(isInput ? 'terminal-in' : 'terminal-out', undefined, isInput);
      const now = Date.now();
      if (now - lastTerminalBeaconAt >= 250) {
        lastTerminalBeaconAt = now;
        void beaconService.writeActivity('terminal');
      }
    }),
    // External-source lifecycle: only watch while the NPC is on screen.
    supportViewProvider.onDidChangeVisible((visible) => {
      beaconService.setVisible(visible);
      aiActivityService.setVisible(visible);
      hookBeaconService.setVisible(visible);
      if (visible && !autoHooksAttempted) {
        autoHooksAttempted = true;
        maybeAutoSetupHooks();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('sshLite.npcCrossWindowBeacon') ||
        e.affectsConfiguration('sshLite.npcAiActivity') ||
        e.affectsConfiguration('sshLite.npcAiActivityTools') ||
        e.affectsConfiguration('sshLite.npcBannerText') ||
        e.affectsConfiguration('sshLite.npcBannerMode')
      ) {
        applyNpcSettings();
      }
    }),
    { dispose: () => beaconService.dispose() },
    { dispose: () => aiActivityService.dispose() },
    { dispose: () => hookBeaconService.dispose() }
  );
  // Terminal shell-execution events are stable only on newer VS Code; feature-detect
  // so we keep working on engines down to ^1.85 without an activation error.
  const onTerminalExec = (vscode.window as unknown as {
    onDidStartTerminalShellExecution?: (cb: () => void) => vscode.Disposable;
  }).onDidStartTerminalShellExecution;
  if (typeof onTerminalExec === 'function') {
    context.subscriptions.push(onTerminalExec(() => {
      supportViewProvider.notifyTyped('terminal-out');
      void beaconService.writeActivity('terminal');
    }));
  }
  // Wake the coder when THIS window regains OS focus (the user came back). Pure
  // event-driven signal (no polling); feature-detected so the test mock / older
  // engines without it just skip the wiring. notifyTyped self-throttles + no-ops
  // while the panel is collapsed.
  const onWinState = (vscode.window as unknown as {
    onDidChangeWindowState?: (cb: (e: { focused: boolean }) => void) => vscode.Disposable;
  }).onDidChangeWindowState;
  if (typeof onWinState === 'function') {
    context.subscriptions.push(
      onWinState((e) => {
        if (e.focused) {
          supportViewProvider.notifyTyped('window');
        }
      })
    );
  }

  // ── Housekeeping ─────────────────────────────────────────────────────────
  // Sweep stale junk (orphaned `sshlite-diff-*` temp dirs from crashed sessions,
  // plus FileService temp/backups past retention) once at activation, then ride
  // FileService's existing hourly cleanup timer — no new polling loop.
  // RemoteDiffService cleans its own temp dirs when a diff tab closes; this is
  // the safety net for leftovers.
  const housekeepingService = new HousekeepingService({
    rules: [
      {
        dir: os.tmpdir(),
        prefix: DIFF_TMP_PREFIX,
        maxAgeMs:
          vscode.workspace.getConfiguration('sshLite').get<number>('diffTempRetentionHours', 24) * 60 * 60 * 1000,
        kind: 'dir',
      },
    ],
    delegates: [() => { fileService.cleanupOldTempFiles(); }],
  });
  safeStep('housekeeping', () => { void housekeepingService.sweep(); });
  fileService.registerCleanupHook(() => { void housekeepingService.sweep(); });

  // Register tree views (showCollapseAll: false - we provide custom toggle buttons).
  // Each createTreeView is wrapped in safeStep so a single VS Code-level
  // registration failure doesn't cascade and leave the other 3 views unrendered.
  const hostTreeView = safeStep('host-tree-view', () =>
    vscode.window.createTreeView('sshLite.hosts', {
      treeDataProvider: hostTreeProvider,
      showCollapseAll: false,
      canSelectMany: true, // "Move to Group..." on several servers
    })
  );

  const fileTreeView = safeStep('file-tree-view', () =>
    vscode.window.createTreeView('sshLite.fileExplorer', {
      treeDataProvider: fileTreeProvider,
      showCollapseAll: false,
      dragAndDropController: fileTreeProvider,
      canSelectMany: true,
    })
  );

  const portForwardTreeView = safeStep('port-forward-tree-view', () =>
    vscode.window.createTreeView('sshLite.portForwards', {
      treeDataProvider: portForwardTreeProvider,
      showCollapseAll: false,
    })
  );

  const activityTreeView = safeStep('activity-tree-view', () =>
    vscode.window.createTreeView('sshLite.activity', {
      treeDataProvider: activityTreeProvider,
      showCollapseAll: false,
    })
  );

  // Register file decoration provider for live-refresh tab indicators
  const fileDecorationProvider = new SSHFileDecorationProvider(fileService, connectionManager);
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider(fileDecorationProvider),
    fileDecorationProvider
  );

  // When filename filter is auto-cleared (e.g., during reveal-in-tree), sync decoration provider
  fileTreeProvider.setOnFilterCleared(() => {
    fileDecorationProvider.clearFilteredFolder();
    vscode.commands.executeCommand('setContext', 'sshLite.hasFilenameFilter', false);
    vscode.window.setStatusBarMessage('$(filter) Filter cleared (file revealed)', 2000);
  });

  // Initialize 3-state expand/collapse for all tree views (all start collapsed = state 0)
  // State 0 = collapsed, State 1 = fully expanded, State 2 = first level expanded
  vscode.commands.executeCommand('setContext', 'sshLite.hosts.expandState', 0);
  vscode.commands.executeCommand('setContext', 'sshLite.fileExplorer.expandState', 0);
  vscode.commands.executeCommand('setContext', 'sshLite.activity.expandState', 0);
  vscode.commands.executeCommand('setContext', 'sshLite.portForwards.expandState', 0);

  // Track expand/collapse events for file tree to preserve expansion state.
  // Guarded because the tree view may have failed to register (see safeStep above).
  // VS Code cannot reveal a row in a tree that was never shown, and does not say so
  const showFileTree = async (): Promise<void> => {
    if (fileTreeView && !fileTreeView.visible) await vscode.commands.executeCommand('sshLite.fileExplorer.focus');
  };
  if (fileTreeView) {
    context.subscriptions.push(
      fileTreeView.onDidExpandElement((e) => {
        fileTreeProvider.trackExpand(e.element);
        // When any item is expanded, set state to 1 (next click → first level)
        vscode.commands.executeCommand('setContext', 'sshLite.fileExplorer.expandState', 1);
      }),
      fileTreeView.onDidCollapseElement((e) => {
        fileTreeProvider.trackCollapse(e.element);
      })
    );
  }

  // Track expand events for other tree views to update toggle state.
  if (hostTreeView) {
    context.subscriptions.push(
      hostTreeView.onDidExpandElement(() => {
        vscode.commands.executeCommand('setContext', 'sshLite.hosts.expandState', 1);
      })
    );
  }
  if (activityTreeView) {
    context.subscriptions.push(
      activityTreeView.onDidExpandElement(() => {
        vscode.commands.executeCommand('setContext', 'sshLite.activity.expandState', 1);
      })
    );
  }
  if (portForwardTreeView) {
    context.subscriptions.push(
      portForwardTreeView.onDidExpandElement(() => {
        vscode.commands.executeCommand('setContext', 'sshLite.portForwards.expandState', 1);
      })
    );
  }

  // Force initial refresh of host tree to ensure clean state on VS Code restart
  // This clears any cached icons from previous session
  setTimeout(() => {
    hostTreeProvider.refresh();
  }, 100);

  // Track orphaned SSH files from previous session (read-only until reconnected)
  // Maps local file path -> { remotePath, hostInfo (parsed from path) }
  const orphanedSshFiles = new Map<string, { remotePath: string; hostHash: string }>();

  // Check if a document is an orphaned SSH file
  const isOrphanedSshFile = (localPath: string): boolean => {
    return orphanedSshFiles.has(localPath);
  };

  // Parse host info from SSH temp file path (delegates to extracted helper)
  const parseHostInfoFromPath = (filePath: string): { hostHash: string; fileName: string } | null => {
    return parseHostInfo(filePath, fileService.getTempDir());
  };

  // Detect orphaned SSH files on startup
  const detectOrphanedSshFiles = () => {
    const sshTempDir = fileService.getTempDir();
    const openDocs = vscode.workspace.textDocuments;

    for (const doc of openDocs) {
      // Check if this is an SSH file
      const fsPath = normalizeLocalPath(doc.uri.fsPath);

      if ((isInSshTempDir(fsPath, sshTempDir) || hasSshPrefix(fsPath)) && !doc.isUntitled) {
        // Check if we have an active connection for it
        const mapping = fileService.getFileMapping(fsPath);
        if (!mapping) {
          // No mapping = orphaned file from previous session
          const hostInfo = parseHostInfoFromPath(fsPath);
          if (hostInfo) {
            orphanedSshFiles.set(fsPath, {
              remotePath: '', // We don't know the remote path yet
              hostHash: hostInfo.hostHash,
            });
            log(`Detected orphaned SSH file: ${fsPath} (hostHash: ${hostInfo.hostHash})`);
          }
        }
      }
    }

    if (orphanedSshFiles.size > 0) {
      log(`Found ${orphanedSshFiles.size} orphaned SSH file(s) from previous session`);
      vscode.window.setStatusBarMessage(
        `$(warning) ${orphanedSshFiles.size} SSH file(s) are read-only. Click "Reconnect" to enable editing.`,
        10000
      );
      // Update context for menu visibility
      vscode.commands.executeCommand('setContext', 'sshLite.hasOrphanedFiles', true);
    }
  };

  // Run detection after a short delay to let VS Code finish restoring tabs
  setTimeout(detectOrphanedSshFiles, 1000);

  // Create preload status bar item
  const preloadStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  preloadStatusBar.name = 'SSH Lite Preload';
  preloadStatusBar.command = 'sshLite.cancelPreloading';
  preloadStatusBar.tooltip = 'Click to cancel preloading';
  context.subscriptions.push(preloadStatusBar);

  // Create SSH file info status bar item (shows when SSH file is active)
  const sshFileInfoStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  sshFileInfoStatusBar.name = 'SSH Lite File Info';
  context.subscriptions.push(sshFileInfoStatusBar);

  // Update SSH file info when active editor changes
  const updateSshFileInfo = () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      sshFileInfoStatusBar.hide();
      vscode.commands.executeCommand('setContext', 'sshLite.isConnectedFile', false);
      vscode.commands.executeCommand('setContext', 'sshLite.hasActiveRemoteFile', false);
      return;
    }

    const filePath = normalizeLocalPath(editor.document.uri.fsPath);
    const mapping = fileService.getFileMapping(filePath);

    // Set context for showing/hiding reconnect button
    const isConnected = !!mapping;
    vscode.commands.executeCommand('setContext', 'sshLite.isConnectedFile', isConnected);

    // Determine if this is a remote file (for reveal in tree button)
    // Check mapping first, then fall back to temp path structure
    let isRemoteFile = isConnected;
    if (!isRemoteFile) {
      const tempDir = fileService.getTempDir();
      if (filePath.startsWith(tempDir)) {
        const segments = filePath.substring(tempDir.length).split(/[/\\]/).filter(s => s.length > 0);
        if (segments.length >= 2) {
          const connectionId = segments[0];
          isRemoteFile = !!connectionManager.getConnection(connectionId);
        }
      }
    }
    vscode.commands.executeCommand('setContext', 'sshLite.hasActiveRemoteFile', isRemoteFile);

    if (mapping) {
      // Handle cases where remoteFile or connection might be undefined (preloaded files)
      if (mapping.remoteFile && mapping.connection) {
        const sizeStr = formatFileSize(mapping.remoteFile.size);
        const relativeTime = formatRelativeTime(mapping.remoteFile.modifiedTime);
        const hostName = mapping.connection.host.name;

        sshFileInfoStatusBar.text = `$(remote) ${hostName}`;
        sshFileInfoStatusBar.tooltip = [
          `Remote File: ${mapping.remoteFile.path}`,
          `Host: ${hostName}`,
          `Size: ${sizeStr}`,
          `Modified: ${relativeTime}`,
          `Connection: ${mapping.connection.host.host}:${mapping.connection.host.port}`,
        ].join('\n');
        sshFileInfoStatusBar.show();
      } else {
        // Fallback for preloaded files without full info
        sshFileInfoStatusBar.text = `$(remote) SSH File`;
        sshFileInfoStatusBar.tooltip = `Remote File: ${mapping.remotePath}`;
        sshFileInfoStatusBar.show();
      }
    } else {
      sshFileInfoStatusBar.hide();
    }
  };

  // Listen for active editor changes
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(updateSshFileInfo),
    // The file of a new tab arrives after the tab, and a disconnect takes its server away
    fileService.onFileMappingsChanged(updateSshFileInfo)
  );

  // Initial update
  updateSshFileInfo();

  // Track preload progress with periodic updates
  let preloadProgressInterval: ReturnType<typeof setInterval> | null = null;

  function startPreloadProgressTracking(): void {
    if (preloadProgressInterval) {
      return;
    }

    preloadProgressInterval = setInterval(() => {
      const dirStatus = fileTreeProvider.getPreloadStatus();
      const fileStatus = fileService.getPreloadStatus();

      const totalActive = dirStatus.active + fileStatus.active;
      const totalQueued = dirStatus.queued;
      const totalCompleted = dirStatus.completed + fileStatus.completed;
      const totalTotal = dirStatus.total + fileStatus.total;

      if (totalActive > 0 || totalQueued > 0) {
        preloadStatusBar.text = `$(sync~spin) Preloading: ${totalCompleted}/${totalTotal} (${totalActive} active)`;
        preloadStatusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        preloadStatusBar.show();
      } else {
        preloadStatusBar.hide();
        if (preloadProgressInterval) {
          clearInterval(preloadProgressInterval);
          preloadProgressInterval = null;
        }
      }
    }, 2000); // LITE: Update every 2 seconds instead of 500ms
  }

  // Start tracking when connections exist (push to subscriptions to prevent leak on reload)
  context.subscriptions.push(
    connectionManager.onDidChangeConnections(() => {
      if (connectionManager.getAllConnections().length > 0) {
        startPreloadProgressTracking();
      }

      // Update search panel server states when connections change
      const searchPanel = SearchPanel.getInstance();
      const connectedIds = new Set(connectionManager.getAllConnections().map((c) => c.id));
      for (const conn of connectionManager.getAllConnections()) {
        searchPanel.updateServerConnection(conn.id, true);
      }
      // Mark disconnected servers
      const allHosts = hostService.getAllHosts();
      for (const host of allHosts) {
        if (!connectedIds.has(host.id)) {
          searchPanel.updateServerConnection(host.id, false);
        }
      }
    }),

    // Clear cache on any disconnect (manual or unexpected)
    connectionManager.onConnectionStateChange((event) => {
      if (event.state === ConnectionState.Disconnected) {
        const connectionId = event.connection.id;
        fileTreeProvider.clearCache(connectionId);
        commandGuard.removeSemaphore(connectionId);
      }
    }),

    // Auto-restore saved port forwards when connection established
    connectionManager.onConnectionStateChange(async (event) => {
      if (event.state === ConnectionState.Connected) {
        await portForwardService.restoreForwardsForConnection(event.connection);
      }
    })
  );

  // Register commands
  let lastFilterMode: FilterMode = 'files'; // Remember last selected filter mode across invocations

  /**
   * Shared body for `sshLite.saveAsRoot` and `sshLite.saveAsUser`. Looks up
   * the active editor's remote mapping, finds the live SSH connection, and
   * forwards to `FileService.saveAsRootCommand`. Passing `undefined` for
   * `runAsUser` saves as root.
   */
  const runSaveAsCommand = async (runAsUser: string | undefined): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('No active editor');
      return;
    }
    const localPath = normalizeLocalPath(editor.document.uri.fsPath);
    const mapping = fileService.getFileMapping(localPath);
    if (!mapping) {
      vscode.window.showErrorMessage('Active file is not a remote SSH file managed by SSH Lite');
      return;
    }
    const connection = connectionManager.getConnection(mapping.connectionId);
    if (!connection) {
      vscode.window.showErrorMessage(
        unlinked(`Connection to ${describeHostId(mapping.connectionId)} is not active — reconnect first`),
      );
      return;
    }
    // Save as root/user runs `sudo` over a shell — not available over FTP.
    // Guard here so the palette path shows a friendly message instead of a
    // "connection.sudoWriteFile is not a function" TypeError.
    if (!ensureCapability(connection, 'supportsSudo', 'Saving as root/another user')) {
      return;
    }
    await fileService.saveAsRootCommand(connection, mapping, editor.document.getText(), runAsUser);
  };

  const commands = [
    // Host commands
    vscode.commands.registerCommand('sshLite.connect', async (item?: ServerTreeItem) => {
      try {
        let hostConfig: IHostConfig | undefined;

        if (item instanceof ServerTreeItem) {
          // From server tree - if multiple users, show picker; otherwise use first
          if (item.hosts.length === 1) {
            hostConfig = item.hosts[0];
          } else {
            const selected = await vscode.window.showQuickPick(
              await Promise.all(item.hosts.map(async (h) => ({
                label: h.username,
                description: credentialService.listCredentials(h.id).some((c) => c.type === 'privateKey')
                  ? 'Private Key'
                  : (await credentialService.hasPassword(h.id)) ? 'Password saved' : 'No password saved',
                host: h,
              }))),
              {
                placeHolder: 'Select user to connect as',
                ignoreFocusOut: true,
              }
            );
            if (!selected) return;
            hostConfig = selected.host;
          }
        }

        if (!hostConfig) {
          // Show quick pick to select host
          const hosts = hostService.getAllHosts();
          if (hosts.length === 0) {
            const action = await vscode.window.showInformationMessage(
              'No SSH hosts found. Would you like to add one?',
              'Add Host'
            );
            if (action === 'Add Host') {
              await vscode.commands.executeCommand('sshLite.addHost');
            }
            return;
          }

          const selected = await vscode.window.showQuickPick(
            hosts.map((h) => ({
              label: h.name,
              description: [`${h.username}@${h.host}:${h.port}`, describeRoute(h)].filter(Boolean).join(' '),
              host: h,
            })),
            {
              placeHolder: 'Select host to connect',
              ignoreFocusOut: true,
            }
          );

          if (!selected) {
            return;
          }

          hostConfig = selected.host;
        }

        logCommand('connect', `${hostConfig.username}@${hostConfig.host}:${hostConfig.port}`);
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: unlinked(`Connecting to ${hostConfig.name}...`),
            cancellable: false,
          },
          async () => {
            SearchPanel.getInstance().keepConnection(hostConfig!.id);
            await connectionManager.connect(hostConfig!);
          }
        );

        logResult('connect', true, `Connected to ${hostConfig.name}`);
        // Auto-dismiss connection success (non-blocking UX)
        vscode.window.setStatusBarMessage(`$(check) Connected to ${hostConfig.name}`, 3000);
      } catch (error) {
        const errMsg = (error as Error).message;
        logResult('connect', false, errMsg);
        if ((error as SSHError).code === 'CANCELLED') return; // the user stopped it
        // Provide actionable suggestions based on error type
        let suggestion = '';
        if (errMsg.includes('ECONNREFUSED') || errMsg.includes('ETIMEDOUT')) {
          suggestion = ' Check if the server is running and the port is correct.';
        } else if (errMsg.includes('authentication') || errMsg.includes('password') || errMsg.includes('Permission denied')) {
          suggestion = ' Verify your username and password/key.';
        } else if (errMsg.includes('ENOTFOUND') || errMsg.includes('getaddrinfo')) {
          suggestion = ' Check the hostname - it may be misspelled or unreachable.';
        }
        vscode.window.showErrorMessage(unlinked(`Connection failed: ${errMsg}${suggestion}`));
      }
    }),

    vscode.commands.registerCommand('sshLite.disconnect', async (item?: ServerTreeItem | ConnectionTreeItem | ReconnectingConnectionTreeItem) => {
      let connections: SSHConnection[] = [];
      let reconnectingIds: string[] = [];
      let displayName = '';

      if (item instanceof ConnectionTreeItem) {
        // From file explorer - single active connection
        connections = [item.connection];
        displayName = item.connection.host.name;
      } else if (item instanceof ReconnectingConnectionTreeItem) {
        // From file explorer - reconnecting connection (no active SSHConnection)
        reconnectingIds = [item.connectionId];
        displayName = item.host.name;
      } else if (item instanceof ServerTreeItem) {
        // From server tree - find all connections and reconnecting for this server
        for (const host of item.hosts) {
          const conn = connectionManager.getConnection(host.id);
          if (conn) {
            connections.push(conn);
          }
          // Also stop any reconnection attempts for this host
          if (connectionManager.isReconnecting(host.id)) {
            reconnectingIds.push(host.id);
          }
        }
        displayName = item.hosts[0]?.name || 'server';
      }

      if (connections.length === 0 && reconnectingIds.length === 0) {
        return;
      }

      // Stop reconnection attempts first (prevents auto-reconnect from restarting)
      for (const id of reconnectingIds) {
        logCommand('stop-reconnect', id);
        connectionManager.stopReconnect(id);
        fileTreeProvider.clearCache(id);
        fileTreeProvider.clearExpansionState(id);
        logResult('stop-reconnect', true, id);
      }

      // Disconnect active connections
      for (const connection of connections) {
        logCommand('disconnect', connection.host.name);

        // Clean up resources
        fileService.cleanupConnection(connection.id);
        terminalService.closeTerminalsForConnection(connection.id);
        await portForwardService.deactivateAllForwardsForConnection(connection.id);
        fileTreeProvider.clearCache(connection.id);
        fileTreeProvider.clearExpansionState(connection.id);

        await connectionManager.disconnect(connection.id);
        logResult('disconnect', true, connection.host.name);
      }

      // Auto-dismiss disconnect success (non-blocking UX)
      vscode.window.setStatusBarMessage(`$(check) Disconnected from ${displayName}`, 3000);
    }),

    // Enable sudo mode on a connected server
    vscode.commands.registerCommand('sshLite.enableSudoMode', async (item?: ServerTreeItem) => {
      if (!item?.isConnected) { return; }
      const conn = await pickSudoConnection(item.hosts, false);
      if (!conn) { return; }

      const password = await askSudoPassword(conn);
      if (!password) { return; }

      conn.enableSudoMode(password);
      const config = vscode.workspace.getConfiguration('sshLite');
      if (config.get<boolean>('cacheSudoPassword', false)) {
        CredentialService.getInstance().cacheSudoPassword(conn.id, password);
      }
      hostTreeProvider.refresh();
      vscode.window.setStatusBarMessage(
        `$(shield) Sudo mode enabled for ${conn.host.name} — right-click to disable`,
        8000
      );
    }),

    // Disable sudo mode on a connected server
    vscode.commands.registerCommand('sshLite.disableSudoMode', async (item?: ServerTreeItem) => {
      if (!item?.isConnected) { return; }
      const conn = await pickSudoConnection(item.hosts, true);
      if (!conn) { return; }

      conn.disableSudoMode();
      CredentialService.getInstance().clearSudoPassword(conn.id);
      hostTreeProvider.refresh();
      vscode.window.setStatusBarMessage(
        `$(check) Sudo mode disabled for ${conn.host.name}`,
        5000
      );
    }),

    // Save the active editor's remote file using sudo (as root), bypassing SFTP.
    // Relies on SSHConnection._sudoExecRaw's stderr-sync protocol which never
    // writes the password to stdin unless sudo actually prompts.
    vscode.commands.registerCommand('sshLite.saveAsRoot', async () => {
      await runSaveAsCommand(undefined);
    }),

    // Save as an explicitly chosen user (e.g. www-data, postgres).
    vscode.commands.registerCommand('sshLite.saveAsUser', async () => {
      const user = await vscode.window.showInputBox({
        prompt: 'Save as which user on the remote host?',
        placeHolder: 'e.g. www-data, postgres',
        ignoreFocusOut: true,
        validateInput: (v) =>
          /^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(v) ? null : 'Invalid POSIX username',
      });
      if (!user) { return; }
      await runSaveAsCommand(user);
    }),

    // Create an empty file at a remote path using sudo, then open it.
    // Triggered from REMOTE FILES tree right-click on a folder or connection row.
    vscode.commands.registerCommand('sshLite.newFileAsRoot', async (item?: FileTreeItem | ConnectionTreeItem) => {
      if (!item) { return; }

      let connection: typeof item.connection;
      let parentPath: string;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
        const config = vscode.workspace.getConfiguration('sshLite');
        parentPath = normalizeTypedPath(connection, config.get<string>('defaultRemotePath', '~'));
        if (parentPath === '~') {
          try {
            parentPath = await connection.resolveHomePath();
          } catch {
            parentPath = '/home/' + connection.host.username;
          }
        }
      } else if (item instanceof FileTreeItem && item.file.isDirectory) {
        connection = item.connection;
        parentPath = item.file.path;
      } else {
        return;
      }

      // sudo needs a shell — FTP has none. Guard the palette/programmatic path
      // so it shows a friendly message instead of a sudoWriteFile TypeError.
      if (!ensureCapability(connection, 'supportsSudo', 'Creating a file as root')) {
        return;
      }

      const name = await vscode.window.showInputBox({
        prompt: `New file name (will be created as root in ${parentPath})`,
        ignoreFocusOut: true,
        validateInput: (v) => {
          if (!v) { return 'File name is required'; }
          if (v.includes('/')) { return 'File name cannot contain "/"'; }
          if (v === '.' || v === '..') { return 'Invalid file name'; }
          return null;
        },
      });
      if (!name) { return; }

      const fullPath = parentPath.endsWith('/')
        ? `${parentPath}${name}`
        : `${parentPath}/${name}`;

      logCommand('newFileAsRoot', fullPath);
      const ok = await fileService.newFileAsRootCommand(connection, fullPath);
      if (!ok) {
        logResult('newFileAsRoot', false, 'sudo write failed or cancelled');
        return;
      }
      logResult('newFileAsRoot', true, fullPath);
      fileTreeProvider.refreshFolder(connection.id, parentPath);
      try {
        const stat = await connection.stat(fullPath);
        await fileService.openRemoteFile(connection, stat);
      } catch (e) {
        log(`newFileAsRoot: opened but stat failed: ${(e as Error).message}`);
      }
    }),

    // Reconnect orphaned SSH file - connects to server and enables editing
    vscode.commands.registerCommand('sshLite.reconnectOrphanedFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('No active editor');
        return;
      }

      const localPath = normalizeLocalPath(editor.document.uri.fsPath);
      const orphanInfo = orphanedSshFiles.get(localPath);

      if (!orphanInfo) {
        // Check if it's a regular SSH file that just needs the mapping restored
        const hostInfo = parseHostInfoFromPath(localPath);
        if (!hostInfo) {
          vscode.window.showWarningMessage('This is not an SSH file');
          return;
        }
      }

      // Get host hash from path
      const hostInfo = parseHostInfoFromPath(localPath);
      if (!hostInfo) {
        vscode.window.showWarningMessage('Cannot determine server from file path');
        return;
      }

      // The record next to the temp file names the connection and the remote path
      const metadata = fileService.getRemotePathFromMetadata(localPath);
      const allHosts = hostService.getAllHosts();
      let matchingHost: IHostConfig | undefined = metadata &&
        (connectionManager.getConnection(metadata.connectionId)?.host ?? allHosts.find((host) => host.id === metadata.connectionId));

      // Without a record: find matching host by comparing hashes
      const crypto = await import('crypto');
      for (const host of matchingHost ? [] : allHosts) {
        const hostHash = crypto.createHash('md5').update(host.id).digest('hex').substring(0, 8);
        if (hostHash === hostInfo.hostHash) {
          matchingHost = host;
          break;
        }
      }

      if (!matchingHost && allHosts.length === 0) {
        vscode.window.showWarningMessage(
          unlinked(`Cannot reconnect ${hostInfo.fileName}: its server is not known, and no server is saved. Add the server first; your text stays in the editor.`));
        return;
      }

      if (!matchingHost) {
        // Show quick pick to let user select the host manually
        const selected = await vscode.window.showQuickPick(
          allHosts.map((h) => ({
            label: h.name,
            description: [`${h.username}@${h.host}:${h.port}`, describeRoute(h)].filter(Boolean).join(' '),
            host: h,
          })),
          {
            placeHolder: `The server of ${hostInfo.fileName} was not found. Select the server this file belongs to`,
            ignoreFocusOut: true,
          }
        );

        if (!selected) {
          return;
        }
        matchingHost = selected.host;
      }

      logCommand('reconnectOrphanedFile', `${matchingHost.name} for ${hostInfo.fileName}`);

      try {
        // Check if already connected
        let connection = connectionManager.getConnection(matchingHost.id);

        if (!connection) {
          // Need to connect first
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: unlinked(`Connecting to ${matchingHost.name}...`),
              cancellable: false,
            },
            async () => {
              SearchPanel.getInstance().keepConnection(matchingHost!.id);
              await connectionManager.connect(matchingHost!);
            }
          );
          connection = connectionManager.getConnection(matchingHost.id);
        }

        if (!connection) {
          throw new Error('Failed to establish connection');
        }

        // Try to get remote path from persisted metadata
        let remotePath: string | undefined;

        if (metadata?.remotePath) {
          // Use the stored remote path
          remotePath = metadata.remotePath;
        } else {
          // Fallback: ask user to provide the remote path
          const fileName = hostInfo.fileName;
          remotePath = await vscode.window.showInputBox({
            prompt: `The place of "${fileName}" on the server is not known. Enter its remote path`,
            placeHolder: '/path/to/file',
            value: `~/${fileName}`, // Default guess
            ignoreFocusOut: true,
          });
        }

        if (!remotePath) {
          return;
        }

        // Verify the file exists on server
        const exists = await connection.fileExists(remotePath);
        if (!exists) {
          const action = await vscode.window.showWarningMessage(
            unlinked(`File not found on server: ${remotePath}`),
            'Try Again',
            'Cancel'
          );
          if (action === 'Try Again') {
            await vscode.commands.executeCommand('sshLite.reconnectOrphanedFile');
          }
          return;
        }

        // Register the file mapping so it becomes editable
        const remoteFile = await connection.stat(remotePath);
        await fileService.registerExistingFile(localPath, connection, remoteFile);

        // Remove from orphaned list
        orphanedSshFiles.delete(localPath);
        if (orphanedSshFiles.size === 0) {
          vscode.commands.executeCommand('setContext', 'sshLite.hasOrphanedFiles', false);
        }

        // Reveal in file tree - navigate to parent folder and highlight the file.
        // revealFile() awaits internally until VS Code has the item in its tree model.
        const revealActivityId1 = activityService.startActivity(
          'reveal', connection.id, connection.host.name, `Revealing ${remotePath}`
        );
        const treeItem = await fileTreeProvider.revealFile(connection.id, remotePath);
        if (treeItem && fileTreeView) {
          try {
            await fileTreeView.reveal(treeItem, { select: true, focus: true, expand: true });
            activityService.completeActivity(revealActivityId1, treeItem.file.name);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            activityService.failActivity(revealActivityId1, msg);
            vscode.window.showWarningMessage(
              unlinked(`Could not reveal file in tree: ${msg}`)
            );
          }
        } else {
          activityService.failActivity(revealActivityId1, 'File not found in tree');
          vscode.window.showWarningMessage(
            unlinked(`Could not reveal ${remotePath} — file may have been removed or the directory is not accessible.`)
          );
        }

        logResult('reconnectOrphanedFile', true, `${matchingHost.name}: ${remotePath}`);
        vscode.window.setStatusBarMessage(
          `$(check) Reconnected! File is now editable: ${remotePath}`,
          5000
        );
      } catch (error) {
        logResult('reconnectOrphanedFile', false, (error as Error).message);
        vscode.window.showErrorMessage(unlinked(`Failed to reconnect: ${(error as Error).message}`));
      }
    }),

    vscode.commands.registerCommand('sshLite.addHost', async () => {
      logCommand('addHost');
      const host = await hostService.promptAddHost(askRoute);
      if (host) {
        hostTreeProvider.refresh();
        logResult('addHost', true, host.name);
        vscode.window.setStatusBarMessage(`$(check) Added host: ${host.name}`, 3000);
      }
    }),

    vscode.commands.registerCommand('sshLite.editHost', async (item?: ServerTreeItem) => {
      logCommand('editHost');
      if (!item) {
        vscode.window.showWarningMessage('No host selected');
        return;
      }

      infoLog('host-edit', 'editHost/begin', { hosts: item.hosts.map(h => `${h.name}(${h.source})`).join(',') });

      // Edit an account when there is one, not the hidden record of the server itself
      const savedHosts = item.hosts.filter(h => h.source === 'saved');
      const savedHost = savedHosts.find(h => !h.isEndpoint) ?? savedHosts[0];
      if (!savedHost) {
        vscode.window.showInformationMessage('This host is from SSH config. Edit ~/.ssh/config to modify it.');
        return;
      }

      infoLog('host-edit', 'editHost/editing', { hostName: savedHost.name, hostId: savedHost.id });
      const edit = await hostService.promptEditHost(savedHost, savedHosts);
      if (!edit || !(await mayChange(savedHosts, edit.host))) {
        return;
      }

      // An open connection belongs to the old address and would no longer show in this panel
      const moved = edit.changes.filter(({ from, to }) => from.id !== to.id).map(({ from }) => from);
      if (liveAccounts(moved).length > 0) {
        const confirm = await vscode.window.showWarningMessage(
          `"${savedHost.name}" is connected. Changing its host, port or user closes the connection.`,
          { modal: true },
          'Disconnect and Change'
        );
        if (confirm !== 'Disconnect and Change') {
          return;
        }
      }

      try {
        await disconnectAccounts(moved);
        await applyHostEdit(edit);
        vscode.window.setStatusBarMessage(`$(check) Updated host: ${edit.host.name}`, 3000);
      } catch (error) {
        logResult('editHost', false, (error as Error).message);
        vscode.window.showErrorMessage(unlinked(`Failed to change "${savedHost.name}": ${(error as Error).message}`));
      }
      hostTreeProvider.refresh();
    }),

    vscode.commands.registerCommand('sshLite.setConnectionRoute', async (item?: ServerTreeItem) => {
      logCommand('setConnectionRoute');
      if (!item) {
        vscode.window.showWarningMessage('No host selected');
        return;
      }
      try {
        await setConnectionRoute(item);
      } catch (error) {
        logResult('setConnectionRoute', false, (error as Error).message);
        vscode.window.showErrorMessage(unlinked(`Failed to change the route of "${item.primaryHost.name}": ${(error as Error).message}`));
      }
      hostTreeProvider.refresh();
    }),

    vscode.commands.registerCommand('sshLite.removeHost', async (item?: ServerTreeItem) => {
      logCommand('removeHost');
      if (!item) {
        vscode.window.showWarningMessage('No host selected');
        return;
      }

      infoLog('host-edit', 'removeHost/begin', { hosts: item.hosts.map(h => `${h.name}(${h.source})`).join(',') });

      // Find saved hosts for this server
      const savedHosts = item.hosts.filter(h => h.source === 'saved');
      if (savedHosts.length === 0) {
        vscode.window.showInformationMessage('This host is from SSH config. Edit ~/.ssh/config to remove it.');
        return;
      }

      infoLog('host-edit', 'removeHost/removing', { hosts: savedHosts.map(h => h.name).join(',') });
      // An account that is also in the SSH config stays listed, with its credentials
      const leaving = savedHosts.filter(h => !hostService.isInSSHConfig(h.id));
      const confirm = await vscode.window.showWarningMessage(
        `Remove all saved users for "${item.primaryHost.name}"?${removalConsequences(leaving)}${lostRoutes(savedHosts)}`,
        { modal: true },
        'Remove'
      );

      if (confirm === 'Remove') {
        try {
          await disconnectAccounts(leaving);
          for (const host of savedHosts) {
            await hostService.removeHost(host.id);
          }
          await forgetRemovedAccounts(savedHosts);
          vscode.window.setStatusBarMessage(`$(check) Removed saved users for: ${item.primaryHost.name}`, 3000);
        } catch (error) {
          logResult('removeHost', false, (error as Error).message);
          vscode.window.showErrorMessage(unlinked(`Failed to remove "${item.primaryHost.name}": ${(error as Error).message}`));
        }
        hostTreeProvider.refresh();
      }
    }),

    vscode.commands.registerCommand('sshLite.refreshHosts', () => {
      hostService.invalidateCache();
      hostTreeProvider.refresh();
    }),

    vscode.commands.registerCommand('sshLite.hostsViewAsList', () => {
      void setHostsViewMode(false);
    }),

    vscode.commands.registerCommand('sshLite.hostsViewAsTree', () => {
      void setHostsViewMode(true);
    }),

    vscode.commands.registerCommand('sshLite.renameHost', async (item?: ServerTreeItem) => {
      if (!item) {
        return;
      }
      const savedHosts = item.hosts.filter(h => h.source === 'saved');
      const savedHost = savedHosts[0];
      if (!savedHost) {
        vscode.window.setStatusBarMessage('$(info) SSH config hosts must be renamed in ~/.ssh/config', 5000);
        return;
      }

      const newName = await vscode.window.showInputBox({
        prompt: 'Enter new display name',
        value: savedHost.name,
        ignoreFocusOut: true,
        validateInput: (value) => {
          if (!value || value.trim().length === 0) {
            return 'Name cannot be empty';
          }
          return null;
        },
      });

      if (!newName) {
        return;
      }

      if (!(await mayChange(savedHosts, { name: newName.trim(), connectionType: savedHost.connectionType }))) {
        return;
      }

      await hostService.renameHost(savedHosts.map(h => h.id), newName.trim());
      for (const { id } of savedHosts) {
        const connection = connectionManager.getConnection(id);
        if (connection) { connection.host.name = newName.trim(); }
      }
      hostTreeProvider.refresh();
      fileTreeProvider.refresh();
      vscode.window.setStatusBarMessage(`$(check) Renamed host to: ${newName.trim()}`, 3000);
    }),

    vscode.commands.registerCommand('sshLite.setTabLabel', async (item?: ServerTreeItem) => {
      if (!item) {
        return;
      }
      const savedHosts = item.hosts.filter(h => h.source === 'saved');
      if (savedHosts.length === 0) {
        vscode.window.setStatusBarMessage('$(info) Tab labels can only be set for saved hosts', 5000);
        return;
      }

      const label = await vscode.window.showInputBox({
        prompt: 'Short label for editor tabs (e.g. PRD, DEV, STG). Leave empty to clear.',
        value: savedHosts.find(h => h.tabLabel)?.tabLabel || '',
        placeHolder: 'PRD',
        ignoreFocusOut: true,
      });

      if (label === undefined) {
        return; // cancelled
      }

      const trimmed = label.trim() || undefined;
      await hostService.setTabLabel(savedHosts.map(h => h.id), trimmed);
      applyTabLabel(savedHosts, trimmed);
      hostTreeProvider.refresh();
      vscode.window.setStatusBarMessage(
        trimmed ? `$(check) Tab label set to: [${trimmed}]` : '$(check) Tab label cleared',
        3000
      );
    }),

    // Navigation commands
    vscode.commands.registerCommand('sshLite.goToPath', async (connectionOrItem?: SSHConnection | ConnectionTreeItem | FileTreeItem | IHostConfig, pathArg?: string) => {
      let connection: SSHConnection | undefined;

      // Handle different argument types
      if (connectionOrItem instanceof SSHConnection) {
        connection = connectionOrItem;
      } else if (connectionOrItem instanceof ConnectionTreeItem) {
        connection = connectionOrItem.connection;
      } else if (connectionOrItem instanceof FileTreeItem) {
        connection = connectionOrItem.connection;
      } else if (connectionOrItem && typeof connectionOrItem === 'object' && 'id' in connectionOrItem && 'host' in connectionOrItem) {
        // IHostConfig - look up connection by host ID
        connection = connectionManager.getConnection((connectionOrItem as IHostConfig).id);
        if (!connection) {
          vscode.window.showWarningMessage('Not connected to this host');
          return;
        }
      } else {
        // No argument - prompt user to select connection
        const conn = await selectConnection(connectionManager);
        if (!conn) return;
        connection = conn;
      }

      // Get target path
      let targetPath = pathArg;
      if (!targetPath) {
        targetPath = await vscode.window.showInputBox({
          prompt: 'Enter remote path',
          value: fileTreeProvider.getCurrentPath(connection.id),
          placeHolder: '/var/log or /home/user',
          ignoreFocusOut: true,
        });
      }

      if (!targetPath) return;
      targetPath = await withServerCase(connection, normalizeTypedPath(connection, targetPath));

      // Verify path exists
      try {
        logCommand('goToPath', targetPath);
        await connection.listFiles(targetPath);
        fileTreeProvider.setCurrentPath(connection.id, targetPath);
        logResult('goToPath', true, targetPath);
      } catch (error) {
        logResult('goToPath', false, (error as Error).message);
        vscode.window.showErrorMessage(unlinked(`Cannot access path: ${(error as Error).message}`));
      }
    }),

    // Show tree from root: navigate to / with auto-expand from root down to current path
    // Called from inline button on ParentFolderTreeItem (..) row
    vscode.commands.registerCommand('sshLite.showTreeFromRoot', async (connectionOrItem: SSHConnection | ParentFolderTreeItem, currentPathArg?: string) => {
      let connection: SSHConnection;
      let currentPath: string;

      if (connectionOrItem instanceof ParentFolderTreeItem) {
        connection = connectionOrItem.connection;
        currentPath = connectionOrItem.currentPath;
      } else {
        connection = connectionOrItem;
        currentPath = currentPathArg!;
      }

      try {
        // Build expand paths from / to currentPath
        const expandPaths = new Set<string>();
        const segments = currentPath.split('/').filter(Boolean);
        let p = '/';
        for (const segment of segments) {
          p = p === '/' ? `/${segment}` : `${p}/${segment}`;
          expandPaths.add(p);
        }

        // Queue auto-expand paths (consumed once by getChildren)
        fileTreeProvider.setAutoExpandPaths(connection.id, expandPaths);

        // Load all ancestor directories so tree can render them
        await fileTreeProvider.loadAncestorDirs(connection, currentPath);

        // Switch current path to / and refresh
        fileTreeProvider.setCurrentPath(connection.id, '/');
      } catch (error) {
        vscode.window.showErrorMessage(unlinked(`Failed to load tree from root: ${(error as Error).message}`));
      }
    }),

    vscode.commands.registerCommand('sshLite.goToParent', async (item?: ConnectionTreeItem | FileTreeItem) => {
      let connection: SSHConnection;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof FileTreeItem) {
        connection = item.connection;
      } else {
        const conn = await selectConnection(connectionManager);
        if (!conn) return;
        connection = conn;
      }

      const currentPath = fileTreeProvider.getCurrentPath(connection.id);
      if (currentPath === '/') {
        vscode.window.setStatusBarMessage('$(info) Already at root', 2000);
        return;
      }

      // Get parent path
      const parentPath = currentPath === '~' ? '/' : (path.posix.dirname(currentPath) || '/');
      fileTreeProvider.setCurrentPath(connection.id, parentPath);
      log(`Navigated to parent: ${parentPath}`);
      vscode.window.setStatusBarMessage(`$(arrow-up) Navigated to ${parentPath}`, 2000);
    }),

    vscode.commands.registerCommand('sshLite.goToHome', async (item?: ConnectionTreeItem | FileTreeItem) => {
      let connection: SSHConnection;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof FileTreeItem) {
        connection = item.connection;
      } else {
        const conn = await selectConnection(connectionManager);
        if (!conn) return;
        connection = conn;
      }

      fileTreeProvider.setCurrentPath(connection.id, '~');
      log('Navigated to home directory');
      vscode.window.setStatusBarMessage('$(home) Navigated to ~', 2000);
    }),

    vscode.commands.registerCommand('sshLite.goToRoot', async (item?: ConnectionTreeItem | FileTreeItem) => {
      let connection: SSHConnection;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof FileTreeItem) {
        connection = item.connection;
      } else {
        const conn = await selectConnection(connectionManager);
        if (!conn) return;
        connection = conn;
      }

      fileTreeProvider.setCurrentPath(connection.id, '/');
      log('Navigated to root directory');
      vscode.window.setStatusBarMessage('$(folder) Navigated to /', 2000);
    }),

    // File commands
    vscode.commands.registerCommand('sshLite.openFile', async (item?: FileTreeItem) => {
      if (!item || item.file.isDirectory) {
        return;
      }

      logCommand('openFile', item.file.path);
      try {
        // Issue #10: opening from the tree keeps focus in the file explorer so
        // Ctrl/Cmd+C/X and F2 keep targeting the tree right after a click.
        await fileService.openRemoteFile(item.connection, item.file, { preserveFocus: true });
        logResult('openFile', true, item.file.name);
      } catch (error) {
        logResult('openFile', false, (error as Error).message);
      }
    }),

    vscode.commands.registerCommand('sshLite.downloadFile', async (item?: FileTreeItem) => {
      if (!item) {
        return;
      }

      logCommand('downloadFile', item.file.path);
      try {
        if (item.file.isDirectory) {
          await fileService.downloadFolder(item.connection, item.file);
        } else {
          await fileService.downloadFileTo(item.connection, item.file);
        }
        logResult('downloadFile', true, item.file.name);
        fileTreeProvider.refresh();
      } catch (error) {
        logResult('downloadFile', false, (error as Error).message);
      }
    }),

    // Copy path to clipboard
    vscode.commands.registerCommand('sshLite.copyPath', async (item?: FileTreeItem) => {
      if (!item) {
        return;
      }
      await vscode.env.clipboard.writeText(item.file.path);
      vscode.window.setStatusBarMessage(`$(check) Copied: ${item.file.path}`, 2000);
    }),

    // Copy a remote file/folder into the in-memory SSH clipboard
    vscode.commands.registerCommand('sshLite.copyRemoteItem', async (item?: FileTreeItem, items?: FileTreeItem[]) => {
      // Keybinding invocations pass no args — fall back to the tree selection (issue #10)
      const selected = resolveTreeSelection<unknown>(item, items, fileTreeView?.selection);
      const fileItems = selected.filter((i) => i instanceof FileTreeItem) as FileTreeItem[];
      if (fileItems.length === 0) {
        vscode.window.setStatusBarMessage('$(info) Select a file or folder in the SSH Lite explorer to copy', 3000);
        return;
      }
      const entries = fileItems.map((f) => ({
        connectionId: f.connection.id,
        remotePath: f.file.path,
        isDirectory: f.file.isDirectory,
        name: f.file.name,
      }));
      RemoteClipboardService.getInstance().setClipboard(entries, 'copy');
      const label = entries.length === 1 ? entries[0].name : `${entries.length} items`;
      vscode.window.setStatusBarMessage(`$(copy) Copied ${label}`, 2000);
      logCommand('copyRemoteItem', label);
    }),

    // Cut a remote file/folder into the in-memory SSH clipboard
    vscode.commands.registerCommand('sshLite.cutRemoteItem', async (item?: FileTreeItem, items?: FileTreeItem[]) => {
      // Keybinding invocations pass no args — fall back to the tree selection (issue #10)
      const selected = resolveTreeSelection<unknown>(item, items, fileTreeView?.selection);
      const fileItems = selected.filter((i) => i instanceof FileTreeItem) as FileTreeItem[];
      if (fileItems.length === 0) {
        vscode.window.setStatusBarMessage('$(info) Select a file or folder in the SSH Lite explorer to cut', 3000);
        return;
      }
      const entries = fileItems.map((f) => ({
        connectionId: f.connection.id,
        remotePath: f.file.path,
        isDirectory: f.file.isDirectory,
        name: f.file.name,
      }));
      RemoteClipboardService.getInstance().setClipboard(entries, 'cut');
      const label = entries.length === 1 ? entries[0].name : `${entries.length} items`;
      vscode.window.setStatusBarMessage(`$(files) Cut ${label}`, 2000);
      logCommand('cutRemoteItem', label);
    }),

    // Clear the in-memory SSH clipboard
    vscode.commands.registerCommand('sshLite.clearRemoteClipboard', () => {
      RemoteClipboardService.getInstance().clear();
      vscode.window.setStatusBarMessage('$(clear-all) SSH clipboard cleared', 2000);
    }),

    // Paste clipboard contents into a destination folder (same-host or cross-host)
    vscode.commands.registerCommand('sshLite.pasteRemoteItem', async (item?: FileTreeItem | ConnectionTreeItem) => {
      const clipboard = RemoteClipboardService.getInstance().getClipboard();
      if (!clipboard || clipboard.items.length === 0) {
        vscode.window.showInformationMessage('SSH clipboard is empty');
        return;
      }
      if (!item) {
        // Keybinding invocations pass no args — fall back to the tree selection (issue #10)
        item = resolveTreeSelection<unknown>(undefined, undefined, fileTreeView?.selection)
          .find((i) => i instanceof FileTreeItem || i instanceof ConnectionTreeItem) as
          FileTreeItem | ConnectionTreeItem | undefined;
      }
      if (!item) {
        vscode.window.setStatusBarMessage('$(info) Select a destination in the SSH Lite explorer to paste into', 3000);
        return;
      }

      let destConnection: SSHConnection;
      let destFolder: string;

      if (item instanceof ConnectionTreeItem) {
        destConnection = item.connection;
        destFolder = await fileService.resolveDefaultRemotePath(destConnection);
      } else if (item instanceof FileTreeItem && item.file.isDirectory) {
        destConnection = item.connection;
        destFolder = item.file.path;
      } else if (item instanceof FileTreeItem) {
        // A file is selected (hotkey paste): paste into its containing folder.
        // Remote paths are POSIX — use path.posix so a Windows host doesn't
        // produce backslash paths the SSH server can't resolve.
        destConnection = item.connection;
        destFolder = path.posix.dirname(item.file.path) || '/';
      } else {
        return;
      }

      const items = clipboard.operation === 'cut' ? withoutNested(clipboard.items) : clipboard.items;
      const sourceConnections = new Map<string, SSHConnection>();
      for (const entry of items) {
        if (!sourceConnections.has(entry.connectionId)) {
          const conn = connectionManager.getConnection(entry.connectionId);
          if (!conn) {
            vscode.window.showErrorMessage(unlinked(`Source connection no longer active for ${entry.name}`));
            return;
          }
          sourceConnections.set(entry.connectionId, conn);
        }
      }

      logCommand('pasteRemoteItem', `${clipboard.operation} → ${destFolder} on ${destConnection.host.name}`);

      await withDestinationNames(destConnection, destFolder, (existingNames) => vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: unlinked(`${clipboard.operation === 'cut' ? 'Moving' : 'Copying'} to ${destConnection.host.name}:${destFolder}`),
          cancellable: true,
        },
        async (progress, token) => {
          const movedSources: Array<{ srcConnId: string; srcPath: string }> = [];
          let doneCount = 0;

          for (const entry of items) {
            if (token.isCancellationRequested) { break; }
            const srcConn = sourceConnections.get(entry.connectionId)!;
            const isSameHost = srcConn.id === destConnection.id;
            if (
              clipboard.operation === 'cut' && isSameHost &&
              path.posix.dirname(entry.remotePath) === (destFolder.replace(/\/+$/, '') || '/')
            ) {
              // Cut + paste into the folder it already lives in: nothing to move, and
              // the clash with itself must not rename it to "name (copy)".
              logResult('pasteRemoteItem', true, `${entry.name} is already in ${destFolder}`);
              continue;
            }
            const destName = fileService.nextCopyName(entry.name, existingNames, entry.isDirectory);
            existingNames.add(destName);
            const destPath = destFolder.endsWith('/') ? `${destFolder}${destName}` : `${destFolder}/${destName}`;

            progress.report({ message: unlinked(`${doneCount + 1}/${items.length}: ${entry.name}`) });

            try {
              if (clipboard.operation === 'copy') {
                if (isSameHost) {
                  await fileService.copyRemoteSameHost(srcConn, entry.remotePath, destPath, entry.isDirectory);
                } else {
                  await fileService.copyRemoteCrossHost(srcConn, entry.remotePath, destConnection, destPath, entry.isDirectory, token);
                }
              } else {
                if (isSameHost) {
                  await fileService.moveRemoteSameHost(srcConn, entry.remotePath, destPath);
                } else {
                  await fileService.whileMoving(srcConn.id, entry.remotePath, destConnection, destPath, async () => {
                    await fileService.copyRemoteCrossHost(srcConn, entry.remotePath, destConnection, destPath, entry.isDirectory, token);
                    try {
                      await fileService.deleteRemotePath(srcConn, entry.remotePath, entry.isDirectory);
                      return true;
                    } catch (delErr) {
                      vscode.window.showWarningMessage(
                        unlinked(`Copied ${entry.name} to destination, but failed to remove source: ${(delErr as Error).message}`)
                      );
                      return false;
                    }
                  });
                }
                movedSources.push({ srcConnId: srcConn.id, srcPath: entry.remotePath });
              }
              doneCount++;
              logResult('pasteRemoteItem', true, `${entry.name} → ${destPath}`);
            } catch (err) {
              logResult('pasteRemoteItem', false, `${entry.name}: ${(err as Error).message}`);
              vscode.window.showErrorMessage(unlinked(`Failed to paste ${entry.name}: ${(err as Error).message}`));
            }
          }

          fileTreeProvider.refreshFolder(destConnection.id, destFolder);
          if (clipboard.operation === 'cut') {
            RemoteClipboardService.getInstance().clear();
            const refreshedSrcDirs = new Set<string>();
            for (const { srcConnId, srcPath } of movedSources) {
              const srcParent = path.dirname(srcPath) || '/';
              const key = `${srcConnId}:${srcParent}`;
              if (!refreshedSrcDirs.has(key)) {
                refreshedSrcDirs.add(key);
                fileTreeProvider.refreshFolder(srcConnId, srcParent);
              }
            }
          }
        }
      ));
    }),

    // Copy host to clipboard
    vscode.commands.registerCommand('sshLite.copyHost', async (item?: ServerTreeItem | UserCredentialTreeItem) => {
      let hostname: string | undefined;

      if (item instanceof ServerTreeItem) {
        hostname = item.primaryHost.host;
      } else if (item instanceof UserCredentialTreeItem) {
        hostname = item.hostConfig.host;
      }

      if (hostname) {
        await vscode.env.clipboard.writeText(hostname);
        vscode.window.setStatusBarMessage(`$(check) Copied: ${hostname}`, 2000);
      }
    }),

    ...(['uploadFile', 'uploadFolder'] as const).map((command) => vscode.commands.registerCommand(`sshLite.${command}`, async (
      item?: FileTreeItem | ConnectionTreeItem
    ) => {
      if (!item) {
        return;
      }

      let connection: typeof item.connection;
      let remotePath: string;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
        const config = vscode.workspace.getConfiguration('sshLite');
        remotePath = normalizeTypedPath(connection, config.get<string>('defaultRemotePath', '~'));
        // Expand ~ to actual home directory
        if (remotePath === '~') {
          try {
            remotePath = await connection.resolveHomePath();
          } catch {
            remotePath = '/home/' + connection.host.username;
          }
        }
      } else if (item instanceof FileTreeItem && item.file.isDirectory) {
        connection = item.connection;
        remotePath = item.file.path;
      } else {
        return;
      }

      logCommand(command, remotePath);
      // Questions come before the upload: a search that ends meanwhile must not close the connection
      SearchPanel.getInstance().keepConnection(connection.id);
      try {
        const changed = await fileService.uploadFileTo(connection, remotePath, command === 'uploadFile' ? 'files' : 'folders');
        logResult(command, true, remotePath);
        changed.forEach((folder) => fileTreeProvider.refreshFolder(connection.id, folder));
      } catch (error) {
        logResult(command, false, (error as Error).message);
        vscode.window.showErrorMessage(unlinked(`Upload failed: ${(error as Error).message}`));
      }
    })),

    // Multi-select-aware delete. VS Code passes (clickedItem, allSelectedItems)
    // to context-menu commands when the tree has canSelectMany: true
    // (sshLite.fileExplorer does — see createTreeView at activate-start).
    // copy/cut already use this pattern; v0.8.12 brings delete in line.
    vscode.commands.registerCommand('sshLite.deleteRemote', async (
      item?: FileTreeItem,
      items?: FileTreeItem[]
    ) => {
      // Keybinding invocations (Delete / Cmd+Backspace) pass no args — fall back
      // to the tree selection (issue #10 pattern). Deletion still goes through
      // the per-item / bulk confirm dialog below, so this cannot delete silently.
      const targets = resolveTreeSelection<unknown>(item, items, fileTreeView?.selection)
        .filter((i) => i instanceof FileTreeItem) as FileTreeItem[];
      if (targets.length === 0) {
        vscode.window.setStatusBarMessage('$(info) Select a file or folder in the SSH Lite explorer to delete', 3000);
        return;
      }

      // Single-item path: existing per-item confirm UX (with backup-option modal).
      if (targets.length === 1) {
        const t = targets[0];
        logCommand('deleteRemote', t.file.path);
        const deleted = await fileService.deleteRemote(t.connection, t.file);
        if (deleted) {
          logResult('deleteRemote', true, t.file.name);
          const parentDir = path.dirname(t.file.path) || '/';
          fileTreeProvider.refreshFolder(t.connection.id, parentDir);
        } else {
          logResult('deleteRemote', false, 'Cancelled or failed');
        }
        return;
      }

      // Bulk path: one summary confirm, then loop with skipConfirm so each
      // item doesn't show its own dialog. We collect distinct (connId, parent)
      // pairs and refresh each once at the end.
      const question = bulkDeleteQuestion(targets);
      const choice = await vscode.window.showWarningMessage(
        question.message,
        { modal: true, detail: question.detail },
        question.button
      );
      if (choice !== question.button) {
        logResult('deleteRemote', false, `bulk cancelled (${targets.length} items)`);
        return;
      }

      logCommand('deleteRemote', `bulk:${targets.length}`);
      const parentsToRefresh = new Map<string, Set<string>>(); // connId -> set of parent paths
      let okCount = 0;
      let failCount = 0;

      for (const t of targets) {
        try {
          const ok = await fileService.deleteRemote(t.connection, t.file, { skipConfirm: true });
          if (ok) {
            okCount++;
            const parent = path.dirname(t.file.path) || '/';
            if (!parentsToRefresh.has(t.connection.id)) {
              parentsToRefresh.set(t.connection.id, new Set());
            }
            parentsToRefresh.get(t.connection.id)!.add(parent);
          } else {
            failCount++;
          }
        } catch (e) {
          failCount++;
          log(`Bulk delete failed for ${t.file.path}: ${(e as Error).message}`);
        }
      }

      for (const [connId, parents] of parentsToRefresh) {
        for (const parent of parents) {
          fileTreeProvider.refreshFolder(connId, parent);
        }
      }

      logResult('deleteRemote', okCount > 0, `bulk: ${okCount} ok, ${failCount} failed`);
      vscode.window.setStatusBarMessage(
        `$(check) Deleted ${okCount}/${targets.length} items` + (failCount ? ` ($(error) ${failCount} failed)` : ''),
        4000
      );
    }),

    vscode.commands.registerCommand('sshLite.createFolder', async (item?: FileTreeItem | ConnectionTreeItem) => {
      if (!item) {
        return;
      }

      let connection: typeof item.connection;
      let parentPath: string;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
        const config = vscode.workspace.getConfiguration('sshLite');
        parentPath = normalizeTypedPath(connection, config.get<string>('defaultRemotePath', '~'));
        if (parentPath === '~') {
          try {
            parentPath = await connection.resolveHomePath();
          } catch {
            parentPath = '/home/' + connection.host.username;
          }
        }
      } else if (item instanceof FileTreeItem && item.file.isDirectory) {
        connection = item.connection;
        parentPath = item.file.path;
      } else {
        return;
      }

      logCommand('createFolder', parentPath);
      const created = await fileService.createFolder(connection, parentPath);
      if (created) {
        logResult('createFolder', true, parentPath);
        fileTreeProvider.refreshFolder(connection.id, parentPath);
      } else {
        logResult('createFolder', false, 'Cancelled or failed');
      }
    }),

    // Create an empty file on the remote and open it in the editor immediately.
    // Mirrors the createFolder handler's parent-resolution (connection row or
    // folder row); collision is rejected inside FileService.createFile via fileExists.
    vscode.commands.registerCommand('sshLite.createFile', async (item?: FileTreeItem | ConnectionTreeItem) => {
      if (!item) {
        return;
      }

      let connection: typeof item.connection;
      let parentPath: string;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
        const config = vscode.workspace.getConfiguration('sshLite');
        parentPath = normalizeTypedPath(connection, config.get<string>('defaultRemotePath', '~'));
        if (parentPath === '~') {
          try {
            parentPath = await connection.resolveHomePath();
          } catch {
            parentPath = '/home/' + connection.host.username;
          }
        }
      } else if (item instanceof FileTreeItem && item.file.isDirectory) {
        connection = item.connection;
        parentPath = item.file.path;
      } else {
        return;
      }

      logCommand('createFile', parentPath);
      const created = await fileService.createFile(connection, parentPath);
      if (created) {
        logResult('createFile', true, parentPath);
        fileTreeProvider.refreshFolder(connection.id, parentPath);
        // Open in editor immediately (VS Code "New File" UX).
        try {
          const stat = await connection.stat(created);
          await fileService.openRemoteFile(connection, stat);
        } catch (e) {
          log(`createFile: opened but stat failed: ${(e as Error).message}`);
        }
      } else {
        logResult('createFile', false, 'Cancelled or failed');
      }
    }),

    // Read-only Properties viewer: shells out via stat over the existing SSH
    // connection (NOT Node child_process) and shows the result in a modal
    // info message. Path is shell-quoted inside FileService.getRemoteProperties.
    vscode.commands.registerCommand('sshLite.showProperties', async (item?: FileTreeItem) => {
      if (!item) {
        return;
      }
      logCommand('showProperties', item.file.path);
      try {
        const text = await fileService.getRemoteProperties(item.connection, item.file);
        await vscode.window.showInformationMessage(text, {
          modal: true,
          detail: item.file.path,
        });
        logResult('showProperties', true, item.file.name);
      } catch (e) {
        const msg = (e as Error).message;
        vscode.window.showErrorMessage(unlinked(`Failed to read properties: ${msg}`));
        logResult('showProperties', false, msg);
      }
    }),

    vscode.commands.registerCommand('sshLite.renameRemote', async (item?: FileTreeItem) => {
      if (!item) {
        // Keybinding invocations (F2) pass no args — fall back to the tree selection (issue #10)
        item = resolveTreeSelection<unknown>(undefined, undefined, fileTreeView?.selection)
          .find((i) => i instanceof FileTreeItem) as FileTreeItem | undefined;
      }
      if (!item) {
        vscode.window.setStatusBarMessage('$(info) Select a file or folder in the SSH Lite explorer to rename', 3000);
        return;
      }

      logCommand('renameRemote', item.file.path);
      const newPath = await fileService.renameRemote(item.connection, item.file);
      if (newPath) {
        logResult('renameRemote', true, `${item.file.name} → ${newPath}`);
        const parentDir = item.file.path.substring(0, item.file.path.lastIndexOf('/'));
        fileTreeProvider.refreshFolder(item.connection.id, parentDir);
      } else {
        logResult('renameRemote', false, 'Cancelled or failed');
      }
    }),

    vscode.commands.registerCommand('sshLite.moveRemote', async (item?: FileTreeItem) => {
      if (!item) {
        return;
      }

      logCommand('moveRemote', item.file.path);
      const newPath = await fileService.moveRemote(item.connection, item.file);
      if (newPath) {
        logResult('moveRemote', true, `${item.file.path} → ${newPath}`);
        const oldParent = item.file.path.substring(0, item.file.path.lastIndexOf('/'));
        const newParent = newPath.substring(0, newPath.lastIndexOf('/'));
        fileTreeProvider.refreshFolder(item.connection.id, oldParent);
        if (oldParent !== newParent) {
          fileTreeProvider.refreshFolder(item.connection.id, newParent);
        }
      } else {
        logResult('moveRemote', false, 'Cancelled or failed');
      }
    }),

    vscode.commands.registerCommand('sshLite.refreshFiles', () => {
      fileTreeProvider.retryFailedLoads();
    }),

    // 3-state expand/collapse rotation: Expand All → First Level → Collapse All
    // State 0 = collapsed → expandAll → State 1
    // State 1 = fully expanded → expandFirstLevel → State 2
    // State 2 = first level → collapseAll → State 0

    // State 0 → 1: Expand all tree nodes recursively
    vscode.commands.registerCommand('sshLite.expandAll', async () => {
      // VS Code has no built-in "expand everything" command for contributed trees,
      // so this goes through TreeView.reveal (issue #16). In the file explorer only
      // folders that are already loaded are expanded: never crawl the server.
      const treeViews: ExpandableTreeView[] = [
        { view: hostTreeView, provider: hostTreeProvider },
        { view: fileTreeView, provider: fileTreeProvider, getLoadedFolders: () => fileTreeProvider.getLoadedFolders() },
        { view: activityTreeView, provider: activityTreeProvider },
        { view: portForwardTreeView, provider: portForwardTreeProvider },
      ];
      await expandAllInViews(treeViews);
      vscode.commands.executeCommand('setContext', 'sshLite.hosts.expandState', 1);
      vscode.commands.executeCommand('setContext', 'sshLite.fileExplorer.expandState', 1);
      vscode.commands.executeCommand('setContext', 'sshLite.activity.expandState', 1);
      vscode.commands.executeCommand('setContext', 'sshLite.portForwards.expandState', 1);
    }),

    // State 1 → 2: Collapse all, then expand only the first level (top items)
    vscode.commands.registerCommand('sshLite.expandFirstLevel', async () => {
      await collapseViews(SSH_LITE_TREE_VIEWS, (command) => vscode.commands.executeCommand(command));

      // Expand top-level items one level in each tree view
      const treeViews: ExpandableTreeView[] = [
        { view: hostTreeView, provider: hostTreeProvider },
        { view: fileTreeView, provider: fileTreeProvider },
        { view: activityTreeView, provider: activityTreeProvider },
        { view: portForwardTreeView, provider: portForwardTreeProvider },
      ];
      await expandFirstLevelInViews(treeViews);

      vscode.commands.executeCommand('setContext', 'sshLite.hosts.expandState', 2);
      vscode.commands.executeCommand('setContext', 'sshLite.fileExplorer.expandState', 2);
      vscode.commands.executeCommand('setContext', 'sshLite.activity.expandState', 2);
      vscode.commands.executeCommand('setContext', 'sshLite.portForwards.expandState', 2);
    }),

    // State 2 → 0: Collapse all tree nodes
    vscode.commands.registerCommand('sshLite.collapseAll', async () => {
      await collapseViews(SSH_LITE_TREE_VIEWS, (command) => vscode.commands.executeCommand(command));
      vscode.commands.executeCommand('setContext', 'sshLite.hosts.expandState', 0);
      vscode.commands.executeCommand('setContext', 'sshLite.fileExplorer.expandState', 0);
      vscode.commands.executeCommand('setContext', 'sshLite.activity.expandState', 0);
      vscode.commands.executeCommand('setContext', 'sshLite.portForwards.expandState', 0);
    }),

    // Filter files in tree view
    vscode.commands.registerCommand('sshLite.filterFiles', async () => {
      logCommand('filterFiles');
      const currentFilter = fileTreeProvider.getFilter();
      const input = await vscode.window.showInputBox({
        prompt: 'Enter filter pattern (plain text or glob: *.ts, config*)',
        placeHolder: 'Plain text or *.ts, *.json, config*, etc.',
        value: currentFilter,
        title: 'Filter Files',
      });

      if (input !== undefined) {
        fileTreeProvider.setFilter(input);
        if (input) {
          logResult('filterFiles', true, `Pattern: "${input}"`);
          vscode.window.setStatusBarMessage(`$(filter) Filter: ${input}`, 3000);
        } else {
          logResult('filterFiles', true, 'Filter cleared');
          vscode.window.setStatusBarMessage('$(filter) Filter cleared', 2000);
        }
      }
    }),

    // Clear filter
    vscode.commands.registerCommand('sshLite.clearFilter', () => {
      logCommand('clearFilter');
      fileTreeProvider.clearFilter();
      logResult('clearFilter', true);
      vscode.window.setStatusBarMessage('$(filter) Filter cleared', 2000);
    }),

    // Filter hosts in the Hosts panel
    vscode.commands.registerCommand('sshLite.filterHosts', async () => {
      logCommand('filterHosts');
      const currentFilter = hostTreeProvider.getFilter();
      const input = await vscode.window.showInputBox({
        prompt: 'Filter hosts by name, hostname, or username',
        placeHolder: 'server name, 10.0.0.*, admin, etc.',
        value: currentFilter,
        title: 'Filter Hosts',
      });

      if (input !== undefined) {
        hostTreeProvider.setFilter(input);
        if (input) {
          logResult('filterHosts', true, `Pattern: "${input}"`);
          vscode.commands.executeCommand('setContext', 'sshLite.hasHostFilter', true);
          vscode.window.setStatusBarMessage(`$(filter) Host filter: ${input}`, 3000);
        } else {
          logResult('filterHosts', true, 'Filter cleared');
          vscode.commands.executeCommand('setContext', 'sshLite.hasHostFilter', false);
          vscode.window.setStatusBarMessage('$(filter) Host filter cleared', 2000);
        }
      }
    }),

    // Clear host filter
    vscode.commands.registerCommand('sshLite.clearHostFilter', () => {
      logCommand('clearHostFilter');
      hostTreeProvider.clearFilter();
      logResult('clearHostFilter', true);
      vscode.commands.executeCommand('setContext', 'sshLite.hasHostFilter', false);
      vscode.window.setStatusBarMessage('$(filter) Host filter cleared', 2000);
    }),

    // Search server for current filter (user-triggered, LITE)
    vscode.commands.registerCommand('sshLite.searchServerForFilter', async () => {
      const currentFilter = fileTreeProvider.getFilter();
      if (!currentFilter) {
        vscode.window.showWarningMessage('Set a filter first, then search the server');
        return;
      }

      const connections = connectionManager.getAllConnections();
      if (connections.length === 0) {
        vscode.window.showWarningMessage('No active SSH connections');
        return;
      }

      logCommand('searchServerForFilter', `"${currentFilter}"`);
      vscode.window.setStatusBarMessage(`$(search~spin) Searching server for "${currentFilter}"...`, 30000);
      const result = await fileTreeProvider.searchServerForFilter();
      logResult('searchServerForFilter', true, `Found ${result.count} files${result.hitLimit ? ' (limit reached)' : ''}`);

      if (result.hitLimit) {
        const action = await vscode.window.showWarningMessage(
          `Found ${result.count} files (limit ${result.limit} reached). Results may be incomplete.`,
          'Increase Limit',
          'OK'
        );
        if (action === 'Increase Limit') {
          const config = vscode.workspace.getConfiguration('sshLite');
          const newLimit = await vscode.window.showInputBox({
            prompt: `Enter new filter limit (current: ${result.limit})`,
            value: String(result.limit * 2),
            validateInput: (value) => {
              const num = parseInt(value, 10);
              if (isNaN(num) || num < 100 || num > 10000) {
                return 'Please enter a number between 100 and 10000';
              }
              return null;
            },
          });
          if (newLimit) {
            const limit = parseInt(newLimit, 10);
            await config.update('filterMaxResults', limit, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(`Filter limit increased to ${limit}. Re-run the filter to see more results.`);
          }
        }
      } else {
        vscode.window.setStatusBarMessage(`$(search) Found ${result.count} files`, 3000);
      }
    }),

    // Show search panel
    vscode.commands.registerCommand('sshLite.showSearch', () => {
      const searchPanel = SearchPanel.getInstance();

      // Set callback for opening files from search results
      searchPanel.setOpenFileCallback(async (connectionId: string, remotePath: string, line?: number, searchQuery?: string, options?: SearchMatchOptions) => {
        const cbT0 = Date.now();
        setSearchJump(connectionId, remotePath, line, searchQuery, options);
        infoLog('search-open', 'callback-begin', { connectionId, remotePath, line });
        try {
          const connection = connectionManager.getConnection(connectionId);
          if (!connection) {
            infoLog('search-open', 'connection-missing', { connectionId });
            vscode.window.showErrorMessage('Connection not found');
            return;
          }

          // Stat the file first so openRemoteFile can route via the progressive-
          // download path for big files. Without this, size=0 bypasses both the
          // large-file (>=100MB) and progressive (>=1MB) thresholds, forcing a
          // synchronous-equivalent full-file readFile + Monaco applyEdit on the
          // entire content — heavy work that can freeze the renderer mid-search.
          let remoteFile;
          try {
            const tStat = Date.now();
            remoteFile = await connection.stat(remotePath);
            infoLog('search-open', 'stat-ok', { remotePath, size: remoteFile.size, durationMs: Date.now() - tStat });
          } catch (statErr) {
            // Fall back to size=0 if stat fails — at worst, behaviour matches pre-fix.
            infoLog('search-open', 'stat-failed-fallback', { remotePath, errorMessage: (statErr as Error).message });
            remoteFile = {
              name: remotePath.split('/').pop() || remotePath,
              path: remotePath,
              isDirectory: false,
              size: 0,
              modifiedTime: Date.now(),
              connectionId,
            };
          }

          infoLog('search-open', 'openRemoteFile-begin', { remotePath, size: remoteFile.size });
          await fileService.openRemoteFile(connection, remoteFile);
          infoLog('search-open', 'openRemoteFile-done', { remotePath, totalMs: Date.now() - cbT0 });

          jumpToSearchResult(fileService, connectionId, remotePath);
        } catch (err) {
          // Defensive: turn any throw into a logged + surfaced error rather than an
          // unhandled promise rejection, which some VS Code versions surface as an
          // "extension crashed" notification.
          infoLog('search-open', 'callback-error', {
            connectionId, remotePath,
            errorMessage: (err as Error).message,
            stack: (err as Error).stack?.slice(0, 1000),
            totalMs: Date.now() - cbT0,
          });
          vscode.window.showErrorMessage(unlinked(`SSH Lite: failed to open ${remotePath} — ${(err as Error).message}`));
        }
      });

      // Set connection resolver to avoid stale references after auto-reconnect
      searchPanel.setConnectionResolver((connectionId) => connectionManager.getConnection(connectionId));

      // Set auto-connect callback for cross-server search
      searchPanel.setAutoConnectCallback((hostConfig, credential) => connectForSearch(connectionManager, hostConfig, credential));

      // Set auto-disconnect callback for cleanup after search
      searchPanel.setAutoDisconnectCallback(async (connectionId) => {
        await connectionManager.disconnect(connectionId);
      });

      // Populate server list for cross-server search
      // First: the server list also reads the saved settings of each server from this context
      searchPanel.loadSortOrder(context);
      searchPanel.setServerList(buildServerSearchEntries(hostService, connectionManager, credentialService));

      // Legacy: add all connections' current paths as default scopes only if no scopes exist.
      // Skip FTP (no remote search) so an FTP scope can never reach the SSH-only
      // searchFiles path — mirrors the cross-server filter (buildServerSearchEntries).
      if (!searchPanel.hasScopes()) {
        const connections = connectionManager.getAllConnections();
        for (const conn of connections) {
          if (!hasCapability(conn, 'supportsSearch')) continue;
          searchPanel.addScope(fileTreeProvider.getCurrentPath(conn.id), conn);
        }
      }

      searchPanel.show();
      searchPanel.focusSearchInput();
    }),

    // Search in scope - add folder/file to search panel and focus
    vscode.commands.registerCommand('sshLite.searchInScope', async (item?: FileTreeItem | ConnectionTreeItem, items?: unknown[]) => {
      const searchPanel = SearchPanel.getInstance();

      // Set callback for opening files
      searchPanel.setOpenFileCallback(async (connectionId: string, remotePath: string, line?: number, searchQuery?: string, options?: SearchMatchOptions) => {
        const cbT0 = Date.now();
        setSearchJump(connectionId, remotePath, line, searchQuery, options);
        infoLog('search-open', 'callback-begin', { connectionId, remotePath, line, hasQuery: !!searchQuery });
        try {
          const connection = connectionManager.getConnection(connectionId);
          if (!connection) {
            infoLog('search-open', 'connection-missing', { connectionId });
            vscode.window.showErrorMessage('Connection not found');
            return;
          }

          // Register tab label so getLocalFilePath uses the right prefix
          if (connection.host.tabLabel) {
            fileService.registerConnectionTabLabel(connectionId, connection.host.tabLabel);
          }

          // Check if file is already open in VS Code (includes hidden tabs, not just visible)
          const localPath = fileService.getLocalFilePath(connectionId, remotePath);
          const existingDocument = vscode.workspace.textDocuments.find(
            (d) => d.uri.fsPath === localPath
          );

          // A document that stayed open after its server was disconnected has to be linked to it again
          if (existingDocument && fileService.getMappingForLocalPath(localPath)) {
            // File already open - just focus and jump to line (no reload needed)
            infoLog('search-open', 'existing-doc-show', { remotePath });
            await vscode.window.showTextDocument(existingDocument, { preview: false });
          } else {
            // Stat first so openRemoteFile can pick large-file / progressive paths
            // based on real size. Without this, size=0 forces a full-file readFile
            // + Monaco applyEdit on the entire content, which freezes the renderer
            // for multi-MB files (worst-case in active-search scenarios with broad
            // queries like 'a' where users may click anything in the result tree).
            let remoteFile;
            try {
              const tStat = Date.now();
              remoteFile = await connection.stat(remotePath);
              infoLog('search-open', 'stat-ok', { remotePath, size: remoteFile.size, durationMs: Date.now() - tStat });
            } catch (statErr) {
              infoLog('search-open', 'stat-failed-fallback', { remotePath, errorMessage: (statErr as Error).message });
              remoteFile = {
                name: remotePath.split('/').pop() || remotePath,
                path: remotePath,
                isDirectory: false,
                size: 0,
                modifiedTime: Date.now(),
                connectionId,
              };
            }

            infoLog('search-open', 'openRemoteFile-begin', { remotePath, size: remoteFile.size });
            await fileService.openRemoteFile(connection, remoteFile);
            infoLog('search-open', 'openRemoteFile-done', { remotePath, totalMs: Date.now() - cbT0 });
          }

          jumpToSearchResult(fileService, connectionId, remotePath);
        } catch (err) {
          // Defensive: turn any throw into a logged + surfaced error rather than an
          // unhandled promise rejection. The webview message handler does not catch
          // these, so without this wrapper a thrown readFile/applyEdit error becomes
          // an unhandled rejection that some VS Code versions surface as "extension
          // crashed" — matching the symptom users report when clicking heavy result
          // rows while a wide search ('a') is still streaming.
          infoLog('search-open', 'callback-error', {
            connectionId, remotePath,
            errorMessage: (err as Error).message,
            stack: (err as Error).stack?.slice(0, 1000),
            totalMs: Date.now() - cbT0,
          });
          vscode.window.showErrorMessage(unlinked(`SSH Lite: failed to open ${remotePath} — ${(err as Error).message}`));
        }
      });

      // Set connection resolver to avoid stale references after auto-reconnect
      searchPanel.setConnectionResolver((connectionId) => connectionManager.getConnection(connectionId));

      // Set auto-connect/disconnect callbacks for cross-server search
      searchPanel.setAutoConnectCallback((hostConfig, credential) => connectForSearch(connectionManager, hostConfig, credential));
      searchPanel.setAutoDisconnectCallback(async (connectionId) => {
        await connectionManager.disconnect(connectionId);
      });

      // Populate server list for cross-server search
      // First: the server list also reads the saved settings of each server from this context
      searchPanel.loadSortOrder(context);
      searchPanel.setServerList(buildServerSearchEntries(hostService, connectionManager, credentialService));

      // Add the selected scope (don't clear existing scopes to allow multiple).
      // Remote search needs find/grep over a shell; FTP has none, so never add an
      // FTP scope (it would crash the search worker on connection.searchFiles).
      const targets = resolveTreeSelection<unknown>(item, items, undefined)
        .filter((t): t is FileTreeItem | ConnectionTreeItem => t instanceof FileTreeItem || t instanceof ConnectionTreeItem);
      if (targets.length > 0) {
        const searchable = targets.filter((t) => hasCapability(t.connection, 'supportsSearch'));
        const refused = targets.find((t) => !searchable.includes(t));
        if (refused) {
          ensureCapability(refused.connection, 'supportsSearch'); // says why
        }
        if (searchable.length === 0) {
          return;
        }
        for (const target of searchable) {
          if (target instanceof ConnectionTreeItem) {
            searchPanel.addScope(fileTreeProvider.getCurrentPath(target.connection.id), target.connection);
          } else {
            // A file is a scope of its own: grep can search within a single file
            searchPanel.addScope(target.file.path, target.connection, !target.file.isDirectory);
          }
        }
      } else {
        // No item - add all SEARCHABLE connections' current paths (only if no scopes exist)
        if (!searchPanel.hasScopes()) {
          const connections = connectionManager.getAllConnections().filter((c) => hasCapability(c, 'supportsSearch'));
          for (const conn of connections) {
            searchPanel.addScope(fileTreeProvider.getCurrentPath(conn.id), conn);
          }
        }
      }

      searchPanel.show();
      searchPanel.focusSearchInput();
    }),

    // Cancel search - cancels all ongoing search processes
    vscode.commands.registerCommand('sshLite.cancelSearch', () => {
      const searchPanel = SearchPanel.getInstance();
      searchPanel.cancelSearch();
    }),

    // Activity commands
    vscode.commands.registerCommand('sshLite.cancelActivity', (item?: ActivityTreeItem) => {
      if (item && item.activity) {
        activityService.cancelActivity(item.activity.id);
        vscode.window.setStatusBarMessage(`$(stop) Cancelled: ${item.activity.description}`, 2000);
      }
    }),

    vscode.commands.registerCommand('sshLite.cancelAllActivities', () => {
      const runningCount = activityService.getRunningActivities().length;
      if (runningCount === 0) {
        vscode.window.setStatusBarMessage('$(check) No running activities to cancel', 2000);
        return;
      }
      activityService.cancelAll();
      vscode.window.setStatusBarMessage(`$(stop) Cancelled ${runningCount} activities`, 2000);
    }),

    vscode.commands.registerCommand('sshLite.cancelServerActivities', (item?: ServerGroupTreeItem) => {
      if (item && item.connectionId) {
        const activities = activityService.getActivitiesForConnection(item.connectionId)
          .filter(a => a.status === 'running');
        if (activities.length === 0) {
          vscode.window.setStatusBarMessage(`$(check) No running activities for ${item.serverName}`, 2000);
          return;
        }
        activityService.cancelAllForConnection(item.connectionId);
        vscode.window.setStatusBarMessage(`$(stop) Cancelled ${activities.length} activities for ${item.serverName}`, 2000);
      }
    }),

    vscode.commands.registerCommand('sshLite.clearActivities', async () => {
      await handleClearActivities(activityService);
    }),

    vscode.commands.registerCommand('sshLite.toggleActivityGrouping', () => {
      const currentMode = activityTreeProvider.getGroupingMode();
      const newMode = currentMode === 'server' ? 'type' : 'server';
      activityTreeProvider.setGroupingMode(newMode);
      vscode.window.setStatusBarMessage(`$(list-tree) Grouping by ${newMode}`, 2000);
    }),

    // Index a folder's filenames into a client-side snapshot (instant local
    // filename search afterward; works on any server incl. busybox).
    vscode.commands.registerCommand('sshLite.indexFolder', async (item?: FileTreeItem | ConnectionTreeItem) => {
      const target = await resolveFolderTreeTarget(item, fileTreeProvider, 'Select a folder to index');
      if (!target) return;
      const { connection, basePath, displayName } = target;
      if (connection.state !== ConnectionState.Connected) {
        vscode.window.showWarningMessage('Connect to the server before indexing.');
        return;
      }
      // The snapshot index is built with a remote find (searchFiles), which FTP lacks.
      if (!ensureCapability(connection, 'supportsSearch', 'Filename indexing')) {
        return;
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: unlinked(`Indexing "${displayName}" for fast filename search…`), cancellable: true },
        async (_progress, token) => {
          const ac = new AbortController();
          token.onCancellationRequested(() => ac.abort());
          try {
            const result = await FilenameIndexService.getInstance().buildIndex(connection, basePath, ac.signal);
            if ('refused' in result) {
              if (result.refused === 'aborted') {
                return; // user cancelled — no message
              } else if (result.refused === 'too-large') {
                vscode.window.showWarningMessage(
                  unlinked(`"${displayName}" has more than ${result.limit.toLocaleString()} entries — not indexed (a partial index would silently miss files). Index a smaller folder, or raise sshLite.filenameIndexMaxEntries.`),
                );
              } else {
                vscode.window.showWarningMessage('Filename index storage is unavailable.');
              }
              return;
            }
            vscode.window.showInformationMessage(
              unlinked(`Indexed ${result.count.toLocaleString()} entries in "${displayName}". To use it, turn on ⚡ in the filename search. It is a snapshot, so rebuild it after large changes.`),
            );
          } catch (err) {
            vscode.window.showErrorMessage(unlinked(`Indexing failed: ${(err as Error).message}`));
          }
        },
      );
    }),

    vscode.commands.registerCommand('sshLite.filterFileNames', async (item?: FileTreeItem | ConnectionTreeItem) => {
      const target = await resolveFolderTreeTarget(item, fileTreeProvider, 'Select a folder to filter');
      if (!target) return;
      const { connection, basePath, displayName } = target;

      // QuickPick with pattern input + filter mode selection below
      interface FilterModeItem extends vscode.QuickPickItem { value: FilterMode }
      const filterResult = await new Promise<{ pattern: string; mode: FilterMode } | undefined>((resolve) => {
        const qp = vscode.window.createQuickPick<FilterModeItem>();
        qp.title = `Filter by name in ${displayName}`;
        qp.placeholder = '*.ts, config*, etc.';
        const modeItems: FilterModeItem[] = [
          { label: '$(file) Files only', value: 'files', description: 'Filter files, show all folders', alwaysShow: true },
          { label: '$(folder) Folders only', value: 'folders', description: 'Filter folders, show all files', alwaysShow: true },
          { label: '$(files) Both', value: 'both', description: 'Filter files and folders', alwaysShow: true },
        ];
        qp.items = modeItems;
        const defaultItem = modeItems.find(m => m.value === lastFilterMode) || modeItems[0];
        qp.activeItems = [defaultItem];
        qp.canSelectMany = false;
        // Track user's explicit mode selection (VS Code resets activeItems on typing)
        let selectedMode: FilterModeItem = defaultItem;
        qp.onDidChangeActive((items) => {
          if (items.length > 0) selectedMode = items[0];
        });
        qp.onDidChangeValue(() => {
          // Restore user's selection after VS Code resets it
          qp.activeItems = [selectedMode];
        });
        qp.onDidAccept(() => {
          const pattern = qp.value.trim();
          if (pattern) {
            lastFilterMode = selectedMode.value;
            resolve({ pattern, mode: selectedMode.value });
          }
          qp.dispose();
        });
        qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
        qp.show();
      });

      if (filterResult) {
        const result = await fileTreeProvider.setFilenameFilter(filterResult.pattern, basePath, connection, filterResult.mode);
        // Rebuild decoration provider state BEFORE any dialogs so colors apply immediately
        fileDecorationProvider.rebuildFilterState(fileTreeProvider.getFilenameFilterState());
        vscode.commands.executeCommand('setContext', 'sshLite.hasFilenameFilter', true);
        const modeLabel = filterResult.mode === 'files' ? '' : ` (${filterResult.mode})`;
        vscode.window.setStatusBarMessage(`$(filter) Filtering: ${filterResult.pattern}${modeLabel} in ${displayName}`, 0);

        if (result?.hitLimit) {
          const action = await vscode.window.showWarningMessage(
            unlinked(`Found ${result.count} ${modeLabel || 'files'} matching "${filterResult.pattern}" — limit of ${result.limit} reached. Results may be incomplete.`),
            'Increase Limit',
            'OK'
          );
          if (action === 'Increase Limit') {
            const input = await vscode.window.showInputBox({
              prompt: 'New maximum number of filter results',
              value: String(result.limit),
              validateInput: v => (isNaN(Number(v)) || Number(v) < 1 ? 'Enter a positive number' : null),
            });
            if (input) {
              await vscode.workspace.getConfiguration('sshLite').update(
                'filterMaxResults',
                Number(input),
                vscode.ConfigurationTarget.Global
              );
            }
          }
        }
      }
    }),

    // Clear filename filter (can be triggered from tree view navigation bar or folder inline icon)
    // Supports selective clearing: folder item clears just that filter, otherwise clears all
    vscode.commands.registerCommand('sshLite.clearFilenameFilter', (item?: FileTreeItem) => {
      if (item instanceof FileTreeItem && item.isFiltered) {
        // Clear specific folder's filter
        fileTreeProvider.clearFilenameFilter(`${item.connection.id}:${item.file.path}`);
        fileDecorationProvider.clearFilteredFolder(item.connection.id, item.file.path);
      } else {
        // Clear all filters
        fileTreeProvider.clearFilenameFilter();
        fileDecorationProvider.clearFilteredFolder();
      }
      // Update context key based on remaining filters
      if (!fileTreeProvider.hasFilenameFilter()) {
        vscode.commands.executeCommand('setContext', 'sshLite.hasFilenameFilter', false);
      }
      vscode.window.setStatusBarMessage('$(filter) Filter cleared', 2000);
    }),

    // Reveal search result in file tree
    vscode.commands.registerCommand('sshLite.revealSearchResultInTree', async (result?: { path: string; connectionId: string }) => {
      if (!result || !result.path || !result.connectionId) {
        vscode.window.showWarningMessage('No search result selected');
        return;
      }

      const connection = connectionManager.getConnection(result.connectionId);
      if (!connection) {
        vscode.window.showErrorMessage('Connection not found');
        return;
      }

      // Navigate to parent folder and reveal the file.
      // revealFile() awaits internally until VS Code has the item in its tree model,
      // so reveal() can be called immediately after without a fixed-delay workaround.
      const revealActivityId2 = activityService.startActivity(
        'reveal', result.connectionId, connection.host.name, `Revealing ${result.path}`
      );
      await showFileTree();
      const treeItem = await fileTreeProvider.revealFile(result.connectionId, result.path);
      if (treeItem && fileTreeView) {
        try {
          await fileTreeView.reveal(treeItem, { select: true, focus: true, expand: true });
          activityService.completeActivity(revealActivityId2, treeItem.file.name);
          vscode.window.setStatusBarMessage(`$(target) Revealed ${treeItem.file.name} in tree`, 3000);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          activityService.failActivity(revealActivityId2, msg);
          vscode.window.showWarningMessage(
            unlinked(`Could not reveal ${result.path} in tree: ${msg}`)
          );
        }
      } else {
        activityService.failActivity(revealActivityId2, 'File not found in tree');
        vscode.window.showWarningMessage(
          unlinked(`Could not reveal ${result.path} — file may have been removed or the directory is not accessible.`)
        );
      }
    }),

    // Cancel preloading operations
    vscode.commands.registerCommand('sshLite.cancelPreloading', () => {
      const dirStatus = fileTreeProvider.getPreloadStatus();
      const fileStatus = fileService.getPreloadStatus();

      if (dirStatus.active > 0 || dirStatus.queued > 0 || fileStatus.active > 0) {
        fileTreeProvider.cancelPreloading();
        fileService.cancelPreloading();
        preloadStatusBar.hide();
        vscode.window.setStatusBarMessage('$(x) Preloading cancelled', 3000);
      } else {
        vscode.window.setStatusBarMessage('$(info) No preloading in progress', 2000);
      }
    }),

    // Reveal current file in tree
    vscode.commands.registerCommand('sshLite.revealInTree', async () => {
      const activeEditor = vscode.window.activeTextEditor;
      if (!activeEditor) {
        vscode.window.showInformationMessage('No file is currently open');
        return;
      }

      const uri = activeEditor.document.uri;
      let mapping: { connectionId: string; remotePath: string } | undefined;

      // 1. Check for progressive preview files (ssh-lite-preview:// scheme)
      if (uri.scheme === PROGRESSIVE_PREVIEW_SCHEME) {
        const parsed = parsePreviewUri(uri);
        if (parsed) {
          mapping = { connectionId: parsed.connectionId, remotePath: parsed.remotePath };
          log(`revealInTree: Parsed progressive preview URI - connectionId=${mapping.connectionId}, remotePath=${mapping.remotePath}`);
        }
      }

      if (!mapping) {
        const localPath = normalizeLocalPath(uri.fsPath);
        log(`revealInTree: localPath=${localPath}`);

        // 2. Try to get mapping from FileService (completed downloads)
        mapping = fileService.getMappingForLocalPath(localPath);

        // 3. Check active downloads (files still loading)
        if (!mapping) {
          mapping = fileService.getActiveDownloadInfo(localPath);
          if (mapping) {
            log(`revealInTree: Found active download - connectionId=${mapping.connectionId}, remotePath=${mapping.remotePath}`);
          }
        }

        // 4. Fallback: try to extract from temp path structure
        if (!mapping) {
          const tempDir = fileService.getTempDir();
          if (localPath.startsWith(tempDir)) {
            const relativePath = localPath.substring(tempDir.length);
            // Split by path separator and get connectionId (first segment after tempDir)
            const segments = relativePath.split(/[/\\]/).filter(s => s.length > 0);
            if (segments.length >= 2) {
              const connectionId = segments[0];
              const remotePath = '/' + segments.slice(1).join('/');
              log(`revealInTree: Extracted from path - connectionId=${connectionId}, remotePath=${remotePath}`);

              // Verify connection exists
              const connection = connectionManager.getConnection(connectionId);
              if (connection) {
                mapping = { connectionId, remotePath };
              }
            }
          }
        }
      }

      if (!mapping) {
        log(`revealInTree: No mapping found for ${uri.toString()}`);
        vscode.window.showInformationMessage('Current file is not a remote SSH file');
        return;
      }

      log(`revealInTree: Found mapping - connectionId=${mapping.connectionId}, remotePath=${mapping.remotePath}`);

      const revealConn = connectionManager.getConnection(mapping.connectionId);
      const revealServerName = revealConn?.host.name ?? mapping.connectionId;

      // Navigate to parent folder and reveal the file.
      // revealFile() awaits internally until VS Code has the item in its tree model.
      const revealActivityId3 = activityService.startActivity(
        'reveal', mapping.connectionId, revealServerName, `Revealing ${mapping.remotePath}`
      );
      await showFileTree();
      const treeItem = await fileTreeProvider.revealFile(mapping.connectionId, mapping.remotePath);
      if (treeItem && fileTreeView) {
        try {
          await fileTreeView.reveal(treeItem, { select: true, focus: true, expand: true });
          activityService.completeActivity(revealActivityId3, treeItem.file.name);
          vscode.window.setStatusBarMessage(`$(target) Revealed ${treeItem.file.name} in tree`, 3000);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          activityService.failActivity(revealActivityId3, msg);
          vscode.window.showWarningMessage(
            unlinked(`Could not reveal ${mapping.remotePath} in tree: ${msg}`)
          );
        }
      } else {
        activityService.failActivity(revealActivityId3, 'File not found in tree');
        vscode.window.showWarningMessage(
          unlinked(`Could not reveal ${mapping.remotePath} — file may have been removed or the directory is not accessible.`)
        );
      }
    }),

    // Refresh individual file or folder
    vscode.commands.registerCommand('sshLite.refreshItem', async (item?: FileTreeItem) => {
      if (!item) {
        return;
      }

      if (item.file.isDirectory) {
        // For folders, refresh just that folder's contents in the tree
        fileTreeProvider.refreshFolder(item.connection.id, item.file.path);
      } else {
        // For files, re-download and refresh if the file is currently open
        await fileService.refreshOpenFile(item.connection, item.file.path);
      }
    }),

    // Open terminal at specific path (for files/folders in file tree)
    vscode.commands.registerCommand('sshLite.openTerminalHere', async (item?: FileTreeItem | ConnectionTreeItem) => {
      if (!item) {
        return;
      }

      let connection: SSHConnection;
      let targetPath: string;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
        targetPath = fileTreeProvider.getCurrentPath(connection.id);
      } else if (item instanceof FileTreeItem) {
        connection = item.connection;
        // If it's a file, cd to its parent directory
        targetPath = item.file.isDirectory ? item.file.path : path.posix.dirname(item.file.path);
      } else {
        return;
      }

      if (!ensureCapability(connection, 'supportsShell')) {
        return;
      }

      logCommand('openTerminalHere', targetPath);
      try {
        const shell = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Waiting for a free channel to open terminal...',
            cancellable: false,
          },
          () => commandGuard.openShell(
            connection,
            { term: terminalService.getTermType() },
            { env: terminalService.buildShellEnv() }
          )
        );
        const terminal = await terminalService.createTerminal(connection, shell);
        if (terminal) {
          const command = cdCommand(targetPath, connection.isWindowsServer);
          if (command) {
            terminal.sendText(command);
          }
          logResult('openTerminalHere', true, command);
        }
      } catch (error) {
        const { ChannelTimeoutError } = await import('./services/ChannelSemaphore');
        if (error instanceof ChannelTimeoutError) {
          vscode.window.showErrorMessage(
            'Failed to open terminal: all SSH channels are busy (30s timeout). Stop a search or wait and try again.'
          );
          return;
        }
        throw error;
      }
    }),

    // Terminal commands
    vscode.commands.registerCommand('sshLite.openTerminal', async (item?: ServerTreeItem | ConnectionTreeItem) => {
      let connection: SSHConnection | undefined;

      if (item instanceof ConnectionTreeItem) {
        // From file explorer
        connection = item.connection;
      } else if (item instanceof ServerTreeItem) {
        // From server tree - find first connected user
        for (const host of item.hosts) {
          connection = connectionManager.getConnection(host.id);
          if (connection) break;
        }
      }

      if (!connection) {
        // If no item provided, show quick pick for connected hosts
        const connections = connectionManager.getAllConnections();
        if (connections.length === 0) {
          vscode.window.showWarningMessage('No active SSH connections');
          return;
        }

        const selected = await vscode.window.showQuickPick(
          connections.map((c) => ({
            label: c.host.name,
            description: `${c.host.username}@${c.host.host}`,
            connection: c,
          })),
          {
            placeHolder: 'Select connection for terminal',
            ignoreFocusOut: true,
          }
        );

        if (!selected) {
          return;
        }

        connection = selected.connection;
      }

      if (!ensureCapability(connection, 'supportsShell')) {
        return;
      }

      logCommand('openTerminal', connection.host.name);
      try {
        const shell = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Waiting for a free channel to open terminal...',
            cancellable: false,
          },
          () => commandGuard.openShell(
            connection,
            { term: terminalService.getTermType() },
            { env: terminalService.buildShellEnv() }
          )
        );
        const terminal = await terminalService.createTerminal(connection, shell);
        if (terminal) {
          logResult('openTerminal', true, connection.host.name);
        }
      } catch (error) {
        const { ChannelTimeoutError } = await import('./services/ChannelSemaphore');
        if (error instanceof ChannelTimeoutError) {
          vscode.window.showErrorMessage(
            'Failed to open terminal: all SSH channels are busy (30s timeout). Stop a search or wait and try again.'
          );
          return;
        }
        throw error;
      }
    }),

    // Port forward commands
    vscode.commands.registerCommand('sshLite.forwardPort', async () => {
      logCommand('forwardPort');
      await portForwardService.promptForwardPort();
    }),

    vscode.commands.registerCommand('sshLite.stopForward', async (item?: PortForwardTreeItem) => {
      if (!item) {
        return;
      }

      logCommand('stopForward', `${item.forward.localPort} -> ${item.forward.remoteHost}:${item.forward.remotePort}`);
      await portForwardService.stopForward(item.forward);
      logResult('stopForward', true);
    }),

    vscode.commands.registerCommand('sshLite.activateSavedForward', async (item?: SavedForwardTreeItem) => {
      if (!item) {
        return;
      }

      logCommand('activateSavedForward', `${item.rule.localPort} -> ${item.rule.remoteHost}:${item.rule.remotePort}`);
      await portForwardService.activateSavedForward(item.hostId, item.rule.id);
      logResult('activateSavedForward', true);
    }),

    vscode.commands.registerCommand('sshLite.deleteSavedForward', async (item?: SavedForwardTreeItem) => {
      if (!item) {
        return;
      }

      logCommand('deleteSavedForward', `rule ${item.rule.id}`);
      const deleted = await handleDeleteSavedForward(item, portForwardService);
      logResult('deleteSavedForward', deleted);
    }),

    // Audit log commands
    vscode.commands.registerCommand('sshLite.showAuditLog', () => {
      auditService.showLog();
    }),

    vscode.commands.registerCommand('sshLite.exportAuditLog', async () => {
      try {
        const exportPath = await auditService.exportLogs();
        vscode.window.showInformationMessage(unlinked(`Audit log exported to ${exportPath}`));
      } catch (error) {
        if ((error as Error).message !== 'No export path selected') {
          vscode.window.showErrorMessage(unlinked(`Failed to export audit log: ${(error as Error).message}`));
        }
      }
    }),

    vscode.commands.registerCommand('sshLite.clearAuditLog', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Clear all audit logs?',
        { modal: true },
        'Clear'
      );

      if (confirm === 'Clear') {
        try {
          auditService.clearLogs();
        } catch (error) {
          vscode.window.showErrorMessage(unlinked(`Failed to clear the audit log: ${(error as Error).message}`));
          return;
        }
        vscode.window.setStatusBarMessage('$(check) Audit log cleared', 3000);
      }
    }),

    // Monitor commands
    vscode.commands.registerCommand('sshLite.monitor', async (item?: ServerTreeItem | ConnectionTreeItem) => {
      let connection: SSHConnection | undefined;
      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof ServerTreeItem) {
        // Find first connected user for this server
        for (const host of item.hosts) {
          connection = connectionManager.getConnection(host.id);
          if (connection) break;
        }
      }
      if (!connection) {
        connection = await selectConnection(connectionManager, 'supportsExec');
      }

      if (!connection) {
        vscode.window.showWarningMessage('No active connection selected');
        return;
      }

      if (!ensureCapability(connection, 'supportsExec')) {
        return;
      }

      SearchPanel.getInstance().keepConnection(connection.id);
      await showMonitorQuickPick(connection);
    }),

    vscode.commands.registerCommand('sshLite.quickStatus', async (item?: ServerTreeItem | ConnectionTreeItem) => {
      let connection: SSHConnection | undefined;
      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof ServerTreeItem) {
        for (const host of item.hosts) {
          connection = connectionManager.getConnection(host.id);
          if (connection) break;
        }
      }
      if (!connection) {
        connection = await selectConnection(connectionManager, 'supportsExec');
      }

      if (!connection) {
        vscode.window.showWarningMessage('No active connection selected');
        return;
      }

      if (!ensureCapability(connection, 'supportsExec')) {
        return;
      }

      SearchPanel.getInstance().keepConnection(connection.id);
      await monitorService.quickStatus(connection);
    }),

    vscode.commands.registerCommand('sshLite.diagnoseSlowness', async (item?: ServerTreeItem | ConnectionTreeItem) => {
      let connection: SSHConnection | undefined;
      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof ServerTreeItem) {
        for (const host of item.hosts) {
          connection = connectionManager.getConnection(host.id);
          if (connection) break;
        }
      }
      if (!connection) {
        connection = await selectConnection(connectionManager, 'supportsExec');
      }

      if (!connection) {
        vscode.window.showWarningMessage('No active connection selected');
        return;
      }

      if (!ensureCapability(connection, 'supportsExec')) {
        return;
      }

      SearchPanel.getInstance().keepConnection(connection.id);
      await monitorService.diagnoseSlowness(connection);
    }),

    // Clear all credentials for a server
    vscode.commands.registerCommand('sshLite.clearCredentials', async (item?: ServerTreeItem) => {
      if (!item) {
        vscode.window.showWarningMessage('Select a server first');
        return;
      }

      const confirm = await vscode.window.showWarningMessage(
        unlinked(`Clear all saved passwords for ${item.primaryHost.name}? Users, key files and pinned folders stay.`),
        'Clear All'
      );

      if (confirm === 'Clear All') {
        // Clear credentials for all users on this server
        const kept = await clearServerSecrets(item.hosts);
        hostTreeProvider.refresh();
        vscode.window.setStatusBarMessage('$(check) All passwords cleared', 3000);
        if (kept.length > 0) {
          void vscode.window.showInformationMessage(unlinked(`The password of ${kept.join(', ')} stays: other servers use this proxy too.`));
        }
      }
    }),

    // Add credential/user command - handles ServerTreeItem from new tree structure
    vscode.commands.registerCommand('sshLite.addCredential', async (serverItem?: ServerTreeItem) => {
      log(`addCredential: called with serverItem=${serverItem ? serverItem.serverKey : 'undefined'}`);
      if (!serverItem) {
        vscode.window.showWarningMessage('Select a server first');
        return;
      }

      // Get server info from the first host
      const templateHost = serverItem.primaryHost;
      const { host, port, connectionType, secure } = templateHost;
      const isFtp = connectionType === 'ftp';

      // Ask for username
      const username = (await vscode.window.showInputBox({
        prompt: `Enter username for ${host}`,
        placeHolder: 'e.g., root, admin, ubuntu',
        ignoreFocusOut: true,
      }))?.trim();

      if (!username) return;

      // Check if this username already exists for this server
      const existingHost = serverItem.hosts.find(h => h.username === username);
      if (existingHost) {
        vscode.window.showWarningMessage(unlinked(`User "${username}" already exists for this server`));
        return;
      }

      // Ask which authentication method to use (FTP knows only passwords)
      const authChoice = isFtp ? { id: 'password' as const } : await vscode.window.showQuickPick(
        [
          { label: 'Password', description: 'Authenticate with a password', id: 'password' as const },
          { label: 'Private Key (PEM)', description: 'Authenticate with an SSH private key file', id: 'privateKey' as const },
        ],
        { placeHolder: `Authentication method for ${username}@${host}`, ignoreFocusOut: true }
      );
      if (!authChoice) return;

      let credentialValue = '';
      let privateKeyPath: string | undefined;

      if (authChoice.id === 'password') {
        const password = await vscode.window.showInputBox({
          prompt: `Enter password for ${username}@${host}`,
          password: true,
          ignoreFocusOut: true,
        });
        if (!password) return;
        credentialValue = password;
      } else {
        const keyInfo = await promptPrivateKeyAuth({
          promptLabel: `Path to private key for ${username}@${host}`,
        });
        if (!keyInfo) return;
        privateKeyPath = keyInfo.privateKeyPath;
        credentialValue = keyInfo.passphrase;
      }

      // Create a new saved host with this username. Only attach
      // `privateKeyPath` when we actually have one so password-only hosts
      // don't persist a null field.
      const route = routeFields(templateHost);
      const newHostId = buildHostId({ host, port, username, connectionType, ...route });
      const newHost: IHostConfig = {
        id: newHostId,
        name: templateHost.name, // Use same display name as the server
        host: host,
        port: port,
        username: username,
        source: 'saved',
        tabLabel: templateHost.tabLabel,
        ...(isFtp ? { connectionType, secure } : route),
        ...(privateKeyPath ? { privateKeyPath } : {}),
      };

      log(`addCredential: Adding new user "${username}" for server ${serverItem.serverKey} (auth=${authChoice.id})`);
      try {
        // Save the host (must await to ensure it's persisted before tree refresh)
        await hostService.saveHost(newHost);
        log(`addCredential: Host saved to settings`);

        const credLabel = authChoice.id === 'privateKey' ? 'SSH Key' : 'Default';
        const cred = await saveNewCredential(
          newHostId,
          credLabel,
          authChoice.id,
          credentialValue,
          privateKeyPath
        );
        log(`addCredential: Success - created host ${newHostId} with credential ${cred.id}`);

        hostTreeProvider.refresh();
        vscode.window.setStatusBarMessage(`$(check) User "${username}" added`, 3000);
      } catch (error) {
        log(`addCredential: Error - ${(error as Error).message}`);
        vscode.window.showErrorMessage(unlinked(`Failed to add user: ${(error as Error).message}`));
      }
    }),

    // Save password for existing user credential
    vscode.commands.registerCommand('sshLite.savePassword', async (item?: UserCredentialTreeItem) => {
      if (!item) {
        vscode.window.showWarningMessage('Select a user first');
        return;
      }

      const hostConfig = item.hostConfig;
      // What is stored for a key account is the passphrase of its key, not the login password
      const isKey = item.credential?.type === 'privateKey';

      // Ask for password
      const password = await vscode.window.showInputBox({
        prompt: isKey
          ? `Enter the passphrase for the private key ${item.credential?.privateKeyPath} (${hostConfig.username}@${hostConfig.host})`
          : `Enter password for ${hostConfig.username}@${hostConfig.host}`,
        password: true,
        ignoreFocusOut: true,
      });

      if (!password) return;

      log(`savePassword: Saving password for ${hostConfig.username}@${hostConfig.host}`);
      try {
        if (item.credential) {
          // Update existing credential
          await credentialService.updateCredentialPassword(hostConfig.id, item.credential.id, password);
        } else {
          // Create new credential
          await credentialService.addCredential(hostConfig.id, 'Default', 'password', password);
        }
        hostTreeProvider.refresh();
        vscode.window.setStatusBarMessage(`$(check) ${isKey ? 'Passphrase' : 'Password'} saved for ${hostConfig.username}`, 3000);
      } catch (error) {
        log(`savePassword: Error - ${(error as Error).message}`);
        vscode.window.showErrorMessage(unlinked(`Failed to save password: ${(error as Error).message}`));
      }
    }),

    // Connect with specific credential
    vscode.commands.registerCommand('sshLite.connectWithCredential', async (target?: IHostConfig | UserCredentialTreeItem, targetCredential?: SavedCredential | null) => {
      // A click passes the host and the credential; the right-click menu passes the tree item
      const hostConfig = target instanceof UserCredentialTreeItem ? target.hostConfig : target;
      const credential = target instanceof UserCredentialTreeItem ? target.credential : targetCredential;
      if (!hostConfig) {
        log(`connectWithCredential: called with no hostConfig`);
        vscode.window.showWarningMessage('Invalid host selection');
        return;
      }

      // Log full host config for debugging connection issues
      log(`connectWithCredential: hostConfig=${JSON.stringify({ id: hostConfig.id, name: hostConfig.name, host: hostConfig.host, port: hostConfig.port, username: hostConfig.username, source: hostConfig.source })}, credential=${credential ? credential.label : 'none'}`);

      // Validate host config before attempting connection
      if (!hostConfig.host || !hostConfig.username) {
        const missing = [!hostConfig.host && 'hostname', !hostConfig.username && 'username'].filter(Boolean).join(', ');
        log(`connectWithCredential: Invalid host config - missing ${missing}`);
        vscode.window.showErrorMessage(unlinked(`Invalid host configuration: missing ${missing}. Please remove and re-add this host.`));
        return;
      }

      // If no credential, decide which auth method to collect. When the host
      // already has a `privateKeyPath` (from saved config or ~/.ssh/config
      // IdentityFile), default to key-based auth so passwordless PEM files
      // work on first connect. Otherwise prompt for a password.
      let effectiveCredential = credential;
      if (!effectiveCredential) {
        if (hostConfig.privateKeyPath && !hostConfig.privateKeyPaths) {
          const expanded = expandPath(hostConfig.privateKeyPath);
          if (!fs.existsSync(expanded)) {
            vscode.window.showErrorMessage(
              unlinked(`Private key not found: ${hostConfig.privateKeyPath}. Update the host's Identity File or remove it to use password auth.`)
            );
            return;
          }
          // Only ask for a passphrase when the key is ACTUALLY encrypted. An
          // unencrypted key (the common case) must connect with NO prompt at
          // all — popping "leave empty if the key has no passphrase" on every
          // connect was a UX wart. If we cannot read/parse the key to decide,
          // err on the side of asking rather than silently failing the connect.
          let passphrase: string | undefined = '';
          let keyEncrypted = false;
          try {
            keyEncrypted = isPrivateKeyEncrypted(fs.readFileSync(expanded));
          } catch (e) {
            log(`Could not inspect key "${hostConfig.privateKeyPath}" for encryption (${(e as Error).message}); will prompt for a passphrase to be safe`);
            keyEncrypted = true;
          }
          if (keyEncrypted) {
            passphrase = await askLoginInput({
              prompt: `Passphrase for ${hostConfig.privateKeyPath}`,
              password: true,
              ignoreFocusOut: true,
            });
            if (passphrase === undefined) return; // user cancelled
          }

          // Reuse an existing privateKey credential for the same path instead
          // of stacking duplicates if the user cancelled a previous attempt.
          const existing = credentialService
            .listCredentials(hostConfig.id)
            .find((c) => c.type === 'privateKey' && c.privateKeyPath === hostConfig.privateKeyPath);

          try {
            if (existing) {
              if (passphrase) {
                await credentialService.updateCredentialPassword(hostConfig.id, existing.id, passphrase);
              }
              effectiveCredential = existing;
            } else {
              effectiveCredential = await credentialService.addCredential(
                hostConfig.id,
                'SSH Key',
                'privateKey',
                passphrase,
                hostConfig.privateKeyPath
              );
            }
            hostTreeProvider.refresh();
          } catch (error) {
            log(`Failed to save key credential: ${(error as Error).message}`);
            effectiveCredential = {
              id: 'temp',
              label: 'Temporary',
              type: 'privateKey',
              privateKeyPath: hostConfig.privateKeyPath,
            };
            if (passphrase) {
              credentialService.setSessionCredential(hostConfig.id, 'temp', passphrase);
            }
          }
        } else if (hostConfig.anonymous || (hostConfig.connectionType !== 'ftp' && (hostConfig.privateKeyPaths || hasAgentOrDefaultKey()))) {
          // Nothing to ask first: anonymous FTP has no password, and an SSH agent, a default key or
          // one of the several keys of the host may be all the server needs. If it is not, the login itself asks for the password.
          log(`connectWithCredential: no saved credential, trying ${hostConfig.anonymous ? 'anonymous login' : 'the SSH agent or the keys'}`);
        } else {
          const password = await askLoginInput({
            prompt: `Enter password for ${[`${hostConfig.username}@${hostConfig.host}`, describeRoute(hostConfig)].filter(Boolean).join(' ')}`,
            password: true,
            ignoreFocusOut: true,
          });

          if (!password) return;

          // Save the credential for next time
          try {
            effectiveCredential = await credentialService.addCredential(hostConfig.id, 'Default', 'password', password);
            hostTreeProvider.refresh();
          } catch (error) {
            log(`Failed to save credential: ${(error as Error).message}`);
            // Continue anyway with a temporary credential object
            effectiveCredential = {
              id: 'temp',
              label: 'Temporary',
              type: 'password',
            };
            // Store in session only
            credentialService.setSessionCredential(hostConfig.id, 'temp', password);
          }
        }
      }

      try {
        log(`Connecting to ${hostConfig.name} with credential "${effectiveCredential?.label ?? 'none'}"...`);
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: unlinked(`Connecting to ${hostConfig.name}...`),
            cancellable: false,
          },
          async () => {
            if (effectiveCredential) {
              SearchPanel.getInstance().keepConnection(hostConfig.id);
              await connectionManager.connectWithCredential(hostConfig, effectiveCredential);
            } else {
              SearchPanel.getInstance().keepConnection(hostConfig.id);
              await connectionManager.connect(hostConfig);
              hostTreeProvider.refresh(); // a password entered during the login is now saved
            }
          }
        );

        log(`Connected to ${hostConfig.name}`);
        // Auto-dismiss connection success (non-blocking UX)
        vscode.window.setStatusBarMessage(`$(check) Connected to ${hostConfig.name}`, 3000);
      } catch (error) {
        log(`Connection failed for ${hostConfig.username}@${hostConfig.host}:${hostConfig.port}: ${(error as Error).message}`);
        if ((error as SSHError).code === 'CANCELLED') return; // the user stopped it
        const errMsg = (error as Error).message;
        // A failed login to a jump host or proxy is no reason to ask for the password of this server
        const ofThisServer = !isRouteError(error);
        const isAuthError = ofThisServer && (errMsg.includes('authentication') || errMsg.includes('password') || errMsg.includes('Permission denied') || errMsg.includes('All configured authentication methods failed') || errMsg.includes('Invalid username'));
        // A wrong/empty/missing passphrase shows up as a client-side
        // "Cannot parse privateKey: ..." error that contains none of the
        // server-auth keywords above, so isAuthError misses it. Detect it
        // explicitly so the key branch can show a clear "incorrect passphrase"
        // notice with a re-enter option instead of an opaque generic failure.
        const isPassphraseError = ofThisServer && effectiveCredential?.type === 'privateKey' && isKeyPassphraseError(errMsg);

        if (isAuthError && effectiveCredential?.type === 'password') {
          // Authentication failed - offer to retry with new password
          const action = await vscode.window.showErrorMessage(
            unlinked(`Connection failed: ${errMsg}`),
            'Enter New Password',
            'Cancel'
          );

          if (action === 'Enter New Password') {
            // Prompt for new password
            const newPassword = await askLoginInput({
              prompt: `Enter password for ${[`${hostConfig.username}@${hostConfig.host}`, describeRoute(hostConfig)].filter(Boolean).join(' ')}`,
              password: true,
              ignoreFocusOut: true,
            });

            if (newPassword) {
              try {
                // Update the credential with new password
                await credentialService.updateCredentialPassword(hostConfig.id, effectiveCredential.id, newPassword);
                log(`Updated password for credential "${effectiveCredential.label}"`);

                // Retry connection with updated credential
                const updatedCredential = { ...effectiveCredential };
                await vscode.window.withProgress(
                  {
                    location: vscode.ProgressLocation.Notification,
                    title: unlinked(`Reconnecting to ${hostConfig.name}...`),
                    cancellable: false,
                  },
                  async () => {
                    SearchPanel.getInstance().keepConnection(hostConfig!.id);
                    await connectionManager.connectWithCredential(hostConfig!, updatedCredential);
                  }
                );

                log(`Connected to ${hostConfig.name}`);
                vscode.window.setStatusBarMessage(`$(check) Connected to ${hostConfig.name}`, 3000);
                hostTreeProvider.refresh();
              } catch (retryError) {
                log(`Retry connection failed: ${(retryError as Error).message}`);
                vscode.window.showErrorMessage(unlinked(`Connection failed: ${(retryError as Error).message}. Verify your password.`));
              }
            }
          }
        } else if (effectiveCredential?.type === 'privateKey' && (isAuthError || isPassphraseError)) {
          // Passphrase-protected key with the wrong (or stale) passphrase, or a
          // server-side key rejection — offer to re-enter and retry. For the
          // passphrase case show a clear, specific notice instead of the raw
          // "Cannot parse privateKey: ..." text.
          const keyLabel = effectiveCredential.privateKeyPath ?? 'private key';
          const headline = isPassphraseError
            ? `Incorrect passphrase for private key "${keyLabel}". The passphrase you entered could not decrypt the key.`
            : `Connection failed: ${errMsg}`;
          const action = await vscode.window.showErrorMessage(
            unlinked(headline),
            'Re-enter Passphrase',
            'Cancel'
          );

          if (action === 'Re-enter Passphrase') {
            const newPassphrase = await askLoginInput({
              prompt: `Re-enter passphrase for ${keyLabel}`,
              password: true,
              ignoreFocusOut: true,
            });

            if (newPassphrase !== undefined) {
              try {
                // `updateCredentialPassword` is a misnomer — it writes to the
                // same secret slot that `getCredentialSecret` reads the
                // passphrase from.
                await credentialService.updateCredentialPassword(hostConfig.id, effectiveCredential.id, newPassphrase);
                log(`Updated passphrase for credential "${effectiveCredential.label}"`);

                const updatedCredential = { ...effectiveCredential };
                await vscode.window.withProgress(
                  {
                    location: vscode.ProgressLocation.Notification,
                    title: unlinked(`Reconnecting to ${hostConfig.name}...`),
                    cancellable: false,
                  },
                  async () => {
                    SearchPanel.getInstance().keepConnection(hostConfig!.id);
                    await connectionManager.connectWithCredential(hostConfig!, updatedCredential);
                  }
                );

                log(`Connected to ${hostConfig.name}`);
                vscode.window.setStatusBarMessage(`$(check) Connected to ${hostConfig.name}`, 3000);
                hostTreeProvider.refresh();
              } catch (retryError) {
                const retryMsg = (retryError as Error).message;
                log(`Retry connection failed: ${retryMsg}`);
                vscode.window.showErrorMessage(
                  unlinked(isKeyPassphraseError(retryMsg)
                    ? `Still an incorrect passphrase for private key "${keyLabel}". Please check it and try connecting again.`
                    : `Connection failed: ${retryMsg}. Verify the key passphrase.`)
                );
              }
            }
          }
        } else {
          // Non-auth error or non-password credential
          let suggestion = '';
          if (errMsg.includes('ECONNREFUSED') || errMsg.includes('ETIMEDOUT')) {
            suggestion = ' Check if the server is running and the port is correct.';
          } else if (isAuthError) {
            suggestion = ' Verify your username and password/key.';
          } else if (errMsg.includes('ENOTFOUND') || errMsg.includes('getaddrinfo')) {
            suggestion = ' Check the hostname - it may be misspelled or unreachable.';
          }
          vscode.window.showErrorMessage(unlinked(`Connection failed: ${errMsg}${suggestion}`));
        }
      }
    }),

    // Delete credential command (removes user entry + saved password)
    vscode.commands.registerCommand('sshLite.deleteCredential', async (item?: UserCredentialTreeItem) => {
      if (!item) {
        log('deleteCredential: No item provided');
        vscode.window.showWarningMessage('Select a user to remove');
        return;
      }

      const { hostConfig } = item;
      const source = hostConfig.source === 'ssh-config' ? '~/.ssh/config' : 'saved hosts';
      log(`deleteCredential: Removing user "${hostConfig.username}" from ${source} (hostId: ${hostConfig.id})`);

      // Confirm with user - mention which source will be modified
      const confirmMsg = hostConfig.source === 'ssh-config'
        ? `Remove "${hostConfig.name}" (${hostConfig.username}) from ~/.ssh/config?`
        : `Remove user "${hostConfig.username}" from saved hosts?`;
      // The same account can also be in the SSH config, or there under a second name: then it stays listed
      const staysListed = hostService.isInSSHConfig(
        hostConfig.id,
        hostConfig.source === 'ssh-config' ? hostConfig.name : undefined
      );
      const leaving = staysListed ? [] : [hostConfig];
      const confirm = await vscode.window.showWarningMessage(
        confirmMsg + removalConsequences(leaving) + lostRoutes([hostConfig]),
        { modal: true },
        'Remove'
      );
      if (confirm !== 'Remove') return;

      try {
        await disconnectAccounts(leaving);

        // Remove the host entry from its source
        if (hostConfig.source === 'ssh-config') {
          await hostService.removeHostFromSSHConfig(hostConfig.name);
        } else {
          await hostService.removeHost(hostConfig.id);
        }
        await forgetRemovedAccounts([hostConfig]);

        hostTreeProvider.refresh();
        vscode.window.setStatusBarMessage(`$(check) Removed user "${hostConfig.username}"`, 3000);
        log('deleteCredential: Success');
      } catch (error) {
        log(`deleteCredential: Error - ${(error as Error).message}`);
        vscode.window.showErrorMessage(unlinked(`Failed to remove user: ${(error as Error).message}`));
      }
    }),

    // Clear all temp files command
    vscode.commands.registerCommand('sshLite.clearAllTempFiles', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Clear all temporary files for all servers?',
        { modal: true },
        'Clear All'
      );

      if (confirm === 'Clear All') {
        fileService.showTempFilesCleared(await fileService.clearTempFilesForConnection());
      }
    }),

    // Open temp files folder
    vscode.commands.registerCommand('sshLite.openTempFolder', async () => {
      const tempDir = fileService.getTempDir();
      const uri = vscode.Uri.file(tempDir);
      await vscode.env.openExternal(uri);
    }),

    // --- Support SSH Lite (secondary links, surfaced by the Support webview view) ---
    // Report a Bug → GitHub issues
    vscode.commands.registerCommand('sshLite.reportIssue', async () => {
      infoLog('support', 'cmd', { cmd: 'reportIssue' });
      await vscode.env.openExternal(vscode.Uri.parse('https://github.com/trantung95/SSHLite/issues'));
    }),

    // Star on GitHub → repo
    vscode.commands.registerCommand('sshLite.starGithub', async () => {
      infoLog('support', 'cmd', { cmd: 'starGithub' });
      await vscode.env.openExternal(vscode.Uri.parse('https://github.com/trantung95/SSHLite'));
    }),

    // Rate on Marketplace → review tab deep link
    vscode.commands.registerCommand('sshLite.rateMarketplace', async () => {
      infoLog('support', 'cmd', { cmd: 'rateMarketplace' });
      await vscode.env.openExternal(
        vscode.Uri.parse('https://marketplace.visualstudio.com/items?itemName=hybr8.ssh-lite&ssr=false#review-details')
      );
    }),

    // Donate (keep this project independent) → opens the "Send me a Bánh Mì"
    // animation webview, which shows QR + addresses (all from donate/donateInfo.ts,
    // mirrored by README). Fully offline — copy happens via the panel.
    vscode.commands.registerCommand('sshLite.donate', () => {
      infoLog('support', 'cmd', { cmd: 'donate' });
      DonatePanel.show(context.extensionUri);
    }),

    // Share Extension → copy the Marketplace link
    vscode.commands.registerCommand('sshLite.shareExtension', async () => {
      infoLog('support', 'cmd', { cmd: 'shareExtension' });
      await vscode.env.clipboard.writeText('https://marketplace.visualstudio.com/items?itemName=hybr8.ssh-lite');
      vscode.window.showInformationMessage('SSH Lite Marketplace link copied to clipboard — share away! 🔗');
    }),

    // Clear cache (factory reset except credentials)
    vscode.commands.registerCommand('sshLite.clearCache', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Clear all cache data? This will reset:\n- Directory cache\n- Folder history\n- Temp files\n- Backup history\n\nCredentials will NOT be affected.',
        { modal: true },
        'Clear Cache'
      );

      if (confirm === 'Clear Cache') {
        // Clear directory cache
        fileTreeProvider.clearCache();

        // Clear folder history
        await folderHistoryService.clearAllHistory();

        // Clear all temp files and backup history
        const temp = await fileService.clearTempFilesForConnection();
        fileService.showTempFilesCleared(temp);
        fileService.clearBackupHistory();

        // Refresh tree views
        fileTreeProvider.refresh();
        hostTreeProvider.refresh();

        vscode.window.setStatusBarMessage(
          `$(check) Cache cleared: ${temp.cleared} temp file(s) removed`, 5000
        );
      }
    }),

    // Pin folder to credential (from file tree context menu)
    vscode.commands.registerCommand('sshLite.pinFolder', async (item?: FileTreeItem) => {
      if (!item || !item.file.isDirectory) {
        vscode.window.showWarningMessage('Select a folder to pin');
        return;
      }

      const connection = item.connection;
      const remotePath = item.file.path;

      // Use host config ID
      const hostId = connection.host.id;

      // Use the credential from the connection (no need to ask user - connection already knows)
      const connectionCredential = connection.credential;
      if (!connectionCredential) {
        vscode.window.showWarningMessage('No credential associated with this connection');
        return;
      }

      // Ask for a name for this pinned folder using createInputBox for button support
      const name = await new Promise<string | undefined>((resolve) => {
        const inputBox = vscode.window.createInputBox();
        inputBox.prompt = 'Name for pinned folder';
        inputBox.value = item.file.name;
        inputBox.placeholder = 'e.g., Logs, Config, Projects';
        inputBox.ignoreFocusOut = true;

        // Add Save button (checkmark icon)
        const saveButton: vscode.QuickInputButton = {
          iconPath: new vscode.ThemeIcon('check'),
          tooltip: 'Save',
        };
        inputBox.buttons = [saveButton];

        inputBox.onDidAccept(() => {
          resolve(inputBox.value);
          inputBox.dispose();
        });

        inputBox.onDidTriggerButton((button) => {
          if (button === saveButton) {
            resolve(inputBox.value);
            inputBox.dispose();
          }
        });

        inputBox.onDidHide(() => {
          resolve(undefined);
          inputBox.dispose();
        });

        inputBox.show();
      });

      if (!name) return;

      await credentialService.addPinnedFolder(
        hostId,
        connectionCredential.id,
        name,
        remotePath
      );

      hostTreeProvider.refresh();
      vscode.window.setStatusBarMessage(`$(check) Pinned "${name}" to ${connectionCredential.label}`, 3000);
    }),

    // Connect to pinned folder
    vscode.commands.registerCommand('sshLite.connectToPinnedFolder', async (
      hostConfig?: IHostConfig,
      credential?: SavedCredential,
      pinnedFolder?: PinnedFolder
    ) => {
      if (!hostConfig || !credential || !pinnedFolder) {
        vscode.window.showWarningMessage('Invalid pinned folder selection');
        return;
      }

      try {
        log(`Connecting to ${hostConfig.name} and navigating to ${pinnedFolder.remotePath}...`);
        let connection: SSHConnection | undefined;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: unlinked(`Connecting to ${hostConfig.name}...`),
            cancellable: false,
          },
          async () => {
            SearchPanel.getInstance().keepConnection(hostConfig!.id);
            connection = await connectionManager.connectWithCredential(hostConfig!, credential!);
          }
        );

        // Navigate to the pinned folder using the returned connection
        if (connection) {
          fileTreeProvider.setCurrentPath(connection.id, pinnedFolder.remotePath);
        }

        log(`Connected to ${hostConfig.name} at ${pinnedFolder.remotePath}`);
        vscode.window.setStatusBarMessage(`$(check) Connected to ${hostConfig.name}`, 3000);
      } catch (error) {
        log(`Connection failed: ${(error as Error).message}`);
        if ((error as SSHError).code === 'CANCELLED') return; // the user stopped it
        const errMsg = (error as Error).message;
        let suggestion = '';
        if (errMsg.includes('ECONNREFUSED') || errMsg.includes('ETIMEDOUT')) {
          suggestion = ' Check if the server is running and the port is correct.';
        } else if (errMsg.includes('authentication') || errMsg.includes('password') || errMsg.includes('Permission denied')) {
          suggestion = ' Verify your username and password/key.';
        } else if (errMsg.includes('ENOTFOUND') || errMsg.includes('getaddrinfo')) {
          suggestion = ' Check the hostname - it may be misspelled or unreachable.';
        }
        vscode.window.showErrorMessage(unlinked(`Connection failed: ${errMsg}${suggestion}`));
      }
    }),

    // Delete pinned folder
    vscode.commands.registerCommand('sshLite.deletePinnedFolder', async (item?: PinnedFolderTreeItem) => {
      if (!item) {
        return;
      }

      const confirm = await vscode.window.showWarningMessage(
        unlinked(`Remove pinned folder "${item.pinnedFolder.name}"?`),
        'Remove'
      );

      if (confirm === 'Remove') {
        await credentialService.deletePinnedFolder(
          item.hostConfig.id,
          item.credential.id,
          item.pinnedFolder.id
        );
        hostTreeProvider.refresh();
        vscode.window.setStatusBarMessage('$(check) Pinned folder removed', 3000);
      }
    }),

    // Rename pinned folder
    vscode.commands.registerCommand('sshLite.renamePinnedFolder', async (item?: PinnedFolderTreeItem) => {
      if (!item) {
        return;
      }

      const newName = await vscode.window.showInputBox({
        prompt: 'Enter new name for this pinned folder',
        value: item.pinnedFolder.name,
        ignoreFocusOut: true,
      });

      if (!newName || newName === item.pinnedFolder.name) return;

      await credentialService.renamePinnedFolder(
        item.hostConfig.id,
        item.credential.id,
        item.pinnedFolder.id,
        newName
      );
      hostTreeProvider.refresh();
      vscode.window.setStatusBarMessage(`$(check) Renamed to "${newName}"`, 3000);
    }),

    // Clear temp files for specific server
    vscode.commands.registerCommand('sshLite.clearTempFilesForConnection', async (item?: ServerTreeItem | ConnectionTreeItem) => {
      let targets: SSHConnection[] = [];

      if (item instanceof ConnectionTreeItem) {
        // From file explorer
        targets = [item.connection];
      } else if (item instanceof ServerTreeItem) {
        // From server tree - all connected users
        targets = item.hosts
          .map((host) => connectionManager.getConnection(host.id))
          .filter((c): c is SSHConnection => c !== undefined);
      }

      if (targets.length === 0) {
        // Show quick pick for connected hosts
        const connections = connectionManager.getAllConnections();
        if (connections.length === 0) {
          vscode.window.showWarningMessage('No active connections');
          return;
        }

        const selected = await vscode.window.showQuickPick(
          connections.map((c) => ({
            label: c.host.name,
            description: `${c.host.username}@${c.host.host}`,
            connection: c,
          })),
          {
            placeHolder: 'Select server to clear temp files',
            ignoreFocusOut: true,
          }
        );

        if (!selected) return;

        fileService.showTempFilesCleared(await fileService.clearTempFilesForConnection(selected.connection.id));
        return;
      }

      const confirm = await vscode.window.showWarningMessage(
        unlinked(`Clear all temporary files for ${targets[0].host.name} (${targets.map((c) => c.host.username).join(', ')})?`),
        'Clear'
      );

      if (confirm === 'Clear') {
        const results = [];
        for (const target of targets) {
          results.push(await fileService.clearTempFilesForConnection(target.id));
        }
        fileService.showTempFilesCleared({
          cleared: results.reduce((sum, r) => sum + r.cleared, 0),
          kept: results.flatMap((r) => r.kept),
        });
      }
    }),

    // Revert file to previous version
    vscode.commands.registerCommand('sshLite.revertFile', async (item?: FileTreeItem) => {
      if (!item || item.file.isDirectory) {
        vscode.window.showWarningMessage('Select a file to revert');
        return;
      }

      await fileService.showRevertPicker(item.connection, item.file.path);
    }),

    // Show file backup history
    vscode.commands.registerCommand('sshLite.showFileBackups', async (item?: FileTreeItem) => {
      if (!item || item.file.isDirectory) {
        vscode.window.showWarningMessage('Select a file to view backups');
        return;
      }

      const backups = fileService.getBackupHistory(item.connection.id, item.file.path);

      if (backups.length === 0) {
        vscode.window.showInformationMessage(unlinked(`No backups available for ${item.file.name}. Backups are created when you edit and save files.`));
        return;
      }

      await fileService.showRevertPicker(item.connection, item.file.path);
    }),

    // Show server-side backup history
    vscode.commands.registerCommand('sshLite.showServerBackups', async (item?: FileTreeItem) => {
      if (!item || item.file.isDirectory) {
        vscode.window.showWarningMessage('Select a file to view server backups');
        return;
      }

      await fileService.showServerBackupPicker(item.connection, item.file.path);
    }),

    // Show changes (diff between server backup and current file)
    vscode.commands.registerCommand('sshLite.showChanges', async (item?: FileTreeItem) => {
      if (!item || item.file.isDirectory) {
        vscode.window.showWarningMessage('Select a file to view changes');
        return;
      }

      await fileService.showChanges(item.connection, item.file.path);
    }),

    // Show combined backup logs (local + server)
    vscode.commands.registerCommand('sshLite.showBackupLogs', async (item?: FileTreeItem) => {
      if (!item || item.file.isDirectory) {
        vscode.window.showWarningMessage('Select a file to view backup logs');
        return;
      }

      await fileService.showBackupLogs(item.connection, item.file.path);
    }),

    // Show all backups UI for a connection
    vscode.commands.registerCommand('sshLite.showAllBackups', async (connection?: SSHConnection | ServerTreeItem | ConnectionTreeItem) => {
      let conn: SSHConnection | undefined;

      if (connection instanceof SSHConnection) {
        conn = connection;
      } else if (connection instanceof ConnectionTreeItem) {
        conn = connection.connection;
      } else if (connection instanceof ServerTreeItem) {
        conn = await fileService.pickBackupAccount(connection.hosts);
      } else {
        // Server-side backups need a shell; don't offer FTP connections in the picker.
        conn = await selectConnection(connectionManager, 'supportsServerBackup');
      }

      if (!conn) {
        vscode.window.showWarningMessage('No active connection selected');
        return;
      }

      await fileService.showAllBackups(conn);
    }),

    // Open server backup folder
    vscode.commands.registerCommand('sshLite.openServerBackupFolder', async (item?: ServerTreeItem | ConnectionTreeItem) => {
      let connection: SSHConnection | undefined;

      if (item instanceof ConnectionTreeItem) {
        connection = item.connection;
      } else if (item instanceof ServerTreeItem) {
        connection = await fileService.pickBackupAccount(item.hosts);
      } else {
        // Server-side backups need a shell; don't offer FTP connections in the picker.
        connection = await selectConnection(connectionManager, 'supportsServerBackup');
      }

      if (!connection) {
        vscode.window.showWarningMessage('No active connection selected');
        return;
      }

      await fileService.openServerBackupFolder(connection);
    }),

    // Clear server backups for a connection
    vscode.commands.registerCommand('sshLite.clearServerBackups', async () => {
      const connections = connectionManager.getAllConnections();
      if (connections.length === 0) {
        vscode.window.showWarningMessage('No active connections');
        return;
      }

      let connection: SSHConnection | undefined;

      if (connections.length === 1) {
        connection = connections[0];
      } else {
        const selected = await vscode.window.showQuickPick(
          connections.map((c) => ({
            label: c.host.name,
            description: `${c.host.username}@${c.host.host}`,
            connection: c,
          })),
          { placeHolder: 'Select server to clear backups' }
        );
        connection = selected?.connection;
      }

      if (!connection) return;

      const confirm = await vscode.window.showWarningMessage(
        `Clear all server backups of ${connection.host.username} on ${connection.host.name}?`,
        { modal: true },
        'Clear'
      );

      if (confirm === 'Clear') {
        try {
          const count = await fileService.clearServerBackups(connection);
          vscode.window.setStatusBarMessage(`$(check) Cleared ${count} server backup(s)`, 3000);
        } catch (error) {
          vscode.window.showErrorMessage(
            unlinked(`Failed to clear the server backups of ${connection.host.username} on ${connection.host.name}: ${(error as Error).message}`)
          );
        }
      }
    }),
  ];

  // Register all disposables. Tree views are filtered out if registration failed
  // (see safeStep wrappers around createTreeView at activate-start).
  const treeViewDisposables: vscode.Disposable[] = [];
  if (hostTreeView)        treeViewDisposables.push(hostTreeView);
  if (fileTreeView)        treeViewDisposables.push(fileTreeView);
  if (portForwardTreeView) treeViewDisposables.push(portForwardTreeView);
  if (activityTreeView)    treeViewDisposables.push(activityTreeView);
  context.subscriptions.push(
    outputChannel,
    ...treeViewDisposables,
    hostTreeProvider,
    fileTreeProvider,
    portForwardTreeProvider,
    activityTreeProvider,
    ...commands
  );

  context.subscriptions.push(
    ...registerGroupCommands({
      refresh: () => hostTreeProvider.refresh(),
      getSelection: () => hostTreeView?.selection ?? [],
      currentFolder: (connectionId) => fileTreeProvider.getCurrentPath(connectionId),
    }),
    ...registerProgramImportCommands()
  );

  // Register SSH Tools commands (phases 3-5: process viewer, service manager, env,
  // cron, snippets, batch, script runner, key manager, diff)
  context.subscriptions.push(
    ...registerSshToolsCommands({
      onPicked: (connectionId) => SearchPanel.getInstance().keepConnection(connectionId),
      log: (event, detail) => logCommand(event, detail),
      logResult,
      envProvider,
      cronProvider,
      outputChannel,
    })
  );

  context.subscriptions.push(
    ...registerFileActionCommands({ tree: fileTreeProvider, selection: () => fileTreeView?.selection, log: logCommand })
  );

  // Register connection import / export / sync commands (issue #11)
  context.subscriptions.push(
    ...registerConnectionSyncCommands({
      extensionVersion: context.extension?.packageJSON?.version ?? '0.0.0',
    })
  );

  // Set initial context
  vscode.commands.executeCommand('setContext', 'sshLite.hasConnections', false);

  // Cancel downloads when document/tab is closed
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((document) => {
      // Check if there's an active download for this document and cancel it
      const cancelled = progressiveDownloadManager.cancelDownloadByUri(document.uri);
      if (cancelled) {
        logResult('cancelDownload', true, `Tab closed: ${document.uri.fsPath || document.uri.toString()}`);
      }
    })
  );

  // Auto-reconnect if there are open remote files from previous session
  // Check periodically until connected or timeout (2 minutes)
  let autoReconnectRunning = false;
  let autoReconnectStopped = false;

  const stopAutoReconnect = () => {
    autoReconnectStopped = true;
    clearInterval(autoReconnectInterval);
  };

  const autoReconnectInterval = setInterval(async () => {
    // Guard against concurrent execution and already stopped
    if (autoReconnectRunning || autoReconnectStopped) {
      return;
    }

    autoReconnectRunning = true;
    try {
      await autoReconnectFromOpenFiles(
        fileService,
        connectionManager,
        hostService,
        credentialService,
        hostTreeProvider,
        fileTreeProvider,
        stopAutoReconnect // Stop checking once prompted
      );
    } finally {
      autoReconnectRunning = false;
    }
  }, 2000);

  // Stop auto-reconnect checks after 2 minutes
  const autoReconnectLimit = setTimeout(stopAutoReconnect, 120000);

  // Also clear both timers when extension deactivates
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(autoReconnectLimit);
      stopAutoReconnect();
    },
  });

  // Activation hardening (v0.8.11): if any safeStep recorded a failure, surface
  // it once to the user so they know which feature is degraded + a structured
  // log of every successful and failed step. The output channel is the single
  // place to look for activation diagnostics — see SSH Lite Output channel.
  if (_activateFailures.length > 0) {
    vscode.window.showErrorMessage(
      unlinked(`SSH Lite: ${_activateFailures.length} init step(s) failed: ${_activateFailures.join(', ')}. ` +
      `Some features may be unavailable. See Output → SSH Lite for details.`)
    );
  }
  infoLog('lifecycle', 'activate/complete', {
    failedSteps: _activateFailures.length,
    failedNames: [..._activateFailures],
  });

  // Defensive fallback (v0.8.17): if SSH Lite were ever placed on the workspace
  // extension host inside a Remote-SSH session, file dialogs would browse the
  // remote filesystem — not the user's local machine — breaking both downloads
  // and uploads. Since v1.0.5 the manifest declares extensionKind ["ui"] only,
  // so VS Code can no longer place it there and this branch effectively never
  // fires; it is kept as insurance. Surface a one-time hint so the user can
  // re-install in local, and tell FileService so the upload command can warn at
  // the point of action (v0.8.18).
  const onRemoteWorkspaceHost = isOnRemoteWorkspaceHost(context);
  safeStep('remote-ssh-host-flag', () =>
    fileService.setRemoteWorkspaceHost(onRemoteWorkspaceHost),
  );
  safeStep('remote-ssh-hint', () => maybeShowRemoteSshHint(context));

  log('SSH Lite extension activated');
}

/**
 * True when this extension instance runs on the VS Code *workspace* (remote)
 * extension host while connected over Remote-SSH. In that placement every file
 * dialog (showOpenDialog / showSaveDialog) browses the remote server, not the
 * user's local machine — so both downloads and uploads target the wrong host.
 */
function isOnRemoteWorkspaceHost(context: vscode.ExtensionContext): boolean {
  return (
    vscode.env.remoteName === 'ssh-remote' &&
    context.extension?.extensionKind === vscode.ExtensionKind.Workspace
  );
}

/**
 * One-time hint: when SSH Lite runs on the workspace extension host inside a
 * Remote-SSH session, file dialogs browse the remote server's filesystem — so
 * downloads land on the remote and uploads can only pick remote files. The user
 * almost certainly meant to install on local. Wired so the user can dismiss
 * permanently via `sshLite.suppressLocalInstallHint`.
 */
function maybeShowRemoteSshHint(context: vscode.ExtensionContext): void {
  if (!isOnRemoteWorkspaceHost(context)) return;

  infoLog('lifecycle', 'activate/workspace-host-on-remote-ssh', {
    remoteName: vscode.env.remoteName,
    extensionKind: 'Workspace',
  });

  const suppressed = vscode.workspace
    .getConfiguration('sshLite')
    .get<boolean>('suppressLocalInstallHint', false);
  if (suppressed) return;

  void vscode.window
    .showInformationMessage(
      "SSH Lite is running on the remote host, so file dialogs browse the remote server's filesystem — not your local machine. Downloads land on the remote, and uploads can only pick remote files. To work with files on your own machine, click 'Install in Local' for SSH Lite in the Extensions sidebar.",
      'Open Extensions',
      "Don't show again",
    )
    .then((choice) => {
      if (choice === 'Open Extensions') {
        void vscode.commands.executeCommand('workbench.view.extensions');
      } else if (choice === "Don't show again") {
        void vscode.workspace
          .getConfiguration('sshLite')
          .update(
            'suppressLocalInstallHint',
            true,
            vscode.ConfigurationTarget.Global,
          );
      }
    });
}

/**
 * Auto-reconnect to servers if there are open remote files from previous session
 */
async function autoReconnectFromOpenFiles(
  fileService: FileService,
  connectionManager: ConnectionManager,
  hostService: HostService,
  credentialService: CredentialService,
  hostTreeProvider: HostTreeProvider,
  fileTreeProvider: FileTreeProvider,
  onPrompted?: () => void
): Promise<void> {
  const tempDir = fileService.getTempDir();

  // Find all open text documents that are remote files (in temp directory)
  // Check both workspace.textDocuments and visible editors for better coverage
  const remoteDocuments = vscode.workspace.textDocuments.filter((doc) => {
    const fp = normalizeLocalPath(doc.uri.fsPath);
    return doc.uri.scheme === 'file' && fp.startsWith(tempDir);
  });

  // Also check tab groups for restored tabs that might not be in textDocuments yet
  const tabPaths = new Set<string>();
  for (const tabGroup of vscode.window.tabGroups.all) {
    for (const tab of tabGroup.tabs) {
      if (tab.input instanceof vscode.TabInputText) {
        const fp = normalizeLocalPath(tab.input.uri.fsPath);
        if (tab.input.uri.scheme === 'file' && fp.startsWith(tempDir)) {
          tabPaths.add(fp);
        }
      }
    }
  }

  // Combine both sources
  const allRemotePaths = new Set<string>();
  for (const doc of remoteDocuments) {
    allRemotePaths.add(normalizeLocalPath(doc.uri.fsPath));
  }
  for (const path of tabPaths) {
    allRemotePaths.add(path);
  }

  if (allRemotePaths.size === 0) {
    return;
  }

  // Extract unique connection IDs from open remote files
  const connectionIdsToReconnect = new Set<string>();
  for (const filePath of allRemotePaths) {
    const relativePath = filePath.substring(tempDir.length);
    const segments = relativePath.split(/[/\\]/).filter((s) => s.length > 0);
    if (segments.length >= 2) {
      const connectionId = segments[0];
      // Only add if not already connected
      if (!connectionManager.getConnection(connectionId)) {
        connectionIdsToReconnect.add(connectionId);
      }
    }
  }

  if (connectionIdsToReconnect.size === 0) {
    return;
  }

  // Find hosts for these connection IDs
  const hostsToReconnect: IHostConfig[] = [];
  const allHosts = hostService.getAllHosts();
  for (const connectionId of connectionIdsToReconnect) {
    const host = allHosts.find((h) => h.id === connectionId);
    if (host) {
      hostsToReconnect.push(host);
    }
  }

  if (hostsToReconnect.length === 0) {
    return;
  }

  // Stop interval checks once we're about to prompt
  onPrompted?.();

  // Prompt user to reconnect
  const hostNames = hostsToReconnect.map((h) => h.name).join(', ');
  const message = hostsToReconnect.length === 1
    ? `Remote files from "${hostNames}" are open. Reconnect?`
    : `Remote files from ${hostsToReconnect.length} servers are open (${hostNames}). Reconnect?`;

  const action = await vscode.window.showInformationMessage(
    unlinked(message),
    'Reconnect',
    'Reconnect All',
    'Dismiss'
  );

  if (action === 'Dismiss' || !action) {
    return;
  }

  // Reconnect to servers
  const hostsToConnect = action === 'Reconnect All' ? hostsToReconnect : [hostsToReconnect[0]];

  for (const hostConfig of hostsToConnect) {
    try {
      // Try to find a saved credential for automatic reconnection
      const credentials = credentialService.listCredentials(hostConfig.id);

      if (credentials.length === 1) {
        // Auto-connect with single credential
        log(`Auto-reconnecting to ${hostConfig.name} with saved credential...`);
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: unlinked(`Reconnecting to ${hostConfig.name}...`),
            cancellable: false,
          },
          async () => {
            SearchPanel.getInstance().keepConnection(hostConfig.id);
            await connectionManager.connectWithCredential(hostConfig, credentials[0]);
          }
        );
        vscode.window.setStatusBarMessage(`$(check) Reconnected to ${hostConfig.name}`, 3000);
      } else if (credentials.length > 1) {
        // Multiple credentials - let user choose
        const selected = await vscode.window.showQuickPick(
          credentials.map((c) => ({
            label: c.label,
            description: c.type === 'password' ? 'Password' : 'Private Key',
            credential: c,
          })),
          {
            placeHolder: `Select credential for ${hostConfig.name}`,
            ignoreFocusOut: true,
          }
        );

        if (selected) {
          log(`Reconnecting to ${hostConfig.name} with credential "${selected.credential.label}"...`);
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: unlinked(`Reconnecting to ${hostConfig.name}...`),
              cancellable: false,
            },
            async () => {
              SearchPanel.getInstance().keepConnection(hostConfig.id);
              await connectionManager.connectWithCredential(hostConfig, selected.credential);
            }
          );
          vscode.window.setStatusBarMessage(`$(check) Reconnected to ${hostConfig.name}`, 3000);
        }
      } else {
        // No saved credentials - use standard connect flow
        log(`Reconnecting to ${hostConfig.name}...`);
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: unlinked(`Reconnecting to ${hostConfig.name}...`),
            cancellable: false,
          },
          async () => {
            SearchPanel.getInstance().keepConnection(hostConfig.id);
            await connectionManager.connect(hostConfig);
          }
        );
        vscode.window.setStatusBarMessage(`$(check) Reconnected to ${hostConfig.name}`, 3000);
      }
    } catch (error) {
      log(`Auto-reconnect to ${hostConfig.name} failed: ${(error as Error).message}`);
      vscode.window.showErrorMessage(unlinked(`Failed to reconnect to ${hostConfig.name}: ${(error as Error).message}`));
    }
  }

  // Refresh tree views after reconnection
  hostTreeProvider.refresh();
  fileTreeProvider.refresh();
}

/**
 * Extension deactivation
 */
export function deactivate(): void {
  log('SSH Lite extension deactivating...');
  infoLog('lifecycle', 'extension deactivating');

  // Clean up services
  const connectionManager = ConnectionManager.getInstance();
  const hostService = HostService.getInstance();
  const fileService = FileService.getInstance();
  const terminalService = TerminalService.getInstance();
  const credentialService = CredentialService.getInstance();
  const auditService = AuditService.getInstance();
  const monitorService = ServerMonitorService.getInstance();
  const folderHistory = FolderHistoryService.getInstance();
  const activityService = ActivityService.getInstance();
  const portForwardService = PortForwardService.getInstance();

  fileService.dispose();
  terminalService.dispose();
  credentialService.dispose();
  auditService.dispose();
  monitorService.dispose();
  folderHistory.dispose();
  activityService.dispose();
  portForwardService.dispose();
  hostService.dispose();
  connectionManager.dispose();
  RemoteDiffService.getInstance().dispose(); // remove any leftover diff temp dirs

  log('SSH Lite extension deactivated');
  infoLog('lifecycle', 'extension deactivated');
}

/**
 * Log message to output channel
 */
function log(message: string): void {
  const timestamp = new Date().toISOString();
  outputChannel.appendLine(`[${timestamp}] ${message}`);
}

/**
 * Log command execution with result
 */
function logCommand(command: string, details?: string): void {
  const msg = details ? `[CMD] ${command}: ${details}` : `[CMD] ${command}`;
  log(msg);
}

/**
 * Log command result (success or error)
 */
function logResult(command: string, success: boolean, details?: string): void {
  const status = success ? '✓' : '✗';
  const msg = details ? `[${status}] ${command}: ${details}` : `[${status}] ${command}`;
  log(msg);
}

import * as vscode from 'vscode';
import * as path from 'path';
import { HostService } from '../services/HostService';
import { groupKey } from '../services/hostGroups';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService, SavedCredential, PinnedFolder } from '../services/CredentialService';
import { IHostConfig, ILastConnectionAttempt, ConnectionType } from '../types';
import { formatRelativeTime } from '../utils/helpers';
import { buildServerKey, describeRoute, isEndpointHost } from '../utils/hostId';
import { infoLog } from '../utils/diagnosticLog';

// Get extension path for custom icons
let extensionPath: string = '';
export function setExtensionPath(extPath: string): void {
  extensionPath = extPath;
}

/**
 * Tree item representing a server (host:port), expandable to show credentials/usernames
 */
export class ServerTreeItem extends vscode.TreeItem {
  public readonly serverKey: string;
  public readonly hosts: IHostConfig[]; // All host configs for this server (different usernames)
  public readonly isConnected: boolean;

  constructor(
    serverKey: string,
    hosts: IHostConfig[],
    isConnected: boolean,
    lastFailedAttempt?: ILastConnectionAttempt,
    isReconnecting?: boolean,
    isSudoMode?: boolean
  ) {
    // Use first host's name as display name
    const displayName = hosts[0].name;

    super(displayName, vscode.TreeItemCollapsibleState.Collapsed);

    this.serverKey = serverKey;
    this.hosts = hosts;
    this.isConnected = isConnected;

    // Stable ID - don't include connection state to preserve expansion state
    // VS Code uses ID to track tree item identity; changing ID resets expansion.
    // An SSH and an FTP server can share one host:port, so FTP rows carry the protocol.
    const isFtp = hosts.some(h => h.connectionType === 'ftp');
    this.id = `server:${isFtp ? 'ftp:' : ''}${serverKey}`;

    // Description shows the address only (no username), and the jump host or proxy if there is one
    const address = [`${hosts[0].host}:${hosts[0].port}`, describeRoute(hosts[0])].filter(Boolean).join(' ');
    this.description = address;

    // Set context value and icon based on connection status and source
    // Always use ThemeIcon to avoid VS Code SVG caching issues
    // Check if host is manually added (source: 'saved') OR has saved credentials
    const credentialService = CredentialService.getInstance();
    const hasSavedCredential = hosts.some(h => credentialService.listCredentials(h.id).length > 0);
    const isManuallyAdded = hosts.some(h => h.source === 'saved');
    const isSavedOrHasCredentials = hasSavedCredential || isManuallyAdded;
    // FTP servers get a `.ftp` marker immediately after `connectedServer` so the
    // shell-only `when` clauses (terminal, monitor, tools, backups, sudo) can
    // exclude them via a `(?!\.ftp)` lookahead. Sudo never applies to FTP.
    const ftpMark = isFtp ? '.ftp' : '';

    const stateColor = isReconnecting
      ? new vscode.ThemeColor('charts.yellow')
      : isConnected
        ? new vscode.ThemeColor('charts.green')
        : lastFailedAttempt && !lastFailedAttempt.success
          ? new vscode.ThemeColor('charts.orange')
          : undefined;

    if (isReconnecting) {
      // Reconnecting: preserve reconnectingServer contextValue so disconnect button appears.
      this.contextValue = isSavedOrHasCredentials ? 'reconnectingServer.saved' : 'reconnectingServer';
      this.iconPath = new vscode.ThemeIcon('server', stateColor);
    } else if (isConnected && isSudoMode) {
      // Connected with sudo mode active — shield icon
      const base = isSavedOrHasCredentials ? 'connectedServer.saved' : 'connectedServer';
      this.contextValue = `${base}.sudo`;
      this.iconPath = new vscode.ThemeIcon('shield', new vscode.ThemeColor('charts.yellow'));
      this.description = `${address} (sudo)`;
    } else if (isConnected) {
      // Use different context for saved vs config hosts so menu items work correctly
      this.contextValue = isSavedOrHasCredentials ? `connectedServer${ftpMark}.saved` : `connectedServer${ftpMark}`;
      this.iconPath = new vscode.ThemeIcon('server', stateColor);
    } else if (lastFailedAttempt && !lastFailedAttempt.success) {
      this.contextValue = isSavedOrHasCredentials ? 'savedServer' : 'server';
      this.iconPath = new vscode.ThemeIcon('server', stateColor);
    } else if (isSavedOrHasCredentials) {
      this.contextValue = 'savedServer';
      this.iconPath = new vscode.ThemeIcon('server', stateColor);
    } else {
      this.contextValue = 'server';
      this.iconPath = new vscode.ThemeIcon('server', stateColor);
    }

    // Tooltip with server info + failed connection details. Endpoint records have
    // no username — filter them out so an empty server reads "(no accounts)".
    const usernames = hosts.map(h => h.username).filter(Boolean).join(', ') || '(no accounts)';
    if (isReconnecting) {
      this.tooltip = new vscode.MarkdownString(
          `**${displayName}**\n\n` +
          `- Server: ${address}\n` +
          `- Users: ${usernames}\n` +
          `- Status: Reconnecting`
      );
    } else if (!isConnected && lastFailedAttempt && !lastFailedAttempt.success) {
      const ago = formatRelativeTime(lastFailedAttempt.timestamp);
      this.tooltip = new vscode.MarkdownString(
        `**${displayName}**\n\n` +
          `- Server: ${address}\n` +
          `- Users: ${usernames}\n` +
          `- Status: Connection failed\n` +
          `- Last attempt: ${ago}\n` +
          `- Error: ${lastFailedAttempt.errorMessage || 'Unknown error'}`
      );
    } else {
      this.tooltip = new vscode.MarkdownString(
        `**${displayName}**\n\n` +
          `- Server: ${address}\n` +
          `- Users: ${usernames}\n` +
          `- Status: ${isConnected ? 'Connected' : 'Disconnected'}`
      );
    }
  }

  /**
   * Get the primary host config (first one, usually the one user interacts with most)
   */
  get primaryHost(): IHostConfig {
    return this.hosts[0];
  }
}

/**
 * Quiet, actionable root item shown when no Secure Shell (SSH) or File Transfer Protocol (FTP) hosts exist.
 */
export class NoHostsTreeItem extends vscode.TreeItem {
  readonly contextValue = 'noHosts';

  constructor() {
    super('No SSH hosts yet', vscode.TreeItemCollapsibleState.None);
    this.id = 'hosts:empty';
    this.iconPath = new vscode.ThemeIcon('server');
    this.description = 'Use Add Host to create or import a connection';
  }
}

/**
 * Root item shown when the filter hides every host, so the panel does not look empty.
 */
export class NoMatchingHostsTreeItem extends vscode.TreeItem {
  readonly contextValue = 'noMatchingHosts';

  constructor(filter: string) {
    super(`No hosts match "${filter}"`, vscode.TreeItemCollapsibleState.None);
    this.id = 'hosts:noMatch';
    this.iconPath = new vscode.ThemeIcon('filter');
    this.description = 'Click to clear the filter';
    this.command = { command: 'sshLite.clearHostFilter', title: 'Clear Host Filter' };
  }
}

/**
 * Tree item representing a username/credential for a server
 */
export class UserCredentialTreeItem extends vscode.TreeItem {
  constructor(
    public readonly hostConfig: IHostConfig,
    public readonly credential: SavedCredential | null, // null if no saved credential
    public readonly isConnected: boolean,
    hasPinnedFolders: boolean = false,
    passwordMissing: boolean = false // the account is saved, its password is not
  ) {
    // Show username as label
    super(
      hostConfig.username,
      hasPinnedFolders ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None
    );

    // Stable, unique id so two accounts (or a future blank label) never collapse
    // to the same implicit label-based id and hide one another.
    this.id = `credential:${hostConfig.connectionType === 'ftp' ? 'ftp:' : ''}${hostConfig.id}`;

    // Description shows credential type if saved
    if (credential && !passwordMissing) {
      this.description = credential.type === 'password' ? 'Password saved' : 'Private Key';
    } else {
      this.description = 'No password saved';
    }

    this.contextValue = isConnected ? 'credentialConnected' : 'credential';

    // Icon based on credential status
    if (credential && !passwordMissing) {
      this.iconPath = new vscode.ThemeIcon('key');
    } else {
      this.iconPath = new vscode.ThemeIcon('person');
    }

    // Tooltip
    if (isConnected) {
      this.tooltip = `${hostConfig.username} (connected)`;
    } else {
      this.tooltip = `Click to connect as ${hostConfig.username}`;
      // Click to connect
      this.command = {
        command: 'sshLite.connectWithCredential',
        title: 'Connect',
        arguments: [hostConfig, credential],
      };
    }
  }
}

/**
 * Tree item representing a pinned folder for a credential
 */
export class PinnedFolderTreeItem extends vscode.TreeItem {
  constructor(
    public readonly hostConfig: IHostConfig,
    public readonly credential: SavedCredential,
    public readonly pinnedFolder: PinnedFolder,
    isHostConnected: boolean = false
  ) {
    super(pinnedFolder.name, vscode.TreeItemCollapsibleState.None);

    this.description = pinnedFolder.remotePath;
    this.contextValue = isHostConnected ? 'pinnedFolderConnected' : 'pinnedFolder';
    this.iconPath = new vscode.ThemeIcon('folder');

    if (isHostConnected) {
      // When connected, clicking navigates to the folder
      this.tooltip = `Navigate to ${pinnedFolder.remotePath}`;
      this.command = {
        command: 'sshLite.goToPath',
        title: 'Go to Folder',
        arguments: [hostConfig, pinnedFolder.remotePath],
      };
    } else {
      // When disconnected, clicking connects and navigates
      this.tooltip = `Connect and open ${pinnedFolder.remotePath}`;
      this.command = {
        command: 'sshLite.connectToPinnedFolder',
        title: 'Connect to Folder',
        arguments: [hostConfig, credential, pinnedFolder],
      };
    }
  }
}

/**
 * Tree item for adding new credential/user
 */
export class AddCredentialTreeItem extends vscode.TreeItem {
  constructor(public readonly serverItem: ServerTreeItem) {
    super('Add User...', vscode.TreeItemCollapsibleState.None);

    this.tooltip = 'Add a new user credential for this server';
    this.contextValue = 'addCredential';
    this.iconPath = new vscode.ThemeIcon('add');

    // Click to add credential
    this.command = {
      command: 'sshLite.addCredential',
      title: 'Add Credential',
      arguments: [serverItem],
    };
  }
}

/**
 * Tree item for a protocol group ("SSH" or "FTP"). Shown only in grouped (tree)
 * view mode; servers are nested underneath their protocol. Both groups are always
 * shown, even when empty, so the user can see where a host of each kind would go.
 */
export class ProtocolGroupTreeItem extends vscode.TreeItem {
  constructor(public readonly protocol: ConnectionType, serverCount: number) {
    super(protocol === 'ftp' ? 'FTP' : 'SSH', vscode.TreeItemCollapsibleState.Expanded);

    // Stable id so VS Code preserves the group's expansion state.
    this.id = `protocolGroup:${protocol}`;
    this.contextValue = 'protocolGroup';
    this.description = serverCount === 0 ? 'No hosts' : `${serverCount} host${serverCount === 1 ? '' : 's'}`;
    this.iconPath = new vscode.ThemeIcon(protocol === 'ftp' ? 'cloud' : 'remote');
    this.tooltip = protocol === 'ftp' ? 'FTP / FTPS hosts' : 'SSH / SFTP hosts';
  }
}

/** A server group the user made. It holds whole servers, SSH and FTP. */
export class HostGroupTreeItem extends vscode.TreeItem {
  constructor(public readonly group: string, connected: number, total: number) {
    super(group, vscode.TreeItemCollapsibleState.Expanded);

    this.id = `hostGroup:${group}`;
    this.contextValue = 'hostGroup';
    this.description = `${connected} of ${total} connected`;
    this.iconPath = new vscode.ThemeIcon('folder');
  }
}

// Legacy exports for compatibility
export { ServerTreeItem as HostTreeItem };
export class CredentialTreeItem extends UserCredentialTreeItem {
  constructor(
    hostConfig: IHostConfig,
    credential: SavedCredential,
    hasPinnedFolders: boolean = false,
    isHostConnected: boolean = false
  ) {
    super(hostConfig, credential, isHostConnected, hasPinnedFolders);
  }
}

type TreeItemType = NoHostsTreeItem | NoMatchingHostsTreeItem | HostGroupTreeItem | ProtocolGroupTreeItem | ServerTreeItem | UserCredentialTreeItem | AddCredentialTreeItem | PinnedFolderTreeItem;

/**
 * Tree data provider for SSH hosts
 */
export class HostTreeProvider implements vscode.TreeDataProvider<TreeItemType> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeItemType | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private hostService: HostService;
  private connectionManager: ConnectionManager;
  private credentialService: CredentialService;

  // Filter pattern for host tree (matches against name, host, username)
  private filterPattern: string = '';
  // View mode: true = grouped by protocol (SSH/FTP sub-sections), false = flat
  // list of all servers. Default grouped; the extension restores the persisted
  // choice at startup via setGrouped().
  private grouped: boolean = true;
  private readonly _connectionListenerDisposable: vscode.Disposable;

  constructor() {
    this.hostService = HostService.getInstance();
    this.connectionManager = ConnectionManager.getInstance();
    this.credentialService = CredentialService.getInstance();

    // Refresh when connections change (store disposable to prevent leak)
    this._connectionListenerDisposable = this.connectionManager.onDidChangeConnections(() => {
      this.refresh();
    });
  }

  /**
   * Refresh the tree view
   */
  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  /**
   * Set filter pattern for the host tree.
   * Matches against host display name, hostname, and username.
   * Supports glob-like patterns: * (any chars), ? (single char)
   * Empty string clears the filter.
   */
  setFilter(pattern: string): void {
    this.filterPattern = pattern;
    this.refresh();
  }

  /**
   * Get current filter pattern
   */
  getFilter(): string {
    return this.filterPattern;
  }

  /**
   * Clear the filter
   */
  clearFilter(): void {
    this.filterPattern = '';
    this.refresh();
  }

  /**
   * Switch between grouped (by protocol) and flat view. The extension persists
   * the choice and keeps the `sshLite.hostsGrouped` context key in sync for the
   * view-title toggle button; this just updates the model and re-renders.
   */
  setGrouped(grouped: boolean): void {
    if (this.grouped === grouped) {
      return;
    }
    this.grouped = grouped;
    this.refresh();
  }

  /** Whether the tree is currently grouped by protocol. */
  isGrouped(): boolean {
    return this.grouped;
  }

  /**
   * Check if a server (group of hosts) matches the current filter pattern.
   * Matches against: display name, host:port, and all usernames.
   */
  private matchesFilter(hosts: IHostConfig[]): boolean {
    if (!this.filterPattern) {
      return true; // No filter, show all
    }

    const pattern = this.filterPattern.toLowerCase();
    const hasGlobWildcards = pattern.includes('*') || pattern.includes('?');

    // Collect all searchable strings for this server
    const searchStrings = [`${hosts[0].host}:${hosts[0].port} ${describeRoute(hosts[0])}`.toLowerCase()];
    for (const host of hosts) {
      searchStrings.push(host.name.toLowerCase());
      searchStrings.push(host.host.toLowerCase());
      searchStrings.push((host.username ?? '').toLowerCase());
      searchStrings.push((host.group ?? '').toLowerCase());
    }

    if (!hasGlobWildcards) {
      // Plain text: case-insensitive substring match
      return searchStrings.some((s) => s.includes(pattern));
    }

    // Convert glob pattern to regex
    const regexPattern = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');

    try {
      const regex = new RegExp(regexPattern, 'i');
      return searchStrings.some((s) => regex.test(s));
    } catch {
      // If regex is invalid, fall back to simple includes
      return searchStrings.some((s) => s.includes(pattern));
    }
  }

  /**
   * Get tree item representation
   */
  getTreeItem(element: TreeItemType): vscode.TreeItem {
    return element;
  }

  /**
   * Get children - synchronous for instant UI
   */
  getChildren(element?: TreeItemType): TreeItemType[] {
    // Root level: protocol groups (tree mode) or a flat list of servers.
    if (!element) {
      const allHosts = this.hostService.getAllHosts();
      if (allHosts.length === 0) {
        return [new NoHostsTreeItem()];
      }
      const servers = this.getServerItems(undefined, allHosts);
      if (servers.length === 0) {
        return [new NoMatchingHostsTreeItem(this.filterPattern)];
      }
      // The user's groups come first, then the servers without one
      const groups = this.getGroupItems(allHosts, servers);
      if (this.grouped) {
        if (groups.length > 0 && allHosts.every((h) => h.group)) {
          return groups;
        }
        return [
          ...groups,
          new ProtocolGroupTreeItem('ssh', this.getUngrouped(this.getServerItems('ssh', allHosts)).length),
          new ProtocolGroupTreeItem('ftp', this.getUngrouped(this.getServerItems('ftp', allHosts)).length),
        ];
      }
      return [...groups, ...this.getUngrouped(servers)];
    }

    if (element instanceof HostGroupTreeItem) {
      return this.getServerItems().filter((s) => s.hosts[0].group === element.group);
    }

    // Protocol group level: servers of that protocol.
    if (element instanceof ProtocolGroupTreeItem) {
      return this.getUngrouped(this.getServerItems(element.protocol));
    }

    // Server level: show user credentials
    if (element instanceof ServerTreeItem) {
      return this.getUserCredentialItems(element);
    }

    // User credential level: show pinned folders
    if (element instanceof UserCredentialTreeItem && element.credential) {
      const pinnedFolders = element.credential.pinnedFolders || [];
      return pinnedFolders.map(
        (folder) => new PinnedFolderTreeItem(element.hostConfig, element.credential!, folder, element.isConnected)
      );
    }

    return [];
  }

  private getUngrouped(servers: ServerTreeItem[]): ServerTreeItem[] {
    return servers.filter((s) => !s.hosts[0].group);
  }

  /** A row for each group with a server to show. The counts are those of the whole group. */
  private getGroupItems(allHosts: IHostConfig[], shown: ServerTreeItem[]): HostGroupTreeItem[] {
    const connectedIds = new Set(this.connectionManager.getAllConnections().map((c) => c.id));
    const names = new Set(shown.map((s) => s.hosts[0].group).filter((g): g is string => !!g));
    return [...names]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => {
        const servers = new Map<string, boolean>();
        for (const host of allHosts) {
          if (host.group === name) {
            const key = groupKey(host);
            servers.set(key, (servers.get(key) ?? false) || connectedIds.has(host.id));
          }
        }
        return new HostGroupTreeItem(name, [...servers.values()].filter(Boolean).length, servers.size);
      });
  }

  /**
   * Get server items grouped by host:port. When `protocol` is given, only hosts
   * of that connection type are included (used for the SSH/FTP sub-sections);
   * hosts with no explicit `connectionType` count as SSH for backward compat.
   */
  private getServerItems(protocol?: ConnectionType, allHosts: IHostConfig[] = this.hostService.getAllHosts()): ServerTreeItem[] {
    const hosts = protocol
      ? allHosts.filter((h) => (h.connectionType ?? 'ssh') === protocol)
      : allHosts;
    const connections = this.connectionManager.getAllConnections();
    const connectedIds = new Set(connections.map((c) => c.id));

    // Build set of host IDs that are currently reconnecting
    const reconnectingIds = new Set(
      this.connectionManager.getReconnectingConnections().map(r => r.connectionId)
    );

    // Group hosts by server key (host:port), SSH and FTP apart
    const serversByProtocol = { ssh: new Map<string, IHostConfig[]>(), ftp: new Map<string, IHostConfig[]>() };
    const servers: Array<[string, IHostConfig[]]> = [];
    for (const host of hosts) {
      const key = buildServerKey(host);
      const serverMap = serversByProtocol[host.connectionType === 'ftp' ? 'ftp' : 'ssh'];
      let serverHosts = serverMap.get(key);
      if (!serverHosts) {
        serverHosts = [];
        serverMap.set(key, serverHosts);
        servers.push([key, serverHosts]);
      }
      serverHosts.push(host);
    }

    // Create server items (applying filter if active)
    const items: ServerTreeItem[] = [];
    for (const [serverKey, serverHosts] of servers) {
      // Apply filter
      if (!this.matchesFilter(serverHosts)) {
        continue;
      }
      // Check if any username for this server is connected or reconnecting
      const isConnected = serverHosts.some(h => connectedIds.has(h.id));
      const isReconnecting = !isConnected && serverHosts.some(h => reconnectingIds.has(h.id));

      // Get last failed connection attempt for disconnected servers
      let lastFailedAttempt: ILastConnectionAttempt | undefined;
      if (!isConnected) {
        // Check all hosts in this server group for a failed attempt
        for (const h of serverHosts) {
          const attempt = this.connectionManager.getLastConnectionAttempt(h.id);
          if (attempt && !attempt.success) {
            // Use the most recent failed attempt
            if (!lastFailedAttempt || attempt.timestamp > lastFailedAttempt.timestamp) {
              lastFailedAttempt = attempt;
            }
          }
        }
      }
      // Check if any connected host has sudo mode active
      let isSudoMode = false;
      if (isConnected) {
        for (const h of serverHosts) {
          const conn = this.connectionManager.getConnection(h.id);
          if (conn?.sudoMode) {
            isSudoMode = true;
            break;
          }
        }
      }
      items.push(new ServerTreeItem(serverKey, serverHosts, isConnected, lastFailedAttempt, isReconnecting, isSudoMode));
    }

    return items;
  }

  /** Accounts whose saved credential has no password: imported, rejected by the server, or cleared. */
  private readonly missingPasswords = new Set<string>();

  /** Look up whether a password is stored, and redraw only when that differs from what is shown. */
  private async checkPassword(hostId: string): Promise<void> {
    try {
      const missing = !(await this.credentialService.hasPassword(hostId));
      if (missing === this.missingPasswords.has(hostId)) {
        return;
      }
      if (missing) {
        this.missingPasswords.add(hostId);
      } else {
        this.missingPasswords.delete(hostId);
      }
      this._onDidChangeTreeData.fire();
    } catch (error) {
      infoLog('host-tree', 'password-check-failed', { hostId, errorMessage: (error as Error).message });
    }
  }

  /**
   * Get user credential items for a server
   */
  private getUserCredentialItems(serverItem: ServerTreeItem): TreeItemType[] {
    const items: TreeItemType[] = [];
    const connections = this.connectionManager.getAllConnections();
    const connectedIds = new Set(connections.map((c) => c.id));

    // Add each username as a credential item. An endpoint record (no account
    // yet) is NOT an account — skip it so the server shows an empty account list
    // plus the "Add User..." item, never a blank, click-to-connect row.
    for (const host of serverItem.hosts) {
      if (isEndpointHost(host)) {
        continue;
      }
      const isConnected = connectedIds.has(host.id);

      // Get saved credentials for this specific host config
      const credentials = this.credentialService.listCredentials(host.id);
      const primaryCredential = credentials.length > 0 ? credentials[0] : null;
      const hasPinnedFolders = primaryCredential?.pinnedFolders?.length ? primaryCredential.pinnedFolders.length > 0 : false;

      const checksPassword = primaryCredential?.type === 'password';
      if (checksPassword) {
        void this.checkPassword(host.id);
      }
      items.push(new UserCredentialTreeItem(
        host, primaryCredential, isConnected, hasPinnedFolders, checksPassword && this.missingPasswords.has(host.id)));
    }

    // Add "Add User" item
    items.push(new AddCredentialTreeItem(serverItem));

    return items;
  }

  /**
   * Get parent element
   */
  getParent(element: TreeItemType): vscode.ProviderResult<TreeItemType> {
    // VS Code will handle parent resolution
    return undefined;
  }

  /**
   * Dispose of resources
   */
  dispose(): void {
    this._connectionListenerDisposable.dispose();
    this._onDidChangeTreeData.dispose();
  }
}

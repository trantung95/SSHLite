import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SSHConnection } from '../connection/SSHConnection';
import { hasCapability } from '../utils/capabilityGuard';
import { IHostConfig } from '../types';
import { buildServerKey } from '../utils/hostId';
import { SavedCredential } from '../services/CredentialService';
import { formatFileSize, formatRelativeTime } from '../utils/helpers';
import { ActivityService } from '../services/ActivityService';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { createPathFilter, escapeForSingleQuotes } from '../connection/searchCommandBuilder';
import { quoteForAnyShell } from '../utils/remoteShell';
import { isWindowsServer, normalizeTypedPath } from '../utils/windowsServer';
import { infoLog, diagLog, isDiagEnabled } from '../utils/diagnosticLog';

/** Default exclude patterns matching VS Code's files.exclude + search.exclude defaults */
const DEFAULT_SEARCH_EXCLUDES = '.git,.svn,.hg,CVS,.DS_Store,node_modules,bower_components,*.code-search';

/**
 * Folders of the running system, not of the disk: reading them never ends. A search that
 * starts at "/" leaves them out, unless the user picked one of them.
 */
const SYSTEM_FOLDERS = ['/proc', '/sys', '/dev'];

function isSystemFolder(folder: string): boolean {
  return SYSTEM_FOLDERS.some((f) => folder === f || folder.startsWith(f + '/'));
}

/** "a; b; c and 7 more" */
function firstFew(items: string[], separator: string): string {
  const shown = items.slice(0, 3).map((s) => (s.length > 200 ? s.slice(0, 200) + '...' : s)).join(separator);
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
}

/** Human "X ago" for the indexed-search staleness hint, given an age in ms. */
function formatIndexAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'unknown age';
  const min = Math.floor(ageMs / 60000);
  if (min < 1) return 'just updated';
  if (min < 60) return `${min}m old`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h old`;
  return `${Math.floor(hr / 24)}d old`;
}

/**
 * Search scope - a folder or file to search in
 */
export interface SearchScope {
  id: string; // connection.id + ":" + path
  path: string;
  connection: SSHConnection;
  displayName: string; // connection.host.name + ": " + path
  isFile?: boolean; // true if searching within a single file
}

/**
 * Search result from server
 */
export interface WebviewSearchResult {
  path: string;
  line?: number;
  match?: string;
  size?: number;
  modified?: number; // timestamp
  permissions?: string;
  connectionId: string;
  connectionName: string;
}

/**
 * A search path within a server (folder or file)
 */
export interface SearchPath {
  path: string;
  isFile?: boolean;          // true for single-file scopes (from magnifying glass on a file)
  redundantOf?: string;      // set when path is child of another path on same server (grayed out)
  overlapWarning?: string;   // set when path overlaps with another user on same host
}

/**
 * A server entry in the cross-server search list
 */
export interface ServerSearchEntry {
  id: string;                          // hostConfig.id (host:port:username)
  hostConfig: IHostConfig;
  credential: SavedCredential | null;  // null = no saved credentials
  connected: boolean;
  checked: boolean;                    // user selection
  disabled: boolean;                   // true when no credentials (grayed out)
  searchPaths: SearchPath[];           // multiple paths per server
  status?: 'connecting' | 'failed';    // transient state during search
  error?: string;                      // error message if connection failed
  maxSearchProcesses?: number;         // per-server worker count override (null = use global default)
}

/** Per-server search settings stored in globalState */
interface ServerSearchSettings {
  [hostId: string]: { maxSearchProcesses?: number };
}

/**
 * Message types for webview communication
 */
type WebviewMessage =
  | { type: 'search'; query: string; include: string; exclude: string; caseSensitive: boolean; regex: boolean; findFiles?: boolean; wholeWord?: boolean; useIndex?: boolean }
  | { type: 'removeScope'; index: number }
  | { type: 'clearScopes' }
  | { type: 'openResult'; result: WebviewSearchResult; line?: number; query?: string }
  | { type: 'revealInTree'; result: WebviewSearchResult }
  | { type: 'increaseLimit' }
  | { type: 'cancelSearch'; searchId?: number }
  | { type: 'keepSearch'; searchId: number }
  | { type: 'ready' }
  | { type: 'toggleServer'; serverId: string; checked: boolean }
  | { type: 'removeServerPath'; serverId: string; pathIndex: number }
  | { type: 'addServerPath'; serverId: string; path: string }
  | { type: 'toggleSort' }
  | { type: 'setServerMaxProcesses'; serverId: string; value: number | null }
  | { type: 'log'; level: 'info' | 'diag'; scope: string; event: string; payload?: Record<string, unknown> }
  | { type: 'webviewError'; message: string; stack?: string };

/**
 * SearchPanel - VS Code native-style search webview
 */
export class SearchPanel {
  private static instance: SearchPanel | undefined;
  private panel: vscode.WebviewPanel | undefined;
  private disposables: vscode.Disposable[] = [];

  // State
  private searchScopes: SearchScope[] = [];
  private lastSearchQuery: string = '';
  private lastIncludePattern: string = '';
  private lastExcludePattern: string = '';
  private lastCaseSensitive: boolean = false;
  private lastRegex: boolean = false;
  private lastWholeWord: boolean = false;
  private currentSearchId: number = 0;

  // Per-search tracking: each active search has its own abort controller and activity IDs
  private activeSearches: Map<number, {
    abortController: AbortController;
    activityIds: string[];
    kept: boolean; // true after "Keep Results" — don't abort when new search starts
    serverIds: Set<string>;
  }> = new Map();

  // Servers a search connected itself and found nothing on so far. They belong to the panel,
  // not to one search: the last search that uses such a server disconnects it.
  private autoConnectedIds: Set<string> = new Set();
  private autoDisconnects: Map<string, Promise<void>> = new Map();

  // Hard global cap on simultaneously-active search workers across ALL servers and
  // ALL active searches. With per-server worker pools, a user with 5 servers and
  // searchParallelProcesses=5 would otherwise spin up 25 SSH grep operations in
  // parallel, saturating the event loop and tripping VS Code's extension-host
  // watchdog (which kills the host after ~10s of unresponsiveness — no JS
  // exception surfaces, the process is just gone). 10 is a deliberate ceiling
  // chosen so behavior is robust without being so restrictive that single-server
  // searches feel slow.
  private static readonly MAX_GLOBAL_SEARCH_WORKERS = 10;

  /** Sum active workers across all per-pool entries — used by the global cap. */
  private totalActiveSearchWorkers(): number {
    let total = 0;
    for (const pool of this.activeWorkerPools.values()) {
      total += pool.activeWorkerCount;
    }
    return total;
  }

  private lastSearchConnectionMap: Map<string, SSHConnection> = new Map();

  // Dynamic worker pool tracking (allows mid-search worker count adjustment)
  private activeWorkerPools: Map<string, {
    desiredWorkerCount: number;
    fullWorkerCount: number;       // Unthrottled target (before priority/multi-search division)
    activeWorkerCount: number;
    /** false: there was nothing to do for one more worker */
    addWorker: () => boolean;
  }> = new Map();

  // Pool metadata: maps poolKey → connectionId and poolKey → searchId
  private poolConnectionMap: Map<string, string> = new Map();
  private searchPoolMap: Map<string, number> = new Map();

  // Priority throttling (shared across all active searches)
  private priorityThrottleDisposable: vscode.Disposable | null = null;
  private _updateSearchPriority: (() => void) | null = null;

  // Server list state (cross-server search model)
  private serverList: ServerSearchEntry[] = [];
  private findFilesMode: boolean = false;
  private sortOrder: 'checked' | 'name' = 'checked';
  private extensionContext?: vscode.ExtensionContext;

  // Callbacks
  private openFileCallback?: (connectionId: string, remotePath: string, line?: number, searchQuery?: string) => Promise<void>;
  private connectionResolver?: (connectionId: string) => SSHConnection | undefined;
  private autoConnectCallback?: (hostConfig: IHostConfig, credential: SavedCredential) => Promise<SSHConnection | undefined>;
  private autoDisconnectCallback?: (connectionId: string) => Promise<void>;

  private constructor() {}

  /** Whether any search is currently running */
  private get isSearching(): boolean {
    return this.activeSearches.size > 0;
  }

  private isServerInUse(serverId: string): boolean {
    return [...this.activeSearches.values()].some((s) => s.serverIds.has(serverId));
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): SearchPanel {
    if (!SearchPanel.instance) {
      SearchPanel.instance = new SearchPanel();
    }
    return SearchPanel.instance;
  }

  /**
   * Set callback for opening files
   */
  public setOpenFileCallback(callback: (connectionId: string, remotePath: string, line?: number, searchQuery?: string) => Promise<void>): void {
    this.openFileCallback = callback;
  }

  /**
   * Set callback to resolve a connection ID to a fresh SSHConnection.
   * Used to avoid stale connection references after auto-reconnect.
   */
  public setConnectionResolver(resolver: (connectionId: string) => SSHConnection | undefined): void {
    this.connectionResolver = resolver;
  }

  /**
   * Set callback for auto-connecting disconnected servers during search.
   * Returns SSHConnection on success, undefined on failure.
   */
  public setAutoConnectCallback(callback: (hostConfig: IHostConfig, credential: SavedCredential) => Promise<SSHConnection | undefined>): void {
    this.autoConnectCallback = callback;
  }

  /**
   * Set callback for auto-disconnecting servers that were connected during search but had no results.
   */
  public setAutoDisconnectCallback(callback: (connectionId: string) => Promise<void>): void {
    this.autoDisconnectCallback = callback;
  }

  /**
   * Set the server list for cross-server search.
   * Called by extension.ts to populate all available hosts.
   */
  public setServerList(entries: ServerSearchEntry[]): void {
    // Preserve existing searchPaths and checked state from old list
    const oldMap = new Map(this.serverList.map((s) => [s.id, s]));
    for (const entry of entries) {
      const old = oldMap.get(entry.id);
      if (old && (old.searchPaths.length > 0 || old.checked)) {
        entry.searchPaths = old.searchPaths;
        entry.checked = old.checked;
      }
      // Preserve per-server process override from old list
      if (old?.maxSearchProcesses !== undefined) {
        entry.maxSearchProcesses = old.maxSearchProcesses;
      }
    }

    // Apply persisted per-server search settings
    const savedSettings = this.loadServerSearchSettings();
    for (const entry of entries) {
      if (entry.maxSearchProcesses === undefined && savedSettings[entry.id]?.maxSearchProcesses) {
        entry.maxSearchProcesses = savedSettings[entry.id].maxSearchProcesses;
      }
    }

    this.serverList = entries;
    this.detectRedundancy();
    this.sendState();
  }

  /**
   * Update a server's connection state (called when connections change externally).
   */
  public updateServerConnection(connectionId: string, connected: boolean): void {
    const server = this.serverList.find((s) => s.id === connectionId);
    if (server) {
      server.connected = connected;
      server.disabled = !connected && server.credential === null;
      if (connected) {
        server.status = undefined;
        server.error = undefined;
      }
      this.sendState();
    }
  }

  /**
   * Set sort order for server list and persist to globalState.
   */
  public setSortOrder(order: 'checked' | 'name', context?: vscode.ExtensionContext): void {
    this.sortOrder = order;
    if (context) {
      context.globalState.update('sshLite.searchSortOrder', order);
    }
    this.sendState();
  }

  /**
   * Load sort order from globalState.
   */
  public loadSortOrder(context: vscode.ExtensionContext): void {
    this.extensionContext = context;
    this.sortOrder = context.globalState.get<'checked' | 'name'>('sshLite.searchSortOrder', 'checked');
  }

  /**
   * Load per-server search settings from globalState
   */
  private loadServerSearchSettings(): ServerSearchSettings {
    return this.extensionContext?.globalState.get<ServerSearchSettings>('sshLite.serverSearchSettings', {}) || {};
  }

  /**
   * Save per-server search settings to globalState
   */
  private async saveServerSearchSettings(settings: ServerSearchSettings): Promise<void> {
    await this.extensionContext?.globalState.update('sshLite.serverSearchSettings', settings);
  }

  /**
   * Show the search panel
   */
  public show(): void {
    infoLog('search-panel', 'show', {
      hasPanel: !!this.panel,
      scopeCount: this.searchScopes.length,
      serverCount: this.serverList.length,
    });
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      return;
    }

    if (!this.extensionContext) {
      throw new Error('SearchPanel.show() called before extensionContext was set — call loadSortOrder(context) first');
    }
    this.panel = vscode.window.createWebviewPanel(
      'sshLiteSearch',
      'Search',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.extensionContext.extensionUri, 'media', 'search'),
        ],
      }
    );

    this.panel.iconPath = new vscode.ThemeIcon('search');
    this.panel.webview.html = this.getWebviewContent();

    // Handle messages from webview
    this.panel.webview.onDidReceiveMessage(
      (message: WebviewMessage) => this.handleMessage(message),
      undefined,
      this.disposables
    );

    // Handle panel disposal
    this.panel.onDidDispose(
      () => {
        this.panel = undefined;
        this.cancelSearch();
        this.disposables.forEach((d) => d.dispose());
        this.disposables = [];
      },
      undefined,
      this.disposables
    );

    // Note: 'ready' message is already handled by handleMessage() above (case 'ready': this.sendState())
  }

  /**
   * Add a search scope (folder or file).
   * Routes to the correct server's searchPaths in the serverList model.
   * Also maintains legacy searchScopes for backward compat during migration.
   */
  public addScope(scopePath: string, connection: SSHConnection, isFile?: boolean): void {
    // Legacy searchScopes (kept during migration)
    const id = `${connection.id}:${scopePath}`;
    if (!this.searchScopes.some((s) => s.id === id)) {
      this.searchScopes.push({
        id,
        path: scopePath,
        connection,
        displayName: `${connection.host.name}: ${scopePath}`,
        isFile: isFile || false,
      });
    }

    // New serverList model: route path to correct server entry
    const server = this.serverList.find((s) => s.id === connection.id);
    if (server) {
      // If server was checked with no paths (implicit root /), make it explicit
      if (server.checked && server.searchPaths.length === 0 && scopePath !== '/') {
        server.searchPaths.push({ path: '/' });
      }
      // Check for duplicate path
      if (!server.searchPaths.some((p) => p.path === scopePath)) {
        server.searchPaths.push({ path: scopePath, isFile: isFile || false });
      }
      // Auto-check the server (additive — does NOT uncheck other servers)
      server.checked = true;
      this.detectRedundancy();
    }

    this.sendState();
  }

  /**
   * Remove a search scope by index
   */
  public removeScope(index: number): void {
    if (index >= 0 && index < this.searchScopes.length) {
      this.searchScopes.splice(index, 1);
      this.sendState();
    }
  }

  /**
   * Remove a specific path from a server's searchPaths.
   * If all paths are removed, the server is unchecked.
   */
  public removeServerPath(serverId: string, pathIndex: number): void {
    const server = this.serverList.find((s) => s.id === serverId);
    if (server && pathIndex >= 0 && pathIndex < server.searchPaths.length) {
      server.searchPaths.splice(pathIndex, 1);
      // Uncheck server if no paths remain
      if (server.searchPaths.length === 0) {
        server.checked = false;
      }
      this.detectRedundancy();
      this.sendState();
    }
  }

  /**
   * Toggle a server's checked state from webview
   */
  public toggleServer(serverId: string, checked: boolean): void {
    const server = this.serverList.find((s) => s.id === serverId);
    if (server && !server.disabled) {
      server.checked = checked;
      this.detectRedundancy();
      this.sendState();
    }
  }

  /**
   * Clear all scopes
   */
  public clearScopes(): void {
    this.searchScopes = [];
    // Also clear all server paths and uncheck all
    for (const server of this.serverList) {
      server.searchPaths = [];
      server.checked = false;
    }
    this.sendState();
  }

  /**
   * Set up priority throttling: reduces search workers when user has active non-search
   * operations, and divides workers equally among concurrent searches per connection.
   * Returns a Disposable to stop listening.
   */
  private _setupSearchPriorityThrottling(): vscode.Disposable {
    const activityService = ActivityService.getInstance();
    const USER_OP_TYPES = new Set([
      'download', 'upload', 'directory-load', 'file-refresh', 'terminal', 'monitor', 'connect',
    ]);

    const updatePriority = () => {
      // Count active searches per connection
      const searchesPerConnection = new Map<string, Set<number>>();
      for (const [poolKey] of this.activeWorkerPools) {
        const connId = this.poolConnectionMap.get(poolKey);
        const sid = this.searchPoolMap.get(poolKey);
        if (connId && sid !== undefined) {
          if (!searchesPerConnection.has(connId)) searchesPerConnection.set(connId, new Set());
          searchesPerConnection.get(connId)!.add(sid);
        }
      }

      for (const [poolKey, pool] of this.activeWorkerPools) {
        const connectionId = this.poolConnectionMap.get(poolKey);
        if (!connectionId) continue;

        // Step 1: Divide by concurrent search count on this connection
        const searchCount = searchesPerConnection.get(connectionId)?.size || 1;
        let effectiveCount = Math.max(1, Math.ceil(pool.fullWorkerCount / searchCount));

        // Step 2: Further throttle if user has active non-search operations
        const hasUserOps = activityService
          .getActivitiesForConnection(connectionId)
          .some(a => a.status === 'running' && USER_OP_TYPES.has(a.type));
        if (hasUserOps) {
          effectiveCount = 1;
        }

        // Apply (only if changed)
        if (pool.desiredWorkerCount !== effectiveCount) {
          pool.desiredWorkerCount = effectiveCount;
          if (effectiveCount > pool.activeWorkerCount) {
            // Respect the global cap: stop spawning if we already hit the
            // total-active-workers ceiling across all pools.
            while (
              pool.activeWorkerCount < effectiveCount &&
              this.totalActiveSearchWorkers() < SearchPanel.MAX_GLOBAL_SEARCH_WORKERS
            ) {
              if (!pool.addWorker()) break;
            }
          }
          // If decreasing, workers self-terminate via the guard check
        }
      }
    };

    // Store for external calls (pool add/remove, manual worker count change)
    this._updateSearchPriority = updatePriority;

    const disposable = activityService.onDidChangeActivities(updatePriority);
    updatePriority();
    return disposable;
  }

  /**
   * Cancel ongoing search(es).
   * @param searchId If provided, cancel only that specific search (for kept-tab close).
   *                 If omitted, cancel ALL active searches.
   */
  public cancelSearch(searchId?: number): void {
    const activityService = ActivityService.getInstance();
    const ids = searchId === undefined ? [...this.activeSearches.keys()] : [searchId];
    let cancelled = false;

    for (const id of ids) {
      const search = this.activeSearches.get(id);
      if (!search) continue;
      cancelled = true;
      // Removed first: cancelling an activity calls back into this method
      this.activeSearches.delete(id);
      search.abortController.abort();
      for (const activityId of search.activityIds) activityService.cancelActivity(activityId);
      this.removePools(id);
    }
    for (const server of this.serverList) {
      if (server.status === 'connecting' && !this.isServerInUse(server.id)) server.status = undefined;
    }

    // Recalculate priority after pool changes
    this._updateSearchPriority?.();

    // Clean up priority throttling if no more searches
    if (this.activeSearches.size === 0 && this.priorityThrottleDisposable) {
      this.priorityThrottleDisposable.dispose();
      this.priorityThrottleDisposable = null;
      this._updateSearchPriority = null;
    }

    if (cancelled) {
      this.sendState();
      this.postMessage(searchId === undefined ? { type: 'searchCancelled' } : { type: 'searchCancelled', searchId });
      vscode.window.setStatusBarMessage('$(x) Search cancelled', 2000);
    }
  }

  /** Forget the worker pools of one search */
  private removePools(searchId: number): void {
    for (const [key, sid] of [...this.searchPoolMap]) {
      if (sid === searchId) {
        this.activeWorkerPools.delete(key);
        this.poolConnectionMap.delete(key);
        this.searchPoolMap.delete(key);
      }
    }
  }

  /**
   * Check if search is in progress
   */
  public isSearchInProgress(): boolean {
    return this.isSearching;
  }

  /**
   * Check if any scopes exist (checks both legacy scopes and serverList)
   */
  public hasScopes(): boolean {
    return this.getLegacyScopes().length > 0 || this.serverList.some((s) => s.checked && !s.disabled);
  }

  /** Scopes of servers that are not in the server list; the list decides about its own servers. */
  private getLegacyScopes(): SearchScope[] {
    return this.searchScopes.filter((scope) => !this.serverList.some((s) => s.id === scope.connection.id));
  }

  /**
   * Focus search input in webview
   */
  public focusSearchInput(): void {
    this.postMessage({ type: 'focusInput' });
  }

  /**
   * Get the sorted server list based on current sort order
   */
  private getSortedServerList(): ServerSearchEntry[] {
    const list = [...this.serverList];
    if (this.sortOrder === 'checked') {
      // Checked first, then alphabetical
      list.sort((a, b) => {
        const aChecked = a.checked ? 0 : 1;
        const bChecked = b.checked ? 0 : 1;
        if (aChecked !== bChecked) return aChecked - bChecked;
        return a.hostConfig.name.localeCompare(b.hostConfig.name);
      });
    } else {
      // Alphabetical by display name
      list.sort((a, b) => a.hostConfig.name.localeCompare(b.hostConfig.name));
    }
    return list;
  }

  /**
   * Send current state to webview
   */
  private sendState(): void {
    this.postMessage({
      type: 'state',
      // Legacy scopes format (kept during migration)
      scopes: this.searchScopes.map((s) => ({
        id: s.id,
        path: s.path,
        displayName: s.displayName,
        connectionId: s.connection.id,
        isFile: s.isFile || false,
      })),
      // New server list format
      serverList: this.getSortedServerList().map((s) => ({
        id: s.id,
        name: s.hostConfig.name,
        host: s.hostConfig.host,
        port: s.hostConfig.port,
        username: s.hostConfig.username,
        connected: s.connected,
        checked: s.checked,
        disabled: s.disabled,
        searchPaths: s.searchPaths,
        status: s.status,
        error: s.error,
        hasCredential: s.credential !== null,
        maxSearchProcesses: s.maxSearchProcesses,
      })),
      // A kept search runs on in its own tab; the search button belongs to the current one
      isSearching: [...this.activeSearches.values()].some((s) => !s.kept),
      findFilesMode: this.findFilesMode,
      wholeWord: this.lastWholeWord,
      sortOrder: this.sortOrder,
      globalMaxSearchProcesses: vscode.workspace.getConfiguration('sshLite').get<number>('searchParallelProcesses', 5),
    });
  }

  /**
   * Handle messages from webview
   */
  private async handleMessage(message: WebviewMessage): Promise<void> {
    diagLog('search-panel', 'recv', { type: typeof message?.type === 'string' ? message.type : 'unknown' });
    switch (message.type) {
      case 'log': {
        const level = message.level === 'diag' ? 'diag' : 'info';
        const scope = typeof message.scope === 'string' ? message.scope : 'search-webview';
        const event = typeof message.event === 'string' ? message.event : 'unknown';
        const payload = (message.payload && typeof message.payload === 'object') ? message.payload : undefined;
        if (level === 'info') {
          infoLog(scope, event, payload);
        } else {
          diagLog(scope, event, payload);
        }
        break;
      }

      case 'webviewError': {
        infoLog('search-panel', 'webview-error', {
          message: typeof message.message === 'string' ? message.message : '(no message)',
          stack: typeof message.stack === 'string' ? message.stack.slice(0, 1000) : undefined,
        });
        break;
      }

      case 'search':
        await this.performSearch(message.query, message.include, message.exclude, message.caseSensitive, message.regex, message.findFiles, message.wholeWord, message.useIndex);
        break;

      case 'removeScope':
        this.removeScope(message.index);
        break;

      case 'clearScopes':
        this.clearScopes();
        break;

      case 'openResult':
        if (this.openFileCallback) {
          await this.openFileCallback(message.result.connectionId, message.result.path, message.line, message.query ?? this.lastSearchQuery);
        }
        break;

      case 'revealInTree':
        // Trigger the reveal command with the result
        vscode.commands.executeCommand('sshLite.revealSearchResultInTree', {
          path: message.result.path,
          connectionId: message.result.connectionId,
        });
        break;

      case 'increaseLimit':
        await this.increaseSearchLimit();
        break;

      case 'cancelSearch':
        this.cancelSearch(message.searchId);
        break;

      case 'keepSearch': {
        const kept = this.activeSearches.get(message.searchId);
        if (kept) kept.kept = true;
        break;
      }

      case 'ready':
        this.sendState();
        break;

      case 'toggleServer':
        this.toggleServer(message.serverId, message.checked);
        break;

      case 'removeServerPath':
        this.removeServerPath(message.serverId, message.pathIndex);
        break;

      case 'addServerPath': {
        const server = this.serverList.find((s) => s.id === message.serverId);
        if (server) {
          // If server was checked with no paths (implicit root /), make it explicit
          if (server.checked && server.searchPaths.length === 0 && message.path !== '/') {
            server.searchPaths.push({ path: '/' });
          }
          if (!server.searchPaths.some((p) => p.path === message.path)) {
            server.searchPaths.push({ path: message.path });
          }
          server.checked = true;
          this.detectRedundancy();
          this.sendState();
        }
        break;
      }

      case 'toggleSort':
        this.sortOrder = this.sortOrder === 'checked' ? 'name' : 'checked';
        if (this.extensionContext) {
          this.extensionContext.globalState.update('sshLite.searchSortOrder', this.sortOrder);
        }
        this.sendState();
        break;

      case 'setServerMaxProcesses': {
        const targetServer = this.serverList.find((s) => s.id === message.serverId);
        if (targetServer) {
          if (message.value === null) {
            // Clear override — use global default
            targetServer.maxSearchProcesses = undefined;
          } else {
            // Clamp to min 1, max 50
            targetServer.maxSearchProcesses = Math.max(1, Math.min(50, message.value));
          }
          // Persist to globalState
          const settings = this.loadServerSearchSettings();
          if (message.value === null) {
            delete settings[message.serverId];
          } else {
            settings[message.serverId] = { maxSearchProcesses: targetServer.maxSearchProcesses };
          }
          this.saveServerSearchSettings(settings);
          this.sendState();

          // Adjust active worker pools for this server (dynamic mid-search)
          const newCount = targetServer.maxSearchProcesses
            ?? vscode.workspace.getConfiguration('sshLite').get<number>('searchParallelProcesses', 5);
          const clampedCount = Math.max(1, newCount);
          for (const [poolKey, pool] of this.activeWorkerPools) {
            if (this.poolConnectionMap.get(poolKey) === message.serverId) {
              pool.fullWorkerCount = clampedCount;
            }
          }
          // Let priority throttling recalculate effective counts (respects multi-search division + user ops)
          this._updateSearchPriority?.();
        }
        break;
      }
    }
  }

  /**
   * Increase search limit setting
   */
  private async increaseSearchLimit(): Promise<void> {
    const config = vscode.workspace.getConfiguration('sshLite');
    const currentLimit = config.get<number>('searchMaxResults', 2000);

    const newLimit = await vscode.window.showInputBox({
      prompt: `Enter new search result limit (current: ${currentLimit}, 0 = no limit)`,
      value: String(currentLimit * 2),
      validateInput: (value) => {
        const num = parseInt(value, 10);
        if (isNaN(num) || num < 0) {
          return 'Please enter a positive number, or 0 for no limit';
        }
        return null;
      },
    });

    if (newLimit) {
      const limit = parseInt(newLimit, 10);
      await config.update('searchMaxResults', limit, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(`Search limit set to ${limit || 'no limit'}. Re-run your search to see more results.`);
    }
  }

  /**
   * Perform search across all scopes (supports both legacy and serverList models).
   * For serverList: auto-connects disconnected servers, supports findFiles mode,
   * auto-disconnects no-result servers.
   */
  private async performSearch(
    query: string,
    includePattern: string,
    excludePattern: string,
    caseSensitive: boolean,
    regex: boolean,
    findFiles?: boolean,
    wholeWord?: boolean,
    useIndex?: boolean
  ): Promise<void> {
    // Determine which model to use: serverList (new) or searchScopes (legacy)
    // Checked servers without explicit paths default to searching from /
    const checkedServers = this.serverList.filter((s) => s.checked && !s.disabled);
    const useServerList = checkedServers.length > 0;

    const legacyScopes = this.getLegacyScopes();

    if (!query.trim() || (!useServerList && legacyScopes.length === 0)) {
      this.postMessage({ type: 'results', results: [], query: '' });
      return;
    }

    // Cancel any un-kept current search (kept searches continue in background)
    for (const [id, search] of [...this.activeSearches]) {
      if (!search.kept) {
        this.activeSearches.delete(id);
        search.abortController.abort();
      }
    }

    const abortController = new AbortController();
    const signal = abortController.signal;
    const searchId = ++this.currentSearchId;
    this.activeSearches.set(searchId, {
      abortController, activityIds: [], kept: false,
      serverIds: new Set(useServerList ? checkedServers.map((s) => s.id) : []),
    });
    const searchActivityIds = this.activeSearches.get(searchId)!.activityIds;

    // Start priority throttling if not already running (shared across concurrent searches)
    if (!this.priorityThrottleDisposable) {
      this.priorityThrottleDisposable = this._setupSearchPriorityThrottling();
    }

    this.lastSearchQuery = query;
    this.lastIncludePattern = includePattern;
    this.lastExcludePattern = excludePattern;
    this.lastCaseSensitive = caseSensitive;
    this.lastRegex = regex;
    this.lastWholeWord = !!wholeWord;
    this.findFilesMode = !!findFiles;

    // Build scope servers list for multi-server grouping (available before connections resolve)
    const scopeServers = checkedServers.map((s) => ({
      id: s.id,
      name: `${s.hostConfig.name} (${s.hostConfig.username})`,
    }));

    this.postMessage({ type: 'searching', query, scopeServers, searchId });

    const config = vscode.workspace.getConfiguration('sshLite');
    const limit = Math.max(0, config.get<number>('searchMaxResults', 2000)); // 0 = no limit
    const maxResults = limit || Infinity;
    // 'auto' lets each connection probe for ripgrep/fd/parallel-grep and use the
    // fastest tool with automatic grep/find fallback; 'off' forces grep/find.
    const nativeTools = config.get<'auto' | 'off'>('searchNativeTools', 'auto');

    // Apply default exclusions (VS Code-style: .git, node_modules, etc.)
    const useDefaultExcludes = config.get<boolean>('searchUseDefaultExcludes', true);
    const effectiveExcludePattern = useDefaultExcludes
      ? (excludePattern ? `${DEFAULT_SEARCH_EXCLUDES},${excludePattern}` : DEFAULT_SEARCH_EXCLUDES)
      : excludePattern;

    const activityService = ActivityService.getInstance();

    const failures: string[] = [];
    const addFailure = (where: string, reason: string) => {
      const text = `${where}: ${reason}`;
      if (!failures.includes(text)) failures.push(text);
    };
    const showFailures = () => {
      if (failures.length > 0) {
        vscode.window.showWarningMessage(`Search failed for ${failures.length} scope(s): ${firstFew(failures, '; ')}`);
      }
    };

    // What was left out, per server
    const skipped = new Map<string, { system: boolean; missing: Set<string>; unreadable: Set<string>; failed?: string }>();
    const skippedOn = (server: string) => {
      let entry = skipped.get(server);
      if (!entry) skipped.set(server, entry = { system: false, missing: new Set(), unreadable: new Set() });
      return entry;
    };
    const postNotices = () => {
      const notices: string[] = [];
      for (const [server, { system, missing, unreadable, failed }] of skipped) {
        if (failed) notices.push(`${server}: the search was cut short, so results can be missing: ${failed}`);
        if (missing.size > 0) notices.push(`${server}: folder not found: ${firstFew([...missing], ', ')}`);
        if (unreadable.size > 0) {
          const example = [...unreadable].sort()[0];
          notices.push(`${server}: no permission to read ${unreadable.size === 1 ? example : `${unreadable.size} files or folders, for example ${example}`}`);
        }
        if (system) notices.push(`${server}: /proc, /sys and /dev were skipped. To search one of them, add it as a folder.`);
      }
      if (notices.length > 0) this.postMessage({ type: 'searchNotice', searchId, notices });
    };

    /** The folder as the server knows it: a leading ~ and a relative path start at the home folder. */
    const resolveFolder = async (connection: SSHConnection, typed: string): Promise<string> => {
      const folder = normalizeTypedPath(connection, typed);
      let full = folder;
      if (!folder.startsWith('/')) {
        const home = (await connection.resolveHomePath()).replace(/\/+$/, '');
        full = folder === '~' ? home : `${home}/${folder.replace(/^~\//, '')}`;
      }
      return full.replace(/\/+$/, '') || '/';
    };
    const excludesFor = (connection: SSHConnection, folder: string, server: string): string => {
      if (folder !== '/' || isWindowsServer(connection)) return effectiveExcludePattern;
      skippedOn(server).system = true;
      return [effectiveExcludePattern, ...SYSTEM_FOLDERS].filter(Boolean).join(',');
    };

    const runSearchFiles = async (
      connection: SSHConnection, server: string, paths: string | string[], include: string, exclude: string,
      patternRoot?: string,
    ): Promise<WebviewSearchResult[]> => {
      const results = await connection.searchFiles(paths, query, {
        searchContent: !findFiles,
        caseSensitive,
        regex,
        wholeWord: !!wholeWord,
        filePattern: include || '*',
        excludePattern: exclude || undefined,
        maxResults: limit,
        signal,
        nativeTools,
        fileList: Array.isArray(paths),
        patternRoot,
        onSkipped: ({ missing, unreadable, failed }) => {
          if (failed) skippedOn(server).failed = failed;
          // A file of a batch that is gone was deleted during the search
          if (!Array.isArray(paths)) missing.forEach((m) => skippedOn(server).missing.add(m));
          unreadable.forEach((u) => skippedOn(server).unreadable.add(u));
        },
      });
      return toWebviewResults(connection, results);
    };
    const toWebviewResults = (
      connection: SSHConnection, results: Awaited<ReturnType<SSHConnection['searchFiles']>>,
    ): WebviewSearchResult[] => results.map((r) => ({
      ...r,
      modified: r.modified ? r.modified.getTime() : undefined,
      connectionId: connection.id,
      connectionName: connection.host.name,
    }));
    const activityLabel = `${findFiles ? 'Find' : 'Search'}: "${query.substring(0, 30)}${query.length > 30 ? '...' : ''}"`;
    const startSearchActivity = (connection: SSHConnection, detail: string): string => {
      const id = activityService.startActivity('search', connection.id, connection.host.name, activityLabel, {
        detail,
        cancellable: true,
        onCancel: () => this.cancelSearch(searchId),
      });
      searchActivityIds.push(id);
      return id;
    };

    try {
      if (useServerList) {
        // === New serverList-based search ===
        infoLog('search', 'begin', { mode: findFiles ? 'findFiles' : 'content', query: query.slice(0, 80), servers: checkedServers.length });

        const labelOf = (server: ServerSearchEntry) => `${server.hostConfig.name} (${server.hostConfig.username})`;

        // Phase 1: Resolve connections (auto-connect if needed) using Promise.allSettled
        const connectionMap = new Map<string, SSHConnection>();
        const foldersMap = new Map<string, SearchPath[]>();
        const addServer = async (server: ServerSearchEntry, connection: SSHConnection) => {
          // Backstop: remote search needs find/grep over a shell. FTP scopes are
          // already excluded at entry, but never call searchFiles on one.
          if (!hasCapability(connection, 'supportsSearch')) return;
          // Filter out redundant child paths (already covered by parent)
          // Default to / if no paths specified (user checked server without adding paths)
          const folders = server.searchPaths.length > 0
            ? server.searchPaths.filter((sp) => !sp.redundantOf)
            : [{ path: '/' }];
          try {
            foldersMap.set(server.id, await Promise.all(
              folders.map(async (sp) => ({ ...sp, path: await resolveFolder(connection, sp.path) }))
            ));
            connectionMap.set(server.id, connection);
          } catch (error) {
            addFailure(labelOf(server), (error as Error).message);
          }
        };
        const connectPromises = checkedServers.map(async (server) => {
          const closing = this.autoDisconnects.get(server.id);
          if (closing) await closing;
          if (signal.aborted) return;

          // Try to resolve existing connection
          let connection = this.connectionResolver?.(server.id);

          if (connection) {
            await addServer(server, connection);
            return;
          }

          // Auto-connect if disconnected and has credentials
          if (!server.connected && server.credential && this.autoConnectCallback) {
            server.status = 'connecting';
            this.sendState();

            try {
              connection = await this.autoConnectCallback(server.hostConfig, server.credential);
              if (connection) {
                // Also when cancelled during the connect: the cleanup must know the connection
                this.autoConnectedIds.add(server.id);
                server.connected = true;
                server.status = undefined;
                server.error = undefined;
              }
              if (signal.aborted) return;

              if (connection) {
                await addServer(server, connection);
              } else {
                server.status = 'failed';
                server.error = 'Connection returned undefined';
                addFailure(labelOf(server), 'Connection failed');
              }
            } catch (error) {
              if (signal.aborted) return;
              server.status = 'failed';
              server.error = (error as Error).message;
              addFailure(labelOf(server), (error as Error).message);
            }
            this.sendState();
          } else if (!server.connected) {
            server.status = 'failed';
            server.error = 'No credentials available';
            addFailure(labelOf(server), 'No credentials');
            this.sendState();
          } else {
            addFailure(labelOf(server), 'The connection was lost and is reconnecting. Search again when it is back.');
          }
        });

        await Promise.allSettled(connectPromises);
        if (signal.aborted) return;

        // Phase 2: Search each server's non-redundant paths in parallel with progressive results
        // Per-search counters (local — multiple searches can run concurrently)
        const globalSeen = new Set<string>();
        let completedCount = 0;
        let totalCount = 0;
        this.lastSearchConnectionMap = connectionMap;

        // Abort all workers the first time the result limit is reached. Without
        // this, workers keep dispatching new dir listings for every remaining
        // path and the extension keeps posting empty `searchBatch` messages —
        // each of which triggers a full DOM rebuild on the webview, which is
        // what historically caused the "open file + wait ~1 minute = crash"
        // symptom on wide queries against large servers. SIGTERM is wired to
        // the abortController in each worker's grep stream so remote grep
        // processes exit cleanly.
        let limitReached = false;
        const maybeAbortOnLimit = () => {
          if (limitReached) return;
          if (globalSeen.size < maxResults) return;
          limitReached = true;
          infoLog('search', 'limit-reached-abort', {
            searchId, totalResults: globalSeen.size, limit: maxResults,
          });
          try { abortController.abort(); } catch { /* ignore */ }
        };

        const stopActivity = (activityId: string) => {
          if (limitReached) activityService.completeActivity(activityId, 'stopped: result limit reached');
          else activityService.cancelActivity(activityId);
        };

        let doneSent = false;
        const postBatch = async (results: WebviewSearchResult[], done: boolean) => {
          if (!this.activeSearches.has(searchId)) return; // cancelled
          if (done) doneSent = true;
          await this.postSearchBatchChunked({
            searchId, results, totalResults: globalSeen.size, completedCount, totalCount,
            hitLimit: globalSeen.size >= maxResults, limit, done,
          });
        };

        const globalParallelProcesses = config.get<number>('searchParallelProcesses', 5);

        // Servers whose tools refuse the regular expression: every further command would fail too
        const regexRefusedBy = new Set<string>();

        /** Run one search command, and send its results to the panel. */
        const searchPart = async (
          server: ServerSearchEntry,
          label: string,
          connection: SSHConnection,
          detail: string,
          search: () => Promise<{ results: WebviewSearchResult[]; note?: string }>,
          isDone: () => boolean,
        ): Promise<void> => {
          if (signal.aborted) return;
          const activityId = startSearchActivity(connection, detail);
          let unique: WebviewSearchResult[] = [];
          try {
            const { results, note = '' } = await search();
            if (signal.aborted) {
              stopActivity(activityId);
              return;
            }
            diagLog('search', 'server-result', { server: label, count: results.length, note });
            activityService.completeActivity(activityId, `${results.length} results${note}`);
            if (results.length > 0) this.autoConnectedIds.delete(server.id);
            unique = results.filter((r) => {
              const key = `${r.connectionId}:${r.path}:${r.line || 0}`;
              if (globalSeen.has(key)) return false;
              globalSeen.add(key);
              return true;
            });
            maybeAbortOnLimit();
          } catch (error) {
            if (signal.aborted) {
              stopActivity(activityId);
              return;
            }
            const reason = (error as Error).message;
            infoLog('search', 'server-failed', { server: label, errorMessage: reason });
            activityService.failActivity(activityId, reason);
            if (reason.startsWith('This regular expression')) {
              regexRefusedBy.add(server.id);
              addFailure(labelOf(server), reason);
            } else {
              addFailure(label, reason);
            }
          }
          completedCount++;
          await postBatch(unique, isDone());
        };

        const partPromises: Promise<void>[] = [];

        for (const server of checkedServers) {
          const connection = connectionMap.get(server.id);
          if (!connection) continue; // failed to connect
          const activePaths = foldersMap.get(server.id) ?? [];

          // Per-server worker count (override or global default)
          const parallelProcesses = server.maxSearchProcesses ?? globalParallelProcesses;

          for (const sp of activePaths) {
            if (signal.aborted) break;
            const label = `${labelOf(server)}: ${sp.path}`;
            const excludePattern = excludesFor(connection, sp.path, labelOf(server));
            const indexed = !!useIndex && !!findFiles && !sp.isFile;

            // File-level worker pool: list entries per directory level, batch files to workers.
            // On Windows every command takes a second to start, so there one searches it all.
            if (parallelProcesses > 1 && !sp.isFile && !indexed && !isWindowsServer(connection)) {
              // 32KB batch limit — safe across all server OS variants (Linux, macOS, FreeBSD, Solaris, AIX)
              const MAX_BATCH_BYTES = 32_000;
              // listEntries sees one folder only: it gets plain name patterns. pathFilter
              // decides, from the path below the start folder.
              const listEntriesPattern = (includePattern && !/[{/]/.test(includePattern))
                ? includePattern : undefined;
              const pathFilter = createPathFilter(includePattern, excludePattern);
              const relativeStart = sp.path === '/' ? 1 : sp.path.length + 1;

              const poolPromise = (async () => {
                const workQueue: Array<{ type: 'dir'; path: string } | { type: 'files'; filePaths: string[] }> = [];
                let workIndex = 0;
                let pendingDirListings = 0;

                workQueue.push({ type: 'dir', path: sp.path });

                totalCount += workQueue.length;
                diagLog('search', 'worker-pool-start', { path: sp.path, initialItems: workQueue.length, workers: parallelProcesses });

                // Dynamic worker tracking — always target the full configured count;
                // workers auto-exit when queue is empty and ramp up as work is discovered
                let desiredWorkerCount = parallelProcesses;
                let activeWorkerCount = 0;
                const allWorkerPromises: Promise<void>[] = [];
                const poolKey = JSON.stringify([searchId, server.id, sp.path]);

                // Safe done check: only true when ALL work is complete (no pending dir listings, queue fully consumed)
                const isDone = () => completedCount >= totalCount && pendingDirListings === 0 && workIndex >= workQueue.length;

                const runWorker = async (): Promise<void> => {
                  activeWorkerCount++;
                  try {
                  while (!signal.aborted && globalSeen.size < maxResults && !regexRefusedBy.has(server.id)) {
                    // Graceful shrink: if more workers than desired, exit (keep at least 1)
                    if (activeWorkerCount > desiredWorkerCount && activeWorkerCount > 1) return;
                    // Wait for in-flight dir listings before exiting — they may push new items
                    while (workIndex >= workQueue.length) {
                      if (signal.aborted || pendingDirListings === 0) return; // truly done — all dirs explored
                      await new Promise(r => setTimeout(r, 50));
                    }
                    const item = workQueue[workIndex++];

                    if (item.type === 'dir') {
                      // LIST: discover files + subdirs at this level
                      pendingDirListings++;
                      try {
                        const entries = await connection.listEntries(item.path, listEntriesPattern);
                        if (signal.aborted) return;
                        for (const u of entries.unreadable ?? []) {
                          if (u === item.path || !pathFilter.excludes(u.slice(relativeStart))) skippedOn(labelOf(server)).unreadable.add(u);
                        }
                        if (entries.missing?.length && item.path === sp.path) skippedOn(labelOf(server)).missing.add(item.path);
                        const files = entries.files.filter((f) => {
                          const relative = f.slice(relativeStart);
                          return pathFilter.includes(relative) && !pathFilter.excludes(relative);
                        });
                        const dirs = entries.dirs.filter((d) => !pathFilter.excludes(d.slice(relativeStart)));

                        // Batch files by byte size for cross-OS safety
                        const batches: string[][] = [];
                        let currentBatch: string[] = [];
                        let currentBytes = 0;
                        for (const file of files) {
                          // As in the command: quoted for sh, then again for the login shell
                          const fileBytes = Buffer.byteLength(quoteForAnyShell(`'${escapeForSingleQuotes(file)}'`));
                          if (currentBytes + fileBytes > MAX_BATCH_BYTES && currentBatch.length > 0) {
                            batches.push(currentBatch);
                            currentBatch = [];
                            currentBytes = 0;
                          }
                          currentBatch.push(file);
                          currentBytes += fileBytes;
                        }
                        if (currentBatch.length > 0) batches.push(currentBatch);

                        // Push file batches and subdirs to work queue
                        for (const batch of batches) {
                          workQueue.push({ type: 'files', filePaths: batch });
                        }
                        for (const dir of dirs) {
                          workQueue.push({ type: 'dir', path: dir });
                        }

                        // Update totalCount: add new items (file batches + subdirs) discovered by this dir
                        const newItems = batches.length + dirs.length;
                        totalCount += newItems;

                        // Ramp up workers as queue grows (initial queue may be small).
                        // Respect the global cap across all pools to avoid event-loop
                        // saturation.
                        while (
                          activeWorkerCount < desiredWorkerCount &&
                          this.totalActiveSearchWorkers() < SearchPanel.MAX_GLOBAL_SEARCH_WORKERS &&
                          workQueue.length > workIndex
                        ) {
                          if (!addWorker()) break;
                        }

                        // Dir listing done — decrement pending BEFORE done check
                        pendingDirListings--;
                        completedCount++;
                        await postBatch([], isDone());
                      } catch {
                        // listEntries failed — fallback to recursive grep on this dir, with the
                        // patterns as they are written: for the start folder.
                        pendingDirListings--;
                        await searchPart(server, label, connection, `in ${item.path} (fallback)`, async () => ({
                          results: await runSearchFiles(connection, labelOf(server), item.path, includePattern, excludePattern, sp.path),
                        }), isDone);
                      }
                    } else if (item.type === 'files') {
                      // SEARCH: grep this batch of files, which pathFilter already checked
                      await searchPart(server, label, connection, `${item.filePaths.length} files`, async () => ({
                        results: await runSearchFiles(connection, labelOf(server), item.filePaths, '', ''),
                      }), isDone);
                    }
                  }
                  } finally {
                    activeWorkerCount--;
                  }
                };

                // Register pool controller for dynamic worker adjustment
                let fullDesiredCount = parallelProcesses;
                const addWorker = () => {
                  const before = activeWorkerCount;
                  allWorkerPromises.push(runWorker());
                  return activeWorkerCount > before; // a worker without work ends at once
                };
                this.activeWorkerPools.set(poolKey, {
                  get desiredWorkerCount() { return desiredWorkerCount; },
                  set desiredWorkerCount(v: number) { desiredWorkerCount = v; },
                  get fullWorkerCount() { return fullDesiredCount; },
                  set fullWorkerCount(v: number) { fullDesiredCount = v; },
                  get activeWorkerCount() { return activeWorkerCount; },
                  addWorker,
                });
                this.poolConnectionMap.set(poolKey, server.id);
                this.searchPoolMap.set(poolKey, searchId);
                this._updateSearchPriority?.();

                // Spawn initial workers (only as many as queue items; more spawn as work is discovered)
                const initialWorkers = Math.min(desiredWorkerCount, workQueue.length);
                for (let wi = 0; wi < initialWorkers; wi++) {
                  allWorkerPromises.push(runWorker());
                }
                // Await all workers (including dynamically added ones)
                while (true) {
                  const len = allWorkerPromises.length;
                  await Promise.all(allWorkerPromises);
                  if (allWorkerPromises.length === len) break;
                }
                this.activeWorkerPools.delete(poolKey);
                this.poolConnectionMap.delete(poolKey);
                this.searchPoolMap.delete(poolKey);
                this._updateSearchPriority?.();
              })();

              partPromises.push(poolPromise);
              continue; // skip single-path fallthrough
            }

            // Single search (no parallel split or fallback)
            totalCount++;
            partPromises.push(searchPart(server, label, connection, `in ${sp.path}`, async () => {
              let note = '';
              // Opt-in indexed filename search. Precedence:
              // (1) client snapshot (instant, 0 round-trips, any server) →
              // (2) server plocate/locate → (3) live find. Falls through on miss.
              if (indexed) {
                const snap = FilenameIndexService.getInstance()
                  .search(connection, sp.path, query, caseSensitive, limit, includePattern, excludePattern);
                if (snap) {
                  return {
                    results: toWebviewResults(connection, snap.results),
                    note: ` [client index, ${formatIndexAge(Date.now() - snap.timestamp)}]`,
                  };
                }
                const fromServer = await connection.searchIndexed(sp.path, query, {
                  caseSensitive, filePattern: includePattern, excludePattern, maxResults: limit, signal,
                });
                if (signal.aborted) return { results: [] };
                if (fromServer) {
                  const age = fromServer.dbMTimeMs ? formatIndexAge(Date.now() - fromServer.dbMTimeMs) : 'unknown age';
                  return { results: toWebviewResults(connection, fromServer.results), note: ` [${fromServer.tool} index, ${age}]` };
                }
                note = ' [no file index — used live find]';
              }
              return { results: await runSearchFiles(connection, labelOf(server), sp.path, includePattern, excludePattern), note };
            }, () => completedCount >= totalCount));
          }
        }

        await Promise.all(partPromises);

        // The limit, a refused expression or a failed connection end a search early
        if (!doneSent) await postBatch([], true);
        if (this.activeSearches.has(searchId)) {
          postNotices();
          showFailures();
        }
        infoLog('search', 'complete', { totalResults: globalSeen.size, failedScopes: failures.length });
      } else {
        // === Legacy searchScopes-based search ===
        infoLog('search', 'legacy/begin', { query: query.slice(0, 80), scopes: legacyScopes.length });

        const uniqueScopes = new Map<string, SearchScope>();
        for (const scope of legacyScopes) {
          if (!uniqueScopes.has(scope.id)) {
            uniqueScopes.set(scope.id, scope);
          }
        }

        const searchPromises = Array.from(uniqueScopes.values()).map(async (scope) => {
          if (signal.aborted) return [];

          const connection = this.connectionResolver
            ? (this.connectionResolver(scope.connection.id) || scope.connection)
            : scope.connection;

          // Backstop: remote search needs find/grep over a shell; FTP connections have
          // no searchFiles. Default scopes are already FTP-filtered at the showSearch
          // entry, but a scope can also arrive via searchInScope — skip rather than hit
          // a runtime "searchFiles is not a function" TypeError. Mirrors the server-list
          // branch guard above.
          if (!hasCapability(connection, 'supportsSearch')) {
            diagLog('search', 'legacy/scope-skipped-no-search', { scope: scope.displayName, connectionId: connection.id });
            return [];
          }

          const activityId = startSearchActivity(connection, `in ${scope.path}`);

          try {
            const folder = await resolveFolder(connection, scope.path);
            const mappedResults = await runSearchFiles(
              connection, connection.host.name, folder, includePattern, excludesFor(connection, folder, connection.host.name));

            if (signal.aborted) {
              activityService.cancelActivity(activityId);
              return [];
            }

            diagLog('search', 'legacy/scope-result', { scope: scope.displayName, count: mappedResults.length });
            activityService.completeActivity(activityId, `${mappedResults.length} results`);
            return mappedResults;
          } catch (error) {
            infoLog('search', 'legacy/scope-failed', { scope: scope.displayName, errorMessage: (error as Error).message });
            activityService.failActivity(activityId, (error as Error).message);
            if (!signal.aborted) addFailure(scope.displayName, (error as Error).message);
            return [];
          }
        });

        const allResults = (await Promise.all(searchPromises)).flat();
        infoLog('search', 'legacy/complete', { totalResults: allResults.length, failedScopes: failures.length });

        if (signal.aborted) return;

        const seen = new Set<string>();
        const uniqueResults = allResults.filter((r) => {
          const key = `${r.connectionId}:${r.path}:${r.line || 0}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        const hitLimit = uniqueResults.length >= maxResults;

        const scopeServerMap = new Map<string, string>();
        for (const scope of legacyScopes) {
          scopeServerMap.set(scope.connection.id, scope.connection.host.name);
        }
        const scopeServers = Array.from(scopeServerMap.entries()).map(([id, name]) => ({ id, name }));

        this.postMessage({ type: 'results', results: uniqueResults, query, hitLimit, limit, scopeServers, searchId });
        postNotices();
        showFailures();
      }
    } catch (error) {
      if (!signal.aborted) {
        this.postMessage({ type: 'error', message: (error as Error).message, searchId });
      }
      for (const id of searchActivityIds) {
        activityService.failActivity(id, 'Search error');
      }
    } finally {
      this.activeSearches.delete(searchId);
      // Clean up THIS search's pools (not other concurrent searches')
      this.removePools(searchId);

      // Clean up auto-connected servers with no results
      for (const server of checkedServers) {
        if (!this.autoConnectedIds.has(server.id) || this.isServerInUse(server.id)) continue;
        this.autoConnectedIds.delete(server.id);
        diagLog('search', 'auto-disconnect', { connectionId: server.id, reason: 'no-results' });
        const closing = (async () => {
          try {
            await this.autoDisconnectCallback?.(server.id);
            // Update server state (the list may have been replaced since the search began)
            const current = this.serverList.find((s) => s.id === server.id);
            if (current) {
              current.connected = false;
              current.status = undefined;
            }
          } catch (e) {
            infoLog('search', 'auto-disconnect/failed', { connectionId: server.id, error: String(e) });
          } finally {
            this.autoDisconnects.delete(server.id);
          }
        })();
        this.autoDisconnects.set(server.id, closing);
        await closing;
      }

      // Recalculate priority for remaining searches
      this._updateSearchPriority?.();

      // Clean up priority throttling if no more searches
      if (this.activeSearches.size === 0) {
        if (this.priorityThrottleDisposable) {
          this.priorityThrottleDisposable.dispose();
          this.priorityThrottleDisposable = null;
          this._updateSearchPriority = null;
        }
      }
      this.sendState();
    }
  }

  /**
   * Returns true if childPath is a strict child of parentPath.
   * Handles root "/" correctly: every absolute path is a child of "/".
   */
  private static isChildPath(childPath: string, parentPath: string): boolean {
    if (parentPath === '/') return childPath !== '/';
    return childPath.startsWith(parentPath + '/');
  }

  /**
   * Detect redundant child paths (same server) and cross-user overlapping paths (same host).
   * Same-user child paths: grayed out, NOT searched (saves resources).
   * Cross-user overlaps: warned but still searched (different permissions).
   */
  private detectRedundancy(): void {
    // Reset all flags first
    for (const server of this.serverList) {
      for (const sp of server.searchPaths) {
        sp.redundantOf = undefined;
        sp.overlapWarning = undefined;
      }
    }

    // Same-server, same-user: child-path redundancy
    for (const server of this.serverList) {
      if (!server.checked) continue;
      for (const sp of server.searchPaths) {
        for (const other of server.searchPaths) {
          if (other === sp) continue;
          if (other.path === '/' && isSystemFolder(sp.path)) continue; // "/" leaves these out
          if (sp.path === other.path || SearchPanel.isChildPath(sp.path, other.path)) {
            sp.redundantOf = other.path;
            break;
          }
        }
      }
    }

    // Cross-user overlap: same host, different user
    for (const server of this.serverList) {
      if (!server.checked) continue;
      const serverKey = buildServerKey(server.hostConfig);

      for (const sp of server.searchPaths) {
        if (sp.redundantOf) continue; // already grayed, skip overlap check

        for (const other of this.serverList) {
          if (other === server || !other.checked) continue;
          if (buildServerKey(other.hostConfig) !== serverKey) continue;

          for (const otherPath of other.searchPaths) {
            if (sp.path === otherPath.path ||
                SearchPanel.isChildPath(sp.path, otherPath.path) ||
                SearchPanel.isChildPath(otherPath.path, sp.path)) {
              sp.overlapWarning = `Overlaps with ${other.hostConfig.username}@${other.hostConfig.name} ${otherPath.path}`;
              break;
            }
          }
          if (sp.overlapWarning) break;
        }
      }
    }
  }

  /**
   * Post message to webview
   */
  private postMessage(msg: unknown): void {
    // Gate the diag data construction behind isDiagEnabled() — JSON.stringify on
    // a 10k-result searchBatch payload allocates megabytes of string per batch,
    // and that work would happen unconditionally even when logging is off.
    if (isDiagEnabled()) {
      try {
        const m = msg as { type?: string };
        diagLog('search-panel', 'post', {
          type: m && typeof m.type === 'string' ? m.type : 'unknown',
        });
      } catch { /* never let logging break postMessage */ }
    }
    if (this.panel) {
      this.panel.webview.postMessage(msg);
    }
  }

  /**
   * Post a search batch in size-bounded chunks, yielding to the event loop
   * between each chunk. A single grep task can produce thousands of matching
   * lines (one greppable file with many hits); shipping that to the webview
   * as one IPC message serializes megabytes of JSON in a single tick. With
   * many parallel workers, the cumulative serialization work blocks the
   * event loop past VS Code's extension-host watchdog (~10s) and the host
   * is force-killed without a JS error. The chunk size is small enough that
   * each post is bounded; the yield gives VS Code's IPC and watchdog a
   * chance to make forward progress.
   */
  private async postSearchBatchChunked(args: {
    searchId: number;
    results: WebviewSearchResult[];
    totalResults: number;
    completedCount: number;
    totalCount: number;
    hitLimit: boolean;
    limit: number;
    done: boolean;
  }): Promise<void> {
    const POST_CHUNK = 500;
    const total = args.results.length;
    if (total <= POST_CHUNK) {
      this.postMessage({
        type: 'searchBatch',
        searchId: args.searchId,
        results: args.results,
        totalResults: args.totalResults,
        completedCount: args.completedCount,
        totalCount: args.totalCount,
        hitLimit: args.hitLimit,
        limit: args.limit,
        done: args.done,
      });
      await new Promise<void>((r) => setImmediate(r));
      return;
    }
    const chunkCount = Math.ceil(total / POST_CHUNK);
    for (let ci = 0; ci < chunkCount; ci++) {
      const start = ci * POST_CHUNK;
      const slice = args.results.slice(start, start + POST_CHUNK);
      const isLast = ci === chunkCount - 1;
      this.postMessage({
        type: 'searchBatch',
        searchId: args.searchId,
        results: slice,
        totalResults: args.totalResults,
        // Only the last chunk advances the visible completedCount and signals
        // done — earlier chunks keep the same count so the UI does not show
        // false "task complete" mid-task.
        completedCount: isLast ? args.completedCount : Math.max(0, args.completedCount - 1),
        totalCount: args.totalCount,
        hitLimit: isLast ? args.hitLimit : false,
        limit: args.limit,
        done: isLast ? args.done : false,
      });
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  /** Generate a CSP nonce per webview load. */
  private static makeNonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < 32; i++) {
      s += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return s;
  }

  /**
   * Get webview HTML content
   */
  private getWebviewContent(): string {
    if (!this.panel) {
      throw new Error('SearchPanel.getWebviewContent called before panel was created');
    }
    if (!this.extensionContext) {
      throw new Error('SearchPanel.getWebviewContent called before extensionContext was set');
    }
    const webview = this.panel.webview;
    const nonce = SearchPanel.makeNonce();
    const cspSource = webview.cspSource;

    const mediaRoot = vscode.Uri.joinPath(this.extensionContext.extensionUri, 'media', 'search');
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.js'));
    const stylesUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.css'));

    const csp = [
      `default-src 'none'`,
      `script-src ${cspSource} 'nonce-${nonce}'`,
      `style-src ${cspSource} 'unsafe-inline'`,
      `img-src ${cspSource} data:`,
      `font-src ${cspSource}`,
    ].join('; ');

    const htmlPath = path.join(this.extensionContext.extensionPath, 'media', 'search', 'index.html');
    let html = fs.readFileSync(htmlPath, 'utf8');
    html = html
      .replace('__CSP__', csp)
      .replace('__STYLES_URI__', stylesUri.toString())
      .replace('__SCRIPT_URI__', scriptUri.toString())
      .replace('__NONCE__', nonce);

    diagLog('search-panel', 'load-html', {
      htmlPath,
      nonceLen: nonce.length,
      bytes: html.length,
    });

    return html;
  }

  /**
   * Dispose resources
   */
  public dispose(): void {
    infoLog('search-panel', 'dispose', {});
    if (this.panel) {
      this.panel.dispose();
    }
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
    SearchPanel.instance = undefined;
  }
}

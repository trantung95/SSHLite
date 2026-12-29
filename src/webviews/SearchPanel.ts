import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SSHConnection } from '../connection/SSHConnection';
import { hasCapability } from '../utils/capabilityGuard';
import { ConnectionManager } from '../connection/ConnectionManager';
import { ConnectionState, IHostConfig } from '../types';
import { buildServerKey, describeRoute } from '../utils/hostId';
import { SavedCredential } from '../services/CredentialService';
import { ActivityService } from '../services/ActivityService';
import { FilenameIndexService, SYSTEM_FOLDERS } from '../services/FilenameIndexService';
import { TerminalService } from '../services/TerminalService';
import { SearchMatchOptions } from '../utils/searchMatch';
import { isWindowsServer, normalizeTypedPath } from '../utils/windowsServer';
import { infoLog, diagLog, isDiagEnabled } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';

/** Default exclude patterns matching VS Code's files.exclude + search.exclude defaults */
// With "**/", because ".git" alone means "*.git", as in VS Code
const DEFAULT_SEARCH_EXCLUDES = '**/.git,**/.svn,**/.hg,**/CVS,**/.DS_Store,**/node_modules,**/bower_components,*.code-search';

/** Parallel processes of a search on one server: the default is the one of package.json. */
const DEFAULT_WORKERS = 2;
const MAX_WORKERS = 10;

const clampWorkers = (value: number): number => Math.max(1, Math.min(MAX_WORKERS, value));

/** Servers refuse more than about ten channels per connection, and the user needs some too. */
const MAX_COMMANDS_PER_SERVER = 5;
/** On top of those, so that a new search starts at once while kept ones use all five */
const FIRST_COMMANDS_PER_SERVER = 2;
/** A cancelled command keeps its place until it has ended on the server, but no longer than this. */
const CANCELLED_COMMAND_MS = 2000;

/** One command of a search. It puts what runs on the server in `place`, because a cancelled search does not wait for that. */
type SearchCommand = (workers: number, place: { work?: Promise<unknown> }) => Promise<void>;

/** Rows go to the page after this time, or as soon as one message is full. */
const SEND_INTERVAL_MS = 100;
const POST_CHUNK = 500;

/** So many rows are handled in one go; the editor answers in between. */
const TAKE_CHUNK = 2000;

/** What starts by itself on a new connection, so it does not show that the user works there */
const AUTOMATIC_ACTIVITIES = new Set(['connect', 'disconnect', 'preload']);

const RECONNECTING = 'The connection was lost and is reconnecting. Search again when it is back.';

/** "a; b; c and 7 more" */
function firstFew(items: string[], separator: string): string {
  const shown = items.slice(0, 3).map((s) => (s.length > 200 ? s.slice(0, 200) + '...' : s)).join(separator);
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
}

/** "3 days ago" */
function formatAgo(timestamp: number): string {
  const minutes = Math.floor((Date.now() - timestamp) / 60000);
  const [count, unit] = minutes < 60 ? [minutes, 'minute']
    : minutes < 60 * 24 ? [Math.floor(minutes / 60), 'hour']
    : [Math.floor(minutes / (60 * 24)), 'day'];
  return count < 1 ? 'just now' : `${count} ${unit}${count === 1 ? '' : 's'} ago`;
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

/** Rows as a connection returns them */
type ServerRows = Awaited<ReturnType<SSHConnection['searchFiles']>>;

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
  | { type: 'openResult'; result: WebviewSearchResult; line?: number; query?: string } & SearchMatchOptions
  | { type: 'revealInTree'; result: WebviewSearchResult }
  | { type: 'increaseLimit' }
  | { type: 'cancelSearch'; searchId?: number }
  | { type: 'keepSearch'; searchId: number }
  | { type: 'ready' }
  | { type: 'toggleServer'; serverId: string; checked: boolean }
  | { type: 'toggleServers'; serverIds: string[]; checked: boolean }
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

  // Servers a search connected itself, where it found nothing so far and the user does nothing.
  // They belong to the panel, not to one search: the last search that uses such a server
  // disconnects it. `firstListing` is the first folder listing after the login: the tree makes
  // that one itself. The activity list still has what an earlier connection did before `since`.
  private autoConnectedIds: Map<string, { since: number; firstListing?: string }> = new Map();
  private autoLogins: Map<string, Promise<SSHConnection>> = new Map();
  private autoDisconnects: Map<string, Promise<void>> = new Map();
  private useWatcher: vscode.Disposable | undefined;

  // Search commands per server that run or wait for their turn, the newest search first
  private commandQueues: Map<string, Array<{
    waiting: SearchCommand[];
    running: number;
    signal: AbortSignal;
    onEmpty: () => void;
  }>> = new Map();
  // Commands that a server still runs, also those of cancelled searches
  private commandsOnServer: Map<string, number> = new Map();

  // Server list state (cross-server search model)
  private serverList: ServerSearchEntry[] = [];
  private findFilesMode: boolean = false;
  private sortOrder: 'checked' | 'name' = 'checked';
  private extensionContext?: vscode.ExtensionContext;

  // Callbacks
  private openFileCallback?: (connectionId: string, remotePath: string, line?: number, searchQuery?: string, options?: SearchMatchOptions) => Promise<void>;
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
  public setOpenFileCallback(callback: (connectionId: string, remotePath: string, line?: number, searchQuery?: string, options?: SearchMatchOptions) => Promise<void>): void {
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
   * Returns SSHConnection on success. On failure it throws the reason, or returns undefined.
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
      if (old) {
        entry.status = old.status;
        entry.error = old.error;
      }
      // Preserve per-server process override from old list
      if (old?.maxSearchProcesses !== undefined) {
        entry.maxSearchProcesses = old.maxSearchProcesses;
      }
    }

    // Apply persisted per-server search settings
    const savedSettings = this.loadServerSearchSettings();
    for (const entry of entries) {
      const saved = savedSettings[entry.id]?.maxSearchProcesses;
      if (entry.maxSearchProcesses === undefined && saved) {
        entry.maxSearchProcesses = clampWorkers(saved);
      }
    }

    this.serverList = entries;
    this.detectOverlaps();
    this.sendState();
  }

  /**
   * Update a server's connection state (called when connections change externally).
   */
  public updateServerConnection(connectionId: string, connected: boolean): void {
    const server = this.serverList.find((s) => s.id === connectionId);
    // During a login of a search the connection exists, but it is not usable yet
    if (server && !this.autoLogins.has(connectionId)) {
      server.connected = connected;
      server.disabled = !connected && server.credential === null;
      if (connected) {
        server.status = undefined;
        server.error = undefined;
      }
      this.sendState();
    }
  }

  /** Change what the list shows about a server. The list may be a new one since the search began. */
  private changeServer(serverId: string, changes: Partial<ServerSearchEntry>): void {
    const server = this.serverList.find((s) => s.id === serverId);
    if (server) Object.assign(server, changes);
    this.sendState();
  }

  /** The number of parallel search processes on a server */
  private workersOf(serverId?: string): number {
    return this.serverList.find((s) => s.id === serverId)?.maxSearchProcesses
      ?? clampWorkers(vscode.workspace.getConfiguration('sshLite').get<number>('searchParallelProcesses', DEFAULT_WORKERS));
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

  /** Keep the Workers number of a server whose id changes, for example with a new port or jump host. */
  public async copyWorkers(fromId: string, toId: string): Promise<void> {
    const settings = this.loadServerSearchSettings();
    if (settings[fromId]) {
      await this.saveServerSearchSettings({ ...settings, [toId]: settings[fromId] });
    }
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
      // Check for duplicate path
      if (!server.searchPaths.some((p) => p.path === scopePath)) {
        server.searchPaths.push({ path: scopePath, isFile: isFile || false });
      }
      // Auto-check the server (additive — does NOT uncheck other servers)
      server.checked = true;
      this.detectOverlaps();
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
   * Without any path left the whole server is searched, as before the first one was added.
   */
  public removeServerPath(serverId: string, pathIndex: number): void {
    const server = this.serverList.find((s) => s.id === serverId);
    if (server && pathIndex >= 0 && pathIndex < server.searchPaths.length) {
      server.searchPaths.splice(pathIndex, 1);
      this.detectOverlaps();
      this.sendState();
    }
  }

  /**
   * Toggle a server's checked state from webview
   */
  public toggleServer(serverId: string, checked: boolean): void {
    this.toggleServers([serverId], checked);
  }

  /** The same for several servers, with one answer to the webview */
  private toggleServers(serverIds: string[], checked: boolean): void {
    const servers = this.serverList.filter((s) => serverIds.includes(s.id) && !s.disabled);
    if (servers.length === 0) return;
    for (const server of servers) server.checked = checked;
    this.detectOverlaps();
    this.sendState();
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
   * The user connects this server or works on it: a search that logged in there leaves it connected.
   */
  public keepConnection(connectionId: string): void {
    if (this.autoConnectedIds.delete(connectionId)) {
      diagLog('search', 'auto-connected/kept', { connectionId });
    }
  }

  /** Called on every change of the activity list: what does the user do on servers of a search? */
  private noteUse(): void {
    for (const [serverId, auto] of this.autoConnectedIds) {
      for (const activity of ActivityService.getInstance().getActivitiesForConnection(serverId)) {
        if (activity.startTime.getTime() < auto.since) continue;
        if (AUTOMATIC_ACTIVITIES.has(activity.type) || activity.id === auto.firstListing) continue;
        if (activity.type === 'search' && /^(Search|Find): "/.test(activity.description)) continue; // a search of this panel
        if (activity.type === 'directory-load' && auto.firstListing === undefined) {
          auto.firstListing = activity.id;
          continue;
        }
        this.keepConnection(serverId);
        break;
      }
    }
  }

  /**
   * A usable connection to the server. Waits for a login that is running, whoever started it,
   * and logs in if there is none.
   */
  private async connectionFor(
    server: ServerSearchEntry, signal: AbortSignal, orStopped: <T>(work: Promise<T>) => Promise<T>,
  ): Promise<SSHConnection> {
    const closing = this.autoDisconnects.get(server.id);
    if (closing) await orStopped(closing);

    const existing = this.connectionResolver?.(server.id);
    if (existing?.state === ConnectionState.Connected) return existing;
    const login = this.autoLogins.get(server.id);
    if (login) return orStopped(login);
    if (existing?.state === ConnectionState.Connecting || ConnectionManager.getInstance().isReconnecting(server.id)) {
      return orStopped(this.loginOfUser(server.id, signal));
    }
    if (server.credential && this.autoConnectCallback) return orStopped(this.autoLogin(server, server.credential));

    const reason = server.connected ? RECONNECTING : 'No saved password or key';
    this.changeServer(server.id, { status: 'failed', error: reason });
    throw new Error(reason);
  }

  /** Log in for the searches that need this server. They all wait for the same login. */
  private autoLogin(server: ServerSearchEntry, credential: SavedCredential): Promise<SSHConnection> {
    const { id } = server;
    this.useWatcher ??= ActivityService.getInstance().onDidChangeActivities(() => this.noteUse());
    // Before the login: a click on Connect while it runs takes the server out again
    this.autoConnectedIds.set(id, { since: Date.now() });
    this.changeServer(id, { status: 'connecting', error: undefined });
    const login: Promise<SSHConnection> = Promise.resolve().then(async () => {
      try {
        const connection = await this.autoConnectCallback!(server.hostConfig, credential);
        if (!connection) throw new Error('No connection');
        if (this.autoLogins.get(id) === login) {
          this.changeServer(id, { connected: true, status: undefined, error: undefined });
        }
        return connection;
      } catch (error) {
        if (this.autoLogins.get(id) === login) {
          this.autoConnectedIds.delete(id);
          this.changeServer(id, { status: 'failed', error: (error as Error).message });
        }
        throw error;
      }
    });
    this.autoLogins.set(id, login);
    const forget = () => {
      if (this.autoLogins.get(id) === login) this.autoLogins.delete(id);
    };
    login.then(forget, forget);
    return login;
  }

  /** Wait for a login that the user started, or for the next attempt to bring back a lost connection. */
  private loginOfUser(serverId: string, signal: AbortSignal): Promise<SSHConnection> {
    const manager = ConnectionManager.getInstance();
    return new Promise((resolve, reject) => {
      let tried = false;
      const check = () => {
        const connection = this.connectionResolver?.(serverId);
        const connected = connection?.state === ConnectionState.Connected;
        tried ||= connection?.state === ConnectionState.Connecting;
        const reconnecting = manager.isReconnecting(serverId);
        // A failed login removes its connection from the list
        if (!connected && !signal.aborted && (connection || (reconnecting && !tried))) return;
        changes.dispose();
        if (connected) resolve(connection);
        else reject(new Error(reconnecting ? RECONNECTING : manager.getLastConnectionAttempt(serverId)?.errorMessage ?? 'No connection'));
      };
      // Later than the event: a click on Connect ends the reconnecting first, and then logs in
      const changes = manager.onDidChangeConnections(() => queueMicrotask(check));
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  }

  /** Disconnect the servers that searches connected and nobody needs any more. */
  private async closeUnusedConnections(serverIds: Iterable<string>): Promise<void> {
    await Promise.all([...serverIds].map(async (id) => {
      if (!this.autoConnectedIds.has(id) || this.isServerInUse(id)) return;
      const connection = this.connectionResolver?.(id);
      const forwards = [...connection?.getActiveForwards?.() ?? [], ...connection?.getActiveReverseForwards?.() ?? []];
      const terminals = TerminalService.getInstance().getTerminalCount(id);
      this.autoConnectedIds.delete(id);
      if (terminals > 0 || forwards.length > 0) return;

      diagLog('search', 'auto-disconnect', { connectionId: id, reason: 'no-results' });
      this.autoLogins.delete(id); // disconnecting ends a login that still runs
      const closing = (async () => {
        try {
          await this.autoDisconnectCallback?.(id);
          this.changeServer(id, { connected: false, status: undefined });
        } catch (e) {
          infoLog('search', 'auto-disconnect/failed', { connectionId: id, error: String(e) });
        } finally {
          this.autoDisconnects.delete(id);
        }
      })();
      this.autoDisconnects.set(id, closing);
      await closing;
    }));
  }

  /**
   * Run the commands of one search on a server, a few at a time. The workers of the server are
   * shared out among the commands that run at once.
   */
  private runCommands(serverId: string, commands: SearchCommand[], signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const queue = { waiting: commands, running: 0, signal, onEmpty: resolve };
      this.commandQueues.set(serverId, [queue, ...(this.commandQueues.get(serverId) ?? [])]);
      signal.addEventListener('abort', () => this.startCommands(serverId), { once: true });
      this.startCommands(serverId);
    });
  }

  private startCommands(serverId: string): void {
    const queues = this.commandQueues.get(serverId) ?? [];
    const workers = this.workersOf(serverId);
    for (const queue of queues) {
      while (queue.waiting.length > 0) {
        const onServer = this.commandsOnServer.get(serverId) ?? 0;
        // A kept search with many folders must not hold up a new one, so the first command has places of its own.
        // After a cancel the commands only note that they were not needed.
        const max = MAX_COMMANDS_PER_SERVER + (queue.running === 0 ? FIRST_COMMANDS_PER_SERVER : 0);
        if (!queue.signal.aborted && (queue.running >= workers || onServer >= max)) break;
        const atOnce = Math.min(workers, MAX_COMMANDS_PER_SERVER, queue.running + queue.waiting.length);
        const command = queue.waiting.shift()!;
        const place: Parameters<SearchCommand>[1] = {};
        queue.running++;
        this.commandsOnServer.set(serverId, onServer + 1);
        void command(Math.ceil(workers / atOnce), place).finally(async () => {
          queue.running--;
          if (queue.running === 0 && queue.waiting.length === 0) {
            const others = this.commandQueues.get(serverId)!.filter((q) => q !== queue);
            if (others.length > 0) this.commandQueues.set(serverId, others);
            else this.commandQueues.delete(serverId);
            queue.onEmpty();
          }
          if (queue.signal.aborted && place.work) await this.endOf(place.work);
          this.commandsOnServer.set(serverId, this.commandsOnServer.get(serverId)! - 1);
          this.startCommands(serverId);
        });
      }
    }
  }

  /** Wait until a cancelled command has ended on the server, or too long. */
  private endOf(work: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, CANCELLED_COMMAND_MS);
      const ended = () => {
        clearTimeout(timer);
        resolve();
      };
      work.then(ended, ended);
    });
  }

  /**
   * Cancel ongoing search(es).
   * @param searchId If provided, cancel only that specific search (for kept-tab close).
   *                 If omitted, cancel ALL active searches.
   */
  public cancelSearch(searchId?: number): void {
    const ids = searchId === undefined ? [...this.activeSearches.keys()] : [searchId];
    if (ids.filter((id) => this.endSearch(id)).length === 0) return;

    for (const server of this.serverList) {
      if (server.status === 'connecting' && !this.isServerInUse(server.id)) server.status = undefined;
    }
    // First, so that the page does not take the end of the search for a result
    this.postMessage(searchId === undefined ? { type: 'searchCancelled' } : { type: 'searchCancelled', searchId });
    this.sendState();
    vscode.window.setStatusBarMessage('$(x) Search cancelled', 2000);
  }

  /** End everything of one search: its commands on the servers and its activities */
  private endSearch(searchId: number): boolean {
    const search = this.activeSearches.get(searchId);
    if (!search) return false;
    // Removed first: cancelling an activity calls back into cancelSearch
    this.activeSearches.delete(searchId);
    search.abortController.abort();
    for (const activityId of search.activityIds) ActivityService.getInstance().cancelActivity(activityId);
    return true;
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
        route: describeRoute(s.hostConfig),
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
      globalMaxSearchProcesses: this.workersOf(),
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
          const { caseSensitive, regex, wholeWord, findFiles } = message;
          await this.openFileCallback(message.result.connectionId, message.result.path, message.line,
            message.query ?? this.lastSearchQuery, { caseSensitive, regex, wholeWord, findFiles });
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
        // Ended before the page could know: a kept tab would wait for ever
        else this.postMessage({ type: 'searchCancelled', searchId: message.searchId });
        break;
      }

      case 'ready':
        this.sendState();
        break;

      case 'toggleServer':
        this.toggleServer(message.serverId, message.checked);
        break;

      case 'toggleServers':
        this.toggleServers(message.serverIds, message.checked);
        break;

      case 'removeServerPath':
        this.removeServerPath(message.serverId, message.pathIndex);
        break;

      case 'addServerPath': {
        const server = this.serverList.find((s) => s.id === message.serverId);
        if (server) {
          if (!server.searchPaths.some((p) => p.path === message.path)) {
            server.searchPaths.push({ path: message.path });
          }
          server.checked = true;
          this.detectOverlaps();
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
            targetServer.maxSearchProcesses = clampWorkers(message.value);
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

          // A running search takes the new number for the folders it has not started yet
          this.startCommands(message.serverId);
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

    const replaced = [...this.activeSearches].filter(([, search]) => !search.kept).map(([id]) => id);

    const abortController = new AbortController();
    const signal = abortController.signal;
    const searchId = ++this.currentSearchId;
    const searchActivityIds: string[] = [];
    const serverIds = new Set(useServerList ? checkedServers.map((s) => s.id) : []);
    this.activeSearches.set(searchId, { abortController, activityIds: searchActivityIds, kept: false, serverIds });

    // Cancel any un-kept current search (kept searches continue in background)
    for (const id of replaced) this.endSearch(id);

    this.lastSearchQuery = query;
    this.lastIncludePattern = includePattern;
    this.lastExcludePattern = excludePattern;
    this.lastCaseSensitive = caseSensitive;
    this.lastRegex = regex;
    this.lastWholeWord = !!wholeWord;
    this.findFilesMode = !!findFiles;

    // Build scope servers list for multi-server grouping (available before connections resolve)
    const labelOf = (server: ServerSearchEntry) => `${server.hostConfig.name} (${server.hostConfig.username})`;
    const scopeServers = checkedServers.map((s) => ({ id: s.id, name: labelOf(s) }));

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
        vscode.window.showWarningMessage(unlinked(`Search failed for ${failures.length} scope(s): ${firstFew(failures, '; ')}`));
      }
    };

    // Servers and folders that were not, or not completely, searched
    const notSearched = new Map<string, { connectionId: string; name: string; reason: string }>();
    const addNotSearched = (server: ServerSearchEntry, reason: string) => {
      notSearched.set(JSON.stringify([server.id, reason]), { connectionId: server.id, name: labelOf(server), reason });
    };
    const indexNotices = new Set<string>();

    // What was left out, per server
    const skipped = new Map<string, { system: boolean; missing: Set<string>; unreadable: Set<string>; failed?: string }>();
    const skippedOn = (server: string) => {
      let entry = skipped.get(server);
      if (!entry) skipped.set(server, entry = { system: false, missing: new Set(), unreadable: new Set() });
      return entry;
    };
    const postNotices = () => {
      const notices = [...indexNotices];
      for (const [server, { system, missing, unreadable, failed }] of skipped) {
        if (failed) notices.push(`${server}: the search was cut short, so results can be missing: ${failed}`);
        if (missing.size > 0) notices.push(`${server}: folder not found: ${firstFew([...missing], ', ')}`);
        if (unreadable.size > 0) {
          const example = [...unreadable].sort()[0];
          notices.push(`${server}: no permission to read ${unreadable.size === 1 ? example : `${unreadable.size} files or folders, for example ${example}`}`);
        }
        if (system) notices.push(`${server}: /proc, /sys and /dev were skipped. To search one of them, add it as a folder.`);
      }
      if (notices.length > 0 || notSearched.size > 0) {
        this.postMessage({ type: 'searchNotice', searchId, notices, notSearched: [...notSearched.values()] });
      }
    };

    /** The folder as the server knows it: a leading ~ and a relative path start at the home folder. */
    const resolveFolder = async (connection: SSHConnection, typed: string): Promise<string> => {
      const folder = normalizeTypedPath(connection, typed);
      let full = folder;
      if (!folder.startsWith('/')) {
        const home = (await connection.resolveHomePath()).replace(/\/+$/, '');
        full = folder === '~' ? home : `${home}/${folder.replace(/^~\//, '')}`;
      }
      // The same folder written in another way is searched once
      return path.posix.normalize(full).replace(/\/+$/, '') || '/';
    };
    const excludesFor = (connection: SSHConnection, folder: string, server: string): string => {
      if (folder !== '/' || isWindowsServer(connection)) return effectiveExcludePattern;
      skippedOn(server).system = true;
      return [effectiveExcludePattern, ...SYSTEM_FOLDERS].filter(Boolean).join(',');
    };

    const runSearchFiles = async (
      connection: SSHConnection, server: string, folder: string, exclude: string,
      { onCutShort, ...live }: {
        workers: number;
        onLimit: () => void;
        onCutShort?: (reason: string) => void;
        onResults?: (rows: ServerRows) => void;
        onProgress?: (filesRead: number) => void;
      },
    ): Promise<ServerRows> => {
      const options = {
        searchContent: !findFiles,
        caseSensitive,
        regex,
        wholeWord: !!wholeWord,
        filePattern: includePattern || '*',
        excludePattern: exclude || undefined,
        maxResults: limit,
        signal,
        nativeTools,
        onSkipped: ({ missing, unreadable, failed }: { missing: string[]; unreadable: string[]; failed?: string }) => {
          if (failed) {
            skippedOn(server).failed = failed;
            onCutShort?.(`the search was cut short: ${failed}`);
          }
          missing.forEach((m) => skippedOn(server).missing.add(m));
          unreadable.forEach((u) => skippedOn(server).unreadable.add(u));
        },
        ...live,
      };
      return connection.searchFiles(folder, query, options);
    };
    const toWebviewResults = (connection: SSHConnection, results: ServerRows): WebviewSearchResult[] => results.map((r) => ({
      ...r,
      modified: r.modified ? r.modified.getTime() : undefined,
      connectionId: connection.id,
      connectionName: connection.host.name,
    }));
    let hitLimit = false;
    const isCancelled = () => !this.activeSearches.has(searchId);
    let sendTimer: NodeJS.Timeout | undefined;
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

        // Ends the waiting for a login or a command that does not answer, on cancel and at the limit
        const stopped = new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Search stopped')), { once: true });
        });
        stopped.catch(() => undefined);
        const orStopped = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);

        let completedCount = 0;
        let totalCount = checkedServers.reduce((sum, s) => sum + Math.max(1, s.searchPaths.length), 0);
        const filesRead = new Map<SearchPath, number>();
        let waitingRows: WebviewSearchResult[] = [];
        let rowCount = 0;
        let sending: Promise<void> = Promise.resolve();
        const sendRows = (done = false): Promise<void> => {
          clearTimeout(sendTimer);
          sendTimer = undefined;
          const batch = {
            searchId, results: waitingRows, totalResults: rowCount, completedCount, totalCount, hitLimit, limit, done,
            filesRead: filesRead.size > 0 ? [...filesRead.values()].reduce((sum, n) => sum + n, 0) : undefined,
          };
          waitingRows = [];
          return sending = sending.then(() => this.postSearchBatchChunked(batch));
        };
        const sendSoon = () => {
          if (signal.aborted) return; // the last message takes the rest
          if (waitingRows.length >= POST_CHUNK) void sendRows();
          else sendTimer ??= setTimeout(() => void sendRows(), SEND_INTERVAL_MS);
        };

        /** There are more rows than allowed: end what still runs, once the last allowed one is here. */
        const stopAtLimit = () => {
          if (!hitLimit || rowCount < maxResults || signal.aborted) return;
          infoLog('search', 'limit-reached-abort', { searchId, totalResults: rowCount, limit });
          abortController.abort();
        };
        const takeChunk = (connection: SSHConnection, rows: ServerRows, seen?: Set<string>) => {
          if (isCancelled()) return;
          this.autoConnectedIds.delete(connection.id);
          for (const row of toWebviewResults(connection, rows)) {
            const key = seen && JSON.stringify([row.path, row.line || 0]);
            if (key && seen.has(key)) continue;
            if (rowCount >= maxResults) {
              hitLimit = true;
              break;
            }
            if (key) seen.add(key);
            rowCount++;
            waitingRows.push(row);
          }
          stopAtLimit();
          sendSoon();
        };
        let taking: Promise<void> = Promise.resolve();
        let takenInARow = 0;
        /** One part after the other for all folders: a fast server or an index brings very many rows at once. */
        const takeRows = (connection: SSHConnection, rows: ServerRows, part: { shown: number; left: boolean }, seen?: Set<string>): Promise<void> => {
          return taking = taking.then(async () => {
            for (let i = 0; i < rows.length; i += TAKE_CHUNK) {
              const before = rowCount;
              if (!signal.aborted) takeChunk(connection, rows.slice(i, i + TAKE_CHUNK), seen);
              part.shown += rowCount - before;
              if (signal.aborted) {
                part.left ||= rowCount === before;
                return;
              }
              takenInARow += Math.min(TAKE_CHUNK, rows.length - i);
              if (takenInARow < TAKE_CHUNK) continue;
              await new Promise<void>((r) => setImmediate(r));
              takenInARow = 0;
            }
          });
        };

        /**
         * Opt-in indexed filename search. Precedence:
         * (1) client snapshot (instant, 0 round-trips, any server) →
         * (2) server plocate/locate → (3) live find. Undefined when there is no index.
         */
        const searchIndex = async (
          connection: SSHConnection, name: string, folder: string, excludes: string,
        ): Promise<{ results: ServerRows; note: string } | undefined> => {
          const oneMore = limit && limit + 1; // shows whether there are more than allowed
          const live = 'newer files can be missing. Turn off \u26a1 for a live search.';
          const snap = await FilenameIndexService.getInstance()
            .search(connection, folder, query, caseSensitive, oneMore, includePattern, excludes, signal);
          if (snap) {
            const age = formatAgo(snap.timestamp);
            indexNotices.add(`${name}: results from the saved index of ${folder}, made ${age}; ${live}`);
            snap.unreadable?.forEach((u) => skippedOn(name).unreadable.add(u));
            return { results: snap.results, note: ` [client index, ${age}]` };
          }
          const fromServer = await connection.searchIndexed(folder, query, {
            caseSensitive, filePattern: includePattern, excludePattern: excludes, maxResults: oneMore, signal,
          });
          if (!fromServer) return undefined;
          const age = fromServer.dbMTimeMs ? formatAgo(fromServer.dbMTimeMs) : 'at an unknown time';
          indexNotices.add(`${name}: results from the ${fromServer.tool} index of the server, made ${age}; ${live}`);
          return { results: fromServer.results, note: ` [${fromServer.tool} index, ${age}]` };
        };

        const limitReason = `the limit of ${limit} results was reached first`;
        // Servers whose tools refuse the regular expression: every further command would fail too
        const regexRefusedBy = new Set<string>();

        /** Search one picked folder or file with one command. `seen` holds the rows of folders that overlap. */
        const searchFolder = async (
          server: ServerSearchEntry, connection: SSHConnection, sp: SearchPath, workers: number,
          place: { work?: Promise<unknown> }, onlyOne: boolean, seen?: Set<string>,
        ): Promise<void> => {
          const name = labelOf(server);
          const where = `${name}: ${sp.path}`;
          const incomplete = (reason: string) => addNotSearched(server, onlyOne ? reason : `${sp.path}: ${reason}`);
          if (signal.aborted) {
            if (hitLimit) incomplete(limitReason);
            return;
          }
          if (regexRefusedBy.has(server.id)) return;

          const activityId = startSearchActivity(connection, `in ${sp.path}`);
          let ownLimit = false;
          const part = { shown: 0, left: false };
          try {
            const excludes = excludesFor(connection, sp.path, name);
            const useIndexHere = !!useIndex && !!findFiles && !sp.isFile;
            const run = <T>(work: Promise<T>): Promise<T> => {
              place.work = work;
              return orStopped(work);
            };
            const indexed = useIndexHere ? await run(searchIndex(connection, name, sp.path, excludes)) : undefined;
            let liveRows = 0;
            const results = indexed?.results ?? await run(runSearchFiles(connection, name, sp.path, excludes, {
              workers,
              onLimit: () => {
                hitLimit = ownLimit = true;
                stopAtLimit();
              },
              onCutShort: incomplete,
              onResults: (rows) => {
                liveRows += rows.length;
                void takeRows(connection, rows, part, seen);
              },
              onProgress: (files) => {
                filesRead.set(sp, files);
                sendSoon();
              },
            }));
            const note = indexed?.note ?? (useIndexHere ? ' [no file index — used live find]' : '');
            ownLimit ||= results.length > maxResults;
            await (liveRows < results.length ? takeRows(connection, results, part, seen) : taking);
            if (part.left && part.shown === 0 && !ownLimit && !isCancelled()) incomplete(limitReason);
            diagLog('search', 'server-result', { server: where, count: results.length, note });
            activityService.completeActivity(activityId, `${Math.min(results.length, maxResults)} results${note}`);
          } catch (error) {
            if (isCancelled()) return; // its activities are already cancelled
            if (signal.aborted) {
              activityService.completeActivity(activityId, 'stopped: result limit reached');
              if (!ownLimit) incomplete(limitReason);
              return;
            }
            const reason = (error as Error).message;
            infoLog('search', 'server-failed', { server: where, errorMessage: reason });
            activityService.failActivity(activityId, reason);
            if (reason.startsWith('This regular expression')) {
              regexRefusedBy.add(server.id);
              addFailure(name, reason);
              addNotSearched(server, reason);
            } else {
              addFailure(where, reason);
              incomplete(reason);
            }
          }
        };

        /** Each server starts as soon as it is connected, and does not wait for the others. */
        const searchServer = async (server: ServerSearchEntry): Promise<void> => {
          const picked = server.searchPaths.length > 0 ? [...server.searchPaths] : [{ path: '/' }];
          let unfinished = picked.length;
          const finish = (count: number) => {
            unfinished -= count;
            completedCount += count;
            if (completedCount < totalCount && !signal.aborted) void sendRows();
          };
          try {
            const connection = await this.connectionFor(server, signal, orStopped);
            // Backstop: remote search needs find/grep over a shell. FTP scopes are
            // already excluded at entry, but never call searchFiles on one.
            if (!hasCapability(connection, 'supportsSearch')) return;

            const folders = new Map<string, SearchPath>();
            for (const sp of picked) {
              const folder = await orStopped(resolveFolder(connection, sp.path));
              if (!folders.has(folder)) folders.set(folder, { ...sp, path: folder });
            }
            totalCount -= picked.length - folders.size;
            unfinished = folders.size;
            // Only a folder inside another one can find a row again
            const paths = [...folders.keys()];
            const overlaps = (a: string) => paths.some((b) => SearchPanel.isChildPath(a, b) || SearchPanel.isChildPath(b, a));
            const seen = new Set<string>();
            await this.runCommands(server.id, [...folders.values()].map((sp) => async (workers, place) => {
              await searchFolder(server, connection, sp, workers, place, folders.size === 1, overlaps(sp.path) ? seen : undefined);
              finish(1);
            }), signal);
          } catch (error) {
            if (isCancelled()) return;
            if (signal.aborted) {
              addNotSearched(server, limitReason);
              return;
            }
            const reason = (error as Error).message;
            infoLog('search', 'server-not-searched', { server: labelOf(server), errorMessage: reason });
            addFailure(labelOf(server), reason);
            addNotSearched(server, reason);
          } finally {
            if (unfinished > 0) finish(unfinished);
          }
        };

        await Promise.all(checkedServers.map(searchServer));
        await taking;
        if (isCancelled()) return;

        postNotices();
        await sendRows(true);
        if (!isCancelled()) showFailures();
        infoLog('search', 'complete', { totalResults: rowCount, failedScopes: failures.length });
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
            const mappedResults = toWebviewResults(connection, await runSearchFiles(
              connection, connection.host.name, folder, excludesFor(connection, folder, connection.host.name),
              { workers: this.workersOf(), onLimit: () => { hitLimit = true; } }));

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
          const key = JSON.stringify([r.connectionId, r.path, r.line || 0]);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        hitLimit ||= uniqueResults.length > maxResults;

        const scopeServerMap = new Map<string, string>();
        for (const scope of legacyScopes) {
          scopeServerMap.set(scope.connection.id, scope.connection.host.name);
        }
        const scopeServers = Array.from(scopeServerMap.entries()).map(([id, name]) => ({ id, name }));

        this.postMessage({ type: 'results', results: uniqueResults.slice(0, maxResults), query, hitLimit, limit, scopeServers, searchId });
        postNotices();
        showFailures();
      }
    } catch (error) {
      if (!isCancelled()) {
        this.postMessage({ type: 'error', message: (error as Error).message, searchId });
      }
      for (const id of searchActivityIds) {
        activityService.failActivity(id, 'Search error');
      }
    } finally {
      this.activeSearches.delete(searchId);
      clearTimeout(sendTimer);
      await this.closeUnusedConnections(serverIds);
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
   * Warn about overlapping paths of different users on the same host. Every path is searched:
   * the users can have different permissions.
   */
  private detectOverlaps(): void {
    for (const server of this.serverList) {
      for (const sp of server.searchPaths) sp.overlapWarning = undefined;
    }

    // Cross-user overlap: same host, different user
    for (const server of this.serverList) {
      if (!server.checked) continue;
      const serverKey = buildServerKey(server.hostConfig);

      for (const sp of server.searchPaths) {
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
   * between each chunk. A search can produce thousands of matching
   * lines at once; shipping that to the webview
   * as one IPC message serializes megabytes of JSON in a single tick, which
   * can block the event loop past VS Code's extension-host watchdog (~10s) and the host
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
    filesRead?: number;
  }): Promise<void> {
    const chunkCount = Math.max(1, Math.ceil(args.results.length / POST_CHUNK));
    for (let ci = 0; ci < chunkCount; ci++) {
      // Ended meanwhile: the rest must not reach the page, which can be a new one by now
      if (!this.activeSearches.has(args.searchId)) return;
      const start = ci * POST_CHUNK;
      const isLast = ci === chunkCount - 1;
      this.postMessage({
        type: 'searchBatch',
        searchId: args.searchId,
        results: args.results.slice(start, start + POST_CHUNK),
        totalResults: args.totalResults,
        completedCount: args.completedCount,
        totalCount: args.totalCount,
        hitLimit: isLast ? args.hitLimit : false,
        limit: args.limit,
        done: isLast ? args.done : false,
        filesRead: args.filesRead,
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
    this.useWatcher?.dispose();
    SearchPanel.instance = undefined;
  }
}

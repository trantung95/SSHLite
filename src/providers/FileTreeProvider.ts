import * as vscode from 'vscode';
import * as path from 'path';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { IRemoteFile, IHostConfig } from '../types';
import { formatFileSize, formatRelativeTime, formatDateTime } from '../utils/helpers';
import { ensureCapability, hasCapability } from '../utils/capabilityGuard';
import { FolderHistoryService } from '../services/FolderHistoryService';
import { FileService } from '../services/FileService';
import { UploadService } from '../services/UploadService';
import { readDroppedItems, UPLOAD_MIME_TYPES } from '../services/droppedItems';
import { PriorityQueueService, PreloadPriority } from '../services/PriorityQueueService';
import { ActivityService } from '../services/ActivityService';
import { SearchPanel } from '../webviews/SearchPanel';
import { infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';
import { archiveOf } from '../utils/archiveName';
import { withDestinationNames, withoutNested } from '../utils/destinationNames';
import { remoteItemUri } from '../utils/remoteItemUri';

// Retained for activation compatibility; Remote Files now uses native ThemeIcon
// presentation so product icon themes can style connection roots consistently.
export function setFileTreeExtensionPath(_extPath: string): void {
  // No custom file icon assets are needed.
}

/**
 * Filter mode: what to match against the pattern
 */
export type FilterMode = 'files' | 'folders' | 'both';

/**
 * Active filename filter state for a specific folder
 */
interface ActiveFilter {
  pattern: string;                      // lowercase
  basePath: string;
  connectionId: string;
  highlightedPaths: Set<string>;
  matchCounts: Map<string, number>;     // folderPath → recursive match count
  maxResults?: number;                  // configured limit at time filter was applied
  filterMode: FilterMode;
}

/**
 * Cache entry for directory listing
 */
interface CacheEntry {
  files: IRemoteFile[];
  timestamp: number;
}

/**
 * Tree item representing a connection root
 */
export class ConnectionTreeItem extends vscode.TreeItem {
  constructor(
    public readonly connection: SSHConnection,
    public readonly currentPath: string = '~'
  ) {
    super(connection.host.name, vscode.TreeItemCollapsibleState.Expanded);

    // Unique ID for VS Code to preserve expand/collapse state
    this.id = `connection:${connection.id}`;
    this.description = `${connection.host.username}@${connection.host.host} - ${currentPath}`;
    // FTP connections get a `.ftp` suffix so package.json `when` clauses can hide
    // shell-only actions (terminal, search, monitor, sudo, server backups) for them.
    this.contextValue = connection.capabilities.type === 'ftp' ? 'connection.ftp' : 'connection';
    this.iconPath = new vscode.ThemeIcon('remote', new vscode.ThemeColor('charts.green'));
  }
}

/**
 * Tree item representing a reconnecting connection (connection lost, auto-reconnecting)
 */
export class ReconnectingConnectionTreeItem extends vscode.TreeItem {
  constructor(
    public readonly connectionId: string,
    public readonly host: IHostConfig,
    public readonly currentPath: string = '~',
    public readonly attempts: number = 0
  ) {
    super(host.name, vscode.TreeItemCollapsibleState.Expanded);

    // Unique ID for VS Code to preserve expand/collapse state
    this.id = `connection:${connectionId}`;
    this.description = `${host.username}@${host.host} - Reconnecting (${attempts})... - ${currentPath}`;
    this.contextValue = 'reconnecting';
    // Use spinning sync icon to show reconnecting status
    this.iconPath = new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.yellow'));
    this.tooltip = new vscode.MarkdownString(
      `**${host.name}**\n\n` +
      `Connection lost. Auto-reconnecting...\n\n` +
      `- Attempts: ${attempts}\n` +
      `- User: ${host.username}@${host.host}:${host.port}\n\n` +
      `_Tree data preserved from cache_`
    );
  }
}

/**
 * Tree item for navigating to parent directory
 * Uses highlighted styling to make it visually prominent (high priority action)
 */
export class ParentFolderTreeItem extends vscode.TreeItem {
  constructor(
    public readonly connection: SSHConnection,
    public readonly parentPath: string,
    public readonly currentPath: string = parentPath
  ) {
    super('..', vscode.TreeItemCollapsibleState.None);

    // Unique ID for VS Code to preserve expand/collapse state
    this.id = `parent:${connection.id}:${parentPath}`;
    this.description = 'Go to parent folder';
    this.contextValue = 'parentFolder';
    this.iconPath = new vscode.ThemeIcon('arrow-up');
    this.tooltip = new vscode.MarkdownString('**⬆️ Go to parent folder**\n\n`' + parentPath + '`');
    this.command = {
      command: 'sshLite.goToPath',
      title: 'Go to Parent',
      arguments: [connection, parentPath],
    };
  }
}


/**
 * Get the auto-refresh interval from configuration
 */
function getRefreshInterval(): number {
  const config = vscode.workspace.getConfiguration('sshLite');
  return config.get<number>('treeRefreshIntervalSeconds', 0);
}

/** "Extract Here" is in the menu of these files. */
function isArchive(file: IRemoteFile, connection: SSHConnection): boolean {
  return connection.capabilities.supportsExec && !connection.isWindowsServer && archiveOf(file.name) !== undefined;
}

/**
 * Tree item representing a remote file or directory
 */
export class FileTreeItem extends vscode.TreeItem {
  constructor(
    public readonly file: IRemoteFile,
    public readonly connection: SSHConnection,
    public readonly isHighlighted: boolean = false,
    public readonly isOpenInTab: boolean = false,
    public readonly isLoading: boolean = false,
    public readonly shouldBeExpanded: boolean = false,
    public readonly isFiltered: boolean = false,
    public readonly filterPattern: string = '',
    public readonly isEmptyAfterFilter: boolean = false,
    public readonly matchCount: number = 0,
    public readonly filterLimit: number = 0
  ) {
    super(
      file.name,
      file.isDirectory
        ? (shouldBeExpanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed)
        : vscode.TreeItemCollapsibleState.None
    );

    // Unique ID for VS Code to preserve expand/collapse state
    this.id = `file:${connection.id}:${file.path}`;
    this.resourceUri = remoteItemUri(connection.id, file.path);
    const ftpSuffix = connection.capabilities.type === 'ftp' ? '.ftp' : '';
    this.contextValue = file.isDirectory
      ? (isFiltered ? `folder${ftpSuffix}.filtered` : `folder${ftpSuffix}`)
      : isArchive(file, connection) ? 'file.archive' : `file${ftpSuffix}`;

    // Set icon based on type, with special indicators for open/loading files
    if (file.isDirectory) {
      if (isEmptyAfterFilter) {
        this.iconPath = new vscode.ThemeIcon('folder', new vscode.ThemeColor('disabledForeground'));
      } else if (isHighlighted) {
        this.iconPath = new vscode.ThemeIcon('folder', new vscode.ThemeColor('charts.yellow'));
      } else {
        this.iconPath = vscode.ThemeIcon.Folder;
      }
    } else if (isLoading) {
      // Show spinning icon when loading data from server
      this.iconPath = new vscode.ThemeIcon('sync~spin');
    } else if (isHighlighted) {
      this.iconPath = new vscode.ThemeIcon('file', new vscode.ThemeColor('charts.yellow'));
    } else if (isEmptyAfterFilter) {
      this.iconPath = new vscode.ThemeIcon('file', new vscode.ThemeColor('disabledForeground'));
    } else {
      this.iconPath = new vscode.ThemeIcon('file');
    }

    // Format description: size + relative modified time (grayed out by VS Code)
    // Note: VS Code tree item descriptions don't render codicons, so we only use text
    // Loading uses the spinner; open files keep their file icon and add text below.
    const sizeStr = file.isDirectory ? '' : formatFileSize(file.size);
    const timeStr = formatRelativeTime(file.modifiedTime);
    if (isLoading) {
      this.description = `Loading ${file.path}...`;
    } else if (isFiltered && filterPattern) {
      // Show filter pattern + match count in description for filtered folders
      this.description = matchCount > 0 ? `[filter: ${filterPattern}] (${matchCount})` : `[filter: ${filterPattern}]`;
    } else if (file.isDirectory && matchCount > 0) {
      // Show match count for folders with matches from an active filter
      this.description = `${timeStr}  (${matchCount})`;
    } else {
      this.description = file.isDirectory
        ? timeStr
        : `${sizeStr}  ${timeStr}`;
    }
    if (isOpenInTab && !isLoading) {
      this.description = `${this.description || ''}  Open`.trim();
    }

    // Tooltip with more details including times, owner, and permissions
    const modifiedStr = formatDateTime(file.modifiedTime);
    const accessStr = file.accessTime ? formatDateTime(file.accessTime) : 'N/A';
    const ownerStr = file.owner || 'N/A';
    const groupStr = file.group || 'N/A';
    const permStr = file.permissions || 'N/A';
    const openStr = isOpenInTab ? '**Open in Editor**\n\n' : '';
    const loadingStr = isLoading ? '**Loading from server...**\n\n' : '';
    const filterStr = matchCount > 0 && filterLimit > 0
      ? `\n- Filter matches: ${matchCount}${matchCount >= filterLimit ? ` *(limit ${filterLimit} reached)*` : ` (limit: ${filterLimit})`}`
      : '';
    this.tooltip = new vscode.MarkdownString(
      loadingStr + openStr +
      `**${file.name}**\n\n` +
        `- Path: \`${file.path}\`\n` +
        `- Size: ${sizeStr || 'Directory'}\n` +
        `- Modified: ${modifiedStr}\n` +
        `- Accessed: ${accessStr}\n` +
        `- Owner: ${ownerStr}:${groupStr}\n` +
        `- Permissions: \`${permStr}\`` +
        filterStr
    );

    // Double-click to open file
    if (!file.isDirectory) {
      this.command = {
        command: 'sshLite.openFile',
        title: 'Open File',
        arguments: [this],
      };
    }
  }
}

/**
 * Tree item showing loading indicator with spinning icon
 */
export class LoadingTreeItem extends vscode.TreeItem {
  constructor(message: string = 'Loading...', uniqueKey?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    // Unique ID - use provided key or generate unique one to prevent ID conflicts
    this.id = uniqueKey ? `loading:${uniqueKey}` : `loading:${Date.now()}:${Math.random()}`;
    this.iconPath = new vscode.ThemeIcon('sync~spin');
    this.contextValue = 'loading';
  }
}

/**
 * Tree item shown when a directory listing failed (issue #13).
 * Rendered instead of retrying the load, so a failing directory cannot
 * trigger an infinite load → fail → refresh → load loop. The user retries
 * explicitly via refresh or by navigating again.
 */
export class LoadErrorTreeItem extends vscode.TreeItem {
  constructor(message: string, uniqueKey: string) {
    super(`Failed to load: ${message}`, vscode.TreeItemCollapsibleState.None);
    this.id = `loadError:${uniqueKey}`;
    this.iconPath = new vscode.ThemeIcon('error');
    this.contextValue = 'loadError';
    this.tooltip = `${message}\n\nUse the refresh button to retry.`;
  }
}

/**
 * Tree item for filter results header
 */
export class FilterResultsHeaderItem extends vscode.TreeItem {
  constructor(
    public readonly connection: SSHConnection,
    public readonly resultCount: number,
    public readonly isSearching: boolean,
    public readonly limit?: number
  ) {
    super(
      isSearching ? 'Searching remote files...' : `Filter Results (${resultCount} files)`,
      resultCount > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None
    );

    // Unique ID for VS Code to preserve expand/collapse state
    this.id = `filter-header:${connection.id}`;
    this.contextValue = 'filterResultsHeader';
    this.iconPath = isSearching
      ? new vscode.ThemeIcon('sync~spin')
      : new vscode.ThemeIcon('filter-filled', new vscode.ThemeColor('charts.blue'));
    this.description = isSearching ? '' : 'from recursive search';

    if (!isSearching && limit !== undefined) {
      const hitLimit = resultCount >= limit;
      this.tooltip = new vscode.MarkdownString(
        `**Filter Results**\n\n` +
        `- Files found: ${resultCount}\n` +
        `- Limit: ${limit}${hitLimit ? ' *(limit reached — results may be incomplete)*' : ''}\n\n` +
        `*Change limit via Settings → \`sshLite.filterMaxResults\` (default: 1000)*`
      );
    }
  }
}

/**
 * Tree item for a file found via deep filter (shows full path)
 */
export class FilteredFileItem extends vscode.TreeItem {
  constructor(
    public readonly file: IRemoteFile,
    public readonly connection: SSHConnection
  ) {
    super(file.name, vscode.TreeItemCollapsibleState.None);

    // Unique ID for VS Code to preserve expand/collapse state
    this.id = `filtered:${connection.id}:${file.path}`;
    this.resourceUri = remoteItemUri(connection.id, file.path);
    // Same as a regular file for the menus
    this.contextValue = connection.capabilities.type === 'ftp' ? 'file.ftp' : isArchive(file, connection) ? 'file.archive' : 'file';

    // Show parent directory in description
    const parentDir = path.posix.dirname(file.path);
    this.description = parentDir;

    this.iconPath = vscode.ThemeIcon.File;

    // Tooltip with full path, times, owner, and permissions
    const sizeStr = formatFileSize(file.size);
    const modifiedStr = formatDateTime(file.modifiedTime);
    const accessStr = file.accessTime ? formatDateTime(file.accessTime) : 'N/A';
    const ownerStr = file.owner || 'N/A';
    const groupStr = file.group || 'N/A';
    const permStr = file.permissions || 'N/A';
    this.tooltip = new vscode.MarkdownString(
      `**${file.name}**\n\n` +
        `- Path: \`${file.path}\`\n` +
        `- Size: ${sizeStr}\n` +
        `- Modified: ${modifiedStr}\n` +
        `- Accessed: ${accessStr}\n` +
        `- Owner: ${ownerStr}:${groupStr}\n` +
        `- Permissions: \`${permStr}\``
    );

    // Click to open file
    this.command = {
      command: 'sshLite.openFile',
      title: 'Open File',
      arguments: [this],
    };
  }
}

type TreeItem = ConnectionTreeItem | ReconnectingConnectionTreeItem | FileTreeItem | ParentFolderTreeItem | FilterResultsHeaderItem | FilteredFileItem | LoadingTreeItem;

/**
 * MIME type for drag and drop of connections
 */
const CONNECTION_MIME_TYPE = 'application/vnd.code.tree.sshlite.connection';

/**
 * MIME type for drag and drop of remote files/folders (issue #18 — drag to move).
 * Distinct from the connection mime so a file drag is never confused with a
 * connection reorder.
 */
const FILE_MIME_TYPE = 'application/vnd.code.tree.sshlite.file';

/**
 * Serialized payload for a dragged file/folder. Mirrors ClipboardEntry so the
 * move path matches cut+paste exactly (same-host rename, cross-host copy+delete).
 */
interface DraggedFileEntry {
  connectionId: string;
  remotePath: string;
  isDirectory: boolean;
  name: string;
}

/**
 * Tree data provider for remote file explorer with drag-drop support
 */
export class FileTreeProvider implements vscode.TreeDataProvider<TreeItem>, vscode.TreeDragAndDropController<TreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  // Drag and drop configuration: connections (reorder) + files/folders (move, issue #18)
  // and files from this computer (upload)
  readonly dropMimeTypes = [CONNECTION_MIME_TYPE, FILE_MIME_TYPE, ...UPLOAD_MIME_TYPES];
  readonly dragMimeTypes = [CONNECTION_MIME_TYPE, FILE_MIME_TYPE];

  private connectionManager: ConnectionManager;
  private folderHistoryService: FolderHistoryService;
  private fileService: FileService;
  private priorityQueue: PriorityQueueService;
  private currentPaths: Map<string, string> = new Map(); // connectionId -> current path
  private connectionOrder: string[] = []; // Custom order of connection IDs
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private isRefreshing: boolean = false; // Prevent overlapping auto-refresh
  private configChangeListener: vscode.Disposable;

  // Custom status bar item for loading indicator
  private loadingStatusBar: vscode.StatusBarItem;

  // Directory cache: connectionId:path -> CacheEntry
  private directoryCache: Map<string, CacheEntry> = new Map();
  private readonly CACHE_TTL_MS = 30000; // 30 seconds cache TTL

  // Track active loading operations to avoid duplicates
  private activeLoads: Map<string, Promise<IRemoteFile[]>> = new Map();

  // Track pending preload operations (for deduplication - keys only)
  private preloadQueue: Set<string> = new Set();
  // Idempotence guard: which cached-files array reference we last triggered preload
  // for, keyed by connectionId:parentPath. VS Code calls getChildren() on every
  // tree refresh (focus, selection, filter, expand-state update); without this
  // guard, every refresh re-runs preloadSubdirectories on the same unchanged data,
  // leaks SSH channels, and OOM-kills the extension host after a few minutes.
  // Reference equality on the files array correctly detects "cache replaced" —
  // when cache is invalidated and refilled, getCached returns a new array.
  // No timer, no hardcoded window — purely state-driven.
  private preloadLastTrigger: Map<string, IRemoteFile[]> = new Map();

  // Filter pattern for file tree (glob-like pattern)
  private filterPattern: string = '';

  // Deep filter results from remote server search
  private deepFilterResults: Map<string, IRemoteFile[]> = new Map(); // connectionId -> matched files
  private isDeepFiltering: boolean = false;
  private deepFilterAbortController: AbortController | null = null;

  // Track items currently being loaded (for showing loading spinner)
  private loadingItems: Set<string> = new Set(); // Set of "connectionId:path" keys

  // Directories whose last load FAILED (issue #13): "connectionId:path" -> error message.
  // getChildren() must NOT auto-retry these — the failure itself fires a tree refresh,
  // so retrying from getChildren() creates an infinite load/fail/notify loop.
  // Cleared on explicit refresh, navigation, or cache clear (reconnect).
  private failedLoads: Map<string, string> = new Map();

  // Explicit folder refreshes keep the last successful listing visible while a
  // replacement load runs. The request stays queued until no load is active.
  private pendingDirectoryRefreshes: Set<string> = new Set();

  // Filename filters for tree highlighting (multiple simultaneous filters supported)
  // Key: "connectionId:basePath"
  private activeFilters: Map<string, ActiveFilter> = new Map();
  private onFilterClearedCallback?: () => void;

  // Live update tracking: files currently open in editor tabs (show Open description)
  private openFilePaths: Set<string> = new Set();

  // Loading state tracking: files currently being loaded/refreshed from server
  private loadingFilePaths: Set<string> = new Set();
  /** The rows on screen with the "Loading" mark, by row id, to take the mark off again. */
  private loadingRows: Map<string, FileTreeItem> = new Map();

  // Track expanded folders to restore expansion state
  // Key format: "connectionId:path"
  private expandedFolders: Set<string> = new Set();

  // Store last-created ConnectionTreeItem references for targeted refreshes
  // This avoids full tree refresh when only one connection changes (e.g., navigation)
  private connectionTreeItemRefs: Map<string, ConnectionTreeItem | ReconnectingConnectionTreeItem> = new Map();

  // Pending auto-expand paths: consumed once during getChildren, then cleared
  // Used by "Show tree from root" and reveal to auto-expand folders after navigation
  private pendingAutoExpandPaths: Map<string, Set<string>> = new Map(); // connectionId -> paths to auto-expand

  // Event-driven reveal synchronization: resolvers keyed by "connectionId:filePath".
  // revealFile() registers a resolver here before triggering refreshConnection(), then
  // awaits it. notifyVisible() fires when getChildren() returns that file in its list,
  // meaning VS Code has the item in its tree model and reveal() will succeed.
  private revealReadyCallbacks: Map<string, Array<() => void>> = new Map();

  // Resolved absolute home directory per connection (SFTP realpath of '~').
  // getParent() needs this SYNCHRONOUSLY to compare an always-absolute file.path
  // against a currentPath that may be the literal '~'. Without it, reveal() walks a
  // chain of phantom /home, /home/user nodes that aren't rendered and fails to select
  // the file (issue #7). Populated lazily from `echo ~` (revealFile) or derived from
  // the cached '~' listing, which carries absolute child paths.
  private resolvedHomePaths: Map<string, string> = new Map();

  // Debounce timer for connection change events to prevent multiple rapid refreshes
  // This fixes tree state reset issues when disconnect fires multiple events
  private connectionChangeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly CONNECTION_CHANGE_DEBOUNCE_MS = 50;

  // Track known connection IDs to detect structural changes (add/remove) vs state changes
  private lastKnownConnectionIds: Set<string> = new Set();

  constructor() {
    this.connectionManager = ConnectionManager.getInstance();
    this.folderHistoryService = FolderHistoryService.getInstance();
    this.fileService = FileService.getInstance();
    this.priorityQueue = PriorityQueueService.getInstance();

    // Create custom status bar item (priority 100 = high, aligned left)
    this.loadingStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.loadingStatusBar.name = 'SSH Lite Loading';

    // Refresh when connections change (debounced to prevent multiple rapid refreshes)
    // During disconnect, multiple events fire in quick succession which can confuse
    // VS Code's tree expansion state tracking. Debouncing consolidates these into one refresh.
    this.connectionManager.onDidChangeConnections(() => {
      this.debouncedConnectionRefresh();
    });

    // Start auto-refresh timer if configured
    this.startAutoRefresh();

    // Listen for configuration changes
    this.configChangeListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sshLite.treeRefreshIntervalSeconds')) {
        this.restartAutoRefresh();
      }
    });

    // Subscribe to open files changes (for live-update Open descriptions)
    // NOTE: We only update state tracking here - NO full tree refresh
    // Full tree refreshes on every tab switch cause expansion state loss for multi-server trees.
    // The Open description appears when VS Code re-renders the item.
    this.fileService.onOpenFilesChanged((openFiles) => {
      this.openFilePaths = openFiles;
      // Do NOT refresh tree - full refresh causes expansion state loss across multiple connections
      // The correct icon will show on next natural tree render
    });

    // Subscribe to file loading changes (for spinner indicators)
    // NOTE: NO full tree refresh, which would lose tooltips and expansion state. The spinner
    // appears when VS Code draws the row again; when the loading ends, only those rows are redrawn.
    this.fileService.onFileLoadingChanged(({ remotePath, isLoading }) => {
      if (isLoading) {
        this.loadingFilePaths.add(remotePath);
      } else {
        this.loadingFilePaths.delete(remotePath);
        this.redrawLoadedRows(remotePath);
      }
    });

    // Subscribe to reconnecting events (for auto-reconnect UI updates)
    // Also debounced to consolidate with connection change events
    this.connectionManager.onReconnecting(({ connectionId, isReconnecting }) => {
      // Refresh tree to show reconnecting status
      // Don't clear cache - we want to preserve the tree data
      this.debouncedConnectionRefresh();
    });

  }

  private trackLoadingRow(row: FileTreeItem): FileTreeItem {
    if (row.isLoading) {
      this.loadingRows.set(row.id!, row);
    }
    return row;
  }

  /** Take the "Loading" mark off the rows of a file. VS Code finds a row by its object, so the object is changed. */
  private redrawLoadedRows(remotePath: string): void {
    for (const [id, row] of this.loadingRows) {
      if (row.file.path !== remotePath) {
        continue;
      }
      this.loadingRows.delete(id);
      Object.assign(row, new FileTreeItem(
        row.file, row.connection, row.isHighlighted, this.openFilePaths.has(remotePath), false,
        row.shouldBeExpanded, row.isFiltered, row.filterPattern, row.isEmptyAfterFilter, row.matchCount, row.filterLimit
      ));
      this._onDidChangeTreeData.fire(row);
    }
  }

  /**
   * Show loading indicator in status bar
   */
  private showLoading(message: string): void {
    this.loadingStatusBar.text = `$(sync~spin) ${message}`;
    this.loadingStatusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.loadingStatusBar.tooltip = `SSH Lite: ${message}`;
    this.loadingStatusBar.show();
  }

  /**
   * Show success indicator in status bar (briefly)
   */
  private showSuccess(message: string): void {
    if (message.length > 60) {
      vscode.window.showInformationMessage(unlinked(message));
      this.hideLoading();
      return;
    }
    this.loadingStatusBar.text = `$(check) ${message}`;
    this.loadingStatusBar.backgroundColor = undefined;
    this.loadingStatusBar.tooltip = `SSH Lite: ${message}`;
    this.loadingStatusBar.show();

    // Hide after 2 seconds
    setTimeout(() => {
      this.loadingStatusBar.hide();
    }, 2000);
  }

  /**
   * Hide loading indicator
   */
  private hideLoading(): void {
    this.loadingStatusBar.hide();
  }

  /**
   * Load directory in background and refresh tree item when done
   * This allows showing a loading placeholder immediately while loading
   */
  private loadDirectoryAndRefresh(
    connection: SSHConnection,
    remotePath: string,
    element: TreeItem
  ): void {
    const loadingKey = this.getCacheKey(connection.id, remotePath);

    // Track activity via ActivityService
    const activityService = ActivityService.getInstance();
    const folderName = remotePath === '~' ? 'Home' : path.basename(remotePath) || '/';
    const activityId = activityService.startActivity(
      'directory-load',
      connection.id,
      connection.host.name,
      `List: ${folderName}`,
      { detail: remotePath }
    );

    this.loadDirectory(connection, remotePath, false)
      .then((files) => {
        // Complete activity tracking
        activityService.completeActivity(activityId, `${files.length} items`);
        // Loading complete, remove from loading set and refresh
        this.loadingItems.delete(loadingKey);
        this.failedLoads.delete(loadingKey);
        this._onDidChangeTreeData.fire(element);
      })
      .catch((error) => {
        // Fail activity tracking
        activityService.failActivity(activityId, (error as Error).message);
        // Record the failure BEFORE firing the refresh: the refresh re-enters
        // getChildren(), which must see the failure and render an error item
        // instead of starting the load again (issue #13 infinite loop).
        this.failedLoads.set(loadingKey, (error as Error).message);
        this.loadingItems.delete(loadingKey);
        this._onDidChangeTreeData.fire(element);
        vscode.window.showErrorMessage(unlinked(`Failed to list directory: ${(error as Error).message}`));
      });
  }

  /**
   * Get cache key for a connection and path
   */
  private getCacheKey(connectionId: string, remotePath: string): string {
    return `${connectionId}:${remotePath}`;
  }

  /**
   * Get cached directory listing
   * Cache persists until disconnect (no TTL) for session-based caching
   */
  private getCached(connectionId: string, remotePath: string): IRemoteFile[] | null {
    const key = this.getCacheKey(connectionId, remotePath);
    const entry = this.directoryCache.get(key);
    if (entry) {
      return entry.files;
    }
    return null;
  }

  /**
   * Store directory listing in cache
   */
  private setCache(connectionId: string, remotePath: string, files: IRemoteFile[]): void {
    const key = this.getCacheKey(connectionId, remotePath);
    this.directoryCache.set(key, { files, timestamp: Date.now() });
  }

  /**
   * Clear cache for a specific connection or all
   * Also clears deep filter results for the connection
   */
  clearCache(connectionId?: string): void {
    if (connectionId) {
      const prefix = `${connectionId}:`;
      for (const key of this.directoryCache.keys()) {
        if (key.startsWith(prefix)) {
          this.directoryCache.delete(key);
        }
      }
      for (const key of this.failedLoads.keys()) {
        if (key.startsWith(prefix)) {
          this.failedLoads.delete(key);
        }
      }
      for (const key of this.pendingDirectoryRefreshes) {
        if (key.startsWith(prefix)) {
          this.pendingDirectoryRefreshes.delete(key);
        }
      }
      this.deepFilterResults.delete(connectionId);
      // Re-derived cheaply on next reveal; clear for consistency with the cache.
      this.resolvedHomePaths.delete(connectionId);
    } else {
      this.directoryCache.clear();
      this.failedLoads.clear();
      this.pendingDirectoryRefreshes.clear();
      this.deepFilterResults.clear();
      this.resolvedHomePaths.clear();
    }
  }

  /**
   * Load directory with deduplication and caching
   */
  private async loadDirectory(
    connection: SSHConnection,
    remotePath: string,
    useCache: boolean = true
  ): Promise<IRemoteFile[]> {
    const cacheKey = this.getCacheKey(connection.id, remotePath);

    // Return cached if valid
    if (useCache) {
      const cached = this.getCached(connection.id, remotePath);
      if (cached) {
        return cached;
      }
    }

    // Check if already loading this directory
    const existingLoad = this.activeLoads.get(cacheKey);
    if (existingLoad) {
      return existingLoad;
    }

    // Start new load
    const loadPromise = connection.listFiles(remotePath).then((files) => {
      this.setCache(connection.id, remotePath, files);
      this.activeLoads.delete(cacheKey);
      return files;
    }).catch((error) => {
      this.activeLoads.delete(cacheKey);
      throw error;
    });

    this.activeLoads.set(cacheKey, loadPromise);
    return loadPromise;
  }

  /**
   * Check if preloading is enabled
   */
  private isPreloadingEnabled(): boolean {
    const config = vscode.workspace.getConfiguration('sshLite');
    return config.get<boolean>('enablePreloading', true);
  }

  /**
   * Preload subdirectories in background (non-blocking)
   * Uses PriorityQueueService for priority-based scheduling
   * Called after user expands a folder
   */
  private preloadSubdirectories(connection: SSHConnection, files: IRemoteFile[]): void {
    // Skip preloading if disabled
    if (!this.isPreloadingEnabled()) {
      return;
    }

    // Get all directories
    const allDirectories = files.filter((f) => f.isDirectory);
    if (allDirectories.length === 0) return;

    // Idempotence guard: skip if we already triggered preload for THIS exact cached
    // files array. The files array's reference identity is stable as long as the
    // cache entry is unchanged; when cache is invalidated and refilled, getCached
    // returns a fresh array and we re-run. The parent path is derived from the
    // first directory's path (all directories in `files` share the same parent
    // since they come from a single directory listing).
    const parentPath = allDirectories[0].path.replace(/\/[^/]+$/, '') || '/';
    const triggerKey = connection.id + ':' + parentPath;
    if (this.preloadLastTrigger.get(triggerKey) === files) {
      return;
    }
    this.preloadLastTrigger.set(triggerKey, files);

    // User expanded a folder - reset this connection's queue if it was cancelled
    if (this.priorityQueue.isConnectionCancelled(connection.id) && !this.priorityQueue.isPreloadingInProgress()) {
      this.priorityQueue.resetConnection(connection.id);
    }

    // Get frequently visited folders for this connection
    const frequentFolders = new Set(this.folderHistoryService.getFrequentFolders(connection.id, 20));

    // Sort directories: frequently visited first, then alphabetically
    const sortedDirectories = [...allDirectories].sort((a, b) => {
      const aFrequent = frequentFolders.has(a.path);
      const bFrequent = frequentFolders.has(b.path);
      if (aFrequent && !bFrequent) return -1;
      if (!aFrequent && bFrequent) return 1;
      return a.name.localeCompare(b.name);
    });

    // Take top 5 (prioritized by frequency)
    const directories = sortedDirectories.slice(0, 5);

    if (directories.length > 0) {
      console.log(`[SSH Lite Preload] Queuing ${directories.length} subdirs for ${connection.host.name}`);
    }

    // Preload with priority queue
    for (const dir of directories) {
      const cacheKey = this.getCacheKey(connection.id, dir.path);

      // Skip if already cached or being loaded or in preload queue
      if (this.getCached(connection.id, dir.path) ||
          this.activeLoads.has(cacheKey) ||
          this.preloadQueue.has(cacheKey)) {
        continue;
      }

      this.preloadQueue.add(cacheKey);

      // Determine priority based on folder frequency
      // First-time subdirectory preload uses HIGH priority for fast initial loads
      // Frequent folders use MEDIUM priority since they're already known to be useful
      const isFrequent = frequentFolders.has(dir.path);
      const priority = isFrequent ? PreloadPriority.MEDIUM : PreloadPriority.HIGH;
      const depth = isFrequent ? 2 : 1;

      // Enqueue with priority
      this.enqueueDirectoryPreload(connection, dir.path, cacheKey, priority, depth);
    }
  }

  /**
   * Enqueue a directory preload task with priority
   * @param priority - Task priority level
   * @param depth - How many more levels to preload (0 = just this directory)
   */
  private enqueueDirectoryPreload(
    connection: SSHConnection,
    dirPath: string,
    cacheKey: string,
    priority: PreloadPriority,
    depth: number = 1
  ): void {
    this.priorityQueue.enqueue(
      connection.id,
      `Preload ${dirPath}`,
      priority,
      async () => {
        try {
          const files = await this.loadDirectory(connection, dirPath, true);
          console.log(`[SSH Lite Preload] Loaded ${dirPath} (${files?.length ?? 0} items) [${connection.host.name}]`);

          // If we have remaining depth, queue subdirectories for preloading too
          if (depth > 0 && files && !this.priorityQueue.isConnectionCancelled(connection.id)) {
            const subdirs = files.filter((f) => f.isDirectory).slice(0, 3); // Limit to 3 per level
            for (const subdir of subdirs) {
              const subCacheKey = this.getCacheKey(connection.id, subdir.path);
              if (!this.getCached(connection.id, subdir.path) &&
                  !this.activeLoads.has(subCacheKey) &&
                  !this.preloadQueue.has(subCacheKey)) {
                this.preloadQueue.add(subCacheKey);
                // Queue with reduced depth and lower priority
                const subPriority = priority < PreloadPriority.IDLE ? priority + 1 : PreloadPriority.IDLE;
                this.enqueueDirectoryPreload(connection, subdir.path, subCacheKey, subPriority as PreloadPriority, depth - 1);
              }
            }
          }
        } finally {
          this.preloadQueue.delete(cacheKey);
        }
      }
    ).catch((err) => {
      console.log(`[SSH Lite Preload] Failed ${dirPath}: ${(err as Error)?.message || 'unknown'}`);
      this.preloadQueue.delete(cacheKey);
    });
  }

  /**
   * Cancel all pending preload operations
   */
  cancelPreloading(): void {
    this.priorityQueue.cancelAll();

    // Clear the local tracking queue
    this.preloadQueue.clear();
  }

  /**
   * Check if preloading is in progress
   */
  isPreloadingInProgress(): boolean {
    return this.preloadQueue.size > 0 || this.priorityQueue.isPreloadingInProgress();
  }

  /**
   * Get preload status for UI display
   */
  getPreloadStatus(): { active: number; queued: number; completed: number; total: number; byPriority: { [key: number]: number } } {
    return this.priorityQueue.getStatus();
  }

  /**
   * Get current path for a connection
   */
  getCurrentPath(connectionId: string): string {
    return this.currentPaths.get(connectionId) || '~';
  }

  /**
   * Record the absolute home directory for a connection (issue #7).
   * Source is `echo ~` or SFTP realpath; ignored unless it looks absolute.
   */
  private setResolvedHome(connectionId: string, homePath: string): void {
    const trimmed = (homePath || '').trim();
    if (trimmed.startsWith('/')) {
      this.resolvedHomePaths.set(connectionId, trimmed);
    }
  }

  /**
   * Resolve currentPath to an absolute path SYNCHRONOUSLY, expanding a leading '~'
   * using the cached home (or deriving it from the cached '~' listing, whose child
   * paths are absolute). Returns the input unchanged if it is already absolute or the
   * home is not yet known. getParent() relies on this so its ancestor chain matches
   * what the tree actually renders (issue #7).
   */
  private resolveCurrentPathSync(connectionId: string): string {
    const cp = this.getCurrentPath(connectionId);
    if (cp !== '~' && !cp.startsWith('~/')) {
      return cp;
    }
    let home = this.resolvedHomePaths.get(connectionId);
    if (!home) {
      // Derive from the cached '~' listing — SFTP returns absolute child paths.
      const homeFiles = this.getCached(connectionId, '~');
      if (homeFiles && homeFiles.length > 0) {
        const derived = path.posix.dirname(homeFiles[0].path);
        if (derived.startsWith('/') && derived !== '/' && derived !== '.') {
          home = derived;
          this.resolvedHomePaths.set(connectionId, home);
        }
      }
    }
    if (!home) {
      return cp;
    }
    return cp === '~' ? home : home + cp.substring(1);
  }

  /**
   * Build the description shown on a ConnectionTreeItem when filename filter(s) are active.
   * Returns undefined when there are no filters on the connection, in which case the caller
   * should fall back to the default `user@host - path` server info.
   * Format mirrors filtered folders: `[filter: pattern] (matchCount)` joined by two spaces.
   */
  private buildConnectionFilterDescription(connectionId: string): string | undefined {
    const filters = Array.from(this.activeFilters.values()).filter(f => f.connectionId === connectionId);
    if (filters.length === 0) return undefined;
    return filters
      .map(f => {
        const count = f.matchCounts.get(f.basePath) || 0;
        return count > 0 ? `[filter: ${f.pattern}] (${count})` : `[filter: ${f.pattern}]`;
      })
      .join('  ');
  }

  /**
   * Set current path for a connection and refresh
   * Uses targeted refresh for just the affected connection to preserve other connections' tree state
   */
  setCurrentPath(connectionId: string, newPath: string): void {
    this.currentPaths.set(connectionId, newPath);

    // Navigating is an explicit user action: allow a previously failed
    // directory to be retried (issue #13).
    this.failedLoads.delete(this.getCacheKey(connectionId, newPath));

    // Record folder visit for smart preloading
    this.folderHistoryService.recordVisit(connectionId, newPath);

    // Preload the new path immediately for faster rendering
    const connection = this.connectionManager.getConnection(connectionId);
    if (connection && !this.getCached(connectionId, newPath)) {
      this.loadDirectory(connection, newPath, true).catch(() => {
        /* Ignore preload errors */
      });
    }

    // Use targeted refresh for just this connection to preserve other connections' tree state
    this.refreshConnection(connectionId);
  }

  /**
   * Refresh only a specific connection's tree items (preserves other connections' expansion state)
   * Falls back to full refresh if connection reference is not found
   */
  refreshConnection(connectionId: string): void {
    const connItem = this.connectionTreeItemRefs.get(connectionId);
    if (connItem) {
      // Update the description to show new path
      const currentPath = this.getCurrentPath(connectionId);
      if (connItem instanceof ConnectionTreeItem) {
        const filterDesc = this.buildConnectionFilterDescription(connectionId);
        // While a filter is active, replace server info with the filter summary.
        connItem.description = filterDesc
          ?? `${connItem.connection.host.username}@${connItem.connection.host.host} - ${currentPath}`;
      }
      // Targeted refresh - only this connection's children are re-fetched
      this._onDidChangeTreeData.fire(connItem);
    } else {
      // Fallback to full refresh if ref not available
      this._onDidChangeTreeData.fire();
    }
  }

  /**
   * Set paths that should auto-expand on the next getChildren render.
   * These are consumed once (auto-expand fires, then paths are removed).
   * Also merges with currently expanded folders to preserve existing state.
   */
  setAutoExpandPaths(connectionId: string, expandPaths: Set<string>): void {
    // Merge with any existing pending paths
    const existing = this.pendingAutoExpandPaths.get(connectionId);
    if (existing) {
      for (const p of expandPaths) existing.add(p);
    } else {
      this.pendingAutoExpandPaths.set(connectionId, new Set(expandPaths));
    }
  }

  /**
   * Load all ancestor directories from root to targetPath into cache
   */
  async loadAncestorDirs(connection: SSHConnection, targetPath: string): Promise<void> {
    const segments = targetPath.split('/').filter(Boolean);
    let ancestorPath = '/';

    // Load root if not cached
    if (!this.getCached(connection.id, '/')) {
      await this.loadDirectory(connection, '/', true);
    }

    // Load each ancestor level
    for (const segment of segments) {
      ancestorPath = ancestorPath === '/' ? `/${segment}` : `${ancestorPath}/${segment}`;
      if (!this.getCached(connection.id, ancestorPath)) {
        try {
          await this.loadDirectory(connection, ancestorPath, true);
        } catch {
          // Stop loading if an ancestor fails (permission denied etc.)
          break;
        }
      }
    }
  }

  /**
   * Start the auto-refresh timer based on configuration
   */
  private startAutoRefresh(): void {
    const intervalSeconds = getRefreshInterval();
    if (intervalSeconds > 0) {
      const intervalMs = intervalSeconds * 1000;
      this.refreshTimer = setInterval(async () => {
        // Only refresh if there are active connections and not already refreshing
        const connections = this.connectionManager.getAllConnections();
        if (connections.length > 0 && !this.isRefreshing) {
          this.isRefreshing = true;
          try {
            // Refresh each connection individually to preserve expansion state
            for (const conn of connections) {
              this.refreshConnection(conn.id);
            }
          } finally {
            this.isRefreshing = false;
          }
        }
      }, intervalMs);
    }
  }

  /**
   * Stop the auto-refresh timer
   */
  private stopAutoRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Restart the auto-refresh timer (called when config changes)
   */
  private restartAutoRefresh(): void {
    this.stopAutoRefresh();
    this.startAutoRefresh();
  }

  /**
   * Refresh the tree view
   * @param clearCache - Whether to clear the cache before refreshing (default: false)
   */
  refresh(clearCache: boolean = false): void {
    if (clearCache) {
      this.directoryCache.clear();
      this.pendingDirectoryRefreshes.clear();
    }
    this._onDidChangeTreeData.fire();
  }

  /**
   * Retry failed directory loads from an explicit user recovery action.
   */
  retryFailedLoads(): void {
    for (const loadingKey of this.failedLoads.keys()) {
      if (this.directoryCache.has(loadingKey)) {
        this.pendingDirectoryRefreshes.add(loadingKey);
      }
    }
    this.failedLoads.clear();
    this.refresh();
  }

  /**
   * Debounced refresh for connection change events
   * Consolidates multiple rapid events (like during disconnect) into a single refresh.
   * Uses targeted refresh when connections haven't structurally changed (no add/remove)
   * to preserve tree expansion state across all servers.
   */
  private debouncedConnectionRefresh(): void {
    if (this.connectionChangeDebounceTimer) {
      clearTimeout(this.connectionChangeDebounceTimer);
    }
    this.connectionChangeDebounceTimer = setTimeout(() => {
      this.connectionChangeDebounceTimer = null;

      // Check if connection list structurally changed (add/remove)
      const { active, reconnecting } = this.connectionManager.getAllConnectionsWithReconnecting();
      const currentIds = new Set([
        ...active.map(c => c.id),
        ...reconnecting.map(r => r.connectionId),
      ]);

      const hasAdded = [...currentIds].some(id => !this.lastKnownConnectionIds.has(id));
      const hasRemoved = [...this.lastKnownConnectionIds].some(id => !currentIds.has(id));

      if (hasAdded || hasRemoved) {
        // Structural change — must do full refresh to add/remove root tree items
        this._onDidChangeTreeData.fire();
      } else {
        // No structural change — use targeted refresh per connection to preserve expansion
        for (const id of currentIds) {
          this.refreshConnection(id);
        }
      }

      this.lastKnownConnectionIds = currentIds;
    }, this.CONNECTION_CHANGE_DEBOUNCE_MS);
  }

  /**
   * Refresh a specific item
   * @param clearCache - Whether to clear cache for this item's path
   */
  refreshItem(item: TreeItem, clearCache: boolean = false): void {
    if (clearCache) {
      if (item instanceof ConnectionTreeItem) {
        this.clearCache(item.connection.id);
      } else if (item instanceof FileTreeItem) {
        const key = this.getCacheKey(item.connection.id, item.file.path);
        this.directoryCache.delete(key);
      }
    }
    // Explicit refresh: allow a previously failed directory to be retried (issue #13).
    // For a connection, clear EVERY failed subfolder (not just the current path),
    // otherwise a previously-failed expanded folder would stay stuck on its error item.
    if (item instanceof ConnectionTreeItem) {
      const prefix = `${item.connection.id}:`;
      for (const key of this.failedLoads.keys()) {
        if (key.startsWith(prefix)) {
          this.failedLoads.delete(key);
        }
      }
    } else if (item instanceof FileTreeItem) {
      this.failedLoads.delete(this.getCacheKey(item.connection.id, item.file.path));
    }
    this._onDidChangeTreeData.fire(item);
  }

  /**
   * Whether a full path can be the folder that is shown now as "~" or "~/x". Also true for a path
   * the tree does not know: the home folder can be empty, or have another name through a link.
   */
  private maybeCurrentHomePath(connectionId: string, folderPath: string): boolean {
    const shown = this.getCurrentPath(connectionId);
    if (shown !== '~' && !shown.startsWith('~/')) {
      return false;
    }
    const resolved = this.resolveCurrentPathSync(connectionId);
    return resolved === folderPath || resolved === shown ||
      !(this.directoryCache.has(this.getCacheKey(connectionId, folderPath)) || folderPath.startsWith(`${resolved}/`));
  }

  /**
   * Refresh a specific folder by path
   * Preserves cached rows while loading a replacement, then triggers a targeted refresh
   */
  refreshFolder(connectionId: string, folderPath: string): void {
    const keys = [this.getCacheKey(connectionId, folderPath)];
    if (this.maybeCurrentHomePath(connectionId, folderPath)) {
      keys.push(this.getCacheKey(connectionId, this.getCurrentPath(connectionId)));
    }
    for (const key of keys) {
      // Preserve the previous successful listing while its replacement loads.
      // With no cache, getChildren() follows the normal first-load path.
      if (this.directoryCache.has(key)) {
        this.pendingDirectoryRefreshes.add(key);
      }
      // Explicit refresh: allow a previously failed directory to be retried (issue #13).
      this.failedLoads.delete(key);
    }

    // Use targeted refresh to preserve other connections' tree state
    this.refreshConnection(connectionId);
  }

  /** Refresh a folder and every folder in it that was opened before. */
  refreshBelow(connectionId: string, folderPath: string): void {
    const top = this.getCacheKey(connectionId, folderPath);
    for (const key of this.directoryCache.keys()) {
      if (key.startsWith(`${top}/`)) { this.pendingDirectoryRefreshes.add(key); }
    }
    this.refreshFolder(connectionId, folderPath);
  }

  /**
   * Set filter pattern for the file tree
   * Supports glob-like patterns: * (any chars), ? (single char)
   * Empty string clears the filter
   *
   * LITE PRINCIPLE: Filter only works on CACHED files (already loaded).
   * Does NOT automatically search the server - use searchServerForFilter() for that.
   */
  setFilter(pattern: string): void {
    // Cancel any existing deep filter search
    if (this.deepFilterAbortController) {
      this.deepFilterAbortController.abort();
      this.deepFilterAbortController = null;
    }

    this.filterPattern = pattern.toLowerCase();
    this.deepFilterResults.clear();
    this.isDeepFiltering = false;

    // LITE: Do NOT auto-search server. Only filter cached files.
    // User must explicitly trigger server search via searchServerForFilter()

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
    // Cancel any existing deep filter search
    if (this.deepFilterAbortController) {
      this.deepFilterAbortController.abort();
      this.deepFilterAbortController = null;
    }

    this.filterPattern = '';
    this.deepFilterResults.clear();
    this.isDeepFiltering = false;
    this.refresh();
  }

  /**
   * Check if a file matches the current filter pattern
   * Supports:
   * - Plain text: matches anywhere in filename (e.g., "config" matches "config.json", "my-config.ts")
   * - Glob patterns with * or ?: exact pattern match (e.g., "*.ts" matches only .ts files)
   */
  private matchesFilter(file: IRemoteFile): boolean {
    if (!this.filterPattern) {
      return true; // No filter, show all
    }

    const fileName = file.name.toLowerCase();
    const pattern = this.filterPattern;

    // Always show directories when filtering (to allow navigation)
    if (file.isDirectory) {
      return true;
    }

    // Check if pattern contains glob wildcards
    const hasGlobWildcards = pattern.includes('*') || pattern.includes('?');

    if (!hasGlobWildcards) {
      // Plain text: case-insensitive substring match (like SQL ILIKE)
      return fileName.includes(pattern);
    }

    // Convert glob pattern to regex for wildcard patterns
    // * -> .* (any characters)
    // ? -> . (single character)
    // Escape other special regex characters
    const regexPattern = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special chars
      .replace(/\*/g, '.*') // * -> .*
      .replace(/\?/g, '.'); // ? -> .

    try {
      const regex = new RegExp(`^${regexPattern}$`, 'i');
      return regex.test(fileName);
    } catch {
      // If regex is invalid, fall back to simple includes
      return fileName.includes(pattern);
    }
  }

  /**
   * Get tree item representation
   */
  getTreeItem(element: TreeItem): vscode.TreeItem {
    return element;
  }

  /**
   * Get children
   */
  async getChildren(element?: TreeItem): Promise<TreeItem[]> {
    // Root level: show all connections (active + reconnecting) in custom order
    if (!element) {
      const { active, reconnecting } = this.connectionManager.getAllConnectionsWithReconnecting();
      const items: TreeItem[] = [];

      // Get ordered active connections
      const orderedActive = this.getOrderedConnections();

      // Create tree items for active connections and store refs for targeted refreshes
      for (const conn of orderedActive) {
        const currentPath = this.getCurrentPath(conn.id);
        // VS Code matches a refresh to a row by object identity. Handing out a new
        // object each time the roots are read (Expand All does so too) orphaned the
        // row on screen: later refreshes were ignored and "Loading" stayed (issue #16).
        const fresh = new ConnectionTreeItem(conn, currentPath);
        const shown = this.connectionTreeItemRefs.get(conn.id);
        const item = shown instanceof ConnectionTreeItem && shown.connection === conn
          ? Object.assign(shown, fresh)
          : fresh;
        // Show connection.filtered contextValue when any filename filter is active on this connection
        const filterDesc = this.buildConnectionFilterDescription(conn.id);
        if (filterDesc !== undefined) {
          item.contextValue = conn.capabilities.type === 'ftp' ? 'connection.ftp.filtered' : 'connection.filtered';
          // Replace the gray server info with the filter summary, mirroring folder.filtered.
          item.description = filterDesc;
        }
        items.push(item);
        this.connectionTreeItemRefs.set(conn.id, item);
      }

      // Add reconnecting connections (preserving tree data from cache)
      for (const { connectionId, host, attempts } of reconnecting) {
        // Only add if not already in active list
        if (!orderedActive.find(c => c.id === connectionId)) {
          const currentPath = this.getCurrentPath(connectionId);
          const item = new ReconnectingConnectionTreeItem(connectionId, host, currentPath, attempts);
          items.push(item);
          this.connectionTreeItemRefs.set(connectionId, item);
        }
      }

      // Clean up refs for disconnected connections
      for (const id of this.connectionTreeItemRefs.keys()) {
        if (!items.some(i => (i instanceof ConnectionTreeItem && i.connection.id === id) ||
            (i instanceof ReconnectingConnectionTreeItem && i.connectionId === id))) {
          this.connectionTreeItemRefs.delete(id);
        }
      }

      // Preload current directory for active connections in parallel
      this.preloadConnectionDirectories(orderedActive);

      return items;
    }

    // Connection level: show current directory files
    if (element instanceof ConnectionTreeItem) {
      const currentPath = this.getCurrentPath(element.connection.id);
      const loadingKey = this.getCacheKey(element.connection.id, currentPath);

      // Check cache first - if cached, no loading indicator needed
      const cached = this.getCached(element.connection.id, currentPath);
      if (cached) {
        if (this.pendingDirectoryRefreshes.has(loadingKey) && !this.loadingItems.has(loadingKey)) {
          this.pendingDirectoryRefreshes.delete(loadingKey);
          this.failedLoads.delete(loadingKey);
          this.loadingItems.add(loadingKey);
          this.loadDirectoryAndRefresh(element.connection, currentPath, element);
        }
        const items = this.buildDirectoryItems(element.connection, currentPath, cached);
        const failedMessage = this.failedLoads.get(loadingKey);
        if (failedMessage !== undefined) {
          items.push(new LoadErrorTreeItem(failedMessage, loadingKey));
        } else if (this.loadingItems.has(loadingKey)) {
          items.push(new LoadingTreeItem(`Loading ${currentPath}...`, loadingKey));
        }
        // Clear pending auto-expand paths after they've been consumed by buildDirectoryItems
        // (child getChildren calls will also read them before this clears)
        setTimeout(() => this.pendingAutoExpandPaths.delete(element.connection.id), 500);
        // Preload subdirectories in background (throttled per connection+path)
        this.preloadSubdirectories(element.connection, cached);
        return items;
      }

      // If already loading, show loading placeholder
      if (this.loadingItems.has(loadingKey)) {
        return [new LoadingTreeItem(`Loading ${currentPath}...`, loadingKey)];
      }

      // Last load failed: show error item, do NOT auto-retry (issue #13).
      const failedMessage = this.failedLoads.get(loadingKey);
      if (failedMessage !== undefined) {
        return [new LoadErrorTreeItem(failedMessage, loadingKey)];
      }

      // Start loading in background and return loading placeholder immediately
      this.loadingItems.add(loadingKey);
      this.loadDirectoryAndRefresh(element.connection, currentPath, element);
      return [new LoadingTreeItem(`Loading ${currentPath}...`, loadingKey)];
    }

    // Reconnecting connection level: show cached directory files (read-only)
    if (element instanceof ReconnectingConnectionTreeItem) {
      const currentPath = this.getCurrentPath(element.connectionId);
      const loadingKey = this.getCacheKey(element.connectionId, currentPath);

      // Show cached data only - don't try to load from server
      const cached = this.getCached(element.connectionId, currentPath);
      if (cached) {
        // Build items but mark them as from a disconnected connection
        return this.buildReconnectingDirectoryItems(element.connectionId, element.host, currentPath, cached);
      }

      // No cache available
      return [new LoadingTreeItem('Waiting for reconnection...', loadingKey)];
    }

    // Filter results header: show deep filter results
    if (element instanceof FilterResultsHeaderItem) {
      const results = this.deepFilterResults.get(element.connection.id) || [];
      return results.map((file) => new FilteredFileItem(file, element.connection));
    }

    // File level: show directory contents
    if (element instanceof FileTreeItem && element.file.isDirectory) {
      const loadingKey = this.getCacheKey(element.connection.id, element.file.path);

      // Check cache first
      const cached = this.getCached(element.connection.id, element.file.path);
      if (cached) {
        if (this.pendingDirectoryRefreshes.has(loadingKey) && !this.loadingItems.has(loadingKey)) {
          this.pendingDirectoryRefreshes.delete(loadingKey);
          this.failedLoads.delete(loadingKey);
          this.loadingItems.add(loadingKey);
          this.loadDirectoryAndRefresh(element.connection, element.file.path, element);
        }
        // Apply global filter and per-folder filename filter
        const filteredFiles = cached.filter((file) =>
          this.matchesFilter(file) && this.matchesFilenameFilter(element.connection.id, file));
        // Check for pending auto-expand paths (consumed once)
        const autoExpandPaths = this.pendingAutoExpandPaths.get(element.connection.id);
        const items: TreeItem[] = filteredFiles.map((file) => {
          const isFolderFiltered = file.isDirectory && this.isFilteredFolder(element.connection.id, file.path);
          const isEmpty = this.isEmptyAfterFilter(element.connection.id, file.path, file.isDirectory);
          // Auto-expand folders on the pending expand path
          const shouldAutoExpand = file.isDirectory && autoExpandPaths?.has(file.path);
          const filterKey = `${element.connection.id}:${file.path}`;
          const activeFilter = this.activeFilters.get(filterKey);
          const matchCount = file.isDirectory ? this.getMatchCount(element.connection.id, file.path) : 0;
          return this.trackLoadingRow(new FileTreeItem(
            file,
            element.connection,
            this.isPathHighlighted(element.connection.id, file),
            this.openFilePaths.has(file.path),
            this.loadingFilePaths.has(file.path),
            shouldAutoExpand || (file.isDirectory && this.isExpanded(element.connection.id, file.path)),
            isFolderFiltered,
            activeFilter?.pattern || '',
            isEmpty,
            matchCount,
            activeFilter?.maxResults || 0
          ));
        });
        const failedMessage = this.failedLoads.get(loadingKey);
        if (failedMessage !== undefined) {
          items.push(new LoadErrorTreeItem(failedMessage, loadingKey));
        } else if (this.loadingItems.has(loadingKey)) {
          items.push(new LoadingTreeItem(`Loading ${element.file.path}...`, loadingKey));
        }
        // Notify any pending reveal() waits that these files are now visible in the tree
        this.notifyVisible(element.connection.id, cached);
        // Preload subdirectories in background (throttled per connection+path)
        this.preloadSubdirectories(element.connection, cached);
        return items;
      }

      // If already loading, show loading placeholder
      if (this.loadingItems.has(loadingKey)) {
        return [new LoadingTreeItem(`Loading ${element.file.path}...`, loadingKey)];
      }

      // Last load failed: show error item, do NOT auto-retry (issue #13).
      const failedMessage = this.failedLoads.get(loadingKey);
      if (failedMessage !== undefined) {
        return [new LoadErrorTreeItem(failedMessage, loadingKey)];
      }

      // Start loading in background and return loading placeholder immediately
      this.loadingItems.add(loadingKey);
      this.loadDirectoryAndRefresh(element.connection, element.file.path, element);
      return [new LoadingTreeItem(`Loading ${element.file.path}...`, loadingKey)];
    }

    return [];
  }

  /**
   * Build tree items for a directory listing
   */
  private buildDirectoryItems(
    connection: SSHConnection,
    currentPath: string,
    files: IRemoteFile[]
  ): TreeItem[] {
    const items: TreeItem[] = [];

    // Add parent folder navigation (with inline "Show tree from root" button)
    if (currentPath !== '/' && currentPath !== '~') {
      const parentPath = path.posix.dirname(currentPath);
      items.push(new ParentFolderTreeItem(connection, parentPath || '/', currentPath));
      // Preload parent folder for instant navigation
      this.preloadParentFolder(connection, parentPath || '/');
    } else if (currentPath === '~') {
      // Allow going to root from home
      items.push(new ParentFolderTreeItem(connection, '/', currentPath));
      // Preload root for instant navigation
      this.preloadParentFolder(connection, '/');
    }

    // Apply global filter and per-folder filename filter
    const filteredFiles = files.filter((file) =>
      this.matchesFilter(file) && this.matchesFilenameFilter(connection.id, file));
    // Check for pending auto-expand paths (consumed once)
    const autoExpandPaths = this.pendingAutoExpandPaths.get(connection.id);
    items.push(...filteredFiles.map((file) => {
      const isFolderFiltered = file.isDirectory && this.isFilteredFolder(connection.id, file.path);
      const isEmpty = this.isEmptyAfterFilter(connection.id, file.path, file.isDirectory);
      const shouldAutoExpand = file.isDirectory && autoExpandPaths?.has(file.path);
      const filterKey = `${connection.id}:${file.path}`;
      const activeFilter = this.activeFilters.get(filterKey);
      const matchCount = file.isDirectory ? this.getMatchCount(connection.id, file.path) : 0;
      return this.trackLoadingRow(new FileTreeItem(
        file,
        connection,
        this.isPathHighlighted(connection.id, file),
        this.openFilePaths.has(file.path),
        this.loadingFilePaths.has(file.path),
        shouldAutoExpand || (file.isDirectory && this.isExpanded(connection.id, file.path)),
        isFolderFiltered,
        activeFilter?.pattern || '',
        isEmpty,
        matchCount,
        activeFilter?.maxResults || 0
      ));
    }));

    // Add filter results section if filter is active
    if (this.filterPattern) {
      const deepResults = this.deepFilterResults.get(connection.id) || [];
      const isSearching = this.isDeepFiltering;

      // Only show if searching or has results
      if (isSearching || deepResults.length > 0) {
        const filterLimit = vscode.workspace.getConfiguration('sshLite').get<number>('filterMaxResults', 1000);
        items.push(new FilterResultsHeaderItem(connection, deepResults.length, isSearching, filterLimit));
      }
    }

    // Notify pending reveals for files that are direct children of the current root
    // (handles the case where parentPath === currentPath so getChildren(FileTreeItem) is not called)
    this.notifyVisible(connection.id, filteredFiles);

    return items;
  }

  /**
   * Build tree items for a reconnecting connection's directory (cached, read-only)
   * Shows files with a grayed-out appearance and no interactive commands
   */
  private buildReconnectingDirectoryItems(
    connectionId: string,
    host: IHostConfig,
    currentPath: string,
    files: IRemoteFile[]
  ): TreeItem[] {
    const items: TreeItem[] = [];

    // Add a "waiting for reconnection" header
    const headerItem = new vscode.TreeItem('⏳ Reconnecting... (cached data)', vscode.TreeItemCollapsibleState.None);
    headerItem.id = `reconnecting-header:${connectionId}`;
    headerItem.iconPath = new vscode.ThemeIcon('sync~spin');
    headerItem.tooltip = 'Connection lost. Auto-reconnecting in background. Cached files shown below.';
    // Cast to TreeItem type
    items.push(headerItem as unknown as TreeItem);

    // Apply global filter and per-folder filename filter (read-only, grayed out)
    const filteredFiles = files.filter((file) =>
      this.matchesFilter(file) && this.matchesFilenameFilter(connectionId, file));
    for (const file of filteredFiles) {
      const item = new vscode.TreeItem(
        file.name,
        file.isDirectory ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.None
      );
      item.id = `reconnecting-file:${connectionId}:${file.path}`;
      item.description = file.isDirectory ? '(folder)' : formatFileSize(file.size);
      item.tooltip = new vscode.MarkdownString(
        `**${file.name}** _(cached)_\n\n` +
        `Path: \`${file.path}\`\n\n` +
        `_Waiting for reconnection to enable actions_`
      );
      // Use grayed icons for disconnected files
      item.iconPath = file.isDirectory
        ? new vscode.ThemeIcon('folder', new vscode.ThemeColor('disabledForeground'))
        : new vscode.ThemeIcon('file', new vscode.ThemeColor('disabledForeground'));
      // No command - files are not clickable during reconnection

      items.push(item as unknown as TreeItem);
    }

    return items;
  }

  /**
   * Preload parent folder for instant "go up" navigation
   * NOTE: Parent folder is ALWAYS preloaded with HIGH priority (not controlled by enablePreloading setting)
   * because it's essential for basic navigation - users expect instant "go to parent"
   * Uses HIGH priority to ensure quick loading but doesn't block CRITICAL operations
   */
  private preloadParentFolder(connection: SSHConnection, parentPath: string): void {
    const cacheKey = this.getCacheKey(connection.id, parentPath);

    // Skip if already cached, loading, or in preload queue
    if (
      this.getCached(connection.id, parentPath) ||
      this.activeLoads.has(cacheKey) ||
      this.preloadQueue.has(cacheKey)
    ) {
      return;
    }

    this.preloadQueue.add(cacheKey);

    // Parent folder uses HIGH priority - essential for navigation
    this.enqueueDirectoryPreload(connection, parentPath, cacheKey, PreloadPriority.HIGH, 0);
  }

  /**
   * Preload current directories for all connections in parallel
   * LITE PRINCIPLE: Most preloading only runs if enablePreloading is true
   * Exception: Current directory is always loaded (required for tree view)
   */
  private preloadConnectionDirectories(connections: SSHConnection[]): void {
    const preloadingEnabled = this.isPreloadingEnabled();

    for (const conn of connections) {
      const currentPath = this.getCurrentPath(conn.id);

      // REQUIRED: Always load the current directory (needed for tree view)
      // This is NOT preloading - it's the actual content being displayed
      if (!this.getCached(conn.id, currentPath)) {
        this.loadDirectory(conn, currentPath, true).catch(() => {
          /* Silently ignore errors */
        });
      }

      // ALWAYS preload parent folder for instant "go up" navigation (LITE exception)
      // This is essential for basic navigation - users expect instant "go to parent"
      if (currentPath !== '/' && currentPath !== '~') {
        const parentPath = path.posix.dirname(currentPath);
        this.preloadParentFolder(conn, parentPath || '/');
      } else if (currentPath === '~') {
        // Preload root when at home
        this.preloadParentFolder(conn, '/');
      }

      // LITE: Everything below only runs if preloading is enabled
      if (!preloadingEnabled) {
        continue;
      }

      // Preload home directory if different from current
      if (currentPath !== '~' && !this.getCached(conn.id, '~')) {
        this.loadDirectory(conn, '~', true).catch(() => {
          /* Silently ignore preload errors */
        });
      }

      // Preload frequently used folders from history (top 5)
      this.preloadFrequentFolders(conn);

      // Preload frequently opened files (top 5)
      this.fileService.preloadFrequentFiles(conn, 5).catch(() => {
        /* Silently ignore preload errors */
      });
    }
  }

  /**
   * Preload frequently used folders from history
   * Uses MEDIUM priority since these are user-important but not immediately needed
   */
  private preloadFrequentFolders(connection: SSHConnection): void {
    // Note: Caller should check isPreloadingEnabled() before calling
    if (this.priorityQueue.isConnectionCancelled(connection.id)) {
      return;
    }

    const frequentFolders = this.folderHistoryService.getFrequentFolders(connection.id, 5);

    for (const folderPath of frequentFolders) {
      const cacheKey = this.getCacheKey(connection.id, folderPath);

      // Skip if already cached, loading, or in preload queue
      if (
        this.getCached(connection.id, folderPath) ||
        this.activeLoads.has(cacheKey) ||
        this.preloadQueue.has(cacheKey)
      ) {
        continue;
      }

      this.preloadQueue.add(cacheKey);

      // Frequent folders use MEDIUM priority - important but not critical
      this.enqueueDirectoryPreload(connection, folderPath, cacheKey, PreloadPriority.MEDIUM, 1);
    }
  }

  /**
   * Every folder in the tree whose listing is already loaded, parents first, for
   * Expand All (issue #16). Reads the cache only: Expand All must never crawl the
   * server.
   */
  getLoadedFolders(): TreeItem[] {
    const folders: FileTreeItem[] = [];
    for (const connection of this.getOrderedConnections()) {
      const pending = [this.getCurrentPath(connection.id)];
      for (let i = 0; i < pending.length; i++) {
        for (const file of this.getCached(connection.id, pending[i]) ?? []) {
          // A child is always deeper than its parent, so this cannot loop.
          if (file.isDirectory && this.getCached(connection.id, file.path)) {
            folders.push(new FileTreeItem(file, connection));
            pending.push(file.path);
          }
        }
      }
    }
    return folders;
  }

  /**
   * Get parent element
   * This is critical for VS Code's tree virtualization - must return correct parent
   * so items are rendered at the correct indentation level when scrolling
   */
  getParent(element: TreeItem): vscode.ProviderResult<TreeItem> {
    if (element instanceof FileTreeItem) {
      const parentPath = path.posix.dirname(element.file.path);
      const currentPath = this.getCurrentPath(element.connection.id);
      // file.path is always absolute, but currentPath may be the literal '~'.
      // Resolve it so the comparison terminates at the tree root instead of
      // emitting phantom ancestor nodes that reveal() can't find (issue #7).
      const rootAbs = this.resolveCurrentPathSync(element.connection.id);

      // If parent path is the current root path, return the connection
      if (parentPath === currentPath || parentPath === rootAbs ||
          parentPath === element.file.path || parentPath === '.') {
        return new ConnectionTreeItem(element.connection, currentPath);
      }

      // If parent is the filesystem root, return connection
      if (parentPath === '/') {
        return new ConnectionTreeItem(element.connection, currentPath);
      }

      // For nested directories, return a FileTreeItem representing the parent directory
      // We need to construct the parent's IRemoteFile from the path
      const parentName = path.posix.basename(parentPath);
      const parentFile: IRemoteFile = {
        name: parentName,
        path: parentPath,
        isDirectory: true,
        size: 0,
        modifiedTime: 0,
        connectionId: element.connection.id,
      };
      return new FileTreeItem(parentFile, element.connection, false, false, false, this.isExpanded(element.connection.id, parentPath));
    }

    if (element instanceof ParentFolderTreeItem) {
      // Navigation items are children of the connection
      const conn = element.connection;
      const currentPath = this.getCurrentPath(conn.id);
      return new ConnectionTreeItem(conn, currentPath);
    }

    // ConnectionTreeItem has no parent (root level)
    return undefined;
  }

  /**
   * Handle drag start. Connections carry their IDs (for reorder); files/folders
   * carry a serialized payload so they can be dropped onto a folder/connection to
   * MOVE them (issue #18 — previously a file drag set no data and was a no-op).
   */
  handleDrag(
    source: readonly TreeItem[],
    dataTransfer: vscode.DataTransfer,
    _token: vscode.CancellationToken
  ): void | Thenable<void> {
    // Connection items → reorder payload
    const connectionItems = source.filter((item) => item instanceof ConnectionTreeItem);
    if (connectionItems.length > 0) {
      const connectionIds = connectionItems.map((item) => (item as ConnectionTreeItem).connection.id);
      dataTransfer.set(CONNECTION_MIME_TYPE, new vscode.DataTransferItem(connectionIds));
    }

    // File/folder items → move payload (issue #18)
    const fileItems = source.filter((item) => item instanceof FileTreeItem) as FileTreeItem[];
    if (fileItems.length > 0) {
      const entries: DraggedFileEntry[] = fileItems.map((f) => ({
        connectionId: f.connection.id,
        remotePath: f.file.path,
        isDirectory: f.file.isDirectory,
        name: f.file.name,
      }));
      dataTransfer.set(FILE_MIME_TYPE, new vscode.DataTransferItem(entries));
      infoLog('file-tree-dnd', 'drag-files', { count: entries.length });
    }
  }

  /**
   * Handle drop. A file/folder payload moves the dragged items into the drop
   * target (issue #18); otherwise a connection payload reorders connections.
   */
  handleDrop(
    target: TreeItem | undefined,
    dataTransfer: vscode.DataTransfer,
    _token: vscode.CancellationToken
  ): void | Thenable<void> {
    // File/folder move takes precedence when a file payload is present. A mixed
    // selection (a connection and a file dragged together) is treated as a file
    // move — a connection has no remote path to move, so it is simply ignored.
    const fileTransfer = dataTransfer.get(FILE_MIME_TYPE);
    if (fileTransfer) {
      return this.handleFileDrop(fileTransfer.value as DraggedFileEntry[], target);
    }

    const transferItem = dataTransfer.get(CONNECTION_MIME_TYPE);
    if (!transferItem) {
      return this.handleUploadDrop(target, dataTransfer);
    }

    const draggedConnectionIds: string[] = transferItem.value;
    if (!draggedConnectionIds || draggedConnectionIds.length === 0) {
      return;
    }

    // Get current connections to build order
    const connections = this.connectionManager.getAllConnections();
    const currentIds = connections.map((c) => c.id);

    // Determine target position
    let targetIndex: number;
    if (!target) {
      // Dropped on empty space - move to end
      targetIndex = currentIds.length;
    } else if (target instanceof ConnectionTreeItem) {
      // Dropped on another connection - insert before it
      targetIndex = this.connectionOrder.indexOf(target.connection.id);
      if (targetIndex === -1) {
        targetIndex = currentIds.indexOf(target.connection.id);
      }
    } else {
      // Dropped on a file/folder - find parent connection
      if (target instanceof FileTreeItem || target instanceof ParentFolderTreeItem) {
        const parentConnectionId = target.connection.id;
        targetIndex = this.connectionOrder.indexOf(parentConnectionId);
        if (targetIndex === -1) {
          targetIndex = currentIds.indexOf(parentConnectionId);
        }
      } else {
        return;
      }
    }

    // Build new order
    // First, ensure connectionOrder has all current connections
    this.syncConnectionOrder();

    // Remove dragged items from current order
    const newOrder = this.connectionOrder.filter((id) => !draggedConnectionIds.includes(id));

    // Adjust target index if items were removed before it
    let adjustedIndex = targetIndex;
    for (const draggedId of draggedConnectionIds) {
      const originalIndex = this.connectionOrder.indexOf(draggedId);
      if (originalIndex !== -1 && originalIndex < targetIndex) {
        adjustedIndex--;
      }
    }

    // Insert dragged items at new position
    newOrder.splice(Math.max(0, adjustedIndex), 0, ...draggedConnectionIds);

    // Update order and refresh
    this.connectionOrder = newOrder;
    this.refresh();
  }

  /** Upload files and folders dropped from this computer, or from the Explorer of VS Code. */
  private async handleUploadDrop(target: TreeItem | undefined, dataTransfer: vscode.DataTransfer): Promise<void> {
    try {
      const { items, refused } = await readDroppedItems(dataTransfer);
      infoLog('file-tree-dnd', 'drop-upload', { items: items.length, refused: refused.length });
      if (refused.length > 0) {
        void vscode.window.showWarningMessage(unlinked(
          `Only files and folders on this computer can be uploaded. Left out: ${refused.slice(0, 5).join(', ')}${refused.length > 5 ? ` and ${refused.length - 5} more` : ''}`
        ));
      }
      if (items.length === 0) {
        return;
      }
      const dest = await this.resolveDropDestination(target);
      if (!dest) {
        vscode.window.showInformationMessage('Drop onto a folder or a server to upload.');
        return;
      }
      // Questions come before the upload: a search that ends meanwhile must not close the connection
      SearchPanel.getInstance().keepConnection(dest.connection.id);
      const changed = await UploadService.getInstance().upload(dest.connection, dest.folder, items);
      changed.forEach((folder) => this.refreshFolder(dest.connection.id, folder));
    } catch (error) {
      infoLog('file-tree-dnd', 'drop-upload-failed', { error: (error as Error).message });
      vscode.window.showErrorMessage(unlinked(`Upload failed: ${(error as Error).message}`));
    }
  }

  /**
   * Resolve the folder a file drop should move into (issue #18).
   * - Connection node → the connection's currently shown folder (absolute).
   * - Folder → that folder.
   * - File → the file's containing folder.
   * - Parent folder ("..") → the parent path.
   * Returns undefined for any other / empty target so the caller can prompt.
   */
  private async resolveDropDestination(
    target: TreeItem | undefined
  ): Promise<{ connection: SSHConnection; folder: string } | undefined> {
    if (target instanceof ConnectionTreeItem) {
      let folder = this.resolveCurrentPathSync(target.connection.id);
      if (folder === '~' || folder.startsWith('~/')) {
        // Home not derivable from the listing (it is empty, or home is "/", usual on
        // FTP). SFTP does not expand '~', so ask the connection.
        const home = (await target.connection.resolveHomePath()).replace(/\/+$/, '');
        folder = home + folder.substring(1) || '/';
      }
      return { connection: target.connection, folder };
    }
    if (target instanceof FileTreeItem) {
      const folder = target.file.isDirectory
        ? target.file.path
        : path.posix.dirname(target.file.path) || '/';
      return { connection: target.connection, folder };
    }
    if (target instanceof ParentFolderTreeItem) {
      return { connection: target.connection, folder: target.parentPath };
    }
    return undefined;
  }

  /**
   * Move dragged files/folders into the drop target (issue #18: "no move file").
   * Reuses the same FileService primitives as cut+paste: same-host = rename,
   * cross-host = copy then delete source. Gives progress + error/status feedback
   * (the original bug was a completely silent no-op) and refreshes both ends.
   */
  private async handleFileDrop(
    entries: DraggedFileEntry[],
    target: TreeItem | undefined
  ): Promise<void> {
    if (!entries || entries.length === 0) {
      return;
    }

    const dest = await this.resolveDropDestination(target);
    if (!dest) {
      vscode.window.setStatusBarMessage('$(info) Drop onto a folder or connection to move files', 3000);
      infoLog('file-tree-dnd', 'drop-no-target', { count: entries.length });
      return;
    }
    const { connection: destConnection, folder: destFolder } = dest;

    // Filter out no-ops (already in this folder) and illegal moves (folder into itself).
    const moves: DraggedFileEntry[] = [];
    for (const entry of withoutNested(entries)) {
      const sameHost = entry.connectionId === destConnection.id;
      const srcParent = path.posix.dirname(entry.remotePath) || '/';
      if (sameHost && srcParent === destFolder) {
        continue; // dropping into the folder it already lives in
      }
      if (
        sameHost && entry.isDirectory &&
        (destFolder === entry.remotePath || destFolder.startsWith(entry.remotePath + '/'))
      ) {
        vscode.window.showWarningMessage(unlinked(`Cannot move "${entry.name}" into itself`));
        continue;
      }
      moves.push(entry);
    }

    if (moves.length === 0) {
      infoLog('file-tree-dnd', 'drop-noop', { destFolder });
      return;
    }

    // Resolve every source connection up front (a stale connection aborts the drop).
    const sourceConnections = new Map<string, SSHConnection>();
    for (const entry of moves) {
      if (!sourceConnections.has(entry.connectionId)) {
        const conn = this.connectionManager.getConnection(entry.connectionId);
        if (!conn) {
          vscode.window.showErrorMessage(unlinked(`Source connection no longer active for ${entry.name}`));
          return;
        }
        sourceConnections.set(entry.connectionId, conn);
      }
    }

    [destConnection.id, ...sourceConnections.keys()].forEach((id) => SearchPanel.getInstance().keepConnection(id));
    infoLog('file-tree-dnd', 'drop-move-start', {
      count: moves.length,
      destConn: destConnection.id,
      destFolder,
    });

    // Existing names at the destination → conflict-safe rename (keep both, never
    // overwrite). Matches cut+paste; honours "never sacrifice data correctness".
    await withDestinationNames(destConnection, destFolder, (existingNames) => vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: unlinked(`Moving to ${destConnection.host.name}:${destFolder}`),
        cancellable: true,
      },
      async (progress, token) => {
        const movedSources: Array<{ connId: string; srcPath: string }> = [];
        let done = 0;

        for (const entry of moves) {
          if (token.isCancellationRequested) {
            break;
          }
          const srcConn = sourceConnections.get(entry.connectionId)!;
          const sameHost = srcConn.id === destConnection.id;
          const destName = this.fileService.nextCopyName(entry.name, existingNames, entry.isDirectory);
          existingNames.add(destName);
          const destPath = destFolder.endsWith('/') ? `${destFolder}${destName}` : `${destFolder}/${destName}`;

          progress.report({ message: unlinked(`${done + 1}/${moves.length}: ${entry.name}`) });

          try {
            if (sameHost) {
              await this.fileService.moveRemoteSameHost(srcConn, entry.remotePath, destPath);
            } else {
              await this.fileService.whileMoving(srcConn.id, entry.remotePath, destConnection, destPath, async () => {
                await this.fileService.copyRemoteCrossHost(
                  srcConn, entry.remotePath, destConnection, destPath, entry.isDirectory, token
                );
                try {
                  await this.fileService.deleteRemotePath(srcConn, entry.remotePath, entry.isDirectory);
                  return true;
                } catch (delErr) {
                  vscode.window.showWarningMessage(
                    unlinked(`Moved ${entry.name} to destination, but failed to remove the source copy: ${(delErr as Error).message}`)
                  );
                  return false;
                }
              });
            }
            movedSources.push({ connId: srcConn.id, srcPath: entry.remotePath });
            done++;
            infoLog('file-tree-dnd', 'drop-move-ok', { name: entry.name, destPath, sameHost });
          } catch (err) {
            infoLog('file-tree-dnd', 'drop-move-fail', { name: entry.name, error: (err as Error).message });
            vscode.window.showErrorMessage(unlinked(`Failed to move ${entry.name}: ${(err as Error).message}`));
          }
        }

        // Refresh the destination and every distinct source folder so the move is visible.
        this.refreshFolder(destConnection.id, destFolder);
        const refreshed = new Set<string>();
        for (const { connId, srcPath } of movedSources) {
          const srcParent = path.posix.dirname(srcPath) || '/';
          const key = `${connId} ${srcParent}`;
          if (!refreshed.has(key)) {
            refreshed.add(key);
            this.refreshFolder(connId, srcParent);
          }
        }

        if (done > 0) {
          const label = done === 1 ? moves[0].name : `${done} items`;
          vscode.window.setStatusBarMessage(`$(check) Moved ${label} to ${destFolder}`, 3000);
        }
      }
    ));
  }

  /**
   * Sync connection order with actual connections
   * Adds new connections and removes disconnected ones
   */
  private syncConnectionOrder(): void {
    const connections = this.connectionManager.getAllConnections();
    const currentIds = new Set(connections.map((c) => c.id));

    // Remove disconnected connections from order
    this.connectionOrder = this.connectionOrder.filter((id) => currentIds.has(id));

    // Add new connections that aren't in order yet (at the end)
    for (const conn of connections) {
      if (!this.connectionOrder.includes(conn.id)) {
        this.connectionOrder.push(conn.id);
      }
    }
  }

  /**
   * Get connections in custom order
   */
  private getOrderedConnections(): SSHConnection[] {
    this.syncConnectionOrder();
    const connections = this.connectionManager.getAllConnections();
    const connectionMap = new Map(connections.map((c) => [c.id, c]));

    // Return connections in custom order
    return this.connectionOrder
      .map((id) => connectionMap.get(id))
      .filter((c): c is SSHConnection => c !== undefined);
  }

  /**
   * Manually trigger server search for current filter pattern
   * LITE PRINCIPLE: This is user-triggered, not automatic
   * Call this when user clicks "Search Server" button
   * @returns Object with hitLimit boolean and count of results
   */
  async searchServerForFilter(): Promise<{ hitLimit: boolean; count: number; limit: number }> {
    if (!this.filterPattern) {
      return { hitLimit: false, count: 0, limit: 0 }; // No filter set
    }
    return await this.startDeepFilter(this.filterPattern);
  }

  /**
   * Start deep filter search on all connections
   * Uses 'find' command to recursively search for matching files
   * LITE PRINCIPLE: Only called when user explicitly requests server search
   * @returns Object with hitLimit boolean and count of results
   */
  private async startDeepFilter(pattern: string): Promise<{ hitLimit: boolean; count: number; limit: number }> {
    this.isDeepFiltering = true;
    this.deepFilterAbortController = new AbortController();
    const signal = this.deepFilterAbortController.signal;

    // Get configurable limit from settings
    const config = vscode.workspace.getConfiguration('sshLite');
    const maxResults = config.get<number>('filterMaxResults', 1000);

    let totalCount = 0;
    let hitLimit = false;

    // Refresh to show "Searching..." indicator
    this._onDidChangeTreeData.fire();

    const connections = this.connectionManager.getAllConnections();

    // Search each connection in parallel
    const searchPromises = connections.map(async (connection) => {
      // FTP cannot run a remote find/grep; skip it so the deep filter never calls
      // searchFiles on it (the client-side filter still applies to listed entries).
      if (!hasCapability(connection, 'supportsSearch')) {
        return;
      }
      const currentPath = this.getCurrentPath(connection.id);

      // Convert glob pattern to find pattern
      // For find, we use -iname (case insensitive) with the pattern
      const findPattern = pattern.includes('*') || pattern.includes('?')
        ? pattern
        : `*${pattern}*`; // If no wildcards, wrap with wildcards

      // Get configurable limit from settings
      const config = vscode.workspace.getConfiguration('sshLite');
      const maxResults = config.get<number>('filterMaxResults', 1000);

      // Track activity for this search
      const activityService = ActivityService.getInstance();
      const activityId = activityService.startActivity(
        'search',
        connection.id,
        connection.host.name,
        `Filter: "${pattern.substring(0, 30)}${pattern.length > 30 ? '...' : ''}"`,
        { detail: `in ${currentPath}` }
      );

      try {
        // Execute find command on remote server (fd when available)
        const wholeName = this.wholeNamePattern(pattern);
        const results = await connection.searchFiles(currentPath, wholeName ?? pattern, {
          searchContent: false, // Filename search
          wholeName: wholeName !== undefined,
          caseSensitive: false,
          maxResults,
          nativeTools: vscode.workspace.getConfiguration('sshLite').get<'auto' | 'off'>('searchNativeTools', 'auto'),
        });

        if (signal.aborted) {
          activityService.cancelActivity(activityId);
          return;
        }

        // Convert search results to IRemoteFile format
        if (results.length >= maxResults) { hitLimit = true; }
        const files: IRemoteFile[] = this.withMatchingName(results, pattern).map((r) => ({
          name: path.posix.basename(r.path),
          path: r.path,
          isDirectory: false,
          size: 0,
          modifiedTime: Date.now(),
          connectionId: connection.id,
        }));

        // Filter out files that are already visible in the current tree view
        // (we only want to show files from deeper directories)
        const cachedPaths = new Set<string>();
        for (const [key, entry] of this.directoryCache) {
          if (key.startsWith(connection.id + ':')) {
            for (const file of entry.files) {
              cachedPaths.add(file.path);
            }
          }
        }

        const newFiles = files.filter((f) => !cachedPaths.has(f.path));

        if (newFiles.length > 0) {
          this.deepFilterResults.set(connection.id, newFiles);
          totalCount += newFiles.length;
        }

        activityService.completeActivity(activityId, `${results.length} results`);
      } catch (error) {
        // Fail activity tracking on error
        activityService.failActivity(activityId, (error as Error).message);
        // Silently continue with other connections
      }
    });

    await Promise.all(searchPromises);

    if (!signal.aborted) {
      this.isDeepFiltering = false;
      this._onDidChangeTreeData.fire();
    }

    return { hitLimit, count: totalCount, limit: maxResults };
  }

  /**
   * Check if deep filter is currently running
   */
  isDeepFilterActive(): boolean {
    return this.isDeepFiltering;
  }

  /**
   * Get deep filter results for a connection
   */
  getDeepFilterResults(connectionId: string): IRemoteFile[] {
    return this.deepFilterResults.get(connectionId) || [];
  }

  /**
   * Create a FileTreeItem for a given connection and remote path
   * Used for revealing files in the tree view
   */
  createFileTreeItem(connectionId: string, remotePath: string): FileTreeItem | undefined {
    const connection = this.connectionManager.getConnection(connectionId);
    if (!connection) {
      return undefined;
    }

    const fileName = path.posix.basename(remotePath);
    const file: IRemoteFile = {
      name: fileName,
      path: remotePath,
      isDirectory: false,
      size: 0,
      modifiedTime: Date.now(),
      connectionId: connectionId,
    };

    return new FileTreeItem(
      file,
      connection,
      this.isPathHighlighted(connectionId, file),
      this.openFilePaths.has(remotePath),
      this.loadingFilePaths.has(remotePath),
      false // Files are never expanded
    );
  }

  /**
   * Register a promise that resolves once getChildren() returns a list that contains
   * remotePath. The caller awaits this before calling fileTreeView.reveal(), so reveal()
   * is only issued after VS Code has the item in its tree model.
   * Safety: resolves unconditionally after 5 s so the caller never hangs.
   */
  private waitUntilVisible(connectionId: string, remotePath: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const key = `${connectionId}:${remotePath}`;
      const existing = this.revealReadyCallbacks.get(key) ?? [];
      existing.push(resolve);
      this.revealReadyCallbacks.set(key, existing);
      const timer = setTimeout(() => {
        const cbs = this.revealReadyCallbacks.get(key);
        if (cbs) {
          const idx = cbs.indexOf(resolve);
          if (idx !== -1) { cbs.splice(idx, 1); }
          if (cbs.length === 0) { this.revealReadyCallbacks.delete(key); }
        }
        resolve();
      }, 5000);
      // Don't prevent Node.js from exiting if only this timer remains (e.g. in tests).
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as NodeJS.Timeout).unref();
      }
    });
  }

  /**
   * Called from getChildren() after it returns a folder's file list.
   * Resolves any pending waitUntilVisible() promises for files that are now visible.
   * Defers via Promise.resolve() so getChildren() returns before reveal() is triggered.
   */
  private notifyVisible(connectionId: string, files: IRemoteFile[]): void {
    for (const file of files) {
      this.resolveRevealReady(connectionId, file.path);
    }
  }

  /**
   * Directly resolve the reveal-ready callback for a specific path.
   * Used both by notifyVisible() (getChildren() path) and by revealFile() after refreshConnection().
   * Defers via Promise.resolve() so the IPC from refreshConnection() is sent first,
   * guaranteeing the renderer processes the tree update before reveal() arrives.
   */
  private resolveRevealReady(connectionId: string, remotePath: string): void {
    const key = `${connectionId}:${remotePath}`;
    const cbs = this.revealReadyCallbacks.get(key);
    if (cbs && cbs.length > 0) {
      this.revealReadyCallbacks.delete(key);
      const toCall = [...cbs];
      Promise.resolve().then(() => toCall.forEach(cb => cb()));
    }
  }

  /**
   * Smart reveal: expand tree from current view to the file without resetting/collapsing.
   * Case A: File is under currentPath → load intermediate dirs, use VS Code reveal()
   * Case B: File is outside currentPath → switch to tree-from-root with both paths expanded
   */
  async revealFile(connectionId: string, remotePath: string): Promise<FileTreeItem | undefined> {
    const connection = this.connectionManager.getConnection(connectionId);
    if (!connection) {
      vscode.window.showWarningMessage('Connection not found');
      return undefined;
    }

    // Auto-clear filename filters that would hide the target file
    const fileName = path.posix.basename(remotePath);
    const mockFile: IRemoteFile = {
      name: fileName, path: remotePath, isDirectory: false,
      size: 0, modifiedTime: 0, connectionId,
    };
    if (!this.matchesFilenameFilter(connectionId, mockFile)) {
      // File is hidden by some filter — clear all filters to reveal it
      this.clearFilenameFilter();
    }

    const parentPath = path.posix.dirname(remotePath);
    const currentPath = this.getCurrentPath(connectionId);

    // Ensure the absolute home is known BEFORE any early return, so getParent()
    // can resolve a '~' currentPath synchronously when VS Code walks the reveal
    // ancestor chain — including on the already-visible fast path below (issue #7).
    // Cheap first: resolveCurrentPathSync() derives it from the cached '~' listing
    // and only then do we shell out with `echo ~` if it is still unknown.
    if (currentPath === '~' || currentPath.startsWith('~/')) {
      this.resolveCurrentPathSync(connectionId);
      if (!this.resolvedHomePaths.has(connectionId)) {
        try {
          this.setResolvedHome(connectionId, await connection.resolveHomePath());
        } catch {
          // Non-fatal: getParent() falls back to the literal currentPath.
        }
      }
    }

    // Resolve ~ to absolute path for case routing (home now cached above).
    let resolvedCurrentPath = currentPath;
    if (currentPath === '~' || currentPath.startsWith('~/')) {
      const home = this.resolvedHomePaths.get(connectionId);
      if (home) {
        resolvedCurrentPath = currentPath === '~' ? home : home + currentPath.substring(1);
      }
    }

    // The folder on screen is kept under the name it was opened with, which can be "~"
    const listingOf = (folder: string): string =>
      folder === resolvedCurrentPath && this.getCached(connectionId, currentPath) ? currentPath : folder;

    // Check if file is already visible (parent cached and file exists in it)
    const cachedFiles = this.getCached(connectionId, listingOf(parentPath));
    if (cachedFiles) {
      const fileExists = cachedFiles.some(f => f.name === fileName || f.path === remotePath);
      if (fileExists) {
        return this.createFileTreeItem(connectionId, remotePath);
      }
    }

    const isUnderCurrentPath = remotePath.startsWith(resolvedCurrentPath + '/') || resolvedCurrentPath === '/';
    if (!await this.isListed(connection, isUnderCurrentPath ? resolvedCurrentPath : '/', remotePath, listingOf)) {
      infoLog('file-tree', 'reveal-not-listed', { connectionId, remotePath });
      return undefined; // the caller says so; VS Code would only say "Cannot resolve tree item"
    }

    // Case A: File is under current path → expand tree down to file
    if (isUnderCurrentPath) {
      // Register before triggering refresh so the callback is in place.
      const visiblePromise = this.waitUntilVisible(connectionId, remotePath);

      await this.loadIntermediateDirs(connection, resolvedCurrentPath, parentPath);

      // Build pendingAutoExpandPaths for all dirs between currentPath and parentPath.
      // This causes getChildren() to traverse down the chain and fire notifyVisible().
      const expandPaths = new Set<string>();
      let p = parentPath;
      while (p && p !== '/' && p !== resolvedCurrentPath && p !== '.') {
        expandPaths.add(p);
        const parent = path.posix.dirname(p);
        if (parent === p) { break; }
        p = parent;
      }
      if (expandPaths.size > 0) {
        this.setAutoExpandPaths(connectionId, expandPaths);
      }

      this.refreshConnection(connectionId);

      // Directly resolve the reveal-ready promise for this file. IPC from refreshConnection()
      // was already dispatched; reveal() will be sent after this deferred microtask, so the
      // renderer always sees the tree update before the reveal — regardless of cache state.
      this.resolveRevealReady(connectionId, remotePath);

      await visiblePromise;
      return this.createFileTreeItem(connectionId, remotePath);
    }

    // Case B: File is outside current path → navigate to root with auto-expand
    const visiblePromise = this.waitUntilVisible(connectionId, remotePath);
    await this.navigateToRootWithExpand(connection, resolvedCurrentPath, remotePath);

    // Same IPC-ordering guarantee as Case A.
    this.resolveRevealReady(connectionId, remotePath);

    await visiblePromise;
    return this.createFileTreeItem(connectionId, remotePath);
  }

  /**
   * Whether every folder from fromPath down lists the next part of the path. A listing without
   * it can be older than the file, so that folder is read again, once.
   */
  private async isListed(
    connection: SSHConnection, fromPath: string, remotePath: string, listingOf: (folder: string) => string
  ): Promise<boolean> {
    let folder = fromPath;
    for (const name of path.posix.relative(fromPath, remotePath).split('/')) {
      const child = path.posix.join(folder, name);
      const isThere = (files: IRemoteFile[]): boolean => files.some((f) => f.name === name || f.path === child);
      const listing = listingOf(folder);
      try {
        const cached = this.getCached(connection.id, listing);
        if (!(cached && isThere(cached)) && !isThere(await this.loadDirectory(connection, listing, false))) {
          return false;
        }
      } catch {
        return false; // the folder does not exist or may not be read
      }
      folder = child;
    }
    return true;
  }

  /**
   * Load all directories between fromPath and toPath into cache for reveal() traversal
   */
  private async loadIntermediateDirs(
    connection: SSHConnection, fromPath: string, toPath: string
  ): Promise<void> {
    // Ensure fromPath is cached
    if (!this.getCached(connection.id, fromPath)) {
      await this.loadDirectory(connection, fromPath, true);
    }

    // Build path from fromPath down to toPath
    const relativePath = fromPath === '/'
      ? toPath.substring(1)
      : toPath.substring(fromPath.length + 1);
    const segments = relativePath.split('/').filter(Boolean);

    let currentDir = fromPath;
    for (const segment of segments) {
      currentDir = currentDir === '/' ? `/${segment}` : `${currentDir}/${segment}`;
      if (!this.getCached(connection.id, currentDir)) {
        try {
          await this.loadDirectory(connection, currentDir, true);
        } catch {
          break; // Stop on permission denied etc.
        }
      }
    }
  }

  /**
   * Navigate to root with auto-expand paths from / down to both the original
   * location and the target file. No special mode — just sets currentPath to /
   * and queues expand paths so getChildren renders them expanded.
   */
  private async navigateToRootWithExpand(
    connection: SSHConnection, originalPath: string, remotePath: string
  ): Promise<void> {
    const parentPath = path.posix.dirname(remotePath);

    // Collect all paths that need auto-expanding:
    // 1. Path from / to original location (preserve user's context)
    // 2. Path from / to target file's parent (reveal the file)
    const expandPaths = new Set<string>();

    let p = originalPath;
    while (p !== '/' && p !== '' && p !== '.') {
      expandPaths.add(p);
      const parent = path.posix.dirname(p);
      if (parent === p) { break; } // Safety: prevent infinite loop
      p = parent;
    }

    p = parentPath;
    while (p !== '/' && p !== '' && p !== '.') {
      expandPaths.add(p);
      const parent = path.posix.dirname(p);
      if (parent === p) { break; } // Safety: prevent infinite loop
      p = parent;
    }

    // Also include any currently expanded folders so they stay expanded
    for (const folder of this.expandedFolders) {
      if (folder.startsWith(`${connection.id}:`)) {
        expandPaths.add(folder.substring(connection.id.length + 1));
      }
    }

    // Queue the expand paths for consumption by getChildren
    this.setAutoExpandPaths(connection.id, expandPaths);

    // Load all ancestor directories for both paths
    await this.loadAncestorDirs(connection, originalPath);
    await this.loadAncestorDirs(connection, parentPath);

    // Also ensure the target parent itself is loaded
    if (!this.getCached(connection.id, parentPath)) {
      try {
        await this.loadDirectory(connection, parentPath, true);
      } catch { /* ignore */ }
    }

    // Switch to root view and refresh
    this.currentPaths.set(connection.id, '/');
    this.refreshConnection(connection.id);
  }

  /**
   * Set filename filter for tree highlighting.
   * Supports multiple simultaneous filters on different folders.
   * @param pattern - Glob-like pattern (e.g., "*.ts", "config*")
   * @param basePath - The folder path to search within
   * @param connection - The SSH connection to search on
   * @param filterMode - What to match: 'files', 'folders', or 'both'
   */
  async setFilenameFilter(pattern: string, basePath: string, connection: SSHConnection, filterMode: FilterMode = 'files'): Promise<{ hitLimit: boolean; count: number; limit: number } | undefined> {
    const filterKey = `${connection.id}:${basePath}`;

    if (!pattern) {
      this.activeFilters.delete(filterKey);
      this._onDidChangeTreeData.fire();
      return undefined;
    }

    // The per-folder filename filter runs a recursive remote find (searchFiles),
    // which FTP cannot do. Guard so the action shows a clear message instead of a
    // crash when invoked on an FTP folder (the icon is shown on FTP rows too).
    if (!hasCapability(connection, 'supportsSearch')) {
      ensureCapability(connection, 'supportsSearch', 'Filename filtering');
      return undefined;
    }

    const patternLower = pattern.toLowerCase();

    // Show loading status
    const modeLabel = filterMode === 'files' ? 'files' : filterMode === 'folders' ? 'folders' : 'files and folders';
    this.showLoading(`Finding ${modeLabel} matching "${pattern}"...`);

    // Track activity
    const activityService = ActivityService.getInstance();
    const activityId = activityService.startActivity(
      'search',
      connection.id,
      connection.host.name,
      `Filename filter: "${pattern.substring(0, 30)}${pattern.length > 30 ? '...' : ''}"`,
      { detail: `in ${basePath} (${filterMode})` }
    );

    try {
      // Map filter mode to find type
      const findType: 'f' | 'd' | 'both' = filterMode === 'files' ? 'f' : filterMode === 'folders' ? 'd' : 'both';

      // Read configurable limit (default 500 for per-folder filter)
      const filterConfig = vscode.workspace.getConfiguration('sshLite');
      const maxResults = filterConfig.get<number>('filterMaxResults', 500);

      // Search for files/folders matching the pattern (fd when available)
      const wholeName = this.wholeNamePattern(pattern);
      const found = await connection.searchFiles(basePath, wholeName ?? pattern, {
        searchContent: false,
        wholeName: wholeName !== undefined,
        caseSensitive: false,
        maxResults,
        findType,
        nativeTools: filterConfig.get<'auto' | 'off'>('searchNativeTools', 'auto'),
      });
      const results = this.withMatchingName(found, patternLower);

      // Build highlighted paths set and match counts
      const highlightedPaths = new Set<string>();
      const matchCounts = new Map<string, number>();

      // Add the base path itself so the filtered folder shows visual feedback
      highlightedPaths.add(basePath);

      // Process each match
      for (const result of results) {
        highlightedPaths.add(result.path);
        // Highlight parent directories leading to the file and count matches
        let parentPath = path.posix.dirname(result.path);
        while (parentPath && parentPath !== '/' && parentPath.startsWith(basePath)) {
          highlightedPaths.add(parentPath);
          matchCounts.set(parentPath, (matchCounts.get(parentPath) || 0) + 1);
          if (parentPath === basePath) break;
          parentPath = path.posix.dirname(parentPath);
        }
        // Also count for basePath if not already done by the walk
        if (!parentPath || parentPath === '/' || !parentPath.startsWith(basePath)) {
          matchCounts.set(basePath, (matchCounts.get(basePath) || 0) + 1);
        }
      }

      // Store the filter
      this.activeFilters.set(filterKey, {
        pattern: patternLower,
        basePath,
        connectionId: connection.id,
        highlightedPaths,
        matchCounts,
        filterMode,
        maxResults,
      });

      const hitLimit = found.length >= maxResults;
      activityService.completeActivity(activityId, `${results.length} results${hitLimit ? ' (limit reached)' : ''}`);
      this.showSuccess(`Found ${results.length} ${modeLabel} matching "${pattern}" (limit: ${maxResults})`);
      this._onDidChangeTreeData.fire();

      return { hitLimit, count: results.length, limit: maxResults };
    } catch (error) {
      activityService.failActivity(activityId, (error as Error).message);
      vscode.window.showErrorMessage(unlinked(`Failed to search: ${(error as Error).message}`));
      this.hideLoading();
      return undefined;
    }
  }

  /**
   * Clear filename filter(s) and remove highlights.
   * @param filterKey - Optional specific filter key ("connectionId:basePath") to clear. If omitted, clears all.
   */
  clearFilenameFilter(filterKey?: string): void {
    const hadFilters = this.activeFilters.size > 0;
    if (filterKey) {
      this.activeFilters.delete(filterKey);
    } else {
      this.activeFilters.clear();
    }
    if (hadFilters && this.activeFilters.size === 0) {
      this.onFilterClearedCallback?.();
    }
    this._onDidChangeTreeData.fire();
  }

  /**
   * Register a callback invoked when the filename filter is auto-cleared
   * (e.g., during reveal-in-tree when the file would be hidden by the filter).
   */
  setOnFilterCleared(callback: () => void): void {
    this.onFilterClearedCallback = callback;
  }

  /**
   * Check if a file path is highlighted by any active filename filter
   */
  isHighlighted(filePath: string): boolean {
    for (const filter of this.activeFilters.values()) {
      if (filter.highlightedPaths.has(filePath)) {
        return true;
      }
    }
    return false;
  }

  /**
   * A filter with a wildcard asks the server for whole names, so that only these count for the limit. Some
   * servers match other letters than English ones badly: "*" stands in for those, and withMatchingName() decides.
   */
  private wholeNamePattern(pattern: string): string | undefined {
    if (!/[*?]/.test(pattern) || pattern.includes('/')) { return undefined; }
    return pattern.replace(/[^ -~]+/g, '*').replace(/\*+/g, '*');
  }

  /** The server search finds "*text*" in a name, also when the text has a wildcard: "*.js" finds "package.json". */
  private withMatchingName<T extends { path: string }>(results: T[], pattern: string): T[] {
    return results.filter((r) => this.nameMatchesPattern(path.posix.basename(r.path).toLowerCase(), pattern));
  }

  /**
   * Check if a file/folder name matches a pattern (substring or glob).
   * Shared helper for shouldHighlightByFilter and isEmptyAfterFilter.
   */
  private nameMatchesPattern(name: string, pattern: string): boolean {
    const hasGlob = pattern.includes('*') || pattern.includes('?');
    if (!hasGlob) {
      return name.includes(pattern);
    }
    const regexPattern = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    try {
      return new RegExp(`^${regexPattern}$`, 'is').test(name);
    } catch {
      return name.includes(pattern);
    }
  }

  /**
   * Check if a file should be highlighted by local filename matching.
   * This is a fallback when server-side `find` results don't match tree paths
   * (e.g., symlinks, realpath differences).
   * Now also highlights directories whose names match the pattern (fixes grayed-out "rccron" bug).
   */
  private shouldHighlightByFilter(filter: ActiveFilter, file: IRemoteFile): boolean {
    if (!file.path.startsWith(filter.basePath)) {
      return false;
    }
    // In folders-only mode, don't highlight files
    if (filter.filterMode === 'folders' && !file.isDirectory) {
      return false;
    }
    return this.nameMatchesPattern(file.name.toLowerCase(), filter.pattern);
  }

  /**
   * Check if a file is highlighted by ANY active filter
   */
  private isPathHighlighted(connectionId: string, file: IRemoteFile): boolean {
    for (const filter of this.activeFilters.values()) {
      if (filter.connectionId === connectionId &&
          file.path.startsWith(filter.basePath) &&
          (filter.highlightedPaths.has(file.path) || this.shouldHighlightByFilter(filter, file))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get recursive match count for a folder across all active filters
   */
  getMatchCount(connectionId: string, folderPath: string): number {
    let total = 0;
    for (const filter of this.activeFilters.values()) {
      if (filter.connectionId === connectionId) {
        total += filter.matchCounts.get(folderPath) || 0;
      }
    }
    return total;
  }

  /**
   * Check if a file should be shown when filename filter(s) are active.
   * In 'files' mode: non-matching files are hidden, all folders shown (grayed if empty).
   * In 'folders'/'both' modes: nothing hidden, non-matching items grayed out instead.
   */
  private matchesFilenameFilter(connectionId: string, file: IRemoteFile): boolean {
    for (const filter of this.activeFilters.values()) {
      if (filter.connectionId !== connectionId) continue;
      if (!file.path.startsWith(filter.basePath)) continue;

      // Only 'files' mode hides non-matching files; folders/both modes gray out instead
      if (filter.filterMode === 'files') {
        if (file.isDirectory) continue; // Directories always shown in files mode
        if (!filter.highlightedPaths.has(file.path) && !this.shouldHighlightByFilter(filter, file)) {
          return false; // Hide non-matching file
        }
      }
      // 'folders' and 'both' modes: never hide, always show (grayed out via isDimmedByFilter)
    }
    return true;
  }

  /**
   * Check if any filename filter is active
   */
  hasFilenameFilter(): boolean {
    return this.activeFilters.size > 0;
  }

  /**
   * Check if a specific folder is an active filter target
   */
  isFilteredFolder(connectionId: string, folderPath: string): boolean {
    return this.activeFilters.has(`${connectionId}:${folderPath}`);
  }

  /**
   * Check if a file or folder should be dimmed (grayed out) when filename filter is active.
   * An item is dimmed if it's under a filter base path but NOT in highlightedPaths
   * AND its name doesn't match the filter pattern.
   * For files: name match check is skipped in 'folders' mode (files can't match a folder filter).
   */
  isEmptyAfterFilter(connectionId: string, itemPath: string, isDirectory: boolean = true): boolean {
    for (const filter of this.activeFilters.values()) {
      if (filter.connectionId !== connectionId) continue;
      if (!itemPath.startsWith(filter.basePath)) continue;
      // Don't gray out the base path itself (gets blue badge)
      if (itemPath === filter.basePath) continue;

      // Item is in highlighted paths → has matching descendants or is itself a match
      if (filter.highlightedPaths.has(itemPath)) continue;

      // Check if item name matches the pattern to avoid graying items that visually match.
      // Directories: always check (a folder named "src" shouldn't be grayed when filtering for "src")
      // Files: only check if the filter mode includes files ('files' or 'both'),
      //   because in 'folders' mode a file named "src" is NOT a match.
      if (isDirectory || filter.filterMode !== 'folders') {
        const itemName = path.posix.basename(itemPath).toLowerCase();
        if (this.nameMatchesPattern(itemName, filter.pattern)) continue;
      }

      return true; // Dimmed for this filter
    }
    return false;
  }

  /**
   * Get all active filename filter states for decoration provider synchronization.
   */
  getFilenameFilterState(): Array<{ highlightedPaths: Set<string>; basePath: string; connectionId: string }> {
    return Array.from(this.activeFilters.values()).map(f => ({
      highlightedPaths: f.highlightedPaths,
      basePath: f.basePath,
      connectionId: f.connectionId,
    }));
  }

  /**
   * Get filter pattern for a specific folder
   */
  getFilenameFilterPattern(connectionId?: string, basePath?: string): string {
    if (connectionId && basePath) {
      return this.activeFilters.get(`${connectionId}:${basePath}`)?.pattern || '';
    }
    // Return first active filter pattern (backwards compat)
    const first = this.activeFilters.values().next().value;
    return first?.pattern || '';
  }

  /**
   * Get the base path for a filename filter
   */
  getFilenameFilterBasePath(): string {
    const first = this.activeFilters.values().next().value;
    return first?.basePath || '';
  }

  /**
   * Track when a folder is expanded
   * Called from extension.ts via onDidExpandElement
   */
  trackExpand(item: TreeItem): void {
    if (item instanceof FileTreeItem && item.file.isDirectory) {
      const key = `${item.connection.id}:${item.file.path}`;
      this.expandedFolders.add(key);
    } else if (item instanceof ConnectionTreeItem) {
      const key = `connection:${item.connection.id}`;
      this.expandedFolders.add(key);
    }
  }

  /**
   * Track when a folder is collapsed
   * Called from extension.ts via onDidCollapseElement
   */
  trackCollapse(item: TreeItem): void {
    if (item instanceof FileTreeItem && item.file.isDirectory) {
      const key = `${item.connection.id}:${item.file.path}`;
      this.expandedFolders.delete(key);
    } else if (item instanceof ConnectionTreeItem) {
      // Only remove the connection-level key, preserve sub-folder expansion state
      // so re-expanding the connection restores subdirectory expansion.
      // Full cleanup happens in clearExpansionState() on disconnect.
      const connKey = `connection:${item.connection.id}`;
      this.expandedFolders.delete(connKey);
    }
  }

  /**
   * Check if a folder should be in expanded state
   */
  isExpanded(connectionId: string, folderPath: string): boolean {
    const key = `${connectionId}:${folderPath}`;
    return this.expandedFolders.has(key);
  }

  /**
   * Clear expansion state for a connection (called on disconnect)
   */
  clearExpansionState(connectionId?: string): void {
    if (connectionId) {
      const prefix = `${connectionId}:`;
      const connKey = `connection:${connectionId}`;
      for (const key of Array.from(this.expandedFolders)) {
        if (key.startsWith(prefix) || key === connKey) {
          this.expandedFolders.delete(key);
        }
      }
      // Also clear the connection tree item reference
      this.connectionTreeItemRefs.delete(connectionId);
    } else {
      this.expandedFolders.clear();
      this.connectionTreeItemRefs.clear();
    }
  }

  /**
   * Dispose of resources
   */
  dispose(): void {
    this.stopAutoRefresh();
    this.configChangeListener.dispose();
    this._onDidChangeTreeData.dispose();
    this.loadingStatusBar.dispose();
    this.directoryCache.clear();
    this.activeLoads.clear();
    this.preloadQueue.clear();
    this.loadingItems.clear();
    this.failedLoads.clear();
    this.pendingDirectoryRefreshes.clear();
    this.expandedFolders.clear();
    this.connectionTreeItemRefs.clear();
    this.resolvedHomePaths.clear();

    // Clear debounce timer
    if (this.connectionChangeDebounceTimer) {
      clearTimeout(this.connectionChangeDebounceTimer);
      this.connectionChangeDebounceTimer = null;
    }

    // Cancel any running deep filter
    if (this.deepFilterAbortController) {
      this.deepFilterAbortController.abort();
    }
    this.deepFilterResults.clear();
    this.activeFilters.clear();
  }
}

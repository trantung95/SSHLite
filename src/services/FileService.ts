import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { isUtf8 } from 'buffer';
import { TextDecoder } from 'util';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { IRemoteFile } from '../types';
import { AuditService } from './AuditService';
import { FolderHistoryService } from './FolderHistoryService';
import { ProgressiveDownloadManager } from './ProgressiveDownloadManager';
import { PriorityQueueService, PreloadPriority } from './PriorityQueueService';
import { ActivityService } from './ActivityService';
import { CommandGuard } from './CommandGuard';
import { CredentialService } from './CredentialService';
import { UploadService } from './UploadService';
import { formatFileSize, normalizeLocalPath } from '../utils/helpers';
import { isLikelyBinary, isImageFile, DEFAULT_PROGRESSIVE_CONFIG } from '../types/progressive';
import { registerTabLabel, buildLocalTempPath, buildAuxTempFileName } from '../utils/connectionPrefix';
import { infoLog, diagLog } from '../utils/diagnosticLog';
import { describeHostId } from '../utils/hostId';
import { unlinked } from '../utils/notificationText';
import { assertCapability, hasCapability } from '../utils/capabilityGuard';
import { quoteForAnyShell } from '../utils/remoteShell';
import { isWindowsServer, normalizeTypedPath, windowsNameProblem, windowsPathProblem, withServerCase } from '../utils/windowsServer';
import {
  backUpOnWindows, clearWindowsBackups, copyOnWindows, deleteOnWindows, deleteWindowsBackup, hashStartOnWindows, isWindowsDrive,
  listWindowsBackups, moveOnWindows, restoreOnWindows, WINDOWS_BACKUP_FOLDER, windowsProperties,
} from './windowsFiles';

/**
 * Large file size threshold (100MB default)
 */
const DEFAULT_LARGE_FILE_THRESHOLD = 100 * 1024 * 1024;

/** A file only root may read is checked less often: the server logs every use of sudo. */
const SUDO_REFRESH_INTERVAL_MS = 10_000;

/** A read of the server during a refresh, and how to do it through sudo when it is refused. */
type RefreshRead = <T>(plain: () => Promise<T>, sudo: (password: string) => Promise<T>) => Promise<T>;

/**
 * Images at or above this size show a progress notification while
 * downloading (issue #12). Below it the download is silent.
 */
const IMAGE_PROGRESS_THRESHOLD = 1 * 1024 * 1024;

/**
 * Default smart refresh threshold (500KB)
 * Files larger than this use tail-based incremental refresh when they grow
 */
const DEFAULT_SMART_REFRESH_THRESHOLD = 500 * 1024;

/**
 * Mapping from local temp file to remote file info
 */
export interface FileMapping {
  connectionId: string;
  remotePath: string;
  localPath: string;
  lastSyncTime: number;
  lastRemoteModTime?: number;
  lastRemoteSize?: number; // Track file size for smart refresh optimization
  lastStatSize?: number; // Size the server reported for that content: another one for an FTP link, or a file in /sys
  originalContent?: string; // For diff tracking
  serverBackupPath?: string; // Path to backup on remote server
  remoteFile?: IRemoteFile; // Full remote file info for display (optional for preload)
  connection?: SSHConnection; // Connection for display info (optional for preload)
}

/**
 * Server-side backup folder. Each server account has its own, "<this>-<user id>", because
 * /tmp is shared. Versions up to 1.0.7 kept the backups of all accounts in the folder
 * without a user id: what the account has there is still listed, restored and cleared.
 */
const SERVER_BACKUP_FOLDER = '/tmp/.ssh-lite-backups';
const SERVER_BACKUP_INDEX = '.ssh-lite-index';
const BACKUP_TIME = '_(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z)';
const BACKUP_TIME_GLOB = '_????-??-??T??-??-??-???Z';

/**
 * Start of every script that writes a backup: $d is the account's private folder. Another
 * account may have made something of that name first, so only a real folder (not a link)
 * that belongs to this account is used. Owner and type come from one `ls`.
 */
const PRIVATE_BACKUP_FOLDER_SH =
  `umask 077; u=$(id -u) || exit 1; d=${SERVER_BACKUP_FOLDER}-$u; mkdir "$d" 2>/dev/null; ` +
  'mine() { l=$(ls -ldn "$1" 2>/dev/null) || return 1; case $l in d*) ;; *) return 1;; esac; set -- $l; [ "$3" = "$u" ]; }; ' +
  'if ! mine "$d" || ! chmod 700 "$d"; then echo "$d is not a private folder of this account" >&2; exit 1; fi; ';

/** A backup in one of the server folders of an account. */
interface ServerBackup {
  name: string;
  path: string;
  timestamp: Date;
  size: number;
  isDirectory: boolean;
  /** Where the file or folder was; unknown when no record was kept. */
  originalPath?: string;
  /** Permissions of the original file, for example "755": the backup itself is private. */
  mode?: string;
}

/**
 * Backup entry for file revert
 */
interface BackupEntry {
  connectionId: string;
  remotePath: string;
  content: string;
  timestamp: number;
  hostName: string;
}

/** What is known about a temp file, in a file next to it: shared by all windows and later sessions. */
interface TempFileRecord {
  remotePath: string;
  connectionId: string;
  lastAccess: number;
  /** Hash of the local file when it last had the same text as the server. Missing for files of version 1.0.7 and before. */
  synced?: string;
}

/** What openRemoteFile() puts in a file until its text arrives; left behind when VS Code stops then. */
const LOADING_PLACEHOLDER = /^\/\/ Loading [^\r\n]*\.\.\.\r?\n\/\/ Size: [^\r\n]*\r?\n\/\/ Please wait\.\.\.$/;
/** What early versions put there when the download failed. */
const FAILED_PLACEHOLDER = /^\/\/ Failed to download [^\r\n]*\r?\n\/\/ Error: [\s\S]*\n\/\/ ?\r?\n\/\/ Close this tab and try again\.$/;

/** The image format that is text: it opens in the image viewer, and can be edited in the text editor. */
const isSvgFile = (fileName: string): boolean => /\.svg$/i.test(fileName);

/** The editor does not count a UTF-8 byte order mark as text, but saved it when the file has one: the server gets it too. */
function withByteOrderMark(localPath: string, text: string): string {
  const start = Buffer.alloc(3);
  try {
    const file = fs.openSync(localPath, 'r');
    try {
      fs.readSync(file, start, 0, 3, 0);
    } finally {
      fs.closeSync(file);
    }
  } catch {
    return text; // no local copy
  }
  return start.toString('utf-8') === '\uFEFF' && !text.startsWith('\uFEFF') ? `\uFEFF${text}` : text;
}

/** Encodings an editor may have saved a file in ("files.encoding"), UTF-8 first. */
const FILE_ENCODINGS = [
  'utf-8', 'utf-16le', 'utf-16be', 'windows-1252', 'windows-1250', 'windows-1251', 'windows-1253', 'windows-1254',
  'windows-1255', 'windows-1256', 'windows-1257', 'windows-1258', 'windows-874', 'iso-8859-2', 'iso-8859-3',
  'iso-8859-4', 'iso-8859-5', 'iso-8859-6', 'iso-8859-7', 'iso-8859-8', 'iso-8859-10', 'iso-8859-13', 'iso-8859-14',
  'iso-8859-15', 'iso-8859-16', 'koi8-r', 'koi8-u', 'macintosh', 'ibm866', 'shift_jis', 'euc-jp', 'euc-kr', 'gb18030', 'big5',
];

/** True when these bytes are the text in some encoding. A byte order mark and the kind of line endings do not count. */
function isTextOf(bytes: Buffer, text: string): boolean {
  const plain = (t: string): string => t.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const wanted = plain(text);
  if (!bytes.includes(0)) {
    try {
      // Text that is valid UTF-8 is nothing else, and trying the others takes seconds for a large log
      return plain(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) === wanted;
    } catch {
      // Not UTF-8
    }
  }
  return FILE_ENCODINGS.some((encoding) => {
    try {
      return plain(new TextDecoder(encoding, { fatal: true }).decode(bytes)) === wanted;
    } catch {
      return false; // not this encoding, or not known to this version of VS Code
    }
  });
}

/** Repeat a file operation that fails while another window or a virus scanner has the file open. */
function retryBriefly<T>(operation: () => T, attempts: number): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (attempt >= attempts) { throw error; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // 10 ms
    }
  }
}

/** `mv` failed after it started: source and destination may both exist now. */
class PartialMoveError extends Error {}

/**
 * Service for file operations and auto-sync
 */
export class FileService {
  private static _instance: FileService;

  private tempDir: string;
  private backupDir: string;
  private fileMappings: Map<string, FileMapping> = new Map(); // localPath -> mapping
  private saveListenerDisposable: vscode.Disposable | null = null;
  private configChangeListener: vscode.Disposable | null = null;
  private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private globalRefreshTimer: NodeJS.Timeout | null = null;
  private globalRefreshRunning: boolean = false; // Prevent concurrent global refresh cycles
  private refreshingConnections: Set<string> = new Set(); // Track which connections are currently refreshing
  private auditService: AuditService;
  private folderHistoryService: FolderHistoryService;
  private skipNextSave: Set<string> = new Set(); // Paths to skip upload on next save
  private imageZoomHintShown = false; // Issue #12: show the zoom-out hint once per session
  private activeDownloads: Map<string, { connectionId: string; remotePath: string }> = new Map(); // Track paths currently being downloaded
  private pendingUploads: Map<string, { timer: NodeJS.Timeout; uploadFn: () => Promise<void> }> = new Map(); // Pending debounced uploads
  private pendingUploadPromises: Map<string, Promise<void>> = new Map(); // In-flight upload promises

  private autoCleanupTimer: NodeJS.Timeout | null = null;

  // Backup storage for file revert (connectionId:remotePath -> BackupEntry[])
  private backupHistory: Map<string, BackupEntry[]> = new Map();
  private readonly MAX_BACKUPS_PER_FILE = 10;

  // Lock for file operations to prevent concurrent access
  private fileOperationLocks: Map<string, Promise<void>> = new Map();
  /** Remote paths being moved right now; saves below them wait for `done`. */
  private activeMoves: Set<{ connectionId: string; path: string; done: Promise<void> }> = new Set();

  // Priority queue service for file preloading
  private priorityQueue: PriorityQueueService;

  // Command guard for activity tracking (man in the middle)
  private commandGuard: CommandGuard;

  // File watcher state - now tracks ALL open SSH files, not just the active one
  private currentWatchedFile: { localPath: string; remotePath: string; connectionId: string } | null = null;
  private currentWatchActivityId: string | null = null; // Activity tracking for file monitoring
  private openSshFiles: Set<string> = new Set(); // Set of remotePath values for files open in tabs
  private fileChangeSubscriptions: Map<string, vscode.Disposable> = new Map(); // connectionId -> subscription
  private focusedFilePollTimer: NodeJS.Timeout | null = null; // Fast polling for focused file when no native watch
  private usingNativeWatch: boolean = false; // Track if native watch is active
  private watchHeartbeatTimer: NodeJS.Timeout | null = null; // Heartbeat timer to check connection health
  private lastWatchActivity: number = 0; // Timestamp of last watch activity
  private readonly WATCH_HEARTBEAT_INTERVAL_MS = 15000; // Check every 15 seconds (LITE compliant)
  private readonly WATCH_TIMEOUT_MS = 10000; // Clear highlight after 10 seconds of no activity
  private watchVisibilitySubscription: vscode.Disposable | null = null; // onDidChangeVisibleTextEditors subscription used to gate poll-based watch
  private pollPaused: boolean = false; // True when poll-based watch is paused because the watched file isn't visible

  // Remember the last local folder used for upload dialogs
  private lastUploadUri: vscode.Uri | undefined;

  // Event emitter for watched file changes (used by tree view for live-update indicators)
  // Now emits the full set of open file paths instead of just one file
  private readonly _onWatchedFileChanged = new vscode.EventEmitter<{ localPath: string; remotePath: string; connectionId: string } | null>();
  public readonly onWatchedFileChanged = this._onWatchedFileChanged.event;

  // Event emitter for open files set changes (for tree view eye icon)
  private readonly _onOpenFilesChanged = new vscode.EventEmitter<Set<string>>();
  public readonly onOpenFilesChanged = this._onOpenFilesChanged.event;

  // Track files currently being refreshed/loaded (for spinner indicators)
  private filesLoading: Set<string> = new Set(); // Set of remotePath values
  private readonly _onFileLoadingChanged = new vscode.EventEmitter<{ remotePath: string; isLoading: boolean }>();
  public readonly onFileLoadingChanged = this._onFileLoadingChanged.event;

  // Track file mapping changes for live-refresh tab decorations
  private readonly _onFileMappingsChanged = new vscode.EventEmitter<void>();
  public readonly onFileMappingsChanged = this._onFileMappingsChanged.event;

  // Track upload state for tab decorations (uploading badge, failed badge)
  private uploadingFiles: Set<string> = new Set(); // localPath values currently uploading
  private sudoRefreshes: WeakMap<FileMapping, number> = new WeakMap(); // when a refresh last needed sudo
  private failedUploadFiles: Set<string> = new Set(); // localPath values that failed last upload
  private rootSaves: Map<string, { running: number; earlierUpload?: () => Promise<void> }> = new Map(); // see saveAsRootCommand()
  private keptEditNotices: Set<string> = new Set(); // localPath values the user was told about, see offerServerVersion()
  private deniedSaves: Map<string, { text: string }> = new Map(); // localPath -> latest text refused by permission, see offerSudoSave()
  private readonly _onUploadStateChanged = new vscode.EventEmitter<void>();
  public readonly onUploadStateChanged = this._onUploadStateChanged.event;

  // Track upload spinner disposables to dismiss them on completion
  private uploadSpinners: Map<string, vscode.Disposable> = new Map();

  // Extra cleanup callbacks invoked alongside the hourly temp-file cleanup so
  // other features (e.g. HousekeepingService) can ride the existing timer
  // instead of starting a new polling loop.
  private readonly cleanupHooks: Array<() => void> = [];

  private constructor() {
    // Normalize temp dir path so Map<localPath> lookups match document.uri.fsPath.
    // On Windows, os.tmpdir() returns uppercase drive letter (C:\...) but VS Code
    // lowercases it (c:\...). normalizeLocalPath handles this cross-platform.
    this.tempDir = normalizeLocalPath(path.join(os.tmpdir(), 'ssh-lite'));
    this.backupDir = path.join(this.tempDir, 'backups');
    this.ensureTempDir();
    this.ensureBackupDir();
    this.setupSaveListener();
    this.setupConfigListener();
    this.setupFocusedFileWatcher();
    this.setupOpenFilesTracker();
    this.auditService = AuditService.getInstance();
    this.folderHistoryService = FolderHistoryService.getInstance();
    this.priorityQueue = PriorityQueueService.getInstance();
    this.commandGuard = CommandGuard.getInstance();
    this.startGlobalRefreshTimer();
    this.startAutoCleanupTimer();
  }

  /**
   * Setup tracker for all open SSH files in editor tabs
   * This tracks which files should show the "eye" icon in the tree
   */
  private setupOpenFilesTracker(): void {
    // Scan initial open tabs
    this.updateOpenFilesSet();

    // Listen for tab changes
    vscode.window.tabGroups.onDidChangeTabs(() => {
      this.updateOpenFilesSet();
    });

    // Also update when documents are closed
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const localPath = normalizeLocalPath(doc.uri.fsPath);
      const mapping = this.fileMappings.get(localPath);
      if (mapping) {
        // Flush any pending upload immediately so edits aren't lost
        // (fire-and-forget: the promise is tracked in pendingUploadPromises
        // and awaited by openRemoteFile if the file is reopened)
        this.flushPendingUpload(localPath).catch(() => undefined); // reported where it was started

        // Re-scan to update the set
        this.updateOpenFilesSet();
      }
    });
  }

  /**
   * Scan all open editor tabs and update the set of open SSH files
   */
  private updateOpenFilesSet(): void {
    const previousSize = this.openSshFiles.size;
    const previousFiles = new Set(this.openSshFiles);
    this.openSshFiles.clear();

    // Scan all tab groups for open SSH files
    for (const tabGroup of vscode.window.tabGroups.all) {
      for (const tab of tabGroup.tabs) {
        // Check if tab has a text document input
        if (tab.input && typeof tab.input === 'object' && 'uri' in tab.input) {
          const uri = (tab.input as { uri: vscode.Uri }).uri;
          const localPath = normalizeLocalPath(uri.fsPath);
          const mapping = this.fileMappings.get(localPath);
          if (mapping) {
            this.openSshFiles.add(mapping.remotePath);
          }
        }
      }
    }

    // Fire event if the set changed
    const setsEqual = previousSize === this.openSshFiles.size &&
      [...previousFiles].every(f => this.openSshFiles.has(f));

    if (!setsEqual) {
      this._onOpenFilesChanged.fire(new Set(this.openSshFiles));
    }
  }

  /**
   * Check if a file is currently open in an editor tab
   */
  isFileOpenInTab(remotePath: string): boolean {
    return this.openSshFiles.has(remotePath);
  }

  /**
   * Get all open SSH file paths
   */
  getOpenSshFiles(): Set<string> {
    return new Set(this.openSshFiles);
  }

  /**
   * Listen for configuration changes to restart refresh timer
   */
  private setupConfigListener(): void {
    this.configChangeListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sshLite.fileRefreshIntervalSeconds')) {
        this.restartGlobalRefreshTimer();
      }
      if (e.affectsConfiguration('sshLite.tempFileRetentionHours')) {
        this.restartAutoCleanupTimer();
      }
    });
  }

  /**
   * Setup file watcher for focused file (auto-watch the currently active SSH file)
   */
  private setupFocusedFileWatcher(): void {
    // Watch for active editor changes to update file watcher
    vscode.window.onDidChangeActiveTextEditor(async (editor) => {
      if (!editor) {
        await this.stopCurrentFileWatch();
        return;
      }

      const localPath = normalizeLocalPath(editor.document.uri.fsPath);
      const mapping = this.fileMappings.get(localPath);

      if (!mapping) {
        // Not an SSH file - stop watching
        await this.stopCurrentFileWatch();
        return;
      }

      // If already watching this file, do nothing
      if (this.currentWatchedFile?.localPath === localPath) {
        return;
      }

      // Stop watching previous file
      await this.stopCurrentFileWatch();

      // Start watching new file
      await this.startFileWatch(localPath, mapping);
    });
  }

  /**
   * Start watching a file for real-time updates
   */
  private async startFileWatch(localPath: string, mapping: FileMapping): Promise<void> {
    const connectionManager = ConnectionManager.getInstance();
    const connection = connectionManager.getConnection(mapping.connectionId);

    if (!connection) {
      return;
    }

    // Stop any existing poll timer
    this.stopFocusedFilePollTimer();

    // Set current watched file
    this.currentWatchedFile = {
      localPath,
      remotePath: mapping.remotePath,
      connectionId: mapping.connectionId,
    };

    // Fire event for UI updates (tree highlighting)
    this._onWatchedFileChanged.fire(this.currentWatchedFile);

    // Start activity tracking for file monitoring
    const activityService = ActivityService.getInstance();
    this.currentWatchActivityId = activityService.startActivity(
      'monitor',
      connection.id,
      connection.host.name,
      `Watch: ${path.basename(mapping.remotePath)}`,
      { detail: mapping.remotePath, cancellable: false }
    );

    // Try to start native file watcher. Native (inotify/fswatch) watching needs a
    // shell, so FTP connections skip it and fall through to the polling path below.
    const watchStarted = connection.capabilities.supportsNativeWatch
      ? await connection.watchFile(mapping.remotePath)
      : false;

    // Start heartbeat to monitor connection health
    this.startWatchHeartbeat();

    if (watchStarted) {
      this.usingNativeWatch = true;

      // Subscribe to file change events if not already subscribed
      if (!this.fileChangeSubscriptions.has(connection.id)) {
        const subscription = connection.onFileChange(async (event) => {
          // Only process if this is the file we're watching
          if (this.currentWatchedFile?.remotePath === event.remotePath) {
            // Update activity timestamp on file change event
            this.updateWatchActivity();
            await this.handleFileChangeEvent(event);
          }
        });
        this.fileChangeSubscriptions.set(connection.id, subscription);
      }

      vscode.window.setStatusBarMessage(`$(eye) Watching ${path.basename(mapping.remotePath)} (native)`, 2000);
    } else {
      // No native watch - use fast polling for focused file (1 second interval).
      // Polling is visibility-gated: when the watched file isn't in any visible
      // editor, the timer is suspended. Without this, the poller keeps issuing
      // 1Hz `connection.stat` calls — and historically full readFile calls,
      // before the size+mtime fast-path — on a file the user isn't even looking
      // at, which is wasteful on its own and contributed to the click-during-
      // search crash described in the changelog.
      this.usingNativeWatch = false;
      this.subscribeWatchVisibility();
      if (this.isWatchedFileVisible()) {
        this.pollPaused = false;
        this.startFocusedFilePollTimer();
        vscode.window.setStatusBarMessage(`$(eye) Watching ${path.basename(mapping.remotePath)} (polling)`, 2000);
      } else {
        // File got watched while not visible (rare — usually startFileWatch
        // runs right after showTextDocument). Start paused; the visibility
        // listener will boot the poller when the editor becomes visible.
        this.pollPaused = true;
        vscode.window.setStatusBarMessage(`$(eye) Watching ${path.basename(mapping.remotePath)} (polling, paused)`, 2000);
      }
    }
  }

  /**
   * True when the currently watched file's local path appears in any visible
   * editor (active or split-view). False when the user has tabbed away.
   */
  private isWatchedFileVisible(): boolean {
    if (!this.currentWatchedFile) return false;
    const watched = this.currentWatchedFile.localPath;
    return vscode.window.visibleTextEditors.some(
      (e) => e.document.uri.fsPath === watched
    );
  }

  /**
   * Subscribe to visibility changes so poll-based watch pauses/resumes with
   * the editor's visibility. Idempotent — only one subscription at a time.
   */
  private subscribeWatchVisibility(): void {
    if (this.watchVisibilitySubscription) return;
    this.watchVisibilitySubscription = vscode.window.onDidChangeVisibleTextEditors(() => {
      this.handleWatchVisibilityChange();
    });
  }

  /**
   * Apply the visibility -> poll-timer transition. Called on every visibility
   * change. When the watched file becomes hidden, stop the timer. When it
   * becomes visible again after being hidden, fire one immediate refresh
   * (to catch anything that landed during the pause) and resume the timer.
   */
  private handleWatchVisibilityChange(): void {
    if (!this.currentWatchedFile || this.usingNativeWatch) return; // Only gates the poll path
    const visible = this.isWatchedFileVisible();
    if (!visible && !this.pollPaused) {
      // Just became hidden — pause.
      this.stopFocusedFilePollTimer();
      this.pollPaused = true;
    } else if (visible && this.pollPaused) {
      // Just became visible — refresh once, then resume.
      this.pollPaused = false;
      const mapping = this.fileMappings.get(this.currentWatchedFile.localPath);
      if (mapping) {
        // Fire-and-forget — refreshSingleFile catches its own errors.
        this.refreshSingleFile(this.currentWatchedFile.localPath, mapping, true)
          .then(() => this.updateWatchActivity())
          .catch(() => { /* heartbeat handles fatal connection loss */ });
      }
      this.startFocusedFilePollTimer();
    }
  }

  /**
   * Start fast polling timer for focused file (when native watch not available)
   */
  private startFocusedFilePollTimer(): void {
    this.stopFocusedFilePollTimer();

    // Poll every 1 second for focused file
    this.focusedFilePollTimer = setInterval(async () => {
      if (!this.currentWatchedFile) {
        return;
      }

      const mapping = this.fileMappings.get(this.currentWatchedFile.localPath);
      if (mapping) {
        try {
          await this.refreshSingleFile(this.currentWatchedFile.localPath, mapping, true);
          // Update activity timestamp on successful poll
          this.updateWatchActivity();
        } catch {
          // Poll failed - heartbeat will handle clearing the watched state
        }
      }
    }, 1000);
  }

  /**
   * Stop focused file poll timer
   */
  private stopFocusedFilePollTimer(): void {
    if (this.focusedFilePollTimer) {
      clearInterval(this.focusedFilePollTimer);
      this.focusedFilePollTimer = null;
    }
  }

  /**
   * Start heartbeat timer to check connection health for file watching
   * If connection is lost or no activity for a while, clear the watched state
   */
  private startWatchHeartbeat(): void {
    this.stopWatchHeartbeat();
    this.lastWatchActivity = Date.now();

    this.watchHeartbeatTimer = setInterval(() => {
      if (!this.currentWatchedFile) {
        this.stopWatchHeartbeat();
        return;
      }

      const connectionManager = ConnectionManager.getInstance();
      const connection = connectionManager.getConnection(this.currentWatchedFile.connectionId);

      // Check if connection is still valid
      if (!connection) {
        // Connection lost - fail activity tracking
        if (this.currentWatchActivityId) {
          const activityService = ActivityService.getInstance();
          activityService.failActivity(this.currentWatchActivityId, 'Connection lost');
          this.currentWatchActivityId = null;
        }
        // Clear watched state and dispose stale file change subscriptions
        this.currentWatchedFile = null;
        this.usingNativeWatch = false;
        this._onWatchedFileChanged.fire(null);
        this.stopWatchHeartbeat();
        this.stopFocusedFilePollTimer();
        for (const [id, sub] of this.fileChangeSubscriptions) {
          sub.dispose();
        }
        this.fileChangeSubscriptions.clear();
        return;
      }

      // Check if we've exceeded timeout without activity (for native watch only)
      // For polling mode, the poll itself is the activity
      if (this.usingNativeWatch) {
        const timeSinceActivity = Date.now() - this.lastWatchActivity;
        if (timeSinceActivity > this.WATCH_TIMEOUT_MS) {
          // No activity for too long - connection might be stale
          // Try to ping the connection with a simple stat
          connection.stat(this.currentWatchedFile.remotePath).then(() => {
            // Connection still works, update activity
            this.updateWatchActivity();
          }).catch(() => {
            // Connection failed - fail activity tracking
            if (this.currentWatchActivityId) {
              const activityService = ActivityService.getInstance();
              activityService.failActivity(this.currentWatchActivityId, 'Connection timeout');
              this.currentWatchActivityId = null;
            }
            // Clear watched state
            this.currentWatchedFile = null;
            this.usingNativeWatch = false;
            this._onWatchedFileChanged.fire(null);
            this.stopWatchHeartbeat();
          });
        }
      }
    }, this.WATCH_HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Stop heartbeat timer
   */
  private stopWatchHeartbeat(): void {
    if (this.watchHeartbeatTimer) {
      clearInterval(this.watchHeartbeatTimer);
      this.watchHeartbeatTimer = null;
    }
  }

  /**
   * Update last watch activity timestamp (called when file events are received or polls succeed)
   */
  private updateWatchActivity(): void {
    this.lastWatchActivity = Date.now();
  }

  /**
   * Stop watching the current file
   */
  private async stopCurrentFileWatch(): Promise<void> {
    // Stop poll timer and heartbeat
    this.stopFocusedFilePollTimer();
    this.stopWatchHeartbeat();
    // Drop the visibility subscription so we don't keep firing handlers after
    // we've torn the rest of the watch state down.
    if (this.watchVisibilitySubscription) {
      this.watchVisibilitySubscription.dispose();
      this.watchVisibilitySubscription = null;
    }
    this.pollPaused = false;

    if (!this.currentWatchedFile) {
      return;
    }

    const connectionManager = ConnectionManager.getInstance();
    const connection = connectionManager.getConnection(this.currentWatchedFile.connectionId);

    if (connection && this.usingNativeWatch) {
      await connection.unwatchFile(this.currentWatchedFile.remotePath);
    }

    // Complete activity tracking for file monitoring
    if (this.currentWatchActivityId) {
      const activityService = ActivityService.getInstance();
      activityService.completeActivity(this.currentWatchActivityId, 'Stopped');
      this.currentWatchActivityId = null;
    }

    this.currentWatchedFile = null;
    this.usingNativeWatch = false;

    // Fire event for UI updates (remove tree highlighting)
    this._onWatchedFileChanged.fire(null);
  }

  /**
   * Handle file change event from watcher - refresh the file immediately
   */
  private async handleFileChangeEvent(event: { remotePath: string; event: 'modify' | 'delete' | 'create' }): Promise<void> {
    if (event.event === 'delete') {
      vscode.window.showWarningMessage(unlinked(`File "${path.basename(event.remotePath)}" was deleted on server`));
      return;
    }

    // Find local path for this remote file
    const localPath = this.currentWatchedFile?.localPath;
    if (!localPath) {
      return;
    }

    const mapping = this.fileMappings.get(localPath);
    if (!mapping) {
      return;
    }

    // Debounce rapid changes (e.g., log files being written to quickly)
    const debounceKey = `watch:${localPath}`;
    const existingTimer = this.debounceTimers.get(debounceKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    this.debounceTimers.set(debounceKey, setTimeout(async () => {
      this.debounceTimers.delete(debounceKey);

      // Refresh the file — skips automatically if document is dirty (user editing)
      // Resumes on next event after document becomes clean (upload success or Ctrl+Z)
      await this.refreshSingleFile(localPath, mapping, true);

      vscode.window.setStatusBarMessage(`$(zap) File updated (real-time watch)`, 1500);
    }, 100)); // 100ms debounce for rapid changes
  }

  /**
   * Start auto-cleanup timer for old temp files
   */
  private startAutoCleanupTimer(): void {
    const config = vscode.workspace.getConfiguration('sshLite');
    const retentionHours = config.get<number>('tempFileRetentionHours', 0);

    if (retentionHours <= 0) {
      return; // Disabled
    }

    // Run cleanup every hour
    this.autoCleanupTimer = setInterval(() => {
      this.cleanupOldTempFiles();
      this.runCleanupHooks();
    }, 60 * 60 * 1000); // 1 hour

    // Also run immediately on startup
    this.cleanupOldTempFiles();
    this.runCleanupHooks();
  }

  /**
   * Register a callback invoked alongside the hourly temp-file cleanup. Lets
   * other features piggy-back on this timer rather than start their own.
   */
  registerCleanupHook(cb: () => void): void {
    this.cleanupHooks.push(cb);
  }

  private runCleanupHooks(): void {
    for (const hook of this.cleanupHooks) {
      try {
        hook();
      } catch {
        /* a failing hook must not break temp-file cleanup */
      }
    }
  }

  /**
   * Stop auto-cleanup timer
   */
  private stopAutoCleanupTimer(): void {
    if (this.autoCleanupTimer) {
      clearInterval(this.autoCleanupTimer);
      this.autoCleanupTimer = null;
    }
  }

  /**
   * Restart auto-cleanup timer (when config changes)
   */
  private restartAutoCleanupTimer(): void {
    this.stopAutoCleanupTimer();
    this.startAutoCleanupTimer();
  }

  /**
   * Clean up temp files older than retention period
   */
  cleanupOldTempFiles(connectionId?: string): number {
    const config = vscode.workspace.getConfiguration('sshLite');
    const retentionHours = config.get<number>('tempFileRetentionHours', 24);

    if (retentionHours <= 0) {
      return 0; // Cleanup disabled
    }

    const now = Date.now();
    const maxAge = retentionHours * 60 * 60 * 1000; // Convert hours to milliseconds
    const open = this.openLocalPaths();
    let cleanedCount = 0;

    // Clean files in our mappings
    // Create snapshot to avoid concurrent modification during iteration
    const mappingsSnapshot = Array.from(this.fileMappings.entries());
    for (const [localPath, mapping] of mappingsSnapshot) {
      // Skip if filtering by connection and this doesn't match
      if (connectionId && mapping.connectionId !== connectionId) {
        continue;
      }

      const fileAge = now - mapping.lastSyncTime;
      if (fileAge > maxAge) {
        if (open.has(localPath) || this.keepsUnsavedEdit(localPath)) {
          continue;
        }

        // Clear any pending upload timer
        const pending = this.pendingUploads.get(localPath);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingUploads.delete(localPath);
        }

        // Delete the temp file
        try {
          if (fs.existsSync(localPath)) {
            fs.unlinkSync(localPath);
            cleanedCount++;
          }
        } catch {
          // Ignore errors during cleanup
        }
        this.fileMappings.delete(localPath);
      }
    }

    // Also clean orphan files in temp directory that aren't in our mappings
    // Handle both flat files and connection subdirectories
    try {
      const entries = fs.readdirSync(this.tempDir, { withFileTypes: true });
      for (const entry of entries) {
        const entryPath = path.join(this.tempDir, entry.name);

        if (entry.isDirectory() && entry.name !== 'backups') {
          // Connection subdirectory. It now contains per-remote-folder
          // subdirectories (connHash/dirHash/file), so recurse to clean stale
          // files at any depth and prune directories that become empty.
          cleanedCount += this.cleanupOrphansRecursive(entryPath, now, maxAge, open);
          try {
            if (fs.readdirSync(entryPath).length === 0) {
              fs.rmdirSync(entryPath);
            }
          } catch {
            // Ignore errors
          }
        } else if (entry.isFile()) {
          // Legacy flat file (from old structure)
          if (this.fileMappings.has(entryPath)) {
            continue;
          }

          try {
            const stats = fs.statSync(entryPath);
            const fileAge = now - stats.mtimeMs;
            if (fileAge > maxAge) {
              fs.unlinkSync(entryPath);
              cleanedCount++;
            }
          } catch {
            // Ignore errors for individual files
          }
        }
      }
    } catch {
      // Ignore errors reading directory
    }

    return cleanedCount;
  }

  /**
   * Recursively delete orphaned temp files (not tracked in fileMappings) older
   * than maxAge and prune directories that become empty. Best-effort: every
   * filesystem call is guarded so cleanup never throws. Returns files deleted.
   */
  private cleanupOrphansRecursive(dir: string, now: number, maxAge: number, open: Set<string>): number {
    let removed = 0;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return removed;
    }

    const metadataPath = this.getMetadataFilePath(dir);
    const metadata = this.readMetadata(metadataPath);
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        removed += this.cleanupOrphansRecursive(entryPath, now, maxAge, open);
        // Prune the subdirectory if recursion emptied it
        try {
          if (fs.readdirSync(entryPath).length === 0) {
            fs.rmdirSync(entryPath);
          }
        } catch {
          // Ignore errors
        }
      } else if (entry.isFile()) {
        // Never touch files we are actively tracking or that are open. The metadata goes last, see below.
        if (this.fileMappings.has(entryPath) || open.has(normalizeLocalPath(entryPath)) || entryPath === metadataPath) {
          continue;
        }
        try {
          const fileAge = now - fs.statSync(entryPath).mtimeMs;
          // Files of version 1.0.7 have a record that does not say whether they are in sync, and go
          // by age as before. Without any record it was lost, and the file may hold an edit.
          const state = fileAge > maxAge ? this.syncState(entryPath, metadata[entry.name]) : undefined;
          if (state === 'synced' || (state === 'unknown' && metadata[entry.name])) {
            fs.unlinkSync(entryPath);
            removed++;
          }
        } catch {
          // Ignore errors for individual files
        }
      }
    }

    // Without its metadata, an edit kept above would not be recognized the next time
    try {
      if (fs.readdirSync(dir).length === 1 && now - fs.statSync(metadataPath).mtimeMs > maxAge) {
        fs.unlinkSync(metadataPath);
        removed++;
      }
    } catch {
      // No metadata here
    }

    return removed;
  }

  /**
   * Clear the temp files of one server account, or of every server when none is given.
   * Uploads that are waiting or running finish first.
   */
  async clearTempFilesForConnection(connectionId?: string): Promise<{ cleared: number; kept: string[] }> {
    const uploading = () => [...this.fileMappings].filter(([localPath, mapping]) =>
      (!connectionId || mapping.connectionId === connectionId) &&
      (this.pendingUploads.has(localPath) || this.pendingUploadPromises.has(localPath)));
    for (let open = uploading(); open.length > 0; open = uploading()) {
      await Promise.all(open.map(([localPath]) => this.flushPendingUpload(localPath).catch(() => undefined)));
    }
    return this.removeTempFiles(connectionId);
  }

  /**
   * Delete temp files, also those of other windows and earlier sessions. A file that is open
   * in this window, or that may hold an edit the server does not have, stays: it may be the
   * only copy.
   */
  private removeTempFiles(connectionId?: string): { cleared: number; kept: string[] } {
    const open = this.openLocalPaths();
    const kept: string[] = [];
    let cleared = 0;

    const clearFolder = (dir: string, folderOwner?: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const metadataPath = this.getMetadataFilePath(dir);
      const metadata = this.readMetadata(metadataPath);
      let left = 0;
      const removed: string[] = [];
      for (const entry of entries) {
        const localPath = normalizeLocalPath(path.join(dir, entry.name));
        if (entry.isDirectory()) {
          if (localPath !== this.backupDir) {
            // <tempDir>/<hash of the connection id>/<remote folder>/<file>
            clearFolder(localPath, dir === this.tempDir ? entry.name : folderOwner);
          }
          left++;
          continue;
        }
        if (localPath === normalizeLocalPath(metadataPath)) {
          continue;
        }
        const mapping = this.fileMappings.get(localPath);
        if (connectionId) {
          const owner = mapping?.connectionId ?? metadata[entry.name]?.connectionId;
          const mine = owner
            ? owner === connectionId
            : folderOwner === this.connectionFolderName(connectionId) || this.isOldBackupView(entry.name, connectionId);
          if (!mine) {
            left++;
            continue;
          }
        }
        if (open.has(localPath) || this.hasUnsavedEdit(localPath, metadata[entry.name])) {
          kept.push(path.posix.basename(mapping?.remotePath || metadata[entry.name]?.remotePath || entry.name));
          left++;
          continue;
        }
        try {
          fs.unlinkSync(localPath);
          cleared++;
          this.fileMappings.delete(localPath);
          removed.push(entry.name);
        } catch {
          left++; // in use by another program: stays
        }
      }
      try {
        if (left === 0 && dir !== this.tempDir) {
          fs.rmSync(metadataPath, { force: true });
        } else if (removed.length > 0) {
          this.updateMetadata(metadataPath, (current) => {
            for (const name of removed) { delete current[name]; }
          });
        }
        if (dir !== this.tempDir && fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // An empty folder left behind does no harm
      }
    };
    clearFolder(this.tempDir);

    this._onFileMappingsChanged.fire();
    infoLog('file-service', 'temp-files-cleared', { connectionId: connectionId ?? 'all', cleared, kept: kept.length });
    return { cleared, kept };
  }

  /** Tell what a Clear Temp Files command did, and which files it left and why. */
  showTempFilesCleared({ cleared, kept }: { cleared: number; kept: string[] }): void {
    vscode.window.setStatusBarMessage(`$(check) Cleared ${cleared} temporary file(s)`, 3000);
    if (kept.length > 0) {
      const names = kept.slice(0, 5).join(', ') + (kept.length > 5 ? ` and ${kept.length - 5} more` : '');
      vscode.window.showInformationMessage(
        unlinked(`Kept ${kept.length} temporary file(s) that are open or may have changes that are not on the server: ${names}. ` +
        'Save and close open files, then clear again. To check or delete the others yourself, use "Open Temp Files Folder".')
      );
    }
  }

  /** Local paths shown in any editor tab, also restored tabs that are not loaded yet. */
  private openLocalPaths(): Set<string> {
    const paths = new Set(vscode.workspace.textDocuments.map((d) => normalizeLocalPath(d.uri.fsPath)));
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input as { uri?: vscode.Uri; original?: vscode.Uri; modified?: vscode.Uri } | undefined;
        for (const uri of [input?.uri, input?.original, input?.modified]) {
          if (uri) { paths.add(normalizeLocalPath(uri.fsPath)); }
        }
      }
    }
    return paths;
  }

  /** True while a save of this file waits for its upload, or is being uploaded. */
  private isUploadUnderWay(localPath: string): boolean {
    return this.pendingUploads.has(localPath) || this.pendingUploadPromises.has(localPath);
  }

  /** True when this local copy holds, or may hold, text that is not on the server. */
  private hasUnsavedEdit(
    localPath: string,
    record = this.readMetadata(this.getMetadataFilePath(path.dirname(localPath)))[path.basename(localPath)]
  ): boolean {
    return this.pendingUploads.has(localPath) || this.pendingUploadPromises.has(localPath) ||
      this.failedUploadFiles.has(localPath) || this.activeDownloads.has(localPath) ||
      this.syncState(localPath, record) !== 'synced';
  }

  /** True, with a log entry, when the file exists and must stay as it is because of an edit. */
  private keepsUnsavedEdit(localPath: string): boolean {
    if (!fs.existsSync(localPath) || !this.hasUnsavedEdit(localPath)) {
      return false;
    }
    infoLog('file-service', 'temp-file-kept', { localPath, reason: 'edit-not-on-server' });
    return true;
  }

  /**
   * For a download that is about to replace the local copy: true when that would lose text
   * the server does not have. `content` is what the server has now.
   */
  private wouldLoseEdit(localPath: string, content: Buffer): boolean {
    if (!this.keepsUnsavedEdit(localPath)) {
      return false;
    }
    const local = fs.readFileSync(localPath);
    // Of a failed upload also the line endings count: they may be what was changed
    return !local.equals(content) && (this.failedUploadFiles.has(localPath) || !isTextOf(local, content.toString('utf-8')));
  }

  /**
   * Make an editor show what is on disk now, dropping its unsaved changes if it has any.
   * "Revert File" always acts on the active editor, whatever argument it is given, so it must
   * not run while another one is active: that would delete what the user typed there. VS Code
   * itself reloads an unchanged editor as soon as it is visible.
   */
  private async showDiskVersion(document: vscode.TextDocument): Promise<void> {
    if (vscode.window.activeTextEditor?.document !== document) {
      if (!document.isDirty) { return; }
      await vscode.window.showTextDocument(document, { preview: false });
    }
    await vscode.commands.executeCommand('workbench.action.files.revert');
  }

  /** Tell that an editor shows a kept edit instead of the server version, and offer that version. */
  private offerServerVersion(localPath: string, mapping: FileMapping, connection: SSHConnection): void {
    this.keptEditNotices.add(localPath);
    const load = 'Load Server Version (lose changes)';
    vscode.window.showWarningMessage(
      unlinked(`${path.posix.basename(mapping.remotePath)} shows your earlier text, which may not be on ${connection.host.name}. ` +
      'Save the file to upload it, or load the version of the server.'),
      load
    ).then(async (action) => {
      if (action === load) {
        await this.reloadRemoteFile(localPath, mapping, connection);
      }
    });
  }

  /**
   * Open the local copy as it is when it holds an edit that may not be on the server, instead
   * of downloading over it. Returns false when there is no such edit.
   */
  private async openKeptEdit(
    connection: SSHConnection, remoteFile: IRemoteFile, localPath: string, showOpts: vscode.TextDocumentShowOptions
  ): Promise<boolean> {
    if (!this.keepsUnsavedEdit(localPath)) {
      // No local copy any more (deleted by hand): what was known about its edit is over
      this.failedUploadFiles.delete(localPath);
      this.keptEditNotices.delete(localPath);
      return false;
    }
    const known = this.fileMappings.get(localPath);
    const isOpen = vscode.workspace.textDocuments.some((d) => normalizeLocalPath(d.uri.fsPath) === localPath);
    if (known && (this.isUploadUnderWay(localPath) || (isOpen && this.keptEditNotices.has(localPath)))) {
      // On its way to the server, or the user knows already
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(localPath), showOpts);
      return true;
    }
    if (known) {
      await this.startFileWatch(localPath, known);
    }
    const mapping = known ?? await this.mapExistingFile(localPath, connection, remoteFile);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(localPath), showOpts);

    // The server may have this text after all, for example when only the record of it was lost
    if (remoteFile.size < this.getLargeFileThreshold()) {
      try {
        const content = await this.readRemoteFile(connection, remoteFile.path);
        if (!this.hasUnsavedEdit(localPath)) {
          return true; // uploaded meanwhile
        }
        mapping.originalContent = content.toString('utf-8');
        if (!this.wouldLoseEdit(localPath, content)) {
          this.markSynced(mapping, fs.readFileSync(localPath));
          return true;
        }
      } catch (error) {
        infoLog('file-service', 'kept-edit/compare-failed', { connectionId: connection.id, remotePath: remoteFile.path, errorMessage: (error as Error).message });
      }
    }
    this.offerServerVersion(localPath, mapping, connection);
    return true;
  }

  /** Name of the folder in the temp directory that holds the files of a connection. */
  private connectionFolderName(connectionId: string): string {
    return path.basename(path.dirname(buildLocalTempPath(this.tempDir, connectionId, '/').dir));
  }

  /** A backup viewed in version 1.0.7 or before, when no owner was recorded for such copies. */
  private isOldBackupView(fileName: string, connectionId: string): boolean {
    const backupName = /^backup-view-[0-9a-f]+-(.*)$/s.exec(fileName)?.[1];
    return !!backupName &&
      fileName === buildAuxTempFileName('backup-view', connectionId, `${SERVER_BACKUP_FOLDER}/${backupName}`);
  }

  /**
   * Restart global refresh timer (when config changes)
   */
  private restartGlobalRefreshTimer(): void {
    this.stopGlobalRefreshTimer();
    this.startGlobalRefreshTimer();
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): FileService {
    if (!FileService._instance) {
      FileService._instance = new FileService();
    }
    return FileService._instance;
  }

  /**
   * Get file mapping for a local file path
   * Returns the mapping if the file is a remote SSH file, undefined otherwise
   */
  getFileMapping(localPath: string): FileMapping | undefined {
    return this.fileMappings.get(localPath);
  }

  /**
   * Check if a file is currently being uploaded to the remote server
   */
  isFileUploading(localPath: string): boolean {
    return this.uploadingFiles.has(localPath);
  }

  /**
   * Check if a file's last upload failed
   */
  isFileUploadFailed(localPath: string): boolean {
    return this.failedUploadFiles.has(localPath);
  }

  /**
   * Get the currently watched file (for live updates indicator)
   * Returns null if no file is being watched
   */
  getWatchedFile(): { localPath: string; remotePath: string; connectionId: string } | null {
    return this.currentWatchedFile;
  }

  /**
   * Check if a file is being watched for live updates
   */
  isFileWatched(remotePath: string): boolean {
    return this.currentWatchedFile?.remotePath === remotePath;
  }

  /**
   * Check if a file is currently being loaded/refreshed
   */
  isFileLoading(remotePath: string): boolean {
    return this.filesLoading.has(remotePath);
  }

  /**
   * Check if a file is currently being downloaded
   */
  isFileDownloading(remotePath: string): boolean {
    // Check activeDownloads map directly (stores connectionId + remotePath)
    for (const [, info] of this.activeDownloads) {
      if (info.remotePath === remotePath) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get connection info for a file that is currently being downloaded.
   * Returns the connectionId and remotePath if the local path has an active download,
   * or undefined if not downloading.
   */
  getActiveDownloadInfo(localPath: string): { connectionId: string; remotePath: string } | undefined {
    return this.activeDownloads.get(localPath);
  }

  /**
   * Register an existing local file as an SSH file mapping, and show what the server has now.
   * Used to reconnect the tabs of a lost connection or of an earlier session. A text that is
   * not on the server stays, and the user is told. The temp file itself may be gone.
   */
  async registerExistingFile(
    localPath: string,
    connection: SSHConnection,
    remoteFile: IRemoteFile
  ): Promise<void> {
    const mapping = await this.mapExistingFile(localPath, connection, remoteFile);
    this.keptEditNotices.delete(localPath);

    const document = vscode.workspace.textDocuments.find((d) => normalizeLocalPath(d.uri.fsPath) === localPath);
    if (!document?.isDirty) {
      await this.refreshSingleFile(localPath, mapping, true);
      return;
    }
    // Refresh leaves typed text alone. Tell when the server no longer has the text it is based on.
    try {
      const { lastSyncTime } = mapping;
      const content = await this.readRemoteFile(connection, mapping.remotePath);
      if (mapping.lastSyncTime !== lastSyncTime) {
        return; // saved meanwhile
      }
      const text = content.toString('utf-8');
      mapping.originalContent = text;
      const { synced } = this.readMetadata(this.getMetadataFilePath(path.dirname(localPath)))[path.basename(localPath)] ?? {};
      // The editor may have saved a file that is not UTF-8 as UTF-8
      if (synced !== this.contentHash(content) && synced !== this.contentHash(Buffer.from(text, 'utf-8'))) {
        this.offerReload(localPath, mapping, connection);
      }
    } catch (error) {
      infoLog('file-service', 'reconnect/compare-failed', { connectionId: connection.id, remotePath: mapping.remotePath, errorMessage: (error as Error).message });
    }
  }

  /** The file mapping of a tab that is open, or of a temp file that is there, without reading the server. */
  private async mapExistingFile(localPath: string, connection: SSHConnection, remoteFile: IRemoteFile): Promise<FileMapping> {
    // What the server has is not known yet, so size, time and text stay open: the next refresh reads it
    const mapping: FileMapping = {
      connectionId: connection.id,
      remotePath: remoteFile.path,
      localPath,
      lastSyncTime: Date.now(),
      remoteFile,
      connection,
    };

    this.fileMappings.set(localPath, mapping);
    this._onFileMappingsChanged.fire();

    // Save metadata to disk for recovery after VS Code restart
    this.saveFileMetadata(localPath, remoteFile.path, connection.id);

    // Start watching for changes if enabled
    await this.startFileWatch(localPath, mapping);

    this.auditService.log({
      action: 'download',
      connectionId: connection.id,
      hostName: connection.host.name,
      username: connection.host.username,
      remotePath: remoteFile.path,
      localPath,
      fileSize: remoteFile.size,
      success: true,
    });
    return mapping;
  }

  /**
   * Ensure temp directory exists
   */
  private ensureTempDir(): void {
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * Ensure backup directory exists
   */
  private ensureBackupDir(): void {
    if (!fs.existsSync(this.backupDir)) {
      fs.mkdirSync(this.backupDir, { recursive: true });
    }
  }

  /**
   * Register a tab label for a connection (from IHostConfig.tabLabel).
   * When set, editor tabs show [tabLabel] instead of [user@host].
   */
  public registerConnectionTabLabel(connectionId: string, tabLabel: string): void {
    registerTabLabel(connectionId, tabLabel);
  }

  /**
   * Get local temp file path for a remote file.
   * Uses connection subdirectories to avoid collisions while keeping original filenames.
   * Filename prefix: [tabLabel] if set, otherwise [user@host] for server identification.
   */
  public getLocalFilePath(connectionId: string, remotePath: string): string {
    // Subdirectory layout includes a per-remote-folder hash so two files with
    // the same basename in different folders (e.g. domainA/index.php and
    // domainB/index.php) never collide on the same local temp file.
    const { dir, filePath } = buildLocalTempPath(this.tempDir, connectionId, remotePath);

    // Ensure the destination subdirectory exists
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // A file that was moved while open keeps its local copy, which is named after the
    // OLD remote path. A new file at that old path needs another local copy, or the
    // moved file would be shown (and saved) in its place (issue #18).
    let localPath = normalizeLocalPath(filePath);
    for (let n = 2; this.isLocalPathTaken(localPath, connectionId, remotePath); n++) {
      const altDir = path.join(dir, `moved-${n}`);
      fs.mkdirSync(altDir, { recursive: true });
      localPath = normalizeLocalPath(path.join(altDir, path.basename(filePath)));
    }
    return this.findEditUnderOtherName(dir, localPath, connectionId, remotePath) ?? localPath;
  }

  /**
   * An edit of this remote file that never reached the server may be in a local copy with
   * another name: from before a rename or a new tab label, or because the name was taken.
   */
  private findEditUnderOtherName(dir: string, localPath: string, connectionId: string, remotePath: string): string | undefined {
    const folders = [dir, ...fs.readdirSync(dir).filter((name) => /^moved-\d+$/.test(name)).map((name) => path.join(dir, name))];
    for (const folder of folders) {
      for (const [name, record] of Object.entries(this.readMetadata(this.getMetadataFilePath(folder)))) {
        const other = normalizeLocalPath(path.join(folder, name));
        if (record.remotePath === remotePath && record.connectionId === connectionId && other !== localPath &&
            fs.existsSync(other) && this.syncState(other, record) === 'edited' && !this.keepsUnsavedEdit(localPath)) {
          return other;
        }
      }
    }
    return undefined;
  }

  /** True when Windows or macOS would open the copy of another file here: "README" for "readme". */
  private isOtherFileOnDisk(localPath: string): boolean {
    if (!fs.existsSync(localPath)) {
      return false;
    }
    const name = path.basename(localPath);
    const names = fs.readdirSync(path.dirname(localPath));
    return !names.includes(name) &&
      names.some((n) => n.toLowerCase() === name.toLowerCase() && n.normalize() !== name.normalize());
  }

  /** True when this local copy is open in an editor, or holds an unsaved edit, for a different remote file. */
  private isLocalPathTaken(localPath: string, connectionId: string, remotePath: string): boolean {
    if (this.isOtherFileOnDisk(localPath)) {
      return true;
    }
    // After a restart there is no mapping yet, only the metadata on disk.
    const owner = this.fileMappings.get(localPath) ?? this.getRemotePathFromMetadata(localPath);
    if (!owner || (owner.remotePath === remotePath && owner.connectionId === connectionId)) {
      return false;
    }
    return !!vscode.workspace.textDocuments?.some((d) => normalizeLocalPath(d.uri.fsPath) === localPath) ||
      this.keepsUnsavedEdit(localPath);
  }

  /**
   * Get the metadata file path for a temp directory.
   * Metadata lives alongside the temp file (in the same per-folder subdirectory)
   * so its basename-keyed entries can't collide across remote folders.
   */
  private getMetadataFilePath(dir: string): string {
    return path.join(dir, '.sshLite-metadata.json');
  }

  /** Metadata of the files in one temp folder; empty when there is none, or it cannot be read. */
  private readMetadata(metadataPath: string): Record<string, TempFileRecord> {
    if (fs.existsSync(metadataPath)) {
      try {
        // Version 1.0.7 writes the file in place: another window may be halfway
        return retryBriefly(() => JSON.parse(fs.readFileSync(metadataPath, 'utf-8')) ?? {}, 3);
      } catch {
        // Ignore parse errors, start fresh
      }
    }
    return {};
  }

  /**
   * Change the metadata of one temp folder. It is read again right before, to keep what other
   * windows added, and replaced as a whole: they never see a half-written file.
   */
  private updateMetadata(metadataPath: string, change: (metadata: Record<string, TempFileRecord>) => void): void {
    const metadata = this.readMetadata(metadataPath);
    change(metadata);
    const newPath = `${metadataPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(newPath, JSON.stringify(metadata, null, 2));
      retryBriefly(() => fs.renameSync(newPath, metadataPath), 10);
    } catch (error) {
      fs.rmSync(newPath, { force: true });
      throw error;
    }
  }

  /**
   * Temp file for a read-only copy (viewed backup, one side of a diff). The owner is
   * recorded without a remote path, so the copy can be cleared with its server but is
   * never taken for an editable remote file.
   */
  private auxTempPath(kind: string, connectionId: string, remotePath: string): string {
    const localPath = path.join(this.tempDir, buildAuxTempFileName(kind, connectionId, remotePath));
    this.saveFileMetadata(localPath, '', connectionId);
    return localPath;
  }

  /**
   * Save file metadata to disk (remote path mapping)
   * This allows recovering the remote path after VS Code restart
   * @param synced What the server has right now, as text or as bytes. Leave it out when that is not known.
   */
  private saveFileMetadata(localPath: string, remotePath: string, connectionId: string, synced?: string | Buffer): void {
    try {
      const hash = typeof synced === 'string' ? this.syncedTextHash(localPath, synced) : synced && this.contentHash(synced);
      const fileName = path.basename(localPath);
      this.updateMetadata(this.getMetadataFilePath(path.dirname(localPath)), (metadata) => {
        metadata[fileName] = {
          remotePath,
          connectionId,
          lastAccess: Date.now(),
          synced: hash ?? metadata[fileName]?.synced,
        };
      });
    } catch (error) {
      // The file then counts as one that may hold an edit: it is kept
      infoLog('file-service', 'metadata-save-failed', { localPath, errorMessage: (error as Error).message });
    }
  }

  /** Record that the server has mapping.originalContent, after an upload or a refresh (then with the bytes read). */
  private markSynced(mapping: FileMapping, content?: Buffer): void {
    this.saveFileMetadata(mapping.localPath, mapping.remotePath, mapping.connectionId, content ?? mapping.originalContent);
    this.keptEditNotices.delete(mapping.localPath);
    this.deniedSaves.delete(mapping.localPath);
    if (this.failedUploadFiles.delete(mapping.localPath)) {
      this._onUploadStateChanged.fire();
    }
  }

  /** The editor may write the same text with other line endings: they do not count. */
  private contentHash(content: Buffer): string {
    const plain = content.includes('\r') ? Buffer.from(content.toString('latin1').replace(/\r\n?/g, '\n'), 'latin1') : content;
    return crypto.createHash('sha256').update(plain).digest('hex');
  }

  /**
   * Hash of the local file when it holds this text, in whatever encoding the editor saved it.
   * When it holds something else (a newer save) the hash of the text, which it does not match.
   */
  private syncedTextHash(localPath: string, text: string): string {
    try {
      const content = fs.readFileSync(localPath);
      if (isTextOf(content, text)) {
        return this.contentHash(content);
      }
    } catch {
      // No local file
    }
    return this.contentHash(Buffer.from(text, 'utf-8'));
  }

  /**
   * Compare a temp file with what the server had last, from what is on disk only: the edit
   * may come from another window or an earlier session. 'unknown' when nothing was recorded.
   */
  private syncState(localPath: string, record: TempFileRecord | undefined): 'synced' | 'edited' | 'unknown' {
    // Images, and the copies in the temp folder itself (viewed backups, diffs), are never uploaded.
    // Only an SVG can be edited, and it has a record once this version downloaded it.
    // A crash may leave the new metadata file of updateMetadata().
    if (path.dirname(localPath) === this.tempDir || (isImageFile(localPath) && !(isSvgFile(localPath) && record?.synced)) || path.basename(localPath).startsWith('.sshLite-metadata.json')) {
      return 'synced';
    }
    try {
      const content = fs.readFileSync(localPath);
      if (content.length < 2000 && LOADING_PLACEHOLDER.test(content.toString('utf-8'))) {
        return 'synced';
      }
      if (!record?.synced) {
        return 'unknown';
      }
      return this.contentHash(content) === record.synced ? 'synced' : 'edited';
    } catch {
      return 'edited';
    }
  }

  /**
   * Get remote path from persisted metadata
   * Returns the remote path if found, undefined otherwise
   */
  getRemotePathFromMetadata(localPath: string): { remotePath: string; connectionId: string } | undefined {
    try {
      // Metadata lives in the same per-folder subdirectory as the temp file
      const metadataPath = this.getMetadataFilePath(path.dirname(localPath));

      if (!fs.existsSync(metadataPath)) return undefined;

      const content = fs.readFileSync(metadataPath, 'utf-8');
      const metadata = JSON.parse(content);

      const fileName = path.basename(localPath);
      const fileMetadata = metadata[fileName];

      if (fileMetadata?.remotePath) {
        return {
          remotePath: fileMetadata.remotePath,
          connectionId: fileMetadata.connectionId,
        };
      }
    } catch {
      // Silently ignore metadata read errors
    }
    return undefined;
  }

  /**
   * Get backup key for a file
   */
  private getBackupKey(connectionId: string, remotePath: string): string {
    return `${connectionId}:${remotePath}`;
  }

  /**
   * Acquire a lock for file operations to prevent concurrent access
   * Returns a release function that must be called when done
   */
  private async acquireFileLock(localPath: string): Promise<() => void> {
    // Wait for any existing operation to complete. Another waiter may have been faster: look again.
    for (let lock = this.fileOperationLocks.get(localPath); lock; lock = this.fileOperationLocks.get(localPath)) {
      await lock;
    }

    // Create a new lock
    let releaseFn: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });

    this.fileOperationLocks.set(localPath, lockPromise);

    return () => {
      this.fileOperationLocks.delete(localPath);
      releaseFn!();
    };
  }

  /**
   * Save a backup of file content before upload
   */
  private saveBackup(connectionId: string, remotePath: string, content: string, hostName: string): void {
    const key = this.getBackupKey(connectionId, remotePath);
    let backups = this.backupHistory.get(key) || [];

    // Add new backup
    backups.unshift({
      connectionId,
      remotePath,
      content,
      timestamp: Date.now(),
      hostName,
    });

    // Keep only last N backups
    if (backups.length > this.MAX_BACKUPS_PER_FILE) {
      backups = backups.slice(0, this.MAX_BACKUPS_PER_FILE);
    }

    this.backupHistory.set(key, backups);

    // Also save to disk for persistence
    this.saveBackupToDisk(connectionId, remotePath, content);
  }

  /**
   * Save backup to disk file
   */
  private saveBackupToDisk(connectionId: string, remotePath: string, content: string): void {
    try {
      const hash = crypto
        .createHash('md5')
        .update(`${connectionId}:${remotePath}`)
        .digest('hex')
        .substring(0, 8);
      const timestamp = Date.now();
      const ext = path.extname(remotePath);
      const baseName = path.basename(remotePath, ext);
      const backupPath = path.join(this.backupDir, `${baseName}-${hash}-${timestamp}${ext}`);
      fs.writeFileSync(backupPath, content);
    } catch {
      // Ignore backup disk errors
    }
  }

  /**
   * Get backup history for a file
   */
  getBackupHistory(connectionId: string, remotePath: string): BackupEntry[] {
    const key = this.getBackupKey(connectionId, remotePath);
    return this.backupHistory.get(key) || [];
  }

  /**
   * Clear all backup history (for factory reset)
   */
  clearBackupHistory(): void {
    this.backupHistory.clear();
  }

  /**
   * Revert a file to a previous backup
   */
  async revertToBackup(
    connection: SSHConnection,
    remotePath: string,
    backup: BackupEntry
  ): Promise<boolean> {
    try {
      const content = Buffer.from(backup.content, 'utf-8');
      await connection.writeFile(remotePath, content);

      await this.showRestoredFiles(connection, remotePath);

      vscode.window.setStatusBarMessage(
        `$(check) Reverted ${path.basename(remotePath)}`, 3000
      );
      return true;
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to revert: ${(error as Error).message}`));
      return false;
    }
  }

  /**
   * Find local path for a remote file
   */
  private findLocalPath(connectionId: string, remotePath: string): string | undefined {
    for (const [localPath, mapping] of this.fileMappings) {
      if (mapping.connectionId === connectionId && mapping.remotePath === remotePath) {
        return localPath;
      }
    }
    return undefined;
  }

  private lastBackupTime = 0;

  /** The time in the name of a backup. Save All can back up two files of one name in the same millisecond. */
  private backupTime(): string {
    this.lastBackupTime = Math.max(Date.now(), this.lastBackupTime + 1);
    return new Date(this.lastBackupTime).toISOString().replace(/[:.]/g, '-');
  }

  /**
   * Create a backup of the original file on the remote server
   * Called when a file is first opened for editing
   */
  async createServerBackup(connection: SSHConnection, remotePath: string): Promise<string | undefined> {
    // Server-side backups use shell commands (mkdir/cp). Not available over FTP —
    // the local backup history (kept separately) still protects FTP edits.
    if (!connection.capabilities.supportsServerBackup) {
      infoLog('file-service', 'server-backup-skipped', { connectionId: connection.id, reason: 'no-shell' });
      return undefined;
    }
    try {
      const timestamp = this.backupTime();
      const ext = path.posix.extname(remotePath);
      const baseName = path.posix.basename(remotePath, ext);
      const backupName = `${baseName}_${timestamp}${ext}`;
      const backupPath = isWindowsServer(connection)
        ? await this.backUpOnWindows(connection, remotePath, backupName)
        // Reading a pipe or a device may never end
        : await this.runBackupScript(connection, remotePath, backupName, '[ -f "$1" ] && cp -- "$1" "$b"');
      if (backupPath) {
        vscode.window.setStatusBarMessage(`$(archive) Server backup: ${path.posix.basename(backupPath)}`, 2000);
      }
      return backupPath;
    } catch {
      // Silently fail - backup is optional and shouldn't interrupt workflow
      return undefined;
    }
  }

  private async backUpOnWindows(connection: SSHConnection, remotePath: string, backupName: string): Promise<string | undefined> {
    try {
      return await backUpOnWindows(connection, remotePath, backupName);
    } catch (error) {
      infoLog('file-service', 'server-backup-failed', { connectionId: connection.id, remotePath, error: (error as Error).message });
      return undefined;
    }
  }

  /** Where the backups of the account are on the server, for texts. */
  private backupFolderOf(connection: SSHConnection): string {
    return isWindowsServer(connection) ? WINDOWS_BACKUP_FOLDER : `${SERVER_BACKUP_FOLDER}-<user id>`;
  }

  /**
   * Make a backup in the account's private folder and note where it came from. `copy` is
   * shell text that writes "$b" from "$1" (also given: folder "$3" and name "$4" of "$1").
   * Returns the path of the backup, or undefined when there is no complete one.
   */
  private async runBackupScript(
    connection: SSHConnection, remotePath: string, backupName: string, copy: string
  ): Promise<string | undefined> {
    // A line of the index ends at a line break, so a path with one in it is not recorded
    const record = /[\r\n]/.test(remotePath) ? '' :
      `printf "%s|%s|%s\\n" "$1" "$b" "$(ls -ldnL -- "$1" | cut -c1-10)" >> "$d/${SERVER_BACKUP_INDEX}"; `;
    const script = PRIVATE_BACKUP_FOLDER_SH +
      'b=$d/$2; if [ -e "$b" ] || [ -L "$b" ]; then echo "$b already exists" >&2; exit 1; fi; ' +
      `${copy} && chmod 600 "$b" || { rm -f -- "$b"; exit 1; }; ` +
      record + 'echo "SSHLITE_BACKUP:$b"';
    const result = await this.runScript(
      connection, script, [remotePath, backupName, path.posix.dirname(remotePath), path.posix.basename(remotePath)]);
    const backupPath = /^SSHLITE_BACKUP:(.*)$/m.exec(result)?.[1];
    if (!backupPath) {
      infoLog('file-service', 'server-backup-failed', { connectionId: connection.id, remotePath });
    }
    return backupPath;
  }

  /** Run a script with arguments through sh, whatever the login shell of the account is. With a password: as root. */
  private runScript(connection: SSHConnection, script: string, args: string[], sudoPassword?: string): Promise<string> {
    const command = ['sh -c', ...[script, 'sh', ...args].map((word) => quoteForAnyShell(word))].join(' ');
    return sudoPassword === undefined ? connection.exec(command) : connection.sudoExec(command, sudoPassword);
  }

  /**
   * List ALL server backups (for backup viewer UI)
   */
  async listAllServerBackups(connection: SSHConnection): Promise<ServerBackup[]> {
    assertCapability(connection, 'supportsServerBackup');
    try {
      if (isWindowsServer(connection)) { return await listWindowsBackups(connection); }
      return await this.readServerBackups(connection, `*${BACKUP_TIME_GLOB}*`);
    } catch {
      return [];
    }
  }

  /**
   * The account's own backups whose file name matches a `find -name` pattern, newest first,
   * from its private folder and from the shared folder of earlier versions.
   */
  private async readServerBackups(connection: SSHConnection, namePattern: string): Promise<ServerBackup[]> {
    // Only files of this account: it can do nothing with those of others in the shared folder.
    const own = 'find . ! -name . -prune -type f -user "$u"';
    const script = 'u=$(id -u) || exit 1; ' +
      'list() { [ -d "$1" ] && [ ! -L "$1" ] && cd "$1" || return 0; echo "SSHLITE_FOLDER $1"; ' +
      `${own} -name "$2" -exec ls -ln {} + 2>/dev/null; echo SSHLITE_INDEX; ` +
      `${own} -name ${SERVER_BACKUP_INDEX} -exec cat {} ";" 2>/dev/null; }; ` +
      `list "${SERVER_BACKUP_FOLDER}-$u" "$1"; list "${SERVER_BACKUP_FOLDER}" "$1"; exit 0`;
    const output = await this.runScript(connection, script, [namePattern]);

    const backups: ServerBackup[] = [];
    for (const part of output.split(/^SSHLITE_FOLDER /m).slice(1)) {
      const [listing, indexText = ''] = part.split(/^SSHLITE_INDEX$/m);
      const [folder, ...lines] = listing.split('\n');

      // "source|backup" and, in a private folder, "|permissions"
      const isPrivate = folder !== SERVER_BACKUP_FOLDER;
      const recorded = new Map<string, { originalPath: string; mode?: string }>();
      for (const line of indexText.split('\n')) {
        const permissions = isPrivate ? line.slice(line.lastIndexOf('|') + 1) : '';
        const entry = isPrivate ? line.slice(0, Math.max(0, line.lastIndexOf('|'))) : line;
        const at = entry.lastIndexOf(`|${folder}/`);
        if (at > 0) {
          recorded.set(entry.slice(at + 1).trim(), { originalPath: entry.slice(0, at), mode: this.octalMode(permissions) });
        }
      }

      for (const line of lines) {
        // ls -ln: permissions, links, user id, group id, size, date, "./name"
        const parsed = /^-\S*\s+\d+\s+\d+\s+\d+\s+(\d+)\s.*?\s\.\/(.*)$/.exec(line);
        const time = parsed && new RegExp(BACKUP_TIME).exec(parsed[2]);
        if (!parsed || !time) { continue; }
        const name = parsed[2];
        const backupPath = `${folder}/${name}`;
        backups.push({
          name,
          path: backupPath,
          timestamp: new Date(time[1].replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.')),
          size: parseInt(parsed[1], 10),
          isDirectory: name.endsWith('.tar.gz'),
          ...recorded.get(backupPath),
        });
      }
    }
    return backups.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
  }

  /** "-rwxr-x---" as "750"; undefined for anything else. */
  private octalMode(permissions: string): string | undefined {
    if (!/^[-\w]{10}$/.test(permissions)) { return undefined; }
    return [1, 4, 7].map((at) => {
      const [r, w, x] = permissions.slice(at, at + 3);
      return (r === 'r' ? 4 : 0) + (w === 'w' ? 2 : 0) + (/[xst]/.test(x) ? 1 : 0);
    }).join('');
  }

  /**
   * The connected account of a server whose backups to show; asks when there are several,
   * because each account has its own.
   */
  async pickBackupAccount(hosts: readonly { id: string }[]): Promise<SSHConnection | undefined> {
    const connected = hosts
      .map((h) => ConnectionManager.getInstance().getConnection(h.id))
      .filter((c): c is SSHConnection => c !== undefined);
    const usable = connected.filter((c) => hasCapability(c, 'supportsServerBackup'));
    if (usable.length < 2) {
      return usable[0] ?? connected[0];
    }
    const selected = await vscode.window.showQuickPick(
      usable.map((connection) => ({ label: connection.host.username, description: connection.host.name, connection })),
      { placeHolder: 'Show the backups of which user?', ignoreFocusOut: true }
    );
    return selected?.connection;
  }

  /**
   * Show ALL backups UI for a connection
   */
  async showAllBackups(connection: SSHConnection): Promise<void> {
    const backups = await this.listAllServerBackups(connection);

    if (backups.length === 0) {
      vscode.window.setStatusBarMessage(`$(info) No backups found on ${connection.host.name}`, 3000);
      return;
    }

    const items = backups.map((backup) => {
      const icon = backup.isDirectory ? '$(folder)' : '$(file)';
      const typeLabel = backup.isDirectory ? 'Folder backup' : 'File backup';
      const originalName = backup.name.replace(/_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(\.tar\.gz)?/, '');

      return {
        label: `${icon} ${originalName}`,
        description: backup.timestamp.toLocaleString(),
        detail: `${typeLabel} - ${formatFileSize(backup.size)}`,
        backup,
      };
    });

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: `Select backup to restore or delete (${backups.length} backup(s) on ${connection.host.name})`,
      ignoreFocusOut: true,
    });

    if (!selected) return;

    const actions = [
      { label: '$(history) Restore', description: 'Restore this backup (current version will be backed up first)', value: 'restore' },
      { label: '$(trash) Delete Backup', description: 'Remove this backup from server', value: 'delete' },
    ];

    // Add view option for non-directory backups
    if (!selected.backup.isDirectory) {
      actions.unshift({ label: '$(eye) View Content', description: 'View backup file content', value: 'view' });
    }

    const action = await vscode.window.showQuickPick(actions, {
      placeHolder: `Action for "${selected.backup.name}"`,
    });

    if (!action) return;

    switch (action.value) {
      case 'view':
        await this.viewBackupContent(connection, selected.backup.path);
        break;
      case 'restore':
        await this.restoreBackupWithConfirmation(connection, selected.backup);
        break;
      case 'delete':
        await this.deleteBackup(connection, selected.backup);
        break;
    }
  }

  /**
   * View content of a backup file
   */
  private async viewBackupContent(connection: SSHConnection, backupPath: string): Promise<void> {
    try {
      const content = await connection.readFile(backupPath);
      const tempPath = this.auxTempPath('backup-view', connection.id, backupPath);
      fs.writeFileSync(tempPath, content);

      const document = await vscode.workspace.openTextDocument(tempPath);
      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to view backup: ${(error as Error).message}`));
    }
  }

  /**
   * Restore a backup with confirmation and pre-restore backup
   */
  private async restoreBackupWithConfirmation(
    connection: SSHConnection,
    backup: ServerBackup
  ): Promise<void> {
    assertCapability(connection, 'supportsServerBackup');
    const originalName = backup.name.replace(/_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(\.tar\.gz)?/, '');
    const { originalPath } = backup;

    // Ask where to restore
    const restorePath = await vscode.window.showInputBox({
      prompt: originalPath
        ? `Restore to path (leave empty to restore to the original location: ${originalPath})`
        : `The original location of "${originalName}" was not recorded. Enter the full path to restore it to`,
      placeHolder: originalPath ?? `/path/to/restore/${originalName}`,
      value: '',
      validateInput: (value) => (value.trim() || originalPath ? this.pathProblem(connection, value) : 'Enter the full path to restore to'),
    });

    if (restorePath === undefined) return; // Cancelled

    // Resolve "~" to the real home folder once: the backup helpers below
    // single-quote the path, and no shell expands "~" inside quotes, so a
    // "~/name" target would skip the pre-restore backup and then overwrite.
    let targetPath = restorePath.trim() ? normalizeTypedPath(connection, restorePath) : originalPath;
    if (!targetPath) return;
    if (backup.isDirectory) { targetPath = targetPath.replace(/(?<=.)\/+$/, ''); }
    if (targetPath === '~' || targetPath.startsWith('~/')) {
      try {
        const home = (await connection.resolveHomePath()).replace(/\/+$/, '');
        if (home) { targetPath = home + targetPath.slice(1); }
      } catch (err) {
        diagLog('file-service', 'restore/home-resolve-failed', { connectionId: connection.id, errorMessage: (err as Error).message });
      }
    }

    const confirm = await vscode.window.showWarningMessage(
      `Restore "${backup.name}" to "${targetPath}"?\n\nIf the target exists, it will be backed up first.`,
      { modal: true },
      'Restore'
    );

    if (confirm !== 'Restore') return;

    try {
      // Check if target exists and backup if so
      const exists = isWindowsServer(connection)
        ? await this.existsOnServer(connection, targetPath)
        : (await connection.exec(`test -e ${this.shellPath(targetPath)} && echo "exists" || echo "not_exists"`)).trim() === 'exists';
      if (exists) {
        // Create backup of current version before restore. The dialog promised
        // one, so never overwrite when it failed.
        const preRestoreBackup = backup.isDirectory
          ? await this.createDirectoryBackup(connection, targetPath)
          : await this.createServerBackup(connection, targetPath);
        if (!preRestoreBackup) {
          infoLog('file-service', 'restore/pre-backup-failed', { connectionId: connection.id, targetPath });
          const proceed = await vscode.window.showWarningMessage(
            `Could not back up the current "${targetPath}" before restoring.`,
            { modal: true, detail: 'Overwrite it anyway, with no backup?' },
            'Overwrite Without Backup'
          );
          if (proceed !== 'Overwrite Without Backup') { return; }
        }
        vscode.window.setStatusBarMessage(`$(archive) Backed up current version`, 2000);
      }

      // Perform restore. Single-quote every path: inside double quotes a name such
      // as "$(cmd)" or "`cmd`" (folder names come from the server) would run.
      const q = (p: string) => this.shellPath(p);
      const parent = path.posix.dirname(targetPath);
      if (isWindowsServer(connection)) {
        await restoreOnWindows(connection, backup.path, targetPath);
      } else if (!backup.isDirectory) {
        // A backup is private; a file that is gone gets the permissions it had
        const chmod = !exists && backup.mode ? ` && chmod ${backup.mode} ${q(targetPath)}` : '';
        await connection.exec(`mkdir -p -- ${q(parent)} && cp -- ${q(backup.path)} ${q(targetPath)}${chmod}`);
      } else if (path.posix.basename(targetPath) === originalName) {
        await connection.exec(`mkdir -p -- ${q(parent)} && tar -xzf ${q(backup.path)} -C ${q(parent)}`);
      } else {
        await this.restoreFolderAs(connection, backup.path, originalName, targetPath);
      }
      await this.showRestoredFiles(connection, targetPath);

      vscode.window.setStatusBarMessage(`$(check) Restored "${originalName}" to ${targetPath}`, 3000);
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to restore: ${(error as Error).message}`));
    }
  }

  /**
   * Restore a folder backup under another name. The archive holds the original name, so it
   * is unpacked in a temporary folder next to the target and moved into place from there.
   */
  private async restoreFolderAs(
    connection: SSHConnection, backupPath: string, originalName: string, targetPath: string
  ): Promise<void> {
    const script =
      'mkdir -p -- "$3" && t=$(mktemp -d "$3/.ssh-lite-restore-XXXXXX") || exit 1; ' +
      // Read-only folders in the backup would otherwise stay behind in the temporary folder
      'finish() { find "$t" -type d ! -perm -700 -exec chmod u+rwx {} ";" 2>/dev/null; rm -rf "$t"; exit "$1"; }; ' +
      'tar -xzf "$1" -C "$t" && mv -- "$t/$5" "$t/$4" || finish 1; ' +
      'if [ ! -e "$2" ] && [ ! -L "$2" ] && mv -- "$t/$4" "$2" 2>/dev/null; then echo SSHLITE_RESTORED; finish 0; fi; ' +
      // The target exists: write the files of the backup over it, as for the original name
      '{ cd "$t" && tar -cf - "./$4" || : > "$t/$4.failed"; } | (cd "$3" && tar -xf -) && ' +
      '[ ! -e "$t/$4.failed" ] || finish 1; echo SSHLITE_RESTORED; finish 0';
    const result = await this.runScript(connection, script,
      [backupPath, targetPath, path.posix.dirname(targetPath), path.posix.basename(targetPath), originalName]);
    if (!result.includes('SSHLITE_RESTORED')) {
      throw new Error(`the folder was not completely restored to ${targetPath}`);
    }
  }

  /**
   * Show what a restore wrote in the editors that have it open: a file, or every file below
   * a folder. A file with changes that are not on the server is left alone, and the user is told.
   */
  private async showRestoredFiles(connection: SSHConnection, restoredPath: string): Promise<void> {
    const unsaved: string[] = [];
    for (const [localPath, mapping] of [...this.fileMappings]) {
      if (!this.isMappingUnder(mapping, connection.id, restoredPath)) { continue; }
      const document = vscode.workspace.textDocuments.find((d) => normalizeLocalPath(d.uri.fsPath) === localPath);
      if (document?.isDirty) {
        unsaved.push(path.posix.basename(mapping.remotePath));
        continue;
      }
      try {
        const content = await this.readRemoteFile(connection, mapping.remotePath);
        if (document?.isDirty || this.wouldLoseEdit(localPath, content)) { // typed while the file was read, or never uploaded
          unsaved.push(path.posix.basename(mapping.remotePath));
          continue;
        }
        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        fs.writeFileSync(localPath, content);
        if (document) { await this.showDiskVersion(document); }
        mapping.originalContent = content.toString('utf-8');
        mapping.lastRemoteSize = content.length;
        mapping.lastStatSize = undefined;
        mapping.lastSyncTime = Date.now();
        this.markSynced(mapping, content);
      } catch (error) {
        infoLog('file-service', 'restore/refresh-failed', { connectionId: connection.id, remotePath: mapping.remotePath, errorMessage: (error as Error).message });
      }
    }
    if (unsaved.length > 0) {
      vscode.window.showWarningMessage(
        unlinked(`Restored on ${connection.host.name}, but ${unsaved.join(', ')} still shows your unsaved changes. ` +
        'Saving it overwrites the restored version; to see that version, revert the file and refresh it.')
      );
    }
  }

  /**
   * Delete a backup from server
   */
  private async deleteBackup(
    connection: SSHConnection,
    backup: { name: string; path: string }
  ): Promise<void> {
    assertCapability(connection, 'supportsServerBackup');
    const confirm = await vscode.window.showWarningMessage(
      `Delete backup "${backup.name}"? This cannot be undone.`,
      { modal: true },
      'Delete'
    );

    if (confirm !== 'Delete') return;

    try {
      if (isWindowsServer(connection)) {
        await deleteWindowsBackup(connection, backup.name);
      } else {
        await connection.exec(`rm -f -- ${this.shellPath(backup.path)}`);
      }
      vscode.window.setStatusBarMessage(`$(check) Deleted backup: ${backup.name}`, 3000);
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to delete backup: ${(error as Error).message}`));
    }
  }

  /**
   * List all server backups for a remote file
   */
  async listServerBackups(connection: SSHConnection, remotePath: string): Promise<{name: string, path: string, timestamp: Date}[]> {
    assertCapability(connection, 'supportsServerBackup');
    try {
      const ext = path.posix.extname(remotePath);
      const baseName = path.posix.basename(remotePath, ext);
      if (isWindowsServer(connection)) {
        const sameFile = (one: string) => one.toLowerCase() === remotePath.toLowerCase();
        return (await listWindowsBackups(connection)).filter((b) => !b.isDirectory && b.originalPath && sameFile(b.originalPath));
      }
      const glob = (text: string) => text.replace(/[*?[\]\\]/g, '\\$&');
      const backups = await this.readServerBackups(connection, `${glob(baseName)}${BACKUP_TIME_GLOB}${glob(ext)}`);

      // Backup names carry no directory, so /d1/x.txt and /d2/x.txt share names: drop
      // backups recorded for a different file. Backups without a record (older versions,
      // failed append) stay listed, as before.
      const files = backups.filter((b) => (b.originalPath ?? remotePath) === remotePath);
      diagLog('file-service', 'list-server-backups', { connectionId: connection.id, remotePath, found: files.length, sameName: backups.length });
      return files;
    } catch {
      return [];
    }
  }

  /**
   * Show diff between current server file and a server backup
   */
  async showServerBackupDiff(connection: SSHConnection, remotePath: string, backupPath: string): Promise<void> {
    try {
      // Download both files to temp for diff
      const currentContent = await this.readRemoteFile(connection, remotePath);
      const backupContent = await connection.readFile(backupPath);

      const currentTempPath = this.auxTempPath('current', connection.id, remotePath);
      const backupTempPath = this.auxTempPath('backup', connection.id, backupPath);

      fs.writeFileSync(currentTempPath, currentContent);
      fs.writeFileSync(backupTempPath, backupContent);

      const currentUri = vscode.Uri.file(currentTempPath);
      const backupUri = vscode.Uri.file(backupTempPath);

      await vscode.commands.executeCommand(
        'vscode.diff',
        backupUri,
        currentUri,
        `${path.basename(remotePath)} (Backup ↔ Current)`
      );
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to show diff: ${(error as Error).message}`));
    }
  }

  /**
   * Show changes for a file (diff between server backup and current version)
   */
  async showChanges(connection: SSHConnection, remotePath: string): Promise<void> {
    // First check if there's a mapping with a server backup path
    for (const mapping of this.fileMappings.values()) {
      if (mapping.connectionId === connection.id && mapping.remotePath === remotePath && mapping.serverBackupPath) {
        await this.showServerBackupDiff(connection, remotePath, mapping.serverBackupPath);
        return;
      }
    }

    // Fallback: list server backups and use the earliest one (original)
    const backups = await this.listServerBackups(connection, remotePath);
    if (backups.length > 0) {
      const earliest = backups[backups.length - 1]; // oldest = original
      await this.showServerBackupDiff(connection, remotePath, earliest.path);
    } else {
      vscode.window.showInformationMessage('No backup found for this file');
    }
  }

  /**
   * Restore a file from server backup
   */
  async restoreFromServerBackup(connection: SSHConnection, remotePath: string, backupPath: string): Promise<boolean> {
    assertCapability(connection, 'supportsServerBackup');
    try {
      // Create backup of current version before restoring
      await this.createServerBackup(connection, remotePath);

      // Restore from backup (single-quote escaping prevents command injection)
      if (isWindowsServer(connection)) {
        await restoreOnWindows(connection, backupPath, remotePath);
      } else {
        const escBackupRestore = backupPath.replace(/'/g, "'\\''");
        const escRemoteRestore = remotePath.replace(/'/g, "'\\''");
        await connection.exec(`cp '${escBackupRestore}' '${escRemoteRestore}'`);
      }

      await this.showRestoredFiles(connection, remotePath);

      vscode.window.setStatusBarMessage(`$(check) Restored ${path.basename(remotePath)}`, 3000);
      return true;
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to restore: ${(error as Error).message}`));
      return false;
    }
  }

  /**
   * Show picker to select and restore from server backup
   */
  async showServerBackupPicker(connection: SSHConnection, remotePath: string): Promise<void> {
    const backups = await this.listServerBackups(connection, remotePath);

    if (backups.length === 0) {
      vscode.window.setStatusBarMessage(`$(info) No server backups found for ${path.basename(remotePath)}`, 3000);
      return;
    }

    const items = backups.map((backup, index) => ({
      label: `$(history) ${backup.timestamp.toLocaleString()}`,
      description: index === 0 ? '(Most Recent)' : '',
      detail: backup.name,
      backup,
    }));

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: `Select server backup for ${path.basename(remotePath)}`,
      ignoreFocusOut: true,
    });

    if (!selected) return;

    const action = await vscode.window.showQuickPick(
      [
        { label: '$(eye) View Diff', description: 'Compare backup with current version', value: 'diff' },
        { label: '$(history) Restore', description: 'Restore this backup to server', value: 'restore' },
      ],
      { placeHolder: 'What do you want to do?' }
    );

    if (!action) return;

    if (action.value === 'diff') {
      await this.showServerBackupDiff(connection, remotePath, selected.backup.path);
    } else if (action.value === 'restore') {
      const confirm = await vscode.window.showWarningMessage(
        `Restore "${path.basename(remotePath)}" from backup ${selected.backup.timestamp.toLocaleString()}?`,
        { modal: true },
        'Restore'
      );

      if (confirm === 'Restore') {
        await this.restoreFromServerBackup(connection, remotePath, selected.backup.path);
      }
    }
  }

  /**
   * Show combined backup logs (both local and server-side backups)
   */
  async showBackupLogs(connection: SSHConnection, remotePath: string): Promise<void> {
    const fileName = path.basename(remotePath);

    // Gather both local and server backups
    const localBackups = this.getBackupHistory(connection.id, remotePath);
    const serverBackups = await this.listServerBackups(connection, remotePath);

    if (localBackups.length === 0 && serverBackups.length === 0) {
      vscode.window.setStatusBarMessage(`$(info) No backups found for ${fileName}`, 3000);
      return;
    }

    // Build combined list of backup items
    interface BackupItem {
      label: string;
      description: string;
      detail: string;
      type: 'local' | 'server';
      localBackup?: BackupEntry;
      serverBackup?: { name: string; path: string; timestamp: Date };
    }

    const items: BackupItem[] = [];

    // Add local backups
    for (const backup of localBackups) {
      items.push({
        label: `$(file) ${new Date(backup.timestamp).toLocaleString()}`,
        description: 'Local backup',
        detail: `Size: ${formatFileSize(backup.content.length)} - Host: ${backup.hostName}`,
        type: 'local',
        localBackup: backup,
      });
    }

    // Add server backups
    for (const backup of serverBackups) {
      items.push({
        label: `$(server) ${backup.timestamp.toLocaleString()}`,
        description: 'Server backup',
        detail: backup.name,
        type: 'server',
        serverBackup: backup,
      });
    }

    // Sort by timestamp (newest first)
    items.sort((a, b) => {
      const timeA = a.type === 'local' ? a.localBackup!.timestamp : a.serverBackup!.timestamp.getTime();
      const timeB = b.type === 'local' ? b.localBackup!.timestamp : b.serverBackup!.timestamp.getTime();
      return timeB - timeA;
    });

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: `Backup history for ${fileName} (${items.length} backup${items.length > 1 ? 's' : ''})`,
      ignoreFocusOut: true,
    });

    if (!selected) return;

    // Show action menu
    const action = await vscode.window.showQuickPick(
      [
        { label: '$(eye) View Diff', description: 'Compare with current version', value: 'diff' },
        { label: '$(history) Restore', description: 'Restore this backup', value: 'restore' },
      ],
      { placeHolder: 'What do you want to do?' }
    );

    if (!action) return;

    if (selected.type === 'local') {
      if (action.value === 'diff') {
        // Show diff for local backup
        await this.showLocalBackupDiff(connection, remotePath, selected.localBackup!);
      } else {
        const confirm = await vscode.window.showWarningMessage(
          `Restore "${fileName}" from local backup ${new Date(selected.localBackup!.timestamp).toLocaleString()}?`,
          { modal: true },
          'Restore'
        );
        if (confirm === 'Restore') {
          await this.revertToBackup(connection, remotePath, selected.localBackup!);
        }
      }
    } else {
      if (action.value === 'diff') {
        await this.showServerBackupDiff(connection, remotePath, selected.serverBackup!.path);
      } else {
        const confirm = await vscode.window.showWarningMessage(
          `Restore "${fileName}" from server backup ${selected.serverBackup!.timestamp.toLocaleString()}?`,
          { modal: true },
          'Restore'
        );
        if (confirm === 'Restore') {
          await this.restoreFromServerBackup(connection, remotePath, selected.serverBackup!.path);
        }
      }
    }
  }

  /**
   * Show diff between current file and a local backup
   */
  private async showLocalBackupDiff(connection: SSHConnection, remotePath: string, backup: BackupEntry): Promise<void> {
    try {
      // Get current content from server
      const currentContent = await this.readRemoteFile(connection, remotePath);

      const currentTempPath = this.auxTempPath('current', connection.id, remotePath);
      const backupTempPath = this.auxTempPath('local-backup', connection.id, remotePath);

      fs.writeFileSync(currentTempPath, currentContent);
      fs.writeFileSync(backupTempPath, backup.content);

      const currentUri = vscode.Uri.file(currentTempPath);
      const backupUri = vscode.Uri.file(backupTempPath);

      await vscode.commands.executeCommand(
        'vscode.diff',
        backupUri,
        currentUri,
        `${path.basename(remotePath)} (Local Backup ↔ Current)`
      );
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to show diff: ${(error as Error).message}`));
    }
  }

  /**
   * Open server backup folder in terminal or show listing
   */
  async openServerBackupFolder(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsServerBackup');
    try {
      const backups = await this.listAllServerBackups(connection);

      if (backups.length === 0) {
        vscode.window.setStatusBarMessage(`$(info) No server backups found on ${connection.host.name}`, 3000);
        return;
      }
      const folder = path.posix.dirname(backups[0].path);

      // Show in output panel
      const outputChannel = vscode.window.createOutputChannel(`SSH Lite - Server Backups (${connection.host.name})`);
      outputChannel.clear();
      outputChannel.appendLine(`=== Server Backup Folder: ${folder} ===`);
      outputChannel.appendLine(`=== Host: ${connection.host.name} (${connection.host.username}@${connection.host.host}) ===`);
      outputChannel.appendLine('');
      for (const backup of backups) {
        outputChannel.appendLine(`${backup.timestamp.toLocaleString()}  ${formatFileSize(backup.size)}  ${backup.path}`);
      }
      outputChannel.show();

      // Also offer to open terminal at that location
      const action = await vscode.window.showInformationMessage(
        `Server backups listed in output panel`,
        'Open Terminal Here',
        'Clear All Backups'
      );

      if (action === 'Open Terminal Here') {
        // Import TerminalService and open terminal with cd command
        const { TerminalService, cdCommand } = await import('./TerminalService');
        const terminalService = TerminalService.getInstance();
        const terminal = await terminalService.createTerminal(connection);
        if (terminal) {
          terminal.sendText(isWindowsServer(connection) ? cdCommand(folder, true) : `cd ${folder}`);
        }
      } else if (action === 'Clear All Backups') {
        const confirm = await vscode.window.showWarningMessage(
          `Clear all server backups of ${connection.host.username} on ${connection.host.name}?`,
          { modal: true },
          'Clear'
        );
        if (confirm === 'Clear') {
          const count = await this.clearServerBackups(connection);
          vscode.window.setStatusBarMessage(`$(check) Cleared ${count} backup(s)`, 3000);
        }
      }
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to access server backup folder: ${(error as Error).message}`));
    }
  }

  /**
   * Clean up old server backups based on retention settings
   */
  async cleanupServerBackups(connection: SSHConnection): Promise<number> {
    if (!hasCapability(connection, 'supportsServerBackup')) {
      return 0; // FTP keeps no server-side backups; nothing to clean up.
    }
    const config = vscode.workspace.getConfiguration('sshLite');
    const retentionHours = config.get<number>('tempFileRetentionHours', 504);

    if (retentionHours <= 0) {
      return 0;
    }

    try {
      if (isWindowsServer(connection)) {
        return (await clearWindowsBackups(connection, new Date(Date.now() - retentionHours * 3600_000))).deleted;
      }
      // Count while deleting in a single pipeline (find -print -delete outputs each deleted file)
      const retentionMinutes = retentionHours * 60;
      const result = await this.runScript(connection,
        `u=$(id -u) && find "${SERVER_BACKUP_FOLDER}-$u" ${SERVER_BACKUP_FOLDER} -type f -user "$u" ` +
        `-name "*${BACKUP_TIME_GLOB}*" -mmin +${retentionMinutes} -print -delete 2>/dev/null | wc -l || echo 0`, []);

      const deletedCount = parseInt(result.trim(), 10) || 0;
      return deletedCount;
    } catch {
      return 0;
    }
  }

  /**
   * Delete all server backups of the connection's account, also those of earlier versions.
   * Throws when some are still there afterwards.
   */
  async clearServerBackups(connection: SSHConnection): Promise<number> {
    assertCapability(connection, 'supportsServerBackup');
    if (isWindowsServer(connection)) {
      const { deleted, left } = await clearWindowsBackups(connection);
      if (left > 0) { throw new Error(`${left} of ${deleted + left} backup(s) could not be deleted`); }
      return deleted;
    }
    const own = 'find . ! -name . -prune -type f -user "$u"';
    // Another window can make a backup meanwhile, so only the files that were found are looked at again
    const each = 'rm -f -- "$@" 2>/dev/null; for f; do if [ -e "$f" ] || [ -L "$f" ]; then echo left; else echo gone; fi; done';
    const script = 'u=$(id -u) || exit 1; n=0; left=0; ' +
      'clear() { [ -d "$1" ] && [ ! -L "$1" ] && cd "$1" || return 0; ' +
      `r=$(${own} -name "$2" -exec sh -c '${each}' sh {} + 2>/dev/null); ` +
      'n=$((n + $(echo "$r" | grep -c .))); left=$((left + $(echo "$r" | grep -c left))); ' +
      `[ -n "$(${own} -name "$2" -print 2>/dev/null)" ] || ${own} -name ${SERVER_BACKUP_INDEX} -exec rm -f {} + 2>/dev/null; }; ` +
      `clear "${SERVER_BACKUP_FOLDER}-$u" "$1"; clear "${SERVER_BACKUP_FOLDER}" "$1"; echo "SSHLITE_CLEARED $n $left"`;
    const result = /SSHLITE_CLEARED (\d+) (\d+)/.exec(await this.runScript(connection, script, [`*${BACKUP_TIME_GLOB}*`]));
    infoLog('file-service', 'server-backups-cleared', { connectionId: connection.id, found: result?.[1], left: result?.[2] });
    if (!result) {
      throw new Error('the server did not confirm that the backups are deleted');
    }
    if (result[2] !== '0') {
      throw new Error(`${result[2]} of ${result[1]} backup(s) could not be deleted`);
    }
    return parseInt(result[1], 10);
  }

  /**
   * Setup listener for file saves
   */
  private setupSaveListener(): void {
    this.saveListenerDisposable = vscode.workspace.onDidSaveTextDocument((document) => {
      this.handleFileSave(document);
    });
  }

  /**
   * Handle file save event
   */
  private handleFileSave(document: vscode.TextDocument): void {
    const localPath = normalizeLocalPath(document.uri.fsPath);

    console.log(`[SSH Lite Save] onDidSaveTextDocument fired: ${path.basename(localPath)}`);

    // Check if we should skip this save (used after loading to clear dirty state)
    if (this.skipNextSave.has(localPath)) {
      this.skipNextSave.delete(localPath);
      console.log(`[SSH Lite Save] SKIPPED: skipNextSave was set for ${path.basename(localPath)}`);
      return;
    }

    const config = vscode.workspace.getConfiguration('sshLite');
    const autoUpload = config.get<boolean>('autoUploadOnSave', true);

    if (!autoUpload) {
      console.log(`[SSH Lite Save] SKIPPED: autoUploadOnSave is disabled`);
      return;
    }

    let mapping = this.fileMappings.get(localPath);

    if (!mapping) {
      // Check for case mismatch (Windows: document.uri.fsPath may lowercase drive letter)
      const mapKeys = Array.from(this.fileMappings.keys());
      const matchIgnoreCase = mapKeys.find(k => k.toLowerCase() === localPath.toLowerCase());
      if (matchIgnoreCase) {
        console.log(`[SSH Lite Save] Case mismatch fixed: fsPath="${localPath}" vs mapKey="${matchIgnoreCase}"`);
        mapping = this.fileMappings.get(matchIgnoreCase)!;
        // Re-register with normalized key so future lookups work
        this.fileMappings.set(localPath, mapping);
        this._onFileMappingsChanged.fire();
      } else {
        console.log(`[SSH Lite Save] SKIPPED: no file mapping for ${localPath} (${mapKeys.length} mappings registered)`);
        return;
      }
    }

    // Capture content immediately at save time - do NOT defer getText() into the
    // setTimeout callback, because the document may be disposed (tab closed) by then
    const textContent = withByteOrderMark(localPath, document.getText());

    const fileName = path.basename(mapping.remotePath);

    console.log(`[SSH Lite Save] Uploading ${fileName} (${textContent.length} chars) to ${mapping.connectionId}:${mapping.remotePath}`);

    // Show immediate status bar feedback (store disposable to dismiss on completion)
    const prevSpinner = this.uploadSpinners.get(localPath);
    if (prevSpinner) { prevSpinner.dispose(); }
    this.uploadSpinners.set(
      localPath,
      vscode.window.setStatusBarMessage(`$(sync~spin) Uploading ${fileName}...`, 30000)
    );

    // Track upload state for tab decoration (↑ badge while uploading)
    this.uploadingFiles.add(localPath);
    this.failedUploadFiles.delete(localPath); // Clear previous failure on new save attempt
    this._onUploadStateChanged.fire();

    // Debounce uploads
    const debounceMs = config.get<number>('uploadDebounceMs', 500);

    // Cancel any existing pending upload for this file
    const existingPending = this.pendingUploads.get(localPath);
    if (existingPending) {
      clearTimeout(existingPending.timer);
      console.log(`[SSH Lite Save] Cancelled previous pending upload for ${fileName}`);
    }

    const uploadFn = async () => {
      console.log(`[SSH Lite Save] Debounce fired, starting upload for ${fileName}`);
      this.pendingUploads.delete(localPath);
      try {
        await this.queueUpload(
          localPath, mapping,
          () => this.uploadFileWithAudit(mapping, textContent),
          async () => await this.confirmUpload(mapping, textContent) && await this.confirmNotUtf8(mapping)
        );
        console.log(`[SSH Lite Save] Upload completed for ${fileName}`);
      } catch (err) {
        console.log(`[SSH Lite Save] Upload FAILED for ${fileName}: ${(err as Error).message}`);
      }
    };

    const timer = setTimeout(uploadFn, debounceMs);
    this.pendingUploads.set(localPath, { timer, uploadFn });
  }

  /** Write a file to the server when it is its turn. Moves, cleanups and later uploads of the file wait for it. */
  private async queueUpload(
    localPath: string, mapping: FileMapping, upload: () => Promise<void>, confirm?: () => Promise<boolean>
  ): Promise<void> {
    const previous = this.pendingUploadPromises.get(localPath);
    const run = async () => {
      // Ask first, wait after: a newer question replaces an older one, so saving
      // five times leaves one question, not five in a row.
      const confirmed = !confirm || await confirm();
      // One upload per file at a time, in the order saved: two writes to the same
      // file at once could leave the older text, or a mix, on the server. Also wait
      // when declined: moves look at the latest entry only, and `previous` may still run.
      await previous?.catch(() => undefined);
      if (!confirmed) {
        return;
      }
      // Saved while the file is being moved: upload once it has arrived, to its new
      // place. The old path is about to disappear, and the edit with it (issue #18).
      // Look again each time: a folder can be on its way with the file it just received.
      const moving = () => [...this.activeMoves].find((m) => this.isMappingUnder(mapping, m.connectionId, m.path));
      for (let move = moving(); move; move = moving()) {
        await move.done;
      }
      await upload();
    };
    const promise = run();
    this.pendingUploadPromises.set(localPath, promise);
    try {
      await promise;
    } finally {
      if (this.pendingUploadPromises.get(localPath) === promise) {
        this.pendingUploadPromises.delete(localPath); // a later save may have queued behind this one
      }
    }
  }

  /**
   * Flush any pending debounced upload for a file (run it immediately)
   * Called when a document is closed to ensure edits are uploaded before the tab is gone
   */
  private async flushPendingUpload(localPath: string): Promise<void> {
    // First: flush any debounced upload that hasn't fired yet
    const pending = this.pendingUploads.get(localPath);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingUploads.delete(localPath);
      await pending.uploadFn();
      return;
    }

    // Second: wait for any in-flight upload to complete
    const inFlight = this.pendingUploadPromises.get(localPath);
    if (inFlight) {
      await inFlight;
    }
  }

  /**
   * Ask before uploading when `sshLite.confirmUpload` is on. False means: do not upload.
   */
  private async confirmUpload(mapping: FileMapping, newContent: string): Promise<boolean> {
    const connection = ConnectionManager.getInstance().getConnection(mapping.connectionId);
    if (!connection) {
      return true; // uploadFileWithAudit reports the lost connection
    }

    // Check if upload confirmation is enabled
    const config = vscode.workspace.getConfiguration('sshLite');
    if (config.get<boolean>('confirmUpload', false)) {
      const fileName = path.basename(mapping.remotePath);
      const fileSize = Buffer.byteLength(newContent, 'utf-8');
      const oldSize = mapping.originalContent ? Buffer.byteLength(mapping.originalContent, 'utf-8') : 0;
      const sizeDiff = fileSize - oldSize;
      const sizeDiffStr = sizeDiff >= 0 ? `+${formatFileSize(sizeDiff)}` : `-${formatFileSize(Math.abs(sizeDiff))}`;

      // Show detailed confirmation with file info
      const items = [
        {
          label: '$(cloud-upload) Upload',
          description: 'Upload file to server',
          detail: `${fileName} → ${connection.host.name}:${mapping.remotePath}`,
          value: 'upload',
        },
        {
          label: '$(eye) View Changes',
          description: 'Compare local changes with server version',
          detail: `Size: ${formatFileSize(fileSize)} (${sizeDiffStr})`,
          value: 'diff',
        },
        {
          label: '$(x) Cancel',
          description: 'Cancel upload',
          detail: 'Changes will remain in local editor only',
          value: 'cancel',
        },
      ];

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: `Upload "${fileName}" to ${connection.host.name}?`,
        title: 'Confirm File Upload',
        ignoreFocusOut: true,
      });

      if (!selected || selected.value === 'cancel') {
        this.uploadSpinners.get(mapping.localPath)?.dispose();
        this.uploadSpinners.delete(mapping.localPath);
        vscode.window.setStatusBarMessage(`$(x) Upload cancelled`, 2000);
        this.uploadingFiles.delete(mapping.localPath);
        this._onUploadStateChanged.fire();
        return false;
      }

      if (selected.value === 'diff') {
        // Show diff before upload
        await this.showUploadDiff(mapping, newContent);
        this.uploadSpinners.get(mapping.localPath)?.dispose();
        this.uploadSpinners.delete(mapping.localPath);
        this.uploadingFiles.delete(mapping.localPath);
        this._onUploadStateChanged.fire();
        return false; // User can save again after reviewing
      }
    }
    return true;
  }

  /**
   * Ask before saving a file that is not UTF-8 on the server. An upload is always UTF-8, so every
   * other character would be changed there, also in lines that nobody touched. The editor may have
   * lost them already: it shows U+FFFD for bytes that it cannot read. False means: do not upload.
   */
  private async confirmNotUtf8(mapping: FileMapping, sudoPassword?: string): Promise<boolean> {
    const connection = ConnectionManager.getInstance().getConnection(mapping.connectionId);
    // Bytes that are not UTF-8 always leave U+FFFD in the text, so other files need no check
    if (!connection || mapping.originalContent?.includes('\uFFFD') === false) {
      return true;
    }
    try {
      const content = await this.readRemoteFile(connection, mapping.remotePath).catch((error) => {
        if (!sudoPassword || !this.isPermissionDenied(error as Error)) { throw error; }
        return connection.sudoReadFile(mapping.remotePath, sudoPassword);
      });
      if (isUtf8(content)) {
        return true;
      }
    } catch (error) {
      infoLog('file-service', 'encoding-check-failed', { connectionId: connection.id, remotePath: mapping.remotePath, errorMessage: (error as Error).message });
      if (mapping.originalContent === undefined) {
        return true; // nothing says that it is not UTF-8, for example a file that is no longer there
      }
    }

    const fileName = path.posix.basename(mapping.remotePath);
    const answer = await vscode.window.showWarningMessage(
      `${fileName} is not UTF-8 on ${connection.host.name}. Upload it as UTF-8?`,
      {
        modal: true,
        detail: 'SSH Lite saves text as UTF-8 only. Accented letters and other characters outside plain English would be ' +
          'changed on the server, also in lines you did not edit, and may be lost for good. ' +
          'Without the upload, the file on the server stays as it is and your changes stay in the local copy.',
      },
      'Upload Anyway'
    );
    infoLog('file-service', 'not-utf8', { connectionId: connection.id, remotePath: mapping.remotePath, upload: answer === 'Upload Anyway' });
    if (answer === 'Upload Anyway') {
      mapping.originalContent = ''; // no "Revert" to this text: it would write the lost characters
      return true;
    }
    this.uploadSpinners.get(mapping.localPath)?.dispose();
    this.uploadSpinners.delete(mapping.localPath);
    vscode.window.setStatusBarMessage(`$(x) Not uploaded: ${fileName}`, 5000);
    this.uploadingFiles.delete(mapping.localPath);
    this.failedUploadFiles.add(mapping.localPath);
    this._onUploadStateChanged.fire();
    return false;
  }

  /**
   * Upload a file after save with audit logging
   */
  private async uploadFileWithAudit(mapping: FileMapping, newContent: string): Promise<void> {
    const connectionManager = ConnectionManager.getInstance();
    const connection = connectionManager.getConnection(mapping.connectionId);

    console.log(`[SSH Lite Save] uploadFileWithAudit: ${path.basename(mapping.remotePath)}, connection=${connection ? 'active' : 'NULL'}, content=${newContent.length} chars`);

    if (!connection) {
      const fileName = path.basename(mapping.remotePath);
      console.log(`[SSH Lite Save] FAILED: no connection for ${mapping.connectionId}`);
      vscode.window.showWarningMessage(
        unlinked(`Cannot save ${fileName}: connection to ${describeHostId(mapping.connectionId)} is no longer active`)
      );
      this.uploadSpinners.get(mapping.localPath)?.dispose();
      this.uploadSpinners.delete(mapping.localPath);
      vscode.window.setStatusBarMessage(`$(error) Save failed: ${fileName} (disconnected)`, 5000);
      // Mark upload failed — tab shows ✗ badge via FileDecorationProvider
      this.uploadingFiles.delete(mapping.localPath);
      this.failedUploadFiles.add(mapping.localPath);
      this._onUploadStateChanged.fire();
      return;
    }

    // Save backup of old content before upload
    const oldContent = mapping.originalContent || '';
    if (oldContent) {
      this.saveBackup(
        connection.id,
        mapping.remotePath,
        oldContent,
        connection.host.name
      );
    }

    try {
      const content = Buffer.from(newContent, 'utf-8');
      console.log(`[SSH Lite Save] Writing ${content.length} bytes to ${connection.host.name}:${mapping.remotePath}`);
      // Use CommandGuard for activity tracking
      await this.commandGuard.writeFile(connection, mapping.remotePath, content, {
        description: `Save: ${path.basename(mapping.remotePath)}`,
        detail: `${formatFileSize(content.length)} to ${connection.host.name}`,
      });
      console.log(`[SSH Lite Save] Write SUCCESS for ${path.basename(mapping.remotePath)}`);

      // Log to audit trail with diff
      this.auditService.logEdit(
        connection.id,
        connection.host.name,
        connection.host.username,
        mapping.remotePath,
        mapping.localPath,
        oldContent,
        newContent,
        true
      );

      // Update original content and size for next diff and smart refresh
      mapping.originalContent = newContent;
      mapping.lastRemoteSize = content.length;
      mapping.lastStatSize = undefined;
      mapping.lastSyncTime = Date.now();
      this.markSynced(mapping);

      // Clear upload state — upload succeeded, tab badge removed
      this.uploadingFiles.delete(mapping.localPath);
      this.failedUploadFiles.delete(mapping.localPath);
      this._onUploadStateChanged.fire();

      // Dismiss spinner before showing success message
      this.uploadSpinners.get(mapping.localPath)?.dispose();
      this.uploadSpinners.delete(mapping.localPath);

      // Show success notification with filename
      const fileName = path.basename(mapping.remotePath);
      vscode.window.setStatusBarMessage(
        `$(cloud-upload) Saved ${fileName} to ${connection.host.name}`,
        5000
      );

      // Offer revert if backups available
      const backups = this.getBackupHistory(connection.id, mapping.remotePath);
      if (backups.length > 0) {
        vscode.window.showInformationMessage(
          unlinked(`Saved ${fileName} to ${connection.host.name}`),
          'Revert'
        ).then((action) => {
          if (action === 'Revert') {
            this.showRevertPicker(connection, mapping.remotePath);
          }
        });
      }
    } catch (error) {
      const err = error as Error;

      // Mark upload failed — tab shows ✗ badge via FileDecorationProvider
      this.uploadingFiles.delete(mapping.localPath);
      this.failedUploadFiles.add(mapping.localPath);
      this._onUploadStateChanged.fire();
      // Dismiss spinner before showing error message
      this.uploadSpinners.get(mapping.localPath)?.dispose();
      this.uploadSpinners.delete(mapping.localPath);

      const asked = this.deniedSaves.get(mapping.localPath);
      if (asked) {
        asked.text = newContent; // the question that is open is now about this text
      }
      // Permission denied — offer sudo retry before showing normal error. Nobody waits for
      // the answer: later saves are uploaded meanwhile.
      if (this.isPermissionDenied(err) && !connection.sudoMode && connection.capabilities.supportsSudo) {
        if (!asked) {
          void this.offerSudoSave(connection, mapping, newContent, err);
        }
        return;
      }
      this.reportFailedSave(connection, mapping, newContent, err);
    }
  }

  private reportFailedSave(connection: SSHConnection, mapping: FileMapping, newContent: string, err: Error): void {
    const fileName = path.basename(mapping.remotePath);
    // Log failed upload
    this.auditService.logEdit(
      connection.id,
      connection.host.name,
      connection.host.username,
      mapping.remotePath,
      mapping.localPath,
      mapping.originalContent || '',
      newContent,
      false,
      err.message
    );
    vscode.window.showErrorMessage(unlinked(`Failed to save ${fileName}: ${err.message}`));
    vscode.window.setStatusBarMessage(`$(error) Save failed: ${fileName}`, 5000);
  }

  /**
   * Ask whether to save with sudo what was refused by permission, once per file: a newer
   * refused save replaces the text (`deniedSaves`). When the file reaches the server in
   * another way first, the answer no longer matters.
   */
  private async offerSudoSave(connection: SSHConnection, mapping: FileMapping, newContent: string, error: Error): Promise<void> {
    const { localPath } = mapping;
    const denied = { text: newContent };
    this.deniedSaves.set(localPath, denied);
    const isCurrent = () => this.deniedSaves.get(localPath) === denied;

    const saveWithSudo = async (password: string): Promise<void> => {
      if (!isCurrent()) { return; }
      this.assertNotMovedAway(connection, mapping);
      const current = this.currentConnection(connection);
      const { text } = denied;
      const oldContent = mapping.originalContent || '';
      const content = Buffer.from(text, 'utf-8');
      if (current.sudoMode) {
        // "Sudo All" was chosen — CommandGuard now routes through sudo
        await this.commandGuard.writeFile(current, mapping.remotePath, content);
      } else {
        // "Sudo Once" — use explicit sudo write
        await this.commandGuard.sudoWriteFile(current, mapping.remotePath, content, password);
      }

      // Success — update state
      this.auditService.logEdit(
        connection.id, connection.host.name, connection.host.username,
        mapping.remotePath, localPath,
        oldContent, text, true
      );
      mapping.originalContent = text;
      mapping.lastRemoteSize = content.length;
      mapping.lastStatSize = undefined;
      mapping.lastSyncTime = Date.now();
      this.markSynced(mapping);

      vscode.window.setStatusBarMessage(
        `$(cloud-upload) Saved ${path.basename(mapping.remotePath)} to ${connection.host.name} (sudo)`, 5000
      );
    };

    try {
      const handled = await this.handlePermissionDenied(connection, path.basename(mapping.remotePath),
        (password) => this.queueUpload(localPath, mapping, () => saveWithSudo(password),
          async () => !isCurrent() || await this.confirmNotUtf8(mapping, password)));
      if (!handled && isCurrent()) {
        this.reportFailedSave(connection, mapping, denied.text, error);
      }
    } catch (err) {
      infoLog('file-service', 'sudo-save-failed', { connectionId: connection.id, remotePath: mapping.remotePath, errorMessage: (err as Error).message });
    } finally {
      if (isCurrent()) { this.deniedSaves.delete(localPath); }
    }
  }

  /** A write that waited for a move must not go to the old server when the file went to another one. */
  private assertNotMovedAway(connection: SSHConnection, mapping: FileMapping): void {
    if (mapping.connectionId !== connection.id) {
      throw new Error('the file was moved to another server meanwhile. Save it again.');
    }
  }

  /**
   * Show diff between local changes and original content
   */
  private async showUploadDiff(mapping: FileMapping, newContent: string): Promise<void> {
    try {
      const oldContent = mapping.originalContent || '';

      // Create temp files for diff
      const oldTempPath = this.auxTempPath('diff-old', mapping.connectionId, mapping.remotePath);
      const newTempPath = this.auxTempPath('diff-new', mapping.connectionId, mapping.remotePath);

      fs.writeFileSync(oldTempPath, oldContent);
      fs.writeFileSync(newTempPath, newContent);

      const oldUri = vscode.Uri.file(oldTempPath);
      const newUri = vscode.Uri.file(newTempPath);

      await vscode.commands.executeCommand(
        'vscode.diff',
        oldUri,
        newUri,
        `${path.basename(mapping.remotePath)} (Server ↔ Your Changes)`
      );
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to show diff: ${(error as Error).message}`));
    }
  }

  /**
   * Show picker for selecting backup to revert to
   */
  async showRevertPicker(connection: SSHConnection, remotePath: string): Promise<void> {
    const backups = this.getBackupHistory(connection.id, remotePath);

    if (backups.length === 0) {
      vscode.window.setStatusBarMessage('$(info) No backups available for this file', 3000);
      return;
    }

    const items = backups.map((backup, index) => ({
      label: `$(history) ${new Date(backup.timestamp).toLocaleString()}`,
      description: index === 0 ? '(Most Recent)' : '',
      detail: `${formatFileSize(backup.content.length)} - ${backup.hostName}`,
      backup,
    }));

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: `Select backup to revert ${path.basename(remotePath)}`,
      ignoreFocusOut: true,
    });

    if (selected) {
      const confirm = await vscode.window.showWarningMessage(
        `Revert "${path.basename(remotePath)}" to backup from ${new Date(selected.backup.timestamp).toLocaleString()}?`,
        { modal: true },
        'Revert'
      );

      if (confirm === 'Revert') {
        await this.revertToBackup(connection, remotePath, selected.backup);
      }
    }
  }

  /**
   * Start global refresh timer for all opened files
   * Prioritizes focused file, then refreshes others
   */
  private startGlobalRefreshTimer(): void {
    const config = vscode.workspace.getConfiguration('sshLite');
    const refreshInterval = config.get<number>('fileRefreshIntervalSeconds', 0);

    if (refreshInterval <= 0) {
      return;
    }

    // Clear existing timer
    if (this.globalRefreshTimer) {
      clearInterval(this.globalRefreshTimer);
    }

    this.globalRefreshTimer = setInterval(async () => {
      // Skip if previous refresh cycle is still running
      if (this.globalRefreshRunning) {
        return;
      }
      this.globalRefreshRunning = true;
      try {
        await this.refreshOpenedFiles();
      } finally {
        this.globalRefreshRunning = false;
      }
    }, refreshInterval * 1000);
  }

  /**
   * Stop global refresh timer
   */
  private stopGlobalRefreshTimer(): void {
    if (this.globalRefreshTimer) {
      clearInterval(this.globalRefreshTimer);
      this.globalRefreshTimer = null;
    }
  }

  /**
   * Refresh all opened files - focused file first, then others
   * Uses per-connection tracking to allow parallel refresh of different connections
   */
  private async refreshOpenedFiles(): Promise<void> {
    if (this.fileMappings.size === 0) {
      return;
    }

    const activeEditor = vscode.window.activeTextEditor;
    const focusedPath = activeEditor ? normalizeLocalPath(activeEditor.document.uri.fsPath) : undefined;

    // Group mappings by connectionId for parallel refresh
    // Create snapshot to avoid concurrent modification during iteration
    const mappingsByConnection = new Map<string, Array<[string, FileMapping]>>();
    const mappingsSnapshot = Array.from(this.fileMappings.entries());
    for (const [localPath, mapping] of mappingsSnapshot) {
      const group = mappingsByConnection.get(mapping.connectionId) || [];
      group.push([localPath, mapping]);
      mappingsByConnection.set(mapping.connectionId, group);
    }

    // Refresh each connection's files in parallel (but files within each connection sequentially)
    const refreshPromises: Promise<void>[] = [];

    for (const [connectionId, mappings] of mappingsByConnection) {
      // Skip if this connection is already refreshing
      if (this.refreshingConnections.has(connectionId)) {
        continue;
      }

      this.refreshingConnections.add(connectionId);

      const refreshConnection = async () => {
        try {
          // Find focused file for this connection
          const focusedMapping = focusedPath ? mappings.find(([lp]) => lp === focusedPath) : null;

          // Refresh focused file first if it belongs to this connection
          if (focusedMapping) {
            await this.refreshSingleFile(focusedMapping[0], focusedMapping[1], true);
          }

          // Refresh other non-focused files in this connection
          for (const [localPath, mapping] of mappings) {
            if (localPath !== focusedPath) {
              await this.refreshSingleFile(localPath, mapping, false);
            }
          }
        } finally {
          this.refreshingConnections.delete(connectionId);
        }
      };

      refreshPromises.push(refreshConnection());
    }

    // Wait for all connections to finish refreshing
    await Promise.all(refreshPromises);
  }

  /**
   * Get smart refresh threshold from configuration
   */
  private getSmartRefreshThreshold(): number {
    const config = vscode.workspace.getConfiguration('sshLite');
    return config.get<number>('smartRefreshThreshold', DEFAULT_SMART_REFRESH_THRESHOLD);
  }

  /**
   * Refresh a single file from remote using smart optimization
   * For files > threshold that grew: fetch only new bytes (tail)
   * For other cases: fetch entire file
   */
  private async refreshSingleFile(localPath: string, mapping: FileMapping, isFocused: boolean): Promise<void> {
    const connectionManager = ConnectionManager.getInstance();
    const connection = connectionManager.getConnection(mapping.connectionId);

    if (!connection) {
      return;
    }

    // Skip refresh if document has local edits (user is editing) or upload is pending/in-flight
    // Don't fetch from server while user is actively working on the file
    const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
    if (openDoc?.isDirty || this.pendingUploads.has(localPath) || this.pendingUploadPromises.has(localPath) || this.uploadingFiles.has(localPath)) {
      return;
    }

    // An SVG that is only shown in the image viewer is read again when it is opened, as other images
    if (!openDoc && isSvgFile(localPath)) {
      return;
    }

    // Check if local file still exists - if not, clean up the mapping
    if (!fs.existsSync(localPath)) {
      // Check if the document is still open in VS Code
      const document = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
      if (!document) {
        // File deleted and not open - remove mapping
        this.fileMappings.delete(localPath);
        return;
      }
      // Document is open but file deleted - recreate temp directory and file
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
    }

    // Try to acquire lock - if already locked, skip this refresh cycle
    const existingLock = this.fileOperationLocks.get(localPath);
    if (existingLock) {
      // Another operation is in progress, skip this refresh
      return;
    }

    const releaseLock = await this.acquireFileLock(localPath);

    let spinner: vscode.Disposable | undefined;

    // With Sudo Mode on, also a file that only root may read
    const sudoAllowed = Date.now() - (this.sudoRefreshes.get(mapping) ?? 0) >= SUDO_REFRESH_INTERVAL_MS;
    const read: RefreshRead = (plain, sudo) => this.withSudoMode(connection, plain, (password) => {
      if (!sudoAllowed) {
        throw new Error('Checked a moment ago');
      }
      this.sudoRefreshes.set(mapping, Date.now());
      return sudo(password);
    });

    try {
      // Step 1: Get current remote file stats
      const stats = await read(
        () => connection.stat(mapping.remotePath),
        (password) => connection.sudoStat(mapping.remotePath, password));
      const currentSize = stats.size;
      const currentMTime = stats.modifiedTime;
      const previousSize = mapping.lastRemoteSize ?? 0;
      const previousMTime = mapping.lastRemoteModTime ?? 0;
      const { lastSyncTime } = mapping;

      // FAST PATH: if size AND mtime are unchanged since the last sync, the
      // file is identical — skip the full re-download. Without this, the
      // poll-based watcher (used when the server lacks inotifywait/fswatch)
      // re-downloads the entire file every 1s because the size-grew check
      // below misses unchanged files. For a 50 MB file polled at 1 Hz this
      // pulls ~3 GB through ssh2 in 60 s and churns ~100 MB of heap per
      // poll on the extension host — when combined with an active wide
      // search, it crashes the host within a minute.
      if (previousSize > 0 && previousMTime > 0 &&
          (currentSize === previousSize || currentSize === mapping.lastStatSize) && currentMTime === previousMTime) {
        return;
      }

      // Shown only from here on: most checks end above, with nothing to read
      this.filesLoading.add(mapping.remotePath);
      this._onFileLoadingChanged.fire({ remotePath: mapping.remotePath, isLoading: true });
      if (isFocused) {
        spinner = vscode.window.setStatusBarMessage(`$(sync~spin) Refreshing ${path.basename(mapping.remotePath)}...`);
      }

      const smartThreshold = this.getSmartRefreshThreshold();

      // Step 2: Smart refresh decision tree
      // Use tail optimization if: threshold > 0, file is large, file did not shrink
      const grown = smartThreshold > 0 && previousSize > 0 && currentSize > smartThreshold && currentSize >= previousSize
        ? await this.readGrownFile(connection, mapping.remotePath, localPath, previousSize, read)
        : undefined;
      const usedSmartRefresh = grown !== undefined;
      if (grown && isFocused) {
        vscode.window.setStatusBarMessage(
          `$(zap) Smart refresh: ${path.basename(mapping.remotePath)} (+${formatFileSize(grown.length - previousSize)}, saved ${formatFileSize(previousSize)})`,
          2000
        );
      }
      // Otherwise (small, shrunk, first refresh, or changed elsewhere than at the end) - full download
      const content = grown ?? await read(
        () => connection.readFile(mapping.remotePath),
        (password) => connection.sudoReadFile(mapping.remotePath, password));
      // The file may have grown since its size was read: what counts next time is what was read
      const readSize = content.length;

      // Saved while the file was read: this is the text from before
      if (mapping.lastSyncTime !== lastSyncTime || this.isUploadUnderWay(localPath)) {
        return;
      }

      const newContent = content.toString('utf-8');

      // Step 3: Check if content actually changed
      if (newContent !== mapping.originalContent) {
        // Find if document is open in VS Code
        const document = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);

        if (!document?.isDirty && this.wouldLoseEdit(localPath, content)) {
          // The upload of this text failed. Do not read the same server version again and again.
          mapping.lastRemoteSize = readSize;
          mapping.lastStatSize = currentSize;
          mapping.lastRemoteModTime = currentMTime;
          if (document && !this.keptEditNotices.has(localPath)) {
            this.offerServerVersion(localPath, mapping, connection);
          }
        } else if (document && !document.isDirty) {
          // Document is open and clean - write to disk first, then revert to pick up changes
          fs.mkdirSync(path.dirname(localPath), { recursive: true });
          fs.writeFileSync(localPath, content);

          // Revert document to reload from disk (safer than WorkspaceEdit + save)
          // Note: revert does NOT trigger onDidSaveTextDocument, so no skipNextSave needed
          await this.showDiskVersion(document);

          // Update mapping after successful refresh — must track mtime too,
          // otherwise the fast-path skip in subsequent polls never kicks in.
          mapping.originalContent = newContent;
          mapping.lastRemoteSize = readSize;
          mapping.lastStatSize = currentSize;
          mapping.lastRemoteModTime = currentMTime;
          mapping.lastSyncTime = Date.now();
          this.markSynced(mapping, content);

          if (isFocused && !usedSmartRefresh) {
            vscode.window.setStatusBarMessage(`$(sync) Auto-refreshed ${path.basename(mapping.remotePath)}`, 2000);
          }
        } else if (document?.isDirty && isFocused) {
          // Only notify for focused file with unsaved changes
          this.offerReload(localPath, mapping, connection);
        } else if (!document) {
          // Document not open in editor - just update the file on disk
          fs.mkdirSync(path.dirname(localPath), { recursive: true });
          fs.writeFileSync(localPath, content);
          mapping.originalContent = newContent;
          mapping.lastRemoteSize = readSize;
          mapping.lastStatSize = currentSize;
          mapping.lastRemoteModTime = currentMTime;
          mapping.lastSyncTime = Date.now();
          this.markSynced(mapping, content);
        }
      } else {
        // Content unchanged but update size/mtime tracking so the fast-path
        // skip kicks in on the next poll.
        mapping.lastRemoteSize = readSize;
        mapping.lastStatSize = currentSize;
        mapping.lastRemoteModTime = currentMTime;
        // A tab of version 1.0.7 has no record yet: now it is known to be in sync
        const record = this.readMetadata(this.getMetadataFilePath(path.dirname(localPath)))[path.basename(localPath)];
        if (!record?.synced) {
          const same = fs.existsSync(localPath) && fs.readFileSync(localPath).equals(content); // then in whatever encoding
          this.saveFileMetadata(localPath, mapping.remotePath, mapping.connectionId, same ? content : newContent);
        }
      }
    } catch {
      // Ignore errors during refresh (connection might be temporarily down)
    } finally {
      spinner?.dispose();
      if (this.filesLoading.delete(mapping.remotePath)) {
        this._onFileLoadingChanged.fire({ remotePath: mapping.remotePath, isLoading: false });
      }
      releaseLock();
    }
  }

  /**
   * A file that did not shrink, made of the local copy and only the new end of the file on the
   * server, so that a growing log is not read again and again. The hash of the old part shows
   * that it is still the same there. Undefined when it is not, or when that cannot be told.
   */
  private async readGrownFile(
    connection: SSHConnection, remotePath: string, localPath: string, oldSize: number, read: RefreshRead
  ): Promise<Buffer | undefined> {
    if (!connection.capabilities.supportsExec) {
      return undefined;
    }
    try {
      const old = fs.readFileSync(localPath);
      if (old.length !== oldSize) {
        return undefined; // saved by the editor in another form
      }
      // The end first: a file that is replaced in between is then noticed by the hash
      let password: string | undefined;
      const newBytes = await read(
        () => connection.readFileTail(remotePath, oldSize),
        (given) => {
          password = given;
          return connection.sudoReadFile(remotePath, given, undefined, oldSize);
        });
      const hash = crypto.createHash('sha256').update(old).digest('hex');
      const output = isWindowsServer(connection) ? await hashStartOnWindows(connection, remotePath, oldSize) : await this.runScript(connection,
        'head -c "$2" < "$1" | { sha256sum 2>/dev/null || shasum -a 256; }', [remotePath, String(oldSize)], password);
      const unchanged = output.includes(hash);
      diagLog('file-service', 'smart-refresh', { connectionId: connection.id, remotePath, oldSize, newBytes: newBytes.length, unchanged });
      return unchanged ? Buffer.concat([old, newBytes]) : undefined;
    } catch (error) {
      diagLog('file-service', 'smart-refresh/failed', { connectionId: connection.id, remotePath, errorMessage: (error as Error).message });
      return undefined;
    }
  }

  /** Tell that the server has another text than the one the unsaved changes are based on. */
  private offerReload(localPath: string, mapping: FileMapping, connection: SSHConnection): void {
    vscode.window.showWarningMessage(
      unlinked(`Remote file "${path.basename(mapping.remotePath)}" changed. You have unsaved local changes.`),
      'Reload (lose changes)',
      'Keep local'
    ).then(async (action) => {
      if (action === 'Reload (lose changes)') {
        await this.reloadRemoteFile(localPath, mapping, connection);
      }
    });
  }

  /**
   * Refresh a single open file from the remote server
   * Used by the inline refresh button
   */
  async refreshOpenFile(connection: SSHConnection, remotePath: string): Promise<void> {
    // Find the local path for this remote file
    const localPath = this.findLocalPath(connection.id, remotePath);
    if (!localPath) {
      vscode.window.showWarningMessage('File is not currently open for editing');
      return;
    }

    const mapping = this.fileMappings.get(localPath);
    if (!mapping) {
      return;
    }

    // Acquire lock to prevent concurrent operations
    const releaseLock = await this.acquireFileLock(localPath);
    let hasLocalChanges = false;
    const spinner = vscode.window.setStatusBarMessage(`$(sync~spin) Refreshing ${path.basename(remotePath)}...`);

    try {

      // Ensure temp directory exists
      fs.mkdirSync(path.dirname(localPath), { recursive: true });

      const { lastSyncTime } = mapping;
      const content = await this.readRemoteFile(connection, remotePath);
      if (mapping.lastSyncTime !== lastSyncTime) {
        return; // saved meanwhile: this is the text from before
      }
      const newContent = content.toString('utf-8');

      // Find if document is open in VS Code
      const document = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);

      if (document?.isDirty || this.wouldLoseEdit(localPath, content)) {
        // Unsaved changes, or saved ones that never reached the server - ask user, see below
        hasLocalChanges = true;
        return;
      }

      if (document) {
        // Write to disk first as Buffer
        fs.writeFileSync(localPath, content);

        // Revert document to reload from disk (safer than WorkspaceEdit + save)
        // Note: revert does NOT trigger onDidSaveTextDocument, so no skipNextSave needed
        await this.showDiskVersion(document);
      } else {
        // Document not open in editor - just update the file on disk
        fs.writeFileSync(localPath, content);
      }

      // Update mapping including size for smart refresh
      mapping.originalContent = newContent;
      mapping.lastRemoteSize = content.length;
      mapping.lastStatSize = undefined;
      mapping.lastSyncTime = Date.now();
      this.markSynced(mapping, content);

      vscode.window.setStatusBarMessage(`$(check) Refreshed ${path.basename(remotePath)}`, 3000);
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to refresh file: ${(error as Error).message}`));
    } finally {
      spinner?.dispose();
      releaseLock();
      // Asked without the lock, which would block opening the file, and "Reload" reads the file again
      if (hasLocalChanges) {
        const action = await vscode.window.showWarningMessage(
          unlinked(`File "${path.basename(remotePath)}" has unsaved local changes. Reload from server?`),
          'Reload (lose changes)',
          'Cancel'
        );
        if (action === 'Reload (lose changes)') {
          await this.reloadRemoteFile(localPath, mapping, connection);
        }
      }
    }
  }

  /**
   * Reload a file from remote, dropping what the editor shows now. A save that is on its way
   * goes first, and text that is typed or saved while the file is read stays.
   */
  private async reloadRemoteFile(
    localPath: string,
    mapping: FileMapping,
    connection: SSHConnection
  ): Promise<void> {
    // A question may have been answered after a reconnect
    connection = this.currentConnection(connection);
    mapping = this.fileMappings.get(localPath) ?? mapping;
    const shownText = () => vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath)?.getText();
    const droppedText = shownText();
    await this.flushPendingUpload(localPath).catch(() => undefined);

    // Acquire lock to prevent concurrent operations
    const releaseLock = await this.acquireFileLock(localPath);

    try {
      const { lastSyncTime } = mapping;
      const content = await this.readRemoteFile(connection, mapping.remotePath);
      if (shownText() !== droppedText || mapping.lastSyncTime !== lastSyncTime || this.isUploadUnderWay(localPath)) {
        vscode.window.showWarningMessage(
          unlinked(`${path.posix.basename(mapping.remotePath)} was not reloaded: it was changed here while the server version was read.`));
        return;
      }
      const contentStr = content.toString('utf-8');

      // Ensure temp directory exists
      fs.mkdirSync(path.dirname(localPath), { recursive: true });

      // Write to disk first as Buffer
      fs.writeFileSync(localPath, content);

      // Refresh the document in VS Code
      const document = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
      if (document) {
        // Revert document to reload from disk (safer than WorkspaceEdit + save)
        // Note: revert does NOT trigger onDidSaveTextDocument, so no skipNextSave needed
        await this.showDiskVersion(document);
      }

      mapping.originalContent = contentStr;
      mapping.lastRemoteSize = content.length;
      mapping.lastStatSize = undefined;
      mapping.lastSyncTime = Date.now();
      this.markSynced(mapping, content);

      vscode.window.setStatusBarMessage(`$(sync) Reloaded ${path.basename(mapping.remotePath)}`, 3000);
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to reload file: ${(error as Error).message}`));
    } finally {
      releaseLock();
    }
  }

  /**
   * Show diff between local and remote
   */
  private async showRemoteDiff(
    localPath: string,
    mapping: FileMapping,
    connection: SSHConnection
  ): Promise<void> {
    try {
      const remoteContent = await this.readRemoteFile(connection, mapping.remotePath);
      const remoteTempPath = this.auxTempPath('remote', mapping.connectionId, mapping.remotePath);
      fs.writeFileSync(remoteTempPath, remoteContent);

      const localUri = vscode.Uri.file(localPath);
      const remoteUri = vscode.Uri.file(remoteTempPath);

      await vscode.commands.executeCommand(
        'vscode.diff',
        remoteUri,
        localUri,
        `${path.basename(mapping.remotePath)} (Remote ↔ Local)`
      );
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to show diff: ${(error as Error).message}`));
    }
  }

  /** From this size in bytes a file counts as large: the user is asked how to open it. */
  private getLargeFileThreshold(): number {
    const bytes = vscode.workspace.getConfiguration('sshLite').get<number>('largeFileSizeThreshold');
    return typeof bytes === 'number' && bytes > 0 ? bytes : DEFAULT_LARGE_FILE_THRESHOLD;
  }

  /**
   * Get progressive download threshold from configuration
   */
  private getProgressiveDownloadThreshold(): number {
    const config = vscode.workspace.getConfiguration('sshLite');
    return config.get<number>('progressiveDownloadThreshold', DEFAULT_PROGRESSIVE_CONFIG.threshold);
  }

  /**
   * Open a remote file for editing
   * Downloads content first, then opens editor to avoid corruption issues
   * Uses progressive download for large text files (>threshold)
   */
  /**
   * Find the local temp path of an already-OPEN document mirroring this remote
   * file, matched by connectionId + remotePath (NOT by the filename, which now
   * varies with the tab-prefix mode). Only counts files that have a live mapping
   * and are still open in an editor. Returns undefined if none.
   *
   * This is what lets a tab-prefix change (the `sshLite.editorTabPrefix` setting
   * or a per-host tabLabel) avoid producing two editable copies of one remote
   * file: the prefix is baked into the temp filename, so after a change the
   * recomputed local path differs and the path-keyed "already open" check below
   * would miss the existing tab. Two tabs mapped to one remote path could
   * silently overwrite each other on save, so we focus the existing one instead.
   */
  private findOpenLocalPathForRemote(connectionId: string, remotePath: string): string | undefined {
    for (const [localPath, mapping] of this.fileMappings) {
      if (mapping.connectionId === connectionId && mapping.remotePath === remotePath) {
        const isOpen = vscode.workspace.textDocuments.some(
          (d) => normalizeLocalPath(d.uri.fsPath) === localPath
        );
        if (isOpen) {
          return localPath;
        }
      }
    }
    return undefined;
  }

  /**
   * Download an image in FULL and open it with VS Code's built-in image
   * viewer (issue #12). No placeholder, no progressive download, no text
   * editor: partial or text-rendered image bytes show as garbage. Images are
   * not editable here, so no file mapping / watcher / upload-on-save is set up.
   * Except for SVG: it opens in the viewer too, but "Reopen Editor With... Text
   * Editor" can edit it, and that save must reach the server.
   */
  private async openImageFile(
    connection: SSHConnection,
    remoteFile: IRemoteFile,
    localPath: string
  ): Promise<void> {
    const download = async (): Promise<void> => {
      if (isSvgFile(localPath)) {
        await this.flushPendingUpload(localPath).catch(() => undefined);
      }
      const lastSyncTime = this.fileMappings.get(localPath)?.lastSyncTime;
      const content = await this.readRemoteFile(connection, remoteFile.path);
      if (isSvgFile(localPath)) {
        if (this.fileMappings.get(localPath)?.lastSyncTime === lastSyncTime && !this.isUploadUnderWay(localPath)) {
          this.storeSvg(connection, remoteFile, localPath, content);
        } // otherwise it was saved meanwhile: this is the text from before
      } else {
        fs.writeFileSync(localPath, content);
      }
    };

    if (remoteFile.size >= IMAGE_PROGRESS_THRESHOLD) {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: unlinked(`Downloading ${remoteFile.name} (${formatFileSize(remoteFile.size)})...`),
        },
        download
      );
    } else {
      await download();
    }

    this.auditService.log({
      action: 'download',
      connectionId: connection.id,
      hostName: connection.host.name,
      username: connection.host.username,
      remotePath: remoteFile.path,
      localPath,
      fileSize: remoteFile.size,
      success: true,
    });

    // Record file open for preloading (same as the text-editor path)
    this.folderHistoryService.recordFileOpen(connection.id, remoteFile.path);

    // `vscode.open` routes to the built-in image preview instead of the text editor
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(localPath));

    // Discoverability hint (issue #12 follow-up): VS Code's image viewer has no
    // visible zoom-out button — a click zooms IN, and zoom-out is Alt+click /
    // Ctrl(Cmd)+scroll, with the zoom level in the status bar. We can't add a
    // button to VS Code's viewer, so surface the gesture once per session via a
    // transient status-bar message (no modal popup, auto-dismisses).
    if (!this.imageZoomHintShown) {
      this.imageZoomHintShown = true;
      vscode.window.setStatusBarMessage(
        '$(info) Image viewer: click zooms in — Alt+click or Ctrl/Cmd+scroll to zoom out',
        7000
      );
    }
  }

  /** Store an SVG and map it, so that a save in the text editor is uploaded. An edit that is not on the server stays. */
  private storeSvg(connection: SSHConnection, remoteFile: IRemoteFile, localPath: string, content: Buffer): void {
    const mapping: FileMapping = this.fileMappings.get(localPath) ??
      { connectionId: connection.id, remotePath: remoteFile.path, localPath, lastSyncTime: Date.now(), remoteFile, connection };
    mapping.originalContent = content.toString('utf-8');
    mapping.lastRemoteSize = content.length;
    mapping.lastStatSize = undefined;
    mapping.lastRemoteModTime = remoteFile.modifiedTime;
    this.fileMappings.set(localPath, mapping);
    this._onFileMappingsChanged.fire();

    const isDirty = vscode.workspace.textDocuments.some((d) => d.isDirty && normalizeLocalPath(d.uri.fsPath) === localPath);
    const record = this.readMetadata(this.getMetadataFilePath(path.dirname(localPath)))[path.basename(localPath)];
    const isEdited = isDirty || (fs.existsSync(localPath) && this.syncState(localPath, record) === 'edited');
    if (isEdited && (isDirty || !fs.readFileSync(localPath).equals(content))) {
      if (!this.keptEditNotices.has(localPath) && !this.isUploadUnderWay(localPath)) {
        this.offerServerVersion(localPath, mapping, connection);
      }
      return;
    }
    fs.writeFileSync(localPath, content);
    mapping.lastSyncTime = Date.now();
    this.markSynced(mapping, content);
  }

  async openRemoteFile(
    connection: SSHConnection,
    remoteFile: IRemoteFile,
    options?: { preserveFocus?: boolean }
  ): Promise<void> {
    if (remoteFile.isSpecial) {
      vscode.window.showWarningMessage(`"${unlinked(remoteFile.name)}" is a device, pipe or socket. It cannot be opened as a file.`);
      return;
    }

    // Register tab label for this connection (used in filename prefix)
    if (connection.host.tabLabel) {
      this.registerConnectionTabLabel(connection.id, connection.host.tabLabel);
    }

    // Issue #10: when opened by a single click in the tree, keep focus in the
    // file explorer (preserveFocus) so Ctrl/Cmd+C/X/F2 still target the tree —
    // otherwise the open steals focus to the editor and the hotkeys, gated on
    // `focusedView == sshLite.fileExplorer`, never reach the SSH command. Tabs
    // stay permanent (preview:false). Callers that genuinely want the editor
    // focused (create-file, search go-to-line) omit the option (default false).
    const showOpts: vscode.TextDocumentShowOptions = {
      preview: false,
      preserveFocus: options?.preserveFocus ?? false,
    };

    // Local temp path under the CURRENT tab-prefix mode (computed once, reused below).
    const localPath = this.getLocalFilePath(connection.id, remoteFile.path);

    // If this exact remote file is already open under a DIFFERENT local name
    // (the tab prefix changed via sshLite.editorTabPrefix or a host tabLabel
    // since it was opened), focus that existing tab rather than creating a
    // duplicate editable copy that could overwrite it on save. The same-name
    // reopen case is intentionally left to the path-keyed block below, which
    // also handles placeholder / downloading / stale-mapping states.
    const alreadyOpenLocalPath = this.findOpenLocalPathForRemote(connection.id, remoteFile.path);
    if (alreadyOpenLocalPath && alreadyOpenLocalPath !== localPath) {
      const openDoc = vscode.workspace.textDocuments.find(
        (d) => normalizeLocalPath(d.uri.fsPath) === alreadyOpenLocalPath
      );
      if (openDoc) {
        await vscode.window.showTextDocument(openDoc, showOpts);
        return;
      }
    }

    const activityService = ActivityService.getInstance();

    // Check for very large files (default 100MB) - use old large file handler.
    // The large-file handler (head/tail preview, chunked download) needs a shell,
    // so FTP connections fall through to the plain readFile path below instead.
    if (remoteFile.size >= this.getLargeFileThreshold() && connection.capabilities.supportsExec) {
      const activityId = activityService.startActivity(
        'download',
        connection.id,
        connection.host.name,
        `Open: ${remoteFile.name}`,
        { detail: `Large file (${formatFileSize(remoteFile.size)})` }
      );
      try {
        await this.handleLargeFile(connection, remoteFile);
        activityService.completeActivity(activityId, 'Opened');
      } catch (error) {
        activityService.failActivity(activityId, (error as Error).message);
        throw error;
      }
      return;
    }

    // Image files (issue #12): download in FULL, then open with VS Code's
    // built-in image viewer via `vscode.open`. The default path below opens
    // files through the text editor, which renders image bytes as garbage,
    // and a placeholder/partial download corrupts the image even in the viewer.
    if (isImageFile(remoteFile.name)) {
      // Guard against a double-click opening the image twice: a second call
      // while the first is still downloading would race on writeFileSync (torn
      // write) and open the viewer twice. Images skip the text path's file lock,
      // so reuse activeDownloads (same map the text path uses) as the guard.
      if (this.activeDownloads.has(localPath)) {
        return;
      }
      this.activeDownloads.set(localPath, { connectionId: connection.id, remotePath: remoteFile.path });
      const activityId = activityService.startActivity(
        'download',
        connection.id,
        connection.host.name,
        `Open: ${remoteFile.name}`,
        { detail: `Image (${formatFileSize(remoteFile.size)})` }
      );
      try {
        await this.openImageFile(connection, remoteFile, localPath);
        activityService.completeActivity(activityId, 'Opened');
      } catch (error) {
        activityService.failActivity(activityId, (error as Error).message);
        throw error;
      } finally {
        this.activeDownloads.delete(localPath);
      }
      return;
    }

    // Check for progressive download threshold (default 1MB)
    // Uses tail-first preview + background download for better UX.
    // Progressive download relies on SFTP chunked reads / tail (shell), so FTP
    // connections skip it and use the plain readFile path below.
    const progressiveThreshold = this.getProgressiveDownloadThreshold();
    if (progressiveThreshold > 0 &&
        remoteFile.size >= progressiveThreshold &&
        connection.capabilities.supportsExec &&
        !isLikelyBinary(remoteFile.name)) {
      const activityId = activityService.startActivity(
        'download',
        connection.id,
        connection.host.name,
        `Open: ${remoteFile.name}`,
        { detail: `Progressive (${formatFileSize(remoteFile.size)})` }
      );
      try {
        if (!await this.openKeptEdit(connection, remoteFile, localPath, showOpts)) {
          await this.openFileWithProgressiveDownload(connection, remoteFile);
        }
        activityService.completeActivity(activityId, 'Opened');
      } catch (error) {
        activityService.failActivity(activityId, (error as Error).message);
        throw error;
      }
      return;
    }

    // (localPath was computed above, under the current tab-prefix mode.)

    // Check if document is already open in VS Code editor (quick check before acquiring lock)
    const existingDoc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
    if (existingDoc) {
      // Document is open - check if content is loaded or still has placeholder
      const hasMapping = this.fileMappings.has(localPath);
      const isDownloading = this.activeDownloads.has(localPath);

      if (hasMapping) {
        // Content is loaded - just show the document
        await vscode.window.showTextDocument(existingDoc, showOpts);
        return;
      }

      if (isDownloading) {
        // Download still in progress - show the document and notify user
        await vscode.window.showTextDocument(existingDoc, showOpts);
        vscode.window.setStatusBarMessage(`$(sync~spin) Download in progress: ${remoteFile.name}...`, 5000);
        return;
      }

      // Document open but no mapping and not downloading - might be stale placeholder
      // Check if content looks like a placeholder
      const content = existingDoc.getText();
      if (LOADING_PLACEHOLDER.test(content) || FAILED_PLACEHOLDER.test(content)) {
        // Stale placeholder - trigger high-priority refresh with progress
        await this.refreshFileContentWithProgress(connection, remoteFile, existingDoc, localPath);
        return;
      }

      // Document has real content but no mapping (e.g., mapping was deleted by cleanupConnection
      // after disconnect+reconnect). Recreate the mapping so saves work, unless a preload that
      // is running does it.
      await vscode.window.showTextDocument(existingDoc, { preview: false });
      (await this.acquireFileLock(localPath))();
      if (!this.fileMappings.has(localPath)) {
        await this.registerExistingFile(localPath, connection, remoteFile);
      }
      return;
    }

    // Wait for any pending upload to complete before re-downloading
    // This prevents a race where: save → debounce → close → reopen → download old content
    await this.flushPendingUpload(localPath).catch(() => undefined); // reported where it was started

    // Acquire lock to prevent concurrent operations on the same file
    const releaseLock = await this.acquireFileLock(localPath);

    try {
      if (await this.openKeptEdit(connection, remoteFile, localPath, showOpts)) {
        return;
      }

      // Re-check after acquiring lock (another operation might have completed)
      const existingMapping = this.fileMappings.get(localPath);
      if (existingMapping && fs.existsSync(localPath)) {
        const existingDocAfterLock = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
        if (existingDocAfterLock) {
          await vscode.window.showTextDocument(existingDocAfterLock, showOpts);
          return;
        }
        // Document was closed - remove stale mapping and re-download fresh from server
        this.fileMappings.delete(localPath);
      }

      // Ensure temp directory exists
      this.ensureTempDir();

      // Create placeholder file and open tab IMMEDIATELY for instant feedback
      const loadingPlaceholder = `// Loading ${remoteFile.name}...\n// Size: ${formatFileSize(remoteFile.size)}\n// Please wait...`;
      fs.writeFileSync(localPath, loadingPlaceholder);

      // Open tab immediately - user sees instant feedback
      const document = await vscode.workspace.openTextDocument(localPath);
      await vscode.window.showTextDocument(document, showOpts);

      // Download content in background with status bar indicator
      const fileSizeStr = formatFileSize(remoteFile.size);
      const spinner = vscode.window.setStatusBarMessage(`$(sync~spin) Downloading ${remoteFile.name} (${fileSizeStr})...`);

      // Mark download as active (store connection info so reveal-in-tree works during loading)
      this.activeDownloads.set(localPath, { connectionId: connection.id, remotePath: remoteFile.path });

      // Track activity via CommandGuard
      const activityService = ActivityService.getInstance();
      const activityId = activityService.startActivity(
        'download',
        connection.id,
        connection.host.name,
        `Open: ${remoteFile.name}`,
        { detail: `${fileSizeStr}` }
      );

      try {
        const content = await this.readRemoteFile(connection, remoteFile.path).finally(() => spinner?.dispose());
        const contentStr = content.toString('utf-8');

        // Skip the save listener for this update (we're writing downloaded content, not user changes)
        this.skipNextSave.add(localPath);

        // Update editor content (this makes document dirty)
        const fullRange = new vscode.Range(
          document.positionAt(0),
          document.positionAt(document.getText().length)
        );
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, fullRange, contentStr);
        await vscode.workspace.applyEdit(edit);

        // Save document - VS Code writes to disk and clears dirty state
        // Don't manually write to disk, let VS Code handle it to avoid conflict detection
        await document.save();

        // Safety: ensure skipNextSave is consumed even if onDidSaveTextDocument didn't fire
        // (can happen if document wasn't actually dirty — e.g., VS Code cached document with same content)
        this.skipNextSave.delete(localPath);

        vscode.window.setStatusBarMessage(`$(check) Downloaded ${remoteFile.name}`, 3000);

        // Complete activity tracking
        activityService.completeActivity(activityId, 'Opened');

        // Store mapping with original content for audit
        const mapping: FileMapping = {
          connectionId: connection.id,
          remotePath: remoteFile.path,
          localPath,
          lastSyncTime: Date.now(),
          lastRemoteModTime: remoteFile.modifiedTime,
          lastRemoteSize: content.length,
          originalContent: contentStr,
          remoteFile,
          connection,
        };
        this.fileMappings.set(localPath, mapping);
        this._onFileMappingsChanged.fire();

        // Save metadata to disk for recovery after VS Code restart, with the text as it was
        // saved: "trim trailing whitespace" or "format on save" may have changed it
        this.saveFileMetadata(localPath, remoteFile.path, connection.id, document.getText());

        // Create server-side backup in background (non-blocking, silent failure)
        this.createServerBackup(connection, remoteFile.path)
          .then((backupPath) => {
            if (backupPath) {
              mapping.serverBackupPath = backupPath;
            }
          })
          .catch(() => {
            // Silently ignore backup errors
          });

        // Log download
        this.auditService.log({
          action: 'download',
          connectionId: connection.id,
          hostName: connection.host.name,
          username: connection.host.username,
          remotePath: remoteFile.path,
          localPath,
          fileSize: remoteFile.size,
          success: true,
        });

        // Record file open for preloading
        this.folderHistoryService.recordFileOpen(connection.id, remoteFile.path);

        // Start file watcher for real-time updates (mapping must exist first)
        await this.startFileWatch(localPath, mapping);

        // Mark download as complete
        this.activeDownloads.delete(localPath);
      } catch (downloadError) {
        // Mark download as failed
        this.activeDownloads.delete(localPath);

        // Fail activity tracking
        activityService.failActivity(activityId, (downloadError as Error).message);

        // Download failed - close the placeholder tab cleanly (don't leave dirty document)
        vscode.window.setStatusBarMessage(`$(error) Download failed: ${remoteFile.name}`, 5000);

        // Close the editor tab by reverting to prevent save dialog
        // First revert to match saved content (the placeholder), then close
        try {
          await this.showDiskVersion(document);
          // The tab of this document, which need not be the active one
          const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) =>
            (tab.input as { uri?: vscode.Uri } | undefined)?.uri?.fsPath === document.uri.fsPath);
          await vscode.window.tabGroups.close(tabs);
        } catch {
          // Ignore close errors
        }

        // Clean up the placeholder file
        if (fs.existsSync(localPath)) {
          try {
            fs.unlinkSync(localPath);
          } catch {
            // Ignore cleanup errors
          }
        }

        throw downloadError; // Re-throw to be caught by outer catch
      }
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to load file: ${(error as Error).message}`));

      // Clean up any partial file
      if (fs.existsSync(localPath) && !this.keepsUnsavedEdit(localPath)) {
        try {
          fs.unlinkSync(localPath);
        } catch {
          // Ignore cleanup errors
        }
      }
    } finally {
      releaseLock();
    }
  }

  /**
   * Refresh file content with progress indicator (high-priority update)
   * Used when clicking on a file that has stale placeholder content
   */
  private async refreshFileContentWithProgress(
    connection: SSHConnection,
    remoteFile: IRemoteFile,
    document: vscode.TextDocument,
    localPath: string
  ): Promise<void> {
    // Show the document first
    await vscode.window.showTextDocument(document, { preview: false });

    // Check if already downloading
    if (this.activeDownloads.has(localPath)) {
      vscode.window.setStatusBarMessage(`$(sync~spin) Download already in progress: ${remoteFile.name}...`, 5000);
      return;
    }

    // Use progress notification for visibility
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: unlinked(`Updating ${remoteFile.name}`),
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: `Downloading (${formatFileSize(remoteFile.size)})...` });

        // Mark download as active (store connection info so reveal-in-tree works during loading)
        this.activeDownloads.set(localPath, { connectionId: connection.id, remotePath: remoteFile.path });

        try {
          const content = await this.readRemoteFile(connection, remoteFile.path);
          const contentStr = content.toString('utf-8');

          // Skip the save listener for this update
          this.skipNextSave.add(localPath);

          // Update editor content
          const fullRange = new vscode.Range(
            document.positionAt(0),
            document.positionAt(document.getText().length)
          );
          const edit = new vscode.WorkspaceEdit();
          edit.replace(document.uri, fullRange, contentStr);
          await vscode.workspace.applyEdit(edit);

          // Save document
          await document.save();

          // Safety: ensure skipNextSave is consumed even if onDidSaveTextDocument didn't fire
          this.skipNextSave.delete(localPath);

          progress.report({ message: 'Complete!' });

          // Store mapping
          const mapping: FileMapping = {
            connectionId: connection.id,
            remotePath: remoteFile.path,
            localPath,
            lastSyncTime: Date.now(),
            lastRemoteModTime: remoteFile.modifiedTime,
            lastRemoteSize: content.length,
            originalContent: contentStr,
            remoteFile,
            connection,
          };
          this.fileMappings.set(localPath, mapping);
          this._onFileMappingsChanged.fire();

          // Save metadata to disk for recovery after VS Code restart
          this.saveFileMetadata(localPath, remoteFile.path, connection.id, document.getText());

          // Create server-side backup in background
          this.createServerBackup(connection, remoteFile.path)
            .then((backupPath) => {
              if (backupPath) {
                mapping.serverBackupPath = backupPath;
              }
            })
            .catch(() => {});

          // Log download
          this.auditService.log({
            action: 'download',
            connectionId: connection.id,
            hostName: connection.host.name,
            username: connection.host.username,
            remotePath: remoteFile.path,
            localPath,
            fileSize: remoteFile.size,
            success: true,
          });

          // Record file open
          this.folderHistoryService.recordFileOpen(connection.id, remoteFile.path);

          // Start file watcher
          await this.startFileWatch(localPath, mapping);

          vscode.window.setStatusBarMessage(`$(check) Updated ${remoteFile.name}`, 3000);
        } catch (error) {
          vscode.window.showErrorMessage(unlinked(`Failed to update file: ${(error as Error).message}`));
        } finally {
          this.activeDownloads.delete(localPath);
        }
      }
    );
  }

  /**
   * Handle large file opening with options
   */
  private async handleLargeFile(connection: SSHConnection, remoteFile: IRemoteFile): Promise<void> {
    const sizeStr = formatFileSize(remoteFile.size);

    const action = await vscode.window.showQuickPick(
      [
        {
          label: '$(cloud-download) Download in Background',
          description: `Download full file (${sizeStr}) and open when ready`,
          value: 'background',
        },
        {
          label: '$(eye) Preview First Lines',
          description: 'Download first 1000 lines to preview',
          value: 'preview',
        },
        {
          label: '$(file-binary) Download to Disk',
          description: 'Save to local disk without opening',
          value: 'disk',
        },
        {
          label: '$(terminal) View with tail/head',
          description: 'Use remote commands to view portions',
          value: 'remote',
        },
      ],
      {
        placeHolder: `Large file detected (${sizeStr}). How would you like to open it?`,
        ignoreFocusOut: true,
      }
    );

    if (!action) {
      return;
    }

    switch (action.value) {
      case 'background':
        await this.downloadLargeFileBackground(connection, remoteFile);
        break;
      case 'preview':
        await this.previewLargeFile(connection, remoteFile);
        break;
      case 'disk':
        await this.downloadFileTo(connection, remoteFile);
        break;
      case 'remote':
        await this.viewLargeFileRemote(connection, remoteFile);
        break;
    }
  }

  /**
   * Open a file using progressive download
   * Shows last N lines instantly as preview, then downloads full file in background
   */
  private async openFileWithProgressiveDownload(
    connection: SSHConnection,
    remoteFile: IRemoteFile
  ): Promise<void> {
    const downloadManager = ProgressiveDownloadManager.getInstance();

    // Check if already downloading
    if (downloadManager.isDownloading(connection.id, remoteFile.path)) {
      vscode.window.showWarningMessage(unlinked(`Already downloading: ${remoteFile.name}`));
      return;
    }

    // Check if already downloaded and available locally
    const existingLocalPath = downloadManager.getLocalPath(connection.id, remoteFile.path);
    if (existingLocalPath && fs.existsSync(existingLocalPath)) {
      // File already downloaded - open it directly
      const document = await vscode.workspace.openTextDocument(existingLocalPath);
      await vscode.window.showTextDocument(document, { preview: false });
      return;
    }

    // Subscribe to download completion to create file mapping
    // Also subscribe to error events to ensure cleanup
    let completionDisposable: vscode.Disposable | null = null;
    let errorDisposable: vscode.Disposable | null = null;

    const cleanup = () => {
      completionDisposable?.dispose();
      errorDisposable?.dispose();
    };

    // The version of the server, when an edit that another window saved meanwhile was kept instead
    let notWritten: Buffer | undefined;

    completionDisposable = downloadManager.onDownloadComplete(async ({ state, localPath }) => {
      if (state.connectionId === connection.id && state.remotePath === remoteFile.path) {
        // Create file mapping for the downloaded file
        const content = notWritten ?? fs.readFileSync(localPath);
        const contentStr = content.toString('utf-8');

        const mapping: FileMapping = {
          connectionId: connection.id,
          remotePath: remoteFile.path,
          localPath,
          lastSyncTime: Date.now(),
          lastRemoteModTime: remoteFile.modifiedTime,
          lastRemoteSize: content.length,
          originalContent: contentStr,
          remoteFile,
          connection,
        };
        this.fileMappings.set(localPath, mapping);
        this._onFileMappingsChanged.fire();

        // Save metadata to disk for recovery after VS Code restart
        this.saveFileMetadata(localPath, remoteFile.path, connection.id, content);
        if (notWritten) {
          this.offerServerVersion(localPath, mapping, connection);
        }

        // Create server-side backup in background
        this.createServerBackup(connection, remoteFile.path)
          .then((backupPath) => {
            if (backupPath) {
              mapping.serverBackupPath = backupPath;
            }
          })
          .catch(() => {
            // Silently ignore backup errors
          });

        // Log download
        this.auditService.log({
          action: 'download',
          connectionId: connection.id,
          hostName: connection.host.name,
          username: connection.host.username,
          remotePath: remoteFile.path,
          localPath,
          fileSize: remoteFile.size,
          success: true,
        });

        // Record file open for preloading
        this.folderHistoryService.recordFileOpen(connection.id, remoteFile.path);

        // Start file watcher for real-time updates
        await this.startFileWatch(localPath, mapping);

        // Cleanup listeners
        cleanup();
      }
    });

    // Subscribe to error events to cleanup on failure
    errorDisposable = downloadManager.onDownloadError(({ state }) => {
      if (state.connectionId === connection.id && state.remotePath === remoteFile.path) {
        cleanup();
      }
    });

    // Start the progressive download (use try-catch to cleanup on immediate failure)
    try {
      const localPath = this.getLocalFilePath(connection.id, remoteFile.path);
      await downloadManager.startProgressiveDownload(connection, remoteFile, localPath, (content) => {
        notWritten = this.wouldLoseEdit(localPath, content) ? content : undefined;
        return !notWritten;
      });
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  /**
   * Download large file in background with progress
   */
  private async downloadLargeFileBackground(
    connection: SSHConnection,
    remoteFile: IRemoteFile
  ): Promise<void> {
    // Get local file path (uses connection subdirectory with original filename)
    const localPath = this.getLocalFilePath(connection.id, remoteFile.path);
    if (await this.openKeptEdit(connection, remoteFile, localPath, { preview: false })) {
      return;
    }

    const fileSizeStr = formatFileSize(remoteFile.size);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: unlinked(`Downloading ${remoteFile.name} (${fileSizeStr})`),
        cancellable: true,
      },
      async (progress, token) => {
        try {
          // Show initial progress with file size info
          progress.report({ increment: 5, message: `Starting download of ${fileSizeStr}...` });

          // Start the download
          const downloadPromise = connection.readFile(remoteFile.path);

          // Simulate progress during download (5% to 75%) with smooth animation
          let currentProgress = 5;
          const progressInterval = setInterval(() => {
            if (currentProgress < 75 && !token.isCancellationRequested) {
              // Slower progress for larger files to make it feel more realistic
              const increment = Math.min(3, 75 - currentProgress);
              currentProgress += increment;
              progress.report({ increment, message: `Downloading... ${currentProgress}%` });
            }
          }, 300);

          const content = await downloadPromise;
          clearInterval(progressInterval);

          if (token.isCancellationRequested) {
            return;
          }

          // Another window may have saved an edit meanwhile
          if (this.wouldLoseEdit(localPath, content) && await this.openKeptEdit(connection, remoteFile, localPath, { preview: false })) {
            return;
          }

          progress.report({ increment: 80 - currentProgress, message: 'Writing to disk...' });
          fs.writeFileSync(localPath, content);

          const contentStr = content.toString('utf-8');
          const mapping: FileMapping = {
            connectionId: connection.id,
            remotePath: remoteFile.path,
            localPath,
            lastSyncTime: Date.now(),
            lastRemoteModTime: remoteFile.modifiedTime,
            lastRemoteSize: content.length, // Initialize size for smart refresh
            originalContent: contentStr,
            remoteFile,
            connection,
          };
          this.fileMappings.set(localPath, mapping);
          this._onFileMappingsChanged.fire();

          // Save metadata to disk for recovery after VS Code restart
          this.saveFileMetadata(localPath, remoteFile.path, connection.id, content);

          progress.report({ increment: 10, message: 'Opening editor...' });

          const document = await vscode.workspace.openTextDocument(localPath);
          await vscode.window.showTextDocument(document);

          // Start file watcher for real-time updates
          await this.startFileWatch(localPath, mapping);

          this.auditService.log({
            action: 'download',
            connectionId: connection.id,
            hostName: connection.host.name,
            username: connection.host.username,
            remotePath: remoteFile.path,
            localPath,
            fileSize: remoteFile.size,
            success: true,
          });

          progress.report({ increment: 10, message: 'Complete!' });
        } catch (error) {
          if (!token.isCancellationRequested) {
            vscode.window.showErrorMessage(unlinked(`Failed to download: ${(error as Error).message}`));
          }
        }
      }
    );
  }

  /**
   * Preview first lines of a large file
   */
  private async previewLargeFile(
    connection: SSHConnection,
    remoteFile: IRemoteFile
  ): Promise<void> {
    assertCapability(connection, 'supportsExec');
    try {
      // Use head command to get first 1000 lines
      const result = isWindowsServer(connection)
        ? await connection.readFileFirstLines(remoteFile.path, 1000)
        : await connection.exec(`head -n 1000 -- ${this.shellPath(remoteFile.path)}`);

      // Create a preview document
      const previewPath = this.auxTempPath('preview', connection.id, remoteFile.path);

      const previewContent =
        `=== PREVIEW: First 1000 lines of ${remoteFile.name} ===\n` +
        `=== Full size: ${formatFileSize(remoteFile.size)} ===\n` +
        `=== Use "Download in Background" for full file ===\n\n` +
        result;

      fs.writeFileSync(previewPath, previewContent);

      const document = await vscode.workspace.openTextDocument(previewPath);
      await vscode.window.showTextDocument(document);
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to preview file: ${(error as Error).message}`));
    }
  }

  /**
   * View large file using remote commands
   */
  private async viewLargeFileRemote(
    connection: SSHConnection,
    remoteFile: IRemoteFile
  ): Promise<void> {
    assertCapability(connection, 'supportsExec');
    const quotedPath = quoteForAnyShell(remoteFile.path);
    const command = await vscode.window.showQuickPick(
      [
        { label: 'head -n 100', description: 'First 100 lines', value: `head -n 100 ${quotedPath}` },
        { label: 'head -n 500', description: 'First 500 lines', value: `head -n 500 ${quotedPath}` },
        { label: 'tail -n 100', description: 'Last 100 lines', value: `tail -n 100 ${quotedPath}` },
        { label: 'tail -n 500', description: 'Last 500 lines', value: `tail -n 500 ${quotedPath}` },
        {
          label: 'Custom range',
          description: 'Specify line range',
          value: 'custom',
        },
      ],
      {
        placeHolder: 'Select viewing option',
        ignoreFocusOut: true,
      }
    );

    if (!command) {
      return;
    }

    let cmd = command.value;
    let range: [number, number] | undefined;

    if (cmd === 'custom') {
      const entered = await vscode.window.showInputBox({
        prompt: 'Enter line range (e.g., "100,200" for lines 100-200)',
        placeHolder: '100,200',
        ignoreFocusOut: true,
      });

      if (!entered) {
        return;
      }

      const [start, end] = entered.split(',').map((s) => parseInt(s.trim(), 10));
      if (isNaN(start) || isNaN(end)) {
        vscode.window.showErrorMessage('Invalid range format. Use "start,end" format.');
        return;
      }

      cmd = `sed -n '${start},${end}p' ${quotedPath}`;
      range = [start, end];
    }

    try {
      const result = isWindowsServer(connection)
        ? await this.readLinesOnWindows(connection, remoteFile.path, command.label, range)
        : await connection.exec(cmd);

      const viewPath = this.auxTempPath('view', connection.id, remoteFile.path);
      fs.writeFileSync(viewPath, result);

      const document = await vscode.workspace.openTextDocument(viewPath);
      await vscode.window.showTextDocument(document);
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to view file: ${(error as Error).message}`));
    }
  }

  /** The lines that "head -n 100", "tail -n 500" or a range stands for, on a server without those tools. */
  private readLinesOnWindows(
    connection: SSHConnection, remotePath: string, label: string, range?: [number, number]
  ): Promise<string> {
    if (range) { return connection.readFileLineRange(remotePath, ...range); }
    const count = parseInt(label.replace(/\D+/, ''), 10);
    return label.startsWith('tail')
      ? connection.readFileLastLines(remotePath, count)
      : connection.readFileFirstLines(remotePath, count);
  }

  /**
   * Write bytes to a URI returned by showSaveDialog / showOpenDialog.
   * Goes through vscode.workspace.fs which respects the URI scheme — handles
   * file:, vscode-remote:, vscode-vfs:, and any registered FileSystemProvider
   * scheme. The older direct fs.writeFileSync(uri.fsPath, ...) call silently
   * broke when the dialog returned a non-file: URI (e.g. on Remote-SSH
   * workspace host, downloads landed in /tmp/<vscode-tmp-id>/ instead of the
   * user-chosen path). See .adn/lessons.md 2026-05-22.
   */
  private async writeUserSelectedUri(uri: vscode.Uri, content: Buffer): Promise<void> {
    await vscode.workspace.fs.writeFile(uri, content);
  }

  /**
   * Whether this extension instance is running on the VS Code workspace
   * (remote) extension host while connected over Remote-SSH. In that placement
   * file dialogs browse the *remote* server's filesystem, not the user's local
   * machine, so uploads cannot reach local files. Set from activate().
   */
  private onRemoteWorkspaceHost = false;

  setRemoteWorkspaceHost(value: boolean): void {
    this.onRemoteWorkspaceHost = value;
  }

  /**
   * When running on the remote workspace host, the upload file-picker browses
   * the server — not the user's machine. Warn at the point of action (the
   * activation hint is easy to miss) and let the user reach "Install in Local".
   * Returns true if the upload should proceed, false to abort. Honors the same
   * `sshLite.suppressLocalInstallHint` opt-out as the activation hint.
   */
  private async warnRemoteWorkspaceUpload(): Promise<boolean> {
    const config = vscode.workspace.getConfiguration('sshLite');
    if (config.get<boolean>('suppressLocalInstallHint', false)) {
      return true;
    }
    const choice = await vscode.window.showWarningMessage(
      "SSH Lite is running on the remote host, so the file picker browses the server's filesystem — not your local machine. To upload a file from your own computer, install SSH Lite in Local.",
      'Open Extensions',
      'Pick from server anyway',
      "Don't show again",
    );
    if (choice === 'Open Extensions') {
      void vscode.commands.executeCommand('workbench.view.extensions');
      return false;
    }
    if (choice === "Don't show again") {
      void config.update('suppressLocalInstallHint', true, vscode.ConfigurationTarget.Global);
      return true;
    }
    return choice === 'Pick from server anyway';
  }

  /**
   * Download a file to a user-selected location
   */
  async downloadFileTo(connection: SSHConnection, remoteFile: IRemoteFile): Promise<void> {
    if (remoteFile.isSpecial) {
      vscode.window.showWarningMessage(`"${unlinked(remoteFile.name)}" is a device, pipe or socket. It cannot be downloaded.`);
      return;
    }
    const defaultUri = vscode.Uri.file(path.join(os.homedir(), remoteFile.name));

    const saveUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters: {
        'All Files': ['*'],
      },
    });

    if (!saveUri) {
      return;
    }

    const activityService = ActivityService.getInstance();
    const activityId = activityService.startActivity(
      'download',
      connection.id,
      connection.host.name,
      `Download: ${remoteFile.name}`,
      {
        detail: formatFileSize(remoteFile.size),
        cancellable: false,
      }
    );

    try {
      const fileSizeStr = formatFileSize(remoteFile.size);
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: unlinked(`Downloading ${remoteFile.name} (${fileSizeStr})`),
          cancellable: false,
        },
        async (progress) => {
          progress.report({ increment: 10, message: 'Starting download...' });
          activityService.updateProgress(activityId, 10);

          // Start download with progress simulation
          const downloadPromise = connection.readFile(remoteFile.path);

          let currentProgress = 10;
          const progressInterval = setInterval(() => {
            if (currentProgress < 80) {
              const increment = Math.min(5, 80 - currentProgress);
              currentProgress += increment;
              progress.report({ increment, message: `Downloading... ${currentProgress}%` });
              activityService.updateProgress(activityId, currentProgress);
            }
          }, 200);

          const content = await downloadPromise;
          clearInterval(progressInterval);

          progress.report({ increment: 90 - currentProgress, message: 'Saving file...' });
          activityService.updateProgress(activityId, 90, 'Saving file...');
          await this.writeUserSelectedUri(saveUri, content);
          progress.report({ increment: 10, message: 'Complete!' });
        }
      );

      this.auditService.log({
        action: 'download',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        localPath: saveUri.fsPath,
        fileSize: remoteFile.size,
        success: true,
      });

      activityService.completeActivity(activityId, 'Saved');
      vscode.window.setStatusBarMessage(`$(check) Downloaded ${remoteFile.name}`, 3000);
    } catch (error) {
      activityService.failActivity(activityId, (error as Error).message);
      vscode.window.showErrorMessage(unlinked(`Failed to download file: ${(error as Error).message}`));
    }
  }

  /**
   * Download a folder recursively
   */
  async downloadFolder(connection: SSHConnection, remoteFile: IRemoteFile): Promise<void> {
    const folderUri = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Select Download Location',
    });

    if (!folderUri || folderUri.length === 0) {
      return;
    }

    // Resolve the destination as a URI (not a string fsPath) so non-file
    // schemes (vscode-remote:, vscode-vfs:, custom providers) work — same
    // motivation as writeUserSelectedUri above.
    const targetUri = vscode.Uri.joinPath(folderUri[0], remoteFile.name);
    const skipped: Array<{ path: string; reason: string }> = [];

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: unlinked(`Downloading folder: ${remoteFile.name}`),
          cancellable: false,
        },
        async (progress) => {
          progress.report({ increment: 5, message: 'Scanning folder...' });
          await this.downloadFolderRecursive(connection, remoteFile.path, targetUri, progress, { count: 0 }, skipped);
          progress.report({ increment: 5, message: 'Complete!' });
        }
      );

      if (skipped.length > 0) {
        // Never drop entries silently: name every one that was not downloaded.
        infoLog('file-service', 'download-folder/skipped', { connectionId: connection.id, remotePath: remoteFile.path, skipped: skipped.length });
        // The message itself holds the names: VS Code shows `detail` in modal messages only.
        const all = skipped.map((e) => `${e.path} (${e.reason})`);
        const rest = all.length > 3 ? ` and ${all.length - 3} more` : '';
        const text = `Downloaded folder ${remoteFile.name}, but ${all.length} link(s), devices, pipes or sockets were not downloaded: ${all.slice(0, 3).join(', ')}${rest}`;
        void vscode.window.showWarningMessage(unlinked(text), ...(rest ? ['Show All'] : [])).then(async (choice) => {
          if (choice) { await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: all.join('\n') })); }
        });
      } else {
        vscode.window.setStatusBarMessage(`$(check) Downloaded folder ${remoteFile.name}`, 3000);
      }
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to download folder: ${(error as Error).message}`));
    }
  }

  /**
   * Recursively download a folder
   */
  private async downloadFolderRecursive(
    connection: SSHConnection,
    remotePath: string,
    destFolderUri: vscode.Uri,
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    counter: { count: number },
    skipped: Array<{ path: string; reason: string }> = []
  ): Promise<void> {
    // createDirectory is idempotent — no need for existsSync guard.
    await vscode.workspace.fs.createDirectory(destFolderUri);

    // List remote directory
    const files = await connection.listFiles(remotePath);

    for (const file of files) {
      const childUri = vscode.Uri.joinPath(destFolderUri, file.name);
      counter.count++;

      if (file.isDirectory && isWindowsServer(connection) && await connection.isFolderLink(file.path)) {
        const reason = 'link to a folder, not followed';
        diagLog('file-service', 'download-folder/skip-link', { connectionId: connection.id, path: file.path, reason });
        skipped.push({ path: file.path, reason });
      } else if (file.isSpecial) {
        const reason = 'device, pipe or socket';
        diagLog('file-service', 'download-folder/skip-special', { connectionId: connection.id, path: file.path });
        skipped.push({ path: file.path, reason });
      } else if (file.isDirectory) {
        progress.report({ increment: 1, message: unlinked(`Folder: ${file.name}`) });
        await this.downloadFolderRecursive(connection, file.path, childUri, progress, counter, skipped);
      } else {
        const fileSizeStr = formatFileSize(file.size);
        progress.report({ increment: 1, message: unlinked(`${file.name} (${fileSizeStr})`) });
        let content: Buffer;
        try {
          content = await connection.readFile(file.path);
        } catch (readErr) {
          // Listings use lstat, so a symlink to a folder looks like a file and a
          // dangling link cannot be read. Either one used to abort the whole
          // download and lose every file listed after it. Skip and report those
          // two (like OpenSSH `sftp get -r`, folder links are not followed, so a
          // link to an ancestor cannot loop); any other read error still aborts.
          const reason = await connection.stat(file.path).then(
            (st) => (st.isDirectory ? 'link to a folder, not followed' : st.isSpecial ? 'link to a device, pipe or socket' : undefined),
            () => 'broken link'
          );
          if (!reason) { throw readErr; }
          diagLog('file-service', 'download-folder/skip-link', { connectionId: connection.id, path: file.path, reason });
          skipped.push({ path: file.path, reason });
          continue;
        }
        await vscode.workspace.fs.writeFile(childUri, content);
      }
    }
  }

  /**
   * Ask for local files or folders and upload them. Returns the remote folders whose content changed.
   */
  async uploadFileTo(
    connection: SSHConnection,
    remoteFolderPath: string,
    kind: 'files' | 'folders' = 'files'
  ): Promise<string[]> {
    // On the remote workspace host the picker browses the server, not the
    // user's machine — warn before opening a dialog that cannot reach local
    // files. (No-op on the UI/local host, where uploads work as expected.)
    if (this.onRemoteWorkspaceHost && !(await this.warnRemoteWorkspaceUpload())) {
      return [];
    }

    const uris = await vscode.window.showOpenDialog({
      canSelectFolders: kind === 'folders', // a Windows dialog shows either files or folders
      canSelectFiles: kind === 'files',
      canSelectMany: true,
      openLabel: 'Upload',
      title: kind === 'files' ? 'Select Files to Upload' : 'Select Folders to Upload',
      defaultUri: this.lastUploadUri ?? vscode.Uri.file(os.homedir()),
    });
    if (!uris || uris.length === 0) {
      return [];
    }

    // Remember the parent folder as a URI (scheme-preserving) for next time.
    this.lastUploadUri = vscode.Uri.joinPath(uris[0], '..');
    return UploadService.getInstance().upload(connection, remoteFolderPath, uris.map((uri) => ({ uri })));
  }

  /**
   * Delete a remote file or folder
   */
  async deleteRemote(
    connection: SSHConnection,
    remoteFile: IRemoteFile,
    opts: { skipConfirm?: boolean; createBackup?: boolean } = {}
  ): Promise<boolean> {
    const typeLabel = remoteFile.isDirectory ? 'folder' : 'file';
    if (isWindowsServer(connection) && isWindowsDrive(remoteFile.path)) {
      vscode.window.showErrorMessage(unlinked(`${remoteFile.name} is a drive and cannot be deleted.`));
      return false;
    }

    let createBackup: boolean;
    if (opts.skipConfirm) {
      // Bulk delete path: caller already showed one summary confirm, so we
      // skip the per-item dialog. Default to "Delete with Backup" unless the
      // caller explicitly opts out via createBackup: false.
      createBackup = opts.createBackup !== false;
    } else {
      // Show warning with backup option
      const confirm = hasCapability(connection, 'supportsServerBackup')
        ? await vscode.window.showWarningMessage(
            `Delete "${remoteFile.name}"?\n\nA backup will be created before deletion.`,
            { modal: true, detail: `This ${typeLabel} will be backed up to a private folder on the server (${this.backupFolderOf(connection)}) before deletion.` },
            'Delete with Backup',
            'Delete Permanently'
          )
        : await vscode.window.showWarningMessage(
            `Delete "${remoteFile.name}" permanently?`,
            { modal: true, detail: `No backup is possible on this kind of server. This ${typeLabel} cannot be restored.` },
            'Delete Permanently'
          );

      if (!confirm) {
        return false;
      }

      createBackup = confirm === 'Delete with Backup';
    }

    try {
      let backupPath: string | undefined;

      // Create backup before deletion
      if (createBackup) {
        if (remoteFile.isDirectory) {
          backupPath = await this.createDirectoryBackup(connection, remoteFile.path);
        } else {
          backupPath = await this.createServerBackup(connection, remoteFile.path);
        }
        // The user asked for a backup. If the server could make one but did not
        // (full /tmp, no tar, odd name), never delete silently without it.
        if (!backupPath && connection.capabilities.supportsServerBackup) {
          infoLog('file-service', 'delete/backup-failed', { connectionId: connection.id, remotePath: remoteFile.path });
          const choice = await vscode.window.showWarningMessage(
            `Could not back up "${remoteFile.name}" to your private backup folder on the server (${this.backupFolderOf(connection)}).`,
            { modal: true, detail: `Delete this ${typeLabel} anyway, with no backup?` },
            'Delete Without Backup'
          );
          if (choice !== 'Delete Without Backup') {
            infoLog('file-service', 'delete/cancelled-no-backup', { connectionId: connection.id, remotePath: remoteFile.path });
            return false;
          }
        }
      }

      // Perform deletion
      if (remoteFile.isDirectory) {
        await this.deleteDirectoryRecursive(connection, remoteFile.path);
      } else {
        await connection.deleteFile(remoteFile.path);
      }

      this.auditService.log({
        action: 'delete',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        fileSize: remoteFile.size,
        success: true,
      });

      // Show non-blocking status bar message
      if (backupPath) {
        vscode.window.setStatusBarMessage(`$(check) Deleted ${remoteFile.name} (backup saved)`, 3000);
      } else {
        vscode.window.setStatusBarMessage(`$(check) Deleted ${remoteFile.name}`, 3000);
      }
      return true;
    } catch (error) {
      const err = error as Error;

      // Permission denied — offer sudo retry (SSH only; FTP has no sudo)
      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          remoteFile.name,
          async (password: string) => {
            if (connection.sudoMode) {
              // "Sudo All" — deleteFile goes through CommandGuard which now routes via sudo
              if (remoteFile.isDirectory) {
                await connection.sudoDeleteFile(remoteFile.path, password, true);
              } else {
                await connection.sudoDeleteFile(remoteFile.path, password, false);
              }
            } else {
              await this.commandGuard.sudoDeleteFile(connection, remoteFile.path, password, remoteFile.isDirectory);
            }
            this.auditService.log({
              action: 'delete', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath: remoteFile.path,
              fileSize: remoteFile.size, success: true,
            });
            vscode.window.setStatusBarMessage(`$(check) Deleted ${remoteFile.name} (sudo)`, 3000);
          }
        );
        if (sudoHandled) { return true; }
      }

      this.auditService.log({
        action: 'delete',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        success: false,
        error: err.message,
      });
      vscode.window.showErrorMessage(unlinked(`Failed to delete: ${err.message}`));
      return false;
    }
  }

  /**
   * Create a backup of a directory (as tar.gz)
   */
  private async createDirectoryBackup(connection: SSHConnection, remotePath: string): Promise<string | undefined> {
    // Directory backups use shell commands (tar). Not available over FTP.
    if (!connection.capabilities.supportsServerBackup) {
      infoLog('file-service', 'dir-backup-skipped', { connectionId: connection.id, reason: 'no-shell' });
      return undefined;
    }
    try {
      const timestamp = this.backupTime();
      if (isWindowsServer(connection)) {
        return await this.backUpOnWindows(connection, remotePath, `${path.posix.basename(remotePath)}_${timestamp}`);
      }
      // "./name": a folder named "-dir" would otherwise be read by tar as an option
      // (BusyBox: "unrecognized option"). The archive holds the entry as "./-dir".
      // An archive that misses files is no backup. One of a folder in use is: GNU tar
      // then answers 1 and only says that a file changed while it was read.
      const copy = 'e=$(cd "$3" && LC_ALL=C tar -czf "$b" "./$4" 2>&1); r=$?; ' +
        'if [ "$r" = 1 ] && [ -n "$e" ] && ! printf "%s\\n" "$e" | grep -qv ": file changed as we read it$"; then r=0; fi; ' +
        '[ "$r" = 0 ]';
      return await this.runBackupScript(connection, remotePath, `${path.posix.basename(remotePath)}_${timestamp}.tar.gz`, copy);
    } catch {
      return undefined;
    }
  }

  /**
   * Recursively delete a directory
   */
  private async deleteDirectoryRecursive(connection: SSHConnection, remotePath: string): Promise<void> {
    if (isWindowsServer(connection)) {
      // SFTP lists a junction as a plain folder: going into it would delete what it points to
      await deleteOnWindows(connection, remotePath);
      return;
    }
    const files = await connection.listFiles(remotePath);

    for (const file of files) {
      if (file.isDirectory) {
        await this.deleteDirectoryRecursive(connection, file.path);
      } else {
        await connection.deleteFile(file.path);
      }
    }

    await connection.deleteFile(remotePath);
  }

  /**
   * Create a new folder
   */
  async createFolder(connection: SSHConnection, parentPath: string): Promise<string | undefined> {
    const folderName = await vscode.window.showInputBox({
      prompt: 'Enter folder name',
      placeHolder: 'new-folder',
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (!value || value.trim().length === 0) {
          return 'Folder name cannot be empty';
        }
        if (value.includes('/') || value.includes('\\')) {
          return 'Folder name cannot contain slashes';
        }
        return this.nameProblem(connection, value);
      },
    });

    if (!folderName) {
      return undefined;
    }

    const remotePath = `${parentPath}/${folderName}`;

    try {
      await connection.mkdir(remotePath);

      this.auditService.log({
        action: 'mkdir',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath,
        success: true,
      });

      vscode.window.setStatusBarMessage(`$(check) Created folder ${folderName}`, 3000);
      return remotePath;
    } catch (error) {
      const err = error as Error;

      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        let sudoResult: string | undefined;
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          folderName,
          async (password: string) => {
            if (connection.sudoMode) {
              await connection.sudoMkdir(remotePath, password);
            } else {
              await this.commandGuard.sudoMkdir(connection, remotePath, password);
            }
            this.auditService.log({
              action: 'mkdir', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath, success: true,
            });
            vscode.window.setStatusBarMessage(`$(check) Created folder ${folderName} (sudo)`, 3000);
            sudoResult = remotePath;
          }
        );
        if (sudoHandled) { return sudoResult; }
      }

      vscode.window.showErrorMessage(unlinked(`Failed to create folder: ${err.message}`));
      return undefined;
    }
  }

  /**
   * Create a new empty file. Mirrors createFolder but writes an empty buffer
   * via SFTP and rejects if anything already exists at the target path.
   */
  async createFile(connection: SSHConnection, parentPath: string): Promise<string | undefined> {
    const fileName = await vscode.window.showInputBox({
      prompt: 'Enter file name',
      placeHolder: 'new-file.txt',
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (!value || value.trim().length === 0) {
          return 'File name cannot be empty';
        }
        if (value.includes('/') || value.includes('\\')) {
          return 'File name cannot contain slashes';
        }
        return this.nameProblem(connection, value);
      },
    });

    if (!fileName) {
      return undefined;
    }

    const remotePath = `${parentPath}/${fileName}`;

    if (await connection.fileExists(remotePath)) {
      vscode.window.showErrorMessage(unlinked(`A file or folder already exists at ${remotePath}`));
      return undefined;
    }

    try {
      await connection.writeFile(remotePath, Buffer.alloc(0));

      this.auditService.log({
        action: 'create',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath,
        success: true,
      });

      vscode.window.setStatusBarMessage(`$(check) Created file ${fileName}`, 3000);
      return remotePath;
    } catch (error) {
      const err = error as Error;

      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        let sudoResult: string | undefined;
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          fileName,
          async (password: string) => {
            // In a folder this account cannot look into, the check above found nothing
            const p = this.shellPath(remotePath);
            const found = await connection.sudoExec(`if [ -e ${p} ] || [ -L ${p} ]; then echo SSHLITE_EXISTS; fi`, password);
            if (found.includes('SSHLITE_EXISTS')) {
              vscode.window.showErrorMessage(unlinked(`A file or folder already exists at ${remotePath}`));
              return;
            }
            if (connection.sudoMode) {
              await connection.sudoWriteFile(remotePath, Buffer.alloc(0), password);
            } else {
              await this.commandGuard.sudoWriteFile(connection, remotePath, Buffer.alloc(0), password);
            }
            this.auditService.log({
              action: 'create', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath, success: true,
            });
            vscode.window.setStatusBarMessage(`$(check) Created file ${fileName} (sudo)`, 3000);
            sudoResult = remotePath;
          }
        );
        if (sudoHandled) { return sudoResult; }
      }

      vscode.window.showErrorMessage(unlinked(`Failed to create file: ${err.message}`));
      return undefined;
    }
  }

  /** For the input box of a new name: why the server cannot store it, or null. */
  private nameProblem(connection: SSHConnection, name: string): string | null {
    return (isWindowsServer(connection) && windowsNameProblem(name)) || null;
  }

  /** The same for a typed path. */
  private pathProblem(connection: SSHConnection, typed: string): string | null {
    return (isWindowsServer(connection) && windowsPathProblem(normalizeTypedPath(connection, typed))) || null;
  }

  private async existsOnServer(connection: SSHConnection, remotePath: string): Promise<boolean> {
    try {
      await connection.stat(remotePath);
      return true;
    } catch (error) {
      if (/no such file/i.test((error as Error).message)) { return false; }
      throw error;
    }
  }

  /**
   * Read remote file/folder metadata and format it for the Properties viewer.
   * Uses GNU stat over the existing SSH connection (NOT Node child_process).
   * Path is shell-quoted with the codebase's existing single-quote escape
   * pattern (see FileService backup helpers) so paths with literal quotes
   * are safe.
   */
  async getRemoteProperties(connection: SSHConnection, remoteFile: IRemoteFile): Promise<string> {
    assertCapability(connection, 'supportsExec');
    if (isWindowsServer(connection)) {
      return windowsProperties(connection, remoteFile.path, formatFileSize);
    }
    const escapedPath = remoteFile.path.replace(/'/g, "'\\''");
    const statFormat = '%F|%s|%A|%a|%U|%u|%G|%g|%y|%x|%N';
    const cmd = "stat --format='" + statFormat + "' '" + escapedPath + "'";
    const output = await connection.exec(cmd);
    const line = output.trim().split('\n').pop() || '';
    const parts = line.split('|');
    if (parts.length < 11) {
      throw new Error(`Unexpected stat output: ${line}`);
    }
    const [type, sizeStr, permsStr, permsOctal, ownerName, ownerUid, groupName, groupGid, modified, accessed, quotedName] = parts;
    const sizeBytes = parseInt(sizeStr, 10);
    const sizeHuman = !isNaN(sizeBytes) ? formatFileSize(sizeBytes) : sizeStr;
    return [
      `Type:        ${type}`,
      `Size:        ${sizeBytes} bytes${!isNaN(sizeBytes) ? ` (${sizeHuman})` : ''}`,
      `Permissions: ${permsStr}  (${permsOctal})`,
      `Owner:       ${ownerName} (${ownerUid})`,
      `Group:       ${groupName} (${groupGid})`,
      `Modified:    ${modified}`,
      `Accessed:    ${accessed}`,
      `Name:        ${quotedName}`,
    ].join('\n');
  }

  /**
   * Rename a remote file or folder (SFTP rename - instant, zero data transfer)
   */
  async renameRemote(connection: SSHConnection, remoteFile: IRemoteFile): Promise<string | undefined> {
    const typeLabel = remoteFile.isDirectory ? 'folder' : 'file';
    const oldName = remoteFile.name;
    const parentDir = remoteFile.path.substring(0, remoteFile.path.lastIndexOf('/'));

    const newName = await vscode.window.showInputBox({
      prompt: `Rename ${typeLabel}`,
      value: oldName,
      valueSelection: remoteFile.isDirectory
        ? [0, oldName.length]
        : [0, oldName.lastIndexOf('.') > 0 ? oldName.lastIndexOf('.') : oldName.length],
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (!value || value.trim().length === 0) {
          return 'Name cannot be empty';
        }
        if (value.includes('/') || value.includes('\\')) {
          return 'Name cannot contain slashes';
        }
        if (value.trim() === oldName) {
          return 'Name is unchanged';
        }
        return this.nameProblem(connection, value.trim());
      },
    });

    if (!newName) {
      return undefined;
    }

    const newPath = `${parentDir}/${newName.trim()}`;

    try {
      await this.whileMoving(connection.id, remoteFile.path, connection, newPath, () =>
        connection.rename(remoteFile.path, newPath));

      this.auditService.log({
        action: 'rename',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        localPath: newPath,
        success: true,
      });

      vscode.window.setStatusBarMessage(`$(check) Renamed ${oldName} → ${newName.trim()}`, 3000);
      return newPath;
    } catch (error) {
      const err = error as Error;

      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        let sudoResult: string | undefined;
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          oldName,
          async (password: string) => {
            await this.whileMoving(connection.id, remoteFile.path, connection, newPath, () =>
              connection.sudoMode
                ? connection.sudoRename(remoteFile.path, newPath, password)
                : this.commandGuard.sudoRename(connection, remoteFile.path, newPath, password));
            this.auditService.log({
              action: 'rename', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath: remoteFile.path, localPath: newPath, success: true,
            });
            vscode.window.setStatusBarMessage(`$(check) Renamed ${oldName} → ${newName!.trim()} (sudo)`, 3000);
            sudoResult = newPath;
          }
        );
        if (sudoHandled) { return sudoResult; }
      }

      this.auditService.log({
        action: 'rename',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        success: false,
        error: err.message,
      });
      vscode.window.showErrorMessage(unlinked(`Failed to rename: ${err.message}`));
      return undefined;
    }
  }

  /**
   * Move a remote file or folder to a new location (SFTP rename - instant, zero data transfer)
   */
  async moveRemote(connection: SSHConnection, remoteFile: IRemoteFile): Promise<string | undefined> {
    const typeLabel = remoteFile.isDirectory ? 'folder' : 'file';

    const newPath = await vscode.window.showInputBox({
      prompt: `Move ${typeLabel} to new path`,
      value: remoteFile.path,
      ignoreFocusOut: true,
      validateInput: (typed) => {
        const value = normalizeTypedPath(connection, typed);
        if (!value || value.trim().length === 0) {
          return 'Path cannot be empty';
        }
        if (!value.startsWith('/')) {
          return 'Path must be absolute (start with /)';
        }
        if (value.trim() === remoteFile.path) {
          return 'Path is unchanged';
        }
        if (remoteFile.isDirectory && value.trim().startsWith(remoteFile.path + '/')) {
          return 'Cannot move a folder into itself';
        }
        return this.pathProblem(connection, typed);
      },
    });

    if (!newPath) {
      return undefined;
    }

    const typedPath = normalizeTypedPath(connection, newPath).trim();
    // Not the last name: that is the new one, and may differ from the old one by case only
    const trimmedPath = isWindowsServer(connection)
      ? path.posix.join(await withServerCase(connection, path.posix.dirname(typedPath)), path.posix.basename(typedPath))
      : typedPath;

    try {
      await this.renameOrMove(connection, remoteFile.path, trimmedPath);

      this.auditService.log({
        action: 'move',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        localPath: trimmedPath,
        success: true,
      });

      const newDir = trimmedPath.substring(0, trimmedPath.lastIndexOf('/'));
      vscode.window.setStatusBarMessage(`$(check) Moved ${remoteFile.name} → ${newDir}/`, 3000);
      return trimmedPath;
    } catch (error) {
      const err = error as Error;

      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        let sudoResult: string | undefined;
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          remoteFile.name,
          async (password: string) => {
            await this.whileMoving(connection.id, remoteFile.path, connection, trimmedPath, () =>
              connection.sudoMode
                ? connection.sudoRename(remoteFile.path, trimmedPath, password)
                : this.commandGuard.sudoRename(connection, remoteFile.path, trimmedPath, password)
            );
            this.auditService.log({
              action: 'move', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath: remoteFile.path, localPath: trimmedPath, success: true,
            });
            const newDir = trimmedPath.substring(0, trimmedPath.lastIndexOf('/'));
            vscode.window.setStatusBarMessage(`$(check) Moved ${remoteFile.name} → ${newDir}/ (sudo)`, 3000);
            sudoResult = trimmedPath;
          }
        );
        if (sudoHandled) { return sudoResult; }
      }

      this.auditService.log({
        action: 'move',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: remoteFile.path,
        success: false,
        error: err.message,
      });
      vscode.window.showErrorMessage(unlinked(`Failed to move: ${err.message}`));
      return undefined;
    }
  }

  // ─── Remote Copy/Paste ─────────────────────────────────────────────────

  /**
   * Escape a path for safe use in single-quoted shell strings.
   */
  private escapePathForShell(p: string): string {
    return p.replace(/'/g, "'\\''");
  }

  /**
   * One shell word for a remote path: single-quoted, so `$(...)`, backticks and
   * spaces stay literal. A leading "~/" (or a bare "~") becomes "$HOME", because
   * no shell expands "~" inside quotes: "~/x" quoted meant a folder named "~".
   */
  private shellPath(p: string): string {
    if (p === '~') { return '"$HOME"'; }
    if (p.startsWith('~/')) { return `"$HOME"/'${this.escapePathForShell(p.slice(2))}'`; }
    return `'${this.escapePathForShell(p)}'`;
  }

  /**
   * Resolve the default remote path for a connection, expanding ~ when needed.
   * Falls back to /home/{user} if $HOME lookup fails.
   */
  async resolveDefaultRemotePath(connection: SSHConnection): Promise<string> {
    const config = vscode.workspace.getConfiguration('sshLite');
    let remotePath = normalizeTypedPath(connection, config.get<string>('defaultRemotePath', '~'));
    if (remotePath === '~') {
      try {
        remotePath = await connection.resolveHomePath();
      } catch {
        remotePath = '/home/' + connection.host.username;
      }
    }
    return remotePath;
  }

  /**
   * Delete a remote file or folder (thin wrapper used by paste-cut flow).
   * Uses `rm -rf` for folders to handle non-empty directories; SFTP rmdir
   * only works on empty dirs.
   */
  async deleteRemotePath(connection: SSHConnection, remotePath: string, isDirectory: boolean): Promise<void> {
    if (isDirectory && (!connection.capabilities.supportsExec || isWindowsServer(connection))) {
      // FTP has no shell: delete the tree with IConnection methods instead of `rm -rf`.
      await this.deleteDirectoryRecursive(connection, remotePath);
      return;
    }
    await this.withSudoMode(connection,
      async () => {
        if (isDirectory) {
          await connection.exec(`rm -rf -- '${this.escapePathForShell(remotePath)}'`);
        } else {
          await connection.deleteFile(remotePath);
        }
      },
      (password) => connection.sudoDeleteFile(remotePath, password, isDirectory));
  }

  /**
   * Copy a remote file or folder on the same host.
   * Runs `cp -r` over the SSH channel; paths are single-quote escaped.
   */
  async copyRemoteSameHost(
    connection: SSHConnection,
    srcPath: string,
    destPath: string,
    isDirectory: boolean
  ): Promise<void> {
    // Refuse copying a folder into its own subtree (e.g. /data → /data/x) on EVERY
    // protocol, before anything is written. The FTP streaming copy would re-list
    // the just-created dest and loop forever; GNU `cp -r` does refuse, but only
    // after it has created and partly filled the destination (debris /data/x/sub).
    if (isDirectory && (destPath === srcPath || destPath.startsWith(srcPath.replace(/\/?$/, '/')))) {
      throw new Error('Cannot copy a folder into itself.');
    }
    if (!connection.capabilities.supportsExec) {
      // FTP has no shell `cp`. Do a client-mediated copy instead: download each
      // file and re-upload it under the new name on the SAME connection (issue
      // #14). Reuse the cross-host helpers with src === dest — FTPConnection
      // serializes every op through its internal queue, so read→write on one
      // connection cannot race. Folders recurse via listFiles + mkdir.
      try {
        if (isDirectory) {
          await this.copyFolderCrossHost(connection, srcPath, connection, destPath);
        } else {
          await this.copyFileCrossHost(connection, srcPath, connection, destPath);
        }
        this.auditService.log({
          action: 'copy',
          connectionId: connection.id,
          hostName: connection.host.name,
          username: connection.host.username,
          remotePath: srcPath,
          localPath: destPath,
          success: true,
        });
      } catch (error) {
        const err = error as Error;
        this.auditService.log({
          action: 'copy',
          connectionId: connection.id,
          hostName: connection.host.name,
          username: connection.host.username,
          remotePath: srcPath,
          success: false,
          error: err.message,
        });
        throw err;
      }
      return;
    }
    const srcEsc = this.escapePathForShell(srcPath);
    const destEsc = this.escapePathForShell(destPath);
    const flag = isDirectory ? '-r ' : '';
    const cmd = `cp ${flag}-- '${srcEsc}' '${destEsc}'`;

    try {
      if (isWindowsServer(connection)) {
        await copyOnWindows(connection, srcPath, destPath);
      } else {
        await connection.exec(cmd);
      }
      this.auditService.log({
        action: 'copy',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: srcPath,
        localPath: destPath,
        success: true,
      });
    } catch (error) {
      const err = error as Error;
      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          srcPath.split('/').pop() || srcPath,
          async (password: string) => {
            // A refused folder copy has made the destination already: fill it, or cp
            // would put a second copy inside it.
            await connection.sudoExec(
              isDirectory ? `if [ -d '${destEsc}' ]; then cp -r -- '${srcEsc}/.' '${destEsc}'; else ${cmd}; fi` : cmd,
              password);
            this.auditService.log({
              action: 'copy', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath: srcPath, localPath: destPath, success: true,
            });
          }
        );
        if (sudoHandled) { return; }
      }
      this.auditService.log({
        action: 'copy',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: srcPath,
        success: false,
        error: err.message,
      });
      throw err;
    }
  }

  /**
   * Compute a non-conflicting destination name when pasting into a folder that already
   * contains an entry with the same name. Produces "name (copy).ext", "name (copy) 2.ext", etc.
   */
  nextCopyName(originalName: string, existingNames: Set<string>, isDirectory = false): string {
    if (!existingNames.has(originalName)) {
      return originalName;
    }
    // Folders have no extension: "release-1.0" becomes "release-1.0 (copy)",
    // not "release-1 (copy).0".
    const dotIdx = isDirectory ? -1 : originalName.lastIndexOf('.');
    const hasExt = dotIdx > 0;
    const base = hasExt ? originalName.substring(0, dotIdx) : originalName;
    const ext = hasExt ? originalName.substring(dotIdx) : '';

    const copyBase = `${base} (copy)`;
    let candidate = `${copyBase}${ext}`;
    if (!existingNames.has(candidate)) {
      return candidate;
    }
    for (let i = 2; i < 1000; i++) {
      candidate = `${copyBase} ${i}${ext}`;
      if (!existingNames.has(candidate)) {
        return candidate;
      }
    }
    return `${copyBase} ${Date.now()}${ext}`;
  }

  /**
   * Rename, falling back to the server's own `mv` when the server refuses.
   *
   * A rename cannot cross filesystems (for example /home to a separately mounted
   * /data) and the SFTP server only answers a bare "Failure", so the reason is not
   * knowable here (issue #18). `mv` copies then deletes server-side, keeping
   * permissions, times and symbolic links. It never overwrites: an existing
   * destination is refused. File Transfer Protocol (FTP) has no shell, so there the
   * original error stands.
   *
   * Files open in an editor follow the move (see `whileMoving`).
   */
  private async renameOrMove(connection: SSHConnection, srcPath: string, destPath: string): Promise<void> {
    await this.whileMoving(connection.id, srcPath, connection, destPath, () =>
      this.renameOrMoveOnServer(connection, srcPath, destPath)
    );
  }

  private async renameOrMoveOnServer(connection: SSHConnection, srcPath: string, destPath: string): Promise<void> {
    try {
      await connection.rename(srcPath, destPath);
      return;
    } catch (error) {
      const err = error as Error;
      // A Windows server answers "Permission denied" for a folder that should go to another drive
      if ((this.isPermissionDenied(err) && !isWindowsServer(connection)) || !connection.capabilities.supportsExec) {
        throw err;
      }
      infoLog('file-service', 'move/rename-refused', { connectionId: connection.id, srcPath, destPath, error: err.message });
      if (isWindowsServer(connection)) {
        if (srcPath.toLowerCase() === destPath.toLowerCase()) { throw err; } // may say how it is named now
        const kept = await moveOnWindows(connection, srcPath, destPath);
        if (kept) {
          throw new PartialMoveError(`${kept}. The move stopped part-way: check both ${srcPath} and ${destPath}`);
        }
        return;
      }

      // Everything must be readable, and every folder that has to be emptied must be
      // writable, BEFORE mv starts: otherwise it copies everything and only then fails
      // to remove the source. Exit code 1 means nothing was touched. Run through sh
      // because the login shell may be fish or csh.
      const blocked =
        'for f; do [ -L "$f" ] && continue; ' +
        'if [ ! -r "$f" ]; then echo "$f"; ' +
        'elif [ -d "$f" ] && { [ ! -w "$f" ] || [ ! -x "$f" ]; } && [ -n "$(ls -A "$f")" ]; then echo "$f"; fi; done';
      const script =
        'if [ ! -e "$1" ] && [ ! -L "$1" ]; then echo "No such file" >&2; exit 1; fi; ' +
        'if [ -e "$2" ] || [ -L "$2" ]; then echo "Destination already exists" >&2; exit 1; fi; ' +
        'if [ ! -d "$4" ]; then echo "Destination folder does not exist" >&2; exit 1; fi; ' +
        'if [ ! -w "$3" ] || [ ! -w "$4" ]; then echo "Permission denied" >&2; exit 1; fi; ' +
        'if ! b=$(find "$1" -exec sh -c "$5" sh {} + 2>/dev/null) || [ -n "$b" ]; then ' +
        'echo "Permission denied: $b" >&2; exit 1; fi; ' +
        'mv -- "$1" "$2" || exit 3; echo SSHLITE_MOVED';
      const args = [srcPath, destPath, path.posix.dirname(srcPath), path.posix.dirname(destPath), blocked]
        .map((arg) => quoteForAnyShell(arg))
        .join(' ');
      const result = await connection.execWithExitCode(`sh -c '${script}' sh ${args}`);
      // A lost connection closes the channel without an exit code, which reads as 0:
      // only the marker proves that mv finished.
      if (result.code !== 0 || !result.stdout.includes('SSHLITE_MOVED')) {
        const reason = result.stderr.trim() || (result.code ? `mv exited with code ${result.code}` : 'connection lost during the move');
        infoLog('file-service', 'move/mv-failed', { connectionId: connection.id, srcPath, destPath, code: result.code, reason });
        if (result.code !== 1) {
          throw new PartialMoveError(`${reason}. The move stopped part-way: check both ${srcPath} and ${destPath}`);
        }
        throw new Error(`${err.message} (${reason})`);
      }
      infoLog('file-service', 'move/mv-ok', { connectionId: connection.id, srcPath, destPath });
    }
  }

  /**
   * Move a remote file/folder on the same host: rename, or `mv` across filesystems.
   * Files open in an editor follow the move.
   */
  async moveRemoteSameHost(
    connection: SSHConnection,
    srcPath: string,
    destPath: string
  ): Promise<void> {
    try {
      await this.renameOrMove(connection, srcPath, destPath);
      this.auditService.log({
        action: 'move',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: srcPath,
        localPath: destPath,
        success: true,
      });
    } catch (error) {
      const err = error as Error;
      if (this.isPermissionDenied(err) && connection.capabilities.supportsSudo) {
        const sudoHandled = await this.handlePermissionDenied(
          connection,
          srcPath.split('/').pop() || srcPath,
          async (password: string) => {
            await this.whileMoving(connection.id, srcPath, connection, destPath, () =>
              this.commandGuard.sudoRename(connection, srcPath, destPath, password)
            );
            this.auditService.log({
              action: 'move', connectionId: connection.id, hostName: connection.host.name,
              username: connection.host.username, remotePath: srcPath, localPath: destPath, success: true,
            });
          }
        );
        if (sudoHandled) { return; }
      }
      this.auditService.log({
        action: 'move',
        connectionId: connection.id,
        hostName: connection.host.name,
        username: connection.host.username,
        remotePath: srcPath,
        success: false,
        error: err.message,
      });
      throw err;
    }
  }

  /**
   * Copy a remote file or folder across two hosts.
   * Streams via SFTP read → SFTP write, recursing into folders. No local temp files.
   */
  async copyRemoteCrossHost(
    srcConn: SSHConnection,
    srcPath: string,
    destConn: SSHConnection,
    destPath: string,
    isDirectory: boolean,
    token?: vscode.CancellationToken
  ): Promise<void> {
    try {
      if (isDirectory) {
        await this.copyFolderCrossHost(srcConn, srcPath, destConn, destPath, token);
      } else {
        await this.copyFileCrossHost(srcConn, srcPath, destConn, destPath, token);
      }
      this.auditService.log({
        action: 'copy',
        connectionId: srcConn.id,
        hostName: srcConn.host.name,
        username: srcConn.host.username,
        remotePath: srcPath,
        localPath: `${destConn.host.name}:${destPath}`,
        success: true,
      });
    } catch (error) {
      const err = error as Error;
      this.auditService.log({
        action: 'copy',
        connectionId: srcConn.id,
        hostName: srcConn.host.name,
        username: srcConn.host.username,
        remotePath: srcPath,
        success: false,
        error: err.message,
      });
      throw err;
    }
  }

  /**
   * Copy a single file across two hosts by reading into memory then writing.
   */
  private async copyFileCrossHost(
    srcConn: SSHConnection,
    srcPath: string,
    destConn: SSHConnection,
    destPath: string,
    token?: vscode.CancellationToken
  ): Promise<void> {
    if (token?.isCancellationRequested) {
      throw new Error('Cancelled');
    }
    const buffer = await this.readRemoteFile(srcConn, srcPath);
    if (token?.isCancellationRequested) {
      throw new Error('Cancelled');
    }
    await this.withSudoMode(destConn,
      () => destConn.writeFile(destPath, buffer),
      (password) => destConn.sudoWriteFile(destPath, buffer, password));
  }

  /**
   * Recursively copy a folder across two hosts.
   */
  private async copyFolderCrossHost(
    srcConn: SSHConnection,
    srcPath: string,
    destConn: SSHConnection,
    destPath: string,
    token?: vscode.CancellationToken
  ): Promise<void> {
    if (token?.isCancellationRequested) {
      throw new Error('Cancelled');
    }
    try {
      await this.withSudoMode(destConn,
        () => destConn.mkdir(destPath),
        (password) => destConn.sudoMkdir(destPath, password));
    } catch (err) {
      const msg = (err as Error).message.toLowerCase();
      if (!msg.includes('file exists') && !msg.includes('eexist')) {
        throw err;
      }
    }

    const entries = await srcConn.listFiles(srcPath);
    if (isWindowsServer(destConn)) {
      // "A.txt" and "a.txt" are one file there: the second would replace the first
      const seen = new Map<string, string>();
      for (const { name } of entries) {
        const same = seen.get(name.toLowerCase());
        if (same) {
          throw new Error(`Windows cannot keep both "${same}" and "${name}" in one folder (${srcPath})`);
        }
        seen.set(name.toLowerCase(), name);
      }
    }
    for (const entry of entries) {
      if (token?.isCancellationRequested) {
        throw new Error('Cancelled');
      }
      const childSrc = `${srcPath}/${entry.name}`;
      const childDest = `${destPath}/${entry.name}`;
      if (entry.isDirectory) {
        if (isWindowsServer(srcConn) && await srcConn.isFolderLink(childSrc)) {
          // It may lead back to a folder above it, and copying would never end
          throw new Error(`${childSrc} is a link to a folder, which cannot be copied to another server`);
        }
        await this.copyFolderCrossHost(srcConn, childSrc, destConn, childDest, token);
      } else if (entry.isSpecial) {
        throw new Error(`${childSrc} is a device, pipe or socket, which cannot be copied to another server`);
      } else {
        await this.copyFileCrossHost(srcConn, childSrc, destConn, childDest, token);
      }
    }
  }

  private isMappingUnder(mapping: FileMapping, connectionId: string, remotePath: string): boolean {
    return mapping.connectionId === connectionId &&
      (mapping.remotePath === remotePath || mapping.remotePath.startsWith(remotePath + '/'));
  }

  /**
   * Run a move or rename while keeping edits of the moved files safe: uploads already under way
   * finish first, and a save made during the move waits, then goes to the new place.
   * `move` resolves to false when the source is still there, so editors stay on it.
   */
  async whileMoving(
    srcConnectionId: string,
    srcPath: string,
    destConnection: SSHConnection,
    destPath: string,
    move: () => Promise<boolean | void>
  ): Promise<void> {
    const uploading = () => [...this.fileMappings].filter(([localPath, mapping]) =>
      this.isMappingUnder(mapping, srcConnectionId, srcPath) &&
      (this.pendingUploads.has(localPath) || this.pendingUploadPromises.has(localPath)));
    for (let open = uploading(); open.length > 0; open = uploading()) {
      await Promise.all(open.map(([localPath]) => this.flushPendingUpload(localPath).catch(() => undefined)));
    }

    let release!: () => void;
    const entry = {
      connectionId: srcConnectionId,
      path: srcPath,
      done: new Promise<void>((resolve) => { release = resolve; }),
    };
    this.activeMoves.add(entry);
    try {
      if ((await move()) !== false) {
        this.followMovedPath(srcConnectionId, srcPath, destConnection, destPath);
      }
    } finally {
      this.activeMoves.delete(entry);
      release();
    }
  }

  /**
   * Point files open in an editor at their new place after a move, so the next save
   * goes there instead of re-creating the old path (issue #18). Covers the moved
   * path itself and everything below it, also when it moved to another server.
   */
  private followMovedPath(srcConnectionId: string, oldPath: string, destConnection: SSHConnection, newPath: string): void {
    for (const [localPath, mapping] of this.fileMappings) {
      if (!this.isMappingUnder(mapping, srcConnectionId, oldPath)) {
        continue;
      }
      mapping.remotePath = newPath + mapping.remotePath.substring(oldPath.length);
      if (mapping.remoteFile) {
        mapping.remoteFile = {
          ...mapping.remoteFile,
          path: mapping.remotePath,
          name: path.posix.basename(mapping.remotePath),
          connectionId: destConnection.id,
        };
      }
      if (destConnection.id !== srcConnectionId) {
        mapping.connectionId = destConnection.id;
        mapping.connection = destConnection;
        // The backup stayed on the old server, and the new copy has its own time.
        mapping.serverBackupPath = undefined;
        mapping.lastRemoteModTime = undefined;
      }
      // Reconnecting this editor after a restart reads the path from here.
      this.saveFileMetadata(localPath, mapping.remotePath, mapping.connectionId);
      if (this.currentWatchedFile?.localPath === localPath) {
        this.stopCurrentFileWatch()
          .then(() => this.startFileWatch(localPath, mapping))
          .catch((err) => infoLog('file-service', 'move/rewatch-failed', { error: (err as Error).message }));
      }
      infoLog('file-service', 'move/open-file-follows', { connectionId: destConnection.id, remotePath: mapping.remotePath });
    }
  }

  /**
   * Get all open file mappings
   */
  getOpenFiles(): FileMapping[] {
    return Array.from(this.fileMappings.values());
  }

  /**
   * Get mapping for a local file path
   * Handles path normalization for cross-platform compatibility
   */
  getMappingForLocalPath(localPath: string): { connectionId: string; remotePath: string } | undefined {
    // Try exact match first
    const mapping = this.fileMappings.get(localPath);
    if (mapping) {
      return {
        connectionId: mapping.connectionId,
        remotePath: mapping.remotePath,
      };
    }

    // On Windows, paths may have different casing or drive letter format
    // Try case-insensitive search and path normalization
    const normalizedInput = path.normalize(localPath).toLowerCase();
    for (const [storedPath, storedMapping] of this.fileMappings) {
      const normalizedStored = path.normalize(storedPath).toLowerCase();
      if (normalizedInput === normalizedStored) {
        return {
          connectionId: storedMapping.connectionId,
          remotePath: storedMapping.remotePath,
        };
      }
    }

    return undefined;
  }

  /**
   * Get frequently opened files for a connection
   */
  getFrequentFiles(connectionId: string, limit?: number): string[] {
    return this.folderHistoryService.getFrequentFiles(connectionId, limit);
  }

  /**
   * Cancel all pending file preload operations
   */
  cancelPreloading(): void {
    this.priorityQueue.cancelAll();
  }

  /**
   * Check if file preloading is in progress
   */
  isPreloadingInProgress(): boolean {
    return this.priorityQueue.isPreloadingInProgress();
  }

  /**
   * Get file preload status for UI display
   */
  getPreloadStatus(): { active: number; queued: number; completed: number; total: number; byPriority: { [key: number]: number } } {
    return this.priorityQueue.getStatus();
  }

  /**
   * Preload frequently opened files for a connection
   * Downloads files in background to cache them locally
   * Uses IDLE priority since file preloading is lowest priority background work
   */
  async preloadFrequentFiles(connection: SSHConnection, limit: number = 5): Promise<void> {
    // Reset this connection's queue if it was cancelled and no tasks are running
    if (this.priorityQueue.isConnectionCancelled(connection.id) && !this.priorityQueue.isPreloadingInProgress()) {
      this.priorityQueue.resetConnection(connection.id);
    }

    if (this.priorityQueue.isConnectionCancelled(connection.id)) {
      return;
    }

    const frequentFiles = this.folderHistoryService.getFrequentFiles(connection.id, limit);

    for (const filePath of frequentFiles) {
      if (this.priorityQueue.isConnectionCancelled(connection.id)) {
        break;
      }

      // Get the same temp file path as openRemoteFile
      const localPath = this.getLocalFilePath(connection.id, filePath);

      // Skip if already cached (file exists and has mapping)
      if (this.fileMappings.has(localPath) && fs.existsSync(localPath)) {
        continue;
      }

      // Skip if lock exists (already being loaded)
      if (this.fileOperationLocks.has(localPath)) {
        continue;
      }

      // Enqueue with IDLE priority - file preloading is lowest priority background work
      this.priorityQueue.enqueue(
        connection.id,
        `Preload file ${path.basename(filePath)}`,
        PreloadPriority.IDLE,
        async () => {
          await this.preloadFile(connection, filePath, localPath);
        }
      ).catch(() => {
        /* Silently ignore preload errors */
      });
    }
  }

  /**
   * Preload a single file in background
   */
  private async preloadFile(connection: SSHConnection, remotePath: string, localPath: string): Promise<void> {
    const releaseLock = await this.acquireFileLock(localPath);

    try {
      // Double check it's still not cached
      if (this.fileMappings.has(localPath) && fs.existsSync(localPath)) {
        return;
      }

      // Ensure temp directory exists
      this.ensureTempDir();

      // Download content
      const content = await connection.readFile(remotePath);
      const contentStr = content.toString('utf-8');
      if (this.wouldLoseEdit(localPath, content)) {
        return;
      }

      // Write to disk
      fs.writeFileSync(localPath, content);

      // Store mapping (but don't open the document)
      const mapping: FileMapping = {
        connectionId: connection.id,
        remotePath: remotePath,
        localPath,
        lastSyncTime: Date.now(),
        lastRemoteSize: content.length, // Initialize size for smart refresh
        originalContent: contentStr,
      };
      this.fileMappings.set(localPath, mapping);
      this._onFileMappingsChanged.fire();

      // Save metadata to disk for recovery after VS Code restart
      this.saveFileMetadata(localPath, remotePath, connection.id, content);
    } finally {
      releaseLock();
    }
  }

  /**
   * Get the temp directory path
   */
  getTempDir(): string {
    return this.tempDir;
  }

  /**
   * Clean up temp files for a connection
   */
  cleanupConnection(connectionId: string): void {
    // Create snapshot to avoid concurrent modification during iteration
    const mappingsSnapshot = Array.from(this.fileMappings.entries());
    for (const [localPath, mapping] of mappingsSnapshot) {
      if (mapping.connectionId === connectionId) {
        const keep = isSvgFile(localPath) || this.keepsUnsavedEdit(localPath); // an image tab stays readable

        // Clear any pending upload timer
        const pending = this.pendingUploads.get(localPath);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingUploads.delete(localPath);
        }
        // An upload that will not come: refresh would wait for it for ever
        this.uploadSpinners.get(localPath)?.dispose();
        this.uploadSpinners.delete(localPath);
        this.uploadingFiles.delete(localPath);

        // Try to delete the temp file
        try {
          if (!keep && fs.existsSync(localPath)) {
            fs.unlinkSync(localPath);
          }
        } catch {
          // Ignore errors during cleanup
        }
        this.fileMappings.delete(localPath);
      }
    }

    // Notify decoration provider that mappings changed
    this._onFileMappingsChanged.fire();
    this._onUploadStateChanged.fire();
  }

  /**
   * Clean up all temp files
   */
  cleanupAll(): void {
    // Create snapshot to avoid concurrent modification during iteration
    const localPaths = Array.from(this.fileMappings.keys());
    for (const localPath of localPaths) {
      try {
        if (!isSvgFile(localPath) && !this.keepsUnsavedEdit(localPath) && fs.existsSync(localPath)) {
          fs.unlinkSync(localPath);
        }
      } catch {
        // Ignore errors during cleanup
      }
    }
    this.fileMappings.clear();
  }

  // ─── Sudo Helpers ──────────────────────────────────────────────────

  /** Check if an error is a permission denied error */
  private isPermissionDenied(error: Error): boolean {
    if (error instanceof PartialMoveError) {
      return false; // a sudo retry would move the rest INTO the copy that already exists
    }
    const msg = error.message.toLowerCase();
    return msg.includes('permission denied') || msg.includes('eacces');
  }

  /**
   * Prompt user for sudo action when permission is denied.
   * Returns 'once' (sudo this op), 'connection' (sudo all), or null (cancel).
   */
  private async promptSudoAction(fileName: string, hostName: string): Promise<'once' | 'connection' | null> {
    const action = await vscode.window.showErrorMessage(
      unlinked(`Permission denied: ${fileName} on ${hostName}. ` +
      `You can retry this operation with sudo, or enable sudo for all operations on this connection (until disconnect).`),
      'Sudo Once', 'Sudo All', 'Cancel'
    );
    if (action === 'Sudo Once') { return 'once'; }
    if (action === 'Sudo All') { return 'connection'; }
    return null;
  }

  /**
   * Get sudo password — from cache or prompt.
   * Returns null if user cancels.
   */
  private async getSudoPassword(connection: SSHConnection): Promise<string | null> {
    const credService = CredentialService.getInstance();
    const hostId = connection.host.id;

    // Check cache first
    let password = credService.getSudoPasswordCached(hostId);
    if (password) { return password; }

    // Prompt user
    password = await credService.promptSudoPassword(connection.host.name);
    if (!password) { return null; }

    // Cache if setting enabled
    const config = vscode.workspace.getConfiguration('sshLite');
    if (config.get<boolean>('cacheSudoPassword', false)) {
      credService.cacheSudoPassword(hostId, password);
    }

    return password;
  }

  /**
   * Run an operation, and again through sudo when it is refused by permission and Sudo Mode
   * is on for the connection. With the mode off the refusal stands.
   */
  private async withSudoMode<T>(
    connection: SSHConnection,
    run: () => Promise<T>,
    sudo: (password: string) => Promise<T>
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const password = connection.sudoMode ? connection.sudoPassword : null;
      if (!password || !this.isPermissionDenied(error as Error) || !hasCapability(connection, 'supportsSudo')) {
        throw error;
      }
      return sudo(password);
    }
  }

  private readRemoteFile(connection: SSHConnection, remotePath: string): Promise<Buffer> {
    return this.withSudoMode(connection,
      () => connection.readFile(remotePath),
      (password) => connection.sudoReadFile(remotePath, password));
  }

  /** The server may have been connected again while a question was open. */
  private currentConnection(connection: SSHConnection): SSHConnection {
    return ConnectionManager.getInstance().getConnection(connection.id) ?? connection;
  }

  /**
   * Handle permission denied errors: with sudo right away when Sudo Mode is on, otherwise
   * after a 3-choice dialog.
   * If user chooses sudo, calls retryFn with the password.
   * Returns true if the operation was retried successfully, false otherwise.
   */
  private async handlePermissionDenied(
    connection: SSHConnection,
    fileName: string,
    retryFn: (password: string) => Promise<void>
  ): Promise<boolean> {
    // Backstop: sudo escalation needs a shell — FTP has none. Every caller
    // already gates on `capabilities.supportsSudo`, but guarding here too means
    // a future caller that forgets cannot reach connection.enableSudoMode(),
    // which FTPConnection does not implement (would be a TypeError). Return
    // "not handled" so the original permission error surfaces unchanged.
    if (!hasCapability(connection, 'supportsSudo')) {
      return false;
    }
    // Sudo Mode is on: the user has agreed already, and the connection holds the password
    const held = connection.sudoMode ? connection.sudoPassword : null;
    const action = held ? null : await this.promptSudoAction(fileName, connection.host.name);
    if (!held && !action) { return false; }

    const password = held ?? await this.getSudoPassword(connection);
    if (!password) { return false; }

    connection = this.currentConnection(connection);
    if (action === 'connection') {
      connection.enableSudoMode(password);
      vscode.window.setStatusBarMessage(
        `$(shield) Sudo mode enabled for ${connection.host.name} — right-click to disable`,
        8000
      );
      vscode.commands.executeCommand('sshLite.refreshHosts');
    }

    try {
      await retryFn(password);
      return true;
    } catch (retryError) {
      const err = retryError as Error;
      const msg = err.message.toLowerCase();

      if (msg.includes('incorrect password')) {
        // Wrong password — clear cache, disable sudo mode, offer retry
        CredentialService.getInstance().clearSudoPassword(connection.host.id);
        connection.disableSudoMode();
        vscode.commands.executeCommand('sshLite.refreshHosts');
        const retry = await vscode.window.showErrorMessage(
          unlinked(`Incorrect sudo password for ${connection.host.name}`),
          'Try Again', 'Cancel'
        );
        if (retry === 'Try Again') {
          return this.handlePermissionDenied(connection, fileName, retryFn);
        }
      } else if (msg.includes('not in the sudoers') || msg.includes('not allowed')) {
        // User is not authorized for sudo at all
        connection.disableSudoMode();
        vscode.commands.executeCommand('sshLite.refreshHosts');
        vscode.window.showErrorMessage(
          unlinked(`User "${connection.host.username}" is not allowed to use sudo on ${connection.host.name}.`)
        );
      } else if (msg.includes('command not found')) {
        // sudo not installed
        connection.disableSudoMode();
        vscode.commands.executeCommand('sshLite.refreshHosts');
        vscode.window.showErrorMessage(
          unlinked(`sudo is not installed on ${connection.host.name}. Cannot elevate permissions.`)
        );
      } else {
        // Other failure (disk full, file locked, network error, etc.)
        // If "Sudo All" was just activated and immediately failed, revert it
        if (action === 'connection') {
          connection.disableSudoMode();
          vscode.commands.executeCommand('sshLite.refreshHosts');
        }
        const retry = await vscode.window.showErrorMessage(
          unlinked(`Sudo operation failed on ${connection.host.name}: ${err.message}`),
          'Try Again', 'Cancel'
        );
        if (retry === 'Try Again') {
          return this.handlePermissionDenied(connection, fileName, retryFn);
        }
      }
      return false;
    }
  }

  // ─── Manual sudo command helpers (Save as Root / Save as User / New File as Root) ──

  /**
   * Write the active editor's content to a remote file using sudo, bypassing
   * the SFTP path entirely. Used by the `Save File as Root` and
   * `Save File as User…` commands so users don't have to wait for an EACCES
   * before elevating.
   *
   * On success the editor is reverted from disk to clear the dirty marker.
   * On auth failure the cached sudo password is cleared.
   */
  async saveAsRootCommand(
    connection: SSHConnection,
    mapping: FileMapping,
    newContent: string,
    runAsUser?: string,
  ): Promise<void> {
    const fileName = path.basename(mapping.remotePath);
    const userLabel = runAsUser ?? 'root';
    const { localPath } = mapping;
    const localContent = () => fs.existsSync(localPath) ? fs.readFileSync(localPath) : undefined;
    const before = localContent();

    const password = await this.getSudoPassword(connection);
    if (!password) { return; }

    const now = localContent();
    if (now && !(before && now.equals(before)) && !isTextOf(now, newContent)) {
      vscode.window.showWarningMessage(
        unlinked(`${fileName} was not saved as ${userLabel}: it was saved again while the password was asked. Run the command again.`));
      return;
    }
    if (!await this.confirmNotUtf8(mapping, password)) { return; }
    // An earlier save that still waits would replace this text: it is only needed if this one fails
    const waiting = this.pendingUploads.get(localPath);
    const rootSave = this.rootSaves.get(localPath) ?? { running: 0 };
    if (waiting) {
      clearTimeout(waiting.timer);
      this.pendingUploads.delete(localPath);
      rootSave.earlierUpload = waiting.uploadFn;
    }
    rootSave.running++;
    this.rootSaves.set(localPath, rootSave);

    const text = withByteOrderMark(localPath, newContent);
    const content = Buffer.from(text, 'utf-8');
    infoLog('sudo', 'manual-save/begin', {
      host: connection.host.name,
      op: 'write',
      runAsUser: userLabel,
      bytes: content.length,
    });

    try {
      let localCopyIsCurrent = false;
      await this.queueUpload(localPath, mapping, async () => {
        this.assertNotMovedAway(connection, mapping);
        await connection.sudoWriteFile(mapping.remotePath, content, password, runAsUser);
        infoLog('sudo', 'manual-save/ok', {
          host: connection.host.name,
          remotePath: mapping.remotePath,
          bytes: content.length,
          runAsUser: userLabel,
        });
        vscode.window.setStatusBarMessage(
          `$(shield) Saved ${fileName} as ${userLabel}`,
          5000,
        );
        if (rootSave.earlierUpload && !this.pendingUploads.has(localPath)) {
          this.uploadSpinners.get(localPath)?.dispose();
          this.uploadSpinners.delete(localPath);
          this.uploadingFiles.delete(localPath);
          this._onUploadStateChanged.fire();
        }
        rootSave.earlierUpload = undefined;
        mapping.originalContent = text;
        mapping.lastRemoteSize = content.length;
        mapping.lastStatSize = undefined;
        mapping.lastSyncTime = Date.now();
        // The server has this text now. The local file gets it too, unless the editor saved it already.
        try {
          const local = localContent();
          if (local && !isTextOf(local, newContent) && !(before && local.equals(before))) {
            // A newer text was saved meanwhile. It stays, and is not on the server yet.
            this.saveFileMetadata(localPath, mapping.remotePath, mapping.connectionId, text);
            return;
          }
          if (!local || !isTextOf(local, newContent)) {
            fs.writeFileSync(localPath, content);
          }
        } catch (error) {
          // Saved all the same. The editor keeps the text: a revert would show the old one.
          infoLog('file-service', 'save-as-root/local-copy-failed', { localPath, errorMessage: (error as Error).message });
          return;
        }
        this.markSynced(mapping);
        localCopyIsCurrent = true;
      });
      if (!localCopyIsCurrent) {
        return;
      }
      // Refresh the editor from disk so VS Code's dirty marker clears. Not when the user typed
      // on or went to another file meanwhile: revert would delete that text.
      const document = vscode.window.activeTextEditor?.document;
      if (document && normalizeLocalPath(document.uri.fsPath) === localPath && document.getText() === newContent) {
        await this.showDiskVersion(document);
      }
    } catch (err) {
      const message = (err as Error).message;
      infoLog('sudo', 'manual-save/fail', {
        host: connection.host.name,
        remotePath: mapping.remotePath,
        runAsUser: userLabel,
        errorMessage: message,
      });
      if (message.toLowerCase().includes('incorrect password')) {
        CredentialService.getInstance().clearSudoPassword(connection.host.id);
      }
      vscode.window.showErrorMessage(unlinked(`Save as ${userLabel} failed: ${message}`));
    } finally {
      // Only after the last one: another one that still runs may bring a newer text
      if (--rootSave.running === 0) {
        this.rootSaves.delete(localPath);
        if (rootSave.earlierUpload && !this.pendingUploads.has(localPath)) {
          void rootSave.earlierUpload();
        }
      }
    }
  }

  /**
   * Create an empty file at the given remote path using sudo. The caller is
   * responsible for refreshing the tree and opening the file in the editor.
   */
  async newFileAsRootCommand(
    connection: SSHConnection,
    remotePath: string,
  ): Promise<boolean> {
    const password = await this.getSudoPassword(connection);
    if (!password) { return false; }

    infoLog('sudo', 'manual-newfile/begin', {
      host: connection.host.name,
      remotePath,
    });
    try {
      await connection.sudoWriteFile(remotePath, Buffer.alloc(0), password);
      infoLog('sudo', 'manual-newfile/ok', {
        host: connection.host.name,
        remotePath,
      });
      return true;
    } catch (err) {
      const message = (err as Error).message;
      infoLog('sudo', 'manual-newfile/fail', {
        host: connection.host.name,
        remotePath,
        errorMessage: message,
      });
      if (message.toLowerCase().includes('incorrect password')) {
        CredentialService.getInstance().clearSudoPassword(connection.host.id);
      }
      vscode.window.showErrorMessage(unlinked(`New file as root failed: ${message}`));
      return false;
    }
  }

  /**
   * Dispose of resources
   */
  dispose(): void {
    this.cleanupAll();
    this.stopGlobalRefreshTimer();
    this.stopAutoCleanupTimer();
    this.stopFocusedFilePollTimer();
    this.stopWatchHeartbeat();

    // Dispose file change subscriptions (prevents stale callbacks after reconnect)
    for (const sub of this.fileChangeSubscriptions.values()) {
      sub.dispose();
    }
    this.fileChangeSubscriptions.clear();

    if (this.saveListenerDisposable) {
      this.saveListenerDisposable.dispose();
    }

    if (this.configChangeListener) {
      this.configChangeListener.dispose();
    }

    this._onFileMappingsChanged.dispose();
    this._onUploadStateChanged.dispose();
    this._onWatchedFileChanged.dispose();
    this._onOpenFilesChanged.dispose();
    this._onFileLoadingChanged.dispose();

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    for (const pending of this.pendingUploads.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingUploads.clear();

    for (const spinner of this.uploadSpinners.values()) {
      spinner.dispose();
    }
    this.uploadSpinners.clear();

    // Reset singleton instance to ensure clean state on reload
    FileService._instance = undefined as unknown as FileService;
  }
}

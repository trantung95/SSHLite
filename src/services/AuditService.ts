import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { infoLog } from '../utils/diagnosticLog';

/**
 * Audit action types
 */
export type AuditAction = 'create' | 'edit' | 'delete' | 'download' | 'upload' | 'mkdir' | 'rename' | 'move' | 'copy';

/**
 * Audit log entry
 */
export interface AuditEntry {
  timestamp: string;
  action: AuditAction;
  connectionId: string;
  hostName: string;
  username: string;
  remotePath: string;
  localPath?: string;
  fileSize?: number;
  bytesChanged?: number;
  diff?: string;
  success: boolean;
  error?: string;
}

const DIFF_LEFT_OUT = '(the changed lines were removed to keep the log small)';
const asText = (entries: AuditEntry[]): string => JSON.stringify(entries, null, 2);

/**
 * Service for audit trail logging
 * Logs to both local JSON file and VS Code Output Channel
 *
 * The file is a JSON array that every VS Code window writes to, so it is the only list of entries:
 * an entry is added at its end, and nothing is kept in memory.
 */
export class AuditService {
  private static _instance: AuditService;
  private outputChannel: vscode.OutputChannel;
  private logFilePath: string;
  /** Above this size the changed lines of the oldest edits go, until half of it is left. */
  private maxBytes: number = 10 * 1024 * 1024;

  private constructor() {
    this.outputChannel = vscode.window.createOutputChannel('SSH Lite Audit');
    this.logFilePath = this.getLogFilePath();
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): AuditService {
    if (!AuditService._instance) {
      AuditService._instance = new AuditService();
    }
    return AuditService._instance;
  }

  /**
   * Get log file path
   */
  private getLogFilePath(): string {
    const config = vscode.workspace.getConfiguration('sshLite');
    const customPath = config.get<string>('auditLogPath', '');

    if (customPath) {
      return customPath;
    }

    // Keep audit logs beside normal local workspaces. A UI extension inside a
    // Remote-SSH window receives a vscode-remote: workspace URI; its fsPath is
    // the server path and must never be passed to the local Node.js fs module.
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (workspaceFolder?.uri.scheme === 'file') {
      const vscodePath = path.join(workspaceFolder.uri.fsPath, '.vscode');
      if (!fs.existsSync(vscodePath)) {
        fs.mkdirSync(vscodePath, { recursive: true });
      }
      return path.join(vscodePath, 'ssh-lite-audit.json');
    }

    if (workspaceFolder) {
      infoLog('audit-service', 'workspace-storage-skipped', {
        scheme: workspaceFolder.uri.scheme,
        fallback: 'local-home',
      });
    }

    // No workspace or a non-file workspace: use storage on this extension host.
    const sshLitePath = path.join(os.homedir(), '.ssh-lite');
    if (!fs.existsSync(sshLitePath)) {
      fs.mkdirSync(sshLitePath, { recursive: true });
    }
    return path.join(sshLitePath, 'audit.json');
  }

  /** All entries of the file. Throws when it cannot be read. */
  private readEntries(): AuditEntry[] {
    if (!fs.existsSync(this.logFilePath)) { return []; }
    const text = fs.readFileSync(this.logFilePath, 'utf-8');
    const entries = text.trim() ? JSON.parse(text) : [];
    if (!Array.isArray(entries)) { throw new Error(`${this.logFilePath} is not an audit log`); }
    return entries;
  }

  private entriesOrNone(): AuditEntry[] {
    try {
      return this.readEntries();
    } catch (error) {
      infoLog('audit-service', 'read-failed', { path: this.logFilePath, error: (error as Error).message });
      return [];
    }
  }

  private get damagedFilePath(): string {
    return `${this.logFilePath}.damaged`;
  }

  /** A file that is no list any more, for example after a power failure, is kept beside the new one. */
  private setDamagedFileAside(): void {
    infoLog('audit-service', 'damaged-file-set-aside', { path: this.damagedFilePath });
    fs.renameSync(this.logFilePath, this.damagedFilePath);
  }

  /** Put an entry before the "]" that ends the file. */
  private append(entry: AuditEntry): void {
    const item = asText([entry]).slice(2); // without "[\n"
    if (!fs.existsSync(this.logFilePath)) {
      fs.writeFileSync(this.logFilePath, `[\n${item}`);
      return;
    }
    const fd = fs.openSync(this.logFilePath, 'r+');
    let size = 0;
    let written = false;
    try {
      size = fs.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, 256));
      fs.readSync(fd, tail, 0, tail.length, size - tail.length);
      const end = /([[}])?\s*\]\s*$/.exec(tail.toString('latin1'));
      const isEmpty = size <= tail.length && !tail.toString('latin1').trim();
      if (isEmpty || end?.[1]) {
        const at = isEmpty ? 0 : size - tail.length + end!.index + 1;
        const text = Buffer.from(isEmpty ? `[\n${item}` : `${end![1] === '}' ? ',' : ''}\n${item}`);
        fs.writeSync(fd, text, 0, text.length, at);
        size = at + text.length;
        fs.ftruncateSync(fd, size);
        written = true;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!written) {
      this.setDamagedFileAside();
      fs.writeFileSync(this.logFilePath, `[\n${item}`);
    } else if (size > this.maxBytes) {
      this.shrink();
    }
  }

  /** Who did what and when stays as long as possible: first the changed lines of old edits go, then old entries. */
  private shrink(): void {
    let entries: AuditEntry[];
    try {
      entries = this.readEntries();
    } catch {
      this.setDamagedFileAside();
      return;
    }
    const goal = this.maxBytes / 2;
    const sizeOf = (entry: AuditEntry): number => Buffer.byteLength(asText([entry]));
    let size = entries.reduce((sum, entry) => sum + sizeOf(entry), 0);
    const before = { entries: entries.length, size };
    entries = entries.map((entry) => {
      if (size <= goal || !entry.diff || entry.diff.endsWith(DIFF_LEFT_OUT)) { return entry; }
      const small = { ...entry, diff: `${entry.diff.split('\n', 1)[0]}\n${DIFF_LEFT_OUT}` };
      size -= sizeOf(entry) - sizeOf(small);
      return small;
    });
    let first = 0;
    while (size > goal && first < entries.length - 1) { size -= sizeOf(entries[first++]); }
    this.replaceFile(entries.slice(first));
    infoLog('audit-service', 'shrunk', { before, after: { entries: entries.length - first, size } });
  }

  /** Never leaves half a file. The log may be a link to a file elsewhere. */
  private replaceFile(entries: AuditEntry[]): void {
    const target = fs.realpathSync(this.logFilePath);
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, asText(entries), { mode: fs.statSync(target).mode & 0o777 });
      fs.renameSync(temporary, target);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }

  /**
   * Generate a simple diff between two strings
   */
  generateDiff(oldContent: string, newContent: string): string {
    const oldLines = oldContent.split('\n');
    const newLines = newContent.split('\n');

    // The same lines at the start and at the end are no change, also when lines were added between them
    let start = 0;
    while (start < Math.min(oldLines.length, newLines.length) && oldLines[start] === newLines[start]) { start++; }
    let oldEnd = oldLines.length;
    let newEnd = newLines.length;
    while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }

    const diff: string[] = [];

    // Simple line-by-line diff
    let addedLines = 0;
    let removedLines = 0;
    let changedLines = 0;

    for (let i = start; i < Math.max(oldEnd, newEnd); i++) {
      const oldLine = i < oldEnd ? oldLines[i] : undefined;
      const newLine = i < newEnd ? newLines[i] : undefined;

      if (oldLine === undefined && newLine !== undefined) {
        diff.push(`+${i + 1}: ${newLine}`);
        addedLines++;
      } else if (oldLine !== undefined && newLine === undefined) {
        diff.push(`-${i + 1}: ${oldLine}`);
        removedLines++;
      } else if (oldLine !== newLine) {
        diff.push(`-${i + 1}: ${oldLine}`);
        diff.push(`+${i + 1}: ${newLine}`);
        changedLines++;
      }
    }

    // Add summary
    const summary = `--- Summary: +${addedLines} added, -${removedLines} removed, ~${changedLines} changed ---`;

    return [summary, ...diff].join('\n');
  }

  /**
   * Log an audit entry
   */
  log(entry: Omit<AuditEntry, 'timestamp'>): void {
    const fullEntry: AuditEntry = {
      ...entry,
      timestamp: new Date().toISOString(),
    };

    // Log to output channel
    this.logToOutputChannel(fullEntry);

    try {
      this.append(fullEntry);
    } catch (error) {
      infoLog('audit-service', 'write-failed', { path: this.logFilePath, error: (error as Error).message });
    }
  }

  /**
   * Log a file edit with diff
   */
  logEdit(
    connectionId: string,
    hostName: string,
    username: string,
    remotePath: string,
    localPath: string,
    oldContent: string,
    newContent: string,
    success: boolean,
    error?: string
  ): void {
    const diff = this.generateDiff(oldContent, newContent);
    const bytesChanged = Math.abs(newContent.length - oldContent.length);

    this.log({
      action: 'edit',
      connectionId,
      hostName,
      username,
      remotePath,
      localPath,
      fileSize: newContent.length,
      bytesChanged,
      diff,
      success,
      error,
    });
  }

  /**
   * Log to VS Code output channel
   */
  private logToOutputChannel(entry: AuditEntry): void {
    const lines = [
      `[${entry.timestamp}] ${entry.action.toUpperCase()} - ${entry.success ? 'SUCCESS' : 'FAILED'}`,
      `  Host: ${entry.hostName} (${entry.username})`,
      `  Path: ${entry.remotePath}`,
    ];

    if (entry.localPath) {
      lines.push(`  Local: ${entry.localPath}`);
    }

    if (entry.fileSize !== undefined) {
      lines.push(`  Size: ${entry.fileSize} bytes`);
    }

    if (entry.bytesChanged !== undefined) {
      lines.push(`  Changed: ${entry.bytesChanged} bytes`);
    }

    if (entry.error) {
      lines.push(`  Error: ${entry.error}`);
    }

    if (entry.diff) {
      lines.push('  Diff:');
      entry.diff.split('\n').forEach((line) => {
        lines.push(`    ${line}`);
      });
    }

    lines.push(''); // Empty line separator

    this.outputChannel.appendLine(lines.join('\n'));
  }

  /**
   * Show audit log in output channel
   */
  showLog(): void {
    this.outputChannel.show();
  }

  /**
   * Get recent entries
   */
  getRecentEntries(count: number = 50): AuditEntry[] {
    return this.entriesOrNone().slice(-count);
  }

  /**
   * Get entries for a specific file
   */
  getEntriesForFile(remotePath: string): AuditEntry[] {
    return this.entriesOrNone().filter((e) => e.remotePath === remotePath);
  }

  /**
   * Get entries for a specific connection
   */
  getEntriesForConnection(connectionId: string): AuditEntry[] {
    return this.entriesOrNone().filter((e) => e.connectionId === connectionId);
  }

  /**
   * Export logs to a file
   */
  async exportLogs(targetPath?: string): Promise<string> {
    const exportPath =
      targetPath ||
      (await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(os.homedir(), 'ssh-lite-audit-export.json')),
        filters: { 'JSON Files': ['json'] },
      }));

    if (!exportPath) {
      throw new Error('No export path selected');
    }

    const exportPathStr = typeof exportPath === 'string' ? exportPath : exportPath.fsPath;
    fs.writeFileSync(exportPathStr, asText(this.readEntries()));

    return exportPathStr;
  }

  /**
   * Clear all logs
   */
  clearLogs(): void {
    fs.writeFileSync(this.logFilePath, asText([]));
    fs.rmSync(this.damagedFilePath, { force: true });
    this.outputChannel.clear();
  }

  /**
   * Dispose of resources
   */
  dispose(): void {
    this.outputChannel.dispose();
  }
}

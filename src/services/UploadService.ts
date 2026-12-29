import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import type { SSHConnection } from '../connection/SSHConnection';
import { UploadCancelledError } from '../connection/sftpUpload';
import { ConnectionState, type IRemoteFile } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { hasCapability } from '../utils/capabilityGuard';
import { formatFileSize } from '../utils/helpers';
import { unlinked } from '../utils/notificationText';
import { isWindowsServer, windowsNameProblem } from '../utils/windowsServer';
import { ActivityService } from './ActivityService';
import { AuditService } from './AuditService';
import { filesWithMoreThanAMode } from './moreThanMode';
import { readLocalItems, type LocalEntry, type UploadItem, type UploadProblem } from './localUpload';

const OVERWRITE = 'Overwrite All';
const SKIP = 'Skip Existing';
const SHOW_LIST = 'Show List';
/** Files sent at the same time. FTP has one connection for everything. */
const PARALLEL = 4;
/** Counts like this many bytes in the progress, so that many small files move it too. */
const PER_FILE = 64 * 1024;
const NAMES_SHOWN = 5;

const files = (n: number): string => `${n} file${n === 1 ? '' : 's'}`;
const folders = (n: number): string => `${n} folder${n === 1 ? '' : 's'}`;
const parentOf = (relativePath: string): string => relativePath.split('/').slice(0, -1).join('/');

export function joinRemote(folder: string, name: string): string {
  return `${folder.replace(/\/+$/, '')}/${name}`;
}

/** The first names, and how many more there are. */
function someNames(names: string[]): string {
  const more = names.length - NAMES_SHOWN;
  return names.slice(0, NAMES_SHOWN).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

interface Plan {
  folders: LocalEntry[];
  files: LocalEntry[];
  /** Files that are on the server already: the relative path, and the path there. Windows may write the name in other letters. */
  existing: Map<string, string>;
  /** Folders of the server that were there before and get new content. */
  merged: string[];
}

interface Outcome {
  uploaded: number;
  /** Folders created. */
  folders: number;
  /** Files left alone because the user chose so. */
  skipped: number;
  /** Files that could not be uploaded. */
  failed: number;
  /** Files not reached before the end. */
  remaining: number;
  cancelled: boolean;
  /** Files that allow more than before, with their old mode. */
  opened: string[];
  /** Old versions of replaced files that are still on the server. */
  oldFiles: string[];
}

/**
 * Uploads files and folders into a folder of a server. A folder merges into one of the same name.
 * Existing files are replaced or left alone as the user answers, and one failure does not stop the rest.
 */
export class UploadService {
  private static _instance: UploadService | undefined;

  static getInstance(): UploadService {
    return (UploadService._instance ??= new UploadService());
  }

  /** Returns the folders of the server whose content changed. */
  async upload(connection: SSHConnection, folder: string, items: readonly UploadItem[]): Promise<string[]> {
    infoLog('upload', 'begin', { connectionId: connection.id, folder, items: items.length });
    const stop = new vscode.CancellationTokenSource();
    const problems: UploadProblem[] = [];
    try {
      const plan = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Preparing the upload...', cancellable: true },
        async (_progress, token) => {
          const isCancelled = (): boolean => token.isCancellationRequested;
          const local = await readLocalItems(items, isCancelled);
          problems.push(...local.problems);
          const made = await this.plan(connection, folder, local.entries, problems, isCancelled);
          return isCancelled() ? undefined : made;
        }
      );
      if (!plan) { return []; }

      let overwrite = false;
      if (plan.existing.size > 0) {
        const choice = await this.askAboutExisting(connection, folder, plan);
        if (!choice) { return []; }
        overwrite = choice === OVERWRITE;
      }
      const toSend = overwrite ? plan.files : plan.files.filter((file) => !plan.existing.has(file.relativePath));
      const skipped = plan.files.length - toSend.length;
      if (toSend.length === 0 && plan.folders.length === 0) {
        this.report(connection, folder, { uploaded: 0, folders: 0, skipped, failed: 0, remaining: 0, cancelled: false, opened: [], oldFiles: [] }, problems);
        return [];
      }
      return await this.send(connection, folder, plan, toSend, skipped, problems, stop);
    } finally {
      stop.dispose();
    }
  }

  private async askAboutExisting(connection: SSHConnection, folder: string, plan: Plan): Promise<string | undefined> {
    const names = [...plan.existing.keys()];
    const one = names.length === 1;
    return vscode.window.showWarningMessage(
      one ? `"${names[0]}" already exists on ${connection.host.name}.` : `${names.length} of ${files(plan.files.length)} already exist on ${connection.host.name}.`,
      { modal: true, detail: `Folder: ${folder}\n${someNames(names)}\n\nOverwriting replaces the files on the server. It cannot be undone.` },
      OVERWRITE, SKIP
    );
  }

  /** Compare with the server, folder by folder, and leave out what cannot be stored there. */
  private async plan(
    connection: SSHConnection,
    folder: string,
    entries: LocalEntry[],
    problems: UploadProblem[],
    isCancelled: () => boolean
  ): Promise<Plan> {
    const plan: Plan = { folders: [], files: [], existing: new Map(), merged: [folder] };
    const windows = isWindowsServer(connection);
    const key = (name: string): string => (windows ? name.toLowerCase() : name);
    /** Content of the folders that are on the server already, by relative path. */
    const listed = new Map<string, Map<string, IRemoteFile>>([['', await this.list(connection, folder, key)]]);
    const left = new Set<string>();
    const taken = new Set<string>();
    const leaveOut = (entry: LocalEntry, reason: string): void => {
      if (entry.isDirectory) { left.add(entry.relativePath); }
      problems.push({ name: entry.relativePath, reason });
    };

    for (const entry of entries) {
      if (isCancelled()) { break; }
      const parent = parentOf(entry.relativePath);
      if (left.has(parent)) { // its folder is not uploaded, and is named as the reason
        leaveOut(entry, `the folder "${parent}" is not uploaded`);
        continue;
      }
      const name = path.posix.basename(entry.relativePath);
      const problem = this.nameProblem(connection, name);
      if (problem) {
        leaveOut(entry, problem);
        continue;
      }
      if (taken.has(key(entry.relativePath))) {
        leaveOut(entry, 'another item of this upload has the same name on the server');
        continue;
      }
      taken.add(key(entry.relativePath));

      const remote = listed.get(parent)?.get(key(name));
      if (!entry.isDirectory) {
        if (remote?.isDirectory) {
          leaveOut(entry, 'a folder with this name exists on the server');
          continue;
        }
        if (remote) { plan.existing.set(entry.relativePath, joinRemote(folder, parent ? `${parent}/${remote.name}` : remote.name)); }
        plan.files.push(entry);
        continue;
      }
      if (remote) {
        const remotePath = joinRemote(folder, entry.relativePath);
        // A link to a folder is listed as a file
        const isFolder = remote.isDirectory || await connection.stat(remotePath).then((s) => s.isDirectory, () => false);
        if (!isFolder) {
          leaveOut(entry, 'a file or a link with this name exists on the server');
          continue;
        }
        plan.merged.push(remotePath);
        listed.set(entry.relativePath, await this.list(connection, remotePath, key));
      } else {
        plan.folders.push(entry);
      }
    }
    return plan;
  }

  private nameProblem(connection: SSHConnection, name: string): string | undefined {
    if (!name || name === '.' || name === '..' || /[/\0]/.test(name)) { return 'the server cannot store this name'; }
    if (isWindowsServer(connection)) { return windowsNameProblem(name); }
    if (!hasCapability(connection, 'supportsExec') && /[\r\n]/.test(name)) { return 'FTP cannot store a name with a line break'; }
    return undefined;
  }

  /** A folder that cannot be listed counts as empty: uploading never replaces a file it was not told about. */
  private async list(connection: SSHConnection, folder: string, key: (name: string) => string): Promise<Map<string, IRemoteFile>> {
    try {
      return new Map((await connection.listFiles(folder)).map((file) => [key(file.name), file]));
    } catch (error) {
      infoLog('upload', 'list-failed', { connectionId: connection.id, folder, error: (error as Error).message });
      return new Map();
    }
  }

  private async send(
    connection: SSHConnection,
    folder: string,
    plan: Plan,
    toSend: LocalEntry[],
    skipped: number,
    problems: UploadProblem[],
    stop: vscode.CancellationTokenSource
  ): Promise<string[]> {
    connection = ConnectionManager.getInstance().getConnection(connection.id) ?? connection; // reconnected during the question
    const result: Outcome = { uploaded: 0, folders: 0, skipped, failed: 0, remaining: 0, cancelled: false, opened: [], oldFiles: [] };
    const total = toSend.reduce((sum, file) => sum + file.size + PER_FILE, 0) || 1;
    const activities = ActivityService.getInstance();
    const what = toSend.length === 0 ? folders(plan.folders.length)
      : toSend.length === 1 ? path.posix.basename(toSend[0].relativePath) : files(toSend.length);
    const activityId = activities.startActivity('upload', connection.id, connection.host.name, `Upload: ${what}`, {
      detail: formatFileSize(toSend.reduce((sum, file) => sum + file.size, 0)),
      cancellable: true,
      onCancel: () => stop.cancel(),
    });
    const isCancelled = (): boolean => stop.token.isCancellationRequested;
    const uploaded = new Set<string>();
    const connected = (): boolean => connection.state === ConnectionState.Connected;

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: unlinked(`Uploading ${what} to ${connection.host.name}`), cancellable: true },
      async (progress, token) => {
        token.onCancellationRequested(() => stop.cancel());
        let sent = 0;
        const advance = (bytes: number, message?: string): void => {
          sent += bytes;
          progress.report({ message: message && unlinked(message), increment: (bytes / total) * 100 });
        };
        const replaced = toSend.flatMap((file) => plan.existing.get(file.relativePath) ?? []);
        const inPlace = replaced.length > 0 && hasCapability(connection, 'supportsExec')
          ? await filesWithMoreThanAMode(connection, replaced) : new Set<string>();
        const missing = await this.makeFolders(connection, folder, plan.folders, problems, result, isCancelled);

        let next = 0;
        const worker = async (): Promise<void> => {
          while (next < toSend.length && !isCancelled() && connected()) {
            const file = toSend[next++];
            if (missing.has(parentOf(file.relativePath))) {
              result.failed++;
              problems.push({ name: file.relativePath, reason: 'its folder could not be created' });
              continue;
            }
            const message = `${next} of ${toSend.length}: ${file.relativePath}`;
            advance(0, message);
            activities.updateProgress(activityId, (sent / total) * 100, message);
            const remotePath = plan.existing.get(file.relativePath) ?? joinRemote(folder, file.relativePath);
            await this.sendOne(connection, remotePath, file, {
              overwrite: plan.existing.has(file.relativePath), inPlace: inPlace.has(remotePath), isCancelled, onProgress: (bytes) => advance(bytes),
            }, result, problems, uploaded);
            advance(PER_FILE);
          }
        };
        const workers = hasCapability(connection, 'supportsExec') ? PARALLEL : 1;
        await Promise.all(Array.from({ length: Math.min(workers, toSend.length) }, worker));
        result.remaining = toSend.length - result.uploaded - result.failed;
        result.cancelled = isCancelled();
      }
    );

    this.audit(connection, folder, toSend, uploaded, problems);
    const summary = this.report(connection, folder, result, problems);
    if (result.cancelled) {
      activities.cancelActivity(activityId);
    } else if (problems.length > 0 || result.remaining > 0) {
      activities.failActivity(activityId, summary);
    } else {
      activities.completeActivity(activityId, summary);
    }
    return plan.merged;
  }

  /** Create the folders, parents first. Returns the relative paths of those that are not there now. */
  private async makeFolders(
    connection: SSHConnection,
    folder: string,
    folders: LocalEntry[],
    problems: UploadProblem[],
    result: Outcome,
    isCancelled: () => boolean
  ): Promise<Set<string>> {
    const missing = new Set<string>();
    for (const entry of folders) {
      if (isCancelled() || connection.state !== ConnectionState.Connected) { break; }
      if (missing.has(parentOf(entry.relativePath))) {
        missing.add(entry.relativePath);
        continue;
      }
      const remotePath = joinRemote(folder, entry.relativePath);
      try {
        await this.makeFolder(connection, remotePath);
        result.folders++;
      } catch (error) {
        // Created by someone else meanwhile, or in a folder that could not be listed
        if (await connection.stat(remotePath).then((s) => s.isDirectory, () => false)) { continue; }
        missing.add(entry.relativePath);
        problems.push({ name: entry.relativePath, reason: (error as Error).message });
      }
    }
    return missing;
  }

  private async makeFolder(connection: SSHConnection, remotePath: string): Promise<void> {
    try {
      await connection.mkdir(remotePath);
    } catch (error) {
      const password = connection.sudoMode ? connection.sudoPassword : null;
      if (!password || !/permission denied/i.test((error as Error).message)) { throw error; }
      await connection.sudoMkdir(remotePath, password);
    }
  }

  private async sendOne(
    connection: SSHConnection,
    remotePath: string,
    file: LocalEntry,
    options: { overwrite: boolean; inPlace: boolean; isCancelled: () => boolean; onProgress: (bytes: number) => void },
    result: Outcome,
    problems: UploadProblem[],
    uploaded: Set<string>
  ): Promise<void> {
    try {
      await connection.uploadFile(remotePath, file.read, {
        ...options, onModeNotKept: (oldMode) => result.opened.push(`${file.relativePath} (was ${oldMode})`),
        onOldFileLeft: (old) => result.oldFiles.push(old),
      });
      result.uploaded++;
      uploaded.add(file.relativePath);
    } catch (error) {
      if (error instanceof UploadCancelledError) {
        return;
      }
      const failure = (error as Error).message;
      result.failed++;
      problems.push({ name: file.relativePath, reason: failure });
      infoLog('upload', 'file-failed', { connectionId: connection.id, remotePath, error: failure });
    }
  }

  /** One entry for each chosen item: the audit log keeps 1,000 entries, and a folder may hold more files than that. */
  private audit(connection: SSHConnection, folder: string, toSend: LocalEntry[], uploaded: Set<string>, problems: UploadProblem[]): void {
    const chosen = new Map<string, LocalEntry[]>();
    for (const file of toSend) {
      const name = file.relativePath.split('/')[0];
      const content = chosen.get(name);
      if (content) { content.push(file); } else { chosen.set(name, [file]); }
    }
    const reasons = new Map(problems.map((problem) => [problem.name, problem.reason]));
    for (const [name, content] of chosen) {
      const missing = content.filter((file) => !uploaded.has(file.relativePath));
      const single = content.length === 1 && content[0].relativePath === name;
      AuditService.getInstance().log({
        action: 'upload', connectionId: connection.id, hostName: connection.host.name, username: connection.host.username,
        remotePath: joinRemote(folder, name),
        localPath: single ? content[0].localPath : undefined,
        fileSize: content.reduce((sum, file) => sum + (uploaded.has(file.relativePath) ? file.size : 0), 0),
        success: missing.length === 0,
        error: missing.length === 0 ? undefined
          : single ? reasons.get(name) ?? 'not uploaded'
            : `${missing.length} of ${files(content.length)} not uploaded: ${someNames(missing.map((file) => file.relativePath))}`,
      });
    }
  }

  /** Tell how it ended. Returns the sentence. */
  private report(
    connection: SSHConnection,
    folder: string,
    result: Outcome,
    problems: UploadProblem[]
  ): string {
    const counts = [
      `${files(result.uploaded)} uploaded`,
      ...(result.uploaded === 0 && result.folders > 0 ? [`${folders(result.folders)} created`] : []),
      ...(result.skipped > 0 ? [`${result.skipped} skipped`] : []),
      ...(problems.length > 0 ? [`${problems.length} failed`] : []),
      ...(result.remaining > 0 ? [`${result.remaining} not uploaded`] : []),
    ].join(', ');
    const lost = !result.cancelled && result.remaining > 0 ? 'Connection lost during the upload. ' : '';
    const summary = `${result.cancelled ? 'Upload cancelled. ' : lost}${counts}.`;
    infoLog('upload', 'end', { connectionId: connection.id, folder, ...result, opened: result.opened.length, oldFiles: result.oldFiles.length, problems: problems.length });

    if (result.opened.length > 0) {
      void vscode.window.showWarningMessage(
        unlinked(`${connection.host.name} could not keep the permissions of replaced files. More people may now be able to read or change: ${someNames(result.opened)}`));
    }
    if (result.oldFiles.length > 0) {
      const one = result.oldFiles.length === 1;
      void vscode.window.showWarningMessage(
        unlinked(`The old version of ${one ? 'a replaced file' : 'some replaced files'} could not be deleted from ${connection.host.name}. You can delete ${one ? 'it' : 'them'}: ${someNames(result.oldFiles)}`));
    }
    if (problems.length > 0) {
      const text = `${summary} Not uploaded: ${someNames(problems.map((p) => (problems.length === 1 ? `${p.name} (${p.reason})` : p.name)))}`;
      void Promise.resolve(vscode.window.showErrorMessage(unlinked(text), ...(problems.length > 1 ? [SHOW_LIST] : []))).then(async (choice) => {
        if (choice === SHOW_LIST) {
          const content = `Not uploaded to ${connection.host.name}:${folder}\n\n${problems.map((p) => `${p.name}\n    ${p.reason}`).join('\n')}\n`;
          await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content }));
        }
      });
    } else if (lost) {
      void vscode.window.showErrorMessage(unlinked(summary));
    } else if (result.cancelled || result.skipped > 0 || result.uploaded > 1) {
      void vscode.window.showInformationMessage(unlinked(summary));
    } else {
      vscode.window.setStatusBarMessage(`$(check) ${summary}`, 5000);
    }
    return summary;
  }
}

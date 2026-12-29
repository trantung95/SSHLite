/** "Change Permissions...": asks for the new permissions of files and folders, and sets them. */
import * as path from 'path';
import * as vscode from 'vscode';
import type { FTPConnection } from '../connection/FTPConnection';
import type { SSHConnection } from '../connection/SSHConnection';
import type { IRemoteFile } from '../types';
import { hasCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { SPECIAL_BITS, chmodInside, modeInside, modeText, octalText, type FolderChange } from '../utils/fileMode';
import { unlinked } from '../utils/notificationText';
import { isWindowsServer } from '../utils/windowsServer';
import { runServerJob } from './serverJob';

export interface PermissionTarget {
  connection: SSHConnection;
  file: IRemoteFile;
}

interface Known {
  file: IRemoteFile;
  mode: number;
}

interface Problem {
  name: string;
  reason: string;
}

type BitItem = vscode.QuickPickItem & { bit?: number };
type ScopeItem = vscode.QuickPickItem & { inside: boolean };

const PARALLEL = 4;
const SHOW_LIST = 'Show List';
const CLEAR = 'Remove Them';

const show = (mode: number): string => `${octalText(mode)} (${modeText(mode)})`;
const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;
const nameOf = (files: IRemoteFile[]): string => (files.length === 1 ? `"${files[0].name}"` : `${files.length} items`);

function bitItems(known: Known[]): BitItem[] {
  const folders = known.filter((k) => k.file.isDirectory).length;
  const run = folders === 0 ? 'run' : folders === known.length ? 'open' : 'run (folders: open)';
  const write = folders === known.length ? 'create, rename and delete in it' : 'write';
  const only = known.length === 1 ? known[0].file : undefined;
  const who = (title: string, name?: string): string => (name && name !== 'unknown' ? `${title} (${name})` : title);
  const item = (label: string, bit: number, description?: string): BitItem => {
    const having = known.filter((k) => k.mode & bit).length;
    const mixed = having > 0 && having < known.length ? `now on ${having} of ${known.length}` : undefined;
    return { label, bit, picked: having === known.length, description: [mixed, description].filter(Boolean).join(' - ') || undefined };
  };
  const group = (title: string, shift: number): BitItem[] => [
    { label: title, kind: vscode.QuickPickItemKind.Separator },
    item(`${title.split(' (')[0]}: read`, 4 << shift),
    item(`${title.split(' (')[0]}: ${write}`, 2 << shift),
    item(`${title.split(' (')[0]}: ${run}`, 1 << shift),
  ];
  return [
    ...group(who('Owner', only?.owner), 6),
    ...group(who('Group', only?.group), 3),
    ...group('Others', 0),
    { label: 'Special', kind: vscode.QuickPickItemKind.Separator },
    item('Set user', 0o4000, 'a program runs as the owner of the file'),
    item('Set group', 0o2000, 'a program runs as the group of the file; new files in a folder get its group'),
    item('Sticky', 0o1000, 'only the owner of a file can delete or rename it in this folder'),
  ];
}

/** Ask for the new mode. The title follows what is ticked. */
function askMode(known: Known[], setGroupUnseen: boolean): Promise<number | undefined> {
  const modes = [...new Set(known.map((k) => k.mode))].sort((a, b) => a - b);
  const quickPick = vscode.window.createQuickPick<BitItem>();
  const chosen = (): number => quickPick.selectedItems.reduce((mode, item) => mode | (item.bit ?? 0), 0);
  const showTitle = (): void => { quickPick.title = `Permissions of ${nameOf(known.map((k) => k.file))}: ${show(chosen())}`; };
  quickPick.canSelectMany = true;
  quickPick.ignoreFocusOut = true;
  quickPick.items = bitItems(known);
  quickPick.selectedItems = quickPick.items.filter((item) => item.picked);
  quickPick.placeholder = (modes.length === 1
    ? `Now ${show(modes[0])}`
    : `They have different permissions now: ${modes.slice(0, 5).map(octalText).join(', ')}${modes.length > 5 ? '...' : ''}. All of them get what is ticked`)
    + (setGroupUnseen ? '. The server may not show "Set group": it is removed unless you tick it' : '');
  showTitle();
  return new Promise((resolve) => {
    quickPick.onDidChangeSelection(showTitle);
    quickPick.onDidAccept(() => {
      resolve(chosen());
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      resolve(undefined);
      quickPick.dispose();
    });
    quickPick.show();
  });
}

async function askScope(folders: IRemoteFile[], others: number, setGroupUnseen: boolean): Promise<boolean | undefined> {
  const one = folders.length === 1;
  const items: ScopeItem[] = [
    {
      label: others > 0 ? 'Only the selected files and folders' : one ? 'This folder only' : 'These folders only',
      inside: false,
    },
    {
      label: one ? `"${folders[0].name}" and everything in it` : 'The folders and everything in them',
      detail: 'Files in it do not become programs: they get "run" only if they had it. '
        + (setGroupUnseen ? 'Their set user and sticky stay, a set group that the server does not show is removed.' : 'Their set user, set group and sticky stay.'),
      inside: true,
    },
  ];
  return (await vscode.window.showQuickPick(items, { title: `Change permissions of ${nameOf(folders)}`, ignoreFocusOut: true }))?.inside;
}

/** Special bits that only some items have are not ticked, so they would go away unnoticed. */
async function agreesToLoss(known: Known[], mode: number): Promise<boolean> {
  const shared = known.reduce((bits, k) => bits & k.mode, SPECIAL_BITS);
  const losing = known.filter((k) => k.mode & SPECIAL_BITS & ~shared & ~mode);
  if (losing.length === 0) { return true; }
  const answer = await vscode.window.showWarningMessage(
    `${count(losing.length, 'item')} will lose set user, set group or sticky.`,
    { modal: true, detail: losing.slice(0, 10).map((k) => `${k.file.name}: ${show(k.mode)}`).join('\n') + (losing.length > 10 ? '\n...' : '') },
    CLEAR
  );
  return answer === CLEAR;
}

/** Set one mode and look at the result: a server may drop set user or set group without an error. */
async function setAndCheck(connection: SSHConnection, file: IRemoteFile, mode: number): Promise<string | undefined> {
  try {
    await connection.setMode(file.path, mode);
    const now = await connection.getMode(file.path);
    return now === mode ? undefined : `the server shows ${show(now)}, not ${show(mode)}`;
  } catch (error) {
    return (error as Error).message;
  }
}

/** From lines such as "chmod: changing permissions of 'x': Operation not permitted", one for each file. */
export function problemsOf(stderr: string): Problem[] {
  const problems = new Map<string, Problem>();
  for (const line of stderr.split(/\n(?=(?:chmod|find): )/)) {
    const match = /^(?:chmod|find): (?:changing permissions of |cannot access |cannot read directory )?([\s\S]+): ([^:]+)$/.exec(line.trim());
    if (match) {
      const name = match[1].replace(/^['"‘]([\s\S]*)['"’]$/, '$1');
      if (!problems.has(name)) { problems.set(name, { name, reason: match[2] }); }
    } else if (line.trim()) {
      problems.set(line, { name: 'the files in it', reason: line.trim() });
    }
  }
  return [...problems.values()];
}

/**
 * Everything in a folder, then the folder. Folders are opened for the owner first, so that find can go in,
 * and get their new mode last, from the inside out: it may take the way in away again. Links are left alone.
 */
const INSIDE_SCRIPT = [
  'case $1 in /*) d=$1;; *) d=./$1;; esac',
  '[ -d "$d" ] || { echo "find: $1: No such file or directory" >&2; finish 1; }',
  'run find "$d" -type d ! -perm -700 -exec chmod u+rwx {} ";" 2>/dev/null',
  'run find "$d" -type f -exec chmod "$2" {} +',
  'run find "$d" -mindepth 1 -depth -type d -exec chmod "$3" {} +',
].join('; ');

async function changeInside(
  connection: SSHConnection, folder: IRemoteFile, change: FolderChange, token: vscode.CancellationToken, problems: Problem[]
): Promise<void> {
  if (!hasCapability(connection, 'supportsExec')) {
    await changeInsideOverFtp(connection as unknown as FTPConnection, folder.path, change, token, problems);
    return;
  }
  const args = [folder.path, chmodInside(change, false), chmodInside(change, true)];
  const result = await runServerJob(connection, INSIDE_SCRIPT, args, token, connection.sudoMode);
  if (result.cancelled) { return; }
  const found = problemsOf(result.stderr);
  problems.push(...found);
  if (!result.done && found.length === 0) { problems.push({ name: folder.path, reason: 'the command did not finish' }); }
}

async function changeInsideOverFtp(
  connection: FTPConnection, folder: string, change: FolderChange, token: vscode.CancellationToken, problems: Problem[]
): Promise<void> {
  let entries;
  try {
    entries = await connection.listModes(folder);
  } catch (error) {
    problems.push({ name: folder, reason: (error as Error).message });
    return;
  }
  for (const entry of entries) {
    if (token.isCancellationRequested) { return; }
    if (entry.kind === 'link') { continue; }
    const target = path.posix.join(folder, entry.name);
    const isFolder = entry.kind === 'folder';
    if (isFolder) { await changeInsideOverFtp(connection, target, change, token, problems); }
    if (token.isCancellationRequested) { return; }
    if (entry.mode === undefined) {
      problems.push({ name: target, reason: 'the server does not show its permissions' });
      continue;
    }
    await connection.setMode(target, modeInside(entry.mode, change, isFolder)).catch((error) => {
      problems.push({ name: target, reason: (error as Error).message });
    });
  }
}

async function inParallel<T>(connection: SSHConnection, items: T[], run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) { await run(items[next++]); }
  };
  await Promise.all(Array.from({ length: hasCapability(connection, 'supportsExec') ? PARALLEL : 1 }, worker));
}

function reportProblems(connection: SSHConnection, problems: Problem[], total: number): void {
  const names = problems.slice(0, 5).map((p) => p.name).join(', ') + (problems.length > 5 ? ` and ${problems.length - 5} more` : '');
  const text = problems.length === 1
    ? `Could not change the permissions of ${problems[0].name}: ${problems[0].reason}`
    : `Could not change the permissions of ${count(problems.length, total > 1 ? 'item' : 'file')}: ${names}`;
  void Promise.resolve(vscode.window.showErrorMessage(unlinked(text), ...(problems.length > 1 ? [SHOW_LIST] : []))).then(async (choice) => {
    if (choice === SHOW_LIST) {
      const content = `Permissions not changed on ${connection.host.name}\n\n${problems.map((p) => `${p.name}\n    ${p.reason}`).join('\n')}\n`;
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content }));
    }
  });
}

/** Returns the folders whose listing changed; `inside` lists those of which every folder below changed too. */
export async function changePermissions(targets: readonly PermissionTarget[]): Promise<{ folders: string[]; inside: string[] }> {
  const nothing = { folders: [], inside: [] };
  if (targets.length === 0) { return nothing; }
  const { connection } = targets[0];
  if (targets.some((t) => t.connection.id !== connection.id)) {
    void vscode.window.showWarningMessage('Select files and folders of one server to change their permissions.');
    return nothing;
  }
  if (isWindowsServer(connection)) {
    void vscode.window.showWarningMessage('Changing permissions is not available on a Windows server.');
    return nothing;
  }
  infoLog('permissions', 'begin', { connectionId: connection.id, items: targets.length });

  const problems: Problem[] = [];
  const known: Known[] = [];
  const cancelled = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Reading the permissions...', cancellable: true },
    async (_progress, token) => {
      await inParallel(connection, [...targets], async ({ file }) => {
        if (token.isCancellationRequested) { return; }
        try {
          known.push({ file, mode: await connection.getMode(file.path) });
        } catch (error) {
          problems.push({ name: file.name, reason: (error as Error).message });
        }
      });
      return token.isCancellationRequested;
    }
  );
  if (cancelled) { return nothing; }
  if (known.length === 0) {
    reportProblems(connection, problems, targets.length);
    return nothing;
  }

  // vsftpd lists 2755 as rwxr-xr-x
  const setGroupUnseen = connection.capabilities.type !== 'ssh' && !known.some((k) => k.mode & 0o2000);
  const mode = await askMode(known, setGroupUnseen);
  if (mode === undefined) { return nothing; }
  const folders = known.filter((k) => k.file.isDirectory).map((k) => k.file);
  const inside = folders.length > 0 ? await askScope(folders, known.length - folders.length, setGroupUnseen) : false;
  if (inside === undefined || !await agreesToLoss(known, mode)) { return nothing; }

  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: unlinked(`Changing the permissions of ${nameOf(known.map((k) => k.file))}...`), cancellable: true },
    async (_progress, token) => {
      let changed = 0;
      await inParallel(connection, known, async ({ file, mode: from }) => {
        if (token.isCancellationRequested) { return; }
        if (inside && file.isDirectory) {
          try {
            await changeInside(connection, file, { from, to: mode }, token, problems);
          } catch (error) {
            problems.push({ name: file.name, reason: (error as Error).message });
            return;
          }
          if (token.isCancellationRequested) { return; }
        }
        const problem = await setAndCheck(connection, file, mode);
        if (problem) {
          problems.push({ name: file.name, reason: problem });
        } else {
          changed++;
        }
      });
      return { changed, cancelled: token.isCancellationRequested };
    }
  );
  infoLog('permissions', 'end', { connectionId: connection.id, mode: octalText(mode), inside, ...outcome, problems: problems.length });

  if (problems.length > 0) { reportProblems(connection, problems, targets.length); }
  if (outcome.cancelled) {
    void vscode.window.showWarningMessage(unlinked(inside
      ? 'Changing permissions was cancelled. Some files and folders may have the new permissions already.'
      : `Changing permissions was cancelled. ${outcome.changed} of ${known.length} are changed.`));
  } else if (problems.length === 0) {
    vscode.window.setStatusBarMessage(`$(check) Permissions of ${nameOf(known.map((k) => k.file))}: ${show(mode)}`, 5000);
  }
  return {
    folders: [...new Set(known.map((k) => path.posix.dirname(k.file.path)))],
    inside: inside ? folders.map((folder) => folder.path) : [],
  };
}

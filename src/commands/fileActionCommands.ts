/** Menu actions on files and folders of the file explorer. */
import * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import type { FileTreeProvider } from '../providers/FileTreeProvider';
import { compress, extractHere } from '../services/archives';
import { changePermissions } from '../services/changePermissions';
import { followLog } from '../services/followLog';
import type { IRemoteFile } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';
import { resolveTreeSelection } from '../utils/treeSelection';
import { SearchPanel } from '../webviews/SearchPanel';

export interface FileActionDeps {
  tree: Pick<FileTreeProvider, 'refreshFolder' | 'refreshBelow'>;
  selection: () => readonly unknown[] | undefined;
  log: (command: string, detail?: string) => void;
}

interface FileRow {
  connection: SSHConnection;
  file: IRemoteFile;
}

const isFileRow = (row: unknown): row is FileRow =>
  !!(row as Partial<FileRow> | undefined)?.file?.path && !!(row as Partial<FileRow>).connection;

async function attempt(what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const message = (error as Error).message;
    infoLog('file-actions', 'failed', { what, error: message });
    void vscode.window.showErrorMessage(unlinked(`Could not ${what}: ${message}`));
  }
}

export function registerFileActionCommands(deps: FileActionDeps): vscode.Disposable[] {
  const register = (command: string, what: string, run: (rows: FileRow[]) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(`sshLite.${command}`, async (item?: unknown, items?: unknown[]) => {
      const rows = resolveTreeSelection(item, items, deps.selection()).filter(isFileRow);
      if (rows.length === 0) {
        vscode.window.setStatusBarMessage(`$(info) Select a file or folder in the SSH Lite explorer to ${what}`, 3000);
        return;
      }
      deps.log(command, rows.map((row) => row.file.path).join(', ').slice(0, 500));
      rows.forEach((row) => SearchPanel.getInstance().keepConnection(row.connection.id));
      await attempt(what, () => run(rows));
    });

  return [
    register('changePermissions', 'change permissions', async (rows) => {
      const { id } = rows[0].connection;
      const changed = await changePermissions(rows);
      changed.folders.forEach((folder) => deps.tree.refreshFolder(id, folder));
      changed.inside.forEach((folder) => deps.tree.refreshBelow(id, folder));
    }),
    register('followLog', 'follow the log', async (rows) => {
      const file = rows.find((row) => !row.file.isDirectory);
      if (file) {
        await followLog(file.connection, file.file.path);
      } else {
        void vscode.window.showWarningMessage('Select a file to follow it, not a folder.');
      }
    }),
    register('compress', 'compress', async (rows) => {
      const folder = await compress(rows);
      if (folder) { deps.tree.refreshFolder(rows[0].connection.id, folder); }
    }),
    register('extractHere', 'extract', async (rows) => {
      for (const row of rows) {
        await attempt('extract', async () => {
          const folder = await extractHere(row);
          if (folder) { deps.tree.refreshFolder(row.connection.id, folder); }
        });
      }
    }),
  ];
}

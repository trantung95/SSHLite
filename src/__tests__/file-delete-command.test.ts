/**
 * "Delete" in the file tree, run as the real command: what the user is asked and what is deleted.
 * A server without backups (FTP) must never be told that a backup will be made.
 */
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

import * as vscode from 'vscode';
import { panel, setupPanel } from '../__mocks__/hostsPanel';
import { createMockConnection, createMockHostConfig, createMockRemoteFile } from '../__mocks__/testHelpers';
import { FileTreeItem } from '../providers/FileTreeProvider';

const BACKUP = 'SSHLITE_BACKUP:/tmp/.ssh-lite-backups-1000/x\n';

function server(name: string, ftp: boolean) {
  const connection = createMockConnection({ host: createMockHostConfig({ id: name, name, host: name }) }) as any;
  if (ftp) {
    connection.capabilities = {
      type: 'ftp', supportsExec: false, supportsShell: false, supportsPortForward: false, supportsNativeWatch: false,
      supportsSearch: false, supportsServerBackup: false, supportsSudo: false,
    };
  }
  connection.exec = jest.fn().mockResolvedValue(BACKUP);
  return connection;
}
const row = (connection: any, name: string) =>
  new FileTreeItem(createMockRemoteFile(name, { path: `/data/${name}`, isDirectory: false }), connection);

/** Run the command and answer its dialogs. Returns every dialog as shown: text, detail, buttons. */
async function remove(rows: FileTreeItem[], ...answers: Array<string | undefined>) {
  const dialogs: Array<{ text: string; buttons: string[] }> = [];
  (vscode.window as any).showWarningMessage = async (message: string, options: any, ...buttons: string[]) => {
    dialogs.push({ text: `${message}\n${options?.detail ?? ''}`, buttons });
    return answers.shift();
  };
  await vscode.commands.executeCommand('sshLite.deleteRemote', rows[0], rows.length > 1 ? rows : undefined);
  return dialogs;
}

describe('Delete in the file tree', () => {
  beforeEach(() => setupPanel());

  it('one FTP file: only the permanent delete, and says that no backup is possible', async () => {
    const ftp = server('ftp-box', true);
    const dialogs = await remove([row(ftp, 'a.txt')], undefined);

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].buttons).toEqual(['Delete Permanently']);
    expect(dialogs[0].text).toMatch(/no backup/i);
    expect(dialogs[0].text).not.toMatch(/will be (created|backed up)/i);
    expect(ftp.deleteFile).not.toHaveBeenCalled();

    await remove([row(ftp, 'a.txt')], 'Delete Permanently');
    expect(ftp.deleteFile).toHaveBeenCalledWith('/data/a.txt');
  });

  it('one SSH file: still offers the backup', async () => {
    const dialogs = await remove([row(server('ssh-box', false), 'a.txt')], undefined);
    expect(dialogs[0].buttons).toEqual(['Delete with Backup', 'Delete Permanently']);
  });

  it('several FTP files: only the permanent delete, and says that no backup is possible', async () => {
    const ftp = server('ftp-box', true);
    const rows = [row(ftp, 'a.txt'), row(ftp, 'b.txt')];
    const dialogs = await remove(rows, undefined);

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].buttons).toEqual(['Delete Permanently']);
    expect(dialogs[0].text).toMatch(/no backup/i);
    expect(ftp.deleteFile).not.toHaveBeenCalled();

    await remove(rows, 'Delete Permanently');
    expect(ftp.deleteFile.mock.calls).toEqual([['/data/a.txt'], ['/data/b.txt']]);
  });

  it('SSH and FTP files together: names the ones that get no backup, and backs up the others', async () => {
    const ftp = server('ftp-box', true);
    const ssh = server('ssh-box', false);
    const rows = [row(ssh, 'kept.txt'), row(ftp, 'gone.txt')];
    const dialogs = await remove(rows, undefined);

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].text).toMatch(/no backup[^]*gone\.txt/i);
    expect(dialogs[0].buttons).toHaveLength(1);
    expect(dialogs[0].buttons[0]).not.toBe('Delete with Backup');
    expect(ftp.deleteFile).not.toHaveBeenCalled();
    expect(ssh.deleteFile).not.toHaveBeenCalled();

    await remove(rows, dialogs[0].buttons[0]);
    expect(ssh.exec.mock.calls.some(([command]: [string]) => command.includes('kept.txt'))).toBe(true);
    expect(ssh.deleteFile).toHaveBeenCalledWith('/data/kept.txt');
    expect(ftp.deleteFile).toHaveBeenCalledWith('/data/gone.txt');
    expect(panel.messages.join('\n')).toContain('Deleted 2/2 items');
  });

  it('several SSH files: as before', async () => {
    const ssh = server('ssh-box', false);
    const dialogs = await remove([row(ssh, 'a.txt'), row(ssh, 'b.txt')], undefined);
    expect(dialogs[0].buttons).toEqual(['Delete with Backup']);
  });
});

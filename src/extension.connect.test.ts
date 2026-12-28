/**
 * Connect and Save Password commands of the Hosts panel, run through the registered handlers.
 */

import * as vscode from 'vscode';
import { activate } from './extension';
import * as sshConnection from './connection/SSHConnection';
import { ConnectionManager } from './connection/ConnectionManager';
import { CredentialService, SavedCredential } from './services/CredentialService';
import { UserCredentialTreeItem } from './providers/HostTreeProvider';
import { IHostConfig, SSHError } from './types';
import { createMockExtensionContext, resetWindowMocks, window } from './__mocks__/vscode';

jest.mock('./services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));
jest.mock('./connection/SSHConnection', () => ({
  ...jest.requireActual('./connection/SSHConnection'),
  hasAgentOrDefaultKey: jest.fn(),
}));

const host = (extra: Partial<IHostConfig> = {}): IHostConfig =>
  ({ id: '127.0.0.1:1:u', name: 'srv', host: '127.0.0.1', port: 1, username: 'u', source: 'saved', ...extra });
const password: SavedCredential = { id: 'c1', label: 'Default', type: 'password' };
const key: SavedCredential = { id: 'c2', label: 'SSH Key', type: 'privateKey', privateKeyPath: '~/.ssh/work' };
const run = (command: string, ...args: unknown[]): Thenable<unknown> => vscode.commands.executeCommand(`sshLite.${command}`, ...args);

let connect: jest.SpyInstance;
let connectWithCredential: jest.SpyInstance;
let add: jest.SpyInstance;
let update: jest.SpyInstance;

beforeAll(() => { activate(createMockExtensionContext() as any); });

beforeEach(() => {
  resetWindowMocks();
  window.setStatusBarMessage.mockClear();
  (sshConnection.hasAgentOrDefaultKey as jest.Mock).mockReset().mockReturnValue(false);
  const manager = ConnectionManager.getInstance();
  const credentials = CredentialService.getInstance();
  connect = jest.spyOn(manager, 'connect').mockReset().mockResolvedValue({ id: 'x' } as any);
  connectWithCredential = jest.spyOn(manager, 'connectWithCredential').mockReset().mockResolvedValue({ id: 'x' } as any);
  add = jest.spyOn(credentials, 'addCredential').mockReset().mockResolvedValue(password);
  update = jest.spyOn(credentials, 'updateCredentialPassword').mockReset().mockResolvedValue(undefined);
});

describe('connect as a user', () => {
  it('R2: works from the right-click menu, which passes the tree item', async () => {
    const h = host();
    await run('connectWithCredential', new UserCredentialTreeItem(h, password, false));
    expect(connectWithCredential).toHaveBeenCalledWith(h, password);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('N7: without a saved credential tries the SSH agent or default key before asking anything', async () => {
    (sshConnection.hasAgentOrDefaultKey as jest.Mock).mockReturnValue(true);
    const h = host();
    await run('connectWithCredential', h, null);
    expect(connect).toHaveBeenCalledWith(h);
    expect(window.showInputBox).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('N7: a saved credential is still used first', async () => {
    (sshConnection.hasAgentOrDefaultKey as jest.Mock).mockReturnValue(true);
    await run('connectWithCredential', host(), password);
    expect(connect).not.toHaveBeenCalled();
    expect(connectWithCredential).toHaveBeenCalledTimes(1);
  });

  it('N7: without agent and key still asks for the password', async () => {
    window.showInputBox.mockResolvedValue('pw');
    await run('connectWithCredential', host(), null);
    expect(add).toHaveBeenCalledWith('127.0.0.1:1:u', 'Default', 'password', 'pw');
    expect(connectWithCredential).toHaveBeenCalledTimes(1);
  });

  it('N9: anonymous FTP asks for no password; FTP with an account does', async () => {
    const anonymous = host({ connectionType: 'ftp', anonymous: true, username: 'anonymous' });
    await run('connectWithCredential', anonymous, null);
    expect(window.showInputBox).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledWith(anonymous);

    (sshConnection.hasAgentOrDefaultKey as jest.Mock).mockReturnValue(true);
    await run('connectWithCredential', host({ connectionType: 'ftp' }), null);
    expect(window.showInputBox).toHaveBeenCalledTimes(1);
  });

  it('shows a failure of a login without credential', async () => {
    (sshConnection.hasAgentOrDefaultKey as jest.Mock).mockReturnValue(true);
    connect.mockRejectedValue(new Error('Authentication failed: All configured authentication methods failed.'));
    await run('connectWithCredential', host(), null);
    expect(window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Authentication failed'));
  });

  it('N8: a login the user cancelled is not reported as an error', async () => {
    const cancelled = new SSHError('Connection to srv cancelled', 'CANCELLED');
    connect.mockRejectedValue(cancelled);
    connectWithCredential.mockRejectedValue(cancelled);
    await run('connectWithCredential', host(), password);
    await run('connectToPinnedFolder', host(), password, { id: 'p', name: 'Logs', remotePath: '/var/log' });
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe('Save Password', () => {
  it('C12: asks for the passphrase of the key when the account logs in with a key', async () => {
    window.showInputBox.mockResolvedValue('secret');
    await run('savePassword', new UserCredentialTreeItem(host(), key, false));
    expect(window.showInputBox.mock.calls[0][0].prompt).toBe('Enter the passphrase for the private key ~/.ssh/work (u@127.0.0.1)');
    expect(update).toHaveBeenCalledWith('127.0.0.1:1:u', 'c2', 'secret');
    expect(window.setStatusBarMessage.mock.calls.flat().join()).toContain('Passphrase saved for u');
  });

  it('still asks for the password of a password account', async () => {
    window.showInputBox.mockResolvedValue('secret');
    await run('savePassword', new UserCredentialTreeItem(host(), password, false));
    expect(window.showInputBox.mock.calls[0][0].prompt).toBe('Enter password for u@127.0.0.1');
    expect(window.setStatusBarMessage.mock.calls.flat().join()).toContain('Password saved for u');
  });
});

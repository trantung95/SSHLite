/**
 * "Reconnect" of a tab of an earlier session, run through the registered command.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from './extension';
import { ConnectionManager } from './connection/ConnectionManager';
import { FileService } from './services/FileService';
import { HostService } from './services/HostService';
import { IHostConfig } from './types';
import { createMockExtensionContext, resetWindowMocks, window } from './__mocks__/vscode';

jest.mock('./services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

// A temp folder of its own: test files run at the same time, and this one empties it
jest.mock('os', () => {
  const os = jest.requireActual('os');
  return { ...os, tmpdir: () => jest.requireActual('path').join(os.tmpdir(), 'reconnect') };
});

const A = '/etc/app/a.conf';
const host: IHostConfig = { id: '127.0.0.1:1:u', name: 'srv', host: '127.0.0.1', port: 1, username: 'u', source: 'saved' };
const file = { name: 'a.conf', path: A, isDirectory: false, size: 4, modifiedTime: 5, connectionId: host.id };
const connection: any = {
  id: host.id, host, state: 'connected', capabilities: { supportsSudo: false, supportsNativeWatch: false },
  fileExists: jest.fn(async (p: string) => p === A),
  stat: jest.fn(async () => file),
  readFile: jest.fn(async () => Buffer.from('NEW\n')),
  listFiles: jest.fn(async () => [file]),
};
const service = (): any => FileService.getInstance();
const documents = vscode.workspace as unknown as { textDocuments: unknown[] };

let hosts: jest.SpyInstance;
let connect: jest.SpyInstance;
let doc: { uri: vscode.Uri; text: string; isDirty: boolean; getText(): string };
let local: string;

beforeAll(() => { activate(createMockExtensionContext() as any); });

beforeEach(() => {
  resetWindowMocks();
  hosts = jest.spyOn(HostService.getInstance(), 'getAllHosts').mockReturnValue([host]);
  connect = jest.spyOn(ConnectionManager.getInstance(), 'connect').mockReset().mockImplementation(async () => {
    (ConnectionManager.getInstance() as any)._connections.set(host.id, connection);
    return connection;
  });
  window.withProgress.mockImplementation(async (_options: unknown, task: () => Promise<unknown>) => task());
  fs.rmSync(service().getTempDir(), { recursive: true, force: true });
  service().fileMappings.clear();
  service().startFileWatch = async () => {};
  local = service().getLocalFilePath(host.id, A);
  service().saveFileMetadata(local, A, host.id, 'old\n'); // of the earlier session; the temp file itself is gone
  doc = { uri: vscode.Uri.file(local), text: 'old\n', isDirty: false, getText: () => doc.text };
  documents.textDocuments = [doc];
  (vscode.window as any).activeTextEditor = { document: doc };
});

afterEach(() => {
  jest.restoreAllMocks();
  (ConnectionManager.getInstance() as any)._connections.delete(host.id);
  documents.textDocuments = [];
  (vscode.window as any).activeTextEditor = undefined;
  fs.rmSync(service().getTempDir(), { recursive: true, force: true });
});

const reconnect = (): Thenable<unknown> => vscode.commands.executeCommand('sshLite.reconnectOrphanedFile');
const mapped = (): any => service().getFileMapping(local);

it('finds the server and the remote path without a question, and shows the version of the server', async () => {
  await reconnect();
  expect(connect).toHaveBeenCalledWith(host);
  expect(mapped()).toMatchObject({ connectionId: host.id, remotePath: A });
  expect(fs.readFileSync(local, 'utf-8')).toBe('NEW\n');
  expect(window.showQuickPick).not.toHaveBeenCalled();
  expect(window.showInputBox).not.toHaveBeenCalled();
  expect(window.showErrorMessage).not.toHaveBeenCalled();
});

it('keeps typed text, and says that the server has something else', async () => {
  doc.text = 'typed';
  doc.isDirty = true;
  await reconnect();
  expect(mapped()).toMatchObject({ remotePath: A });
  expect(doc.text).toBe('typed');
  expect(fs.existsSync(local)).toBe(false);
  expect(window.showWarningMessage.mock.calls[0][0]).toBe('Remote file "a.conf" changed. You have unsaved local changes.');
});

it('asks for the remote path when no record is left', async () => {
  fs.rmSync(path.dirname(local), { recursive: true });
  window.showInputBox.mockResolvedValueOnce(A);
  await reconnect();
  expect(window.showInputBox.mock.calls[0][0].prompt).toContain('"a.conf" on the server is not known');
  expect(mapped()).toMatchObject({ connectionId: host.id, remotePath: A });
});

it('says so when the server cannot be found', async () => {
  hosts.mockReturnValue([]);
  await reconnect();
  expect(window.showWarningMessage.mock.calls[0][0]).toContain('Cannot reconnect a.conf: its server is not known');
  expect(connect).not.toHaveBeenCalled();
});

it('has a button on the tabs of remote files, and only there', () => {
  const { menus } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')).contributes;
  const items = Object.values<{ command?: string; when?: string }[]>(menus).flat()
    .filter((item) => item.command === 'sshLite.reconnectOrphanedFile');
  expect(items).toHaveLength(3);
  for (const { when } of items) {
    const isShown = (resourcePath: string): boolean => new RegExp(/=~ \/(.*)\/ &&/.exec(when!)![1]).test(resourcePath);
    expect(isShown(local)).toBe(true);
    expect(isShown('/tmp/ssh-lite/09677516/app_1b54ecc0/a.conf')).toBe(true); // sshLite.editorTabPrefix is off
    expect(isShown(service().auxTempPath('diff-old', host.id, A))).toBe(false);
    expect(isShown('/work/ssh-lite/src/a.ts')).toBe(false);
  }
});

it('the button goes away when the tab has its server, and comes back after a disconnect', async () => {
  const setContext = vscode.commands.executeCommand as unknown as jest.Mock;
  const isConnected = (): unknown => setContext.mock.calls.filter(([id, key]) => id === 'setContext' && key === 'sshLite.isConnectedFile').pop()?.[2];
  documents.textDocuments = []; // opened from the tree: the editor is active before its file is there
  (vscode.workspace.openTextDocument as jest.Mock).mockResolvedValue(
    Object.assign(doc, { positionAt: () => new vscode.Position(0, 0), save: async () => true }));
  await service().openRemoteFile(connection, file);
  expect(service().getFileMapping(local)).toBeDefined();
  expect(isConnected()).toBe(true);

  service().cleanupConnection(host.id);
  expect(isConnected()).toBe(false);
});

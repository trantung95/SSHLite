/**
 * envAndCronCommands tests
 *
 * Covers:
 *  - showRemoteEnv: no connections, opens virtual doc, refreshes provider
 *  - editRemoteCron: no connections, reads first, opens nothing when that fails, keeps unsaved text
 *  - saveRemoteCron: no active cron editor → error; active cron editor → saves the document
 */

import * as vscode from 'vscode';

var mockGetAllConnections = jest.fn().mockReturnValue([]);
var mockGetConnection = jest.fn();

jest.mock('../connection/ConnectionManager', () => ({
  ConnectionManager: {
    getInstance: jest.fn().mockImplementation(() => ({
      getAllConnections: mockGetAllConnections,
      getConnection: mockGetConnection,
    })),
  },
}));

var mockEnvRefresh = jest.fn();
var mockCronLoad = jest.fn();
var mockBuildUri = jest.fn().mockReturnValue({
  scheme: 'sshlite-env', authority: 'c1', path: '/env.txt', toString: () => 'sshlite-env://c1/env.txt',
});

jest.mock('../providers/VirtualDocProviders', () => ({
  ENV_SCHEME: 'sshlite-env',
  CRON_SCHEME: 'sshlite-cron',
  get buildUri() { return mockBuildUri; },
}));

import { registerEnvAndCronCommands } from './envAndCronCommands';
import { ToolsContext } from './sshToolsCommands';
import { resetWindowMocks } from '../__mocks__/vscode';

beforeEach(() => resetWindowMocks());

function makeCtx(): ToolsContext {
  return {
    log: jest.fn(),
    logResult: jest.fn(),
    envProvider: { refresh: mockEnvRefresh, dispose: jest.fn() } as any,
    cronProvider: { load: mockCronLoad, dispose: jest.fn() } as any,
    outputChannel: { appendLine: jest.fn(), show: jest.fn() } as any,
  };
}
function makeConn(id = 'c1', name = 'box') {
  return { id, state: 'connected', host: { name, host: name, port: 22, username: 'u' }, exec: jest.fn().mockResolvedValue(''), writeFile: jest.fn().mockResolvedValue(undefined), deleteFile: jest.fn().mockResolvedValue(undefined) };
}

describe('showRemoteEnv', () => {
  let disposables: vscode.Disposable[];

  beforeEach(() => { jest.clearAllMocks(); disposables = registerEnvAndCronCommands(makeCtx()); });
  afterEach(() => disposables.forEach((d) => d.dispose()));

  it('gives accounts that differ only in upper and lower case a tab each: VS Code compares the rest without case', async () => {
    const run = (vscode.commands.registerCommand as jest.Mock).mock.calls.find((c) => c[0] === 'sshLite.showRemoteEnv')![1];
    for (const username of ['bob', 'Bob']) {
      const conn = makeConn(`box:22:${username}`, 'a/b#1');
      await run({ ...conn, host: { ...conn.host, username } });
    }
    expect(mockBuildUri.mock.calls.map((c) => c[2])).toEqual(['env-bob@a_b_1.txt', 'env-Bob@a_b_1.txt']);
  });

  it('returns early when no connections', async () => {
    mockGetAllConnections.mockReturnValue([]);
    await vscode.commands.executeCommand('sshLite.showRemoteEnv');
    expect(mockEnvRefresh).not.toHaveBeenCalled();
  });

  it('refreshes env provider and opens document', async () => {
    const conn = makeConn();
    mockGetAllConnections.mockReturnValue([conn]);
    await vscode.commands.executeCommand('sshLite.showRemoteEnv', conn as any);
    expect(mockEnvRefresh).toHaveBeenCalled();
    expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
    expect(vscode.window.showTextDocument).toHaveBeenCalled();
  });
});

describe('editRemoteCron', () => {
  let disposables: vscode.Disposable[];

  beforeEach(() => { jest.clearAllMocks(); disposables = registerEnvAndCronCommands(makeCtx()); });
  afterEach(() => disposables.forEach((d) => d.dispose()));

  it('returns early when no connections', async () => {
    mockGetAllConnections.mockReturnValue([]);
    await vscode.commands.executeCommand('sshLite.editRemoteCron');
    expect(mockCronLoad).not.toHaveBeenCalled();
  });

  it('reads the crontab and opens document', async () => {
    const conn = makeConn();
    mockGetAllConnections.mockReturnValue([conn]);
    mockCronLoad.mockResolvedValueOnce('* * * * * true\n');
    await vscode.commands.executeCommand('sshLite.editRemoteCron', conn as any);
    expect(mockCronLoad).toHaveBeenCalled();
    expect(vscode.workspace.openTextDocument).toHaveBeenCalled();
  });

  it('shows the error and opens nothing when the crontab cannot be read', async () => {
    mockCronLoad.mockRejectedValueOnce(new Error('Could not read the crontab of u@box: not allowed'));
    await vscode.commands.executeCommand('sshLite.editRemoteCron', makeConn() as any);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('not allowed'));
    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
  });

  it('does not reload a tab with unsaved changes', async () => {
    const uri = mockBuildUri();
    (vscode.workspace as any).textDocuments = [{ isDirty: true, uri }];
    try {
      await vscode.commands.executeCommand('sshLite.editRemoteCron', makeConn() as any);
      expect(mockCronLoad).not.toHaveBeenCalled();
      expect(vscode.window.showTextDocument).toHaveBeenCalled();
    } finally { (vscode.workspace as any).textDocuments = []; }
  });

  it('saves the document when "Save Remote Crontab" is clicked', async () => {
    const save = jest.fn().mockResolvedValue(true);
    (vscode.workspace.openTextDocument as jest.Mock).mockResolvedValueOnce({ isDirty: true, save });
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValueOnce('Save Remote Crontab');
    await vscode.commands.executeCommand('sshLite.editRemoteCron', makeConn() as any);
    expect(save).toHaveBeenCalled();
  });
});

describe('saveRemoteCron', () => {
  let disposables: vscode.Disposable[];

  beforeEach(() => { jest.clearAllMocks(); disposables = registerEnvAndCronCommands(makeCtx()); });
  afterEach(() => disposables.forEach((d) => d.dispose()));

  it('shows error when no active cron editor', async () => {
    (vscode.window as any).activeTextEditor = undefined;
    await vscode.commands.executeCommand('sshLite.saveRemoteCron');
    expect(vscode.window.showErrorMessage).toHaveBeenCalled();
  });

  it('shows error when active editor is not a cron document', async () => {
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: 'file', authority: '' }, getText: jest.fn().mockReturnValue('') },
    };
    await vscode.commands.executeCommand('sshLite.saveRemoteCron');
    expect(vscode.window.showErrorMessage).toHaveBeenCalled();
    expect(mockGetConnection).not.toHaveBeenCalled();
  });

  it('saves the active crontab document', async () => {
    const save = jest.fn().mockResolvedValue(true);
    (vscode.window as any).activeTextEditor = { document: { uri: { scheme: 'sshlite-cron' }, isDirty: true, save } };
    await vscode.commands.executeCommand('sshLite.saveRemoteCron');
    expect(save).toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });
});

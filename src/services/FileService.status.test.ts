/**
 * What the status bar and the file tree show while a file is read: a spinner appears only when
 * something is really read, and it is gone when the reading is over. Also the size from which a
 * file counts as large.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FileService } from './FileService';
import { clearMockConfig, setMockConfig } from '../__mocks__/vscode';

jest.mock('os', () => {
  const os = jest.requireActual('os');
  return { ...os, tmpdir: () => jest.requireActual('path').join(os.tmpdir(), 'file-status') };
});

const ID = '127.0.0.1:2201:testuser';
const LOG = '/var/log/app.log';
const window = vscode.window as any;
const workspace = vscode.workspace as any;

let content: Buffer;
let changed: number;
let conn: any;
let service: any;
let status: Array<{ text: string; gone: boolean }>;
let loading: boolean[];

const remote = (over = {}): any => ({
  name: 'app.log', path: LOG, size: content.length, modifiedTime: changed, isDirectory: false, connectionId: ID, ...over,
});
const spinning = (): string[] => status.filter((s) => s.text.includes('~spin') && !s.gone).map((s) => s.text);
const spinners = (): string[] => status.filter((s) => s.text.includes('~spin')).map((s) => s.text);

/** The next read waits until it is released. */
function holdRead(): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  conn.readFile.mockImplementationOnce(async () => { await gate; return Buffer.from(content); });
  return release;
}
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  content = Buffer.from('line 1\n');
  changed = 1000;
  status = [];
  loading = [];
  conn = {
    id: ID, state: 'connected', sudoMode: false,
    host: { id: ID, name: 'h', host: '127.0.0.1', port: 2201, username: 'testuser' },
    capabilities: { type: 'ssh', supportsSudo: false, supportsNativeWatch: false, supportsExec: true },
    exec: jest.fn(async () => ''),
    readFile: jest.fn(async () => Buffer.from(content)),
    stat: jest.fn(async () => remote()),
    fileExists: jest.fn(async () => true),
    writeFile: jest.fn(),
  };
  (ConnectionManager.getInstance() as any)._connections.set(ID, conn);
  workspace.textDocuments = [];
  workspace.openTextDocument = jest.fn(async (local: string) => {
    const doc: any = {
      uri: vscode.Uri.file(local), isDirty: false, getText: () => fs.readFileSync(local, 'utf-8'), positionAt: (n: number) => n,
      save: async () => true,
    };
    workspace.textDocuments.push(doc);
    window.activeTextEditor = { document: doc };
    return doc;
  });
  window.showTextDocument = jest.fn(async () => undefined);
  window.showQuickPick = jest.fn(async () => undefined);
  window.showErrorMessage = jest.fn(async () => undefined);
  workspace.applyEdit = jest.fn(async () => true);
  // Without a timeout: only what the code takes away is gone
  window.setStatusBarMessage = jest.fn((text: string) => {
    const shown = { text, gone: false };
    status.push(shown);
    return { dispose: () => { shown.gone = true; } };
  });
  setMockConfig('sshLite.fileRefreshIntervalSeconds', 0);
  (FileService as any)._instance = undefined;
  service = FileService.getInstance();
  service.startFileWatch = async () => undefined;
  service.createServerBackup = async () => undefined;
  service.onFileLoadingChanged((e: { isLoading: boolean }) => loading.push(e.isLoading));
});

afterEach(() => {
  clearMockConfig();
  service.dispose();
  (ConnectionManager.getInstance() as any)._connections.delete(ID);
  fs.rmSync(path.join(jest.requireActual('os').tmpdir(), 'file-status'), { recursive: true, force: true });
});

describe('the spinner in the status bar', () => {
  it('"Downloading" is shown while a file is opened and gone when it is open', async () => {
    const release = holdRead();
    const opening = service.openRemoteFile(conn, remote());
    await tick();
    expect(spinning().join()).toContain('Downloading app.log');
    release();
    await opening;
    expect(spinning()).toEqual([]);
  });

  it('"Downloading" is gone when the download fails', async () => {
    conn.readFile.mockRejectedValueOnce(new Error('Connection lost'));
    await service.openRemoteFile(conn, remote()).catch(() => undefined);
    expect(spinners().join()).toContain('Downloading');
    expect(spinning()).toEqual([]);
  });

  it('"Refreshing" of the refresh button is gone when the file is read, also after a failure', async () => {
    await service.openRemoteFile(conn, remote());
    status = [];
    await service.refreshOpenFile(conn, LOG);
    expect(spinners().join()).toContain('Refreshing app.log');
    expect(spinning()).toEqual([]);

    conn.readFile.mockRejectedValueOnce(new Error('Connection lost'));
    status = [];
    await service.refreshOpenFile(conn, LOG);
    expect(spinners()).toHaveLength(1);
    expect(spinning()).toEqual([]);
  });

  it('nothing spins while an unchanged file is checked again and again', async () => {
    await service.openRemoteFile(conn, remote());
    status = [];
    loading = [];
    for (let i = 0; i < 3; i++) {
      await service.refreshOpenedFiles();
    }
    expect(conn.stat).toHaveBeenCalled();
    expect(spinners()).toEqual([]);
    expect(loading).toEqual([]);
  });

  it('a changed file shows the spinner while it is read, and only then', async () => {
    await service.openRemoteFile(conn, remote());
    status = [];
    loading = [];
    content = Buffer.from('line 1\nline 2\n');
    changed = 2000;
    const release = holdRead();
    const refreshing = service.refreshOpenedFiles();
    await tick();
    expect(spinning().join()).toContain('Refreshing app.log');
    expect(loading).toEqual([true]);
    release();
    await refreshing;
    expect(spinning()).toEqual([]);
    expect(loading).toEqual([true, false]);
  });
});

describe('sshLite.largeFileSizeThreshold', () => {
  const asked = (): boolean => window.showQuickPick.mock.calls.some((c: any[]) => /Large file/.test(c[1]?.placeHolder));
  const MB = 1024 * 1024;

  it('is 100 MB when nothing is set', async () => {
    setMockConfig('sshLite.progressiveDownloadThreshold', 0);
    await service.openRemoteFile(conn, remote({ size: 100 * MB - 1 }));
    expect(asked()).toBe(false);
    await service.openRemoteFile(conn, remote({ size: 100 * MB, path: '/var/log/b.log' }));
    expect(asked()).toBe(true);
  });

  it('takes the value of the setting, in bytes', async () => {
    setMockConfig('sshLite.largeFileSizeThreshold', 5 * MB);
    setMockConfig('sshLite.progressiveDownloadThreshold', 0);
    await service.openRemoteFile(conn, remote({ size: 5 * MB - 1 }));
    expect(asked()).toBe(false);
    await service.openRemoteFile(conn, remote({ size: 5 * MB, path: '/var/log/b.log' }));
    expect(asked()).toBe(true);
  });

  it.each([0, -1, 'x', null])('keeps 100 MB for a value that makes no sense: %p', async (value) => {
    setMockConfig('sshLite.largeFileSizeThreshold', value);
    setMockConfig('sshLite.progressiveDownloadThreshold', 0);
    await service.openRemoteFile(conn, remote({ size: 3 }));
    expect(asked()).toBe(false);
  });
});

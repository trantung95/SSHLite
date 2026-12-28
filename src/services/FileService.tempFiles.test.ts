/**
 * Deleting temp files, on the real file system. All VS Code windows share one temp folder,
 * so whether a local copy may go must be decided from what is on disk: a fresh FileService
 * stands for another window, or for the next session.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FileService } from './FileService';
import { setMockConfig } from '../__mocks__/vscode';

// The real file system, in a form that single functions can be replaced in
jest.mock('fs', () => ({ __esModule: true, ...jest.requireActual('fs') }));

const ID = '127.0.0.1:2201:testuser';
const HOUR = 60 * 60 * 1000;

let server: Record<string, string>;
let failUpload: boolean;
let conn: any;
let service: any;
let clock = 0;

/** Another window: same temp folder, none of the memory of the first one. */
function newWindow(): any {
  service.stopAutoCleanupTimer();
  service.stopGlobalRefreshTimer();
  (FileService as any)._instance = undefined;
  service = FileService.getInstance();
  return service;
}

/** The local copy of a remote file, downloaded by the real code. */
async function download(remotePath: string): Promise<string> {
  const local = service.getLocalFilePath(ID, remotePath);
  await service.preloadFile(conn, remotePath, local);
  return local;
}

/** What VS Code and the save listener do on Ctrl+S, without the debounce. */
async function save(local: string, text: string): Promise<void> {
  fs.writeFileSync(local, text);
  await service.uploadFileWithAudit(service.fileMappings.get(local), text);
}

const recordsOf = (local: string): string => path.join(path.dirname(local), '.sshLite-metadata.json');

/** Version 1.0.7 wrote the same records, without `synced`. */
function asVersion107(file: string): void {
  const records = JSON.parse(fs.readFileSync(file, 'utf-8'));
  for (const r of Object.values<any>(records)) { delete r.synced; }
  fs.writeFileSync(file, JSON.stringify(records));
}

function makeOld(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { makeOld(p); } else { fs.utimesSync(p, new Date(Date.now() - 1000 * HOUR), new Date(Date.now() - 1000 * HOUR)); }
  }
}

beforeEach(() => {
  server = { '/etc/app/a.conf': 'a1\n', '/etc/app/b.conf': 'b1\n' };
  failUpload = false;
  conn = {
    id: ID, state: 'connected', sudoMode: false,
    host: { name: 'h', host: '127.0.0.1', port: 2201, username: 'testuser' },
    capabilities: { supportsSudo: false, supportsNativeWatch: false },
    readFile: jest.fn(async (p: string) => Buffer.from(server[p])),
    stat: jest.fn(async (p: string) => ({ size: Buffer.byteLength(server[p]), modifiedTime: ++clock })),
    writeFile: jest.fn(async (p: string, b: Buffer) => {
      if (failUpload) { throw new Error('Connection lost'); }
      server[p] = b.toString();
    }),
  };
  (ConnectionManager.getInstance() as any)._connections.set(ID, conn);
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue(undefined);
  (vscode.window.showWarningMessage as jest.Mock).mockReset().mockResolvedValue(undefined);
  (vscode.commands.executeCommand as jest.Mock).mockClear();
  (vscode.workspace.textDocuments as unknown[]).length = 0;
  setMockConfig('sshLite.tempFileRetentionHours', 504);
  (FileService as any)._instance = undefined;
  service = FileService.getInstance();
  fs.rmSync(service.getTempDir(), { recursive: true, force: true });
  service.ensureTempDir();
});

afterEach(() => {
  service.dispose();
  (ConnectionManager.getInstance() as any)._connections.delete(ID);
});

describe('Clear Temp Files in another window or a later session', () => {
  it.each([['one server', ID], ['every server', undefined]])('keeps and lists an edit whose upload failed, clears what the server has (%s)', async (_name, id) => {
    const a = await download('/etc/app/a.conf');
    const b = await download('/etc/app/b.conf');
    failUpload = true;
    await save(a, 'only here\n');

    expect(await newWindow().clearTempFilesForConnection(id)).toEqual({ cleared: 1, kept: ['a.conf'] });
    expect(fs.readFileSync(a, 'utf-8')).toBe('only here\n');
    expect(fs.existsSync(b)).toBe(false);
    // Clearing again changes nothing
    expect(await newWindow().clearTempFilesForConnection(id)).toEqual({ cleared: 0, kept: ['a.conf'] });
  });

  it('clears a file whose edit reached the server, also with the line endings of the editor', async () => {
    const a = await download('/etc/app/a.conf');
    await save(a, 'a2\nline\n');
    expect(server['/etc/app/a.conf']).toBe('a2\nline\n');
    fs.writeFileSync(a, 'a2\r\nline\r\n');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('clears a file that was only refreshed from the server', async () => {
    const a = await download('/etc/app/a.conf');
    server['/etc/app/a.conf'] = 'newer\n';
    await service.refreshOpenFile(conn, '/etc/app/a.conf');
    expect(fs.readFileSync(a, 'utf-8')).toBe('newer\n');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('keeps an edit when VS Code stopped between the save and the upload', async () => {
    const a = await download('/etc/app/a.conf');
    fs.writeFileSync(a, 'saved, never sent\n');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 0, kept: ['a.conf'] });
  });

  it('keeps a newer save while an older one is uploaded', async () => {
    const a = await download('/etc/app/a.conf');
    fs.writeFileSync(a, 'second save\n');
    await service.uploadFileWithAudit(service.fileMappings.get(a), 'first save\n');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 0, kept: ['a.conf'] });
  });

  it.each([
    ['of version 1.0.7', asVersion107],
    ['whose record another window overwrote', (file: string) => fs.writeFileSync(file, '{}')],
    ['with a half-written record', (file: string) => fs.writeFileSync(file, '{ "a.co')],
  ])('keeps a file %s: nothing says that the server has its text', async (_name, damage) => {
    const a = await download('/etc/app/a.conf');
    damage(path.join(path.dirname(a), '.sshLite-metadata.json'));
    const result = await newWindow().clearTempFilesForConnection(ID);
    expect(result.cleared).toBe(0);
    expect(result.kept).toEqual([expect.stringContaining('a.conf')]);
    expect(fs.existsSync(a)).toBe(true);
  });

  it('keeps an edit of an earlier session after reconnecting its tab', async () => {
    const a = await download('/etc/app/a.conf');
    failUpload = true;
    await save(a, 'only here\n');
    await newWindow().registerExistingFile(a, conn, { name: 'a.conf', path: '/etc/app/a.conf', isDirectory: false, size: 3, modifiedTime: 0, connectionId: ID });
    expect(await service.clearTempFilesForConnection(ID)).toEqual({ cleared: 0, kept: ['a.conf'] });

    failUpload = false;
    await save(a, 'only here\n');
    expect(await service.clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('clears images and viewed copies, which are never uploaded', async () => {
    const image = service.getLocalFilePath(ID, '/etc/app/logo.png');
    fs.writeFileSync(image, 'png');
    fs.writeFileSync(service.auxTempPath('backup-view', ID, '/etc/app/a.conf'), 'copy');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 2, kept: [] });
  });
});

describe('automatic cleanup', () => {
  /** a.conf holds an edit the server does not have, b.conf does not. */
  async function setup(): Promise<{ a: string; b: string }> {
    const a = await download('/etc/app/a.conf');
    const b = await download('/etc/app/b.conf');
    failUpload = true;
    await save(a, 'only here\n');
    return { a, b };
  }

  it.each(['disconnect', 'close'])('on %s keeps an edit the server does not have', async (when) => {
    const { a, b } = await setup();
    if (when === 'disconnect') { service.cleanupConnection(ID); } else { service.dispose(); }
    expect(fs.existsSync(b)).toBe(false);
    expect(fs.readFileSync(a, 'utf-8')).toBe('only here\n');
  });

  it.each(['this window', 'a later session'])('of old files keeps an edit the server does not have, every time (%s)', async (who) => {
    const { a, b } = await setup();
    if (who === 'this window') {
      for (const m of service.fileMappings.values()) { m.lastSyncTime = Date.now() - 1000 * HOUR; }
    } else {
      newWindow();
    }
    for (let i = 0; i < 3; i++) {
      makeOld(service.getTempDir());
      service.cleanupOldTempFiles();
    }
    expect(fs.existsSync(b)).toBe(false);
    expect(fs.readFileSync(a, 'utf-8')).toBe('only here\n');
  });

  it('of old files still removes those of version 1.0.7 and then the empty folders', async () => {
    const { a } = await setup();
    asVersion107(recordsOf(a));
    newWindow();
    makeOld(service.getTempDir());
    service.cleanupOldTempFiles();
    expect(fs.existsSync(path.dirname(a))).toBe(false);
  });
});

describe('an edit that never reached the server is not overwritten by a download', () => {
  const A = '/etc/app/a.conf';
  const warn = vscode.window.showWarningMessage as jest.Mock;
  const warnings = (): string => warn.mock.calls.map((c) => String(c[0])).join('\n');
  const file = (p: string, size = 3) => ({ name: path.posix.basename(p), path: p, isDirectory: false, size, modifiedTime: 0, connectionId: ID });
  let local: string;

  /** An open editor tab. The revert command loads the file again. */
  function tab(p: string): any {
    const doc = {
      uri: vscode.Uri.file(p), isDirty: false, text: fs.readFileSync(p, 'utf-8'),
      getText() { return this.text; }, positionAt: (o: number) => new vscode.Position(0, o),
      save: jest.fn(async () => true),
    };
    (vscode.workspace.textDocuments as unknown[]).push(doc);
    return doc;
  }

  beforeEach(async () => {
    local = await download(A);
    failUpload = true;
    await save(local, 'only here\n');
    failUpload = false;
    server[A] = 'server v2\n';
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (p: string) => tab(p));
  });
  const kept = (): void => {
    expect(fs.readFileSync(local, 'utf-8')).toBe('only here\n');
  };
  const listed = async (): Promise<void> => {
    (vscode.workspace.textDocuments as unknown[]).length = 0;
    expect((await newWindow().clearTempFilesForConnection(ID)).kept).toEqual(['a.conf']);
  };

  it.each(['reconnecting', 'a new session'])('preloading frequent files after %s', async (when) => {
    if (when === 'reconnecting') { service.cleanupConnection(ID); } else { service.dispose(); newWindow(); }
    await service.preloadFile(conn, A, local);
    kept();
    await listed();
  });

  it.each([
    ['the same session', 3, false], ['a new session', 3, true],
    ['a new session, large enough for a preview first', 2 * 1024 * 1024, true],
    ['a new session, very large', 200 * 1024 * 1024, true],
  ])('opening the file again in %s shows the kept text, with a way to load the server version', async (_name, size, restart) => {
    if (restart) { service.dispose(); newWindow(); }
    conn.capabilities.supportsExec = true;
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce({ value: 'background' });
    await service.openRemoteFile(conn, file(A, size));
    kept();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnings()).toMatch(/a\.conf.*may not be on h/);
    // The tab belongs to the remote file: saving uploads the text
    expect(service.fileMappings.get(local)).toMatchObject({ remotePath: A, connectionId: ID });

    warn.mockResolvedValueOnce('Load Server Version (lose changes)');
    (vscode.workspace.textDocuments as unknown[]).length = 0;
    await service.openRemoteFile(conn, file(A, size));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fs.readFileSync(local, 'utf-8')).toBe('server v2\n');
    expect(service.failedUploadFiles.has(local)).toBe(false);
    (vscode.workspace.textDocuments as unknown[]).length = 0;
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('opening a kept file that the server turns out to have says nothing', async () => {
    server[A] = 'only here\r\n';
    fs.writeFileSync(recordsOf(local), '{}');
    newWindow();
    await service.openRemoteFile(conn, file(A));
    expect(warn).not.toHaveBeenCalled();
    (vscode.workspace.textDocuments as unknown[]).length = 0;
    expect(await service.clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('opening again keeps the text when the server cannot be read', async () => {
    newWindow();
    conn.readFile.mockRejectedValue(new Error('Connection lost'));
    await service.openRemoteFile(conn, file(A));
    kept();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a "Loading" text left by a crash is no edit', async () => {
    fs.writeFileSync(local, '// Loading a.conf...\n// Size: 3 B\n// Please wait...');
    newWindow();
    await service.preloadFile(conn, A, local);
    expect(fs.readFileSync(local, 'utf-8')).toBe('server v2\n');
  });

  it('the kept text of a moved file is not opened as the new file at its old place', async () => {
    service.followMovedPath(ID, A, conn, '/etc/app/moved.conf');
    expect(service.getLocalFilePath(ID, '/etc/app/moved.conf')).toBe(local); // where the text is offered again
    expect(service.getLocalFilePath(ID, A)).not.toBe(local);
    expect(newWindow().getLocalFilePath(ID, A)).not.toBe(local);
  });

  it.each(['closed', 'open'])('automatic refresh of a file that is %s', async (state) => {
    if (state === 'open') { tab(local); }
    const mapping = service.fileMappings.get(local);
    await service.refreshSingleFile(local, mapping, true);
    server[A] = 'server v3\n';
    await service.refreshSingleFile(local, mapping, true);
    kept();
    expect(service.failedUploadFiles.has(local)).toBe(true);
    // Told once, and only where the user looks at the old text
    expect(warn).toHaveBeenCalledTimes(state === 'open' ? 1 : 0);
    await listed();
  });

  it('automatic refresh goes on for a tab of version 1.0.7 that shows what the server has', async () => {
    fs.writeFileSync(local, 'server v2\n');
    asVersion107(recordsOf(local));
    tab(local);
    await newWindow().registerExistingFile(local, conn, file(A));
    const mapping = service.fileMappings.get(local);
    await service.refreshSingleFile(local, mapping, true);
    server[A] = 'server v3\n';
    await service.refreshSingleFile(local, mapping, true);
    expect(fs.readFileSync(local, 'utf-8')).toBe('server v3\n');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['closed', 'open'])('the Refresh button asks first, file %s', async (state) => {
    if (state === 'open') { tab(local); }
    await service.refreshOpenFile(conn, A);
    kept();
    expect(warnings()).toMatch(/a\.conf.*Reload from server/);
    warn.mockResolvedValueOnce('Reload (lose changes)');
    await service.refreshOpenFile(conn, A);
    expect(fs.readFileSync(local, 'utf-8')).toBe('server v2\n');
    expect(service.failedUploadFiles.has(local)).toBe(false);
  });

  it('restoring a backup on the server', async () => {
    const b = await download('/etc/app/b.conf');
    server['/etc/app/b.conf'] = 'b restored\n';
    await service.showRestoredFiles(conn, '/etc/app');
    kept();
    expect(fs.readFileSync(b, 'utf-8')).toBe('b restored\n');
    expect(warnings()).toMatch(/but a\.conf still shows your unsaved changes/);
    expect(service.failedUploadFiles.has(local)).toBe(true);
    await listed();
  });

  it('a restore of the same text ends the failed state', async () => {
    server[A] = 'only here\n';
    await service.showRestoredFiles(conn, A);
    expect(warn).not.toHaveBeenCalled();
    expect(service.failedUploadFiles.has(local)).toBe(false);
  });
});

describe('Save as root', () => {
  it.each(['a failed save', 'typing without a save'])('after %s the editor shows the saved text and the file is in sync', async (before) => {
    const a = await download('/etc/app/a.conf');
    failUpload = true;
    if (before === 'a failed save') { await save(a, 'as root\n'); }
    conn.sudoWriteFile = async (p: string, b: Buffer) => { server[p] = b.toString(); };
    service.getSudoPassword = async () => 'x';
    let shown = '';
    (vscode.commands.executeCommand as jest.Mock).mockImplementationOnce(async () => { shown = fs.readFileSync(a, 'utf-8'); });
    const mapping = service.fileMappings.get(a);
    (vscode.window as any).activeTextEditor = { document: { uri: { fsPath: a }, isDirty: true, getText: () => 'as root\n' } };
    await service.saveAsRootCommand(conn, mapping, 'as root\n');
    (vscode.window as any).activeTextEditor = undefined;
    expect(server['/etc/app/a.conf']).toBe('as root\n');
    expect(shown).toBe('as root\n');
    expect(mapping).toMatchObject({ originalContent: 'as root\n', lastRemoteSize: 8 });
    expect(service.failedUploadFiles.has(a)).toBe(false);
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('whose text cannot be written here is still reported as saved, and the editor keeps it', async () => {
    const a = await download('/etc/app/a.conf');
    conn.sudoWriteFile = async (p: string, b: Buffer) => { server[p] = b.toString(); };
    service.getSudoPassword = async () => 'x';
    fs.rmSync(path.dirname(a), { recursive: true }); // cleared by another window
    const error = vscode.window.showErrorMessage as jest.Mock;
    error.mockClear();
    await service.saveAsRootCommand(conn, service.fileMappings.get(a), 'as root\n');
    expect(server['/etc/app/a.conf']).toBe('as root\n');
    expect(error).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('workbench.action.files.revert');
  });

  it('that fails changes nothing here', async () => {
    const a = await download('/etc/app/a.conf');
    failUpload = true;
    await save(a, 'as root\n');
    conn.sudoWriteFile = async () => { throw new Error('disk full'); };
    service.getSudoPassword = async () => 'x';
    await service.saveAsRootCommand(conn, service.fileMappings.get(a), 'as root\n');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 0, kept: ['a.conf'] });
  });
});

/** "Revert File" acts on the active editor, whatever argument it is given (checked in VS Code 1.116). */
describe('text typed in another editor survives', () => {
  type Doc = { uri: { fsPath: string }; text: string; isDirty: boolean; getText: () => string };
  const doc = (fsPath: string, isDirty = false): Doc => {
    const d: Doc = { uri: { fsPath }, text: fs.existsSync(fsPath) ? fs.readFileSync(fsPath, 'utf-8') : '', isDirty, getText: () => d.text };
    (vscode.workspace as any).textDocuments.push(d);
    return d;
  };
  const activate = (document: Doc): void => { (vscode.window as any).activeTextEditor = { document }; };
  const other = (): Doc => {
    const d = doc(path.join(path.dirname(service.tempDir), 'notes.txt'), true);
    d.text = 'typed';
    return d;
  };
  let docs: unknown;

  beforeEach(() => {
    docs = (vscode.workspace as any).textDocuments;
    (vscode.workspace as any).textDocuments = [];
    (vscode.commands.executeCommand as jest.Mock).mockReset().mockImplementation(async (id: string) => {
      if (id !== 'workbench.action.files.revert') { return; }
      const active = (vscode.window as any).activeTextEditor.document as Doc;
      active.text = fs.existsSync(active.uri.fsPath) ? fs.readFileSync(active.uri.fsPath, 'utf-8') : '';
      active.isDirty = false;
    });
    (vscode.window.showTextDocument as jest.Mock).mockReset().mockImplementation(async (d: Doc) => { activate(d); });
  });
  afterEach(() => {
    (vscode.workspace as any).textDocuments = docs;
    (vscode.window as any).activeTextEditor = undefined;
    (vscode.commands.executeCommand as jest.Mock).mockReset().mockResolvedValue(undefined);
    (vscode.window.showTextDocument as jest.Mock).mockReset().mockResolvedValue({});
    (vscode.window.showWarningMessage as jest.Mock).mockReset().mockResolvedValue(undefined);
  });

  it.each(['automatic refresh', 'the Refresh button'])('%s of a file in the background', async (how) => {
    const a = await download('/etc/app/a.conf');
    doc(a);
    const typed = other();
    activate(typed);
    server['/etc/app/a.conf'] = 'a2, longer\n';
    if (how === 'automatic refresh') {
      await service.refreshSingleFile(a, service.fileMappings.get(a), false);
    } else {
      await service.refreshOpenFile(conn, '/etc/app/a.conf');
    }
    expect(fs.readFileSync(a, 'utf-8')).toBe('a2, longer\n'); // VS Code shows this when the tab is opened
    expect(typed).toMatchObject({ text: 'typed', isDirty: true });
    expect(vscode.window.showTextDocument).not.toHaveBeenCalled(); // does not take the focus either
  });

  it('a refresh of the active file still shows the new text at once', async () => {
    const a = await download('/etc/app/a.conf');
    const shown = doc(a);
    activate(shown);
    server['/etc/app/a.conf'] = 'a2, longer\n';
    await service.refreshSingleFile(a, service.fileMappings.get(a), true);
    expect(shown.text).toBe('a2, longer\n');
  });

  it('"Reload (lose changes)" loses the changes of that file only', async () => {
    const a = await download('/etc/app/a.conf');
    const edited = doc(a, true);
    edited.text = 'mine\n';
    const typed = other();
    activate(typed);
    server['/etc/app/a.conf'] = 'a2\n';
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Reload (lose changes)');
    await service.refreshOpenFile(conn, '/etc/app/a.conf');
    expect(edited).toMatchObject({ text: 'a2\n', isDirty: false });
    expect(typed).toMatchObject({ text: 'typed', isDirty: true });

    edited.isDirty = true;
    activate(typed);
    server['/etc/app/a.conf'] = 'a3\n';
    await service.reloadRemoteFile(a, service.fileMappings.get(a), conn);
    expect(edited).toMatchObject({ text: 'a3\n', isDirty: false });
    expect(typed).toMatchObject({ text: 'typed', isDirty: true });
  });

  it.each(['the user went to another file', 'the user typed on'])('Save as root, while %s', async (what) => {
    const a = await download('/etc/app/a.conf');
    const edited = doc(a, true);
    edited.text = 'as root\n';
    activate(edited);
    const typed = other();
    conn.sudoWriteFile = async (p: string, b: Buffer) => {
      server[p] = b.toString();
      if (what === 'the user typed on') { edited.text += 'more'; } else { activate(typed); }
    };
    service.getSudoPassword = async () => 'x';
    await service.saveAsRootCommand(conn, service.fileMappings.get(a), 'as root\n');
    expect(server['/etc/app/a.conf']).toBe('as root\n');
    expect(typed).toMatchObject({ text: 'typed', isDirty: true });
    if (what === 'the user typed on') { expect(edited).toMatchObject({ text: 'as root\nmore', isDirty: true }); }
  });

  it('a download that fails closes its own tab, not the active one', async () => {
    const a: string = service.getLocalFilePath(ID, '/etc/app/a.conf');
    const typed = other();
    let tab: any;
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementationOnce(async () => {
      const placeholder = doc(a);
      tab = { input: { uri: placeholder.uri } };
      (vscode.window.tabGroups as any).all = [{ tabs: [{ input: { uri: typed.uri } }, tab] }];
      return placeholder;
    });
    conn.readFile = async () => { activate(typed); throw new Error('Connection lost'); };
    try {
      await service.openRemoteFile(conn, { name: 'a.conf', path: '/etc/app/a.conf', size: 3, modifiedTime: 1, isDirectory: false });
      expect(vscode.window.tabGroups.close).toHaveBeenCalledWith([tab]);
    } finally {
      (vscode.window.tabGroups as any).all = [];
    }
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('workbench.action.closeActiveEditor');
    expect(typed).toMatchObject({ text: 'typed', isDirty: true });
  });
});

describe('files that are not plain UTF-8 on disk', () => {
  const utf16 = (text: string): Buffer => Buffer.from('\uFEFF' + text, 'utf16le');
  it.each([
    ['UTF-8 with a byte order mark', (t: string) => Buffer.from('\uFEFF' + t)],
    ['Windows-1252', (t: string) => Buffer.from(t, 'latin1')],
    ['UTF-16 with a byte order mark', utf16],
  ])('%s: an uploaded edit is in sync, one accented letter more is not', async (_name, encode) => {
    const a = await download('/etc/app/a.conf');
    // The editor gives the text without the byte order mark; the file keeps it
    fs.writeFileSync(a, encode('caf\u00e9\n'));
    await service.uploadFileWithAudit(service.fileMappings.get(a), 'caf\u00e9\n');
    fs.writeFileSync(a, encode('caf\u00e8\n'));
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 0, kept: ['a.conf'] });
    fs.writeFileSync(a, encode('caf\u00e9\n'));
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: [] });
  });

  it('a newer save in another encoding is not taken for the text that was uploaded', async () => {
    const a = await download('/etc/app/a.conf');
    fs.writeFileSync(a, Buffer.from('caf\u00e8\n', 'latin1'));
    await service.uploadFileWithAudit(service.fileMappings.get(a), 'caf\u00e9\n');
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 0, kept: ['a.conf'] });
  });
});

describe('the records of the temp files', () => {
  const eperm = (): never => { throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); };
  const names = (file: string): string[] => Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8'))).map((n) => n.split(' ').pop()!).sort();
  afterEach(() => jest.restoreAllMocks());

  it.each(['', '{ "a.co', '{}'])('unreadable or lost (%j): old files that may hold an edit are not deleted by age', async (damaged) => {
    const a = await download('/etc/app/a.conf');
    failUpload = true;
    await save(a, 'only here\n');
    fs.writeFileSync(recordsOf(a), damaged);
    newWindow();
    for (let i = 0; i < 3; i++) {
      makeOld(service.getTempDir());
      service.cleanupOldTempFiles();
      // A download in the same folder writes the records again
      if (i === 0) { failUpload = false; await download('/etc/app/b.conf'); }
    }
    expect(fs.readFileSync(a, 'utf-8')).toBe('only here\n');
  });

  it('are never written in place, and leave no other file', async () => {
    const write = jest.spyOn(fs, 'writeFileSync');
    const a = await download('/etc/app/a.conf');
    await save(a, 'a2\n');
    expect(write.mock.calls.map((c) => String(c[0]))).not.toContain(recordsOf(a));
    expect(fs.readdirSync(path.dirname(a)).sort()).toEqual(['.sshLite-metadata.json', path.basename(a)].sort());
  });

  it('are written when the file is in use for a moment', async () => {
    const rename = jest.spyOn(fs, 'renameSync').mockImplementationOnce(eperm).mockImplementationOnce(eperm);
    const a = await download('/etc/app/a.conf');
    expect(rename).toHaveBeenCalledTimes(3);
    expect(names(recordsOf(a))).toEqual(['a.conf']);
  });

  it('stay as they were when the file stays in use', async () => {
    const a = await download('/etc/app/a.conf');
    jest.spyOn(fs, 'renameSync').mockImplementation(eperm);
    await download('/etc/app/b.conf');
    expect(names(recordsOf(a))).toEqual(['a.conf']);
    expect(fs.readdirSync(path.dirname(a)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('keep what another window added while files are cleared', async () => {
    const a = await download('/etc/app/a.conf');
    const b = await download('/etc/app/b.conf');
    failUpload = true;
    await save(b, 'only here\n');
    const unlink = fs.unlinkSync;
    jest.spyOn(fs, 'unlinkSync').mockImplementation((p) => {
      unlink(p);
      if (String(p) === a) {
        const records = JSON.parse(fs.readFileSync(recordsOf(a), 'utf-8'));
        fs.writeFileSync(recordsOf(a), JSON.stringify({ ...records, 'other.conf': { remotePath: '/etc/app/other.conf', connectionId: ID, lastAccess: 1 } }));
      }
    });
    expect(await newWindow().clearTempFilesForConnection(ID)).toEqual({ cleared: 1, kept: ['b.conf'] });
    expect(names(recordsOf(b))).toEqual(['b.conf', 'other.conf']);
  });
});

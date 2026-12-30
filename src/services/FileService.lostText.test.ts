/**
 * Text that is typed, saved here or saved in another window is never lost silently, and an
 * older text is never shown or uploaded as the current one. On the real file system, with a
 * server and editors that can be made slow or fail at the moment that matters.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FileService } from './FileService';
import { setMockConfig } from '../__mocks__/vscode';

// A temp folder of its own: test files run at the same time, and this one empties it
jest.mock('os', () => {
  const os = jest.requireActual('os');
  return { ...os, tmpdir: () => jest.requireActual('path').join(os.tmpdir(), 'lost-text') };
});

const ID = '127.0.0.1:2201:testuser';
const A = '/etc/app/a.conf';
const LOG = '/var/log/x.log';
const BIG = '/srv/big.txt';
const RELOAD = 'Reload (lose changes)';

interface Doc { uri: { fsPath: string }; text: string; isDirty: boolean; getText(): string; positionAt(n: number): number; save(): Promise<boolean> }

const window = vscode.window as any;
const workspace = vscode.workspace as any;
const warnings = (): string[] => window.showWarningMessage.mock.calls.map((c: unknown[]) => String(c[0]));
const errors = (): string[] => window.showErrorMessage.mock.calls.map((c: unknown[]) => String(c[0]));
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
const disk = (local: string): string => fs.readFileSync(local, 'utf-8');

let server: Record<string, Buffer>;
let changed: Record<string, number>;
let failUpload: Error | undefined;
let conn: any;
let service: any;
let replaced: { doc: Doc; text: string } | undefined;

const put = (p: string, content: string | Buffer): void => {
  server[p] = Buffer.from(content as string);
  changed[p] = (changed[p] ?? 1) + 1;
};
const append = (p: string, text: string): void => put(p, server[p].toString() + text);
const file = (p: string): any => ({
  name: path.posix.basename(p), path: p, size: server[p].length, modifiedTime: changed[p], isDirectory: false, connectionId: ID,
});
const mapping = (local: string): any => service.fileMappings.get(local);
const localOf = (p: string): string => service.getLocalFilePath(ID, p);

function tab(local: string, text = disk(local), isDirty = false): Doc {
  const doc: Doc = {
    uri: vscode.Uri.file(local) as any, text, isDirty,
    getText: () => doc.text,
    positionAt: (n) => n,
    save: async () => {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.writeFileSync(local, doc.text);
      doc.isDirty = false;
      return true;
    },
  };
  workspace.textDocuments.push(doc);
  window.activeTextEditor = { document: doc };
  return doc;
}
const openTab = (local: string): Doc => workspace.textDocuments.find((d: Doc) => d.uri.fsPath === local);
/** Ctrl+S: VS Code writes the file and tells the extension. */
async function ctrlS(doc: Doc, text = doc.text): Promise<void> {
  doc.text = text;
  await doc.save();
  service.handleFileSave(doc);
}
async function download(p: string): Promise<string> {
  const local = localOf(p);
  await service.preloadFile(conn, p, local);
  return local;
}
async function open(p: string, listed = file(p)): Promise<string> {
  await service.openRemoteFile(conn, listed);
  return localOf(p);
}
/** A question that waits for its answer. */
function question(mock: jest.Mock): { answer(value?: string): void } {
  let answer!: (value?: string) => void;
  mock.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
  return { answer: (value) => answer(value) };
}
/** The next call of a server function waits until it is released. */
function hold(mock: jest.Mock, before?: () => void): { release(): void } {
  const run = mock.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  mock.mockImplementationOnce(async (...args: unknown[]) => {
    const result = before ? undefined : run(...args); // what the server had when it was asked
    await gate;
    before?.();
    return result ?? run(...args);
  });
  return { release };
}

beforeEach(() => {
  server = {};
  changed = {};
  failUpload = undefined;
  put(A, 'a1\n');
  conn = {
    id: ID, state: 'connected', sudoMode: false,
    host: { id: ID, name: 'h', host: '127.0.0.1', port: 2201, username: 'testuser' },
    capabilities: { supportsSudo: false, supportsNativeWatch: false, supportsExec: true },
    // The only command that matters here: the hash of the first bytes of a file
    exec: jest.fn(async (command: string) => {
      const p = Object.keys(server).find((name) => command.includes(name))!;
      const count = Number(/(\d+)\D*$/.exec(command)![1]);
      return `${crypto.createHash('sha256').update(server[p].subarray(0, count)).digest('hex')}  -\n`;
    }),
    readFile: jest.fn(async (p: string) => Buffer.from(server[p])),
    readFileTail: jest.fn(async (p: string, offset: number) => Buffer.from(server[p].subarray(offset))),
    stat: jest.fn(async (p: string) => file(p)),
    fileExists: jest.fn(async (p: string) => p in server),
    writeFile: jest.fn(async (p: string, b: Buffer) => { if (failUpload) { throw failUpload; } put(p, b); }),
    sudoWriteFile: jest.fn(async (p: string, b: Buffer) => put(p, b)),
  };
  (ConnectionManager.getInstance() as any)._connections.set(ID, conn);
  workspace.textDocuments = [];
  window.activeTextEditor = undefined;
  for (const show of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage']) {
    window[show].mockReset().mockResolvedValue(undefined);
  }
  window.withProgress = jest.fn(async (_options: unknown, task: any) =>
    task({ report: jest.fn() }, { isCancellationRequested: false, onCancellationRequested: jest.fn() }));
  window.showTextDocument.mockReset().mockImplementation(async (doc: Doc) => { window.activeTextEditor = { document: doc }; return {}; });
  workspace.openTextDocument.mockReset().mockImplementation(async (p: any) => openTab(p.fsPath ?? p) ?? tab(p.fsPath ?? p));
  jest.spyOn(vscode.WorkspaceEdit.prototype as any, 'replace').mockImplementation((...args: any[]) => {
    replaced = { doc: workspace.textDocuments.find((d: Doc) => d.uri === args[0]), text: args[2] };
  });
  workspace.applyEdit.mockReset().mockImplementation(async () => {
    if (replaced) { replaced.doc.text = replaced.text; replaced.doc.isDirty = true; replaced = undefined; }
    return true;
  });
  // As in VS Code: revert acts on the active editor
  (vscode.commands.executeCommand as jest.Mock).mockReset().mockImplementation(async (id: string) => {
    const doc: Doc | undefined = window.activeTextEditor?.document;
    if (id === 'workbench.action.files.revert' && doc && fs.existsSync(doc.uri.fsPath)) {
      doc.text = disk(doc.uri.fsPath);
      doc.isDirty = false;
    }
  });
  setMockConfig('sshLite.tempFileRetentionHours', 504);
  setMockConfig('sshLite.fileRefreshIntervalSeconds', 0);
  setMockConfig('sshLite.confirmUpload', false);
  setMockConfig('sshLite.uploadDebounceMs', 5);
  (FileService as any)._instance = undefined;
  service = FileService.getInstance();
  fs.rmSync(service.getTempDir(), { recursive: true, force: true });
  service.ensureTempDir();
  service.startFileWatch = async () => {};
  service.createServerBackup = async () => undefined;
  service.getSudoPassword = async () => 'x';
});

afterEach(() => {
  jest.restoreAllMocks();
  workspace.textDocuments = [];
  window.activeTextEditor = undefined;
  service.dispose();
  (ConnectionManager.getInstance() as any)._connections.delete(ID);
});

describe('automatic refresh of a file over the smart refresh limit', () => {
  const filler = 'x'.repeat(600000) + '\n';

  it('a file that was changed near the top and grew is read completely', async () => {
    put(LOG, `HEAD-OLD\n${filler}END\n`);
    const local = await open(LOG);
    put(LOG, `HEAD-NEW, longer\n${filler}END\n`);
    await service.refreshSingleFile(local, mapping(local), true);
    expect(fs.readFileSync(local).equals(server[LOG])).toBe(true);
    expect(mapping(local).originalContent).toBe(server[LOG].toString());
  });

  it.each([
    ['without a shell', () => { conn.capabilities.supportsExec = false; }],
    ['without a tool for the hash', () => { conn.exec.mockResolvedValue(''); }],
    ['when the command fails', () => { conn.exec.mockRejectedValue(new Error('Channel open failure')); }],
  ])('%s nothing is joined on a guess', async (_name, arrange) => {
    put(LOG, `HEAD-OLD\n${filler}`);
    const local = await download(LOG);
    arrange();
    put(LOG, `HEAD-NEW, longer\n${filler}`);
    await service.refreshSingleFile(local, mapping(local), true);
    expect(fs.readFileSync(local).equals(server[LOG])).toBe(true);
  });

  it('a log that grew between the listing and the open has every line once', async () => {
    put(LOG, filler);
    const listed = file(LOG);
    append(LOG, 'line1\n');
    const local = await open(LOG, listed);
    append(LOG, 'line2\n');
    await service.refreshSingleFile(local, mapping(local), true);
    expect(disk(local).slice(filler.length)).toBe('line1\nline2\n');
  });

  it('a log that grows between the size check and the read has every line once', async () => {
    put(LOG, filler);
    const local = await open(LOG);
    append(LOG, 'line1\n');
    const tail = hold(conn.readFileTail, () => append(LOG, 'line2\n'));
    tail.release();
    await service.refreshSingleFile(local, mapping(local), true);
    await service.refreshSingleFile(local, mapping(local), true);
    expect(disk(local).slice(filler.length)).toBe('line1\nline2\n');
  });

  it('a growing log is never read completely again', async () => {
    put(LOG, filler);
    const local = await open(LOG);
    conn.readFile.mockClear();
    for (let n = 0; n < 20; n++) {
      append(LOG, `line${n}\n`);
      await service.refreshSingleFile(local, mapping(local), true);
      expect(fs.readFileSync(local).equals(server[LOG])).toBe(true);
    }
    expect(conn.readFile).not.toHaveBeenCalled();
    expect(conn.exec).toHaveBeenCalledTimes(20);
  });
});

describe('a server answer that is older than an upload', () => {
  it('automatic refresh: a slow read does not bring the text from before a save back', async () => {
    const local = await download(A);
    const doc = tab(local);
    put(A, 'a1\n'); // only the time changed
    const read = hold(conn.readFile);
    const refresh = service.refreshSingleFile(local, mapping(local), true);
    await tick();
    await ctrlS(doc, 'saved\n');
    await tick(60);
    expect(server[A].toString()).toBe('saved\n');
    read.release();
    await refresh;
    expect([doc.text, disk(local), mapping(local).originalContent]).toEqual(['saved\n', 'saved\n', 'saved\n']);
  });

  it('the Refresh button: the same', async () => {
    const local = await download(A);
    const doc = tab(local);
    const read = hold(conn.readFile);
    const refresh = service.refreshOpenFile(conn, A);
    await tick();
    await ctrlS(doc, 'saved\n');
    await tick(60);
    read.release();
    await refresh;
    expect([doc.text, disk(local)]).toEqual(['saved\n', 'saved\n']);
  });
});

describe('a tab that is still open after disconnecting and connecting again', () => {
  async function reconnected(): Promise<{ local: string; doc: Doc }> {
    const local = await open(A);
    service.cleanupConnection(ID);
    return { local, doc: openTab(local) };
  }

  it('shows the version of the server when the file is clicked', async () => {
    const { local, doc } = await reconnected();
    put(A, 'NEW on the server\n');
    await open(A);
    expect([doc.text, disk(local), warnings()]).toEqual(['NEW on the server\n', 'NEW on the server\n', []]);
    await ctrlS(doc, 'mine\n');
    await tick(60);
    expect(server[A].toString()).toBe('mine\n');
  });

  it('says that a text saved while disconnected is not on the server, and keeps it', async () => {
    const { local, doc } = await reconnected();
    await ctrlS(doc, 'mine\n');
    await open(A);
    expect(warnings()).toEqual([expect.stringContaining('a.conf shows your earlier text')]);
    expect([doc.text, disk(local), server[A].toString()]).toEqual(['mine\n', 'mine\n', 'a1\n']);
  });

  it.each([['changed', 1], ['did not change', 0]])('with unsaved text, when the server %s', async (what, questions) => {
    const { doc } = await reconnected();
    doc.text = 'typed';
    doc.isDirty = true;
    if (what === 'changed') { put(A, 'NEW\n'); }
    await open(A);
    expect([doc.text, doc.isDirty]).toEqual(['typed', true]);
    expect(warnings().filter((w) => w.includes('You have unsaved local changes'))).toHaveLength(questions);
  });

  it('is not taken for a "Loading" page because its text starts that way', async () => {
    for (const [name, text] of [['app.js', '// Loading modules\nx\n'], ['b.js', '// Failed to download is an error\nx\n']]) {
      put(`/srv/${name}`, text);
      const local = await open(`/srv/${name}`);
      const doc = openTab(local);
      service.cleanupConnection(ID);
      doc.text += 'typed\n';
      doc.isDirty = true;
      await open(`/srv/${name}`);
      expect(doc.text).toBe(`${text}typed\n`);
    }
  });

  it.each([
    '// Loading a.conf...\n// Size: 3 B\n// Please wait...',
    '// Failed to download a.conf\n// Error: Timed out\n// \n// Close this tab and try again.',
  ])('that shows no file but %j gets the file', async (text) => {
    const doc = tab(localOf(A), text);
    await open(A);
    expect(doc.text).toBe('a1\n');
  });
});

describe('a question that nobody answers', () => {
  it('Refresh: the file can be opened again meanwhile', async () => {
    tab(await download(A), 'typed', true);
    const ask = question(window.showWarningMessage);
    const refresh = service.refreshOpenFile(conn, A);
    await tick();
    workspace.textDocuments = []; // closed without saving
    window.activeTextEditor = undefined;
    let opened = false;
    const opening = open(A).then(() => { opened = true; });
    await tick(100);
    const before = opened;
    ask.answer();
    await Promise.all([refresh, opening]);
    expect(before).toBe(true);
  });

  it('Refresh: "Reload" loads what the server has then, not what it had before the question', async () => {
    const doc = tab(await download(A), 'mine\n', true);
    const ask = question(window.showWarningMessage);
    const refresh = service.refreshOpenFile(conn, A);
    await tick();
    await ctrlS(doc);
    ask.answer(RELOAD); // at once: the save is still on its way
    await refresh;
    expect([doc.text, server[A].toString()]).toEqual(['mine\n', 'mine\n']);
  });

  it('Refresh: text typed after "Reload", while the file is read, stays', async () => {
    const doc = tab(await download(A), 'mine\n', true);
    let read: { release(): void } | undefined;
    window.showWarningMessage.mockImplementationOnce(async () => { read = hold(conn.readFile); return RELOAD; });
    const refresh = service.refreshOpenFile(conn, A);
    await tick();
    doc.text = 'mine\nand more';
    doc.isDirty = true;
    read!.release();
    await refresh;
    expect([doc.text, doc.isDirty]).toEqual(['mine\nand more', true]);
    expect(warnings()[1]).toContain('a.conf was not reloaded');
  });

  it('"Permission denied": the next save is uploaded, and a late answer changes nothing', async () => {
    conn.capabilities.supportsSudo = true;
    const local = await download(A);
    const doc = tab(local);
    const ask = question(window.showErrorMessage);
    failUpload = new Error('Permission denied');
    await ctrlS(doc, 'one\n');
    await tick(60);
    expect(service.isFileUploadFailed(local)).toBe(true);
    failUpload = undefined;
    await ctrlS(doc, 'two\n');
    await tick(60);
    expect(server[A].toString()).toBe('two\n');
    ask.answer('Sudo Once');
    await tick(60);
    expect(server[A].toString()).toBe('two\n');
    expect(service.isFileUploadFailed(local)).toBe(false);
    expect(errors()).toHaveLength(1);
  });

  it('"Permission denied" again and again leaves one question, for the latest text', async () => {
    conn.capabilities.supportsSudo = true;
    const local = await download(A);
    const doc = tab(local);
    const ask = question(window.showErrorMessage);
    failUpload = new Error('Permission denied');
    for (const text of ['one\n', 'two\n', 'three\n']) {
      await ctrlS(doc, text);
      await tick(40);
    }
    expect(errors()).toEqual([expect.stringContaining('Permission denied: a.conf on h')]);
    ask.answer('Sudo Once');
    await tick(60);
    expect(conn.sudoWriteFile).toHaveBeenCalledTimes(1);
    expect(server[A].toString()).toBe('three\n');
    expect(service.isFileUploadFailed(local)).toBe(false);
    // Declined, it is reported as before, and the next refusal asks again
    await ctrlS(doc, 'four\n');
    await tick(60);
    expect(errors().slice(1)).toEqual([expect.stringContaining('Permission denied: a.conf on h'), 'Failed to save a.conf: Permission denied']);
    expect(service.isFileUploadFailed(local)).toBe(true);
  });

  it('"Permission denied", and the next save fails for another reason: the answer saves the latest text', async () => {
    conn.capabilities.supportsSudo = true;
    const local = await download(A);
    const doc = tab(local);
    const ask = question(window.showErrorMessage);
    failUpload = new Error('Permission denied');
    await ctrlS(doc, 'one\n');
    await tick(60);
    failUpload = new Error('Timed out');
    await ctrlS(doc, 'two\n');
    await tick(60);
    expect(errors()[1]).toBe('Failed to save a.conf: Timed out');
    ask.answer('Sudo Once');
    await tick(60);
    expect(server[A].toString()).toBe('two\n');
    expect(service.isFileUploadFailed(local)).toBe(false);
  });

  it('"Permission denied", then saved as root: refresh works again', async () => {
    conn.capabilities.supportsSudo = true;
    const local = await download(A);
    const doc = tab(local);
    const ask = question(window.showErrorMessage);
    failUpload = new Error('Permission denied');
    await ctrlS(doc, 'one\n');
    await tick(60);
    await service.saveAsRootCommand(conn, mapping(local), 'one\n');
    put(A, 'changed on the server\n');
    await service.refreshSingleFile(local, mapping(local), true);
    expect(doc.text).toBe('changed on the server\n');
    ask.answer('Sudo Once');
    await tick(60);
    expect(server[A].toString()).toBe('changed on the server\n');
  });
});

describe('Save as root while a newer text is saved', () => {
  it.each([['fails', 'Y\n'], ['succeeds', 'Y\nmore\n']])('whose upload %s: the newer text stays', async (upload, onServer) => {
    const local = await download(A);
    const doc = tab(local, 'Y\n', true);
    const write = hold(conn.sudoWriteFile, () => {});
    const saving = service.saveAsRootCommand(conn, mapping(local), 'Y\n');
    await tick();
    if (upload === 'fails') { failUpload = new Error('Connection lost'); }
    await ctrlS(doc, 'Y\nmore\n');
    await tick(40);
    write.release();
    await saving;
    await tick(60);
    expect([doc.text, disk(local), server[A].toString()]).toEqual(['Y\nmore\n', 'Y\nmore\n', onServer]);
    expect(service.isFileUploadFailed(local)).toBe(upload === 'fails');
    expect(service.keepsUnsavedEdit(local)).toBe(upload === 'fails');
  });
});

describe('a large file whose edit is not on the server', () => {
  let local: string;
  let doc: Doc;
  beforeEach(async () => {
    put(BIG, 'x'.repeat(1100000));
    local = await download(BIG);
    doc = tab(local);
  });

  it('is read once and reported once, however often it is clicked', async () => {
    doc.text = 'mine';
    await doc.save();
    conn.readFile.mockClear();
    for (let n = 0; n < 3; n++) { await open(BIG); }
    expect(warnings()).toHaveLength(1);
    expect(conn.readFile).toHaveBeenCalledTimes(1);
  });

  it('is just shown while the edit is on its way', async () => {
    const write = hold(conn.writeFile, () => {});
    await ctrlS(doc, 'mine');
    await tick(40);
    await open(BIG);
    write.release();
    await tick(60);
    expect(server[BIG].toString()).toBe('mine');
    expect(warnings()).toEqual([]);
  });
});

describe('an edit that another window saves during a download', () => {
  const asText = (): void => { (vscode as any).Uri.parse ??= (s: string) => ({ toString: () => s, fsPath: s }); };

  it('is not replaced by a progressive download, and is reported', async () => {
    asText();
    put(BIG, 'x'.repeat(1100000));
    const local = localOf(BIG);
    conn.readFileChunked = jest.fn(async () => { fs.writeFileSync(local, 'other window'); return Buffer.from(server[BIG]); });
    workspace.openTextDocument.mockImplementation(async (uri: any) => ({ uri, getText: () => '' }));
    await open(BIG);
    expect(disk(local)).toBe('other window');
    expect(warnings()).toEqual([expect.stringContaining('big.txt shows your earlier text')]);
    expect(mapping(local).originalContent).toBe(server[BIG].toString());
    expect(service.keepsUnsavedEdit(local)).toBe(true);
  });

  it('is not replaced by a download in the background', async () => {
    const local = localOf(BIG);
    put(BIG, 'text');
    conn.readFile.mockImplementationOnce(async () => { fs.writeFileSync(local, 'other window'); return Buffer.from(server[BIG]); });
    await service.downloadLargeFileBackground(conn, file(BIG));
    expect(disk(local)).toBe('other window');
    expect(warnings()).toEqual([expect.stringContaining('big.txt shows your earlier text')]);
  });
});

describe('the temp file of an open tab', () => {
  it('survives the cleanup by age, and later saves are uploaded', async () => {
    const local = await download(A);
    const doc = tab(local);
    mapping(local).lastSyncTime = Date.now() - 505 * 3600 * 1000;
    service.cleanupOldTempFiles();
    expect(fs.existsSync(local)).toBe(true);
    await ctrlS(doc, 'edit\n');
    await tick(60);
    expect(server[A].toString()).toBe('edit\n');
  });

  it('survives it also when the tab was restored and not connected yet', async () => {
    const local = await download(A);
    tab(local);
    service.fileMappings.clear();
    const old = new Date(Date.now() - 505 * 3600 * 1000);
    fs.utimesSync(local, old, old);
    service.cleanupOldTempFiles();
    expect(fs.existsSync(local)).toBe(true);
  });

  it.each(['automatic refresh', 'the Refresh button', 'Reload', 'a restore on the server'])('is made again by %s when another window removed its folder', async (how) => {
    const local = await download(A);
    const doc = tab(local);
    fs.rmSync(path.dirname(path.dirname(local)), { recursive: true });
    put(A, 'NEW\n');
    if (how === 'automatic refresh') { await service.refreshSingleFile(local, mapping(local), true); }
    if (how === 'the Refresh button') { await service.refreshOpenFile(conn, A); }
    if (how === 'Reload') { await service.reloadRemoteFile(local, mapping(local), conn); }
    if (how === 'a restore on the server') { await service.showRestoredFiles(conn, A); }
    expect([doc.text, disk(local), errors()]).toEqual(['NEW\n', 'NEW\n', []]);
  });
});

describe('the same bytes as on the server, in another encoding and without a record', () => {
  async function without(): Promise<string> {
    put(A, Buffer.from('caf\u00e9\n', 'latin1'));
    const local = await download(A);
    const records = path.join(path.dirname(local), '.sshLite-metadata.json');
    fs.writeFileSync(records, disk(records).replace(/"synced"/g, '"before"'));
    return local;
  }

  it('are no edit when the file is opened', async () => {
    await without();
    service.fileMappings.clear();
    await open(A);
    expect(warnings()).toEqual([]);
  });

  it('are known to be in sync after a refresh', async () => {
    const local = await without();
    await service.refreshSingleFile(local, mapping(local), true);
    expect(service.keepsUnsavedEdit(local)).toBe(false);
  });
});

describe('an SVG image that is edited as text', () => {
  const SVG = '/srv/logo.svg';
  let local: string;
  beforeEach(async () => {
    put(SVG, '<svg/>');
    local = await open(SVG);
  });
  const opened = (): number => (vscode.commands.executeCommand as jest.Mock).mock.calls.filter(([id]) => id === 'vscode.open').length;

  it('still opens in the image viewer, and only viewing it causes no traffic', async () => {
    expect(opened()).toBe(1);
    expect(workspace.openTextDocument).not.toHaveBeenCalled();
    conn.readFile.mockClear();
    put(SVG, '<svg>new</svg>');
    await service.refreshOpenedFiles();
    expect([conn.stat.mock.calls.length, conn.readFile.mock.calls.length]).toEqual([0, 0]);
    // The next click shows what the server has, without a word
    await open(SVG);
    expect([disk(local), warnings()]).toEqual(['<svg>new</svg>', []]);
  });

  it('is uploaded when it is saved', async () => {
    await ctrlS(tab(local), '<svg>mine</svg>');
    await tick(60);
    expect(server[SVG].toString()).toBe('<svg>mine</svg>');
    await open(SVG);
    expect([disk(local), warnings()]).toEqual(['<svg>mine</svg>', []]);
  });

  it.each(['this window', 'a later session'])('keeps an edit that did not reach the server when it is clicked again (%s)', async (who) => {
    failUpload = new Error('Connection lost');
    const doc = tab(local);
    await ctrlS(doc, '<svg>mine</svg>');
    await tick(60);
    if (who === 'a later session') {
      service.dispose();
      (FileService as any)._instance = undefined;
      service = FileService.getInstance();
      service.startFileWatch = async () => {};
    }
    for (let n = 0; n < 2; n++) { await open(SVG); }
    expect(disk(local)).toBe('<svg>mine</svg>');
    expect(warnings()).toEqual([expect.stringContaining('logo.svg shows your earlier text')]);
    failUpload = undefined;
    await ctrlS(doc);
    await tick(60);
    expect(server[SVG].toString()).toBe('<svg>mine</svg>');
  });

  it.each(['disconnect', 'close'])('stays readable in its tab after %s, as other images', (when) => {
    if (when === 'disconnect') { service.cleanupConnection(ID); } else { service.cleanupAll(); }
    expect(fs.existsSync(local)).toBe(true);
  });
});

describe('reconnecting the tab of an earlier session', () => {
  it('works when its temp file is gone, and shows what the server has', async () => {
    const local = await download(A);
    const doc = tab(local);
    service.cleanupConnection(ID);
    put(A, 'NEW\n');
    await service.registerExistingFile(local, conn, file(A));
    expect([doc.text, disk(local)]).toEqual(['NEW\n', 'NEW\n']);
  });
});

it('a file lock has one holder at a time, however many wait', async () => {
  let holders = 0;
  let most = 0;
  const use = async (): Promise<void> => {
    const release = await service.acquireFileLock('x');
    most = Math.max(most, ++holders);
    await tick(5);
    holders--;
    release();
  };
  await Promise.all([use(), use(), use(), use()]);
  expect(most).toBe(1);
});

describe('second review of these fixes', () => {
  it('a file whose name differs only in case has its own local copy', async () => { // Windows and macOS
    put('/srv/README', 'UPPER\n');
    put('/srv/readme', 'lower\n');
    await open('/srv/README');
    workspace.textDocuments = [];
    await open('/srv/readme');
    expect(window.activeTextEditor.document.text).toBe('lower\n');
    expect(warnings()).toEqual([]);
    await ctrlS(window.activeTextEditor.document, 'lower 2\n');
    await tick();
    expect([server['/srv/README'].toString(), server['/srv/readme'].toString()]).toEqual(['UPPER\n', 'lower 2\n']);
    expect(localOf('/srv/readme')).toBe(localOf('/srv/readme')); // the same copy each time
  });

  it('a file whose reported size is not the size of its content is not read on every check', async () => { // a link on FTP, /sys
    const local = await open(A);
    conn.stat.mockImplementation(async (p: string) => ({ ...file(p), size: 11 }));
    await service.refreshSingleFile(local, mapping(local), true);
    conn.readFile.mockClear();
    await service.refreshSingleFile(local, mapping(local), true);
    expect(conn.readFile).not.toHaveBeenCalled();

    put(A, 'a2\n'); // the same reported size, another time
    await service.refreshSingleFile(local, mapping(local), true);
    expect(disk(local)).toBe('a2\n');
  });

  it('Save as root takes the place of an earlier save that still waits for its upload', async () => {
    setMockConfig('sshLite.uploadDebounceMs', 60);
    service.getSudoPassword = async () => 'pw';
    const local = await open(A);
    const doc = openTab(local);
    await ctrlS(doc, 'one\n');
    doc.text = 'one\ntwo\n';
    doc.isDirty = true;
    await service.saveAsRootCommand(conn, mapping(local), doc.text);
    await tick(120);
    expect(server[A].toString()).toBe('one\ntwo\n');
    expect(service.isFileUploading(local)).toBe(false);
  });

  it('when Save as root fails, that earlier save is uploaded after all', async () => {
    setMockConfig('sshLite.uploadDebounceMs', 60);
    service.getSudoPassword = async () => 'pw';
    conn.sudoWriteFile.mockRejectedValue(new Error('disk full'));
    const local = await open(A);
    const doc = openTab(local);
    await ctrlS(doc, 'one\n');
    await service.saveAsRootCommand(conn, mapping(local), 'one\ntwo\n');
    await tick(120);
    expect(server[A].toString()).toBe('one\n');
  });

  it('Save as root does not replace a newer text that was saved while the password was asked', async () => {
    const local = await open(A);
    const doc = openTab(local);
    doc.text = 'one\n';
    service.getSudoPassword = async () => { await ctrlS(doc, 'one\ntwo\n'); await tick(); return 'pw'; };
    await service.saveAsRootCommand(conn, mapping(local), 'one\n');
    expect([server[A].toString(), disk(local)]).toEqual(['one\ntwo\n', 'one\ntwo\n']);
    expect(warnings().join()).toContain('was saved again');
  });

  it('a save that a disconnect stopped is reported after the next connect, and refresh works again', async () => {
    setMockConfig('sshLite.uploadDebounceMs', 60);
    const local = await open(A);
    await ctrlS(openTab(local), 'mine\n');
    service.cleanupConnection(ID);
    expect(service.isFileUploading(local)).toBe(false);
    await tick(120);
    await open(A);
    await service.refreshSingleFile(local, mapping(local), true);
    expect(warnings().join()).toContain('your earlier text');
    expect(server[A].toString()).toBe('a1\n');
  });

  it('the answer to "Permission denied" goes to the connection of that moment', async () => {
    conn.capabilities.supportsSudo = true;
    service.getSudoPassword = async () => 'pw';
    const local = await open(A);
    failUpload = new Error('Permission denied');
    const asked = question(window.showErrorMessage);
    await ctrlS(openTab(local), 'mine\n');
    await tick();
    const sudoWriteFile = jest.fn(async (p: string, b: Buffer) => put(p, b));
    (ConnectionManager.getInstance() as any)._connections.set(ID, { ...conn, sudoWriteFile }); // connected again
    conn.sudoWriteFile.mockRejectedValue(new Error('Not connected'));
    asked.answer('Sudo Once');
    await tick(60);
    expect(sudoWriteFile).toHaveBeenCalledTimes(1);
    expect(server[A].toString()).toBe('mine\n');
  });

  it('plain text is not decoded in every encoding there is', async () => {
    put(LOG, 'line\n'.repeat(1000) + 'é\n');
    const local = await open(LOG);
    failUpload = new Error('Connection lost');
    await ctrlS(openTab(local), 'mine\n' + server[LOG]);
    await tick();
    append(LOG, 'line\n');
    const decode = jest.spyOn(TextDecoder.prototype, 'decode');
    await service.refreshSingleFile(local, mapping(local), true);
    expect(decode.mock.calls.length).toBeLessThanOrEqual(2);
    expect(disk(local)).toMatch(/^mine/);
  });

  it('a click on an SVG image does not bring back the text from before a save', async () => {
    put('/srv/logo.svg', '<svg/>');
    const local = await open('/srv/logo.svg');
    const read = hold(conn.readFile);
    const clicked = open('/srv/logo.svg');
    await tick();
    await ctrlS(tab(local, '<svg/>'), '<svg>mine</svg>');
    await tick();
    read.release();
    await clicked;
    expect([server['/srv/logo.svg'].toString(), disk(local)]).toEqual(['<svg>mine</svg>', '<svg>mine</svg>']);
  });

  it('other line endings that could not be uploaded are not taken for uploaded', async () => {
    put(A, 'a\r\nb\r\n');
    const local = await open(A);
    failUpload = new Error('Connection lost');
    await ctrlS(openTab(local), 'a\nb\n');
    await tick();
    workspace.textDocuments = [];
    failUpload = undefined;
    await open(A);
    expect(disk(local)).toBe('a\nb\n');
    expect(service.isFileUploadFailed(local)).toBe(true);
    expect(warnings().join()).toContain('your earlier text');
  });
});

describe('third review of these fixes', () => {
  it('of two "Save as root" in a row, the first failing, the later text stays on the server', async () => {
    setMockConfig('sshLite.uploadDebounceMs', 60);
    service.getSudoPassword = async () => 'pw';
    const local = await open(A);
    const doc = openTab(local);
    await ctrlS(doc, 'one\n');
    conn.sudoWriteFile.mockRejectedValueOnce(new Error('disk full'));
    await Promise.all([
      service.saveAsRootCommand(conn, mapping(local), 'one\ntwo\n'),
      service.saveAsRootCommand(conn, mapping(local), 'one\ntwo\nthree\n'),
    ]);
    await tick(120);
    expect(server[A].toString()).toBe('one\ntwo\nthree\n');
    expect(service.isFileUploading(local)).toBe(false);
  });

  it('of two "Save as root" that both fail, the save before them is uploaded once', async () => {
    setMockConfig('sshLite.uploadDebounceMs', 60);
    service.getSudoPassword = async () => 'pw';
    const local = await open(A);
    await ctrlS(openTab(local), 'one\n');
    conn.sudoWriteFile.mockRejectedValue(new Error('disk full'));
    await Promise.all([
      service.saveAsRootCommand(conn, mapping(local), 'one\ntwo\n'),
      service.saveAsRootCommand(conn, mapping(local), 'one\ntwo\nthree\n'),
    ]);
    await tick(120);
    expect(server[A].toString()).toBe('one\n');
    expect(conn.writeFile).toHaveBeenCalledTimes(1);
  });

  it.each(['upload', 'Save as root'])('a file that goes back to an older version after an %s is shown', async (how) => {
    service.getSudoPassword = async () => 'pw';
    put(A, 'one\n');
    const time = file(A).modifiedTime;
    const local = await open(A);
    conn.stat.mockImplementation(async (p: string) => ({ ...file(p), modifiedTime: time })); // as after cp -p
    put(A, 'one 1\n');
    mapping(local).lastRemoteModTime = 1;
    await service.refreshSingleFile(local, mapping(local), true);
    expect(disk(local)).toBe('one 1\n');
    const doc = openTab(local);
    if (how === 'upload') { await ctrlS(doc, 'one two\n'); } else { await service.saveAsRootCommand(conn, mapping(local), 'one two\n'); }
    await tick(60);
    expect(server[A].toString()).toBe('one two\n');
    put(A, 'one 1\n');
    await service.refreshSingleFile(local, mapping(local), true);
    expect(disk(local)).toBe('one 1\n');
  });

  it('an edit that did not reach the server is offered again when its local copy has another name', async () => {
    put('/srv/README', 'UPPER\n');
    put('/srv/readme', 'lower\n');
    await open('/srv/README');
    workspace.textDocuments = [];
    const local = await open('/srv/readme');
    failUpload = new Error('Connection lost');
    await ctrlS(tab(local), 'mine\n');
    await tick(60);
    failUpload = undefined;
    workspace.textDocuments = [];
    service.cleanupConnection(ID);
    await open('/srv/readme');
    expect(window.activeTextEditor.document.text).toBe('mine\n');
    expect(warnings().join()).toContain('your earlier text');
  });

  it('the same after the file was renamed', async () => {
    const local = await open(A);
    failUpload = new Error('Connection lost');
    await ctrlS(tab(local), 'mine\n');
    await tick(60);
    failUpload = undefined;
    const renamed = A + '2';
    put(renamed, server[A].toString());
    delete server[A];
    service.saveFileMetadata(local, renamed, ID);
    service.fileMappings.delete(local);
    workspace.textDocuments = [];
    await open(renamed);
    expect(window.activeTextEditor.document.text).toBe('mine\n');
    expect(warnings().join()).toContain('your earlier text');
  });

  it('"Sudo All" turns Sudo Mode on for the connection of that moment', async () => {
    conn.capabilities.supportsSudo = true;
    service.getSudoPassword = async () => 'pw';
    const local = await open(A);
    failUpload = new Error('Permission denied');
    const asked = question(window.showErrorMessage);
    await ctrlS(openTab(local), 'mine\n');
    await tick();
    conn.enableSudoMode = jest.fn();
    const current = { ...conn, enableSudoMode: jest.fn(), sudoWriteFile: jest.fn(async (p: string, b: Buffer) => put(p, b)) };
    (ConnectionManager.getInstance() as any)._connections.set(ID, current); // connected again
    asked.answer('Sudo All');
    await tick(60);
    expect(current.enableSudoMode).toHaveBeenCalledWith('pw');
    expect(conn.enableSudoMode).not.toHaveBeenCalled();
  });
});

describe('fourth review of these fixes', () => {
  const NEWER = 'newer server text\n';
  /** A file only root may read, with Sudo Mode on. With `folder` its folder is closed as well. */
  function rootOnly(folder = false): void {
    const denied = async (): Promise<never> => { throw new Error('Failed to read file: Permission denied'); };
    conn.capabilities.supportsSudo = true;
    conn.sudoMode = true;
    conn.sudoPassword = 'pw';
    conn.readFile.mockImplementation(denied);
    conn.readFileTail.mockImplementation(denied);
    if (folder) { conn.stat.mockImplementation(denied); }
    conn.sudoReadFile = jest.fn(async (p: string, _pw: string, _as?: string, offset = 0) => Buffer.from(server[p].subarray(offset)));
    conn.sudoStat = jest.fn(async (p: string) => ({ size: server[p].length, modifiedTime: changed[p] }));
    conn.sudoExec = conn.exec;
  }

  it.each([['that only root may read', false], ['in a folder that only root may read', true]])(
    'a file %s is refreshed', async (_name, folder) => {
      rootOnly(folder);
      const local = await open(A);
      put(A, NEWER);
      await service.refreshSingleFile(local, mapping(local), true);
      expect(openTab(local).text).toBe(NEWER);
    });

  it.each([['that only root may read', false], ['in a folder that only root may read', true]])(
    'the open tab of a file %s shows the server version after a reconnect, so that a save does not replace it', async (_name, folder) => {
      rootOnly(folder);
      const local = await open(A);
      const doc = openTab(local);
      service.cleanupConnection(ID);
      put(A, NEWER);
      await open(A);
      await ctrlS(doc, `${doc.text}mine\n`);
      await service.flushPendingUpload(local);
      await tick(50);
      expect(server[A].toString()).toBe(`${NEWER}mine\n`);
    });

  it('a file that only root may read is not read through sudo every second', async () => {
    rootOnly(true);
    const local = await open(A);
    conn.sudoStat.mockClear();
    for (let i = 0; i < 5; i++) { await service.refreshSingleFile(local, mapping(local), true); }
    expect(conn.sudoStat.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('of a growing log that only root may read, only the end is read', async () => {
    rootOnly();
    put(LOG, 'x'.repeat(600 * 1024));
    const local = await open(LOG);
    append(LOG, 'end\n');
    conn.sudoReadFile.mockClear();
    await service.refreshSingleFile(local, mapping(local), true);
    expect(openTab(local).text.endsWith('xend\n')).toBe(true);
    expect(conn.sudoReadFile.mock.calls.map((c: unknown[]) => c[3])).toEqual([600 * 1024]);
  });

  it('a file whose "Save as root" fails can be closed and opened again meanwhile', async () => {
    conn.capabilities.supportsSudo = true;
    const local = await open(A);
    let fail!: () => void;
    conn.sudoWriteFile = jest.fn(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('incorrect password')); }));
    const saving = service.saveAsRootCommand(conn, mapping(local), 'x\n');
    await tick();
    workspace.textDocuments = [];
    const reopened = service.openRemoteFile(conn, file(A));
    await tick();
    fail();
    await saving;
    await expect(reopened).resolves.toBeUndefined();
  });

  it('closing the tab while an upload fails leaves no unhandled rejection', async () => {
    const local = await open(A);
    let closed!: (doc: Doc) => void;
    const subscribe = jest.spyOn(workspace, 'onDidCloseTextDocument').mockImplementation((listener: any) => { closed = listener; });
    service.setupOpenFilesTracker();
    subscribe.mockRestore();
    const upload = { catch: jest.fn() };
    const flush = jest.spyOn(service, 'flushPendingUpload').mockReturnValue(upload as any);
    closed(openTab(local));
    flush.mockRestore();
    expect(upload.catch).toHaveBeenCalledTimes(1);
  });

  it('a file whose kept local copy was deleted by hand is refreshed again after it was opened', async () => {
    const local = await open(A);
    failUpload = new Error('No space left on device');
    await ctrlS(openTab(local), 'mine\n');
    await tick(700);
    failUpload = undefined;
    workspace.textDocuments = [];
    fs.unlinkSync(local);
    await open(A);
    put(A, NEWER);
    await service.refreshSingleFile(local, mapping(local), true);
    expect(openTab(local).text).toBe(NEWER);
  });

  it('"Load Server Version" uses the connection of that moment', async () => {
    const local = await open(A);
    failUpload = new Error('No space left on device');
    await ctrlS(openTab(local), 'mine\n');
    await tick(700);
    put(A, NEWER);
    const notice = question(window.showWarningMessage);
    await service.refreshSingleFile(local, mapping(local), true);
    const next = { ...conn, readFile: jest.fn(async (p: string) => Buffer.from(server[p])) };
    (ConnectionManager.getInstance() as any)._connections.set(ID, next);
    conn.readFile.mockImplementation(async () => { throw new Error('Not connected'); });
    notice.answer('Load Server Version (lose changes)');
    await tick(50);
    expect(openTab(local).text).toBe(NEWER);
  });
});

describe('a file that is not UTF-8', () => {
  // "é" is one byte here. The editor shows a replacement character for it, and would save that one.
  const LATIN1 = Buffer.from('name=caf\u00e9\nport=1\n', 'latin1');
  const TEXT = '/srv/latin1.txt';
  const UPLOAD = 'Upload Anyway';
  const asked = (): unknown[][] => window.showWarningMessage.mock.calls.filter((c: any[]) => /is not UTF-8/.test(c[0]));

  beforeEach(() => put(TEXT, LATIN1));

  it('is not written to the server when the question is not answered with "Upload Anyway"', async () => {
    const doc = openTab(await open(TEXT));
    await ctrlS(doc, doc.text.replace('port=1', 'port=2'));
    await tick(60);

    expect(server[TEXT]).toEqual(LATIN1);
    expect(asked()).toHaveLength(1);
    expect(asked()[0].slice(1)).toEqual([expect.objectContaining({ modal: true }), UPLOAD]); // "Cancel" is there by itself
    // Not uploaded, and it shows; the changes stay here
    expect(service.isFileUploadFailed(doc.uri.fsPath)).toBe(true);
    expect(disk(doc.uri.fsPath)).toContain('port=2');
    await service.refreshSingleFile(doc.uri.fsPath, mapping(doc.uri.fsPath), true);
    expect(doc.text).toContain('port=2');
  });

  it('is written after "Upload Anyway"; the next save asks nothing, as the file is UTF-8 now', async () => {
    const doc = openTab(await open(TEXT));
    window.showWarningMessage.mockResolvedValueOnce(UPLOAD);
    await ctrlS(doc, 'port=2\n');
    await tick(60);
    expect(server[TEXT].toString()).toBe('port=2\n');
    // A "Revert" to the text of the editor would write the replacement characters
    expect(service.getBackupHistory(ID, TEXT)).toEqual([]);

    await ctrlS(doc, 'port=3\n');
    await tick(60);
    expect(server[TEXT].toString()).toBe('port=3\n');
    expect(asked()).toHaveLength(1);
  });

  it('asks also in UTF-16, and for "Save as root"', async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('port=1\n', 'utf16le')]);
    put(TEXT, utf16);
    const local = await download(TEXT);
    const doc = tab(local, 'port=1\n');
    await ctrlS(doc, 'port=2\n');
    await tick(60);
    expect(server[TEXT]).toEqual(utf16);

    await service.saveAsRootCommand(conn, mapping(local), 'port=2\n');
    expect(server[TEXT]).toEqual(utf16);
    expect(asked()).toHaveLength(2);
  });

  it('asks also when the text of the server was not read since the reconnect', async () => {
    const doc = openTab(await open(TEXT));
    mapping(doc.uri.fsPath).originalContent = undefined;
    await ctrlS(doc, 'port=2\n');
    await tick(60);
    expect(server[TEXT]).toEqual(LATIN1);
  });

  it('asks also when only root may read it: "Permission denied", then "Save with sudo"', async () => {
    const doc = openTab(await open(TEXT));
    mapping(doc.uri.fsPath).originalContent = undefined; // reconnected, and Sudo Mode is off again
    conn.capabilities.supportsSudo = true;
    conn.readFile.mockRejectedValue(new Error('Permission denied'));
    conn.sudoReadFile = jest.fn(async () => Buffer.from(server[TEXT]));
    conn.enableSudoMode = jest.fn();
    failUpload = new Error('Permission denied');
    service.promptSudoAction = jest.fn(async () => 'once');
    await ctrlS(doc, 'port=2\n');
    await tick(80);
    expect(service.promptSudoAction).toHaveBeenCalledTimes(1);
    expect(asked()).toHaveLength(1);
    expect(server[TEXT]).toEqual(LATIN1);
  });

  it('nothing changes for UTF-8: no question and no extra read, also with a real replacement character in it', async () => {
    put(A, 'caf\u00e9 \u4f60\n');
    const doc = openTab(await open(A));
    conn.readFile.mockClear();
    await ctrlS(doc, 'caf\u00e9 \u4f60 2\n');
    await tick(60);
    expect(conn.readFile).not.toHaveBeenCalled();
    await ctrlS(doc, 'broken long ago: \uFFFD\n');
    await tick(60);
    await ctrlS(doc, 'broken long ago: \uFFFD!\n');
    await tick(60);
    expect(server[A].toString()).toBe('broken long ago: \uFFFD!\n');
    expect(asked()).toEqual([]);
  });

  it('a UTF-8 byte order mark, which the editor does not count as text, stays', async () => {
    const BOM = '\uFEFF';
    put(TEXT, `${BOM}a=1\n`);
    const local = await download(TEXT);
    const doc = tab(local, 'a=1\n');
    doc.save = async () => { fs.writeFileSync(local, BOM + doc.text); return true; };
    await ctrlS(doc, 'a=2\n');
    await tick(60);
    expect(server[TEXT].toString()).toBe(`${BOM}a=2\n`);
    await service.saveAsRootCommand(conn, mapping(local), 'a=3\n');
    expect(server[TEXT].toString()).toBe(`${BOM}a=3\n`);
    expect(asked()).toEqual([]);
  });
});

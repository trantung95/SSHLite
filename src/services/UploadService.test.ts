import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { UploadCancelledError } from '../connection/sftpUpload';
import { ConnectionState } from '../types';
import { localFolder, localUri, useRealFiles } from '../__mocks__/realFiles';
import { ActivityService } from './ActivityService';
import { AuditService } from './AuditService';
import { UploadService } from './UploadService';

const window = vscode.window as any;

/** A server that keeps its files in memory: path to content, null for a folder. */
class FakeServer {
  readonly id = 'box:22:joe';
  readonly host = { name: 'Box', host: 'box', port: 22, username: 'joe' };
  state = ConnectionState.Connected;
  isWindowsServer = false;
  capabilities = { type: 'ssh', supportsExec: true };
  files = new Map<string, string | null>([['/data', null]]);
  /** Paths that refuse to be written. */
  refused = new Map<string, string>();
  running = 0;
  mostAtOnce = 0;
  onUpload: (remotePath: string) => void = () => undefined;

  listFiles = async (folder: string) => {
    if (this.files.get(folder) !== null) { throw new Error('No such file'); }
    return [...this.files].filter(([p]) => p !== folder && path.posix.dirname(p) === folder)
      .map(([p, content]) => ({ name: path.posix.basename(p), path: p, isDirectory: content === null, size: 0, modifiedTime: 0 }));
  };
  stat = async (p: string) => {
    if (!this.files.has(p)) { throw new Error('No such file'); }
    return { isDirectory: this.files.get(p) === null };
  };
  mkdir = async (p: string) => {
    if (this.refused.has(p)) { throw new Error(this.refused.get(p)); }
    if (this.files.has(p) || this.files.get(path.posix.dirname(p)) !== null) { throw new Error('Failure'); }
    this.files.set(p, null);
  };
  uploadFile = async (p: string, source: () => AsyncIterable<Buffer>, options: any) => {
    this.mostAtOnce = Math.max(this.mostAtOnce, ++this.running);
    try {
      this.onUpload(p);
      if (options.isCancelled()) { throw new UploadCancelledError(); }
      if (this.refused.has(p)) { throw new Error(this.refused.get(p)); }
      if (this.files.has(p) && !options.overwrite) { throw new Error('exists'); }
      const pieces: Buffer[] = [];
      for await (const piece of source()) { pieces.push(piece); }
      if (this.files.get(path.posix.dirname(p)) !== null) { throw new Error('No such file'); }
      this.files.set(p, Buffer.concat(pieces).toString());
      options.onProgress(1);
    } finally {
      this.running--;
    }
  };
  /** Paths below /data, folders with "/" at the end. */
  tree(): string[] {
    return [...this.files].filter(([p]) => p !== '/data').map(([p, c]) => p.slice(6) + (c === null ? '/' : '')).sort();
  }
}

let server: FakeServer;
let folders: string[];
let audited: any[];

const uri = (...parts: string[]) => ({ uri: localUri(path.join(...parts)) });
const upload = (...items: any[]) => UploadService.getInstance().upload(server as any, '/data', items);
const make = (files: Record<string, string | Buffer>): string => {
  const folder = localFolder(files);
  folders.push(folder);
  return folder;
};
const answer = (text: string | undefined) => window.showWarningMessage.mockResolvedValue(text);
const ending = (): string => [window.showInformationMessage, window.showErrorMessage, window.setStatusBarMessage]
  .flatMap((m: jest.Mock) => m.mock.calls.map(([text]) => text)).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  useRealFiles();
  server = new FakeServer();
  folders = [];
  audited = [];
  jest.spyOn(AuditService.getInstance(), 'log').mockImplementation((entry) => void audited.push(entry));
  answer(undefined);
  window.showErrorMessage.mockResolvedValue(undefined);
});
afterEach(() => folders.forEach((folder) => fs.rmSync(folder, { recursive: true, force: true })));

describe('upload', () => {
  it('several files, with their names as they are', async () => {
    const local = make({ 'a b.txt': '1', 'Tệp $(x).txt': '2', '-rf': '3', 'a%20b.txt': '4', '.hidden': '5' });
    await upload(...fs.readdirSync(local).map((name) => uri(local, name)));
    expect(server.tree()).toEqual(['-rf', '.hidden', 'Tệp $(x).txt', 'a b.txt', 'a%20b.txt'].sort());
    expect(server.files.get('/data/a%20b.txt')).toBe('4');
    expect(ending()).toBe('5 files uploaded.');
    expect(audited.map((a) => a.success)).toEqual([true, true, true, true, true]);
  });

  it('a folder with everything in it: hidden files, empty folders, deep folders', async () => {
    const local = make({ 'site/.env': 'x', 'site/empty/': '', 'site/a/b/c.txt': 'deep', 'site/index.html': 'i' });
    const changed = await upload(uri(local, 'site'));
    expect(server.tree()).toEqual(['site/', 'site/.env', 'site/a/', 'site/a/b/', 'site/a/b/c.txt', 'site/empty/', 'site/index.html']);
    expect(changed).toEqual(['/data']);
  });

  it('an empty folder alone', async () => {
    const local = make({ 'empty/': '' });
    await upload(uri(local, 'empty'));
    expect(server.tree()).toEqual(['empty/']);
    expect(ending()).toContain('1 folder created');
  });

  it('a file that exists only in memory', async () => {
    await upload({ name: 'pasted.png', content: Buffer.from('bytes') });
    expect(server.files.get('/data/pasted.png')).toBe('bytes');
  });

  it('a file over the limit for reading at once arrives complete', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024, 'abcdefg');
    const local = make({ 'big.bin': big });
    await upload(uri(local, 'big.bin'));
    expect(server.files.get('/data/big.bin') === big.toString()).toBe(true);
  });

  it('follows a link to a folder, but not into itself', async () => {
    const local = make({ 'site/a.txt': 'a', 'other/b.txt': 'b' });
    fs.symlinkSync(path.join(local, 'other'), path.join(local, 'site', 'other'), 'junction');
    fs.symlinkSync(path.join(local, 'site'), path.join(local, 'site', 'loop'), 'junction');
    await upload(uri(local, 'site'));
    expect(server.tree()).toEqual(['site/', 'site/a.txt', 'site/other/', 'site/other/b.txt']);
    expect(ending()).toMatch(/2 files uploaded, 1 failed.*site\/loop \(it is a link to a folder it is in\)/);
  });

  it('names a broken link and uploads the rest', async () => {
    const local = make({ 'site/a.txt': 'a', 'gone/': '' });
    fs.symlinkSync(path.join(local, 'gone'), path.join(local, 'site', 'broken'), 'junction');
    fs.rmdirSync(path.join(local, 'gone'));
    await upload(uri(local, 'site'));
    expect(server.tree()).toEqual(['site/', 'site/a.txt']);
    expect(ending()).toContain('site/broken (it is a link to something that is missing)');
  });

  it('sends a few files at a time over SSH and one at a time over FTP', async () => {
    const local = make(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`d/${i}`, 'x'])));
    await upload(uri(local, 'd'));
    expect(server.mostAtOnce).toBe(4);

    server = new FakeServer();
    server.capabilities = { type: 'ftp', supportsExec: false };
    await upload(uri(local, 'd'));
    expect(server.mostAtOnce).toBe(1);
    expect(server.tree()).toHaveLength(31);
  });
});

describe('when something exists already', () => {
  let local: string;
  beforeEach(() => {
    local = make({ 'site/a.txt': 'new', 'site/b.txt': 'new', 'site/sub/c.txt': 'new' });
    server.files.set('/data/site', null).set('/data/site/a.txt', 'old').set('/data/site/own.txt', 'old')
      .set('/data/site/sub', null).set('/data/site/sub/c.txt', 'old');
  });

  it('asks once and replaces on "Overwrite All"; the folder merges', async () => {
    answer('Overwrite All');
    const changed = await upload(uri(local, 'site'));
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
    const [message, options, ...buttons] = window.showWarningMessage.mock.calls[0];
    expect(message).toBe('2 of 3 files already exist on Box.');
    expect(options).toMatchObject({ modal: true });
    expect(options.detail).toContain('site/a.txt, site/sub/c.txt');
    expect(buttons).toEqual(['Overwrite All', 'Skip Existing']);
    expect(server.files.get('/data/site/a.txt')).toBe('new');
    expect(server.files.get('/data/site/sub/c.txt')).toBe('new');
    expect(server.files.get('/data/site/own.txt')).toBe('old');
    expect(changed).toEqual(['/data', '/data/site', '/data/site/sub']);
    expect(ending()).toBe('3 files uploaded.');
  });

  it('leaves existing files alone on "Skip Existing"', async () => {
    answer('Skip Existing');
    await upload(uri(local, 'site'));
    expect(server.files.get('/data/site/a.txt')).toBe('old');
    expect(server.files.get('/data/site/b.txt')).toBe('new');
    expect(ending()).toBe('1 file uploaded, 2 skipped.');
  });

  it('uploads nothing on Cancel', async () => {
    const before = server.tree();
    await upload(uri(local, 'site'));
    expect(server.tree()).toEqual(before);
    expect(server.files.get('/data/site/a.txt')).toBe('old');
  });

  it('says so when everything was skipped', async () => {
    answer('Skip Existing');
    server.files.set('/data/a.txt', 'old');
    await upload(uri(local, 'site', 'a.txt'));
    expect(server.files.get('/data/a.txt')).toBe('old');
    expect(ending()).toBe('0 files uploaded, 1 skipped.');
  });

  it('never puts a file over a folder or a folder over a file', async () => {
    server.files.set('/data/site/b.txt', null).delete('/data/site/sub/c.txt');
    server.files.set('/data/site/sub', 'a file');
    answer('Overwrite All');
    await upload(uri(local, 'site'));
    expect(server.files.get('/data/site/b.txt')).toBeNull();
    expect(server.files.get('/data/site/sub')).toBe('a file');
    expect(ending()).toMatch(/^1 file uploaded, 3 failed\. Not uploaded: site\/b\.txt, site\/sub, site\/sub\/c\.txt$/m);
  });

  it('a file that appeared after the question is not replaced', async () => {
    server.onUpload = (p) => { if (p.endsWith('b.txt')) { server.files.set(p, 'of somebody else'); } };
    answer('Overwrite All');
    await upload(uri(local, 'site'));
    expect(server.files.get('/data/site/b.txt')).toBe('of somebody else');
    expect(ending()).toContain('site/b.txt');
  });
});

describe('failures', () => {
  it('names and reasons make no links, neither at the end nor on the way', async () => {
    const local = make({ '[Fix](command) 1.txt': '' });
    server.refused.set('/data/[Fix](command) 1.txt', '[Why](command:y)');
    const messages: string[] = [];
    const progress = async (options: any, task: any) => {
      messages.push(options.title);
      return task({ report: ({ message }: any) => messages.push(message ?? '') }, { isCancellationRequested: false, onCancellationRequested: () => undefined });
    };
    window.withProgress.mockImplementationOnce(progress).mockImplementationOnce(progress);
    await upload(uri(local, '[Fix](command) 1.txt'));
    expect(ending()).toBe('0 files uploaded, 1 failed. Not uploaded: [Fix] (command) 1.txt ([Why] (command:y))');
    expect(messages).toEqual(expect.arrayContaining(['Uploading [Fix] (command) 1.txt to Box', '1 of 1: [Fix] (command) 1.txt']));
    expect(messages.join('\n')).not.toContain('](');
  });

  it('one failed file does not stop the rest, and the list names each with its reason', async () => {
    const local = make({ 'd/1': '', 'd/2': '', 'd/3': '', 'd/4': '' });
    server.refused.set('/data/d/2', 'Permission denied').set('/data/d/3', 'Disk full');
    window.showErrorMessage.mockResolvedValue('Show List');
    await upload(uri(local, 'd'));
    expect(server.tree()).toEqual(['d/', 'd/1', 'd/4']);
    expect(ending()).toContain('2 files uploaded, 2 failed. Not uploaded: d/2, d/3');
    await new Promise((r) => setImmediate(r));
    const { content } = (vscode.workspace.openTextDocument as jest.Mock).mock.calls[0][0];
    expect(content).toContain('d/2\n    Permission denied');
    expect(content).toContain('d/3\n    Disk full');
    expect(audited).toEqual([expect.objectContaining({ remotePath: '/data/d', success: false, error: '2 of 4 files not uploaded: d/2, d/3' })]);
  });

  it.each([
    ['gets shorter', 9 * 1024 * 1024, (file: string) => fs.truncateSync(file, 2 * 1024 * 1024)],
    ['gets longer', 9 * 1024 * 1024, (file: string) => fs.appendFileSync(file, 'more')],
    ['gets other content of the same length', 5, (file: string) => { fs.writeFileSync(file, 'other'); fs.utimesSync(file, 1, 1); }],
    ['is deleted', 5, (file: string) => fs.unlinkSync(file)],
  ])('a local file that %s while it is read has failed, and the old one stays', async (_what, size, change) => {
    const local = make({ 'app.log': Buffer.alloc(size, 'x'), 'b.txt': 'b' });
    server.files.set('/data/app.log', 'old');
    answer('Overwrite All');
    const send = server.uploadFile;
    server.uploadFile = (p, source, options) => send(p, async function* () {
      let first = p.endsWith('app.log');
      for await (const piece of source()) {
        if (first) { change(path.join(local, 'app.log')); first = false; }
        yield piece;
      }
    }, options);
    await upload(uri(local, 'app.log'), uri(local, 'b.txt'));
    expect(server.tree()).toEqual(['app.log', 'b.txt']);
    expect(server.files.get('/data/app.log')).toBe('old');
    expect(ending()).toBe('1 file uploaded, 1 failed. Not uploaded: app.log (the file on this computer changed while it was read)');
  });

  it('names an old version that is still on the server; the upload has succeeded', async () => {
    const local = make({ 'a': 'new' });
    server.files.set('/data/a', 'old');
    answer('Overwrite All');
    const send = server.uploadFile;
    server.uploadFile = async (p, source, options) => { await send(p, source, options); options.onOldFileLeft('/data/.sshlite-upload-1'); };
    await upload(uri(local, 'a'));
    expect(ending()).toBe('$(check) 1 file uploaded.');
    expect(window.showWarningMessage).toHaveBeenLastCalledWith(
      'The old version of a replaced file could not be deleted from Box. You can delete it: /data/.sshlite-upload-1');
  });

  it('files that would lose something as a new file are written in place: one question to the server for all', async () => {
    const local = make({ 'a': '1', 'b': '2', 'c': '3', 'new': '4' });
    for (const name of ['a', 'b', 'c']) { server.files.set(`/data/${name}`, 'old'); }
    answer('Overwrite All');
    const asked: string[] = [];
    (server as any).exec = async (command: string) => { asked.push(command); return 'Welcome!\nSSHLITE_OUTPUT_START\n2\n'; };
    const inPlace: string[] = [];
    const send = server.uploadFile;
    server.uploadFile = async (p, source, options) => { if (options.inPlace) { inPlace.push(p); } await send(p, source, options); };
    await upload(...['a', 'b', 'c', 'new'].map((name) => uri(local, name)));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("'/data/a' '/data/b' '/data/c'");
    expect(asked[0]).not.toContain('/data/new');
    expect(inPlace).toEqual(['/data/b']);
  });

  it('without a shell on the server, files are replaced as before', async () => {
    const local = make({ 'a': 'new' });
    server.files.set('/data/a', 'old');
    answer('Overwrite All');
    (server as any).exec = async () => { throw new Error('This service allows sftp connections only.'); };
    await upload(uri(local, 'a'));
    expect(server.files.get('/data/a')).toBe('new');
    expect(ending()).toBe('$(check) 1 file uploaded.');
  });

  it('a folder over a link that FTP does not see through: the message fits', async () => {
    const local = make({ 'site/a': '1' });
    server.files.set('/data/site', 'link to a folder');
    await upload(uri(local, 'site'));
    expect(ending()).toContain('Not uploaded: site, site/a');
    window.showErrorMessage.mockClear();
    const empty = make({ 'site/': '' });
    await upload(uri(empty, 'site'));
    expect(ending()).toContain('site (a file or a link with this name exists on the server)');
  });

  it('says which replaced files more people can read now', async () => {
    const local = make({ 'key': 'new' });
    server.files.set('/data/key', 'old');
    answer('Overwrite All');
    const send = server.uploadFile;
    server.uploadFile = async (p, source, options) => { await send(p, source, options); options.onModeNotKept('600'); };
    await upload(uri(local, 'key'));
    expect(window.showWarningMessage).toHaveBeenLastCalledWith(
      'Box could not keep the permissions of replaced files. More people may now be able to read or change: key (was 600)');
  });

  it('a folder that cannot be created: the files in it are named, the rest is uploaded', async () => {
    const local = make({ 'd/no/x/1': '', 'd/2': '' });
    server.refused.set('/data/d/no', 'Permission denied');
    await upload(uri(local, 'd'));
    expect(server.tree()).toEqual(['d/', 'd/2']);
    expect(ending()).toMatch(/1 file uploaded, 2 failed.*d\/no, d\/no\/x\/1/);
  });

  it('a name the server cannot store is reported', async () => {
    server.isWindowsServer = true;
    await upload({ name: 'a:b', content: Buffer.from('') }, { name: 'ok', content: Buffer.from('') });
    expect(server.tree()).toEqual(['ok']);
    expect(ending()).toContain('a:b (Windows does not allow : in a name)');
  });

  it('a file on a Windows server keeps the letters of its name', async () => {
    server.isWindowsServer = true;
    server.files.set('/data/README.md', 'old');
    answer('Overwrite All');
    await upload({ name: 'readme.md', content: Buffer.from('new') });
    expect([server.tree(), server.files.get('/data/README.md')]).toEqual([['README.md'], 'new']);
  });

  it('two items with one name: the second does not replace the first', async () => {
    const local = make({ 'x/same.txt': 'first', 'y/same.txt': 'second' });
    await upload(uri(local, 'x', 'same.txt'), uri(local, 'y', 'same.txt'));
    expect(server.files.get('/data/same.txt')).toBe('first');
    expect(ending()).toContain('same.txt (another item of this upload has the same name on the server)');
  });

  it('stops when the connection is lost and says how much is missing', async () => {
    const local = make(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`d/${String(i).padStart(2, '0')}`, 'x'])));
    server.onUpload = (p) => {
      if (p.endsWith('/06')) { server.state = ConnectionState.Disconnected; server.refused.set(p, 'Not connected'); }
    };
    await upload(uri(local, 'd'));
    const uploaded = server.tree().length - 1;
    expect(uploaded).toBeLessThan(10);
    expect(ending()).toContain(`Connection lost during the upload. ${uploaded} files uploaded, 1 failed, ${19 - uploaded} not uploaded.`);
  });
});

describe('Cancel', () => {
  it('during the upload: files under way and later ones are not uploaded, and the message counts them', async () => {
    const local = make(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`d/${String(i).padStart(2, '0')}`, 'x'])));
    let cancel: () => void = () => undefined;
    window.withProgress.mockImplementation(async (_o: any, task: any) => {
      const source = new vscode.CancellationTokenSource();
      cancel = () => source.cancel();
      return task({ report: () => undefined }, source.token);
    });
    server.onUpload = (p) => { if (p.endsWith('/10')) { cancel(); } };
    await upload(uri(local, 'd'));
    const uploaded = server.tree().length - 1;
    expect(uploaded).toBeLessThan(11);
    expect(ending()).toBe(`Upload cancelled. ${uploaded} files uploaded, ${20 - uploaded} not uploaded.`);
  });

  it('from the Activity view', async () => {
    const local = make({ '1': 'x', '2': 'x', '3': 'x', '4': 'x', '5': 'x', '6': 'x' });
    window.withProgress.mockImplementation(async (_o: any, task: any) =>
      task({ report: () => undefined }, new vscode.CancellationTokenSource().token));
    server.onUpload = () => ActivityService.getInstance().cancelAll();
    await upload(...fs.readdirSync(local).map((name) => uri(local, name)));
    expect(server.tree()).toEqual([]);
    expect(ending()).toContain('Upload cancelled');
  });
});

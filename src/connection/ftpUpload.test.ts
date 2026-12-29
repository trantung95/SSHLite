import * as path from 'path';
import { Readable } from 'stream';
import { FTPError } from '../types';
import { ftpUpload } from './ftpUpload';
import type { UploadOptions } from './sftpUpload';

type Entry = { content: string; mode: string; owner?: string; link?: boolean };
const reply = (code: number, message: string): Error => Object.assign(new Error(`${code} ${message}`), { code });

/** An FTP server with one folder, /d, that replaces a file on rename without a word, as many do. */
class FakeFtp {
  files = new Map<string, Entry>();
  /** What the server answers to SIZE for a file that is there; undefined: its size. */
  sizeError?: Error;
  listError?: Error;
  hidesDotFiles = false;
  hidesEverything = false;
  chmodError?: Error;
  newFileMode = '644';
  /** Answer after the content arrived, for example when the disk is full. */
  afterContent?: Error;
  /** Answer to the creation of a file that is not there. */
  refusesNew?: Error;
  replacesOnRename = true;
  removeError?: Error;
  /** "user group" of new files; undefined: the listing does not show it. */
  newFileOwner?: string;
  stored = 0;
  /** The mode of the file at each moment that content arrived in it. */
  modesWhileStoring: string[] = [];

  size = async (p: string) => {
    if (this.sizeError) { throw this.sizeError; }
    if (!this.files.has(p)) { throw reply(550, 'Could not get file size.'); }
    return this.files.get(p)!.content.length;
  };
  list = async (folder: string) => {
    if (this.listError) { throw this.listError; }
    return [...this.files].filter(([p]) => path.posix.dirname(p) === folder).map(([p, f]) => ({
      name: path.posix.basename(p),
      isSymbolicLink: !!f.link,
      user: f.owner?.split(' ')[0],
      group: f.owner?.split(' ')[1],
      permissions: { user: Number(f.mode[0]), group: Number(f.mode[1]), world: Number(f.mode[2]) },
    })).filter((f) => !this.hidesEverything && !(this.hidesDotFiles && f.name.startsWith('.')));
  };
  uploadFrom = async (stream: Readable, p: string) => {
    if (this.refusesNew && !this.files.has(p)) { throw this.refusesNew; }
    const file: Entry = { mode: this.newFileMode, ...(this.newFileOwner && { owner: this.newFileOwner }), ...this.files.get(p), content: '' };
    this.files.set(p, file);
    for await (const chunk of stream) {
      file.content += chunk;
      this.modesWhileStoring.push(file.mode);
    }
    if (!file.content) { return; }
    this.stored++;
    if (this.afterContent) { throw this.afterContent; }
  };
  send = async (command: string) => {
    if (this.chmodError) { throw this.chmodError; }
    const [, mode, p] = /^SITE CHMOD (\d+) (.*)$/.exec(command)!;
    this.files.get(p)!.mode = mode;
  };
  rename = async (from: string, to: string) => {
    if (!this.replacesOnRename && this.files.has(to)) { throw reply(550, 'File exists'); }
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  };
  remove = async (p: string) => {
    if (this.removeError && this.files.get(p)?.content === 'old') { throw this.removeError; }
    this.files.delete(p);
  };
}

let server: FakeFtp;
let notKept: string[];
const put = (options: Partial<UploadOptions> = {}, target = '/d/a.txt') => ftpUpload(
  // As FTPConnection does: the answer of the server is the cause
  (_label, run) => run(server as any).catch((e) => { throw new FTPError(e.message, e); }), target, async function* () { yield Buffer.from('new'); },
  { overwrite: false, onModeNotKept: (mode) => notKept.push(mode), ...options });
const there = (name = 'a.txt', mode = '644') => server.files.set(`/d/${name}`, { content: 'old', mode });

beforeEach(() => { server = new FakeFtp(); notKept = []; });

describe('a new file never replaces one that nobody asked about', () => {
  it('uploads it when it is not there', async () => {
    await put();
    expect([...server.files]).toEqual([['/d/a.txt', { content: 'new', mode: '644' }]]);
  });

  it.each([
    reply(500, 'Unknown command'), reply(502, 'Command not implemented'),
    reply(550, 'SIZE not allowed in ASCII mode'), new Error('Timeout (control socket)'),
  ])('SIZE fails with "%s": the listing shows the file, so it stays', async (sizeError) => {
    server.sizeError = sizeError;
    there();
    await expect(put()).rejects.toThrow('already exists');
    expect([...server.files]).toEqual([['/d/a.txt', { content: 'old', mode: '644' }]]);
  });

  it('SIZE is unknown and the file is not in the listing: it is uploaded', async () => {
    server.sizeError = reply(502, 'Command not implemented');
    await put();
    expect(server.files.get('/d/a.txt')?.content).toBe('new');
  });

  it('refuses when the listing fails too', async () => {
    server.sizeError = reply(502, 'Command not implemented');
    server.listError = new Error('Connection lost');
    there();
    await expect(put()).rejects.toThrow('Connection lost');
    expect(server.files.get('/d/a.txt')?.content).toBe('old');
  });

  it('refuses when the listing does not show everything', async () => {
    server.sizeError = reply(502, 'Command not implemented');
    server.hidesEverything = true;
    there();
    await expect(put()).rejects.toThrow('does not tell whether "a.txt" exists');
    server.hidesEverything = false;
    server.hidesDotFiles = true;
    there('.env');
    await expect(put({}, '/d/.env')).rejects.toThrow('does not tell whether ".env" exists');
    expect([...server.files.values()].map((f) => f.content)).toEqual(['old', 'old']);
  });
});

describe('an existing file', () => {
  it.each([550, 553])('stays as it is when the server refuses the content with %i, as some do for a full disk', async (code) => {
    there();
    server.afterContent = reply(code, 'Disk full');
    await expect(put({ overwrite: true })).rejects.toThrow('Disk full');
    expect([...server.files]).toEqual([['/d/a.txt', { content: 'old', mode: '644' }]]);
    expect(server.stored).toBe(1);
  });

  it('is written itself when the folder takes no new files', async () => {
    there();
    server.refusesNew = reply(553, 'Could not create file.');
    await put({ overwrite: true });
    expect([...server.files]).toEqual([['/d/a.txt', { content: 'new', mode: '644' }]]);
  });

  it('is written itself when it cannot be renamed', async () => {
    there();
    server.rename = async () => { throw reply(550, 'Permission denied.'); };
    await put({ overwrite: true });
    expect([...server.files]).toEqual([['/d/a.txt', { content: 'new', mode: '644' }]]);
  });

  it('is uploaded once, and named, when the old version cannot be deleted', async () => {
    there();
    server.replacesOnRename = false;
    server.removeError = reply(550, 'Permission denied.');
    const left: string[] = [];
    await put({ overwrite: true, onOldFileLeft: (p) => left.push(p) });
    expect(server.files.get('/d/a.txt')?.content).toBe('new');
    expect(server.stored).toBe(1);
    expect(left).toHaveLength(1);
    expect(server.files.get(left[0])?.content).toBe('old');
  });
});

describe('the mode of a replaced file', () => {
  it('is set before there is content in the new one', async () => {
    there('a.txt', '600');
    await put({ overwrite: true });
    expect(server.modesWhileStoring).toEqual(['600']);
    expect([...server.files]).toEqual([['/d/a.txt', { content: 'new', mode: '600' }]]);
    expect(notKept).toEqual([]);
  });

  it('is reported when the server cannot set it and the new file allows more', async () => {
    there('a.txt', '600');
    server.chmodError = reply(500, 'Unknown SITE command');
    await put({ overwrite: true });
    expect(server.files.get('/d/a.txt')).toEqual({ content: 'new', mode: '644' });
    expect(notKept).toEqual(['600']);
  });

  it('is not reported when the new file allows no more than the old one', async () => {
    there('a.txt', '664');
    server.chmodError = reply(500, 'Unknown SITE command');
    await put({ overwrite: true });
    expect(notKept).toEqual([]);
  });
});

import * as path from 'path';
import { Readable } from 'stream';
import { ftpUpload } from './ftpUpload';
import type { UploadOptions } from './sftpUpload';

type Entry = { content: string; mode: string };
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
      permissions: { user: Number(f.mode[0]), group: Number(f.mode[1]), world: Number(f.mode[2]) },
    })).filter((f) => !this.hidesEverything && !(this.hidesDotFiles && f.name.startsWith('.')));
  };
  uploadFrom = async (stream: Readable, p: string) => {
    const file = { content: '', mode: this.files.get(p)?.mode ?? this.newFileMode };
    this.files.set(p, file);
    for await (const chunk of stream) {
      file.content += chunk;
      this.modesWhileStoring.push(file.mode);
    }
  };
  send = async (command: string) => {
    if (this.chmodError) { throw this.chmodError; }
    const [, mode, p] = /^SITE CHMOD (\d+) (.*)$/.exec(command)!;
    this.files.get(p)!.mode = mode;
  };
  rename = async (from: string, to: string) => {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  };
  remove = async (p: string) => { this.files.delete(p); };
}

let server: FakeFtp;
let notKept: string[];
const put = (options: Partial<UploadOptions> = {}, target = '/d/a.txt') => ftpUpload(
  (_label, run) => run(server as any), target, async function* () { yield Buffer.from('new'); },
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

import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import { sftpSave, sftpUpload, sudoUpload, type UploadOptions } from './sftpUpload';

type Entry = { content: Buffer; uid: number; gid: number; mode: number; link?: string };
const failure = (code: number, message: string): Error => Object.assign(new Error(message), { code });
const missing = () => failure(2, 'No such file');
const denied = () => failure(3, 'Permission denied');

/** The part of an SFTP session that an upload uses, with files in memory. This account is user 1000. */
class FakeSftp extends EventEmitter {
  files = new Map<string, Entry>();
  handles = new Map<string, string>();
  folderClosed = false;
  posixRename = true;
  /** A Windows server refuses to create a file over a hidden one. */
  hidden = false;
  writes = 0;
  failWrite?: Error;
  largestWrite = 0;

  private resolve = (p: string): string => this.files.get(p)?.link ?? p;
  private answer(done: any, error?: Error | null, value?: unknown): void { setImmediate(() => done(error, value)); }
  private stats = (f: Entry) => ({ ...f, size: f.content.length, isFile: () => true, isDirectory: () => false });

  stat(p: string, done: any) { const f = this.files.get(this.resolve(p)); this.answer(done, f ? null : missing(), f && this.stats(f)); }
  lstat(p: string, done: any) { const f = this.files.get(p); this.answer(done, f ? null : missing(), f && this.stats(f)); }
  realpath(p: string, done: any) { this.answer(done, null, this.resolve(p)); }
  open(p: string, flags: string, mode: any, done = mode) {
    const old = this.files.get(p);
    if (flags === 'wx') {
      if (this.folderClosed) { return this.answer(done, denied()); }
      this.files.set(p, { content: Buffer.alloc(0), uid: 1000, gid: 1000, mode: 0o644 });
    } else if (flags === 'w') {
      if (this.hidden && old) { return this.answer(done, denied()); }
      this.files.set(p, { uid: 1000, gid: 1000, mode: 0o644, ...old, content: Buffer.alloc(0) });
    } else if (!old) { return this.answer(done, missing()); }
    const handle = Buffer.from(String(this.handles.size));
    this.handles.set(handle.toString(), p);
    this.answer(done, null, handle);
  }
  private at = (handle: Buffer): Entry => this.files.get(this.handles.get(handle.toString())!)!;
  fstat(h: Buffer, done: any) { this.answer(done, null, this.stats(this.at(h))); }
  fchown(h: Buffer, uid: number, gid: number, done: any) { void h; void uid; void gid; this.answer(done, denied()); }
  fchmod(h: Buffer, mode: number, done: any) { this.at(h).mode = mode; this.answer(done); }
  fsetstat(h: Buffer, attrs: { size: number }, done: any) { const f = this.at(h); f.content = f.content.subarray(0, attrs.size); this.answer(done); }
  write(h: Buffer, data: Buffer, _off: number, length: number, position: number, done: any) {
    this.writes++;
    this.largestWrite = Math.max(this.largestWrite, length);
    if (this.failWrite) { return this.answer(done, this.failWrite); }
    const f = this.at(h);
    const next = Buffer.alloc(Math.max(f.content.length, position + length));
    f.content.copy(next);
    data.copy(next, position);
    f.content = next;
    this.answer(done);
  }
  close(_h: Buffer, done: any) { this.answer(done); }
  unlink(p: string, done: any) { this.answer(done, this.files.delete(p) ? null : missing()); }
  rename(from: string, to: string, done: any) {
    if (this.files.has(to)) { return this.answer(done, failure(4, 'Failure')); }
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
    this.answer(done);
  }
  ext_openssh_rename(from: string, to: string, done: any) {
    if (!this.posixRename) { throw new Error('Server does not support this extended request'); }
    this.files.delete(to);
    this.rename(from, to, done);
  }
}

let sftp: FakeSftp;
const source = (...pieces: string[]) => async function* () { for (const piece of pieces) { yield Buffer.from(piece); } };
const put = (options: Partial<UploadOptions> = {}, pieces = ['new ', 'content'], windows = false) =>
  sftpUpload(sftp as any, '/d/a.txt', source(...pieces), { overwrite: false, ...options }, windows);
const existing = (more: Partial<Entry> = {}) =>
  sftp.files.set('/d/a.txt', { content: Buffer.from('the old content'), uid: 1000, gid: 1000, mode: 0o100640, ...more });
const text = (p = '/d/a.txt') => sftp.files.get(p)?.content.toString();

beforeEach(() => { sftp = new FakeSftp(); });
afterEach(() => { expect([...sftp.files.keys()].filter((name) => name.includes('.sshlite-upload-'))).toEqual([]); });

it('puts a new file in place', async () => {
  const progress: number[] = [];
  await put({ onProgress: (n) => progress.push(n) });
  expect(text()).toBe('new content');
  expect(progress).toEqual([4, 7]);
});

it('replaces a file only when that was agreed, and keeps its mode with set user', async () => {
  existing({ mode: 0o104750 });
  await expect(put()).rejects.toThrow('already exists');
  expect(text()).toBe('the old content');
  await put({ overwrite: true });
  expect(text()).toBe('new content');
  expect(sftp.files.get('/d/a.txt')!.mode).toBe(0o4750);
});

it('a file created by someone else meanwhile stays', async () => {
  const late = async function* () { yield Buffer.from('mine'); existing({ content: Buffer.from('theirs') }); };
  await expect(sftpUpload(sftp as any, '/d/a.txt', late, { overwrite: false })).rejects.toThrow('already exists');
  expect(text()).toBe('theirs');
});

it.each([true, false])('keeps the old file when it is cancelled or fails halfway (server with posix-rename: %s)', async (posixRename) => {
  sftp.posixRename = posixRename;
  existing();
  await expect(put({ overwrite: true, isCancelled: () => sftp.writes > 0 })).rejects.toThrow('cancelled');
  expect(text()).toBe('the old content');
  sftp.failWrite = failure(4, 'Failure');
  await expect(put({ overwrite: true })).rejects.toThrow('Its disk may be full');
  expect(text()).toBe('the old content');
  sftp.failWrite = undefined;
  await put({ overwrite: true });
  expect(text()).toBe('new content');
});

it('writes into the file itself when it belongs to someone else, or the folder takes no new files', async () => {
  existing({ uid: 0 });
  await put({ overwrite: true });
  expect(text()).toBe('new content');
  expect(sftp.files.get('/d/a.txt')!.uid).toBe(0);

  existing();
  sftp.folderClosed = true;
  await put({ overwrite: true, isCancelled: () => sftp.writes > 1 }); // not left half written
  expect(text()).toBe('new content');
  await expect(sftpUpload(sftp as any, '/d/new.txt', source('x'), { overwrite: false })).rejects.toThrow('Permission denied');
});

it('says that a file written in place may be incomplete when that fails', async () => {
  existing({ uid: 0 });
  sftp.failWrite = failure(4, 'Failure');
  await expect(put({ overwrite: true })).rejects.toThrow('"/d/a.txt" on the server may be incomplete');
});

it('replaces the file a link points to; the link stays', async () => {
  existing({ link: '/real/a.txt' });
  sftp.files.set('/real/a.txt', { content: Buffer.from('old'), uid: 1000, gid: 1000, mode: 0o644 });
  await put({ overwrite: true });
  expect(text('/real/a.txt')).toBe('new content');
  expect(sftp.files.get('/d/a.txt')!.link).toBe('/real/a.txt');
});

it('sends large pieces in small requests, so that the time limit is for one of those', async () => {
  const large = crypto.randomBytes(3 * 1024 * 1024 + 7);
  await sftpUpload(sftp as any, '/d/a.txt', async function* () { yield large; }, { overwrite: false });
  expect(sftp.files.get('/d/a.txt')!.content.equals(large)).toBe(true);
  expect(sftp.largestWrite).toBeLessThanOrEqual(256 * 1024);
});

it('writes into the file itself when a new one would lose something', async () => {
  existing();
  const before = sftp.files.get('/d/a.txt');
  await put({ overwrite: true, inPlace: true });
  expect(text()).toBe('new content');
  expect(sftp.files.get('/d/a.txt')).toBe(before);
});

it('with sudo too, and says that the file may be incomplete when that fails', async () => {
  const content = new Map([['/d/a.txt', 'old']]);
  const connection = {
    sudoExec: async (command: string) => { throw new Error(`not expected: ${command}`); },
    sudoRename: async () => { throw new Error('not expected'); },
    sudoWriteFile: async (p: string, data: Buffer) => { content.set(p, data.toString()); },
  };
  const replaceIt = () => sudoUpload(connection, 'pw', '/d/a.txt', source('new'), { overwrite: true, inPlace: true });
  await replaceIt();
  expect([...content]).toEqual([['/d/a.txt', 'new']]);
  connection.sudoWriteFile = async () => { throw new Error('No space left on device'); };
  await expect(replaceIt()).rejects.toThrow('No space left on device. "/d/a.txt" on the server may be incomplete');
});

it('with sudo, the end of a path from "readlink" is marked, as "$(...)" drops line breaks', async () => {
  const commands: string[] = [];
  const connection = {
    sudoExec: async (command: string) => { commands.push(command); return '/real\n/'; },
    sudoRename: async () => { throw new Error('not expected'); },
    sudoWriteFile: async () => undefined,
  };
  await sudoUpload(connection, 'pw', '/d/a\n', source('new'), { overwrite: true });
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    expect(command).toMatch(/t=\$\(readlink -f .* && echo \.\) && t=\$\{t%\?\?\} && /s);
    expect(command.match(/readlink/g)).toHaveLength(1);
  }
  expect(commands[1]).toMatch(/&& mv -f '\/real\n\/\.sshlite-upload-\w+' "\$t"$/);
});

it('an old version that cannot be deleted is named, and the upload has succeeded', async () => {
  sftp.posixRename = false;
  existing();
  const unlink = sftp.unlink;
  sftp.unlink = (_p, done) => { setImmediate(() => done(denied())); };
  const left: string[] = [];
  await put({ overwrite: true, onOldFileLeft: (p) => left.push(p) });
  expect(text()).toBe('new content');
  expect(left).toEqual([expect.stringMatching(/^\/d\/\.sshlite-upload-/)]);
  expect(text(left[0])).toBe('the old content');
  sftp.unlink = unlink;
  sftp.files.delete(left[0]);
});

it('does not touch owner and mode on a Windows server', async () => {
  existing({ uid: 7 });
  await put({ overwrite: true }, ['x'], true);
  expect(text()).toBe('x');
});

it('ends at once when the connection is lost, and names the unfinished file', async () => {
  sftp.write = () => { sftp.emit('close'); };
  const error = await put().catch((e) => e);
  expect(error.message).toMatch(/connection to the server was lost\. An unfinished file may be left on the server: \/d\/\.sshlite-upload-/);
  sftp.files.clear();
});

describe('a server that stops answering', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  /** From the call with this name on, requests get no answer. */
  const silentFrom = (name: 'write' | 'ext_openssh_rename' | 'fchmod' | 'fstat' | 'rename'): string[] => {
    const asked: string[] = [];
    let silent = false;
    for (const method of ['stat', 'lstat', 'open', 'fstat', 'fchmod', 'fsetstat', 'write', 'close', 'unlink', 'rename', 'ext_openssh_rename'] as const) {
      const real = (sftp as any)[method].bind(sftp);
      (sftp as any)[method] = (...args: any[]) => {
        silent ||= method === name;
        if (silent) { asked.push(method); } else { real(...args); }
      };
    }
    return asked;
  };
  /** How long it takes to fail, and with what. */
  const failure = async (work: Promise<void>): Promise<{ seconds: number; message: string }> => {
    const start = Date.now();
    let result: { seconds: number; message: string } | undefined;
    work.then(() => { throw new Error('finished'); }).catch((e) => { result = { seconds: Math.round((Date.now() - start) / 1000), message: e.message }; });
    for (let i = 0; i < 300 && !result; i++) { await jest.advanceTimersByTimeAsync(1000); }
    return result!;
  };

  it.each(['fstat', 'fchmod', 'write', 'ext_openssh_rename'] as const)('fails an upload after 60 seconds, not after 60 more for each step of the clean-up: %s', async (step) => {
    existing();
    const asked = silentFrom(step);
    const { seconds, message } = await failure(put({ overwrite: true }));
    expect(seconds).toBeLessThanOrEqual(61);
    expect(message).toMatch(/^The server did not answer for 60 seconds\. An unfinished file may be left on the server: \/d\/\.sshlite-upload-\w+$/);
    expect(text()).toBe('the old content');
    // Still asked for, in case the server comes back
    await jest.advanceTimersByTimeAsync(130_000);
    expect(asked).toContain('unlink');
    sftp.files.clear();
  });

  it('names the old file when it stops between the two steps of a replacement', async () => {
    sftp.posixRename = false;
    existing();
    const rename = sftp.rename.bind(sftp);
    let calls = 0;
    sftp.rename = (from, to, done) => { if (++calls === 1) { rename(from, to, done); } };
    const { seconds, message } = await failure(put({ overwrite: true }));
    expect(seconds).toBeLessThanOrEqual(61);
    expect(message).toMatch(/The old file may now be named "\/d\/\.sshlite-upload-\w+"/);
    sftp.files.clear();
  });

  it('fails a save after 60 seconds too, and says that the file may be incomplete', async () => {
    existing();
    silentFrom('write');
    expect(await failure(sftpSave(sftp as any, '/d/a.txt', Buffer.from('new')))).toEqual({
      seconds: 60, message: 'The server did not answer for 60 seconds. "/d/a.txt" on the server may be incomplete: save it again',
    });
  });

  it('is told from a slow one: what takes minutes is not cut while answers come', async () => {
    const write = sftp.write.bind(sftp);
    sftp.write = (...args: any[]) => { setTimeout(() => (write as any)(...args), 50_000); };
    const content = crypto.randomBytes(1024 * 1024);
    const saved = sftpSave(sftp as any, '/d/slow', content);
    // Waits 80 seconds behind the others, which are answered meanwhile
    sftp.stat = (_p, done) => { setTimeout(() => done(missing()), 80_000); };
    const other = sftpUpload(sftp as any, '/d/other', source('x'), { overwrite: false });
    await jest.advanceTimersByTimeAsync(400_000);
    await Promise.all([saved, other]);
    expect(sftp.files.get('/d/slow')!.content.equals(content)).toBe(true);
    expect(text('/d/other')).toBe('x');
  });
});

describe('sftpSave', () => {
  const save = (content: string, windows = false) => sftpSave(sftp as any, '/d/a.txt', Buffer.from(content), windows);

  it('writes over the same file, also with less or nothing in it', async () => {
    existing({ uid: 7, mode: 0o100600 });
    await save('new');
    expect(sftp.files.get('/d/a.txt')).toMatchObject({ uid: 7, mode: 0o100600 });
    expect(text()).toBe('new');
    await save('');
    expect(text()).toBe('');
  });

  it('writes a hidden file of Windows in place, and cuts off the rest', async () => {
    existing();
    sftp.hidden = true;
    await expect(save('new')).rejects.toThrow(/^Permission denied$/);
    await save('new', true);
    expect(text()).toBe('new');
    sftp.failWrite = failure(4, 'Failure');
    await expect(save('new', true)).rejects.toThrow('may be incomplete');
  });

  it('says when the connection ended, not that ssh2 got no response', async () => {
    sftp.write = (_h, _d, _o, _l, _p, done) => { done(new Error('No response from server')); };
    await expect(save('new')).rejects.toThrow('The connection to the server was lost. "/d/a.txt" on the server may be incomplete: save it again');
  });
});

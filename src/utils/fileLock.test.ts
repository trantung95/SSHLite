import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Why no file can be created: every one, or only the lock. */
var mockRefused: 'all' | 'lock' | undefined;
jest.mock('fs', () => {
  const real = jest.requireActual('fs');
  return {
    ...real,
    openSync: (file: string, flags: string, ...more: unknown[]) => {
      if (flags === 'wx' && (mockRefused === 'all' || (mockRefused === 'lock' && file.endsWith('.lock')))) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return real.openSync(file, flags, ...more);
    },
  };
});

import { FileLock } from './fileLock';

const HERE = `${os.hostname()} ${process.platform}`;
let folder: string;
let file: string;
let now: number;

beforeEach(() => {
  mockRefused = undefined;
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-lite-lock-'));
  file = path.join(folder, 'a.lock');
  now = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});

const lockOf = (computer: string, pid: number | string, id = 'x'): string => `${computer}\n${pid}\n${id}`;
const deadProcess = (): number => spawnSync(process.execPath, ['-e', '']).pid;

it('is there while it is held, and gone afterwards', () => {
  const release = new FileLock(file).acquire()!;
  expect(fs.readFileSync(file, 'utf8')).toMatch(new RegExp(`\n${process.pid}\n`));
  release();
  expect(fs.readdirSync(folder)).toEqual([]);
});

it('of a living process is respected, also when it does not answer', () => {
  fs.writeFileSync(file, lockOf(HERE, process.ppid));
  expect(new FileLock(file).acquire()).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toBe(lockOf(HERE, process.ppid));
});

it('of a process that is gone, or had the number of this one, is taken over at once', () => {
  for (const pid of [deadProcess(), process.pid]) {
    fs.writeFileSync(file, lockOf(HERE, pid));
    const release = new FileLock(file).acquire();
    expect(release).toBeDefined();
    release!();
    expect(fs.readdirSync(folder)).toEqual([]);
  }
});

it.each([
  ['another computer', () => lockOf('elsewhere linux', deadProcess())],
  ['another system on this computer', () => lockOf(`${os.hostname()} other`, deadProcess())],
  ['a process that had not written its number', () => ''],
  ['a process whose number now belongs to another one', () => lockOf(HERE, process.ppid)],
])('of %s is taken over when it is the same for 30 seconds', (_, text) => {
  fs.writeFileSync(file, text());
  const lock = new FileLock(file);
  expect(lock.acquire()).toBeUndefined();
  now = 29_000;
  expect(lock.acquire()).toBeUndefined();
  now = 30_000;
  lock.acquire()!();
  expect(fs.readdirSync(folder)).toEqual([]);
});

it('that Linux gave the file number and the time of the one before it is another lock', () => {
  const put = (pid: number): void => {
    fs.writeFileSync(file, lockOf(HERE, pid, String(now))); // the same file, as a new one can be on Linux
    fs.utimesSync(file, 1e9, 1e9);
  };
  const lock = new FileLock(file);
  put(process.ppid);
  expect(lock.acquire()).toBeUndefined();
  now = 29_000;
  put(process.ppid);
  expect(lock.acquire()).toBeUndefined();
  now = 31_000; // not the same one for 30 seconds
  expect(lock.acquire()).toBeUndefined();
  now = 31_100;
  put(deadProcess());
  lock.acquire()!();
  expect(fs.readdirSync(folder)).toEqual([]);
});

it('that changes meanwhile is in use, however long that takes', () => {
  const lock = new FileLock(file);
  for (let i = 0; i < 10; i++) {
    now = i * 20_000;
    fs.writeFileSync(file, lockOf('elsewhere linux', 1, String(i)));
    expect(lock.acquire()).toBeUndefined();
  }
});

it('is not taken over while another process does just that, unless that one is gone too', () => {
  fs.writeFileSync(file, lockOf(HERE, deadProcess()));
  fs.writeFileSync(`${file}.stale`, lockOf(HERE, process.ppid));
  expect(new FileLock(file).acquire()).toBeUndefined();
  fs.writeFileSync(`${file}.stale`, lockOf(HERE, deadProcess()));
  new FileLock(file).acquire()!();
  expect(fs.readdirSync(folder)).toEqual([]);
});

it('of the next process is not deleted when the own one was taken over', () => {
  const release = new FileLock(file).acquire()!;
  fs.writeFileSync(file, lockOf('elsewhere linux', 1));
  const later = Date.now() + 60_000; // the computer slept
  jest.spyOn(Date, 'now').mockReturnValue(later);
  release();
  expect(fs.readFileSync(file, 'utf8')).toBe(lockOf('elsewhere linux', 1));
});

it('is left out where no file can be created, but not when only its name is refused', () => {
  mockRefused = 'all';
  expect(new FileLock(file).acquire()).toBeDefined();
  mockRefused = 'lock';
  expect(new FileLock(file).acquire()).toBeUndefined();
  expect(fs.readdirSync(folder)).toEqual([]);
});

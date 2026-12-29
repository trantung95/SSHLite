/** CommandGuard.execWithDeadline: the channel limit of a server and the deadline together. */
import type { SSHConnection } from '../connection/SSHConnection';
import { AbortedError } from '../types';
import { ActivityService } from './ActivityService';
import { CommandGuard } from './CommandGuard';

type Result = { stdout: string; stderr: string; code: number | null; finished: boolean };
const DONE: Result = { stdout: 'ok', stderr: '', code: 0, finished: true };
/** maxChannelsPerServer when the user has not changed it */
const SLOTS = 8;

/** A server whose commands end when the test says so */
function server(over: object = {}) {
  const running: Array<{ command: string; ms: number; signal?: AbortSignal; end: (result?: Result) => void; fail: (error: Error) => void }> = [];
  const execWithDeadline = jest.fn((command: string, ms: number, signal?: AbortSignal) =>
    new Promise<Result>((resolve, reject) => { running.push({ command, ms, signal, end: (r = DONE) => resolve(r), fail: reject }); }));
  return { connection: { id: 'c', host: { name: 'web' }, execWithDeadline, ...over } as unknown as SSHConnection, running, execWithDeadline };
}

let guard: CommandGuard;
const settle = () => jest.advanceTimersByTimeAsync(0);
const quiet = <T>(promise: Promise<T>) => { promise.catch(() => { /* looked at by the test */ }); return promise; };

beforeEach(() => {
  jest.useFakeTimers();
  ActivityService.getInstance().dispose();
  (CommandGuard as unknown as { _instance?: CommandGuard })._instance = undefined;
  guard = CommandGuard.getInstance();
});
afterEach(() => { jest.useRealTimers(); });

/** Uses every slot of the server */
async function fill(connection: SSHConnection) {
  for (let i = 0; i < SLOTS; i++) { quiet(guard.execWithDeadline(connection, `busy ${i}`, 60_000)); }
  await settle();
}

it('passes on the command, the time, the signal and the answer', async () => {
  const { connection, running } = server();
  const { signal } = new AbortController();
  const result = guard.execWithDeadline(connection, 'df', 1000, signal);
  await settle();
  expect(running).toEqual([expect.objectContaining({ command: 'df', ms: 1000, signal })]);
  const partial = { stdout: 'half', stderr: '', code: null, finished: false };
  running[0].end(partial);
  expect(await result).toEqual(partial);
});

it('is not an activity of its own', async () => {
  const { connection, running } = server();
  const result = guard.execWithDeadline(connection, 'df', 1000);
  await settle();
  running[0].end();
  await result;
  expect(ActivityService.getInstance().getAllActivities()).toEqual([]);
});

it('never uses Sudo Mode', async () => {
  const sudoExec = jest.fn();
  const { connection, running } = server({ sudoMode: true, sudoPassword: 'x', sudoExec });
  quiet(guard.execWithDeadline(connection, 'df', 1000));
  await settle();
  expect(running).toHaveLength(1);
  expect(sudoExec).not.toHaveBeenCalled();
});

describe('waiting for a free slot', () => {
  it('counts towards the deadline', async () => {
    const { connection, running } = server();
    await fill(connection);
    quiet(guard.execWithDeadline(connection, 'df', 1000));
    await jest.advanceTimersByTimeAsync(400);
    expect(running).toHaveLength(SLOTS);
    running[0].end();
    await settle();
    expect(running[SLOTS]).toMatchObject({ command: 'df', ms: 600 });
  });

  it('ends at the deadline, and what gave up takes no slot later', async () => {
    const { connection, running } = server();
    await fill(connection);
    const late = quiet(guard.execWithDeadline(connection, 'late', 1000));
    await jest.advanceTimersByTimeAsync(1000);
    await expect(late).rejects.toThrow('All SSH channels of this server are busy.');
    running[0].end();
    await settle();
    expect(running).toHaveLength(SLOTS);
    quiet(guard.execWithDeadline(connection, 'next', 1000));
    await settle();
    expect(running[SLOTS].command).toBe('next');
  });

  it('ends at once when it is cancelled, and takes no slot later', async () => {
    const { connection, running } = server();
    await fill(connection);
    const abort = new AbortController();
    const waiting = quiet(guard.execWithDeadline(connection, 'cancelled', 65_000, abort.signal));
    await settle();
    abort.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    running[0].end();
    await settle();
    expect(running).toHaveLength(SLOTS);
    quiet(guard.execWithDeadline(connection, 'next', 1000));
    await settle();
    expect(running[SLOTS].command).toBe('next');
    await expect(guard.execWithDeadline(connection, 'too late', 1000, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('another server has its own slots', async () => {
    await fill(server().connection);
    const other = server({ id: 'other' });
    quiet(guard.execWithDeadline(other.connection, 'df', 1000));
    await settle();
    expect(other.running).toHaveLength(1);
  });
});

it.each<[string, (command: ReturnType<typeof server>['running'][number]) => void]>([
  ['finished', (c) => c.end()],
  ['reached its deadline', (c) => c.end({ ...DONE, code: null, finished: false })],
  ['was cancelled', (c) => c.fail(new AbortedError())],
  ['lost its connection', (c) => c.fail(new Error('Connection lost'))],
])('gives the slot back when the command %s', async (_name, finish) => {
  const { connection, running } = server();
  await fill(connection);
  // Twice as many as there are slots: one that is not given back would block the rest
  for (let i = 0; i < SLOTS * 2; i++) {
    finish(running[i]);
    await settle();
    quiet(guard.execWithDeadline(connection, `next ${i}`, 60_000));
    await settle();
    expect(running).toHaveLength(SLOTS + i + 1);
  }
});

it('passes on the error itself', async () => {
  const { connection, running } = server();
  const result = quiet(guard.execWithDeadline(connection, 'df', 1000));
  await settle();
  const error = new AbortedError();
  running[0].fail(error);
  await expect(result).rejects.toBe(error);
});

it('uses fewer slots on a server that refuses to open more', async () => {
  const { connection, running } = server();
  await fill(connection);
  running[0].fail(new Error('Failed to execute command: (SSH) Channel open failure: open failed'));
  await settle();
  quiet(guard.execWithDeadline(connection, 'df', 1000));
  await settle();
  expect(running).toHaveLength(SLOTS);
});

it('refuses a connection that cannot run commands, and uses no slot for it', async () => {
  const { connection, execWithDeadline } = server({ capabilities: { type: 'ftp', supportsExec: false } });
  for (let i = 0; i <= SLOTS; i++) {
    await expect(guard.execWithDeadline(connection, 'df', 1000)).rejects.toThrow('Running remote commands is not available over FTP connections.');
  }
  expect(execWithDeadline).not.toHaveBeenCalled();
});

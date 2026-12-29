/** SSHConnection.execWithDeadline: a command that may never answer. */
import { EventEmitter } from 'events';
import { AbortedError, ConnectionError, ConnectionState, SFTPError } from '../types';
import { createMockHostConfig } from '../__mocks__/testHelpers';

jest.mock('ssh2', () => ({ Client: jest.fn() }));
jest.mock('../services/CredentialService', () => ({ CredentialService: { getInstance: jest.fn().mockReturnValue({}) } }));

import { SSHConnection } from './SSHConnection';

/** Remembers in which order it was told what. Like ssh2, it sends no signal once its input has ended. */
class FakeChannel extends EventEmitter {
  stderr = new EventEmitter();
  told: string[] = [];
  signal(name: string): void { if (!this.told.includes('end')) { this.told.push(`signal ${name}`); } }
  close(): void { this.told.push('close'); }
  end(): void { this.told.push('end'); }
}
type Opened = (err: Error | undefined, channel?: FakeChannel) => void;

let connection: SSHConnection;
let channel: FakeChannel;
let exec: jest.Mock;
const internals = () => connection as unknown as { _client: unknown; state: ConnectionState; _isWindowsServer: boolean };
const settle = () => jest.advanceTimersByTimeAsync(0);
/** Starts a command and waits until its channel is open. In an object: an async function would wait for a bare promise. */
async function run(ms = 1000, signal?: AbortSignal) {
  const result = connection.execWithDeadline('df', ms, signal);
  result.catch(() => { /* looked at by the test */ });
  await settle();
  return { result };
}

beforeEach(() => {
  jest.useFakeTimers();
  connection = new SSHConnection(createMockHostConfig({ host: '10.0.0.1', port: 22, username: 'me' }));
  channel = new FakeChannel();
  exec = jest.fn((_command: string, opened: Opened) => opened(undefined, channel));
  internals()._client = { exec };
  internals().state = ConnectionState.Connected;
});

afterEach(() => {
  internals()._client = null;
  connection.dispose();
  jest.useRealTimers();
});

describe('a command that finishes', () => {
  it('gives all of its output and its code', async () => {
    const { result } = await run();
    channel.emit('data', Buffer.from('one\n'));
    channel.stderr.emit('data', Buffer.from('oops'));
    channel.emit('data', Buffer.from('two\n'));
    channel.emit('close', 3);
    expect(await result).toEqual({ stdout: 'one\ntwo\n', stderr: 'oops', code: 3, finished: true });
    expect(exec).toHaveBeenCalledWith('df', expect.any(Function));
  });

  it('is complete with its last line, also when something on the server keeps the channel open', async () => {
    const result = connection.execWithDeadline('df', 5000, undefined, '===END===');
    await settle();
    channel.emit('data', Buffer.from('one\n===EN'));
    channel.emit('data', Buffer.from('D===\n'));
    channel.stderr.emit('data', Buffer.from('late'));
    await jest.advanceTimersByTimeAsync(400);
    expect(await result).toEqual({ stdout: 'one\n===END===\n', stderr: 'late', code: null, finished: true });
    expect(channel.told).toEqual(['signal TERM', 'close']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a last line in the middle of the output ends nothing', async () => {
    const result = connection.execWithDeadline('du', 5000, undefined, '===END===');
    await settle();
    channel.emit('data', Buffer.from('a\n===END===\n'));
    channel.emit('data', Buffer.from('b\n'));
    await jest.advanceTimersByTimeAsync(1000);
    expect(channel.told).toEqual([]);
    channel.emit('data', Buffer.from('===END===\n'));
    channel.emit('close', 0);
    expect(await result).toMatchObject({ stdout: 'a\n===END===\nb\n===END===\n', code: 0, finished: true });
    await jest.advanceTimersByTimeAsync(1000);
    expect(channel.told).toEqual([]);
  });

  it('ended by a signal on the server: finished, without a code', async () => {
    const { result } = await run();
    channel.emit('close', null, 'KILL');
    expect(await result).toMatchObject({ code: null, finished: true });
  });

  it('is left alone by the deadline and by a late cancel', async () => {
    const stop = new AbortController();
    const { result } = await run(1000, stop.signal);
    channel.emit('close', 0);
    await result;
    stop.abort();
    await jest.advanceTimersByTimeAsync(5000);
    expect(channel.told).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('puts characters together that arrive in pieces', async () => {
    const text = 'Größe 文件 🖥';
    const { result } = await run();
    for (const byte of Buffer.from(text)) {
      channel.emit('data', Buffer.from([byte]));
      channel.stderr.emit('data', Buffer.from([byte]));
    }
    channel.emit('close', 0);
    expect(await result).toMatchObject({ stdout: text, stderr: text });
  });
});

describe('the deadline', () => {
  it('gives what has arrived, and ends the command before it closes the channel', async () => {
    const { result } = await run(1000);
    channel.emit('data', Buffer.from('first\n'));
    channel.stderr.emit('data', Buffer.from('slow'));
    await jest.advanceTimersByTimeAsync(999);
    expect(channel.told).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ stdout: 'first\n', stderr: 'slow', code: null, finished: false });
    expect(channel.told).toEqual(['signal TERM', 'close']);
  });

  it('closes the channel also when the signal cannot be sent', async () => {
    channel.signal = () => { throw new Error('not supported'); };
    const { result } = await run(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({ finished: false });
    expect(channel.told).toEqual(['close']);
  });

  it('counts while the channel opens; one that opens too late is closed', async () => {
    let opened: Opened = () => { throw new Error('exec was not called'); };
    exec.mockImplementation((_command: string, callback: Opened) => { opened = callback; });
    const { result } = await run(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({ stdout: '', stderr: '', code: null, finished: false });
    opened(undefined, channel);
    await settle();
    expect(channel.told).toEqual(['signal TERM', 'close']);
    expect(() => channel.emit('error', new Error('late'))).not.toThrow();
  });
});

describe('cancel', () => {
  it('before the start: nothing is run', async () => {
    const stop = new AbortController();
    stop.abort();
    const { result } = await run(1000, stop.signal);
    await expect(result).rejects.toThrow(AbortedError);
    expect(exec).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('while it runs: rejects at once and ends the command', async () => {
    const stop = new AbortController();
    const { result } = await run(1000, stop.signal);
    channel.emit('data', Buffer.from('first\n'));
    stop.abort();
    await expect(result).rejects.toThrow(AbortedError);
    expect(channel.told).toEqual(['signal TERM', 'close']);
    await jest.advanceTimersByTimeAsync(5000);
    expect(channel.told).toHaveLength(2);
  });

  it('while the channel opens', async () => {
    let opened: Opened = () => { throw new Error('exec was not called'); };
    exec.mockImplementation((_command: string, callback: Opened) => { opened = callback; });
    const stop = new AbortController();
    const { result } = await run(1000, stop.signal);
    stop.abort();
    await expect(result).rejects.toThrow(AbortedError);
    opened(undefined, channel);
    await settle();
    expect(channel.told).toEqual(['signal TERM', 'close']);
  });
});

describe('a lost connection is an error, never an empty answer', () => {
  it('while it runs', async () => {
    const { result } = await run();
    channel.emit('data', Buffer.from('half'));
    internals().state = ConnectionState.Disconnected;
    channel.emit('close');
    await expect(result).rejects.toThrow(/^Connection lost to .* before the command finished$/);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a channel that breaks, or that the server does not open', async () => {
    const broken = await run();
    channel.emit('error', new Error('reset'));
    await expect(broken.result).rejects.toThrow('Failed to execute command: reset');
    exec.mockImplementation((_command: string, opened: Opened) => opened(new Error('refused')));
    const { result } = await run();
    await expect(result).rejects.toThrow(SFTPError);
    await expect(result).rejects.toThrow('Failed to execute command: refused');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('before the start', async () => {
    internals().state = ConnectionState.Disconnected;
    await expect(connection.execWithDeadline('df', 1000)).rejects.toThrow(ConnectionError);
    expect(exec).not.toHaveBeenCalled();
  });

  it('a server that never reports codes has finished normally', async () => {
    const { result } = await run();
    channel.emit('data', Buffer.from('all'));
    channel.emit('close');
    expect(await result).toEqual({ stdout: 'all', stderr: '', code: null, finished: true });
  });
});

describe('the input of the command', () => {
  it('stays open on Unix: ssh2 sends no signal once it has ended', async () => {
    await run(1000);
    expect(channel.told).toEqual([]);
    await jest.advanceTimersByTimeAsync(1000);
    expect(channel.told[0]).toBe('signal TERM');
  });

  it('ends at once on Windows, which knows no signals', async () => {
    internals()._isWindowsServer = true;
    await run(1000);
    expect(channel.told).toEqual(['end']);
    await jest.advanceTimersByTimeAsync(1000);
    expect(channel.told).toEqual(['end', 'close']);
  });
});

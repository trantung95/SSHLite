/** With the real CommandGuard: what goes to the server, and what never does. */
import type { SSHConnection } from '../../connection/SSHConnection';
import { collect } from './collect';

const server = (over: object = {}) => ({
  id: `c${Math.random()}`, host: { name: 'web' }, capabilities: { type: 'ssh', supportsExec: true },
  execWithDeadline: jest.fn(async (_command: string, _ms: number, _signal?: AbortSignal) => ({ stdout: '', stderr: 'refused', code: 1, finished: true })),
  ...over,
});
const check = (connection: ReturnType<typeof server>, signal?: AbortSignal) => collect(connection as unknown as SSHConnection, signal);
const commands = (connection: ReturnType<typeof server>) => connection.execWithDeadline.mock.calls.map((c) => c[0].split(' ')[0]);

describe('collect', () => {
  it.each([
    ['Unix', { isWindowsServer: false }, ['sh', 'sh']],
    ['Unix when the kind is not known', {}, ['sh', 'sh']],
    ['Windows', { isWindowsServer: true }, ['powershell.exe', 'powershell.exe']],
  ])('speaks the language of %s', async (_name, over, expected) => {
    const connection = server(over);
    await expect(check(connection)).rejects.toThrow(/^web did not run the .*refused$/);
    expect(commands(connection)).toEqual(expected);
  });

  it.each([true, false])('passes on that it was cancelled (Windows: %s)', async (isWindowsServer) => {
    const connection = server({ isWindowsServer });
    const { signal } = new AbortController();
    await expect(check(connection, signal)).rejects.toThrow();
    expect(connection.execWithDeadline.mock.calls.map((c) => c[2])).toEqual([signal, signal]);
  });

  it('refuses FTP, which cannot run commands', async () => {
    const connection = server({ capabilities: { type: 'ftp', supportsExec: false } });
    await expect(check(connection)).rejects.toThrow('Running remote commands is not available over FTP connections.');
    expect(connection.execWithDeadline).not.toHaveBeenCalled();
  });
});

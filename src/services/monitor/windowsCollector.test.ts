jest.mock('../CommandGuard', () => ({ CommandGuard: { getInstance: () => guard } }));

import * as zlib from 'zlib';
import type { SSHConnection } from '../../connection/SSHConnection';
import { AbortedError } from '../../types';
import type { WindowsService, WindowsStatus } from '../windowsSystem';
import { collectWindows, fromWindows, WINDOWS_DEADLINE_MS, withDeadline } from './windowsCollector';

var guard = { execWithDeadline: jest.fn() };

const connection = { id: 'w', host: { name: 'win' }, isWindowsServer: true } as unknown as SSHConnection;
const GB = 1024 ** 3;

const status: WindowsStatus = {
  hostname: 'WIN-1', uptimeSeconds: 86400.5, processors: 4, cpu: 12.5, memoryTotal: 16 * GB, memoryFree: 4 * GB, pageFileTotal: 2 * GB, pageFileUsed: GB,
  disks: [{ name: 'C:\\', label: 'System', size: 100 * GB, free: 25 * GB }, { name: 'D:\\', label: '', size: 0, free: 0 }],
  listeners: 30, network: [{ name: 'Ethernet', description: 'Microsoft Hyper-V Network Adapter', receive: 1000, send: 2000 }],
  system: 'Microsoft Windows Server 2025 Standard',
  processes: [
    { pid: 4, name: 'System', user: null, cpu: null, rss: 4096, vsz: 1, seconds: null, commandLine: null },
    { pid: 812, name: 'sqlservr', user: 'NT SERVICE\\MSSQL', cpu: 150.2, rss: 2 * GB, vsz: 1, seconds: 99, commandLine: '"C:\\Program Files\\sql.exe" -s X' },
  ],
};
const services: WindowsService[] = [
  { name: 'sshd', state: 'Running', title: 'OpenSSH' }, { name: 'Spooler', state: 'Stopped', title: 'Print' }, { name: 'W32Time', state: 'Running', title: 'Time' }, { name: 'x', state: 'StartPending', title: 'X' },
];
const read = (change: Partial<WindowsStatus> = {}, list: WindowsService[] | null = services) => fromWindows({ ...status, ...change }, list, 5, 1100);

describe('fromWindows', () => {
  it('a server that tells everything', () => {
    expect(read()).toEqual({
      at: 5, tookMs: 1100, system: 'windows', host: 'WIN-1', os: 'Windows Server 2025 Standard', processors: 4, uptimeSeconds: 86400.5, limits: null,
      cpu: { busy: 12.5, user: null, system: null, waiting: null, stolen: null, runnable: null, load: null, pressure: null, throttled: null },
      memory: { total: 16 * GB, available: 4 * GB, cache: null, swapTotal: 2 * GB, swapUsed: GB, swapIn: null, pressure: null, killed: null },
      disks: [
        { mount: 'C:', size: 100 * GB, free: 25 * GB, usedPercent: 75, inodesUsedPercent: null, network: false },
        { mount: 'D:', size: 0, free: 0, usedPercent: 0, inodesUsedPercent: null, network: false },
      ],
      diskActivity: null, diskPressure: null,
      network: [{ name: 'Ethernet', receive: 1000, send: 2000, counted: true }],
      services: { running: 2, failed: null },
      processes: [
        { pid: 4, user: null, name: 'System', command: 'System', cpu: null, memory: 4096, seconds: null, zombie: false },
        { pid: 812, user: 'NT SERVICE\\MSSQL', name: 'sqlservr', command: '"C:\\Program Files\\sql.exe" -s X', cpu: 150.2, memory: 2 * GB, seconds: null, zombie: false },
      ],
      missing: ['disk speed', 'failed services'],
    });
  });

  it('what this account may not read is null and is named, never zero', () => {
    // The script leaves pageFileUsed out when it cannot ask for it
    const { pageFileUsed: _left, ...without } = { ...status, cpu: null, pageFileTotal: null, hostname: '', system: '' };
    const s = fromWindows(without as WindowsStatus, null, 5, 1);
    expect(s).toMatchObject({ cpu: null, services: null, host: null, os: null, memory: { total: 16 * GB, swapTotal: null, swapUsed: null } });
    expect(s.missing).toEqual([expect.stringContaining('processor use'), 'disk speed', expect.stringContaining('services')]);
  });

  it('a processor that does nothing is zero, not unknown', () => {
    expect(read({ cpu: 0 })).toMatchObject({ cpu: { busy: 0 }, missing: ['disk speed', 'failed services'] });
    expect(read({}, []).services).toEqual({ running: 0, failed: null });
  });

  it.each([
    ['Ethernet', 'Intel(R) 82574L Gigabit Network Connection', true],
    ['Ethernet0', 'vmxnet3 Ethernet Adapter', true],
    ['vEthernet (External)', 'Hyper-V Virtual Ethernet Adapter', false],
    ['Ethernet 3', 'VirtualBox Host-Only Ethernet Adapter', false],
    ['VMnet8', 'VMware Virtual Ethernet Adapter for VMnet8', false],
    ['Office', 'TAP-Windows Adapter V9', false],
    ['wg0', 'WireGuard Tunnel', false],
    ['Tailscale', 'Tailscale Tunnel', false],
    // The members of a team are counted
    ['Team', 'Microsoft Network Adapter Multiplexor Driver', false],
  ])('the network interface %s (%s) is counted: %s', (name, description, counted) => {
    expect(read({ network: [{ name, description, receive: 1, send: 1 }] }).network).toEqual([{ name, receive: 1, send: 1, counted }]);
  });
});

describe('collectWindows', () => {
  /** The script inside a command line, as PowerShell unpacks it */
  const scriptOf = (command: string): string => {
    const loader = Buffer.from(command.split(' ').pop()!, 'base64').toString('utf16le');
    const packed = /FromBase64String\('([^']+)'\)/.exec(loader);
    return packed ? zlib.gunzipSync(Buffer.from(packed[1], 'base64')).toString('utf8') : loader;
  };
  const wrote = (value: unknown) => ({ stdout: `SSHLITE_OUTPUT_START\n${JSON.stringify(value)}`, stderr: '', code: 0, finished: true });
  const silent = { stdout: '', stderr: '', code: null, finished: false };
  const refused = { stdout: 'SSHLITE_OUTPUT_START\n', stderr: 'Access is denied.\n', code: 1, finished: true };
  const answer = (forStatus: object | Error, forServices: object | Error) => guard.execWithDeadline.mockImplementation(async (_c, command: string) => {
    const result = scriptOf(command).includes('ServiceController') ? forServices : forStatus;
    if (result instanceof Error) { throw result; }
    return result;
  });
  beforeEach(() => guard.execWithDeadline.mockReset());

  it('puts both answers together; each has the deadline and can be cancelled', async () => {
    const { signal } = new AbortController();
    answer(wrote(status), wrote(services));
    const s = await collectWindows(connection, signal);
    expect(s).toMatchObject({ host: 'WIN-1', cpu: { busy: 12.5 }, services: { running: 2 }, missing: ['disk speed', 'failed services'] });
    expect(Math.abs(Date.now() - s.at)).toBeLessThan(5000);
    expect(guard.execWithDeadline.mock.calls.map((c) => [c[0], c[2], c[3]])).toEqual([[connection, WINDOWS_DEADLINE_MS, signal], [connection, WINDOWS_DEADLINE_MS, signal]]);
  });

  it.each([
    ['refused', refused, 'services (this account may not read them)'], ['without an answer', silent, 'services (no answer)'],
    ['lost', new Error('lost'), 'services (this account may not read them)'],
  ])('services %s do not hide the rest', async (_name, result, missing) => {
    answer(wrote(status), result);
    const s = await collectWindows(connection);
    expect(s).toMatchObject({ host: 'WIN-1', services: null });
    expect(s.missing).toEqual(['disk speed', missing]);
  });

  it('rejects when the server itself tells nothing', async () => {
    answer(silent, wrote(services));
    await expect(collectWindows(connection)).rejects.toThrow('No answer in 45 seconds');
    answer(refused, wrote(services));
    await expect(collectWindows(connection)).rejects.toThrow('Access is denied.');
    answer({ stdout: '', stderr: 'powershell.exe is not recognized', code: 1, finished: true }, wrote(services));
    await expect(collectWindows(connection)).rejects.toThrow('win did not run the PowerShell command. powershell.exe is not recognized');
    answer(new AbortedError(), new AbortedError());
    await expect(collectWindows(connection)).rejects.toThrow(AbortedError);
  });

  it('a command that ended without a code has failed', async () => {
    guard.execWithDeadline.mockResolvedValue({ stdout: 'x', stderr: 'y', code: null, finished: true });
    expect(await withDeadline(connection, 1000).execWithExitCode('x')).toEqual({ stdout: 'x', stderr: 'y', code: 1 });
  });
});

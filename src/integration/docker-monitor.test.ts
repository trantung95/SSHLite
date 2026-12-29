/**
 * What the Server Monitor reads from real servers: one with systemd, a failed service and a disk
 * that never answers, a container with limits, and one that has only busybox.
 *
 * Run: npm run test:docker:monitor
 */
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { CommandGuard } from '../services/CommandGuard';
import { CredentialService } from '../services/CredentialService';
import { collect } from '../services/monitor/collect';
import { listPorts, scanFolder, serviceLog } from '../services/monitor/details';
import { judge } from '../services/monitor/verdict';
import type { Snapshot } from '../services/monitor/types';
import { shCommand } from '../utils/remoteShell';

const knownHosts: Record<string, unknown> = {};
const open: SSHConnection[] = [];
const PORTS = { systemd: 2221, limited: 2222, busybox: 2223 };
type Server = keyof typeof PORTS;

const remote = (server: Server, script: string, ...args: string[]) =>
  execFileSync('docker', ['exec', `sshlite-monitor-${server}`, 'sh', '-c', script, 'sh', ...args], { stdio: 'pipe' }).toString();

async function connect(server: Server): Promise<SSHConnection> {
  const connection = new SSHConnection(
    { id: `127.0.0.1:${PORTS[server]}:testuser`, name: server, host: '127.0.0.1', port: PORTS[server], username: 'testuser', source: 'saved' },
    { id: 'pw', label: 'pw', type: 'password' });
  await connection.connect();
  open.push(connection);
  return connection;
}

/** A process that uses all of one processor for as long as the test needs it */
async function withLoad<T>(server: Server, count: number, work: () => Promise<T>): Promise<T> {
  const busy: ChildProcess[] = Array.from({ length: count }, () =>
    spawn('docker', ['exec', '-u', 'testuser', `sshlite-monitor-${server}`, 'sh', '-c', 'exec timeout 30 sh -c "while :; do :; done" busy-loop'], { stdio: 'ignore' }));
  await new Promise((r) => setTimeout(r, 1500));
  try { return await work(); } finally {
    remote(server, 'pkill -f "[b]usy-loop" || true');
    busy.forEach((b) => b.kill());
  }
}

const show = (what: string, value: unknown) => { if (process.env.SHOW) { process.stdout.write(`\n## ${what}\n${JSON.stringify(value, null, 1)}\n`); } };
const seen: Partial<Record<Server, Snapshot>> = {};
const connections = {} as Record<Server, SSHConnection>;

beforeAll(async () => {
  setGlobalState({ get: (key: string, fallback: unknown) => knownHosts[key] ?? fallback, update: async (key: string, value: unknown) => { knownHosts[key] = value; }, keys: () => [] } as never);
  jest.spyOn(CredentialService.getInstance(), 'getCredentialSecret').mockResolvedValue('testpass');
  jest.spyOn(require('vscode').window, 'showWarningMessage').mockImplementation(async (...args: unknown[]) => args.find((a) => typeof a === 'string' && /accept|yes|continue|trust/i.test(a) && a.length < 30));
  jest.spyOn(require('vscode').window, 'showInformationMessage').mockImplementation(async (...args: unknown[]) => args.find((a) => typeof a === 'string' && /accept|yes|continue|trust/i.test(a) && a.length < 30));
  await Promise.all((Object.keys(PORTS) as Server[]).map(async (server) => { connections[server] = await connect(server); }));
  await Promise.all((Object.keys(PORTS) as Server[]).map(async (server) => { seen[server] = await collect(connections[server]); }));
  for (const [server, snapshot] of Object.entries(seen)) { show(server, { ...snapshot, findings: judge(snapshot!) }); }
});

afterAll(async () => { await Promise.all(open.map((c) => c.disconnect())); });

describe.each(Object.keys(PORTS) as Server[])('%s', (server) => {
  it('tells the processors, the memory, the disks and the processes', () => {
    const s = seen[server]!;
    expect(s.host).toBe(`monitor-${server}`);
    expect(s.cpu!.busy).toBeGreaterThanOrEqual(0);
    expect(s.cpu!.busy).toBeLessThanOrEqual(100);
    expect(s.memory!.available).toBeGreaterThan(0);
    expect(s.memory!.available).toBeLessThanOrEqual(s.memory!.total);
    expect(s.disks!.find((d) => d.mount === '/')!.size).toBeGreaterThan(0);
    expect(s.network!.some((n) => n.counted)).toBe(true);
    expect(s.processes!.some((p) => p.pid === 1)).toBe(true);
    expect(s.processes!.find((p) => /sshd/.test(p.name))).toMatchObject({ user: expect.any(String), memory: expect.any(Number) });
  });

  it('does not list what it runs itself', () => {
    expect(seen[server]!.processes!.filter((p) => /===|^sleep [13]$|awk|\/proc\//.test(p.command))).toEqual([]);
  });

  it('finds the process that uses a processor right now', async () => {
    const s = await withLoad(server, 1, () => collect(connections[server]));
    const [first] = [...s.processes!].sort((a, b) => b.cpu! - a.cpu!);
    expect(first.command).toContain('busy-loop');
    expect(first.user).toBe('testuser');
    expect(first.cpu).toBeGreaterThan(server === 'limited' ? 25 : 60);
  });
});

it('a container with a limit is measured against that limit', async () => {
  expect(seen.limited).toMatchObject({ processors: 0.5, limits: { processors: 0.5, memory: 256 * 1024 ** 2 }, memory: { total: 256 * 1024 ** 2 } });
  expect(seen.limited!.uptimeSeconds).toBeLessThan(seen.busybox!.uptimeSeconds! + 1);
  const s = await withLoad('limited', 2, () => collect(connections.limited));
  expect(s.cpu!.busy).toBeGreaterThan(80);
  expect(judge(s)[0]).toMatchObject({ id: 'cpu-limit' });
});

it('reads services, and still answers when a disk never does', async () => {
  const s = seen.systemd!;
  expect(s.services!.running).toBeGreaterThan(1);
  expect(s.services!.failed).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'monitor-fails.service', description: 'Service that fails', reason: 'exit code 3', secondsAgo: expect.any(Number) }),
  ]));
  expect(s.disks!.find((d) => d.mount === '/mnt/dead')).toMatchObject({ size: null, network: true });
  expect(judge(s).map((f) => f.id)).toEqual(expect.arrayContaining(['services-failed', 'disk-silent:/mnt/dead']));
  expect(s.tookMs).toBeLessThan(8000);
  expect(seen.busybox!.services).toBeNull();
  // Nothing may stay behind on the server
  await new Promise((r) => setTimeout(r, 3500));
  expect(remote('systemd', 'ps -eo args | grep -E "[d]f -kP|[s]leep 3" || true')).toBe('');
});

it('a service that ends and starts again and again is a failed service', async () => {
  remote('systemd', 'systemd-run --unit=monitor-loop -p Restart=always -p RestartSec=20 sh -c "exit 3"');
  try {
    await new Promise((r) => setTimeout(r, 1000));
    expect((await collect(connections.systemd)).services!.failed).toContainEqual(
      expect.objectContaining({ name: 'monitor-loop.service', reason: 'exit code 3, waiting to start again' }));
  } finally { remote('systemd', 'systemctl stop monitor-loop; systemctl reset-failed monitor-loop 2>/dev/null || true'); }
});

it.each(Object.keys(PORTS) as Server[])('measures folders on %s, also with strange names', async (server) => {
  const strange = `it's "a" $(id) \`id\` ! %s`;
  remote(server, 'rm -rf /tmp/scan; mkdir -p "/tmp/scan/$1" /tmp/scan/small /tmp/scan/secret; cd /tmp/scan; dd if=/dev/zero of="$1/x" bs=1024 count=3000 2>/dev/null; dd if=/dev/zero of=here bs=1024 count=500 2>/dev/null; mkdir "$(printf "two\\nlines")"; chmod 700 secret', strange);
  const sizes = await scanFolder(connections[server], '/tmp/scan');
  show(`scan ${server}`, sizes);
  expect(sizes.children[0]).toMatchObject({ name: strange, path: `/tmp/scan/${strange}` });
  expect(sizes.children[0].size).toBeGreaterThanOrEqual(3000 * 1024);
  expect(sizes.children.map((c) => c.name)).toEqual(expect.arrayContaining(['small', 'two\nlines']));
  expect(sizes.files).toBeGreaterThanOrEqual(500 * 1024);
  expect(sizes).toMatchObject({ denied: 1, partial: false });
  expect((await scanFolder(connections[server], `/tmp/scan/${strange}`)).total).toBeGreaterThanOrEqual(3000 * 1024);
  await expect(scanFolder(connections[server], '/tmp/nothing-here')).rejects.toThrow(/No such file/);
});

it('a scan that is stopped also stops on the server', async () => {
  const stop = new AbortController();
  // Reads a disk that never answers, so it cannot end by itself.
  const scan = scanFolder(connections.systemd, '/mnt/dead', stop.signal);
  setTimeout(() => stop.abort(), 1000);
  await expect(scan).rejects.toThrow('Cancelled');
  await new Promise((r) => setTimeout(r, 1500));
  expect(remote('systemd', 'ps -eo args | grep -E "[d]u -xk|[s]leep 60" || true')).toBe('');
});

it.each(Object.keys(PORTS) as Server[])('lists open ports on %s', async (server) => {
  const ports = await listPorts(connections[server]);
  show(`ports ${server}`, ports);
  expect(ports.find((p) => p.port === 22 && p.protocol === 'tcp')).toMatchObject({ reach: 'everywhere' });
});

it('shows the log of a service', async () => {
  const log = await serviceLog(connections.systemd, 'monitor-fails.service');
  show('log', log);
  expect(log.length).toBeGreaterThan(10);
  await expect(serviceLog(connections.systemd, '--help')).rejects.toThrow('not the name of a service');
});

it('works for an account whose shell is not a POSIX shell', async () => {
  // busybox has no csh; what matters is that everything is one line in quotes csh can read
  const { checkScript, slowScript } = await import('../services/monitor/unixCollector');
  for (const script of [checkScript('abc'), slowScript('abc')]) { expect(shCommand(script)).not.toMatch(/\n|[^\\]!/); }
});

it('a lost connection is an error, not an empty server', async () => {
  const connection = await connect('busybox');
  const check = collect(connection);
  setTimeout(() => (connection as unknown as { _client: { destroy(): void } })._client.destroy(), 300);
  await expect(check).rejects.toThrow();
});

it('gives the channel back when a command does not answer', async () => {
  const guard = CommandGuard.getInstance();
  const start = Date.now();
  const results = await Promise.all(Array.from({ length: 12 }, () => guard.execWithDeadline(connections.busybox, 'echo first; sleep 30', 1500).catch((e: Error) => e)));
  expect(Date.now() - start).toBeLessThan(6000);
  expect(results.some((r) => !(r instanceof Error) && !r.finished && r.stdout === 'first\n')).toBe(true);
  expect((await guard.execWithDeadline(connections.busybox, 'echo again', 5000)).stdout).toBe('again\n');
});

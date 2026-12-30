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
import { WATCHDOG } from '../services/monitor/script';
import type { Snapshot } from '../services/monitor/types';
import { shCommand } from '../utils/remoteShell';

const knownHosts: Record<string, unknown> = {};
const open: SSHConnection[] = [];
const PORTS = { systemd: 2221, limited: 2222, busybox: 2223 };
type Server = keyof typeof PORTS;

/** With a limit of time: a `docker exec` that hangs would stop the whole file without a message */
const remote = (server: Server, script: string, ...args: string[]) =>
  execFileSync('docker', ['exec', `sshlite-monitor-${server}`, 'sh', '-c', script, 'sh', ...args], { stdio: 'pipe', timeout: 60_000 }).toString();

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
  expect(seen.limited!.uptimeSeconds).toBeLessThan(seen.systemd!.uptimeSeconds! + 1);
  const s = await withLoad('limited', 2, () => collect(connections.limited));
  expect(s.cpu!.busy).toBeGreaterThan(80);
  expect(judge(s)[0]).toMatchObject({ id: 'cpu-limit' });
});

it('a container that may only use some of the processors is measured against those', async () => {
  expect(seen.busybox).toMatchObject({ processors: 2, limits: { processors: 2, memory: null } });
  const s = await withLoad('busybox', 2, () => collect(connections.busybox));
  expect(s.cpu!.busy).toBeGreaterThan(80);
});

/** How many commands of this name wait for a disk, not found the way the product does it */
const waitingFor = (name: string) => remote('systemd', 'for f in $(grep -ls "^State:.D" /proc/[0-9]*/status); do cat "${f%/status}/comm"; done 2>/dev/null')
  .split('\n').filter((line) => line === name).length;

/** A disk that answers nothing while the work is done. It takes the commands along that wait for it. */
async function withStuckDisk(folder: string, work: () => Promise<void>) {
  execFileSync('docker', ['exec', '-d', 'sshlite-monitor-systemd', 'python3', '/monitor/stuck-disk.py', folder]);
  try {
    remote('systemd', 'for i in 1 2 3 4 5 6 7 8 9 10; do grep -qF " $1 fuse.sshfs" /proc/mounts && exit; sleep 0.5; done; exit 1', folder.replace(/ /g, '\\040'));
    await work();
  } finally {
    remote('systemd', 'pkill -f "[s]tuck-disk.py"; umount -l "$1" 2>/dev/null; true', folder);
    for (let i = 0; i < 20 && waitingFor('df') + waitingFor('du'); i++) { await new Promise((r) => setTimeout(r, 200)); }
  }
  expect(waitingFor('df') + waitingFor('du')).toBe(0);
}

it('a disk that cannot be interrupted costs two processes on the server, not one per check', async () => {
  const scripts = () => remote('systemd', 'ps -eo args | grep "[=]==SYSTEMD\\|[E] SYSTEMD" || true');
  await withStuckDisk('/mnt/stuck', async () => {
    for (const expected of [1, 2, 2, 2]) {
      const s = await collect(connections.systemd);
      expect(s.disks!.find((d) => d.mount === '/mnt/stuck')).toMatchObject({ size: null, network: true });
      expect(s.disks!.find((d) => d.mount === '/monitor')!.size).toBeGreaterThan(0);
      expect(s.services!.running).toBeGreaterThan(1);
      expect(s.tookMs).toBeLessThan(6000);
      expect(waitingFor('df')).toBe(expected);
      expect(scripts()).toBe('');
    }
  });
});

it('a disk that took the place of a stuck one is asked', async () => {
  await withStuckDisk('/mnt/stuck', async () => {
    expect((await collect(connections.systemd)).disks!.find((d) => d.mount === '/mnt/stuck')).toMatchObject({ size: null });
    remote('systemd', 'umount -l /mnt/stuck; mount --bind /monitor /mnt/stuck');
    expect((await collect(connections.systemd)).disks!.find((d) => d.mount === '/mnt/stuck')!.size).toBeGreaterThan(0);
  });
});

it.each([['systemd', 'bash'], ['systemd', 'dash'], ['limited', 'sh'], ['busybox', 'sh']] as Array<[Server, string]>)(
  'the watchdog leaves no sleep behind, however early it is called off: %s, %s', (server, shell) => {
    const script = `${WATCHDOG} i=0; while [ $i -lt 300 ]; do true & p=$!; W 77 $p; wait $p; kill $w 2>/dev/null; wait $w; i=$((i+1)); done; sleep 1; pgrep -fx "sleep 77" | wc -l`;
    expect(Number(remote(server, 'PATH=/shells/$1:$PATH; export PATH; exec sh -c "$2"', shell, script))).toBe(0);
  });

it('bash goes on in time beside a stuck disk, every time', async () => {
  // Once in 25 to 100 times it lost the only signal of the watchdog, and then waited on the server for ever
  await withStuckDisk('/mnt/stuck', async () => {
    const script = `${WATCHDOG} P=; for i in $0; do sleep 100 & P="$P $!"; done; df -kP /mnt/stuck & P="$P $!"; W 0.1 $P; wait $P; kill $w 2>/dev/null; wait $w`;
    for (const others of ['', '1']) {
      const ends = remote('systemd', 'seq 400 | xargs -P 6 -I{} sh -c \'timeout -s KILL 5 bash -c "$0" "$1" 2>/dev/null; [ $? = 137 ] && echo late || echo intime\' "$1" "$2"', script, others).trim().split('\n');
      expect([ends.length, ends.filter((end) => end !== 'intime').length]).toEqual([400, 0]);
    }
  });
});

it('two folders of one shared disk have both answered, also in busybox', async () => {
  const s = await collect(connections.busybox);
  show('shared', s.disks);
  // Shared folders of Docker Desktop for Windows are a network disk; elsewhere they are part of a local one.
  if (/ \/srv\/one 9p /.test(remote('busybox', 'cat /proc/mounts'))) {
    expect(s.disks!.filter((d) => d.mount.startsWith('/srv/')).map((d) => [d.mount, d.size! > 0]).sort()).toEqual([['/srv/one', true], ['/srv/two', true]]);
  }
  expect(s.disks!.filter((d) => d.size === null)).toEqual([]);
});

it('another account cannot make a disk look stuck', async () => {
  const name = "import ctypes,time; ctypes.CDLL(None).prctl(15, b'x (df) D x'); time.sleep(60)";
  execFileSync('docker', ['exec', '-d', '-u', 'admin', 'sshlite-monitor-systemd', 'python3', '-c', name, 'df -kP /monitor ]', 'df -kP /monitor ]']);
  // vfork leaves the parent in state D until its child ends.
  execFileSync('docker', ['exec', '-d', '-u', 'admin', 'sshlite-monitor-systemd', 'python3', '-c',
    "import ctypes; c = ctypes.CDLL(None); c.prctl(15, b'df'); c.vfork() or (c.sleep(60), c._exit(0))", 'df -kP /monitor ]', 'df -kP /monitor ]']);
  try {
    await new Promise((r) => setTimeout(r, 1000));
    expect((await collect(connections.systemd)).disks!.find((d) => d.mount === '/monitor')!.size).toBeGreaterThan(0);
  } finally { remote('systemd', 'pkill -9 -u admin -f "df -kP /monitor"; true'); }
});

it('a folder with a stuck disk inside is scanned twice at most', async () => {
  await withStuckDisk('/mnt/deep/stuck', async () => {
    for (const expected of [1, 2]) {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 1500);
      await expect(scanFolder(connections.systemd, '/mnt/deep', stop.signal)).rejects.toThrow('Cancelled');
      await new Promise((r) => setTimeout(r, 500));
      expect(waitingFor('du')).toBe(expected);
    }
    await expect(scanFolder(connections.systemd, '/mnt/deep')).rejects.toThrow('two earlier scans of this folder still wait');
    expect(waitingFor('du')).toBe(2);
    expect((await scanFolder(connections.systemd, '/monitor')).total).toBeGreaterThan(0);
  });
});

// The same script in the shells of Debian and of BusyBox, on the server that can have such a disk.
// Without ps, which not every server has, and with a name that ps would not show.
it.each([
  ['bash', 'fuse.sshfs'], ['dash', 'fuse.sshfs'], ['busybox', 'fuse.sshfs'], ['dash', 'fuseblk'], ['bash', 'virtiofs'], ['bash', 'xfs'], ['dash', 'xfs'], ['busybox', 'xfs'],
])('%s and a stuck disk of the type %s', async (shell, type) => {
  const { slowScript } = await import('../services/monitor/unixCollector');
  const { readSections } = await import('../services/monitor/script');
  const copy = (from: Server, file: string, to: string) => execFileSync('docker', ['exec', '-i', 'sshlite-monitor-systemd', 'sh', '-c', `mkdir -p "$(dirname ${to})"; cat > ${to}; chmod 755 ${to}`],
    { input: execFileSync('docker', ['exec', `sshlite-monitor-${from}`, 'cat', file], { maxBuffer: 1 << 26 }), stdio: 'pipe' });
  if (shell === 'dash') { copy('limited', '/usr/bin/dash', '/shells/dash/sh'); }
  if (shell === 'busybox') {
    copy('busybox', '/lib/ld-musl-x86_64.so.1', '/lib/ld-musl-x86_64.so.1');
    copy('busybox', '/bin/busybox', '/shells/busybox/busybox');
    remote('systemd', 'cd /shells/busybox; for a in $(./busybox --list); do case $a in busybox|ps) ;; *) ln -sf busybox $a;; esac; done');
  }
  // A digit after the space, which /proc/mounts writes as \0402
  const folder = '/mnt/d\u00fc 2\u6587 100%s';
  // One of the local disks, which are all asked at once
  const isAlone = type !== 'xfs';
  try {
    remote('systemd', 'mv /usr/bin/ps /usr/bin/ps.away');
    await withStuckDisk(folder, async () => {
      for (const expected of [1, 2, 2]) {
        remote('systemd', 'sed "s/ fuse.sshfs / $1 /" /proc/mounts > /tmp/mounts', type);
        const script = slowScript('abc').replace(/\/proc\/mounts/g, '/tmp/mounts');
        // By the clock of the server: "docker exec" alone can take seconds.
        const answer = remote('systemd', 'cat /proc/uptime; (PATH=/shells/$1:$PATH; export PATH; exec sh -c "$2"); echo; cat /proc/uptime', shell, script);
        const [from, to] = [answer.split('\n')[0], answer.trim().split('\n').pop()!].map(parseFloat);
        show(`${shell} ${type}`, to - from);
        expect(to - from).toBeLessThan(isAlone ? 4 : 7);
        const found = readSections(answer, 'abc');
        expect(found.has('END')).toBe(true);
        if (isAlone) {
          expect(found.get('DF')).toMatch(/ \/\n/);
          expect(found.get('INODES')).toMatch(/ \/\n/);
        }
        expect(found.get('REMOTE')).not.toContain(folder);
        expect(found.get('REMOTE')).toMatch(/ \/monitor$/m);
        expect(waitingFor('df')).toBe(expected);
      }
    });
  } finally { remote('systemd', 'mv /usr/bin/ps.away /usr/bin/ps; rm -rf /shells /lib/ld-musl-x86_64.so.1 /tmp/mounts'); }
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

it('a scan names the disk inside the folder, which it does not count', async () => {
  const sizes = await scanFolder(connections.limited, '/srv');
  expect(sizes).toMatchObject({ partial: false, otherDisks: ['/srv/files'], subvolumes: false });
  expect(sizes.children.map((c) => c.path)).not.toContain('/srv/files');
  expect((await scanFolder(connections.limited, '/srv/files')).total).toBeGreaterThan(0);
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

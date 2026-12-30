/**
 * What the Server Monitor reads from a virtual machine with ZFS, btrfs, Open vSwitch and control
 * groups version 1, and from three containers in it. Everything is compared with what the machine
 * itself reports at that moment. How it is built: test-docker/monitor-vm/setup.sh
 *
 * Run: npm run test:docker:monitor-vm
 */
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { CredentialService } from '../services/CredentialService';
import { collect } from '../services/monitor/collect';
import { listPorts, scanFolder } from '../services/monitor/details';
import { makeNonce, readSections, withSections } from '../services/monitor/script';
import { judge } from '../services/monitor/verdict';
import type { DiskUse, Snapshot } from '../services/monitor/types';
import { shCommand } from '../utils/remoteShell';

const MB = 1024 ** 2;
const PORTS = { vm: 2241, limited: 2242, lxcfs: 2243, pinned: 2244 };
type Server = keyof typeof PORTS;
const ALL = Object.keys(PORTS) as Server[];

const knownHosts: Record<string, unknown> = {};
const connections = {} as Record<Server, SSHConnection>;
const seen = {} as Record<Server, Snapshot>;

const show = (what: string, value: unknown) => { if (process.env.SHOW) { process.stdout.write(`\n## ${what}\n${JSON.stringify(value, null, 1)}\n`); } };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Runs as root in the virtual machine, not through the code under test */
const root = (script: string) => connections.vm.exec(`sudo bash -c ${quote(script)}`);
const numbers = async (script: string) => (await root(script)).trim().split(/\s+/).map(Number);
/** The folder of a container in one of the control groups */
const group = async (server: Server, controller: string) => `/sys/fs/cgroup/${controller}/docker/${(await root(`docker inspect -f {{.Id}} ${server}`)).trim()}`;
const read = async (server: Server, controller: string, file: string) => Number(await root(`cat ${await group(server, controller)}/${file}`));

const diskOf = (s: Snapshot, mount: string): DiskUse => s.disks!.find((d) => d.mount === mount)!;

function expectNear(value: number | null | undefined, truth: number, difference: number) {
  expect(value).toEqual(expect.any(Number));
  expect({ value, truth, near: Math.abs(value! - truth) <= difference }).toEqual({ value, truth, near: true });
}

/** Runs something in the background of the virtual machine while the work is done. What runs in a container is seen there too. */
async function during<T>(command: string, work: () => Promise<T>): Promise<T> {
  await root(`setsid timeout 30 bash -c ${quote(command)} >/dev/null 2>&1 </dev/null &`);
  await pause(1500);
  try { return await work(); } finally { await root('pkill -9 -f "[b]usy-loop|[d]d if=|/dev/[u]dp"; true'); }
}
const busy = (server: Server) => `docker exec -u testuser ${server} timeout 25 sh -c "while :; do :; done" busy-loop`;

beforeAll(async () => {
  setGlobalState({ get: (key: string, fallback: unknown) => knownHosts[key] ?? fallback, update: async (key: string, value: unknown) => { knownHosts[key] = value; }, keys: () => [] } as never);
  jest.spyOn(CredentialService.getInstance(), 'getCredentialSecret').mockResolvedValue('testpass');
  const accept = async (...args: unknown[]) => args.find((a) => typeof a === 'string' && /accept|yes|continue|trust/i.test(a) && a.length < 30);
  jest.spyOn(require('vscode').window, 'showWarningMessage').mockImplementation(accept);
  jest.spyOn(require('vscode').window, 'showInformationMessage').mockImplementation(accept);
  await Promise.all(ALL.map(async (server) => {
    connections[server] = new SSHConnection(
      { id: `127.0.0.1:${PORTS[server]}:testuser`, name: server, host: '127.0.0.1', port: PORTS[server], username: 'testuser', source: 'saved' },
      { id: 'pw', label: 'pw', type: 'password' });
    await connections[server].connect();
  }));
  for (const server of ALL) {
    seen[server] = await collect(connections[server]);
    show(server, { ...seen[server], findings: judge(seen[server]) });
  }
});

afterAll(async () => { await Promise.all(Object.values(connections).map((c) => c.disconnect())); });

it.each(ALL)('%s: everything is measured, without noise', (server) => {
  const s = seen[server];
  expect(s.host).toBe(`monitor-${server}`);
  // Alpine has no systemd; nothing else may be missing.
  expect(s.missing).toEqual(['services (this server does not use systemd)']);
  expect(s.cpu!.busy).toEqual(expect.any(Number));
  expect(s.processes!.map((p) => p.pid)).toContain(1);
  expect(s.processes!.filter((p) => /===|awk|\/proc\//.test(p.command))).toEqual([]);
  expect(s.network!.filter((n) => n.counted).map((n) => n.name)).toEqual(server === 'vm' ? ['eth0', 'eth1'] : ['eth0']);
});

describe('ZFS', () => {
  const zfs = (name: string) => numbers(`zfs list -Hp -o used,avail ${name}`);

  it('a pool is one disk, and a dataset with a quota is another', () => {
    expect(seen.vm.disks!.map((d) => d.mount).filter((m) => /tank|srv/.test(m)).sort()).toEqual(['/srv/db', '/tank']);
  });

  it('a dataset with a quota is as full as its quota', async () => {
    const [used, free] = await zfs('tank/db');
    const disk = diskOf(seen.vm, '/srv/db');
    expectNear(disk.free, free, MB / 4);
    expectNear(disk.size, used + free, MB / 4);
    expectNear(disk.usedPercent, used * 100 / (used + free), 1);
    expect(judge(seen.vm).map((f) => f.id)).toContain('disk-full:/srv/db');
  });

  it('a pool is as full as ZFS says, also when a volume or a dataset without a mount fills it', async () => {
    const [used, free] = await zfs('tank');
    const disk = diskOf(seen.vm, '/tank');
    expectNear(disk.free, free, MB / 4);
    expectNear(disk.usedPercent, used * 100 / (used + free), 1);
    expect(judge(seen.vm).map((f) => f.id)).toContain('disk-full:/tank');
  });

  it('a pool stays one disk while programs write to it', async () => {
    const pool = await during('while :; do dd if=/dev/urandom of=/tank/home/busy bs=1M count=12 conv=fsync; done', async () => {
      const answers: Array<{ mounts: string[]; percent: number }> = [];
      for (let i = 0; i < 12; i++) {
        const s = await collect(connections.vm);
        answers.push({ mounts: s.disks!.map((d) => d.mount).filter((m) => /tank|srv/.test(m)).sort(), percent: diskOf(s, '/tank').usedPercent! });
      }
      return answers;
    });
    await root('rm -f /tank/home/busy');
    show('busy pool', pool);
    for (const { mounts, percent } of pool) {
      expect(mounts).toEqual(['/srv/db', '/tank']);
      expect(percent).toBeGreaterThan(60);
    }
  });

  it('memory that ZFS uses as a cache is available', async () => {
    // Enough in the cache to see the difference
    await root('cat /tank/home/file /srv/db/file >/dev/null');
    const [size, least, plain] = await numbers(`awk '$1=="size"||$1=="c_min"{print $3}' /proc/spl/kstat/zfs/arcstats | sort -rn; awk '/MemAvailable/{print $2*1024}' /proc/meminfo`);
    expect(size - least).toBeGreaterThan(60 * MB);
    const { memory } = await collect(connections.vm);
    expectNear(memory!.available, plain + size - least, 20 * MB);
    // What really comes back when the cache has to go
    await root('sync; echo 3 > /proc/sys/vm/drop_caches; sleep 1');
    const [freed] = await numbers(`awk '/MemAvailable/{print $2*1024}' /proc/meminfo`);
    show('memory', { plain, size, least, available: memory!.available, freed });
    // Never more than that. A little less is right: after writing, ZFS holds up to 45 MB that no counter of Linux shows.
    const kept = freed - memory!.available!;
    expect({ kept, near: kept > -30 * MB && kept < 80 * MB }).toEqual({ kept, near: true });
  });

  it('does not count what a volume reads a second time', async () => {
    const sectors = `awk '$3=="vdb"{print $6}' /proc/diskstats; cut -d" " -f1 /proc/uptime`;
    const { value, truth } = await during('while :; do dd if=/dev/zd0 of=/dev/null bs=64k iflag=direct; done', async () => {
      const [before, from] = await numbers(sectors);
      const s = await collect(connections.vm);
      const [after, to] = await numbers(sectors);
      return { value: s.diskActivity!.reading, truth: (after - before) * 512 / (to - from) };
    });
    show('volume', { value, truth });
    expect(truth).toBeGreaterThan(MB);
    expectNear(value / truth, 1, 0.5);
  });
});

describe('btrfs', () => {
  it('two mounted subvolumes are one disk, as large and as free as btrfs says', async () => {
    const usage = await root('btrfs filesystem usage -b /mnt/data');
    const bytes = (name: RegExp) => Number(new RegExp(`${name.source}\\s*(\\d+)`).exec(usage)![1]);
    expect(seen.vm.disks!.map((d) => d.mount).filter((m) => m.startsWith('/mnt'))).toEqual(['/mnt/data']);
    const disk = diskOf(seen.vm, '/mnt/data');
    expectNear(disk.size, bytes(/Device size:/), MB / 4);
    expectNear(disk.free, bytes(/Free \(statfs, df\):/), MB);
    expect(disk.inodesUsedPercent).toBeNull();
  });

  it('a scan tells that it leaves out subvolumes and other disks', async () => {
    const [plain, nested] = await numbers('du -sk /mnt/data/plain /mnt/data/nested | cut -f1');
    const scan = await scanFolder(connections.vm, '/mnt/data');
    expect(scan).toMatchObject({ children: [{ name: 'plain', size: plain * 1024 }], otherDisks: [], subvolumes: true, partial: false });
    expect(await scanFolder(connections.vm, '/mnt/data/nested')).toMatchObject({ total: nested * 1024, subvolumes: true });
    expect(await scanFolder(connections.vm, '/mnt')).toMatchObject({ otherDisks: ['/mnt/backup', '/mnt/data'], subvolumes: false });
    expect(await scanFolder(connections.vm, '/tank')).toMatchObject({ otherDisks: ['/tank/home'], subvolumes: false });
  });
});

it('Open vSwitch: what passes a port, the bridge and the network card counts once', async () => {
  // The first number of a card in /proc/net/dev is what it received, the ninth what it sent.
  const sent = `ip -s -j link show eth1 | grep -o '"tx":{"bytes":[0-9]*' | grep -o '[0-9]*$'; cut -d" " -f1 /proc/uptime`;
  const { s, truth } = await during('ip netns exec guest bash -c "while :; do printf %1400s >/dev/udp/10.0.3.2/9; sleep 0.005; done"', async () => {
    const [before, from] = await numbers(sent);
    const s = await collect(connections.vm);
    const [after, to] = await numbers(sent);
    return { s, truth: (after - before) / (to - from) };
  });
  show('network', { truth, network: s.network });
  expect(truth).toBeGreaterThan(20_000);
  const of = (name: string) => s.network!.find((n) => n.name === name)!;
  expectNear(of('eth1').send / truth, 1, 0.4);
  expect(of('port1')).toMatchObject({ counted: false });
  expectNear(of('port1').receive / truth, 1, 0.4);
  const total = s.network!.filter((n) => n.counted).reduce((sum, n) => sum + n.send, 0);
  // eth0 carries this connection.
  expectNear((total - of('eth0').send) / truth, 1, 0.4);
});

describe('control groups version 1', () => {
  it('the machine itself has no limits', () => {
    expect(seen.vm).toMatchObject({ processors: 2, limits: null });
  });

  it('a container is measured against its limits', async () => {
    const memory = await read('limited', 'memory', 'memory.limit_in_bytes');
    const processors = await read('limited', 'cpu', 'cpu.cfs_quota_us') / await read('limited', 'cpu', 'cpu.cfs_period_us');
    expect(seen.limited).toMatchObject({ processors, limits: { processors, memory }, memory: { total: memory } });
    const s = await during(busy('limited'), () => collect(connections.limited));
    expect(s.cpu!.busy).toBeGreaterThan(80);
    expect(s.cpu!.throttled).toBeGreaterThan(50);
    expect(judge(s)[0]).toMatchObject({ id: 'cpu-limit' });
    expect([...s.processes!].sort((a, b) => b.cpu! - a.cpu!)[0].command).toContain('busy-loop');
  });

  it('the cache of a container is available, also that of a group inside it', async () => {
    const folder = await group('limited', 'memory');
    // As systemd in a container does: the files are read by a process of an inner group.
    await root(`mkdir -p ${folder}/inner; docker exec limited dd if=/dev/zero of=/tmp/cached bs=1M count=50; sync; echo 1 > /proc/sys/vm/drop_caches;
      (echo $BASHPID > ${folder}/inner/cgroup.procs; cat /proc/$(docker inspect -f {{.State.Pid}} limited)/root/tmp/cached >/dev/null)`);
    try {
      const [usage, cache] = await numbers(`cat ${folder}/memory.usage_in_bytes; awk '$1=="total_inactive_file"{print $2}' ${folder}/memory.stat`);
      expect(cache).toBeGreaterThan(40 * MB);
      const { memory } = await collect(connections.limited);
      show('inner group', { usage, cache, memory });
      expectNear(memory!.available, memory!.total - usage + cache, 5 * MB);
    } finally { await root(`echo 1 > /proc/sys/vm/drop_caches; rmdir ${folder}/inner; docker exec limited rm -f /tmp/cached`); }
  });

  it('counts the processes that were ended at the memory limit', async () => {
    const before = await collect(connections.limited);
    await root('docker exec limited dd if=/dev/zero of=/dev/null bs=300M count=1; true');
    const [killed] = await numbers(`awk '$1=="oom_kill"{print $2}' ${await group('limited', 'memory')}/memory.oom_control`);
    expect(killed).toBeGreaterThan(0);
    const after = await collect(connections.limited);
    expect(after.memory!.killed).toBe(killed);
    expect(judge(after, before).map((f) => f.id)).toContain('killed-now');
  });

  it('a container with lxcfs does not count those of its neighbours', async () => {
    await root('docker exec limited dd if=/dev/zero of=/dev/null bs=300M count=1; true');
    const [own] = await numbers(`awk '$1=="oom_kill"{print $2}' ${await group('lxcfs', 'memory')}/memory.oom_control`);
    expect(own).toBe(0);
    expect((await collect(connections.lxcfs)).memory!.killed).toBe(own);
  });

  it('a container that may use one of the processors has one', async () => {
    expect(await read('pinned', 'cpuset', 'cpuset.cpus')).toBe(1);
    expect(seen.pinned).toMatchObject({ processors: 1, limits: { processors: 1, memory: null } });
    const s = await during(busy('pinned'), () => collect(connections.pinned));
    expect(s.cpu!.busy).toBeGreaterThan(85);
    // The other processor of the machine is idle.
    expect((await during(busy('pinned'), () => collect(connections.vm))).cpu!.busy).toBeLessThan(80);
  });
});

describe('a container with lxcfs', () => {
  it('has the memory and the processors that it may use', async () => {
    const total = await read('lxcfs', 'memory', 'memory.limit_in_bytes');
    expect(seen.lxcfs).toMatchObject({ processors: 1, memory: { total } });
    const s = await during(busy('lxcfs'), () => collect(connections.lxcfs));
    expect(s.cpu!.busy).toBeGreaterThan(85);
  });

  it('a file that lxcfs cuts off hides nothing after it', async () => {
    // lxcfs gives each file the size that it has on the machine. When the text for the container is
    // longer, its end is missing, also the line break: "123.42 98.10===NET1:...===".
    const nonce = makeNonce();
    const sections = readSections(await connections.lxcfs.exec(shCommand(withSections(nonce, 'E ONE; printf 1; E TWO; echo 2; E END;'))), nonce);
    expect([...sections.keys()]).toEqual(['ONE', 'TWO', 'END']);
  });

  it('has only the memory that its own limit leaves', async () => {
    // The cache of ZFS belongs to the machine and is larger than all the memory of this container.
    await root('cat /tank/home/file /srv/db/file >/dev/null');
    await during('docker exec lxcfs timeout 25 dd if=/dev/zero of=/dev/null bs=70M', async () => {
      const usage = await read('lxcfs', 'memory', 'memory.usage_in_bytes');
      expect(usage).toBeGreaterThan(60 * MB);
      const { memory } = await collect(connections.lxcfs);
      show('memory with lxcfs', { usage, memory });
      expectNear(memory!.available, memory!.total - usage, 15 * MB);
    });
  });

  it('never uses less than no swap', async () => {
    // While memory is in motion, about every fifth answer of lxcfs has more free swap than there is.
    await during('docker exec lxcfs timeout 25 sh -c "while :; do dd if=/dev/zero of=/dev/null bs=20M count=3; done"', async () => {
      const used: Array<number | null> = [];
      for (let round = 0; round < 3; round++) {
        used.push(...(await Promise.all([1, 2, 3, 4].map(() => collect(connections.lxcfs)))).map((s) => s.memory!.swapUsed));
      }
      show('swap', used);
      expect(used.filter((bytes) => bytes !== null && bytes !== 0)).toEqual([]);
    });
  });

  it('knows how long it and its processes run', async () => {
    const age = Number(await root('ps -o etimes= -p $(docker inspect -f {{.State.Pid}} lxcfs)'));
    const s = await collect(connections.lxcfs);
    show('age', { age, uptime: s.uptimeSeconds, first: s.processes!.find((p) => p.pid === 1) });
    expectNear(s.uptimeSeconds, age, 4);
    expectNear(s.processes!.find((p) => p.pid === 1)!.seconds, age, 4);
  });
});

it('lists the ports that the machine itself lists', async () => {
  const truth = (await root(`ss -Htuln | awk '{n=split($5,a,":"); print $1" "a[n]}' | sort -u`)).trim().split('\n');
  const ports = await listPorts(connections.vm);
  show('ports', ports);
  expect(ports.map((p) => `${p.protocol} ${p.port}`).sort()).toEqual(truth);
  expect(ports.find((p) => p.port === 2242)).toMatchObject({ protocol: 'tcp', reach: 'everywhere' });
  expect(await listPorts(connections.limited)).toEqual([expect.objectContaining({ port: 22, protocol: 'tcp', reach: 'everywhere' })]);
});

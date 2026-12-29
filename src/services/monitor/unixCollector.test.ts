jest.mock('../CommandGuard', () => ({ CommandGuard: { getInstance: () => guard } }));

import * as fs from 'fs';
import * as path from 'path';
import type { SSHConnection } from '../../connection/SSHConnection';
import { collectUnix, parseCheck, programName, slowScript } from './unixCollector';
import type { Snapshot } from './types';
import { judge } from './verdict';

var guard = { execWithDeadline: jest.fn() };

const NONCE = 'abc';
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', `${name}.txt`), 'utf8');
const real = (name: string): Snapshot => parseCheck(fixture(`${name}.check`), fixture(`${name}.slow`), NONCE, 5, 1100);
const print = (sections: Record<string, string>) => Object.entries(sections).map(([name, text]) => `===${name}:${NONCE}===\n${text ? `${text}\n` : ''}`).join('');

/** A server with two processors where 100 ticks pass in one second. Each test changes what it is about. */
const calm: Record<string, string> = {
  SELF: '900', HOST: 'web', OS: 'Linux 6.1\nPRETTY_NAME="Debian GNU/Linux 12"', UNIT: '100\n4096', LOAD: '0.10 0.20 0.30 1/80 900',
  MEM: 'MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 600 kB\nBuffers: 10 kB\nCached: 400 kB\nSwapTotal: 50 kB\nSwapFree: 40 kB',
  PSI: 'cpu some avg10=1.50 avg60=0.00 avg300=0.00 total=1\nmemory some avg10=0.25 avg60=0 avg300=0 total=1\nio some avg10=3.00 avg60=0 avg300=0 total=1',
  LIMIT: 'cpu.max max 100000\nmemory.max max\nmemory.current 5000', MEMBER: '', BLOCK: 'sda\ndm-0\nloop0\nzd0',
  ARGS: '  PID USER COMMAND\n    1 root /sbin/init\n   50 www /usr/bin/php worker.php',
  AT1: '1000.00 5', NET1: 'Inter-| Receive\n lo: 5 0 0 0 0 0 0 0 5 0\neth0: 1000 1 0 0 0 0 0 0 2000 1', IO1: '8 0 sda 10 0 100 50 20 0 200 70 0 100 9\n230 0 zd0 0 0 0 0 0 0 0 0 0 0 0\n253 0 dm-0 10 0 100 50 20 0 200 70 0 100 9',
  VM1: 'pswpin 10\noom_kill 1', PS1: '1 S 0 5 5 1 100 init\n50 R 1 100 20 5000 200 php',
  UP1: '1000.10 5', STAT1: 'cpu 100 0 100 1000 10 0 0 0 0 0\ncpu0 1\ncpu1 1\nprocs_running 4', CGROUP1: '',
  UP2: '1001.10 5', STAT2: 'cpu 180 10 130 1060 30 0 0 0 0 0\ncpu0 1\ncpu1 1\nprocs_running 3', CGROUP2: '',
  AT2: '1002.00 5', NET2: 'Inter-| Receive\n lo: 9 0 0 0 0 0 0 0 9 0\neth0: 3000 1 0 0 0 0 0 0 2400 1', IO2: '8 0 sda 14 0 300 90 26 0 600 230 0 1100 9\n230 0 zd0 9 0 9999 9 9 0 9999 9 0 999 9\n253 0 dm-0 99 0 999 99 99 0 999 99 0 1900 9',
  VM2: 'pswpin 20\noom_kill 1', PS2: '1 S 0 5 5 1 100 init\n50 R 1 270 30 5000 200 php', END: '',
};
const quick = { RUNNING: 'a.service loaded', FAILED: '', BOOTED: '1001 5', SYSTEMD: '', MOUNTS: '/dev/sda1 / ext4 rw 0 0', DF: '/dev/sda1 1000 900 50 95% /', INODES: '/dev/sda1 100 5 95 5% /', REMOTE: '', END: '' };
const check = (change: Record<string, string> = {}, slow: Record<string, string> | null = quick) =>
  parseCheck(print({ ...calm, ...change }), slow && print(slow), NONCE, 0, 0);
const disksOf = (change: Record<string, string>) => check({}, { ...quick, ...change }).disks;

describe('real servers', () => {
  it.each(['systemd', 'limited', 'busybox'])('%s', (name) => {
    const s = real(name);
    expect(s).toMatchObject({ host: `monitor-${name}`, system: 'linux', at: 5, tookMs: 1100 });
    expect(s.os).toMatch(/Rocky|Debian|Alpine/);
    expect(s.cpu!.busy).toBeGreaterThan(0);
    expect(s.disks![0]).toMatchObject({ mount: '/', network: false });
    expect(s.processes!.length).toBeGreaterThan(1);
    expect(s.processes!.filter((p) => /abc|^sleep [13]$|awk|df -|===/.test(p.command))).toEqual([]);
    expect(JSON.stringify(s)).not.toMatch(/NaN|Infinity/);
  });

  it('knows systemd, the failed service and the disk that does not answer', () => {
    const s = real('systemd');
    expect(s.services).toEqual({ running: 5, failed: [{ name: 'monitor-fails.service', description: 'Service that fails', reason: 'exit code 3', secondsAgo: expect.closeTo(77.2, 0) }] });
    expect(s.disks!.filter((d) => d.network).map((d) => [d.mount, d.usedPercent])).toEqual([['/monitor', expect.any(Number)], ['/mnt/dead', null]]);
    expect(real('busybox').services).toBeNull();
    expect(real('busybox').missing).toEqual(['services (this server does not use systemd)']);
  });

  it('measures a container against its limits', () => {
    expect(real('limited')).toMatchObject({ processors: 0.5, limits: { processors: 0.5, memory: 256 * 1024 ** 2 }, memory: { total: 256 * 1024 ** 2, swapTotal: null } });
  });
});

describe('processor', () => {
  it('counts what happened between the two samples', () => {
    const { cpu, processors } = check();
    expect(processors).toBe(2);
    // 90 user, 30 system, 60 idle, 20 waiting of 200 ticks
    expect(cpu).toEqual({ busy: 60, user: 45, system: 15, waiting: 10, stolen: 0, runnable: 2, load: [0.1, 0.2, 0.3], pressure: 1.5, throttled: null });
  });

  it('time in guests is not counted twice', () => {
    expect(check({ STAT1: 'cpu 0 0 0 0 0 0 0 0 0 0', STAT2: 'cpu 100 0 0 100 0 0 0 0 90 0' }).cpu!.busy).toBe(50);
  });

  it.each([
    ['version 2', { LIMIT: 'cpu.max 100000 100000', CGROUP1: 'usage_usec 1000000\nnr_periods 10\nnr_throttled 2', CGROUP2: 'usage_usec 1800000\nnr_periods 20\nnr_throttled 6' }],
    ['version 1', { LIMIT: 'cpu.cfs_quota_us 100000\ncpu.cfs_period_us 100000', CGROUP1: 'nr_periods 10\nnr_throttled 2\nusage_ns 1000000000', CGROUP2: 'nr_periods 20\nnr_throttled 6\nusage_ns 1800000000' }],
  ])('a limit in control groups %s', (_name, change) => {
    const s = check(change);
    expect(s).toMatchObject({ processors: 1, limits: { processors: 1, memory: null } });
    expect(s.cpu!.busy).toBeCloseTo(80);
    expect(s.cpu).toMatchObject({ throttled: 40, runnable: null, user: null });
  });

  it.each(['cpuset.cpus.effective 0', 'cpuset.cpus 1\ncpu.cfs_quota_us -1\ncpu.cfs_period_us 100000'])('a container that may use one of the processors: %s', (LIMIT) => {
    const s = check({ LIMIT, CGROUP1: 'usage_usec 1000000', CGROUP2: 'usage_usec 1800000' });
    expect(s).toMatchObject({ processors: 1, limits: { processors: 1, memory: null }, cpu: { throttled: null } });
    expect(s.cpu!.busy).toBeCloseTo(80);
    expect(check({ LIMIT: 'cpu.max 50000 100000\ncpuset.cpus.effective 0-1' }).processors).toBe(0.5);
    expect(check({ LIMIT: 'cpuset.cpus.effective 0-1' }).limits).toBeNull();
  });

  it('a limit above what the computer has is no limit', () => {
    expect(check({ LIMIT: 'cpu.max 400000 100000\nmemory.max 99999999999' }).limits).toBeNull();
  });
});

describe('memory', () => {
  it('says what programs can still get', () => {
    expect(check().memory).toEqual({
      total: 1000 * 1024, available: 600 * 1024, cache: 500 * 1024, swapTotal: 50 * 1024, swapUsed: 10 * 1024,
      swapIn: 10 * 4096 / 2, pressure: 0.25, killed: 1,
    });
  });

  it('old kernels and ZFS', () => {
    expect(check({ MEM: 'MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 10 kB\nCached: 400 kB' }).memory!.available).toBe(510 * 1024);
    expect(check({ ARC: 'c_min 4 102400\nsize 4 204800' }).memory!.available).toBe(700 * 1024);
  });

  it('more free swap than there is: not known, instead of less than nothing', () => {
    const swap = (total: number) => check({ MEM: `MemTotal: 1000 kB\nMemFree: 100 kB\nSwapTotal: ${total} kB\nSwapFree: 18446744073709551360 kB` }).memory!.swapUsed;
    expect(swap(50)).toBeNull();
    expect(swap(0)).toBe(0);
  });

  it('a container with its own /proc/meminfo: without the cache and the ended processes of its host', () => {
    const LXCFS = 'lxcfs /proc/meminfo fuse.lxcfs rw 0 0\nlxcfs /proc/uptime fuse.lxcfs rw 0 0';
    const ARC = 'c_min 4 102400\nsize 4 204800';
    expect(check({ LXCFS, ARC }).memory).toMatchObject({ available: 600 * 1024, killed: null });
    expect(check({ LXCFS, LIMIT: `memory.limit_in_bytes ${1000 * 1024}\nmemory.usage_in_bytes ${900 * 1024}\ninactive_file 5\ntotal_inactive_file ${100 * 1024}\noom_kill 2` }).memory)
      .toMatchObject({ total: 1000 * 1024, available: 200 * 1024, killed: 2 });
  });

  it.each([
    ['version 2', 'memory.max 1000\nmemory.current 700\ninactive_file 200\noom_kill 3'],
    ['version 1', 'memory.limit_in_bytes 1000\nmemory.usage_in_bytes 700\ntotal_inactive_file 200\noom_kill 3'],
  ])('a limit in control groups %s', (_name, LIMIT) => {
    expect(check({ LIMIT }).memory).toMatchObject({ total: 1000, available: 500, cache: 200, killed: 3, swapTotal: null });
  });
});

describe('processes', () => {
  it('measures now, not since the start', () => {
    expect(check().processes!.find((p) => p.pid === 50)).toEqual({
      pid: 50, user: 'www', name: 'php', command: '/usr/bin/php worker.php', cpu: 90, memory: 200 * 4096, seconds: 952, zombie: false,
    });
  });

  it('a number that was given to another process starts from zero', () => {
    const s = check({ PS2: '1 S 0 5 5 1 100 init\n50 R 1 30 0 100100 200 php' });
    expect(s.processes!.find((p) => p.pid === 50)!.cpu).toBeCloseTo(15);
  });

  it('names with spaces and brackets', () => {
    const s = check({ PS2: '1 S 0 5 5 1 100 init\n60 S 1 0 0 5 1 a) R (b', ARGS: 'PID USER COMMAND\n60 joe /opt/My App/run --x' });
    expect(s.processes!.find((p) => p.pid === 60)).toMatchObject({ command: '/opt/My App/run --x', user: 'joe' });
    expect(check({ PS2: '60 S 1 0 0 5 1 a) R (b', ARGS: '' }).processes![0]).toMatchObject({ name: 'a) R (b', command: 'a) R (b', user: null });
  });

  it('leaves out its own processes and what they started', () => {
    const s = check({
      ARGS: 'PID USER COMMAND\n900 me sh -c M=:abc;\n901 me sleep 1\n902 me grep x\n700 me sh -c M=:abc; slow\n701 me df -kP /\n50 www php',
      PS2: '1 S 0 0 0 1 1 init\n900 S 1 0 0 1 1 sh\n901 S 900 0 0 1 1 sleep\n902 S 901 0 0 1 1 grep\n700 S 1 0 0 1 1 sh\n701 D 700 0 0 1 1 df\n50 S 1 0 0 1 1 php',
    });
    expect(s.processes!.map((p) => p.pid)).toEqual([1, 50]);
  });

  it('a container that is told its own uptime but the start times of its host', () => {
    // Under lxcfs /proc/uptime starts with the container, the numbers in /proc/PID/stat with the host
    const PS = '1 S 0 5 5 90000000 100 init';
    const s = check({ PS1: PS, PS2: PS, LIMIT: 'memory.max 500000\nmemory.current 100000' });
    expect(s.processes![0].seconds).toBeNull();
    expect(s.uptimeSeconds).toBe(1001.1);
    // Rounding is not a wrong clock
    expect(check({ PS2: '1 S 0 5 5 100201 100 init' }).processes![0].seconds).toBe(0);
  });

  it('a container of lxcfs: its processes and services are as old as they are', () => {
    // The host runs for 500 seconds more than the container.
    const PS = '1 S 0 5 5 50000 100 init\n50 S 1 5 5 60000 100 php';
    const FAILED = 'Id=web.service\nResult=exit-code\nExecMainStatus=1\nStateChangeTimestampMonotonic=1401000000';
    const s = check({ PS1: PS, PS2: PS, LXCFS: 'lxcfs /proc/uptime fuse.lxcfs rw 0 0' }, { ...quick, FAILED });
    expect(s.processes!.map((p) => p.seconds)).toEqual([1002, 902]);
    expect(s.services!.failed![0].secondsAgo).toBe(100);
  });

  it('says that other accounts are hidden, and counts zombies', () => {
    const s = check({ PS2: '50 Z 1 0 0 1 0 php' });
    expect(s.processes![0].zombie).toBe(true);
    expect(s.missing).toEqual(['processes of other accounts (this server hides them)']);
  });

  it('short names', () => {
    expect(['postgres: checkpointer', '/usr/bin/node app.js', '[kworker/0:1]', '-bash', '/', 'sshd: joe@pts/0'].map(programName)).toEqual(['postgres', 'node', '[kworker/0:1]', 'bash', '/', 'sshd']);
  });
});

it('network speed without what is counted elsewhere', () => {
  const NET = (n: number) => ['lo', 'eth0', 'eth1', 'bond0', 'bond0.7', 'veth1', 'docker0'].map((i) => `  ${i}:${n} 0 0 0 0 0 0 0 ${n * 2} 0`).join('\n');
  const { network } = check({ NET1: NET(1000), NET2: NET(3000), MEMBER: 'eth0\neth1\nveth1' });
  expect(network!.map((n) => n.name)).not.toContain('lo');
  expect(network!.filter((n) => n.counted)).toEqual([{ name: 'bond0', receive: 1000, send: 2000, counted: true }]);
});

it('network cards are counted when there are any, whatever is built on top of them', () => {
  const NET = (n: number) => ['eth0', 'eth1', 'bond0', 'br-ex', 'ovs-system', 'vif1.0'].map((i) => `  ${i}:${n} 0 0 0 0 0 0 0 ${n} 0`).join('\n');
  const { network } = check({ NET1: NET(1000), NET2: NET(3000), MEMBER: 'eth0\neth1', CARD: 'eth0\neth1\nvif1.0' });
  expect(network!.filter((n) => n.counted).map((n) => n.name)).toEqual(['eth0', 'eth1']);
});

it('disk speed of the real disks only', () => {
  // 10 requests in 200 ms; 1000 of 2000 ms busy
  expect(check().diskActivity).toEqual({ reading: 200 * 256, writing: 400 * 256, busy: 50, latency: 20 });
});

it('a disk that finishes nothing is busy, also when the kernel only counts finished requests', () => {
  const IO = '8 0 sda 10 0 100 50 20 0 200 70 3 100 9';
  expect(check({ IO1: IO, IO2: IO }).diskActivity).toEqual({ reading: 0, writing: 0, busy: 100, latency: null });
  expect(check({ IO1: IO.replace(' 3 100', ' 0 100'), IO2: IO }).diskActivity).toMatchObject({ busy: 0 });
});

describe('disks', () => {
  it('names with spaces, second mounts, file entries', () => {
    expect(disksOf({
      MOUNTS: '/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /srv/my\\040files xfs rw 0 0\n/dev/sdb1 /srv xfs rw 0 0',
      DF: '/dev/sda1 1000 900 50 95% /\n/dev/sdb1 5000 1 4999 1% /srv/my files\n/dev/sdb1 5000 1 4999 1% /srv',
      INODES: '/dev/sda1 100 99 1 99% /\n/dev/sdb1 0 0 0 - /srv',
    })).toEqual([
      { mount: '/', size: 1000 * 1024, free: 50 * 1024, usedPercent: 95, inodesUsedPercent: 99, network: false },
      expect.objectContaining({ mount: '/srv', inodesUsedPercent: null }),
    ]);
  });

  it('memory used as a disk only when it runs full', () => {
    const MOUNTS = 'tmpfs /run tmpfs rw 0 0\ntmpfs /tmp tmpfs rw 0 0';
    expect(disksOf({ MOUNTS, DF: 'tmpfs 100 10 90 10% /run\ntmpfs 100 85 15 85% /tmp' })!.map((d) => d.mount)).toEqual(['/tmp']);
  });

  it('a network disk without an answer is shown as such', () => {
    const MOUNTS = '/dev/sda1 / ext4 rw 0 0\nnas:/a /a nfs4 rw 0 0\nnas:/b /mnt/b\\040b cifs rw 0 0';
    expect(disksOf({ MOUNTS, REMOTE: 'Filesystem 1024-blocks\nnas:/a 100 50 50 50% /a' })!.map((d) => [d.mount, d.usedPercent, d.network]))
      .toEqual([['/', 95, false], ['/a', 50, true], ['/mnt/b b', null, true]]);
  });

  it.each([
    ['GNU', 'no access', "df: /root/vol: Permission denied\ndf: '/root/my vol': Permission denied\ndf: /root/data: Permission denied"],
    ['busybox', 'could not be read', "df: /root/vol: can't find mount point\ndf: /root/my vol: can't find mount point\ndf: /root/data: can't find mount point"],
  ])('a disk that this account may not enter is not a silent disk: %s', (_name, why, refused) => {
    const lines = refused.split('\n');
    const s = check({}, {
      ...quick, MOUNTS: '/dev/sda1 / ext4 rw 0 0\nnas:/v /root/vol nfs4 rw 0 0\nnas:/v /vol nfs4 rw 0 0\nme@nas: /root/my\\040vol fuse.sshfs rw 0 0\n/dev/sdb1 /root/data xfs rw 0 0',
      DF: `/dev/sda1 1000 900 50 95% /\n${lines[2]}`, REMOTE: lines.slice(0, 2).join('\n'),
    });
    expect(s.disks!.map((d) => [d.mount, d.usedPercent])).toEqual([['/', 95], ['/vol', null]]);
    expect(s.missing).toEqual([`/root/vol (${why})`, `/root/my vol (${why})`, `/root/data (${why})`]);
  });

  it('a network disk that is broken is still reported', () => {
    expect(disksOf({ MOUNTS: 'nas:/v /a nfs4 rw 0 0\nme@x: /b fuse.sshfs rw 0 0', DF: '', REMOTE: 'df: /a: Stale file handle\ndf: /b: Transport endpoint is not connected' })!.map((d) => [d.mount, d.usedPercent])).toEqual([['/a', null], ['/b', null]]);
  });

  it('names the disks that were not asked or did not answer', () => {
    const MOUNTS = '/dev/sda1 / ext4 rw 0 0\n/dev/sda1 /var/bind ext4 rw 0 0\n/dev/sdb1 /data xfs rw 0 0\ntmpfs /run/user/0 tmpfs rw 0 0\noverlay /var/lib/docker/overlay2/x/merged overlay rw 0 0\nx /home/a/merged fuse.fuse-overlayfs rw 0 0\nnas:/a /a nfs4 rw 0 0';
    // The output ended before the network disks were asked
    const cut = parseCheck(print(calm), print({ ...quick, MOUNTS, DF: '/dev/sda1 1000 900 50 95% /' }).split('===REMOTE')[0], NONCE, 0, 0);
    expect(cut.disks!.map((d) => d.mount)).toEqual(['/']);
    expect(cut.missing).toEqual(['/data (no answer)', '/a (no answer)']);
    // One local disk hangs, so df was ended before it could tell about any of them
    const hangs = check({}, { ...quick, MOUNTS, DF: '', INODES: '', REMOTE: 'nas:/a 100 50 50 50% /a' });
    expect(hangs.disks!.map((d) => d.mount)).toEqual(['/a']);
    expect(hangs.missing).toEqual(['/ (no answer)', '/var/bind (no answer)', '/data (no answer)']);
  });

  describe('ZFS', () => {
    const M = 1024;
    const pool = {
      MOUNTS: 'tank/ROOT/u / zfs rw 0 0\ntank/home /home zfs rw 0 0\ntank/home /mnt/home zfs rw 0 0\ntank/small /srv/small zfs rw 0 0\nfast /fast zfs rw 0 0',
      // What is free is rounded to the record size of each part.
      DF: `tank/ROOT/u ${1100 * M} ${100 * M} ${1000 * M} 10% /\ntank/home ${9800 * M} ${8800 * M} ${1000 * M - 896} 90% /home\ntank/home ${9800 * M} ${8800 * M} ${1000 * M - 896} 90% /mnt/home\n`
        + `tank/small ${50 * M} ${50 * M} 0 100% /srv/small\nfast ${2000 * M} ${1000 * M} ${1000 * M} 50% /fast`, INODES: '',
    };
    const others = [expect.objectContaining({ mount: '/srv/small', usedPercent: 100 }), expect.objectContaining({ mount: '/fast', usedPercent: 50 })];

    it('the parts of a pool are one disk, a part with a quota is its own', () => {
      const [first, ...rest] = disksOf(pool)!;
      expect(first).toMatchObject({ mount: '/', free: 1000 * M * 1024, usedPercent: expect.closeTo(89.9), network: false });
      expect(rest).toEqual(others);
    });

    it('a pool is as full as ZFS says, with its volumes and what is not mounted', () => {
      const [first, ...rest] = disksOf({ ...pool, ZFS: `tank\t${19000 * M * 1024}\t${1000 * M * 1024}\nempty\t0\t0\nodd` })!;
      expect(first).toMatchObject({ mount: '/', size: 20000 * M * 1024, free: 1000 * M * 1024, usedPercent: 95 });
      expect(rest).toEqual(others);
    });
  });

  describe('ZFS while programs write', () => {
    const G = 1024 ** 2;
    const parts = (free: number[]) => ({
      MOUNTS: 'tank /tank zfs rw 0 0\ntank/a /tank/a zfs rw 0 0\ntank/b /tank/b zfs rw 0 0',
      DF: ['/tank', '/tank/a', '/tank/b'].map((mount, i) => `${mount.slice(1)} ${5 * G + free[i]} ${5 * G} ${free[i]} 38% ${mount}`).join('\n'), INODES: '',
      ZFS: `tank\t${992 * 1024 ** 3}\t${8 * 1024 ** 3}`,
    });
    it.each([
      ['between zfs list and df', [8 * G - 2048, 8 * G - 2048, 8 * G - 2048]], ['a lot at once', [7 * G, 7 * G, 7 * G]],
      ['while df looks at the parts', [8 * G, 8 * G - 90_000, 8 * G - 200_000]],
    ])('it stays one disk that is nearly full: %s', (_name, free) => {
      expect(disksOf(parts(free))).toEqual([expect.objectContaining({ mount: '/tank', size: 1000 * 1024 ** 3, usedPercent: expect.closeTo(99.2) })]);
    });
  });

  describe('busybox, which gives every mount of one file system the same name', () => {
    const row = (mount: string) => `share 1000 600 400 60% ${mount}`;
    const of = (MOUNTS: string, answers: string[]) => disksOf({ MOUNTS, DF: '', INODES: '', REMOTE: answers.map(row).join('\n') })!.map((d) => [d.mount, d.usedPercent]);

    it('folders of one share have all answered', () => {
      const MOUNTS = 'D:\\134 /w 9p rw 0 0\nD:\\134 /config 9p rw 0 0\nD:\\134 /data 9p rw 0 0';
      expect(of(MOUNTS, ['/w', '/w', '/w'])).toEqual([['/w', 60], ['/config', 60], ['/data', 60]]);
      // One did not, and nobody knows which
      expect(of(MOUNTS, ['/w', '/w'])).toEqual([['/w', 60], ['/config', null], ['/data', null]]);
    });

    it('folders of one server too, but not those of another one', () => {
      const MOUNTS = 'nas:/v/a /a nfs4 rw 0 0\nnas:/v/b /b nfs4 rw 0 0\nold:/v /old nfs4 rw 0 0';
      expect(of(MOUNTS, ['/a', '/a'])).toEqual([['/a', 60], ['/b', 60], ['/old', null]]);
    });

    it('a mount on top of another one stands for no third one', () => {
      expect(of('nas:/a /a nfs4 rw 0 0\nnas:/a /a nfs4 rw 0 0\nnas:/b /b nfs4 rw 0 0', ['/a', '/a'])).toEqual([['/a', 60], ['/b', null]]);
    });
  });

  it('an answer that was cut off keeps what had arrived', () => {
    const slow = print(quick).split('===INODES')[0];
    expect(parseCheck(print(calm), slow, NONCE, 0, 0).disks).toEqual([expect.objectContaining({ mount: '/', inodesUsedPercent: null })]);
  });
});

describe('services', () => {
  const block = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n');
  it('one that ends and is started again and again has failed too', () => {
    const FAILED = [
      { Id: 'web.service', Description: 'Web', SubState: 'auto-restart', Result: 'exit-code', ExecMainStatus: '1', StateChangeTimestampMonotonic: '999000000' },
      { Id: 'every-minute.service', Description: 'Ends as it should', SubState: 'auto-restart', Result: 'success', ExecMainStatus: '0', StateChangeTimestampMonotonic: '999000000' },
      { Id: 'mnt-data.mount', Description: '/mnt/data', SubState: 'failed', Result: 'exit-code', ExecMainStatus: '32', StateChangeTimestampMonotonic: '1000000' },
    ].map(block).join('\n\n');
    expect(check({}, { ...quick, FAILED }).services!.failed).toEqual([
      { name: 'web.service', description: 'Web', reason: 'exit code 1, waiting to start again', secondsAgo: 2 },
      { name: 'mnt-data.mount', description: '/mnt/data', reason: 'exit code 32', secondsAgo: 1000 },
    ]);
    expect(slowScript(NONCE)).toContain('--state=failed,auto-restart');
  });
});

describe('what is not known', () => {
  it('is null and is named, never zero', () => {
    const s = parseCheck(print({ HOST: 'x', OS: 'Linux', STAT2: '', END: '' }), null, NONCE, 0, 0);
    expect(s).toMatchObject({ cpu: null, memory: null, disks: null, network: null, processes: null, services: null, diskActivity: null, uptimeSeconds: null });
    expect(s.missing).toEqual(['processor use', 'disks (no answer)', 'services (no answer)', 'memory', 'processes']);
  });

  it('services that did not answer are not services without systemd', () => {
    expect(check({}, { SYSTEMD: '', MOUNTS: '', DF: '', END: '' }).missing).toContain('services (no answer)');
    const { SYSTEMD: _s, RUNNING: _r, FAILED: _f, BOOTED: _b, ...without } = quick;
    expect(check({}, without).missing).toEqual(['services (this server does not use systemd)']);
  });

  it('text printed by the server cannot pass for a section', () => {
    const s = check({ PS2: '1 S 0 0 0 1 1 init\n50 S 1 0 0 1 1 ===END:xyz===', ARGS: 'PID\n50 joe ===HOST:nope===' });
    expect(s.host).toBe('web');
    expect(s.processes).toHaveLength(2);
  });
});

it('macOS', () => {
  const s = real('macos');
  expect(s).toMatchObject({
    system: 'unix', os: 'macOS 15.1', processors: 8, uptimeSeconds: 86400,
    cpu: { busy: 40.5, load: [2.5, 2, 1.5] }, memory: { total: 16 * 1024 ** 3, available: 316000 * 16384, swapUsed: 1024 ** 3 },
  });
  expect(s.processes).toEqual([expect.objectContaining({ pid: 1, seconds: 93784 }), expect.objectContaining({ pid: 70, cpu: 88.5, user: 'me' })]);
  // Not the disk image that is open: it is always full
  expect(s.disks!.map((d) => d.mount)).toEqual(['/', '/System/Volumes/Data', '/Volumes/USB']);
  expect(judge(s)).toEqual([]);
});

it('FreeBSD', () => {
  const s = real('freebsd');
  expect(s).toMatchObject({ os: 'FreeBSD 14.1-RELEASE', cpu: { busy: 2, user: 1, system: 1, load: [0.21, 0.3, 0.28] }, uptimeSeconds: 864000 });
  // Pages that are free or can be, and what the cache of ZFS can give back
  expect(s.memory).toMatchObject({ total: 34253414400, available: 480000 * 4096 + 19 * 1024 ** 3 });
  expect(s.processes!.map((p) => p.name)).toEqual(['[kernel]', 'init', 'postgres']);
  expect(s.disks).toEqual([
    expect.objectContaining({ mount: '/', size: 410000096 * 1024, free: 100000000 * 1024, usedPercent: expect.closeTo(75.6, 1) }),
    expect.objectContaining({ mount: '/srv/backup', usedPercent: 98 }), expect.objectContaining({ mount: '/boot/efi' }),
  ]);
  expect(s.missing).toEqual(['network speed', 'services', '/mnt/nas (not measured)']);
  expect(judge(s).map((f) => f.id)).toEqual(['disk-full:/srv/backup']);
});

describe('collectUnix', () => {
  const connection = { id: 'c', host: { name: 'web' } } as unknown as SSHConnection;
  /** Answers both commands with the word that each command really carries */
  const answer = (main: (n: string) => unknown, slow: (n: string) => unknown) => guard.execWithDeadline.mockImplementation(async (_c, command: string) => {
    const nonce = /M=:([0-9a-f]+);/.exec(command)![1];
    return (command.includes('E STAT') ? main : slow)(nonce);
  });
  const done = (sections: Record<string, string>) => (nonce: string) => ({ stdout: print(sections).replace(/:abc=/g, `:${nonce}=`), stderr: '', code: 0, finished: true });

  it('still answers when the disks never do', async () => {
    answer(done(calm), () => { throw new Error('lost'); });
    const s = await collectUnix(connection);
    expect(s.cpu!.busy).toBe(60);
    expect(s).toMatchObject({ disks: null, services: null, missing: ['disks (no answer)', 'services (no answer)'] });
  });

  it('asks for the numbers first and dates them when they arrive, not when the disks have answered', async () => {
    const asked: string[] = [];
    let answeredAt = 0;
    answer((n) => { asked.push('main'); answeredAt = Date.now(); return done(calm)(n); },
      async (n) => { asked.push('slow'); await new Promise((r) => setTimeout(r, 400)); return done(quick)(n); });
    const s = await collectUnix(connection);
    expect(asked).toEqual(['main', 'slow']);
    expect(s.at - answeredAt).toBeLessThan(200);
    expect(s.tookMs).toBeGreaterThanOrEqual(390);
    expect(s.disks).toHaveLength(1);
  });

  it('leaves no rejection behind when both commands fail', async () => {
    const lost = jest.fn();
    process.on('unhandledRejection', lost);
    answer(() => { throw new Error('main lost'); }, async () => { await new Promise((r) => setTimeout(r, 20)); throw new Error('slow lost'); });
    await expect(collectUnix(connection)).rejects.toThrow('main lost');
    await new Promise((r) => setTimeout(r, 60));
    process.off('unhandledRejection', lost);
    expect(lost).not.toHaveBeenCalled();
  });

  it('rejects when there is nothing to show', async () => {
    answer(() => ({ stdout: '', stderr: '', code: null, finished: false }), done(quick));
    await expect(collectUnix(connection)).rejects.toThrow('No answer in 10 seconds');
    answer(() => ({ stdout: 'This account is currently not available.', stderr: 'refused', code: 1, finished: true }), done(quick));
    await expect(collectUnix(connection)).rejects.toThrow('web did not run the check. refused');
  });
});

import { judge, LIMITS } from './verdict';
import type { CpuUse, DiskUse, MemoryUse, ProcessUse, Snapshot } from './types';

const GB = 1024 ** 3;
const cpu = (change: Partial<CpuUse> = {}): CpuUse => ({
  busy: 5, user: 3, system: 2, waiting: 0, stolen: 0, runnable: 1, load: [0.1, 0.1, 0.1], pressure: 0, throttled: null, ...change,
});
const memory = (change: Partial<MemoryUse> = {}): MemoryUse => ({
  total: 16 * GB, available: 12 * GB, cache: 8 * GB, swapTotal: 4 * GB, swapUsed: 0, swapIn: 0, pressure: 0, killed: 0, ...change,
});
const disk = (change: Partial<DiskUse> = {}): DiskUse => ({
  mount: '/', size: 80 * GB, free: 40 * GB, usedPercent: 50, inodesUsedPercent: 5, network: false, ...change,
});
const proc = (change: Partial<ProcessUse> = {}): ProcessUse => ({
  pid: 4121, user: 'www', name: 'convert', command: 'convert a b', cpu: 1, memory: GB, seconds: 60, zombie: false, ...change,
});
const calm = (change: Partial<Snapshot> = {}): Snapshot => ({
  at: 1, tookMs: 1200, system: 'linux', host: 'web', os: 'Debian', processors: 4, uptimeSeconds: 90000, limits: null,
  cpu: cpu(), memory: memory(), disks: [disk()], diskActivity: { reading: 0, writing: 0, busy: 1, latency: 1 }, diskPressure: 0,
  network: [], services: { running: 40, failed: [] }, processes: [proc()], missing: [], ...change,
});
const ids = (snapshot: Snapshot, before?: Snapshot) => judge(snapshot, before).map((f) => f.id);
const words = (snapshot: Snapshot) => judge(snapshot).map((f) => [f.title, ...f.text.map((t) => (typeof t === 'string' ? t : t.code))].join(' ')).join('\n');

describe('judge', () => {
  it('finds nothing in a calm server', () => { expect(judge(calm())).toEqual([]); });

  it('never makes a finding of something that is not known', () => {
    const nothing = calm({
      processors: null, uptimeSeconds: null, cpu: null, memory: null, disks: null, diskActivity: null, diskPressure: null,
      network: null, services: null, processes: null,
    });
    expect(judge(nothing, nothing)).toEqual([]);
    expect(judge(calm({
      cpu: cpu({ busy: null, stolen: null, throttled: null, runnable: null, pressure: null }),
      memory: memory({ swapIn: null, pressure: null, killed: null }),
      disks: [disk({ inodesUsedPercent: null })], diskActivity: { reading: 0, writing: 0, busy: null, latency: null },
      services: { running: 3, failed: null },
    }))).toEqual([]);
  });

  describe('processor', () => {
    const busy = [proc({ cpu: 361 })];
    it.each<[string, Partial<CpuUse>, string[]]>([
      ['more tasks than processors', { busy: 90, runnable: 5 }, ['cpu-bottleneck']],
      ['tasks that wait', { busy: 90, runnable: null, pressure: 20 }, ['cpu-bottleneck']],
      ['no queue', { busy: 100, runnable: 4, pressure: 19 }, ['cpu-full']],
      ['a queue without load', { busy: 89, runnable: 9, pressure: 60 }, []],
      ['held back at a limit', { busy: 40, throttled: 26 }, ['cpu-limit']],
      ['hardly held back', { busy: 40, throttled: 25 }, []],
      ['time taken by the host', { busy: 95, runnable: 4, stolen: 11 }, ['cpu-full', 'stolen']],
      ['little time taken by the host', { busy: 95, runnable: 4, stolen: 10 }, ['cpu-full']],
    ])('%s', (_name, change, expected) => {
      expect(ids(calm({ cpu: cpu(change), processes: busy }))).toEqual(expected);
    });

    it('names the process, its share and the queue', () => {
      expect(words(calm({ cpu: cpu({ busy: 98, runnable: 13 }), processes: [proc({ pid: 1, cpu: 3 }), ...busy] })))
        .toBe('CPU is the bottleneck right now convert  (process 4121) is using 3.6 of 4 cores , and 9 tasks are waiting for a turn.');
    });

    it('time taken by the host is a share of all time, not of what was asked for', () => {
      expect(words(calm({ cpu: cpu({ stolen: 15 }), processes: [] }))).toBe('The host takes processor time away Other machines on the same host took 15% of the processor time of this virtual machine.');
    });

    it('does not use the queue of the host for a container with a limit', () => {
      expect(ids(calm({ processors: 1.5, limits: { processors: 1.5, memory: null }, cpu: cpu({ busy: 95, runnable: 40, pressure: 50 }), processes: [] }))).toEqual(['cpu-full']);
    });

    it('a process that fills one of several cores is mentioned, but is not called a problem', () => {
      const [finding] = judge(calm({ processes: [proc({ cpu: LIMITS.oneProcess })] }));
      expect(finding).toMatchObject({ id: 'one-process', level: 'note' });
      expect(ids(calm({ processes: [proc({ cpu: 89 })] }))).toEqual([]);
      // More than one core: it can use several
      expect(ids(calm({ processors: 16, processes: [proc({ cpu: 350 })] }))).toEqual([]);
      expect(ids(calm({ processors: 1, processes: [proc({ cpu: 89.9 })] }))).toEqual([]);
    });
  });

  describe('memory', () => {
    it.each<[string, Partial<MemoryUse>, string[]]>([
      ['low and swapping', { available: 1.5 * GB, swapIn: LIMITS.swapIn }, ['memory-short']],
      ['low and waiting', { available: 1.5 * GB, pressure: 10 }, ['memory-short']],
      ['low only', { available: 1.5 * GB, swapIn: LIMITS.swapIn - 1, pressure: 9 }, ['memory-little']],
      ['swapping with room left', { available: 1.6 * GB, swapIn: 1e9, pressure: 50 }, []],
      ['a small share of a lot', { total: 512 * GB, available: 48 * GB, swapIn: 300 * 1024, pressure: 10 }, []],
      ['ended before', { killed: 2 }, ['killed-before']],
    ])('%s', (_name, change, expected) => { expect(ids(calm({ memory: memory(change) }))).toEqual(expected); });

    it('tells a process that was ended just now from one that was ended before', () => {
      const now = calm({ memory: memory({ killed: 3, available: GB }) });
      expect(ids(now, calm({ memory: memory({ killed: 2 }) }))).toEqual(['killed-now', 'memory-little']);
      expect(ids(now, calm({ memory: memory({ killed: 3 }) }))).toEqual(['memory-little', 'killed-before']);
      expect(ids(now, calm({ memory: memory({ killed: null }) }))).toEqual(['memory-little', 'killed-before']);
    });

    it('does not say that the server ran out when it has room: a container can have reached its own limit', () => {
      const before = calm({ memory: memory({ killed: 2 }) });
      const [finding] = judge(calm({ memory: memory({ killed: 3 }) }), before);
      expect(finding).toMatchObject({ id: 'killed-now', level: 'warn', title: '1 process was just ended for lack of memory' });
      expect(finding.text.join('')).toContain('a container or service reached its own limit');
      // The counter of a container is about that container
      expect(judge(calm({ memory: memory({ killed: 3 }), limits: { processors: null, memory: 16 * GB } }), before)[0]).toMatchObject({ level: 'bad' });
    });
  });

  describe('disks', () => {
    it.each<[string, Partial<DiskUse>, Array<[string, string]>]>([
      ['critical', { usedPercent: 98, free: 1.6 * GB }, [['disk-full:/', 'bad']]],
      ['nearly full', { usedPercent: 91, free: 7 * GB }, [['disk-full:/', 'warn']]],
      ['97%', { usedPercent: 97, free: 2.4 * GB }, [['disk-full:/', 'warn']]],
      ['90%', { usedPercent: 90, free: 8 * GB }, []],
      ['98% of a very large disk', { size: 10000 * GB, usedPercent: 98, free: 200 * GB }, []],
      ['out of file entries', { inodesUsedPercent: 100 }, [['disk-full:/', 'bad']]],
      ['no answer', { size: null, free: null, usedPercent: null, inodesUsedPercent: null, network: true }, [['disk-silent:/', 'warn']]],
    ])('%s', (_name, change, expected) => {
      expect(judge(calm({ disks: [disk(change)] })).map((f) => [f.id, f.level])).toEqual(expected);
    });

    it('says when it is the file entries that run out', () => {
      expect(words(calm({ disks: [disk({ inodesUsedPercent: 100 })] }))).toBe('/ is full 100% of its file entries are in use.  No new file can be created there, although there is space.');
    });

    it('does not call a disk with room left full', () => {
      expect(words(calm({ disks: [disk({ usedPercent: 100, free: 50 * 1024 ** 2 })] }))).toContain('/ is nearly full 50 MB of 80 GB is left.');
      expect(words(calm({ disks: [disk({ usedPercent: 100, free: 0 })] }))).toContain('/ is full No space is left.');
    });

    it.each<[string, Partial<Snapshot>, string[]]>([
      ['pressure', { diskPressure: 20 }, ['disk-slow']],
      ['busy and slow', { diskActivity: { reading: 1, writing: 1, busy: 60, latency: 20 } }, ['disk-slow']],
      ['busy but fast', { diskActivity: { reading: 1e9, writing: 1, busy: 100, latency: 0.2 } }, []],
      ['nothing finished while a task waited', { cpu: cpu({ waiting: 25 }), diskActivity: { reading: 0, writing: 0, busy: 100, latency: null } }, ['disk-slow']],
      // Some kernels report an idle disk as busy
      ['nothing finished and nobody waited', { cpu: cpu({ waiting: 1 }), diskActivity: { reading: 0, writing: 0, busy: 100, latency: null } }, []],
      ['slow but idle', { diskActivity: { reading: 1, writing: 1, busy: 3, latency: 400 } }, []],
    ])('%s', (_name, change, expected) => { expect(ids(calm(change))).toEqual(expected); });
  });

  it('says that a disk finished nothing', () => {
    expect(words(calm({ cpu: cpu({ waiting: 100 }), diskActivity: { reading: 0, writing: 0, busy: 100, latency: null } }))).toContain('The busiest disk did not finish a single request while it was measured.');
  });

  it.each([
    [['a.mount'], '1 mount has failed'], [['a.timer', 'b.timer'], '2 timers have failed'], [['a.service', 'b.mount'], '2 units have failed'], [['a.service', 'b.service'], '2 services have failed'],
  ])('calls %j what they are', (names, title) => {
    const failed = names.map((name) => ({ name, description: '', reason: null, secondsAgo: null }));
    expect(judge(calm({ services: { running: 3, failed } }))[0].title).toBe(title);
  });

  it('names a failed service, when it stopped and why', () => {
    const failed = [{ name: 'nginx.service', description: 'web', reason: 'exit code 1', secondsAgo: 725 }];
    expect(words(calm({ services: { running: 3, failed } }))).toBe('1 service has failed nginx.service  stopped 12 minutes ago (exit code 1).');
  });

  it('mentions a recent start', () => {
    expect(ids(calm({ uptimeSeconds: 3599 }))).toEqual(['just-started']);
    expect(ids(calm({ uptimeSeconds: 3600 }))).toEqual([]);
  });

  it('puts what stops the server first, and notes last', () => {
    const everything = calm({
      uptimeSeconds: 60, cpu: cpu({ busy: 99, runnable: 40, stolen: 30 }), diskPressure: 50,
      memory: memory({ available: 0.1 * GB, pressure: 60, killed: 4 }),
      disks: [disk({ mount: '/a', usedPercent: 92, free: 6 * GB }), disk({ mount: '/b', usedPercent: 100, free: 0 })],
      services: { running: 1, failed: [{ name: 'x', description: '', reason: null, secondsAgo: null }] },
    });
    expect(ids(everything, calm({ memory: memory({ killed: 1 }) }))).toEqual([
      'killed-now', 'disk-full:/b', 'memory-short', 'cpu-bottleneck', 'disk-slow', 'services-failed', 'stolen', 'disk-full:/a', 'just-started',
    ]);
    expect(words(everything)).not.toMatch(/healthy|undefined|NaN|null/);
  });
});

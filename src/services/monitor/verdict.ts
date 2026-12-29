import { formatBytes, formatCount, formatDuration, formatPercent } from './format';
import type { DiskUse, Finding, Phrase, ProcessUse, Snapshot } from './types';

/**
 * Where a number becomes a finding. The pressure, waiting and size limits are judgement calls,
 * not published standards: they are together here so that they can be discussed and changed.
 */
export const LIMITS = {
  /** Percent of all processors */
  cpuBusy: 90,
  /** Percent of time in which tasks waited, over the last 10 seconds */
  cpuPressure: 20,
  memoryPressure: 10,
  diskPressure: 20,
  /** Percent of one processor. Above the second number it uses more than one. */
  oneProcess: 90,
  oneProcessMost: 110,
  /** Percent of the periods in which a container was held back */
  throttled: 25,
  stolen: 10,
  /** Percent of memory still available */
  memoryAvailable: 10,
  /** Above this much there is room, whatever the percentage says */
  memoryEnough: 4 * 1024 ** 3,
  /** Bytes per second read back from swap. A page now and then means nothing. */
  swapIn: 256 * 1024,
  diskUsed: 90,
  diskEnough: 50 * 1024 ** 3,
  diskUsedCritical: 97,
  diskEnoughCritical: 10 * 1024 ** 3,
  /** Percent of time that the busiest disk worked, and milliseconds per request */
  diskBusy: 60,
  diskLatency: 20,
  /** Seconds */
  justStarted: 3600,
} as const;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function top(snapshot: Snapshot, by: 'cpu' | 'memory'): ProcessUse | undefined {
  return (snapshot.processes ?? []).filter((p) => p[by] !== null).sort((a, b) => b[by]! - a[by]!)[0];
}

const processorShare = (percent: number) => (percent / 100).toFixed(1).replace(/\.0$/, '');

function isFull(disk: DiskUse, used: number, enough: number): boolean {
  const space = disk.usedPercent !== null && disk.usedPercent > used && disk.free !== null && disk.free < enough;
  return space || (disk.inodesUsedPercent !== null && disk.inodesUsedPercent > used);
}

/** Fullest first; a disk that did not answer comes before all others. */
export function byFullness(a: DiskUse, b: DiskUse): number {
  const rank = (d: DiskUse) => (d.usedPercent === null ? 1000 : Math.max(d.usedPercent, d.inodesUsedPercent ?? 0));
  return rank(b) - rank(a) || a.mount.localeCompare(b.mount);
}

function diskFinding(disk: DiskUse, level: 'bad' | 'warn'): Finding {
  const inodes = !isFull({ ...disk, inodesUsedPercent: null }, LIMITS.diskUsed, LIMITS.diskEnough);
  const full = inodes ? disk.inodesUsedPercent === 100 : disk.free === 0;
  const text: Phrase = inodes
    ? [`${formatPercent(disk.inodesUsedPercent!)} of its file entries are in use. `,
      full ? 'No new file can be created there, although there is space.' : 'When they run out, no new file can be created, although there is space.']
    : [full ? 'No space is left.' : `${formatBytes(disk.free!)} of ${formatBytes(disk.size!)} is left.`,
      level === 'bad' ? ' Programs that write there will start to fail.' : ''];
  return {
    id: `disk-full:${disk.mount}`, level, row: 'disk', title: `${disk.mount} is ${full ? 'full' : 'nearly full'}`,
    text, state: full ? 'Full' : 'Nearly full', folder: disk.mount,
  };
}

/**
 * What is wrong in this snapshot, the most important first. `before` is the previous snapshot of
 * the same server. Something that is not known never becomes a finding.
 */
export function judge(now: Snapshot, before?: Snapshot | null): Finding[] {
  const { cpu, memory, disks, services } = now;
  const found: Finding[] = [];
  const add = (finding: Finding) => { found.push(finding); };

  // The order in which things are added is their weight within one level.
  const killedBefore = before?.memory?.killed ?? null;
  const justKilled = memory?.killed != null && killedBefore !== null ? memory.killed - killedBefore : 0;
  const share = memory && memory.total > 0 ? memory.available * 100 / memory.total : 100;
  const low = share < LIMITS.memoryAvailable && memory!.available < LIMITS.memoryEnough;
  if (justKilled > 0) {
    // The counter of a server includes processes that a container or service ended at its own limit.
    const ranOut = low || !!now.limits?.memory;
    add({
      id: 'killed-now', level: ranOut ? 'bad' : 'warn', row: 'memory', state: ranOut ? 'Ran out' : 'Process ended',
      title: `${plural(justKilled, 'process was', 'processes were')} just ended for lack of memory`,
      text: [ranOut ? 'The system ran out of memory between the last two checks and ended a program to go on.'
        : 'Either the server was short of memory for a moment, or a container or service reached its own limit. The kernel log of the server has the details.'],
    });
  }

  for (const disk of [...(disks ?? [])].sort(byFullness)) {
    if (isFull(disk, LIMITS.diskUsedCritical, LIMITS.diskEnoughCritical)) { add(diskFinding(disk, 'bad')); }
  }

  if (memory && low) {
    const swapping = (memory.swapIn ?? 0) >= LIMITS.swapIn;
    const waiting = (memory.pressure ?? 0) >= LIMITS.memoryPressure;
    const user = top(now, 'memory');
    const holder: Phrase = user ? [' ', { code: user.name }, ` (process ${user.pid}) holds ${formatBytes(user.memory!)}.`] : [];
    const left = `${formatBytes(memory.available)} of ${formatBytes(memory.total)} is available`;
    if (swapping || waiting) {
      add({
        id: 'memory-short', level: 'bad', row: 'memory', title: 'Memory is short', state: 'Short',
        text: [`Only ${left}, and ${swapping ? 'the server is moving memory to and from the disk' : 'programs are waiting for memory'}.`, ...holder],
      });
    } else {
      add({ id: 'memory-little', level: 'warn', row: 'memory', title: 'Little memory is left', state: 'Little left', text: [`${left}.`, ...holder] });
    }
  }

  if (cpu?.busy != null) {
    const user = top(now, 'cpu');
    const processors = now.processors;
    const using: Phrase = user && user.cpu! >= 1
      ? [{ code: user.name }, ` (process ${user.pid}) is using ${processorShare(user.cpu!)}${processors ? ` of ${formatCount(processors)}` : ''} ${processors === 1 ? 'core' : 'cores'}`]
      : [];
    const held = (cpu.throttled ?? 0) > LIMITS.throttled;
    if (held) {
      add({
        id: 'cpu-limit', level: 'bad', row: 'cpu', title: 'This container is hitting its CPU limit', state: 'At its limit',
        text: [`It was held back in ${formatPercent(cpu.throttled!)} of the last periods.`, ...(using.length ? [' ', ...using, '.'] : [])],
      });
    } else if (cpu.busy >= LIMITS.cpuBusy) {
      // A container sees the queue of its host, which says nothing about its own limit.
      const waiting = !now.limits?.processors && cpu.runnable !== null && processors !== null ? cpu.runnable - processors : 0;
      const queued = waiting > 0 || (!now.limits?.processors && (cpu.pressure ?? 0) >= LIMITS.cpuPressure);
      const queue = waiting > 0 ? `${plural(waiting, 'task is', 'tasks are')} waiting for a turn` : queued ? 'tasks are waiting for a turn' : '';
      const text: Phrase = using.length ? [...using, queue ? `, and ${queue}.` : '.']
        : [queue ? `${queue[0].toUpperCase()}${queue.slice(1)}.` : `${formatPercent(cpu.busy)} of the processors is in use.`];
      add(queued
        ? { id: 'cpu-bottleneck', level: 'bad', row: 'cpu', title: 'CPU is the bottleneck right now', state: 'Bottleneck', text }
        : { id: 'cpu-full', level: 'warn', row: 'cpu', title: 'CPU is fully used right now', state: 'Fully used', text });
    } else if (user && user.cpu! >= LIMITS.oneProcess && user.cpu! <= LIMITS.oneProcessMost && processors !== 1) {
      add({
        id: 'one-process', level: 'note', row: 'cpu', title: 'One process keeps a whole core busy', state: '',
        text: [...using, '. A program that uses only one core cannot get any faster.'],
      });
    }
    if ((cpu.stolen ?? 0) > LIMITS.stolen) {
      add({
        id: 'stolen', level: 'warn', row: 'cpu', title: 'The host takes processor time away', state: 'Held back',
        text: [`Other machines on the same host took ${formatPercent(cpu.stolen!)} of the processor time of this virtual machine.`],
      });
    }
  }

  const activity = now.diskActivity;
  // Without a time per request, no request was finished. Some kernels report that of an idle disk too,
  // so it only counts when a task waited for a disk at least half of the time.
  const stuck = activity?.latency === null && (cpu?.waiting ?? 0) * (now.processors ?? 1) >= 50;
  const slowDisk = !!activity && (activity.busy ?? 0) >= LIMITS.diskBusy && (stuck || (activity.latency ?? 0) >= LIMITS.diskLatency);
  if ((now.diskPressure ?? 0) >= LIMITS.diskPressure || slowDisk) {
    add({
      id: 'disk-slow', level: 'bad', row: 'disk', title: 'Programs are waiting for the disk', state: 'Bottleneck',
      text: [
        slowDisk && stuck ? 'The busiest disk did not finish a single request while it was measured.'
          : slowDisk ? `The busiest disk worked ${formatPercent(activity!.busy!)} of the time and took ${Math.round(activity!.latency!)} ms per request.`
          : `Programs waited for a disk in ${formatPercent(now.diskPressure!)} of the last 10 seconds.`,
        activity ? ` Reading ${formatBytes(activity.reading)}/s, writing ${formatBytes(activity.writing)}/s.` : '',
      ],
    });
  }

  const failed = services?.failed ?? [];
  if (failed.length) {
    const [first] = failed;
    // Mounts, timers and sockets can fail too.
    const kinds = new Set(failed.map((s) => /\.([a-z]+)$/.exec(s.name)?.[1] ?? 'service'));
    const kind = kinds.size === 1 ? [...kinds][0] : 'unit';
    const when = first.secondsAgo === null ? '' : ` ${formatDuration(first.secondsAgo)} ago`;
    add({
      id: 'services-failed', level: 'bad', row: 'services', state: `${failed.length} failed`,
      title: `${plural(failed.length, `${kind} has`, `${kind}s have`)} failed`,
      text: failed.length === 1
        ? [{ code: first.name }, ` stopped${when}${first.reason ? ` (${first.reason})` : ''}.`]
        : failed.flatMap((s, i): Phrase => (i ? [', ', { code: s.name }] : [{ code: s.name }])),
    });
  }

  for (const disk of [...(disks ?? [])].sort(byFullness)) {
    if (disk.usedPercent === null) {
      add({
        id: `disk-silent:${disk.mount}`, level: 'warn', row: 'disk', title: `${disk.mount} did not answer`, state: 'No answer',
        text: [disk.network ? 'This network disk gave no answer. ' : 'This disk gave no answer. ', 'Programs that use it can hang.'],
      });
    } else if (isFull(disk, LIMITS.diskUsed, LIMITS.diskEnough) && !found.some((f) => f.id === `disk-full:${disk.mount}`)) {
      add(diskFinding(disk, 'warn'));
    }
  }

  if (memory?.killed && !justKilled) {
    add({
      id: 'killed-before', level: 'note', row: 'memory', state: '',
      title: `${plural(memory.killed, 'process was', 'processes were')} ended for lack of memory since the last start`,
      text: ['The kernel log of the server has the details.'],
    });
  }
  if (now.uptimeSeconds !== null && now.uptimeSeconds < LIMITS.justStarted) {
    add({
      id: 'just-started', level: 'note', row: null, title: `Started ${formatDuration(now.uptimeSeconds)} ago`, state: '',
      text: ['If you did not restart it, find out why it did.'],
    });
  }

  const weight = { bad: 0, warn: 1, note: 2 };
  return found.map((f, i) => ({ f, i })).sort((a, b) => weight[a.f.level] - weight[b.f.level] || a.i - b.i).map(({ f }) => f);
}

import type { SSHConnection } from '../../connection/SSHConnection';
import { diagLog, infoLog } from '../../utils/diagnosticLog';
import { shCommand } from '../../utils/remoteShell';
import { CommandGuard } from '../CommandGuard';
import { linesOf, makeNonce, readSections, WAITING, WATCHDOG, withSections, type Sections } from './script';
import type { CpuUse, DiskActivity, DiskUse, FailedService, MemoryUse, NetworkUse, ProcessUse, Snapshot } from './types';

export const CHECK_DEADLINE_MS = 10_000;
export const DISKS_DEADLINE_MS = 8_000;

/**
 * pid, state, parent, user ticks, system ticks, start, pages, name. The name can hold spaces and
 * brackets, so the numbers are counted from its last bracket. Nothing is added up here: old
 * versions of awk write large sums as 2.1e+09.
 */
const PROCESS_AWK = `awk '{s=index($0,"(");match($0,/.*[)]/);e=RLENGTH;p=$1;n=substr($0,s+1,e-s-1);$0=substr($0,e+2);print p,$1,$2,$12,$13,$20,$22,n}'`;

/**
 * Everything that answers at once. The two samples of the processors are next to the pause, so
 * that the work of this script itself is not counted.
 */
const LINUX_CHECK = `
  A() { E UP$1; cat /proc/uptime; E STAT$1; grep -E "^(cpu|procs_running)" /proc/stat;
  E CGROUP$1; cat /sys/fs/cgroup/cpu.stat 2>/dev/null || cat /sys/fs/cgroup/cpu/cpu.stat 2>/dev/null;
  [ -r /sys/fs/cgroup/cpuacct/cpuacct.usage ] && echo "usage_ns $(cat /sys/fs/cgroup/cpuacct/cpuacct.usage)"; };
  B() { E AT$1; cat /proc/uptime; E NET$1; cat /proc/net/dev; E IO$1; cat /proc/diskstats 2>/dev/null;
  E VM$1; grep -E "^(pswpin|oom_kill) " /proc/vmstat 2>/dev/null;
  E PS$1; cat /proc/[0-9]*/stat 2>/dev/null | ${PROCESS_AWK}; };
  E SELF; echo $$;
  E HOST; uname -n;
  E OS; uname -sr; grep "^PRETTY_NAME=" /etc/os-release 2>/dev/null;
  E UNIT; getconf CLK_TCK 2>/dev/null || echo 100; getconf PAGESIZE 2>/dev/null || echo 4096;
  E LOAD; cat /proc/loadavg;
  E MEM; cat /proc/meminfo;
  E ARC; grep -E "^(size|c_min) " /proc/spl/kstat/zfs/arcstats 2>/dev/null;
  E LXCFS; grep "^lxcfs /proc/" /proc/mounts;
  E PSI; for r in cpu memory io; do echo "$r $(grep "^some" /proc/pressure/$r 2>/dev/null)"; done;
  E LIMIT; for f in cpuset.cpus.effective cpuset/cpuset.cpus cpu.max memory.max memory.current cpu/cpu.cfs_quota_us cpu/cpu.cfs_period_us memory/memory.limit_in_bytes memory/memory.usage_in_bytes;
  do [ -r "/sys/fs/cgroup/$f" ] && echo "\${f##*/} $(cat "/sys/fs/cgroup/$f")"; done;
  grep -hE "^(total_)?inactive_file " /sys/fs/cgroup/memory.stat /sys/fs/cgroup/memory/memory.stat 2>/dev/null;
  grep -h "^oom_kill " /sys/fs/cgroup/memory.events /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null;
  E MEMBER; for i in /sys/class/net/*; do [ -e "$i/master" ] && echo "\${i##*/}"; done;
  E CARD; for i in /sys/class/net/*; do [ -e "$i/device" ] && [ ! -e "$i/master/device" ] && echo "\${i##*/}"; done;
  E BLOCK; ls /sys/block 2>/dev/null;
  E ARGS; LC_ALL=$L; ps -eo pid,user:32,args 2>/dev/null || ps -eo pid,user,args 2>/dev/null || ps -o pid,user,args 2>/dev/null; LC_ALL=C;
  B 1; A 1; sleep 1; A 2; B 2;`;

/** macOS and the BSD family have no /proc. What they do not tell in one call stays unknown. */
const UNIX_CHECK = `
  E SELF; echo $$;
  E HOST; uname -n;
  E OS; uname -sr; sw_vers -productVersion 2>/dev/null;
  E SYSCTL; sysctl hw.ncpu hw.memsize hw.physmem hw.pagesize vm.loadavg kern.boottime vm.swapusage vm.stats.vm.v_free_count vm.stats.vm.v_inactive_count vm.stats.vm.v_laundry_count kstat.zfs.misc.arcstats.size kstat.zfs.misc.arcstats.c_min 2>/dev/null; echo "now: $(date +%s)";
  E VMSTAT; vm_stat 2>/dev/null;
  E TICKS1; sysctl -n kern.cp_time 2>/dev/null;
  E BSDPS; LC_ALL=$L; ps -axo pid,ppid,user,%cpu,rss,state,etime,args 2>/dev/null; LC_ALL=C;
  E TOP; if [ "$(uname -s)" = Darwin ]; then top -l 2 -n 0 -s 1 2>/dev/null | grep "^CPU usage"; else sleep 1; fi;
  E TICKS2; sysctl -n kern.cp_time 2>/dev/null;`;

export const checkScript = (nonce: string): string =>
  withSections(nonce, `if [ -r /proc/stat ]; then ${LINUX_CHECK} else ${UNIX_CHECK} fi; E END;`);

/** No disks: they are part of the system, part of an image, or a second name of another one. */
const NOT_DISKS = 'proc|sysfs|devtmpfs|devpts|cgroup*|pstore|bpf|tracefs|debugfs|securityfs|hugetlbfs|mqueue|fusectl|configfs|autofs|binfmt_misc'
  + '|rpc_pipefs|nsfs|ramfs|squashfs|erofs|iso9660|udf|efivarfs|selinuxfs|fuse.lxcfs|fuse.gvfsd-fuse|fuse.portal|fuse.snapfuse|fuse.fuse-overlayfs|nfsd'
  + '|devfs|fdescfs|procfs|linprocfs|linsysfs';
/** Answered by another computer or another program, so perhaps never */
const REMOTE_DISKS = 'nfs|nfs4|cifs|smb3|smbfs|ceph|glusterfs|lustre|beegfs|gpfs|afs|ncpfs|davfs|9p|fuse|fuse.*';
/** Asked one by one, so that one that never answers hides nothing else. NTFS and exFAT can be a fuseblk. */
const ASKED_ALONE = `${REMOTE_DISKS}|fuseblk|virtiofs|gfs2|ocfs2|orangefs|vboxsf|vmhgfs|prl_fs`;

/**
 * What can hang for ever, on a channel of its own. Every part gets three seconds on the server.
 * The disks of ASKED_ALONE come last.
 * What df says about a disk that it could not read goes into the section, see NO_ACCESS.
 * A df that cannot be ended stays on the server until its disk is back, so a disk with two of
 * them is not asked again: there would be one more after every check. One is not enough to stop,
 * because another disk may have taken the place of the one it waits for. The same goes for zfs.
 */
export const slowScript = (nonce: string): string => withSections(nonce, `
  ${WATCHDOG}
  T() { "$@" & p=$!; W 3 $p; wait $p; c=$?; kill $w 2>/dev/null; wait $w; return $c; };
  ${WAITING}
  N() { case "$m" in *\\\\*) m=$(printf "$(printf %s "$m" | sed 's/%/%%/g')");; esac; };
  if [ -d /run/systemd/system ]; then E SYSTEMD;
  R=$(T systemctl list-units --type=service --state=running --no-legend --no-pager --plain) && E RUNNING && echo "$R";
  F=$(T systemctl list-units --state=failed,auto-restart,auto-restart-queued --no-legend --no-pager --plain) && { E FAILED; F=$(echo "$F" | awk 'NF{print ($1=="*"||$1=="●")?$2:$1}');
  [ -n "$F" ] && T systemctl show --no-pager -p Id -p Description -p SubState -p Result -p ExecMainStatus -p StateChangeTimestampMonotonic -- $F; E BOOTED; cat /proc/uptime; };
  fi;
  if { cat /proc/mounts 2>/dev/null || mount; } | grep -qE " zfs |[(]zfs,"; then PATH=$PATH:/usr/sbin:/sbin;
  case "$D" in *"zfs list "*"zfs list "*) ;; *) E ZFS; T zfs list -Hp -d 0 -o name,used,avail 2>/dev/null;; esac; fi;
  if [ -r /proc/mounts ]; then E MOUNTS; cat /proc/mounts; set --;
  while read -r d m t o; do case "$t" in ${NOT_DISKS}|${ASKED_ALONE}) continue;; overlay) [ "$m" = / ] || continue;; esac; N; set -- "$@" "$m"; done < /proc/mounts;
  case "$D" in *"P $* ]"*"P $* ]"*) E DF; set --;; esac;
  [ $# -gt 0 ] && { E DF; T df -kP "$@" 2>&1; [ $c -gt 128 ] || { E INODES; T df -iP "$@"; }; };
  set --; while read -r d m t o; do case "$t" in ${NOT_DISKS}) continue;; ${ASKED_ALONE}) N; set -- "$@" "$m";; esac; done < /proc/mounts;
  E REMOTE; P=; for m in "$@"; do case "$D" in *"df -kP $m ]"*"df -kP $m ]"*) continue;; esac; df -kP "$m" 2>&1 & P="$P $!"; done;
  [ -n "$P" ] && { W 3 $P; wait $P; kill $w 2>/dev/null; wait $w; };
  else E MOUNTED; mount; E DF; T df -kPl 2>/dev/null || T df -kP; fi;
  E END;`);

const toNumber = (text: string | undefined): number | null => {
  const value = text === undefined || text.trim() === '' ? NaN : Number(text);
  return Number.isFinite(value) ? value : null;
};

/** "name value" or "name: value kB" lines */
function table(lines: string[]): Map<string, string> {
  return new Map(lines.map((line) => {
    const match = /^([^\s:]+):?\s+(.*)$/.exec(line.trim());
    return match ? [match[1], match[2].trim()] : [line, ''];
  }));
}

/**
 * lxcfs gives a container some files of /proc with its own numbers; all others are still those of
 * the host.
 */
const isOwn = (s: Sections, file: string) => linesOf(s, 'LXCFS').some((line) => line.split(' ')[1] === `/proc/${file}`);

/** From the start of the host, which start times count from, to the start of the uptime */
function clockShift(s: Sections): number {
  const first = isOwn(s, 'uptime') ? rawProcesses(linesOf(s, 'PS2')).find((p) => p.pid === 1) : undefined;
  return first ? Number(first.start) / Number(linesOf(s, 'UNIT')[0]) : 0;
}

const clampPercent = (value: number) => Math.min(100, Math.max(0, value));

interface RawProcess { pid: number; parent: number; state: string; ticks: number; start: string; pages: number; name: string }

function rawProcesses(lines: string[]): RawProcess[] {
  return lines.flatMap((line) => {
    const m = /^(\d+) (\S) (\d+) (\d+) (\d+) (\d+) (-?\d+) ?(.*)$/.exec(line);
    return m ? [{ pid: +m[1], state: m[2], parent: +m[3], ticks: +m[4] + +m[5], start: m[6], pages: Math.max(0, +m[7]), name: m[8] }] : [];
  });
}

/** "postgres: checkpointer" is postgres, "/usr/bin/node app.js" is node, "[kworker/0:1]" stays */
export function programName(command: string): string {
  if (/^\[.*\]$/.test(command)) { return command; }
  const first = command.trim().split(/\s/)[0];
  return first.replace(/^.*\/(?=.)/, '').replace(/^-/, '').replace(/:$/, '') || command.trim();
}

/** The processes that this check started, and what they started */
function ownProcesses(all: Array<{ pid: number; parent: number }>, commands: Map<number, string>, nonce: string, self: number | null): Set<number> {
  const own = new Set<number>(self === null ? [] : [self]);
  for (const [pid, command] of commands) { if (command.includes(nonce)) { own.add(pid); } }
  // Every round reaches one generation further. The number of processes is a safe upper limit.
  for (let round = 0, size = -1; size !== own.size && round <= all.length; round++) {
    size = own.size;
    for (const p of all) { if (own.has(p.parent)) { own.add(p.pid); } }
  }
  return own;
}

function readCpu(s: Sections, processors: number | null, limit: number | null): CpuUse | null {
  const sample = (n: number) => {
    const stat = table(linesOf(s, `STAT${n}`));
    const group = table(linesOf(s, `CGROUP${n}`));
    const usage = toNumber(group.get('usage_usec')) ?? (toNumber(group.get('usage_ns')) ?? NaN) / 1000;
    return {
      ticks: (stat.get('cpu') ?? '').split(/\s+/).map(Number), running: toNumber(stat.get('procs_running')),
      at: Number(linesOf(s, `UP${n}`)[0]?.split(' ')[0]), usage, periods: toNumber(group.get('nr_periods')), held: toNumber(group.get('nr_throttled')),
    };
  };
  const [a, b] = [sample(1), sample(2)];
  if (a.ticks.length < 4 || b.ticks.length < 4) { return null; }
  // user nice system idle iowait irq softirq steal; the guest columns after them are part of user
  const spent = Array.from({ length: 8 }, (_, i) => Math.max(0, (b.ticks[i] ?? 0) - (a.ticks[i] ?? 0)));
  const total = spent.reduce((sum, n) => sum + n, 0);
  const part = (...columns: number[]) => (total > 0 ? columns.reduce((sum, i) => sum + spent[i], 0) * 100 / total : null);
  const load = linesOf(s, 'LOAD')[0]?.split(' ').slice(0, 3).map(Number);
  const cpu: CpuUse = {
    busy: part(0, 1, 2, 5, 6, 7), user: part(0, 1), system: part(2, 5, 6), waiting: part(4), stolen: part(7),
    // This script is one of the running tasks. The lower sample leaves out short peaks.
    runnable: a.running === null || b.running === null ? null : Math.max(0, Math.min(a.running, b.running) - 1),
    load: load?.length === 3 && load.every(Number.isFinite) ? load as [number, number, number] : null,
    pressure: pressureOf(s, 'cpu'), throttled: null,
  };
  if (limit !== null && processors !== null) {
    const seconds = b.at - a.at;
    const share = (b.usage - a.usage) / 1e6 / seconds / processors * 100;
    const periods = (b.periods ?? 0) - (a.periods ?? 0);
    Object.assign(cpu, {
      busy: Number.isFinite(share) && seconds > 0 ? clampPercent(share) : null,
      user: null, system: null, waiting: null, stolen: null, runnable: null, pressure: null,
      throttled: a.periods === null || b.periods === null ? null : periods > 0 ? ((b.held ?? 0) - (a.held ?? 0)) * 100 / periods : 0,
    });
  }
  return cpu;
}

function pressureOf(s: Sections, what: 'cpu' | 'memory' | 'io'): number | null {
  const line = linesOf(s, 'PSI').find((l) => l.startsWith(`${what} `));
  return toNumber(/avg10=([\d.]+)/.exec(line ?? '')?.[1]);
}

function readMemory(s: Sections, seconds: number, page: number, limit: number | null): MemoryUse | null {
  const info = table(linesOf(s, 'MEM'));
  const bytes = (name: string) => {
    const kb = toNumber(info.get(name)?.replace(/ kB$/, ''));
    return kb === null ? null : kb * 1024;
  };
  const total = bytes('MemTotal');
  const free = bytes('MemFree');
  if (total === null || free === null) { return null; }
  const vm = [1, 2].map((n) => table(linesOf(s, `VM${n}`)));
  const swappedIn = vm.map((t) => toNumber(t.get('pswpin')));
  const limits = table(linesOf(s, 'LIMIT'));
  const rest = {
    swapIn: swappedIn[0] === null || swappedIn[1] === null || !(seconds > 0) ? null : (swappedIn[1] - swappedIn[0]) * page / seconds,
    pressure: pressureOf(s, 'memory'),
  };
  if (limit !== null) {
    const current = toNumber(limits.get('memory.current') ?? limits.get('memory.usage_in_bytes'));
    if (current === null) { return null; }
    const cache = Math.min(current, toNumber(limits.get('total_inactive_file') ?? limits.get('inactive_file')) ?? 0);
    return {
      total: limit, available: Math.max(0, limit - current + cache), cache, swapTotal: null, swapUsed: null,
      swapIn: null, pressure: null, killed: toNumber(limits.get('oom_kill')),
    };
  }
  // Kernels before 3.14 do not estimate what is available.
  const available = bytes('MemAvailable') ?? free + (bytes('Buffers') ?? 0) + (bytes('Cached') ?? 0);
  // The cache of ZFS counts as used memory there, although it shrinks when a program needs room.
  const arc = table(linesOf(s, 'ARC').map((line) => line.replace(/^(\S+)\s+\d+\s+/, '$1 ')));
  const spare = Math.max(0, (toNumber(arc.get('size')) ?? 0) - (toNumber(arc.get('c_min')) ?? 0));
  const own = isOwn(s, 'meminfo');
  const usable = Math.min(total, available + (own ? 0 : spare));
  const swapTotal = bytes('SwapTotal');
  const swapFree = bytes('SwapFree');
  // While memory is in motion, lxcfs can report more free swap than there is.
  const swapUsed = swapTotal === 0 ? 0 : swapTotal === null || swapFree === null || swapFree > swapTotal ? null : swapTotal - swapFree;
  return {
    total, available: usable, cache: Math.max(0, usable - free), swapTotal,
    swapUsed, ...rest, killed: own ? toNumber(limits.get('oom_kill')) : toNumber(vm[1].get('oom_kill')),
  };
}

function readNetwork(s: Sections, seconds: number): NetworkUse[] | null {
  const sample = (n: number) => new Map(linesOf(s, `NET${n}`).flatMap((line) => {
    const m = /^\s*([^\s:]+):\s*(.*)$/.exec(line);
    const v = m?.[2].split(/\s+/).map(Number);
    return m && v && v.length >= 9 ? [[m[1], [v[0], v[8]]] as const] : [];
  }));
  const [a, b] = [sample(1), sample(2)];
  if (!b.size || !(seconds > 0)) { return null; }
  const members = new Set(linesOf(s, 'MEMBER').map((l) => l.trim()));
  const virtual = (name: string) => /^(veth|docker|br-|cni|flannel|cali|virbr|vnet|tap|tun|wg|tailscale)/.test(name) || /\.\d+$/.test(name);
  // Everything passes through a network card. A container has none; there the names have to do.
  const cards = new Set(linesOf(s, 'CARD').map((l) => l.trim()).filter((name) => b.has(name) && !virtual(name)));
  const counted = (name: string) => (cards.size ? cards.has(name) : !members.has(name) && !virtual(name));
  return [...b].filter(([name]) => name !== 'lo').map(([name, now]) => {
    const old = a.get(name) ?? now;
    return {
      name, receive: Math.max(0, now[0] - old[0]) / seconds, send: Math.max(0, now[1] - old[1]) / seconds,
      counted: counted(name),
    };
  });
}

function readDiskActivity(s: Sections, seconds: number): DiskActivity | null {
  const disks = new Set(linesOf(s, 'BLOCK').map((l) => l.trim()).filter((name) => !/^(loop|ram|zram|dm-|md|sr|fd|zd)/.test(name)));
  const sample = (n: number) => new Map(linesOf(s, `IO${n}`).flatMap((line) => {
    const v = line.trim().split(/\s+/);
    return disks.has(v[2]) ? [[v[2], v.slice(3).map(Number)] as const] : [];
  }));
  const [a, b] = [sample(1), sample(2)];
  if (!b.size || !(seconds > 0)) { return null; }
  const activity: DiskActivity = { reading: 0, writing: 0, busy: null, latency: null };
  for (const [name, now] of b) {
    const old = a.get(name) ?? now;
    const used = (i: number) => Math.max(0, now[i] - old[i]);
    // reads merged sectors ms, writes merged sectors ms, in progress, ms busy
    activity.reading += used(2) * 512 / seconds;
    activity.writing += used(6) * 512 / seconds;
    const requests = used(0) + used(4);
    // Linux 5.0 to 5.10 adds up the time only when a request ends, so a disk that hangs looks idle.
    const busy = !requests && old[8] > 0 && now[8] > 0 ? 100 : clampPercent(used(9) / 10 / seconds);
    if (activity.busy === null || busy > activity.busy) {
      activity.busy = busy;
      activity.latency = requests ? (used(3) + used(7)) / requests : null;
    }
  }
  return activity;
}

interface Mount { device: string; mount: string; type: string; readOnly?: boolean; subvolume?: string }

function readMounts(s: Sections): Mount[] {
  const plain = (text: string) => text.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
  const linux = linesOf(s, 'MOUNTS').flatMap((line) => {
    const [device, mount, type, options] = line.split(' ');
    return type ? [{ device: plain(device), mount: plain(mount), type, subvolume: /subvolid=\d+/.exec(options)?.[0] }] : [];
  });
  // "/dev/disk5s1 on /Volumes/App (hfs, local, read-only)"; OpenBSD writes "on / type ffs (local)"
  const others = linesOf(s, 'MOUNTED').flatMap((line) => {
    const m = /^(.+?) on (\/.*?)(?: type (\S+))? \(([^()]*)\)$/.exec(line.trim());
    const options = m?.[4].split(', ') ?? [];
    return m ? [{ device: m[1], mount: m[2], type: m[3] ?? options[0], readOnly: options.includes('read-only') }] : [];
  });
  return [...linux, ...others];
}

/** "device  blocks used available 42% /mount with spaces" */
function readDf(lines: string[]): Array<{ device: string; mount: string; size: number; used: number; free: number; percent: number | null }> {
  return lines.flatMap((line) => {
    const m = /^(.*?)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+%|-)\s+(\/.*)$/.exec(line);
    return m ? [{ device: m[1], mount: m[6], size: +m[2], used: +m[3], free: Math.max(0, +m[4]), percent: m[5] === '-' ? null : parseInt(m[5], 10) }] : [];
  });
}

const matches = (list: string, type: string) => list.split('|').some((p) => (p.endsWith('*') ? type.startsWith(p.slice(0, -1)) : p === type));

/** Why df could not look, when the disk itself may be fine */
const NO_ACCESS = /Permission denied|Operation not permitted|Required key not available|No such file or directory|can't find mount point/;
/** busybox has this one text for every reason, also for a network disk that is gone */
const NO_REASON = /can't find mount point/;

const isNetwork = (type: string) => matches(REMOTE_DISKS, type);

/** Files that a container gets from its host, the inner parts of macOS, and disk images, which are always full */
const isHidden = ({ mount, type, readOnly }: Mount) => matches(NOT_DISKS, type) || /^\/etc\/(hosts|hostname|resolv\.conf)$/.test(mount)
  || /^\/System\/Volumes\/(?!Data$)/.test(mount) || (mount !== '/' && (readOnly || type === 'overlay' || type === 'nullfs'));

/** What "du -x" leaves out of a folder, because it is a disk of its own */
export function disksInside(folder: string, s: Sections): { disks: string[]; subvolumes: boolean } {
  const mounts = new Map(readMounts(s).map((m) => [m.mount, m]));
  const isIn = (path: string, parent: string) => path !== parent && path.startsWith(parent.replace(/\/?$/, '/'));
  const [own] = [...mounts.values()].filter((m) => m.mount === folder || isIn(folder, m.mount)).sort((a, b) => b.mount.length - a.mount.length);
  const isSame = (m: Mount) => m.device.startsWith('/') && m.device === own?.device && m.subvolume === own.subvolume;
  // With a slash at the end, whatever is inside a folder follows directly after it.
  const others = [...mounts.values()].filter((m) => isIn(m.mount, folder) && m.type !== 'tmpfs' && !isHidden(m) && !isSame(m)).map((m) => `${m.mount}/`).sort();
  const disks: string[] = [];
  for (const disk of others) {
    if (!disks.length || !disk.startsWith(disks[disks.length - 1])) { disks.push(disk); }
  }
  return { disks: disks.map((d) => d.slice(0, -1)), subvolumes: own?.type === 'btrfs' };
}

/**
 * busybox answers for a network disk with the name of the first mount of the same file system. So
 * a name that comes more often than it is mounted stands for others. They have the same source or
 * at least the same server; when there are fewer answers than candidates, nobody knows for which.
 */
function readTwins(s: Sections, silent: Mount[]): Map<string, string> {
  const mounts = readMounts(s);
  const spare = readDf(linesOf(s, 'REMOTE')).map((d) => d.mount);
  for (const { mount } of mounts) {
    if (spare.includes(mount)) { spare.splice(spare.indexOf(mount), 1); }
  }
  const twins = new Map<string, string>();
  for (const source of [(m: Mount) => `${m.type} ${m.device}`, (m: Mount) => `${m.type} ${m.device.split(':')[0]}`]) {
    for (const name of new Set(spare)) {
      const from = mounts.find((m) => m.mount === name);
      const group = silent.filter((m) => from && !twins.has(m.mount) && source(m) === source(from));
      if (group.length > spare.filter((m) => m === name).length) { continue; }
      for (const m of group) { twins.set(m.mount, name); spare.splice(spare.indexOf(name), 1); }
    }
  }
  return twins;
}

function readDisks(s: Sections): { disks: DiskUse[] | null; missing: string[] } {
  const mounts = new Map(readMounts(s).map((m) => [m.mount, m]));
  const inodes = new Map(readDf(linesOf(s, 'INODES')).map((d) => [d.mount, d.percent]));
  const lines = [...linesOf(s, 'DF'), ...linesOf(s, 'REMOTE')];
  const rows = readDf(lines);
  // One disk can be mounted in several places
  const keyOf = ({ device, mount, type }: Mount) => (type === 'zfs' ? `zfs ${device}` : device.startsWith('/') && !isNetwork(type) ? `device ${device}` : `mount ${mount}`);
  const seen = new Map<string, DiskUse>();
  for (const d of rows) {
    const from = mounts.get(d.mount) ?? { device: d.device, mount: d.mount, type: d.device };
    if (d.size === 0 || isHidden(from)) { continue; }
    const usedPercent = d.percent ?? (d.used + d.free > 0 ? d.used * 100 / (d.used + d.free) : 0);
    // Memory used as a disk is only worth a line when it runs full.
    if (from.type === 'tmpfs' && usedPercent < 80) { continue; }
    const disk: DiskUse = {
      mount: d.mount, size: d.size * 1024, free: d.free * 1024, usedPercent, inodesUsedPercent: inodes.get(d.mount) ?? null, network: isNetwork(from.type),
    };
    // Its shortest name is the one people know.
    const other = seen.get(keyOf(from));
    if (!other || disk.mount.length < other.mount.length) { seen.set(keyOf(from), disk); }
  }

  const disks: DiskUse[] = [];
  const poolOf = (key: string) => (key.startsWith('zfs ') ? key.slice(4).split('/')[0] : null);
  // Volumes and what is not mounted use space that df does not know about.
  const wholes = new Map(linesOf(s, 'ZFS').flatMap((line) => {
    const [name, used, free] = line.split('\t');
    return Number(used) + Number(free) > 0 ? [[name, { used: Number(used), free: Number(free) }] as const] : [];
  }));
  const mostFree = new Map<string, number>();
  for (const [key, { free }] of seen) {
    const pool = poolOf(key);
    if (pool) { mostFree.set(pool, Math.max(free!, mostFree.get(pool) ?? 0)); }
  }
  const pools = new Map<string, DiskUse>();
  for (const [key, disk] of seen) {
    // The parts of a ZFS pool share what is free, so they are one disk. A part with a quota has less.
    // Not exactly the same: df rounds to the record size of each part, and programs write meanwhile.
    // A part with a quota that is this close is not missed: the pool is then at least as full.
    const pool = poolOf(key);
    const whole = pool === null ? undefined : wholes.get(pool);
    const isNear = (free: number) => Math.abs(free - disk.free!) <= Math.max(1024 ** 2, free * 0.05);
    const shared = pool !== null && (isNear(mostFree.get(pool)!) || (whole !== undefined && isNear(whole.free)));
    const other = shared ? pools.get(pool) : undefined;
    if (other) {
      if (!whole) {
        other.size! += disk.size! - disk.free!;
        other.usedPercent = (other.size! - other.free!) * 100 / other.size!;
      }
      if (disk.mount.length < other.mount.length) { other.mount = disk.mount; }
      continue;
    }
    if (shared) {
      pools.set(pool, disk);
      if (whole) { Object.assign(disk, { size: whole.used + whole.free, free: whole.free, usedPercent: whole.used * 100 / (whole.used + whole.free) }); }
    }
    disks.push(disk);
  }

  const missing: string[] = [];
  const answered = new Set(rows.map((d) => d.mount));
  const refused = lines.filter((line) => NO_ACCESS.test(line));
  const reasonOf = (mount: string) => refused.find((line) => [` ${mount}: `, `'${mount}': `, `\`${mount}': `].some((name) => line.includes(name)));
  const open = [...mounts.values()].filter((m) => !answered.has(m.mount) && !isHidden(m) && m.type !== 'tmpfs' && !seen.has(keyOf(m)));
  const twins = readTwins(s, open.filter((m) => !reasonOf(m.mount)));
  for (const from of open) {
    const { mount, type } = from;
    const twin = seen.get(`mount ${twins.get(mount)}`);
    if (twin) { disks.push({ ...twin, mount }); continue; }
    const why = reasonOf(mount);
    if (why) {
      missing.push(`${mount} (${NO_REASON.test(why) ? 'could not be read' : 'no access'})`);
    } else if (isNetwork(type) && s.has('REMOTE')) {
      disks.push({ mount, size: null, free: null, usedPercent: null, inodesUsedPercent: null, network: true });
    } else {
      missing.push(`${mount} (${s.has('MOUNTED') ? 'not measured' : 'no answer'})`);
    }
  }
  return disks.length ? { disks, missing } : { disks: null, missing: ['disks (no answer)'] };
}

const RESULTS: Record<string, string> = {
  'exit-code': 'exit code', signal: 'ended by a signal', 'core-dump': 'crashed', timeout: 'took too long', watchdog: 'stopped responding',
  'start-limit-hit': 'started too often', 'oom-kill': 'lack of memory', resources: 'not enough resources', protocol: 'did not report that it was ready',
};

function readServices(s: Sections, shift: number): Snapshot['services'] {
  if (!s.has('RUNNING') || !s.has('FAILED') || !s.has('BOOTED')) { return null; }
  const uptime = Number(linesOf(s, 'BOOTED')[0]?.split(' ')[0]) + shift;
  const failed = (s.get('FAILED') ?? '').split(/\n\s*\n/).flatMap((block): FailedService[] => {
    const value = new Map(block.split('\n').map((line) => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)] as const; }));
    const name = value.get('Id');
    if (!name) { return []; }
    const result = value.get('Result') ?? '';
    const again = !!value.get('SubState')?.startsWith('auto-restart');
    // Some services are meant to end and to start again.
    if (again && result === 'success') { return []; }
    const reason = !result || result === 'success' ? null : result === 'exit-code' ? `exit code ${value.get('ExecMainStatus') || 'unknown'}` : RESULTS[result] ?? result;
    const since = Number(value.get('StateChangeTimestampMonotonic')) / 1e6;
    return [{
      name, description: value.get('Description') ?? '',
      reason: again ? [reason, 'waiting to start again'].filter(Boolean).join(', ') : reason,
      secondsAgo: since > 0 && uptime >= since ? uptime - since : null,
    }];
  });
  return { running: linesOf(s, 'RUNNING').length, failed };
}

function readLinuxProcesses(s: Sections, nonce: string, processors: number | null): ProcessUse[] | null {
  const [before, now] = [1, 2].map((n) => rawProcesses(linesOf(s, `PS${n}`)));
  if (!now.length) { return null; }
  const [tick, page] = linesOf(s, 'UNIT').map(Number);
  const [from, to] = [1, 2].map((n) => Number(linesOf(s, `AT${n}`)[0]?.split(' ')[0]));
  const old = new Map(before.map((p) => [`${p.pid}@${p.start}`, p.ticks]));
  const args = new Map(linesOf(s, 'ARGS').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [[+m[1], { user: m[2], command: m[3].trimEnd() }] as const] : [];
  }));
  const commands = new Map([...args].map(([pid, a]) => [pid, a.command]));
  const own = ownProcesses([...before, ...now], commands, nonce, toNumber(linesOf(s, 'SELF')[0]));
  const seconds = to - from;
  const shift = clockShift(s);
  return now.filter((p) => !own.has(p.pid)).map((p) => {
    const known = args.get(p.pid);
    const command = known?.command || p.name;
    // Started since the first sample: all of its time was used in between.
    const spent = p.ticks - (old.get(`${p.pid}@${p.start}`) ?? (Number(p.start) / tick >= from + shift ? 0 : p.ticks));
    const cpu = seconds > 0 ? Math.max(0, spent) / tick / seconds * 100 : null;
    const age = to + shift - Number(p.start) / tick;
    return {
      pid: p.pid, user: known?.user ?? null, name: known?.command ? programName(command) : p.name, command,
      cpu: cpu === null ? null : Math.min(cpu, 100 * Math.max(1, Math.ceil(processors ?? 4096))),
      memory: p.pages * page, 
      // Older than nothing: this container is told its own uptime, but the start times of its host.
      seconds: age < -1 ? null : Math.max(0, age), zombie: p.state === 'Z',
    };
  });
}

function parseLinux(s: Sections, nonce: string): Partial<Snapshot> {
  const [, page] = linesOf(s, 'UNIT').map(Number);
  const [from, to] = [1, 2].map((n) => Number(linesOf(s, `AT${n}`)[0]?.split(' ')[0]));
  const seconds = to - from;
  const real = linesOf(s, 'STAT2').filter((l) => /^cpu\d/.test(l)).length || null;
  const limit = table(linesOf(s, 'LIMIT'));
  const [quota, period] = limit.has('cpu.max') ? limit.get('cpu.max')!.split(' ').map(Number) : [Number(limit.get('cpu.cfs_quota_us')), Number(limit.get('cpu.cfs_period_us'))];
  // "0-3,8": the processors that this container may use
  const pinned = (limit.get('cpuset.cpus.effective') ?? limit.get('cpuset.cpus'))?.match(/\d+(-\d+)?/g)
    ?.reduce((n, range) => { const [first, last = first] = range.split('-').map(Number); return n + last - first + 1; }, 0);
  const allowed = Math.min(quota > 0 && period > 0 ? quota / period : Infinity, pinned ?? Infinity);
  const cpuLimit = allowed < (real ?? Infinity) ? allowed : null;
  const memoryTotal = Number(/MemTotal:\s+(\d+)/.exec(s.get('MEM') ?? '')?.[1]) * 1024;
  const allowedMemory = toNumber(limit.get('memory.max') ?? limit.get('memory.limit_in_bytes'));
  const memoryLimit = allowedMemory !== null && allowedMemory > 0 && !(allowedMemory > memoryTotal) ? allowedMemory : null;
  const processors = cpuLimit ?? real;
  const [kernel, ...release] = linesOf(s, 'OS');
  const processes = readLinuxProcesses(s, nonce, processors);
  return {
    system: 'linux',
    os: /^PRETTY_NAME="?(.*?)"?$/.exec(release[0] ?? '')?.[1] || kernel || null,
    processors,
    // In a container /proc/uptime is that of its host; the age of its first process is its own.
    uptimeSeconds: (cpuLimit !== null || memoryLimit !== null ? processes?.find((p) => p.pid === 1)?.seconds : undefined) ?? toNumber(linesOf(s, 'UP2')[0]?.split(' ')[0]),
    limits: cpuLimit === null && memoryLimit === null ? null : { processors: cpuLimit, memory: memoryLimit },
    cpu: readCpu(s, processors, cpuLimit), memory: readMemory(s, seconds, page, memoryLimit),
    diskActivity: readDiskActivity(s, seconds), diskPressure: pressureOf(s, 'io'), network: readNetwork(s, seconds), processes,
    missing: processes && !rawProcesses(linesOf(s, 'PS2')).some((p) => p.pid === 1) ? ['processes of other accounts (this server hides them)'] : [],
  };
}

/** "3-04:05:06", "04:05:06" or "05:06" */
function elapsed(text: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)/.exec(text);
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null;
}

function parseUnix(s: Sections, nonce: string): Partial<Snapshot> {
  const values = new Map(linesOf(s, 'SYSCTL').map((line) => {
    const m = /^([\w.]+)\s*[:=]\s*(.*)$/.exec(line);
    return m ? [m[1], m[2]] : [line, ''];
  }));
  const value = (name: string) => toNumber(values.get(name));
  const processors = value('hw.ncpu');
  const page = value('hw.pagesize') ?? 4096;
  const total = value('hw.memsize') ?? value('hw.physmem');
  const vm = s.get('VMSTAT') ?? '';
  const macPage = Number(/page size of (\d+)/.exec(vm)?.[1] ?? page);
  const macPages = (name: string) => toNumber(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(vm)?.[1]);
  const sum = (...parts: Array<number | null>) => (parts[0] === null ? null : parts.reduce<number>((n, p) => n + (p ?? 0), 0));
  const free = macPages('Pages free') !== null ? macPages('Pages free')! * macPage : (value('vm.stats.vm.v_free_count') ?? NaN) * page;
  const availablePages = sum(macPages('Pages free'), macPages('Pages inactive'), macPages('Pages speculative'), macPages('Pages purgeable'));
  const spare = Math.max(0, (value('kstat.zfs.misc.arcstats.size') ?? 0) - (value('kstat.zfs.misc.arcstats.c_min') ?? 0));
  const available = availablePages !== null ? availablePages * macPage
    : spare + (sum(value('vm.stats.vm.v_free_count'), value('vm.stats.vm.v_inactive_count'), value('vm.stats.vm.v_laundry_count')) ?? NaN) * page;
  const ticks = [1, 2].map((n) => (linesOf(s, `TICKS${n}`)[0] ?? '').trim().split(/[\s,]+/).map(Number));
  const spent = ticks[1].map((n, i) => n - ticks[0][i]);
  const all = spent.reduce((n, t) => n + t, 0);
  // The first of the two reports of top is an average since the start.
  const top = /([\d.]+)% user, ([\d.]+)% sys, ([\d.]+)% idle/.exec(linesOf(s, 'TOP').pop() ?? '')?.slice(1).map(Number);
  const share = top ? { busy: 100 - top[2], user: top[0], system: top[1] }
    // user nice system interrupt idle; OpenBSD has a sixth column before interrupt
    : spent.length >= 5 && all > 0 ? { busy: 100 - spent[spent.length - 1] * 100 / all, user: (spent[0] + spent[1]) * 100 / all, system: spent.slice(2, -1).reduce((n, t) => n + t, 0) * 100 / all }
      : { busy: null, user: null, system: null };
  const load = (values.get('vm.loadavg') ?? '').match(/[\d.]+/g)?.map(Number);
  const booted = toNumber(/sec = (\d+)/.exec(values.get('kern.boottime') ?? '')?.[1] ?? values.get('kern.boottime'));
  const swap = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(values.get('vm.swapusage') ?? '');
  const now = value('now');

  const rows = linesOf(s, 'BSDPS').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    // FreeBSD lists what is not used as a process.
    return m && !/^\[idle\]/.test(m[8]) ? [{ pid: +m[1], parent: +m[2], user: m[3], cpu: +m[4].replace(',', '.'), memory: +m[5] * 1024, state: m[6], seconds: elapsed(m[7]), command: m[8].trimEnd() }] : [];
  });
  const own = ownProcesses(rows, new Map(rows.map((r) => [r.pid, r.command])), nonce, toNumber(linesOf(s, 'SELF')[0]));
  const [kernel, version] = linesOf(s, 'OS');
  return {
    system: 'unix', os: version ? `macOS ${version}` : kernel ?? null, processors,
    uptimeSeconds: now !== null && booted !== null ? now - booted : null, limits: null,
    cpu: share.busy === null && !load ? null : {
      ...share, waiting: null, stolen: null, runnable: null, pressure: null, throttled: null,
      load: load && load.length >= 3 ? [load[0], load[1], load[2]] : null,
    },
    memory: total !== null && Number.isFinite(available) ? {
      total, available: Math.min(total, available), cache: Math.max(0, available - free), swapTotal: swap ? Number(swap[1]) * 1024 ** 2 : null,
      swapUsed: swap ? Number(swap[2]) * 1024 ** 2 : null, swapIn: null, pressure: null, killed: null,
    } : null,
    diskActivity: null, diskPressure: null, network: null,
    processes: rows.length ? rows.filter((r) => !own.has(r.pid)).map((r) => ({
      pid: r.pid, user: r.user, name: programName(r.command), command: r.command, cpu: r.cpu, memory: r.memory, seconds: r.seconds, zombie: r.state.startsWith('Z'),
    })) : null,
    missing: ['network speed', 'services'],
  };
}

/** `slow` is null when that command failed; its sections can be incomplete. */
export function parseCheck(output: string, slow: string | null, nonce: string, at: number, tookMs: number): Snapshot {
  const s = readSections(output, nonce);
  const linux = s.has('STAT2');
  const main = linux ? parseLinux(s, nonce) : parseUnix(s, nonce);
  const rest = readSections(slow ?? '', nonce);
  const missing = [...main.missing!];
  const { disks, missing: missingDisks } = readDisks(rest);
  missing.push(...missingDisks);
  const services = readServices(rest, clockShift(s));
  if (linux && !services) {
    missing.push(!rest.size || rest.has('SYSTEMD') ? 'services (no answer)' : 'services (this server does not use systemd)');
  }
  if (!main.cpu || main.cpu.busy === null) { missing.unshift('processor use'); }
  if (!main.memory) { missing.push('memory'); }
  if (!main.processes) { missing.push('processes'); }
  return { ...main, at, tookMs, host: linesOf(s, 'HOST')[0]?.trim() || null, disks, services, missing } as Snapshot;
}

export async function collectUnix(connection: SSHConnection, signal?: AbortSignal): Promise<Snapshot> {
  const nonce = makeNonce();
  const guard = CommandGuard.getInstance();
  const start = Date.now();
  // With one free channel the second command waits for the first, so the numbers go before the disks.
  const mainly = guard.execWithDeadline(connection, shCommand(checkScript(nonce)), CHECK_DEADLINE_MS, signal);
  // Settled on its own: when the first command fails, nobody waits for this one any more.
  const slowly = guard.execWithDeadline(connection, shCommand(slowScript(nonce)), DISKS_DEADLINE_MS, signal, `===END:${nonce}===`).then(
    ({ stdout, finished }) => {
      if (!finished) { infoLog('monitor-collect', 'slow/deadline', { connectionId: connection.id, bytes: stdout.length }); }
      return stdout;
    },
    (error: Error) => {
      infoLog('monitor-collect', 'slow/failed', { connectionId: connection.id, error: error.message });
      return null;
    });
  const { stdout, stderr, finished } = await mainly;
  const at = Date.now();
  if (!finished) { throw new Error(`No answer in ${CHECK_DEADLINE_MS / 1000} seconds`); }
  if (!stdout.includes(`===END:${nonce}===`)) {
    throw new Error(`${connection.host.name} did not run the check. ${stderr.trim().slice(0, 300)}`.trim());
  }
  const snapshot = parseCheck(stdout, await slowly, nonce, at, Date.now() - start);
  diagLog('monitor-collect', 'unix/done', {
    connectionId: connection.id, ms: snapshot.tookMs, bytes: stdout.length, processes: snapshot.processes?.length, disks: snapshot.disks?.length, missing: snapshot.missing.length,
  });
  if (!snapshot.cpu && !snapshot.memory && !snapshot.processes) { throw new Error(`${connection.host.name} did not tell anything about itself`); }
  return snapshot;
}

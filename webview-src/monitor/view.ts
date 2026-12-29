// webview-src/monitor/view.ts
//
// From a view of the extension to elements. Nothing in here keeps state or asks for anything.
// null means "not known" everywhere: it is written as "unknown" or left out, never as 0.
import { formatBytes, formatCount, formatDuration, formatPercent, formatRate } from '../../src/services/monitor/format';
import { byFullness } from '../../src/services/monitor/verdict';
import {
  WATCH_CHOICES, type DiskUse, type Finding, type FleetRow, type FleetView, type FolderScan, type Level, type MonitorView,
  type OpenPort, type Phrase, type ProcessUse, type RowId, type ServerView, type Snapshot,
} from '../../src/services/monitor/types';
import { h, type Child } from './dom';

export interface PageState {
  /** null until the user picks a row */
  row: RowId | null;
  /** Lists that are shown completely */
  all: string[];
  /** Order of the processes below the CPU row and below the memory row */
  sort: Record<'cpu' | 'memory', 'cpu' | 'memory'>;
}

const LIST_LIMIT = 10;
const UNKNOWN = 'unknown';
/** More marks than this would cover the bar */
const MAX_MARKS = 16;
const SAMPLES = 60;

const ROWS: Array<[RowId, string]> = [['cpu', 'CPU'], ['memory', 'Memory'], ['disk', 'Disk'], ['network', 'Network'], ['services', 'Services']];

type Mark = Level | 'calm';
const SOLID: Record<'bad' | 'warn', string> = {
  bad: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Zm-.75 3.5h1.5v5h-1.5v-5Zm0 6h1.5V12h-1.5v-1.5Z',
  warn: 'M8 1.5 15.2 14H.8L8 1.5Zm-.7 4.7v4h1.4v-4H7.3Zm0 5v1.4h1.4v-1.4H7.3Z',
};

function icon(mark: Mark): HTMLElement {
  if (mark === 'bad' || mark === 'warn') {
    return h('svg', { class: 'icon', viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' }, h('path', { d: SOLID[mark] }));
  }
  return h('svg', { class: 'icon', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'aria-hidden': 'true' },
    h('circle', { cx: 8, cy: 8, r: 6.3 }), h('path', { d: mark === 'calm' ? 'm5 8.2 2.1 2.1L11 6.2' : 'M8 7.2v4M8 4.6v1.4' }));
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const cores = (count: number): string => `${formatCount(count)} ${count === 1 ? 'core' : 'cores'}`;
const known = <T>(value: T | null, text: (value: T) => string): string => (value === null ? UNKNOWN : text(value));
const phrase = (parts: Phrase): Child[] => parts.map((p) => (typeof p === 'string' ? p : h('code', null, p.code)));
/** The parts that exist, on one line */
const line = (...parts: Array<string | null | false>): string => parts.filter(Boolean).join(' · ');
const isProblem = (f: Finding): f is Finding & { level: 'bad' | 'warn' } => f.level !== 'note';

/** Whether the numbers on the screen are from before something went wrong */
export const isOld = (view: MonitorView): boolean =>
  view.kind === 'server' && !!view.snapshot && view.old;

function clockTime(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return sameDay ? time : `${new Date(at).toLocaleDateString()} ${time}`;
}

/** 3.9; "<0.1" for something that is in use but would be rounded to nothing */
function decimals(value: number, digits: number): string {
  const least = 10 ** -digits;
  return value > 0 && value < least / 2 ? `<${least}` : value.toFixed(digits);
}

/** Windows paths travel as "/C:/Users" */
const showPath = (path: string): string => path.replace(/^\/(?=[A-Za-z]:)/, '');

interface Act { act: string; arg?: string | number; about?: string; disabled?: boolean; busy?: boolean; class?: string }

/**
 * `about` tells a screen reader which of several equal buttons this is. `busy` keeps the button
 * focusable, where `disabled` would throw the keyboard focus away.
 */
function button({ act, arg, about, disabled, busy, class: look = 'link' }: Act, label: string, ...more: Child[]): HTMLElement {
  return h('button', {
    type: 'button', class: look, 'data-act': act, 'data-arg': arg, disabled, 'aria-disabled': busy ? 'true' : null,
    'aria-label': about ? `${label}: ${about}` : null,
  }, label, ...more);
}

const header = (title: string, ...right: Child[]): HTMLElement => h('header', null, h('h3', null, title), h('span', { class: 'split' }, ...right));

interface Column { title: Child; class?: string; sorted?: boolean }

function table(columns: Array<Column | string>, rows: HTMLElement[], label: string): HTMLElement {
  return h('div', { class: 'grid' }, h('table', { 'aria-label': label },
    h('thead', null, h('tr', null, columns.map((c) => {
      const column = typeof c === 'string' ? { title: c } : c;
      return h('th', { scope: 'col', class: column.class, 'aria-sort': column.sorted ? 'descending' : null }, column.title);
    }))),
    h('tbody', null, rows)));
}

const cell = (look: string | null, ...children: Child[]): HTMLElement => h('td', { class: look }, ...children);
const ACTION: Column = { title: h('span', { class: 'unseen' }, 'Actions'), class: 'act' };

/** The first rows of a list, and the control that shows the rest */
function limited<T>(state: PageState, id: string, items: T[], noun: string): { shown: T[]; more: Child } {
  const all = state.all.includes(id);
  return {
    shown: all ? items : items.slice(0, LIST_LIMIT),
    more: items.length > LIST_LIMIT && h('p', { 'data-key': `more ${id}` },
      button({ act: 'all', arg: id }, all ? `Show the first ${LIST_LIMIT} only` : `Show all ${items.length} ${noun}`)),
  };
}

const width = (percent: number) => ({ width: `${Math.min(100, Math.max(0, percent))}%` });
const mini = (percent: number): HTMLElement => h('span', { class: 'mini', 'aria-hidden': 'true' }, h('i', { style: width(percent) }));

// ---------------------------------------------------------------- Rows

function cpuBar(s: Snapshot): Child {
  const busy = s.cpu?.busy ?? null;
  if (busy === null) { return null; }
  const processors = s.processors;
  const share = (p: ProcessUse) => (processors ? (p.cpu ?? 0) / processors : 0);
  const top = [...(s.processes ?? [])].sort((a, b) => share(b) - share(a)).filter((p) => share(p) >= 1).slice(0, 4);
  // The list and the total come from two readings, so together the parts can be a little too much.
  const shown = top.reduce((sum, p) => sum + share(p), 0);
  const scale = shown > busy ? busy / shown : 1;
  const rest = busy - shown * scale;
  const marks = processors ? Math.ceil(processors) - 1 : 0;
  return h('span', { class: 'bar' },
    top.map((p, i) => h('i', {
      class: i ? null : 'first', 'data-key': p.pid, 'data-pid': p.pid, title: `${p.name}: ${decimals(p.cpu! / 100, 2)} cores`, style: width(share(p) * scale),
    }, share(p) > 18 && p.name)),
    rest > 0 && h('i', { class: 'rest', 'data-key': 'rest', title: 'All other processes', style: width(rest) }),
    marks > 0 && marks <= MAX_MARKS && h('span', { class: 'ticks' },
      Array.from({ length: marks }, (_, i) => h('s', { style: { left: `${(i + 1) * 100 / processors!}%` } }))));
}

function spark(values: Array<number | null>): Child {
  if (values.filter((v) => v !== null).length < 2) { return null; }
  const last = values.slice(-SAMPLES);
  let path = '';
  last.forEach((v, i) => {
    if (v === null) { return; }
    const point = `${(SAMPLES - last.length + i) * 2 + 1} ${(20 - Math.min(100, Math.max(0, v)) * 0.18).toFixed(1)}`;
    // h0 makes a dot of a sample that stands alone between two gaps
    path += i > 0 && last[i - 1] !== null ? `L${point}` : `M${point}h0`;
  });
  return h('svg', { class: 'spark', viewBox: '0 0 120 22', role: 'img', 'aria-label': `The last ${last.length} checks, scale 0 to 100%` },
    h('title', null, `The last ${last.length} checks, scale 0 to 100%`),
    h('line', { x1: 0, x2: 120, y1: 20.5, y2: 20.5 }), h('path', { d: path }));
}

const strong = (text: string): HTMLElement => h('b', null, text);
const countedNetwork = (s: Snapshot, direction: 'receive' | 'send'): number =>
  s.network!.filter((n) => n.counted).reduce((sum, n) => sum + n[direction], 0);
const inodesRunOut = (d: DiskUse): boolean => d.inodesUsedPercent !== null && d.usedPercent !== null && d.inodesUsedPercent > d.usedPercent;

/** Bar and figure of a row */
function rowContent(row: RowId, view: ServerView, s: Snapshot): { bar?: Child; value: Child[] } {
  switch (row) {
    case 'cpu': {
      const busy = s.cpu?.busy ?? null;
      if (busy === null) { return { value: [UNKNOWN] }; }
      return {
        bar: cpuBar(s),
        value: [strong(formatPercent(busy)), s.processors ? ` · ${decimals(busy * s.processors / 100, 1)} of ${cores(s.processors)}` : ''],
      };
    }
    case 'memory': {
      if (!s.memory) { return { value: [UNKNOWN] }; }
      const { total, available, cache } = s.memory;
      return {
        bar: total > 0 && h('span', { class: 'bar' },
          h('i', { class: 'first', title: `Programs: ${formatBytes(total - available)}`, style: width((total - available) * 100 / total) }),
          !!cache && h('i', { class: 'cache', title: `Cache, freed when needed: ${formatBytes(cache)}`, style: width(Math.min(cache, available) * 100 / total) })),
        value: [strong(formatBytes(available)), ` available of ${formatBytes(total)}`],
      };
    }
    case 'disk': {
      if (!s.disks?.length) { return { value: [UNKNOWN] }; }
      // The disk that the state of this row is about, else the fullest one
      const named = view.findings.find((f) => f.row === 'disk' && f.folder)?.folder;
      const [worst, ...others] = [...s.disks].sort((a, b) => Number(b.mount === named) - Number(a.mount === named) || byFullness(a, b));
      const more = others.length ? ` · ${others.length} more` : '';
      const where = `on ${worst.mount}${more}`;
      if (worst.usedPercent === null) { return { value: [strong(UNKNOWN), ` ${where}`] }; }
      const files = inodesRunOut(worst);
      return {
        bar: h('span', { class: 'bar' }, h('i', { class: 'first', style: width(files ? worst.inodesUsedPercent! : worst.usedPercent) })),
        value: files ? [strong(formatPercent(100 - worst.inodesUsedPercent!)), ` of file entries left ${where}`]
          : [strong(known(worst.free, formatBytes)), ` left ${where}`],
      };
    }
    case 'network': {
      const ports = view.ports?.status === 'done' ? h('span', null, `${plural(view.ports.ports.length, 'port')} open`) : null;
      if (!s.network) { return { bar: ports, value: [UNKNOWN] }; }
      return {
        bar: ports,
        value: ['In ', strong(formatRate(countedNetwork(s, 'receive'))), ' · Out ', strong(formatRate(countedNetwork(s, 'send')))],
      };
    }
    case 'services': {
      if (!s.services) { return { value: [servicesGap(view, s) === 'systemd' ? 'Not available here' : UNKNOWN] }; }
      const { running, failed } = s.services;
      return {
        value: [strong(String(running)), ' running', failed === null ? '' : failed.length ? ', ' : ', none failed',
          !!failed?.length && strong(String(failed.length)), !!failed?.length && ' failed'],
      };
    }
  }
}

function rows(view: ServerView, s: Snapshot, open: RowId): HTMLElement {
  return h('div', { class: 'rows home', tabindex: -1, 'data-key': 'rows' }, ROWS.map(([row, name]) => {
    const { bar, value } = rowContent(row, view, s);
    const problem = view.findings.filter(isProblem).find((f) => f.row === row && f.state);
    return h('button', {
      type: 'button', class: 'row', 'data-key': row, 'data-act': 'row', 'data-arg': row, 'aria-expanded': String(row === open), 'aria-controls': 'detail',
    },
    h('span', { class: 'name' }, name),
    h('span', { class: bar ? 'barcell' : 'barcell empty' }, bar),
    view.watch > 0 && h('span', { class: 'sparkcell' }, (row === 'cpu' || row === 'memory') && spark(view.history[row])),
    h('span', { class: 'value' }, value),
    h('span', { class: `state ${problem?.level ?? ''}` }, problem && [icon(problem.level), problem.state]));
  }));
}

/** The rows of the first check: only names, so that nothing can be taken for a number */
const emptyRows = (): HTMLElement => h('div', { class: 'rows wait', 'data-key': 'rows' },
  ROWS.map(([row, name]) => h('div', { class: 'row', 'data-key': `wait ${row}` },
    h('span', { class: 'name' }, name), h('span', { class: 'barcell' }, h('span', { class: 'bar' })))));

// ---------------------------------------------------------------- Details

/** "java -Xmx12g" for "/usr/lib/jvm/bin/java -Xmx12g": the folder of a program says little and hides the rest */
function shortCommand(p: ProcessUse): string {
  const [, program, rest] = /^("[^"]*"|\S*)([\s\S]*)$/.exec(p.command)!;
  const short = program.replace(/"/g, '').replace(/^.*[\\/](?=.)/, '');
  return short.toLowerCase().startsWith(p.name.toLowerCase()) ? short + rest : p.command || p.name;
}

function processes(view: ServerView, state: PageState, s: Snapshot, row: 'cpu' | 'memory'): Child {
  if (!s.processes) { return h('p', null, 'The processes of this server are unknown.'); }
  const by = state.sort[row];
  const sorted = [...s.processes].sort((a, b) => (b[by] ?? -1) - (a[by] ?? -1) || a.pid - b.pid);
  const { shown, more } = limited(state, 'processes', sorted, 'processes');
  // Windows does not tell since when a process runs: a column of "unknown" helps nobody.
  const times = s.processes.some((p) => p.seconds !== null);
  const lost = view.status === 'lost';
  const sortable = (column: 'cpu' | 'memory', title: string): Column => ({
    title: button({ act: 'sort', arg: `${row} ${column}`, class: 'sort' }, title, by === column && h('span', { 'aria-hidden': 'true' }, ' ↓')),
    class: 'n', sorted: by === column,
  });
  // The system itself: ending it would stop the server.
  const isSystem = (p: ProcessUse) => p.pid <= 1 || (view.windows && p.pid === 4);
  return [
    table(
      ['Process', { title: 'ID', class: 'hide-narrow' }, { title: 'User', class: 'hide-narrow' }, sortable('cpu', s.system === 'unix' ? 'CPU' : 'CPU now'), sortable('memory', 'Memory'),
        ...(times ? [{ title: 'Running for', class: 'n hide-narrow' }] : []), ACTION],
      shown.map((p) => h('tr', { 'data-key': p.pid, 'data-pid': p.pid },
        cell('cmd', h('code', { title: p.command }, shortCommand(p)), p.zombie && h('span', { class: 'split' }, ' ended, waits for its parent')),
        cell('hide-narrow', String(p.pid)),
        cell('hide-narrow', known(p.user, String)),
        cell('n', known(p.cpu, (cpu) => `${decimals(cpu / 100, 2)} cores`)),
        cell('n', known(p.memory, formatBytes)),
        times && cell('n hide-narrow', known(p.seconds, formatDuration)),
        // A process that has already ended cannot be stopped.
        cell('act', !isSystem(p) && !p.zombie && button({ act: 'stop', arg: p.pid, about: `${p.name}, process ${p.pid}`, disabled: lost }, 'Stop…')))),
      'Processes'),
    more,
  ];
}

function cpuDetail(view: ServerView, state: PageState, s: Snapshot): Child[] {
  const cpu = s.cpu;
  const part = (name: string, value: number | null | undefined) => (value === null || value === undefined ? null : `${name} ${formatPercent(value)}`);
  const load = cpu?.load?.map((n) => formatCount(n)).join(', ');
  const split = [
    line(part('User', cpu?.user), part('System', cpu?.system), part('Waiting for disk', cpu?.waiting), part('Taken by the host', cpu?.stolen)),
    cpu?.throttled !== null && cpu?.throttled !== undefined && `Held back in ${formatPercent(cpu.throttled)} of the last periods`,
    load && `${s.limits ? 'Load of the host' : 'Load'} ${load} (1, 5, 15 minutes)`,
  ];
  return [
    header('What is using the CPU', split.filter(Boolean).map((text) => h('span', { class: 'part' }, text as string))),
    processes(view, state, s, 'cpu'),
  ];
}

function memoryDetail(view: ServerView, state: PageState, s: Snapshot): Child[] {
  const m = s.memory;
  const swap = view.windows ? 'Page file' : 'Swap';
  const split = m && line(
    `Programs ${formatBytes(m.total - m.available)}`,
    m.cache !== null && `Cache, freed when needed ${formatBytes(m.cache)}`,
    `Available ${formatBytes(m.available)}`,
    m.swapTotal === 0 ? `No ${swap.toLowerCase()}`
      : m.swapTotal !== null && `${swap} in use ${known(m.swapUsed, formatBytes)} of ${formatBytes(m.swapTotal)}`);
  return [header('What is using the memory', split ?? 'Memory use is unknown'), processes(view, state, s, 'memory')];
}

function folderScan(view: ServerView, state: PageState, scan: FolderScan): HTMLElement {
  const lost = view.status === 'lost';
  const sum = scan.children.reduce((n, c) => n + c.size, scan.files ?? 0);
  // Without a total a percentage would be wrong, so the bars only compare the folders with each other.
  const whole = scan.total ?? Math.max(1, ...scan.children.map((c) => c.size));
  const share = (size: number): Child[] => {
    const percent = whole > 0 ? size * 100 / whole : 0;
    return [mini(percent), scan.total !== null && ` ${formatPercent(percent)}`];
  };
  const { shown, more } = limited(state, `folders ${scan.path}`, scan.children, 'folders');
  const crumbs = scan.trail.flatMap((path, i): Child[] => {
    const name = i ? path.replace(/^.*\/(?=.)/, '') : showPath(path);
    return [i > 0 && h('span', { class: 'split' }, ' › '), path === scan.path ? h('span', { 'aria-current': 'location' }, name) : button({ act: 'scan', arg: path, disabled: lost }, name)];
  });
  const denied = scan.denied > 0 && `${plural(scan.denied, 'folder needs', 'folders need')} an administrator account`;
  const took = `in ${plural(Math.max(1, Math.round(scan.seconds)), 'second')}`;
  const running = scan.status === 'running';
  return h('section', { class: 'scan home', tabindex: -1, 'data-key': 'scan', 'aria-label': `What fills ${showPath(scan.path)}` },
    h('header', null, h('h3', null, crumbs), h('span', { class: 'split' },
      running && ['Measuring this folder. This can take a minute. ', button({ act: 'stopScan', disabled: lost }, 'Stop')],
      scan.status === 'done' && line(scan.total !== null ? `${formatBytes(scan.total)} ${took}` : `At least ${formatBytes(sum)}, measured ${took}`, denied))),
    scan.status === 'failed' && h('p', { class: 'warn alert' }, icon('warn'),
      h('span', null, `This folder could not be measured. ${scan.error ?? ''} `, button({ act: 'scan', arg: scan.path, disabled: lost }, 'Try again'))),
    scan.status === 'done' && scan.partial && h('p', { class: 'warn alert' }, icon('warn'),
      h('span', null, 'Not everything was measured before the time was up. Folders can be missing here.')),
    scan.status === 'done' && (scan.otherDisks.length > 0 || scan.subvolumes) && h('p', { class: 'split', 'data-key': 'other disks' },
      scan.otherDisks.length > 0 && ['Not counted, because each is a disk of its own: ',
        limited(state, `other disks ${scan.path}`, scan.otherDisks, 'disks').shown.flatMap((path, i): Child[] => [i > 0 && ', ', button({ act: 'scan', arg: path, disabled: lost }, path)]), '. '],
      scan.subvolumes && 'Subvolumes of btrfs that are not mounted are not counted.'),
    scan.status === 'done' && limited(state, `other disks ${scan.path}`, scan.otherDisks, 'disks').more,
    (scan.children.length > 0 || scan.status === 'done') && table(['Folder', 'Share', { title: 'Size', class: 'n' }, ACTION], [
      ...shown.map((c) => h('tr', { 'data-key': c.path },
        cell('path', button({ act: 'scan', arg: c.path, disabled: lost }, `${c.name}/`)),
        cell('share', share(c.size)), cell('n', formatBytes(c.size)),
        cell('act', button({ act: 'showFolder', arg: c.path, about: c.name, disabled: lost }, 'Show', h('span', { class: 'hide-narrow' }, ' in Remote Files'))))),
      scan.status === 'done' && h('tr', { 'data-key': 'files' },
        cell(null, 'Files in this folder'), cell('share', scan.files !== null && share(scan.files)), cell('n', known(scan.files, formatBytes)),
        cell('act', button({ act: 'showFolder', arg: scan.path, about: 'files in this folder', disabled: lost }, 'Show', h('span', { class: 'hide-narrow' }, ' in Remote Files')))),
    ].filter((row): row is HTMLElement => !!row), 'Folders by size'),
    more);
}

function diskDetail(view: ServerView, state: PageState, s: Snapshot): Child[] {
  const activity = s.diskActivity;
  const split = activity && line(`Reading ${formatRate(activity.reading)}`, `Writing ${formatRate(activity.writing)}`,
    activity.busy !== null && `Busiest disk at work ${formatPercent(activity.busy)} of the time`,
    activity.latency !== null && `${decimals(activity.latency, 1)} ms per request`);
  const { shown, more } = limited(state, 'disks', [...(s.disks ?? [])].sort(byFullness), 'disks');
  return [
    header('Disks', split),
    shown.length ? table(['Mounted on', 'Used', { title: 'Left', class: 'n' }, { title: 'Size', class: 'n hide-narrow' }, ACTION],
      shown.map((d) => h('tr', { 'data-key': d.mount },
        cell('path', h('code', null, d.mount), d.network && h('span', { class: 'split hide-narrow' }, ' network disk')),
        cell('share', d.usedPercent === null ? 'No answer' : [mini(d.usedPercent), ` ${formatPercent(d.usedPercent)}`],
          inodesRunOut(d) && h('span', { class: 'split' }, ` ${formatPercent(d.inodesUsedPercent!)} of file entries`)),
        cell('n', known(d.free, formatBytes)), cell('n hide-narrow', known(d.size, formatBytes)),
        cell('act', d.usedPercent !== null && button({ act: 'scan', arg: d.mount, about: d.mount, disabled: view.status === 'lost' }, 'See what fills it')))),
      'Disks') : h('p', null, 'The disks of this server are unknown.'),
    more,
    view.scan && folderScan(view, state, view.scan),
  ];
}

const REACH: Record<OpenPort['reach'], (port: OpenPort) => string> = {
  everywhere: () => 'Everywhere',
  server: () => 'This server only',
  address: (port) => `Only through ${port.addresses.join(', ')}`,
};

function openPorts(view: ServerView, state: PageState): Child {
  const { ports } = view;
  const lost = view.status === 'lost';
  if (!ports) {
    return h('section', { class: 'home', tabindex: -1, 'data-key': 'ports' }, h('p', null, button({ act: 'ports', disabled: lost }, 'Show open ports')));
  }
  const { shown, more } = limited(state, 'ports', ports.ports, 'ports');
  return h('section', { class: 'home', tabindex: -1, 'data-key': 'ports' },
    header('Open ports', ports.status === 'running' ? 'Reading the open ports…' : button({ act: 'ports', disabled: lost }, 'Read again')),
    ports.status === 'failed' && h('p', { class: 'warn alert' }, icon('warn'), h('span', null, `The open ports could not be read. ${ports.error ?? ''}`)),
    shown.length ? table(['Port', 'Process', 'Reachable from', ACTION], shown.map((p) => h('tr', { 'data-key': `${p.protocol} ${p.port}` },
      cell(null, String(p.port), p.protocol === 'udp' && h('span', { class: 'split' }, ' UDP')),
      cell('wrap', p.process ?? 'Hidden from this account'),
      cell('wrap', h('span', { title: p.addresses.join(', ') }, REACH[p.reach](p))),
      // A tunnel through SSH carries TCP only.
      cell('act', p.protocol === 'tcp' && button({ act: 'forward', arg: p.port, about: `port ${p.port}`, disabled: lost }, 'Forward', h('span', { class: 'hide-narrow' }, ' to this computer'))))),
    'Open ports') : ports.status === 'done' && h('p', null, 'No open port was found.'),
    more);
}

function networkDetail(view: ServerView, state: PageState, s: Snapshot): Child[] {
  const list = [...(s.network ?? [])].sort((a, b) => Number(b.counted) - Number(a.counted));
  const { shown, more } = limited(state, 'network', list, 'interfaces');
  return [
    header('Network interfaces'),
    shown.length ? table(['Interface', { title: 'Receiving', class: 'n' }, { title: 'Sending', class: 'n' }, { title: h('span', { class: 'unseen' }, 'Remark') }],
      shown.map((n) => h('tr', { 'data-key': n.name },
        cell('path', h('code', null, n.name)), cell('n', formatRate(n.receive)), cell('n', formatRate(n.send)), cell('split wrap', !n.counted && 'Not in the total'))),
      'Network interfaces') : h('p', null, s.network ? 'This server has no network interface to measure.' : 'The network speed of this server is unknown.'),
    more,
    openPorts(view, state),
  ];
}

/** Why there is nothing about services: the server has no systemd, or it did not tell */
function servicesGap(view: ServerView, s: Snapshot): 'systemd' | 'answer' | 'unknown' {
  if (s.missing.some((text) => /^services\b.*no answer/i.test(text))) { return 'answer'; }
  return view.windows ? 'unknown' : 'systemd';
}

const GAP = {
  systemd: 'This server does not use systemd, so failed services cannot be listed.',
  answer: 'The services gave no answer, so it is unknown whether one has failed.',
  unknown: 'The services of this server could not be read.',
};

function servicesDetail(view: ServerView, state: PageState, s: Snapshot): Child[] {
  const lost = view.status === 'lost';
  const manage = h('p', { 'data-key': 'manage' }, button({ act: 'services', disabled: lost }, 'Manage all services…'));
  if (!s.services) {
    const gap = servicesGap(view, s);
    return [header('Services'), h('p', null, GAP[gap]), gap !== 'systemd' && manage];
  }
  const { running, failed } = s.services;
  if (failed === null) { return [header('Services'), h('p', null, `${plural(running, 'service is', 'services are')} running.`), manage]; }
  const { shown, more } = limited(state, 'services', failed, 'failed services');
  return [
    header(failed.length ? 'Failed services' : 'No failed services'),
    shown.length > 0 && table(['Service', { title: 'Description', class: 'hide-narrow' }, 'Failed', 'Reason', ACTION], shown.map((f) => h('tr', { 'data-key': f.name },
      cell('path', h('code', null, f.name)), cell('wrap hide-narrow', f.description),
      cell('wrap', known(f.secondsAgo, (seconds) => `${formatDuration(seconds)} ago`)), cell('wrap', known(f.reason, String)),
      cell('act', button({ act: 'serviceLog', arg: f.name, about: f.name, disabled: lost }, 'View log'),
        button({ act: 'restartService', arg: f.name, about: f.name, disabled: lost }, 'Restart…')))), 'Failed services'),
    more, manage,
  ];
}

const DETAIL: Record<RowId, (view: ServerView, state: PageState, s: Snapshot) => Child[]> = {
  cpu: cpuDetail, memory: memoryDetail, disk: diskDetail, network: networkDetail, services: servicesDetail,
};

// ---------------------------------------------------------------- Verdict

const FOLLOW: Record<RowId, string> = {
  cpu: 'See the processes', memory: 'See the processes', disk: 'See the disks', network: 'See the network', services: 'See the services',
};

const follow = (f: Finding): Child => f.row && button({ act: 'finding', arg: f.id, about: f.title }, f.folder ? 'See what fills it' : FOLLOW[f.row]);

interface Verdict { mark: Mark | null; title: string; text: Child[]; also?: Finding[]; note?: string | null }

function verdictOf(view: ServerView, open: RowId, now: number): Verdict {
  const s = view.snapshot;
  const age = s && Math.max(0, now - s.at) / 1000;
  const old = s && h('p', null, `The numbers below are from ${clockTime(s.at, now)}, ${age! < 1 ? 'just now' : `${formatDuration(age!)} ago`}.`);
  const why = view.error && h('p', null, view.error);
  if (view.status === 'lost') {
    return {
      mark: 'warn', title: `Connection to ${view.name} was lost`,
      text: [why, old, h('p', { class: 'way-out' }, button({ act: 'reconnect', class: 'btn main', busy: view.reconnecting }, view.reconnecting ? 'Reconnecting…' : 'Reconnect'))],
    };
  }
  if (view.status === 'failed') {
    return { mark: 'warn', title: s ? 'The last check failed' : `${view.name} could not be checked`, text: [why, old], note: view.watchNote };
  }
  if (s && view.old) {
    const checking = view.status === 'checking';
    return {
      mark: checking ? null : 'warn', title: checking ? `Checking ${view.name}` : 'These numbers are old', note: view.watchNote,
      text: [old, !checking && h('p', null, 'Check again to see how the server is now.')],
    };
  }
  if (!s) {
    return {
      mark: null, title: `Checking ${view.name}`, note: view.watchNote,
      text: [h('p', null, `This takes ${view.windows ? 'a few seconds' : 'about a second'}: the processor is measured twice.`)],
    };
  }
  const [main, ...problems] = view.findings.filter(isProblem);
  const notes = view.findings.filter((f) => !isProblem(f));
  if (main) {
    return {
      mark: main.level, title: main.title, also: [...problems, ...notes], note: view.watchNote,
      text: [h('p', null, phrase(main.text), (main.folder || main.row !== open) && [' ', follow(main)])],
    };
  }
  const read = [s.cpu?.busy != null && 'CPU', s.memory && 'memory', s.disks && 'disks', s.network && 'network', s.services?.failed && 'services'].filter((name): name is string => !!name);
  if (!read.length) { return { mark: 'warn', title: 'Nothing could be measured', text: [], also: notes, note: view.watchNote }; }
  const list = read.length > 1 ? `${read.slice(0, -1).join(', ')} and ${read[read.length - 1]}` : read[0];
  return {
    mark: 'calm', title: 'Nothing abnormal in what was checked', also: notes, note: view.watchNote,
    text: [h('p', null, view.watch ? `Read again every ${view.watch} seconds while this tab is showing.`
      : `${list[0].toUpperCase()}${list.slice(1)} ${read.length > 1 ? 'were' : 'was'} read once.`)],
  };
}

function drawVerdict({ mark, title, text, also = [], note }: Verdict): HTMLElement {
  return h('section', { class: `verdict home ${mark ? '' : 'plain'}`, tabindex: -1, 'data-key': 'verdict', 'aria-label': 'Result' },
    mark && h('span', { class: `sign ${mark}`, 'data-key': 'sign' }, icon(mark)),
    h('div', { 'aria-live': 'polite', 'data-key': 'title' }, h('h2', null, title)),
    text,
    (also.length > 0 || note) && h('ul', { class: 'also' },
      also.map((f) => h('li', { 'data-key': f.id, class: f.level === 'note' ? 'calm' : null },
        h('span', { class: `sign ${f.level === 'note' ? 'calm' : f.level}` }, icon(f.level)),
        h('span', null, h('span', { class: `title ${f.level}` }, f.title), f.title.endsWith('.') ? ' ' : '. ', phrase(f.text), ' ', follow(f)))),
      note && h('li', { 'data-key': 'watch note' }, h('span', { class: 'sign warn' }, icon('warn')), h('span', null, note))));
}

// ---------------------------------------------------------------- Screens

function facts(view: ServerView): string {
  const s = view.snapshot;
  if (!s) { return view.address; }
  const up = s.uptimeSeconds === null ? null : s.limits ? `started ${formatDuration(s.uptimeSeconds)} ago` : `up ${formatDuration(s.uptimeSeconds)}`;
  const limits = s.limits && [
    s.limits.processors !== null && cores(s.limits.processors), s.limits.memory !== null && formatBytes(s.limits.memory),
  ].filter(Boolean).join(' and ');
  return line(view.address, s.os,
    s.limits?.processors == null && s.processors !== null && cores(s.processors),
    s.limits?.memory == null && s.memory && formatBytes(s.memory.total),
    limits && `container limited to ${limits}`, up);
}

function top(title: string, about: string, tools: Child[], hint?: string | null): HTMLElement {
  return h('div', { class: 'top', 'data-key': 'top' },
    h('div', { class: 'who' }, h('h1', { title: hint }, title), h('div', { class: 'facts' }, about)),
    h('div', { class: 'tools' }, tools));
}

function drawServer(view: ServerView, state: PageState, now: number): HTMLElement {
  const s = view.snapshot;
  const lost = view.status === 'lost';
  const checking = view.status === 'checking';
  const open = state.row ?? view.findings.find((f) => f.row)?.row ?? 'cpu';
  const tools = [
    s && h('span', { class: 'facts', 'data-key': 'time' }, `Checked ${clockTime(s.at, now)}, took ${(s.tookMs / 1000).toFixed(1)} s`),
    h('label', { class: 'facts' }, 'Watch ', h('select', { value: view.watch, disabled: lost || (checking && !s) },
      WATCH_CHOICES.map((seconds) => h('option', { value: String(seconds) }, seconds ? `Every ${seconds} s` : 'Off')))),
    button({ act: 'check', class: lost ? 'btn' : 'btn main', disabled: lost, busy: checking }, checking ? 'Checking…' : 'Check again'),
  ];
  const rowsAndDetail = s ? [
    rows(view, s, open),
    h('section', { id: 'detail', class: 'detail home', tabindex: -1, 'data-key': `detail ${open}`, 'aria-label': ROWS.find(([row]) => row === open)![1] }, DETAIL[open](view, state, s)),
  ] : checking && emptyRows();
  const remarks = [
    view.watch > 0 && !lost && 'Watching stops when this tab is hidden.',
    s && s.missing.length > 0 && `Not checked: ${s.missing.join(', ')}.`,
  ].filter(Boolean).join(' ');
  return h('main', { id: 'app', class: ['monitor', view.watch > 0 && 'watching', isOld(view) && 'stale', lost && 'lost'].filter(Boolean).join(' '), 'aria-busy': String(checking) },
    top(view.name, facts(view), tools, s?.host),
    drawVerdict(verdictOf(view, open, now)),
    rowsAndDetail,
    h('div', { class: 'foot', 'data-key': 'foot' }, h('span', null, remarks),
      !lost && button({ act: 'terminal' }, view.windows ? 'Open a live view in a terminal' : 'Open htop in a terminal')));
}

function fleetVerdict(view: FleetView): Verdict {
  const total = view.rows.length;
  if (!total) { return { mark: null, title: 'No server is connected', text: [h('p', null, 'Connect to a server in the SSH Lite side bar, then check again.')] }; }
  const answered = view.rows.filter((r) => r.level !== null || r.status === 'ready');
  const trouble = answered.filter((r) => r.status !== 'failed' && (r.level === 'bad' || r.level === 'warn'));
  const silent = view.rows.filter((r) => r.status === 'failed').length;
  if (!answered.length && !silent) { return { mark: null, title: `Checking ${plural(total, 'server')}`, text: [] }; }
  const waiting = view.rows.filter((r) => r.status === 'checking').length;
  const text = line(silent > 0 && `${plural(silent, 'server')} could not be checked`, waiting > 0 && `${plural(waiting, 'server is', 'servers are')} still being checked`);
  return {
    mark: trouble.some((r) => r.level === 'bad') ? 'bad' : trouble.length || silent ? 'warn' : 'calm',
    title: trouble.length ? `${trouble.length} of ${plural(total, 'server')} ${trouble.length === 1 ? 'needs' : 'need'} attention`
      : silent + waiting ? 'Nothing abnormal in the servers that answered' : 'Nothing abnormal in what was checked',
    text: [text && h('p', null, `${text}.`)],
  };
}

function fleetRow(r: FleetRow): HTMLElement {
  const percent = (label: string, value: number | null) => h('td', { class: 'share', 'data-label': label }, value !== null ? [mini(value), ` ${formatPercent(value)}`] : r.status === 'checking' ? '' : UNKNOWN);
  const mark: Mark = r.status === 'failed' ? 'warn' : r.level === 'bad' || r.level === 'warn' ? r.level : 'calm';
  const result = r.status === 'checking' && !r.text ? 'Checking…' : [h('span', { class: `sign ${mark}` }, icon(mark)), r.text || 'Nothing abnormal'];
  return h('tr', { 'data-key': r.id, 'data-act': 'open', 'data-arg': r.id },
    cell('server', button({ act: 'open', arg: r.id }, r.name), h('div', { class: 'split' }, r.address)),
    cell(`result ${r.status === 'checking' && !r.text ? 'calm' : mark}`, h('span', null, result)),
    percent('CPU', r.cpu), percent('Memory', r.memory), percent('Disk', r.disk));
}

function drawFleet(view: FleetView, now: number): HTMLElement {
  const count = view.rows.length;
  return h('main', { id: 'app', class: 'monitor fleet', 'aria-busy': String(view.checking) },
    top('Connected servers', count > 1 ? `${count} servers, the ones that need attention first` : plural(count, 'server'), [
      view.at !== null && h('span', { class: 'facts', 'data-key': 'time' }, `Checked ${clockTime(view.at, now)}`),
      button({ act: 'check', class: 'btn main', busy: view.checking }, view.checking ? 'Checking…' : 'Check all again'),
    ]),
    drawVerdict(fleetVerdict(view)),
    count > 0 && h('div', { 'data-key': 'servers', class: 'home', tabindex: -1 }, table(['Server', 'Result', 'CPU', 'Memory', 'Fullest disk'], view.rows.map(fleetRow), 'Connected servers')));
}

export function drawView(view: MonitorView, state: PageState, now: number): HTMLElement {
  return view.kind === 'fleet' ? drawFleet(view, now) : drawServer(view, state, now);
}

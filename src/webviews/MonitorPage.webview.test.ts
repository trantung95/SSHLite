/**
 * The page of the server monitor (webview-src/monitor), run in a small fake document.
 */
import { loadWebview } from '../__mocks__/webviewDom';
import type { DiskUse, Finding, FleetRow, FolderScan, FromPage, PortList, ProcessUse, ServerView, Snapshot } from '../services/monitor/types';

const GB = 1024 ** 3;
const proc = (o: Partial<ProcessUse> = {}): ProcessUse => ({
  pid: 100, user: 'root', name: 'nginx', command: '/usr/sbin/nginx -g daemon', cpu: 5, memory: GB, seconds: 3600, zombie: false, ...o,
});
const disk = (o: Partial<DiskUse> = {}): DiskUse => ({ mount: '/', size: 80 * GB, free: 40 * GB, usedPercent: 50, inodesUsedPercent: 1, network: false, ...o });
const snapshot = (o: Partial<Snapshot> = {}): Snapshot => ({
  at: Date.now() - 1000, tookMs: 1200, system: 'linux', host: 'h1', os: 'Debian 12', processors: 4, uptimeSeconds: 86400 * 43, limits: null,
  cpu: { busy: 50, user: 40, system: 10, waiting: 0, stolen: 0, runnable: 1, load: [1, 0.5, 0.25], pressure: 0, throttled: null },
  memory: { total: 16 * GB, available: 12 * GB, cache: 8 * GB, swapTotal: 4 * GB, swapUsed: GB, swapIn: 0, pressure: 0, killed: 0 },
  disks: [disk()], diskActivity: null, diskPressure: 0, network: [{ name: 'eth0', receive: 2048, send: 1024, counted: true }],
  services: { running: 41, failed: [] }, processes: [proc()], missing: [], ...o,
});
const server = (o: Partial<ServerView> = {}): ServerView => ({
  kind: 'server', name: 'web', address: 'me@203.0.113.1', windows: false, status: 'ready', reconnecting: false, error: null, old: false, snapshot: snapshot(),
  findings: [], watch: 0, watchNote: null, history: { cpu: [], memory: [] }, scan: null, ports: null, ...o,
});
const finding = (o: Partial<Finding> = {}): Finding => ({ id: 'f', level: 'bad', row: 'memory', title: 'Memory is short', text: ['Little is left.'], state: 'Short', ...o });
const scan = (o: Partial<FolderScan> = {}): FolderScan => ({
  path: '/var/log', trail: ['/var', '/var/log'], status: 'done', error: null, seconds: 8, total: 10 * GB,
  children: [{ path: '/var/log/journal', name: 'journal', size: 9 * GB }], files: GB, denied: 2, partial: false, otherDisks: [], subvolumes: false, ...o,
});
const ports = (count: number): PortList => ({
  status: 'done', error: null,
  ports: Array.from({ length: count }, (_, i) => ({ port: 8000 + i, protocol: i ? 'tcp' : 'udp', process: null, addresses: ['*'], reach: 'everywhere' } as const)),
});

describe('monitor page', () => {
  let page: ReturnType<typeof loadWebview>;
  beforeEach(() => { page = loadWebview('monitor'); });

  const show = (o: Partial<ServerView> = {}) => page.receive({ type: 'view', view: server(o) });
  const text = (selector = 'main') => page.all(selector).map((n) => n.textContent).join('\n');
  const row = (id: string) => page.all(`.row[data-arg="${id}"]`)[0];
  const openRow = () => page.all('.row[aria-expanded="true"]').map((n) => n.getAttribute('data-arg'));
  const act = (name: string, arg?: string | number) => page.all(`[data-act="${name}"]${arg === undefined ? '' : `[data-arg="${arg}"]`}`)[0];
  /** What the page asked for since it was ready */
  const asked = (): FromPage[] => page.sent.slice(1);
  const pids = () => page.all('tr[data-pid]').map((n) => Number(n.getAttribute('data-pid')));

  it('says that it is ready, and logs through the extension', () => {
    expect(page.sent).toEqual([{ type: 'ready' }]);
    expect(page.logs[0]).toMatchObject({ level: 'info', scope: 'monitor-page', event: 'mount' });
    page.emit('error', { message: 'boom' });
    page.emit('unhandledrejection', { reason: new Error('late') });
    expect(page.logs.slice(1)).toEqual([
      { type: 'log', level: 'info', scope: 'monitor-page', event: 'error', payload: { message: 'boom' } },
      { type: 'log', level: 'info', scope: 'monitor-page', event: 'unhandled-rejection', payload: { reason: 'Error: late' } },
    ]);
  });

  it('shows markup in names from the server as text', () => {
    const evil = '<img src=x onerror=alert(1)>';
    show({
      name: evil, address: evil, error: evil, findings: [finding({ row: 'disk', title: evil, text: [evil, { code: evil }], state: evil })],
      snapshot: snapshot({ os: evil, processes: [proc({ name: evil, command: evil, user: evil })], disks: [disk({ mount: evil })], missing: [evil], services: { running: 1, failed: [{ name: evil, description: evil, reason: evil, secondsAgo: 5 }] } }),
      scan: scan({ children: [{ path: evil, name: evil, size: 1 }], trail: [evil], path: evil }), ports: { ...ports(1), ports: [{ port: 1, protocol: 'tcp', process: evil, addresses: [evil], reach: 'address' }] },
    });
    for (const id of ['cpu', 'memory', 'disk', 'network', 'services']) {
      row(id).click();
      expect(page.all('img')).toEqual([]);
      expect(text('.detail')).toContain(evil);
    }
    expect(text('h1')).toBe(evil);
  });

  describe('state', () => {
    it('first check: says so, without any number', () => {
      show({ status: 'checking', snapshot: null });
      expect(text('h2')).toBe('Checking web');
      expect(text('.rows')).toBe('CPUMemoryDiskNetworkServices');
      expect(page.all('button.row')).toEqual([]);
      expect(act('check').textContent).toBe('Checking…');
      act('check').click();
      expect(asked()).toEqual([]);
    });

    it('checking again: the numbers stay', () => {
      show({ status: 'checking', findings: [finding()] });
      expect(text('h2')).toBe('Memory is short');
      expect(act('check').textContent).toBe('Checking…');
      expect(text('.rows')).toContain('50% · 2.0 of 4 cores');
    });

    it('nothing found: says what was checked', () => {
      show({ findings: [finding({ id: 'note', level: 'note', row: null, title: 'Started 5 minutes ago', state: '' })] });
      expect(text('h2')).toBe('Nothing abnormal in what was checked');
      expect(text('.verdict p')).toBe('CPU, memory, disks, network and services were read once.');
      expect(text('.also')).toContain('Started 5 minutes ago');
      expect(text()).not.toMatch(/healthy/i);
      expect(page.all('.bad')).toEqual([]);
    });

    it('nothing measured: does not say that nothing is abnormal', () => {
      show({ snapshot: snapshot({ cpu: null, memory: null, disks: null, network: null, services: null }) });
      expect(text('h2')).toBe('Nothing could be measured');
    });

    it('findings: the first is the verdict, a problem has an icon and words in its row', () => {
      show({ findings: [finding(), finding({ id: 'd', level: 'warn', row: 'disk', title: '/ is nearly full', state: 'Nearly full' })] });
      expect(text('h2')).toBe('Memory is short');
      expect(text('.also')).toContain('/ is nearly full');
      const state = row('disk').querySelector('.state')!;
      expect([state.textContent, state.classList.contains('warn'), state.querySelectorAll('svg').length]).toEqual(['Nearly full', true, 1]);
      expect(row('cpu').querySelector('.state')!.textContent).toBe('');
    });

    it('failed without numbers', () => {
      show({ status: 'failed', error: 'No answer in 10 seconds', snapshot: null });
      expect(text('.verdict')).toBe('web could not be checkedNo answer in 10 seconds');
      expect(page.all('.row')).toEqual([]);
      act('check').click();
      expect(asked()).toEqual([{ type: 'check' }]);
    });

    it('failed with old numbers: marks them as old, with their time', () => {
      show({ status: 'failed', error: 'No answer', old: true, watchNote: 'Watch is off now.', snapshot: snapshot({ at: Date.now() - 6 * 60_000 - 500 }), findings: [finding()] });
      expect(text('h2')).toBe('The last check failed');
      expect(text('.verdict')).toMatch(/No answerThe numbers below are from .*\d\d:\d\d:\d\d, 6 minutes ago\.Watch is off now\./);
      expect(page.$('app').classList.contains('stale')).toBe(true);
      expect(text('.rows')).toContain('50%');
    });

    it('old numbers after the connection came back: no present verdict, also during the next check', () => {
      show({ old: true, findings: [finding()] });
      expect(text('h2')).toBe('These numbers are old');
      expect(text('.verdict')).not.toContain(finding().title);
      expect(page.$('app').classList.contains('stale')).toBe(true);
      show({ status: 'checking', old: true, findings: [finding()] });
      expect(text('h2')).toBe('Checking web');
      expect(page.$('app').classList.contains('stale')).toBe(true);
    });

    it('the disk row shows the disk its state is about', () => {
      const disk = { size: 100, free: 50, usedPercent: 50, inodesUsedPercent: 1, network: false };
      show({ snapshot: snapshot({ disks: [{ ...disk, mount: '/data', usedPercent: 93 }, { ...disk, mount: '/boot', usedPercent: 91 }] }), findings: [finding({ row: 'disk', folder: '/boot', state: 'Nearly full' })] });
      expect(text('.row[data-arg="disk"]')).toContain('left on /boot · 1 more');
    });

    it('says only what was read', () => {
      show({ snapshot: snapshot({ services: { running: 80, failed: null } }) });
      expect(text('.verdict')).toContain('were read once');
      expect(text('.verdict')).not.toContain('services');
    });

    it('lost: nothing can be done on the server but to connect again', () => {
      const old = server({ status: 'lost', old: true, scan: scan(), ports: ports(12), snapshot: snapshot({ processes: Array.from({ length: 12 }, (_, i) => proc({ pid: i + 2 })), services: { running: 1, failed: [{ name: 'a.service', description: '', reason: null, secondsAgo: null }] } }) });
      page.receive({ type: 'view', view: old });
      expect(text('h2')).toBe('Connection to web was lost');
      const local = ['row', 'all', 'sort', 'reconnect'];
      const seen = new Set<string>();
      for (const id of ['cpu', 'memory', 'disk', 'network', 'services']) {
        row(id).click();
        for (const button of page.all('button[data-act]').filter((b) => !local.includes(b.getAttribute('data-act')!))) {
          seen.add(button.getAttribute('data-act')!);
          button.click();
        }
      }
      expect([...seen].sort()).toEqual(['check', 'forward', 'ports', 'restartService', 'scan', 'serviceLog', 'services', 'showFolder', 'stop']);
      expect(asked()).toEqual([]);
      expect(page.all('select')[0].hasAttribute('disabled')).toBe(true);
      act('reconnect').click();
      expect(asked()).toEqual([{ type: 'reconnect' }]);
      page.receive({ type: 'view', view: { ...old, reconnecting: true } });
      expect(act('reconnect').textContent).toBe('Reconnecting…');
      act('reconnect').click();
      expect(asked()).toHaveLength(1);
    });
  });

  describe('unknown is never 0', () => {
    const nothing = snapshot({
      cpu: null, memory: null, disks: [disk({ mount: '/mnt', size: null, free: null, usedPercent: null, inodesUsedPercent: null })], diskActivity: null, network: null, services: null,
      processors: null, uptimeSeconds: null, processes: [proc({ user: null, cpu: null, memory: null, seconds: null })], missing: ['processor use', 'services (no answer)'],
    });

    it('in the rows', () => {
      show({ snapshot: nothing });
      expect(page.all('.row .value').map((n) => n.textContent)).toEqual(['unknown', 'unknown', 'unknown on /mnt', 'unknown', 'unknown']);
      expect(page.all('.bar')).toEqual([]);
      expect(text('.foot')).toContain('Not checked: processor use, services (no answer).');
    });

    it('in the details', () => {
      show({ snapshot: nothing });
      const details = ['cpu', 'memory', 'disk', 'network', 'services'].map((id) => { row(id).click(); return text('.detail'); });
      expect(details[0]).toContain('100unknownunknownunknown');
      expect(details[2]).toContain('/mntNo answerunknownunknown');
      expect(details[3]).toContain('The network speed of this server is unknown.');
      expect(details[4]).toContain('it is unknown whether one has failed');
      expect(details.join('\n')).not.toMatch(/\b0(\.0+)?( |%)/);
    });

    it('in a folder scan: disks of their own, which can be measured next', () => {
      show({ scan: scan({ otherDisks: ['/var/lib', '/var/<b>'], subvolumes: true }) });
      row('disk').click();
      expect(text('.scan')).toContain('Not counted, because each is a disk of its own: /var/lib, /var/<b>.');
      expect(text('.scan')).toContain('Subvolumes of btrfs that are not mounted are not counted.');
      act('scan', '/var/lib').click();
      expect(asked()).toEqual([{ type: 'scan', path: '/var/lib' }]);
    });

    it('in a folder scan that was cut off', () => {
      show({ scan: scan({ total: null, files: null, partial: true }) });
      row('disk').click();
      expect(text('.scan')).toContain('At least 9 GB');
      expect(text('.scan')).toContain('Not everything was measured');
      expect(text('.scan')).toContain('Files in this folderunknown');
      expect(text('.scan')).not.toContain('%');
    });

    it('in the line of the last checks: a failed check is a gap', () => {
      show({ watch: 10, history: { cpu: [10, 20, null, 30, null], memory: [null, 5] } });
      const lines = page.all('.spark');
      expect(lines).toHaveLength(1);
      expect(lines[0].querySelector('path')!.getAttribute('d')!.match(/[ML]/g)).toEqual(['M', 'L', 'M']);
    });
  });

  it('tells why failed services cannot be listed', () => {
    show({ snapshot: snapshot({ services: null, missing: ['services (this server does not use systemd)'] }) });
    row('services').click();
    expect(text('.detail')).toContain('This server does not use systemd, so failed services cannot be listed.');
    show({ windows: true, snapshot: snapshot({ services: { running: 88, failed: null } }) });
    expect(row('services').textContent).toBe('Services88 running');
    expect(text('.detail')).toContain('88 services are running.');
    expect(act('services').textContent).toBe('Manage all services…');
  });

  describe('selected row', () => {
    it('is that of the first finding, or CPU', () => {
      show();
      expect(openRow()).toEqual(['cpu']);
      show({ findings: [finding({ row: null, level: 'note' }), finding()] });
      expect(openRow()).toEqual(['memory']);
    });

    it('stays once the user chose it, also in a tab that was hidden', () => {
      show();
      row('network').click();
      show({ findings: [finding()] });
      expect(openRow()).toEqual(['network']);
      page = loadWebview('monitor', page.saved.state);
      show({ findings: [finding()] });
      expect(openRow()).toEqual(['network']);
    });

    it('follows a click on a finding, and measures its folder', () => {
      show({ findings: [finding(), finding({ id: 'd', level: 'warn', row: 'disk', folder: '/var' }), finding({ id: 's', row: 'services' })] });
      act('finding', 'd').click();
      expect(openRow()).toEqual(['disk']);
      expect(page.focused()).toBe(row('disk'));
      expect(asked()).toEqual([{ type: 'scan', path: '/var' }]);
      act('finding', 's').click();
      expect(openRow()).toEqual(['services']);
      expect(asked()).toHaveLength(1);
    });
  });

  describe('an answer below the window', () => {
    const answers = [
      ['disk', 'scan', { scan: scan({ status: 'running', children: [] }) }, { scan: scan() }],
      ['network', 'ports', { ports: { status: 'running', error: null, ports: [] } }, { ports: ports(3) }],
    ] as const;

    it.each(answers)('%s: comes into view once, when it is complete', (id, name, running, done) => {
      show();
      row(id).click();
      act(name).click();
      show(running as Partial<ServerView>);
      const scrolled = jest.fn();
      page.all(`[data-key="${name}"]`)[0].scrollIntoView = scrolled;
      expect(scrolled).not.toHaveBeenCalled();
      show(done as Partial<ServerView>);
      expect(scrolled).toHaveBeenCalledTimes(1);
      show(done as Partial<ServerView>);
      expect(scrolled).toHaveBeenCalledTimes(1);
    });

    it.each(['wheel', 'keydown', 'pointerdown'])('does not move the page after %s', (type) => {
      show();
      row('disk').click();
      act('scan').click();
      show({ scan: scan({ status: 'running', children: [] }) });
      const scrolled = jest.fn();
      page.all('[data-key="scan"]')[0].scrollIntoView = scrolled;
      page.emit(type, {});
      show({ scan: scan() });
      expect(scrolled).not.toHaveBeenCalled();
    });
  });

  it('sends exactly the message of each action', () => {
    show({ scan: scan({ status: 'running' }), snapshot: snapshot({ services: { running: 1, failed: [{ name: 'a b.service', description: 'x', reason: null, secondsAgo: 60 }] } }) });
    const press = (id: string, name: string, arg?: string | number) => { row(id).click(); act(name, arg).click(); return asked().pop(); };
    expect(press('cpu', 'check')).toEqual({ type: 'check' });
    expect(press('cpu', 'stop')).toEqual({ type: 'stop', pid: 100 });
    expect(press('cpu', 'terminal')).toEqual({ type: 'terminal' });
    expect(press('disk', 'scan', '/')).toEqual({ type: 'scan', path: '/' });
    expect(press('disk', 'scan', '/var')).toEqual({ type: 'scan', path: '/var' });
    expect(press('disk', 'scan', '/var/log/journal')).toEqual({ type: 'scan', path: '/var/log/journal' });
    expect(press('disk', 'stopScan')).toEqual({ type: 'stopScan' });
    expect(press('disk', 'showFolder')).toEqual({ type: 'showFolder', path: '/var/log/journal' });
    expect(press('network', 'ports')).toEqual({ type: 'ports' });
    expect(press('services', 'serviceLog')).toEqual({ type: 'serviceLog', name: 'a b.service' });
    expect(press('services', 'restartService')).toEqual({ type: 'restartService', name: 'a b.service' });
    expect(press('services', 'services')).toEqual({ type: 'services' });
    show({ ports: ports(2) });
    expect(press('network', 'forward')).toEqual({ type: 'forward', port: 8001 });
    expect(page.all('[data-act="forward"]')).toHaveLength(1); // not for UDP
    const watch = page.all('select')[0];
    watch.value = '30';
    watch.fire('change');
    expect(asked().pop()).toEqual({ type: 'watch', seconds: 30 });
    expect(asked()).toHaveLength(14);
  });

  it('does not offer to stop the system or what has already ended', () => {
    const processes = [proc({ pid: 1 }), proc({ pid: 4 }), proc({ pid: 5 }), proc({ pid: 6, zombie: true })];
    const offered = () => page.all('[data-act="stop"]').map((n) => n.getAttribute('data-arg'));
    show({ snapshot: snapshot({ processes }) });
    expect(offered()).toEqual(['4', '5']);
    show({ windows: true, snapshot: snapshot({ processes }) });
    expect(offered()).toEqual(['5']);
  });

  it('shows the first processes and all of them on a click', () => {
    show({ snapshot: snapshot({ processes: Array.from({ length: 25 }, (_, i) => proc({ pid: 100 + i, cpu: i })) }) });
    expect(pids()).toEqual([124, 123, 122, 121, 120, 119, 118, 117, 116, 115]);
    expect(act('all').textContent).toBe('Show all 25 processes');
    act('all').click();
    expect(pids()).toHaveLength(25);
    show({ snapshot: snapshot({ processes: Array.from({ length: 26 }, (_, i) => proc({ pid: 100 + i, cpu: i })) }) });
    expect(pids()).toHaveLength(26);
    act('all').click();
    expect(pids()).toHaveLength(10);
  });

  it('sorts by CPU, below Memory by memory, and as the user asks', () => {
    show({ snapshot: snapshot({ processes: [proc({ pid: 7, cpu: 1, memory: 9 }), proc({ pid: 8, cpu: null, memory: 99 }), proc({ pid: 9, cpu: 5, memory: null })] }) });
    expect(pids()).toEqual([9, 7, 8]);
    row('memory').click();
    expect(pids()).toEqual([8, 7, 9]);
    act('sort', 'memory cpu').click();
    expect(pids()).toEqual([9, 7, 8]);
    expect(page.all('[aria-sort="descending"]').map((n) => n.textContent)).toEqual(['CPU now ↓']);
  });

  it('lists interfaces that are not in the total last, and says so', () => {
    show({ snapshot: snapshot({ network: [{ name: 'docker0', receive: 5000, send: 5000, counted: false }, { name: 'eth0', receive: 2048, send: 1024, counted: true }] }) });
    row('network').click();
    expect(row('network').textContent).toContain('In 2 KB/s · Out 1 KB/s');
    expect(page.all('tr[data-key]').map((n) => n.textContent)).toEqual(['eth02 KB/s1 KB/s', 'docker05 KB/s5 KB/sNot in the total']);
  });

  it('marks the same process in the bar and in the list', () => {
    show({ snapshot: snapshot({ processes: [proc({ pid: 7, cpu: 150 }), proc({ pid: 8 })] }) });
    const hot = () => page.all('.hot').map((n) => [n.tag, n.getAttribute('data-pid')]);
    page.all('i[data-pid="7"]')[0].fire('mouseover');
    expect(hot()).toEqual([['i', '7'], ['tr', '7']]);
    show({ snapshot: snapshot({ processes: [proc({ pid: 7, cpu: 160 }), proc({ pid: 8 })] }) });
    expect(hot()).toEqual([['i', '7'], ['tr', '7']]);
    page.all('tr[data-pid="8"]')[0].fire('mouseover');
    expect(hot()).toEqual([['i', '8'], ['tr', '8']]);
  });

  describe('an update', () => {
    const three = (...cpu: number[]) => ({ snapshot: snapshot({ processes: cpu.map((c, i) => proc({ pid: 100 + i, cpu: c })) }) });

    it('keeps the elements and the focus, also when the order changes', () => {
      show(three(3, 2, 1));
      const button = act('stop', 102);
      button.focus();
      show(three(1, 2, 3));
      expect(pids()).toEqual([102, 101, 100]);
      expect(act('stop', 102)).toBe(button);
      expect(page.focused()).toBe(button);
    });

    it('keeps the focus on "Check again" during the check', () => {
      show();
      act('check').focus();
      show({ status: 'checking' });
      expect(page.focused()).toBe(act('check'));
    });

    it('moves the focus nearby when its element is gone', () => {
      show(three(3, 2, 1));
      act('stop', 102).focus();
      show(three(3, 2));
      expect(page.focused()).toBe(page.all('.detail')[0]);
    });

    it('takes no focus that it did not have', () => {
      show();
      show({ status: 'lost', old: true });
      expect(page.focused()).toBeNull();
    });
  });

  describe('all servers', () => {
    const fleetRow = (o: Partial<FleetRow>): FleetRow => ({ id: 'a', name: 'web', address: 'me@h', status: 'ready', level: null, text: 'Nothing abnormal', cpu: 10, memory: 20, disk: 30, ...o });
    const fleet = (rows: FleetRow[], checking = false) => page.receive({ type: 'view', view: { kind: 'fleet', checking, at: Date.now(), rows } });
    const lines = () => page.all('tr[data-key]').map((n) => n.textContent);

    it('counts what needs attention and keeps the order it was given', () => {
      fleet([fleetRow({ id: 'z', name: 'z', level: 'bad', text: 'Memory is short' }), fleetRow({ id: 'x', name: 'x', status: 'failed', text: 'No answer', cpu: null, memory: null, disk: null }), fleetRow({})]);
      expect(text('h2')).toBe('1 of 3 servers needs attention');
      expect(text('.verdict p')).toBe('1 server could not be checked.');
      expect(lines()).toEqual(['zme@hMemory is short 10% 20% 30%', 'xme@hNo answerunknownunknownunknown', 'webme@hNothing abnormal 10% 20% 30%']);
    });

    it('does not say that nothing is abnormal about a server that did not answer', () => {
      fleet([fleetRow({}), fleetRow({ id: 'x', status: 'failed', text: 'No answer', cpu: null, memory: null, disk: null })]);
      expect(text('h2')).toBe('Nothing abnormal in the servers that answered');
      expect(page.all('.verdict')[0].querySelector('.sign')!.classList.contains('warn')).toBe(true);
    });

    it('opens a server and checks all again', () => {
      fleet([fleetRow({ id: 'one' }), fleetRow({ id: 'two' })]);
      page.all('tr[data-arg="two"]')[0].click();
      page.all('button[data-arg="one"]')[0].click();
      act('check').click();
      expect(asked()).toEqual([{ type: 'open', id: 'two' }, { type: 'open', id: 'one' }, { type: 'check' }]);
    });

    it('while the first answers are missing', () => {
      fleet([fleetRow({ status: 'checking', text: '', cpu: null, memory: null, disk: null })], true);
      expect(text('h2')).toBe('Checking 1 server');
      expect(lines()).toEqual(['webme@hChecking…']);
      act('check').click();
      expect(asked()).toEqual([]);
    });

    it('without any server', () => {
      fleet([]);
      expect(text('h2')).toBe('No server is connected');
    });
  });
});

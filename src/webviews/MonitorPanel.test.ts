jest.mock('fs', () => ({ ...jest.requireActual('fs'), readFileSync: () => '<meta content="__CSP__"><link href="__STYLES_URI__"><script nonce="__NONCE__" src="__SCRIPT_URI__">' }));
jest.mock('../services/monitor/collect', () => ({ collect: (...a: unknown[]) => server.collect(...a) }));
jest.mock('../services/monitor/details', () => ({
  ...jest.requireActual('../services/monitor/details'),
  scanFolder: (...a: unknown[]) => server.scan(...a), listPorts: (...a: unknown[]) => server.ports(...a), serviceLog: (...a: unknown[]) => server.log(...a),
}));
jest.mock('../connection/ConnectionManager', () => ({ ConnectionManager: { getInstance: () => manager } }));
jest.mock('../services/HostService', () => ({ HostService: { getInstance: () => ({ getAllHosts: () => savedHosts }) } }));
jest.mock('../services/SystemToolsService', () => ({ SystemToolsService: { getInstance: () => tools } }));
jest.mock('../services/PortForwardService', () => ({ PortForwardService: { getInstance: () => forwards } }));
jest.mock('../services/ServerMonitorService', () => ({ ServerMonitorService: { getInstance: () => ({ watchLiveTerminal: server.terminal }) } }));

import * as vscode from 'vscode';
import { createMockConnection, createMockHostConfig } from '../__mocks__/testHelpers';
import type { SSHConnection } from '../connection/SSHConnection';
import { ActivityService } from '../services/ActivityService';
import type { FleetView, FromPage, ServerView, Snapshot } from '../services/monitor/types';
import { AbortedError, ConnectionState } from '../types';
import { MonitorFleetPanel } from './MonitorFleetPanel';
import { addressOf, MonitorPanel } from './MonitorPanel';

var server = { collect: jest.fn(), scan: jest.fn(), ports: jest.fn(), log: jest.fn(), terminal: jest.fn() };
var tools = { killProcess: jest.fn(), runServiceAction: jest.fn() };
var forwards = { forwardPort: jest.fn() };
var connections = new Map<string, any>();
var listeners: Array<() => void> = [];
var reconnecting = false;
var savedHosts: Array<{ id: string; name: string }> = [];
var measured: string[] = [];
var manager = {
  getConnection: (id: string) => connections.get(id),
  getAllConnections: () => [...connections.values()],
  isReconnecting: () => reconnecting,
  connect: jest.fn(),
  onDidChangeConnections: (l: () => void) => {
    listeners.push(l);
    return { dispose: () => { listeners = listeners.filter((x) => x !== l); } };
  },
  onReconnecting: () => ({ dispose: () => undefined }),
};

const window = vscode.window as unknown as Record<string, jest.Mock>;
const DISK = { size: 100, free: 50, usedPercent: 50, inodesUsedPercent: 1, network: false };
const snapshot = (change: Partial<Snapshot> = {}): Snapshot => ({
  at: Date.now(), tookMs: 1100, system: 'linux', host: 'web', os: 'Debian', processors: 4, uptimeSeconds: 1e6, limits: null,
  cpu: { busy: 10, user: 5, system: 5, waiting: 0, stolen: 0, runnable: 1, load: [0, 0, 0], pressure: 0, throttled: null },
  memory: { total: 100, available: 80, cache: 10, swapTotal: 0, swapUsed: 0, swapIn: 0, pressure: 0, killed: 0 },
  disks: [{ mount: '/', ...DISK }], diskActivity: null, diskPressure: 0, network: [],
  services: { running: 3, failed: [{ name: 'app.service', description: 'App', reason: 'exit code 1', secondsAgo: 5 }] },
  processes: [{ pid: 1, user: 'root', name: 'init', command: 'init', cpu: 0, memory: 1, seconds: 9, zombie: false },
    { pid: 50, user: 'www', name: 'php', command: 'php worker.php', cpu: 90, memory: 1, seconds: 9, zombie: false }],
  missing: [], ...change,
});

const add = (name = 'web', capabilities = {}): SSHConnection => {
  const connection = createMockConnection({ id: name, host: createMockHostConfig({ name, host: `${name}.test` }) }) as any;
  Object.assign(connection.capabilities, capabilities);
  connections.set(name, connection);
  return connection;
};
const tell = () => listeners.forEach((l) => l());
/** A server that answers only when it is told to stop */
const silent = (...args: any[]) => new Promise<never>((_r, no) => args.at(-1).addEventListener('abort', () => no(new AbortedError())));
const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); } };
const panels = () => window.createWebviewPanel.mock.results.map((r) => r.value);
const activities = () => [...(ActivityService.getInstance() as any).activities.values()] as Array<{ id: string; status: string; description: string }>;

/** What a person at the page can do and see */
const page = (index = 0) => {
  const panel = panels()[index];
  return {
    panel,
    send: async (message: FromPage) => {
      panel._fireMessage(message);
      await settle();
    },
    view: <T = ServerView>(): T => panel.webview.postMessage.mock.calls.at(-1)[0].view,
  };
};
const open = async (connection = add()) => {
  MonitorPanel.show(connection);
  await settle();
  return page(panels().length - 1);
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  connections.clear();
  listeners = [];
  reconnecting = false;
  savedHosts = [];
  (ActivityService as any)._instance = undefined;
  server.collect.mockReset().mockImplementation(async () => snapshot());
  server.scan.mockReset().mockResolvedValue({ total: 10, children: [{ path: '/var', name: 'var', size: 8 }], files: 2, denied: 0, partial: false, otherDisks: [], subvolumes: false });
  server.ports.mockReset().mockResolvedValue([
    { port: 80, protocol: 'tcp', process: 'nginx', addresses: ['0.0.0.0'], reach: 'everywhere' },
    { port: 53, protocol: 'udp', process: null, addresses: ['127.0.0.1'], reach: 'server' },
  ]);
  server.log.mockResolvedValue('the log');
  window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  window.showErrorMessage.mockReset().mockResolvedValue(undefined);
  const context = { extensionUri: vscode.Uri.file('/ext'), extensionPath: '/ext', subscriptions: [] } as unknown as vscode.ExtensionContext;
  measured = [];
  MonitorPanel.initialize(context, (id) => measured.push(id));
  MonitorFleetPanel.initialize(context);
});

afterEach(() => {
  panels().forEach((p) => p._fireDispose());
  jest.useRealTimers();
});

describe('the page', () => {
  it('runs only its own script and loses nothing when it is hidden', async () => {
    const { panel, send, view } = await open();
    const nonce = /nonce="([0-9a-f]{32})"/.exec(panel.webview.html)![1];
    expect(panel.webview.html).toContain(`default-src 'none'; script-src 'nonce-${nonce}'; style-src vscode-webview://test"`);
    expect(window.createWebviewPanel.mock.calls[0][3]).toMatchObject({ retainContextWhenHidden: false });
    panel.webview.postMessage.mockClear();
    await send({ type: 'ready' });
    expect(view()).toMatchObject({ kind: 'server', name: 'web', address: 'testuser@web.test', status: 'ready', snapshot: { host: 'web' } });
  });

  it.each([null, 5, {}, { type: 'nonsense' }, { type: 'watch', seconds: 1 }, { type: 'watch', seconds: '10' }])('ignores %p', async (message) => {
    const { send, view } = await open();
    await send(message as unknown as FromPage);
    expect(view().watch).toBe(0);
    expect(server.collect).toHaveBeenCalledTimes(1);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe('checking', () => {
  it('measures once when it is opened and then never by itself', async () => {
    const { view } = await open();
    expect(view()).toMatchObject({ watch: 0, status: 'ready' });
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(server.collect).toHaveBeenCalledTimes(1);
  });

  it('one tab for each server, measured again when it is asked for again', async () => {
    const web = add();
    await open(web);
    await open(web);
    expect(panels()).toHaveLength(1);
    expect(panels()[0].reveal).toHaveBeenCalled();
    expect(server.collect).toHaveBeenCalledTimes(2);
    await open(add('db'));
    expect(panels()).toHaveLength(2);
  });

  it('one check at a time', async () => {
    let answer!: (s: Snapshot) => void;
    server.collect.mockImplementation(() => new Promise((r) => { answer = r; }));
    const { send, view } = await open();
    await send({ type: 'check' });
    await send({ type: 'check' });
    expect(server.collect).toHaveBeenCalledTimes(1);
    expect(view().status).toBe('checking');
    answer(snapshot());
    await settle();
    expect(view().status).toBe('ready');
  });

  it('a failed check says why and keeps the old numbers', async () => {
    const { send, view } = await open();
    server.collect.mockRejectedValue(new Error('No answer in 10 seconds'));
    await send({ type: 'check' });
    expect(view()).toMatchObject({ status: 'failed', error: 'No answer in 10 seconds', snapshot: { host: 'web' } });
    expect(activities().at(-1)!.status).toBe('failed');
  });

  it('can be cancelled in the list of activities', async () => {
    const { send, view } = await open();
    server.collect.mockImplementation((...[_c, signal]: any[]) => new Promise((_r, no) => signal.addEventListener('abort', () => no(new AbortedError()))));
    await send({ type: 'check' });
    ActivityService.getInstance().cancelActivity(activities().at(-1)!.id);
    await settle();
    expect(view()).toMatchObject({ status: 'ready', error: null });
    expect(activities().at(-1)!.status).toBe('cancelled');
  });

  it('refuses a connection without commands', () => {
    expect(() => MonitorPanel.show(add('ftp', { type: 'ftp', supportsExec: false }))).toThrow(/not available over FTP/);
    expect(panels()).toHaveLength(0);
  });

  it('a closed panel stops everything', async () => {
    let signal!: AbortSignal;
    const { panel, send } = await open();
    await send({ type: 'watch', seconds: 10 });
    server.collect.mockImplementation((...[_c, s]: any[]) => { signal = s; return new Promise((_r, no) => s.addEventListener('abort', () => no(new AbortedError()))); });
    await jest.advanceTimersByTimeAsync(10_000);
    // As VS Code does: a closed panel cannot be asked anything
    Object.defineProperty(panel, 'visible', { get: () => { throw new Error('Webview is disposed'); } });
    panel._fireDispose();
    await jest.advanceTimersByTimeAsync(100_000);
    expect(signal.aborted).toBe(true);
    expect(server.collect).toHaveBeenCalledTimes(3);
    expect(activities().filter((a) => a.status === 'running')).toEqual([]);
    expect(listeners).toEqual([]);
  });
});

describe('watch', () => {
  it('measures at once and then every so many seconds, as one activity', async () => {
    const { send, view } = await open();
    await send({ type: 'watch', seconds: 10 });
    expect(server.collect).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(server.collect).toHaveBeenCalledTimes(5);
    expect(view().history).toEqual({ cpu: [10, 10, 10, 10], memory: [20, 20, 20, 20] });
    expect(activities().filter((a) => a.status === 'running').map((a) => a.description)).toEqual(['Watch web']);
    await send({ type: 'watch', seconds: 0 });
    await jest.advanceTimersByTimeAsync(100_000);
    expect(server.collect).toHaveBeenCalledTimes(5);
    expect(activities().filter((a) => a.status === 'running')).toEqual([]);
  });

  it('rests while the tab is hidden, and shows the gap', async () => {
    const { panel, send, view } = await open();
    await send({ type: 'watch', seconds: 10 });
    panel._setVisible(false);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(server.collect).toHaveBeenCalledTimes(2);
    panel._setVisible(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(server.collect).toHaveBeenCalledTimes(3);
    expect(view().history.cpu).toEqual([10, null, 10]);
  });

  it('a search hears of each check of Watch, so it does not disconnect the server', async () => {
    const { panel, send } = await open();
    await send({ type: 'watch', seconds: 10 });
    panel._setVisible(false);
    connections.delete('web');
    tell();
    add(); // the search logged in
    tell();
    measured = [];
    panel._setVisible(true);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(measured).toContain('web');
  });

  it('a short look at another tab leaves no gap', async () => {
    const { panel, send, view } = await open();
    await send({ type: 'watch', seconds: 10 });
    for (let i = 0; i < 3; i++) { panel._setVisible(false); panel._setVisible(true); }
    await jest.advanceTimersByTimeAsync(10_000);
    expect(view().history.cpu).toEqual([10, 10]);
  });

  it('turned off: the check it had started ends too, but not one that a person asked for', async () => {
    const { send, view } = await open();
    server.collect.mockImplementation(silent);
    await send({ type: 'watch', seconds: 10 });
    await send({ type: 'watch', seconds: 0 });
    expect(server.collect.mock.calls.at(-1)[1].aborted).toBe(true);
    expect(view()).toMatchObject({ status: 'ready', old: false });
    await send({ type: 'watch', seconds: 10 });
    await send({ type: 'check' });
    await send({ type: 'watch', seconds: 0 });
    expect(server.collect.mock.calls.at(-1)[1].aborted).toBe(false);
  });

  it('a hidden tab without Watch sends nothing when it is shown', async () => {
    const { panel } = await open();
    panel._setVisible(false);
    panel._setVisible(true);
    await jest.advanceTimersByTimeAsync(100_000);
    expect(server.collect).toHaveBeenCalledTimes(1);
  });

  it('turns itself off after three failures in a row and says so', async () => {
    const { send, view } = await open();
    server.collect.mockRejectedValue(new Error('No answer'));
    await send({ type: 'watch', seconds: 10 });
    await jest.advanceTimersByTimeAsync(10_000);
    expect(view().watch).toBe(10);
    await jest.advanceTimersByTimeAsync(100_000);
    expect(view()).toMatchObject({ watch: 0, watchNote: 'Watch was turned off: 3 checks in a row failed.' });
    expect(server.collect).toHaveBeenCalledTimes(4);
  });

  it('is turned off by cancelling its activity', async () => {
    const { send, view } = await open();
    await send({ type: 'watch', seconds: 10 });
    ActivityService.getInstance().cancelActivity(activities().find((a) => a.description === 'Watch web')!.id);
    await jest.advanceTimersByTimeAsync(100_000);
    expect(view().watch).toBe(0);
    expect(server.collect).toHaveBeenCalledTimes(2);
  });
});

describe('a lost connection', () => {
  it('keeps the numbers, does nothing on the server, and goes on with the new connection', async () => {
    const { send, view } = await open();
    await send({ type: 'watch', seconds: 10 });
    connections.get('web').state = ConnectionState.Disconnected;
    reconnecting = true;
    tell();
    expect(view()).toMatchObject({ status: 'lost', reconnecting: true, snapshot: { host: 'web' } });
    for (const message of [{ type: 'check' }, { type: 'stop', pid: 50 }, { type: 'ports' }, { type: 'scan', path: '/' }] as FromPage[]) { await send(message); }
    await jest.advanceTimersByTimeAsync(100_000);
    expect(server.collect).toHaveBeenCalledTimes(2);
    expect(server.ports).not.toHaveBeenCalled();
    expect(window.showWarningMessage).not.toHaveBeenCalled();

    const renewed = add();
    tell();
    await settle();
    expect(server.collect).toHaveBeenLastCalledWith(renewed, expect.anything());
    expect(view().status).toBe('ready');
  });

  it('without Watch the old numbers come back without a new check', async () => {
    const { view } = await open();
    connections.delete('web');
    tell();
    add();
    tell();
    await settle();
    expect(view()).toMatchObject({ status: 'ready', old: true });
    expect(server.collect).toHaveBeenCalledTimes(1);
  });

  it('old numbers stay old until a check succeeds', async () => {
    const { send, view } = await open();
    expect(view().old).toBe(false);
    server.collect.mockRejectedValueOnce(new Error('No answer'));
    await send({ type: 'check' });
    expect(view().old).toBe(true);
    server.collect.mockImplementationOnce(silent);
    await send({ type: 'check' });
    ActivityService.getInstance().cancelActivity(activities().at(-1)!.id);
    await settle();
    expect(view()).toMatchObject({ status: 'ready', old: true });
    await send({ type: 'check' });
    expect(view().old).toBe(false);
  });

  it('Reconnect uses the settings the host has now', async () => {
    const { send, view } = await open();
    connections.delete('web');
    tell();
    savedHosts = [{ ...createMockHostConfig({ name: 'renamed', host: 'web.test' }), id: 'web' }];
    manager.connect.mockResolvedValue(undefined);
    await send({ type: 'reconnect' });
    expect(manager.connect).toHaveBeenCalledWith(savedHosts[0]);
    expect(view().name).toBe('renamed');
  });

  it('an answer that comes after the loss is dropped', async () => {
    let answer!: (s: Snapshot) => void;
    const { send, view } = await open();
    server.collect.mockImplementation(() => new Promise((r) => { answer = r; }));
    await send({ type: 'check' });
    connections.delete('web');
    tell();
    answer(snapshot({ host: 'late' }));
    await settle();
    expect(view()).toMatchObject({ status: 'lost', snapshot: { host: 'web' } });
    expect(activities().filter((a) => a.status === 'running')).toEqual([]);
  });

  it('Reconnect does not use an address or route that was replaced in the Hosts panel', async () => {
    const { send, view } = await open();
    connections.delete('web');
    tell();
    savedHosts = [{ ...createMockHostConfig({ name: 'web', host: 'web.test', proxyJump: 'bastion' }), id: 'via=jump%20bastion/web' }];
    await send({ type: 'reconnect' });
    expect(manager.connect).not.toHaveBeenCalled();
    expect(window.showErrorMessage.mock.calls[0][0]).toContain('web was changed or removed in the Hosts panel');
    // A later connection of the old id, if it is listed again, is not measured because of this click
    add();
    tell();
    expect(view().status).toBe('ready');
    expect(server.collect).toHaveBeenCalledTimes(1);
  });

  it('Reconnect connects and measures', async () => {
    const { send, view } = await open();
    savedHosts = [{ ...createMockHostConfig({ name: 'web' }), id: 'web' }];
    connections.delete('web');
    tell();
    manager.connect.mockImplementation(async () => { add(); tell(); });
    await send({ type: 'reconnect' });
    expect(server.collect).toHaveBeenCalledTimes(2);
    expect(view().status).toBe('ready');
    connections.delete('web');
    tell();
    manager.connect.mockRejectedValue(new Error('refused'));
    await send({ type: 'reconnect' });
    expect(window.showErrorMessage).toHaveBeenCalledWith('Server Monitor: Connection to web failed: refused');
    expect(view().status).toBe('lost');
  });
});

describe('stopping a process', () => {
  it('asks first', async () => {
    const { send } = await open();
    await send({ type: 'stop', pid: 50 });
    expect(window.showWarningMessage.mock.calls[0][0]).toBe('Send SIGTERM to PID 50 (php worker.php) on web?');
    expect(tools.killProcess).not.toHaveBeenCalled();
    window.showWarningMessage.mockResolvedValue('Kill (sudo)');
    await send({ type: 'stop', pid: 50 });
    expect(tools.killProcess).toHaveBeenCalledWith(connections.get('web'), 50, true);
    expect(server.collect).toHaveBeenCalledTimes(2);
  });

  it.each([1, 51, '50'])('refuses %p, which the page cannot offer', async (pid) => {
    const { send } = await open();
    await send({ type: 'stop', pid: pid as number });
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('does not stop another process that has the number by now', async () => {
    window.showWarningMessage.mockResolvedValue('Kill');
    const { send } = await open();
    jest.setSystemTime(Date.now() + 60_000);
    server.collect.mockImplementation(async () => snapshot({ processes: [{ ...snapshot().processes![1], command: 'postgres' }] }));
    await send({ type: 'stop', pid: 50 });
    expect(tools.killProcess).not.toHaveBeenCalled();
    expect(window.showInformationMessage).toHaveBeenCalledWith('php (PID 50) is no longer running on web.');
  });

  it('stops nothing when that cannot be found out', async () => {
    const { send } = await open();
    jest.setSystemTime(Date.now() + 60_000);
    server.collect.mockRejectedValue(new Error('No answer'));
    await send({ type: 'stop', pid: 50 });
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(window.showErrorMessage.mock.calls[0][0]).toContain('nothing was changed');
  });

  it('a program cannot put a link that runs a command into the message', async () => {
    const evil = { ...snapshot().processes![1], name: '[Update](command:workbench.action.quit)' };
    server.collect.mockImplementation(async () => snapshot({ processes: [evil] }));
    const { send } = await open();
    jest.setSystemTime(Date.now() + 60_000);
    server.collect.mockImplementation(async () => snapshot({ processes: [] }));
    await send({ type: 'stop', pid: evil.pid });
    const [text] = window.showInformationMessage.mock.calls[0];
    expect(text).toContain('is no longer running on web.');
    expect(text).not.toContain('](');
  });

  const php = (change: object) => snapshot({ processes: [{ ...snapshot().processes![1], ...change }] });

  it.each([
    ['another program', { name: 'postgres', command: 'postgres -D /data' }],
    ['the same command, started later', { seconds: 2 }],
  ])('the number belongs to %s after a restart of the server, while the question was open', async (_name, change) => {
    let answer!: (action: string) => void;
    window.showWarningMessage.mockImplementation(() => new Promise((r) => { answer = r; }));
    const { send } = await open();
    await send({ type: 'stop', pid: 50 });
    connections.delete('web');
    tell();
    jest.setSystemTime(Date.now() + 60_000);
    add();
    tell();
    server.collect.mockImplementation(async () => php(change));
    answer('Kill');
    await settle();
    expect(tools.killProcess).not.toHaveBeenCalled();
    expect(window.showInformationMessage).toHaveBeenCalledWith('php (PID 50) is no longer running on web.');
  });

  it('stops a process that only changed its command line, and asks about the present one', async () => {
    window.showWarningMessage.mockResolvedValue('Kill');
    const { send } = await open();
    jest.setSystemTime(Date.now() + 60_000);
    server.collect.mockImplementation(async () => php({ command: 'php worker.php idle', seconds: 9 + 60 }));
    await send({ type: 'stop', pid: 50 });
    expect(window.showWarningMessage.mock.calls[0][0]).toBe('Send SIGTERM to PID 50 (php worker.php idle) on web?');
    expect(tools.killProcess).toHaveBeenCalledTimes(1);
  });

  it('a password question that was closed is not an error', async () => {
    window.showWarningMessage.mockResolvedValue('Kill (sudo)');
    tools.killProcess.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'SudoCancelledError' }));
    await (await open()).send({ type: 'stop', pid: 50 });
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe('folders', () => {
  it('measures a disk that it named as not counted, and no other folder', async () => {
    const { send } = await open();
    server.scan.mockResolvedValueOnce({ total: 10, children: [], files: 10, denied: 0, partial: false, otherDisks: ['/srv/other disk'], subvolumes: false });
    await send({ type: 'scan', path: '/' });
    await send({ type: 'scan', path: '/srv/other disk' });
    await send({ type: 'scan', path: '/srv/else' });
    expect(server.scan.mock.calls.map((c) => c[1])).toEqual(['/', '/srv/other disk']);
  });

  it('goes down and up again', async () => {
    const { send, view } = await open();
    await send({ type: 'scan', path: '/' });
    expect(view().scan).toMatchObject({ path: '/', trail: ['/'], status: 'done', total: 10 });
    await send({ type: 'scan', path: '/var' });
    expect(view().scan!.trail).toEqual(['/', '/var']);
    await send({ type: 'scan', path: '/' });
    expect(view().scan!.trail).toEqual(['/']);
    await send({ type: 'showFolder', path: '/var' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('sshLite.goToPath', connections.get('web'), '/var');
  });

  it.each(['/etc', '/var', '$(reboot)', undefined])('refuses %p, which was never shown', async (path) => {
    const { send } = await open();
    await send({ type: 'scan', path: path as string });
    await send({ type: 'showFolder', path: path as string });
    expect(server.scan).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('sshLite.goToPath', expect.anything(), expect.anything());
  });

  it('stopped: shows the folder from before', async () => {
    const { send, view } = await open();
    await send({ type: 'scan', path: '/' });
    server.scan.mockImplementation((...[_c, _p, signal]: any[]) => new Promise((_r, no) => signal.addEventListener('abort', () => no(new AbortedError()))));
    await send({ type: 'scan', path: '/var' });
    expect(view().scan).toMatchObject({ path: '/var', status: 'running' });
    await send({ type: 'stopScan' });
    expect(view().scan).toMatchObject({ path: '/', status: 'done' });
    expect(activities().filter((a) => a.status === 'running')).toEqual([]);
  });

  it('failed: says why', async () => {
    const { send, view } = await open();
    server.scan.mockRejectedValue(new Error('gone'));
    await send({ type: 'scan', path: '/' });
    expect(view().scan).toMatchObject({ status: 'failed', error: 'gone' });
  });
});

describe('ports and services', () => {
  it('forwards a port that is listed', async () => {
    const { send, view } = await open();
    await send({ type: 'forward', port: 80 });
    expect(window.showInputBox).not.toHaveBeenCalled();
    await send({ type: 'ports' });
    expect(view().ports).toMatchObject({ status: 'done', ports: [{ port: 80 }, { port: 53 }] });
    window.showInputBox.mockResolvedValue('8080');
    await send({ type: 'forward', port: 53 });
    await send({ type: 'forward', port: 80 });
    expect(window.showInputBox).toHaveBeenCalledTimes(1);
    expect(window.showInputBox.mock.calls[0][0].value).toBe('8080');
    expect(['0', '65536', 'x', '', '80'].map(window.showInputBox.mock.calls[0][0].validateInput).map((v) => v === undefined)).toEqual([false, false, false, false, true]);
    expect(forwards.forwardPort).toHaveBeenCalledWith(connections.get('web'), 8080, 'localhost', 80, { interactiveCreate: true, retry: expect.any(Function) });
    // Retry asks for another port of this computer, and still knows the server and its port
    await forwards.forwardPort.mock.calls[0][4].retry();
    expect(window.showInputBox).toHaveBeenCalledTimes(2);
    expect(forwards.forwardPort.mock.calls[1].slice(1, 4)).toEqual([8080, 'localhost', 80]);
  });

  it('restarts a failed service after a question, and only one that was shown', async () => {
    const { send } = await open();
    await send({ type: 'restartService', name: 'sshd.service' });
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    await send({ type: 'restartService', name: 'app.service' });
    expect(tools.runServiceAction).not.toHaveBeenCalled();
    window.showWarningMessage.mockResolvedValue('Restart');
    await send({ type: 'restartService', name: 'app.service' });
    expect(tools.runServiceAction).toHaveBeenCalledWith(connections.get('web'), 'app.service', 'restart', true);
  });

  it('does not restart a service that was repaired in the meantime', async () => {
    window.showWarningMessage.mockResolvedValue('Restart');
    const { send } = await open();
    jest.setSystemTime(Date.now() + 3_600_000);
    server.collect.mockImplementation(async () => snapshot({ services: { running: 4, failed: [] } }));
    await send({ type: 'restartService', name: 'app.service' });
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(tools.runServiceAction).not.toHaveBeenCalled();
    expect(window.showInformationMessage).toHaveBeenCalledWith('app.service on web is no longer failed, so it was not restarted.');
  });

  it('a log and the ports can be cancelled as activities, and a closed tab opens no log', async () => {
    const { send, view, panel } = await open();
    server.ports.mockImplementation(silent);
    await send({ type: 'ports' });
    ActivityService.getInstance().cancelActivity(activities().at(-1)!.id);
    await settle();
    expect(view().ports).toBeNull();
    server.log.mockImplementation(silent);
    await send({ type: 'serviceLog', name: 'app.service' });
    ActivityService.getInstance().cancelActivity(activities().at(-1)!.id);
    await settle();
    expect(activities().slice(-2).map((a) => [a.description, a.status])).toEqual([['List open ports', 'cancelled'], ['Log of app.service', 'cancelled']]);
    let answer!: (text: string) => void;
    server.log.mockImplementation(() => new Promise((r) => { answer = r; }));
    await send({ type: 'serviceLog', name: 'app.service' });
    (vscode.workspace.openTextDocument as jest.Mock).mockClear();
    panel._fireDispose();
    answer('late');
    await settle();
    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('a tab that was closed during a question checks nothing any more', async () => {
    let answer!: (action: string) => void;
    window.showWarningMessage.mockImplementation(() => new Promise((r) => { answer = r; }));
    const { send, panel } = await open();
    await send({ type: 'restartService', name: 'app.service' });
    panel._fireDispose();
    answer('Restart');
    await settle();
    expect(tools.runServiceAction).toHaveBeenCalledTimes(1);
    expect(server.collect).toHaveBeenCalledTimes(1);
  });

  it('shows the log of a failed service', async () => {
    const { send } = await open();
    (vscode.workspace.openTextDocument as jest.Mock).mockResolvedValue({ lineCount: 1, lineAt: () => ({ range: { end: 0 } }) });
    window.showTextDocument.mockResolvedValue({ revealRange: jest.fn() });
    await send({ type: 'serviceLog', name: 'other; reboot' });
    expect(server.log).not.toHaveBeenCalled();
    await send({ type: 'serviceLog', name: 'app.service' });
    const uri = (vscode.workspace.openTextDocument as jest.Mock).mock.calls.at(-1)[0];
    const provider = (vscode.workspace.registerTextDocumentContentProvider as jest.Mock).mock.calls.at(-1)[1];
    expect(provider.provideTextDocumentContent(uri)).toBe('the log');
    expect(uri.path).toBe('/app.service on testuser@web.log'); // accounts that differ only in case need two tabs
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('the address names the jump host, which tells two servers with the same address apart', () => {
    const host = createMockHostConfig({ host: '10.0.0.5', username: 'web' });
    expect(addressOf(host)).toBe('web@10.0.0.5');
    expect(addressOf({ ...host, port: 2222, proxyJump: 'bastion' })).toBe('web@10.0.0.5:2222 via bastion');
  });
});

describe('all servers', () => {
  const ALL = { type: 'open', id: 'db' } as const;
  const full = () => snapshot({ disks: [{ mount: '/', ...DISK, free: 0, usedPercent: 100 }], services: { running: 1, failed: [] } });

  it('the worst first, FTP left out, one check each', async () => {
    add('calm'); add('db'); add('gone'); add('files', { supportsExec: false });
    server.collect.mockImplementation(async (c: SSHConnection) => {
      if (c.id === 'gone') { throw new Error('No answer in 10 seconds'); }
      return c.id === 'db' ? full() : snapshot({ services: null, processes: [] });
    });
    const used: string[] = [];
    MonitorFleetPanel.initialize({ extensionUri: vscode.Uri.file('/ext'), extensionPath: '/ext', subscriptions: [] } as unknown as vscode.ExtensionContext, (id) => used.push(id));
    MonitorFleetPanel.show();
    await settle();
    expect(used.sort()).toEqual(['calm', 'db', 'gone']);
    const { view, send } = page();
    expect(view<FleetView>().rows).toEqual([
      expect.objectContaining({ id: 'db', status: 'ready', level: 'bad', disk: 100, cpu: 10, memory: 20 }),
      expect.objectContaining({ id: 'gone', status: 'failed', text: 'No answer in 10 seconds', cpu: null }),
      expect.objectContaining({ id: 'calm', level: null, text: 'Nothing abnormal in what was checked' }),
    ]);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(server.collect).toHaveBeenCalledTimes(3);
    await send({ type: 'open', id: 'unknown' });
    expect(panels()).toHaveLength(1);
    await send(ALL);
    expect(page(1).view()).toMatchObject({ kind: 'server', name: 'db' });
  });

  it('cancelled before any answer: nothing was checked', async () => {
    add('db');
    server.collect.mockImplementation(silent);
    MonitorFleetPanel.show();
    await settle();
    ActivityService.getInstance().cancelActivity(activities().at(-1)!.id);
    await settle();
    expect(page().view<FleetView>()).toMatchObject({ checking: false, at: null, rows: [{ status: 'failed', text: 'The check was cancelled.' }] });
  });

  it('at most four at the same time, and each row fills in on its own', async () => {
    for (let i = 0; i < 6; i++) { add(`s${i}`); }
    const answers: Array<() => void> = [];
    server.collect.mockImplementation(() => new Promise((r) => { answers.push(() => r(snapshot())); }));
    MonitorFleetPanel.show();
    await settle();
    expect(answers).toHaveLength(4);
    answers[0]();
    await settle();
    expect(answers).toHaveLength(5);
    const { view, panel } = page();
    expect(view<FleetView>()).toMatchObject({ checking: true });
    expect(view<FleetView>().rows.filter((r) => r.status === 'ready')).toHaveLength(1);
    panel._fireDispose();
    answers.slice(1).forEach((a) => a());
    await settle();
    expect(answers).toHaveLength(5);
    expect(activities().filter((a) => a.status === 'running')).toEqual([]);
  });
});

/**
 * Docker integration test: "Open Terminal Here" and the server monitor on a real server.
 *
 * - A folder name is never run as a command by "Open Terminal Here", and the terminal still
 *   ends up in that folder (names with quotes, $(...), backticks, "!", control characters).
 * - Characters split over two packets reach the terminal whole.
 * - On busybox (no CPU column, no ps --sort, no vmstat) the monitor still lists processes,
 *   does not list or parse its own commands, and does not call the server healthy when it
 *   could not measure it.
 * - Values sent by the monitor panel never reach the shell unchecked, and the panel keeps
 *   working after a reconnect.
 *
 * Run: npm run test:docker
 */
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

import { execFileSync } from 'child_process';
import * as vscode from 'vscode';
import { activate } from '../extension';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CommandGuard } from '../services/CommandGuard';
import { CredentialService } from '../services/CredentialService';
import { ServerMonitorService } from '../services/ServerMonitorService';
import { TerminalService } from '../services/TerminalService';
import { FileTreeItem } from '../providers/FileTreeProvider';
import { IRemoteFile } from '../types';

const CONTAINER = 'hybr8-prod-web-01';
const ID = '127.0.0.1:2201:testuser';
const BASE = '/tmp/docker-hosts-monitor';

const knownHosts: Record<string, unknown> = {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run a sh script in the container; values are passed as arguments, never pasted in. */
function remote(script: string, ...args: string[]): string {
  return execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', script, 'sh', ...args], { stdio: 'pipe' }).toString();
}

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) { return true; }
    await sleep(100);
  }
  return condition();
}

async function connect(): Promise<SSHConnection> {
  const connection = new SSHConnection(
    { id: ID, name: 'web', host: '127.0.0.1', port: 2201, username: 'testuser', source: 'saved' },
    { id: 'pw', label: 'pw', type: 'password' }
  );
  await connection.connect();
  return connection;
}

function captureTerminal(): { type(text: string): void; close(): void; output(): string } {
  let pty: vscode.Pseudoterminal | undefined;
  let output = '';
  (vscode.window.createTerminal as jest.Mock).mockImplementationOnce((options: { pty: vscode.Pseudoterminal }) => {
    pty = options.pty;
    pty.onDidWrite((text) => { output += text; });
    pty.open({ rows: 24, columns: 200 });
    return { show: jest.fn(), dispose: jest.fn(), sendText: (text: string) => pty!.handleInput!(`${text}\r`) };
  });
  return { type: (text) => pty!.handleInput!(text), close: () => pty!.close(), output: () => output };
}

function captureOutput(): string[] {
  const lines: string[] = [];
  (ServerMonitorService.getInstance() as any).outputChannel = {
    show: jest.fn(), dispose: jest.fn(), appendLine: (line: string) => lines.push(line),
  };
  return lines;
}

describe('Docker: Terminal Here and server monitor', () => {
  let connection: SSHConnection;
  let commands: Record<string, (...args: unknown[]) => unknown>;

  beforeAll(async () => {
    const memento = () => ({ get: (_key: string, value: unknown) => value, update: jest.fn(async () => undefined), keys: () => [], setKeysForSync: jest.fn() });
    // Activation starts background timers (up to 2 minutes) that this test does not need.
    jest.useFakeTimers();
    activate({
      subscriptions: [], extension: { packageJSON: { version: 'test' } }, extensionPath: '/fake',
      extensionUri: vscode.Uri.file('/fake'), globalStorageUri: vscode.Uri.file('/fake/storage'),
      globalState: memento(), workspaceState: memento(),
      secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined, onDidChange: jest.fn() },
    } as any);
    jest.useRealTimers();
    commands = Object.fromEntries((vscode.commands.registerCommand as jest.Mock).mock.calls);

    setGlobalState({
      get: (key: string, value?: unknown) => knownHosts[key] ?? value,
      update: async (key: string, value: unknown) => { knownHosts[key] = value; },
      keys: () => Object.keys(knownHosts),
    } as any);
    (CredentialService as any)._instance = {
      getCredentialSecret: async () => 'testpass', getOrPrompt: async () => 'testpass', initialize: jest.fn(),
      getSessionCredential: () => 'testpass', listCredentials: () => [],
    };
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Accept New Key');
    remote('rm -rf "$1"; mkdir -p "$1"; chmod 777 "$1"', BASE);
    connection = await connect();
  });

  afterAll(async () => {
    await connection?.disconnect();
    remote('rm -rf "$1" /home/testuser/RAN', BASE);
  });

  it.each([
    'plain dir', 'a"b', "it's", '$HOME', 'x$(touch RAN)', 'y`touch RAN`', '-lead', 'back\\slash', 'bang!x!',
    'new\nline', 'cr\rtouch RAN\r', '日本 é', 'end\\',
  ])('Open Terminal Here goes to the folder %j and runs nothing in its name', async (name) => {
    const folder = `${BASE}/${name}`;
    remote('rm -f /home/testuser/RAN; mkdir -p -- "$1"; chmod 777 "$1"', folder);
    const terminal = captureTerminal();
    const file = { name, path: folder, isDirectory: true, size: 0, modifiedTime: 0, connectionId: ID } as IRemoteFile;

    await commands['sshLite.openTerminalHere'](new FileTreeItem(file, connection));
    await sleep(400);
    terminal.type('touch HERE\r');
    const arrived = await waitFor(() => remote('[ -e "$1/HERE" ] && echo yes || true', folder).includes('yes'), 3000);
    terminal.type('echo al""ive\r');
    const alive = await waitFor(() => terminal.output().includes('alive'), 3000);
    terminal.close();

    expect(arrived).toBe(true);
    expect(alive).toBe(true);
    expect(remote('find "$1" /home/testuser -name RAN', BASE)).toBe('');
  });

  it('shows a character whole when its bytes arrive in two packets', async () => {
    const terminal = captureTerminal();
    const shell = await CommandGuard.getInstance().openShell(connection, { term: 'xterm' });
    await TerminalService.getInstance().createTerminal(connection, shell);
    await sleep(300);
    terminal.type("printf '<\\xe4'; sleep 0.4; printf '\\xb8\\xad>\\n'\r");
    expect(await waitFor(() => terminal.output().includes('<中>'), 3000)).toBe(true);
    terminal.close();
  });

  it('panel data comes from the server, not from the monitor command in the process list', async () => {
    const monitor = ServerMonitorService.getInstance() as any;
    const hostname = remote('hostname').trim();
    for (const sortBy of ['cpu', 'mem', 'vsz', 'rss']) {
      const status = await monitor.fetchServerStatus(connection, sortBy, 50);
      expect(status.hostname).toBe(hostname);
      expect(status.loadAverage).toMatch(/^[\d.]+ [\d.]+ [\d.]+$/);
      expect(status.memoryPercent).toBeGreaterThan(0);
      expect(status.networkConnections).toBeGreaterThan(0);
      const processes: Array<{ command: string; cpu: number | null; rss: number | null }> = status.topProcesses;
      expect(processes.some((p) => p.command.includes('sshd'))).toBe(true);
      expect(processes.filter((p) => /LC_ALL=C|^ps |^head /.test(p.command))).toEqual([]);
      expect(processes.every((p) => p.cpu === null && p.rss !== null)).toBe(true); // busybox has no CPU column
    }
  });

  it('diagnosis and quick status name what busybox cannot measure', async () => {
    const lines = captureOutput();
    await ServerMonitorService.getInstance().diagnoseSlowness(connection);
    await ServerMonitorService.getInstance().quickStatus(connection);
    const text = lines.join('\n');
    expect(text).not.toMatch(/NaN|undefined|null|Error|appears healthy/);
    expect(text).toMatch(/I\/O Wait: \d+%/);
    expect(text).toMatch(/Could not be checked on this server: .*CPU use per process/);
    expect(text).toMatch(/Top Memory Processes:\n {2}\d+ \S+ MEM - \S+/);
  });

  it('the panel cannot send commands to the server and survives a reconnect', async () => {
    const proof = `${BASE}/PANEL`;
    await ServerMonitorService.getInstance().openLiveMonitorPanel(connection);
    const panel = (vscode.window.createWebviewPanel as jest.Mock).mock.results.slice(-1)[0].value;
    panel._fireMessage({ command: 'setProcessCount', count: `1; touch ${proof}; echo ` });
    await sleep(800);
    expect(remote('ls "$1"', BASE)).not.toContain('PANEL');

    await connection.disconnect();
    connection = await connect();
    const current = jest.spyOn(ConnectionManager.getInstance(), 'getConnection').mockImplementation((id) => (id === ID ? connection : undefined));
    panel.webview.postMessage.mockClear();
    panel._fireMessage({ command: 'refresh' });
    await waitFor(() => panel.webview.postMessage.mock.calls.length >= 2, 5000);
    expect(panel.webview.postMessage.mock.calls.map((c: any) => c[0].command)).toEqual(['refreshing', 'updateStatus']);
    current.mockRestore();
    panel._fireDispose();
  });
});

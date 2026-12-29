/**
 * The features of the roadmap used together, with the extension activated: servers imported from
 * WinSCP that are behind jump hosts, in a group, with port forwards and a changed route.
 * Both servers behind the jump hosts are called "inner", so a mix-up shows at once.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from '../extension';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { HostGroupTreeItem, HostTreeProvider, ServerTreeItem } from '../providers/HostTreeProvider';
import { CredentialService } from '../services/CredentialService';
import { HostService } from '../services/HostService';
import { PortForwardService } from '../services/PortForwardService';
import { createMockExtensionContext } from '../__mocks__/vscode';
import { IHostConfig } from '../types';
import { LAB } from './labServers';

jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));
// The programs installed on this computer are not looked at
jest.mock('../import/registry', () => ({ ...jest.requireActual('../import/registry'), queryRegistry: jest.fn(async () => undefined) }));
jest.setTimeout(120000);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-together-'));
const stored: Record<string, unknown> = {};
const output: string[] = [];
const questions: string[] = [];
/** What is chosen in the next lists: the first entry that contains the text. */
const picks: string[] = [];
let provider: HostTreeProvider;
let context: ReturnType<typeof createMockExtensionContext>;

const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(`sshLite.${command}`, ...args);
const manager = () => ConnectionManager.getInstance();
const forwards = () => PortForwardService.getInstance();
const listed = (name: string) => HostService.getInstance().getAllHosts().find((h) => h.name === name) as IHostConfig;
const row = (name: string) => new ServerTreeItem(`${listed(name).host}:${listed(name).port}`, [listed(name)], false);
const group = (name: string) =>
  provider.getChildren().find((i) => i instanceof HostGroupTreeItem && i.group === name) as HostGroupTreeItem;
const live = (name: string) => manager().getConnection(listed(name).id) as SSHConnection;
const whoami = async (c: SSHConnection) => (await c.exec('cat ~/whoami.txt')).trim();
const disconnectAll = async () => {
  for (const c of manager().getAllConnections()) { await manager().disconnect(c.id); }
};
const settle = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  for (const end = Date.now() + 20000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (await check()) { return; }
  }
  expect(await check()).toBe(true);
};

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

/** What the server behind a SOCKS forward answers on `inner:22`: its SSH greeting. */
async function greeting(port: number, host: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', (d) => chunks.push(d)).on('error', () => undefined);
  const name = Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, Buffer.from([0, 22])]));
  try {
    await settle(() => Buffer.concat(chunks).includes('SSH-2.0'));
  } finally {
    socket.destroy();
  }
  return Buffer.concat(chunks).toString('latin1');
}

/** Import and accept everything in the review. */
async function review(command: string): Promise<void> {
  const panels = (vscode.window.createWebviewPanel as jest.Mock).mock;
  const before = panels.calls.length;
  let done = false;
  const running = Promise.resolve(run(command)).then(() => { done = true; });
  while (!done && panels.calls.length === before) { await new Promise((r) => setTimeout(r, 10)); }
  if (panels.calls.length > before) {
    const panel = panels.results.at(-1)!.value;
    const ids = [...(panel.webview.html as string).matchAll(/data-side="file" data-id="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    panel._fireMessage({ type: 'import', selectedIds: ids });
  }
  await running;
}

const site = (name: string, port: number, jumpUser: string) =>
  `[Sessions\\Customers/${name}]\r\nHostName=inner\r\nPortNumber=22\r\nUserName=testuser\r\nTunnel=1\r\n` +
  `TunnelHostName=127.0.0.1\r\nTunnelPortNumber=${port}\r\nTunnelUserName=${jumpUser}\r\n`;

const appData = process.env.APPDATA;
beforeAll(async () => {
  process.env.APPDATA = path.join(root, 'appdata');
  jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
    (section?: string) => ({
      get: (key: string, fallback?: unknown) => stored[`${section}.${key}`] ?? fallback,
      inspect: (key: string) => ({ key, globalValue: stored[`${section}.${key}`] }),
      has: (key: string) => `${section}.${key}` in stored,
      update: async (key: string, value: unknown) => { stored[`${section}.${key}`] = value; },
    }) as unknown as vscode.WorkspaceConfiguration
  );
  (vscode.workspace.fs.stat as jest.Mock).mockImplementation(async (uri: vscode.Uri) => ({ size: fs.statSync(uri.fsPath).size }));
  (vscode.workspace.fs.readFile as jest.Mock).mockImplementation(async (uri: vscode.Uri) => fs.readFileSync(uri.fsPath));
  (vscode.workspace.fs.writeFile as jest.Mock).mockImplementation(async (uri: vscode.Uri, data: Uint8Array) => fs.writeFileSync(uri.fsPath, data));
  (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: any) => {
    const list = await items;
    if (typeof list[0] === 'string') { return list[0]; } // Save the password? Yes
    const want = picks.shift() ?? '\u0000';
    return list.find((i: { label: string }) => i.label.includes(want));
  });
  (vscode.window.showInputBox as jest.Mock).mockImplementation(async (o: { prompt?: string; title?: string }) => {
    const text = `${o.title ?? ''} ${o.prompt ?? ''}`;
    questions.push(text);
    if (/^ ?Command to run/.test(text)) { return 'echo "$(cat ~/whoami.txt) by $USER"'; }
    if (/jump host.*separate/i.test(text)) { return `testuser@127.0.0.1:${LAB.bastionB}`; }
    return 'testpass';
  });
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  (vscode.window.showWarningMessage as jest.Mock).mockImplementation(async (_text: string, _o: unknown, ...buttons: string[]) =>
    ['Run', 'Connect Them First', 'Disconnect and Change'].find((b) => buttons.includes(b)));
  (vscode.window.createOutputChannel as jest.Mock).mockReturnValue({
    appendLine: (line: string) => { if (!/^\[\d{4}-/.test(line)) { output.push(line); } }, append: jest.fn(), show: jest.fn(), clear: jest.fn(), dispose: jest.fn(),
  });
  context = createMockExtensionContext();
  const memory = new Map<string, unknown>();
  context.globalState.get.mockImplementation((key: string, fallback?: unknown) => memory.get(key) ?? fallback);
  context.globalState.update.mockImplementation(async (key: string, value: unknown) => { memory.set(key, value); });
  activate(context as unknown as vscode.ExtensionContext);
  provider = (vscode.window.createTreeView as jest.Mock).mock.calls.find((c) => c[0] === 'sshLite.hosts')![1].treeDataProvider;

  fs.writeFileSync(path.join(root, 'WinSCP.ini'), site('first', LAB.bastionA, 'testuser') + site('second', LAB.bastionB, 'testuser'));
  picks.push('WinSCP');
  (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(path.join(root, 'WinSCP.ini'))]);
  await review('importFromProgram');
  expect((vscode.window.showErrorMessage as jest.Mock).mock.calls).toEqual([]);
});

afterAll(async () => {
  process.env.APPDATA = appData;
  await disconnectAll();
  context.subscriptions.forEach((s) => s?.dispose?.());
  fs.rmSync(root, { recursive: true, force: true });
});

it('imports two servers with one address as two servers, each with its jump host and in the group of its folder', () => {
  expect(listed('first')).toMatchObject({ host: 'inner', group: 'Customers', proxyJump: `testuser@127.0.0.1:${LAB.bastionA}` });
  expect(listed('second')).toMatchObject({ host: 'inner', group: 'Customers', proxyJump: `testuser@127.0.0.1:${LAB.bastionB}` });
  expect(listed('first').id).not.toBe(listed('second').id);
  expect(provider.getChildren(group('Customers'))).toHaveLength(2);
});

it('runs a command on the group: logs in through both jump hosts, and each result has the right name', async () => {
  output.length = 0;
  await run('runCommandOnGroup', group('Customers'));
  const text = output.join('\n');
  expect(text).toContain('── [first] ──\ninner-a by testuser');
  expect(text).toContain('── [second] ──\ninner-b by testuser');
  expect(group('Customers').description).toBe('2 of 2 connected');
});

it('keeps files with one path on both servers apart', async () => {
  const file = `/tmp/together-${process.pid}`;
  await Promise.all(['first', 'second'].map((n) => live(n).writeFile(file, Buffer.from(n))));
  expect(await Promise.all(['first', 'second'].map(async (n) => (await live(n).readFile(file)).toString()))).toEqual(['first', 'second']);
  await Promise.all(['first', 'second'].map((n) => live(n).deleteFile(file)));
});

it('forwards in all three directions through a jump host, and again after a new login', async () => {
  const page = http.createServer((_q, r) => r.end('from this computer'));
  await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
  const [local, socks] = [await freePort(), await freePort()];
  const remote = 23950;
  try {
    await forwards().forwardPort(live('first'), local, 'localhost', 22);
    await forwards().forwardPort(live('first'), socks, '', 0, { direction: 'dynamic' });
    await forwards().forwardPort(live('first'), (page.address() as net.AddressInfo).port, 'localhost', remote, { direction: 'remote' });
    const check = async (): Promise<void> => {
      expect(await greeting(socks, 'deep')).toContain('SSH-2.0'); // only inner-a knows this name
      expect(await live('first').exec(`wget -qO- http://127.0.0.1:${remote}/ || curl -s http://127.0.0.1:${remote}/`)).toContain('from this computer');
      const banner = await new Promise<string>((done, fail) => net.connect(local, '127.0.0.1').on('error', fail).once('data', function (this: net.Socket, d) { this.destroy(); done(d.toString()); }));
      expect(banner).toContain('SSH-2.0');
    };
    await check();
    await manager().disconnect(listed('first').id);
    await run('connect', row('first'));
    await settle(() => forwards().getSavedRules(listed('first').id).length === 3 && live('first')?.state === 'connected');
    await settle(() => new Promise<boolean>((r) => { const s = net.connect(socks, '127.0.0.1', () => { s.destroy(); r(true); }).on('error', () => r(false)); }));
    await check();
  } finally {
    page.closeAllConnections();
    page.close();
  }
});

it('changes the route of a server: password, group and forwards move with it, and it is the other server now', async () => {
  const before = listed('first').id;
  // "second" has the wanted route already, so it is refused first
  picks.push('Through a jump host', 'Type an address');
  await run('setConnectionRoute', row('first'));
  expect(listed('first').id).toBe(before);
  expect((vscode.window.showErrorMessage as jest.Mock).mock.calls.at(-1)?.[0]).toContain('is already in the Hosts panel');

  await manager().disconnect(listed('second').id);
  await HostService.getInstance().removeHost(listed('second').id);
  const rules = forwards().getSavedRules(before);
  expect(rules).toHaveLength(3);
  picks.push('Through a jump host', 'Type an address');
  await run('setConnectionRoute', row('first'));

  const moved = listed('first');
  expect(moved).toMatchObject({ proxyJump: `testuser@127.0.0.1:${LAB.bastionB}`, group: 'Customers' });
  expect(manager().getConnection(before)).toBeUndefined();
  expect(forwards().getSavedRules(before)).toEqual([]);
  expect(forwards().getSavedRules(moved.id).map(({ id: _id, ...r }) => r)).toEqual(rules.map(({ id: _id, ...r }) => r));
  questions.length = 0;
  await run('connect', row('first'));
  expect(await whoami(live('first'))).toBe('inner-b');
  expect(questions).toEqual([]); // the saved password moved along
});

it('exports and imports the server with its route and group, and it logs in the same way', async () => {
  const file = path.join(root, 'connections.json');
  (vscode.window.showSaveDialog as jest.Mock).mockResolvedValueOnce(vscode.Uri.file(file));
  await run('exportConnections');
  expect(fs.readFileSync(file, 'utf-8')).not.toContain('testpass');
  await disconnectAll();
  for (const key of ['sshLite.hosts', 'sshLite.hostGroups', 'sshLite.credentialIndex']) { delete stored[key]; }
  expect(HostService.getInstance().getAllHosts()).toEqual([]);

  (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);
  await review('importConnections');
  expect(listed('first')).toMatchObject({ group: 'Customers', proxyJump: `testuser@127.0.0.1:${LAB.bastionB}` });
  await run('connect', row('first'));
  expect(await whoami(live('first'))).toBe('inner-b');
});

it('logs in to the FTP server 60 times in a row, eight at a time, and works each time', async () => {
  const { FTPConnection } = await import('../connection/FTPConnection');
  const { labHost } = await import('./labServers');
  let done = 0;
  const visit = async (n: number): Promise<void> => {
    const c = new FTPConnection(labHost(LAB.ftp, { name: `ftp-${n}`, username: 'ftpuser', connectionType: 'ftp' }), { id: 'pw', label: 'pw', type: 'password' });
    jest.spyOn(CredentialService.getInstance(), 'getCredentialSecret').mockResolvedValue('ftppass');
    await c.connect();
    expect(Array.isArray(await c.listFiles('/'))).toBe(true);
    await c.disconnect();
    done++;
  };
  for (let i = 0; i < 60; i += 8) {
    await Promise.all(Array.from({ length: Math.min(8, 60 - i) }, (_, k) => visit(i + k)));
  }
  expect(done).toBe(60);
});

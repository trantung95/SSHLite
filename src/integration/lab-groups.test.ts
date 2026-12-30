/**
 * Server groups against the container lab: the extension is activated, the groups are made with
 * "Move to Group...", and the group actions log in to and work on the real servers.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from '../extension';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService } from '../services/CredentialService';
import { HostGroupTreeItem, HostTreeProvider, ServerTreeItem } from '../providers/HostTreeProvider';
import { createMockExtensionContext } from '../__mocks__/vscode';
import { IHostConfig } from '../types';
import { DISTRIBUTIONS, LAB, labHost } from './labServers';

jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

const OFF_PORT = 23309; // nothing listens there
const SILENT_PORT = 23308; // accepts and then says nothing
const tag = `rm-hosts-${Math.random().toString(36).slice(2, 8)}`;

const hosts: IHostConfig[] = [
  ...DISTRIBUTIONS.map((name) => labHost(LAB[name], { name })),
  labHost(LAB.bastionA, { name: 'wrong-password' }),
  labHost(OFF_PORT, { name: 'switched-off' }),
  labHost(SILENT_PORT, { name: 'silent' }),
  labHost(LAB.ftp, { name: 'ftp-files', connectionType: 'ftp' }),
];
const byName = (name: string) => hosts.find((h) => h.name === name) as IHostConfig;

const stored: Record<string, unknown> = {
  'sshLite.hosts': hosts.map(({ id: _id, source: _source, ...record }) => record),
};
const asked: string[] = [];
const output: string[] = [];
let provider: HostTreeProvider;
let context: ReturnType<typeof createMockExtensionContext>;

const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(`sshLite.${command}`, ...args);
const manager = () => ConnectionManager.getInstance();
const connectedNames = () => manager().getAllConnections().map((c) => c.host.name).sort();
const serverRow = (name: string) => new ServerTreeItem(`127.0.0.1:${byName(name).port}`, [byName(name)], false);
const groupRow = (group: string) =>
  provider.getChildren().find((i) => i instanceof HostGroupTreeItem && i.group === group) as HostGroupTreeItem;
const messages = (kind: 'showWarningMessage' | 'showErrorMessage' | 'showInformationMessage') =>
  (vscode.window[kind] as jest.Mock).mock.calls.map((c) => String(c[0]));

async function moveTo(group: string, names: string[]): Promise<void> {
  (vscode.window.showQuickPick as jest.Mock).mockImplementationOnce(async (items: Array<{ label: string }>) => {
    const existing = items.find((i) => i.label === group);
    if (!existing) {
      (vscode.window.showInputBox as jest.Mock).mockImplementationOnce(async () => group);
    }
    return existing ?? items.find((i) => i.label.includes('New group'));
  });
  const rows = names.map(serverRow);
  await run('moveToGroup', rows[0], rows);
}

/** Answers to the questions of one run: what to do about the servers that are not connected. */
function answer(connect: 'Connect Them First' | 'Only Connected Ones', command = ''): void {
  (vscode.window.showWarningMessage as jest.Mock).mockImplementation(async (message: string) => {
    asked.push(message);
    if (/not connected/.test(message)) { return connect; }
    return /^Run /.test(message) ? 'Run' : undefined;
  });
  (vscode.window.showInputBox as jest.Mock).mockImplementation(async (options: { prompt?: string }) =>
    /^Command to run/.test(options?.prompt ?? '') ? command : undefined);
}

beforeAll(async () => {
  jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
    (section?: string) =>
      ({
        get: (key: string, fallback?: unknown) => stored[`${section}.${key}`] ?? fallback,
        inspect: (key: string) => ({ key, globalValue: stored[`${section}.${key}`] }),
        has: (key: string) => `${section}.${key}` in stored,
        update: async (key: string, value: unknown) => { stored[`${section}.${key}`] = value; },
      }) as unknown as vscode.WorkspaceConfiguration
  );
  // New host keys are accepted
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  (vscode.window.createOutputChannel as jest.Mock).mockReturnValue({
    // Log lines share the channel and repeat the command text: keep only what the run prints
    appendLine: (line: string) => { if (!/^\[\d{4}-/.test(line)) { output.push(line); } }, append: jest.fn(), show: jest.fn(), clear: jest.fn(), dispose: jest.fn(),
  });
  context = createMockExtensionContext();
  // The Search page is a build output; an empty stand-in is enough here
  const extension = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
  fs.mkdirSync(path.join(extension, 'media', 'search'), { recursive: true });
  fs.writeFileSync(path.join(extension, 'media', 'search', 'index.html'), '<html></html>');
  context.extensionPath = extension;
  context.extensionUri = vscode.Uri.file(extension) as typeof context.extensionUri;
  const memory = new Map<string, unknown>();
  context.globalState.get.mockImplementation((key: string, fallback?: unknown) => memory.get(key) ?? fallback);
  context.globalState.update.mockImplementation(async (key: string, value: unknown) => { memory.set(key, value); });
  activate(context as unknown as vscode.ExtensionContext);
  provider = (vscode.window.createTreeView as jest.Mock).mock.calls.find((c) => c[0] === 'sshLite.hosts')![1].treeDataProvider;

  for (const host of hosts.filter((h) => h.connectionType !== 'ftp')) {
    const secret = host.name === 'wrong-password' ? 'not-the-password' : 'testpass';
    await CredentialService.getInstance().addCredential(host.id, 'Default', 'password', secret);
  }
  await moveTo('Lab', hosts.map((h) => h.name).filter((n) => n !== 'silent'));
});

afterAll(async () => {
  for (const connection of manager().getAllConnections()) {
    await manager().disconnect(connection.id);
  }
  context.subscriptions.forEach((s) => s?.dispose?.());
});

it('shows one group row with every server, none connected yet', () => {
  expect(groupRow('Lab').description).toBe(`0 of ${hosts.length - 1} connected`);
  expect(provider.getChildren(groupRow('Lab'))).toHaveLength(hosts.length - 1);
});

it('runs a command on the whole group: connects the rest, names what failed, leaves out FTP', async () => {
  for (const name of ['debian', 'ubuntu']) {
    await run('connectWithCredential', byName(name), CredentialService.getInstance().listCredentials(byName(name).id)[0]);
  }
  expect(connectedNames()).toEqual(['debian', 'ubuntu']);
  answer('Connect Them First', 'echo "on $(cat /etc/hostname)"'); // not every image has `hostname`
  output.length = 0;

  await run('runCommandOnGroup', groupRow('Lab'));

  expect(asked).toContain(`8 of 10 servers in "Lab" are not connected.`);
  expect(connectedNames()).toEqual([...DISTRIBUTIONS].sort());
  const text = output.join('\n');
  for (const name of DISTRIBUTIONS) {
    expect(text).toContain(`── [${name}] ──\non ${name === 'alpineBare' ? 'alpine-bare' : name}`);
  }
  const notRun = output.find((line) => line.startsWith('Not run on: ')) as string;
  expect(notRun).toContain('ftp-files (FTP servers cannot run commands or search)');
  expect(notRun).toMatch(/wrong-password \(.*[Aa]uthentication/);
  expect(notRun).toMatch(/switched-off \(.*(ECONNREFUSED|refused)/i);
  expect(asked.some((m) => /^Could not connect: .*wrong-password.*switched-off|^Could not connect: .*switched-off.*wrong-password/.test(m))).toBe(true);
  expect(groupRow('Lab').description).toBe(`8 of ${hosts.length - 1} connected`);
  console.log(notRun);
});

it('runs on the connected servers only when asked', async () => {
  await manager().disconnect(byName('fedora').id);
  answer('Only Connected Ones', 'echo again');
  output.length = 0;
  await run('runCommandOnGroup', groupRow('Lab'));
  expect(output.filter((l) => l === 'again')).toHaveLength(7);
  expect(connectedNames()).not.toContain('fedora');
});

describe('Search in Group', () => {
  const searched = ['alpineBare', 'arch', 'amazon'];

  beforeAll(async () => {
    for (const connection of manager().getAllConnections()) {
      await manager().disconnect(connection.id);
    }
    // A file with the same text on three group members and on one server outside the group
    for (const name of [...searched, 'rocky']) {
      await run('connectWithCredential', byName(name), CredentialService.getInstance().listCredentials(byName(name).id)[0]);
      const connection = manager().getConnection(byName(name).id)!;
      await connection.exec(`mkdir -p ${tag} && echo "needle-${tag} on ${name}" > "${tag}/found file.txt"`);
      if (name !== 'alpineBare') {
        await manager().disconnect(byName(name).id);
      }
    }
    await moveTo('Three', [...searched, 'switched-off']);
  });

  afterAll(async () => {
    for (const name of [...searched, 'rocky']) {
      if (!manager().getConnection(byName(name).id)) {
        await run('connectWithCredential', byName(name), CredentialService.getInstance().listCredentials(byName(name).id)[0]);
      }
      await manager().getConnection(byName(name).id)!.exec(`rm -rf ${tag}`);
    }
  });

  it('searches exactly the servers of the group', async () => {
    answer('Connect Them First');
    await run('searchInGroup', groupRow('Three'));

    const panel = (vscode.window.createWebviewPanel as jest.Mock).mock.results.at(-1)!.value;
    const posted = () => (panel.webview.postMessage as jest.Mock).mock.calls.map((c) => c[0]);
    const state = posted().filter((m) => m.type === 'state').at(-1);
    const ticked = state.serverList.filter((s: { checked: boolean }) => s.checked).map((s: { id: string }) => s.id);
    expect(ticked.sort()).toEqual(searched.map((n) => byName(n).id).sort());

    panel._fireMessage({
      type: 'search', query: `needle-${tag}`, include: '', exclude: '',
      caseSensitive: false, regex: false, findFiles: false, wholeWord: false,
    });
    const done = () => posted().some((m) => (m.type === 'searchBatch' && m.done) || m.type === 'results' && m.query);
    for (let i = 0; i < 600 && !done(); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const found = posted().flatMap((m) => (m.type === 'searchBatch' || m.type === 'results' ? m.results : []));
    expect(found.map((r: { connectionId: string }) => r.connectionId).sort()).toEqual(searched.map((n) => byName(n).id).sort());
    expect(found.every((r: { path: string }) => r.path.endsWith(`${tag}/found file.txt`))).toBe(true);
    expect(messages('showInformationMessage').some((m) => /Not searched: switched-off/.test(m))).toBe(true);
  });
});

describe('when things go wrong', () => {
  const sockets: net.Socket[] = [];
  const silent = net.createServer((socket) => sockets.push(socket));
  const text = () => output.join('\n');
  const disconnectAll = async () => {
    for (const connection of manager().getAllConnections()) {
      await manager().disconnect(connection.id);
    }
  };

  beforeAll(async () => {
    await new Promise<void>((done) => silent.listen(SILENT_PORT, '127.0.0.1', () => done()));
  });
  beforeEach(async () => {
    await disconnectAll();
    (vscode.window.showWarningMessage as jest.Mock).mockClear();
    (vscode.window.showErrorMessage as jest.Mock).mockClear();
    output.length = 0;
  });
  afterAll(async () => {
    sockets.forEach((s) => s.destroy());
    await new Promise((done) => silent.close(done));
  });

  it('cancel while connecting stops at once and runs nothing', async () => {
    // Sorted by name in the list, so the silent server is in the middle
    await moveTo('Slow', ['alpineBare', 'silent', 'ubuntu']);
    answer('Connect Them First', 'echo must-not-run');
    const source = new vscode.CancellationTokenSource();
    (vscode.window.withProgress as jest.Mock).mockImplementationOnce((_options, task) =>
      task({ report: ({ message }: { message: string }) => { if (/silent/.test(message)) { setTimeout(() => source.cancel(), 500); } } }, source.token));

    const started = Date.now();
    await run('runCommandOnGroup', groupRow('Slow'));

    expect(Date.now() - started).toBeLessThan(5000);
    expect(text()).not.toContain('must-not-run');
    expect(connectedNames()).toEqual(['alpineBare']);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('a session that dies during the command does not look like success', async () => {
    await moveTo('Three', ['ubuntu', 'arch', 'fedora']);
    answer('Connect Them First', 'grep -qx arch /etc/hostname && kill -9 $PPID; sleep 1; echo all-done');

    await run('runCommandOnGroup', groupRow('Three'));

    const section = (name: string) => output.join('\n').split('\n── ').find((part) => part.startsWith(`[${name}]`)) ?? '';
    expect(section('ubuntu')).toContain('all-done');
    expect(section('fedora')).toContain('all-done');
    expect(section('arch')).not.toContain('all-done');
    expect(section('arch')).toMatch(/FAILED|exit/);
    expect(text()).toContain('Batch complete');
  });

  it('cancel during a long command stops the waiting and says so for each server', async () => {
    await moveTo('Three', ['ubuntu', 'arch', 'fedora']);
    answer('Connect Them First', 'grep -qx arch /etc/hostname && echo quick && exit 0; sleep 40');
    const source = new vscode.CancellationTokenSource();
    (vscode.window.withProgress as jest.Mock)
      .mockImplementationOnce((_options, task) => task({ report: jest.fn() }, new vscode.CancellationTokenSource().token))
      .mockImplementationOnce((_options, task) => {
        setTimeout(() => source.cancel(), 1500);
        return task({ report: jest.fn() }, source.token);
      });

    const started = Date.now();
    await run('runCommandOnGroup', groupRow('Three'));

    expect(Date.now() - started).toBeLessThan(15000);
    expect(text()).toContain('quick');
    expect(text()).toMatch(/\[ubuntu\] ── cancelled/);
    expect(text()).toMatch(/\[fedora\] ── cancelled/);
    expect(text()).not.toMatch(/\[arch\] ── cancelled/);
  });

  it('a group name with quotes, spaces and Vietnamese works, renamed and removed', async () => {
    const odd = 'Máy chủ / "thử" $(date) -rf';
    await moveTo(odd, ['amazon', 'rocky']);
    answer('Connect Them First', "printf '%s\\n' 'tiếng Việt' \"'quoted'\"");
    await run('runCommandOnGroup', groupRow(odd));
    expect(output.filter((l) => l === "tiếng Việt\n'quoted'")).toHaveLength(2);

    (vscode.window.showInputBox as jest.Mock).mockResolvedValueOnce('Renamed');
    await run('renameGroup', groupRow(odd));
    expect(groupRow(odd)).toBeUndefined();
    expect(groupRow('Renamed').description).toBe('2 of 2 connected');

    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Remove Group');
    await run('removeGroup', groupRow('Renamed'));
    expect(groupRow('Renamed')).toBeUndefined();
    expect(connectedNames()).toEqual(['amazon', 'rocky']);
  });

  it('a group with only FTP servers says why nothing runs', async () => {
    await moveTo('Files', ['ftp-files']);
    await run('runCommandOnGroup', groupRow('Files'));
    expect(messages('showErrorMessage')).toContain('The group "Files" has no SSH server. FTP servers cannot run commands or search.');
  });
});

/** A server group with a Windows server and a Linux server of the lab: one command for both, one search in both. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from '../extension';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService } from '../services/CredentialService';
import { HostGroupTreeItem, HostTreeProvider, ServerTreeItem } from '../providers/HostTreeProvider';
import { createMockExtensionContext } from '../__mocks__/vscode';
import type { IHostConfig } from '../types';
import { buildHostId } from '../utils/hostId';
import { LAB, labHost } from './labServers';
import { describeWindowsServer, newFolder, remote, server } from './windowsServerHelpers';

jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

describeWindowsServer('Windows server: in a group with a Linux server', () => {
  const tag = `rm-win-${Math.random().toString(36).slice(2, 8)}`;
  const output: string[] = [];
  let hosts: IHostConfig[];
  let provider: HostTreeProvider;
  let context: ReturnType<typeof createMockExtensionContext>;
  const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(`sshLite.${command}`, ...args);
  const manager = () => ConnectionManager.getInstance();
  const group = () => provider.getChildren().find((i) => i instanceof HostGroupTreeItem && i.group === 'Both') as HostGroupTreeItem;
  const section = (name: string): string => output.join('\n').split('\n── ').find((part) => part.replace(/^── /, '').startsWith(`[${name}]`)) ?? '';

  beforeAll(async () => {
    const windows = { name: 'windows', host: '127.0.0.1', port: server!.port, username: server!.username, source: 'saved' as const, privateKeyPath: path.join(server!.dir, 'user_key') };
    hosts = [{ ...windows, id: buildHostId(windows) }, labHost(LAB.ubuntu, { name: 'ubuntu' })];
    const stored: Record<string, unknown> = { 'sshLite.hosts': hosts.map(({ id: _id, source: _source, ...record }) => record) };
    jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation((name?: string) => ({
      get: (key: string, fallback?: unknown) => stored[`${name}.${key}`] ?? fallback,
      inspect: (key: string) => ({ key, globalValue: stored[`${name}.${key}`] }),
      has: (key: string) => `${name}.${key}` in stored,
      update: async (key: string, value: unknown) => { stored[`${name}.${key}`] = value; },
    }) as unknown as vscode.WorkspaceConfiguration);
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
    (vscode.window.createOutputChannel as jest.Mock).mockReturnValue({
      appendLine: (line: string) => { if (!/^\[\d{4}-/.test(line)) { output.push(line); } }, append: jest.fn(), show: jest.fn(), clear: jest.fn(), dispose: jest.fn(),
    });
    context = createMockExtensionContext();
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

    await CredentialService.getInstance().addCredential(hosts[0].id, 'Key', 'privateKey', '', windows.privateKeyPath);
    await CredentialService.getInstance().addCredential(hosts[1].id, 'Default', 'password', 'testpass');
    (vscode.window.showQuickPick as jest.Mock).mockImplementationOnce(async (items: Array<{ label: string }>) => items.find((i) => i.label.includes('New group')));
    (vscode.window.showInputBox as jest.Mock).mockImplementationOnce(async () => 'Both');
    const rows = hosts.map((h) => new ServerTreeItem(`127.0.0.1:${h.port}`, [h], false));
    await run('moveToGroup', rows[0], rows);
  });
  afterAll(async () => {
    await manager().getConnection(hosts[1].id)?.exec(`rm -rf ${tag}`);
    for (const connection of manager().getAllConnections()) { await manager().disconnect(connection.id); }
    context.subscriptions.forEach((s) => s?.dispose?.());
  });

  it.each([
    ['echo hello-from-both', /hello-from-both/, /hello-from-both/],
    ['echo %OS% & uname', /Windows_NT/, /%OS%/],
    ['exit 3', /exit|FAILED/, /exit|FAILED/],
  ])('runs %s on both', async (command, onWindows, onLinux) => {
    (vscode.window.showWarningMessage as jest.Mock).mockImplementation(async (message: string) =>
      (/not connected/.test(message) ? 'Connect Them First' : /^Run /.test(message) ? 'Run' : undefined));
    (vscode.window.showInputBox as jest.Mock).mockImplementation(async (options: { prompt?: string }) => (/^Command to run/.test(options?.prompt ?? '') ? command : undefined));
    output.length = 0;
    await run('runCommandOnGroup', group());
    expect(manager().getAllConnections().map((c) => c.host.name).sort()).toEqual(['ubuntu', 'windows']);
    expect(section('windows')).toMatch(onWindows);
    expect(section('ubuntu')).toMatch(onLinux);
    expect(output.join('\n')).toContain('Batch complete');
  });

  it('searches in both', async () => {
    const [windows, linux] = hosts.map((h) => manager().getConnection(h.id)!);
    const dir = newFolder('group');
    fs.writeFileSync(path.join(dir, 'found Tệp.txt'), `needle-${tag} Tệp on windows\r\n`);
    await linux.exec(`mkdir -p ${tag} && echo "needle-${tag} Tệp on ubuntu" > "${tag}/found Tệp.txt"`);
    await run('searchInGroup', group());
    const panel = (vscode.window.createWebviewPanel as jest.Mock).mock.results.at(-1)!.value;
    const posted = (): any[] => (panel.webview.postMessage as jest.Mock).mock.calls.map((c) => c[0]);
    const state = posted().filter((m) => m.type === 'state').at(-1);
    expect(state.serverList.filter((s: any) => s.checked).map((s: any) => s.id).sort()).toEqual(hosts.map((h) => h.id).sort());
    // The whole home folder of this computer's account is not for a test
    panel._fireMessage({ type: 'addServerPath', serverId: windows.id, path: remote(dir) });
    const paths = (): any[] => posted().filter((m) => m.type === 'state').at(-1).serverList.find((s: any) => s.id === windows.id).searchPaths;
    while (paths().length > 1) { panel._fireMessage({ type: 'removeServerPath', serverId: windows.id, pathIndex: 0 }); }
    expect(paths().map((p) => p.path)).toEqual([remote(dir)]);
    panel._fireMessage({ type: 'search', query: `needle-${tag} Tệp`, include: '', exclude: '', caseSensitive: false, regex: false, findFiles: false, wholeWord: false });
    const done = (): boolean => posted().some((m) => (m.type === 'searchBatch' && m.done) || (m.type === 'results' && m.query));
    for (let i = 0; i < 500 && !done(); i++) { await new Promise((r) => setTimeout(r, 100)); }
    const found = posted().flatMap((m) => (m.type === 'searchBatch' || m.type === 'results' ? m.results : []));
    expect(found.map((r: any) => [r.connectionId, r.path.split('/').pop(), r.match.trim()]).sort()).toEqual([
      [windows.id, 'found Tệp.txt', `needle-${tag} Tệp on windows`], [linux.id, 'found Tệp.txt', `needle-${tag} Tệp on ubuntu`],
    ].sort());
  });
});

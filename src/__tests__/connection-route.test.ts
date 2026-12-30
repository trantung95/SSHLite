/** Add Host and "Set Connection Route..." end to end against in-memory settings and secrets. */
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

import * as vscode from 'vscode';
import { accounts, panel, run, servers, setupPanel, sshConfigFile } from '../__mocks__/hostsPanel';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService } from '../services/CredentialService';
import { HostService } from '../services/HostService';
import { PortForwardService } from '../services/PortForwardService';
import { buildHostId } from '../utils/hostId';

const box = (o = {}) => ({ name: 'Box', host: 'box', port: 22, username: 'root', ...o });
const gate = (o = {}) => ({ name: 'Gate', host: 'gate', port: 2222, username: 'joe', ...o });
const saved = (name: string) => (panel.user.hosts as any[]).filter((h) => h.name === name);
const row = (name: string) => servers().find((s) => s.primaryHost.name === name);
const routeOf = ({ proxyJump, proxyUrl, proxyCommand }: any) => ({ proxyJump, proxyUrl, proxyCommand });
const text = () => panel.messages.join('\n');

describe('Add Host', () => {
  const add = (...answers: Array<string | undefined>) => run('addHost', undefined, 'SSH', 'Box', 'box', '22', ...answers);

  it('asks for the route after the port, with Directly first, and saves nothing new for it', async () => {
    setupPanel();
    const pick = jest.spyOn(vscode.window as any, 'showQuickPick');
    await add('Directly');
    expect(panel.asked).toEqual(['Connection type', 'Enter a display name for this host', 'Enter hostname or IP address', 'Enter SSH port', 'Connection route']);
    expect((pick.mock.calls[1][0] as any[]).map((i) => i.label)).toEqual([
      'Directly', 'Through a jump host', 'Through a proxy', 'Through a proxy command']);
    expect(routeOf(saved('Box')[0])).toEqual({});
    expect(row('Box').hosts[0].id).toBe('box:22:');
  });

  it('does not ask for an FTP server', async () => {
    setupPanel();
    await run('addHost', undefined, 'FTP / FTPS', 'Files', 'ftp', '21', 'Plain');
    expect(panel.asked).not.toContain('Connection route');
    expect(saved('Files')).toHaveLength(1);
  });

  it('offers the known hosts as jump host, and new users get the route too', async () => {
    setupPanel({ hosts: [gate()] });
    await add('Through a jump host', 'Gate');
    expect(saved('Box')[0].proxyJump).toBe('Gate');
    await run('addCredential', row('Box'), 'root', 'Password', 'pw');
    expect(accounts(row('Box'))).toHaveLength(1);
    const id = buildHostId(box({ proxyJump: 'Gate' }));
    expect(panel.user.credentialIndex[id]).toHaveLength(1);
    expect(row('Box').description).toContain('via Gate');
  });

  it.each([
    ['a typed address', ['Through a jump host', 'Type an address', ' me@gate:2222 , inner'], { proxyJump: 'me@gate:2222,inner' }],
    ['a proxy', ['Through a proxy', 'socks5://me@proxy:1080'], { proxyUrl: 'socks5://me@proxy:1080' }],
    ['a proxy command', ['Through a proxy command', 'nc %h %p'], { proxyCommand: 'nc %h %p' }],
  ])('saves %s', async (_what, answers, route) => {
    setupPanel();
    // "Through a proxy" is also the start of the last choice
    await add(...answers);
    expect(routeOf(saved('Box')[0])).toEqual(route);
  });

  it('moves a password typed in a proxy address to the secret storage', async () => {
    setupPanel();
    await add('Through a proxy', 'http://me:se%40cret@proxy:3128');
    expect(saved('Box')[0].proxyUrl).toBe('http://me@proxy:3128');
    expect([...panel.secrets.values()]).toEqual(['se@cret']);
    expect(JSON.stringify([panel.user, [...panel.state], panel.messages])).not.toMatch(/se(@|%40)cret/);
  });

  it.each([
    ['the route', [undefined]],
    ['the jump host', ['Through a jump host', undefined]],
    ['the address', ['Through a jump host', 'Type an address', undefined]],
    ['the proxy', ['Through a proxy', undefined]],
    ['the command', ['Through a proxy command', undefined]],
  ])('adds nothing when the question about %s is closed', async (_what, answers) => {
    setupPanel();
    await add(...answers);
    expect(panel.user.hosts ?? []).toEqual([]);
  });

  it.each([
    ['Through a jump host', 'a b', 'is not a jump host'],
    ['Through a jump host', '', 'Enter an address'],
    ['Through a proxy', 'socks4://h', 'is not a proxy address'],
    ['Through a proxy command', '%h x', 'would choose which program runs'],
    ['Through a proxy command', 'nc %d', 'holds "%d"'],
  ])('says in the box what is wrong: %s "%s"', async (kind, typed, message) => {
    setupPanel();
    const input = jest.spyOn(vscode.window as any, 'showInputBox');
    await add(kind, ...(kind.endsWith('jump host') ? ['Type an address'] : []), typed);
    const { validateInput } = input.mock.calls[input.mock.calls.length - 1][0] as any;
    expect(validateInput(typed)).toContain(message);
    expect(panel.user.hosts ?? []).toEqual([]);
  });
});

describe('choosing a jump host', () => {
  const choose = async (hosts: unknown[], pick: string): Promise<string | undefined> => {
    setupPanel({ hosts: [box(), ...hosts] });
    await run('setConnectionRoute', row('Box'), 'Through a jump host', pick);
    return saved('Box')[0].proxyJump;
  };
  /** What the picker offers for a server. */
  const offered = async (hosts: unknown[]): Promise<string[]> => {
    setupPanel({ hosts: [box(), ...hosts] });
    const pick = jest.spyOn(vscode.window as any, 'showQuickPick');
    await run('setConnectionRoute', row('Box'), 'Through a jump host', undefined);
    return (pick.mock.calls[1][0] as any[]).map((i) => `${i.label} ${i.description}`);
  };

  it('does not offer the server itself, FTP servers, or a server record next to its accounts', async () => {
    expect(await offered([gate(), gate({ username: '', isEndpoint: true }), box({ name: 'Files', connectionType: 'ftp', port: 21 }), box({ name: 'Empty', host: 'e', username: '', isEndpoint: true })]))
      .toEqual(['Empty e:22', 'Gate joe@gate:2222', '$(edit) Type an address... ']);
  });

  it('writes the name, or enough more to mean only that account', async () => {
    expect(await choose([gate()], 'Gate')).toBe('Gate');
    expect(await choose([gate({ name: 'A, B' })], 'A, B')).toBe('joe@gate:2222');
    expect(await choose([gate({ name: 'none' })], 'none')).toBe('joe@none');
    expect(await choose([gate({ username: 'zoe' }), gate()], 'Gate')).toBe('zoe@Gate');
    expect(await choose([gate({ name: 'x, y', host: '::1' })], 'x, y')).toBe('joe@[::1]:2222');
  });

  it('refuses one that cannot be told apart', async () => {
    const other = gate({ name: 'x,y', proxyJump: 'far' });
    expect(await choose([other], 'x,y')).toBeUndefined();
    expect(text()).toContain('"x,y" cannot be the jump host: its name holds a comma, or another host has the same name');
  });
});

describe('Set Connection Route', () => {
  const from = 'box:22:root';
  const via = buildHostId(box({ proxyJump: 'Gate' }));
  const full = () => setupPanel({
    hosts: [box({ username: '', isEndpoint: true }), box({ tabLabel: 'PRD', privateKeyPath: '~/k' }), gate()],
    credentials: { [from]: [{ id: 'c1', label: 'Default', type: 'password', pinnedFolders: [{ id: 'p', name: 'Logs', remotePath: '/var/log' }] }] },
    secrets: { [`sshLite:${from}:c1`]: 'pw' },
  });

  it('moves passwords, pinned folders and port forwards, and back', async () => {
    full();
    const before = JSON.parse(JSON.stringify(panel.user));
    await PortForwardService.getInstance().saveRule(from, 8080, 'localhost', 80);
    await run('setConnectionRoute', row('Box'), 'Through a jump host', 'Gate');
    expect(saved('Box').map((h) => h.proxyJump)).toEqual(['Gate', 'Gate']);
    expect(saved('Box')[1]).toMatchObject({ tabLabel: 'PRD', privateKeyPath: '~/k' });
    expect(Object.keys(panel.user.credentialIndex)).toEqual([via]);
    expect([...panel.secrets]).toEqual([[`sshLite:${via}:c1`, 'pw']]);
    expect(PortForwardService.getInstance().getSavedRules(via)).toHaveLength(1);
    expect(PortForwardService.getInstance().getSavedRules(from)).toHaveLength(0);
    expect(servers()).toHaveLength(2);
    expect(text()).toContain('Box is now reached via Gate');

    await run('setConnectionRoute', row('Box'), 'Directly');
    expect(panel.user).toEqual(before);
    expect([...panel.secrets]).toEqual([[`sshLite:${from}:c1`, 'pw']]);
    expect(text()).toContain('Box is now reached directly');
  });

  it('replaces one kind of route with another, and shows the current one', async () => {
    setupPanel({ hosts: [box({ proxyUrl: 'socks5://p' })] });
    const pick = jest.spyOn(vscode.window as any, 'showQuickPick');
    await run('setConnectionRoute', row('Box'), 'Through a proxy command', 'nc %h %p');
    expect((pick.mock.calls[0][0] as any[]).filter((i) => i.description).map((i) => [i.label, i.description])).toEqual([['Through a proxy', 'Current']]);
    expect(routeOf(saved('Box')[0])).toEqual({ proxyCommand: 'nc %h %p' });
  });

  it('keeps the route when the address is edited', async () => {
    setupPanel({ hosts: [box({ proxyJump: 'Gate' }), gate()] });
    await run('editHost', row('Box'), 'SSH', 'Box', 'new', '22', '<enter>', undefined);
    expect(saved('Box')[0]).toMatchObject({ host: 'new', proxyJump: 'Gate' });
  });

  it('changes nothing when closed, when the same is chosen, or when the settings cannot be written', async () => {
    full();
    const before = JSON.stringify([panel.user, [...panel.secrets]]);
    await run('setConnectionRoute', row('Box'), undefined);
    await run('setConnectionRoute', row('Box'), 'Directly');
    await run('setConnectionRoute', row('Box'), 'Through a jump host', undefined);
    expect(JSON.stringify([panel.user, [...panel.secrets]])).toBe(before);
    const secrets = new Map(panel.secrets);
    panel.failWrites = true;
    await run('setConnectionRoute', row('Box'), 'Through a jump host', 'Gate');
    expect(text()).toContain('Failed to change the route of "Box"');
    expect(panel.secrets.get(`sshLite:${from}:c1`)).toBe(secrets.get(`sshLite:${from}:c1`));
    expect(saved('Box')[0].proxyJump).toBeUndefined();
  });

  it('asks before it closes an open connection', async () => {
    full();
    const manager = ConnectionManager.getInstance();
    const open = new Map<string, any>([[from, { id: from, host: { ...box(), id: from, source: 'saved' }, sudoMode: false }]]);
    jest.spyOn(manager, 'getConnection').mockImplementation((id) => open.get(id));
    jest.spyOn(manager, 'getAllConnections').mockImplementation(() => [...open.values()]);
    jest.spyOn(manager, 'disconnect').mockImplementation(async (id) => void open.delete(id));
    await run('setConnectionRoute', row('Box'), 'Through a jump host', 'Gate', undefined);
    expect(text()).toContain('"Box" is connected. Changing its route closes the connection.');
    expect(open.size).toBe(1);
    expect(saved('Box')[0].proxyJump).toBeUndefined();
    await run('setConnectionRoute', row('Box'), 'Through a jump host', 'Gate', 'Disconnect and Change');
    expect(open.size).toBe(0);
    expect(saved('Box')[1].proxyJump).toBe('Gate');
  });

  it('refuses a route that another entry of the same server already has', async () => {
    setupPanel({ hosts: [box(), box({ name: 'Box 2', proxyJump: 'Gate' }), gate()] });
    await run('setConnectionRoute', row('Box'), 'Through a jump host', 'Gate');
    expect(text()).toContain('"Box" was not changed: root@box:22 with this route is already in the Hosts panel.');
    expect(saved('Box')[0].proxyJump).toBeUndefined();
  });

  it('refuses a jump host that leads back', async () => {
    setupPanel({ hosts: [box({ proxyJump: 'Gate' }), gate(), box({ name: 'Far', host: 'far', proxyJump: 'Loop' }), gate({ name: 'Loop', host: 'loop', proxyJump: 'Far' })] });
    await run('setConnectionRoute', row('Box'), 'Through a jump host', 'Loop');
    expect(text()).toContain('lead back to');
    expect(saved('Box')[0].proxyJump).toBe('Gate');
  });

  it('opens the SSH config file for a host that comes from it', async () => {
    setupPanel({ sshConfig: 'Host web\n  HostName web.example\n' });
    const open = jest.spyOn(vscode.workspace as any, 'openTextDocument');
    await run('setConnectionRoute', row('web'), 'Open File');
    expect(text()).toContain('"web" comes from your SSH config file. Change its ProxyJump or ProxyCommand line there');
    expect(open).toHaveBeenCalledWith(sshConfigFile);
    expect(panel.user.hosts ?? []).toEqual([]);
  });

  it('explains why there is no route for an FTP server', async () => {
    setupPanel({ hosts: [box({ connectionType: 'ftp', port: 21 })] });
    await run('setConnectionRoute', row('Box'));
    expect(text()).toContain('"Box" is an FTP server');
  });

  it('has a menu entry on SSH server rows only', () => {
    const { menus } = jest.requireActual('../../package.json').contributes;
    const { when } = menus['view/item/context'].find((m: any) => m.command === 'sshLite.setConnectionRoute');
    const pattern = new RegExp(/\/(.*)\/$/.exec(when)![1]);
    for (const value of ['server', 'savedServer', 'connectedServer', 'connectedServer.saved', 'connectedServer.saved.sudo', 'connectedServer.sudo', 'reconnectingServer', 'reconnectingServer.saved']) {
      expect([value, pattern.test(value)]).toEqual([value, true]);
    }
    for (const value of ['connectedServer.ftp', 'connectedServer.ftp.saved', 'credential', 'protocolGroup', 'noHosts']) {
      expect([value, pattern.test(value)]).toEqual([value, false]);
    }
  });
});

describe('Export Connections', () => {
  const exported = async (hosts: unknown[]): Promise<string> => {
    setupPanel({ hosts });
    (vscode.window as any).showSaveDialog = async () => vscode.Uri.file('/tmp/x.json');
    const write = jest.spyOn(vscode.workspace.fs as any, 'writeFile').mockResolvedValue(undefined);
    await run('exportConnections');
    return String(write.mock.calls[write.mock.calls.length - 1][1]);
  };

  it('says how many connections carry a proxy command, and never writes a proxy password', async () => {
    const file = await exported([box({ proxyCommand: 'x --token abc' }), gate({ proxyUrl: 'http://me:secret@proxy' })]);
    expect(file).toContain('x --token abc');
    expect(file).not.toContain('secret');
    expect(file).toContain('http://me@proxy');
    expect(text()).toContain('exported 2 connection(s)');
    expect(text()).toContain('Proxy commands are included exactly as you typed them (1 connection)');
  });

  it('says nothing about proxy commands when there are none', async () => {
    await exported([box(), gate({ proxyJump: 'Box' })]);
    expect(text()).toContain('exported 2 connection(s)');
    expect(text()).not.toContain('Proxy command');
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  (CredentialService as any)._instance = undefined;
  (HostService as any)._instance = undefined;
});

describe('names in messages', () => {
  const link = '[Fix](command:x)';

  it.each([
    ['an FTP server', { hosts: [box({ name: link, connectionType: 'ftp', port: 21 })] }],
    ['a host of the SSH config file', { sshConfig: `Host ${link}\n  HostName web\n  User u\n` }],
  ])('are no links: %s', async (_what, setup) => {
    setupPanel(setup);
    await run('setConnectionRoute', row(link));
    expect(text()).toContain('[Fix] (command:x)');
    expect(text()).not.toContain('](');
  });

  it('are no links when the route cannot be saved', async () => {
    setupPanel({ hosts: [box({ name: link })] });
    panel.failWrites = true;
    await run('setConnectionRoute', row(link), 'Through a proxy', 'socks5://proxy:1080');
    expect(text()).toContain('[Fix] (command:x)');
    expect(text()).not.toContain('](');
  });
});

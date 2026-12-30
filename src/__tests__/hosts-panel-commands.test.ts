/**
 * The Hosts panel commands end to end against in-memory settings and secrets: what is left in
 * the settings, the secret storage and the tree after each command.
 */
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

import * as fs from 'fs';
import * as vscode from 'vscode';
import { accounts, panel, run, servers, setupPanel, sshConfigFile } from '../__mocks__/hostsPanel';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService } from '../services/CredentialService';
import { PortForwardService } from '../services/PortForwardService';
import { buildTabPrefix } from '../utils/connectionPrefix';

const ID = 'box:22:root';
const root = (o = {}) => ({ name: 'Box', host: 'box', port: 22, username: 'root', ...o });
const endpoint = (o = {}) => ({ name: 'Box', host: 'box', port: 22, username: '', isEndpoint: true, ...o });
const logs = { id: 'p1', name: 'Logs', remotePath: '/var/log' };
const password = (o = {}) => ({ id: 'c1', label: 'Default', type: 'password', ...o });
const key = (o = {}) => ({ id: 'k1', label: 'SSH Key', type: 'privateKey', privateKeyPath: '/keys/old', ...o });
const secret = (id: string, credential = 'c1') => `sshLite:${id}:${credential}`;
const saved = () => panel.user.hosts as any[];
const text = () => panel.messages.join('\n');

/** Pretend an account is connected; returns the fake connection. */
function connect(id: string, o: Record<string, unknown> = {}): any {
  const [host, port, username] = id.split(':');
  const connection = {
    id,
    host: { id, name: 'Box', host, port: Number(port), username, source: 'saved' },
    sudoMode: false,
    enableSudoMode: jest.fn(),
    disableSudoMode: jest.fn(),
    exec: jest.fn().mockResolvedValue(''),
    sudoExec: jest.fn().mockResolvedValue(''),
    ...o,
  };
  const manager = ConnectionManager.getInstance();
  const open = new Map<string, any>([...((manager as any).fake ?? []), [id, connection]]);
  (manager as any).fake = open;
  jest.spyOn(manager, 'getConnection').mockImplementation((i: string) => open.get(i));
  jest.spyOn(manager, 'getAllConnections').mockImplementation(() => [...open.values()]);
  jest.spyOn(manager, 'disconnect').mockImplementation(async (i: string) => void open.delete(i));
  return connection;
}

describe('Add User', () => {
  it('adds an FTP account to an FTP server without asking for a key (C2)', async () => {
    setupPanel();
    await run('addHost', undefined, 'FTP / FTPS', 'Files', 'ftp.example', '21', 'FTPS');
    await run('addCredential', servers()[0], 'joe', 'pw');

    expect(saved()).toContainEqual(
      expect.objectContaining({ host: 'ftp.example', port: 21, username: 'joe', connectionType: 'ftp', secure: true })
    );
    expect(accounts()).toHaveLength(1);
    expect(servers()).toHaveLength(1);
  });

  it('adds an account to an IPv6 server (C3)', async () => {
    setupPanel();
    await run('addHost', undefined, 'SSH', 'Six', '::1', '2201', 'Directly');
    await run('addCredential', servers()[0], 'joe', 'Password', 'pw');

    expect(saved()).toContainEqual(expect.objectContaining({ host: '::1', port: 2201, username: 'joe' }));
    expect(panel.secrets.get(`sshLite:::1:2201:joe:${panel.user.credentialIndex['::1:2201:joe'][0].id}`)).toBe('pw');
  });

  it('uses the new password when an older version left one behind (C6)', async () => {
    setupPanel({
      hosts: [endpoint()],
      credentials: { [ID]: [password({ pinnedFolders: [logs] })] },
      secrets: { [secret(ID)]: 'old' },
    });
    await run('addCredential', servers()[0], ' root ', 'Password', 'new');

    const credentials = panel.user.credentialIndex[ID];
    expect(credentials).toHaveLength(1);
    expect(credentials[0].pinnedFolders).toEqual([logs]);
    expect([...panel.secrets.values()]).toEqual(['new']);
  });
});

describe('Edit Host', () => {
  it('moves credentials, secrets, pinned folders and port forwards to the new address (C8)', async () => {
    setupPanel({
      hosts: [endpoint(), root({ tabLabel: 'PRD' }), root({ username: 'joe' })],
      credentials: { [ID]: [password({ pinnedFolders: [logs] })], 'box:22:joe': [password({ id: 'c2' })] },
      secrets: { [secret(ID)]: 'pw', [secret('box:22:joe', 'c2')]: 'pw2' },
    });
    await PortForwardService.getInstance().saveRule(ID, 8080, 'localhost', 80);
    await run('editHost', servers()[0], 'SSH', 'Big Box', ' new ', '2222', '<enter>', undefined);

    expect(saved().map((h) => `${h.name} ${h.host}:${h.port}:${h.username}`)).toEqual([
      'Big Box new:2222:',
      'Big Box new:2222:root',
      'Big Box new:2222:joe',
    ]);
    expect(saved()[1].tabLabel).toBe('PRD'); // C14
    expect(panel.user.credentialIndex).toEqual({
      'new:2222:root': [password({ pinnedFolders: [logs] })],
      'new:2222:joe': [password({ id: 'c2' })],
    });
    expect(Object.fromEntries(panel.secrets)).toEqual({
      [secret('new:2222:root')]: 'pw',
      [secret('new:2222:joe', 'c2')]: 'pw2',
    });
    expect(PortForwardService.getInstance().getSavedRules('new:2222:root')).toHaveLength(1);
    expect(PortForwardService.getInstance().getSavedRules(ID)).toHaveLength(0);
  });

  it('leaves the port forwards of an account that ~/.ssh/config still lists', async () => {
    setupPanel({ hosts: [root()], sshConfig: 'Host box\n  HostName box\n  User root\n' });
    await PortForwardService.getInstance().saveRule(ID, 8080, 'localhost', 80);
    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined);

    expect(accounts().map((a: any) => a.hostConfig?.id ?? a.id).join()).toContain(ID);
    expect(PortForwardService.getInstance().getSavedRules('new:22:root')).toHaveLength(1);
    expect(PortForwardService.getInstance().getSavedRules(ID)).toHaveLength(1);
  });

  it('loses nothing when the settings cannot be written (C8)', async () => {
    setupPanel({ hosts: [root()], credentials: { [ID]: [password()] }, secrets: { [secret(ID)]: 'pw' } });
    const before = JSON.stringify(panel.user);
    panel.failWrites = true;
    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined);

    expect(text()).toContain('Failed to change "Box"');
    expect(JSON.stringify(panel.user)).toBe(before);
    expect(panel.secrets.get(secret(ID))).toBe('pw');
  });

  it('keeps a password that was only for this session out of the saved secrets (C8)', async () => {
    setupPanel({ hosts: [root()], credentials: { [ID]: [password()] } });
    CredentialService.getInstance().setSessionCredential(ID, 'c1', 'once');
    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined);

    expect(await CredentialService.getInstance().getCredentialSecret('new:22:root', 'c1')).toBe('once');
    expect(panel.secrets.size).toBe(0);
  });

  it('keeps what already exists under the new id, after the moved credentials (C8)', async () => {
    setupPanel({
      hosts: [root()],
      credentials: { [ID]: [password()], 'new:22:root': [password({ id: 'other', pinnedFolders: [logs] })] },
      secrets: { [secret(ID)]: 'pw', [secret('new:22:root', 'other')]: 'kept' },
    });
    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined);

    expect(panel.user.credentialIndex['new:22:root'].map((c: any) => c.id)).toEqual(['c1', 'other']);
    expect(panel.secrets.get(secret('new:22:root', 'other'))).toBe('kept');
  });

  it('refuses to turn an account into another existing one (C15)', async () => {
    setupPanel({ hosts: [root(), root({ username: 'joe', privateKeyPath: '/keys/joe' })] });
    const before = JSON.stringify(saved());
    await run('editHost', servers()[0], 'SSH', '<enter>', '<enter>', '<enter>', 'joe', undefined);

    expect(text()).toContain('error: "Box" was not changed: joe@box:22 is already in the Hosts panel');
    expect(JSON.stringify(saved())).toBe(before);
  });

  it('refuses to move an account onto one of another server (C15)', async () => {
    setupPanel({ hosts: [root(), root({ name: 'Other', host: 'other' })] });
    const before = JSON.stringify(saved());
    await run('editHost', servers()[0], 'SSH', '<enter>', 'other', '<enter>', '<enter>', undefined);

    expect(text()).toContain('root@other:22 is already in the Hosts panel');
    expect(JSON.stringify(saved())).toBe(before);
  });

  it('edits the account, not the hidden server record (C9)', async () => {
    setupPanel({ hosts: [endpoint(), root()] });
    await run('editHost', servers()[0], 'SSH', 'New name', '<enter>', '<enter>', '<enter>', undefined);

    expect(saved().map((h) => [h.name, h.username])).toEqual([['New name', ''], ['New name', 'root']]);
  });

  it('can edit a server that has no account yet (C9)', async () => {
    setupPanel({ hosts: [endpoint()] });
    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>');

    expect(saved()).toEqual([expect.objectContaining({ host: 'new', username: '', isEndpoint: true })]);
  });

  it('makes the saved key credential follow a new key (C5)', async () => {
    setupPanel({
      hosts: [root({ privateKeyPath: '/keys/old' })],
      credentials: { [ID]: [key({ pinnedFolders: [logs] })] },
      secrets: { [secret(ID, 'k1')]: 'phrase' },
    });
    await run('editHost', servers()[0], 'SSH', '<enter>', '<enter>', '<enter>', '<enter>', 'Type', '/keys/new');

    expect(saved()[0].privateKeyPath).toBe('/keys/new');
    expect(panel.user.credentialIndex[ID]).toEqual([key({ privateKeyPath: '/keys/new', pinnedFolders: [logs] })]);
  });

  it('stops using the key after "No key", and keeps the pinned folders (C5)', async () => {
    setupPanel({
      hosts: [root({ privateKeyPath: '/keys/old' })],
      credentials: { [ID]: [key({ pinnedFolders: [logs] })] },
      secrets: { [secret(ID, 'k1')]: 'phrase' },
    });
    await run('editHost', servers()[0], 'SSH', '<enter>', '<enter>', '<enter>', '<enter>', 'No key');

    expect(saved()[0].privateKeyPath).toBeUndefined();
    expect(panel.user.credentialIndex[ID]).toEqual([
      { id: 'k1', label: 'Default', type: 'password', pinnedFolders: [logs] },
    ]);
    expect(panel.secrets.size).toBe(0); // the passphrase must not be sent as a password
  });

  it('asks before it closes an open connection, and changes nothing on Cancel (C8)', async () => {
    setupPanel({ hosts: [root()] });
    connect(ID);
    const before = JSON.stringify(saved());
    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined, undefined);
    expect(text()).toContain('"Box" is connected');
    expect(JSON.stringify(saved())).toBe(before);

    await run('editHost', servers()[0], 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined, 'Disconnect and Change');
    expect(ConnectionManager.getInstance().disconnect).toHaveBeenCalledWith(ID);
    expect(saved()[0].host).toBe('new');
  });
});

describe('Rename Host and Set Tab Label', () => {
  it('rename every record of the server (C9)', async () => {
    setupPanel({ hosts: [endpoint(), root()] });
    await run('renameHost', servers()[0], 'Zulu');
    expect(saved().map((h) => h.name)).toEqual(['Zulu', 'Zulu']);
    expect(servers()[0].label).toBe('Zulu');
  });

  it('asks before it renames a server that others name as their jump host', async () => {
    const other = (name: string, proxyJump: string) => root({ name, host: name.toLowerCase(), proxyJump });
    setupPanel({
      hosts: [
        root({ name: 'Gate', host: 'gate' }),
        other('One', 'Gate'),
        other('Two', 'me@Gate:2200,far'),
        other('Three', 'gate'), // the address, not the name
      ],
    });
    const gate = () => servers().find((s) => s.primaryHost.host === 'gate');

    await run('renameHost', gate(), 'Door', undefined);
    expect(panel.asked.at(-1)).toContain('"One", "Two" go through "Gate"');
    expect(panel.asked.at(-1)).toContain('set again');
    expect(saved().map((h) => h.name)).toContain('Gate');

    await run('renameHost', gate(), 'Door', 'Rename');
    expect(saved().map((h) => h.name)).toContain('Door');
  });

  describe('Edit Host and Remove Host, for a server that others name as their jump host', () => {
    const gate = () => servers().find((s) => s.primaryHost.host === 'gate');
    const edit = (name: string, ...answers: Array<string | undefined>) =>
      run('editHost', gate(), 'SSH', name, '<enter>', '<enter>', '<enter>', undefined, ...answers);
    const setup = (sshConfig?: string) => setupPanel({
      hosts: [
        endpoint({ name: 'Gate', host: 'gate' }), root({ name: 'Gate', host: 'gate' }),
        root({ name: 'One', host: 'one', proxyJump: 'Gate' }), root({ name: 'Two', host: 'two', proxyJump: 'me@Gate:2200,far' }),
      ],
      sshConfig,
    });

    it('a new name in Edit Host is asked about, and nothing changes without an answer', async () => {
      setup();
      const before = JSON.stringify(panel.user.hosts);
      await edit('Door', undefined);
      expect(panel.asked.at(-1)).toBe('"One", "Two" go through "Gate" by that name. If you rename it, their route must be set again. Rename it?');
      expect(JSON.stringify(panel.user.hosts)).toBe(before);
      await edit('Door', 'Rename');
      expect(saved().map((h) => h.name)).toEqual(['Door', 'Door', 'One', 'Two']);
    });

    it('another address in Edit Host is not: they follow the name', async () => {
      setup();
      await run('editHost', gate(), 'SSH', '<enter>', 'gate2', '<enter>', '<enter>', undefined);
      expect(text()).not.toContain('go through');
      expect(saved()[0].host).toBe('gate2');
    });

    it('the question of Remove Host says what happens to them', async () => {
      setup();
      await run('removeHost', gate(), undefined);
      expect(panel.asked).toHaveLength(1);
      expect(panel.asked[0]).toContain('"One", "Two" go through "Gate" by that name. If you remove it, they cannot connect until their route is set again.');
      expect(saved()).toHaveLength(4);
      await run('removeHost', gate(), 'Remove');
      expect(saved().map((h) => h.name)).toEqual(['One', 'Two']);
    });

    it('a change to FTP is asked about: nobody can jump through such a server', async () => {
      setup();
      const before = JSON.stringify(panel.user.hosts);
      const toFtp = (...answers: Array<string | undefined>) =>
        run('editHost', gate(), 'FTP / FTPS', '<enter>', '<enter>', '21', 'Plain', 'Username', 'root', ...answers);
      await toFtp(undefined);
      expect(panel.asked.at(-1)).toBe('"One", "Two" go through "Gate" by that name. If you change it to FTP, their route must be set again. Change it?');
      expect(JSON.stringify(panel.user.hosts)).toBe(before);
    });

    it('the question of Remove User says what happens to them, only for the last record of the server', async () => {
      const user = () => accounts().find((a) => a.hostConfig.name === 'Gate');
      setup();
      await run('deleteCredential', user(), undefined);
      expect(panel.asked.at(-1)).not.toContain('through');
      setupPanel({ hosts: [root({ name: 'Gate', host: 'gate' }), root({ name: 'One', host: 'one', proxyJump: 'Gate' })] });
      await run('deleteCredential', user(), undefined);
      expect(panel.asked.at(-1)).toContain('"One" goes through "Gate" by that name. If you remove it, they cannot connect');
    });

    it('Remove Host says nothing about it when nobody goes through the server, or the SSH config file still has the name', async () => {
      setup();
      await run('removeHost', servers().find((s) => s.primaryHost.name === 'One'), undefined);
      expect(panel.asked[0]).not.toContain('through');
      setup('Host Gate\n  HostName gate\n  User root\n');
      await run('removeHost', gate(), undefined);
      expect(panel.asked[0]).not.toContain('through');
      setup('Host other\n  HostName gate\n  User root\n');
      await run('removeHost', gate(), undefined);
      expect(panel.asked[0]).toContain('"One", "Two" go through');
    });
  });

  it('does not ask when the name stays or nobody uses it', async () => {
    setupPanel({ hosts: [root(), root({ name: 'One', host: 'one', proxyJump: 'Box' })] });
    await run('renameHost', servers().find((s) => s.primaryHost.name === 'Box'), 'Box');
    await run('renameHost', servers().find((s) => s.primaryHost.name === 'One'), 'Uno');
    expect(text()).not.toContain('warning:');
    expect(saved().map((h) => h.name)).toEqual(['Box', 'Uno']);
  });

  it('gives an open connection the new name at once: Remote Files shows it', async () => {
    setupPanel({ hosts: [root()] });
    const connection = connect(ID);
    await run('renameHost', servers()[0], 'Zulu');
    expect(connection.host.name).toBe('Zulu');
  });

  it('sets and clears the label for every account, also while connected (C9, C19)', async () => {
    setupPanel({ hosts: [endpoint(), root()] });
    const connection = connect(ID);
    await run('setTabLabel', servers()[0], 'PRD');
    expect(saved().map((h) => h.tabLabel)).toEqual(['PRD', 'PRD']);
    expect(buildTabPrefix(ID)).toBe('PRD');
    expect(connection.host.tabLabel).toBe('PRD');

    await run('setTabLabel', servers()[0], '');
    expect(saved().map((h) => h.tabLabel)).toEqual([undefined, undefined]);
    expect(buildTabPrefix(ID)).toBe('root@box');
    expect(connection.host.tabLabel).toBeUndefined();
  });
});

describe('Remove', () => {
  const full = () => ({
    hosts: [endpoint(), root()],
    credentials: { [ID]: [password({ pinnedFolders: [logs, { ...logs, id: 'p2' }] })] },
    secrets: { [secret(ID)]: 'pw' },
  });

  it('Remove Host deletes credentials and says so first (C6)', async () => {
    setupPanel(full());
    await run('removeHost', servers()[0], undefined);
    expect(panel.asked[0]).toContain('This also deletes the saved passwords and key passphrases and 2 pinned folders.');
    expect(panel.secrets.size).toBe(1);

    await run('removeHost', servers()[0], 'Remove');
    expect(saved()).toEqual([]);
    expect(panel.user.credentialIndex).toEqual({});
    expect(panel.secrets.size).toBe(0);
  });

  it('Remove Host keeps the credentials of an account that the SSH config still lists (C6)', async () => {
    setupPanel({ ...full(), sshConfig: 'Host box\n  User root\n' });
    await run('removeHost', servers()[0], 'Remove');
    expect(panel.asked[0]).not.toContain('deletes');
    expect(panel.secrets.get(secret(ID))).toBe('pw');
    expect(accounts()[0].description).toBe('Password saved');
  });

  it.each(['removeHost', 'deleteCredential'])('%s asks once and closes the open connection (C13)', async (command) => {
    setupPanel(full());
    connect(ID);
    await run(command, command === 'removeHost' ? servers()[0] : accounts()[0], 'Remove');
    expect(panel.asked).toHaveLength(1);
    expect(panel.asked[0]).toContain('The open connection will be closed.');
    expect(ConnectionManager.getInstance().disconnect).toHaveBeenCalledWith(ID);
  });

  it.each(['removeHost', 'deleteCredential'])('%s stops a reconnecting session (C13)', async (command) => {
    setupPanel(full());
    const manager = ConnectionManager.getInstance();
    jest.spyOn(manager, 'isReconnecting').mockImplementation((id) => id === ID);
    const stop = jest.spyOn(manager, 'stopReconnect').mockImplementation(() => undefined as never);
    await run(command, command === 'removeHost' ? servers()[0] : accounts()[0], 'Remove');
    expect(stop).toHaveBeenCalledWith(ID);
  });

  it('Remove User deletes every credential of the account (C6)', async () => {
    const setup = full();
    setup.credentials[ID].push(password({ id: 'c2' }) as never);
    setupPanel({ ...setup, secrets: { [secret(ID)]: 'pw', [secret(ID, 'c2')]: 'pw2' } });
    await run('deleteCredential', accounts()[0], 'Remove');
    expect(panel.secrets.size).toBe(0);
    expect(saved()).toEqual([endpoint()]);
  });

  describe('the password of a proxy', () => {
    const proxyUrl = 'socks5://me@proxy:1080';
    const start = (...hosts: unknown[]) => setupPanel({ hosts, secrets: { 'sshLite:socks5://me@proxy:1080:proxy': 'secret' } });
    const row = (name: string) => servers().find((s) => s.primaryHost.name === name);
    const kept = () => panel.secrets.size === 1;

    it('goes with the last server that uses the proxy, and stays while another one does', async () => {
      start(root({ proxyUrl }), root({ name: 'Two', host: 'two', proxyUrl }));
      await run('removeHost', row('Two'), 'Remove');
      expect(kept()).toBe(true);
      await run('removeHost', row('Box'), 'Remove');
      expect(kept()).toBe(false);
    });

    it('goes with the last user, but stays while the server is listed', async () => {
      start(endpoint({ proxyUrl }), root({ proxyUrl }));
      await run('deleteCredential', accounts()[0], 'Remove');
      expect(kept()).toBe(true);
      start(root({ proxyUrl }));
      await run('deleteCredential', accounts()[0], 'Remove');
      expect(kept()).toBe(false);
    });

    it('goes when the last server that uses the proxy gets another route', async () => {
      start(root({ proxyUrl }), root({ name: 'Two', host: 'two', proxyUrl }));
      await run('setConnectionRoute', row('Two'), 'Directly');
      expect(kept()).toBe(true);
      await run('setConnectionRoute', row('Box'), 'Through a proxy', 'http://new:pw@proxy:3128');
      expect([...panel.secrets]).toEqual([['sshLite:http://new@proxy:3128:proxy', 'pw']]);
    });

    it('stays when only the address of the server changes', async () => {
      start(root({ proxyUrl }));
      await run('editHost', row('Box'), 'SSH', '<enter>', 'new', '<enter>', '<enter>', undefined);
      expect(saved()[0].host).toBe('new');
      expect(kept()).toBe(true);
    });
  });
});

describe('Clear Saved Credentials', () => {
  it('removes only the secrets (C11)', async () => {
    setupPanel({
      hosts: [root({ privateKeyPath: '/keys/old' }), root({ username: 'joe' }), root({ username: 'ann' })],
      credentials: { [ID]: [key()], 'box:22:joe': [password({ pinnedFolders: [logs] })], 'box:22:ann': [password({ id: 'a' })] },
      secrets: { [secret(ID, 'k1')]: 'phrase', [secret('box:22:joe')]: 'pw', [secret('box:22:ann', 'a')]: 'pw' },
    });
    await run('clearCredentials', servers()[0], 'Clear All');

    expect(panel.asked[0]).toContain('Users, key files and pinned folders stay.');
    expect(panel.secrets.size).toBe(0);
    expect(saved()).toHaveLength(3);
    expect(panel.user.credentialIndex).toEqual({ [ID]: [key()], 'box:22:joe': [password({ pinnedFolders: [logs] })] });
    expect(accounts().map((a) => a.description).pop()).toBe('No password saved');
  });

  it('removes the password of the proxy too, unless another server uses that proxy', async () => {
    const proxyUrl = 'socks5://me@[fd00::1]:1080';
    const proxy = 'sshLite:socks5://me@[fd00::1]:1080:proxy';
    const start = (...others: unknown[]) => setupPanel({
      hosts: [root({ proxyUrl }), root({ username: 'joe', proxyUrl }), ...others],
      secrets: { [proxy]: 'secret' },
    });
    start();
    await run('clearCredentials', servers()[0], 'Clear All');
    expect([...panel.secrets.keys()]).toEqual([]);
    expect(text()).not.toContain('stays');

    start(root({ name: 'Other', host: 'other', proxyUrl }));
    await run('clearCredentials', servers().find((s) => s.label === 'Box'), 'Clear All');
    expect([...panel.secrets.keys()]).toEqual([proxy]);
    expect(text()).toContain('info: The password of socks5://me@[fd00::1]:1080 stays: other servers use this proxy too.');
    expect(text()).not.toContain('secret');

    start(root({ name: 'Bad', host: 'bad', proxyUrl: 'nonsense' }));
    await run('clearCredentials', servers().find((s) => s.label === 'Bad'), 'Clear All');
    expect([...panel.secrets.keys()]).toEqual([proxy]);
  });
});

describe('Workspace settings (C7)', () => {
  it('never copies workspace hosts into the user settings, and tells that the list is the workspace one', async () => {
    setupPanel({ hosts: [root()], workspace: { hosts: [root({ name: 'Team', host: 'team' })] } });
    expect(servers().map((s) => s.label)).toEqual(['Team']);
    await run('addHost', undefined, 'SSH', ' Mine ', ' mine ', '22', 'Directly');

    expect(saved().map((h) => `${h.name} ${h.host}`)).toEqual(['Box box', 'Mine mine']); // and trimmed (C20)
    expect(text()).toContain('shows the host list from this workspace');
  });
});

describe('Copy Host and Refresh Hosts', () => {
  it('copies the host of an account row (C18)', async () => {
    setupPanel({ hosts: [root()] });
    await run('copyHost', accounts()[0]);
    expect(panel.clipboard).toBe('box');
  });

  it('reads the SSH config again (C21)', async () => {
    setupPanel({ sshConfig: 'Host one\n' });
    const sameTime = new Date(2026, 0, 1); // the cache compares only the modification time
    fs.utimesSync(sshConfigFile, sameTime, sameTime);
    expect(servers().map((s) => s.label)).toEqual(['one']);
    fs.writeFileSync(sshConfigFile, 'Host two\n');
    fs.utimesSync(sshConfigFile, sameTime, sameTime);
    await run('refreshHosts');
    expect(servers().map((s) => s.label)).toEqual(['two']);
  });
});

describe('Sudo Mode', () => {
  const wrong = () => new Error('Sudo authentication failed: incorrect password');

  it('works for the connected account of a server that has an endpoint record (R5)', async () => {
    setupPanel({ hosts: [endpoint(), root({ username: 'joe' }), root()] });
    const connection = connect(ID);
    await run('enableSudoMode', servers()[0], 'pw');
    expect(connection.sudoExec).toHaveBeenCalledTimes(1);
    expect(connection.enableSudoMode).toHaveBeenCalledWith('pw');

    connection.sudoMode = true;
    await run('disableSudoMode', servers()[0]);
    expect(connection.disableSudoMode).toHaveBeenCalled();
  });

  it('asks which account when two are connected (R5)', async () => {
    setupPanel({ hosts: [root(), root({ username: 'joe' })] });
    const first = connect(ID);
    const second = connect('box:22:joe');
    await run('enableSudoMode', servers()[0], 'joe', 'pw');
    expect(first.enableSudoMode).not.toHaveBeenCalled();
    expect(second.enableSudoMode).toHaveBeenCalledWith('pw');
  });

  it('gives one more try after a wrong password, then stays off (M9)', async () => {
    setupPanel({ hosts: [root()] });
    const connection = connect(ID, { sudoExec: jest.fn().mockRejectedValue(wrong()) });
    await run('enableSudoMode', servers()[0], 'bad', 'bad too', 'never asked');

    expect(connection.sudoExec.mock.calls.map((c: unknown[]) => c[1])).toEqual(['bad', 'bad too']);
    expect(connection.enableSudoMode).not.toHaveBeenCalled();
    expect(text()).toContain('Wrong sudo password for root@Box');
    expect(text()).toContain('Sudo Mode is still off');
    expect(text()).not.toContain('bad');
  });

  it('does not ask again when the user may not use sudo at all (M9)', async () => {
    setupPanel({ hosts: [root()] });
    const connection = connect(ID, { sudoExec: jest.fn().mockRejectedValue(new Error('User is not in the sudoers file')) });
    await run('enableSudoMode', servers()[0], 'pw', 'pw');
    expect(connection.sudoExec).toHaveBeenCalledTimes(1);
    expect(text()).toContain('User is not in the sudoers file');
  });
});

describe('Expand and collapse buttons (R10)', () => {
  it.each(['collapseAll', 'expandFirstLevel'])('%s collapses each SSH Lite tree, not the focused list', async (command) => {
    setupPanel();
    const executed = vscode.commands.executeCommand as jest.Mock;
    executed.mockClear();
    await run(command);
    const commands = executed.mock.calls.map((c) => c[0]);
    expect(commands).not.toContain('list.collapseAll');
    for (const view of ['hosts', 'fileExplorer', 'activity', 'portForwards']) {
      expect(commands).toContain(`workbench.actions.treeView.sshLite.${view}.collapseAll`);
    }
  });
});

describe('Import Connections', () => {
  const importFile = async (payload: unknown, encode = (json: string) => Buffer.from(json, 'utf8')): Promise<void> => {
    const window = vscode.window as any;
    window.showOpenDialog = async () => [vscode.Uri.file('/x/hosts.json')];
    (vscode.workspace.fs as any).readFile = async () => encode(JSON.stringify(payload));
    await run('importConnections');
  };
  const file = (hosts: unknown[], credentials: unknown = {}) => ({ schema: 'sshlite-connections', version: 1, hosts, credentials });
  const good = { name: 'Good', host: 'good', port: 2222, username: 'u' };

  it('skips and names every bad row, and imports the good ones (S11)', async () => {
    setupPanel();
    await importFile(
      file(
        [
          { ...good, name: 5 },
          { ...good, name: 'Text port', port: '22' },
          { ...good, name: 'Far port', port: 70000 },
          { ...good, name: 'No host', host: '' },
          { ...good, name: 'Odd type', connectionType: 'telnet' },
          { ...good, name: 'Odd key', privateKeyPath: 7 },
          { name: 'No user', host: 'x', port: 22 },
          null,
          good,
        ],
        {
          'good:2222:u': [password(), { id: 'bad', label: 'x', type: 'token' }],
          'odd:22:u': 'text',
          'nonsense': [password()],
        }
      )
    );

    expect(saved().map((h) => h.name)).toEqual(['Good']);
    expect(panel.user.credentialIndex).toEqual({ 'good:2222:u': [expect.objectContaining({ label: 'Default' })] });
    const warning = panel.messages.find((m) => m.startsWith('warning'))!;
    for (const part of ['connection 1 needs a name', '"Text port" has a wrong port', '"Far port" has a wrong port',
      '"No host" needs a host', '"Odd type" has an unknown connection type', '"Odd key" has a wrong value for privateKeyPath',
      '"No user" needs a username', 'connection 8 is not a connection']) {
      expect(warning).toContain(part);
    }
  });

  it('imports nothing and says why when every row is bad (S11)', async () => {
    setupPanel({ hosts: [root()] });
    await importFile(file([{ ...good, port: 0 }]));
    expect(text()).toContain('imported nothing from hosts.json: connection 1 "Good" has a wrong port');
    expect(text()).not.toContain('imported connections');
    expect(saved()).toEqual([root()]);
  });

  it('imports a server that has no account yet (S5)', async () => {
    setupPanel();
    await importFile(file([endpoint({ username: undefined })]));
    expect(saved()).toEqual([expect.objectContaining({ host: 'box', username: '', isEndpoint: true })]);
  });

  it.each([
    ['UTF-8 with a byte order mark', (json: string) => Buffer.from('\ufeff' + json, 'utf8')],
    ['UTF-16 little endian', (json: string) => Buffer.from('\ufeff' + json, 'utf16le')],
    ['UTF-16 big endian', (json: string) => Buffer.from('\ufeff' + json, 'utf16le').swap16()],
  ])('reads a file saved as %s (S14)', async (_name, encode) => {
    setupPanel();
    await importFile(file([good]), encode);
    expect(saved()).toHaveLength(1);
  });
});

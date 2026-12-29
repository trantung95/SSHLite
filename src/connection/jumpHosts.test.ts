/** Jump hosts, against SSH servers inside this test that lead to each other. */
import { clearSshFolder, sshFolder } from '../__mocks__/testHome';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { passwordOnly, startTestServer, stopTestServers, useMemory, type TestServer } from '../__mocks__/testSshServer';
import { newKeyPair } from '../__mocks__/testHelpers';
import { setMockConfig, window } from '../__mocks__/vscode';
import { HostService } from '../services/HostService';
import { ConnectionState, type IHostConfig } from '../types';
import { buildHostId } from '../utils/hostId';
import { ConnectionManager } from './ConnectionManager';
import { checkJumpHosts, parseJumpHost, resolveJumpHost, serversJumpingThrough } from './jumpHosts';
import { isPermanentRouteError, isRouteError } from './routeErrors';
import { SSHConnection } from './SSHConnection';

let memory: ReturnType<typeof useMemory>;
const open: SSHConnection[] = [];

beforeEach(() => {
  memory = useMemory();
  (HostService as any)._instance = undefined;
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.disconnect()));
  stopTestServers();
  clearSshFolder();
});

const host = (more: Partial<IHostConfig> = {}): IHostConfig => {
  const h = { name: 'target', host: 'inner', port: 22, username: 'u', source: 'saved' as const, ...more };
  return { ...h, id: buildHostId(h) };
};
const saved = (...hosts: Partial<IHostConfig>[]): void => setMockConfig('sshLite.hosts', hosts);
const connection = (h: IHostConfig): SSHConnection => {
  const c = new SSHConnection(h);
  open.push(c);
  return c;
};
const login = async (h: IHostConfig): Promise<SSHConnection> => {
  const c = connection(h);
  await c.connect();
  return c;
};
const failure = (h: IHostConfig): Promise<Error> => connection(h).connect().then(() => { throw new Error('connected'); }, (e) => e);
/** Until the servers have seen the connections close. */
const settle = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !check(); i++) { await new Promise((r) => setTimeout(r, 20)); }
  expect(check()).toBe(true);
};
/** Answers password boxes by the title or prompt they show. */
const answer = (answers: Record<string, string | undefined | (string | undefined)[]>): string[] => {
  const asked: string[] = [];
  window.showInputBox.mockImplementation(async (o: any) => {
    const text = `${o.title ?? ''} ${o.prompt}`;
    asked.push(text);
    const key = Object.keys(answers).find((k) => text.includes(k));
    if (!key) { throw new Error(`Unexpected question: ${text}`); }
    const value = answers[key];
    return Array.isArray(value) ? value.shift() : value;
  });
  return asked;
};

describe('reading a jump host', () => {
  it.each([
    ['bastion', { host: 'bastion' }],
    ['me@bastion:2222', { username: 'me', host: 'bastion', port: 2222 }],
    ['ssh://me@bastion:2222/', { username: 'me', host: 'bastion', port: 2222 }],
    ['me@corp@bastion', { username: 'me@corp', host: 'bastion' }],
    ['[::1]:2222', { host: '::1', port: 2222 }],
    ['me@[fe80::1]', { username: 'me', host: 'fe80::1' }],
    ['fe80::1', { host: 'fe80::1' }],
  ])('%s', (text, expected) => expect(parseJumpHost(text)).toEqual(expected));

  it.each(['@bastion', 'bastion:', 'bastion:0', 'bastion:70000', 'a b', 'me@', '[::1', 'http://x/y'])('refuses %s', (text) => {
    expect(() => parseJumpHost(text)).toThrow('is not a jump host SSH Lite can use');
  });
});

describe('finding a jump host by name', () => {
  const via = (proxyJump: string) => resolveJumpHost(host({ proxyJump }));

  it('takes the user of the target for a typed address', () => {
    expect(via('10.0.0.1:2222')).toMatchObject({ host: '10.0.0.1', port: 2222, username: 'u', id: '10.0.0.1:2222:u' });
  });

  it('takes address, user, key and passwords of a saved host', () => {
    saved({ name: 'bastion', host: '10.0.0.1', port: 2222, username: 'me', privateKeyPath: '/key' });
    expect(via('bastion')).toMatchObject({
      host: '10.0.0.1', port: 2222, username: 'me', privateKeyPath: '/key', id: '10.0.0.1:2222:me' });
    expect(via('other@bastion:23')).toMatchObject({
      host: '10.0.0.1', port: 23, username: 'other', privateKeyPath: '/key', id: '10.0.0.1:23:other' });
    expect(via('me@10.0.0.1:2222').privateKeyPath).toBe('/key');
  });

  it('servers that go too are not named as going through', () => {
    saved(host({ name: 'gate', host: 'g' }), host({ name: 'one', host: '1', proxyJump: 'gate' }), host({ name: 'two', host: '2', proxyJump: 'gate' }));
    expect(serversJumpingThrough(new Set(['g:22:u']))).toEqual(['one', 'two']);
    expect(serversJumpingThrough(new Set(['g:22:u', buildHostId(host({ host: '1', proxyJump: 'gate' }))]))).toEqual(['two']);
  });

  it('takes the key of a saved host that is reached through the same jump host', () => {
    saved({ name: 'second', host: '10.0.0.2', port: 22, username: 'me', proxyJump: 'a@first', privateKeyPath: '/key' });
    expect(via('a@first,me@10.0.0.2').privateKeyPath).toBe('/key');
    expect(via('me@10.0.0.2').privateKeyPath).toBeUndefined();
  });

  it('prefers the account with the user of the target, and does not use FTP servers', () => {
    saved(
      { name: 'files', host: 'f', port: 21, username: 'x', connectionType: 'ftp' },
      { name: 'bastion', host: 'b', port: 22, username: 'a' },
      { name: 'bastion', host: 'b', port: 22, username: 'u' });
    expect(via('bastion').id).toBe('b:22:u');
    expect(via('files').host).toBe('files');
  });

  it('uses the SSH config file, also for a name that only a pattern covers', () => {
    fs.mkdirSync(sshFolder, { recursive: true });
    fs.writeFileSync(path.join(sshFolder, 'config'),
      'Host gate\n  HostName 10.1.1.1\n  User jump\n  Port 2200\nHost *.lan\n  User lan\n  IdentityFile /lan\n  ProxyJump gate\n');
    expect(via('gate').id).toBe('10.1.1.1:2200:jump');
    const hop = via('web.lan');
    expect(hop).toMatchObject({ host: 'web.lan', username: 'lan', privateKeyPath: '/lan', proxyJump: 'gate' });
  });

  it('logs in as the user of this computer when a server of the SSH config file names no user for it', () => {
    fs.mkdirSync(sshFolder, { recursive: true });
    fs.writeFileSync(path.join(sshFolder, 'config'),
      'Host web\n  User deploy\n  Port 2022\n  ProxyJump bastion.example.com,%r@gw-%h:%p\nHost gate\n  User jump\nHost db\n  User deploy\n  ProxyJump gate\n');
    const own = os.userInfo().username;
    const [web, db] = ['web', 'db'].map((name) => HostService.getInstance().getAllHosts().find((h) => h.name === name)!);
    const last = resolveJumpHost(web);
    expect(last).toMatchObject({ host: 'gw-web', port: 2022, username: 'deploy', proxyJump: 'bastion.example.com' });
    expect(resolveJumpHost(last)).toMatchObject({ host: 'bastion.example.com', username: own });
    expect(resolveJumpHost(db)).toMatchObject({ host: 'gate', username: 'jump' });
  });

  it('logs in to every jump host of a list without a user as the user of the target', () => {
    const all = (h: IHostConfig): string[] => (h.proxyJump ? [...all(resolveJumpHost(h)), h.username] : [h.username]);
    const users = (proxyJump: string, more = {}): string[] => all(host({ username: 'deploy', proxyJump, ...more }));
    expect(users('b1')).toEqual(['deploy', 'deploy']);
    expect(users('b1,admin@b2')).toEqual(['deploy', 'admin', 'deploy']);
    expect(users('b1,admin@b2,b3,root@b4')).toEqual(['deploy', 'admin', 'deploy', 'root', 'deploy']);
    // A jump host with a route of its own is a target itself: that route means its own user, as when it is opened alone
    saved({ name: 'inner', host: 'inner', port: 22, username: 'op', proxyJump: 'b1' });
    expect(users('inner')).toEqual(['op', 'op', 'deploy']);
    const own = os.userInfo().username;
    expect(users('b1,admin@b2,b3', { source: 'ssh-config' })).toEqual([own, 'admin', own, 'deploy']);
  });

  it('goes through the hosts in front of it instead of its own route, and then does not use its password', () => {
    saved({ name: 'b', host: '10.0.0.2', port: 22, username: 'me', proxyJump: 'c' }, { name: 'd', host: '10.0.0.4', port: 22, username: 'me' });
    expect(via('b')).toMatchObject({ proxyJump: 'c', id: buildHostId({ host: '10.0.0.2', port: 22, username: 'me', proxyJump: 'c' }) });
    const other = buildHostId({ host: '10.0.0.2', port: 22, username: 'me', proxyJump: 'a' });
    expect(via('a,b')).toMatchObject({ proxyJump: 'a', id: other });
    expect(via('a,d').id).toBe(buildHostId({ host: '10.0.0.4', port: 22, username: 'me', proxyJump: 'a' }));
  });

  it('reports a loop, too many jump hosts, and a list without a name', () => {
    saved({ name: 'a', host: 'a', port: 22, username: 'u', proxyJump: 'b' }, { name: 'b', host: 'b', port: 22, username: 'u', proxyJump: 'a' });
    expect(() => checkJumpHosts(host({ proxyJump: 'a' }))).toThrow(/The jump hosts of target lead back to /);
    expect(() => checkJumpHosts(host({ host: 'x', proxyJump: 'x' }))).not.toThrow(); // another server with the same name
    expect(() => checkJumpHosts(host({ proxyJump: Array.from({ length: 11 }, (_, i) => `h${i}`).join(',') }))).toThrow('more than 10 jump hosts');
    expect(() => checkJumpHosts(host({ proxyJump: ',' }))).toThrow('names no jump host');
  });
});

describe('connecting', () => {
  let target: TestServer;
  let bastion: TestServer;
  let jump: string;
  beforeEach(async () => {
    target = await startTestServer({ auth: passwordOnly('t') });
    bastion = await startTestServer({ auth: passwordOnly('b'), leadsTo: { 'inner:22': target.port, 'other:22': target.port } });
    jump = `127.0.0.1:${bastion.port}`;
  });

  it('logs in to the jump host, then to the server, and runs nothing on the jump host', async () => {
    const asked = answer({ '(jump host)': 'b', 'u@inner': 't' });
    const c = await login(host({ proxyJump: jump }));
    expect(asked).toEqual([expect.stringContaining('u@127.0.0.1 (jump host)'), expect.stringContaining(`u@inner via ${jump}`)]);
    await c.exec('hello');
    expect(target.requests).toContain('hello');
    expect(bastion.requests).toEqual(['to inner:22']);
    // Each password is saved for its own server, each host key too
    const own = buildHostId(host({ proxyJump: jump }));
    expect(await memory.creds.get(`127.0.0.1:${bastion.port}:u`, 'password')).toBe('b');
    expect(await memory.creds.get(own, 'password')).toBe('t');
    expect(Object.keys(memory.state.get('sshLite.knownHosts')).sort()).toEqual([`127.0.0.1:${bastion.port}`, own.replace(/:u$/, '')].sort());

    await c.disconnect();
    await settle(() => bastion.clients.size === 0 && target.clients.size === 0);
  });

  it('shares the jump host, asks once when two connect at the same moment, and closes it with the last', async () => {
    const asked = answer({ '(jump host)': 'b', 'u@': 't' });
    const [a, b] = await Promise.all([login(host({ proxyJump: jump })), login(host({ host: 'other', proxyJump: jump }))]);
    expect(asked.filter((q) => q.includes('(jump host)'))).toHaveLength(1);
    expect(bastion.logins).toBe(1);
    await a.disconnect();
    await settle(() => target.clients.size === 1);
    expect(bastion.clients.size).toBe(1);
    expect(b.state).toBe(ConnectionState.Connected);
    await b.disconnect();
    await settle(() => bastion.clients.size === 0);
  });

  it('goes through several jump hosts', async () => {
    const second = await startTestServer({ auth: passwordOnly('s'), leadsTo: { 'inner:22': target.port } });
    const first = await startTestServer({ auth: passwordOnly('f'), leadsTo: { 'second:22': second.port } });
    answer({ 'u@127.0.0.1 (jump host)': 'f', 'u@second': 's', 'u@inner': 't' });
    const c = await login(host({ proxyJump: `127.0.0.1:${first.port},second` }));
    expect([...first.requests, ...second.requests]).toEqual(['to second:22', 'to inner:22']);
    await c.disconnect();
    await settle(() => first.clients.size + second.clients.size + target.clients.size === 0);
  });

  it('never sends the saved password of a server to another one with the same address behind a jump host', async () => {
    const passwords: string[] = [];
    const impostor = await startTestServer({ auth: (ctx) => {
      if (ctx.method === 'password') { passwords.push(ctx.password); }
      return passwordOnly('s')(ctx);
    }, leadsTo: { 'inner:22': target.port } });
    const first = await startTestServer({ auth: passwordOnly('f'), leadsTo: { '127.0.0.1:2299': impostor.port } });
    saved({ name: 'second', host: '127.0.0.1', port: 2299, username: 'u' });
    await memory.creds.save('127.0.0.1:2299:u', 'password', 'secret of the direct one');
    const asked = answer({ [`u@127.0.0.1 via`]: 's', 'u@127.0.0.1 (jump host)': 'f', 'u@inner': 't' });
    const h = host({ proxyJump: `127.0.0.1:${first.port},second` });
    await (await login(h)).disconnect();
    expect(passwords).toEqual(['s']);
    expect(asked).toHaveLength(3);
    await login(h);
    expect(asked).toHaveLength(3); // asked once
    expect(await memory.creds.get('127.0.0.1:2299:u', 'password')).toBe('secret of the direct one');
  });

  it('names the jump host when its password is wrong, and keeps the password of the server', async () => {
    saved({ name: 'gate', host: '127.0.0.1', port: bastion.port, username: 'u' });
    const h = host({ proxyJump: 'gate' });
    await memory.creds.save(h.id, 'password', 't');
    await memory.creds.save(`127.0.0.1:${bastion.port}:u`, 'password', 'wrong');
    const error = await failure(h);
    expect(error.message).toMatch(/^Jump host gate: .*authentication/i);
    expect(isRouteError(error) && isPermanentRouteError(error)).toBe(true);
    expect(await memory.creds.get(h.id, 'password')).toBe('t');
    expect(await memory.creds.get(`127.0.0.1:${bastion.port}:u`, 'password')).toBeUndefined();
    await settle(() => bastion.clients.size === 0);
  });

  it('closes the jump host when the server refuses the login', async () => {
    answer({ '(jump host)': 'b', 'u@inner': 'wrong' });
    const error = await failure(host({ proxyJump: jump }));
    expect(isRouteError(error)).toBe(false);
    expect(error.message).toContain('Authentication failed');
    expect(await memory.creds.get(`127.0.0.1:${bastion.port}:u`, 'password')).toBe('b');
    await settle(() => bastion.clients.size === 0 && target.clients.size === 0);
  });

  it.each([
    ['closed', 'does not allow connections to other servers (administratively prohibited)', true],
    ['unreachable', 'inner:22 cannot be reached from there (Connection refused)', false],
  ])('says why the jump host does not lead there: %s', async (kind, message, permanent) => {
    const gate = await startTestServer({ leadsTo: kind === 'closed' ? {} : { 'inner:22': 'unreachable' } });
    answer({ 'u@': 'x' });
    const error = await failure(host({ proxyJump: `127.0.0.1:${gate.port}` }));
    expect(error.message).toContain(message);
    expect(isPermanentRouteError(error)).toBe(permanent);
    await settle(() => gate.clients.size === 0);
  });

  it('gives up on a jump host that does not answer, but not while the user is asked something', async () => {
    setMockConfig('sshLite.connectionTimeout', 400);
    const gate = await startTestServer({ auth: passwordOnly('b'), leadsTo: { 'inner:22': 'silent' } });
    window.showInputBox.mockImplementation((o: any) => new Promise((r) => setTimeout(() => r(o.prompt.includes('jump host') ? 'b' : 't'), 700)));
    const error = await failure(host({ proxyJump: `127.0.0.1:${gate.port}` }));
    expect(error.message).toContain('no answer from inner:22 within');
    await settle(() => gate.clients.size === 0);
  });

  it('stops when the question of the jump host is closed', async () => {
    answer({ '(jump host)': undefined });
    const error: any = await failure(host({ proxyJump: jump }));
    expect(error.code).toBe('CANCELLED');
    expect(target.logins).toBe(0);
    await settle(() => bastion.clients.size === 0);
  });

  it('closes the question and the jump host when the user disconnects meanwhile', async () => {
    let token: any;
    window.showInputBox.mockImplementation((_o: any, t: any) => new Promise((resolve) => {
      token = t;
      t.onCancellationRequested(() => resolve(undefined));
    }));
    const c = connection(host({ proxyJump: jump }));
    const connecting = c.connect().catch((e) => e);
    await settle(() => !!token);
    await c.disconnect();
    expect((await connecting).code).toBe('CANCELLED');
    expect(token.isCancellationRequested).toBe(true);
    await settle(() => bastion.clients.size === 0);
  });

  it('goes on for one server when the other one is cancelled during the shared login', async () => {
    let give: (value: string) => void = () => undefined;
    window.showInputBox.mockImplementation((o: any) => (o.prompt.includes('(jump host)')
      ? new Promise((resolve) => { give = resolve; }) : Promise.resolve('t')));
    const a = connection(host({ proxyJump: jump }));
    const b = connection(host({ host: 'other', proxyJump: jump }));
    const first = a.connect().catch((e) => e);
    const second = b.connect();
    await settle(() => window.showInputBox.mock.calls.length === 1);
    await a.disconnect();
    expect((await first).code).toBe('CANCELLED');
    give('b');
    await second;
    expect(b.state).toBe(ConnectionState.Connected);
  });

  it('refuses a jump host with a changed key', async () => {
    memory.state.set('sshLite.knownHosts', { [`127.0.0.1:${bastion.port}`]: 'other' });
    window.showWarningMessage.mockResolvedValue('Reject');
    answer({ '(jump host)': 'b' });
    const error = await failure(host({ proxyJump: jump }));
    expect(error.message).toMatch(/^Jump host 127\.0\.0\.1:\d+: .*Host denied/);
    expect(isPermanentRouteError(error)).toBe(true);
    expect(target.requests).toEqual([]);
  });

  it('notices that the server is gone while the jump host only reports the end of its data', async () => {
    answer({ '(jump host)': 'b', 'u@': 't' });
    const c = await login(host({ proxyJump: jump }));
    await new Promise((r) => setTimeout(r, 500)); // nothing on the way any more that would fail and show it
    target.clients.forEach((client) => (client as any)._sock.destroy());
    await settle(() => c.state === ConnectionState.Disconnected && bastion.clients.size === 0);
  });

  it('knows two servers with the same address apart', async () => {
    const otherTarget = await startTestServer({ auth: passwordOnly('t2'), hostKeys: [newKeyPair().private] });
    const otherBastion = await startTestServer({ leadsTo: { 'inner:22': otherTarget.port } });
    answer({ [`via ${jump}`]: 't', 'u@127.0.0.1 (jump host)': 'b', 'u@inner': 't2' });
    const a = await login(host({ proxyJump: jump }));
    const b = await login(host({ proxyJump: `127.0.0.1:${otherBastion.port}` }));
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(await memory.creds.get(a.id, 'password')).toBe('t');
    expect(await memory.creds.get(b.id, 'password')).toBe('t2');
  });

  it('reconnects through a new jump host connection when the old one drops', async () => {
    answer({ '(jump host)': 'b', 'u@': 't' });
    const manager = ConnectionManager.getInstance();
    (manager as any).RECONNECT_INTERVAL_MS = 50;
    const h = host({ proxyJump: jump });
    const first = await manager.connect(h);
    try {
      bastion.clients.forEach((c) => (c as any)._sock.destroy());
      await settle(() => {
        const now = manager.getConnection(h.id);
        return !!now && now !== first && now.state === ConnectionState.Connected;
      });
      expect(bastion.logins).toBe(2);
      expect(bastion.clients.size).toBe(1);
    } finally {
      await manager.disconnect(h.id);
    }
    await settle(() => bastion.clients.size === 0);
  });

  it('stops reconnecting with the reason when the jump host refuses the login', async () => {
    answer({ '(jump host)': 'b', 'u@': 't' });
    const manager = ConnectionManager.getInstance();
    (manager as any).RECONNECT_INTERVAL_MS = 50;
    const h = host({ proxyJump: jump });
    await manager.connect(h);
    const account = `127.0.0.1:${bastion.port}:u`;
    const [{ id }] = memory.creds.listCredentials(account);
    await memory.creds.updateCredentialPassword(account, id, 'wrong');
    bastion.clients.forEach((c) => (c as any)._sock.destroy());
    await settle(() => window.showErrorMessage.mock.calls.length > 0);
    expect(window.showErrorMessage.mock.calls[0][0]).toMatch(/Cannot reconnect to target: Jump host 127\.0\.0\.1:\d+: /);
    expect(await memory.creds.get(account, 'password')).toBe('wrong'); // nobody is there to type it again
    await manager.disconnect(h.id);
  });
});

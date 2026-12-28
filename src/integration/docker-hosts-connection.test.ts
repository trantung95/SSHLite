/**
 * Connecting, disconnecting and running commands against real servers:
 *   2201 (testuser)   - logins, commands, and lost or frozen connections
 *   2204 (pwconnect) - sudo
 *   2207 (testuser)   - FTP logins
 *
 * Needs only the base containers. A small relay inside this test cuts or freezes the
 * link, so other tests that use the shared proxy are not disturbed. The special cases no
 * container offers (one-time codes, one session at a time) are in SSHConnection.login.test.ts.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { AgentProtocol, utils } from 'ssh2';
import * as vscode from 'vscode';
import { setGlobalState, SSHConnection } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { AuthenticationError, ConnectionState, IHostConfig } from '../types';
import { newKeyPair } from '../__mocks__/testHelpers';
import { createMockExtensionContext, resetWindowMocks, setMockConfig } from '../__mocks__/vscode';

const HOST = '127.0.0.1';
const FIX = '/tmp/sshlite-it-hosts-connection';
const input = vscode.window.showInputBox as jest.Mock;
const info = vscode.window.showInformationMessage as jest.Mock;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const failure = (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('should have failed'); }, (e) => e);
const until = async (what: string, check: () => boolean, ms = 15000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) { throw new Error(`Waited too long for: ${what}`); }
    await sleep(50);
  }
};

/** A link to a server that can be cut (connections closed, new ones refused at once) or frozen. */
class Relay {
  private readonly pairs = new Set<[net.Socket, net.Socket]>();
  private down = false;
  accepted = 0;
  port = 0;
  private readonly server = net.createServer((client) => {
    this.accepted++;
    if (this.down) { client.destroy(); return; }
    const remote = net.connect(this.target, HOST);
    const pair: [net.Socket, net.Socket] = [client, remote];
    this.pairs.add(pair);
    client.pipe(remote);
    remote.pipe(client);
    for (const [socket, other] of [pair, [remote, client]]) {
      socket.on('error', () => undefined);
      socket.on('close', () => { other.destroy(); this.pairs.delete(pair); });
    }
  });
  constructor(private readonly target: number) {}
  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, HOST, () => r()));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }
  cut(): void { this.down = true; this.pairs.forEach((p) => p.forEach((s) => s.destroy())); }
  heal(): void { this.down = false; }
  freeze(): void { this.pairs.forEach((p) => p.forEach((s) => { s.unpipe(); s.pause(); })); }
  get open(): number { return this.pairs.size; }
  stop(): void { this.cut(); this.server.close(); }
}

let manager: ConnectionManager;
let creds: CredentialService;
let relays: Relay[];
const relayTo = async (port: number): Promise<Relay> => {
  const relay = await new Relay(port).start();
  relays.push(relay);
  return relay;
};
const account = (port: number, username = 'testuser', extra: Partial<IHostConfig> = {}): IHostConfig =>
  ({ id: `${HOST}:${port}:${username}`, name: `srv${port}`, host: HOST, port, username, source: 'saved', ...extra });
const save = (host: IHostConfig, password: string, label = 'Default'): Promise<SavedCredential> =>
  creds.addCredential(host.id, label, 'password', password);

beforeEach(() => {
  resetWindowMocks();
  info.mockResolvedValue('Yes, Connect');
  relays = [];
  setMockConfig('sshLite.credentialIndex', {});
  setGlobalState({ get: () => ({}), update: async () => undefined, keys: () => [] } as any);
  (CredentialService as any)._instance = undefined;
  creds = CredentialService.getInstance();
  creds.initialize(createMockExtensionContext() as any);
  // The settings mock does not keep what is written to it
  jest.spyOn(creds as any, 'saveCredentialIndex').mockImplementation(async (index: any) => {
    setMockConfig('sshLite.credentialIndex', JSON.parse(JSON.stringify(index)));
  });
  (ConnectionManager as any)._instance = undefined;
  manager = ConnectionManager.getInstance();
});

afterEach(async () => {
  await manager.disconnectAll();
  manager.dispose();
  relays.forEach((r) => r.stop());
});

describe('a rejected login (C4)', () => {
  it.each([
    ['SSH', account(2201), 'testpass'],
    ['FTP', account(2207, 'testuser', { connectionType: 'ftp' }), 'testpass'],
  ])('%s: only the wrong password is forgotten, and the next attempt asks for it', async (_kind, host, right) => {
    const used = await save(host, 'wrong');
    const other = await save(host, 'something else', 'Second');
    await creds.addPinnedFolder(host.id, used.id, 'Logs', '/var/log');

    const error = await failure(manager.connectWithCredential(host, used));
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain('The saved password for');
    expect(creds.listCredentials(host.id).map((c) => c.label)).toEqual(['Default', 'Second']);
    expect(creds.listCredentials(host.id)[0].pinnedFolders).toHaveLength(1);
    expect(await creds.getCredentialSecret(host.id, other.id)).toBe('something else');
    expect(manager.getReconnectingConnections()).toEqual([]); // N3

    input.mockResolvedValue(right);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue('Yes, remember this password');
    await manager.connectWithCredential(host, creds.listCredentials(host.id)[0]);
    expect(input).toHaveBeenCalledTimes(1);
    expect(await creds.getCredentialSecret(host.id, used.id)).toBe(right);
  });
});

it('N1, N7: with a key the server refuses, passphrase and password stay apart', async () => {
  const keyFile = path.join(os.tmpdir(), 'hosts-connection-key');
  fs.writeFileSync(keyFile, newKeyPair({ passphrase: 'key secret' }).private);
  const host = account(2201, 'testuser', { privateKeyPath: keyFile });
  input.mockImplementation(async (o: vscode.InputBoxOptions) => (o.prompt!.startsWith('Passphrase') ? 'key secret' : 'testpass'));
  await manager.connect(host);
  expect(input.mock.calls.map((c) => c[0].prompt)).toEqual([`Passphrase for ${keyFile}`, `Password for testuser@${HOST}`]);
  expect(await creds.get(host.id, 'passphrase')).toBe('key secret');
  expect(await creds.get(host.id, 'password')).toBe('testpass');

  await manager.disconnect(host.id);
  input.mockClear();
  await manager.connect(host);
  expect(input).not.toHaveBeenCalled();
  fs.rmSync(keyFile);
});

it('an SSH agent with more keys than the server allows tries does not block the password', async () => {
  const keys = Array.from({ length: 7 }, () => utils.parseKey(newKeyPair().public));
  const name = `hosts-connection-agent-${process.pid}`;
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
  const agent = net.createServer((socket) => {
    const protocol = new (AgentProtocol as any)(false);
    protocol.on('identities', (request: any) => protocol.getIdentitiesReply(request, keys));
    socket.on('error', () => undefined);
    socket.pipe(protocol).pipe(socket);
  });
  await new Promise<void>((r) => agent.listen(address, () => r()));
  const before = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = address;
  try {
    const host = account(2201);
    input.mockResolvedValue('testpass');
    const conn = await manager.connect(host);
    expect((await conn.exec('echo ok')).trim()).toBe('ok');
    expect(input.mock.calls.map((c) => c[0].prompt)).toEqual([`Password for testuser@${HOST}`]);

    // A wrong password uses a try too: the server then hangs up instead of refusing
    await manager.disconnect(host.id);
    const [saved] = creds.listCredentials(host.id);
    await creds.updateCredentialPassword(host.id, saved.id, 'wrong');
    expect((await failure(manager.connect(host))).message).toContain('The saved password for');
    expect(await creds.getCredentialSecret(host.id, saved.id)).toBeUndefined();
  } finally {
    if (before === undefined) { delete process.env.SSH_AUTH_SOCK; } else { process.env.SSH_AUTH_SOCK = before; }
    agent.close();
  }
});

describe('a saved password', () => {
  it.each([
    ['SSH', account(2201)],
    ['FTP', account(2207, 'testuser', { connectionType: 'ftp' })],
  ])('%s: is used when connecting from the server row, and by the reconnect after it', async (_kind, host) => {
    await save(host, 'testpass');
    const relay = await relayTo(host.port);
    const behindRelay = { ...host, port: relay.port, id: `${HOST}:${relay.port}:testuser` };
    await save(behindRelay, 'testpass');

    const first = await manager.connect(behindRelay);
    relay.cut();
    await first.listFiles('.').catch(() => undefined); // an idle FTP connection notices a loss at its next command
    await until('the loss to be noticed', () => first.state !== ConnectionState.Connected);
    relay.heal();
    await until('the reconnect', () => manager.getConnection(behindRelay.id)?.state === ConnectionState.Connected);
    expect(input).not.toHaveBeenCalled();
  }, 40000);
});

describe('one connection per account', () => {
  it('N4: a double click opens one connection', async () => {
    const relay = await relayTo(2201);
    const host = account(relay.port);
    const credential = await save(host, 'testpass');
    const [a, b, c] = await Promise.all([
      manager.connectWithCredential(host, credential), manager.connect(host), manager.connectWithCredential(host, credential),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(relay.accepted).toBe(1);
  });

  it('N4: Disconnect during the login ends it, and connecting again works', async () => {
    const host = account((await relayTo(2201)).port);
    const credential = await save(host, 'testpass');
    let answer: (v: string) => void = () => undefined;
    info.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const first = failure(manager.connectWithCredential(host, credential));
    await until('the host key question', () => info.mock.calls.length > 0);
    await manager.disconnect(host.id);
    expect(await first).toMatchObject({ code: 'CANCELLED' });

    const again = await manager.connectWithCredential(host, credential);
    answer('Yes, Connect'); // the old question, answered late
    await sleep(300);
    expect(manager.getConnection(host.id)).toBe(again);
    expect((await again.exec('echo ok')).trim()).toBe('ok');
  });
});

describe('lost and frozen connections', () => {
  it('N5: Disconnect from a frozen server takes effect at once and frees the connection', async () => {
    const relay = await relayTo(2201);
    const host = account(relay.port);
    const credential = await save(host, 'testpass');
    const old = await manager.connectWithCredential(host, credential);
    relay.freeze();

    const begin = Date.now();
    await manager.disconnect(host.id);
    expect(Date.now() - begin).toBeLessThan(1000);
    expect(old.state).toBe(ConnectionState.Disconnected);
    expect(manager.getConnection(host.id)).toBeUndefined();

    const fresh = await manager.connectWithCredential(host, credential);
    await sleep(3000); // the old socket is destroyed meanwhile
    expect(manager.getConnection(host.id)).toBe(fresh);
    expect(fresh.state).toBe(ConnectionState.Connected);
    expect(manager.getReconnectingConnections()).toEqual([]);
  });

  it('N3: a lost connection is restored, also when the first attempts fail', async () => {
    const relay = await relayTo(2201);
    const host = account(relay.port);
    const old = await manager.connectWithCredential(host, await save(host, 'testpass'));
    relay.cut();
    await until('two failed attempts', () => relay.accepted >= 3);
    relay.heal();
    await until('the reconnect', () => manager.getConnection(host.id)?.state === ConnectionState.Connected);
    const restored = manager.getConnection(host.id) as SSHConnection;
    expect(restored).not.toBe(old);
    expect((await restored.exec('echo ok')).trim()).toBe('ok');
  }, 40000);

  it('N6: Disconnect during a reconnect attempt is final', async () => {
    const relay = await relayTo(2201);
    const host = account(relay.port);
    await manager.connectWithCredential(host, await save(host, 'testpass'));
    info.mockReturnValue(new Promise(() => undefined)); // holds the attempt at the host key question
    relay.cut();
    relay.heal();
    await until('an attempt', () => info.mock.calls.length >= 2);
    manager.stopReconnect(host.id);
    info.mockResolvedValue('Yes, Connect');
    await sleep(4000);
    expect(manager.getConnection(host.id)).toBeUndefined();
    expect(manager.getReconnectingConnections()).toEqual([]);
    await until('the attempt to be closed', () => relay.open === 0);
  }, 40000);
});

describe('commands', () => {
  it('T3: a command cut off by a lost connection is a failure', async () => {
    const relay = await relayTo(2201);
    const host = account(relay.port);
    const conn = await manager.connectWithCredential(host, await save(host, 'testpass'));
    const plain = failure(conn.exec('echo half; sleep 20'));
    const coded = conn.execWithExitCode('echo half; sleep 20');
    await sleep(1000);
    relay.cut();
    expect((await plain).message).toMatch(/Connection lost to .* before the command finished/);
    expect(await coded).toMatchObject({ code: 255, stdout: 'half\n', stderr: expect.stringContaining('Connection lost') });
  });

  it('T3: a command ended by a signal is still told apart from a lost connection', async () => {
    const host = account(2201);
    const conn = await manager.connectWithCredential(host, await save(host, 'testpass'));
    expect(await conn.execWithExitCode('exec sh -c "kill -9 \\$\\$"')).toMatchObject({ code: 255, stderr: '' });
  });

  it('T6: a command that reads its input ends instead of waiting for ever', async () => {
    const host = account(2201);
    const conn = await manager.connectWithCredential(host, await save(host, 'testpass'));
    expect(await conn.exec('cat; echo done')).toBe('done\n');
    expect(await conn.execWithExitCode('read x || echo none')).toMatchObject({ code: 0, stdout: 'none\n' });
  }, 15000);

  it('M3: a sudo read cut off by a lost connection is not returned as the whole file', async () => {
    const relay = await relayTo(2204);
    const host = account(relay.port, 'pwconnect');
    const conn = await manager.connectWithCredential(host, await save(host, 'pwsecret'));
    try {
      expect(await conn.sudoExec('echo ok', 'pwsecret')).toBe('ok\n');
      const reading = failure(conn.sudoExec(`echo half; touch ${FIX}; sleep 20; echo rest`, 'pwsecret'));
      await sleep(1500);
      relay.cut();
      expect((await reading).message).toContain('Connection lost');
    } finally {
      const direct = account(2204, 'pwconnect');
      const cleaner = await manager.connectWithCredential(direct, await save(direct, 'pwsecret'));
      await cleaner.sudoExec(`rm -f ${FIX}`, 'pwsecret');
    }
  });
});

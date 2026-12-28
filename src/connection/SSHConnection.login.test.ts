/**
 * Login, disconnect and command channels of SSHConnection, with the real ssh2 client against
 * an SSH server inside this test (127.0.0.1). The server can do what the shared containers
 * cannot: ask for one-time codes, allow one session at a time, freeze, and close a command
 * without reporting how it ended.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { AgentProtocol, AuthContext, Connection, KeyboardAuthContext, PasswordAuthContext, Server, ServerChannel, utils } from 'ssh2';
import { hasAgentOrDefaultKey, SSHConnection, setGlobalState } from './SSHConnection';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { AuthenticationError, ConnectionState, IHostConfig } from '../types';
import { newKeyPair } from '../__mocks__/testHelpers';
import { clearMockConfig, createMockExtensionContext, resetAllMocks, resetWindowMocks, setMockConfig, window } from '../__mocks__/vscode';

const newKey = (): { private: string; public: string } => newKeyPair();
const HOST_KEY = newKey().private;
const PASSWORD = 'saved-pw';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const servers: Array<{ close(): void }> = [];
const connections: SSHConnection[] = [];
let creds: CredentialService;

interface ServerOptions {
  auth?: (ctx: AuthContext) => void;
  /** Runs a command; default: exit code 0 at once. */
  exec?: (command: string, channel: ServerChannel) => void;
  maxSessions?: number;
  onClient?: (client: Connection) => void;
}

async function startServer(o: ServerOptions): Promise<number> {
  const server = new Server({ hostKeys: [HOST_KEY] }, (client) => {
    let open = 0;
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => (o.auth ? o.auth(ctx) : ctx.accept()));
    client.on('session', (accept, reject) => {
      if (open >= (o.maxSessions ?? 100)) {
        reject();
        return;
      }
      open++;
      const session = accept();
      session.on('close', () => { open--; });
      session.on('exec', (acceptExec, _reject, info) => {
        const channel = acceptExec();
        if (o.exec) {
          o.exec(info.command, channel);
        } else {
          channel.exit(0);
          channel.end();
        }
      });
      session.on('sftp', (acceptSftp) => { acceptSftp(); });
    });
    o.onClient?.(client);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return (server.address() as net.AddressInfo).port;
}

function connectionTo(port: number, credential?: SavedCredential, extra: Partial<IHostConfig> = {}): SSHConnection {
  const id = `127.0.0.1:${port}:u`;
  const conn = new SSHConnection({ id, name: 'srv', host: '127.0.0.1', port, username: 'u', source: 'saved', ...extra }, credential);
  connections.push(conn);
  return conn;
}

const savedPassword = (port: number, password = PASSWORD): Promise<SavedCredential> =>
  creds.addCredential(`127.0.0.1:${port}:u`, 'Default', 'password', password);
const secretOf = (port: number, c: SavedCredential): Promise<string | undefined> =>
  creds.getCredentialSecret(`127.0.0.1:${port}:u`, c.id);
const failure = (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('should have failed'); }, (e) => e);
const prompts = (): string[] => window.showInputBox.mock.calls.map((c: any[]) => c[0].prompt);

/** Accepts only this password, by the "password" method. */
const passwordOnly = (password: string) => (ctx: AuthContext): void => {
  if (ctx.method === 'password' && (ctx as PasswordAuthContext).password === password) {
    ctx.accept();
  } else {
    ctx.reject(['password']);
  }
};

beforeEach(() => {
  resetAllMocks();
  resetWindowMocks();
  clearMockConfig();
  setMockConfig('sshLite.credentialIndex', {});
  setMockConfig('sshLite.connectionTimeout', 5000);
  window.showInformationMessage.mockResolvedValue('Yes, Connect');
  setGlobalState({ get: () => ({}), update: async () => undefined, keys: () => [] } as any);
  (CredentialService as any)._instance = undefined;
  creds = CredentialService.getInstance();
  creds.initialize(createMockExtensionContext() as any);
  // The settings mock does not keep what is written to it
  jest.spyOn(creds as any, 'saveCredentialIndex').mockImplementation(async (index: any) => {
    setMockConfig('sshLite.credentialIndex', JSON.parse(JSON.stringify(index)));
  });
});

afterEach(async () => {
  for (const c of connections.splice(0)) { await c.disconnect(); }
  for (const s of servers.splice(0)) { s.close(); }
});

describe('C4: a rejected login', () => {
  it('forgets only the rejected password and says so', async () => {
    const port = await startServer({ auth: passwordOnly('right') });
    const used = await savedPassword(port, 'wrong');
    const other = await savedPassword(port, 'other');
    const error = await failure(connectionTo(port, used).connect());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain('All configured authentication methods failed');
    expect(error.message).toContain('The saved password for u@127.0.0.1 was removed');
    expect(creds.listCredentials(`127.0.0.1:${port}:u`)).toHaveLength(2);
    expect(await secretOf(port, used)).toBeUndefined();
    expect(await secretOf(port, other)).toBe('other');
  });

  it('keeps the password in a background reconnect', async () => {
    const port = await startServer({ auth: passwordOnly('right') });
    const used = await savedPassword(port, 'wrong');
    const conn = connectionTo(port, used);
    conn.keepSavedPassword = true;
    expect(await failure(conn.connect())).toBeInstanceOf(AuthenticationError);
    expect(await secretOf(port, used)).toBe('wrong');
  });

  it('is not assumed when the server hangs up during the login', async () => {
    const port = await startServer({ auth: () => undefined, onClient: (c) => c.on('authentication', () => c.end()) });
    const used = await savedPassword(port);
    const error = await failure(connectionTo(port, used).connect());
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain('closed the connection before the login was finished');
    expect(await secretOf(port, used)).toBe(PASSWORD);
  });
});

describe('N8: questions of the server', () => {
  const asks = (rounds: Array<Array<{ prompt: string; echo: boolean }>>, answers: string[], got: string[][]) => (ctx: AuthContext): void => {
    if (ctx.method !== 'keyboard-interactive') {
      ctx.reject(['keyboard-interactive']);
      return;
    }
    const round = (i: number): void => (ctx as KeyboardAuthContext).prompt(rounds[i], 'Login', 'Two steps', (a) => {
      got.push(a);
      if (i + 1 < rounds.length) {
        round(i + 1);
      } else if (got.flat().join() === answers.join()) {
        ctx.accept();
      } else {
        ctx.reject(['keyboard-interactive']);
      }
    });
    round(0);
  };
  const PASS = { prompt: 'Password: ', echo: false };
  const CODE = { prompt: 'Verification code: ', echo: false };

  it.each(['Password: ', "u@srv's password: ", 'Passwort: ', 'Kennwort: ', 'Mot de passe : ', '密码：'])('answers "%s" with the saved password', async (prompt) => {
    const got: string[][] = [];
    const port = await startServer({ auth: asks([[{ prompt, echo: false }]], [PASSWORD], got) });
    await connectionTo(port, await savedPassword(port)).connect();
    expect(got).toEqual([[PASSWORD]]);
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it('asks the user for the code and shows the text of the server', async () => {
    const got: string[][] = [];
    const port = await startServer({ auth: asks([[PASS], [CODE]], [PASSWORD, '123456'], got) });
    window.showInputBox.mockResolvedValue('123456');
    await connectionTo(port, await savedPassword(port)).connect();
    expect(got).toEqual([[PASSWORD], ['123456']]);
    expect(window.showInputBox).toHaveBeenCalledTimes(1);
    expect(window.showInputBox.mock.calls[0][0]).toMatchObject({
      title: 'Log in to u@127.0.0.1', prompt: 'Two steps Verification code:', password: true,
    });
  });

  it('never sends the saved password as a code, and a wrong code does not cost the password', async () => {
    const got: string[][] = [];
    const port = await startServer({ auth: asks([[PASS], [CODE]], [PASSWORD, '123456'], got) });
    window.showInputBox.mockResolvedValue('000000');
    const used = await savedPassword(port);
    expect(await failure(connectionTo(port, used).connect())).toBeInstanceOf(AuthenticationError);
    expect(got).toEqual([[PASSWORD], ['000000']]);
    expect(await secretOf(port, used)).toBe(PASSWORD);
  });

  it('asks for the password again when the server repeats the question', async () => {
    const got: string[][] = [];
    const port = await startServer({ auth: asks([[PASS], [PASS]], [PASSWORD, 'typed'], got) });
    window.showInputBox.mockResolvedValue('typed');
    await connectionTo(port, await savedPassword(port)).connect();
    expect(got).toEqual([[PASSWORD], ['typed']]);
  });

  it('Escape ends the login without an error state left behind', async () => {
    const got: string[][] = [];
    const port = await startServer({ auth: asks([[CODE]], ['1'], got) });
    const used = await savedPassword(port);
    const conn = connectionTo(port, used);
    expect(await failure(conn.connect())).toMatchObject({ code: 'CANCELLED' });
    expect(got).toEqual([]);
    expect(conn.client).toBeNull();
    expect(await secretOf(port, used)).toBe(PASSWORD);
  });
});

describe('N10: the time limit', () => {
  it('does not run while the host key question is open', async () => {
    setMockConfig('sshLite.connectionTimeout', 400);
    window.showInformationMessage.mockImplementation(async () => { await sleep(900); return 'Yes, Connect'; });
    const port = await startServer({ auth: passwordOnly(PASSWORD) });
    const conn = connectionTo(port, await savedPassword(port));
    await conn.connect();
    expect(conn.state).toBe(ConnectionState.Connected);
  });

  it('still ends a login to a server that does not answer', async () => {
    setMockConfig('sshLite.connectionTimeout', 300);
    const silent = net.createServer((s) => { s.resume(); });
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    servers.push(silent);
    const port = (silent.address() as net.AddressInfo).port;
    const error = await failure(connectionTo(port, await savedPassword(port)).connect());
    expect(error.message).toContain('Connection timeout after 300ms');
  });
});

describe('N7: a login without a saved password', () => {
  let keyDir: string;
  let keyFile: string;
  const key = newKey();
  beforeAll(() => {
    keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-key-'));
    keyFile = path.join(keyDir, 'id_test');
    fs.writeFileSync(keyFile, key.private);
  });
  afterAll(() => fs.rmSync(keyDir, { recursive: true, force: true }));

  it('asks nothing when the key is accepted', async () => {
    const port = await startServer({ auth: (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey', 'password'])) });
    await connectionTo(port, undefined, { privateKeyPath: keyFile }).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it('asks for the password once the key was refused, and saves it because it worked', async () => {
    const port = await startServer({ auth: passwordOnly('typed') });
    window.showInputBox.mockResolvedValue('typed');
    const conn = connectionTo(port, undefined, { privateKeyPath: keyFile });
    await conn.connect();
    expect(prompts()).toEqual(['Password for u@127.0.0.1']);
    expect(await creds.get(conn.id, 'password')).toBe('typed');
    expect(conn.credential?.label).toBe('Default');
  });

  it('does not save a typed password that was refused', async () => {
    const port = await startServer({ auth: passwordOnly('right') });
    window.showInputBox.mockResolvedValue('typed');
    const conn = connectionTo(port, undefined, { privateKeyPath: keyFile });
    expect(await failure(conn.connect())).toBeInstanceOf(AuthenticationError);
    expect(creds.listCredentials(conn.id)).toEqual([]);
  });

  it('goes on when the SSH agent does not answer', async () => {
    const before = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = path.join(keyDir, 'no-such-agent');
    try {
      const port = await startServer({ auth: passwordOnly('typed') });
      window.showInputBox.mockResolvedValue('typed');
      const conn = connectionTo(port);
      await conn.connect();
      expect(conn.state).toBe(ConnectionState.Connected);
    } finally {
      if (before === undefined) { delete process.env.SSH_AUTH_SOCK; } else { process.env.SSH_AUTH_SOCK = before; }
    }
  });
});

describe('N5: Disconnect', () => {
  it('takes effect at once and cuts the socket of a frozen server', async () => {
    const port = await startServer({ auth: passwordOnly(PASSWORD) });
    const conn = connectionTo(port, await savedPassword(port));
    await conn.connect();
    await sleep(200);
    const states: ConnectionState[] = [];
    conn.onStateChange((s) => states.push(s));
    const socket = (conn.client as any)._sock as net.Socket;
    (socket as any)._handle.readStop(); // as if the server no longer answers
    const ended = jest.spyOn(socket, 'end').mockImplementation(() => socket);

    await conn.disconnect();
    expect(conn.state).toBe(ConnectionState.Disconnected);
    expect(ended).toHaveBeenCalled();
    expect(socket.destroyed).toBe(false);
    await sleep(2300);
    expect(socket.destroyed).toBe(true);
    expect(states).toEqual([ConnectionState.Disconnected]);
  });

  it('during a login question cancels the login', async () => {
    window.showInformationMessage.mockReturnValue(new Promise(() => undefined));
    const port = await startServer({ auth: passwordOnly(PASSWORD) });
    const conn = connectionTo(port, await savedPassword(port));
    const attempt = failure(conn.connect());
    await sleep(300);
    await conn.disconnect();
    expect(await attempt).toMatchObject({ code: 'CANCELLED' });
    expect(conn.state).toBe(ConnectionState.Disconnected);
  });
});

describe('command channels', () => {
  it('N11: the first listing works on a server that allows one session at a time', async () => {
    const port = await startServer({
      maxSessions: 1,
      exec: (_command, channel) => { setTimeout(() => { channel.exit(0); channel.end(); }, 300); },
    });
    const conn = connectionTo(port, await savedPassword(port));
    await conn.connect(); // starts the check of the server's tools, which uses the one session
    await sleep(50);
    await expect((conn as any).getSFTP()).resolves.toBeDefined();
  });

  it('T3: a command the server closes without a result is a failure; a signal still counts as killed', async () => {
    const port = await startServer({
      exec: (command, channel) => {
        if (command === 'killed') { channel.exit('KILL' as any); }
        if (command !== 'lost' && command !== 'killed') { channel.exit(0); }
        channel.end();
      },
    });
    const conn = connectionTo(port, await savedPassword(port));
    await conn.connect();
    await conn.exec('fine');
    await expect(conn.exec('lost')).rejects.toThrow('srv closed the command without reporting a result');
    expect(await conn.execWithExitCode('lost')).toMatchObject({ code: 255, stderr: expect.stringContaining('without reporting a result') });
    expect(await conn.execWithExitCode('killed')).toMatchObject({ code: 255, stderr: '' });
    expect((await conn.execWithExitCode('fine')).code).toBe(0);
  });

  it('T3: a server that never reports results still works, but a lost connection is a failure', async () => {
    let client: Connection | undefined;
    const port = await startServer({
      onClient: (c) => { client = c; },
      exec: (command, channel) => {
        channel.write('output');
        if (command === 'cut') { setTimeout(() => (client as any)._sock.destroy(), 50); } else { channel.end(); }
      },
    });
    const conn = connectionTo(port, await savedPassword(port));
    await conn.connect();
    expect(await conn.exec('ls')).toBe('output');
    expect(await conn.execWithExitCode('ls')).toEqual({ stdout: 'output', stderr: '', code: 0 });
    await expect(conn.exec('cut')).rejects.toThrow('Connection lost to srv');
  });

  it('a refused host key fails with a message the reconnect recognizes', async () => {
    window.showInformationMessage.mockResolvedValue('No');
    const port = await startServer({});
    expect((await failure(connectionTo(port, await savedPassword(port)).connect())).message).toMatch(/host denied/i);
  });

  it('T6: a command that reads its input ends', async () => {
    const port = await startServer({
      exec: (command, channel) => {
        const finish = (): void => { channel.exit(0); channel.end(); };
        if (command === 'cat') { channel.on('end', finish).resume(); } else { finish(); }
      },
    });
    const conn = connectionTo(port, await savedPassword(port));
    await conn.connect();
    await expect(conn.exec('cat')).resolves.toBe(''); // without the fix this never ends
  });
});

describe('login order without a chosen credential', () => {
  const sshDir = path.join(os.homedir(), '.ssh');
  const before = process.env.SSH_AUTH_SOCK;
  const encryptedKey = (passphrase: string): { private: string; public: string } =>
    newKeyPair({ passphrase });
  const id = (port: number): string => `127.0.0.1:${port}:u`;

  /** An SSH agent that offers these public keys and cannot sign with them. */
  async function startAgent(publicKeys: string[]): Promise<void> {
    const name = `login-agent-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
    const agent = net.createServer((socket) => {
      const protocol = new (AgentProtocol as any)(false);
      protocol.on('identities', (request: any) => protocol.getIdentitiesReply(request, publicKeys.map((k) => utils.parseKey(k))));
      protocol.on('sign', (request: any) => protocol.failureReply(request));
      socket.on('error', () => undefined);
      socket.pipe(protocol).pipe(socket);
    });
    await new Promise<void>((r) => agent.listen(address, () => r()));
    servers.push(agent);
    process.env.SSH_AUTH_SOCK = address;
  }

  /** What OpenSSH sends once MaxAuthTries is reached. */
  function tooManyFailures(client: any): void {
    const text = Buffer.from('Too many authentication failures');
    const { write } = client._protocol._packetRW;
    const start = write.allocStart;
    const packet: Buffer = write.alloc(1 + 4 + 4 + text.length + 4);
    packet[start] = 1;
    packet.writeUInt32BE(2, start + 1);
    packet.writeUInt32BE(text.length, start + 5);
    text.copy(packet, start + 9);
    packet.writeUInt32BE(0, start + 9 + text.length);
    client._protocol._cipher.encrypt(write.finalize(packet, true));
    client._sock.end();
  }

  interface Login { password?: string; publicKey?: string; methods?: string[]; maxTries?: number }
  /** A server that takes this password or key; the methods that were tried are kept in `tried`. */
  async function loginServer(o: Login): Promise<{ port: number; tried: string[] }> {
    const tried: string[] = [];
    const methods = o.methods ?? ['publickey', 'password'];
    const port = await startServer({
      auth: () => undefined,
      onClient: (client) => {
        let failures = 0;
        client.on('authentication', (ctx) => {
          tried.push(ctx.method === 'password' ? `password:${(ctx as PasswordAuthContext).password}` : ctx.method);
          if (ctx.method === 'password' && methods.includes('password') && (ctx as PasswordAuthContext).password === o.password) {
            ctx.accept();
            return;
          }
          if (ctx.method === 'publickey' && o.publicKey) {
            const key: any = utils.parseKey(o.publicKey);
            const { key: offered, signature, blob, hashAlgo } = ctx as any;
            if (offered.data.equals(key.getPublicSSH()) && (!signature || key.verify(blob, signature, hashAlgo))) {
              ctx.accept();
              return;
            }
          }
          if (ctx.method !== 'none' && o.maxTries && ++failures >= o.maxTries) {
            tooManyFailures(client);
          } else {
            ctx.reject(methods as any);
          }
        });
      },
    });
    return { port, tried };
  }

  beforeEach(() => {
    if (!/[\\/]sshlite-jest-/.test(sshDir)) {
      throw new Error(`Not isolated from the real ${sshDir}`);
    }
    fs.rmSync(sshDir, { recursive: true, force: true });
    fs.mkdirSync(sshDir, { recursive: true });
    delete process.env.SSH_AUTH_SOCK;
  });
  afterEach(() => {
    fs.rmSync(sshDir, { recursive: true, force: true });
    if (before === undefined) { delete process.env.SSH_AUTH_SOCK; } else { process.env.SSH_AUTH_SOCK = before; }
  });

  it('asks for the passphrase of a default key after an agent without that key was refused', async () => {
    const pair = encryptedKey('key secret');
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), pair.private);
    await startAgent([newKey().public]);
    window.showInputBox.mockResolvedValueOnce('wrong').mockResolvedValueOnce('key secret');
    const { port } = await loginServer({ publicKey: pair.public, methods: ['publickey'] });
    await connectionTo(port).connect();
    expect(prompts()).toEqual(['Passphrase for ~/.ssh/id_ed25519', 'Wrong passphrase. Passphrase for ~/.ssh/id_ed25519']);
    expect(await creds.get(id(port), 'passphrase')).toBe('key secret');

    window.showInputBox.mockClear();
    await connectionTo(port).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it('does not ask for the passphrase of a key the agent already offered', async () => {
    const pair = encryptedKey('key secret');
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), pair.private);
    fs.writeFileSync(path.join(sshDir, 'id_ed25519.pub'), pair.public);
    await startAgent([pair.public]);
    window.showInputBox.mockResolvedValue('pw');
    const { port } = await loginServer({ password: 'pw' });
    await connectionTo(port).connect();
    expect(prompts()).toEqual(['Password for u@127.0.0.1']);
  });

  it('Escape at the passphrase goes on to the password', async () => {
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), encryptedKey('key secret').private);
    await startAgent([]);
    window.showInputBox.mockResolvedValueOnce(undefined).mockResolvedValueOnce('pw');
    const { port } = await loginServer({ password: 'pw' });
    await connectionTo(port).connect();
    expect(prompts()).toEqual(['Passphrase for ~/.ssh/id_ed25519', 'Password for u@127.0.0.1']);
  });

  it('opens a default key with the secret an older version saved as the password', async () => {
    const pair = encryptedKey('key secret');
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), pair.private);
    await startAgent([]);
    const { port } = await loginServer({ publicKey: pair.public });
    await savedPassword(port, 'key secret');
    await connectionTo(port).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it.each(['default', 'configured'])('never sends the passphrase an older version saved as the password to the server (%s key)', async (kind) => {
    const pair = encryptedKey('key secret');
    const file = path.join(sshDir, kind === 'default' ? 'id_ed25519' : 'work_key');
    fs.writeFileSync(file, pair.private);
    window.showInputBox.mockResolvedValue('pw');
    const { port, tried } = await loginServer({ password: 'pw' }); // does not know the key
    await savedPassword(port, 'key secret');
    await connectionTo(port, undefined, kind === 'default' ? {} : { privateKeyPath: file }).connect();
    expect(tried.filter((t) => t.startsWith('password'))).toEqual(['password:pw']);
    expect(prompts()).toEqual(['Password for u@127.0.0.1']);
    expect(await creds.get(id(port), 'passphrase')).toBe('key secret');
    expect(await creds.get(id(port), 'password')).toBe('pw');
  });

  it('after that move the empty account logs in with the key too, and stays the account of the connection', async () => {
    const pair = encryptedKey('key secret');
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), pair.private);
    const { port } = await loginServer({ publicKey: pair.public });
    const saved = await savedPassword(port, 'key secret');
    await connectionTo(port).connect();
    expect(await creds.get(id(port), 'password')).toBeUndefined();

    const again = connectionTo(port, saved); // as a reconnect and a click on the account do
    await again.connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
    expect(again.credential).toBe(saved); // for "Pin Folder"
  });

  it('an empty account whose key is refused asks for the password and keeps it in that account', async () => {
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), newKey().private);
    const { port } = await loginServer({ password: 'pw' });
    const saved = await savedPassword(port, 'old');
    await creds.forgetRejectedPassword(id(port), 'old', saved.id);
    window.showInputBox.mockResolvedValue('pw');
    await connectionTo(port, saved).connect();
    expect(prompts()).toEqual(['Password for u@127.0.0.1']);
    expect(creds.listCredentials(id(port))).toHaveLength(1);
    expect(await secretOf(port, saved)).toBe('pw');
  });

  it('another account without a saved password is still asked for its own', async () => {
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), newKey().private);
    const { port } = await loginServer({ password: 'pw' });
    const work = await creds.addCredential(id(port), 'Work', 'password', 'old');
    await creds.forgetRejectedPassword(id(port), 'old', work.id);
    window.showInputBox.mockResolvedValue('pw');
    await connectionTo(port, work).connect();
    expect(prompts()).toEqual(['Enter password for Work (u@127.0.0.1)']);
  });

  it('a saved password is tried before the passphrase of a default key is asked for', async () => {
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), encryptedKey('key secret').private);
    const { port } = await loginServer({ password: PASSWORD });
    await savedPassword(port);
    await connectionTo(port).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it('without an agent a wrong passphrase is asked for again, and Escape goes on to the password', async () => {
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), encryptedKey('key secret').private);
    window.showInputBox.mockResolvedValueOnce('typo').mockResolvedValueOnce(undefined).mockResolvedValueOnce('pw');
    const { port } = await loginServer({ password: 'pw' });
    await connectionTo(port).connect();
    expect(prompts()).toEqual([
      'Passphrase for ~/.ssh/id_ed25519', 'Wrong passphrase. Passphrase for ~/.ssh/id_ed25519', 'Password for u@127.0.0.1',
    ]);
    expect(await creds.get(id(port), 'passphrase')).toBeUndefined();
  });

  it('uses the saved password as the second step of a server that wants a key and a password', async () => {
    const pair = newKey();
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), pair.private);
    let keyDone = false;
    const port = await startServer({
      auth: (ctx: any) => {
        if (ctx.method === 'publickey' && !keyDone) {
          if (!ctx.signature) { ctx.accept(); return; }
          keyDone = true;
          ctx.reject(['password'], true);
        } else if (ctx.method === 'password' && keyDone && ctx.password === PASSWORD) {
          ctx.accept();
        } else {
          ctx.reject([keyDone ? 'password' : 'publickey']);
        }
      },
    });
    await savedPassword(port);
    await connectionTo(port).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it('says that the password has expired instead of waiting for the time limit', async () => {
    const port = await startServer({
      auth: (ctx: any) => (ctx.method === 'password' ? ctx.requestChange('Your password has expired', () => undefined) : ctx.reject(['password'])),
    });
    const used = await savedPassword(port);
    const error = await failure(connectionTo(port, used).connect());
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toMatch(/expired/);
    expect(await secretOf(port, used)).toBe(PASSWORD);
  });

  it('tries every default key that opens without a question', async () => {
    const pair = newKey();
    fs.writeFileSync(path.join(sshDir, 'id_rsa'), newKey().private);
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), pair.private);
    const { port } = await loginServer({ publicKey: pair.public });
    await connectionTo(port).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it.each([
    ['PKCS8', (): string => crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey],
    ['damaged', (): string => '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'],
  ])('a default key that cannot be read (%s) does not stop a password login', async (_kind, key) => {
    fs.writeFileSync(path.join(sshDir, 'id_rsa'), key());
    expect(hasAgentOrDefaultKey()).toBe(false);
    window.showInputBox.mockResolvedValue('pw');
    const { port } = await loginServer({ password: 'pw' });
    await connectionTo(port).connect();
    expect(prompts()).toEqual(['Password for u@127.0.0.1']);
  });

  it('asks for the password when the keys of the agent used up the tries of the server', async () => {
    await startAgent([newKey().public, newKey().public, newKey().public]);
    window.showInputBox.mockResolvedValue('pw');
    const { port, tried } = await loginServer({ password: 'pw', maxTries: 2 });
    const conn = connectionTo(port);
    const states: ConnectionState[] = [];
    conn.onStateChange((s) => states.push(s));
    await conn.connect();
    expect(prompts()).toEqual(['Password for u@127.0.0.1']);
    expect(tried).toEqual(['none', 'publickey', 'publickey', 'none', 'password:pw']);
    expect(states).toEqual([ConnectionState.Connecting, ConnectionState.Connected]);
    expect(await creds.get(id(port), 'password')).toBe('pw');
  });

  it('forgets a wrong password also when the server ends with "Too many authentication failures"', async () => {
    const { port } = await loginServer({ password: 'pw', maxTries: 1 });
    const used = await savedPassword(port, 'wrong');
    const error = await failure(connectionTo(port, used).connect());
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain('was removed');
    expect(await secretOf(port, used)).toBeUndefined();
  });

  it('keeps a saved password when the server takes only keys', async () => {
    await startAgent([newKey().public]);
    const { port } = await loginServer({ methods: ['publickey'] });
    const used = await savedPassword(port, 'fine elsewhere');
    expect(await failure(connectionTo(port).connect())).toBeInstanceOf(AuthenticationError);
    expect(await secretOf(port, used)).toBe('fine elsewhere');
  });

  it('two logins ask one after the other, and a login that ended closes its question', async () => {
    const open: Array<{ title: string; answer: (v?: string) => void }> = [];
    window.showInputBox.mockImplementation((o: any, token: any) => new Promise((resolve) => {
      open.push({ title: o.title, answer: resolve });
      token?.onCancellationRequested(() => resolve(undefined));
    }));
    await startAgent([]);
    const a = await loginServer({ password: 'pw' });
    const b = await loginServer({ password: 'pw' });
    const c = await loginServer({ password: 'pw' });
    const first = connectionTo(a.port);
    const third = connectionTo(c.port);
    const firstEnd = failure(first.connect());
    await sleep(300);
    const second = connectionTo(b.port).connect();
    const thirdEnd = failure(third.connect());
    await sleep(300);
    expect(open).toHaveLength(1);

    await third.disconnect(); // still waiting for its turn: never asked
    await first.disconnect();
    expect(await firstEnd).toMatchObject({ code: 'CANCELLED' });
    expect(await thirdEnd).toMatchObject({ code: 'CANCELLED' });
    await sleep(100);
    expect(open).toHaveLength(2);
    open[1].answer('pw');
    await second;
    expect(open).toHaveLength(2);
  });
});

describe('which questions the saved password answers', () => {
  const asked = async (username: string, prompt: string): Promise<boolean> => {
    let got = '';
    const port = await startServer({
      auth: (ctx) => (ctx.method !== 'keyboard-interactive' ? ctx.reject(['keyboard-interactive'])
        : (ctx as KeyboardAuthContext).prompt([{ prompt, echo: false }], (a) => { got = a[0]; ctx.accept(); })),
    });
    window.showInputBox.mockClear().mockResolvedValue('typed');
    const hostId = `127.0.0.1:${port}:${username}`;
    const used = await creds.addCredential(hostId, 'Default', 'password', PASSWORD);
    await connectionTo(port, used, { id: hostId, username }).connect();
    expect(got).toBe(window.showInputBox.mock.calls.length ? 'typed' : PASSWORD);
    return window.showInputBox.mock.calls.length > 0;
  };

  it.each([
    ['vscode', 'Password for vscode@box:'],
    ['token', "token's password: "],
    ['bob', '(bob@verify-otp.example) Password: '],
    ['u', 'Passord: '],
    ['u', 'Adgangskode: '],
    ['u', 'Salasana: '],
    ['a', 'Password: '],
  ])('%s: "%s" is the password', async (username, prompt) => {
    expect(await asked(username, prompt)).toBe(false);
  });

  it.each([
    ['otp', 'OTP: '],
    ['pass', 'Enter PIN for pass: '],
    ['u', 'One-time password (OATH) for `u`: '],
    ['u', 'Password + verification code: '],
    ['u', 'New password: '],
    ['u', 'Passcode or option (1-3): '],
  ])('%s: "%s" is asked', async (username, prompt) => {
    expect(await asked(username, prompt)).toBe(true);
  });
});

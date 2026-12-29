/** Proxies and proxy commands, against small proxies and SSH servers inside this test. */
import '../__mocks__/testHome';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { startTestServer, stopTestServers, useMemory, type TestServer } from '../__mocks__/testSshServer';
import { setMockConfig, window } from '../__mocks__/vscode';
import { ConnectionState, type IHostConfig } from '../types';
import { setDiagOutputChannel } from '../utils/diagnosticLog';
import { buildHostId, describeRoute, routeFields } from '../utils/hostId';
import { parseProxyUrl, splitProxyPassword } from '../utils/proxyUrl';
import { expandProxyCommand } from './proxyCommand';
import { connectThroughProxy } from './proxyHandshake';
import { saveProxyPassword, setProxyCommandApprovals } from './route';
import { isPermanentRouteError, isRouteError } from './routeErrors';
import { SSHConnection } from './SSHConnection';

jest.setTimeout(30000); // starts programs

let memory: ReturnType<typeof useMemory>;
let target: TestServer;
const logged: string[] = [];
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();
const open: SSHConnection[] = [];

beforeEach(async () => {
  memory = useMemory();
  logged.length = 0;
  setDiagOutputChannel({ appendLine: (line: string) => logged.push(line) } as any);
  setProxyCommandApprovals({
    get: (key: string, fallback: unknown) => memory.state.get(key) ?? fallback,
    update: async (key: string, value: unknown) => void memory.state.set(key, value),
  } as any);
  target = await startTestServer();
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.disconnect()));
  servers.splice(0).forEach((s) => s.close());
  sockets.forEach((s) => s.destroy());
  stopTestServers();
});

const host = (route: Partial<IHostConfig>): IHostConfig => {
  const h = { name: 'target', host: 'inner', port: 22, username: 'u', source: 'saved' as const, ...route };
  return { ...h, id: buildHostId(h) };
};
const connection = (route: Partial<IHostConfig>): SSHConnection => {
  const h = host(route);
  const c = new SSHConnection(h, { id: 'pw', label: 'pw', type: 'password' });
  memory.creds.setSessionCredential(h.id, 'pw', 'x');
  open.push(c);
  return c;
};
const failure = (route: Partial<IHostConfig>): Promise<Error> => connection(route).connect().then(() => { throw new Error('connected'); }, (e) => e);
const settle = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 150 && !check(); i++) { await new Promise((r) => setTimeout(r, 20)); }
  expect(check()).toBe(true);
};
async function listen(onSocket: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => undefined);
    onSocket(socket);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as net.AddressInfo).port;
}

interface ProxyOptions {
  login?: string;
  /** How the last answer is sent: in one packet with the first bytes of the server, or byte by byte. */
  answer?: 'together' | 'bytes' | 'plain';
  socksError?: number;
  asked?: string[];
}

/** Passes on to the target server, once it has seen its first bytes so that they can go with the answer. */
function lead(socket: net.Socket, reply: Buffer, how: ProxyOptions['answer']): void {
  const out = net.connect(target.port, '127.0.0.1');
  sockets.add(out);
  out.on('error', () => socket.destroy()).on('close', () => { sockets.delete(out); socket.destroy(); });
  socket.on('close', () => out.destroy());
  out.once('data', (first) => {
    void (async () => {
      if (how === 'bytes') {
        for (const byte of reply) {
          socket.write(Buffer.from([byte]));
          await new Promise((r) => setImmediate(r));
        }
        socket.write(first);
      } else {
        socket.write(Buffer.concat([reply, first]));
      }
      out.pipe(socket);
    })();
  });
  socket.pipe(out);
}

function socksProxy(o: ProxyOptions = {}): Promise<number> {
  return listen((socket) => {
    let step = 0;
    socket.setNoDelay(true);
    const onData = (data: Buffer): void => {
      if (step === 0) {
        const wanted = o.login ? 2 : 0;
        const offered = [...data.subarray(2)].includes(wanted);
        socket.write(Buffer.from([5, offered ? wanted : 255]));
        step = o.login ? 1 : 2;
      } else if (step === 1) {
        const user = data.subarray(2, 2 + data[1]).toString();
        const password = data.subarray(3 + data[1]).toString();
        o.asked?.push(`${user}:${password}`);
        const ok = `${user}:${password}` === o.login;
        socket.write(Buffer.from([1, ok ? 0 : 1]));
        if (!ok) { socket.end(); }
        step = 2;
      } else {
        o.asked?.push(data.toString('hex'));
        socket.off('data', onData);
        if (o.socksError) {
          socket.end(Buffer.from([5, o.socksError, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        // Answers with a name, the longest form
        lead(socket, Buffer.from([5, 0, 0, 3, 4, ...Buffer.from('host'), 0, 22]), o.answer);
      }
    };
    socket.on('data', onData);
  });
}

function httpProxy(o: ProxyOptions & { status?: string } = {}): Promise<number> {
  return listen((socket) => {
    socket.once('data', (data) => {
      const request = data.toString();
      o.asked?.push(request);
      const login = /Proxy-Authorization: Basic (\S+)/.exec(request)?.[1];
      if (o.login && Buffer.from(login ?? '', 'base64').toString() !== o.login) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
      } else if (o.status) {
        socket.end(`HTTP/1.1 ${o.status}\r\n\r\n`);
      } else {
        lead(socket, Buffer.from('HTTP/1.1 200 Connection established\r\nVia: test\r\n\r\n'), o.answer);
      }
    });
  });
}

describe('proxy address', () => {
  it.each([
    ['socks5://h', { kind: 'socks5', host: 'h', port: 1080 }],
    ['SOCKS5H://me@h:1/', { kind: 'socks5', host: 'h', port: 1, username: 'me' }],
    ['http://h', { kind: 'http', host: 'h', port: 80 }],
    ['http://a%40b@[::1]:3128', { kind: 'http', host: '::1', port: 3128, username: 'a@b' }],
  ])('%s', (text, expected) => expect(parseProxyUrl(text)).toEqual(expected));

  it.each(['h:1080', 'https://h', 'socks4://h', 'socks5://', 'socks5://h:0', 'socks5://h:99999', 'http://h/path', 'socks5://me:secret@h:x'])(
    'refuses %s without showing a password', (text) => {
      let message = '';
      try { parseProxyUrl(text); } catch (e) { message = (e as Error).message; }
      expect(message).toContain('is not a proxy address SSH Lite can use');
      expect(message).not.toContain('secret');
    });

  it('takes the password out of an address, also with characters that should have been encoded', () => {
    expect(splitProxyPassword('socks5://me:p%40s:@x@h:1')).toEqual({ url: 'socks5://me@h:1', password: 'p@s:@x' });
    expect(splitProxyPassword('socks5://me@h:1')).toEqual({ url: 'socks5://me@h:1' });
    const h = { host: 'x', port: 22, username: 'u', proxyUrl: 'http://me:secret@h:1' };
    expect(JSON.stringify([routeFields(h), decodeURIComponent(buildHostId(h)), describeRoute(h)])).not.toContain('secret');
  });
});

describe.each([['socks5', socksProxy], ['http', httpProxy]] as const)('%s proxy', (kind, start) => {
  it.each(['together', 'bytes'] as const)('connects, answer sent %s, and lets the proxy look up the name', async (answer) => {
    const asked: string[] = [];
    const c = connection({ proxyUrl: `${kind}://127.0.0.1:${await start({ answer, asked })}` });
    await c.connect();
    await c.exec('hello');
    expect(target.requests).toContain('hello');
    expect(asked[0]).toContain(kind === 'http' ? 'CONNECT inner:22 HTTP/1.1' : Buffer.from('inner').toString('hex'));
    await c.disconnect();
    await settle(() => sockets.size === 0);
  });

  it('closes the way to the server when the private key cannot be read', async () => {
    const port = await start();
    const c = connection({ proxyUrl: `${kind}://127.0.0.1:${port}` });
    jest.spyOn(c as any, 'buildAuthConfig').mockResolvedValue({ privateKey: Buffer.from('no key') });
    await expect(c.connect()).rejects.toThrow(/privateKey/);
    await settle(() => sockets.size === 0);
  });

  it('asks for the password once, saves it for the proxy and never shows it', async () => {
    const port = await start({ login: 'me:se/cret' });
    window.showInputBox.mockResolvedValueOnce('wrong').mockResolvedValueOnce('se/cret');
    const url = `${kind}://me@127.0.0.1:${port}`;
    await connection({ proxyUrl: url }).connect();
    expect(window.showInputBox.mock.calls.map(([o]) => o.prompt)).toEqual(['Password for me', 'The password was not accepted. Password for me']);
    expect(window.showInputBox.mock.calls[0][0]).toMatchObject({ password: true, title: `Log in to the proxy ${url}` });
    expect([...memory.secrets]).toEqual([[expect.stringContaining(url), 'se/cret']]);
    await connection({ proxyUrl: url, host: 'other' }).connect();
    expect(window.showInputBox).toHaveBeenCalledTimes(2);
    expect(logged.join('\n')).not.toContain('se/cret');
  });

  it('uses a password that was typed in the address', async () => {
    const port = await start({ login: 'me:pw' });
    await saveProxyPassword(`${kind}://me@127.0.0.1:${port}`, 'pw');
    await connection({ proxyUrl: `${kind}://me@127.0.0.1:${port}/` }).connect();
    expect(window.showInputBox).not.toHaveBeenCalled();
  });

  it('forgets a refused password and gives up after three more', async () => {
    const port = await start({ login: 'me:pw' });
    const url = `${kind}://me@127.0.0.1:${port}`;
    await saveProxyPassword(url, 'old');
    window.showInputBox.mockResolvedValue('no');
    const error = await failure({ proxyUrl: url });
    expect(error.message).toBe(`Proxy ${url}: the user name or password was not accepted`);
    expect(isPermanentRouteError(error)).toBe(true);
    expect(window.showInputBox).toHaveBeenCalledTimes(3);
    expect(memory.secrets.size).toBe(0);
  });

  it('keeps the password and asks nothing in a background reconnect', async () => {
    const url = `${kind}://me@127.0.0.1:${await start({ login: 'me:pw' })}`;
    await saveProxyPassword(url, 'old');
    const c = connection({ proxyUrl: url });
    c.keepSavedPassword = true;
    await expect(c.connect()).rejects.toThrow('was not accepted');
    expect(window.showInputBox).not.toHaveBeenCalled();
    expect([...memory.secrets.values()]).toEqual(['old']);
  });

  it('stops when the password question is closed', async () => {
    window.showInputBox.mockResolvedValue(undefined);
    expect(await failure({ proxyUrl: `${kind}://me@127.0.0.1:${await start({ login: 'me:pw' })}` })).toMatchObject({ code: 'CANCELLED' });
  });

  it('says that a user name is needed', async () => {
    const error = await failure({ proxyUrl: `${kind}://127.0.0.1:${await start({ login: 'me:pw' })}` });
    expect(error.message).toContain('the proxy needs a login. Add the user name to its address');
  });

  it('reports a proxy that is silent, closes early, talks something else or is not there', async () => {
    setMockConfig('sshLite.connectionTimeout', 300);
    const silent = (s: net.Socket): void => void s.resume();
    const reason = async (port: number): Promise<string> => {
      const error = await failure({ proxyUrl: `${kind}://127.0.0.1:${port}` });
      expect(isRouteError(error)).toBe(true);
      return error.message.replace(/^Proxy \S+ /, '');
    };
    expect(await reason(await listen(silent))).toContain('the proxy did not answer within');
    expect(await reason(await listen((s) => s.resume().end()))).toBe('the proxy closed the connection');
    expect(await reason(target.port)).toMatch(/does not answer as|closed the connection/);
    const gone = net.createServer();
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', () => r()));
    const { port } = gone.address() as net.AddressInfo;
    await new Promise((r) => gone.close(r));
    expect(await reason(port)).toContain('ECONNREFUSED');
    await settle(() => sockets.size === 0);
  });

  it('stops waiting for a silent proxy when the user disconnects', async () => {
    const port = await listen((s) => void s.resume());
    const c = connection({ proxyUrl: `${kind}://127.0.0.1:${port}` });
    const connecting = c.connect().catch((e) => e);
    await settle(() => sockets.size === 1);
    await c.disconnect();
    expect(await connecting).toMatchObject({ code: 'CANCELLED' });
    await settle(() => sockets.size === 0);
  });
});

describe('what a proxy answers', () => {
  it('HTTP 401 for a wrong password counts as refused', async () => {
    window.showInputBox.mockResolvedValue('no');
    const url = `http://me@127.0.0.1:${await httpProxy({ status: '401 Unauthorized' })}`;
    expect((await failure({ proxyUrl: url })).message).toContain('proxy answered "HTTP/1.1 401'); // no password was sent yet
    await saveProxyPassword(url, 'old');
    expect((await failure({ proxyUrl: url })).message).toContain('the user name or password was not accepted');
  });

  it.each(['socks5', 'http'] as const)('loses nothing however the bytes of %s are split', async (kind) => {
    const text = 'SSH-2.0-first bytes of the server, then more';
    const answers = kind === 'http'
      ? ['HTTP/1.1 200 OK\r\nVia: a\r\n\r\n']
      : ['\x05\x00', '\x05\x00\x00\x03\x04host\x00\x16'];
    const port = await listen((socket) => {
      socket.setNoDelay(true);
      const left = [...answers];
      socket.on('data', () => {
        if (left.length === 0) { return; }
        void (async () => {
          let rest = Buffer.from(left.shift()! + (left.length === 0 ? text : ''), 'latin1');
          while (rest.length > 0) {
            const size = 1 + Math.floor(Math.random() * 9);
            socket.write(rest.subarray(0, size));
            rest = rest.subarray(size);
            if (Math.random() < 0.7) { await new Promise((r) => setImmediate(r)); }
          }
        })();
      });
    });
    for (let round = 0; round < 300; round++) {
      const socket = await connectThroughProxy({ kind, host: '127.0.0.1', port }, { host: 'inner', port: 22 }, { timeoutMs: 5000 });
      const got = await new Promise<string>((resolve) => {
        let all = '';
        const done = (): void => { clearTimeout(timer); resolve(all); };
        const timer = setTimeout(done, 3000);
        socket.on('data', (d) => { all += d; if (all.length >= text.length) { done(); } });
      });
      socket.destroy();
      expect(got).toBe(text);
    }
  });

  it.each([[2, 'does not allow this connection'], [4, 'the server cannot be reached'], [99, 'error 99']])('SOCKS error %d', async (code, text) => {
    expect((await failure({ proxyUrl: `socks5://127.0.0.1:${await socksProxy({ socksError: code as number })}` })).message).toContain(text);
  });

  it('HTTP status', async () => {
    expect((await failure({ proxyUrl: `http://127.0.0.1:${await httpProxy({ status: '403 Forbidden' })}` })).message)
      .toContain('the proxy answered "HTTP/1.1 403 Forbidden"');
  });

  it.each([
    ['10.0.0.1', '01' + '0a000001' + '0016'],
    ['fe80::1', '04' + 'fe80000000000000' + '0000000000000001' + '0016'],
    ['::ffff:10.0.0.1', '04' + '00000000000000000000ffff0a000001' + '0016'],
    ['höst', '03' + '05' + Buffer.from('höst').toString('hex') + '0016'],
  ])('sends %s in the right form', async (name, hex) => {
    const asked: string[] = [];
    await connection({ host: name, proxyUrl: `socks5://127.0.0.1:${await socksProxy({ asked })}` }).connect();
    expect(asked[0]).toBe('050100' + hex);
  });

  it('never connects directly when the address cannot be used', async () => {
    const error = await failure({ host: '127.0.0.1', port: target.port, proxyUrl: 'socks4://h' });
    expect(error.message).toContain('is not a proxy address');
    expect(isPermanentRouteError(error)).toBe(true);
    expect((await failure({ host: '127.0.0.1', port: target.port, proxyJump: ',' })).message).toContain('names no jump host');
    expect(target.clients.size).toBe(0);
  });
});

describe('proxy command', () => {
  let folder: string;
  let relay: string;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy command-'));
    const script = path.join(folder, 'relay.js');
    // Starts a second process that does the work, so that a kill has to reach the whole tree
    fs.writeFileSync(script, `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const [, , port, mode] = process.argv;
      if (mode !== 'child') {
        spawn(process.execPath, [__filename, port, 'child'], { stdio: 'inherit' }).on('exit', (c) => process.exit(c));
      } else {
        fs.writeFileSync(__dirname + '/pid', String(process.pid));
        const s = require('net').connect(+port, '127.0.0.1');
        process.stdin.on('data', (d) => s.write(d)); // goes on when its input ends
        s.pipe(process.stdout);
        s.on('close', () => {});
        setInterval(() => {}, 1000);
      }`);
    relay = `node "${script}" ${target.port}`;
    window.showWarningMessage.mockResolvedValue('Run');
    setMockConfig('sshLite.connectionTimeout', 20000); // two programs start first, slow on a busy computer
  });
  const alive = (): boolean => {
    try {
      process.kill(Number(fs.readFileSync(path.join(folder, 'pid'), 'utf-8')), 0);
      return true;
    } catch {
      return false;
    }
  };

  it('asks once per command, connects, and ends all its processes', async () => {
    const c = connection({ proxyCommand: relay });
    await c.connect();
    const [text, options] = window.showWarningMessage.mock.calls[0];
    expect(text).toContain(relay);
    expect(text).toContain('all servers with this proxy command');
    expect(options).toEqual({ modal: true });
    await c.exec('hello');
    expect(target.requests).toContain('hello');
    expect(alive()).toBe(true);
    await c.disconnect();
    await settle(() => !alive());

    await connection({ proxyCommand: relay, host: 'other' }).connect();
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(logged.join('\n') + JSON.stringify([...memory.state])).not.toContain('relay.js');
  });

  it('notices that the server is gone when the program ends as if all were well', async () => {
    const script = path.join(folder, 'plain.js');
    fs.writeFileSync(script, `
      const s = require('net').connect(+process.argv[2], '127.0.0.1');
      process.stdin.pipe(s).pipe(process.stdout);
      s.on('close', () => process.exit(0));`);
    const c = connection({ proxyCommand: `node "${script}" ${target.port}` });
    await c.connect();
    await new Promise((r) => setTimeout(r, 500)); // nothing on the way any more that would fail and show it
    target.clients.forEach((client) => (client as any)._sock.destroy());
    await settle(() => c.state === ConnectionState.Disconnected);
  });

  it('does not run it, nor connect directly, when the user says no', async () => {
    window.showWarningMessage.mockResolvedValue(undefined);
    expect(await failure({ proxyCommand: relay, host: '127.0.0.1', port: target.port })).toMatchObject({ code: 'CANCELLED' });
    expect(fs.existsSync(path.join(folder, 'pid'))).toBe(false);
    expect(target.clients.size).toBe(0);
    await failure({ proxyCommand: relay });
    expect(window.showWarningMessage).toHaveBeenCalledTimes(2); // asked again
  });

  it('shows the last lines of what a failing program wrote', async () => {
    const error = await failure({ proxyCommand: `node -e "console.error('one'); console.error('no way to host'); process.exit(3)"` });
    expect(error.message).toBe('The proxy command of target failed: it ended with code 3. one no way to host');
    expect(isRouteError(error)).toBe(true);
    expect((await failure({ proxyCommand: 'node -e "0"' })).message).toContain('it ended with code 0');
  });

  it('gives up on a program that says nothing, and ends it', async () => {
    setMockConfig('sshLite.connectionTimeout', 1500);
    const script = path.join(folder, 'silent.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(__dirname + '/pid', String(process.pid)); setInterval(() => {}, 1000);`);
    expect((await failure({ proxyCommand: `node "${script}"` })).message).toContain('timeout');
    await settle(() => !alive());
  });

  it('fills in the values', () => {
    const h = host({ port: 2222, name: 'my server' });
    expect(expandProxyCommand('ssh -W [%h]:%p %r@gate %n 100%%', h)).toBe('ssh -W [inner]:2222 u@gate inner 100%');
    expect(expandProxyCommand('nc %n', { ...h, source: 'ssh-config', name: 'alias' })).toBe('nc alias');
    expect(expandProxyCommand('nc %h', { ...h, host: 'fe80::1' })).toBe('nc fe80::1');
  });

  it.each([
    ['%h', { host: 'a;reboot' }], ['%h', { host: '$(x)' }], ['%h', { host: '-oProxyCommand=x' }], ['%h', { host: 'a b' }], ['%h', { host: 'a\nb' }],
    ['%r', { username: '`x`' }], ['%r', { username: '%PATH%' }], ['%r', { username: 'a&b' }], ['%r', { username: 'dom\\user' }], ['%r', { username: "'" }],
  ])('refuses %s for %j', async (token, more) => {
    const error = await failure({ proxyCommand: `nc ${token}`, ...more });
    expect(error.message).toContain('could be read as part of the command');
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('shows the command as typed next to the one for this server', async () => {
    window.showWarningMessage.mockResolvedValue(undefined);
    await failure({ proxyCommand: 'nc -x gate %h %p' });
    const [text] = window.showWarningMessage.mock.calls[0];
    expect(text).toContain('nc -x gate inner 22');
    expect(text).toContain('nc -x gate %h %p');
  });

  it.each([
    '%h', '  %h 22', '"%h" 22', '/opt/%h/nc x', 'tools-%r x', '"C:\\my tools\\%n.exe" x', 'exec %h', 'A=1 %h', 'exec nc a | %h', 'x&&%h', 'x; "a"%h', 'echo $(%h)', 'echo `%h`',
  ])('refuses a value in the place of a program: %s', async (proxyCommand) => {
    const error = await failure({ proxyCommand });
    expect(error.message).toContain('would choose which program runs');
    expect(isPermanentRouteError(error)).toBe(true);
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['exec nc %h %p', 'exec nc inner 22'], ['"C:\\my tools\\nc.exe" %h', '"C:\\my tools\\nc.exe" inner'], ['%%h x', '%h x'],
    ['A=%h nc x', 'A=inner nc x'], ['nc "a;%h"', 'nc "a;inner"'], ['a | nc %h', 'a | nc inner'],
  ])('allows a value elsewhere: %s', (template, command) => expect(expandProxyCommand(template, host({}))).toBe(command));

  it('refuses a token it does not know', () => {
    expect(() => expandProxyCommand('nc %h %d', host({}))).toThrow('holds "%d". SSH Lite knows %h, %p, %r, %n and %%.');
    expect(() => expandProxyCommand('nc %', host({}))).toThrow('holds "%"');
  });
});

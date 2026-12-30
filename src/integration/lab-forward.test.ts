/**
 * Reverse (`ssh -R`), SOCKS (`ssh -D`) and local forwards against the real servers of the
 * container lab. Local listeners use ports 23200-23299 of this computer.
 */
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as http from 'http';
import * as net from 'net';
import { Duplex } from 'stream';
import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { PortForwardTreeProvider } from '../providers/PortForwardTreeProvider';
import { PortForwardService } from '../services/PortForwardService';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

const HOST_CHECK = 'Yes, Connect';
const BIG = 100 * 1024 * 1024;
const uncaught: unknown[] = [];
const onUncaught = (error: unknown): void => { uncaught.push(error); };

// ── this computer ───────────────────────────────────────────────

let nextPort = 23200;
/** A port of the given range that nothing listens on. */
async function localPort(): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const port = 23200 + ((nextPort++ - 23200) % 100);
    const free = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    // Windows lets this computer and Docker listen on one port, so also see that nobody answers
    if (free && await refused(port)) return port;
  }
  throw new Error('No free port');
}

const closers: Array<() => Promise<unknown>> = [];

/** A server on this computer that the SSH server reaches through a reverse forward. */
async function serve(handler: (socket: net.Socket) => void, address = '127.0.0.1'): Promise<{ port: number; open: Set<net.Socket> }> {
  const open = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    handler(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, address, resolve));
  closers.push(() => {
    for (const socket of open) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return { port: (server.address() as net.AddressInfo).port, open };
}

async function webServer(body: string | Buffer, address = '127.0.0.1'): Promise<number> {
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, address, resolve));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return (server.address() as net.AddressInfo).port;
}

const sha256 = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

/** Send, say that this was all, and collect the answer until the other side ends. */
function exchange(socket: Duplex, data: Buffer | string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const received: Buffer[] = [];
    socket.on('data', (chunk) => received.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(received)));
    socket.end(data);
  });
}

function dial(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }, () => resolve(socket));
    socket.once('error', reject);
  });
}

/** A SOCKS5 CONNECT through the proxy; rejects with the reply code. */
async function viaSocks(proxy: number, host: string, port: number): Promise<net.Socket> {
  const socket = await dial(proxy);
  const read = (length: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const attempt = (): void => {
        const data = socket.read(length) as Buffer | null;
        if (data) resolve(data);
        else if (socket.readableEnded || socket.destroyed) reject(new Error('closed'));
        else socket.once('readable', attempt);
      };
      attempt();
    });
  const name = Buffer.from(host);
  socket.write(Buffer.from([5, 1, 0]));
  await read(2);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
  const reply = await read(10);
  if (reply[1] !== 0) {
    socket.destroy();
    throw new Error(`SOCKS reply ${reply[1]}`);
  }
  socket.removeAllListeners('readable');
  return socket;
}

const curl = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('curl', ['-sS', '--max-time', '20', ...args], { maxBuffer: 1 << 20 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr || error.message)) : resolve(stdout));
  });

const refused = (port: number): Promise<boolean> =>
  dial(port).then((socket) => { socket.destroy(); return false; }, () => true);

const until = async (done: () => boolean | Promise<boolean>, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

// ── the SSH server ──────────────────────────────────────────────

const serverPort = (): number => 20000 + crypto.randomInt(10000);

/** Addresses the server listens on for this port, as /proc writes them. */
async function listening(connection: SSHConnection, port: number): Promise<string[]> {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const out = await connection.exec(`cat /proc/net/tcp /proc/net/tcp6 | grep -E ':${hex} 0+:0000 0A' || true`);
  return out.split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/)[1].split(':')[0]);
}

/** GET from a port of the server's own loopback address, with what the distribution has. */
const fetchOnServer = (port: number): string =>
  `if command -v busybox >/dev/null; then timeout 20 busybox wget -qO- http://127.0.0.1:${port}/; ` +
  `else curl -sS --max-time 20 http://127.0.0.1:${port}/; fi`;

async function withConnection<T>(port: number, run: (connection: SSHConnection) => Promise<T>): Promise<T> {
  const connection = await connectLab(port);
  try {
    return await run(connection);
  } finally {
    await connection.disconnect();
  }
}

beforeAll(() => {
  useMemoryState();
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue(HOST_CHECK);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUncaught);
});

beforeEach(() => {
  (vscode.window.showWarningMessage as jest.Mock).mockClear();
  (vscode.window.showErrorMessage as jest.Mock).mockClear();
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

afterAll(() => {
  process.off('uncaughtException', onUncaught);
  process.off('unhandledRejection', onUncaught);
  expect(uncaught).toEqual([]);
});

// ── round 1: every distribution, refusals, names and addresses ──

describe('every distribution', () => {
  it.each(DISTRIBUTIONS)('%s: reverse reaches this computer, on the server loopback only, until stopped', async (name) => {
    await withConnection(LAB[name], async (connection) => {
      const target = await webServer(`hello from the desk for ${name}`);
      const port = serverPort();

      await connection.forwardReverse(port, '127.0.0.1', target);

      expect(await listening(connection, port)).toEqual(['0100007F']);
      expect(await connection.exec(fetchOnServer(port))).toBe(`hello from the desk for ${name}`);
      await connection.stopForward(port, 'remote');
      expect(await listening(connection, port)).toEqual([]);
      expect(connection.getActiveReverseForwards()).toEqual([]);
    });
  });

  it.each(DISTRIBUTIONS)('%s: SOCKS reaches a port of the server, until stopped', async (name) => {
    await withConnection(LAB[name], async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);

      const socket = await viaSocks(port, 'localhost', 22);
      const banner = await new Promise<string>((resolve) => socket.once('data', (d) => resolve(d.toString())));
      expect(banner).toMatch(/^SSH-2\.0-OpenSSH/);

      let closed = false;
      socket.on('close', () => { closed = true; });
      socket.on('end', () => socket.end());
      socket.resume();
      await connection.stopForward(port, 'dynamic');
      await until(() => closed);
      expect(await refused(port)).toBe(true);
    });
  });
});

describe('through bastion-a to a server this computer cannot reach', () => {
  it.each([
    ['--socks5-hostname'],
    ['--socks4a'],
  ])('curl %s reads the page of inner', async (option) => {
    await withConnection(LAB.bastionA, async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);
      expect((await curl([option, `127.0.0.1:${port}`, 'http://inner:8080/'])).trim()).toBe('inner-a');
    });
  });

  it('curl --socks5 and --socks4 with an address reach the same page', async () => {
    await withConnection(LAB.bastionA, async (connection) => {
      const address = (await connection.exec("getent hosts inner | awk '{print $1}'")).trim();
      const port = await localPort();
      await connection.forwardSocks(port);
      for (const option of ['--socks5', '--socks4']) {
        expect((await curl([option, `127.0.0.1:${port}`, `http://${address}:8080/`])).trim()).toBe('inner-a');
      }
    });
  });

  it('answers with the right codes for names, ports and addresses that lead nowhere', async () => {
    await withConnection(LAB.bastionA, async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);
      await expect(viaSocks(port, 'no-such-host.invalid', 80)).rejects.toThrow('SOCKS reply 4');
      await expect(viaSocks(port, 'inner', 1)).rejects.toThrow('SOCKS reply 5');
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
      // the proxy is unharmed
      expect((await curl(['--socks5-hostname', `127.0.0.1:${port}`, 'http://inner:8080/'])).trim()).toBe('inner-a');
    });
  });

  it('carries IPv6 targets', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);
      for (const option of ['--socks5', '--socks5-hostname']) {
        const out = await curl([option, `127.0.0.1:${port}`, '--http0.9', 'http://[::1]:22/']).catch((e: Error) => e.message);
        expect(out).toContain('SSH-2.0');
      }
    });
  });

  it('reverse leads to an IPv6 target of this computer', async () => {
    await withConnection(LAB.alpineBare, async (connection) => {
      const target = await webServer('over IPv6', '::1');
      const port = serverPort();
      await connection.forwardReverse(port, '::1', target);
      expect(await connection.exec(fetchOnServer(port))).toBe('over IPv6');
    });
  });
});

describe('refusals', () => {
  it('a server without forwarding refuses a reverse forward and says why', async () => {
    await withConnection(LAB.bastionClosed, async (connection) => {
      await expect(connection.forwardReverse(serverPort(), '127.0.0.1', 80)).rejects.toThrow('AllowTcpForwarding');
      expect(connection.getActiveReverseForwards()).toEqual([]);
    });
  });

  it('a server without forwarding refuses SOCKS per connection, with one warning', async () => {
    await withConnection(LAB.bastionClosed, async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);
      await expect(viaSocks(port, 'inner', 8080)).rejects.toThrow('SOCKS reply 2');
      await expect(viaSocks(port, 'inner', 8080)).rejects.toThrow('SOCKS reply 2');
      expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
      expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toContain('AllowTcpForwarding');
    });
  });

  it.each(DISTRIBUTIONS)('%s: a port in use is refused, the connection lives on', async (name) => {
    await withConnection(LAB[name], async (connection) => {
      await expect(connection.forwardReverse(22, '127.0.0.1', 1)).rejects.toThrow('refused to open port 22');
      const port = serverPort();
      await connection.forwardReverse(port, '127.0.0.1', 1);
      // a second login finds the port taken
      await withConnection(LAB[name], async (other) => {
        await expect(other.forwardReverse(port, '127.0.0.1', 1)).rejects.toThrow(`refused to open port ${port}`);
      });
      expect(connection.getActiveReverseForwards()).toEqual([port]);
    });
  });

  describe('a server that keeps ports below 1024 for root', () => {
    // containers allow them to everyone, so this one gets the usual Linux limit back
    const docker = (...args: string[]): Promise<string> =>
      new Promise((resolve, reject) => {
        execFile('docker', args, (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout)));
      });
    const name = 'sshlite-roadmap-forward-low';

    beforeAll(async () => {
      await docker('rm', '-f', name);
      await docker('run', '-d', '--name', name, '--sysctl', 'net.ipv4.ip_unprivileged_port_start=1024',
        '-p', '127.0.0.1:23290:22', 'sshlite-roadmap-alpine-bare');
      await until(async () => (await docker('exec', name, 'sh', '-c', 'grep -c ":0016 " /proc/net/tcp || true')).trim() !== '0', 30_000);
    }, 60_000);

    afterAll(async () => {
      await docker('rm', '-f', name);
    }, 60_000);

    it('refuses port 80 and says that only root may open it', async () => {
      await withConnection(23290, async (connection) => {
        await expect(connection.forwardReverse(80, '127.0.0.1', 1)).rejects.toThrow('Ports below 1024 can only be opened by root');
        await connection.forwardReverse(8022, '127.0.0.1', 1);
        expect(connection.getActiveReverseForwards()).toEqual([8022]);
      });
    });
  });

  it('a busy port on this computer gives an error and leaves nothing behind', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const busy = await serve(() => undefined);
      await expect(connection.forwardSocks(busy.port)).rejects.toThrow('EADDRINUSE');
      await expect(connection.forwardPort(busy.port, 'localhost', 22)).rejects.toThrow('EADDRINUSE');
      const port = await localPort();
      await connection.forwardSocks(port);
      await expect(connection.forwardPort(port, 'localhost', 22)).rejects.toThrow('already forwarded');
      expect(connection.getActiveForwards()).toEqual([port]);
    });
  });
});

describe('several forwards on one connection', () => {
  it('each reverse port leads to its own target; a dead target closes only that connection', async () => {
    await withConnection(LAB.fedora, async (connection) => {
      const one = await webServer('one');
      const two = await webServer('two');
      const dead = await localPort();
      const [a, b, c] = [serverPort(), serverPort(), serverPort()];
      await connection.forwardReverse(a, '127.0.0.1', one);
      await connection.forwardReverse(b, '127.0.0.1', two);
      await connection.forwardReverse(c, '127.0.0.1', dead);

      expect(await connection.exec(fetchOnServer(b))).toBe('two');
      expect(await connection.exec(`${fetchOnServer(c)} 2>/dev/null || echo failed`)).toBe('failed\n');
      expect(await connection.exec(fetchOnServer(a))).toBe('one');
      expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toContain(`127.0.0.1:${dead}`);
    });
  });

  it('the same number works as local and reverse forward at once', async () => {
    await withConnection(LAB.alpineBare, async (connection) => {
      const port = await localPort();
      const target = await webServer('this computer');
      await connection.forwardReverse(port, '127.0.0.1', target);
      await connection.forwardPort(port, 'localhost', 8080);

      expect((await curl([`http://127.0.0.1:${port}/`])).trim()).toBe('alpine-bare');
      expect(await connection.exec(fetchOnServer(port))).toBe('this computer');

      await connection.stopForward(port);
      expect(await connection.exec(fetchOnServer(port))).toBe('this computer');
      await connection.forwardPort(port, 'localhost', 8080);
      await connection.stopForward(port, 'remote');
      expect((await curl([`http://127.0.0.1:${port}/`])).trim()).toBe('alpine-bare');
    });
  });
});

// ── round 2: volume, many at once, leaving, stopping, losing the server ──

/** A file of 100 MB and a web server for it on the server's loopback address. */
async function bigFileOnServer(connection: SSHConnection): Promise<{ port: number; hash: string; remove: () => Promise<string> }> {
  const port = serverPort();
  const dir = `/tmp/forward-${port}`;
  const hash = (await connection.exec(
    `mkdir ${dir} && head -c ${BIG} /dev/urandom > ${dir}/big && busybox httpd -p 127.0.0.1:${port} -h ${dir} && sha256sum < ${dir}/big`
  )).split(' ')[0];
  return { port, hash, remove: () => connection.exec(`pkill -f '127.0.0.1:${port} ' ; rm -rf ${dir}`) };
}

async function download(socket: net.Socket): Promise<{ bytes: number; hash: string }> {
  const all = await exchange(socket, 'GET /big HTTP/1.0\r\n\r\n');
  const body = all.subarray(all.indexOf('\r\n\r\n') + 4);
  return { bytes: body.length, hash: sha256(body) };
}

describe('100 MB', () => {
  it('arrives complete from the server through a local forward and through SOCKS, also after the request was half-closed', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const big = await bigFileOnServer(connection);
      try {
        const local = await localPort();
        await connection.forwardPort(local, 'localhost', big.port);
        const proxy = await localPort();
        await connection.forwardSocks(proxy);

        expect(await download(await dial(local))).toEqual({ bytes: BIG, hash: big.hash });
        expect(await download(await viaSocks(proxy, 'localhost', big.port))).toEqual({ bytes: BIG, hash: big.hash });
      } finally {
        await big.remove();
      }
    });
  }, 180_000);

  it.each(['local', 'dynamic'] as const)('uploads completely through a %s forward, and the answer comes back after the end', async (kind) => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const data = crypto.randomBytes(BIG);
      const remote = serverPort();
      // reads until the sender says it is done, then answers
      await connection.exec(`nohup busybox nc -l -p ${remote} -e sha256sum >/dev/null 2>&1 &`);
      await until(async () => (await listening(connection, remote)).length > 0);
      const port = await localPort();
      if (kind === 'local') await connection.forwardPort(port, 'localhost', remote);
      else await connection.forwardSocks(port);
      const socket = kind === 'local' ? await dial(port) : await viaSocks(port, 'localhost', remote);

      const answer = await exchange(socket, data);

      expect(answer.toString().split(' ')[0]).toBe(sha256(data));
    });
  }, 180_000);

  it('goes from this computer to the server through a reverse forward', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const data = crypto.randomBytes(BIG);
      const target = await webServer(data);
      const port = serverPort();
      await connection.forwardReverse(port, '127.0.0.1', target);
      expect((await connection.exec(`${fetchOnServer(port)} | sha256sum`)).split(' ')[0]).toBe(sha256(data));
    });
  }, 180_000);

  it.each(['ubuntu', 'alpineBare'] as const)('%s: goes from the server to this computer through a reverse forward, half-closed', async (name) => {
    await withConnection(LAB[name], async (connection) => {
      const target = await serve((socket) => {
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        socket.on('data', (d) => { bytes += d.length; hash.update(d); });
        socket.on('end', () => socket.end(`${bytes} ${hash.digest('hex')}`));
      });
      const port = serverPort();
      await connection.forwardReverse(port, '127.0.0.1', target.port);
      const file = `/tmp/forward-${port}`;
      try {
        const out = await connection.exec(
          `head -c ${BIG} /dev/urandom > ${file} && sha256sum < ${file} && timeout 120 busybox nc 127.0.0.1 ${port} < ${file}`
        );
        // first line: sha256sum of the file; then what this computer counted and hashed
        const sent = out.split(' ')[0];
        expect(out.match(/(\d+) ([0-9a-f]{64})\b/)?.slice(1)).toEqual([String(BIG), sent]);
      } finally {
        await connection.exec(`rm -f ${file}`);
      }
    });
  }, 180_000);

  it('arrives complete at a reader that keeps pausing', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const big = await bigFileOnServer(connection);
      try {
        const port = await localPort();
        await connection.forwardPort(port, 'localhost', big.port);
        const socket = await dial(port);
        const received: Buffer[] = [];
        let chunks = 0;
        const done = new Promise<void>((resolve) => socket.on('close', () => resolve()));
        socket.on('data', (d) => {
          received.push(d);
          if (++chunks % 200 === 0) {
            socket.pause();
            setTimeout(() => socket.resume(), 30);
          }
        });
        socket.on('end', () => socket.end());
        socket.write('GET /big HTTP/1.0\r\n\r\n');
        await done;
        const all = Buffer.concat(received);
        expect(sha256(all.subarray(all.indexOf('\r\n\r\n') + 4))).toBe(big.hash);
      } finally {
        await big.remove();
      }
    });
  }, 180_000);
});

describe('50 connections at the same time', () => {
  const payload = (i: number): Buffer => Buffer.alloc(200_000, i);
  // busybox nc has a short queue: it drops clients that come at the same time, also without SSH
  const ECHO_SERVER =
    'use Socket; $SIG{CHLD}="IGNORE"; my $LISTEN_QUEUE=1024; socket($l,PF_INET,SOCK_STREAM,0); ' +
    'bind($l,sockaddr_in($ARGV[0],INADDR_LOOPBACK)) or die; listen($l,$LISTEN_QUEUE); ' +
    'while(1){ accept($c,$l) or next; if(!fork()){ close $l; open STDIN,"<&",$c; open STDOUT,">&",$c; close $c; exec "cat" } close $c }';

  it.each(['local', 'dynamic'] as const)('through a %s forward', async (kind) => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const remote = serverPort();
      await connection.exec(`nohup perl -e '${ECHO_SERVER}' ${remote} >/dev/null 2>&1 &`);
      try {
        await until(async () => (await listening(connection, remote)).length > 0);
        const port = await localPort();
        if (kind === 'local') await connection.forwardPort(port, 'localhost', remote);
        else await connection.forwardSocks(port);

        const answers = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
          const socket = kind === 'local' ? await dial(port) : await viaSocks(port, 'localhost', remote);
          return exchange(socket, payload(i));
        }));

        expect(answers.map((a, i) => a.equals(payload(i)))).toEqual(new Array(50).fill(true));
      } finally {
        await connection.exec(`pkill -f 'LISTEN_QUEUE.* ${remote}$'`);
      }
    });
  }, 120_000);

  it('through a reverse forward', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const target = await serve((socket) => socket.pipe(socket));
      const port = serverPort();
      await connection.forwardReverse(port, '127.0.0.1', target.port);
      const out = await connection.exec(
        `for i in $(seq 50); do (r=$( (head -c 200000 /dev/zero; ) | timeout 60 busybox nc 127.0.0.1 ${port} | wc -c); echo $r) & done; wait`
      );
      expect(out.trim().split('\n')).toEqual(new Array(50).fill('200000'));
      await until(() => target.open.size === 0);
    });
  }, 120_000);
});

describe('leaving and stopping', () => {
  /** Sends without end. */
  const endless = (socket: net.Socket): void => {
    const chunk = Buffer.alloc(64 * 1024, 1);
    const send = (): void => {
      while (!socket.destroyed && socket.write(chunk)) { /* until the buffer is full */ }
    };
    socket.on('drain', send);
    send();
  };

  it('a client that leaves in the middle ends its own tunnel only', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const target = await serve(endless);
      const port = serverPort();
      await connection.forwardReverse(port, '127.0.0.1', target.port);
      // the client on the server leaves after 1 MB
      await connection.exec(`timeout 30 busybox nc 127.0.0.1 ${port} </dev/null | head -c 1000000 >/dev/null`);
      await until(() => target.open.size === 0);

      const proxy = await localPort();
      await connection.forwardSocks(proxy);
      for (let i = 0; i < 5; i++) {
        const socket = await viaSocks(proxy, 'localhost', port);
        await new Promise((r) => socket.once('data', r));
        socket.destroy();
      }
      await until(() => target.open.size === 0);
      expect((await viaSocks(proxy, 'localhost', 22)).destroy()).toBeDefined();
    });
  });

  it.each(['local', 'dynamic', 'remote'] as const)('stopping a busy %s forward leaves no socket and no listener', async (kind) => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const target = await serve(endless);
      const back = serverPort();
      await connection.forwardReverse(back, '127.0.0.1', target.port);
      const port = await localPort();
      let closed = 0;
      if (kind === 'remote') {
        await connection.exec(`for i in 1 2 3 4 5; do nohup busybox nc 127.0.0.1 ${back} </dev/null >/dev/null 2>&1 & done`);
      } else {
        if (kind === 'local') await connection.forwardPort(port, 'localhost', back);
        else await connection.forwardSocks(port);
        for (let i = 0; i < 5; i++) {
          const socket = kind === 'local' ? await dial(port) : await viaSocks(port, 'localhost', back);
          socket.on('error', () => undefined);
          socket.on('close', () => closed++);
          socket.on('end', () => socket.end());
          socket.resume();
        }
      }
      await until(() => target.open.size === 5);
      await new Promise((r) => setTimeout(r, 300));

      if (kind === 'remote') await connection.stopForward(back, 'remote');
      else await connection.stopForward(port, kind);

      if (kind !== 'remote') {
        await until(() => closed === 5);
        expect(await refused(port)).toBe(true);
      }
      await until(() => target.open.size === 0);
      // and nothing of it stays on the server either
      await until(async () => (await connection.exec(`cat /proc/net/tcp | grep -c ':${back.toString(16).toUpperCase().padStart(4, '0')} .* 01 ' || true`)).trim() === '0');
    });
  }, 60_000);
});

/** A relay on this computer in front of the SSH server, so that the test can cut the line. */
async function relay(to: number): Promise<{ port: number; cut: () => void }> {
  const pairs = new Set<net.Socket>();
  const port = await localPort();
  const server = net.createServer((client) => {
    const upstream = net.connect(to, '127.0.0.1');
    for (const socket of [client, upstream]) {
      pairs.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => { pairs.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const cut = (): void => { for (const socket of pairs) socket.destroy(); };
  closers.push(() => { cut(); return new Promise((resolve) => server.close(resolve)); });
  return { port, cut };
}

describe('the server connection is lost and comes back', () => {
  it('closes everything, then restores all three kinds from the saved rules', async () => {
    const memory = new Map<string, unknown>();
    const context = {
      globalState: { get: (k: string) => memory.get(k), update: async (k: string, v: unknown) => { memory.set(k, v); } },
    } as unknown as vscode.ExtensionContext;
    const fresh = (): PortForwardService => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (PortForwardService as any)._instance = undefined;
      const service = PortForwardService.getInstance();
      service.initialize(context);
      return service;
    };
    let service = fresh();
    let tree = new PortForwardTreeProvider();
    service.setTreeProvider(tree);

    const line = await relay(LAB.alpineBare);
    const connection = await connectLab(line.port);
    const target = await webServer('this computer');
    const [local, proxy] = [await localPort(), await localPort()];
    const back = serverPort();
    await service.forwardPort(connection, local, 'localhost', 8080);
    await service.forwardPort(connection, target, '127.0.0.1', back, { direction: 'remote' });
    await service.forwardPort(connection, proxy, '', 0, { direction: 'dynamic' });
    expect(service.getSavedRules(connection.id)).toHaveLength(3);

    // transfers that are running when the line is cut
    const busy = await Promise.all([dial(local), viaSocks(proxy, 'localhost', 22)]);
    let closed = 0;
    for (const socket of busy) {
      socket.on('error', () => undefined);
      socket.on('close', () => closed++);
      socket.on('end', () => socket.end());
      socket.resume();
    }
    line.cut();
    await until(() => closed === 2 && connection.state === 'disconnected', 10_000);
    expect(connection.getActiveForwards()).toEqual([]);
    expect(connection.getActiveReverseForwards()).toEqual([]);
    expect(await refused(local)).toBe(true);
    expect(await refused(proxy)).toBe(true);
    await connection.disconnect();

    // as after a restart of VS Code: new service, new view, same storage
    tree.dispose();
    service = fresh();
    tree = new PortForwardTreeProvider();
    service.setTreeProvider(tree);
    const again = await connectLab(line.port);
    try {
      await service.restoreForwardsForConnection(again);

      expect(tree.getForwardsForConnection(again.id).map((f) => f.direction ?? 'local')).toEqual(['local', 'remote', 'dynamic']);
      expect((await curl([`http://127.0.0.1:${local}/`])).trim()).toBe('alpine-bare');
      expect(await again.exec(fetchOnServer(back))).toBe('this computer');
      expect((await curl(['--socks5-hostname', `127.0.0.1:${proxy}`, 'http://localhost:8080/'])).trim()).toBe('alpine-bare');

      for (const forward of tree.getForwardsForConnection(again.id)) await service.stopForward(forward);
      expect(tree.getForwardsForConnection(again.id)).toEqual([]);
      expect(again.getActiveForwards()).toEqual([]);
      expect(await listening(again, back)).toEqual([]);
      expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    } finally {
      await again.disconnect();
      tree.dispose();
    }
  });

  it('disconnect during the start of forwards leaves no listener', async () => {
    for (let i = 0; i < 5; i++) {
      const connection = await connectLab(LAB.ubuntu);
      const port = await localPort();
      const started = Promise.allSettled([connection.forwardSocks(port), connection.forwardReverse(serverPort(), '127.0.0.1', 1)]);
      await connection.disconnect();
      await started;
      await until(() => refused(port));
      expect(connection.getActiveForwards()).toEqual([]);
      expect(connection.getActiveReverseForwards()).toEqual([]);
    }
  });
});

// ── round 3: bytes that are not SOCKS ──

describe('malformed bytes', () => {
  it('300 random and cut-off openings do not harm the proxy', async () => {
    await withConnection(LAB.bastionA, async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);
      const openings = [
        [5], [5, 1], [5, 0], [4], [4, 1, 0, 80], [5, 1, 0], [5, 1, 0, 5, 1, 0, 3, 200], [5, 1, 0, 5, 1, 0, 4, 1],
        [4, 1, 0, 0, 0, 0, 0, 1, 0, 0], [5, 255], [0], [22, 3, 1, 2, 0],
      ].map((bytes) => Buffer.from(bytes));
      const open = async (i: number): Promise<void> => {
        const noise = crypto.randomBytes(1 + crypto.randomInt(64));
        if (i % 2 === 0) noise[0] = i % 4 === 0 ? 5 : 4;
        const socket = await dial(port);
        socket.on('error', () => undefined);
        socket.resume();
        const gone = new Promise((resolve) => socket.on('close', resolve));
        socket.end(i < openings.length * 5 ? openings[i % openings.length] : noise);
        // random bytes may ask for a name that the server takes long to look up
        const timer = setTimeout(() => socket.destroy(), 15_000);
        await gone;
        clearTimeout(timer);
      };
      // in groups: Windows refuses connections once about 200 wait to be accepted
      for (let start = 0; start < 300; start += 50) {
        await Promise.all(Array.from({ length: 50 }, (_, i) => open(start + i)));
      }
      expect((await curl(['--socks5-hostname', `127.0.0.1:${port}`, 'http://inner:8080/'])).trim()).toBe('inner-a');
    });
  }, 90_000);
});

// ── round 4: repeated, simultaneous and unfinished ──

describe('repeated and simultaneous use', () => {
  it('starts and stops each kind 20 times on the same ports', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const port = await localPort();
      const back = serverPort();
      const target = await webServer('again');
      for (let i = 0; i < 20; i++) {
        await connection.forwardReverse(back, '127.0.0.1', target);
        if (i % 2) await connection.forwardSocks(port);
        else await connection.forwardPort(port, 'localhost', 8080);
        await connection.stopForward(port, i % 2 ? 'dynamic' : 'local');
        await connection.stopForward(back, 'remote');
      }
      await connection.forwardReverse(back, '127.0.0.1', target);
      expect(await connection.exec(fetchOnServer(back))).toBe('again');
      expect(connection.getActiveForwards()).toEqual([]);
    });
  });

  it('20 reverse forwards asked for at once each lead to their own target', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const first = serverPort();
      const ports = Array.from({ length: 20 }, (_, i) => first + i);
      await Promise.all(ports.map(async (port, i) => connection.forwardReverse(port, '127.0.0.1', await webServer(`target ${i}`))));
      const out = await connection.exec(ports.map((port) => `${fetchOnServer(port)}; echo`).join('; '));
      expect(out.trim().split('\n')).toEqual(ports.map((_, i) => `target ${i}`));
    });
  });

  it('asked twice at once, a port is opened once', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const port = await localPort();
      const back = serverPort();
      const results = await Promise.allSettled([
        connection.forwardReverse(back, '127.0.0.1', 1),
        connection.forwardReverse(back, '127.0.0.1', 2),
        connection.forwardSocks(port),
        connection.forwardSocks(port),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected']);
      expect(connection.getActiveReverseForwards()).toEqual([back]);
      expect(connection.getActiveForwards()).toEqual([port]);
    });
  });

  it('takes a request and its first data that arrive in one piece', async () => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const port = await localPort();
      await connection.forwardSocks(port);
      const name = Buffer.from('localhost');
      const answer = await exchange(await dial(port), Buffer.concat([
        Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, Buffer.from([8080 >> 8, 8080 & 255]),
        Buffer.from('GET / HTTP/1.0\r\n\r\n'),
      ]));
      expect(answer.subarray(0, 4)).toEqual(Buffer.from([5, 0, 5, 0]));
      expect(answer.toString()).toMatch(/200 OK[\s\S]*ubuntu/);
    });
  });
});

describe('a target on this computer that neither answers nor refuses', () => {
  const unanswering = '10.255.255.1';

  it.each(['stop', 'disconnect'] as const)('%s while connections wait for it ends them', async (how) => {
    await withConnection(LAB.ubuntu, async (connection) => {
      const back = serverPort();
      await connection.forwardReverse(back, unanswering, 80);
      const waiting = connection
        .exec(`for i in 1 2 3; do timeout 20 busybox nc 127.0.0.1 ${back} </dev/null & done; wait; echo ended`)
        .catch(() => 'ended\n');
      await new Promise((r) => setTimeout(r, 1000));
      const t0 = Date.now();
      if (how === 'stop') await connection.stopForward(back, 'remote');
      else await connection.disconnect();
      expect(await waiting).toContain('ended');
      expect(Date.now() - t0).toBeLessThan(10_000);
    });
  }, 40_000);
});

import * as net from 'net';
import { serveSocksClient, SocksConnect } from './socksServer';

/** A target that echoes, a proxy in front of it, and what the proxy was asked to reach. */
async function setup(options: { fail?: Error & { reason?: number }; timeoutMs?: number; delayMs?: number } = {}) {
  const asked: Array<[string, number]> = [];
  const open = new Set<net.Socket>();
  const target = net.createServer({ allowHalfOpen: true }, (s) => {
    open.add(s);
    s.on('close', () => open.delete(s));
    s.on('error', () => undefined);
    s.pipe(s);
  });
  await listen(target);
  const connect: SocksConnect = (host, port, _from, done) => {
    asked.push([host, port]);
    setTimeout(() => {
      if (options.fail) {
        done(options.fail);
        return;
      }
      const s = net.connect({ host: '127.0.0.1', port: portOf(target), allowHalfOpen: true }, () => done(undefined, s));
    }, options.delayMs ?? 0);
  };
  const proxy = net.createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    serveSocksClient(socket, { connect, handshakeTimeoutMs: options.timeoutMs });
  });
  await listen(proxy);
  return {
    asked,
    port: portOf(proxy),
    open,
    close: async () => {
      for (const s of open) s.destroy();
      await Promise.all([proxy, target].map((s) => new Promise((r) => s.close(r))));
    },
  };
}

function listen(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
}
const portOf = (server: net.Server): number => (server.address() as net.AddressInfo).port;

/** Send chunks with a pause between them, half-close, and collect everything until the proxy closes. */
function talk(port: number, chunks: Array<Buffer | number[]>, end = true): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const received: Buffer[] = [];
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }, async () => {
      for (const chunk of chunks) {
        socket.write(Buffer.from(chunk));
        await new Promise((r) => setTimeout(r, 5));
      }
      if (end) socket.end();
    });
    socket.on('data', (d) => received.push(d));
    socket.on('end', () => socket.end());
    socket.on('close', () => resolve(Buffer.concat(received)));
    socket.on('error', reject);
  });
}

const GREETING = [5, 1, 0];
const port80 = [0, 80];
const name = (text: string): number[] => [...Buffer.from(text)];
const OK5 = [5, 0, 0, 1, 0, 0, 0, 0, 0, 0];
const reply5 = (code: number): number[] => [5, code, 0, 1, 0, 0, 0, 0, 0, 0];

describe('SOCKS proxy', () => {
  let proxy: Awaited<ReturnType<typeof setup>>;
  afterEach(() => proxy.close());

  it.each([
    ['IPv4', [5, 1, 0, 1, 10, 1, 2, 3, ...port80], '10.1.2.3'],
    ['a name', [5, 1, 0, 3, 5, ...name('inner'), ...port80], 'inner'],
    ['IPv6', [5, 1, 0, 4, 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, ...port80], 'fd00:0:0:0:0:0:0:1'],
  ])('SOCKS5 connects to %s and carries the data', async (_kind, request, host) => {
    proxy = await setup();
    const got = await talk(proxy.port, [GREETING, request, name('hello')]);
    expect([...got]).toEqual([5, 0, ...OK5, ...name('hello')]);
    expect(proxy.asked).toEqual([[host, 80]]);
  });

  it('accepts a request that arrives one byte at a time', async () => {
    proxy = await setup();
    const bytes = [...GREETING, 5, 1, 0, 3, 5, ...name('inner'), 0x1f, 0x90, ...name('abc')];
    const got = await talk(proxy.port, bytes.map((b) => [b]));
    expect([...got]).toEqual([5, 0, ...OK5, ...name('abc')]);
    expect(proxy.asked).toEqual([['inner', 8080]]);
  });

  it('keeps data that is sent together with greeting and request, also while the target is still opening', async () => {
    proxy = await setup({ delayMs: 50 });
    const payload = Buffer.alloc(300_000, 7);
    const got = await talk(proxy.port, [[...GREETING, 5, 1, 0, 1, 127, 0, 0, 1, ...port80, ...payload]]);
    expect(got.subarray(12).equals(payload)).toBe(true);
  });

  it.each([
    ['SOCKS4', [4, 1, ...port80, 10, 0, 0, 9, ...name('me'), 0], '10.0.0.9'],
    ['SOCKS4a', [4, 1, ...port80, 0, 0, 0, 1, 0, ...name('inner'), 0], 'inner'],
  ])('%s connects', async (_kind, request, host) => {
    proxy = await setup();
    const got = await talk(proxy.port, [request, name('hi')]);
    expect([...got]).toEqual([0, 0x5a, 0, 0, 0, 0, 0, 0, ...name('hi')]);
    expect(proxy.asked).toEqual([[host, 80]]);
  });

  it.each([
    ['BIND', [GREETING, [5, 2, 0, 1, 127, 0, 0, 1, ...port80]], [5, 0, ...reply5(7)]],
    ['UDP ASSOCIATE', [GREETING, [5, 3, 0, 1, 127, 0, 0, 1, ...port80]], [5, 0, ...reply5(7)]],
    ['an unknown address type', [GREETING, [5, 1, 0, 9, 1, 2, 3, 4]], [5, 0, ...reply5(8)]],
    ['an empty name', [GREETING, [5, 1, 0, 3, 0, ...port80]], [5, 0, ...reply5(1)]],
    ['only login methods that need a password', [[5, 1, 2]], [5, 0xff]],
    ['SOCKS4 BIND', [[4, 2, ...port80, 10, 0, 0, 9, 0]], [0, 0x5b, 0, 0, 0, 0, 0, 0]],
    ['not SOCKS at all', [name('GET / HTTP/1.1\r\n\r\n')], []],
  ])('refuses %s', async (_kind, chunks, expected) => {
    proxy = await setup();
    const got = await talk(proxy.port, chunks, false);
    expect([...got]).toEqual(expected);
    expect(proxy.asked).toEqual([]);
  });

  it.each([
    [1, 'open failed', 2],
    [2, 'Connection refused', 5],
    [2, 'Name or service not known', 4],
    [2, 'Network is unreachable', 3],
    [4, 'resource shortage', 1],
  ])('answers a refused channel (reason %s, %s) with code %s', async (reason, text, code) => {
    proxy = await setup({ fail: Object.assign(new Error(`(SSH) Channel open failure: ${text}`), { reason }) });
    const got = await talk(proxy.port, [GREETING, [5, 1, 0, 1, 127, 0, 0, 1, ...port80]], false);
    expect([...got]).toEqual([5, 0, ...reply5(code)]);
  });

  it('drops a client that says nothing', async () => {
    proxy = await setup({ timeoutMs: 100 });
    const started = Date.now();
    expect(await talk(proxy.port, [], false)).toHaveLength(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    await new Promise((r) => setTimeout(r, 20)); // the close event of the proxy's side
    expect(proxy.open.size).toBe(0);
  });

  it('drops a client that sends a name without end', async () => {
    proxy = await setup();
    const endless = [4, 1, ...port80, 10, 0, 0, 9, ...new Array(2000).fill(65)];
    expect(await talk(proxy.port, [endless], false).catch(() => Buffer.alloc(0))).toHaveLength(0);
  });

  it('does not drop a quiet client after the request', async () => {
    proxy = await setup({ timeoutMs: 100 });
    const got = await new Promise<Buffer>((resolve) => {
      const socket = net.connect(proxy.port, '127.0.0.1', async () => {
        socket.write(Buffer.from([...GREETING, 5, 1, 0, 1, 127, 0, 0, 1, ...port80]));
        await new Promise((r) => setTimeout(r, 300));
        socket.end(Buffer.from('late'));
      });
      const received: Buffer[] = [];
      socket.on('data', (d) => received.push(d));
      socket.on('close', () => resolve(Buffer.concat(received)));
    });
    expect(got.subarray(12).toString()).toBe('late');
  });
});

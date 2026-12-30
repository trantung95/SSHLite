/**
 * Every route in use at the same time, each with all kinds of work: transfers, searches, commands and
 * port forwards in the three directions share the one connection that goes through a jump host or proxy.
 * Two servers have the same name and the same files, so anything that ends up at the wrong one shows.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { localFolder, localUri, useRealFiles } from '../__mocks__/realFiles';
import { SSHConnection } from '../connection/SSHConnection';
import { UploadService } from '../services/UploadService';
import { IHostConfig } from '../types';
import { asRoot, removeThrowAway, throwAway } from './labFiles';
import { LAB, connectLab, useMemoryState } from './labServers';

jest.setTimeout(180000);
const window = vscode.window as any;
const A = `testuser@127.0.0.1:${LAB.bastionA}`;
const B = `testuser@127.0.0.1:${LAB.bastionB}`;
const ROUTES: Array<[string, string, Partial<IHostConfig>]> = [
  ['jump host A', 'inner-a', { host: 'inner', proxyJump: A }],
  ['jump host B', 'inner-b', { host: 'inner', proxyJump: B }],
  ['two jump hosts', 'deep', { host: 'deep', proxyJump: `${A},inner` }],
  ['SOCKS5 proxy', 'inner-a', { host: 'inner', proxyUrl: `socks5://127.0.0.1:${LAB.socks}` }],
  ['HTTP proxy', 'inner-a', { host: 'inner', proxyUrl: `http://127.0.0.1:${LAB.httpProxy}` }],
];
const sha = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
const connections: SSHConnection[] = [];
const errors: string[] = [];
const cleanups: Array<() => unknown> = [];

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { (server as http.Server).closeAllConnections?.(); server.close(r); }));
  return (server.address() as net.AddressInfo).port;
}
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}
/** The first line that a port of this computer says; `ask` is sent first. */
const says = (port: number, ask?: Buffer): Promise<string> => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1');
  let text = '';
  socket.setTimeout(20000, () => socket.destroy(new Error(`port ${port} says nothing`)));
  socket.on('error', reject).on('close', () => resolve(text)).on('data', (d) => {
    text += d.toString('latin1');
    if (text.includes('SSH-2.0')) { socket.destroy(); }
  });
  if (ask) { socket.write(ask); }
});

beforeAll(async () => {
  useMemoryState();
  useRealFiles();
  window.showInformationMessage.mockResolvedValue('Yes, Connect');
  window.showWarningMessage.mockResolvedValue(undefined);
  window.showErrorMessage.mockImplementation(async (text: string) => { errors.push(text); });
  window.withProgress.mockImplementation(async (_o: unknown, task: any) => task({ report: () => undefined }, new vscode.CancellationTokenSource().token));
  window.showInputBox.mockResolvedValue('testpass'); // jump hosts
  for (const [name, , route] of ROUTES) { connections.push(await connectLab(22, { name, ...route })); }
});
afterAll(async () => {
  await Promise.all(connections.map((c) => c.disconnect()));
  for (const cleanup of cleanups) { await cleanup(); }
});

it('five routes are five connections, and each leads to its own server', async () => {
  expect(new Set(connections.map((c) => c.id)).size).toBe(ROUTES.length);
  expect(await Promise.all(connections.map(async (c) => (await c.exec('cat ~/whoami.txt')).trim()))).toEqual(ROUTES.map((r) => r[1]));
});

it.each([1, 2, 3])('round %i: transfers, searches, commands and forwards on all routes at once', async (round) => {
  await Promise.all(connections.map(async (c, i) => {
    const [name, server] = ROUTES[i];
    const base = `/tmp/mixed-${process.pid}-${i}`;
    const word = `needle-${i}-${round}`;
    const big = crypto.randomBytes(12 * 1024 * 1024);
    const local = localFolder({ 'site/big.bin': big, 'site/a b/it\'s.txt': `${word} ${name}`, 'site/empty/': '' });
    cleanups.push(() => fs.rmSync(local, { recursive: true, force: true }));
    await c.exec(`rm -rf ${base}; mkdir ${base}`);
    const web = await listen(http.createServer((_q, r) => r.end(`${word} from here`)));
    const [there, socks, fromServer] = [await freePort(), await freePort(), 24000 + i * 10 + round];
    try {
      await UploadService.getInstance().upload(c, base, [{ uri: localUri(path.join(local, 'site')) }]);
      await Promise.all([
        // A transfer each way while the rest goes on
        (async () => expect(sha(await c.readFile(`${base}/site/big.bin`))).toBe(sha(big)))(),
        (async () => {
          await c.writeFile(`${base}/copy.bin`, big);
          expect((await c.exec(`sha256sum ${base}/copy.bin`)).split(' ')[0]).toBe(sha(big));
        })(),
        (async () => {
          const found = await c.searchFiles(base, word, { searchContent: true });
          expect(found.map((f: { path: string }) => f.path)).toEqual([`${base}/site/a b/it's.txt`]);
        })(),
        (async () => {
          await c.setMode(`${base}/site/a b/it's.txt`, 0o640);
          expect(await c.getMode(`${base}/site/a b/it's.txt`)).toBe(0o640);
        })(),
        ...Array.from({ length: 8 }, async (_, n) => expect(await c.exec(`cat ~/whoami.txt; echo ${n}`)).toBe(`${server}\n${n}\n`)),
        (async () => {
          await c.forwardPort(there, '127.0.0.1', 22);
          expect(await says(there)).toContain('SSH-2.0');
          await c.stopForward(there);
        })(),
        (async () => {
          await c.forwardSocks(socks);
          const ask = Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, 9]), Buffer.from('localhost'), Buffer.from([0, 22])]);
          expect(await says(socks, ask)).toContain('SSH-2.0');
          await c.stopForward(socks, 'dynamic');
        })(),
        (async () => {
          await c.forwardReverse(fromServer, '127.0.0.1', web);
          expect(await c.exec(`curl -s http://127.0.0.1:${fromServer}/ || wget -qO- http://127.0.0.1:${fromServer}/`)).toBe(`${word} from here`);
          await c.stopForward(fromServer, 'remote');
        })(),
      ]);
    } finally {
      await c.exec(`rm -rf ${base}`);
    }
  }));
  expect(errors).toEqual([]);
});

it('one route is cut while all work: only that one ends', async () => {
  const lost = connections[4];
  const work = connections.slice(0, 4).map((c) => c.exec('sleep 2; cat ~/whoami.txt'));
  const cut = lost.exec('sleep 30; echo still here').then(() => 'finished', () => 'ended');
  await lost.disconnect();
  expect((await Promise.all(work)).map((t) => t.trim())).toEqual(ROUTES.slice(0, 4).map((r) => r[1]));
  expect(await cut).toBe('ended');
});

describe('a server with GatewayPorts yes', () => {
  afterAll(() => removeThrowAway('gateway'));

  it('a reverse forward works, and can be stopped and opened again', async () => {
    const container = await throwAway('gateway', 'rocky', 23190);
    // The SSH server is the first process of the container, and reads its settings again
    asRoot(container, 'sed -i "s/^GatewayPorts.*/GatewayPorts yes/" /opt/lab/sshd_config && kill -HUP 1');
    await new Promise((r) => setTimeout(r, 1500));
    const c = await connectLab(23190, { name: 'gateway' });
    connections.push(c);
    const web = await listen(http.createServer((_q, r) => r.end('hello')));
    const listening = () => asRoot(container, "grep -E ':5DD4 0+:0000 0A' /proc/net/tcp /proc/net/tcp6 || true");
    for (let i = 0; i < 2; i++) {
      await c.forwardReverse(24020, '127.0.0.1', web);
      expect(listening()).toMatch(/0{8}:5DD4/); // every address, as the server wants it
      expect(await c.exec('curl -s http://127.0.0.1:24020/')).toBe('hello');
      await c.stopForward(24020, 'remote');
      expect(listening()).toBe('');
    }
  });
});

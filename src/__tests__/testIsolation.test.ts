// @author hybr8
/**
 * Tests must never read the developer's real home folder or reach a real server:
 * activating the extension loads ~/.ssh/config, and a connect test would then dial
 * whatever host happens to be listed first. See scripts/test-isolation.js.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

const repoRoot = path.join(__dirname, '..', '..');

function connectError(options: net.NetConnectOpts): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(options);
    socket.on('connect', () => { socket.destroy(); resolve('connected'); });
    socket.on('error', (error) => resolve(error.message));
  });
}

describe('test isolation', () => {
  it('uses a private home and temp folder with no SSH configuration', () => {
    const root = process.env.SSHLITE_TEST_ROOT as string;
    expect(root).toBeTruthy();
    expect(os.homedir().startsWith(root)).toBe(true);
    expect(os.tmpdir().startsWith(root)).toBe(true);
    expect(path.basename(os.tmpdir())).toBe(`w${process.env.JEST_WORKER_ID}`); // one per worker, they run at the same time
    expect(fs.existsSync(path.join(os.homedir(), '.ssh', 'config'))).toBe(false);
  });

  // 192.0.2.0/24 is reserved for documentation: nothing answers there even without the guard.
  it.each([
    ['an address', { host: '192.0.2.1', port: 22 }],
    ['a host name', { host: 'server.invalid', port: 22 }],
    ['the Windows SSH agent', { path: '\\\\.\\pipe\\openssh-ssh-agent' }],
  ])('refuses to connect to %s', async (_label, options) => {
    expect(await connectError(options as net.NetConnectOpts)).toContain('outside this computer');
  });

  it('still allows servers on this computer', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    expect(await connectError({ host: '127.0.0.1', port })).toBe('connected');
    await new Promise((resolve) => server.close(resolve));
  });

  it('is loaded by every Jest config', () => {
    const configs = fs.readdirSync(repoRoot).filter((name) => /^jest\..*config\.js$/.test(name));
    expect(configs.length).toBeGreaterThanOrEqual(8);
    for (const name of configs) {
      expect([name, fs.readFileSync(path.join(repoRoot, name), 'utf8').includes("require('./scripts/test-isolation')")]).toEqual([name, true]);
    }
  });
});

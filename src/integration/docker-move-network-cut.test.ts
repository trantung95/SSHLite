/**
 * Docker integration test - a move on a network that is slow, stalls or drops (issue #18).
 *
 * The connection runs through Toxiproxy (2226 -> slow-backend:22), so the link is really cut
 * while the server is really moving. It has its own proxy: docker-ssh-reveal.test.ts uses the
 * one on 2206 at the same time. The one rule in every case: no file and no edit may be
 * lost, and a move that did not finish is never reported as done.
 *
 * Run: npm run test:docker
 */
import * as vscode from 'vscode';
import { execFileSync } from 'child_process';
import { SSHConnection } from '../connection/SSHConnection';
import { FileTreeProvider } from '../providers/FileTreeProvider';
import { AnyConn, drag, fileItem, makeSsh, openEditor, register, setUpRealConnections, sleep, unregister } from './moveTestHelpers';

const BACKEND = 'hybr8-prod-slow-backend';
const stamp = `${Date.now()}`;
const base = `/tmp/cut_${stamp}`;
const shm = `/dev/shm/cut_${stamp}`;

async function proxy(method: string, path: string, body?: unknown): Promise<void> {
  const res = await fetch(`http://127.0.0.1:8474/proxies${path}`, { method, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok && method !== 'DELETE') { throw new Error(`toxiproxy ${method} ${path}: ${res.status} ${await res.text()}`); }
}
const cut = () => proxy('POST', '/cut', { enabled: false });
const toxic = (type: string, stream: string, attributes: object) => proxy('POST', '/cut/toxics', { name: `${type}_${stream}`, type, stream, attributes });
const heal = async () => {
  for (const t of ['latency_downstream', 'bandwidth_downstream', 'bandwidth_upstream', 'timeout_downstream', 'timeout_upstream']) {
    await proxy('DELETE', `/cut/toxics/${t}`);
  }
  await proxy('POST', '/cut', { enabled: true });
};
/** Look at the server directly, not through the link under test. */
const onServer = (script: string) => execFileSync('docker', ['exec', BACKEND, 'sh', '-c', script]).toString().trim();

describe('issue #18 - a move while the network fails (e2e)', () => {
  let far: SSHConnection;
  let near: SSHConnection;
  let provider: FileTreeProvider;
  const showError = vscode.window.showErrorMessage as jest.Mock;
  const errors = () => showError.mock.calls.map((c) => String(c[0])).join('\n');
  const setStatus = vscode.window.setStatusBarMessage as jest.Mock;
  const saidMoved = () => setStatus.mock.calls.some((c) => /Moved/.test(String(c[0])));

  beforeAll(async () => {
    setUpRealConnections();
    await proxy('DELETE', '/cut');
    await proxy('POST', '', { name: 'cut', listen: '0.0.0.0:2226', upstream: 'slow-backend:22' });
    near = makeSsh('cut-near', 2201, 'testuser', 'testpass');
    await near.connect();
    register(near);
    provider = new FileTreeProvider();
    await near.exec(`mkdir -p ${base}`);
  }, 120000);

  beforeEach(async () => {
    await heal();
    far = makeSsh('cut-far', 2226, 'testuser', 'testpass');
    await far.connect();
    register(far);
    onServer(`rm -rf ${base} ${shm}; mkdir -p ${base}/src ${base}/dst ${shm}; chown -R testuser ${base} ${shm}`);
    await near.exec(`rm -rf ${base}/*`);
    showError.mockClear();
    setStatus.mockClear();
  }, 60000);

  afterEach(async () => {
    await heal();
    onServer(`rm -f /usr/local/bin/mv; rm -rf ${base} ${shm}`);
    await unregister(far);
  }, 60000);

  afterAll(async () => {
    provider?.dispose();
    await near?.exec(`rm -rf ${base}`).catch(() => undefined);
    await unregister(near);
  });

  /** Make the server's own mv take `seconds`, so the cut lands in the middle of it. */
  const slowMv = (seconds: number) => onServer(
    `real=$(PATH=/usr/bin:/bin command -v mv); mkdir -p /usr/local/bin; printf '#!/bin/sh\\nsleep ${seconds}\\nexec %s "$@"\\n' $real > /usr/local/bin/mv; chmod 755 /usr/local/bin/mv`
  );

  it('link cut while the server runs mv: reported as unfinished, the file survives', async () => {
    onServer(`echo precious > ${base}/src/a.txt; chown testuser ${base}/src/a.txt`);
    slowMv(3);
    expect((await far.exec('command -v mv')).trim()).toBe('/usr/local/bin/mv');
    const moving = drag(provider, [fileItem(far, `${base}/src/a.txt`, false)], fileItem(far, shm, true));
    await sleep(1500);
    await cut();
    await moving;
    expect(errors()).toMatch(/connection lost|Not connected|check both/i);
    expect(saidMoved()).toBe(false);
    await sleep(3500);
    expect(onServer(`cat ${base}/src/a.txt ${shm}/a.txt 2>/dev/null || true`)).toBe('precious');
  }, 60000);

  it.each(['reading the source', 'writing the destination'])('link cut while %s of a move to another server: the source stays whole', async (when) => {
    const [src, dst]: AnyConn[] = when === 'reading the source' ? [far, near] : [near, far];
    const make = `mkdir -p ${base}/src/tree; for i in 1 2 3 4; do head -c 1500000 /dev/urandom > ${base}/src/tree/$i.bin; done; mkdir -p ${base}/dst`;
    if (src === far) { onServer(`${make}; chown -R testuser ${base}`); } else { await near.exec(make); }
    const sums = async () => (src === far ? onServer : (c: string) => near.exec(c))(`cd ${base}/src/tree && md5sum *`);
    const before = (await sums()).trim();
    await toxic('bandwidth', src === far ? 'downstream' : 'upstream', { rate: 1000 });
    const dest = src === far ? `${base}/dst` : `${base}/dst`;
    if (src === far) { await near.exec(`mkdir -p ${dest}`); }
    const moving = drag(provider, [fileItem(src, `${base}/src/tree`, true)], fileItem(dst, dest, true));
    await sleep(3000);
    await cut();
    await moving;
    expect(errors()).toMatch(/Failed to move tree/);
    expect(saidMoved()).toBe(false);
    expect((await sums()).trim()).toBe(before);
  }, 120000);

  it('an edit saved during a move that then loses its link is kept and reported, never sent to a wrong place', async () => {
    onServer(`echo v1 > ${base}/src/e.txt; chown testuser ${base}/src/e.txt`);
    slowMv(3);
    const editor = openEditor(far, `${base}/src/e.txt`);
    const moving = drag(provider, [fileItem(far, `${base}/src/e.txt`, false)], fileItem(far, shm, true));
    await sleep(700);
    editor.save('v2');
    await sleep(900);
    await cut();
    await moving;
    await editor.uploaded().catch(() => undefined);
    expect(errors()).toMatch(/Failed to save e.txt/);
    await sleep(3500);
    expect(onServer(`cat ${base}/src/e.txt ${shm}/e.txt 2>/dev/null || true`)).toBe('v1');

    // Reconnected: saving again must work.
    await heal();
    await unregister(far);
    far = makeSsh('cut-far', 2226, 'testuser', 'testpass');
    await far.connect();
    register(far);
    editor.save('v3');
    await editor.uploaded();
    expect(onServer(`cat ${editor.place.remotePath}`)).toBe('v3');
    editor.close();
  }, 60000);

  it('a link that stalls without closing ends in an error, not in an endless move', async () => {
    onServer(`echo precious > ${base}/src/s.txt; chown testuser ${base}/src/s.txt`);
    slowMv(2);
    const started = Date.now();
    const moving = drag(provider, [fileItem(far, `${base}/src/s.txt`, false)], fileItem(far, shm, true));
    await sleep(1000);
    await toxic('timeout', 'downstream', { timeout: 0 });
    await toxic('timeout', 'upstream', { timeout: 0 });
    await moving;
    expect(Date.now() - started).toBeLessThan(150000);
    expect(errors()).toMatch(/Failed to move s.txt/);
    expect(onServer(`cat ${base}/src/s.txt ${shm}/s.txt 2>/dev/null || true`)).toBe('precious');
  }, 200000);

  it('400 ms latency: edits before, during and after a move end up in the new place, in order', async () => {
    onServer(`echo v0 > ${base}/src/l.txt; chown testuser ${base}/src/l.txt`);
    await toxic('latency', 'downstream', { latency: 400, jitter: 200 });
    const editor = openEditor(far, `${base}/src/l.txt`);
    editor.save('before');
    const moving = drag(provider, [fileItem(far, `${base}/src/l.txt`, false)], fileItem(far, shm, true));
    for (let i = 0; i < 6; i++) { await sleep(600); editor.save(`edit ${i}`); }
    await moving;
    editor.save('after');
    await editor.uploaded();
    expect(errors()).toBe('');
    expect(onServer(`cat ${shm}/l.txt; ls ${base}/src`)).toBe('after');
    editor.close();
  }, 60000);
});

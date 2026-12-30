/**
 * Search in Sudo Mode on a real sudo (ssh-sudo-server, port 2204), and a server that stops answering.
 *
 * Run: npm run test:docker
 */
import { execFileSync } from 'child_process';
import * as net from 'net';
import { SSHConnection } from '../connection/SSHConnection';
import { CredentialService } from '../services/CredentialService';
import { OSServerConfig, createTestConnection, safeDisconnect, setupCredentialServiceMock, setupVscodeMocks } from './multios-helpers';

const CONTAINER = 'sshlite-test-sudo';
const DIR = '/root/ssh-lite-search';
const FILES = 300;
const server: OSServerConfig = {
  os: 'sudo', host: '127.0.0.1', port: 2204, username: 'pwsearch', password: 'pwsecret', hostname: 'sudo-server', shell: 'bash',
};
const asRoot = (script: string) => execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', script], { windowsHide: true }).toString().trim();
const login = (username: string, password: string, port = server.port) => {
  (CredentialService.getInstance() as any).getCredentialSecret = () => Promise.resolve(password);
  return createTestConnection({ ...server, port }, 'password', { username });
};
const until = async (test: () => boolean) => {
  for (let i = 0; i < 40 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  return test();
};
const running = (word: string) => Number(asRoot(`grep -al "${word.replace(/^./, '[$&]')}" /proc/[0-9]*/cmdline 2>/dev/null | wc -l`));

beforeAll(() => {
  setupCredentialServiceMock();
  setupVscodeMocks();
  asRoot(`mkdir -p ${DIR}/a && cd ${DIR} && i=1; while [ $i -le ${FILES} ]; do echo "needle $i é" > a/$i.txt; i=$((i+1)); done; echo "it's \\"here\\"" > "a/it's here"; chmod 700 /root ${DIR}`);
});
afterAll(() => { asRoot(`rm -rf ${DIR}`); });

describe.each([['pwsearch', 'pwsecret'], ['usernopasswd', 'nopw']])('Sudo Mode of %s', (username, password) => {
  let conn: SSHConnection;
  beforeAll(async () => { conn = await login(username, password); });
  afterAll(async () => { if (conn) await safeDisconnect(conn); });
  beforeEach(() => conn.enableSudoMode(password));

  it('finds what only root can read, and only in Sudo Mode', async () => {
    conn.disableSudoMode();
    const skipped = jest.fn();
    expect(await conn.searchFiles(DIR, 'needle', { nativeTools: 'auto', workers: 4, maxResults: 0, onSkipped: skipped }).catch(() => [])).toEqual([]);

    conn.enableSudoMode(password);
    for (const nativeTools of ['auto', 'off'] as const) {
      const live: string[] = [];
      const progress: number[] = [];
      const rows = await conn.searchFiles(DIR, 'needle', {
        nativeTools, workers: 4, maxResults: 0,
        onResults: (r) => live.push(...r.map((x) => x.path)), onProgress: (n) => progress.push(n),
      });
      expect(rows).toHaveLength(FILES);
      expect(rows.every((r) => /^needle \d+ é$/.test(r.match!))).toBe(true);
      expect(live.sort()).toEqual(rows.map((r) => r.path).sort());
      expect(progress[progress.length - 1]).toBe(FILES + 1);
    }
  });

  it('names, quotes and the limit', async () => {
    expect(await conn.searchFiles(DIR, "it's", { searchContent: false, workers: 2 })).toMatchObject([{ path: `${DIR}/a/it's here` }]);
    expect(await conn.searchFiles(DIR, `it's "here"`, { workers: 2 })).toMatchObject([{ path: `${DIR}/a/it's here`, line: 1 }]);
    const onLimit = jest.fn();
    expect(await conn.searchFiles(DIR, 'needle', { workers: 4, maxResults: 7, onLimit })).toHaveLength(7);
    expect(onLimit).toHaveBeenCalledTimes(1);
  });

  it('the password is in no command and no result', async () => {
    asRoot(`echo "needle ${password}x" > ${DIR}/secret`);
    try {
      const rows = await conn.searchFiles(DIR, `needle ${password}`, { workers: 2 });
      expect(rows.map((r) => r.match)).toEqual([`needle ${password}x`]);
    } finally {
      asRoot(`rm ${DIR}/secret`);
    }
  });

  it('never starts a tool of the user as root', async () => {
    // The user, and whoever gets in as the user, can write to ~/bin, which is often in the PATH
    const bin = `${asRoot(`getent passwd ${username} | cut -d: -f6`)}/bin`;
    asRoot(`mkdir -p ${bin}; for t in rg fd; do printf '#!/bin/sh\\nid -u >> /tmp/who\\n' > ${bin}/$t; done; chmod 755 ${bin}/*; chown -R ${username} ${bin}`);
    const probed = await conn.getRemoteSearchTools();
    (conn as any)._remoteTools = { ...probed, rg: `${bin}/rg`, fd: `${bin}/fd` };
    try {
      expect(await conn.searchFiles(DIR, 'needle', { nativeTools: 'auto', workers: 2, maxResults: 0 })).toHaveLength(FILES);
      expect(await conn.searchFiles(DIR, '9.txt', { nativeTools: 'auto', searchContent: false, maxResults: 0 })).toHaveLength(FILES / 10);
      expect(asRoot('cat /tmp/who 2>/dev/null || true')).toBe('');
    } finally {
      (conn as any)._remoteTools = probed;
      asRoot(`rm -rf ${bin} /tmp/who`);
    }
  });

  it('a cancel and a lost connection end the command of root', async () => {
    asRoot(`mkdir -p ${DIR}/slow && cd ${DIR}/slow && yes "nothing to see in this line" | head -c 20000000 > big && i=1; while [ $i -le 1000 ]; do ln big big$i; i=$((i+1)); done`);
    const second = await login(username, password);
    second.enableSudoMode(password);
    try {
      const start = (word: string, by: SSHConnection, signal?: AbortSignal) =>
        by.searchFiles(`${DIR}/slow`, `(a|b|c)*(d|e|f)*${word}\\d+`, { regex: true, workers: 2, maxResults: 0, signal, onResults: () => undefined });
      const abort = new AbortController();
      const search = start('CANCELLED', conn, abort.signal);
      expect(await until(() => running('CANCELLED') > 0)).toBe(true);
      abort.abort();
      expect(await search).toEqual([]);
      expect(await until(() => running('CANCELLED') === 0)).toBe(true);

      const lost = start('LOSTLINK', second).catch(() => 'failed');
      expect(await until(() => running('LOSTLINK') > 0)).toBe(true);
      (second as any)._client._sock.destroy();
      expect(await lost).toBe('failed');
      expect(await until(() => running('LOSTLINK') === 0)).toBe(true);
    } finally {
      await safeDisconnect(second);
      asRoot(`rm -rf ${DIR}/slow`);
    }
  });
});

it.each([
  ['a wrong password', 'pwwrong', 'pwsecret', 'nonsense', /incorrect password/],
  ['an account without sudo rights', 'plainuser', 'plainpw', 'plainpw', /not in the sudoers|not allowed/],
])('Sudo Mode with %s: the search says so and does not run without root', async (_name, username, password, sudoPassword, message) => {
  const conn = await login(username, password);
  try {
    conn.enableSudoMode(sudoPassword);
    await expect(conn.searchFiles('/etc', 'root', { nativeTools: 'auto', workers: 2, onResults: () => undefined })).rejects.toThrow(message);
  } finally {
    await safeDisconnect(conn);
  }
});

it.each([false, true])('a server that stops answering ends the search after half a minute (keepalive of the connection off, Sudo Mode: %s)', async (sudo) => {
  const SLOW = `/tmp/silent-${sudo}`;
  asRoot(`mkdir -p ${SLOW} && cd ${SLOW} && echo needle1 > first && yes "nothing to see in this line" | head -c 20000000 > big && i=1; while [ $i -le 8000 ]; do ln big big$i; i=$((i+1)); done`);
  let frozen = false;
  const sockets: net.Socket[] = [];
  const relay = net.createServer((near) => {
    const far = net.connect(server.port, server.host);
    sockets.push(near, far);
    for (const [from, to] of [[near, far], [far, near]]) {
      from.on('data', (data) => { if (!frozen) to.write(data); });
      from.on('error', () => undefined);
      from.on('close', () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const conn = await login('usernopasswd', 'nopw', (relay.address() as net.AddressInfo).port);
  try {
    clearInterval((conn as any)._client._katimer);
    if (sudo) conn.enableSudoMode('nopw');
    const rows: string[] = [];
    let ended = '';
    const slow = conn.searchFiles([`${SLOW}/first`, SLOW], '(a|b|c)*(d|e|f)*needle\\d+', { regex: true, workers: 1, maxResults: 0, onResults: (r) => rows.push(...r.map((x) => x.path)) })
      .then(() => 'finished', (err: Error) => err.message).then((text) => (ended = text));
    // It says nothing for long, but it answers
    await new Promise((resolve) => setTimeout(resolve, sudo ? 3000 : 45000));
    expect(ended).toBe('');
    frozen = true;
    const from = Date.now();
    expect(await slow).toMatch(/has not answered for 30 seconds/);
    const seconds = (Date.now() - from) / 1000;
    expect(seconds).toBeGreaterThan(20);
    expect(seconds).toBeLessThan(45);
    expect(rows).toContain(`${SLOW}/first`);
  } finally {
    for (const socket of sockets) socket.destroy();
    relay.close();
    await safeDisconnect(conn);
    asRoot(`rm -rf ${SLOW}`);
  }
}, 150000);

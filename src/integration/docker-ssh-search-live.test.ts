/**
 * A search that is followed while it runs, on real servers: ripgrep and GNU tools (port 2207),
 * busybox (2208), GNU tools of Debian (2217). One command searches a whole folder; the caller
 * gets the rows while it runs, the number of files that were read, and an exact limit.
 *
 * Run: npm run test:docker:search-tools
 */
import { execFileSync } from 'child_process';
import { SSHConnection } from '../connection/SSHConnection';
import { shCommand } from '../utils/remoteShell';
import { OSServerConfig, createTestConnection, safeDisconnect, setupCredentialServiceMock, setupVscodeMocks } from './multios-helpers';

const server = (os: string): Omit<OSServerConfig, 'port'> => ({ os, host: '127.0.0.1', username: 'testuser', password: 'testpass', hostname: os, shell: 'ash' });
const SERVERS: Array<[string, OSServerConfig]> = [
  ['ripgrep', { ...server('search-tools'), port: 2207 }],
  ['busybox', { ...server('search-busybox'), port: 2208 }],
  ['GNU grep', { ...server('search-gnu'), port: 2217 }],
];
const DIR = '/home/testuser/searchlive';
const FILES = 1200;

beforeAll(() => {
  setupCredentialServiceMock();
  setupVscodeMocks();
});

describe.each(SERVERS)('%s', (_name, config) => {
  let conn: SSHConnection;
  beforeAll(async () => {
    conn = await createTestConnection(config);
    await conn.exec(shCommand(`rm -rf ${DIR}; mkdir -p ${DIR}/a ${DIR}/b && cd ${DIR} && i=1; while [ $i -le ${FILES} ]; do echo "needle $i" > a/$i.txt; i=$((i+1)); done; echo needle > "b/two
lines"; echo nothing > b/other`));
  });
  afterAll(async () => {
    if (!conn) return;
    await conn.exec(`rm -rf ${DIR}`);
    await safeDisconnect(conn);
  });

  const follow = async (path: string | string[], options: Parameters<SSHConnection['searchFiles']>[2] = {}) => {
    const live: string[] = [];
    const progress: number[] = [];
    let limits = 0;
    const text = (r: { path: string; line?: number }) => `${r.path}:${r.line ?? ''}`;
    const rows = await conn.searchFiles(path, 'needle', {
      nativeTools: 'auto', maxResults: 0, ...options,
      onResults: (r) => live.push(...r.map(text)), onProgress: (n) => progress.push(n), onLimit: () => limits++,
    });
    return { rows: rows.map(text).sort(), live: live.sort(), progress, limits };
  };

  it.each([1, 2, 10])('%i workers: every row once, and every file counted', async (workers) => {
    for (const nativeTools of ['auto', 'off'] as const) {
      const { rows, live, progress, limits } = await follow(DIR, { workers, nativeTools });
      expect(rows).toHaveLength(FILES + 1);
      expect(new Set(rows).size).toBe(FILES + 1);
      expect(live).toEqual(rows);
      expect(progress[progress.length - 1]).toBe(FILES + 2);
      expect(limits).toBe(0);
    }
  });

  it('the first rows arrive while the server still reads, with several processes at once', async () => {
    // The hit is in the first folder; then come 60 files of 20 MB without one
    await conn.exec(shCommand(`mkdir -p ${DIR}/first ${DIR}/slow && cd ${DIR}/slow && echo needle > ../first/hit && yes "nothing to see in this line" | head -c 20000000 > big && i=1; while [ $i -le 60 ]; do ln big big$i; i=$((i+1)); done`));
    try {
      const readers = async () => Number((await conn.exec(shCommand('ps -ef 2>/dev/null | grep -E "[g]rep .*needle|[r]g .*needle" | grep -vcE "xargs|sh -c" || true'))).trim());
      let first = 0;
      let end = 0;
      let most = 0;
      const search = conn.searchFiles([`${DIR}/first`, `${DIR}/slow`], 'needle', { nativeTools: 'off', maxResults: 0, workers: 3, onResults: () => { first ||= Date.now(); } })
        .then((rows) => { end = Date.now(); return rows; });
      while (!end) most = Math.max(most, await readers());
      expect(await search).toHaveLength(1);
      expect(first).toBeGreaterThan(0);
      expect(end - first).toBeGreaterThan(100);
      expect(most).toBeGreaterThan(1);
    } finally {
      await conn.exec(`rm -rf ${DIR}/slow ${DIR}/first`);
    }
  });

  if (config.os !== 'search-busybox') {
    it('a name that few files have shows up while the server still looks', async () => {
      let first = 0;
      const start = Date.now();
      const rows = await conn.searchFiles([`${DIR}/b`, ...Array(2000).fill('/usr')], 'two\nlines', {
        nativeTools: 'auto', maxResults: 0, searchContent: false, onResults: () => { first ||= Date.now(); },
      });
      const took = Date.now() - start;
      expect(rows.map((r) => r.path)).toEqual([`${DIR}/b/two\nlines`]);
      expect(took).toBeGreaterThan(400); // else this proves nothing
      expect(first - start).toBeLessThan(took / 2);
    });
  }

  it('the limit is exact, and is told only when there is more', async () => {
    for (const [maxResults, limits] of [[FILES - 1, 1], [FILES, 0], [7, 1]]) {
      const found = await follow(`${DIR}/a`, { workers: 4, maxResults });
      expect(found.rows).toHaveLength(maxResults);
      expect(found.live).toEqual(found.rows);
      expect(found.limits).toBe(limits);
    }
  });

  it('a single file can be searched, and file names too', async () => {
    expect((await follow(`${DIR}/a/5.txt`, { workers: 2 })).rows).toEqual([`${DIR}/a/5.txt:1`]);
    const names = await conn.searchFiles(DIR, '1.txt', { searchContent: false, nativeTools: 'auto', maxResults: 5, workers: 2, onResults: () => undefined });
    expect(names).toHaveLength(5);
    expect(await conn.searchFiles(`${DIR}/a/5.txt`, '5', { searchContent: false, nativeTools: 'auto', workers: 2 })).toMatchObject([{ path: `${DIR}/a/5.txt` }]);
  });

  it.each([false, true])('several processes find the letters that one process takes for ASCII ones (whole word: %s)', async (wholeWord) => {
    const files = { ascii: 'x KISS', dotless: 'kiss'.replace('i', '\u0131'), long: 'ki\u017fs', kelvin: '\u212aiss', dotted: 'k\u0130ss', other: 'kis' };
    const write = Object.entries(files).map(([name, text]) => `printf '%s\\n' '${text}' > ${name}`).join('; ');
    await conn.exec(shCommand(`mkdir -p ${DIR}/fold && cd ${DIR}/fold && ${write}; printf 'caf\\351 kiss\\n' > latin1; printf 'kiss\\0' > binary`));
    try {
      const find = async (workers: number) => (await conn.searchFiles(`${DIR}/fold`, 'kiss', { nativeTools: 'off', maxResults: 0, workers, wholeWord, onResults: () => undefined }))
        .map((r) => r.path.split('/').pop()).sort();
      const found = await find(3);
      expect(found).toEqual(await find(1));
      expect(found).toContain('ascii');
      if (_name !== 'busybox') expect(found).toEqual(['ascii', 'dotless', 'latin1', 'long']);
    } finally {
      await conn.exec(`rm -rf ${DIR}/fold`);
    }
  });

  it('a cancel ends the command on the server', async () => {
    const abort = new AbortController();
    const count = async () => Number((await conn.exec(shCommand('ps -ef 2>/dev/null | grep -c "[N]OTHERE" || true'))).trim());
    const search = conn.searchFiles('/', '(a|b|c)*(d|e|f)*NOTHERE\\d+', { regex: true, nativeTools: 'auto', workers: 3, signal: abort.signal, onResults: () => undefined });
    let running = 0;
    for (let i = 0; i < 40 && !running; i++) running = await count();
    expect(running).toBeGreaterThan(0);
    abort.abort();
    expect(await search).toEqual([]);
    let left = -1;
    for (let i = 0; i < 20 && left !== 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      left = await count();
    }
    expect(left).toBe(0);
  });

  // OpenSSH does not hand a signal to a command of root
  it.each(['testuser', 'root'])('%s: a cancel and a lost connection end the command, and only that one', async (username) => {
    const asRoot = (script: string) => execFileSync('docker', ['exec', `sshlite-${config.hostname}`, 'sh', '-c', script], { windowsHide: true }).toString().trim();
    asRoot('echo root:testpass | chpasswd; sed -i "s/^PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config; kill -HUP $(cat /run/sshd.pid)');
    await conn.exec(shCommand(`mkdir -p ${DIR}/slow && cd ${DIR}/slow && yes "nothing to see in this line" | head -c 20000000 > big && i=1; while [ $i -le 2000 ]; do ln big big$i; i=$((i+1)); done`));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const logins: SSHConnection[] = [];
    const login = async () => {
      logins.push(await createTestConnection(config, 'password', { username, password: 'testpass' }));
      return logins[logins.length - 1];
    };
    const count = (word: string) => Number(asRoot(`grep -al "${word.replace(/^./, '[$&]')}" /proc/[0-9]*/cmdline 2>/dev/null | wc -l`));
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 40 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      return test();
    };
    try {
      const first = await login();
      const start = (word: string, signal: AbortSignal, by = first) => by.searchFiles(`${DIR}/slow`, `(a|b|c)*(d|e|f)*${word}\\d+`, { regex: true, nativeTools: 'auto', maxResults: 0, workers: 2, signal, onResults: () => undefined });
      const other = first.exec(shCommand('sh -c "while sleep 1; do :; done" OTHERCOMMAND')).catch(() => 'ended');
      expect(await until(() => count('OTHERCOMMAND') > 0)).toBe(true);

      const abort = new AbortController();
      const search = start('CANCELLED', abort.signal);
      expect(await until(() => count('CANCELLED') > 0)).toBe(true);
      abort.abort();
      expect(await search).toEqual([]);
      expect(await until(() => count('CANCELLED') === 0)).toBe(true);

      const second = await login();
      const lost = start('LOSTLINK', new AbortController().signal, second).catch(() => 'failed');
      expect(await until(() => count('LOSTLINK') > 0)).toBe(true);
      (second as any)._client._sock.destroy();
      expect(await lost).toBe('failed');
      expect(await until(() => count('LOSTLINK') === 0)).toBe(true);

      expect(count('OTHERCOMMAND')).toBeGreaterThan(0);
      asRoot(`kill $(grep -al "[O]THERCOMMAND" /proc/[0-9]*/cmdline 2>/dev/null | cut -d/ -f3)`);
      await other;
    } finally {
      for (const c of logins) await safeDisconnect(c);
      await conn.exec(`rm -rf ${DIR}/slow`);
    }
  });
});

/**
 * Docker integration tests for search on a real SSH server (base containers only).
 *
 * What a search has to return is written down next to the files it creates, so the
 * expected rows do not come from the tools that are being tested. Every case runs with
 * one worker (one command for the folder) and with several (one command per batch).
 *
 * Run: npm run test:docker
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { buildContentSearchCommand, LEGACY_TOOLS } from '../connection/searchCommandBuilder';
import { shCommand } from '../utils/remoteShell';
import { SearchPanel } from '../webviews/SearchPanel';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { IHostConfig } from '../types';

jest.setTimeout(60000);

const knownHosts: Record<string, unknown> = {};
const BASE = '/home/testuser/hosts-search';

function setupMocks(): void {
  setGlobalState({
    get: <T>(key: string, def?: T) => (knownHosts[key] as T) ?? (def as T),
    update: async (k: string, v: unknown) => { knownHosts[k] = v; },
    keys: () => Object.keys(knownHosts),
  } as vscode.Memento);
  (CredentialService as any)._instance = {
    getCredentialSecret: jest.fn().mockResolvedValue('testpass'),
    getOrPrompt: jest.fn().mockResolvedValue('testpass'),
    initialize: jest.fn(),
  };
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Accept New Key');
  (vscode.window.showQuickPick as jest.Mock).mockResolvedValue('No, use only for this session');
}

const host: IHostConfig = { id: 'search-web', name: 'web', host: '127.0.0.1', port: 2201, username: 'testuser', source: 'saved' };
const credential: SavedCredential = { id: 'search-web-pw', label: 'pw', type: 'password' };

async function connect(): Promise<SSHConnection> {
  const connection = new SSHConnection(host, credential);
  await connection.connect();
  return connection;
}

type Options = { include?: string; exclude?: string; regex?: boolean; find?: boolean; index?: boolean };

describe('search on a real server', () => {
  let conn: SSHConnection;
  let panel: any;
  let messages: any[];

  /** A panel that searches the given folders; settings are the sshLite.* ones. */
  function openPanel(paths: string[], settings: Record<string, unknown> = {}, connected = true): void {
    const all = { searchParallelProcesses: 2, searchMaxResults: 0, searchNativeTools: 'auto', searchUseDefaultExcludes: false, ...settings };
    for (const [key, value] of Object.entries(all)) (vscode as any).setMockConfig('sshLite.' + key, value);
    (SearchPanel as any).instance = undefined;
    panel = SearchPanel.getInstance();
    messages = [];
    panel.panel = { webview: { postMessage: async (m: unknown) => { messages.push(m); return true; } }, reveal: jest.fn(), dispose: jest.fn() };
    panel.setConnectionResolver((id: string) => (id === conn.id && connected ? conn : undefined));
    panel.setServerList([{
      id: conn.id, hostConfig: { ...host, id: conn.id }, credential, connected, checked: true, disabled: false,
      searchPaths: paths.map((p) => ({ path: p })),
    }]);
  }
  const start = (query: string, o: Options = {}): Promise<void> => panel.handleMessage({
    type: 'search', query, include: o.include ?? '', exclude: o.exclude ?? '', caseSensitive: false,
    regex: !!o.regex, findFiles: !!o.find, wholeWord: false, useIndex: !!o.index,
  });
  const found = (): string[] => messages.filter((m) => m.type === 'searchBatch')
    .flatMap((m) => m.results.map((r: any) => (r.line ? `${r.path}:${r.line}` : r.path))).sort();
  const notices = (): string[] => messages.filter((m) => m.type === 'searchNotice').flatMap((m) => m.notices);
  const isDone = (): boolean => messages.filter((m) => m.type === 'searchBatch').pop()?.done === true;

  beforeAll(async () => {
    setupMocks();
    conn = await connect();
    await conn.exec(`sh -c '
      chmod -R u+rwx ${BASE} 2>/dev/null; rm -rf ${BASE} ${BASE}-link; mkdir -p ${BASE}/src/gen ${BASE}/pkg/dist ${BASE}/dist ${BASE}/closed && cd ${BASE} || exit 1
      echo "needle 12" > a.ts; printf "one\\nNeedle 345\\n" > src/b.ts; echo "needle x" > src/gen/c.js; echo "needle" > pkg/dist/d.ts
      echo "needle" > dist/e.log; echo "needle" > "x:7:y.txt"; echo "needle" > "say \\"hi\\".txt"; echo "needle" > closed/f.ts
      ln -s a.ts link.ts; ln -s nowhere dead.ts; ln -s . loop; ln -s .. src/up; ln -s src linked
      ln -s ${BASE} ${BASE}-link; chmod 000 closed'`);
  });
  afterAll(async () => {
    (vscode as any).clearMockConfig?.();
    await conn.exec(`sh -c 'chmod -R u+rwx ${BASE}; rm -rf ${BASE} ${BASE}-link'`);
    await conn.disconnect();
  });
  afterEach(() => panel?.cancelSearch());

  const ALL = ['a.ts:1', 'dist/e.log:1', 'link.ts:1', 'pkg/dist/d.ts:1', 'say "hi".txt:1', 'src/b.ts:2', 'src/gen/c.js:1', 'x:7:y.txt:1'];

  describe.each([1, 2, 6])('with %d worker(s)', (searchParallelProcesses) => {
    it.each<[string, string, Options, string[]]>([
      ['every file once, links to files too, no loop', 'needle', {}, ALL],
      ['exclude by folder name', 'needle', { exclude: 'dist' }, ALL.filter((p) => !p.includes('dist/'))],
      ['exclude by path', 'needle', { exclude: 'src/**, **/dist' }, ALL.filter((p) => !/dist\/|^src/.test(p))],
      ['include by path', 'needle', { include: 'src/**' }, ['src/b.ts:2', 'src/gen/c.js:1']],
      ['every file for an include list with *', 'needle', { include: '*, *.log' }, ALL],
      ['include alternatives', 'needle', { include: '*.{js,log}' }, ['dist/e.log:1', 'src/gen/c.js:1']],
      ['regular expression with \\d and \\s', 'needle\\s\\d{2,}', { regex: true }, ['a.ts:1', 'link.ts:1', 'src/b.ts:2']],
      ['regular expression with alternatives', 'Needle 3|x$', { regex: true }, ['src/b.ts:2', 'src/gen/c.js:1']],
      ['file names', '.ts', { find: true }, ['a.ts', 'link.ts', 'pkg/dist/d.ts', 'src/b.ts']],
    ])('finds %s', async (_name, query, options, expected) => {
      for (const base of [BASE, BASE + '-link']) {
        openPanel([base], { searchParallelProcesses });
        await start(query, options);
        expect(found()).toEqual(expected.map((p) => `${base}/${p}`));
        expect(isDone()).toBe(true);
      }
    });

    it('finds files whose names are not UTF-8 or hold a line break', async () => {
      const names = `${BASE}-names`;
      await conn.exec(`sh -c 'rm -rf ${names}; mkdir ${names} && cd ${names} || exit 1; d=$(printf "caf\\351"); mkdir "$d"; echo needle > "$d/in.txt"
        f=$(printf "two\\nlines.txt"); echo needle > "$f"; mkdir sub; echo needle > sub/ok.txt'`);
      try {
        const expected = ['caf\ufffd/in.txt', 'sub/ok.txt', 'two\nlines.txt'].map((f) => `${names}/${f}`);
        openPanel([names], { searchParallelProcesses });
        await start('needle');
        expect(found()).toEqual(expected.map((f) => `${f}:1`));
        openPanel([names], { searchParallelProcesses });
        await start('.txt', { find: true });
        expect(found()).toEqual(expected);
      } finally {
        await conn.exec(`rm -rf ${names}`);
      }
    });

    it('says which folders it could not search, and expands ~', async () => {
      openPanel(['~/hosts-search/src', BASE + '/missing', BASE + '/closed'], { searchParallelProcesses });
      await start('needle');
      expect(found()).toEqual([`${BASE}/src/b.ts:2`, `${BASE}/src/gen/c.js:1`]);
      expect(notices().join('\n')).toContain(BASE + '/missing');
      expect(notices().join('\n')).toContain(BASE + '/closed');
      expect(isDone()).toBe(true);
    });

    it('applies path patterns and the limit also when a folder cannot be listed', async () => {
      const dir = `${BASE}-odd`;
      await conn.exec(`sh -c 'mkdir -p ${dir}/src ${dir}/aaa && cd ${dir} && : > "$(printf "caf\\351.dat")" && yes needle | head -500 > aaa/many.txt && for i in 1 2 3; do echo needle > src/x$i.txt; done'`);
      try {
        for (const options of [{ include: 'src/*.txt' }, { exclude: './aaa' }] as Options[]) {
          openPanel([dir], { searchParallelProcesses, searchMaxResults: 100 });
          await start('needle', options);
          expect(found()).toEqual([1, 2, 3].map((i) => `${dir}/src/x${i}.txt:1`));
        }
      } finally {
        await conn.exec(`rm -rf ${dir}`);
      }
    });

    it('takes a named class like [[:digit:]] in a file filter as find does', async () => {
      const dir = `${BASE}-classes`;
      await conn.exec(`sh -c 'mkdir -p ${dir}/src && cd ${dir} && for f in core.12 core.x src/7up src/up; do echo needle > $f; done'`);
      try {
        for (const [options, names] of [
          [{ include: 'core.[[:digit:]]*' }, ['core.12']], [{ exclude: 'core.[[:digit:]]*' }, ['core.x', 'src/7up', 'src/up']],
          [{ include: 'src/[[:digit:]]*' }, ['src/7up']], [{ include: '[z-a]*' }, []],
        ] as Array<[Options, string[]]>) {
          openPanel([dir], { searchParallelProcesses });
          await start('needle', options);
          expect(found()).toEqual(names.map((n) => `${dir}/${n}:1`));
          expect(isDone()).toBe(true);
        }
      } finally {
        await conn.exec(`rm -rf ${dir}`);
      }
    });

    it('takes a "?" and a [...] in a file filter for one character of any language', async () => {
      const dir = `${BASE}-letters`;
      await conn.exec(`sh -c 'mkdir -p ${dir} && cd ${dir} && for f in a \u00e9 \u{1f600} ab; do echo needle > $f.txt; done'`);
      try {
        for (const [options, names] of [
          [{ include: '?.txt' }, ['a', '\u00e9', '\u{1f600}']], [{ include: '[!a].txt' }, ['\u00e9', '\u{1f600}']],
          [{ exclude: '?.txt' }, ['ab']], [{ exclude: '[!a].txt' }, ['a', 'ab']],
        ] as Array<[Options, string[]]>) {
          openPanel([dir], { searchParallelProcesses });
          await start('needle', options);
          expect(found()).toEqual(names.map((n) => `${dir}/${n}.txt:1`));
        }
      } finally {
        await conn.exec(`rm -rf ${dir}`);
      }
    });

    it('finds the text in many files whose names need quotes', async () => {
      const dir = `${BASE}-quotes`;
      await conn.execWithExitCode(shCommand(`mkdir -p ${dir} && cd ${dir} && i=0; while [ $i -lt 1500 ]; do echo needle > "''a''$i"; i=$((i+1)); done`));
      try {
        for (const searchNativeTools of ['auto', 'off']) {
          openPanel([dir], { searchParallelProcesses, searchNativeTools });
          (vscode.window.showWarningMessage as jest.Mock).mockClear();
          await start('needle');
          expect(found()).toHaveLength(1500);
          expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        }
      } finally {
        await conn.exec(`rm -rf ${dir}`);
      }
    });

    describe('on a server where something goes wrong', () => {
      const dir = `${BASE}-broken`;
      let execChannel: jest.SpyInstance;
      /** Run every command after this one, in the same login shell. */
      const after = (first: string) => {
        const run = (conn as any)._execChannel.bind(conn);
        execChannel = jest.spyOn(conn as any, '_execChannel').mockImplementation((command) => run(first + command));
      };
      /** Put this script in the place of find; $real is the true one. */
      const fakeFind = async (script: string) => {
        const real = (await conn.exec('command -v find')).trim();
        await conn.writeFile(`${dir}/bin/find`, Buffer.from(`#!/bin/sh\nreal=${real}\n${script}\n`));
        await conn.exec(`chmod 755 ${dir}/bin/find`);
        after(`PATH=${dir}/bin:$PATH; export PATH; `);
      };
      const warnings = (): string[] => (vscode.window.showWarningMessage as jest.Mock).mock.calls.map((c) => c[0]);

      beforeEach(async () => {
        await conn.exec(`sh -c 'mkdir -p ${dir}/bin ${dir}/w/sub && cd ${dir}/w && for i in 1 2 3 4; do echo needle > $i.txt; done; echo needle > sub/5.txt'`);
        (vscode.window.showWarningMessage as jest.Mock).mockClear();
        openPanel([`${dir}/w`], { searchParallelProcesses });
      });
      afterEach(async () => {
        execChannel.mockRestore();
        await conn.exec(`rm -rf ${dir}`);
      });

      it('a login script that complains is no failure of the search', async () => {
        after('grep ^APP_ENV= .env-that-is-missing; ');
        await start('needle');
        expect(found()).toHaveLength(5);
        await start('nothing_has_this_text');
        expect(isDone()).toBe(true);
        expect([...notices(), ...warnings()]).toEqual([]);
      });

      it('find that cannot run is an error', async () => {
        await fakeFind('echo "sh: find: not found" >&2; exit 127');
        await start('needle');
        expect(found()).toEqual([]);
        expect(warnings()).toEqual([expect.stringMatching(/^Search failed for 1 scope\(s\): web.*find: not found/)]);
        expect(isDone()).toBe(true);
      });

      it('a folder that find cannot read is named', async () => {
        await fakeFind(`"$real" "$@" ! -path "*/sub/*"; case "$*" in *axdepth*w/sub*|*w/sub*axdepth*) ;; *axdepth*) exit 0;; esac; echo "find: '${dir}/w/sub': Input/output error" >&2; exit 1`);
        await start('needle');
        expect(notices()).toEqual([`web (testuser): no permission to read ${dir}/w/sub`]);
        expect(warnings()).toEqual([]);
      });

      it('find that is killed halfway means that rows can be missing', async () => {
        await fakeFind('"$real" "$@" | head -c 100; kill -9 $$');
        await start('needle');
        expect(found().length).toBeGreaterThan(0);
        expect(found().length).toBeLessThan(5);
        expect(notices()).toEqual([expect.stringMatching(/^web.*the search was cut short, so results can be missing: .*signal 9/)]);
      });
    });

    it('shows why a regular expression is refused', async () => {
      openPanel([BASE], { searchParallelProcesses });
      const warn = vscode.window.showWarningMessage as jest.Mock;
      warn.mockClear();
      await start('needle(', { regex: true });
      expect(found()).toEqual([]);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/^Search failed for 1 scope\(s\): web.*regular expression cannot be used/)]]);
      expect(isDone()).toBe(true);
    });

    it('stops at the limit with a final status', async () => {
      openPanel([BASE], { searchParallelProcesses, searchMaxResults: 3 });
      await start('needle');
      expect(found()).toHaveLength(3);
      expect(messages.filter((m) => m.type === 'searchBatch').pop()).toMatchObject({ done: true, hitLimit: true });
    });
  });

  it('finishes a search of the whole server without /proc, /sys and /dev', async () => {
    openPanel(['/']);
    await start('hostname', { find: true });
    expect(isDone()).toBe(true);
    expect(found()).toContain('/etc/hostname');
    expect(found().filter((p) => /^\/(proc|sys|dev)\//.test(p))).toEqual([]);
    expect(notices().join('\n')).toContain('/proc, /sys and /dev were skipped');
  });

  it('returns the same rows from the filename index', async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'hosts-search-'));
    FilenameIndexService.getInstance().initialize({
      globalStorageUri: vscode.Uri.file(storage),
      globalState: { get: (k: string, d: unknown) => knownHosts[k] ?? d, update: async (k: string, v: unknown) => { knownHosts[k] = v; } },
    } as any);
    openPanel([BASE]);
    expect(await FilenameIndexService.getInstance().buildIndex(conn, BASE)).toMatchObject({ count: expect.any(Number) });
    for (const options of [{}, { exclude: 'dist' }, { include: 'src/**' }] as Options[]) {
      openPanel([BASE]);
      await start('.ts', { find: true, ...options });
      const live = found();
      expect(live).toContain(`${BASE}/src/b.ts`);
      const liveCall = jest.spyOn(conn, 'searchFiles');
      openPanel([BASE]);
      await start('.ts', { find: true, index: true, ...options });
      expect(found()).toEqual(live);
      expect(liveCall).not.toHaveBeenCalled();
      liveCall.mockRestore();
    }
    const names = `${BASE}-names`;
    await conn.exec(`sh -c 'mkdir ${names} && cd ${names} && echo x > "$(printf "one\\ntwo.txt")" && echo x > b.txt'`);
    await FilenameIndexService.getInstance().buildIndex(conn, names);
    openPanel([names]);
    await start('two', { find: true, index: true });
    expect(found()).toEqual([`${names}/one\ntwo.txt`]);
    await conn.exec(`rm -rf ${names}`);
    fs.rmSync(storage, { recursive: true, force: true });
  });

  it('reads no binary file as one endless line', async () => {
    const dir = `${BASE}-zeros`;
    await conn.exec(`sh -c 'mkdir -p ${dir}; truncate -s 600M ${dir}/disk.img; echo needle > ${dir}/a.txt; echo needle > ${dir}/z.txt'`);
    try {
      for (const nproc of [1, 4]) {
        const { command } = buildContentSearchCommand({
          pattern: 'Needle', searchPaths: [dir], caseSensitive: false, regex: false, wholeWord: false, filePattern: '', excludePattern: '', maxResults: 0,
        }, { ...LEGACY_TOOLS, grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc });
        const { stdout, stderr } = await conn.execWithExitCode(shCommand(`ulimit -v 300000; ${command}`));
        expect(stderr.replace(/^SSHLITE_FILES_READ \d+\n/gm, '')).toBe(''); // only the progress, no error
        expect(stdout.split('\n').filter(Boolean).sort()).toEqual([`${dir}/a.txt\x001:needle`, `${dir}/z.txt\x001:needle`]);
      }
    } finally {
      await conn.exec(`rm -rf ${dir}`);
    }
  });

  it('says that rows can be missing when a tool is killed on the server', async () => {
    const dir = `${BASE}-killed`;
    await conn.exec(`sh -c 'mkdir -p ${dir}; { yes killed_mark | head -2000; yes "aabbccddeeffgg some longer line of text" | head -c 40000000; } > ${dir}/a.txt'`);
    try {
      openPanel([dir], { searchParallelProcesses: 1, searchNativeTools: 'off' });
      // grep needs many seconds for the lines without a match
      const search = start('^(aabb).*\\1.* text$|killed_mark', { regex: true });
      // In its first milliseconds grep has no row to give yet
      const kill = () => conn.exec(`sh -c 'pgrep -f "^grep .*killed_mar[k]" >/dev/null && sleep 0.5 && pkill -9 -f "^grep .*killed_mar[k]" && echo killed || true'`);
      let killed = '';
      for (let i = 0; i < 50 && !killed; i++) killed = (await kill()).trim();
      expect(killed).toBe('killed');
      await search;
      expect(found().length).toBeGreaterThan(0);
      expect(notices()).toEqual([expect.stringMatching(/^web.*the search was cut short, so results can be missing: .*signal 9/)]);
      expect(isDone()).toBe(true);
    } finally {
      await conn.exec(`rm -rf ${dir}`);
    }
  });

  it('ends the commands on the server when a search is cancelled', async () => {
    const mark = 'hosts_search_cancel_mark';
    openPanel(['/usr', '/etc', '/var', '/opt', '/home'], { searchParallelProcesses: 4 });
    const search = start(mark);
    const running = async () => (await conn.exec(`ps ax -o args 2>/dev/null | grep ${mark.slice(0, -1)}[k] || true`)).trim();
    let started = '';
    for (let i = 0; i < 50 && !started; i++) started = await running();
    expect(started).not.toBe('');
    panel.cancelSearch();
    await search;
    let left = await running();
    for (let i = 0; i < 30 && left; i++) { await new Promise((r) => setTimeout(r, 200)); left = await running(); }
    expect(left).toBe('');
  });

  it('reports a search that lost its connection instead of showing half of the rows', async () => {
    const victim = await connect();
    try {
      await conn.exec(`sh -c 'mkdir -p ${BASE}/slow; echo needle > ${BASE}/slow/a.txt; yes "aabbccddeeffgg some longer line of text" | head -c 200000000 > ${BASE}/slow/b.txt'`);
      const session = (await victim.exec(`sh -c 'echo $PPID'`)).trim();
      const search = victim.searchFiles(`${BASE}/slow`, '(.)(.)x*\\2\\1zz|needle', { regex: true, maxResults: 0, nativeTools: 'off' })
        .then((rows) => `${rows.length} row(s)`, (error: Error) => error.message);
      for (let i = 0; i < 50 && !(await conn.exec(`sh -c 'pgrep grep || true'`)).trim(); i++) await new Promise((r) => setTimeout(r, 100));
      await conn.exec(`sh -c 'kill ${session}'`);
      expect(await search).toMatch(/Search failed: Connection lost/);
    } finally {
      await victim.disconnect();
      await conn.exec(`sh -c 'pkill grep; rm -rf ${BASE}/slow'`);
    }
  });

  it('does not disconnect a server that a newer search uses', async () => {
    let current: SSHConnection | undefined;
    let disconnects = 0;
    openPanel([BASE], {}, false);
    panel.setConnectionResolver(() => current);
    panel.setAutoConnectCallback(async () => (current = await connect()));
    panel.setAutoDisconnectCallback(async () => { disconnects++; await current?.disconnect(); current = undefined; });
    const first = start('nothing_has_this_text');
    while (!current) await new Promise((r) => setTimeout(r, 20));
    const second = start('needle');
    await Promise.all([first, second]);
    expect(found()).toEqual(ALL.map((p) => `${BASE}/${p}`));
    expect(disconnects).toBe(0);
    await current?.disconnect();
  });
});

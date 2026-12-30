/**
 * Search on a real macOS server: the computer's own sshd, on 127.0.0.1. Runs on a Mac only, by hand:
 * GitHub > Actions > "macOS search" > Run workflow (.github/workflows/macos-search.yml starts the server).
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { SearchPanel } from '../webviews/SearchPanel';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { CredentialService, SavedCredential } from '../services/CredentialService';

jest.setTimeout(120000);
const { port, dir, username } = JSON.parse(process.env.SSHLITE_MACOS_SERVER!);
const BASE = fs.realpathSync(dir) + '/files';
const known: Record<string, unknown> = {};
const credential = { id: 'key', label: 'key', type: 'privateKey', privateKeyPath: path.join(dir, 'user_key') } as SavedCredential;
const host: any = { id: `127.0.0.1:${port}:${username}`, name: 'mac', host: '127.0.0.1', port, username, source: 'saved', privateKeyPath: credential.privateKeyPath };
const sh = (script: string) => execFileSync('/bin/sh', ['-c', script], { cwd: BASE, encoding: 'utf8' });
const connect = async () => { const c = new SSHConnection(host, credential); await c.connect(); return c; };

let conn: SSHConnection;
let panel: any;
let messages: any[];
function openPanel(paths: string[], settings: Record<string, unknown> = {}): void {
  const all = { searchParallelProcesses: 2, searchMaxResults: 0, searchNativeTools: 'auto', searchUseDefaultExcludes: false, ...settings };
  for (const [key, value] of Object.entries(all)) (vscode as any).setMockConfig('sshLite.' + key, value);
  (SearchPanel as any).instance = undefined;
  panel = SearchPanel.getInstance();
  messages = [];
  panel.panel = { webview: { postMessage: async (m: unknown) => { messages.push(m); return true; } }, reveal: jest.fn(), dispose: jest.fn() };
  panel.setConnectionResolver((id: string) => (id === conn.id ? conn : undefined));
  panel.setServerList([{ id: conn.id, hostConfig: host, credential, connected: true, checked: true, disabled: false, searchPaths: paths.map((p) => ({ path: p })) }]);
}
const start = (query: string, o: any = {}): Promise<void> => panel.handleMessage({ type: 'search', query, include: o.include ?? '', exclude: o.exclude ?? '',
  caseSensitive: !!o.cs, regex: !!o.regex, findFiles: !!o.find, wholeWord: !!o.word, useIndex: !!o.index });
const rows = () => messages.filter((m) => m.type === 'searchBatch').flatMap((m) => m.results);
const found = (): string[] => rows().map((r: any) => (r.line ? `${r.path}:${r.line}` : r.path)).sort();
const notices = (): string[] => messages.filter((m) => m.type === 'searchNotice').flatMap((m) => m.notices);
const last = () => messages.filter((m) => m.type === 'searchBatch').pop();
const errors = () => messages.filter((m) => m.type === 'error');

beforeAll(async () => {
  setGlobalState({ get: (k: string, d: unknown) => known[k] ?? d, update: async (k: string, v: unknown) => { known[k] = v; }, keys: () => Object.keys(known) } as any);
  (CredentialService as any)._instance = { getCredentialSecret: jest.fn().mockResolvedValue(undefined), getOrPrompt: jest.fn().mockResolvedValue(undefined), initialize: jest.fn() };
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  fs.mkdirSync(BASE, { recursive: true });
  sh(`mkdir -p src/gen pkg/dist dist closed names flat other
    echo "needle 12" > a.ts; printf "one\\nNeedle 345\\n" > src/b.ts; echo "needle x" > src/gen/c.js; echo "needle" > pkg/dist/d.ts
    echo "needle" > dist/e.log; echo "needle" > "x:7:y.txt"; echo "needle" > 'say "hi".txt'; echo "needle" > closed/f.ts
    ln -s a.ts link.ts; ln -s nowhere dead.ts; ln -s . loop; ln -s .. src/up; ln -s src linked; chmod 000 closed`);
  conn = await connect();
});
afterAll(async () => { sh('chmod -R u+rwx .'); await conn.disconnect(); });
afterEach(() => panel?.cancelSearch());
const ALL = ['a.ts:1', 'dist/e.log:1', 'link.ts:1', 'pkg/dist/d.ts:1', 'say "hi".txt:1', 'src/b.ts:2', 'src/gen/c.js:1', 'x:7:y.txt:1'];
const main = (f: string) => !/^(names|flat|other)\//.test(f);
const here = () => found().map((f) => f.slice(BASE.length + 1)).filter(main);

it('knows what is on the server', async () => {
  openPanel([BASE]); await start('needle');
  console.log(JSON.stringify([...(conn as any)._searchTools ? Object.entries((conn as any)._searchTools) : []]), sh('sw_vers -productVersion; echo $SHELL; sysctl -n hw.ncpu; which rg fd mdfind || true'));
});

describe.each([1, 2, 6])('with %d worker(s)', (searchParallelProcesses) => {
  it.each<[string, string, any, string[]]>([
    ['every file once', 'needle', {}, ALL],
    ['exclude by folder name', 'needle', { exclude: 'dist' }, ALL.filter((p) => !p.includes('dist/'))],
    ['exclude by path', 'needle', { exclude: 'src/**, **/dist' }, ALL.filter((p) => !/dist\/|^src/.test(p))],
    ['include by path', 'needle', { include: 'src/**' }, ['src/b.ts:2', 'src/gen/c.js:1']],
    ['include alternatives', 'needle', { include: '*.{js,log}' }, ['dist/e.log:1', 'src/gen/c.js:1']],
    ['case-sensitive', 'Needle', { cs: true }, ['src/b.ts:2']],
    ['whole words', 'needl', { word: true }, []],
    ['regular expression with \\d and \\s', 'needle\\s\\d{2,}', { regex: true }, ['a.ts:1', 'link.ts:1', 'src/b.ts:2']],
    ['regular expression with alternatives', 'Needle 3|x$', { regex: true }, ['src/b.ts:2', 'src/gen/c.js:1']],
    ['file names', '.ts', { find: true }, ['a.ts', 'link.ts', 'pkg/dist/d.ts', 'src/b.ts']],
    ['file names with a wildcard', '?.TS', { find: true }, ['a.ts', 'link.ts', 'pkg/dist/d.ts', 'src/b.ts']],
  ])('finds %s', async (_name, query, options, expected) => {
    openPanel([BASE], { searchParallelProcesses });
    await start(query, options);
    expect(errors()).toEqual([]);
    expect(here()).toEqual(expected);
    expect(last().done).toBe(true);
  });

  it('names with a line break, quotes and letters of any language; very long paths', async () => {
    const long = 'names/' + Array.from({ length: 4 }, (_, i) => String(i).repeat(200)).join('/');
    sh(`mkdir -p ${long}; echo needle > ${long}/deep.txt; f=$(printf "names/two\\nlines.txt"); echo needle > "$f"; echo needle > "names/it's é 日本.txt"`);
    openPanel([BASE + '/names'], { searchParallelProcesses });
    await start('needle');
    const expected = [`${BASE}/${long}/deep.txt`, `${BASE}/names/it's é 日本.txt`, `${BASE}/names/two\nlines.txt`].sort();
    expect(found().map((f) => f.normalize('NFC'))).toEqual(expected.map((f) => f + ':1'));
    openPanel([BASE + '/names'], { searchParallelProcesses });
    await start('.txt', { find: true });
    expect(found().map((f) => f.normalize('NFC'))).toEqual(expected);
  });

  it('ignores the case of é; skips binary files; shows a part of a very long line', async () => {
    fs.writeFileSync(BASE + '/other/e.txt', 'CAFÉ one\n');
    fs.writeFileSync(BASE + '/other/bin.dat', Buffer.from('café\0binary\n'));
    fs.writeFileSync(BASE + '/other/long.json', 'a'.repeat(3_000_000) + ' café ' + 'b'.repeat(3_000_000));
    openPanel([BASE + '/other'], { searchParallelProcesses });
    await start('café');
    expect(found()).toEqual([`${BASE}/other/e.txt:1`, `${BASE}/other/long.json:1`]);
    expect(rows().find((r: any) => /long/.test(r.path)).match).toContain('café');
    expect(Math.max(...rows().map((r: any) => r.match.length))).toBeLessThan(1000);
  });

  it('says what it could not search', async () => {
    openPanel([BASE + '/missing', BASE + '/closed', BASE + '/src'], { searchParallelProcesses });
    await start('needle');
    expect(notices().join('\n')).toMatch(/not found.*missing/);
    expect(notices().join('\n')).toMatch(/permission.*closed/);
    expect(found()).toHaveLength(2);
  });

  it('20,000 files: all rows, the limit, and a cancel that leaves nothing behind', async () => {
    if (!fs.existsSync(BASE + '/flat/d0')) {
      for (let d = 0; d < 20; d++) { fs.mkdirSync(`${BASE}/flat/d${d}`); for (let i = 0; i < 1000; i++) fs.writeFileSync(`${BASE}/flat/d${d}/file ${i}.txt`, `some text\nneedle ${i}\n`); }
    }
    openPanel([BASE + '/flat'], { searchParallelProcesses });
    let t = Date.now(); await start('needle');
    const content = Date.now() - t;
    expect(new Set(found()).size).toBe(20000);
    expect(found()).toHaveLength(20000);
    openPanel([BASE + '/flat'], { searchParallelProcesses });
    t = Date.now(); await start('file', { find: true });
    expect(found()).toHaveLength(20000);
    console.log(`workers ${searchParallelProcesses}: content ${content} ms, names ${Date.now() - t} ms`);
    openPanel([BASE + '/flat'], { searchParallelProcesses, searchMaxResults: 500 });
    await start('needle');
    expect(found()).toHaveLength(500);
    expect(last().hitLimit).toBe(true);
    openPanel([BASE + '/flat', '/usr/share'], { searchParallelProcesses });
    const running = start('(a|b)+needle_zz', { regex: true });
    await new Promise((r) => setTimeout(r, 700));
    panel.cancelSearch();
    await running;
    await new Promise((r) => setTimeout(r, 2500));
    expect(sh('ps -axo command | grep needle_z[z] || true')).toBe('');
  });
});

it('returns the same names from the index, also for /', async () => {
  const index = FilenameIndexService.getInstance();
  index.initialize({ globalStorageUri: { fsPath: path.join(dir, 'storage') }, globalState: { get: (k: string) => known[k], update: async (k: string, v: unknown) => { known[k] = v; } } } as any);
  await index.buildIndex(conn, BASE);
  openPanel([BASE]); await start('.ts', { find: true, index: true });
  expect(here()).toEqual(['a.ts', 'link.ts', 'pkg/dist/d.ts', 'src/b.ts']);
  const t = Date.now(); const { count } = await index.buildIndex(conn, '/usr') as any;
  console.log(`index of /usr: ${count} names in ${Date.now() - t} ms`);
  expect(count).toBeGreaterThan(1000);
});

it('explains a wrong regular expression', async () => {
  openPanel([BASE]); await start('(needle', { regex: true });
  expect(JSON.stringify(messages.filter((m) => m.type !== 'searching' && m.type !== 'state'))).toMatch(/paren|unbalanced|unclosed|regex/i);
});

it('finds with sudo what only root can read', async () => {
  sh('mkdir -p other/root; echo rootneedle > other/root/secret; sudo -n chown -R root other/root; sudo -n chmod 700 other/root');
  try {
    openPanel([BASE + '/other']); await start('rootneedle');
    expect(found()).toEqual([]);
    conn.enableSudoMode('not needed');
    openPanel([BASE + '/other']); await start('rootneedle');
    expect(errors()).toEqual([]);
    expect(found()).toEqual([`${BASE}/other/root/secret:1`]);
    openPanel([BASE + '/other']); await start('secret', { find: true });
    expect(found()).toEqual([`${BASE}/other/root/secret`]);
  } finally {
    conn.disableSudoMode();
    sh('sudo -n rm -rf other/root');
  }
});

/**
 * Docker integration: the search panel with real connections (container hybr8-prod-web-01, 127.0.0.1:2201):
 *  1. many picked folders on one server: every row, no refused channel, and the connection stays usable;
 *  2. the limit is exact, and nothing keeps running on the server after a cancel;
 *  3. a server that cannot be reached does not hold up the others and is named with the reason;
 *  4. a connection that the search made is closed again, but not when the user works on it;
 *  5. many searches in a row do not use up the channels of the connection;
 *  6. the saved index gives the rows of a live search.
 *
 * Remote scratch dir: /home/testuser/search-panel-test/ only.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { setGlobalState } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService } from '../services/CredentialService';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { TerminalService } from '../services/TerminalService';
import { SearchPanel } from '../webviews/SearchPanel';
import { setMockConfig, clearMockConfig } from '../__mocks__/vscode';

const ROOT = '/home/testuser/search-panel-test';
const FOLDERS = 14;
const FILES = 40;
const WEB = '127.0.0.1:2201:testuser';
const DOWN = '127.0.0.1:1:testuser';
const knownHosts: Record<string, unknown> = {};
const manager = ConnectionManager.getInstance();
const credential = { id: 'pw', label: 'pw', type: 'password' as const };
const hostOf = (id: string) => {
  const [host, port, username] = id.split(':');
  return { id, name: id, host, port: Number(port), username, source: 'saved' as const };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let panel: any;
let messages: any[];

const run = (query: string, options: { regex?: boolean } = {}): Promise<void> =>
  panel.performSearch(query, '', '', false, !!options.regex, false);
const rows = () => messages.filter((m) => m.type === 'searchBatch').flatMap((m) => m.results);
const last = () => messages.filter((m) => m.type === 'searchBatch').pop();
const notSearched = () => messages.filter((m) => m.type === 'searchNotice').flatMap((m) => m.notSearched);

/** Tick these servers with these folders */
function choose(picked: Record<string, string[]>): void {
  panel.setServerList(Object.entries(picked).map(([id, paths]) => ({
    id, hostConfig: hostOf(id), credential, connected: manager.getConnection(id) !== undefined,
    checked: true, disabled: false, searchPaths: paths.map((path) => ({ path })),
  })));
}
const connect = () => manager.connectWithCredential(hostOf(WEB), credential);

beforeAll(async () => {
  setGlobalState({
    get: <T>(key: string, def?: T) => (knownHosts[key] as T) ?? (def as T),
    update: async (key: string, value: unknown) => { knownHosts[key] = value; },
    keys: () => Object.keys(knownHosts),
  } as vscode.Memento);
  (CredentialService as any)._instance = {
    getCredentialSecret: async () => 'testpass', getOrPrompt: async () => 'testpass', initialize: () => undefined,
  };
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  const conn = await connect();
  await conn.exec(`rm -rf ${ROOT}; for d in $(seq 1 ${FOLDERS}); do mkdir -p ${ROOT}/d$d; for f in $(seq 1 ${FILES}); do echo needle > ${ROOT}/d$d/f$f; done; done;`
    // One big file under 3000 names: a search in it takes many seconds
    + ` mkdir ${ROOT}/slow; cd ${ROOT}/slow; head -c 60000000 /dev/zero | tr '\\0' 'a' | fold -w 200 > f0; for f in $(seq 1 3000); do ln f0 f$f; done`);
});

afterAll(async () => {
  await (await connect()).exec(`rm -rf ${ROOT}`);
  await manager.disconnectAll();
});

beforeEach(() => {
  clearMockConfig();
  (SearchPanel as any).instance = undefined;
  panel = SearchPanel.getInstance();
  messages = [];
  panel.panel = { webview: { postMessage: (m: any) => { messages.push(structuredClone(m)); } } };
  panel.setConnectionResolver((id: string) => manager.getConnection(id));
  panel.setAutoConnectCallback((host: any, c: any) => manager.connectWithCredential(host, c));
  panel.setAutoDisconnectCallback((id: string) => manager.disconnect(id));
});

afterEach(() => jest.restoreAllMocks());

it.each([1, 2, 10])('finds every row of 14 folders with %s workers, and the connection stays usable', async (workers) => {
  setMockConfig('sshLite.searchParallelProcesses', workers);
  const conn = await connect();
  choose({ [WEB]: Array.from({ length: FOLDERS }, (_, i) => `${ROOT}/d${i + 1}`) });
  const search = run('needle');
  expect((await conn.exec('echo usable')).trim()).toBe('usable');
  await search;
  expect(new Set(rows().map((r) => r.path)).size).toBe(FOLDERS * FILES);
  expect(rows()).toHaveLength(FOLDERS * FILES);
  expect(last()).toMatchObject({ done: true, completedCount: FOLDERS, totalCount: FOLDERS, hitLimit: false });
  expect(notSearched()).toEqual([]);
});

it.each([[FILES, false], [FILES - 1, true]])('a limit of %s for 40 rows: is it reached? %s', async (limit, hitLimit) => {
  setMockConfig('sshLite.searchMaxResults', limit);
  await connect();
  choose({ [WEB]: [`${ROOT}/d1`] });
  await run('needle');
  expect(rows()).toHaveLength(limit);
  expect(last()).toMatchObject({ done: true, totalResults: limit, hitLimit });
});

it('gives every row once when the picked folders and files overlap', async () => {
  await connect();
  choose({ [WEB]: [ROOT + '/d1', ROOT + '/d1/../d1/', '~/search-panel-test/d2/f1', ROOT + '/d2', ROOT + '/d3/f1', '/home/testuser/search-panel-test/d3'] });
  await run('needle');
  expect(rows()).toHaveLength(3 * FILES);
  expect(new Set(rows().map((r) => r.path)).size).toBe(3 * FILES);
  expect(last()).toMatchObject({ done: true, totalResults: 3 * FILES, completedCount: 5, totalCount: 5 });
});

it('leaves nothing running on the server after a cancel', async () => {
  const conn = await connect();
  // [z] keeps this command itself out of the list
  const running = async () => (await conn.exec('ps -eo args | grep "[z]zz-search-panel" || true')).trim();
  choose({ [WEB]: [`${ROOT}/slow`] });
  const search = run('zzz-search-panel');
  for (let i = 0; i < 50 && !(await running()); i++) await sleep(100);
  expect(await running()).not.toBe('');
  panel.cancelSearch();
  await search;
  for (let i = 0; i < 50 && await running(); i++) await sleep(100);
  expect(await running()).toBe('');
  expect(messages.map((m) => m.type)).toContain('searchCancelled');
});

it.each([['cancelled', 0], ['cancelled', 20], ['kept', 20]])('12 %s searches in a row, one every %s ms, leave the server free channels', async (what, every) => {
  setMockConfig('sshLite.searchParallelProcesses', 10);
  const conn = await connect();
  let running = 0;
  let most = 0;
  const searchFiles = conn.searchFiles.bind(conn);
  jest.spyOn(conn, 'searchFiles').mockImplementation(async (...args) => {
    most = Math.max(most, ++running);
    return searchFiles(...args).finally(() => running--);
  });
  choose({ [WEB]: Array.from({ length: FOLDERS }, (_, i) => `${ROOT}/d${i + 1}`) });
  const searches: Promise<void>[] = [];
  for (let i = 1; i <= 12; i++) {
    searches.push(run(i === 12 ? 'needle' : `no-such-text-${i}`));
    await sleep(every);
    if (what === 'kept') await panel.handleMessage({ type: 'keepSearch', searchId: i });
  }
  await Promise.all(searches);
  expect(most).toBeLessThanOrEqual(7); // a server allows 10 channels, and files and terminals need some
  expect(new Set(rows().map((r) => r.path)).size).toBe(FOLDERS * FILES);
  expect(notSearched()).toEqual([]);
});

it('gives the same rows from the saved index as from a live search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshlite-panel-index-'));
  const state: Record<string, unknown> = {};
  const restart = () => {
    (FilenameIndexService as any)._instance = undefined;
    FilenameIndexService.getInstance().initialize({
      globalStorageUri: { fsPath: dir },
      globalState: { get: (key: string, def: unknown) => state[key] ?? def, update: async (key: string, value: unknown) => { state[key] = value; } },
    } as any);
  };
  try {
    const conn = await connect();
    const names = ['Report.ts', 'report.TS', 'sub/report.js', 'node_modules/report.ts', 'sub/node_modules/x/Report.ts', 'd\u00e9j\u00e0 vu.ts', 'line\nbreak.ts', '-dash.ts', 'a[1].ts', '.hidden/report.ts'];
    await conn.exec(`rm -rf ${ROOT}/names; ${names.map((n) => `mkdir -p "$(dirname '${ROOT}/names/${n}')"; : > '${ROOT}/names/${n}'`).join('; ')}`);
    restart();
    expect(await FilenameIndexService.getInstance().buildIndex(conn, `${ROOT}/names`)).toMatchObject({ count: names.length });
    restart();
    choose({ [WEB]: [`${ROOT}/names`] });
    const find = async (query: string, include: string, exclude: string, caseSensitive: boolean, useIndex: boolean) => {
      messages.length = 0;
      await panel.performSearch(query, include, exclude, caseSensitive, false, true, false, useIndex);
      expect(messages.some((m) => m.type === 'searchNotice' && m.notices.some((n: string) => n.includes('saved index')))).toBe(useIndex);
      return rows().map((r) => r.path).sort();
    };
    let found = 0;
    for (const query of ['*', 'report', 'D\u00c9J\u00c0', '*.ts', '?eport.*', 'a[1]', '-dash', 'break', 'none']) {
      for (const [include, exclude] of [['', ''], ['*.ts', ''], ['sub/**', ''], ['', 'node_modules'], ['', 'sub'], ['*.{js,ts}', '.hidden, *.TS']]) {
        for (const caseSensitive of [false, true]) {
          const live = await find(query, include, exclude, caseSensitive, false);
          expect({ query, include, exclude, caseSensitive, rows: await find(query, include, exclude, caseSensitive, true) })
            .toEqual({ query, include, exclude, caseSensitive, rows: live });
          found += live.length;
        }
      }
    }
    expect(found).toBeGreaterThan(100);
  } finally {
    (FilenameIndexService as any)._instance = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

it('shows the rows of one server and names the other with the reason', async () => {
  await manager.disconnect(WEB);
  choose({ [DOWN]: ['/'], [WEB]: [`${ROOT}/d1`] });
  await run('needle');
  expect(rows()).toHaveLength(FILES);
  expect(notSearched()).toEqual([expect.objectContaining({ connectionId: DOWN, reason: expect.stringMatching(/ECONNREFUSED|EADDRNOTAVAIL/) })]);
  expect(last()).toMatchObject({ done: true, completedCount: 2, totalCount: 2 });
});

it.each([['nobody', false], ['a terminal', true], ['the user, who clicked Connect,', true]])('a server the search connected, used by %s: stays connected %s', async (who, stays) => {
  await manager.disconnect(WEB);
  choose({ [WEB]: [`${ROOT}/d1`] });
  if (who === 'a terminal') jest.spyOn(TerminalService.getInstance(), 'getTerminalCount').mockReturnValue(1);
  const search = run('no-such-text');
  if (who.startsWith('the user')) panel.keepConnection(WEB);
  await search;
  expect(manager.getConnection(WEB) !== undefined).toBe(stays);
});

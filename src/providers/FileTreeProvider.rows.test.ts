/** Rows of the file tree after a file was read, after a paste into the home folder, and under a file name filter. */
import { createMockConnection, createMockRemoteFile } from '../__mocks__/testHelpers';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FileService } from '../services/FileService';
import { FileTreeItem, FileTreeProvider, FilteredFileItem } from './FileTreeProvider';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); }
};
const labels = (rows: any[]): string[] => rows.filter((r) => r instanceof FileTreeItem).map((r) => String(r.label));

let provider: FileTreeProvider;
let conn: any;
let files: any[];
/** The rows VS Code was told to draw again; undefined means the whole tree. */
let redrawn: any[];

beforeEach(() => {
  files = [];
  conn = createMockConnection({ id: 'box:22:joe' });
  conn.listFiles = jest.fn(async () => [...files]);
  const manager = ConnectionManager.getInstance();
  jest.spyOn(manager, 'getConnection').mockReturnValue(conn);
  jest.spyOn(manager, 'getAllConnections').mockReturnValue([conn]);
  jest.spyOn(manager, 'getAllConnectionsWithReconnecting').mockReturnValue({ active: [conn], reconnecting: [] } as any);
  provider = new FileTreeProvider();
  redrawn = [];
  provider.onDidChangeTreeData((row) => { redrawn.push(row); });
});

afterEach(() => {
  provider.dispose();
  jest.restoreAllMocks();
});

async function rows(folder?: any): Promise<any[]> {
  const parent = folder ?? (await provider.getChildren())[0];
  await provider.getChildren(parent);
  await settle();
  return provider.getChildren(parent);
}
const file = (name: string, folder = '/home/joe', isDirectory = false) =>
  createMockRemoteFile(name, { path: `${folder}/${name}`, isDirectory });

describe('a row drawn while its file is read', () => {
  const loading = (isLoading: boolean, remotePath = '/home/joe/app.log') =>
    (FileService.getInstance() as any)._onFileLoadingChanged.fire({ remotePath, isLoading });

  it('loses "Loading" when the reading ends, and only that row is drawn again', async () => {
    files = [file('app.log'), file('other.log')];
    loading(true);
    const row = (await rows()).find((r) => r.label === 'app.log');
    expect(row.description).toContain('Loading /home/joe/app.log');
    redrawn = [];

    loading(false);
    expect(redrawn).toEqual([row]); // the same object: VS Code finds a row by its object
    expect(row.description).not.toContain('Loading');
    expect(row.iconPath.id).toBe('file');
    expect(row.tooltip.value).not.toContain('Loading');

    // Nothing left to draw the next time
    redrawn = [];
    loading(true);
    loading(false);
    expect(redrawn).toEqual([]);
  });

  it('also inside a folder, with "Open" when the file was opened meanwhile', async () => {
    files = [file('app.log')];
    loading(true);
    const folder = new FileTreeItem(file('joe', '/home', true), conn);
    const row = (await rows(folder)).find((r) => r.label === 'app.log');
    (FileService.getInstance() as any)._onOpenFilesChanged.fire(new Set(['/home/joe/app.log']));
    redrawn = [];
    loading(false);
    expect(redrawn).toEqual([row]);
    expect(row.description).toMatch(/Open$/);
  });
});

describe('the home folder, listed as "~"', () => {
  it.each([
    ['with files', [file('old.txt')]],
    ['empty', []],
  ])('shows a new file after a refresh of its full path: %s', async (_name, before) => {
    files = before;
    expect(labels(await rows())).toEqual(before.map((f) => f.name));

    files = [...before, file('new.txt')];
    provider.refreshFolder(conn.id, '/home/joe');
    expect(labels(await rows())).toContain('new.txt');
  });

  it('also when the shell and the file listing name the home folder differently (a link)', async () => {
    files = [file('old.txt', '/data/joe')];
    await rows();
    files = [...files, file('new.txt', '/data/joe')];
    provider.refreshFolder(conn.id, '/home/joe');
    expect(labels(await rows())).toContain('new.txt');
  });

  it('is not listed again for a folder inside it', async () => {
    files = [file('sub', '/home/joe', true)];
    await rows();
    conn.listFiles.mockClear();
    provider.refreshFolder(conn.id, '/home/joe/sub');
    await rows();
    expect(conn.listFiles.mock.calls.filter(([p]: [string]) => p === '~')).toEqual([]);
  });
});

describe('the file name filter', () => {
  // The server search finds "*text*", with a wildcard in the text as well
  const found = (...names: string[]) => names.map((n) => ({ path: `/home/joe/${n}`, line: 0, match: '' }));

  it('with a wildcard: shows only whole names that match', async () => {
    files = [file('app.js'), file('package.json'), file('UP.JS')];
    conn.searchFiles = jest.fn(async () => found('app.js', 'package.json', 'UP.JS'));
    const result = await provider.setFilenameFilter('*.js', '/home/joe', conn);

    expect(labels(await rows()).sort()).toEqual(['UP.JS', 'app.js']);
    expect(result?.count).toBe(2);
    expect(provider.getMatchCount(conn.id, '/home/joe')).toBe(2);
  });

  it('without a wildcard: shows names that hold the text', async () => {
    files = [file('app.js'), file('package.json'), file('readme')];
    conn.searchFiles = jest.fn(async () => found('app.js', 'package.json'));
    await provider.setFilenameFilter('js', '/home/joe', conn);
    expect(labels(await rows()).sort()).toEqual(['app.js', 'package.json']);
  });

  it('still says that the limit was reached when names were left out', async () => {
    jest.spyOn(require('vscode').workspace, 'getConfiguration').mockReturnValue({ get: (k: string, d: unknown) => (k === 'filterMaxResults' ? 2 : d) });
    conn.searchFiles = jest.fn(async () => found('app.js', 'package.json'));
    expect(await provider.setFilenameFilter('*.js', '/home/joe', conn)).toEqual({ hitLimit: true, count: 1, limit: 2 });
  });

  it('a wildcard is part of the search on the server, so other names do not use up the limit', async () => {
    const asked: Array<string | undefined> = [];
    conn.searchFiles = jest.fn(async (_p: string, text: string, options: any) => { asked.push(options.wholeName ? text : undefined); return []; });
    for (const text of ['*.js', 'a?-1*', 'js', '*,x', '*[1]*', '{a}* ', 'été-*', '*/a']) {
      await provider.setFilenameFilter(text, '/home/joe', conn);
    }
    provider.setFilter('*é*');
    await provider.searchServerForFilter();
    expect(asked).toEqual(['*.js', 'a?-1*', undefined, '*,x', '*[1]*', '{a}* ', 'été-*', undefined, '*é*']);
  });

  it.each([['~', '/home/joe'], ['~/www', '/home/joe/www'], ['/srv', '/srv']])('the filter for all servers searches %s as %s', async (shown, folder) => {
    conn.resolveHomePath = jest.fn(async () => '/home/joe');
    conn.searchFiles = jest.fn(async () => []);
    provider.setCurrentPath(conn.id, shown);
    provider.setFilter('js');
    await provider.searchServerForFilter();
    expect(conn.searchFiles.mock.calls.map(([asked]: string[]) => asked)).toEqual([folder]);
  });

  it('the filter for all servers says that the limit was reached, also when no name is left', async () => {
    jest.spyOn(require('vscode').workspace, 'getConfiguration').mockReturnValue({ get: (k: string, d: unknown) => (k === 'filterMaxResults' ? 2 : d) });
    conn.searchFiles = jest.fn(async () => found('deep/a.json', 'deep/b.json'));
    provider.setFilter('*.js');
    expect(await provider.searchServerForFilter()).toEqual({ hitLimit: true, count: 0, limit: 2 });
  });

  it('the filter for all servers lists only whole names too', async () => {
    conn.searchFiles = jest.fn(async () => found('deep/app.js', 'deep/package.json'));
    provider.setFilter('*.js');
    await provider.searchServerForFilter();
    expect(provider.getDeepFilterResults(conn.id).map((f) => f.name)).toEqual(['app.js']);
  });

  it('a row found by the filter offers no menu entry that the server cannot do', () => {
    const ftp: any = { ...createMockConnection({ id: 'ftp:21:joe' }), capabilities: { type: 'ftp' } };
    expect(new FilteredFileItem(file('a.zip'), ftp).contextValue).toBe('file.ftp');
    expect(new FilteredFileItem(file('a.zip'), conn).contextValue).toBe('file.archive');
    expect(new FilteredFileItem(file('a.txt'), conn).contextValue).toBe('file');
  });
});

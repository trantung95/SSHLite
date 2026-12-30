import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as zlib from 'zlib';
import { setMockConfig, clearMockConfig } from '../__mocks__/vscode';
import { FilenameIndexService } from './FilenameIndexService';

// A minimal in-memory ExtensionContext: real temp dir for the gz blobs + a
// Map-backed globalState (the shared vscode mock's globalState is a no-op).
function makeContext(dir: string): any {
  const store = new Map<string, unknown>();
  return {
    globalStorageUri: { fsPath: dir },
    globalState: {
      get: (k: string, d: unknown) => (store.has(k) ? store.get(k) : d),
      update: async (k: string, v: unknown) => { store.set(k, v); },
    },
  };
}

// Like the server: the rows come while the command runs, and all of them again at its end
const answer = (paths: string[], options: any) => {
  const rows = paths.map((p) => ({ path: p }));
  if (rows.length > 0) options.onResults?.(rows);
  return rows;
};

// A fake SSHConnection: only `host` (for the stable key) and `searchFiles`.
function makeConn(hostName: string, paths: string[]): any {
  return {
    host: { host: hostName, port: 22, username: 'u' },
    searchFiles: jest.fn(async (_p: string, _q: string, o: any) => answer(paths, o)),
  };
}

describe('FilenameIndexService', () => {
  let tmp: string;
  let svc: FilenameIndexService;

  beforeEach(() => {
    (FilenameIndexService as any)._instance = undefined;
    clearMockConfig();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sshlite-idx-'));
    svc = FilenameIndexService.getInstance();
    svc.initialize(makeContext(tmp));
  });

  afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const FILES = [
    '/home/u/app.ts',
    '/home/u/sub/app.js',
    '/home/u/readme.md',
    '/home/u/sub/util.ts',
  ];

  it('keeps the last index when a new one cannot be recorded', async () => {
    await svc.buildIndex(makeConn('h1', FILES), '/home/u');
    const state = (svc as any).context.globalState;
    const update = jest.spyOn(state, 'update').mockRejectedValue(new Error('disk full'));
    await expect(svc.buildIndex(makeConn('h1', ['/home/u/new']), '/home/u')).rejects.toThrow('disk full');
    update.mockRestore();
    expect((await svc.search(makeConn('h1', []), '/home/u', 'app', false))?.results).toHaveLength(2);
  });

  it('removes what a build that was killed left behind, not what may still be written', async () => {
    const dir = path.join(tmp, 'filename-index');
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/home/u');
    const [first] = fs.readdirSync(dir);
    const like = (id: string) => path.join(dir, first.slice(0, 41) + id + '.gz');
    fs.writeFileSync(like('killed'), 'x');
    fs.utimesSync(like('killed'), new Date(0), new Date(0));
    fs.writeFileSync(like('running'), 'x');
    fs.writeFileSync(path.join(dir, 'other-folder.gz'), 'x');
    fs.utimesSync(path.join(dir, 'other-folder.gz'), new Date(0), new Date(0));
    await svc.buildIndex(conn, '/home/u');
    const left = fs.readdirSync(dir);
    expect(left).toHaveLength(3);
    expect(left).toEqual(expect.arrayContaining([path.basename(like('running')), 'other-folder.gz']));
  });

  it('an index of the whole server leaves out what the search leaves out there', async () => {
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/');
    await svc.buildIndex(conn, '/home/u');
    const asked = (conn.searchFiles as jest.Mock).mock.calls.map((c) => [c[0], c[2].excludePattern]);
    expect(asked).toEqual([['/', '/proc,/sys,/dev'], ['/home/u', undefined]]);
  });

  it('builds a snapshot, persists it gzipped, and reports count + meta', async () => {
    const conn = makeConn('h1', FILES);
    const res = await svc.buildIndex(conn, '/home/u');
    expect('count' in res && res.count).toBe(FILES.length);
    // gz blob written to disk
    const files = fs.readdirSync(path.join(tmp, 'filename-index'));
    expect(files.some((f) => f.endsWith('.gz'))).toBe(true);
    const meta = svc.getSnapshotMeta(conn, '/home/u');
    expect(meta).not.toBeNull();
    expect(meta!.count).toBe(FILES.length);
  });

  it('searches the snapshot LOCALLY by basename (case-insensitive default), no remote call', async () => {
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/home/u');
    conn.searchFiles.mockClear();
    const hit = await svc.search(conn, '/home/u', 'APP', false, 0);
    expect(hit).not.toBeNull();
    expect(hit!.results.map((r) => r.path).sort()).toEqual(['/home/u/app.ts', '/home/u/sub/app.js']);
    // Purely local — no remote round-trip.
    expect(conn.searchFiles).not.toHaveBeenCalled();
  });

  it('case-sensitive search respects case', async () => {
    const conn = makeConn('h1', ['/home/u/App.ts', '/home/u/app.ts']);
    await svc.buildIndex(conn, '/home/u');
    const hit = await svc.search(conn, '/home/u', 'App', true, 0);
    expect(hit!.results.map((r) => r.path)).toEqual(['/home/u/App.ts']);
  });

  it('returns null for a folder that was never indexed (caller falls back to live)', async () => {
    const conn = makeConn('h1', FILES);
    expect(await svc.search(conn, '/home/u', 'app', false, 0)).toBeNull();
  });

  it('keys snapshots per host, so another host has no snapshot', async () => {
    const a = makeConn('hostA', FILES);
    await svc.buildIndex(a, '/home/u');
    const b = makeConn('hostB', FILES);
    expect(await svc.search(b, '/home/u', 'app', false, 0)).toBeNull();
  });

  it('allows exactly the entry cap and refuses one file more (never stores a truncated index)', async () => {
    setMockConfig('sshLite.filenameIndexMaxEntries', 4);
    // Like the server: never more rows than asked for
    const conn = (paths: string[]) => {
      const c = makeConn('h1', paths);
      c.searchFiles.mockImplementation(async (_p: string, _q: string, o: any) =>
        answer(paths.slice(0, o.maxResults || undefined), o));
      return c;
    };
    const more = conn([...FILES, '/home/u/one-more.ts']);
    expect(await svc.buildIndex(more, '/home/u')).toEqual({ refused: 'too-large', limit: 4 });
    expect(svc.getSnapshotMeta(more, '/home/u')).toBeNull();
    expect(await svc.buildIndex(conn(FILES), '/home/u')).toMatchObject({ count: 4 });
  });

  it('fails for a folder that does not exist, and keeps no empty index of it', async () => {
    const conn = makeConn('h1', []);
    conn.searchFiles.mockImplementation(async (p: string, _q: string, o: any) => {
      o.onSkipped?.({ missing: [p], unreadable: [] });
      return [];
    });
    await expect(svc.buildIndex(conn, '/home/gone')).rejects.toThrow(/\/home\/gone does not exist/);
    expect(svc.getSnapshotMeta(conn, '/home/gone')).toBeNull();
  });

  it('remembers the folders it could not read and returns them with the matches', async () => {
    const conn = makeConn('h1', FILES);
    conn.searchFiles.mockImplementation(async (_p: string, _q: string, o: any) => {
      o.onSkipped?.({ missing: [], unreadable: ['/home/u/secret'] });
      return answer(FILES, o);
    });
    await svc.buildIndex(conn, '/home/u');
    expect((await svc.search(conn, '/home/u', 'app', false))!.unreadable).toEqual(['/home/u/secret']);
    // An index of an older version has no such list
    for (const meta of Object.values<any>((svc as any).getManifest())) delete meta.unreadable;
    expect(await svc.search(conn, '/home/u', 'app', false)).toMatchObject({ unreadable: [], count: FILES.length });
  });

  it('reports a distinct "aborted" refusal on cancel (so the UI stays silent, not a false "too-large")', async () => {
    const ac = new AbortController();
    ac.abort();
    const conn = makeConn('h1', FILES);
    const res = await svc.buildIndex(conn, '/home/u', ac.signal);
    expect('refused' in res && res.refused).toBe('aborted');
    expect(svc.getSnapshotMeta(conn, '/home/u')).toBeNull();
  });

  it('does not store an index when the list of files was cut short', async () => {
    const conn = makeConn('h1', FILES);
    conn.searchFiles.mockImplementation(async (_p: string, _q: string, o: any) => {
      o.onSkipped?.({ missing: [], unreadable: [], failed: 'terminated by signal 9' });
      return answer([FILES[0]], o);
    });
    await expect(svc.buildIndex(conn, '/home/u')).rejects.toThrow(/signal 9/);
    expect(svc.getSnapshotMeta(conn, '/home/u')).toBeNull();
  });

  it('remove() deletes the snapshot and its blob', async () => {
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/home/u');
    await svc.remove(conn, '/home/u');
    expect(svc.getSnapshotMeta(conn, '/home/u')).toBeNull();
    expect(await svc.search(conn, '/home/u', 'app', false, 0)).toBeNull();
  });

  it('respects maxResults when searching the snapshot', async () => {
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/home/u');
    const hit = await svc.search(conn, '/home/u', '', false, 2); // empty matches all basenames
    expect(hit!.results.length).toBe(2);
  });

  describe('a folder with very many files', () => {
    const MANY = Array.from({ length: 300_000 }, (_, i) => `/big/d${i % 97}/${i}-d\u00e9j\u00e0.${i % 2 ? 'ts' : 'log'}`);
    const stored = () => fs.readdirSync(path.join(tmp, 'filename-index'));
    // The rows come in parts, as over the network
    const bigConn = (paths = MANY) => {
      const conn = makeConn('big', []);
      conn.searchFiles.mockImplementation(async (_p: string, _q: string, o: any) => {
        for (let i = 0; i < paths.length && !o.signal?.aborted; i += 10_000) {
          answer(paths.slice(i, i + 10_000), o);
          await new Promise((r) => setImmediate(r));
        }
        return o.signal?.aborted ? [] : paths.map((p) => ({ path: p }));
      });
      return conn;
    };
    /** Runs `work` and counts how often something else got its turn meanwhile. */
    const turnsDuring = async <T>(work: Promise<T>): Promise<{ turns: number; value: T }> => {
      let turns = 0;
      let running = true;
      const other = () => { if (running) { turns++; setImmediate(other); } };
      setImmediate(other);
      const value = await work;
      running = false;
      return { turns, value };
    };

    it('gives every name back, also one that is cut between two parts of the file', async () => {
      const conn = bigConn();
      expect(await svc.buildIndex(conn, '/big')).toMatchObject({ count: MANY.length });
      expect((await svc.search(conn, '/big', '', false))!.results.map((r) => r.path)).toEqual(MANY);
      expect((await svc.search(conn, '/big', '.TS', false))!.results).toHaveLength(MANY.length / 2);
    }, 30_000);

    it('lets the editor work while it writes and reads the index', async () => {
      const sync = [jest.spyOn(zlib, 'gzipSync'), jest.spyOn(zlib, 'gunzipSync')];
      const conn = bigConn();
      await svc.buildIndex(conn, '/big');
      const { turns, value } = await turnsDuring(svc.search(conn, '/big', 'nothing has this name', false));
      expect(value!.results).toEqual([]);
      expect(turns).toBeGreaterThan(10);
      sync.forEach((spy) => expect(spy).not.toHaveBeenCalled());
    });

    it('stops reading when the search is cancelled', async () => {
      const conn = bigConn();
      await svc.buildIndex(conn, '/big');
      const ac = new AbortController();
      const search = svc.search(conn, '/big', '', false, 0, '', '', ac.signal);
      setImmediate(() => ac.abort());
      expect((await search)!.results.length).toBeLessThan(MANY.length);
    });

    it.each(['while the names arrive', 'while the file is written'])('keeps the old index after a cancel %s', async (when) => {
      const conn = bigConn();
      await svc.buildIndex(conn, '/big');
      const before = stored();
      const ac = new AbortController();
      const list = conn.searchFiles.getMockImplementation();
      conn.searchFiles.mockImplementation(async (p: string, q: string, o: any) => {
        if (when === 'while the names arrive') setImmediate(() => ac.abort());
        const rows = await list(p, q, o);
        if (when === 'while the file is written') setImmediate(() => ac.abort());
        return rows;
      });
      expect(await svc.buildIndex(conn, '/big', ac.signal)).toMatchObject({ refused: 'aborted' });
      expect(stored()).toEqual(before);
      expect((await svc.search(conn, '/big', '', false))!.results).toHaveLength(MANY.length);
    });

    it('can be made again while a search reads the old one, and leaves one file', async () => {
      const conn = bigConn();
      await svc.buildIndex(conn, '/big');
      const [search] = await Promise.all([svc.search(conn, '/big', '', false), svc.buildIndex(bigConn(FILES), '/big')]);
      expect(search!.results).toHaveLength(MANY.length);
      // Node 20 on Windows lists a deleted file until its reader has closed it
      for (let i = 0; i < 100 && stored().length > 1; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stored()).toHaveLength(1);
      expect((await svc.search(conn, '/big', '', false))!.results).toHaveLength(FILES.length);
    });

    it('says why when the file cannot be written', async () => {
      const conn = bigConn();
      jest.spyOn(svc as any, 'newFileFor').mockReturnValue(path.join('no-such-folder', 'x.gz'));
      await expect(svc.buildIndex(conn, '/big')).rejects.toThrow(/ENOENT/);
      expect(svc.getSnapshotMeta(conn, '/big')).toBeNull();
    });

    it('falls back to a live search when the file is damaged', async () => {
      const conn = bigConn();
      await svc.buildIndex(conn, '/big');
      const file = path.join(tmp, 'filename-index', stored()[0]);
      fs.truncateSync(file, fs.statSync(file).size - 100);
      expect(await svc.search(conn, '/big', '', false)).toBeNull();
    });
  });

  describe('same rows as a live search', () => {
    const TREE = ['/s/a.ts', '/s/dist/b.ts', '/s/pkg/dist/c.ts', '/s/pkg/d.log', '/s/pkg/e.js', '/s/caf\u00e9.ts'];
    const find = async (pattern: string, include = '', exclude = '', max = 0) => {
      const conn = makeConn('same', TREE);
      await svc.buildIndex(conn, '/s');
      return (await svc.search(conn, '/s', pattern, false, max, include, exclude))!.results.map((r) => r.path);
    };

    it('lists files only, so a folder name is never a hit', async () => {
      const conn = makeConn('files', TREE);
      await svc.buildIndex(conn, '/s');
      expect(conn.searchFiles.mock.calls[0][2].findType).toBe('f');
    });

    it('applies the exclude pattern to the file and to every folder above it', async () => {
      expect(await find('', '', 'dist')).toEqual(['/s/a.ts', '/s/pkg/d.log', '/s/pkg/e.js', '/s/caf\u00e9.ts']);
    });

    it('applies the include pattern', async () => {
      expect(await find('', '*.{js,log}')).toEqual(['/s/pkg/d.log', '/s/pkg/e.js']);
    });

    it('understands patterns written as a whole path', async () => {
      expect(await find('', '/s/pkg/**')).toEqual(['/s/pkg/dist/c.ts', '/s/pkg/d.log', '/s/pkg/e.js']);
      expect(await find('', '', '/s/pkg')).toEqual(['/s/a.ts', '/s/dist/b.ts', '/s/caf\u00e9.ts']);
    });

    it('supports * and ? in the name and ignores the case of accented letters', async () => {
      expect(await find('?.j*')).toEqual(['/s/pkg/e.js']);
      expect(await find('F\u00c9')).toEqual(['/s/caf\u00e9.ts']);
    });

    it('counts the limit after filtering', async () => {
      expect(await find('', '', 'dist', 2)).toEqual(['/s/a.ts', '/s/pkg/d.log']);
    });

    it('does not use a snapshot of an older version, which also held folders', async () => {
      const conn = makeConn('old', TREE);
      await svc.buildIndex(conn, '/s');
      const manifest = (svc as any).getManifest();
      for (const meta of Object.values<any>(manifest)) delete meta.filesOnly;
      expect(await svc.search(conn, '/s', 'a', false)).toBeNull();
    });

    it('keeps a name with a line break in one piece', async () => {
      const conn = makeConn('nl', ['/s/one\ntwo.txt', '/s/b.txt']);
      await svc.buildIndex(conn, '/s');
      const found = async (query: string) => (await svc.search(conn, '/s', query, false))!.results.map((r) => r.path);
      expect(await found('two')).toEqual(['/s/one\ntwo.txt']);
      expect(await found('txt')).toEqual(['/s/one\ntwo.txt', '/s/b.txt']);
      const alone = makeConn('nl1', ['/s/one\ntwo.txt']);
      await svc.buildIndex(alone, '/s');
      expect((await svc.search(alone, '/s', '', false))!.results).toEqual([{ path: '/s/one\ntwo.txt' }]);
    });

    it('still reads a snapshot written before, with one name per line', async () => {
      const conn = makeConn('lines', TREE);
      await svc.buildIndex(conn, '/s');
      const [meta] = svc.listForHost(conn);
      fs.writeFileSync(path.join(tmp, 'filename-index', meta.file), zlib.gzipSync('/s/a.ts\n/s/sub/b.ts'));
      expect((await svc.search(conn, '/s', 'ts', false))!.results.map((r) => r.path)).toEqual(['/s/a.ts', '/s/sub/b.ts']);
    });

    it('filenameIndexMaxEntries 0 means no limit', async () => {
      setMockConfig('sshLite.filenameIndexMaxEntries', 0);
      const conn = makeConn('nolimit', TREE);
      expect(await svc.buildIndex(conn, '/s')).toMatchObject({ count: TREE.length });
    });
  });
});

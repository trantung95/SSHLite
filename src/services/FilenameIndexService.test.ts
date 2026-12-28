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

// A fake SSHConnection: only `host` (for the stable key) and `searchFiles`.
function makeConn(hostName: string, paths: string[]): any {
  return {
    host: { host: hostName, port: 22, username: 'u' },
    searchFiles: jest.fn().mockResolvedValue(paths.map((p) => ({ path: p }))),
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
    const hit = svc.search(conn, '/home/u', 'APP', false, 0);
    expect(hit).not.toBeNull();
    expect(hit!.results.map((r) => r.path).sort()).toEqual(['/home/u/app.ts', '/home/u/sub/app.js']);
    // Purely local — no remote round-trip.
    expect(conn.searchFiles).not.toHaveBeenCalled();
  });

  it('case-sensitive search respects case', async () => {
    const conn = makeConn('h1', ['/home/u/App.ts', '/home/u/app.ts']);
    await svc.buildIndex(conn, '/home/u');
    const hit = svc.search(conn, '/home/u', 'App', true, 0);
    expect(hit!.results.map((r) => r.path)).toEqual(['/home/u/App.ts']);
  });

  it('returns null for a folder that was never indexed (caller falls back to live)', () => {
    const conn = makeConn('h1', FILES);
    expect(svc.search(conn, '/home/u', 'app', false, 0)).toBeNull();
  });

  it('keys snapshots per host, so another host has no snapshot', async () => {
    const a = makeConn('hostA', FILES);
    await svc.buildIndex(a, '/home/u');
    const b = makeConn('hostB', FILES);
    expect(svc.search(b, '/home/u', 'app', false, 0)).toBeNull();
  });

  it('REFUSES to index when the listing reaches the entry cap (never stores a truncated index)', async () => {
    setMockConfig('sshLite.filenameIndexMaxEntries', 4); // cap == result length
    const conn = makeConn('h1', FILES); // returns exactly 4 → treated as possibly truncated
    const res = await svc.buildIndex(conn, '/home/u');
    expect('refused' in res && res.refused).toBe('too-large');
    expect(svc.getSnapshotMeta(conn, '/home/u')).toBeNull();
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
      return [{ path: FILES[0] }];
    });
    await expect(svc.buildIndex(conn, '/home/u')).rejects.toThrow(/signal 9/);
    expect(svc.getSnapshotMeta(conn, '/home/u')).toBeNull();
  });

  it('remove() deletes the snapshot and its blob', async () => {
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/home/u');
    await svc.remove(conn, '/home/u');
    expect(svc.getSnapshotMeta(conn, '/home/u')).toBeNull();
    expect(svc.search(conn, '/home/u', 'app', false, 0)).toBeNull();
  });

  it('respects maxResults when searching the snapshot', async () => {
    const conn = makeConn('h1', FILES);
    await svc.buildIndex(conn, '/home/u');
    const hit = svc.search(conn, '/home/u', '', false, 2); // empty matches all basenames
    expect(hit!.results.length).toBe(2);
  });

  describe('same rows as a live search', () => {
    const TREE = ['/s/a.ts', '/s/dist/b.ts', '/s/pkg/dist/c.ts', '/s/pkg/d.log', '/s/pkg/e.js', '/s/caf\u00e9.ts'];
    const find = async (pattern: string, include = '', exclude = '', max = 0) => {
      const conn = makeConn('same', TREE);
      await svc.buildIndex(conn, '/s');
      return svc.search(conn, '/s', pattern, false, max, include, exclude)!.results.map((r) => r.path);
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
      expect(svc.search(conn, '/s', 'a', false)).toBeNull();
    });

    it('keeps a name with a line break in one piece', async () => {
      const conn = makeConn('nl', ['/s/one\ntwo.txt', '/s/b.txt']);
      await svc.buildIndex(conn, '/s');
      const found = (query: string) => svc.search(conn, '/s', query, false)!.results.map((r) => r.path);
      expect(found('two')).toEqual(['/s/one\ntwo.txt']);
      expect(found('txt')).toEqual(['/s/one\ntwo.txt', '/s/b.txt']);
      const alone = makeConn('nl1', ['/s/one\ntwo.txt']);
      await svc.buildIndex(alone, '/s');
      expect(svc.search(alone, '/s', '', false)!.results).toEqual([{ path: '/s/one\ntwo.txt' }]);
    });

    it('still reads a snapshot written before, with one name per line', async () => {
      const conn = makeConn('lines', TREE);
      await svc.buildIndex(conn, '/s');
      const [meta] = svc.listForHost(conn);
      fs.writeFileSync(path.join(tmp, 'filename-index', meta.file), zlib.gzipSync('/s/a.ts\n/s/sub/b.ts'));
      expect(svc.search(conn, '/s', 'ts', false)!.results.map((r) => r.path)).toEqual(['/s/a.ts', '/s/sub/b.ts']);
    });

    it('filenameIndexMaxEntries 0 means no limit', async () => {
      setMockConfig('sshLite.filenameIndexMaxEntries', 0);
      const conn = makeConn('nolimit', TREE);
      expect(await svc.buildIndex(conn, '/s')).toMatchObject({ count: TREE.length });
    });
  });
});

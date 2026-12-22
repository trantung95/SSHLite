/**
 * Docker integration test - random moves, renames and saves on real servers (issue #18).
 *
 * Every file is open in an editor and is saved at random moments while files and folders are
 * dragged between two filesystems, two SSH servers and an FTP server. Afterwards:
 *   - each editor's file holds the last text saved in it, at the place the editor points to
 *   - the servers hold exactly those files: none lost, none left behind, none duplicated
 *
 * A failure prints its seed. Repeat it with MOVE_SEED=<seed>; more rounds with MOVE_ROUNDS=<n>.
 * Run: npm run test:docker
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { FTPConnection } from '../connection/FTPConnection';
import { FileTreeProvider } from '../providers/FileTreeProvider';
import { FileService } from '../services/FileService';
import { connectWithRetry } from './ftpTestHelpers';
import { AnyConn, drag, fileItem, makeSsh, openEditor, register, setUpRealConnections, sleep, unregister } from './moveTestHelpers';

const FIRST_SEED = Number(process.env.MOVE_SEED ?? 1);
const ROUNDS = Number(process.env.MOVE_ROUNDS ?? 4);
const STEPS = 22;
const seeds = Array.from({ length: ROUNDS }, (_, i) => FIRST_SEED + i);

function randomFrom(seed: number): (n: number) => number {
  let a = seed * 2654435761;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

describe('issue #18 - random moves and saves (e2e)', () => {
  let s1: SSHConnection;
  let s3: SSHConnection;
  let ftp: FTPConnection;
  let ftpHome: string;
  let provider: FileTreeProvider;
  const showError = vscode.window.showErrorMessage as jest.Mock;
  const showInput = vscode.window.showInputBox as jest.Mock;

  beforeAll(async () => {
    setUpRealConnections();
    s1 = makeSsh('rnd-s1', 2201, 'testuser', 'testpass');
    s3 = makeSsh('rnd-s3', 2203, 'admin', 'adminpass');
    ftp = new FTPConnection(
      { id: 'rnd-ftp', name: 'ftp', host: '127.0.0.1', port: 2207, username: 'testuser', source: 'saved', connectionType: 'ftp' },
      { id: 'pw:testpass', label: 'pw', type: 'password' }
    );
    await s1.connect();
    await s3.connect();
    await connectWithRetry(ftp);
    [s1, s3, ftp].forEach(register);
    ftpHome = (await ftp.resolveHomePath()).replace(/\/$/, '');
    provider = new FileTreeProvider();
  }, 200000);

  afterAll(async () => {
    provider?.dispose();
    for (const conn of [s1, s3, ftp]) { await unregister(conn); }
  });

  async function filesBelow(conn: AnyConn, dir: string): Promise<string[]> {
    const found: string[] = [];
    for (const f of await conn.listFiles(dir)) {
      if (f.isDirectory) { found.push(...await filesBelow(conn, f.path)); } else { found.push(f.path); }
    }
    return found;
  }

  it.each(seeds)('seed %i: nothing is lost, left behind or duplicated', async (seed) => {
    const pick = randomFrom(seed);
    const id = `rnd_${Date.now()}_${seed}`;
    const roots: Array<{ conn: AnyConn; dir: string }> = [
      { conn: s1, dir: `/tmp/${id}` }, { conn: s1, dir: `/dev/shm/${id}` },
      { conn: s3, dir: `/tmp/${id}` }, { conn: ftp, dir: `${ftpHome}/${id}` },
    ];
    const byId = new Map<string, AnyConn>(roots.map((r) => [r.conn.id, r.conn]));
    const steps: string[] = [];
    const problems: string[] = [];
    showError.mockReset().mockImplementation(async (m: string) => { problems.push(m); });

    for (const { conn, dir } of roots) { await conn.mkdir(dir); }
    const editors: Array<{ name: string; text: string; ed: ReturnType<typeof openEditor> }> = [];
    const add = async (name: string, conn: AnyConn, p: string) => {
      await conn.writeFile(p, Buffer.from(`${name} v0`));
      editors.push({ name, text: `${name} v0`, ed: openEditor(conn, p) });
    };
    for (let d = 0; d < 3; d++) {
      const { conn, dir } = roots[d];
      await conn.mkdir(`${dir}/dir.${d}`);
      await add(`in${d}a`, conn, `${dir}/dir.${d}/a.txt`);
      await add(`in${d}b`, conn, `${dir}/dir.${d}/b.txt`);
      await add(`loose${d}`, conn, `${dir}/same name.txt`); // same name everywhere: moves must clash
    }

    /** Where folder d is now, read from its file a.txt that only ever moves with it. */
    const folder = (d: number) => {
      const place = editors[d * 3].ed.place;
      return { conn: byId.get(place.connectionId)!, p: path.posix.dirname(place.remotePath) };
    };
    const target = () => {
      const n = pick(roots.length + 3);
      return n < roots.length ? { conn: roots[n].conn, p: roots[n].dir } : folder(n - roots.length);
    };
    const save = (e: typeof editors[number], n: number) => {
      e.text = `${e.name} v${n} ${'x'.repeat(pick(3) === 0 ? 400000 : 10)}`;
      e.ed.save(e.text);
      steps.push(`save ${e.name} v${n}`);
    };

    for (let i = 1; i <= STEPS; i++) {
      for (let k = pick(3); k > 0; k--) { save(editors[pick(editors.length)], i); }
      await sleep([0, 0, 300, 520, 700][pick(5)]);
      let source: { conn: AnyConn; p: string; isDir: boolean };
      if (pick(2)) {
        source = { ...folder(pick(3)), isDir: true };
      } else {
        const { place } = editors[pick(3) * 3 + 2].ed;
        source = { conn: byId.get(place.connectionId)!, p: place.remotePath, isDir: false };
      }
      let action: Promise<unknown>;
      if (pick(4) === 0) {
        const name = `renamed ${i}${source.isDir ? '' : '.txt'}`;
        showInput.mockResolvedValueOnce(name);
        steps.push(`rename ${source.conn.id}:${source.p} -> ${name}`);
        action = FileService.getInstance().renameRemote(source.conn as SSHConnection, fileItem(source.conn, source.p, source.isDir).file);
      } else {
        const to = target();
        steps.push(`move ${source.conn.id}:${source.p} -> ${to.conn.id}:${to.p}`);
        const items = [fileItem(source.conn, source.p, source.isDir)];
        const { place } = editors[pick(3) * 3 + 2].ed;
        if (pick(3) === 0 && place.remotePath !== source.p && !place.remotePath.startsWith(`${source.p}/`)) {
          steps.push(`  together with ${place.connectionId}:${place.remotePath}`);
          items.push(fileItem(byId.get(place.connectionId)!, place.remotePath, false));
        }
        action = drag(provider, items, fileItem(to.conn, to.p, true));
      }
      await sleep(pick(2) * 30);
      if (pick(2)) { save(editors[pick(editors.length)], i + 0.5); }
      await action;
    }

    for (const { ed } of editors) { await ed.uploaded(); }
    await sleep(100);
    for (const { ed } of editors) { await ed.uploaded(); }

    const wrong: string[] = [];
    for (const { name, text, ed } of editors) {
      const { connectionId, remotePath } = ed.place;
      const got = await byId.get(connectionId)!.readFile(remotePath).then((b) => b.toString(), (e) => `<${e.message}>`);
      if (got !== text) { wrong.push(`${name} at ${connectionId}:${remotePath}: got "${got.slice(0, 60)}" want "${text.slice(0, 60)}"`); }
    }
    const onServers: string[] = [];
    for (const { conn, dir } of roots) { onServers.push(...(await filesBelow(conn, dir)).map((p) => `${conn.id}:${p}`)); }
    const expected = editors.map(({ ed }) => `${ed.place.connectionId}:${ed.place.remotePath}`);

    for (const { ed } of editors) { ed.close(); }
    for (const { conn, dir } of roots) { await FileService.getInstance().deleteRemotePath(conn as SSHConnection, dir, true).catch(() => undefined); }

    const report = { seed, wrong, problems, extra: onServers.filter((p) => !expected.includes(p)), steps: [] as string[] };
    if (wrong.length || problems.length || report.extra.length) { report.steps = steps; }
    expect(report).toEqual({ seed, wrong: [], problems: [], extra: [], steps: [] });
    expect(onServers.sort()).toEqual(expected.sort());
  }, 180000);
});

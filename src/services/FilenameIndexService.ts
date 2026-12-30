import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import * as crypto from 'crypto';
import { pipeline } from 'stream';
import { SSHConnection } from '../connection/SSHConnection';
import { createNameMatcher, createPathFilter } from '../connection/searchCommandBuilder';
import { infoLog, diagLog } from '../utils/diagnosticLog';
import { assertCapability } from '../utils/capabilityGuard';
import { effectiveHostPort } from './HostService';
import { buildHostId } from '../utils/hostId';
import { isWindowsServer } from '../utils/windowsServer';

/**
 * Folders of the running system, not of the disk: reading them never ends. A search that
 * starts at "/" leaves them out, unless the user picked one of them.
 */
export const SYSTEM_FOLDERS = ['/proc', '/sys', '/dev'];

/**
 * Client-side filename snapshot index.
 *
 * Unlike server indexes (plocate), this lives entirely on the CLIENT — zero
 * footprint on the remote, works on ANY server including busybox. A user
 * explicitly indexes a folder ("Index folder for fast filename search"); we run
 * ONE remote listing, gzip the path list into the extension's globalStorage, and
 * later filename filters in that folder match LOCALLY — 0 round-trips, instant.
 *
 * Like any index it is a point-in-time SNAPSHOT and goes stale; the UI always
 * shows the snapshot age and offers a rebuild, and live search remains the
 * default. LITE: the build is user-triggered, never automatic; a build that
 * would exceed the entry cap is REFUSED rather than silently truncated (a
 * truncated filename index would miss files — a "true data, no missing" break).
 */

interface SnapshotMeta {
  /** Stable host signature `host:port:user` (survives reconnects). */
  hostKey: string;
  basePath: string;
  /** Epoch ms the snapshot was built. */
  timestamp: number;
  count: number;
  /** gz filename under the index dir. */
  file: string;
  /** Not set on snapshots of older versions: those also hold folders, so a search cannot use them. */
  filesOnly?: true;
  /** Folders that could not be read, so their files are not in the snapshot. */
  unreadable?: string[];
}

interface IndexManifest {
  [key: string]: SnapshotMeta;
}

const MANIFEST_KEY = 'sshLite.filenameIndex';
const INDEX_DIRNAME = 'filename-index';

/** The names in a snapshot, a part at a time: a file of millions of names must not stop the editor. */
async function* readNames(file: string): AsyncGenerator<string[]> {
  let separator: number | undefined;
  let rest: Buffer = Buffer.alloc(0);
  const chunks = pipeline(fs.createReadStream(file), zlib.createGunzip({ chunkSize: 256 * 1024 }), () => undefined);
  for await (const chunk of chunks as AsyncIterable<Buffer>) {
    // A name may hold a line break, so each ends with a NUL byte; older snapshots have one per line
    separator ??= chunk.includes(0) ? 0 : 10;
    // Cut as bytes: a chunk can end inside a letter
    const end = chunk.lastIndexOf(separator) + 1;
    const text = Buffer.concat([rest, chunk.subarray(0, end)]);
    rest = end > 0 ? chunk.subarray(end) : Buffer.concat([rest, chunk]);
    if (end > 0) yield text.toString('utf8').split(String.fromCharCode(separator));
  }
  if (rest.length > 0) yield [rest.toString('utf8')];
}

export class FilenameIndexService {
  private static _instance: FilenameIndexService;
  private context: vscode.ExtensionContext | null = null;

  private constructor() {}

  static getInstance(): FilenameIndexService {
    if (!FilenameIndexService._instance) {
      FilenameIndexService._instance = new FilenameIndexService();
    }
    return FilenameIndexService._instance;
  }

  initialize(context: vscode.ExtensionContext): void {
    this.context = context;
  }

  /** Stable per-host key so a snapshot survives reconnects (id changes each connect). */
  static hostKey(conn: SSHConnection): string {
    return buildHostId({ ...conn.host, port: effectiveHostPort(conn.host) });
  }

  private snapshotKey(conn: SSHConnection, basePath: string): string {
    return `${FilenameIndexService.hostKey(conn)}::${basePath}`;
  }

  private getManifest(): IndexManifest {
    if (!this.context) return {};
    return { ...this.context.globalState.get<IndexManifest>(MANIFEST_KEY, {}) };
  }

  private async setManifest(manifest: IndexManifest): Promise<void> {
    if (!this.context) return;
    await this.context.globalState.update(MANIFEST_KEY, manifest);
  }

  private indexDir(): string | null {
    if (!this.context) return null;
    return path.join(this.context.globalStorageUri.fsPath, INDEX_DIRNAME);
  }

  /** A new name for every build: a search may still be reading the last one. */
  private newFileFor(key: string): string {
    return `${crypto.createHash('sha1').update(key).digest('hex')}-${crypto.randomUUID()}.gz`;
  }

  /** Files of the same folder from builds that were killed. Another window can be writing a newer one. */
  private async removeLeftovers(dir: string, file: string): Promise<void> {
    const sameFolder = file.slice(0, file.indexOf('-') + 1);
    for (const name of await fs.promises.readdir(dir)) {
      if (name === file || !name.startsWith(sameFolder)) continue;
      const leftover = path.join(dir, name);
      const stat = await fs.promises.stat(leftover).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > 60 * 60 * 1000) await fs.promises.rm(leftover, { force: true }).catch(() => { /* in use */ });
    }
  }

  private maxEntries(): number {
    return vscode.workspace.getConfiguration('sshLite').get<number>('filenameIndexMaxEntries', 2_000_000);
  }

  /**
   * Build (or rebuild) a snapshot for `basePath` on `conn`. Runs one remote
   * listing (fd/find via the native-tools path), gzips it to globalStorage, and
   * records the manifest. Returns `{ count, timestamp }` on success, or
   * `{ refused: 'too-large' | 'no-storage', limit }` when it cannot store a
   * complete index.
   */
  async buildIndex(
    conn: SSHConnection,
    basePath: string,
    signal?: AbortSignal,
  ): Promise<{ count: number; timestamp: number } | { refused: 'too-large' | 'no-storage' | 'aborted'; limit: number }> {
    // Backstop: the index is built with a remote find (searchFiles), unavailable on FTP.
    assertCapability(conn, 'supportsSearch', 'Filename indexing');

    const dir = this.indexDir();
    if (!dir) return { refused: 'no-storage', limit: 0 };

    const cap = this.maxEntries();
    const t0 = Date.now();
    infoLog('filename-index', 'build-start', { hostKey: FilenameIndexService.hostKey(conn), basePath, cap });

    // List every file under basePath, and one more than the cap allows: only then the folder is
    // too large → refuse rather than ship a partial index. Empty pattern → match-all.
    let failed: string | undefined;
    let missing: string[] = [];
    let unreadable: string[] = [];
    let count = 0;
    fs.mkdirSync(dir, { recursive: true });
    const key = this.snapshotKey(conn, basePath);
    const file = this.newFileFor(key);
    const target = path.join(dir, file);
    // Written while the names arrive, outside the main thread
    const gzip = zlib.createGzip();
    const output = fs.createWriteStream(target);
    let writeError: Error | null | undefined;
    const written = new Promise<void>((resolve) => {
      pipeline(gzip, output, (err) => { writeError = err; resolve(); });
    });
    let stored = false;
    const aborted = () => {
      infoLog('filename-index', 'build-aborted', { basePath });
      return { refused: 'aborted' as const, limit: cap }; // caller no-ops silently
    };
    try {
      await conn.searchFiles(basePath, '', {
        searchContent: false,
        findType: 'f',
        excludePattern: basePath === '/' && !isWindowsServer(conn) ? SYSTEM_FOLDERS.join(',') : undefined,
        maxResults: cap > 0 ? cap + 1 : 0,
        nativeTools: vscode.workspace.getConfiguration('sshLite').get<'auto' | 'off'>('searchNativeTools', 'auto'),
        signal,
        onSkipped: (skipped) => { ({ failed, missing, unreadable } = skipped); },
        onResults: (rows) => {
          count += rows.length;
          gzip.write(rows.map((r) => `${r.path}\0`).join(''));
        },
      });

      if (signal?.aborted) return aborted();

      if (missing.length > 0) {
        infoLog('filename-index', 'build-rejected', { basePath, reason: 'missing' });
        throw new Error(`${basePath} does not exist on ${conn.host.name}`);
      }

      if (failed) {
        infoLog('filename-index', 'build-rejected', { basePath, reason: 'cut-short', count });
        throw new Error(`The list of files on ${conn.host.name} was cut short: ${failed}`);
      }

      if (cap > 0 && count > cap) {
        infoLog('filename-index', 'build-rejected', { basePath, reason: 'too-large', count, cap });
        return { refused: 'too-large', limit: cap };
      }

      gzip.end();
      await written;
      if (writeError) throw writeError;
      if (signal?.aborted) return aborted();

      const timestamp = Date.now();
      const manifest = this.getManifest();
      const old = manifest[key];
      manifest[key] = { hostKey: FilenameIndexService.hostKey(conn), basePath, timestamp, count, file, filesOnly: true, unreadable };
      await this.setManifest(manifest);
      stored = true;
      if (old) await fs.promises.rm(path.join(dir, old.file)).catch(() => { /* already gone */ });
      await this.removeLeftovers(dir, file);

      infoLog('filename-index', 'build-done', {
        basePath, count, gzipBytes: output.bytesWritten, durationMs: Date.now() - t0,
      });
      return { count, timestamp };
    } finally {
      if (!stored) {
        gzip.destroy();
        await written;
        await fs.promises.rm(target, { force: true });
      }
    }
  }

  /** Manifest lookup (does NOT load the gz). Null when no snapshot exists. */
  getSnapshotMeta(conn: SSHConnection, basePath: string): { timestamp: number; count: number } | null {
    const meta = this.getManifest()[this.snapshotKey(conn, basePath)];
    return meta?.filesOnly ? { timestamp: meta.timestamp, count: meta.count } : null;
  }

  /**
   * Match `pattern` against a folder's snapshot LOCALLY, with the name, include and
   * exclude rules of a live search. Returns null when there is no snapshot
   * (caller falls back to a live/indexed search) — distinct from an empty match.
   */
  async search(
    conn: SSHConnection,
    basePath: string,
    pattern: string,
    caseSensitive: boolean,
    maxResults = 0,
    includePattern = '',
    excludePattern = '',
    signal?: AbortSignal,
  ): Promise<{ results: Array<{ path: string }>; timestamp: number; count: number; unreadable: string[] } | null> {
    const dir = this.indexDir();
    if (!dir) return null;
    const key = this.snapshotKey(conn, basePath);
    const meta = this.getManifest()[key];
    if (!meta?.filesOnly) return null;

    const nameMatches = createNameMatcher(pattern, caseSensitive);
    const pathFilter = createPathFilter(includePattern, excludePattern, basePath);
    const relativeStart = basePath.endsWith('/') ? basePath.length : basePath.length + 1;
    // The files of a folder follow each other, so its answer counts for all of them
    let folder: string | undefined;
    let folderExcluded = false;
    const accepts = (file: string): boolean => {
      const inFolder = file.slice(0, Math.max(0, file.lastIndexOf('/')));
      if (inFolder !== folder) {
        folder = inFolder;
        folderExcluded = folder !== '' && folder.split('/').some((_, i, parts) => pathFilter.excludes(parts.slice(0, i + 1).join('/')));
      }
      return !folderExcluded && pathFilter.includes(file) && !pathFilter.excludes(file);
    };
    const results: Array<{ path: string }> = [];
    try {
      reading: for await (const names of readNames(path.join(dir, meta.file))) {
        if (signal?.aborted) break;
        for (const name of names) {
          if (!name || !nameMatches(name.slice(name.lastIndexOf('/') + 1)) || !accepts(name.slice(relativeStart))) continue;
          results.push({ path: name });
          if (maxResults > 0 && results.length >= maxResults) break reading;
        }
      }
    } catch (err) {
      // Corrupt / missing blob — drop the stale manifest entry and fall back.
      diagLog('filename-index', 'read-error', { basePath, errorMessage: (err as Error).message });
      return null;
    }
    infoLog('filename-index', 'used', {
      basePath, ageMs: Date.now() - meta.timestamp, matchCount: results.length, total: meta.count,
    });
    return { results, timestamp: meta.timestamp, count: meta.count, unreadable: meta.unreadable ?? [] };
  }

  /** Remove a snapshot (manifest entry + gz file). */
  async remove(conn: SSHConnection, basePath: string): Promise<void> {
    const manifest = this.getManifest();
    const key = this.snapshotKey(conn, basePath);
    const meta = manifest[key];
    if (!meta) return;
    const dir = this.indexDir();
    if (dir) {
      try { fs.unlinkSync(path.join(dir, meta.file)); } catch { /* already gone */ }
    }
    delete manifest[key];
    await this.setManifest(manifest);
    infoLog('filename-index', 'removed', { basePath });
  }

  /** All snapshots for a host (for management UI / status). */
  listForHost(conn: SSHConnection): SnapshotMeta[] {
    const hk = FilenameIndexService.hostKey(conn);
    return Object.values(this.getManifest()).filter((m) => m.hostKey === hk);
  }
}

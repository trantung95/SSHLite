/**
 * Shared tab label / connection prefix logic.
 * Used by both FileService and ProgressiveDownloadManager to produce
 * consistent filenames like [tabLabel] file.ts or [user@host] file.ts.
 */

import * as path from 'path';
import * as crypto from 'crypto';
import { parseHostId } from './hostId';

// connectionId -> tabLabel (registered when opening files)
const connectionTabLabels = new Map<string, string>();

/**
 * How the editor-tab filename prefix is rendered (issue #8). SSH Lite opens a
 * remote file as a local temp file and VS Code shows that filename as the tab
 * title, so the prefix is baked into the filename here:
 *   - 'userAndHost' (default): `[user@host] file` (or `[tabLabel] file` when a
 *     per-host label is set). The original, backward-compatible behavior.
 *   - 'label': `[tabLabel] file` only when a per-host label is set; otherwise
 *     just `file` (drops the verbose user@host).
 *   - 'none': `file` with no prefix at all, for the most compact tabs.
 */
export type TabPrefixMode = 'userAndHost' | 'label' | 'none';

// Module-level so the pure path builders stay decoupled from vscode settings;
// extension.ts pushes the current setting in via setTabPrefixMode (mirrors the
// registerTabLabel pattern). Defaults to the original behavior.
let tabPrefixMode: TabPrefixMode = 'userAndHost';

/**
 * Set how the editor-tab filename prefix is rendered. Called on activation and
 * whenever the `sshLite.editorTabPrefix` setting changes. Only affects files
 * opened after the change (already-open tabs keep their current name).
 */
export function setTabPrefixMode(mode: TabPrefixMode): void {
  tabPrefixMode = mode;
}

/**
 * Register a tab label for a connection (from IHostConfig.tabLabel), or forget it when
 * the label was cleared.
 */
export function registerTabLabel(connectionId: string, tabLabel: string | undefined): void {
  if (tabLabel) {
    connectionTabLabels.set(connectionId, tabLabel);
  } else {
    connectionTabLabels.delete(connectionId);
  }
}

/**
 * Get the filename prefix for a connection.
 * Returns tabLabel if registered, otherwise user@host derived from connectionId.
 */
export function getConnectionPrefix(connectionId: string): string {
  const tabLabel = connectionTabLabels.get(connectionId);
  if (tabLabel) {
    return tabLabel;
  }
  // connectionId format: host:port:username
  const { host, port, username } = parseHostId(connectionId);
  return Number.isNaN(port) ? 'SSH' : `${username}@${host}`;
}

/**
 * Decide the bracketed tab prefix to bake into a temp filename, honoring the
 * current TabPrefixMode (issue #8). Returns the prefix string (without brackets)
 * or null when no prefix should be shown; the caller renders `[prefix] base`
 * vs just `base` accordingly.
 */
export function buildTabPrefix(connectionId: string): string | null {
  if (tabPrefixMode === 'none') {
    return null;
  }
  const tabLabel = connectionTabLabels.get(connectionId);
  if (tabLabel) {
    return tabLabel;
  }
  // 'label' mode shows only an explicit per-host label, never the verbose
  // user@host fallback.
  if (tabPrefixMode === 'label') {
    return null;
  }
  return getConnectionPrefix(connectionId);
}

/** Short, stable hex digest used for collision-free temp subdirectories. */
function md5Short(input: string): string {
  return crypto.createHash('md5').update(input).digest('hex').substring(0, 8);
}

/**
 * Sanitize a remote folder name into a single path segment that is safe on
 * Windows, macOS and Linux. Removes a trailing space or dot (illegal as a
 * Windows folder name), replaces reserved characters and whitespace with
 * underscores (hyphens are kept for readability; uniqueness comes from the
 * hash suffix the caller appends), caps the length, and falls back to 'root'
 * when nothing usable remains (e.g. the filesystem root, whose basename is
 * empty).
 */
function sanitizeFolderSegment(name: string): string {
  const cleaned = name
    .replace(/[\s.]+$/g, '')
    .replace(/[<>:"/\\|?*\s]/g, '_')
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : 'root';
}

/**
 * Build the local temp file path for a remote file.
 *
 * Layout: <tempDir>/<connHash>/<dirLabel>_<dirHash>/[prefix] <basename>
 *
 * The per-directory subfolder (derived from the remote folder, not just the
 * basename) is what prevents two files that share a basename but live in
 * different remote folders — e.g. /var/www/a/index.php and /var/www/b/index.php —
 * from mapping to the same local temp file (which previously caused one to open
 * the other's content and risked saving edits to the wrong remote file).
 *
 * Deterministic: the same (connectionId, remotePath) always yields the same
 * path, so "already open" detection and re-open reuse keep working.
 *
 * Returns both the directory (caller is responsible for mkdir) and the full
 * file path. The caller applies any path normalization it needs.
 */
export function buildLocalTempPath(
  tempDir: string,
  connectionId: string,
  remotePath: string
): { dir: string; filePath: string } {
  const connHash = md5Short(connectionId);
  // Remote paths are always POSIX, so dirname/basename must use path.posix
  // regardless of the host OS running the extension.
  const remoteDir = path.posix.dirname(remotePath);
  const dirHash = md5Short(remoteDir);
  const subDir = `${sanitizeFolderSegment(path.posix.basename(remoteDir))}_${dirHash}`;
  const dir = path.join(tempDir, connHash, subDir);

  const base = path.posix.basename(remotePath);
  const prefix = buildTabPrefix(connectionId);
  // A label or user name may hold characters that no file name can ("EU/PRD", "CORP\\al", "::1").
  const fileName = prefix ? `[${prefix.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}] ${base}` : base;
  return { dir, filePath: path.join(dir, fileName) };
}

/**
 * Build a collision-free filename for an AUXILIARY temp file — one that is
 * written then immediately opened read-only or fed to vscode.diff (file view,
 * large-file preview, server/local backup compare, upload diff, remote diff).
 *
 * Unlike buildLocalTempPath (the editable mirror of a remote file), these live
 * flat in tempDir and are transient, but they STILL must be unique per
 * (connectionId, remotePath, kind): without the hash, viewing /a/index.php then
 * /b/index.php — or the same path on two different servers — reused one temp
 * file and showed the wrong content (the issue #6 class of bug). A readable
 * basename is kept as the suffix for nicer editor tabs.
 *
 * Returns just the filename; the caller joins it onto its temp dir.
 */
export function buildAuxTempFileName(kind: string, connectionId: string, remotePath: string): string {
  const hash = md5Short(`${connectionId}:${remotePath}`);
  return `${kind}-${hash}-${path.posix.basename(remotePath)}`;
}

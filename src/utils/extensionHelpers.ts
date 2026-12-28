/**
 * Pure utility functions extracted from extension.ts for testability
 *
 * These functions handle orphaned SSH file detection and
 * SSH temp file path parsing.
 */

/**
 * Parse host info from an SSH temp file path.
 * Path format: {tempDir}/{hostHash}/{folder}/[prefix] filename, where the prefix can be
 * switched off; early versions: {tempDir}/{hostHash}/[SSH] filename
 *
 * @param filePath - The file path to parse
 * @param sshTempDir - The SSH temp directory root
 * @returns Parsed host hash and filename, or null if not an SSH file
 */
export function parseHostInfoFromPath(
  filePath: string,
  sshTempDir: string
): { hostHash: string; fileName: string } | null {
  // The drive letter may be written in another case
  const lowerPath = filePath.toLowerCase();
  const root = [sshTempDir.toLowerCase(), 'ssh-lite'].find((r) => lowerPath.includes(r));
  if (!root) {
    return null;
  }

  // Split by forward or back slashes to handle both Unix and Windows
  const pathParts = filePath.slice(lowerPath.indexOf(root) + root.length).split(/[/\\]/).filter(Boolean);
  const [hostHash] = pathParts;
  const name = pathParts[pathParts.length - 1];
  const fileName = name?.replace(/^\[[^\]]*\] /, '');
  if (!/^[0-9a-f]+$/.test(hostHash ?? '') || pathParts.length < 2 || (pathParts.length === 2 && fileName === name)) {
    return null;
  }
  return { hostHash, fileName };
}

/**
 * Check if a file path is inside the SSH temp directory.
 *
 * @param fsPath - The file path to check
 * @param sshTempDir - The SSH temp directory root
 * @returns true if the path is in the SSH temp directory
 */
export function isInSshTempDir(fsPath: string, sshTempDir: string): boolean {
  return fsPath.includes(sshTempDir) || fsPath.includes('ssh-lite');
}

/**
 * Check if a file path has an SSH Lite prefix in its filename.
 * Detects [SSH], [user@host], or [tabLabel] prefixes.
 *
 * @param fsPath - The file path to check
 * @returns true if the filename has a bracketed prefix (e.g. [SSH], [admin@host], [PRD])
 */
export function hasSshPrefix(fsPath: string): boolean {
  const basename = fsPath.split(/[/\\]/).pop() || '';
  return basename.startsWith('[') && basename.includes('] ');
}

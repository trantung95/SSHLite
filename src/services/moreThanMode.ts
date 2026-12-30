/** Files that would lose something if a new file took their name. */
import type { SSHConnection } from '../connection/SSHConnection';
import { infoLog } from '../utils/diagnosticLog';
import { outputAfterMarker, quoteForAnyShell, shCommandWithMarker } from '../utils/remoteShell';
import { longPowerShell } from '../utils/windowsInput';
import { isWindowsServer, toWindowsPath, withoutProgress } from '../utils/windowsServer';
import { HELPERS } from './windowsFiles';

/** A command has a limit of 128 KB on Linux, and sudo mode quotes it once more. */
const COMMAND_LENGTH = 32 * 1024;

/** Prints the numbers of the files with an access control list ("+" after the mode) or with more than one name. */
const SCRIPT =
  'set -f; i=0; for f do i=$((i+1)); set -- $(LC_ALL=C ls -ldL "$f" 2>/dev/null); ' +
  'case $1 in -*+) echo $i;; -*) [ "$2" = 1 ] || echo $i;; esac; done';

/**
 * The same for Windows: rights of its own besides those of the folder, hard links, and the marks "hidden",
 * "system" and "read-only". Writing to a read-only file then fails, as it should.
 */
const WINDOWS_SCRIPT = String.raw`${HELPERS}
for($k=0;$k -lt $files.Count;$k++){try{
$p=Full $files[$k];$i=Get-Item -LiteralPath $p -Force
if($i.LinkType -eq 'SymbolicLink'){$p=[IO.Path]::Combine([IO.Path]::GetDirectoryName($p),[string]@($i.Target)[0]);$i=Get-Item -LiteralPath $p -Force}
$acl=[IO.File]::GetAccessControl($p,'Access')
if(([int]$i.Attributes -band 7) -or $i.LinkType -eq 'HardLink' -or $acl.AreAccessRulesProtected -or $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]).Count){$out.WriteLine($k)}
}catch{$out.WriteLine($k)}}
$out.WriteLine('end')`;

async function onWindows(connection: SSHConnection, paths: readonly string[]): Promise<Set<string>> {
  try {
    const { command, input } = longPowerShell(WINDOWS_SCRIPT, { files: paths.map(toWindowsPath) });
    const { stdout, stderr } = await connection.execWithExitCode(command, undefined, input);
    const lines = (outputAfterMarker(stdout) ?? '').split('\n');
    if (!lines.includes('end')) { throw new Error(withoutProgress(stderr).trim() || 'no answer'); }
    const found = new Set(lines.filter((line) => /^\d+$/.test(line)).map((line) => paths[Number(line)]));
    infoLog('upload', 'links-and-lists', { connectionId: connection.id, files: paths.length, inPlace: found.size });
    return found;
  } catch (error) {
    infoLog('upload', 'links-and-lists-unknown', { connectionId: connection.id, error: (error as Error).message });
    return new Set();
  }
}

/**
 * Those of these files that have an access control list or hard links: they have to be written in place.
 * Without a shell on the server nothing is known about them, so none.
 */
export async function filesWithMoreThanAMode(connection: SSHConnection, paths: readonly string[]): Promise<Set<string>> {
  if (isWindowsServer(connection)) { return onWindows(connection, paths); }
  const found = new Set<string>();
  for (let from = 0; from < paths.length;) {
    let words = '';
    let to = from;
    do { words += ` ${quoteForAnyShell(paths[to++])}`; } while (to < paths.length && Buffer.byteLength(words) < COMMAND_LENGTH);
    const command = `${shCommandWithMarker(SCRIPT)} sh${words}`;
    try {
      const output = connection.sudoMode && connection.sudoPassword
        ? await connection.sudoExec(command, connection.sudoPassword)
        : await connection.exec(command);
      for (const line of (outputAfterMarker(output) ?? '').split('\n')) {
        if (/^\d+$/.test(line)) { found.add(paths[from + Number(line) - 1]); }
      }
    } catch (error) {
      infoLog('upload', 'links-and-lists-unknown', { connectionId: connection.id, error: (error as Error).message });
      return found;
    }
    from = to;
  }
  infoLog('upload', 'links-and-lists', { connectionId: connection.id, files: paths.length, inPlace: found.size });
  return found;
}

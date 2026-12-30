import { SSHConnection } from '../connection/SSHConnection';
import { infoLog } from './diagnosticLog';

const OUTPUT_START = 'SSHLITE_OUTPUT_START';
const TEMP_MARK = 'SSHLITE_TEMP:';

/**
 * One literal word in sh, bash, zsh, fish and csh/tcsh alike, also when typed at a
 * prompt. fish reads a backslash inside single quotes as an escape and csh expands
 * "!" there, so quotes, backslashes and "!" go outside the quotes.
 */
export function quoteForAnyShell(value: string): string {
  return `'${value.replace(/['\\!]/g, (c) => `'\\${c}'`)}'`;
}

/**
 * Run a POSIX sh script whatever the account's login shell is (fish, tcsh, ...).
 * Keep the script on one line: csh does not accept a line break inside quotes.
 */
export function shCommand(script: string): string {
  return `sh -c ${quoteForAnyShell(script)}`;
}

/**
 * Like shCommand, for output that is parsed or saved: a line is printed first, so text
 * from a noisy ~/.bashrc can be cut off again with outputAfterMarker().
 */
export function shCommandWithMarker(script: string): string {
  return shCommand(withMarker(script));
}

/** The script of shCommandWithMarker(), for another way to start it. */
export function withMarker(script: string): string {
  return `echo ${OUTPUT_START}; ${script}`;
}

/** The script's own output, or undefined when the script never started. */
export function outputAfterMarker(stdout: string): string | undefined {
  const at = stdout.indexOf(OUTPUT_START + '\n');
  return at < 0 ? undefined : stdout.slice(at + OUTPUT_START.length + 1);
}

/**
 * Upload `contents` to a file only this account can read (0600, in a 0700 folder of its
 * own under /tmp), run the sh script `script(file)` and delete the file again. The server
 * deletes it in the same command, so it also goes away when the connection drops meanwhile.
 */
export async function runWithPrivateFile(
  connection: SSHConnection,
  prefix: string,
  fileName: string,
  contents: Buffer,
  script: (file: string) => string
): Promise<{ stdout: string; stderr: string; code: number }> {
  const out = await connection.exec(shCommand(
    `umask 077; d=$(mktemp -d /tmp/${prefix}XXXXXX) && : > "$d/${fileName}" && echo "${TEMP_MARK}$d"`
  ));
  const dir = out.split('\n').find((l) => l.startsWith(TEMP_MARK))?.slice(TEMP_MARK.length).trim();
  if (!dir || !/^\/tmp\/[\w.-]+$/.test(dir)) {
    throw new Error(`Could not create a temporary file in /tmp on ${connection.host.name}`);
  }
  const file = `${dir}/${fileName}`;
  try {
    await connection.writeFile(file, contents);
    return await connection.execWithExitCode(shCommand(`(${script(file)}); c=$?; rm -rf ${dir}; exit $c`));
  } catch (err) {
    try {
      await connection.exec(`rm -rf ${dir}`);
    } catch (cleanupErr) {
      infoLog('remote-shell', 'temp-left-behind', { host: connection.host.name, dir, error: (cleanupErr as Error).message });
    }
    // Text printed by the login script arrives where the SFTP answer should start.
    if (/SFTP session: Packet length/.test((err as Error).message)) {
      throw new Error(
        `the login script of ${connection.host.username}@${connection.host.name} prints text, which breaks file transfer (SFTP). ` +
        'Make ~/.bashrc print only in interactive shells, then reconnect and try again'
      );
    }
    throw err;
  }
}

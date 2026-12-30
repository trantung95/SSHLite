/**
 * Servers that run Windows (OpenSSH for Windows). Their login shell is cmd.exe, PowerShell or
 * a bash, and none of the tools of a Unix server are there. Commands therefore go through
 * PowerShell as one encoded word, which every one of these shells passes on unchanged: no
 * part of a file name can be run by the login shell.
 *
 * SFTP writes "C:\Users\me" as "/C:/Users/me"; the extension uses that form everywhere, and
 * scripts get the Windows form through toWindowsPath().
 */
import * as zlib from 'zlib';
import type { IConnection } from '../types';
import { infoLog } from './diagnosticLog';
import { outputAfterMarker } from './remoteShell';

/** cmd.exe takes 8191 characters, and the server adds a few of its own. */
const MAX_COMMAND_LENGTH = 8000;

export type ScriptValue = string | number | boolean | readonly string[];

/** All that a script needs. Whoever sets a deadline passes an object that keeps to it. */
export interface ScriptRunner {
  readonly host: { readonly name: string };
  execWithExitCode(command: string): Promise<{ stdout: string; stderr: string; code: number }>;
}

type CommandRunner = IConnection & ScriptRunner;

export function isWindowsServer(connection: IConnection): boolean {
  return connection.isWindowsServer === true;
}

/** A PowerShell string literal. PowerShell also takes the typographic quotes as quotes. */
export function quoteForPowerShell(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, '$&$&')}'`;
}

export function powerShellLiteral(value: ScriptValue): string {
  if (typeof value === 'string') { return quoteForPowerShell(value); }
  if (typeof value === 'boolean') { return value ? '$true' : '$false'; }
  if (typeof value === 'number') { return String(value); }
  return `@(${value.map(quoteForPowerShell).join(',')})`;
}

/**
 * The command line that runs a PowerShell script (Windows PowerShell 5.1 or 4) with `values` as
 * its variables. The script writes UTF-8 with $out.Write() or $out.WriteLine(), which ends a
 * line with "\n". An error it does not catch goes to stderr as one line, with exit code 1.
 */
export function powerShellCommand(script: string, values: Record<string, ScriptValue> = {}): string {
  const variables = Object.entries(values).map(([name, value]) => `$${name}=${powerShellLiteral(value)}\n`).join('');
  const full =
    '$ErrorActionPreference=\'Stop\'\n$ProgressPreference=\'SilentlyContinue\'\n' +
    '$out=New-Object IO.StreamWriter([Console]::OpenStandardOutput(),(New-Object Text.UTF8Encoding $false),65536)\n' +
    '$out.NewLine="`n"\n$out.WriteLine(\'SSHLITE_OUTPUT_START\')\n' +
    `try{\n${variables}${script}\n}catch{$out.Flush();[Console]::Error.WriteLine($_.Exception.GetBaseException().Message);exit 1}finally{$out.Flush()}`;
  return encodedPowerShell(full, '$ProgressPreference=\'SilentlyContinue\';$o=New-Object Text.UTF8Encoding $false;[Console]::OutputEncoding=$o;');
}

/** A script as one word that no shell interprets, without anything around it. For a terminal; else use powerShellCommand. */
export function encodedPowerShell(full: string, start = ''): string {
  const encode = (text: string) => 'powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ' +
    Buffer.from(text, 'utf16le').toString('base64');
  // Packed only when it has to be: virus scanners take longer over a script that unpacks another
  const plain = encode(start + full);
  if (plain.length <= MAX_COMMAND_LENGTH) { return plain; }
  const packed = zlib.gzipSync(Buffer.from(full, 'utf8'), { level: 9 }).toString('base64');
  const command = encode(
    start + '&([ScriptBlock]::Create((New-Object IO.StreamReader((New-Object IO.Compression.GZipStream(' +
    `(New-Object IO.MemoryStream(,[Convert]::FromBase64String('${packed}'))),[IO.Compression.CompressionMode]::Decompress)))).ReadToEnd()))`);
  if (command.length > MAX_COMMAND_LENGTH) {
    throw new Error('The command is too long for a Windows server');
  }
  return command;
}

/** Its first start on a computer can report "Preparing modules for first use." to stderr, as XML. */
export function withoutProgress(stderr: string): string {
  return stderr.replace(/^#< CLIXML\r?\n/m, '').replace(/^<Objs [\s\S]*?<\/Objs>\r?\n?/gm, '');
}

/** Run a script (see powerShellCommand) and return what it wrote. Rejects when it failed. */
export async function runPowerShell(
  connection: ScriptRunner,
  script: string,
  values: Record<string, ScriptValue> = {}
): Promise<string> {
  const { stdout, stderr: rawStderr, code } = await connection.execWithExitCode(powerShellCommand(script, values));
  const stderr = withoutProgress(rawStderr);
  const output = outputAfterMarker(stdout);
  if (output === undefined) {
    throw new Error(`${connection.host.name} did not run the PowerShell command. ${stderr.trim()}`.trim());
  }
  if (code !== 0) {
    throw new Error(stderr.trim() || `The PowerShell command failed with exit code ${code}`);
  }
  return output;
}

/** "/C:/Users/me" as "C:\Users\me". The drive itself needs its backslash: "C:" is a folder on C:. */
export function toWindowsPath(remotePath: string): string {
  const path = remotePath.replace(/^\/+(?=[A-Za-z]:)/, '').replace(/\//g, '\\');
  return /^[A-Za-z]:$/.test(path) ? `${path}\\` : path;
}

/** "C:\Users\me" as "/C:/Users/me". */
export function fromWindowsPath(windowsPath: string): string {
  const path = windowsPath.replace(/\\/g, '/');
  return /^[A-Za-z]:/.test(path) ? `/${path.replace(/(?<=.)\/+$/, '')}` : path;
}

/** A path typed by the user, in any of the ways Windows users write one, as SFTP writes it. */
export function normalizeTypedPath(connection: IConnection, typed: string): string {
  if (!isWindowsServer(connection)) { return typed; }
  const path = typed.trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/^\/?([A-Za-z]:)/, (_, drive: string) => `/${drive.toUpperCase()}`);
  return path.replace(/(?<=[^/])\/{2,}/g, '/').replace(/(?<=.)\/+$/, '');
}

/**
 * A typed path with the names as the server has them. Windows finds "c:\users" and "C:\Users"
 * alike, but the extension tells files apart by their path: the same file opened under both
 * would have two editors. Parts that cannot be found, and short names (PROGRA~1), stay as they were typed.
 */
export async function withServerCase(connection: CommandRunner, remotePath: string): Promise<string> {
  if (!isWindowsServer(connection) || !/^\/[A-Z]:\/[^*?]+$/.test(remotePath)) { return remotePath; }
  const script = `$at=$root
foreach($n in $names){$next=$n
try{$found=@([IO.Directory]::GetFileSystemEntries($at,$n)|%{[IO.Path]::GetFileName($_)}|?{$_ -eq $n})
if($found.Count -and !($found -ccontains $n)){$next=$found[0]}}catch{}
$at=[IO.Path]::Combine($at,$next)}
$out.Write($at)`;
  try {
    const [drive, ...names] = remotePath.slice(1).split('/');
    return fromWindowsPath(await runPowerShell(connection, script, { root: `${drive}\\`, names }));
  } catch (error) {
    infoLog('windows-server', 'path-case/failed', { remotePath, error: (error as Error).message });
    return remotePath;
  }
}

/** Why Windows cannot store a file under this name, or undefined when it can. */
export function windowsNameProblem(name: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const bad = /[<>:"|?*\\/\x00-\x1f]/.exec(name);
  if (bad) { return `Windows does not allow ${bad[0] < ' ' ? 'control characters' : bad[0]} in a name`; }
  if (/[. ]$/.test(name)) { return 'Windows does not allow a name to end with a dot or a space'; }
  if (/^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\.|$)/i.test(name)) { return `Windows reserves the name ${name}`; }
  return undefined;
}

/**
 * The same for every name in a path. SFTP does not refuse such a path but takes another one:
 * "end." is "end" to it. PowerShell finds the right one with the prefix \\?\.
 */
export function windowsPathProblem(remotePath: string): string | undefined {
  for (const name of remotePath.replace(/^\/*[A-Za-z]:(?=\/|$)/, '').split('/')) {
    const problem = /^\.{0,2}$/.test(name) ? undefined : windowsNameProblem(name);
    if (problem) { return `${problem} (${name})`; }
  }
  return undefined;
}

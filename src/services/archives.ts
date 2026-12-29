/** "Compress..." and "Extract Here", done by the programs of the server. For Windows servers see windowsArchives.ts. */
import { randomBytes } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import type { IRemoteFile } from '../types';
import { archiveOf } from '../utils/archiveName';
import { ensureCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';
import { shCommand } from '../utils/remoteShell';
import { isWindowsServer, windowsNameProblem } from '../utils/windowsServer';
import { runServerJob, type JobResult } from './serverJob';
import { compressOnWindows, extractOnWindows } from './windowsArchives';

export interface ArchiveTarget {
  connection: SSHConnection;
  file: IRemoteFile;
}

type Format = '.tar.gz' | '.zip';

/**
 * Both scripts work in a folder of their own ($t, next to the result) that is deleted at every end, and
 * move the finished result to its name. From there on they cannot be stopped any more.
 */
const COMMON = [
  // Folders from an archive can be read-only
  'cleanup() { cd /; find "$t" -type d -exec chmod u+rwx {} + 2>/dev/null; rm -rf "$t"; }',
  'need() { command -v "$1" >/dev/null 2>&1 || { echo "SSHLITE_MISSING $1" >&2; finish 1; }; }',
  // Only GNU tar needs another program to compress; BusyBox and bsdtar do it themselves
  'gnu=; needfortar() { need tar; case $(tar --version 2>&1) in *"GNU tar"*) gnu=1; need "$1";; esac; }',
  'there() { [ -e "$1" ] || [ -L "$1" ]; }',
  'isroot() { [ "$(id -u)" = 0 ]; }',
].join('; ');

/**
 * zip leaves out the content of a folder that it cannot read or enter, and pipes, sockets and devices, and
 * reports nothing. So look first. "./" because find takes "(" and "!" for more than names. A file that is
 * gone meanwhile is no error.
 */
const LOOK_FOR_ZIP =
  'look() { for i do case $i in ./*) ;; *) i=./$i;; esac; ' +
  `run find "$i" -type d -exec sh -c 'for f do [ -x "$f" ] || echo "$f: Permission denied" >&2; done' sh {} + ` +
  '-o ! -type f ! -type l -exec echo SSHLITE_LEFT_OUT {} ";" >&2 2>>"$t/shut"; done; ' +
  'grep -v ": No such file or directory$" "$t/shut" >&2 && finish 1; }';

// $1 folder, $2 format, $3 name of the archive, $4 name for $t, then the names to put in
const COMPRESS = [
  'd=$1; format=$2; n=$3; t=${1%/}/$4; shift 4', COMMON, LOOK_FOR_ZIP,
  'taken() { there "$d/$n" && { echo SSHLITE_EXISTS >&2; finish 1; }; }',
  'taken',
  'if [ "$format" = .zip ]; then need zip; else needfortar gzip; fi',
  // It may hold files that only root can read
  'isroot && umask 077',
  'mkdir -m 700 "$t" && cd "$d" || finish 1',
  'if [ "$format" = .zip ]; then look "$@"; run zip -r -q -y -lf "$t/log" "$t/a.zip" "$@" >&2; code=$?; mv "$t/a.zip" "$t/a" 2>/dev/null; ' +
  // Only its log names the files that it could not read
  'grep "could not open" "$t/log.log" >&2; ' +
  // GNU tar: 1 means that files changed while they were read, which it reports; every error is 2
  'else run tar -czf "$t/a" "$@"; code=$?; [ "$gnu$code" = 11 ] && code=0; fi',
  '[ "$code" = 0 ] || finish 1',
  'trap "" TERM HUP',
  'taken',
  // A link is refused when the name was taken meanwhile. Not every file system has links
  'ln "$t/a" "$d/$n" 2>/dev/null || { taken; mv "$t/a" "$d/$n" || finish 1; }',
  'cleanup',
].join('; ');

// $1 archive, $2 kind, $3 folder, $4 name of the new folder, $5 name for $t
const EXTRACT = [
  't=${3%/}/$5', COMMON,
  'case $2 in tar) need tar;; tar.gz) needfortar gzip;; tar.bz2) needfortar bzip2;; tar.xz) needfortar xz;; zip) need unzip;; gz) need gzip;; esac',
  'mkdir -m 700 "$t" && mkdir "$t/x" && cd "$t" || finish 1',
  'case $2 in ' +
  'tar) run tar -xof "$1" -C "$t/x";; tar.gz) run tar -xozf "$1" -C "$t/x";; ' +
  'tar.bz2) run tar -xojf "$1" -C "$t/x";; tar.xz) run tar -xoJf "$1" -C "$t/x";; ' +
  'gz) run gzip -dc "$1" >"$t/x/$4";; ' +
  // unzip takes "[" in the name of the archive for a pattern. Info-ZIP: -^ keeps a line break in a name,
  // and the result 1 means done, with warnings
  'zip) o=-oq; case $(unzip -v 2>&1) in *Info-ZIP*) o=-oq^;; esac; ln -s "$1" a.zip && run unzip "$o" a.zip -d x >&2;; esac; code=$?',
  '[ "$o$code" = -oq^1 ] && code=0',
  '[ "$code" = 0 ] || finish 1',
  // What root extracts belongs to root: no program from the archive may run as its owner, and there may
  // be no devices. find reports a failed command only sometimes, so look again
  'none() { left=$(find x "$@") && [ -z "$left" ] || { echo SSHLITE_UNSAFE >&2; finish 1; }; }',
  'if isroot; then ' +
  'run find x ! -type f ! -type d ! -type l -exec rm -f {} ";" -exec echo SSHLITE_LEFT_OUT {} ";" >&2; none ! -type f ! -type d ! -type l; ' +
  'run find x -type f "(" -perm -4000 -o -perm -2000 ")" -exec chmod u-s,g-s {} +; none -type f "(" -perm -4000 -o -perm -2000 ")"; fi',
  'trap "" TERM HUP',
  'chmod u+rwx "$t/x"; n=$4; i=1',
  'while there "$3/$n"; do i=$((i+1)); n="$4 ($i)"; done',
  'mv "$t/x" "$3/$n" || finish 1',
  'cleanup',
  'echo "SSHLITE_NUMBER $i"',
].join('; ');

const NOISE = /Ignoring unknown extended header keyword|time ?stamp .* (in the future|\d+ s)|implausibly old time ?stamp|Exiting with failure status|not recoverable: exiting now|^\s*$/;

/** The messages of the programs, without those that tell the user nothing. */
export function notesOf(stderr: string): string[] {
  return [...new Set(stderr.split('\n').map((line) => line.trim()).filter((line) => !NOISE.test(line)))]
    .map((line) => line.replace(/^SSHLITE_LEFT_OUT (?:x|\.)\/(.*)$/, 'left out "$1": it is a device, pipe or socket')
      .replace(/^SSHLITE_LEFT /, 'a temporary folder could not be deleted: '));
}

function reasonOf(connection: SSHConnection, result: JobResult, folder: string): string {
  const missing = /^SSHLITE_MISSING (\S+)$/m.exec(result.stderr)?.[1];
  if (missing) { return `this needs the program "${missing}", which is not on ${connection.host.name}`; }
  if (/^SSHLITE_EXISTS$/m.test(result.stderr)) { return 'a file or folder with this name exists already. It was not changed'; }
  if (/^SSHLITE_UNSAFE$/m.test(result.stderr)) { return 'the extracted files could not be checked, so they were deleted'; }
  const denied = /^mkdir: .*: ([^:]+)$/m.exec(result.stderr)?.[1] ?? /^SSHLITE_CLOSED (.*)$/m.exec(result.stderr)?.[1];
  if (denied) { return `nothing can be created in ${folder}: ${denied}`; }
  const notes = notesOf(result.stderr);
  return notes.slice(0, 3).join('; ') + (notes.length > 3 ? ` and ${notes.length - 3} more messages` : '') || 'the command did not finish';
}

const newTempName = (): string => `.sshlite-${randomBytes(6).toString('hex')}`;

const withCancel = <T>(title: string, run: (token: vscode.CancellationToken) => Promise<T>): Thenable<T> =>
  vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: unlinked(title), cancellable: true }, (_progress, token) => run(token));

async function askFormat(connection: SSHConnection): Promise<{ format: Format; hint: string } | undefined> {
  if (isWindowsServer(connection)) {
    const choice = await vscode.window.showQuickPick(
      [
        { label: '.zip', description: 'opens on Windows without other programs' },
        { label: '.tar.gz', description: 'usual on Linux' },
      ],
      { title: 'Compress as', ignoreFocusOut: true }
    );
    return choice && { format: choice.label as Format, hint: '' };
  }
  const found = await connection.exec(shCommand('for p in tar zip; do command -v "$p" >/dev/null 2>&1 && echo "has-$p"; done; true'));
  const zip = /^has-zip$/m.test(found);
  if (!/^has-tar$/m.test(found)) {
    if (zip) { return { format: '.zip', hint: '' }; }
    throw new Error(`this needs the program "tar" or "zip", and ${connection.host.name} has neither`);
  }
  if (!zip) { return { format: '.tar.gz', hint: ' (.zip needs the program "zip", which is not on this server)' }; }
  const choice = await vscode.window.showQuickPick(
    [
      { label: '.tar.gz', description: 'keeps permissions and links' },
      { label: '.zip', description: 'opens on Windows without other programs' },
    ],
    { title: 'Compress as', ignoreFocusOut: true }
  );
  return choice && { format: choice.label as Format, hint: '' };
}

/** Returns the folder that got the archive. */
export async function compress(targets: readonly ArchiveTarget[]): Promise<string | undefined> {
  if (targets.length === 0) { return undefined; }
  const { connection, file: first } = targets[0];
  const folder = path.posix.dirname(first.path);
  if (targets.some((t) => t.connection.id !== connection.id || path.posix.dirname(t.file.path) !== folder)) {
    void vscode.window.showWarningMessage('Select files and folders of one folder to compress them together.');
    return undefined;
  }
  if (!ensureCapability(connection, 'supportsExec')) { return undefined; }
  const onWindows = isWindowsServer(connection);
  const chosen = await askFormat(connection);
  if (!chosen) { return undefined; }
  const { format, hint } = chosen;
  const withEnding = (name: string): string => (name.toLowerCase().endsWith(format) ? name : name + format);

  let suggested = targets.length === 1 ? first.name : path.posix.basename(folder) || 'archive';
  if (onWindows && windowsNameProblem(suggested)) { suggested = 'archive'; } // "C:"
  const typed = await vscode.window.showInputBox({
    title: targets.length === 1 ? `Compress "${first.name}"` : `Compress ${targets.length} items`,
    prompt: `Name of the new archive in ${folder}${hint}`,
    value: suggested + format,
    valueSelection: [0, suggested.length],
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value.trim() || value.trim().toLowerCase() === format) { return 'Enter a name'; }
      if (value.includes('/')) { return 'A name cannot contain /'; }
      if (onWindows) { return windowsNameProblem(withEnding(value)) ?? (withEnding(value).length > 255 ? 'The name is too long' : undefined); }
      return Buffer.byteLength(withEnding(value)) > 255 ? 'The name is too long' : undefined;
    },
  });
  if (!typed?.trim()) { return undefined; }
  const name = withEnding(typed);

  const names = targets.map(({ file }) => path.posix.basename(file.path));
  // "./" where tar and zip would take the name for an option
  const items = names.map((item) => (/^[-@]/.test(item) ? `./${item}` : item));
  const result = await withCancel(`Compressing to "${name}"...`, (token) => onWindows
    ? compressOnWindows(connection, folder, name, names, newTempName(), token)
    : runServerJob(connection, COMPRESS, [folder, format, name, newTempName(), ...items], token, connection.sudoMode));
  infoLog('archives', 'compress', { connectionId: connection.id, folder, name, items: items.length, done: result.done, cancelled: result.cancelled, stderr: result.stderr });
  if (result.cancelled) {
    vscode.window.setStatusBarMessage('$(circle-slash) Compressing cancelled. No archive was made', 5000);
    return undefined;
  }
  if (!result.done) { throw new Error(reasonOf(connection, result, folder)); }
  const notes = notesOf(result.stderr);
  if (notes.length > 0) {
    void vscode.window.showWarningMessage(unlinked(`"${name}" was made. The server reported: ${notes.slice(0, 3).join('; ')}${notes.length > 3 ? ` and ${notes.length - 3} more messages` : ''}`));
  } else {
    vscode.window.setStatusBarMessage(`$(check) Compressed to "${name}"`, 5000);
  }
  return folder;
}

/** Returns the folder that got the new folder. */
export async function extractHere({ connection, file }: ArchiveTarget): Promise<string | undefined> {
  if (!ensureCapability(connection, 'supportsExec')) { return undefined; }
  const archive = file.isDirectory ? undefined : archiveOf(file.name);
  if (!archive) {
    void vscode.window.showWarningMessage(unlinked(`"${file.name}" is not an archive that can be extracted. Known are .tar, .tar.gz, .tgz, .tar.bz2, .tar.xz, .zip and .gz.`));
    return undefined;
  }
  const folder = path.posix.dirname(file.path);
  const onWindows = isWindowsServer(connection);
  if (onWindows) {
    archive.base = archive.base.replace(/[. ]+$/, '');
    if (!archive.base || windowsNameProblem(archive.base)) { archive.base = 'archive'; }
  }
  const result = await withCancel(`Extracting "${file.name}"...`, (token) => onWindows
    ? extractOnWindows(connection, file.path, archive.kind, archive.base, newTempName(), token)
    : runServerJob(connection, EXTRACT, [file.path, archive.kind, folder, archive.base, newTempName()], token, connection.sudoMode));
  infoLog('archives', 'extract', { connectionId: connection.id, path: file.path, done: result.done, cancelled: result.cancelled, stderr: result.stderr });
  if (result.cancelled) {
    vscode.window.setStatusBarMessage('$(circle-slash) Extracting cancelled. Nothing was kept', 5000);
    return undefined;
  }
  if (!result.done) { throw new Error(`${file.name}: ${reasonOf(connection, result, folder)}`); }
  const number = Number(/^SSHLITE_NUMBER (\d+)$/m.exec(result.stdout)?.[1] ?? 1);
  const name = number > 1 ? `${archive.base} (${number})` : archive.base;
  const notes = notesOf(result.stderr);
  if (notes.length > 0) {
    void vscode.window.showWarningMessage(unlinked(`Extracted to "${name}". The server reported: ${notes.slice(0, 3).join('; ')}${notes.length > 3 ? ` and ${notes.length - 3} more messages` : ''}`));
  } else {
    vscode.window.setStatusBarMessage(`$(check) Extracted to "${name}"`, 5000);
  }
  return folder;
}

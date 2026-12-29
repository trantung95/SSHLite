import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SSHConnection } from '../connection/SSHConnection';
import { ToolsContext, pickConnection, pickMultiConnection } from './sshToolsCommands';
import { infoLog, diagLog } from '../utils/diagnosticLog';
import { outputAfterMarker, quoteForAnyShell, runWithPrivateFile } from '../utils/remoteShell';
import { fromWindowsPath, isWindowsServer, powerShellCommand, runPowerShell, withoutProgress } from '../utils/windowsServer';
import { unlinked } from '../utils/notificationText';

const NO_INTERPRETER = 'SSHLITE_NO_INTERPRETER';

/**
 * Convert CRLF to LF for text scripts and drop a UTF-8 byte order mark: with either one the
 * "#!/bin/sh" line is not recognized on the server. All other bytes stay as they are, whatever
 * the encoding. Binary content (NUL byte present) is returned untouched.
 */
export function normalizeScriptLineEndings(contents: Buffer): Buffer {
  if (contents.indexOf(0) !== -1) { return contents; }
  const text = contents.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? contents.subarray(3) : contents;
  if (text.indexOf(0x0d) === -1) { return text; }
  return Buffer.from(text.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

/** The program and its arguments from the "#!" line, else the usual ones for the file extension. */
function interpretersFor(contents: Buffer, ext: string): string[][] {
  const shebang = /^#![ \t]*([^\n]*)/.exec(contents.subarray(0, 512).toString('latin1'));
  const words = shebang ? shebang[1].trim().split(/\s+/).filter((w) => w) : [];
  if (words.length > 0) {
    if (/(^|\/)env$/.test(words[0]) && words[1] === '-S') { words.splice(1, 1); }
    return [words];
  }
  switch (ext.toLowerCase()) {
    case '.py': return [['python3'], ['python']];
    case '.pl': return [['perl']];
    case '.rb': return [['ruby']];
    // Without a "#!" line the script may use bash syntax
    default: return [['bash'], ['sh']];
  }
}

/**
 * sh code that runs the uploaded script. The interpreter gets the file as an argument, so it
 * works where /tmp does not allow programs to be started (mounted noexec).
 */
function runScriptCommand(file: string, contents: Buffer, ext: string): string {
  const isScript = contents.subarray(0, 2).toString('latin1') === '#!';
  if (!isScript && contents.indexOf(0) !== -1) {
    return `chmod u+x ${file} && ${file}`;
  }
  const branches = interpretersFor(contents, ext).map((words) => {
    const program = /(^|\/)env$/.test(words[0]) ? words.slice(1).find((w) => !w.includes('=') && !w.startsWith('-')) ?? words[0] : words[0];
    return `if command -v ${quoteForAnyShell(program)} >/dev/null 2>&1; then ${words.map(quoteForAnyShell).join(' ')} ${file}; `;
  });
  return branches.join('el') + `else echo ${NO_INTERPRETER} >&2; exit 127; fi`;
}

const isUtf8 = (contents: Buffer): boolean => Buffer.from(contents.toString('utf8'), 'utf8').equals(contents);

/** Programs of a Windows server by the name a "#!" line gives them. */
const WINDOWS_PROGRAMS: Record<string, string[]> = {
  python: ['py.exe', 'python.exe', 'python3.exe'],
  python3: ['py.exe', 'python.exe', 'python3.exe'],
  sh: ['bash.exe'],
};

/** A new folder that only this account, the system and administrators may open. */
const WINDOWS_PRIVATE_FOLDER = `
$rights=New-Object Security.AccessControl.DirectorySecurity
$rights.SetAccessRuleProtection($true,$false)
foreach($sid in [Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544'){
$rights.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow')))}
$dir=Join-Path ([IO.Path]::GetTempPath()) ('sshlite-run-'+[Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($dir,$rights)
$out.Write($dir)`;

/**
 * Runs the script with the output of this process, so nothing is translated on the way. The
 * console is set to UTF-8, which cmd.exe and PowerShell then write; a batch file in an older
 * encoding ($oem) needs the code page of the server instead. bash.exe of Windows itself starts
 * another system, so Git for Windows is asked for its own, and the python.exe in WindowsApps
 * can be a link to the store: it comes last.
 */
const WINDOWS_RUN_SCRIPT = `
$code=1
try{
$exe='';$arg='"'+$file+'"'
if($kind -eq '.ps1'){$exe="$PSHOME\\powershell.exe";$arg='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '+$arg}
elseif($kind -eq '.bat'){$exe="$env:SystemRoot\\System32\\cmd.exe";$arg='/d /s /c "'+$arg+'"'}
elseif($kind -eq '.exe'){$exe=$file;$arg=''}
else{
$found=@(Get-Command -CommandType Application -Name $programs -ErrorAction SilentlyContinue|ForEach-Object{$_.Path})
if($programs -contains 'bash.exe'){$found=@($found|Where-Object{$_ -notmatch '\\\\(System32|SysWOW64|Sysnative|WindowsApps)\\\\'})+@(Get-ItemProperty HKCU:\\SOFTWARE\\GitForWindows,HKLM:\\SOFTWARE\\GitForWindows -ErrorAction SilentlyContinue|ForEach-Object{"$($_.InstallPath)\\bin\\bash.exe"}|Where-Object{Test-Path -LiteralPath $_})}
$exe=@($found|Where-Object{$_ -notmatch '\\\\WindowsApps\\\\'})+@($found)|Select-Object -First 1
if(!$exe){[Console]::Error.WriteLine('${NO_INTERPRETER}');exit 127}
if($options){$arg="$options $arg"}
if(!$env:PYTHONIOENCODING){$env:PYTHONIOENCODING='utf-8'}}
if($oem){[Console]::OutputEncoding=[Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)}
$out.Flush()
$start=New-Object Diagnostics.ProcessStartInfo $exe,$arg
$start.UseShellExecute=$false
$p=[Diagnostics.Process]::Start($start)
$p.WaitForExit()
$code=$p.ExitCode
}finally{try{[IO.Directory]::Delete($dir,$true)}catch{[Console]::Error.WriteLine("Could not delete $($dir): $($_.Exception.GetBaseException().Message)")}}
exit $code`;

/** What the script is run with, and its text as that program reads it. */
function windowsScript(raw: Buffer, ext: string): { kind: string; contents: Buffer; oem: boolean; programs: string[]; options: string } {
  const none = { programs: [], options: '', oem: false };
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const hasBom = raw.subarray(0, 3).equals(bom);
  if (ext === '.ps1') {
    // Windows PowerShell 5.1 takes a file without a byte order mark for the old Windows encoding
    const add = !hasBom && raw.indexOf(0) === -1 && raw.some((b) => b > 0x7f) && isUtf8(raw);
    return { ...none, kind: ext, contents: add ? Buffer.concat([bom, raw]) : raw };
  }
  if (ext === '.bat' || ext === '.cmd') {
    // cmd.exe reads the byte order mark as part of the first command
    return { ...none, kind: '.bat', contents: hasBom ? raw.subarray(3) : raw, oem: !isUtf8(raw) };
  }
  if (ext === '.exe') { return { ...none, kind: ext, contents: raw }; }
  const contents = normalizeScriptLineEndings(raw);
  let words = interpretersFor(contents, ext)[0];
  if (/(^|\/)env$/.test(words[0])) { words = words.slice(words.findIndex((w, i) => i > 0 && !w.includes('=') && !w.startsWith('-'))); }
  const name = path.posix.basename(words[0]).replace(/\.exe$/i, '');
  // The options go into a command line: only plain ones
  const options = words.slice(1).filter((w) => /^[\w=.:,-]+$/.test(w)).join(' ');
  return { ...none, kind: 'other', contents, programs: WINDOWS_PROGRAMS[name] ?? [`${name}.exe`], options };
}

async function runOnWindows(connection: SSHConnection, raw: Buffer, ext: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const { contents, ...script } = windowsScript(raw, ext.toLowerCase());
  const dir = await runPowerShell(connection, WINDOWS_PRIVATE_FOLDER);
  // PowerShell and cmd.exe look at the extension
  const name = 'sshlite-run-script' + (/^\.\w+$/.test(ext) ? ext : '');
  const file = `${dir}\\${name}`;
  infoLog('run-local-script', 'windows', { host: connection.host.name, kind: script.kind, programs: script.programs, bytes: contents.length });
  // The script removes its folder itself, but only when it could start
  const removeFolder = (): Promise<unknown> =>
    runPowerShell(connection, 'if([IO.Directory]::Exists($dir)){[IO.Directory]::Delete($dir,$true)}', { dir }).catch((cleanupErr) =>
      infoLog('run-local-script', 'temp-left-behind', { host: connection.host.name, dir, error: (cleanupErr as Error).message }));
  let res: { stdout: string; stderr: string; code: number };
  try {
    await connection.writeFile(fromWindowsPath(file), contents);
    res = await connection.execWithExitCode(powerShellCommand(WINDOWS_RUN_SCRIPT, { ...script, dir, file }));
  } catch (err) {
    await removeFolder();
    throw err;
  }
  const stdout = outputAfterMarker(res.stdout);
  if (stdout === undefined) { await removeFolder(); }
  return { stdout: stdout ?? res.stdout, stderr: withoutProgress(res.stderr), code: res.code };
}

/** cmd.exe and the programs of Windows write the code page of the server, not UTF-8. */
export function notUtf8Hint(connection: SSHConnection, res: { stdout: string; stderr: string }): string | undefined {
  if (!isWindowsServer(connection) || !(res.stdout + res.stderr).includes('\ufffd')) { return undefined; }
  return '[Some characters are missing: the output is not UTF-8. In cmd.exe, run it as: chcp 65001 >nul & cmd /c <command>]';
}

const hostCount = (count: number): string => count + (count === 1 ? ' host' : ' hosts');

/** Wait for the hosts, with a Cancel button that stops the waiting. */
function untilCancelled(command: string, done: Promise<unknown>): Thenable<unknown> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: unlinked('Running "' + command + '"'), cancellable: true },
    (_progress, token) =>
      Promise.race([done, new Promise<void>((stop) => token.onCancellationRequested(() => stop()))])
  );
}

export function registerBatchAndScriptCommands(ctx: ToolsContext): vscode.Disposable[] {
  const { log, logResult, outputChannel } = ctx;
  const disposables: vscode.Disposable[] = [];

  // `preselected` and `leftOut` come from "Run Command on Group"
  disposables.push(vscode.commands.registerCommand('sshLite.batchRun', async (preselected?: SSHConnection[], leftOut: string[] = []) => {
    const group = Array.isArray(preselected);
    const connections = group ? preselected : await pickMultiConnection('Pick hosts for batch command');
    if (connections.length === 0) { return; }
    const command = await vscode.window.showInputBox({
      prompt: 'Command to run on ' + hostCount(connections.length),
      ignoreFocusOut: true,
      validateInput: (v) => (v && v.trim() ? null : 'Command is required'),
    });
    if (!command) { return; }
    const hostNames = connections.map((c) => c.host.name).join(', ');
    const confirmed = await vscode.window.showWarningMessage(
      'Run "' + command + '" on ' + hostCount(connections.length) + ' (' + hostNames + ')?',
      { modal: true },
      'Run'
    );
    if (confirmed !== 'Run') { return; }
    log('batchRun', connections.length + ' hosts');
    outputChannel.appendLine('\n═══ Batch: ' + command + ' ═══');
    if (leftOut.length > 0) {
      outputChannel.appendLine('Not run on: ' + leftOut.join('; '));
    }
    outputChannel.show(true);
    const running = new Set(connections);
    const all = Promise.allSettled(
      connections.map(async (conn) => {
        try {
          const res = await conn.execWithExitCode(command);
          if (!running.delete(conn)) { return; }
          if (res.code !== 0) {
            infoLog('batch-run', 'host-failed', { host: conn.host.name, code: res.code });
            outputChannel.appendLine('\n── [' + conn.host.name + '] ── FAILED (exit code ' + res.code + ')');
            if (res.stdout.trim()) { outputChannel.appendLine(res.stdout.trim()); }
            outputChannel.appendLine(res.stderr.trim() || '(no stderr)');
            const failedHint = notUtf8Hint(conn, res);
            if (failedHint) { outputChannel.appendLine(failedHint); }
            return;
          }
          outputChannel.appendLine('\n── [' + conn.host.name + '] ──');
          outputChannel.appendLine(res.stdout.trim() || '(no output)');
          if (res.stderr.trim()) {
            outputChannel.appendLine('[stderr]');
            outputChannel.appendLine(res.stderr.trim());
          }
          const hint = notUtf8Hint(conn, res);
          if (hint) { outputChannel.appendLine(hint); }
        } catch (err) {
          if (!running.delete(conn)) { return; }
          outputChannel.appendLine('\n── [' + conn.host.name + '] ── FAILED');
          outputChannel.appendLine((err as Error).message);
        }
      })
    );
    if (group) {
      await untilCancelled(command, all);
      for (const conn of running) {
        outputChannel.appendLine('\n── [' + conn.host.name + '] ── cancelled: no result; the command may still be running on the server');
      }
      running.clear(); // a late result is not printed after the end line
    } else {
      await all;
    }
    outputChannel.appendLine('\n═══ Batch complete ═══');
    logResult('batchRun', true, connections.length + ' hosts');
  }));

  disposables.push(vscode.commands.registerCommand('sshLite.runLocalScriptRemote', async (preConn?: SSHConnection) => {
    const connection = await pickConnection('Pick host to run local script on', preConn);
    if (!connection) { return; }
    const windows = isWindowsServer(connection);
    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { Scripts: windows ? ['ps1', 'bat', 'cmd', 'exe', 'py', 'pl', 'rb', 'sh', 'bash'] : ['sh', 'bash', 'py', 'pl', 'rb'], All: ['*'] },
      title: 'Select local script to run remotely',
    });
    if (!picks || picks.length === 0) { return; }
    const localPath = picks[0].fsPath;
    if (!fs.existsSync(localPath)) {
      vscode.window.showErrorMessage(unlinked('File not found: ' + localPath));
      return;
    }
    const ext = path.extname(localPath) || '.sh';
    log('runLocalScriptRemote', path.basename(localPath) + ' → ' + connection.host.name);
    try {
      const raw = fs.readFileSync(localPath);
      const contents = normalizeScriptLineEndings(raw);
      if (contents !== raw && !windows) {
        infoLog('run-local-script', 'text-normalized', { host: connection.host.name, bytesBefore: raw.length, bytesAfter: contents.length });
      }
      const remoteName = 'sshlite-run-script' + (/^\.\w+$/.test(ext) ? ext : '');
      const res = windows
        ? await runOnWindows(connection, raw, ext)
        : await runWithPrivateFile(connection, 'sshlite-run-', remoteName, contents,
          (file) => runScriptCommand(file, contents, ext));
      diagLog('run-local-script', 'finished', { host: connection.host.name, code: res.code, stdoutBytes: res.stdout.length, stderrBytes: res.stderr.length });
      if (res.code === 127 && res.stderr.includes(NO_INTERPRETER)) {
        const program = windows
          ? windowsScript(raw, ext.toLowerCase()).programs.map((name) => name.replace(/\.exe$/, '')).join(' or ')
          : interpretersFor(contents, ext).map((words) => words.join(' ')).join(' or ');
        throw new Error(connection.host.name + ' does not have ' + program + ', which ' + path.basename(localPath) + ' needs');
      }
      outputChannel.appendLine('\n── ' + path.basename(localPath) + ' on ' + connection.host.name + ' ──');
      outputChannel.appendLine(res.stdout);
      if (res.stderr.trim()) {
        outputChannel.appendLine('[stderr]');
        outputChannel.appendLine(res.stderr.trimEnd());
      }
      if (notUtf8Hint(connection, res)) { outputChannel.appendLine('[Some characters are missing: the script does not write UTF-8]'); }
      outputChannel.show(true);
      if (res.code !== 0) {
        const detail = res.stderr.trim().split('\n')[0];
        outputChannel.appendLine('[exit code ' + res.code + ']');
        logResult('runLocalScriptRemote', false, 'exit code ' + res.code);
        vscode.window.showErrorMessage(unlinked('Script run failed (exit code ' + res.code + ')' + (detail ? ': ' + detail : '')));
      } else {
        logResult('runLocalScriptRemote', true, path.basename(localPath));
      }
    } catch (err) {
      logResult('runLocalScriptRemote', false, (err as Error).message);
      vscode.window.showErrorMessage(unlinked('Script run failed: ' + (err as Error).message));
    }
  }));

  return disposables;
}

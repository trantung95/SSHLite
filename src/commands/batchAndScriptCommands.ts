import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SSHConnection } from '../connection/SSHConnection';
import { ToolsContext, pickConnection, pickMultiConnection } from './sshToolsCommands';
import { infoLog, diagLog } from '../utils/diagnosticLog';
import { quoteForAnyShell, runWithPrivateFile } from '../utils/remoteShell';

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

export function registerBatchAndScriptCommands(ctx: ToolsContext): vscode.Disposable[] {
  const { log, logResult, outputChannel } = ctx;
  const disposables: vscode.Disposable[] = [];

  disposables.push(vscode.commands.registerCommand('sshLite.batchRun', async () => {
    const connections = await pickMultiConnection('Pick hosts for batch command');
    if (connections.length === 0) { return; }
    const command = await vscode.window.showInputBox({
      prompt: 'Command to run on ' + connections.length + ' hosts',
      ignoreFocusOut: true,
      validateInput: (v) => (v && v.trim() ? null : 'Command is required'),
    });
    if (!command) { return; }
    const hostNames = connections.map((c) => c.host.name).join(', ');
    const confirmed = await vscode.window.showWarningMessage(
      'Run "' + command + '" on ' + connections.length + ' hosts (' + hostNames + ')?',
      { modal: true },
      'Run'
    );
    if (confirmed !== 'Run') { return; }
    log('batchRun', connections.length + ' hosts');
    outputChannel.appendLine('\n═══ Batch: ' + command + ' ═══');
    outputChannel.show(true);
    await Promise.allSettled(
      connections.map(async (conn) => {
        try {
          const res = await conn.execWithExitCode(command);
          if (res.code !== 0) {
            infoLog('batch-run', 'host-failed', { host: conn.host.name, code: res.code });
            outputChannel.appendLine('\n── [' + conn.host.name + '] ── FAILED (exit code ' + res.code + ')');
            if (res.stdout.trim()) { outputChannel.appendLine(res.stdout.trim()); }
            outputChannel.appendLine(res.stderr.trim() || '(no stderr)');
            return;
          }
          outputChannel.appendLine('\n── [' + conn.host.name + '] ──');
          outputChannel.appendLine(res.stdout.trim() || '(no output)');
          if (res.stderr.trim()) {
            outputChannel.appendLine('[stderr]');
            outputChannel.appendLine(res.stderr.trim());
          }
        } catch (err) {
          outputChannel.appendLine('\n── [' + conn.host.name + '] ── FAILED');
          outputChannel.appendLine((err as Error).message);
        }
      })
    );
    outputChannel.appendLine('\n═══ Batch complete ═══');
    logResult('batchRun', true, connections.length + ' hosts');
  }));

  disposables.push(vscode.commands.registerCommand('sshLite.runLocalScriptRemote', async (preConn?: SSHConnection) => {
    const connection = await pickConnection('Pick host to run local script on', preConn);
    if (!connection) { return; }
    const picks = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { Scripts: ['sh', 'bash', 'py', 'pl', 'rb'], All: ['*'] },
      title: 'Select local script to run remotely',
    });
    if (!picks || picks.length === 0) { return; }
    const localPath = picks[0].fsPath;
    if (!fs.existsSync(localPath)) {
      vscode.window.showErrorMessage('File not found: ' + localPath);
      return;
    }
    const ext = path.extname(localPath) || '.sh';
    log('runLocalScriptRemote', path.basename(localPath) + ' → ' + connection.host.name);
    try {
      const raw = fs.readFileSync(localPath);
      const contents = normalizeScriptLineEndings(raw);
      if (contents !== raw) {
        infoLog('run-local-script', 'text-normalized', { host: connection.host.name, bytesBefore: raw.length, bytesAfter: contents.length });
      }
      const remoteName = 'sshlite-run-script' + (/^\.\w+$/.test(ext) ? ext : '');
      const res = await runWithPrivateFile(connection, 'sshlite-run-', remoteName, contents,
        (file) => runScriptCommand(file, contents, ext));
      diagLog('run-local-script', 'finished', { host: connection.host.name, code: res.code, stdoutBytes: res.stdout.length, stderrBytes: res.stderr.length });
      if (res.code === 127 && res.stderr.includes(NO_INTERPRETER)) {
        const program = interpretersFor(contents, ext).map((words) => words.join(' ')).join(' or ');
        throw new Error(connection.host.name + ' does not have ' + program + ', which ' + path.basename(localPath) + ' needs');
      }
      outputChannel.appendLine('\n── ' + path.basename(localPath) + ' on ' + connection.host.name + ' ──');
      outputChannel.appendLine(res.stdout);
      if (res.stderr.trim()) {
        outputChannel.appendLine('[stderr]');
        outputChannel.appendLine(res.stderr.trimEnd());
      }
      outputChannel.show(true);
      if (res.code !== 0) {
        const detail = res.stderr.trim().split('\n')[0];
        outputChannel.appendLine('[exit code ' + res.code + ']');
        logResult('runLocalScriptRemote', false, 'exit code ' + res.code);
        vscode.window.showErrorMessage('Script run failed (exit code ' + res.code + ')' + (detail ? ': ' + detail : ''));
      } else {
        logResult('runLocalScriptRemote', true, path.basename(localPath));
      }
    } catch (err) {
      logResult('runLocalScriptRemote', false, (err as Error).message);
      vscode.window.showErrorMessage('Script run failed: ' + (err as Error).message);
    }
  }));

  return disposables;
}

/** "Follow Log": a terminal that shows the end of a file and every line added to it. */
import * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import { ensureCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { quoteForAnyShell } from '../utils/remoteShell';
import { isWindowsServer, quoteForPowerShell, toWindowsPath } from '../utils/windowsServer';
import { ChannelTimeoutError } from './ChannelSemaphore';
import { CommandGuard } from './CommandGuard';
import { TerminalService } from './TerminalService';

const LINES = 200;

/**
 * The line to type at the prompt. -F goes on with the new file after a log rotation.
 * With Sudo Mode, sudo asks for the password in the terminal itself.
 */
export function followCommand(remotePath: string, windows = false, asRoot = false): string {
  if (windows) {
    const script = `Get-Content -LiteralPath ${quoteForPowerShell(toWindowsPath(remotePath))} -Wait -Tail ${LINES} -Encoding UTF8`;
    return `powershell.exe -NoLogo -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
  }
  const tail = `${asRoot ? 'sudo ' : ''}tail -n ${LINES} -F`;
  // Control characters act on the prompt itself, whatever the quoting (see cdCommand)
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(remotePath)) {
    const octal = Array.from(Buffer.from(remotePath, 'utf8'), (byte) => {
      const char = String.fromCharCode(byte);
      return /[A-Za-z0-9/._-]/.test(char) ? char : `\\${byte.toString(8).padStart(3, '0')}`;
    }).join('');
    return `sh -c 'f=$(printf "${octal}."); exec ${tail} "\${f%.}"'`;
  }
  return `${tail} ${quoteForAnyShell(remotePath)}`;
}

export async function followLog(connection: SSHConnection, remotePath: string): Promise<void> {
  if (!ensureCapability(connection, 'supportsShell')) { return; }
  const terminals = TerminalService.getInstance();
  try {
    const shell = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Waiting for a free channel to open terminal...', cancellable: false },
      () => CommandGuard.getInstance().openShell(connection, { term: terminals.getTermType() }, { env: terminals.buildShellEnv() })
    );
    const terminal = await terminals.createTerminal(connection, shell);
    terminal.sendText(followCommand(remotePath, isWindowsServer(connection), connection.sudoMode));
    infoLog('follow-log', 'started', { connectionId: connection.id, remotePath, asRoot: connection.sudoMode });
  } catch (error) {
    if (!(error instanceof ChannelTimeoutError)) { throw error; }
    void vscode.window.showErrorMessage(
      'Failed to open terminal: all SSH channels are busy (30s timeout). Stop a search or wait and try again.'
    );
  }
}

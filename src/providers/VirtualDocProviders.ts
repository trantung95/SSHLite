import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { hasCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { outputAfterMarker, runWithPrivateFile, shCommandWithMarker } from '../utils/remoteShell';
import { isWindowsServer, runPowerShell } from '../utils/windowsServer';

export const ENV_SCHEME = 'sshlite-env';
export const CRON_SCHEME = 'sshlite-cron';

export const NO_CRONTAB_ON_WINDOWS =
  'Crontab is not available on a Windows server. Windows runs commands at set times with Task Scheduler (schtasks).';

const WINDOWS_ENVIRONMENT =
  'foreach($v in [Environment]::GetEnvironmentVariables().GetEnumerator()){$out.Write("$($v.Key)=$($v.Value)`0")}';

/**
 * Build a URI of the form <scheme>://<connectionId>/<path-or-label>
 */
export function buildUri(scheme: string, connectionId: string, pathOrLabel: string): vscode.Uri {
  const encPath = pathOrLabel.startsWith('/') ? pathOrLabel : '/' + pathOrLabel;
  return vscode.Uri.parse(`${scheme}://${encodeURIComponent(connectionId)}${encPath}`);
}

function resolveConnection(uri: vscode.Uri): SSHConnection | undefined {
  // VS Code has decoded the authority already; an id with a route is itself encoded, once
  return ConnectionManager.getInstance().getConnection(uri.authority);
}

/** `env` output sorted by name; a value with line breaks stays with its variable. */
function sortEnvironment(raw: string): string {
  const entries: string[] = [];
  if (raw.includes('\0')) {
    entries.push(...raw.split('\0').filter((e) => e));
  } else {
    for (const line of raw.replace(/\n$/, '').split('\n')) {
      if (entries.length === 0 || /^[^\s=]+=/.test(line)) {
        entries.push(line);
      } else {
        entries[entries.length - 1] += '\n' + line;
      }
    }
  }
  return entries.sort().join('\n') + '\n';
}

/**
 * Read-only provider backing `sshlite-env://<connId>/env`
 */
export class RemoteEnvDocumentProvider implements vscode.TextDocumentContentProvider {
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const connection = resolveConnection(uri);
    if (!connection) {
      return '# Connection not active';
    }
    if (!hasCapability(connection, 'supportsExec')) {
      return '# Environment variables are not available over FTP connections.';
    }
    try {
      // -0 keeps values with line breaks apart; not every env has it.
      const out = isWindowsServer(connection)
        ? await runPowerShell(connection, WINDOWS_ENVIRONMENT)
        : await connection.exec(shCommandWithMarker('env -0 2>/dev/null || env'));
      const sorted = sortEnvironment(outputAfterMarker(out) ?? out);
      return `# Environment on ${connection.host.name}\n# Re-run "Show Remote Env" to refresh\n\n${sorted}`;
    } catch (err) {
      return `# Failed to read env: ${(err as Error).message}`;
    }
  }

  refresh(uri: vscode.Uri): void {
    this._onDidChange.fire(uri);
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}

/** "user@server" as shown to the user. */
function accountLabel(connection: SSHConnection): string {
  return `${connection.host.username}@${connection.host.name}`;
}

/** The account's crontab, '' when it has none. Throws when it cannot be read for any other reason. */
async function readCrontab(connection: SSHConnection): Promise<string> {
  const res = await connection.execWithExitCode(shCommandWithMarker('LC_ALL=C crontab -l'));
  const text = outputAfterMarker(res.stdout);
  if (res.code !== 0) {
    // vixie-cron, cronie, macOS: "no crontab for me"; busybox: "can't open 'me': No such file or directory"
    if (/no crontab for |can't open '[^'/]*': No such file or directory/i.test(res.stderr)) {
      return '';
    }
    throw new Error(res.stderr.trim() || `crontab -l failed (exit code ${res.code})`);
  }
  if (text === undefined) {
    throw new Error('the connection was lost');
  }
  if (text.includes('\uFFFD')) {
    // Saving would replace these bytes on the server.
    throw new Error('it contains characters that are not UTF-8. Edit it in a terminal with "crontab -e"');
  }
  return text;
}

interface CronDocument {
  /** Server crontab the text in the editor is based on. Undefined: never read in this session. */
  base?: string;
  /** Text read by load(), handed to the editor by the next readFile(). */
  loaded?: string;
  mtime: number;
  size: number;
}

/**
 * Editable provider backing `sshlite-cron://<connId>/crontab`. Opening reads the server's
 * crontab, saving by hand installs the text there. Auto Save does not: a line that is only
 * half typed can be a valid one, and cron would run it.
 */
export class RemoteCronDocumentProvider implements vscode.FileSystemProvider {
  private readonly _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this._onDidChangeFile.event;
  private readonly documents = new Map<string, CronDocument>();
  /** Tabs the user is saving by hand right now; the writeFile() that follows takes the entry. */
  private readonly manualSaves = new Set<string>();

  /** To be called for every onWillSaveTextDocument: writeFile() is not told why VS Code saves. */
  willSave(event: vscode.TextDocumentWillSaveEvent): void {
    const { uri } = event.document;
    if (uri.scheme !== CRON_SCHEME) {
      return;
    }
    if (event.reason === (1 as vscode.TextDocumentSaveReason)) { // Manual
      this.manualSaves.add(uri.toString());
    } else {
      this.manualSaves.delete(uri.toString());
    }
  }

  /**
   * Read the crontab before a tab is opened for it, so a failure can be shown without one.
   * A tab that is already open and unchanged is updated.
   */
  async load(uri: vscode.Uri): Promise<string> {
    const text = await this.read(uri);
    const doc = this.documents.get(uri.toString());
    if (doc && doc.base === text) {
      return text;
    }
    this.documents.set(uri.toString(), { ...this.nextStat(doc, text), base: doc?.base, loaded: text });
    if (doc) {
      this._onDidChangeFile.fire([{ type: 1 as vscode.FileChangeType, uri }]); // Changed
    }
    return text;
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    if (!this.documents.has(uri.toString())) {
      await this.load(uri);
    }
    const { mtime, size } = this.documents.get(uri.toString())!;
    return { type: 1 as vscode.FileType, ctime: 0, mtime, size }; // File
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const doc = this.documents.get(uri.toString());
    const text = doc?.loaded ?? await this.read(uri);
    const stat = doc && doc.loaded !== undefined ? doc : this.nextStat(doc, text);
    this.documents.set(uri.toString(), { mtime: stat.mtime, size: stat.size, base: text });
    return Buffer.from(text, 'utf8');
  }

  /** Throwing keeps the text in the tab as unsaved, and VS Code shows the message. */
  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const manual = this.manualSaves.delete(uri.toString());
    const connection = this.connectionFor(uri);
    const who = accountLabel(connection);
    if (!manual) {
      // VS Code shows this once and stops Auto Save for the tab until it is saved by hand.
      infoLog('remote-cron', 'save-refused', { host: connection.host.name, reason: 'not-saved-by-hand' });
      throw new Error(`The crontab of ${who} was not changed: Auto Save does not install a crontab, because an unfinished line could run. Your text is still in the tab. Save the file yourself when it is finished.`);
    }
    const text = Buffer.from(content).toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const doc = this.documents.get(uri.toString());

    let current: string;
    try {
      current = await readCrontab(connection);
    } catch (err) {
      throw new Error(`The crontab of ${who} was not changed, because the current one could not be read first: ${(err as Error).message}`);
    }
    if (current !== text && current !== (doc?.base ?? '')) {
      const choice = await vscode.window.showWarningMessage(
        `The crontab of ${who} was changed on the server after you opened it. Overwrite it with your version?`,
        { modal: true, detail: 'The changes made on the server will be lost.' },
        'Overwrite'
      );
      if (choice !== 'Overwrite') {
        infoLog('remote-cron', 'save-cancelled', { host: connection.host.name, reason: 'changed-on-server' });
        throw new Error(`The crontab of ${who} was not changed. Your text is still in the tab.`);
      }
    }

    await this.install(connection, who, text);
    this.documents.set(uri.toString(), { ...this.nextStat(doc, text), base: text });
    infoLog('remote-cron', 'saved', { host: connection.host.name, bytes: text.length });
    vscode.window.setStatusBarMessage(`$(check) Crontab of ${who} updated`, 3000);
  }

  private async install(connection: SSHConnection, who: string, text: string): Promise<void> {
    const DONE = 'SSHLITE_CRONTAB_INSTALLED';
    const REFUSED = 'SSHLITE_CRONTAB_REFUSED';
    let res: { stdout: string; stderr: string; code: number };
    let tempFile = '';
    try {
      res = await runWithPrivateFile(connection, 'sshlite-cron-', 'crontab', Buffer.from(text, 'utf8'), (file) => {
        tempFile = file;
        return `if crontab ${file}; then echo ${DONE}; else echo ${REFUSED}; fi`;
      });
    } catch (err) {
      infoLog('remote-cron', 'save-failed', { host: connection.host.name, error: (err as Error).message });
      throw new Error(`The crontab of ${who} was not saved: ${(err as Error).message}`);
    }
    if (res.stdout.includes(DONE)) {
      return;
    }
    const reason = res.stderr.split(tempFile).join('crontab').trim();
    infoLog('remote-cron', 'save-failed', { host: connection.host.name, code: res.code });
    // Neither word: the command did not get to its end.
    throw new Error(res.stdout.includes(REFUSED)
      ? `The crontab of ${who} was not changed. The server answered: ${reason}`
      : `The crontab of ${who} was not saved: ${reason || 'the connection was lost or the command was stopped'}. Check the connection and save again.`);
  }

  private connectionFor(uri: vscode.Uri): SSHConnection {
    const connection = resolveConnection(uri);
    if (!connection) {
      throw new Error('The connection for this crontab is not active. Connect to the server again, then retry.');
    }
    if (!hasCapability(connection, 'supportsExec')) {
      throw new Error('Crontab is not available over FTP connections.');
    }
    if (isWindowsServer(connection)) {
      throw new Error(NO_CRONTAB_ON_WINDOWS);
    }
    return connection;
  }

  private async read(uri: vscode.Uri): Promise<string> {
    const connection = this.connectionFor(uri);
    try {
      return await readCrontab(connection);
    } catch (err) {
      infoLog('remote-cron', 'read-failed', { host: connection.host.name, error: (err as Error).message });
      throw new Error(`Could not read the crontab of ${accountLabel(connection)}: ${(err as Error).message}`);
    }
  }

  /** VS Code only reloads a tab, or accepts a save, when the time moves forward. */
  private nextStat(doc: CronDocument | undefined, text: string): { mtime: number; size: number } {
    return { mtime: Math.max(Date.now(), (doc?.mtime ?? 0) + 1), size: Buffer.byteLength(text, 'utf8') };
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(): void {
    throw new Error('Not supported for a remote crontab.');
  }

  delete(): void {
    throw new Error('Not supported for a remote crontab.');
  }

  rename(): void {
    throw new Error('Not supported for a remote crontab.');
  }

  dispose(): void {
    this._onDidChangeFile.dispose();
  }
}

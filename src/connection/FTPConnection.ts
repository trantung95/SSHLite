import * as vscode from 'vscode';
import * as path from 'path';
import { Readable, Writable } from 'stream';
import { Client as FtpRawClient } from 'basic-ftp';
import type { FileInfo, UnixPermissions } from 'basic-ftp';
import {
  IConnection,
  IConnectionCapabilities,
  IHostConfig,
  IRemoteFile,
  ConnectionState,
  AuthenticationError,
  ConnectionError,
  FTPError,
  SSHError,
} from '../types';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { askInTurn, askLoginInput } from '../utils/loginQuestions';
import { buildHostId } from '../utils/hostId';
import { parseFtpModifiedTime } from './ftpDate';
import { getFtpMode, listFtpModes, setFtpMode, type FtpEntry } from './ftpModes';
import { ftpUpload } from './ftpUpload';
import type { UploadOptions, UploadSource } from './sftpUpload';

/**
 * Build the user-facing message for a failed FTP operation (issue #17).
 *
 * FTP reply code 550 ("Requested action not taken; file unavailable") is the
 * access/permission/not-found class: the server refused the operation. On shared
 * hosting the FTP account can usually LIST a directory but cannot delete/read/
 * remove its contents because they are owned by another account (the web server)
 * or the parent folder is not writable. The raw reply ("550 Delete operation
 * failed.") is opaque, and unlike SSH there is no sudo to elevate over FTP, so a
 * retry will keep failing. Surface an actionable explanation while preserving the
 * server's own message (true data). Non-550 errors keep the plain wrapper.
 *
 * `error.code` is the numeric FTP reply code set by basic-ftp's FTPError.
 */
export function describeFtpFailure(label: string, error: unknown): string {
  const raw = (error as Error)?.message || String(error);
  const base = `FTP ${label} failed: ${raw}`;
  if ((error as { code?: unknown })?.code === 550) {
    return `${base} This usually means your FTP account lacks permission on the file or its parent folder (common on shared hosting, where files are often owned by another account), or the item no longer exists. FTP has no way to elevate permissions like SSH sudo.`;
  }
  return base;
}

/**
 * True when the server refused the login: 530, or what some servers answer to a wrong password
 * instead. A 421 also means "busy", so only its text can tell.
 */
function isLoginRefused(code: number | undefined, message: string, passwordSent: boolean): boolean {
  return code === 530 || (passwordSent && (code === 430 || code === 535
    || (code === 421 && /\b(login|authentication) (incorrect|failed)|\b(incorrect|invalid|wrong) (login|password)/i.test(message))));
}

/**
 * FTP / FTPS connection — a protocol-agnostic IConnection sibling of SSHConnection
 * backed by the pure-JS `basic-ftp` library. Supports plain FTP, explicit FTPS
 * (TLS) and anonymous login.
 *
 * Scope is deliberately file-operations only (browse / read / write / rename /
 * delete / mkdir / stat). Shell-dependent features (exec, shell, port forward,
 * search, sudo, server-side backup, native watch) are NOT available over FTP and
 * are reported as unsupported via `capabilities` so the UI can hide them.
 *
 * IMPORTANT: `basic-ftp` uses a single control socket and can run only ONE command
 * at a time. The file tree preloads directories in parallel, so every public
 * method is funnelled through an internal serialization queue (`enqueue`). Do not
 * add a connection pool — that breaks both basic-ftp's model and the LITE
 * "reuse a single connection" principle.
 */
export class FTPConnection implements IConnection {
  public readonly id: string;
  public state: ConnectionState = ConnectionState.Disconnected;

  private _client: FtpRawClient | null = null;
  private _credential: SavedCredential | undefined;
  private _homePath = '/';
  private _questions: vscode.CancellationTokenSource | null = null;
  private _closing = false;
  /** Set for a background reconnect: a rejected login must not remove the saved password. */
  public keepSavedPassword = false;

  /** Serialization queue — basic-ftp allows one command at a time. */
  private _chain: Promise<unknown> = Promise.resolve();

  private readonly _onStateChange = new vscode.EventEmitter<ConnectionState>();
  public readonly onStateChange = this._onStateChange.event;

  private readonly _onFileChange = new vscode.EventEmitter<{ remotePath: string; event: 'modify' | 'delete' | 'create' }>();
  public readonly onFileChange = this._onFileChange.event;

  constructor(public readonly host: IHostConfig, credential?: SavedCredential) {
    this.id = buildHostId(host);
    this._credential = credential;
  }

  get capabilities(): IConnectionCapabilities {
    return {
      type: 'ftp',
      supportsExec: false,
      supportsShell: false,
      supportsPortForward: false,
      supportsNativeWatch: false,
      supportsSearch: false,
      supportsServerBackup: false,
      supportsSudo: false,
    };
  }

  get credential(): SavedCredential | undefined {
    return this._credential;
  }

  /** FTP has no `~`; the login directory (PWD after connect) is the home. */
  async resolveHomePath(): Promise<string> {
    return this._homePath;
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  async connect(): Promise<void> {
    if (this.state === ConnectionState.Connected) {
      return;
    }
    if (!this.host.host || this.host.host.trim() === '') {
      throw new ConnectionError('Invalid host configuration: hostname is missing or empty.');
    }
    // A non-anonymous FTP login needs a username. Without this guard an endpoint
    // (or any username-less record) would call client.access({ user: '' }), which
    // many servers silently treat as an anonymous login — a wrong, surprising auth.
    if (this.host.anonymous !== true && (!this.host.username || this.host.username.trim() === '')) {
      throw new ConnectionError('Invalid host configuration: username is missing or empty.');
    }

    this.setState(ConnectionState.Connecting);
    const config = vscode.workspace.getConfiguration('sshLite');
    const timeout = config.get<number>('connectionTimeout', 10000);
    const rejectUnauthorized = config.get<boolean>('ftpRejectUnauthorized', true);
    const connectStart = Date.now();

    const anonymous = this.host.anonymous === true;
    infoLog('ftp-connect', 'begin', {
      connectionId: this.id,
      host: this.host.host,
      port: this.host.port,
      username: anonymous ? 'anonymous' : this.host.username,
      secure: !!this.host.secure,
      anonymous,
      timeoutMs: timeout,
    });

    const client = new FtpRawClient(timeout);
    client.ftp.verbose = false;
    this._client = client;
    this._closing = false;

    // A server may refuse the user name before it has seen the password ("530 must use encryption")
    let lastCommand = '';
    const send = client.ftp.send.bind(client.ftp);
    client.ftp.send = (command) => {
      lastCommand = command.split(' ')[0];
      send(command);
    };

    // Closes the open question when the user disconnects: the next login question waits for it
    const questions = new vscode.CancellationTokenSource();
    this._questions = questions;

    let password: string | undefined;
    try {
      password = await this._resolvePassword(questions.token);
      if (this._client !== client) {
        throw new ConnectionError('Disconnected while connecting');
      }
      const user = anonymous ? 'anonymous' : this.host.username;

      await client.access({
        host: this.host.host,
        port: this.host.port,
        user,
        password,
        secure: this.host.secure ? true : false,
        secureOptions: this.host.secure ? { rejectUnauthorized } : undefined,
      });

      // Strip any trailing slash some servers append to PWD so the home/root
      // short-circuit in statRaw (and path joins) compare cleanly.
      this._homePath = ((await client.pwd()) || '/').replace(/\/+$/, '') || '/';
      this.attachCloseHandler(client);
      this.setState(ConnectionState.Connected);

      infoLog('ftp-connect', 'ready', {
        connectionId: this.id,
        elapsedMs: Date.now() - connectStart,
        home: this._homePath,
      });
    } catch (error) {
      const refusedPassword = lastCommand === 'PASS' ? password : undefined; // before close() sends QUIT
      if (this._client !== client) {
        // disconnect() was called meanwhile and already closed the client and set the state
        infoLog('ftp-connect', 'cancelled', { connectionId: this.id });
        throw new SSHError(`Connection to ${this.host.name} cancelled`, 'CANCELLED');
      }
      this.setState(ConnectionState.Error);
      try {
        client.close();
      } catch {
        // ignore
      }
      this._client = null;
      const mapped = await this.classifyError(error, refusedPassword);
      infoLog('ftp-connect', 'error', {
        connectionId: this.id,
        elapsedMs: Date.now() - connectStart,
        errorName: mapped.name,
        errorMessage: mapped.message,
      });
      throw mapped;
    } finally {
      questions.dispose();
      if (this._questions === questions) { this._questions = null; }
    }
  }

  async disconnect(): Promise<void> {
    infoLog('ftp-connect', 'disconnect', { connectionId: this.id, state: this.state });
    this._closing = true;
    this._questions?.cancel();
    if (this._client) {
      try {
        this._client.close();
      } catch (err) {
        diagLog('ftp-connect', 'disconnect/close-error', { connectionId: this.id, errorMessage: (err as Error).message });
      }
      this._client = null;
    }
    this.setState(ConnectionState.Disconnected);
  }

  dispose(): void {
    void this.disconnect();
    this._onStateChange.dispose();
    this._onFileChange.dispose();
  }

  // --------------------------------------------------------------------------
  // File operations (IConnection)
  // --------------------------------------------------------------------------

  async listFiles(remotePath: string): Promise<IRemoteFile[]> {
    const base = this.resolvePath(remotePath);
    return this.enqueue('list', async (client) => {
      const list = await client.list(base);
      const mapped = this.mapFileList(list, base);
      // basic-ftp (and both vsftpd/pure-ftpd) answer LIST of a MISSING directory
      // with an empty success rather than an error — unlike SFTP `readdir`, which
      // throws "No such file". Without this guard a deleted/renamed folder would
      // render as a misleading empty folder instead of surfacing an error like the
      // SSH path does. Confirm existence only when the listing is empty, so the
      // extra round-trip is paid solely for empty/missing dirs; populated dirs and
      // the home/root (special-cased in statRaw, no network call) cost nothing.
      if (mapped.length === 0) {
        let info: IRemoteFile | null;
        try {
          info = await this.statRaw(client, base);
        } catch {
          // The directory's OWN listing already succeeded (empty); only the
          // parent probe used to confirm existence failed — e.g. an unreadable
          // parent on a non-chrooted server. Trust the successful empty listing
          // rather than surface a misleading error. We only upgrade [] to an
          // error when we can PROVE the directory is absent (parent listed fine
          // but the basename is missing).
          return mapped;
        }
        if (!info) {
          throw new FTPError(`No such directory: ${base}`);
        }
      }
      return mapped;
    });
  }

  async readFile(remotePath: string): Promise<Buffer> {
    const target = this.resolvePath(remotePath);
    return this.enqueue('read', async (client) => {
      const chunks: Buffer[] = [];
      const sink = new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          cb();
        },
      });
      await client.downloadTo(sink, target);
      return Buffer.concat(chunks);
    });
  }

  async writeFile(remotePath: string, content: Buffer): Promise<void> {
    const target = this.resolvePath(remotePath);
    await this.enqueue('write', async (client) => {
      await client.uploadFrom(Readable.from(content), target);
    });
  }

  /** Upload one file: complete under its name or not at all. */
  async uploadFile(remotePath: string, source: UploadSource, options: UploadOptions): Promise<void> {
    await ftpUpload((label, run) => this.enqueue(label, run), this.resolvePath(remotePath), source, options);
  }

  async getMode(remotePath: string): Promise<number> {
    return this.enqueue('permissions', (client) => getFtpMode(client, this.resolvePath(remotePath)));
  }

  async setMode(remotePath: string, mode: number): Promise<void> {
    await this.enqueue('chmod', (client) => setFtpMode(client, this.resolvePath(remotePath), mode));
  }

  async listModes(remotePath: string): Promise<FtpEntry[]> {
    return this.enqueue('list', (client) => listFtpModes(client, this.resolvePath(remotePath)));
  }

  async deleteFile(remotePath: string): Promise<void> {
    const target = this.resolvePath(remotePath);
    await this.enqueue('delete', async (client) => {
      const info = await this.statRaw(client, target);
      if (info?.isDirectory) {
        await client.removeDir(target);
      } else {
        await client.remove(target);
      }
    });
  }

  async mkdir(remotePath: string): Promise<void> {
    const target = this.resolvePath(remotePath);
    await this.enqueue('mkdir', async (client) => {
      await client.ensureDir(target);
      // ensureDir leaves the server CWD inside the new directory — restore a
      // stable CWD so later relative operations are not surprised.
      try {
        await client.cd(this._homePath);
      } catch {
        // best-effort
      }
    });
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const from = this.resolvePath(oldPath);
    const to = this.resolvePath(newPath);
    await this.enqueue('rename', async (client) => {
      await client.rename(from, to);
    });
  }

  async stat(remotePath: string): Promise<IRemoteFile> {
    const target = this.resolvePath(remotePath);
    return this.enqueue('stat', async (client) => {
      const info = await this.statRaw(client, target);
      if (!info) {
        throw new FTPError(`No such file: ${target}`);
      }
      return info;
    });
  }

  async fileExists(remotePath: string): Promise<boolean> {
    const target = this.resolvePath(remotePath);
    return this.enqueue('exists', async (client) => {
      const info = await this.statRaw(client, target);
      return info !== null;
    });
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  private setState(state: ConnectionState): void {
    this.state = state;
    this._onStateChange.fire(state);
  }

  /**
   * Run an FTP command under the serialization queue. The chain never rejects so
   * one failed command does not poison subsequent ones.
   */
  private enqueue<T>(label: string, fn: (client: FtpRawClient) => Promise<T>): Promise<T> {
    const run = this._chain.then(
      () => this.runOp(label, fn),
      () => this.runOp(label, fn)
    );
    this._chain = run.catch(() => undefined);
    return run;
  }

  private async runOp<T>(label: string, fn: (client: FtpRawClient) => Promise<T>): Promise<T> {
    const client = this._client;
    if (!client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('FTP connection is not connected');
    }
    const start = Date.now();
    diagLog('ftp-connection', 'op-begin', { connectionId: this.id, label });
    try {
      const result = await fn(client);
      diagLog('ftp-connection', 'op-end', { connectionId: this.id, label, durationMs: Date.now() - start });
      return result;
    } catch (error) {
      diagLog('ftp-connection', 'op-error', { connectionId: this.id, label, durationMs: Date.now() - start, errorMessage: (error as Error).message });
      // Robust drop detection: basic-ftp marks the client `closed` after any
      // timeout/connection error and on a server-initiated control-socket drop. The
      // cached-socket close handler (attachCloseHandler) can miss a socket swapped by
      // a TLS upgrade or reconnect, so also reconcile state from the failed op here —
      // flip to Disconnected so ConnectionManager's reconnect logic can react.
      if (client.closed && this.state === ConnectionState.Connected && !this._closing) {
        infoLog('ftp-connect', 'socket-close-detected-on-op', { connectionId: this.id, label });
        this.setState(ConnectionState.Disconnected);
      }
      // `FTPError` here is OUR class (src/types.ts), NOT basic-ftp's homonymous
      // class. Errors WE threw inside the op (e.g. statRaw's 'No such directory')
      // are re-thrown as-is; basic-ftp's raw errors (a different class, carrying a
      // numeric `.code` reply code) fall through to describeFtpFailure, which reads
      // that `.code` to classify 550 refusals (issue #17).
      throw error instanceof FTPError || error instanceof ConnectionError
        ? error
        : new FTPError(describeFtpFailure(label, error), error as Error);
    }
  }

  /** Resolve `~`/empty to the login directory; FTP paths are always POSIX. */
  private resolvePath(remotePath: string): string {
    if (!remotePath || remotePath === '~' || remotePath === '.') {
      return this._homePath;
    }
    if (remotePath.startsWith('~/')) {
      return path.posix.join(this._homePath, remotePath.slice(2));
    }
    return remotePath;
  }

  /** Stat by listing the parent directory and matching the basename (robust across servers). */
  private async statRaw(client: FtpRawClient, target: string): Promise<IRemoteFile | null> {
    const normalized = target.replace(/\/+$/, '') || '/';
    if (normalized === '/' || normalized === this._homePath) {
      return {
        name: path.posix.basename(normalized) || '/',
        path: normalized,
        isDirectory: true,
        size: 0,
        modifiedTime: 0,
        connectionId: this.id,
      };
    }
    const parent = path.posix.dirname(normalized);
    const base = path.posix.basename(normalized);
    const list = await client.list(parent);
    const match = list.find((f) => f.name === base);
    if (!match) {
      return null;
    }
    return this.mapFileInfo(match, parent);
  }

  private mapFileList(list: FileInfo[], basePath: string): IRemoteFile[] {
    return list
      .filter((item) => item.name !== '.' && item.name !== '..')
      .map((item) => this.mapFileInfo(item, basePath))
      .sort((a, b) => {
        if (a.isDirectory && !b.isDirectory) return -1;
        if (!a.isDirectory && b.isDirectory) return 1;
        return a.name.localeCompare(b.name);
      });
  }

  private mapFileInfo(item: FileInfo, basePath: string): IRemoteFile {
    return {
      name: item.name,
      path: path.posix.join(basePath, item.name),
      isDirectory: item.isDirectory,
      size: item.size,
      // basic-ftp only fills `modifiedAt` for MLSD servers; LIST-mode servers
      // (the common case) leave it undefined and expose only `rawModifiedAt`.
      // Parse the raw string so timestamps don't collapse to 0 = 1970 (issue #15).
      modifiedTime: parseFtpModifiedTime(item.modifiedAt, item.rawModifiedAt) ?? 0,
      owner: item.user,
      group: item.group,
      permissions: item.permissions ? this.formatPermissions(item.permissions) : undefined,
      connectionId: this.id,
    };
  }

  private formatPermissions(p: UnixPermissions): string {
    // basic-ftp Permission bits: Read=4, Write=2, Execute=1
    const triad = (bits: number): string =>
      `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
    return `${triad(p.user)}${triad(p.group)}${triad(p.world)}`;
  }

  private async _resolvePassword(token: vscode.CancellationToken): Promise<string> {
    if (this.host.anonymous === true) {
      return '';
    }
    const creds = CredentialService.getInstance();
    // The server row and the host picker connect without naming a credential: use the saved one
    const credential = this._credential?.type === 'password'
      ? this._credential
      : creds.listCredentials(this.id).find((c) => c.type === 'password');
    if (credential) {
      // Discriminate "no secret stored" (undefined) from "a legitimately EMPTY
      // password was stored" (''). Some FTP accounts accept an empty password;
      // `!password` would discard a valid empty secret and re-prompt every connect.
      // This mirrors the no-stored-credential arm below, which also treats only
      // `undefined` as missing.
      let password = await creds.getCredentialSecret(this.id, credential.id);
      if (password === undefined || password === null) {
        const entered = await askInTurn(async () => {
          const value = await vscode.window.showInputBox({
            prompt: `Enter FTP password for ${credential.label} (${this.host.username}@${this.host.host})`,
            password: true,
            ignoreFocusOut: true,
          }, token);
          const save = value !== undefined && await vscode.window.showQuickPick(['Yes, remember this password', 'No, use only for this session'], {
            placeHolder: 'Save password?',
          }, token);
          return { value, save: save === 'Yes, remember this password' };
        }, token);
        password = entered?.value;
        if (password === undefined) {
          throw new AuthenticationError('Password is required');
        }
        if (entered?.save) {
          await creds.updateCredentialPassword(this.id, credential.id, password);
        } else {
          creds.setSessionCredential(this.id, credential.id, password);
        }
      }
      return password;
    }
    // Nothing saved — prompt directly.
    const password = await askLoginInput({
      prompt: `Enter FTP password for ${this.host.username}@${this.host.host}`,
      password: true,
      ignoreFocusOut: true,
    }, token);
    if (password === undefined) {
      throw new AuthenticationError('Password is required');
    }
    return password;
  }

  /** @param password the password the server has just refused, if it was sent one */
  private async classifyError(error: unknown, password: string | undefined): Promise<AuthenticationError | FTPError> {
    if (error instanceof AuthenticationError) {
      return error; // no password entered: nothing was sent to the server
    }
    const e = error as Error & { code?: number };
    const message = e?.message || String(error);
    if (isLoginRefused(e?.code, message, password !== undefined)) {
      // Drop only the password the server just rejected, so the next connect asks for it again.
      const removed = password !== undefined && !this.keepSavedPassword &&
        await CredentialService.getInstance().forgetRejectedPassword(this.id, password, this._credential?.id);
      infoLog('ftp-connect', 'login-rejected', { connectionId: this.id, savedPasswordRemoved: removed });
      return new AuthenticationError(
        `FTP authentication failed: ${message.replace(/\.$/, '')}.` +
        (removed ? ` The saved password for ${this.host.username}@${this.host.host} was removed; connect again to enter a new one.` : ''),
        e
      );
    }
    return new FTPError(`FTP connection error: ${message}`, e);
  }

  /**
   * Surface an unexpected control-socket close as a Disconnected state so the
   * ConnectionManager's existing reconnect logic can react. Best-effort.
   */
  private attachCloseHandler(client: FtpRawClient): void {
    try {
      const socket = client.ftp.socket;
      socket.once('close', () => {
        if (this.state === ConnectionState.Connected && !this._closing) {
          infoLog('ftp-connect', 'socket-close-unexpected', { connectionId: this.id });
          this.setState(ConnectionState.Disconnected);
        }
      });
    } catch {
      // socket not available — ignore
    }
  }
}

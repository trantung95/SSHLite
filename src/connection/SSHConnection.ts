import { AuthenticationType, AuthHandlerMiddleware, Client, ClientChannel, createAgent, SFTPWrapper, utils as ssh2Utils } from 'ssh2';
import * as fs from 'fs';
import * as net from 'net';
import type { Duplex } from 'stream';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
  ISSHConnection,
  IConnectionCapabilities,
  IHostConfig,
  IRemoteFile,
  ConnectionState,
  AbortedError,
  AuthenticationError,
  ConnectionError,
  SFTPError,
  SSHError,
  PortForwardDirection,
} from '../types';
import { PortForwards } from './portForwards';
import { isPortInUse } from './windowsChannel';
import { expandPath } from '../utils/helpers';
import { ByteReader, readLastLines, readLineRange } from '../utils/remoteLines';
import { deleteOnWindows, moveOnWindows } from '../services/windowsFiles';
import { windowsPathProblem } from '../utils/windowsServer';
import { findSearchMatch, type SearchMatchOptions, withinTime } from '../utils/searchMatch';
import { buildHostId, buildServerKey, describeRoute } from '../utils/hostId';
import { isPrivateKeyEncrypted, keyForSsh2, opensPrivateKey, parsePrivateKey } from './keyEncryption';
import { checkKnownHosts, keyType, knownHostsPath, preferKeyTypes, preferListedKeys } from './knownHostsFile';
import { prepareRoute, type Route, type RouteOptions } from './route';
import { isRouteError } from './routeErrors';
import { sftpSave, sftpUpload, sudoUpload, type UploadOptions, type UploadSource } from './sftpUpload';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { modeText, octalText } from '../utils/fileMode';
import { askInTurn, askLoginInput } from '../utils/loginQuestions';
import {
  RemoteSearchTools,
  LEGACY_TOOLS,
  SearchTool,
  ContentSearchOpts,
  FilenameSearchOpts,
  BuiltSearchCommand,
  buildContentSearchCommand,
  buildFilenameSearchCommand,
  buildLocateCommand,
  buildToolProbeCommand,
  buildIndexStalenessCommand,
  parseToolProbeOutput,
  toolsForRoot,
  shouldFallbackToLegacy,
  describeStrategy,
  validateMaxResults,
  createPathFilter,
  createNameMatcher,
  parseSearchStderr,
  endWithInput,
  FILES_READ,
} from './searchCommandBuilder';
import { outputAfterMarker, quoteForAnyShell, shCommand, shCommandWithMarker, withMarker } from '../utils/remoteShell';
import { ChannelSemaphore } from '../services/ChannelSemaphore';
import { searchWindowsServer, type WindowsSearchOptions, type WindowsSearchOutcome } from './windowsSearch';

/** The marker of shCommandWithMarker() on stderr too, where a login script can complain about its own commands. */
const MARK_STDERR = 'echo SSHLITE_OUTPUT_START >&2; ';

/** A search ends when a silent server did not answer during so many checks */
const SILENCE_CHECK_MS = 5000;
const SILENT_CHECKS = 6;
/** What ssh2 has no public way for */
interface SshClientParts {
  _sock?: Partial<NodeJS.EventEmitter> & { bytesRead?: number; writable?: boolean };
  _callbacks?: Array<() => void>;
  _protocol?: { ping?: () => void };
}

// Shared output channel for SSH command logging
let sshOutputChannel: vscode.OutputChannel | null = null;

function getOutputChannel(): vscode.OutputChannel {
  if (!sshOutputChannel) {
    sshOutputChannel = vscode.window.createOutputChannel('SSH Lite Commands');
  }
  return sshOutputChannel;
}

function logSSHCommand(host: string, command: string): void {
  const timestamp = new Date().toISOString();
  // Log the FULL command for debugging - no truncation
  getOutputChannel().appendLine(`[${timestamp}] [SSH ${host}] $ ${command}`);
}

function logSFTPOperation(host: string, operation: string, path: string, detail?: string): void {
  const timestamp = new Date().toISOString();
  const detailStr = detail ? ` (${detail})` : '';
  getOutputChannel().appendLine(`[${timestamp}] [SFTP ${host}] ${operation}: ${path}${detailStr}`);
}

// Known hosts storage key
const KNOWN_HOSTS_KEY = 'sshLite.knownHosts';
/**
 * "<fingerprint> <key type>" for each of the known hosts. A map of its own because older versions
 * read the other one; with the fingerprint, because they change that one without this one.
 */
const KNOWN_HOST_TYPES_KEY = 'sshLite.knownHostKeyTypes';

// Global state for known hosts (set by extension on activation)
let globalState: vscode.Memento | null = null;

/**
 * Set the global state for known hosts storage
 * Called by extension.ts on activation
 */
export function setGlobalState(state: vscode.Memento): void {
  globalState = state;
}

/**
 * Get known hosts from storage
 */
function getKnownHosts(): Record<string, string> {
  if (!globalState) return {};
  return globalState.get<Record<string, string>>(KNOWN_HOSTS_KEY, {});
}

/** Type of the key whose fingerprint is stored for a server. Undefined when an older version stored it. */
function storedKeyType(server: string): string | undefined {
  const entry: unknown = globalState?.get<Record<string, unknown>>(KNOWN_HOST_TYPES_KEY, {})[server];
  const [fingerprint, type] = typeof entry === 'string' ? entry.split(' ') : [];
  return type && fingerprint === getKnownHosts()[server] ? type : undefined;
}

/** Store the key of a server: its fingerprint, and its type to ask for next time. */
async function saveKnownHost(server: string, key: Buffer): Promise<void> {
  if (!globalState) return;
  const fingerprint = getHostKeyFingerprint(key);
  const types = globalState.get<Record<string, unknown>>(KNOWN_HOST_TYPES_KEY, {});
  await globalState.update(KNOWN_HOST_TYPES_KEY, { ...types, [server]: `${fingerprint} ${keyType(key)}` });
  const knownHosts = getKnownHosts();
  if (knownHosts[server] !== fingerprint) {
    knownHosts[server] = fingerprint;
    await globalState.update(KNOWN_HOSTS_KEY, knownHosts);
  }
}

/**
 * Generate host key fingerprint (SHA256)
 */
function getHostKeyFingerprint(key: Buffer): string {
  return crypto.createHash('sha256').update(key).digest('base64');
}

/**
 * Verify host key and prompt user if needed
 * Returns true if connection should proceed, false otherwise
 */
async function verifyHostKey(
  server: IHostConfig,
  hostKey: Buffer
): Promise<boolean> {
  const hostIdentifier = buildServerKey(server);
  const host = [server.host, describeRoute(server)].filter(Boolean).join(' ');
  const fingerprint = getHostKeyFingerprint(hostKey);
  const knownHosts = getKnownHosts();

  const listed = checkKnownHosts(server.host, server.port, hostKey, server.knownHostsFiles);
  diagLog('ssh-connect', 'known-hosts', { server: hostIdentifier, result: listed.kind, stored: !!knownHosts[hostIdentifier] });
  if (listed.kind === 'revoked') {
    throw new ConnectionError(
      `The host key of ${host} is marked as revoked in ${listed.file} (line ${listed.line}). SSH Lite does not connect to it.`);
  }

  if (knownHosts[hostIdentifier] === fingerprint) {
    // Known host, fingerprint matches
    if (!storedKeyType(hostIdentifier)) {
      // The server is the right one, also when its key type cannot be written down
      await saveKnownHost(hostIdentifier, hostKey).catch((error: Error) =>
        infoLog('ssh-connect', 'key-type-not-stored', { server: hostIdentifier, message: error.message }));
    }
    return true;
  }
  // Another stored key still leads to the warning: known_hosts does not know which jump host leads to an address
  if (listed.kind === 'match' && !knownHosts[hostIdentifier]) {
    await saveKnownHost(hostIdentifier, hostKey);
    return true;
  }
  const storedFingerprint = knownHosts[hostIdentifier]
    ?? (listed.kind === 'changed' ? getHostKeyFingerprint(listed.listed) : undefined);

  if (storedFingerprint) {
    // WARNING: Host key has changed!
    const choice = await vscode.window.showWarningMessage(
      `⚠️ WARNING: HOST KEY CHANGED for ${host}!\n\n` +
      `This could indicate a man-in-the-middle attack or server reconfiguration.\n\n` +
      `Old fingerprint: SHA256:${storedFingerprint.substring(0, 16)}...\n` +
      `New fingerprint: SHA256:${fingerprint.substring(0, 16)}...`,
      { modal: true },
      'Accept New Key',
      'Reject'
    );

    if (choice === 'Accept New Key') {
      await saveKnownHost(hostIdentifier, hostKey);
      return true;
    }
    return false;
  }

  const notes: string[] = [];
  if (listed.kind === 'unknown') {
    const fileName = (file: string): string => file === knownHostsPath() ? 'Your known_hosts file' : `The file ${file}`;
    for (const file of new Set(listed.others.map((o) => o.file))) {
      const others = listed.others.filter((o) => o.file === file).map((o) => `${o.type} SHA256:${getHostKeyFingerprint(o.key)}`);
      notes.push(`${fileName(file)} knows this server by another key (${others.join(', ')}).`);
    }
    if (listed.vouched) {
      notes.push(`${fileName(listed.vouched)} lists this key for this server. `
        + 'Another user of this computer may be able to change that file, so SSH Lite asks once.');
    }
    if (listed.authority) {
      notes.push(`${fileName(listed.authority)} trusts this server through a certificate authority. `
        + 'SSH Lite cannot check host certificates, so compare the fingerprint yourself.');
    }
    for (const { file, message } of listed.unreadable) {
      notes.push(`${fileName(file)} could not be read, so this server was not looked up in it (${message}).`);
    }
  }

  // New host - ask user to verify
  const choice = await vscode.window.showInformationMessage(
    `The authenticity of host '${host}' can't be established.\n\n` +
    `Fingerprint: SHA256:${fingerprint}\n\n` +
    notes.map((note) => `${note}\n\n`).join('') +
    `Are you sure you want to continue connecting?`,
    { modal: true },
    'Yes, Connect',
    'No'
  );

  if (choice === 'Yes, Connect') {
    await saveKnownHost(hostIdentifier, hostKey);
    return true;
  }
  return false;
}

/** How long a closed connection may take to say goodbye before its socket is destroyed. */
const CLOSE_GRACE_MS = 2000;

const DEFAULT_KEY_PATHS = ['~/.ssh/id_rsa', '~/.ssh/id_ed25519', '~/.ssh/id_ecdsa'];
const WINDOWS_PIPES = '\\\\.\\pipe\\';
const WINDOWS_AGENT_PIPE = 'openssh-ssh-agent';

/** Address of the running SSH agent: SSH_AUTH_SOCK, or the pipe of the Windows OpenSSH agent if it is there. */
function findAgent(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) {
    return process.env.SSH_AUTH_SOCK;
  }
  if (process.platform === 'win32') {
    try {
      // Listing the pipes does not connect to the agent; existsSync() on the pipe would.
      if (fs.readdirSync(WINDOWS_PIPES).includes(WINDOWS_AGENT_PIPE)) {
        return WINDOWS_PIPES + WINDOWS_AGENT_PIPE;
      }
    } catch (err) {
      diagLog('ssh-connect', 'agent-lookup-failed', { errorMessage: (err as Error).message });
    }
  }
  return undefined;
}

/** A key at one of the default locations, or one of several keys of a host. */
interface DefaultKey {
  path: string;
  data: Buffer;
  encrypted: boolean;
  passphrase?: string;
}

/** The keys ssh2 can use. A damaged key or an unknown format must not stop the other login methods. */
function readKeys(paths: readonly string[]): DefaultKey[] {
  const keys: DefaultKey[] = [];
  for (const path of paths) {
    const file = expandPath(path);
    if (!fs.existsSync(file)) { continue; }
    try {
      const data = fs.readFileSync(file);
      const encrypted = isPrivateKeyEncrypted(data);
      const parsed = encrypted ? undefined : parsePrivateKey(data);
      if (parsed instanceof Error) { throw parsed; }
      keys.push({ path, data, encrypted });
    } catch (err) {
      infoLog('ssh-connect', 'key-skipped', { path, errorMessage: (err as Error).message });
    }
  }
  return keys;
}

const readDefaultKeys = (): DefaultKey[] => readKeys(DEFAULT_KEY_PATHS);

/** True when the SSH agent holds the key with this public key file. */
function agentHolds(agent: string, publicKeyFile: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const wanted = ssh2Utils.parseKey(fs.readFileSync(publicKeyFile));
      if (wanted instanceof Error) {
        resolve(false);
        return;
      }
      createAgent(agent).getIdentities((err, keys) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        resolve(!err && !!keys?.some((k: any) => wanted.getPublicSSH().equals(k.getPublicSSH())));
      });
    } catch {
      resolve(false); // no public key file: we cannot tell
    }
  });
}

/** True when a login can be tried without asking anything: an SSH agent, or a default key without a passphrase. */
export function hasAgentOrDefaultKey(): boolean {
  return !!findAgent() || readDefaultKeys().some((k) => !k.encrypted);
}

/** "Password" in the languages servers use (the translations of Linux-PAM). */
const PASSWORD_WORDS = new RegExp([
  'passw', 'passord', 'kennwort', 'parola?\\b', 'parole', 'parool', 'mot de passe', 'contrase', 'senha', 'palavra', 'wachtwoord', 'has[lł]o', 'heslo',
  'lösenord', 'adgangskode', 'salasana', 'jelsz', 'lozink', 'geslo', 'slapta', 'pasahitza', 'sandi', 'mật khẩu', 'пароль', 'парола',
  'лозинк', 'κωδικός πρόσβασης', '密码', '密碼', 'パスワード', '암호', '비밀번호', 'รหัสผ่าน', 'كلمة', 'סיסמ', 'पासवर्ड',
].join('|'), 'i');
const NOT_THE_PASSWORD = /one.?time|\b(otp|totp|token|passcode|pin|new)\b|\b(code|verif)/i;

/**
 * True when a question asks for the account password, not for a one-time code or a new password.
 * User and host names in it say nothing: "Password for vscode@box:".
 */
function isPasswordPrompt(prompt: string, names: string[]): boolean {
  let text = prompt.replace(/\S+@\S+/g, ' ');
  for (const name of names) {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'giu'), ' ');
  }
  return PASSWORD_WORDS.test(text) && !NOT_THE_PASSWORD.test(text);
}

/** The server ended the login because too many keys or passwords were tried (MaxAuthTries). */
function isTooManyFailures(error: Error & { code?: unknown }): boolean {
  return error.code === 14 || /too many authentication failures/i.test(error.message);
}

/** What happened during a login; decides what to save, to forget or to try again. */
interface LoginProgress {
  /** The server was given the saved password, and it takes passwords. */
  passwordSent: boolean;
  /** The user was asked for the password of the account. */
  passwordAsked: boolean;
  /** The user answered a question of the server: the saved password may be right and the answer wrong. */
  userAnswered: boolean;
  /** Password typed for an account without a saved one, kept only if the login succeeds. */
  typedPassword?: string;
  /** The server accepted a key and wants more: a password alone would not log in next time. */
  keyAccepted: boolean;
}

/**
 * Server capabilities detected on connection
 */
export interface ServerCapabilities {
  os: 'linux' | 'darwin' | 'windows' | 'unknown';
  hasInotifywait: boolean;  // Linux file watcher
  hasFswatch: boolean;      // macOS/BSD file watcher
  watchMethod: 'inotifywait' | 'fswatch' | 'poll';
}

/** One row of a search result (content match or filename hit), optionally stat-enriched. */
export interface SearchResultRow {
  path: string;
  line?: number;
  match?: string;
  /** `match` is a part of a very long line: text is left out before or after it. */
  cutStart?: true;
  cutEnd?: true;
  size?: number;
  modified?: Date;
  permissions?: string;
}

/** File types in a Unix mode: pipe, character device, block device, socket. */
const SPECIAL_FILES = new Set([0o010000, 0o020000, 0o060000, 0o140000]);
const neverRead = (remotePath: string): string => `${remotePath} is a device, pipe or socket. Reading one may never end.`;

const FILES_READ_LINES = new RegExp(`${FILES_READ} (\\d+)\\n`, 'g');

/** By path, then by line. */
function sortRows(rows: SearchResultRow[]): SearchResultRow[] {
  return rows.sort((a, b) => {
    const pathCompare = a.path.localeCompare(b.path);
    if (pathCompare !== 0) return pathCompare;
    if (a.line !== undefined && b.line !== undefined) {
      return a.line - b.line;
    }
    return 0;
  });
}

const LONG_LINE = 1000;
const TEXT_AROUND_MATCH = 500;
/** Bytes: the rest of a longer line is left out. A string cannot hold more than 512 MB. */
const MOST_OF_A_LINE = 64 * 1024 * 1024;

/**
 * Leave only the text around the first match in the row of a very long line. A minified file or a
 * data file can have a line of many megabytes, which nobody can read and a page cannot show.
 * `budget` is what all rows of one search may spend on looking for the match: a slow expression
 * must not stop the editor for every row again. Without a match the start of the line is shown.
 */
function cutLongText(row: SearchResultRow, query: string, options: SearchMatchOptions, budget: { ms: number }): void {
  const text = row.match;
  if (text === undefined || text.length <= LONG_LINE) return;
  const started = performance.now();
  // In parts that overlap: an expression can need very long for megabytes at once
  const part = 4000;
  const found = budget.ms > 0 && withinTime(Math.min(50, budget.ms), () => {
    for (let at = 0; at < text.length; at += part - LONG_LINE) {
      const match = findSearchMatch(text.slice(at, at + part), query, options);
      // ^ and $ also match at the edges of a part
      if (match && (at === 0 || match.start > 0) && (match.end < part || at + part >= text.length)) return at + match.start;
    }
    return 0; // also right for an expression that matches from the start of the line, as .*foo
  }) || 0;
  budget.ms -= performance.now() - started;
  const half = (at: number) => /[\udc00-\udfff]/.test(text[at] ?? ''); // do not cut through an emoji
  let start = Math.max(0, Math.min(found - 100, text.length - TEXT_AROUND_MATCH));
  if (half(start)) start--;
  let end = Math.min(text.length, start + TEXT_AROUND_MATCH);
  if (half(end)) end++;
  // A slice would keep the whole line in memory
  row.match = Buffer.from(text.slice(start, end)).toString();
  if (start > 0) row.cutStart = true;
  if (end < text.length) row.cutEnd = true;
}

/** How searchFiles() searches, and who hears of it meanwhile */
export interface SearchFilesOptions {
  searchContent?: boolean; // Search file contents (grep) vs filenames (find)
  wholeName?: boolean; // Filenames only: the pattern is the whole name (with * and ?), not a part of it
  caseSensitive?: boolean;
  regex?: boolean; // Use regex matching (default: false = literal string matching)
  wholeWord?: boolean; // As in VS Code: a letter or digit at an end of the pattern must be at the edge of a word
  filePattern?: string; // File glob pattern (e.g., *.ts) — comma-separated for multiple
  excludePattern?: string; // Exclude pattern (e.g., node_modules, *.test.ts)
  maxResults?: number;
  signal?: AbortSignal; // Abort signal to cancel the search
  findType?: 'f' | 'd' | 'both'; // For find: files, directories, or both (default: 'f')
  nativeTools?: 'auto' | 'off'; // Use rg/fd/etc when detected ('auto') or never ('off', default)
  patternRoot?: string; // The folder that patterns with a path start at, when searchPath is a folder below it
  // Told what could not be searched: start folders that do not exist, unreadable files and
  // folders; `failed` says why a tool stopped halfway, so rows can be missing
  onSkipped?: (skipped: { missing: string[]; unreadable: string[]; failed?: string }) => void;
  workers?: number; // Processes or threads on the server that read files, 1 to 10; a tool that cannot share the work uses one
  // Gets the rows while the search runs, each once and without file details. The returned
  // promise still gives them all, in the same order; without onResults they are sorted.
  onResults?: (rows: SearchResultRow[]) => void;
  onProgress?: (filesRead: number) => void; // How many files were read so far, when the server can tell
  onLimit?: () => void; // There are more rows than maxResults
}

interface IndexSearchOptions {
  caseSensitive?: boolean; filePattern?: string; excludePattern?: string; maxResults?: number; signal?: AbortSignal;
}
type IndexSearchResult = { results: SearchResultRow[]; dbMTimeMs: number | null; tool: 'plocate' | 'locate' };

/** Hands over the rows of a running search: the first at once, the next at most ten times a second. */
class LiveRows {
  /** Rows were handed over, so the same search must not run a second time. */
  used = false;
  private _waiting: SearchResultRow[] = [];
  private _timer?: NodeJS.Timeout;
  private _last = 0;

  constructor(private readonly _onRows: (rows: SearchResultRow[]) => void, private readonly _signal?: AbortSignal) {}

  add(row: SearchResultRow): void {
    this._waiting.push(row);
    this._timer ??= setTimeout(() => this.flush(), Math.max(0, this._last + 100 - Date.now()));
  }

  flush(): void {
    const rows = this._waiting;
    this.drop();
    if (rows.length === 0 || this._signal?.aborted) return;
    this.used = true;
    this._last = Date.now();
    this._onRows(rows);
  }

  drop(): void {
    clearTimeout(this._timer);
    this._timer = undefined;
    this._waiting = [];
  }
}

/**
 * SSH Connection implementation using ssh2 library
 */
export class SSHConnection implements ISSHConnection {
  /**
   * Global counter of `readFile`-class operations across all SSHConnection
   * instances. Bumped at the start of `readFile`, `readFileChunked`, and
   * `readFileTail`. Used by the `backgroundIdle` chaos invariant to detect
   * runaway background reads (e.g. a poll-based file watcher re-downloading
   * an unchanged file every 1 s — the click-during-search regression).
   * Reading is cheap and the bump is a single integer add — production-safe.
   */
  public static chaosReadFileCount = 0;

  /** Search results are shown without size and date when the server does not send those in time. */
  private static DETAILS_TIME_LIMIT_MS = 5000;

  /**
   * Same counter, for this connection only. The `backgroundIdle` invariant must
   * use this one: chaos runs sessions on several servers at once, so the global
   * counter also counted the reads of servers whose chains were still running
   * and reported false "background read" leaks (0 of 134 single-server sessions
   * violated, 27 of 63 multi-server sessions did).
   */
  public chaosReadFileCount = 0;

  public readonly id: string;
  public state: ConnectionState = ConnectionState.Disconnected;
  private _client: Client | null = null;
  private _sftp: SFTPWrapper | null = null;
  /** Port forwards of the current login; made with the first one. */
  private _forwards: PortForwards | null = null;
  private _credential: SavedCredential | undefined;
  private readonly _isJumpHost: boolean;
  /** Jump host or proxy in use, null for a direct connection. */
  private _route: Route | null = null;
  private _capabilities: ServerCapabilities | null = null;
  private _isWindowsServer = false;
  /** Each search there is a PowerShell of its own and holds a channel; a server allows 10 by default. */
  private readonly _windowsSearches = new ChannelSemaphore(4, 'windows-search');
  private _activeWatchers: Map<string, ClientChannel> = new Map(); // remotePath -> watcher channel

  /** Set for a background reconnect: a rejected login must not remove the saved password. */
  public keepSavedPassword = false;
  /** Ends the login in progress; null when there is none. */
  private _cancelConnect: (() => void) | null = null;
  /** Cancelled when the login that asks them has ended. */
  private _questions: vscode.CancellationTokenSource | null = null;

  // Sudo mode state — scoped to this connection only, cleared on disconnect
  private _sudoMode: boolean = false;
  private _sudoPassword: string | null = null;
  /** This server has answered a question of _whileAnswering() */
  private _answersPings = false;

  private readonly _onStateChange = new vscode.EventEmitter<ConnectionState>();
  public readonly onStateChange = this._onStateChange.event;

  // Event emitter for file changes detected by watchers
  private readonly _onFileChange = new vscode.EventEmitter<{ remotePath: string; event: 'modify' | 'delete' | 'create' }>();
  public readonly onFileChange = this._onFileChange.event;

  /**
   * @param options.isJumpHost it only passes on connections, no command runs on it
   */
  constructor(public readonly host: IHostConfig, credential?: SavedCredential, options: { isJumpHost?: boolean } = {}) {
    this.id = buildHostId(host);
    this._credential = credential;
    this._isJumpHost = options.isJumpHost === true;
  }

  /** Server OS / watch-method capabilities (SSH-specific, detected after connect). */
  get serverCapabilities(): ServerCapabilities | null {
    return this._capabilities;
  }

  /**
   * Whether the server is OpenSSH for Windows. It says so in the first line it sends, so this
   * is known from the login on and costs no command.
   */
  get isWindowsServer(): boolean {
    return this._isWindowsServer;
  }

  /** Protocol capabilities — an SSH connection supports the full feature set, except sudo on Windows. */
  get capabilities(): IConnectionCapabilities {
    return {
      type: 'ssh',
      supportsExec: true,
      supportsShell: true,
      supportsPortForward: true,
      supportsNativeWatch: !this._isWindowsServer,
      supportsSearch: true,
      supportsServerBackup: true,
      supportsSudo: !this._isWindowsServer,
    };
  }

  get client(): Client | null {
    return this._client;
  }

  /**
   * Resolve the connection's home directory as an absolute path.
   * Protocol-agnostic entry point (IConnection) — replaces scattered `echo ~` calls.
   */
  async resolveHomePath(): Promise<string> {
    if (this._isWindowsServer) {
      const sftp = await this.getSFTP();
      return new Promise((resolve, reject) => {
        sftp.realpath('.', (err, home) => (err ? reject(new SFTPError(`Failed to find the home folder: ${err.message}`, err)) : resolve(home)));
      });
    }
    const output = await this.exec(shCommandWithMarker('echo ~'));
    const home = (outputAfterMarker(output) ?? output).trim(); // a login script can print text before it
    if (home) return home;
    // Fallback only when the shell could not expand ~. Never build `/home/`
    // (the shared parent of all home dirs) from an empty username.
    return this.host.username ? `/home/${this.host.username}` : '/';
  }

  /** Whether sudo mode is active for this connection */
  get sudoMode(): boolean {
    return this._sudoMode;
  }

  /** The cached sudo password (only accessible internally for sudo operations) */
  get sudoPassword(): string | null {
    return this._sudoPassword;
  }

  /** Enable sudo mode — all CommandGuard operations will route through sudo */
  enableSudoMode(password: string): void {
    this._sudoMode = true;
    this._sudoPassword = password;
  }

  /** Disable sudo mode — operations revert to normal SFTP */
  disableSudoMode(): void {
    this._sudoMode = false;
    this._sudoPassword = null;
  }

  /**
   * Get the credential used for this connection
   */
  get credential(): SavedCredential | undefined {
    return this._credential;
  }

  /**
   * Connect to the SSH host
   */
  async connect(): Promise<void> {
    if (this.state === ConnectionState.Connected) {
      return;
    }

    // Validate host config before attempting connection
    const hostInfo = `host=${this.host.host}, port=${this.host.port}, username=${this.host.username}, name=${this.host.name}, source=${this.host.source}`;
    getOutputChannel().appendLine(`[${new Date().toISOString()}] [CONNECT] Attempting connection: ${hostInfo}`);

    if (!this.host.username || this.host.username.trim() === '') {
      const msg = `Invalid host configuration: username is missing or empty. Host config: ${hostInfo}`;
      getOutputChannel().appendLine(`[${new Date().toISOString()}] [CONNECT] FAILED: ${msg}`);
      throw new ConnectionError(msg);
    }
    if (!this.host.host || this.host.host.trim() === '') {
      const msg = `Invalid host configuration: hostname is missing or empty. Host config: ${hostInfo}`;
      getOutputChannel().appendLine(`[${new Date().toISOString()}] [CONNECT] FAILED: ${msg}`);
      throw new ConnectionError(msg);
    }

    this.setState(ConnectionState.Connecting);
    const account = this._credential;
    try {
      await this.attemptLogin();
    } finally {
      this._credential ??= account; // buildAuthConfig may have set it aside
    }
  }

  /**
   * One login to the server.
   * @param untriedKeys set for the second attempt, after the keys used up the tries the server
   *   allows: only these keys and the password are tried then
   */
  private async attemptLogin(untriedKeys?: DefaultKey[]): Promise<void> {
    // The handlers below use this constant: once disconnect() or a newer attempt has replaced
    // this._client, late events of this client must not change anything.
    const client = new Client();
    this._client = client;

    const config = vscode.workspace.getConfiguration('sshLite');
    const timeout = config.get<number>('connectionTimeout', 10000);
    const keepaliveInterval = config.get<number>('keepaliveInterval', 30000);
    const connectStart = Date.now();

    infoLog('ssh-connect', 'begin', {
      connectionId: this.id,
      host: this.host.host,
      port: this.host.port,
      username: this.host.username,
      hostName: this.host.name,
      source: this.host.source,
      readyTimeoutMs: timeout,
      keepaliveIntervalMs: keepaliveInterval,
      hasCredential: !!this._credential,
      credentialType: this._credential?.type,
    });

    let authConfig: Record<string, unknown> = {};
    let sock: Duplex | undefined;
    const moreKeys: DefaultKey[] = untriedKeys ?? [];
    const progress: LoginProgress = { passwordSent: false, passwordAsked: false, userAnswered: false, keyAccepted: false };
    // Closes the open question once the login has ended, so that its answer is not awaited in vain
    const questions = new vscode.CancellationTokenSource();
    this._questions = questions;

    // The time limit is for the server. It stands still while a question to the user is open.
    let remaining = timeout;
    let startedAt = 0;
    let timer: NodeJS.Timeout | undefined;
    let onTimeout = (): void => undefined;
    const startTimer = (): void => {
      startedAt = Date.now();
      timer = setTimeout(() => onTimeout(), remaining);
    };
    const stopTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, remaining - (Date.now() - startedAt));
      }
    };
    const whileAsking = async <T>(ask: () => Thenable<T>): Promise<T> => {
      stopTimer();
      try {
        return await ask();
      } finally {
        if (this._client === client) { startTimer(); }
      }
    };

    try {
      // First the way to the server, so that its questions come in the order of the connections
      this._route ??= await this.prepareRoute(client, { token: questions.token, background: this.keepSavedPassword, timeoutMs: timeout });
      authConfig = untriedKeys ? { tryKeyboard: true } : await this.buildAuthConfig(moreKeys);
      if (this._client !== client) {
        throw new ConnectionError('Disconnected while connecting');
      }
      sock = await this._route?.open();
      if (this._client !== client) {
        sock?.destroy();
        throw new ConnectionError('Disconnected while connecting');
      }
      const advertisedAuth = Object.keys(authConfig).filter(k => k !== 'passphrase');
      infoLog('ssh-connect', 'auth-methods', {
        connectionId: this.id,
        methods: advertisedAuth,
        privateKeyBytes: typeof authConfig.privateKey === 'object' && authConfig.privateKey instanceof Buffer ? authConfig.privateKey.length : undefined,
        agent: !!authConfig.agent,
        tryKeyboard: !!authConfig.tryKeyboard,
      });

      await new Promise<void>((resolve, reject) => {
        onTimeout = () => {
          infoLog('ssh-connect', 'ready-timeout', {
            connectionId: this.id,
            timeoutMs: timeout,
            elapsedMs: Date.now() - connectStart,
          });
          reject(new ConnectionError(`Connection timeout after ${timeout}ms`));
        };
        startTimer();
        const cancel = (): void => reject(this.cancelledError());
        this._cancelConnect = cancel;

        client.on('ready', () => {
          infoLog('ssh-connect', 'ready', {
            connectionId: this.id,
            elapsedMs: Date.now() - connectStart,
          });
          resolve();
        });

        // ssh2 fires 'handshake' with negotiated cipher/kex/server algorithms — gold for diagnosing protocol mismatches
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).on('handshake', (negotiated: Record<string, unknown>) => {
          diagLog('ssh-connect', 'handshake', {
            connectionId: this.id,
            elapsedMs: Date.now() - connectStart,
            kex: (negotiated as { kex?: string }).kex,
            serverHostKey: (negotiated as { serverHostKey?: string }).serverHostKey,
            cs: (negotiated as { cs?: unknown }).cs,
            sc: (negotiated as { sc?: unknown }).sc,
          });
        });

        // ssh2 emits the SSH server's banner string on the 'banner' event
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).on('banner', (banner: string) => {
          infoLog('ssh-connect', 'server-banner', {
            connectionId: this.id,
            banner: banner?.replace(/\s+/g, ' ').trim(),
          });
        });

        client.on('error', (err) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const e = err as Error & { level?: string; code?: string };
          infoLog('ssh-connect', 'error', {
            connectionId: this.id,
            elapsedMs: Date.now() - connectStart,
            level: e.level,
            code: e.code,
            errorName: e.name,
            errorMessage: e.message,
          });
          getOutputChannel().appendLine(`[${new Date().toISOString()}] [CONNECT] SSH2 error for ${this.host.host}:${this.host.port}: ${err.message}`);
          if (e.level === 'agent') {
            return; // the SSH agent did not answer: ssh2 goes on with the next login method
          }
          if (isRouteError(e)) {
            reject(e);
          } else if (e.level === 'client-authentication' || isTooManyFailures(e)) {
            reject(new AuthenticationError(`Authentication failed: ${err.message}.`, err));
          } else {
            reject(new ConnectionError(`Connection error: ${err.message}`, err));
          }
        });

        client.on('close', () => {
          infoLog('ssh-connect', 'close', {
            connectionId: this.id,
            connectedFor: Date.now() - connectStart,
            current: this._client === client,
          });
          // No effect after 'ready'. Before it, nothing else reports a server that hangs up.
          reject(new ConnectionError('The server closed the connection before the login was finished'));
          if (this._client === client && this.state === ConnectionState.Connected) {
            this.handleDisconnect();
          }
        });

        // The server has closed its side. A stream of a jump host or a proxy command stays half open then,
        // and 'close' would never come.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (client as any).on('end', () => {
          diagLog('ssh-connect', 'end', { connectionId: this.id });
          this.closeClient(client);
        });

        client.on('change password', () => {
          reject(new AuthenticationError(
            `The password of ${this.host.username}@${this.host.host} has expired. Set a new one with another SSH program, then connect again.`));
        });

        // Handle keyboard-interactive authentication
        let promptRound = 0;
        client.on('keyboard-interactive', (_name, instructions, _instructionsLang, prompts, finish) => {
          diagLog('ssh-connect', 'keyboard-interactive-prompt', {
            connectionId: this.id,
            promptCount: prompts.length,
            prompts: prompts.map(p => ({ prompt: p.prompt, echo: p.echo })),
          });
          promptRound++;
          const wantsPassword = promptRound === 1 && prompts.length === 1 && !prompts[0].echo
            && isPasswordPrompt(prompts[0].prompt, [this.host.username, this.host.host]);
          if (wantsPassword && authConfig.password) {
            progress.passwordSent = true;
            finish([authConfig.password as string]);
            return;
          }
          // Anything else (a one-time code, a second factor, a new password) only the user can answer
          void whileAsking(async () => {
            const answers: string[] = [];
            for (const p of prompts) {
              const answer = await this.askLoginQuestion([instructions, p.prompt].filter(Boolean).join(' ').trim(), !p.echo);
              if (answer === undefined) { return undefined; }
              answers.push(answer);
            }
            return answers;
          }).then((answers) => {
            if (this._client !== client) { return; }
            if (!answers) {
              cancel();
              return;
            }
            progress.userAnswered = true;
            if (wantsPassword) { progress.typedPassword = answers[0]; }
            finish(answers);
          }, reject);
        });

        // Another type than the stored key has would look like a changed key. Without a stored type it was
        // the usual order that led to that key
        const server = buildServerKey(this.host);
        const algorithms = getKnownHosts()[server]
          ? preferKeyTypes([storedKeyType(server) ?? ''])
          : preferListedKeys(this.host.host, this.host.port, this.host.knownHostsFiles);
        const key = authConfig.privateKey
          ? keyForSsh2(authConfig.privateKey as Buffer, authConfig.passphrase as string | undefined)
          : undefined;
        client.connect({
          ...(algorithms ? { algorithms } : {}),
          ...(sock ? { sock } : {}),
          host: this.host.host,
          port: this.host.port,
          username: this.host.username,
          keepaliveInterval,
          readyTimeout: 0, // our own timer above: ssh2's would also run while the user is asked something
          ...authConfig,
          ...(key ? { privateKey: key.key, passphrase: key.passphrase } : {}),
          authHandler: this.loginOrder(authConfig, moreKeys, progress, {
            ask: (prompt) => whileAsking(() => this.askLoginQuestion(prompt, true)),
            isCurrent: () => this._client === client,
            cancel,
          }),
          // Host key verification for MITM protection
          hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
            diagLog('ssh-connect', 'host-key-verify', {
              connectionId: this.id,
              keyBytes: key.length,
            });
            whileAsking(() => verifyHostKey(this.host, key))
              .then((accepted) => {
                infoLog('ssh-connect', 'host-key-decision', {
                  connectionId: this.id,
                  accepted,
                });
                if (accepted) {
                  verify(true);
                } else {
                  verify(false);
                  reject(new ConnectionError('Host key verification failed - connection rejected by user'));
                }
              })
              .catch((err) => {
                infoLog('ssh-connect', 'host-key-error', {
                  connectionId: this.id,
                  errorMessage: (err as Error).message,
                });
                reject(err instanceof ConnectionError ? err : new ConnectionError('Host key verification failed'));
                verify(false);
              });
          },
        });
      }).finally(stopTimer);

      if (this._client !== client) {
        throw new ConnectionError('Disconnected while connecting');
      }
      this._isWindowsServer = /^OpenSSH_for_Windows/i.test(String((client as unknown as { _remoteVer?: unknown })._remoteVer ?? ''));
      infoLog('ssh-connect', 'server-kind', { connectionId: this.id, windows: this._isWindowsServer });
      this.setState(ConnectionState.Connected);

      if (!this._isJumpHost) {
        // Detect server capabilities in background (don't block connection)
        this.detectCapabilities().catch(() => {
          // Silently ignore capability detection errors - will fall back to poll
        });
      }

      if (progress.typedPassword && !this._credential && !progress.keyAccepted) {
        // Same as the password asked for before a login: saved for next time, but only now it is known to work
        const creds = CredentialService.getInstance();
        try {
          await creds.save(this.id, 'password', progress.typedPassword);
          // As with a password entered before the login: pinned folders are kept with this account
          this._credential = creds.listCredentials(this.id).find((c) => c.type === 'password' && c.label === 'Default');
        } catch (err) {
          infoLog('ssh-connect', 'save-password-failed', { connectionId: this.id, errorMessage: (err as Error).message });
        }
      }
    } catch (error) {
      if (this._client !== client) {
        // disconnect() was called meanwhile: it already closed the client and set the state
        infoLog('ssh-connect', 'cancelled', { connectionId: this.id });
        throw this.cancelledError();
      }
      const cause = (error as SSHError).cause as Error | undefined;
      if (!untriedKeys && !this._credential && cause && isTooManyFailures(cause)
        && (authConfig.privateKey || authConfig.agent) && !progress.passwordSent && !progress.passwordAsked) {
        infoLog('ssh-connect', 'keys-used-up-tries', { connectionId: this.id, untriedKeys: moreKeys.length });
        this.closeClient(client);
        await this.attemptLogin(moreKeys);
        return;
      }
      const routeProblem = isRouteError(error) || error instanceof AuthenticationError ? undefined : this._route?.problem?.();
      this._client = null;
      this.setState(ConnectionState.Error);
      this.closeClient(client);
      sock?.destroy(); // a key ssh2 cannot read stops it before it takes the stream
      this.releaseRoute();
      throw routeProblem ?? await this.forgetRejectedSecret(error as Error, authConfig, progress);
    } finally {
      questions.cancel();
      questions.dispose();
      this._cancelConnect = null;
    }
  }

  /** Never undefined for a server with a route: it must not be connected to directly then. */
  private async prepareRoute(client: Client, options: Omit<RouteOptions, 'newJumpHost'>): Promise<Route | null> {
    const route = await prepareRoute(this.host, {
      ...options,
      newJumpHost: (host, credential) => new SSHConnection(host, credential, { isJumpHost: true }),
    });
    if (this._client !== client) {
      route?.release();
      throw this.cancelledError();
    }
    return route ?? null;
  }

  private releaseRoute(): void {
    const route = this._route;
    this._route = null;
    route?.release();
  }

  /** The account a question is about, with the way to it unless it is direct. */
  private get accountText(): string {
    return [`${this.host.username}@${this.host.host}`, describeRoute(this.host), this._isJumpHost ? '(jump host)' : ''].filter(Boolean).join(' ');
  }

  private cancelledError(): SSHError {
    return new SSHError(`Connection to ${this.host.name} cancelled`, 'CANCELLED');
  }

  /** Ask the user something the login needs. The title says which account it is for. */
  private askLoginQuestion(prompt: string, hidden: boolean): Thenable<string | undefined> {
    return askLoginInput({
      title: `Log in to ${this.accountText}`,
      prompt,
      password: hidden,
      ignoreFocusOut: true,
    }, this._questions?.token);
  }

  /**
   * ssh2's normal order of login methods. What the user has to be asked for comes last and only
   * if the server takes it: the passphrase of a default key, then the password.
   */
  private loginOrder(authConfig: Record<string, unknown>, moreKeys: DefaultKey[], progress: LoginProgress, hooks: {
    ask: (prompt: string) => Promise<string | undefined>;
    isCurrent: () => boolean;
    cancel: () => void;
  }): AuthHandlerMiddleware {
    const username = this.host.username;
    const methods: AuthenticationType[] = ['none'];
    if (authConfig.password !== undefined) { methods.push('password'); }
    if (authConfig.privateKey) { methods.push('publickey'); }
    if (authConfig.agent) { methods.push('agent'); }
    let current: AuthenticationType | undefined;
    let keyboardTried = false;

    const tryNext = async (methodsLeft: AuthenticationType[], next: Parameters<AuthHandlerMiddleware>[2]): Promise<void> => {
      current = methods.shift();
      if (current) {
        if (current === 'password') { progress.passwordSent = methodsLeft.includes('password'); }
        next(current);
        return;
      }
      while (moreKeys.length > 0 && methodsLeft.includes('publickey')) {
        const key = moreKeys.shift() as DefaultKey;
        // A refused password is reported first; the next login asks for what is needed
        if (key.encrypted && key.passphrase === undefined && !progress.passwordSent) {
          key.passphrase = await this.askPassphrase(key, authConfig.agent as string | undefined, hooks.ask);
          if (!hooks.isCurrent()) { return; }
        }
        if (!key.encrypted || key.passphrase !== undefined) {
          current = 'publickey';
          next({ type: 'publickey', username, ...keyForSsh2(key.data, key.passphrase) });
          return;
        }
      }
      if (!this._credential && authConfig.password === undefined && !progress.passwordAsked && methodsLeft.includes('password')) {
        progress.passwordAsked = true;
        diagLog('ssh-connect', 'ask-password', { connectionId: this.id });
        const password = await hooks.ask(`Password for ${this.accountText}`);
        if (!hooks.isCurrent()) { return; }
        if (!password) {
          hooks.cancel();
          return;
        }
        progress.typedPassword = password;
        current = 'password';
        next({ type: 'password', username, password });
      } else if (!keyboardTried) {
        keyboardTried = true;
        current = 'keyboard-interactive';
        next('keyboard-interactive');
      } else {
        next(false as unknown as AuthenticationType); // ssh2: no method left
      }
    };
    return (methodsLeft, partialSuccess, next) => {
      if (partialSuccess) {
        if (current === 'password') { progress.passwordSent = false; } else { progress.keyAccepted = true; }
        // A server that wants a key first refused the password without looking at it
        if (current !== 'password' && authConfig.password !== undefined && !progress.passwordSent
          && methodsLeft?.includes('password') && !methods.includes('password')) {
          methods.unshift('password');
        }
      }
      tryNext(methodsLeft ?? [], next).catch((err) => {
        infoLog('ssh-connect', 'login-question-failed', { connectionId: this.id, errorMessage: (err as Error).message });
        hooks.cancel();
      });
    };
  }

  /**
   * The saved passphrase that opens this key. Version 1.0.7 and older kept it in the place of the
   * password: it is moved, so that it is not sent to the server as a password.
   */
  private async savedPassphrase(key: Buffer): Promise<{ value: string; savedAsPassword: boolean } | undefined> {
    const creds = CredentialService.getInstance();
    const saved = await creds.get(this.id, 'passphrase');
    if (saved && opensPrivateKey(key, saved)) { return { value: saved, savedAsPassword: false }; }
    const old = await creds.get(this.id, 'password');
    if (!old || !opensPrivateKey(key, old)) { return undefined; }
    if (!saved) {
      await creds.save(this.id, 'passphrase', old);
      await creds.forgetRejectedPassword(this.id, old);
    }
    return { value: old, savedAsPassword: true };
  }

  /**
   * Keys in the order to try them: those that open without a question first.
   * `ready` says whether the first one does.
   */
  private async readyKeysFirst(keys: DefaultKey[]): Promise<{ keys: DefaultKey[]; ready: boolean; savedAsPassword?: string }> {
    let savedAsPassword: string | undefined;
    for (const key of keys.filter((k) => k.encrypted)) {
      const saved = await this.savedPassphrase(key.data);
      key.passphrase = saved?.value;
      if (saved?.savedAsPassword) { savedAsPassword = saved.value; }
    }
    const isReady = (k: DefaultKey): boolean => !k.encrypted || k.passphrase !== undefined;
    const ready = keys.filter(isReady);
    return { keys: [...ready, ...keys.filter((k) => !isReady(k))], ready: ready.length > 0, savedAsPassword };
  }

  /**
   * True for the "Default" account without a saved password when there is a key or an agent to log in
   * with. It is left like that by savedPassphrase(), by a refused password and by "Clear saved
   * passwords", and is then no reason to ask for a password first.
   */
  private async isEmptyDefaultAccount(): Promise<boolean> {
    const account = this._credential;
    return account?.type === 'password' && account.label === 'Default'
      && (!!this.host.privateKeyPath || !!findAgent() || readDefaultKeys().length > 0)
      && !await CredentialService.getInstance().getCredentialSecret(this.id, account.id);
  }

  /** The passphrase of a default key, saved once it opens the key. Undefined: go on without this key. */
  private async askPassphrase(
    key: DefaultKey, agent: string | undefined, ask: (prompt: string) => Promise<string | undefined>
  ): Promise<string | undefined> {
    if (agent && await agentHolds(agent, `${expandPath(key.path)}.pub`)) {
      return undefined; // the server has refused this key already
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const passphrase = await ask(`${attempt === 0 ? '' : 'Wrong passphrase. '}Passphrase for ${key.path}`);
      if (!passphrase) { return undefined; }
      if (opensPrivateKey(key.data, passphrase)) {
        await CredentialService.getInstance().save(this.id, 'passphrase', passphrase);
        return passphrase;
      }
    }
    return undefined;
  }

  /**
   * After a failed login: forget only the secret that was wrong, so the next connect asks for
   * it again. The account, its pinned folders and its other secrets are never touched.
   */
  private async forgetRejectedSecret(error: Error, authConfig: Record<string, unknown>, progress: LoginProgress): Promise<Error> {
    if (this.keepSavedPassword) { return error; }
    const creds = CredentialService.getInstance();
    if (!this._credential && authConfig.passphrase && error.message.startsWith('Cannot parse privateKey')) {
      infoLog('ssh-connect', 'saved-passphrase-removed', { connectionId: this.id });
      await creds.forgetPassphrase(this.id);
      return error;
    }
    // ssh2 uses the same level when a key could not sign: that says nothing about the password
    const cause = (error as SSHError).cause as (Error & { level?: string }) | undefined;
    const rejected = !!cause && ((cause.level === 'client-authentication' && !/\bsigning\b/.test(cause.message)) || isTooManyFailures(cause));
    if (!rejected || !progress.passwordSent || progress.userAnswered || typeof authConfig.password !== 'string') { return error; }
    const removed = await creds.forgetRejectedPassword(this.id, authConfig.password, this._credential?.id);
    infoLog('ssh-connect', 'login-rejected', { connectionId: this.id, savedPasswordRemoved: removed });
    return removed
      ? new AuthenticationError(
        `${error.message} The saved password for ${this.host.username}@${this.host.host} was removed; connect again to enter a new one.`,
        cause)
      : error;
  }

  /** End a client politely, then cut the socket: a frozen server never answers the goodbye. */
  private closeClient(client: Client): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const socket = (client as any)._sock as net.Socket | undefined;
    client.end();
    if (socket && !socket.destroyed) {
      const kill = setTimeout(() => {
        infoLog('ssh-connect', 'socket-destroyed', { connectionId: this.id });
        socket.destroy();
      }, CLOSE_GRACE_MS);
      kill.unref();
      socket.once('close', () => clearTimeout(kill));
    }
  }

  /**
   * Detect server capabilities (OS, file watcher availability)
   */
  private async detectCapabilities(): Promise<void> {
    if (this._isWindowsServer) {
      this._capabilities = { os: 'windows', hasInotifywait: false, hasFswatch: false, watchMethod: 'poll' };
      return;
    }
    try {
      // Detect OS
      const unameResult = await this.exec('uname -s 2>/dev/null || echo unknown');
      const osName = unameResult.trim().toLowerCase();

      let os: ServerCapabilities['os'] = 'unknown';
      if (osName === 'linux') os = 'linux';
      else if (osName === 'darwin') os = 'darwin';
      else if (osName.includes('mingw') || osName.includes('cygwin') || osName.includes('msys')) os = 'windows';

      // Check for inotifywait (Linux)
      const hasInotifywait = os === 'linux' &&
        (await this.exec('which inotifywait 2>/dev/null')).trim().length > 0;

      // Check for fswatch (macOS/BSD)
      const hasFswatch = (os === 'darwin' || os === 'unknown') &&
        (await this.exec('which fswatch 2>/dev/null')).trim().length > 0;

      // Determine best watch method
      let watchMethod: ServerCapabilities['watchMethod'] = 'poll';
      if (hasInotifywait) watchMethod = 'inotifywait';
      else if (hasFswatch) watchMethod = 'fswatch';

      this._capabilities = { os, hasInotifywait, hasFswatch, watchMethod };
    } catch {
      // Default to poll if detection fails
      this._capabilities = {
        os: 'unknown',
        hasInotifywait: false,
        hasFswatch: false,
        watchMethod: 'poll',
      };
    }
  }

  /**
   * Build authentication configuration
   * Uses specific credential if provided, otherwise tries multiple methods
   * @param moreKeys filled with the default keys to try after the methods in the result
   */
  private async buildAuthConfig(moreKeys: DefaultKey[] = []): Promise<Record<string, unknown>> {
    const creds = CredentialService.getInstance();
    const authMethods: Record<string, unknown> = {};

    if (await this.isEmptyDefaultAccount()) {
      infoLog('ssh-connect', 'empty-account', { connectionId: this.id });
      this._credential = undefined;
    }

    // If a specific credential was provided, use only that
    if (this._credential) {
      if (this._credential.type === 'password') {
        // Get password from credential storage
        let password = await creds.getCredentialSecret(this.id, this._credential.id);
        if (!password) {
          // Password not found: ask for it, and in the same turn whether to keep it
          const { label } = this._credential;
          const token = this._questions?.token;
          const entered = await askInTurn(async () => {
            const value = await vscode.window.showInputBox({
              prompt: `Enter password for ${label} (${this.accountText})`,
              password: true,
              ignoreFocusOut: true,
            }, token);
            const save = value && await vscode.window.showQuickPick(['Yes, remember this password', 'No, use only for this session'], {
              placeHolder: 'Save password?',
            }, token);
            return { value, save: save === 'Yes, remember this password' };
          }, token);
          password = entered?.value;
          if (!password) {
            throw this._isJumpHost ? this.cancelledError() : new AuthenticationError('Password is required');
          }
          if (entered?.save) {
            await creds.updateCredentialPassword(this.id, this._credential.id, password);
          } else {
            // Store in session only
            creds.setSessionCredential(this.id, this._credential.id, password);
          }
        }
        authMethods.password = password;
      } else if (this._credential.type === 'privateKey' && this._credential.privateKeyPath) {
        // Use private key from credential
        const keyPath = expandPath(this._credential.privateKeyPath);
        const otherKeys = this.host.privateKeyPaths?.map(expandPath) ?? [];
        if (otherKeys.includes(keyPath)) {
          moreKeys.push(...(await this.readyKeysFirst(readKeys(otherKeys.filter((k) => k !== keyPath)))).keys);
        }
        if (fs.existsSync(keyPath)) {
          authMethods.privateKey = fs.readFileSync(keyPath);
          // Get passphrase if stored
          const passphrase = await creds.getCredentialSecret(this.id, this._credential.id);
          if (passphrase) {
            authMethods.passphrase = passphrase;
          }
        } else if (moreKeys.length === 0) {
          throw new AuthenticationError(`Private key not found: ${keyPath}`);
        }
      }

      // Enable keyboard-interactive as fallback
      authMethods.tryKeyboard = true;
      return authMethods;
    }

    // No specific credential - try multiple auth methods (legacy behavior)
    const agent = findAgent();
    let key: { data: Buffer; passphrase?: string } | undefined;
    let notAPassword: string | undefined; // a passphrase found in the place of the password

    // Check configured private key
    if (this.host.privateKeyPaths && this.host.privateKeyPaths.length > 1) {
      const { keys, ready, savedAsPassword } = await this.readyKeysFirst(readKeys(this.host.privateKeyPaths));
      key = ready ? keys.shift() : undefined;
      moreKeys.push(...keys);
      notAPassword = savedAsPassword;
    } else if (this.host.privateKeyPath) {
      const keyPath = expandPath(this.host.privateKeyPath);
      if (fs.existsSync(keyPath)) {
        key = { data: fs.readFileSync(keyPath) };
        if (isPrivateKeyEncrypted(key.data)) {
          const saved = await this.savedPassphrase(key.data);
          if (saved?.savedAsPassword) { notAPassword = saved.value; }
          key.passphrase = saved?.value ?? await creds.getOrPrompt(this.id, 'passphrase', `Passphrase for ${this.host.privateKeyPath}`, this._questions?.token);
        }
      }
    }

    // Without one, the keys at the default locations: those that open without a question first
    if (!key && moreKeys.length === 0) {
      const { keys, ready, savedAsPassword } = await this.readyKeysFirst(readDefaultKeys());
      key = ready ? keys.shift() : undefined;
      moreKeys.push(...keys);
      notAPassword ??= savedAsPassword;
    }

    const haveKey = !!key || moreKeys.length > 0;
    if (key) {
      authMethods.privateKey = key.data;
      if (key.passphrase) {
        authMethods.passphrase = key.passphrase;
      }
    }

    // Add SSH agent if available
    if (agent) {
      authMethods.agent = agent;
    }

    // Password handling. Only PROMPT for a password when there is no other way
    // to authenticate (no private key and no agent). When a key/agent IS
    // present we must NOT prompt — otherwise key-based auth gets hijacked by an
    // unnecessary password box on every first connect (the original UX bug).
    // We still attach a *previously saved* password silently so it can serve as
    // a genuine fallback if the key/agent is rejected, without bugging the user.
    const haveAgent = !!authMethods.agent;
    const password = haveKey || haveAgent
      ? await creds.get(this.id, 'password')
      : await creds.getOrPrompt(this.id, 'password', `Password for ${this.accountText}`, this._questions?.token);
    if (password && password !== notAPassword) {
      authMethods.password = password;
    }

    // If no auth methods available, throw error
    if (Object.keys(authMethods).length === 0 && !haveKey) {
      throw this._isJumpHost ? this.cancelledError() : new AuthenticationError('No authentication method available');
    }

    // Enable trying all auth methods
    authMethods.tryKeyboard = true;

    return authMethods;
  }

  /**
   * Handle disconnect event
   */
  private handleDisconnect(): void {
    infoLog('ssh-connect', 'handleDisconnect', {
      connectionId: this.id,
      hadSftp: !!this._sftp,
      activeWatcherCount: this._activeWatchers.size,
      portForwardCount: this._forwards?.size ?? 0,
      hadCapabilities: !!this._capabilities,
      previousState: this.state,
    });
    // Close SFTP session properly
    if (this._sftp) {
      try {
        this._sftp.end();
      } catch {
        // Ignore cleanup errors
      }
      this._sftp = null;
    }

    // Close all file watchers
    for (const [, stream] of this._activeWatchers) {
      try {
        stream.close();
      } catch {
        // Ignore cleanup errors
      }
    }
    this._activeWatchers.clear();

    this._client = null;
    this._capabilities = null;

    // Clear sudo state on disconnect
    this.disableSudoMode();

    this._forwards?.close();
    this._forwards = null;
    this.releaseRoute();
    this.setState(ConnectionState.Disconnected);
  }

  /**
   * Set connection state and emit event
   */
  private setState(state: ConnectionState): void {
    this.state = state;
    this._onStateChange.fire(state);
  }

  /**
   * Disconnect from the SSH host
   */
  async disconnect(): Promise<void> {
    infoLog('ssh-connect', 'disconnect/begin', {
      connectionId: this.id,
      hasSftp: !!this._sftp,
      portForwardCount: this._forwards?.size ?? 0,
      activeWatcherCount: this._activeWatchers.size,
      hasClient: !!this._client,
      currentState: this.state,
    });
    // Close SFTP session first
    if (this._sftp) {
      try {
        this._sftp.end();
      } catch (err) {
        diagLog('ssh-connect', 'disconnect/sftp-end-error', { connectionId: this.id, errorMessage: (err as Error).message });
      }
      this._sftp = null;
    }

    // Clear cached search-tool profile so a reconnect re-probes (the server may
    // have changed). A fresh SSHConnection is created per connect anyway; this
    // is belt-and-suspenders for any reuse path.
    this._remoteTools = null;
    this._remoteToolsPromise = null;

    // Disconnected at once for the user, whatever the server does. Later events of this client
    // are ignored because it is no longer this._client, so the state changes only once.
    const client = this._client;
    this._client = null;
    this._questions?.cancel();
    this._cancelConnect?.();
    const route = this._route;
    this._route = null;
    this.handleDisconnect();
    if (client) {
      this.closeClient(client);
    }
    route?.release(); // after the goodbye, which goes this way too
  }

  /** Serialization promise for SFTP session creation — prevents duplicate sessions from concurrent calls */
  private _sftpPromise: Promise<SFTPWrapper> | null = null;

  /**
   * Memoized remote search-tool profile (rg/fd/locate + grep flavor + OS +
   * nproc). Probed lazily on the first 'auto' search and cached for the
   * connection lifetime. A fresh SSHConnection is created on every (re)connect,
   * so this naturally resets; disconnect() also clears it defensively.
   */
  private _remoteToolsPromise: Promise<RemoteSearchTools> | null = null;
  private _remoteTools: RemoteSearchTools | null = null;

  /**
   * Probe the server's search tooling once per connection. Never throws: a probe
   * failure resolves to LEGACY_TOOLS so search proceeds on the universal path.
   */
  async getRemoteSearchTools(): Promise<RemoteSearchTools> {
    if (this._remoteTools) return this._remoteTools;
    if (this._remoteToolsPromise) return this._remoteToolsPromise;

    const t0 = Date.now();
    infoLog('search-tools', 'probe-start', { connectionId: this.id });
    this._remoteToolsPromise = (async (): Promise<RemoteSearchTools> => {
      try {
        const out = await this.exec(shCommandWithMarker(buildToolProbeCommand()));
        const tools = parseToolProbeOutput(outputAfterMarker(out) ?? out);
        tools.detectedAt = Date.now();
        tools.degraded = [];
        this._remoteTools = tools;
        infoLog('search-tools', 'probe-result', {
          connectionId: this.id,
          durationMs: Date.now() - t0,
          os: tools.os,
          nproc: tools.nproc,
          grepFlavor: tools.grepFlavor,
          xargsFlavor: tools.xargsFlavor,
          rg: !!tools.rg,
          fd: !!tools.fd,
          plocate: !!tools.plocate,
          locate: !!tools.locate,
        });
        return tools;
      } catch (err) {
        const fallback: RemoteSearchTools = { ...LEGACY_TOOLS, detectedAt: Date.now(), degraded: [] };
        this._remoteTools = fallback;
        infoLog('search-tools', 'probe-error', { connectionId: this.id, durationMs: Date.now() - t0, errorMessage: (err as Error).message });
        return fallback;
      } finally {
        this._remoteToolsPromise = null;
      }
    })();
    return this._remoteToolsPromise;
  }

  /**
   * Disable a native tool after a runtime failure so subsequent searches on this
   * connection skip it (no wasted failing-then-retrying round trip).
   */
  private _markToolDegraded(tool: SearchTool): void {
    const t = this._remoteTools;
    if (!t) return;
    if (!t.degraded) t.degraded = [];
    if (!t.degraded.includes(tool)) t.degraded.push(tool);
    if (tool === 'rg') t.rg = undefined;
    else if (tool === 'fd') t.fd = undefined;
    else if (tool === 'locate') { t.plocate = undefined; t.locate = undefined; }
    else if (tool === 'xargs-grep') t.xargsFlavor = 'other'; // no parallel greps next time
    infoLog('search-fallback', 'tool-degraded', { connectionId: this.id, tool, degraded: t.degraded });
  }

  /**
   * Get or create SFTP session.
   * Serialized: concurrent calls wait on the same creation promise.
   */
  private async getSFTP(): Promise<SFTPWrapper> {
    if (this._sftp) {
      return this._sftp;
    }

    // If another call is already creating the SFTP session, wait for it
    if (this._sftpPromise) {
      diagLog('ssh-connect', 'sftp/wait-pending', { connectionId: this.id });
      return this._sftpPromise;
    }

    if (!this._client || this.state !== ConnectionState.Connected) {
      infoLog('ssh-connect', 'sftp/not-connected', {
        connectionId: this.id,
        hasClient: !!this._client,
        state: this.state,
      });
      throw new ConnectionError('Not connected');
    }

    diagLog('ssh-connect', 'sftp/create-begin', { connectionId: this.id });
    const t0 = Date.now();
    this._sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      let attempt = 0;
      const open = (): void => {
        if (!this._client) {
          this._sftpPromise = null;
          reject(new ConnectionError('Not connected'));
          return;
        }
        this._client.sftp(opened);
      };
      const opened = (err: Error | undefined, sftp: SFTPWrapper): void => {
        // Same retry as _execChannel: a server that allows one session at a time (MaxSessions 1)
        // refuses this one while a short command, such as the check after connecting, still runs.
        if (err?.message?.includes('open failure') && attempt < 5) {
          attempt++;
          diagLog('ssh-connect', 'sftp/create-retry', { connectionId: this.id, attempt });
          setTimeout(open, 200 * Math.pow(2, attempt - 1));
          return;
        }
        this._sftpPromise = null;
        if (err) {
          infoLog('ssh-connect', 'sftp/create-failed', {
            connectionId: this.id,
            durationMs: Date.now() - t0,
            errorMessage: err.message,
          });
          reject(new SFTPError(`Failed to create SFTP session: ${err.message}`, err));
          return;
        }
        diagLog('ssh-connect', 'sftp/create-success', { connectionId: this.id, durationMs: Date.now() - t0 });
        this._sftp = sftp;
        resolve(sftp);
      };
      open();
    });

    return this._sftpPromise;
  }

  /**
   * Open an SSH exec channel with retry on "Channel open failure".
   * SSH servers limit concurrent channels (MaxSessions, often 10).
   * When many workers open channels simultaneously, excess ones get rejected.
   * Retry with exponential backoff ensures no work is lost.
   */
  private _execChannel(command: string, maxRetries = 5): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      let attempt = 0;
      const tryExec = () => {
        if (!this._client) {
          reject(new ConnectionError('Not connected'));
          return;
        }
        this._client.exec(command, (err, stream) => {
          if (err) {
            if (err.message?.includes('open failure') && attempt < maxRetries) {
              attempt++;
              const delay = 200 * Math.pow(2, attempt - 1); // 200, 400, 800, 1600, 3200ms
              setTimeout(tryExec, delay);
              return;
            }
            reject(err);
            return;
          }
          resolve(stream);
        });
      };
      tryExec();
    });
  }

  /**
   * Execute a command on the remote host
   */
  async exec(command: string): Promise<string> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }

    // Log the command being executed
    logSSHCommand(this.host.name, command);

    let stream: ClientChannel;
    try {
      stream = await this._execChannel(command);
    } catch (err) {
      throw new SFTPError(`Failed to execute command: ${(err as Error).message}`, err as Error);
    }

    return new Promise((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      stream.on('data', (data: Buffer) => {
        stdoutChunks.push(data);
      });

      stream.stderr.on('data', (data: Buffer) => {
        stderrChunks.push(data);
      });

      stream.on('close', (code: number | null | undefined, signal?: string) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (this.hasNoResult(code, signal)) {
          reject(new SFTPError(this.noResultMessage()));
        } else if (code !== 0 && stderr) {
          reject(new SFTPError(`Command failed (exit code ${code}): ${stderr}`));
        } else {
          resolve(stdout);
        }
      });

      stream.end(); // nobody writes to it: a command that reads its input must see the end, not wait
    });
  }

  /** True once the server has told how a command ended; some servers never do. */
  private _reportsResults = false;

  /**
   * A channel that closed without an exit code and without a signal: was the command cut off?
   * SSH does not require a server to send either, so on a server that never has, over a
   * connection that is still there, this is a normal end.
   */
  private hasNoResult(code: number | null | undefined, signal?: string): boolean {
    if (typeof code === 'number' || signal) {
      this._reportsResults = true;
      return false;
    }
    return this._reportsResults || this.state !== ConnectionState.Connected;
  }

  /** Why a command ended without an exit code and without a signal: its outcome is unknown. */
  private noResultMessage(): string {
    return this.state === ConnectionState.Connected
      ? `${this.host.name} closed the command without reporting a result`
      : `Connection lost to ${this.host.name} before the command finished`;
  }

  /**
   * Execute a command and report the exit code instead of throwing on it.
   * Unlike exec(), a non-zero exit is returned (never swallowed, never thrown) and stderr is
   * always returned, even when the exit code is 0. Use when the caller must show the outcome.
   * With `stop`, the input of the command stays open until that is aborted (see serverJob.ts).
   * `input` is written to it first.
   */
  async execWithExitCode(command: string, stop?: AbortSignal, input?: string): Promise<{ stdout: string; stderr: string; code: number }> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }
    logSSHCommand(this.host.name, command);

    let stream: ClientChannel;
    try {
      stream = await this._execChannel(command);
    } catch (err) {
      throw new SFTPError(`Failed to execute command: ${(err as Error).message}`, err as Error);
    }

    return new Promise((resolve) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      stream.on('data', (data: Buffer) => { stdoutChunks.push(data); });
      stream.stderr.on('data', (data: Buffer) => { stderrChunks.push(data); });
      stream.on('close', (code: number | null, signal?: string) => {
        // Killed by a signal, or cut off: 255 is what the ssh command itself reports for that.
        const cutOff = this.hasNoResult(code, signal);
        const finalCode = code ?? (signal || cutOff ? 255 : 0);
        diagLog('ssh-connect', 'execWithExitCode/close', { connectionId: this.id, code: finalCode, signal });
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: cutOff ? [stderr.trim(), this.noResultMessage()].filter(Boolean).join('\n') : stderr,
          code: finalCode,
        });
      });

      if (input) { stream.write(input); }
      this.endInput(stream, stop); // see exec()
    });
  }

  /** End the input of a command: now, or when `stop` is aborted. */
  private endInput(stream: ClientChannel, stop?: AbortSignal): void {
    if (!stop || stop.aborted) {
      stream.end();
      return;
    }
    const end = (): void => { stream.end(); };
    stop.addEventListener('abort', end, { once: true });
    stream.once('close', () => stop.removeEventListener('abort', end));
  }

  /**
   * Execute a command that may never answer, such as one that touches a network disk that is
   * gone. After `ms` milliseconds, or when `signal` is aborted, the channel is closed.
   * At the deadline this resolves with what has arrived so far and `finished: false`; it
   * rejects when it was aborted or when the connection was lost.
   * Output that ends with `lastLine` is complete, also when a process that cannot be ended
   * still holds the channel open.
   */
  async execWithDeadline(
    command: string,
    ms: number,
    signal?: AbortSignal,
    lastLine?: string
  ): Promise<{ stdout: string; stderr: string; code: number | null; finished: boolean }> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }
    logSSHCommand(this.host.name, command);

    return new Promise((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stream: ClientChannel | undefined;
      let ended = false;

      const end = (): boolean => {
        if (ended) { return false; }
        ended = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        return true;
      };
      const closeChannel = () => {
        try { stream?.signal('TERM'); } catch { /* signal not supported */ }
        stream?.close();
      };
      const result = (finished: boolean, code: number | null = null) => ({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        finished,
      });
      const onAbort = () => {
        if (!end()) { return; }
        closeChannel();
        reject(new AbortedError());
      };
      const timer = setTimeout(() => {
        if (!end()) { return; }
        infoLog('ssh-connect', 'execWithDeadline/deadline', { connectionId: this.id, ms, opened: !!stream, bytes: stdoutChunks.reduce((n, c) => n + c.length, 0) });
        closeChannel();
        resolve(result(false));
      }, ms);
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });

      this._execChannel(command).then((opened) => {
        stream = opened;
        opened.on('error', (err: Error) => { if (end()) { reject(new SFTPError(`Failed to execute command: ${err.message}`, err)); } });
        opened.stderr.on('error', () => { /* reported by the channel itself */ });
        if (ended) { closeChannel(); return; }
        let tail = '';
        opened.on('data', (data: Buffer) => {
          stdoutChunks.push(data);
          if (!lastLine) { return; }
          tail = (tail + data.subarray(-lastLine.length - 2).toString('latin1')).slice(-lastLine.length - 2);
          // What the command wrote to stderr can still be on its way, or this was only the end of a packet.
          const isComplete = () => tail.endsWith(`\n${lastLine}\n`);
          if (isComplete()) { setTimeout(() => { if (isComplete() && end()) { closeChannel(); resolve(result(true)); } }, 300); }
        });
        opened.stderr.on('data', (data: Buffer) => { stderrChunks.push(data); });
        opened.on('close', (code: number | null | undefined, exitSignal?: string) => {
          const cutOff = this.hasNoResult(code, exitSignal);
          if (!end()) { return; }
          if (cutOff) { reject(new SFTPError(this.noResultMessage())); } else { resolve(result(true, code ?? null)); }
        });
        // ssh2 sends no signal once the input has been ended, and without it whatever hangs would
        // stay on the server. The command must not read its input. Windows knows no signals.
        if (this.isWindowsServer) { opened.end(); }
      }, (err: Error) => {
        if (end()) { reject(new SFTPError(`Failed to execute command: ${err.message}`, err)); }
      });
    });
  }

  /**
   * Create an interactive shell.
   *
   * When called bare (`shell()`) it keeps ssh2's default PTY (TERM=vt100) for
   * backward compatibility. Pass `pty`/`opts` to request a native-parity PTY —
   * e.g. `{ term: 'xterm-256color' }` plus forwarded locale `{ env: {...} }` —
   * so remote TUI apps and shell plugins (fzf-tab, powerlevel10k, vim, tmux)
   * render exactly as in a native `ssh user@host` session. These are sent once
   * when the channel opens (no polling, no extra server commands).
   */
  async shell(
    pty?: { term?: string; rows?: number; cols?: number },
    opts?: { env?: Record<string, string> }
  ): Promise<ClientChannel> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }

    return new Promise((resolve, reject) => {
      const cb = (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          reject(new SFTPError(`Failed to create shell: ${err.message}`, err));
          return;
        }
        resolve(stream);
      };
      if (pty || opts) {
        // ssh2 overload: shell(window, options, cb). Passing {} for an absent
        // arg requests a default PTY — fine here because every real caller that
        // supplies opts also supplies pty (the terminal always sets `term`).
        this._client!.shell(pty ?? {}, opts ?? {}, cb);
      } else {
        // Bare call → ssh2's shell(cb): default PTY (TERM=vt100), unchanged for
        // non-terminal callers (e.g. the chaos suite).
        this._client!.shell(cb);
      }
    });
  }

  /**
   * List files in a remote directory. With Sudo Mode on, a folder this account may not
   * read is listed through sudo.
   */
  async listFiles(remotePath: string): Promise<IRemoteFile[]> {
    try {
      return await this.sftpListFiles(remotePath);
    } catch (error) {
      if (!this.sudoMode || !this.sudoPassword || !remotePath.startsWith('/') || !/permission denied/i.test((error as Error).message)) {
        throw error;
      }
      infoLog('sudo', 'list-refused-folder', { connectionId: this.id, remotePath });
      return this.sudoListFiles(remotePath, this.sudoPassword);
    }
  }

  private async sftpListFiles(remotePath: string): Promise<IRemoteFile[]> {
    logSFTPOperation(this.host.name, 'LIST', remotePath);
    this.assertNameForServer(remotePath);
    const sftp = await this.getSFTP();
    const expandedPath = remotePath === '~' ? '.' : remotePath;

    return new Promise((resolve, reject) => {
      sftp.readdir(expandedPath, (err, list) => {
        if (err) {
          reject(new SFTPError(`Failed to list directory: ${err.message}`, err));
          return;
        }

        // Get the absolute path for home directory
        if (remotePath === '~') {
          sftp.realpath('.', (err2, absPath) => {
            if (err2) {
              // Fallback to relative path if realpath fails
              resolve(this.mapFileList(list, '.'));
            } else {
              resolve(this.mapFileList(list, absPath));
            }
          });
        } else {
          resolve(this.mapFileList(list, remotePath));
        }
      });
    });
  }

  /**
   * Whether an entry listed as a folder on a Windows server is a link to one. The listing shows
   * junctions as plain folders; only readlink tells them apart: it answers "Failure" for a real
   * folder, and the target or "Bad message" for a link.
   */
  async isFolderLink(remotePath: string): Promise<boolean> {
    if (!this._isWindowsServer) { return false; }
    this.assertNameForServer(remotePath);
    const sftp = await this.getSFTP();
    return new Promise((resolve, reject) => {
      sftp.readlink(remotePath, (err) => {
        if (!err || /bad message/i.test(err.message)) {
          resolve(true);
        } else if (/^failure$/i.test(err.message)) {
          resolve(false);
        } else {
          reject(new SFTPError(`Failed to read link: ${err.message}`, err));
        }
      });
    });
  }

  /**
   * Parse owner and group from longname (ls -l format)
   * Example: "-rw-r--r--  1 user group  1234 Jan 20 10:30 filename"
   */
  private parseOwnerGroup(longname: string): { owner: string; group: string } {
    // Split by whitespace, handling multiple spaces
    const parts = longname.split(/\s+/);
    // Format: permissions, links, owner, group, size, month, day, time/year, filename
    // Minimum 8 parts for a valid longname
    if (parts.length >= 8) {
      return {
        owner: parts[2] || 'unknown',
        group: parts[3] || 'unknown',
      };
    }
    return { owner: 'unknown', group: 'unknown' };
  }

  /**
   * Convert Unix mode to permission string (e.g., "rwxr-xr-x")
   */
  private formatPermissions(mode: number): string {
    return modeText(mode);
  }

  /**
   * Map SFTP file list to IRemoteFile array
   */
  private mapFileList(
    list: Array<{ filename: string; longname: string; attrs: { size: number; mtime: number; atime: number; mode: number } }>,
    basePath: string
  ): IRemoteFile[] {
    return list
      .filter((item) => item.filename !== '.' && item.filename !== '..')
      .map((item) => {
        // Build path, avoiding double slashes when basePath is '/'
        let itemPath: string;
        if (basePath === '.') {
          itemPath = item.filename;
        } else if (basePath.endsWith('/')) {
          itemPath = `${basePath}${item.filename}`;
        } else {
          itemPath = `${basePath}/${item.filename}`;
        }

        const isSpecial = SPECIAL_FILES.has(item.attrs.mode & 0o170000);
        // Parse owner and group from longname
        const { owner, group } = this.parseOwnerGroup(item.longname);

        return {
          name: item.filename,
          path: itemPath,
          // The number for sockets and block devices holds the bit of folders too
          isDirectory: !isSpecial && (item.attrs.mode & 0o040000) !== 0,
          ...(isSpecial && { isSpecial }),
          size: item.attrs.size,
          modifiedTime: item.attrs.mtime * 1000,
          accessTime: item.attrs.atime * 1000,
          owner,
          group,
          permissions: this.formatPermissions(item.attrs.mode),
          connectionId: this.id,
        };
      })
      .sort((a, b) => {
        // Directories first, then alphabetically
        if (a.isDirectory && !b.isDirectory) return -1;
        if (!a.isDirectory && b.isDirectory) return 1;
        return a.name.localeCompare(b.name);
      });
  }

  /**
   * Read a remote file
   */
  async readFile(remotePath: string): Promise<Buffer> {
    SSHConnection.chaosReadFileCount++;
    this.chaosReadFileCount++;
    logSFTPOperation(this.host.name, 'READ', remotePath);
    this.assertNameForServer(remotePath);
    await this.assertReadEnds(remotePath);
    const sftp = await this.getSFTP();

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath);

      stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      stream.on('end', () => {
        resolve(Buffer.concat(chunks));
      });

      stream.on('error', (err: Error) => {
        stream.destroy();
        reject(new SFTPError(`Failed to read file: ${err.message}`, err));
      });
    });
  }

  /**
   * Read a remote file in chunks with progress reporting
   * Enables real progress tracking for large file downloads
   * @param remotePath - Path to remote file
   * @param onProgress - Callback for progress updates (bytesTransferred, totalBytes)
   * @param abortSignal - Optional abort signal to cancel download
   * @param chunkSize - Size of each chunk in bytes (default: 64KB)
   * @returns Buffer containing file contents
   */
  async readFileChunked(
    remotePath: string,
    onProgress: (transferred: number, total: number) => void,
    abortSignal?: { aborted: boolean },
    chunkSize: number = 64 * 1024
  ): Promise<Buffer> {
    SSHConnection.chaosReadFileCount++;
    this.chaosReadFileCount++;
    const sftp = await this.getSFTP();

    // Get file size first for progress calculation
    const stats = await this.stat(remotePath);
    if (stats.isSpecial) { throw new SFTPError(neverRead(remotePath)); }
    const totalSize = stats.size;

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let transferred = 0;

      // Create read stream with configurable high water mark for chunked reads
      const stream = sftp.createReadStream(remotePath, {
        highWaterMark: chunkSize,
      });

      stream.on('data', (chunk: Buffer) => {
        // Check for cancellation
        if (abortSignal?.aborted) {
          stream.destroy();
          reject(new SFTPError('Download cancelled by user'));
          return;
        }

        chunks.push(chunk);
        transferred += chunk.length;

        // Report progress
        onProgress(transferred, totalSize);
      });

      stream.on('end', () => {
        resolve(Buffer.concat(chunks));
      });

      stream.on('error', (err: Error) => {
        stream.destroy();
        reject(new SFTPError(`Failed to read file: ${err.message}`, err));
      });
    });
  }

  /**
   * Read the last N lines of a remote file using tail command
   * Much faster than downloading entire file for preview
   * @param remotePath - Path to remote file
   * @param lineCount - Number of lines to read from end
   * @returns String containing the last N lines
   */
  async readFileLastLines(remotePath: string, lineCount: number): Promise<string> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }

    // Validate lineCount to prevent command injection
    const validatedLineCount = Math.max(1, Math.min(Math.floor(Number(lineCount) || 1), 100000));

    // Escape special shell characters in path to prevent command injection
    if (this._isWindowsServer) {
      return readLastLines(this.byteReader(remotePath), validatedLineCount);
    }
    const escapedPath = remotePath.replace(/'/g, "'\\''");
    await this.assertReadEnds(remotePath);
    const command = `tail -n ${validatedLineCount} '${escapedPath}'`;

    return this.exec(command);
  }

  /**
   * Read the first N lines of a remote file using head command
   * Useful for file type detection and header preview
   * @param remotePath - Path to remote file
   * @param lineCount - Number of lines to read from start
   * @returns String containing the first N lines
   */
  async readFileFirstLines(remotePath: string, lineCount: number): Promise<string> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }

    // Validate lineCount to prevent command injection
    const validatedLineCount = Math.max(1, Math.min(Math.floor(Number(lineCount) || 1), 100000));

    // Escape special shell characters in path to prevent command injection
    if (this._isWindowsServer) {
      return readLineRange(this.byteReader(remotePath), 1, validatedLineCount);
    }
    const escapedPath = remotePath.replace(/'/g, "'\\''");
    await this.assertReadEnds(remotePath);
    const command = `head -n ${validatedLineCount} '${escapedPath}'`;

    return this.exec(command);
  }

  /** Lines `first` to `last` (from 1) of a file on a Windows server, which has no `sed`. */
  async readFileLineRange(remotePath: string, first: number, last: number): Promise<string> {
    return readLineRange(this.byteReader(remotePath), first, last);
  }

  /** Reads parts of a file over SFTP. */
  private byteReader(remotePath: string): ByteReader {
    return {
      size: async () => (await this.stat(remotePath)).size,
      read: async (start, length) => {
        const sftp = await this.getSFTP();
        return new Promise((resolve, reject) => {
          const chunks: Buffer[] = [];
          const stream = sftp.createReadStream(remotePath, { start, end: start + length - 1 });
          stream.on('data', (chunk: Buffer) => chunks.push(chunk));
          stream.on('end', () => resolve(Buffer.concat(chunks)));
          stream.on('error', (err: Error) => reject(new SFTPError(`Failed to read file: ${err.message}`, err)));
        });
      },
    };
  }

  /** Refuses a device, pipe or socket, also behind a link. Asked before the file is opened: opening a pipe already waits. */
  private async assertReadEnds(remotePath: string): Promise<void> {
    const file = await this.stat(remotePath).catch(() => undefined); // the read itself reports what is wrong
    if (file?.isSpecial) { throw new SFTPError(neverRead(remotePath)); }
  }

  /** Windows would take another file for it, or store it under another name or nowhere, and report success. */
  private assertNameForServer(remotePath: string): void {
    const problem = this._isWindowsServer ? windowsPathProblem(remotePath) : undefined;
    if (problem) {
      throw new SFTPError(problem);
    }
  }

  /**
   * Write content to a remote file
   */
  async writeFile(remotePath: string, content: Buffer): Promise<void> {
    logSFTPOperation(this.host.name, 'WRITE', remotePath, `${content.length} bytes`);
    this.assertNameForServer(remotePath);
    const sftp = await this.getSFTP();
    try {
      await sftpSave(sftp, remotePath, content, this._isWindowsServer);
    } catch (error) {
      throw new SFTPError(`Failed to write file: ${(error as Error).message}`, error as Error);
    }
  }

  /** Upload one file: complete under its name or not at all. Through sudo when Sudo Mode is on and needed. */
  async uploadFile(remotePath: string, source: UploadSource, options: UploadOptions): Promise<void> {
    logSFTPOperation(this.host.name, 'UPLOAD', remotePath);
    this.assertNameForServer(remotePath);
    try {
      await sftpUpload(await this.getSFTP(), remotePath, source, options, this._isWindowsServer);
    } catch (error) {
      if (!this.sudoMode || !this.sudoPassword || !/permission denied/i.test((error as Error).message)) {
        throw error;
      }
      infoLog('sudo', 'upload-refused-file', { connectionId: this.id, remotePath });
      await sudoUpload(this, this.sudoPassword, remotePath, source, options);
    }
  }

  /**
   * Delete a remote file or directory
   */
  async deleteFile(remotePath: string): Promise<void> {
    if (this._isWindowsServer && windowsPathProblem(remotePath)) {
      return deleteOnWindows(this, remotePath);
    }
    const sftp = await this.getSFTP();
    // lstat, not stat: a symlink must be unlinked itself. stat() follows it, so a
    // link to a directory got rmdir ("Not a directory") and a dangling link failed
    // to stat at all, which aborted deleting the folder that held it.
    const isDirectory = await new Promise<boolean>((resolve, reject) => {
      sftp.lstat(remotePath, (err, stats) => {
        if (err) {
          reject(new SFTPError(`Failed to stat file: ${err.message}`, err));
          return;
        }
        resolve(stats.isDirectory());
      });
    });

    return new Promise((resolve, reject) => {
      if (isDirectory) {
        sftp.rmdir(remotePath, (err) => {
          if (err) {
            reject(new SFTPError(`Failed to delete directory: ${err.message}`, err));
            return;
          }
          resolve();
        });
      } else {
        sftp.unlink(remotePath, (err) => {
          if (err) {
            const failure = new SFTPError(`Failed to delete file: ${err.message}`, err);
            if (this._isWindowsServer && /permission denied/i.test(err.message)) {
              // The read-only mark of a file keeps SFTP from deleting it; on Unix it does not
              deleteOnWindows(this, remotePath).then(resolve, (reason: Error) => {
                infoLog('ssh-connect', 'delete/failed', { connectionId: this.id, remotePath, error: reason.message });
                reject(failure);
              });
              return;
            }
            reject(failure);
            return;
          }
          resolve();
        });
      }
    });
  }

  /**
   * Create a remote directory
   */
  async mkdir(remotePath: string): Promise<void> {
    this.assertNameForServer(remotePath);
    const sftp = await this.getSFTP();

    return new Promise((resolve, reject) => {
      sftp.mkdir(remotePath, (err) => {
        if (err) {
          reject(new SFTPError(`Failed to create directory: ${err.message}`, err));
          return;
        }
        resolve();
      });
    });
  }

  /**
   * Rename or move a remote file/directory.
   * SFTP rename works as both rename and move — changing the path moves the file.
   */
  async rename(oldPath: string, newPath: string): Promise<void> {
    if (this._isWindowsServer && windowsPathProblem(oldPath)) {
      const kept = await moveOnWindows(this, oldPath, newPath);
      if (kept) { throw new SFTPError(`${kept}. Check both ${oldPath} and ${newPath}`); }
      return;
    }
    if (!this._isWindowsServer || oldPath === newPath || oldPath.toLowerCase() !== newPath.toLowerCase()) {
      return this.renameOnce(oldPath, newPath);
    }
    // "File.txt" to "file.txt": for the server the new name is taken, by the file itself
    const between = `${newPath}.${crypto.randomBytes(4).toString('hex')}`;
    await this.renameOnce(oldPath, between);
    try {
      await this.renameOnce(between, newPath);
    } catch (error) {
      try {
        await this.renameOnce(between, oldPath);
      } catch {
        throw new SFTPError(`${(error as Error).message}. It is now named ${between}`);
      }
      throw error;
    }
  }

  private async renameOnce(oldPath: string, newPath: string): Promise<void> {
    this.assertNameForServer(newPath);
    const sftp = await this.getSFTP();

    return new Promise((resolve, reject) => {
      sftp.rename(oldPath, newPath, (err) => {
        if (err) {
          reject(new SFTPError(`Failed to rename ${oldPath} to ${newPath}: ${err.message}`, err));
          return;
        }
        resolve();
      });
    });
  }

  // ─── Sudo Operations ─────────────────────────────────────────────────
  // All sudo methods use SSH exec channels (not local shell).
  // Password is written to channel stdin, never in the command string.

  /**
   * Start a sh script as root whose input stays open and whose output is followed while it runs.
   * Resolves when sudo has let it in; the password is only sent when sudo asks, see _sudoExecRaw().
   */
  private async _openSudoChannel(script: string, password: string, signal?: AbortSignal): Promise<ClientChannel> {
    const nonce = crypto.randomBytes(8).toString('hex');
    const prompt = `SSHLITE_SUDO_PASS:${nonce}:`;
    const ready = `SSHLITE_SUDO_READY:${nonce}:\n`;
    // As an argument of the first sh the script is quoted only once, so it does not get too long
    const command = `${shCommand(`exec sudo -S -p ${prompt} -- sh -c "$1"`)} sh ${quoteForAnyShell(`echo ${ready.trim()} >&2; ${script}`)}`;
    const stream = await this._execChannel(command);
    return new Promise((resolve, reject) => {
      let said = '';
      let answered = false;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        stream.stderr.removeListener('data', onData);
        stream.removeListener('close', onClose);
        stream.removeListener('error', onError);
      };
      const refuse = (reason: string) => {
        done();
        infoLog('sudo', 'search/refused', { host: this.host.name, reason });
        stream.on('error', () => undefined);
        stream.close();
        reject(new SFTPError(reason));
      };
      const onAbort = () => refuse('Search stopped');
      const onError = (err: Error) => refuse(`Sudo stream error: ${err.message}`);
      const onClose = () => {
        const text = Buffer.from(said.split(prompt).join(''), 'latin1').toString('utf8').trim();
        refuse(text || `sudo ended on ${this.host.name} before the search started`);
      };
      const onData = (data: Buffer) => {
        said += data.toString('latin1');
        const at = said.indexOf(ready);
        if (at >= 0) {
          done();
          // What came with it belongs to the script; the caller listens before the next turn
          stream.stderr.pause();
          const rest = said.slice(at + ready.length);
          if (rest) stream.stderr.unshift(Buffer.from(rest, 'latin1'));
          setImmediate(() => stream.stderr.resume());
          resolve(stream);
          return;
        }
        const category = this.categorizeSudoError(said);
        const asks = said.split(prompt).length - 1;
        if (category || asks > 1) {
          refuse(this.sudoErrorMessage(category ?? 'auth'));
        } else if (asks === 1 && !answered) {
          answered = true;
          stream.write(password + '\n');
        }
      };
      const timer = setTimeout(() => refuse('sudo did not respond within 60s'), 60_000);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      stream.stderr.on('data', onData);
      stream.on('close', onClose);
      stream.on('error', onError);
    });
  }

  /** Escape a path for safe use in single-quoted shell strings */
  private escapePath(p: string): string {
    return p.replace(/'/g, "'\\''");
  }

  /**
   * Classify a sudo error from stderr. Returns null when the text is not a
   * recognized sudo failure (so caller can keep waiting / fall back to generic).
   */
  private categorizeSudoError(stderr: string): 'auth' | 'sudoers' | 'no-sudo' | null {
    const lower = stderr.toLowerCase();
    if (lower.includes('incorrect password') || lower.includes('sorry, try again')) {
      return 'auth';
    }
    if (lower.includes('not in the sudoers') || lower.includes('is not allowed to run sudo')) {
      return 'sudoers';
    }
    if (lower.includes('sudo: command not found') || lower.includes('sudo: not found')) {
      return 'no-sudo';
    }
    return null;
  }

  private sudoErrorMessage(category: 'auth' | 'sudoers' | 'no-sudo'): string {
    switch (category) {
      case 'auth': return 'Sudo authentication failed: incorrect password';
      case 'sudoers': return 'User is not in the sudoers file or not allowed to use sudo';
      case 'no-sudo': return 'sudo is not installed on the remote host';
    }
  }

  /**
   * Execute a sudo command using a stderr-sync state-machine protocol.
   *
   * Wire format we run on the remote:
   *   sudo [-u <runAsUser>] -S -p 'SSHLITE_SUDO_PASS:<nonce>:' -- \
   *     sh -c 'echo "SSHLITE_SUDO_READY:<nonce>:" >&2; <command>'
   *
   * Why two sentinel tokens?
   *  - PROMPT is what sudo itself emits BEFORE reading the password.
   *    We only write `password\n` when we observe PROMPT — never blindly.
   *    This prevents the catastrophic bug where a NOPASSWD- or cached-sudo
   *    invocation would write the password into the file payload via tee.
   *  - READY is emitted by our inner shell AFTER sudo has handed control over.
   *    Seeing READY guarantees auth succeeded AND the inner shell is blocking
   *    on stdin, so it is safe to stream the payload.
   *
   * The 8-byte random nonce binds both tokens to this single call: stderr
   * output from the inner command cannot accidentally match a sentinel
   * (collision probability ~ 2^-64 per call).
   */
  private async _sudoExecRaw(
    command: string,
    password: string,
    stdinPayload?: Buffer | string,
    options?: { runAsUser?: string; stop?: AbortSignal }
  ): Promise<{ stdout: Buffer; stderr: string; code: number }> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }

    // Validate runAsUser if provided. Usernames cannot legally contain shell
    // metacharacters; enforcing the regex here removes any injection surface.
    let userFlag = '';
    if (options?.runAsUser !== undefined) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(options.runAsUser)) {
        throw new SFTPError(`Invalid runAsUser: ${options.runAsUser}`);
      }
      userFlag = `-u ${options.runAsUser} `;
    }

    const nonce = crypto.randomBytes(8).toString('hex');
    const PROMPT_TOKEN = `SSHLITE_SUDO_PASS:${nonce}:`;
    const READY_TOKEN = `SSHLITE_SUDO_READY:${nonce}:`;

    // One word for the login shell, which may be fish: there a backslash inside quotes is an escape
    const innerScript = `echo '${READY_TOKEN}' >&2; ${command}`;
    const sudoCmd = `sudo ${userFlag}-S -p '${PROMPT_TOKEN}' -- sh -c ${quoteForAnyShell(innerScript)}`;

    logSSHCommand(
      this.host.name,
      `[sudo${options?.runAsUser ? ` -u ${options.runAsUser}` : ''}] ${command}`
    );
    infoLog('sudo', 'exec/begin', {
      host: this.host.name,
      runAsUser: options?.runAsUser ?? 'root',
      withPayload: stdinPayload !== undefined,
    });

    const stream = await this._execChannel(sudoCmd);
    const TIMEOUT_MS = 60_000;

    return new Promise((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      let stderrBuf = '';   // stderr seen before READY (sudo prompt/banner/errors)
      let realStderr = '';  // stderr captured after READY (the inner command's own stderr)
      let state: 'WAIT_PROMPT_OR_READY' | 'WAIT_READY' | 'STREAMING' = 'WAIT_PROMPT_OR_READY';
      let passwordWritten = false;
      let settled = false;

      const settle = (action: () => void): void => {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        action();
      };

      const earlyReject = (category: 'auth' | 'sudoers' | 'no-sudo'): void => {
        infoLog('sudo', 'auth/fail', { host: this.host.name, reason: category });
        settle(() => {
          stream.destroy();
          reject(new SFTPError(this.sudoErrorMessage(category)));
        });
      };

      const timer = setTimeout(() => {
        settle(() => {
          infoLog('sudo', 'exec/timeout', {
            host: this.host.name,
            lastState: state,
            stderrBufLen: stderrBuf.length,
            passwordWritten,
          });
          stream.destroy();
          reject(new SFTPError(
            'sudo did not respond within 60s — possible NOPASSWD misconfig, network stall, or sudo not present'
          ));
        });
      }, TIMEOUT_MS);

      stream.stderr.on('data', (chunk: Buffer) => {
        if (settled) { return; }
        const text = chunk.toString();

        if (state === 'STREAMING') {
          realStderr += text;
          return;
        }

        stderrBuf += text;

        // 1. Early-reject on known sudo error phrases (only meaningful before READY).
        const category = this.categorizeSudoError(stderrBuf);
        if (category) {
          earlyReject(category);
          return;
        }

        // 2. READY detected → auth passed (or was cached/NOPASSWD), inner shell
        //    is now blocking on stdin. Safe to stream the payload.
        const readyIdx = stderrBuf.indexOf(READY_TOKEN);
        if (readyIdx !== -1) {
          const mode = passwordWritten ? 'authed' : 'cached';
          diagLog('sudo', 'auth/ready-seen', { host: this.host.name, nonce, mode });
          // Anything after READY in this chunk is the start of real stderr.
          realStderr = stderrBuf.slice(readyIdx + READY_TOKEN.length);
          stderrBuf = '';
          state = 'STREAMING';
          clearTimeout(timer); // the limit is for the login only: a large file or a move may take minutes
          if (stdinPayload !== undefined) {
            stream.write(stdinPayload);
          }
          this.endInput(stream, options?.stop);
          return;
        }

        // 3. PROMPT detected → sudo is asking for the password.
        if (stderrBuf.includes(PROMPT_TOKEN)) {
          if (passwordWritten) {
            // PROMPT seen again after we already wrote a password → sudo
            // rejected the first attempt. Treat as auth failure rather than
            // re-sending the same wrong password in a loop.
            earlyReject('auth');
            return;
          }
          diagLog('sudo', 'auth/prompt-seen', { host: this.host.name, nonce });
          stream.write(password + '\n');
          passwordWritten = true;
          // Strip the consumed prompt from buffer so it isn't matched again.
          stderrBuf = stderrBuf.replace(PROMPT_TOKEN, '');
          state = 'WAIT_READY';
        }
      });

      stream.on('data', (data: Buffer) => {
        stdoutChunks.push(data);
      });

      stream.on('close', (code: number | null | undefined, signal?: string) => {
        if (settled) { return; }
        settle(() => {
          const cutOff = this.hasNoResult(code, signal);
          const finalCode = code ?? (signal || cutOff ? 255 : 0);
          let finalStderr = state === 'STREAMING' ? realStderr : stderrBuf;
          if (cutOff) {
            finalStderr = [finalStderr.trim(), this.noResultMessage()].filter(Boolean).join('\n');
          }
          if (finalCode === 0) {
            infoLog('sudo', 'exec/ok', {
              host: this.host.name,
              code: finalCode,
              stdoutBytes: stdoutChunks.reduce((s, b) => s + b.length, 0),
            });
          } else {
            infoLog('sudo', 'exec/fail', {
              host: this.host.name,
              code: finalCode,
              state,
              stderrTail: finalStderr.slice(-200),
            });
          }
          resolve({
            stdout: Buffer.concat(stdoutChunks),
            stderr: finalStderr,
            code: finalCode,
          });
        });
      });

      stream.on('error', (err: Error) => {
        settle(() => {
          infoLog('sudo', 'exec/stream-error', {
            host: this.host.name,
            errorMessage: err.message,
          });
          reject(new SFTPError(`Sudo stream error: ${err.message}`));
        });
      });
    });
  }

  /** Check sudo exec result for common error patterns and throw appropriate errors */
  private checkSudoResult(result: { stderr: string; code: number }, operation: string): void {
    if (result.code === 0) { return; }
    const category = this.categorizeSudoError(result.stderr);
    if (category) {
      throw new SFTPError(this.sudoErrorMessage(category));
    }
    // Sanitize stderr to avoid leaking password-related info
    const safeStderr = result.stderr.replace(/\[sudo\].*password.*/gi, '').trim();
    throw new SFTPError(`${operation} failed (exit ${result.code}): ${safeStderr}`);
  }

  /**
   * Execute a command with sudo. General-purpose wrapper.
   * Password is piped via stdin only when sudo actually prompts.
   */
  async sudoExec(command: string, password: string, runAsUser?: string): Promise<string> {
    const result = await this._sudoExecRaw(command, password, undefined, { runAsUser });
    this.checkSudoResult(result, 'Sudo command');
    return result.stdout.toString('utf8');
  }

  /** execWithExitCode() with the rights of the administrator. Throws when sudo itself refuses. */
  async sudoExecWithExitCode(command: string, password: string, stop?: AbortSignal): Promise<{ stdout: string; stderr: string; code: number }> {
    const result = await this._sudoExecRaw(command, password, undefined, { stop });
    return { ...result, stdout: result.stdout.toString('utf8') };
  }

  /** Run an SFTP request; when it is refused and Sudo Mode is on, do it through sudo instead. */
  private async orThroughSudo<T>(run: (sftp: SFTPWrapper, done: (error?: Error | null, value?: T) => void) => void, sudo: (password: string) => Promise<T>): Promise<T> {
    const sftp = await this.getSFTP();
    try {
      return await new Promise<T>((resolve, reject) => {
        run(sftp, (error, value) => (error ? reject(new SFTPError(error.message, error)) : resolve(value as T)));
      });
    } catch (error) {
      if (!this.sudoMode || !this.sudoPassword || !/permission denied/i.test((error as Error).message)) { throw error; }
      return sudo(this.sudoPassword);
    }
  }

  /** The permission bits of a file or folder, with set user, set group and sticky. A link: of its target. */
  async getMode(remotePath: string): Promise<number> {
    return this.orThroughSudo<number>(
      (sftp, done) => sftp.stat(remotePath, (error, stats) => done(error, error ? undefined : stats.mode & 0o7777)),
      async (password) => {
        const q = quoteForAnyShell(remotePath);
        return parseInt(await this.sudoExec(`stat -L -c %a ${q} 2>/dev/null || stat -L -f %Mp%Lp ${q}`, password), 8);
      }
    );
  }

  async setMode(remotePath: string, mode: number): Promise<void> {
    logSFTPOperation(this.host.name, 'CHMOD', `${octalText(mode)} ${remotePath}`);
    await this.orThroughSudo<void>(
      (sftp, done) => sftp.chmod(remotePath, mode, done),
      // Five digits: with fewer, GNU chmod keeps set user and set group of a folder
      async (password) => { await this.sudoExec(`chmod ${mode.toString(8).padStart(5, '0')} ${quoteForAnyShell(remotePath)}`, password); }
    );
  }

  /**
   * Write a file using sudo tee via SSH exec channel.
   * Binary files use base64 encode/decode pipeline.
   */
  async sudoWriteFile(remotePath: string, content: Buffer, password: string, runAsUser?: string): Promise<void> {
    const escaped = this.escapePath(remotePath);
    const isBinary = content.includes(0);

    if (isBinary) {
      // Binary: pipe base64-encoded content through base64 -d.
      // No outer `sh -c` needed — the wrapper in _sudoExecRaw already provides one.
      const command = `base64 -d > '${escaped}'`;
      const result = await this._sudoExecRaw(command, password, Buffer.from(content.toString('base64')), { runAsUser });
      this.checkSudoResult(result, 'Sudo write');
    } else {
      const command = `tee '${escaped}' > /dev/null`;
      const result = await this._sudoExecRaw(command, password, content, { runAsUser });
      this.checkSudoResult(result, 'Sudo write');
    }
  }

  /**
   * Read a file using sudo cat, or only its end, from a byte offset on.
   */
  async sudoReadFile(remotePath: string, password: string, runAsUser?: string, offset: number = 0): Promise<Buffer> {
    const escaped = this.escapePath(remotePath);
    const command = offset > 0 ? `tail -c +${Math.floor(offset) + 1} '${escaped}'`
      : `if [ -e '${escaped}' ] && [ ! -f '${escaped}' ] && [ ! -d '${escaped}' ]; then echo '${this.escapePath(neverRead(remotePath))}' >&2; exit 1; fi; cat '${escaped}'`;
    const result = await this._sudoExecRaw(command, password, undefined, { runAsUser });
    this.checkSudoResult(result, 'Sudo read');
    return result.stdout;
  }

  /**
   * Size and time of a file using sudo stat (GNU and BusyBox, or BSD). Links are followed, as stat() does.
   */
  async sudoStat(remotePath: string, password: string): Promise<{ size: number; modifiedTime: number }> {
    const escaped = this.escapePath(remotePath);
    const result = await this._sudoExecRaw(
      `stat -L -c '%s %Y' '${escaped}' 2>/dev/null || stat -L -f '%z %m' '${escaped}'`, password);
    this.checkSudoResult(result, 'Sudo stat');
    const match = /^(\d+) (\d+)\s*$/.exec(result.stdout.toString('utf8'));
    if (!match) {
      throw new SFTPError(`Failed to stat file: ${remotePath}`);
    }
    return { size: Number(match[1]), modifiedTime: Number(match[2]) * 1000 };
  }

  /**
   * Delete a file or directory using sudo rm.
   */
  async sudoDeleteFile(remotePath: string, password: string, isDirectory: boolean = false, runAsUser?: string): Promise<void> {
    const escaped = this.escapePath(remotePath);
    const command = isDirectory ? `rm -rf '${escaped}'` : `rm '${escaped}'`;
    const result = await this._sudoExecRaw(command, password, undefined, { runAsUser });
    this.checkSudoResult(result, 'Sudo delete');
  }

  /**
   * Create a directory using sudo mkdir -p.
   */
  async sudoMkdir(remotePath: string, password: string, runAsUser?: string): Promise<void> {
    const escaped = this.escapePath(remotePath);
    const result = await this._sudoExecRaw(`mkdir -p '${escaped}'`, password, undefined, { runAsUser });
    this.checkSudoResult(result, 'Sudo mkdir');
  }

  /**
   * Rename/move a file or directory using sudo mv.
   */
  async sudoRename(oldPath: string, newPath: string, password: string, runAsUser?: string): Promise<void> {
    const escapedOld = this.escapePath(oldPath);
    const escapedNew = this.escapePath(newPath);
    // Like an SFTP rename, refuse an existing destination: a bare mv would overwrite a
    // file, or move into a folder of that name, without a word.
    const command =
      `if [ -e '${escapedNew}' ] || [ -L '${escapedNew}' ]; then echo 'Destination already exists' >&2; exit 1; fi; ` +
      `mv '${escapedOld}' '${escapedNew}' && echo SSHLITE_MOVED`;
    const result = await this._sudoExecRaw(command, password, undefined, { runAsUser });
    this.checkSudoResult(result, 'Sudo rename');
    if (!result.stdout.toString('utf8').includes('SSHLITE_MOVED')) {
      throw new SFTPError(`Connection lost during the move: check both ${oldPath} and ${newPath}`);
    }
  }

  /**
   * List directory contents using sudo ls -la, parsed into IRemoteFile[].
   */
  async sudoListFiles(remotePath: string, password: string, runAsUser?: string): Promise<IRemoteFile[]> {
    // "mode(hex) size mtime atime owner:group ./name", from GNU and BusyBox stat, or BSD's
    const list = (format: string) => `find . ! -name . -prune -exec stat ${format} {} + 2>/dev/null`;
    const command =
      `cd '${this.escapePath(remotePath)}' && command -v stat >/dev/null || exit 1; ` +
      `if stat -c %f . >/dev/null 2>&1; then ${list("-c '%f %s %Y %X %U:%G %n'")}; ` +
      `else ${list("-f '%Xp %z %m %a %Su:%Sg %N'")}; fi; exit 0`;
    const result = await this._sudoExecRaw(command, password, undefined, { runAsUser });
    this.checkSudoResult(result, 'Sudo list');

    const entries: Array<{ filename: string; longname: string; attrs: { mode: number; size: number; mtime: number; atime: number } }> = [];
    const owners = new Map<string, { owner: string; group: string }>();
    for (const line of result.stdout.toString('utf8').replace(/\n$/, '').split('\n')) {
      const match = /^([0-9a-f]+) (\d+) (\d+) (\d+) (.*?):(.*?) \.\/(.*)$/i.exec(line);
      if (match) {
        const [, mode, size, mtime, atime, owner, group, filename] = match;
        entries.push({ filename, longname: '', attrs: { mode: parseInt(mode, 16), size: Number(size), mtime: Number(mtime), atime: Number(atime) } });
        owners.set(filename, { owner, group });
      } else if (entries.length > 0) {
        // The rest of a name with a line break in it
        const last = entries[entries.length - 1];
        const owner = owners.get(last.filename)!;
        last.filename += `\n${line}`;
        owners.set(last.filename, owner);
      }
    }
    return this.mapFileList(entries, remotePath).map((file) => ({ ...file, ...owners.get(file.name) }));
  }

  /**
   * Read tail portion of a remote file starting from a specific byte offset
   * Used for efficient incremental file updates (e.g., growing log files)
   * @param remotePath - Path to remote file
   * @param offset - Byte offset to start reading from (0-based)
   * @returns Buffer containing data from offset to end of file
   */
  async readFileTail(remotePath: string, offset: number): Promise<Buffer> {
    SSHConnection.chaosReadFileCount++;
    this.chaosReadFileCount++;
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }

    // Validate offset to prevent command injection (must be non-negative integer)
    const validatedOffset = Math.max(0, Math.floor(Number(offset) || 0));
    if (this._isWindowsServer) {
      const size = (await this.stat(remotePath)).size;
      return size > validatedOffset ? this.byteReader(remotePath).read(validatedOffset, size - validatedOffset) : Buffer.alloc(0);
    }

    // Use tail with byte offset for efficient partial read
    // tail -c +N reads from byte N to end (1-based offset in tail)
    const tailOffset = validatedOffset + 1;
    // Escape special shell characters in path to prevent command injection
    const escapedPath = remotePath.replace(/'/g, "'\\''");
    const command = `env LC_ALL=C tail -c +${tailOffset} '${escapedPath}'`; // the error text is read below

    // Use _execChannel for retry on "Channel open failure" under SSH session pressure
    let stream: ClientChannel;
    try {
      stream = await this._execChannel(command);
    } catch (err) {
      throw new SFTPError(`Failed to read file tail: ${(err as Error).message}`, err as Error);
    }

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let errorText = '';

      stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      stream.on('close', (code: number | null | undefined, signal?: string) => {
        if (this.hasNoResult(code, signal)) {
          reject(new SFTPError(`Failed to read file tail: ${this.noResultMessage()}`));
        } else if (code !== 0 && chunks.length === 0) {
          reject(new SFTPError(`Failed to read file tail (exit code ${code}): ${errorText.trim()}`));
        } else {
          resolve(Buffer.concat(chunks));
        }
      });

      stream.stderr.on('data', (chunk: Buffer) => {
        errorText = (errorText + chunk.toString()).slice(0, 500); // only used when tail fails: it may also warn
      });
    });
  }

  /**
   * Start watching a file for changes using inotifywait or fswatch
   * Emits 'onFileChange' events when file is modified
   * @param remotePath - Path to the file to watch
   * @returns true if watcher started successfully, false if not supported
   */
  async watchFile(remotePath: string): Promise<boolean> {
    if (!this._client || this.state !== ConnectionState.Connected) {
      return false;
    }

    // Stop any existing watcher for this file
    await this.unwatchFile(remotePath);

    // Wait for capabilities to be detected (with timeout)
    let waitCount = 0;
    while (!this._capabilities && waitCount < 20) {
      await new Promise(resolve => setTimeout(resolve, 100));
      waitCount++;
    }

    const caps = this._capabilities;
    if (!caps || caps.watchMethod === 'poll') {
      return false; // No native watch support, caller should use polling
    }

    // Escape path for shell
    const escapedPath = remotePath.replace(/'/g, "'\\''");

    // Build watch command based on available tool
    let command: string;
    if (caps.watchMethod === 'inotifywait') {
      // inotifywait: -m = monitor mode, -e = events to watch
      // Output format: WATCHED_FILENAME EVENT
      command = `inotifywait -m -e modify,delete_self,move_self '${escapedPath}' 2>/dev/null`;
    } else if (caps.watchMethod === 'fswatch') {
      // fswatch: -o = one event per line, --event = event types
      command = `fswatch -o --event Updated --event Removed '${escapedPath}' 2>/dev/null`;
    } else {
      return false;
    }

    return new Promise((resolve) => {
      this._client!.exec(command, (err, stream) => {
        if (err) {
          resolve(false);
          return;
        }

        this._activeWatchers.set(remotePath, stream);

        stream.on('data', (data: Buffer) => {
          const output = data.toString().trim();
          if (!output) return;

          // Parse event type based on watcher
          let event: 'modify' | 'delete' | 'create' = 'modify';

          if (caps.watchMethod === 'inotifywait') {
            // inotifywait output: "/path/file MODIFY" or "MODIFY"
            if (output.includes('DELETE') || output.includes('MOVE_SELF')) {
              event = 'delete';
            } else if (output.includes('CREATE')) {
              event = 'create';
            }
          } else if (caps.watchMethod === 'fswatch') {
            // fswatch with -o outputs a number (count of changes)
            // With --event, it outputs the path
            if (output.includes('Removed')) {
              event = 'delete';
            }
          }

          this._onFileChange.fire({ remotePath, event });
        });

        stream.on('close', () => {
          this._activeWatchers.delete(remotePath);
        });

        stream.stderr.on('data', () => {
          // Ignore stderr
        });

        // Watcher started successfully
        resolve(true);
      });
    });
  }

  /**
   * Stop watching a file
   * @param remotePath - Path to stop watching
   */
  async unwatchFile(remotePath: string): Promise<void> {
    const stream = this._activeWatchers.get(remotePath);
    if (stream) {
      try {
        stream.close();
      } catch {
        // Ignore close errors
      }
      this._activeWatchers.delete(remotePath);
    }
  }

  /**
   * Stop all active file watchers
   */
  async unwatchAll(): Promise<void> {
    for (const [path] of this._activeWatchers) {
      await this.unwatchFile(path);
    }
  }

  /**
   * Check if a file is currently being watched
   */
  isWatching(remotePath: string): boolean {
    return this._activeWatchers.has(remotePath);
  }

  /**
   * Get file stats
   */
  async stat(remotePath: string): Promise<IRemoteFile> {
    this.assertNameForServer(remotePath);
    const sftp = await this.getSFTP();

    return new Promise((resolve, reject) => {
      sftp.stat(remotePath, (err, stats) => {
        if (err) {
          reject(new SFTPError(`Failed to stat file: ${err.message}`, err));
          return;
        }

        const name = remotePath.split('/').pop() || remotePath;
        resolve({
          name,
          path: remotePath,
          isDirectory: stats.isDirectory(),
          ...(SPECIAL_FILES.has(stats.mode & 0o170000) && { isSpecial: true }),
          size: stats.size,
          modifiedTime: stats.mtime * 1000,
          accessTime: stats.atime * 1000,
          connectionId: this.id,
        });
      });
    });
  }

  /**
   * Check if a file exists on the remote server
   */
  async fileExists(remotePath: string): Promise<boolean> {
    try {
      await this.stat(remotePath);
      return true;
    } catch {
      return false;
    }
  }

  private portForwards(): PortForwards {
    if (!this._client || this.state !== ConnectionState.Connected) {
      throw new ConnectionError('Not connected');
    }
    return (this._forwards ??= new PortForwards(this._client, this.id, this.host.name, this._isWindowsServer));
  }

  /**
   * Forward a local port to a remote port
   */
  async forwardPort(localPort: number, remoteHost: string, remotePort: number): Promise<void> {
    diagLog('ssh-connect', 'forwardPort/begin', { connectionId: this.id, localPort, remoteHost, remotePort });
    await this.portForwards().local(localPort, remoteHost, remotePort);
  }

  /** Open a port on the server that leads to targetHost:targetPort, reached from this computer. */
  async forwardReverse(serverPort: number, targetHost: string, targetPort: number): Promise<void> {
    if (this._isWindowsServer && !this.getActiveReverseForwards().includes(serverPort) && await isPortInUse(this, serverPort)) {
      throw new SFTPError(`The server refused to open port ${serverPort}. Another program uses it there.`);
    }
    await this.portForwards().reverse(serverPort, targetHost, targetPort);
  }

  /** Listen on this computer as a SOCKS proxy that goes out through the server. */
  async forwardSocks(localPort: number): Promise<void> {
    await this.portForwards().socks(localPort);
  }

  /**
   * Stop a port forward. The port is the listened one: on the server for 'remote'.
   */
  async stopForward(port: number, direction: PortForwardDirection = 'local'): Promise<void> {
    await this._forwards?.stop(port, direction);
  }

  /**
   * Get active port forwards: the ports listened on on this computer
   */
  getActiveForwards(): number[] {
    return this._forwards?.localPorts() ?? [];
  }

  /** The ports that the server listens on for this connection. */
  getActiveReverseForwards(): number[] {
    return this._forwards?.reversePorts() ?? [];
  }

  /**
   * List immediate subdirectories of a path.
   * Used by parallel search to split a large directory into sub-searches.
   */
  async listDirectories(dirPath: string): Promise<string[]> {
    if (this.state !== ConnectionState.Connected || !this._client) {
      throw new SFTPError('Not connected');
    }
    if (this._isWindowsServer) {
      return (await this.listFiles(dirPath)).filter((f) => f.isDirectory).map((f) => f.path).sort();
    }
    const escaped = dirPath.replace(/'/g, "'\\''");
    const output = await this.exec(
      `find '${escaped}' -maxdepth 1 -mindepth 1 -type d 2>/dev/null`
    );
    return output.trim().split('\n').filter(Boolean).sort();
  }

  /**
   * Do something that can be silent for long, and give up when the server is gone. The keepalive of
   * the connection takes two minutes for that, or for ever when it is off. Only what is silent is
   * asked, and only a server that has answered such a question before.
   */
  private async _whileAnswering<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const end = new AbortController();
    const onAbort = () => end.abort();
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const client = this._client as unknown as SshClientParts | null;
    let waiting = false;
    let checks = 0;
    // The channel of a jump host and the pipe of a proxy command do not count what they received
    const sock = client?._sock;
    let counted = 0;
    const count = (data: Buffer) => { counted += data.length; };
    if (sock && sock.bytesRead === undefined) sock.on?.('data', count);
    const bytesReceived = () => sock?.bytesRead ?? counted;
    let received = bytesReceived();
    const ask = () => {
      if (waiting || !client?._protocol?.ping || !client._callbacks || !client._sock?.writable) return;
      waiting = true;
      client._callbacks.push(() => { // as the keepalive of ssh2: answers come in the order of the questions
        waiting = false;
        this._answersPings = true;
      });
      client._protocol.ping();
    };
    if (!this._answersPings) ask();
    let timer: NodeJS.Timeout | undefined;
    const silent = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        const now = bytesReceived();
        if (now !== received || !waiting) checks = 0;
        else checks++;
        if (now === received) ask();
        received = now;
        // Checks and not the clock: that goes on while the computer sleeps
        if (checks < SILENT_CHECKS || !this._answersPings) return;
        clearInterval(timer);
        infoLog('search-exec', 'server-silent', { connectionId: this.id });
        reject(new SFTPError(`${this.host.name} has not answered for ${SILENT_CHECKS * SILENCE_CHECK_MS / 1000} seconds`));
        end.abort();
      }, SILENCE_CHECK_MS);
    });
    try {
      return await Promise.race([work(end.signal), silent]);
    } finally {
      clearInterval(timer);
      sock?.removeListener?.('data', count);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Search for files/content in a remote directory using grep/find. In Sudo Mode it runs as root.
   * @param searchPath - Directory or directories to search in
   * @param pattern - Search pattern (for content search)
   * @param options - Search options
   * @returns Array of search results
   */
  searchFiles(searchPath: string | string[], pattern: string, options: SearchFilesOptions = {}): Promise<SearchResultRow[]> {
    return this._whileAnswering(options.signal, (signal) => this._searchFiles(searchPath, pattern, { ...options, signal }));
  }

  private async _searchFiles(searchPath: string | string[], pattern: string, options: SearchFilesOptions): Promise<SearchResultRow[]> {
    if (this.state !== ConnectionState.Connected || !this._client) {
      throw new SFTPError('Not connected');
    }

    const {
      searchContent = true,
      caseSensitive = false,
      regex = false,
      wholeWord = false,
      wholeName = false,
      filePattern = '*',
      excludePattern = '',
      maxResults = 2000,
      signal,
    } = options;

    // Check if already aborted before starting
    if (signal?.aborted) {
      return [];
    }

    // Validate maxResults to prevent command injection (must be positive integer, 0 = unlimited)
    const validatedMaxResults = validateMaxResults(maxResults);
    const searchPaths = Array.isArray(searchPath) ? searchPath : [searchPath];

    // One row more than wanted tells whether there are more
    const stopAt = options.onLimit && validatedMaxResults > 0 ? validatedMaxResults + 1 : 0;
    const live = options.onResults && new LiveRows(options.onResults, signal);
    let rowCount = 0;
    const budget = { ms: 2000 };
    const onRow = (row: SearchResultRow) => {
      if (row.match !== undefined) cutLongText(row, pattern, { caseSensitive, regex, wholeWord }, budget);
      rowCount++;
      if (stopAt === 0 || rowCount < stopAt) live?.add(row);
    };

    if (this._isWindowsServer) {
      try {
        const { rows, limited } = await this._searchWindows({
          pattern, searchPaths, searchContent, caseSensitive, regex, wholeWord, wholeName, filePattern, excludePattern,
          maxResults: stopAt || validatedMaxResults, findType: options.findType || 'f', patternRoot: options.patternRoot, signal, onRow,
        }, stopAt, options.onSkipped);
        if (signal?.aborted) return [];
        live?.flush();
        if (limited) options.onLimit?.();
        return live ? rows : await this._enrichAndSort(rows, signal);
      } finally {
        live?.drop();
      }
    }

    // Resolve which tools to use. 'auto' lazily probes the server once per
    // connection (inside this user-triggered search → LITE-compliant); 'off'
    // (the default) keeps the universal grep/find path with no probe at all.
    const nativeMode = options.nativeTools ?? 'off';
    let tools: RemoteSearchTools = LEGACY_TOOLS;
    if (nativeMode === 'auto') {
      try {
        tools = await this.getRemoteSearchTools();
        if (this._sudoMode) tools = toolsForRoot(tools);
      } catch {
        tools = LEGACY_TOOLS;
      }
      if (signal?.aborted) return [];
    }

    // Who follows the search needs a command that sends its rows at once and tells how far it is
    const followed = options.workers !== undefined || live || options.onProgress;
    const workers = followed ? Math.min(10, Math.max(1, Math.floor(options.workers ?? 8) || 1)) : undefined;
    const contentOpts: ContentSearchOpts = {
      pattern, searchPaths, caseSensitive, regex, wholeWord, filePattern, excludePattern,
      maxResults: stopAt || validatedMaxResults, patternRoot: options.patternRoot, workers,
    };
    const filenameOpts: FilenameSearchOpts = {
      pattern, searchPaths, wholeName, caseSensitive, filePattern, excludePattern,
      maxResults: stopAt || validatedMaxResults, findType: options.findType || 'f',
      patternRoot: options.patternRoot, workers,
    };
    // The server lets every name through that is not UTF-8 or has a line break, see buildFind()
    const roots = (options.patternRoot ? [options.patternRoot] : searchPaths).map((p) => p.replace(/\/+$/, '') + '/');
    const filters = roots.map((root) => createPathFilter(filePattern, excludePattern, root));
    const nameMatches = createNameMatcher(pattern, caseSensitive, wholeName);
    const accepts = (path: string) => !/[\ufffd\n]/.test(path) || searchPaths.includes(path) || (
      roots.some((root, i) => path.startsWith(root) && filters[i].accepts(path.slice(root.length)))
      && (searchContent || nameMatches(path.slice(path.lastIndexOf('/') + 1))));
    let filesRead = 0;
    const execOptions = {
      searchContent, signal, stopAt, onRow, accepts,
      // A second command starts to count again
      onFilesRead: (files: number) => {
        if (files <= filesRead) return;
        filesRead = files;
        options.onProgress?.(files);
      },
    };

    const t0 = Date.now();
    const build = (legacy: boolean): BuiltSearchCommand => {
      try {
        return searchContent
          ? buildContentSearchCommand(contentOpts, tools, legacy)
          : buildFilenameSearchCommand(filenameOpts, tools, legacy);
      } catch (err) {
        throw new SFTPError(`This regular expression cannot be used: ${(err as Error).message}`);
      }
    };
    let built = build(false);

    infoLog('search-exec', 'strategy-selected', {
      connectionId: this.id, tool: built.tool, strategy: describeStrategy(built.tool, tools),
      nativeMode, searchContent,
    });
    diagLog('search-exec', 'command-built', {
      connectionId: this.id, tool: built.tool, isNative: built.isNative,
      command: built.command, paths: searchPaths.length,
    });

    let outcome = await this._execSearch(built, execOptions);
    live?.flush();
    let problems = parseSearchStderr(outcome.stderrText, searchPaths);

    // Runtime fallback: a native tool that errored or silently produced nothing
    // (a tool error on stderr; an unreadable folder is none) gets exactly ONE legacy
    // retry. Mark it degraded so later searches on this connection skip it (no wasted
    // failing round trip), unless the regex is to blame and not the tool.
    if (built.isNative && !live?.used && !outcome.refused && this.state === ConnectionState.Connected && shouldFallbackToLegacy({
      resultCount: outcome.results.length, stderrText: problems.toolError,
      aborted: outcome.aborted, execError: outcome.execError,
    })) {
      infoLog('search-fallback', 'native-tool-fallback', {
        connectionId: this.id, tool: built.tool,
        reason: outcome.execError ? 'exec-error' : 'zero-with-stderr',
        stderr: outcome.stderrText.slice(0, 200),
      });
      if (!(searchContent && regex) || outcome.execError) this._markToolDegraded(built.tool);
      built = build(true);
      outcome = await this._execSearch(built, execOptions);
      live?.flush();
      problems = parseSearchStderr(outcome.stderrText, searchPaths);
    }

    if (outcome.aborted) return [];
    if (outcome.execError) {
      // The legacy command itself failed — preserve the historical reject.
      infoLog('search-exec', 'exec-error', { connectionId: this.id, tool: built.tool, errorMessage: outcome.errorMessage });
      throw new SFTPError(`Search failed: ${outcome.errorMessage || 'unknown error'}`);
    }
    if (outcome.results.length === 0 && problems.toolError) {
      infoLog('search-exec', 'tool-error', { connectionId: this.id, tool: built.tool, stderr: outcome.stderrText.slice(0, 200) });
      throw new SFTPError(searchContent && regex && !/terminated by signal/.test(problems.toolError)
        ? `This regular expression cannot be used: ${problems.toolError}`
        : `Search failed: ${problems.toolError}`);
    }
    // At the limit the rest is left out anyway, and the closed pipe can make a tool complain.
    // Exactly as many rows as wanted are not the limit when the command could send one more.
    const cut = stopAt > 0 ? outcome.limited : validatedMaxResults > 0 && outcome.results.length >= validatedMaxResults;
    const failed = cut ? '' : problems.toolError;
    if (failed) {
      infoLog('search-exec', 'tool-error', { connectionId: this.id, tool: built.tool, stderr: outcome.stderrText.slice(0, 200), resultCount: outcome.results.length });
    }
    if (problems.missing.length > 0 || problems.unreadable.length > 0 || failed) {
      options.onSkipped?.({ missing: problems.missing, unreadable: problems.unreadable, ...(failed ? { failed } : {}) });
    }

    infoLog('search-exec', 'exec-done', {
      connectionId: this.id, tool: built.tool, durationMs: Date.now() - t0,
      bytesReceived: outcome.bytesReceived, lineCount: outcome.lineCount,
      resultCount: outcome.results.length, droppedNoLineNum: outcome.droppedNoLineNum,
      truncated: validatedMaxResults > 0 && outcome.results.length >= validatedMaxResults, filesRead,
    });
    if (outcome.limited) options.onLimit?.();
    if (outcome.results.length === 0) {
      infoLog('search-exec', 'zero-results', {
        connectionId: this.id, tool: built.tool,
        stderrEmpty: outcome.stderrText.trim().length === 0,
        stderr: outcome.stderrText.slice(0, 200),
      });
    }

    return live ? outcome.results : this._enrichAndSort(outcome.results, signal);
  }

  /** searchFiles() on a Windows server. Row number `stopAt` only tells that there are more. */
  private async _searchWindows(
    options: WindowsSearchOptions,
    stopAt: number,
    onSkipped?: (skipped: { missing: string[]; unreadable: string[]; failed?: string }) => void,
  ): Promise<{ rows: SearchResultRow[]; limited: boolean }> {
    const t0 = Date.now();
    const { searchContent, maxResults, signal } = options;
    // The command itself is encoded, so the log says what it does
    logSSHCommand(this.host.name, `powershell.exe (search ${searchContent ? 'contents' : 'names'} in ${options.searchPaths.join(', ')} for ${options.pattern})`);
    let found: WindowsSearchOutcome;
    const release = await this._windowsSearches.acquire();
    try {
      if (signal?.aborted) return { rows: [], limited: false };
      found = await searchWindowsServer((command) => this._execChannel(command), options);
    } catch (err) {
      infoLog('search-exec', 'exec-error', { connectionId: this.id, tool: 'powershell', errorMessage: (err as Error).message });
      throw new SFTPError((err as Error).message);
    } finally {
      release();
    }
    if (found.aborted || signal?.aborted) return { rows: [], limited: false };
    const { rows, missing, unreadable, failed } = found;
    const limited = stopAt > 0 && rows.length >= stopAt;
    if (limited) rows.length = stopAt - 1;
    infoLog('search-exec', 'exec-done', {
      connectionId: this.id, tool: 'powershell', durationMs: Date.now() - t0, resultCount: rows.length,
      missing: missing.length, unreadable: unreadable.length, failed: failed.slice(0, 200),
      truncated: limited || (maxResults > 0 && rows.length >= maxResults),
    });
    if (missing.length > 0 || unreadable.length > 0 || failed) {
      onSkipped?.({ missing, unreadable, ...(failed ? { failed } : {}) });
    }
    return { rows, limited };
  }

  /**
   * Opt-in indexed filename search via plocate/locate. MUCH faster than a live
   * find (the OS keeps a trigram index) but STALE — it can miss files created
   * since the last `updatedb` and list deleted ones. The UI must surface that.
   *
   * Returns null when no index tool exists or the lookup fails (e.g. no DB) so
   * the caller can fall back to a live filename search. Results are anchored to
   * `basePath`, matched on the file name and filtered by the include and exclude
   * patterns, exactly like the live search.
   */
  searchIndexed(basePath: string, pattern: string, options: IndexSearchOptions = {}): Promise<IndexSearchResult | null> {
    return this._whileAnswering(options.signal, (signal) => this._searchIndexed(basePath, pattern, { ...options, signal }));
  }

  private async _searchIndexed(basePath: string, pattern: string, options: IndexSearchOptions): Promise<IndexSearchResult | null> {
    if (this.state !== ConnectionState.Connected || !this._client) {
      throw new SFTPError('Not connected');
    }
    const { caseSensitive = false, maxResults = 2000, signal } = options;
    if (this._isWindowsServer) return null; // no such index there: a live search
    const found = await this.getRemoteSearchTools();
    const tools = this._sudoMode ? toolsForRoot(found) : found;
    const toolName: 'plocate' | 'locate' = tools.plocate ? 'plocate' : 'locate';
    const built = buildLocateCommand(basePath, pattern, caseSensitive, tools);
    if (!built) {
      infoLog('search-tools', 'indexed-search-unavailable', { connectionId: this.id, basePath });
      return null; // no locate/plocate → caller falls back to live find
    }
    if (signal?.aborted) return { results: [], dbMTimeMs: null, tool: toolName };

    infoLog('search-tools', 'indexed-search', { connectionId: this.id, tool: toolName, basePath });
    const outcome = await this._execSearch(built, { searchContent: false, signal });
    if (outcome.aborted) return { results: [], dbMTimeMs: null, tool: toolName };
    if (outcome.execError || (outcome.results.length === 0 && outcome.stderrText.trim())) {
      // Missing DB / locate error → tell the caller to use a live search instead.
      infoLog('search-fallback', 'indexed-search-failed', {
        connectionId: this.id, errorMessage: outcome.errorMessage, stderr: outcome.stderrText.slice(0, 200),
      });
      return null;
    }

    const prefix = basePath.endsWith('/') ? basePath : basePath + '/';
    const nameMatches = createNameMatcher(pattern, caseSensitive);
    const pathFilter = createPathFilter(options.filePattern ?? '', options.excludePattern ?? '', basePath);
    const limit = validateMaxResults(maxResults) || Infinity;
    const before = outcome.results.length;
    const anchored = [...new Set(outcome.results.map((r) => r.path))].map((path): SearchResultRow => ({ path }))
      .filter((r) => r.path.startsWith(prefix)
        && nameMatches(r.path.slice(r.path.lastIndexOf('/') + 1))
        && pathFilter.accepts(r.path.slice(prefix.length)))
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, limit);
    infoLog('search-exec', 'locate-anchor-filter', { connectionId: this.id, tool: toolName, before, after: anchored.length });

    const results = await this._enrichAndSort(anchored, signal);
    const dbMTimeMs = await this._getIndexDbAge();
    return { results, dbMTimeMs, tool: toolName };
  }

  /** Best-effort locate-database mtime in epoch ms (for the staleness hint). */
  private async _getIndexDbAge(): Promise<number | null> {
    try {
      const out = (await this.exec(shCommand(buildIndexStalenessCommand()))).trim();
      // %Y prints integer epoch seconds; convert to ms.
      const secs = parseInt(out, 10);
      return Number.isFinite(secs) && secs > 0 ? secs * 1000 : null;
    } catch {
      return null;
    }
  }

  /**
   * Run a single built search command and parse its output. Never rejects —
   * resolves with an outcome object so the caller can decide whether to fall
   * back to the legacy command. Honors the abort signal (SIGTERM + close). Rows and progress
   * are told when they arrive. Row number `stopAt` ends the command and is left out: it only
   * tells that there are more (`limited`).
   */
  private _execSearch(
    built: BuiltSearchCommand,
    opts: {
      searchContent: boolean; signal?: AbortSignal; stopAt?: number; accepts?: (path: string) => boolean;
      onRow?: (row: SearchResultRow) => void; onFilesRead?: (files: number) => void;
    },
  ): Promise<{
    results: SearchResultRow[];
    limited: boolean;
    stderrText: string;
    execError: boolean;
    errorMessage?: string;
    aborted: boolean;
    refused?: boolean; // by sudo: another command would be, too
    lineCount: number;
    bytesReceived: number;
    droppedNoLineNum: number;
  }> {
    const { searchContent, signal, stopAt = 0 } = opts;
    const script = MARK_STDERR + endWithInput(built.command);
    const command = shCommandWithMarker(script);
    const password = this._sudoMode ? this._sudoPassword : null;
    logSSHCommand(this.host.name, `${password ? '[sudo] ' : ''}${command}`);

    const empty = () => ({
      results: [] as SearchResultRow[], limited: false, stderrText: '',
      execError: false, aborted: false, lineCount: 0, bytesReceived: 0, droppedNoLineNum: 0,
    });

    return new Promise((resolve) => {
      const started = password ? this._openSudoChannel(withMarker(script), password, signal) : this._execChannel(command);
      started.then((stream) => {
        stream.write('\n'); // see endWithInput()
        const endCommand = () => {
          // sudo hands a signal to the first sh only, and what that has started would go on.
          // The end of the input ends all of it
          if (!password) try { stream.signal('TERM'); } catch { /* signal not supported */ }
          stream.close();
        };
        if (signal?.aborted) {
          endCommand();
          resolve({ ...empty(), aborted: true });
          return;
        }

        let aborted = false;
        const onAbort = () => {
          aborted = true;
          endCommand();
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        let settled = false;
        const settle = (val: Awaited<ReturnType<SSHConnection['_execSearch']>>) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(val);
        };

        const results: SearchResultRow[] = [];
        const output = this._createRowParser(searchContent, built.tool, (row) => {
          if (settled || opts.accepts?.(row.path) === false) return;
          results.push(row);
          opts.onRow?.(row);
          if (results.length === stopAt) {
            results.pop();
            endCommand();
            settle(outcome(true));
          }
        });
        const errorChunks: Buffer[] = [];
        const errorText = () => {
          const errors = Buffer.concat(errorChunks).toString('utf8');
          return (outputAfterMarker(errors) ?? errors).replace(FILES_READ_LINES, '');
        };
        const outcome = (limited: boolean, stderrText = errorText()) => ({
          results, limited, stderrText, execError: false, aborted: false,
          lineCount: output.lineCount, bytesReceived: output.bytesReceived, droppedNoLineNum: output.droppedNoLineNum,
        });

        stream.on('error', (err: Error) => {
          infoLog('search-exec', 'stream-error', { connectionId: this.id, errorMessage: err.message });
          settle({ ...empty(), execError: true, errorMessage: err.message, stderrText: Buffer.concat(errorChunks).toString('utf8') });
        });
        stream.stderr.on('error', (err: Error) => {
          settle({ ...empty(), execError: true, errorMessage: err.message });
        });
        // ssh2 ends the connection when pings get no answer, and on a slow link the answer waits behind
        // megabytes of rows. Output shows as well that the server is there.
        const alive = () => (this._client as unknown as { _resetKA?: () => void } | null)?._resetKA?.();
        stream.on('data', alive);
        stream.stderr.on('data', alive);
        stream.on('data', (data: Buffer) => { if (!aborted && !settled) output.add(data); });
        let filesRead = 0;
        let lastLine = '';
        stream.stderr.on('data', (data: Buffer) => {
          errorChunks.push(data);
          if (opts.onFilesRead && !aborted && !settled) {
            const said = lastLine + data.toString('latin1');
            lastLine = said.slice(said.lastIndexOf('\n') + 1);
            const before = filesRead;
            for (const [, files] of said.matchAll(FILES_READ_LINES)) filesRead += Number(files);
            if (filesRead > before) opts.onFilesRead(filesRead);
          }
          diagLog('search-exec', 'stderr-chunk', { connectionId: this.id, tool: built.tool, stderr: data.toString('utf8').slice(0, 200) });
        });

        stream.on('close', (code: number | null | undefined, exitSignal?: string) => {
          if (aborted) { settle({ ...empty(), aborted: true }); return; }
          if (settled) return;
          // Cut off halfway: what arrived so far must not pass for the whole result.
          if (this.hasNoResult(code, exitSignal)) {
            settle({ ...empty(), execError: true, errorMessage: this.noResultMessage() });
            return;
          }
          output.end();
          // Some login shells report a killed command as exit code 128 + signal
          const endedBy = exitSignal || ((code ?? 0) > 128 ? (code ?? 0) - 128 : '');
          const stderrText = errorText() + (endedBy ? `\nsh: terminated by signal ${endedBy}\n` : '');
          if (!output.started) {
            settle({ ...empty(), stderrText, execError: true, errorMessage: `${this.host.name} did not run the search command. ${stderrText.trim()}`.trim() });
            return;
          }
          // The server counts lines, and a file name with a line break in it takes two
          settle(outcome(stopAt > 0 && output.lineCount >= stopAt, stderrText));
        });
      }).catch((err: Error) => {
        resolve({ ...empty(), aborted: !!signal?.aborted, execError: true, errorMessage: err.message, refused: !!password });
      });
    });
  }

  /**
   * Turns the output of a search command into rows while it arrives. The work comes in small
   * pieces, so a huge result cannot trip the extension-host watchdog.
   * Content lines without a line number (notes on binary files) are dropped.
   */
  private _createRowParser(searchContent: boolean, tool: SearchTool, onRow: (row: SearchResultRow) => void) {
    const parser = {
      started: false, bytesReceived: 0, lineCount: 0, droppedNoLineNum: 0,
      add: (data: Buffer) => {
        parser.bytesReceived += data.length;
        // Cut at line ends, as bytes: a chunk can end inside a letter
        const cut = data.lastIndexOf(10) + 1;
        if (cut === 0) {
          if (held < MOST_OF_A_LINE) pieces.push(data);
          held += data.length;
          return;
        }
        const text = Buffer.concat([...pieces, data.subarray(0, cut)]).toString('utf8');
        pieces = cut < data.length ? [data.subarray(cut)] : [];
        held = data.length - cut;
        take(text);
      },
      end: () => { if (pieces.length > 0) parser.add(Buffer.from('\n')); },
    };
    let pieces: Buffer[] = [];
    let held = 0; // bytes of the unfinished line
    let noise = ''; // what the login script printed
    let nameStart = ''; // the first part of a file name with a line break in it
    const take = (text: string) => {
      if (!parser.started) {
        noise += text;
        const own = outputAfterMarker(noise);
        if (own === undefined) return;
        parser.started = true;
        noise = '';
        text = own;
      }
      const lines = text.split('\n');
      lines.pop();
      parser.lineCount += lines.length;
      for (const line of lines) takeLine(line);
    };
    const takeLine = (text: string) => {
      const line = nameStart + text;
      nameStart = '';
      if (!line) return;
      if (searchContent) {
        // grep/rg output: "path NUL line:match", or "path:line:match" from a grep without
        // that option; a name may contain a colon, so that one is split at the line number.
        // ripgrep always writes the NUL: without it the line is a note on a binary file.
        const split = /\0(\d+):/.exec(line) ?? (tool === 'rg' ? null : /:(\d+):/.exec(line));
        if (!split) {
          if (line.startsWith('/') && !/: binary file matches/.test(line)) nameStart = line + '\n';
          else parser.droppedNoLineNum++;
          return;
        }
        onRow({
          path: line.substring(0, split.index),
          line: parseInt(split[1], 10),
          match: line.substring(split.index + split[0].length).trim(),
        });
      } else {
        // find/fd output: just paths, with a NUL byte for a line break in a name
        let trimmedPath = line.replace(/\0/g, '\n');
        if (tool === 'fd' && trimmedPath.length > 1 && trimmedPath.endsWith('/')) {
          trimmedPath = trimmedPath.slice(0, -1);
        }
        onRow({ path: trimmedPath });
      }
    };
    return parser;
  }

  /**
   * Stat-enrich (size/mtime/permissions) up to 30 unique result paths in small
   * batches with event-loop yields, then sort by path then line. Stat errors per
   * file are ignored (deleted/inaccessible files just lack metadata). The rows never wait
   * for details that do not come: a lost connection leaves a stat without an answer.
   */
  private async _enrichAndSort(
    results: SearchResultRow[],
    signal?: AbortSignal,
  ): Promise<SearchResultRow[]> {
    const statsMap = new Map<string, { size: number; modified: Date; permissions: string }>();
    let stopped = false;
    await new Promise<void>((resolve) => {
      const stop = () => {
        stopped = true;
        clearTimeout(timer);
        stateChange.dispose();
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      const timer = setTimeout(stop, SSHConnection.DETAILS_TIME_LIMIT_MS);
      const stateChange = this.onStateChange((state) => { if (state !== ConnectionState.Connected) stop(); });
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted || this.state !== ConnectionState.Connected) stop();
      else void this._loadDetails(results, statsMap, () => stopped).then(stop);
    });

    for (const result of results) {
      const stats = statsMap.get(result.path);
      if (stats) {
        result.size = stats.size;
        result.modified = stats.modified;
        result.permissions = stats.permissions;
      }
    }

    return sortRows(results);
  }

  /** The stat calls of _enrichAndSort(); never rejects. */
  private async _loadDetails(
    results: SearchResultRow[],
    statsMap: Map<string, { size: number; modified: Date; permissions: string }>,
    isStopped: () => boolean,
  ): Promise<void> {
    const pathsToStat = [...new Set(results.map((r) => r.path))].slice(0, 30);
    const STAT_BATCH_SIZE = 5;

    try {
      const sftp = await this.getSFTP();
      for (let i = 0; i < pathsToStat.length; i += STAT_BATCH_SIZE) {
        if (isStopped()) break;
        const batch = pathsToStat.slice(i, i + STAT_BATCH_SIZE);
        await Promise.all(
          batch.map(async (filePath) => {
            try {
              const stats = await new Promise<{ size: number; mtime: number; mode: number }>((res, rej) => {
                sftp.stat(filePath, (err: Error | undefined, s: { size: number; mtime: number; mode: number }) => {
                  if (err) rej(err);
                  else res(s);
                });
              });
              const permissions = ((stats.mode & 0o400) ? 'r' : '-') +
                ((stats.mode & 0o200) ? 'w' : '-') +
                ((stats.mode & 0o100) ? 'x' : '-') +
                ((stats.mode & 0o040) ? 'r' : '-') +
                ((stats.mode & 0o020) ? 'w' : '-') +
                ((stats.mode & 0o010) ? 'x' : '-') +
                ((stats.mode & 0o004) ? 'r' : '-') +
                ((stats.mode & 0o002) ? 'w' : '-') +
                ((stats.mode & 0o001) ? 'x' : '-');
              statsMap.set(filePath, {
                size: stats.size,
                modified: new Date(stats.mtime * 1000),
                permissions,
              });
            } catch {
              // Ignore stat errors for individual files
            }
          })
        );
        await new Promise<void>((r) => setImmediate(r));
      }
    } catch {
      // Ignore if SFTP fails - stats are optional
    }
  }

  /**
   * Dispose of resources
   */
  dispose(): void {
    infoLog('ssh-connect', 'dispose', { connectionId: this.id });
    this.disconnect();
    this._onStateChange.dispose();
  }
}

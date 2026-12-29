import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import SSHConfig from 'ssh-config';
import { IHostConfig, IHostRoute } from '../types';
import { expandPath, validatePort } from '../utils/helpers';
import { pickPrivateKeyPath } from '../utils/keyFilePicker';
import { buildHostId, isEndpointHost, routeFields } from '../utils/hostId';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { fillPath, type TokenValues } from '../utils/sshTokens';
import { withGroups } from './hostGroups';
import { hostNames, proxyCommandText, readSSHConfigTree, type SSHSettings } from './sshConfigFiles';
import { unlinked } from '../utils/notificationText';

/**
 * Resolve a saved host's effective port, defaulting by connection type:
 * FTP → 21, SSH → 22. A saved host may omit `port` (it relies on the default),
 * and `loadSavedHosts` builds the host id with this same type-aware default —
 * so any port comparison against a parsed id MUST use this helper too, or an
 * FTP host on the default port 21 silently fails to match (id says 21, a plain
 * `port || 22` says 22). See issue cluster around FTP host management.
 */
export function effectiveHostPort(h: { port?: number; connectionType?: 'ssh' | 'ftp' }): number {
  return h.port || (h.connectionType === 'ftp' ? 21 : 22);
}

/** A saved host as it is stored in the `sshLite.hosts` setting. */
interface SavedHostRecord extends IHostRoute {
  name: string;
  host: string;
  port?: number;
  username?: string;
  isEndpoint?: boolean;
  privateKeyPath?: string;
  tabLabel?: string;
  connectionType?: 'ssh' | 'ftp';
  secure?: boolean;
  anonymous?: boolean;
}

/** A saved host in an export file, with the defaults filled in. */
type ExportedHostRecord = SavedHostRecord & { port: number; username: string };

/** What the user chose in Edit Host. Nothing is written until {@link HostService.applyHostEdit}. */
export interface IHostEdit {
  /** Every saved record of the server, before and after. */
  changes: Array<{ from: IHostConfig; to: IHostConfig }>;
  /** The edited record after the change. */
  host: IHostConfig;
  /** New private key path, '' when the key was removed, undefined when it did not change. */
  privateKeyPath?: string;
}

/** Keywords in an SSH config file are case-insensitive, but the ssh-config library only knows this spelling. */
const SSH_CONFIG_KEYWORDS = new Map(
  [
    'Host', 'Match', 'HostName', 'HostKeyAlias', 'Port', 'User', 'IdentityFile', 'Include', 'ProxyJump', 'ProxyCommand',
    'UserKnownHostsFile', 'GlobalKnownHostsFile',
  ].map((k): [string, string] => [k.toLowerCase(), k])
);

/** True for a line that starts a `Host` or `Match` block. */
const SSH_CONFIG_BLOCK_START = /^[ \t]*(?:Host|Match)[ \t=]/i;

/**
 * Service for managing SSH host configurations
 * Loads from both ~/.ssh/config and VS Code settings
 */
export class HostService {
  private static _instance: HostService | undefined;
  private readonly _onDidChangeHosts = new vscode.EventEmitter<void>();
  readonly onDidChangeHosts = this._onDidChangeHosts.event;
  private readonly configurationChangeDisposable: vscode.Disposable;
  private savedHostsSignature: string;

  // Cache for SSH config hosts (parsed once, invalidated manually)
  private sshConfigHostsCache: IHostConfig[] | null = null;
  private sshConfigSettingsFor: ((name: string) => SSHSettings) | undefined;
  private sshConfigIsCurrent: () => boolean = () => false;
  /** Host name to the file its `Host` line is in: an included file, or the SSH config file itself. */
  private sshConfigFileOf = new Map<string, string>();
  /** What the four fields above were read from. */
  private sshConfigSource: { path: string; fromWorkspace: boolean } | undefined;

  private constructor() {
    this.savedHostsSignature = this.getSavedHostsSignature();
    this.configurationChangeDisposable = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('sshLite.hosts')) {
        this.notifySavedHostsConfigurationChanged('saved-hosts-configuration-changed');
      }
      if (event.affectsConfiguration('sshLite.sshConfigPath')) {
        this.invalidateCache();
      }
    });
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): HostService {
    if (!HostService._instance) {
      HostService._instance = new HostService();
    }
    return HostService._instance;
  }

  private getSavedHostsSignature(): string {
    const hosts = vscode.workspace.getConfiguration('sshLite').get<unknown[]>('hosts', []);
    return JSON.stringify(hosts);
  }

  private async updateSavedHosts(
    config: vscode.WorkspaceConfiguration,
    hosts: unknown[],
    reason: string
  ): Promise<void> {
    this.savedHostsSignature = this.getSavedHostsSignature();
    await config.update('hosts', hosts, vscode.ConfigurationTarget.Global);
    this.notifySavedHostsConfigurationChanged(reason);

    const setting = config.inspect?.('hosts');
    if (setting?.workspaceValue !== undefined || setting?.workspaceFolderValue !== undefined) {
      void vscode.window.showWarningMessage(
        'The Hosts panel shows the host list from this workspace (sshLite.hosts in its settings). SSH Lite changes ' +
          'only your user settings, so this change is not visible here. Edit the workspace settings to change that list.'
      );
    }
  }

  private notifySavedHostsConfigurationChanged(reason: string): void {
    const nextSignature = this.getSavedHostsSignature();
    if (nextSignature === this.savedHostsSignature) {
      return;
    }
    this.savedHostsSignature = nextSignature;
    this.notifyHostsChanged(reason);
  }

  /**
   * Get all available hosts from both sources (synchronous for instant UI)
   */
  getAllHosts(): IHostConfig[] {
    const sshConfigHosts = this.loadSSHConfigHosts();
    const savedHosts = this.loadSavedHosts();

    // Merge hosts, saved hosts take priority for duplicates
    const hostMap = new Map<string, IHostConfig>();

    for (const host of sshConfigHosts) {
      hostMap.set(host.id, host);
    }

    for (const host of savedHosts) {
      const knownHostsFiles = hostMap.get(host.id)?.knownHostsFiles;
      hostMap.set(host.id, knownHostsFiles ? { ...host, knownHostsFiles } : host);
    }

    return withGroups(Array.from(hostMap.values()).sort((a, b) => a.name.localeCompare(b.name)));
  }

  /**
   * Get the SSH config file path
   */
  getSSHConfigPath(): string {
    const config = vscode.workspace.getConfiguration('sshLite');
    const configPath = config.get<string>('sshConfigPath', '');
    if (configPath) {
      return expandPath(configPath);
    }
    return path.join(os.homedir(), '.ssh', 'config');
  }

  /**
   * True when an opened folder names the SSH config file. Such a file must not say which host
   * keys are trusted, nor put environment variables into a path, which could be on a server.
   */
  private isSSHConfigFromWorkspace(): boolean {
    const setting = vscode.workspace.getConfiguration('sshLite').inspect?.<string>('sshConfigPath');
    const chosen = setting?.workspaceFolderValue ?? setting?.workspaceValue;
    return !!chosen && chosen !== setting?.globalValue;
  }

  /** Forgets what was read from another file, or from this one when somebody else chose it. */
  private currentSSHConfigSource(): { path: string; fromWorkspace: boolean } {
    const now = { path: this.getSSHConfigPath(), fromWorkspace: this.isSSHConfigFromWorkspace() };
    const before = this.sshConfigSource;
    if (before?.path !== now.path || before.fromWorkspace !== now.fromWorkspace) {
      diagLog('host-service', 'ssh-config-source', now);
      this.sshConfigSource = now;
      this.sshConfigHostsCache = null;
      this.sshConfigSettingsFor = undefined;
      this.sshConfigFileOf = new Map();
    }
    return now;
  }

  private sshConfigHost(name: string, settings: SSHSettings, defaultUsername: string, fromWorkspace: boolean): IHostConfig {
    const first = (value: string | string[] | undefined): string | undefined => [value].flat()[0];
    const host = first(settings.HostName) || name;
    const port = parseInt(first(settings.Port) ?? '', 10) || 22;
    const username = first(settings.User) || defaultUsername;
    // As in OpenSSH, the first of the two in the file wins, also when it says "none"
    const via = Object.keys(settings).find((key) => key === 'ProxyJump' || key === 'ProxyCommand');
    const alias = first(settings.HostKeyAlias);
    const inPaths: TokenValues = {
      name, host, port, username,
      hostKeyAlias: alias,
      proxyJump: via === 'ProxyJump' ? first(settings.ProxyJump) : undefined,
    };
    const files = (value: string | string[] | undefined): string[] => [...new Set([value ?? []].flat()
      .filter((file) => file && file.toLowerCase() !== 'none').map((file) => expandPath(fillPath(file, inPaths, fromWorkspace ? {} : process.env))))];
    const keys = files(settings.IdentityFile);
    const { UserKnownHostsFile: user, GlobalKnownHostsFile: system } = settings;
    const tokens: Record<string, string> = { h: host, p: String(port), r: username, n: name, '%': '%' };
    const route = routeFields({
      proxyJump: via === 'ProxyJump' ? first(settings.ProxyJump)?.replace(/%([hprn%])/g, (_text, token: string) => tokens[token]) : undefined,
      proxyCommand: via === 'ProxyCommand' ? proxyCommandText(first(settings.ProxyCommand)!) : undefined,
    });
    return {
      id: buildHostId({ host, port, username, ...route }),
      name,
      host,
      port,
      username,
      privateKeyPath: keys[0],
      ...(keys.length > 1 ? { privateKeyPaths: keys } : {}),
      source: 'ssh-config',
      ...(!fromWorkspace && (user || system || alias)
        ? { knownHostsFiles: { user: user ? files(user) : undefined, system: system ? files(system) : undefined, alias } }
        : {}),
      ...route,
    };
  }

  /**
   * What the SSH config file says about a name, listed there or only covered by a pattern
   * such as `Host *.lan`. A name it does not know at all is taken as the address.
   */
  getSSHConfigHost(name: string, defaultUsername: string): IHostConfig {
    const listed = this.loadSSHConfigHosts().find((h) => h.name === name);
    return listed ?? this.sshConfigHost(name, this.sshConfigSettingsFor?.(name) ?? {}, defaultUsername, this.sshConfigSource!.fromWorkspace);
  }

  /**
   * Load hosts from ~/.ssh/config (with caching for performance)
   */
  private loadSSHConfigHosts(): IHostConfig[] {
    const { path: configPath, fromWorkspace } = this.currentSSHConfigSource();

    if (!fs.existsSync(configPath)) {
      this.sshConfigHostsCache = null;
      this.sshConfigSettingsFor = undefined;
      return [];
    }

    if (this.sshConfigHostsCache !== null && this.sshConfigIsCurrent()) {
      return this.sshConfigHostsCache;
    }

    try {
      const tree = readSSHConfigTree(configPath, {
        parse: (content, file) => this.parseSSHConfig(content, file),
        onUnreadable: (file, error) => {
          infoLog('host-service', 'ssh-config-include-unreadable', { file, message: error.message });
          void vscode.window.showWarningMessage(
            unlinked(`SSH Lite could not read ${file}, which your SSH config includes: ${error.message}. ` +
              'The hosts in that file are not listed. Correct this, then click Refresh Hosts.')
          );
        },
      });
      const hosts = tree.hosts.map(({ name, settings }) => this.sshConfigHost(name, settings, os.userInfo().username, fromWorkspace));

      // Cache the parsed hosts
      this.sshConfigHostsCache = hosts;
      this.sshConfigSettingsFor = tree.settingsFor;
      this.sshConfigIsCurrent = tree.isCurrent;
      this.sshConfigFileOf = new Map(tree.hosts.map(({ name, file }): [string, string] => [name, file]));
      diagLog('host-service', 'ssh-config-read', { hosts: hosts.length });
      return hosts;
    } catch (error) {
      // Not cached: the next refresh reads the file again.
      infoLog('host-service', 'ssh-config-read-failed', { message: (error as Error).message });
      return this.sshConfigHostsCache ?? [];
    }
  }

  /**
   * Parse the SSH config text. One line that cannot be read (an unclosed quote) must not
   * hide every other host: only its block is left out, and the user is told which one.
   */
  private parseSSHConfig(content: string, configPath: string): SSHConfig {
    let parsed: SSHConfig;
    try {
      parsed = SSHConfig.parse(content);
    } catch {
      const readable: string[] = [];
      const unreadable: string[] = [];
      for (const block of content.split(/^(?=[ \t]*(?:Host|Match)[ \t=])/im)) {
        try {
          SSHConfig.parse(block);
          readable.push(block);
        } catch {
          unreadable.push(block.trim().split(/[\r\n]/)[0]);
        }
      }
      parsed = SSHConfig.parse(readable.join(''));
      infoLog('host-service', 'ssh-config-partly-unreadable', { blocks: unreadable.length });
      void vscode.window.showWarningMessage(
        unlinked(`SSH Lite could not read part of ${configPath}: ${unreadable.join(', ')}. ` +
          'The hosts in that part are not listed. Look for a missing closing quote, save the file, then click Refresh Hosts.')
      );
    }

    for (const section of parsed) {
      for (const line of [section, ...((section as { config?: Array<typeof section> }).config ?? [])]) {
        if (line.type === SSHConfig.DIRECTIVE) {
          line.param = SSH_CONFIG_KEYWORDS.get(line.param.toLowerCase()) ?? line.param;
        }
      }
    }
    return parsed;
  }

  /**
   * Invalidate the SSH config cache (call when user modifies SSH config externally)
   */
  invalidateCache(): void {
    this.sshConfigHostsCache = null;
    this.notifyHostsChanged('ssh-config-cache-invalidated');
  }

  /** True when the SSH config file has this account, apart from its entry named `exceptName`. */
  isInSSHConfig(hostId: string, exceptName?: string): boolean {
    return this.loadSSHConfigHosts().some((h) => h.id === hostId && h.name !== exceptName);
  }

  /**
   * Saved hosts from the user settings, the only place SSH Lite writes them. Hosts from
   * workspace settings are listed too, but must never be copied into the user settings.
   */
  private readUserHosts(config: vscode.WorkspaceConfiguration): SavedHostRecord[] {
    const setting = config.inspect?.<SavedHostRecord[]>('hosts');
    const hosts = setting ? setting.globalValue ?? [] : config.get<SavedHostRecord[]>('hosts', []);
    return hosts.map((savedHost) => ({ ...savedHost }));
  }

  /** True when a saved record is the one with this id. */
  private hasId(h: SavedHostRecord, hostId: string): boolean {
    return buildHostId({ ...h, port: effectiveHostPort(h) }) === hostId;
  }

  /**
   * Load saved hosts from VS Code settings
   */
  private loadSavedHosts(): IHostConfig[] {
    const config = vscode.workspace.getConfiguration('sshLite');
    const savedHosts = config.get<SavedHostRecord[]>('hosts', []);

    const validHosts: IHostConfig[] = [];
    for (const host of savedHosts) {
      // Validate required fields - skip invalid entries.
      // An endpoint record (isEndpoint:true) has no username and is allowed; a
      // record with neither a username nor the endpoint flag is malformed -> skip.
      if (!host.name || !host.host || (!host.username && !host.isEndpoint)) {
        const missing = [
          !host.name && 'name',
          !host.host && 'host',
          !host.username && !host.isEndpoint && 'username',
        ].filter(Boolean).join(', ');
        console.warn(`[SSH Lite] Skipping invalid saved host: missing ${missing}. Entry: ${JSON.stringify(host)}`);
        continue;
      }
      const port = effectiveHostPort(host);
      const username = host.username ?? '';
      validHosts.push({
        id: buildHostId({ ...host, port, username }),
        name: host.name,
        host: host.host,
        port,
        username,
        isEndpoint: host.isEndpoint,
        privateKeyPath: host.privateKeyPath ? expandPath(host.privateKeyPath) : undefined,
        tabLabel: host.tabLabel,
        source: 'saved' as const,
        connectionType: host.connectionType,
        secure: host.secure,
        anonymous: host.anonymous,
        ...(host.connectionType === 'ftp' ? {} : routeFields(host)),
      });
    }
    return validHosts;
  }

  /**
   * Save a new host to VS Code settings
   */
  async saveHost(host: Omit<IHostConfig, 'id' | 'source'>): Promise<void> {
    const config = vscode.workspace.getConfiguration('sshLite');
    const savedHosts = this.readUserHosts(config);

    // Check for duplicate. Normalise username to '' so an endpoint (no username)
    // dedups against another endpoint on the same host:port instead of stacking.
    const existingIndex = savedHosts.findIndex(
      (h) => this.hasId(h, buildHostId(host))
    );

    const newHost = {
      name: host.name,
      host: host.host,
      port: host.port,
      username: host.username ?? '',
      isEndpoint: host.isEndpoint,
      privateKeyPath: host.privateKeyPath,
      tabLabel: host.tabLabel,
      connectionType: host.connectionType,
      secure: host.secure,
      anonymous: host.anonymous,
      ...(host.connectionType === 'ftp' ? {} : routeFields(host)),
    };

    if (existingIndex >= 0) {
      savedHosts[existingIndex] = newHost;
    } else {
      savedHosts.push(newHost);
    }

    await this.updateSavedHosts(
      config,
      savedHosts,
      existingIndex >= 0 ? 'saved-host-updated' : 'saved-host-added'
    );
  }

  /**
   * Return saved hosts in their stored (UNEXPANDED) form for export (issue #11).
   *
   * Unlike {@link getAllHosts}, this reads only the user's saved hosts (not
   * `~/.ssh/config` entries, which live in that file) and preserves the raw
   * `privateKeyPath` (e.g. `~/.ssh/id_rsa`) so the export stays portable across
   * machines and operating systems. Invalid entries are skipped.
   */
  getSavedHostsForExport(): ExportedHostRecord[] {
    const config = vscode.workspace.getConfiguration('sshLite');
    const saved = config.get<Partial<SavedHostRecord>[]>('hosts', []);

    const out: ExportedHostRecord[] = [];
    for (const h of saved) {
      if (!h || !h.name || !h.host || (!h.username && !h.isEndpoint)) {
        continue;
      }
      const isFtp = h.connectionType === 'ftp';
      const entry: ExportedHostRecord = {
        name: h.name,
        host: h.host,
        port: effectiveHostPort(h),
        username: h.username ?? '',
      };
      if (h.isEndpoint) {
        entry.isEndpoint = true;
      }
      if (h.privateKeyPath) {
        entry.privateKeyPath = h.privateKeyPath;
      }
      if (h.tabLabel) {
        entry.tabLabel = h.tabLabel;
      }
      if (isFtp) {
        entry.connectionType = 'ftp';
        if (h.secure) {
          entry.secure = true;
        }
        if (h.anonymous) {
          entry.anonymous = true;
        }
      } else {
        Object.assign(entry, routeFields(h));
      }
      out.push(entry);
    }
    return out;
  }

  /**
   * Return EVERY connection the user sees in the Hosts panel for export
   * (issue #11). This is the union of `~/.ssh/config` hosts and saved hosts —
   * the same set {@link getAllHosts} shows — deduped by `host:port:username`.
   *
   * Saved hosts keep their raw (unexpanded `~`) key path; `~/.ssh/config` hosts
   * have their expanded key path collapsed back to `~` so the export is portable
   * to another machine/OS. A saved host takes priority over an ssh-config host
   * with the same id (matching {@link getAllHosts}).
   */
  getAllHostsForExport(): ExportedHostRecord[] {
    const home = os.homedir();
    const collapse = (p?: string): string | undefined => {
      if (!p) {
        return undefined;
      }
      if (p === home) {
        return '~';
      }
      if (p.startsWith(home + path.sep) || p.startsWith(home + '/')) {
        return '~' + p.slice(home.length).split(path.sep).join('/');
      }
      return p;
    };

    // Raw saved hosts (unexpanded paths), keyed by id for fidelity + priority.
    const savedRaw = new Map<string, ExportedHostRecord>();
    for (const h of this.getSavedHostsForExport()) {
      savedRaw.set(buildHostId(h), h);
    }

    const out: ExportedHostRecord[] = [];
    const seen = new Set<string>();
    // getAllHosts() already merges both sources and dedupes by id (saved wins).
    for (const h of this.getAllHosts()) {
      const id = h.id;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);

      const saved = savedRaw.get(id);
      if (saved) {
        out.push(saved); // raw, portable, includes tabLabel
        continue;
      }
      const entry: ExportedHostRecord = {
        name: h.name,
        host: h.host,
        port: h.port,
        username: h.username,
        ...routeFields(h),
      };
      const collapsed = collapse(h.privateKeyPath);
      if (collapsed) {
        entry.privateKeyPath = collapsed;
      }
      if (h.tabLabel) {
        entry.tabLabel = h.tabLabel;
      }
      out.push(entry);
    }
    return out;
  }

  /**
   * Import saved hosts from an exported list (issue #11).
   *
   * - `replace`: overwrite the saved-hosts list entirely with the imported set.
   * - `merge`: upsert each imported host by the `host:port:username` key (the
   *   same key {@link saveHost}/{@link removeHost} use), keeping every existing
   *   host that is not overwritten.
   *
   * Only the whitelisted host fields are persisted (no secrets, no stray keys),
   * and entries missing required fields (name/host, and a username or the
   * endpoint flag) are skipped.
   * Returns how many entries were added vs updated.
   */
  async importSavedHosts(
    hosts: SavedHostRecord[],
    mode: 'merge' | 'replace'
  ): Promise<{ added: number; updated: number }> {
    // Whitelist + validate incoming entries (mirror loadSavedHosts' guard).
    const sanitized: SavedHostRecord[] = [];
    for (const h of hosts || []) {
      if (!h || !h.name || !h.host || (!h.username && !h.isEndpoint)) {
        continue;
      }
      const entry: SavedHostRecord = {
        name: h.name,
        host: h.host,
        port: effectiveHostPort(h),
        username: h.username ?? '',
      };
      if (h.isEndpoint) {
        entry.isEndpoint = true;
      }
      if (h.privateKeyPath) {
        entry.privateKeyPath = h.privateKeyPath;
      }
      if (h.tabLabel) {
        entry.tabLabel = h.tabLabel;
      }
      if (h.connectionType === 'ftp') {
        entry.connectionType = 'ftp';
        if (h.secure) {
          entry.secure = true;
        }
        if (h.anonymous) {
          entry.anonymous = true;
        }
      } else {
        Object.assign(entry, routeFields(h));
      }
      sanitized.push(entry);
    }

    const config = vscode.workspace.getConfiguration('sshLite');

    if (mode === 'replace') {
      await this.updateSavedHosts(config, sanitized, 'saved-hosts-import-replaced');
      return { added: sanitized.length, updated: 0 };
    }

    // merge: upsert by host:port:username, preserve everything else.
    const merged = this.readUserHosts(config);
    const keyOf = (h: SavedHostRecord): string => buildHostId({ ...h, port: effectiveHostPort(h) });
    const indexByKey = new Map<string, number>();
    merged.forEach((h, i) => indexByKey.set(keyOf(h), i));

    let added = 0;
    let updated = 0;
    for (const entry of sanitized) {
      const k = keyOf(entry);
      const at = indexByKey.get(k);
      if (at !== undefined) {
        merged[at] = entry;
        updated++;
      } else {
        indexByKey.set(k, merged.length);
        merged.push(entry);
        added++;
      }
    }

    await this.updateSavedHosts(config, merged, 'saved-hosts-import-merged');
    return { added, updated };
  }

  /**
   * Remove a host from VS Code settings
   */
  async removeHost(hostId: string): Promise<void> {
    const config = vscode.workspace.getConfiguration('sshLite');
    const filtered = this.readUserHosts(config).filter((h) => !this.hasId(h, hostId));

    await this.updateSavedHosts(config, filtered, 'saved-host-removed');
  }

  /** The file the `Host` line of this name is in: the SSH config file or one it includes. */
  getSSHConfigFileOf(hostName: string): string {
    this.loadSSHConfigHosts();
    const { path: configPath } = this.currentSSHConfigSource();
    return this.sshConfigFileOf.get(hostName) ?? configPath;
  }

  /**
   * Remove a host from the SSH config file it is in. When its `Host` line lists several names,
   * only this name goes. Everything else in the file stays as it was typed.
   */
  async removeHostFromSSHConfig(hostName: string): Promise<void> {
    const configPath = this.getSSHConfigFileOf(hostName);
    const lines = fs.readFileSync(configPath, 'utf-8').split(/(?<=\n)/);
    const namesOn = (line: string): string[] => {
      try {
        return /^[ \t]*Host[ \t=]/i.test(line) ? hostNames((SSHConfig.parse(line)[0] as { value?: unknown }).value) : [];
      } catch {
        return []; // unreadable line, not listed in the panel either
      }
    };

    const start = lines.findIndex((line) => namesOn(line).includes(hostName));
    if (start < 0) {
      throw new Error(`"${hostName}" was not found in ${configPath}. Click Refresh Hosts and try again.`);
    }
    if (namesOn(lines[start]).length > 1) {
      const [, keyword, names] = /^([ \t]*Host[ \t]*=?)([\s\S]*)$/i.exec(lines[start])!;
      const name = hostName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      lines[start] = keyword + names.replace(new RegExp(`(^|[ \\t]+)"?${name}"?(?=\\s|$)`), '');
    } else {
      let end = lines.findIndex((line, i) => i > start && SSH_CONFIG_BLOCK_START.test(line));
      if (end < 0) {
        end = lines.length;
      }
      // A comment at the start of a line after the last option describes the next block.
      let last = end - 1;
      while (last > start && /^(?:#|\s*$)/.test(lines[last])) {
        last--;
      }
      const comment = lines.findIndex((line, i) => i > last && i < end && line.startsWith('#'));
      lines.splice(start, (comment < 0 ? end : comment) - start);
    }
    fs.writeFileSync(configPath, lines.join(''), 'utf-8');
    this.invalidateCache();
  }

  /**
   * Rename the display name of one saved host, or of several (all records of one server)
   */
  async renameHost(hostIds: string | readonly string[], newName: string): Promise<void> {
    await this.changeSavedHosts(hostIds, 'saved-host-renamed', (host) => {
      host.name = newName;
    });
  }

  /**
   * Set or clear the tab label for one saved host, or for several (all records of one server)
   */
  async setTabLabel(hostIds: string | readonly string[], tabLabel: string | undefined): Promise<void> {
    await this.changeSavedHosts(hostIds, 'saved-host-tab-label-changed', (host) => {
      if (tabLabel) {
        host.tabLabel = tabLabel;
      } else {
        delete host.tabLabel;
      }
    });
  }

  private async changeSavedHosts(
    hostIds: string | readonly string[],
    reason: string,
    change: (host: SavedHostRecord) => void
  ): Promise<void> {
    const config = vscode.workspace.getConfiguration('sshLite');
    const savedHosts = this.readUserHosts(config);
    savedHosts.filter((h) => [hostIds].flat().some((id) => this.hasId(h, id))).forEach(change);
    await this.updateSavedHosts(config, savedHosts, reason);
  }

  private notifyHostsChanged(reason: string): void {
    diagLog('host-service', 'hosts-changed', { reason });
    this._onDidChangeHosts.fire();
  }

  dispose(): void {
    this.configurationChangeDisposable.dispose();
    this._onDidChangeHosts.dispose();
    if (HostService._instance === this) {
      HostService._instance = undefined;
    }
  }

  /**
   * Prompt user to add a new host. `askRoute` asks how an SSH server is reached.
   */
  async promptAddHost(
    askRoute?: (server: Pick<IHostConfig, 'name' | 'host' | 'port' | 'username'>) => Promise<{ route: IHostRoute; keepPassword?: () => Promise<void> } | undefined>
  ): Promise<IHostConfig | undefined> {
    // Protocol is the first decision: it changes every later prompt (port,
    // auth, FTP options) and which connection class is built.
    const typePick = await vscode.window.showQuickPick(
      [
        { label: 'SSH / SFTP', description: 'Secure shell - full feature set', value: 'ssh' as const },
        { label: 'FTP / FTPS', description: 'File transfer only (browse, edit, upload/download)', value: 'ftp' as const },
      ],
      { title: 'Connection type', placeHolder: 'Choose how to connect', ignoreFocusOut: true }
    );
    if (!typePick) {
      return undefined;
    }
    const connectionType = typePick.value;
    const isFtp = connectionType === 'ftp';

    const name = (await vscode.window.showInputBox({
      prompt: 'Enter a display name for this host',
      placeHolder: 'My Server',
      ignoreFocusOut: true,
    }))?.trim();

    if (!name) {
      return undefined;
    }

    const host = (await vscode.window.showInputBox({
      prompt: 'Enter hostname or IP address',
      placeHolder: 'example.com or 192.168.1.1',
      ignoreFocusOut: true,
    }))?.trim();

    if (!host) {
      return undefined;
    }

    const portStr = await vscode.window.showInputBox({
      prompt: isFtp ? 'Enter FTP port' : 'Enter SSH port',
      value: isFtp ? '21' : '22',
      ignoreFocusOut: true,
      validateInput: validatePort,
    });

    if (!portStr) {
      return undefined;
    }

    const port = parseInt(portStr, 10);

    const way = isFtp || !askRoute ? { route: {} } : await askRoute({ name, host, port, username: '' });
    if (!way) {
      return undefined;
    }

    // FTPS (TLS) is an ENDPOINT-level property (it describes the server, not the
    // account), so it stays in the Add Host wizard. The account itself — username
    // plus password or key+passphrase — is NOT collected here.
    let secure: boolean | undefined;
    if (isFtp) {
      const securePick = await vscode.window.showQuickPick(
        [
          { label: 'Plain FTP', description: 'Unencrypted — credentials sent in clear text', value: false },
          { label: 'FTPS (explicit TLS)', description: 'Encrypted control and data connection', value: true },
        ],
        { title: 'FTP security', placeHolder: 'Use TLS?', ignoreFocusOut: true }
      );
      if (!securePick) {
        return undefined;
      }
      secure = securePick.value;
    }

    // A host is saved as a server ENDPOINT (host:port, no account yet). Username
    // and credentials are added per-account under it via "Add User...", where the
    // user enters a password or browses a private key (with passphrase). This is
    // why Add Host no longer asks for a username or a key.
    const hostConfig: Omit<IHostConfig, 'id' | 'source'> = {
      name,
      host,
      port,
      username: '',
      isEndpoint: true,
      connectionType,
      secure: isFtp ? secure : undefined,
      ...way.route,
    };

    await this.saveHost(hostConfig);
    await way.keepPassword?.();

    return {
      ...hostConfig,
      id: buildHostId(hostConfig),
      source: 'saved',
    };
  }

  /**
   * Prompt for FTP-specific options (security + login). Returns undefined if the
   * user cancels. For anonymous login the username is forced to 'anonymous'.
   */
  private async promptFtpOptions(
    current?: { secure?: boolean; anonymous?: boolean; username?: string; isEndpoint?: boolean }
  ): Promise<{ secure: boolean; anonymous: boolean; username: string } | undefined> {
    const securePick = await vscode.window.showQuickPick(
      [
        { label: 'Plain FTP', description: 'Unencrypted — credentials sent in clear text', value: false },
        { label: 'FTPS (explicit TLS)', description: 'Encrypted control and data connection', value: true },
      ],
      {
        title: 'FTP security',
        placeHolder: current?.secure ? 'Currently: FTPS' : 'Use TLS?',
        ignoreFocusOut: true,
      }
    );
    if (!securePick) {
      return undefined;
    }

    const authPick = await vscode.window.showQuickPick(
      [
        { label: 'Username and password', value: 'user' as const },
        { label: 'Anonymous', description: 'Log in as "anonymous"', value: 'anon' as const },
      ],
      { title: 'FTP login', placeHolder: 'How to authenticate', ignoreFocusOut: true }
    );
    if (!authPick) {
      return undefined;
    }
    const anonymous = authPick.value === 'anon';

    let username = 'anonymous';
    if (!anonymous) {
      const entered = await this.promptUsername(
        current?.isEndpoint || (current?.username && current.username !== 'anonymous')
          ? current.username
          : os.userInfo().username,
        current?.isEndpoint
      );
      if (entered === undefined) {
        return undefined;
      }
      username = entered;
    }

    return { secure: securePick.value, anonymous, username };
  }

  /**
   * Ask for the user name. A server without accounts may keep it empty; for an account an
   * empty answer cancels.
   */
  private async promptUsername(value: string | undefined, isEndpoint?: boolean): Promise<string | undefined> {
    const entered = await vscode.window.showInputBox({
      prompt: isEndpoint ? 'Enter username, or leave empty and use Add User later' : 'Enter username',
      value,
      ignoreFocusOut: true,
    });
    return entered?.trim() || (isEndpoint && entered !== undefined ? '' : undefined);
  }

  /**
   * Prompt user to edit a host. Nothing is written: pass the result to {@link applyHostEdit}.
   *
   * `serverHosts` are the saved records of the same server. Name, address, port and
   * protocol belong to the server, so they change for all of them; user, key and FTP login
   * change only for `hostConfig`.
   */
  async promptEditHost(
    hostConfig: IHostConfig,
    serverHosts: readonly IHostConfig[] = [hostConfig]
  ): Promise<IHostEdit | undefined> {
    const currentType = hostConfig.connectionType ?? 'ssh';
    const typePick = await vscode.window.showQuickPick(
      [
        { label: 'SSH / SFTP', description: currentType === 'ssh' ? 'Current' : undefined, value: 'ssh' as const },
        { label: 'FTP / FTPS', description: currentType === 'ftp' ? 'Current' : undefined, value: 'ftp' as const },
      ],
      { title: 'Connection type', placeHolder: 'Choose how to connect', ignoreFocusOut: true }
    );
    if (!typePick) {
      return undefined;
    }
    const connectionType = typePick.value;
    const isFtp = connectionType === 'ftp';

    const name = (await vscode.window.showInputBox({
      prompt: 'Enter a display name for this host',
      value: hostConfig.name,
      ignoreFocusOut: true,
    }))?.trim();

    if (!name) {
      return undefined;
    }

    const host = (await vscode.window.showInputBox({
      prompt: 'Enter hostname or IP address',
      value: hostConfig.host,
      ignoreFocusOut: true,
    }))?.trim();

    if (!host) {
      return undefined;
    }

    const portStr = await vscode.window.showInputBox({
      prompt: isFtp ? 'Enter FTP port' : 'Enter SSH port',
      value: hostConfig.port.toString(),
      ignoreFocusOut: true,
      validateInput: validatePort,
    });

    if (!portStr) {
      return undefined;
    }

    const port = parseInt(portStr, 10);

    let username: string | undefined;
    let privateKeyPath: string | undefined;
    let secure: boolean | undefined;
    let anonymous: boolean | undefined;

    if (isFtp) {
      const ftp = await this.promptFtpOptions({
        secure: hostConfig.secure,
        anonymous: hostConfig.anonymous,
        username: hostConfig.username,
        isEndpoint: hostConfig.isEndpoint,
      });
      if (!ftp) {
        return undefined;
      }
      username = ftp.username;
      secure = ftp.secure;
      anonymous = ftp.anonymous;
    } else {
      username = await this.promptUsername(hostConfig.username, hostConfig.isEndpoint);
      if (username === undefined) {
        return undefined;
      }
      if (username) {
        // Edit flow: never silently drop the existing key. The picker offers
        // "Keep current key" as the first choice, and cancelling (undefined) also
        // keeps it; only the explicit "No key" choice ('') removes it.
        const pickedKey = await pickPrivateKeyPath({
          title: 'Private key (Keep / Browse / Type, or No key for password auth)',
          initialPath: hostConfig.privateKeyPath || '',
          current: hostConfig.privateKeyPath || undefined,
          optional: true,
        });
        privateKeyPath = pickedKey === undefined ? hostConfig.privateKeyPath : (pickedKey || undefined);
      }
    }

    const changes = serverHosts.map((from) => {
      const to: IHostConfig = { ...from, name, host, port, connectionType, secure: isFtp ? secure : undefined };
      if (from.id === hostConfig.id) {
        to.username = username;
        to.isEndpoint = username ? undefined : true;
        to.privateKeyPath = privateKeyPath;
        to.anonymous = isFtp ? anonymous : undefined;
      }
      to.id = buildHostId(to);
      return { from, to };
    });

    const others = this.getAllHosts().filter((h) => !serverHosts.some((s) => s.id === h.id));
    const taken = changes.find(
      ({ to }) =>
        !isEndpointHost(to) &&
        (others.some((h) => h.id === to.id) || changes.some((other) => other.to !== to && other.to.id === to.id))
    );
    if (taken) {
      vscode.window.showErrorMessage(
        unlinked(`"${hostConfig.name}" was not changed: ${taken.to.username}@${host}:${port} is already in the Hosts panel. ` +
          'Use another user, host or port, or remove that account first.')
      );
      return undefined;
    }

    const edited = changes.find(({ from }) => from.id === hostConfig.id)!.to;
    return {
      changes,
      host: edited,
      privateKeyPath: edited.privateKeyPath === hostConfig.privateKeyPath ? undefined : edited.privateKeyPath ?? '',
    };
  }

  /**
   * Write an edit from {@link promptEditHost}. All records change in one settings write, so
   * a failed write leaves every account as it was.
   */
  async applyHostEdit(edit: IHostEdit): Promise<void> {
    const config = vscode.workspace.getConfiguration('sshLite');
    const savedHosts = this.readUserHosts(config);
    const changeOf = (h: SavedHostRecord) => edit.changes.find(({ from }) => this.hasId(h, from.id));
    const untouched = savedHosts.filter((h) => !changeOf(h));

    const updated: SavedHostRecord[] = [];
    for (const record of savedHosts) {
      const to = changeOf(record)?.to;
      if (!to) {
        updated.push(record);
        continue;
      }
      if (isEndpointHost(to) && untouched.some((h) => this.hasId(h, to.id))) {
        continue; // the server at the new address already has its own endpoint record
      }
      const { name, host, port, username, isEndpoint, connectionType, secure, anonymous } = to;
      const next: SavedHostRecord = {
        ...record, name, host, port, username, isEndpoint, connectionType, secure, anonymous,
        proxyJump: to.proxyJump, proxyUrl: to.proxyUrl, proxyCommand: to.proxyCommand,
      };
      if (edit.host === to && edit.privateKeyPath !== undefined) {
        next.privateKeyPath = edit.privateKeyPath || undefined;
      }
      updated.push(next);
    }
    await this.updateSavedHosts(config, updated, 'saved-host-edited');
  }
}

/**
 * What the PuTTY, WinSCP and FileZilla readers share. No VS Code here: text in, findings out.
 * Passwords are never part of a finding.
 */
import * as net from 'net';
import { IHostRoute } from '../types';
import { buildHostId, buildServerKey, defaultPort, routeFields } from '../utils/hostId';

export interface FoundConnection extends IHostRoute {
  name: string;
  host: string;
  port: number;
  /** '' for a server without accounts (`isEndpoint`). */
  username: string;
  isEndpoint?: boolean;
  privateKeyPath?: string;
  group?: string;
  connectionType?: 'ftp';
  secure?: boolean;
  anonymous?: boolean;
}

export interface LeftOut {
  name: string;
  reason: string;
}

export interface ImportFindings {
  connections: FoundConnection[];
  leftOut: LeftOut[];
  warnings: string[];
}

/** The name in messages: with its folder, because two folders can hold the same name. */
export function titleOf({ name, group }: { name: string; group?: string }): string {
  return group ? `${tidy(group)}/${tidy(name)}` : tidy(name);
}

/** An entry as a reader found it, not yet checked. */
export type Draft = Omit<FoundConnection, 'port' | 'username' | 'isEndpoint'> & { port?: number; username?: string };

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** UTF-16 or UTF-8 with a byte order mark, else UTF-8, else the code page of the Windows that wrote it. */
export function decodeText(bytes: Uint8Array, codePage = 'windows-1252'): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder(codePage).decode(bytes);
  }
}

/** Session names as PuTTY and WinSCP store them: bytes as %XX. */
export function unescapeName(text: string, codePage?: string): string {
  const decode = (part: string): string =>
    decodeText(Buffer.from(part.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1'), codePage);
  // The whole name at once: in Asian code pages a letter can end with a plain character, as in %81[
  return /^[\x00-\x7f]*$/.test(text) ? decode(text) : text.replace(/(?:%[0-9A-Fa-f]{2})+/g, decode);
}

/** `user@host` typed into a host field; the user in it wins. */
export function splitUserHost(text: string): { user?: string; host: string } {
  const at = text.lastIndexOf('@');
  return at < 0 ? { host: text.trim() } : { user: text.slice(0, at).trim() || undefined, host: text.slice(at + 1).trim() };
}

/** The host name without brackets, or undefined when it cannot be one. */
export function cleanHost(text: string): string | undefined {
  const host = text.trim().replace(/^\[(.*)\]$/, '$1');
  if (!host || host.startsWith('-') || /[\s,/\\@[\]]/.test(host) || CONTROL.test(host)) {
    return undefined;
  }
  return host.includes(':') && !net.isIPv6(host) ? undefined : host;
}

export function isPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

const inUrl = (host: string): string => (net.isIPv6(host) ? `[${host}]` : host);

/** One jump host as ssh writes it, or undefined when the parts cannot be written that way. */
export function jumpHost(user: string | undefined, host: string, port: number): string | undefined {
  if (!cleanHost(host) || !isPort(port) || (user && (/[\s,]/.test(user) || CONTROL.test(user)))) {
    return undefined;
  }
  return `${user ? `${user}@` : ''}${inUrl(cleanHost(host) as string)}${port === 22 ? '' : `:${port}`}`;
}

/** A proxy address with the user but never a password. */
export function proxyAddress(kind: 'socks5' | 'http', user: string | undefined, host: string, port: number): string {
  return `${kind}://${user ? `${encodeURIComponent(user)}@` : ''}${inUrl(host)}:${port}`;
}

export class Findings implements ImportFindings {
  connections: FoundConnection[] = [];
  readonly leftOut: LeftOut[] = [];
  readonly warnings: string[] = [];
  private readonly warned = new Set<string>();
  private readonly names = new Map<string, string>();
  /** What of an entry is not imported, and the entries that have it. */
  private readonly notImported = new Map<string, Set<string>>();
  private readonly jumpKeys: Array<{ of: string; host: string; port: number; username: string; privateKeyPath: string; proxyJump?: string }> = [];

  leave(name: string, reason: string): void {
    this.leftOut.push({ name: tidy(name), reason });
  }

  warn(message: string): void {
    if (!this.warned.has(message)) {
      this.warned.add(message);
      this.warnings.push(message);
    }
  }

  /** Something the other program saved for an entry and SSH Lite does not take over. */
  skip(name: string, what: string): void {
    this.notImported.set(what, (this.notImported.get(what) ?? new Set()).add(tidy(name)));
  }

  /** Check an entry and keep it, or note why not. */
  add(draft: Draft): void {
    const { name, host: typedHost, port, username, proxyJump, proxyUrl, proxyCommand, ...more } = draft;
    const typed = splitUserHost(typedHost);
    const label = tidy(name) || typed.host;
    const title = titleOf({ name: label, group: more.group });
    const host = cleanHost(typed.host);
    if (!host) {
      return this.leave(title, typed.host ? 'the host name cannot be used' : 'no host name');
    }
    const usedPort = port ?? defaultPort(more.connectionType);
    if (!isPort(usedPort)) {
      return this.leave(title, 'wrong port');
    }
    const user = (typed.user ?? username ?? '').trim();
    if (CONTROL.test(user)) {
      return this.leave(title, 'the user name cannot be used');
    }
    const route = more.connectionType === 'ftp' ? {} : routeFields({ proxyJump, proxyUrl, proxyCommand });
    const connection: FoundConnection = {
      ...more,
      ...route,
      name: label,
      host,
      port: usedPort,
      username: user,
      ...(user ? {} : { isEndpoint: true }),
    };
    const id = buildHostId(connection);
    const first = this.names.get(id);
    if (first !== undefined) {
      return this.leave(title, `same server and user as "${first}"`);
    }
    this.names.set(id, title);
    this.connections.push(connection);
  }

  /** The key file of a jump host. A route holds no key: the jump host needs an entry of its own for it. */
  jumpKey(of: string, key: { host: string; port: number; username: string; privateKeyPath: string; proxyJump?: string }): void {
    if (key.username) {
      this.jumpKeys.push({ of: tidy(of), ...key });
    } else {
      this.warn(`"${tidy(of)}": the key file of its jump host is not imported, because no user is saved for it.`);
    }
  }

  private addJumpHosts(): void {
    for (const { of, ...jump } of this.jumpKeys) {
      const host = cleanHost(jump.host);
      const user = this.connections.some((c) => titleOf(c) === of);
      if (!host || !user) {
        continue; // the entry that needs it was left out
      }
      const id = buildHostId({ ...jump, host });
      const same = this.connections.find((c) => buildHostId(c) === id);
      if (!same) {
        const name = `Jump host ${host}`;
        this.names.set(id, name);
        this.connections.push({ ...routeFields(jump), name, host, port: jump.port, username: jump.username, privateKeyPath: jump.privateKeyPath });
        this.warn(`"${name}" is added to the list because "${of}" goes through it with a key file.`);
      } else if (same.privateKeyPath !== jump.privateKeyPath) {
        this.warn(`"${of}" goes through "${titleOf(same)}" with the key file ${jump.privateKeyPath}, which is not imported; SSH Lite uses what is set for "${titleOf(same)}".`);
      }
    }
    this.jumpKeys.length = 0;
  }

  private warnNotImported(): void {
    const imported = new Set(this.connections.map(titleOf));
    for (const [what, names] of this.notImported) {
      const used = [...names].filter((name) => imported.has(name)).map((name) => `"${name}"`);
      if (used.length) {
        this.warn(`Not imported: ${what} of ${used.slice(0, 10).join(', ')}${used.length > 10 ? ` and ${used.length - 10} more` : ''}.`);
      }
    }
    this.notImported.clear();
  }

  /** Call once after the last entry. */
  finish(): this {
    this.addJumpHosts();
    // A server without accounts says nothing new when the same server is also listed with a user
    const server = (c: FoundConnection): string => `${c.connectionType ?? 'ssh'} ${buildServerKey(c)}`;
    const withUser = new Map(this.connections.filter((c) => !c.isEndpoint).map((c) => [server(c), titleOf(c)]));
    this.connections = this.connections.filter((c) => {
      const other = c.isEndpoint ? withUser.get(server(c)) : undefined;
      if (other !== undefined) {
        this.leave(titleOf(c), `same server as "${other}", which has a user`);
      }
      return other === undefined;
    });
    this.warnNotImported();
    return this;
  }
}

function tidy(name: string): string {
  return name.replace(new RegExp(CONTROL, 'g'), ' ').trim();
}

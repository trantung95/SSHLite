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

/** An entry as a reader found it, not yet checked. */
export type Draft = Omit<FoundConnection, 'port' | 'username' | 'isEndpoint'> & { port?: number; username?: string };

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** UTF-16 or UTF-8 with a byte order mark, else UTF-8, else the Windows Western code page. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Session names as PuTTY and WinSCP store them: bytes as %XX. */
export function unescapeName(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => decodeText(Buffer.from(run.replace(/%/g, ''), 'hex')));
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

  leave(name: string, reason: string): void {
    this.leftOut.push({ name: tidy(name), reason });
  }

  warn(message: string): void {
    if (!this.warned.has(message)) {
      this.warned.add(message);
      this.warnings.push(message);
    }
  }

  /** Check an entry and keep it, or note why not. */
  add(draft: Draft): void {
    const { name, host: typedHost, port, username, proxyJump, proxyUrl, proxyCommand, ...more } = draft;
    const typed = splitUserHost(typedHost);
    const label = tidy(name) || typed.host;
    const host = cleanHost(typed.host);
    if (!host) {
      return this.leave(label, typed.host ? 'the host name cannot be used' : 'no host name');
    }
    const usedPort = port ?? defaultPort(more.connectionType);
    if (!isPort(usedPort)) {
      return this.leave(label, 'wrong port');
    }
    const user = (typed.user ?? username ?? '').trim();
    if (CONTROL.test(user)) {
      return this.leave(label, 'the user name cannot be used');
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
      return this.leave(label, `same server and user as "${first}"`);
    }
    this.names.set(id, label);
    this.connections.push(connection);
  }

  /** A server without accounts says nothing new when the same server is also listed with a user. */
  finish(): this {
    const server = (c: FoundConnection): string => `${c.connectionType ?? 'ssh'} ${buildServerKey(c)}`;
    const withUser = new Map(this.connections.filter((c) => !c.isEndpoint).map((c) => [server(c), c.name]));
    this.connections = this.connections.filter((c) => {
      const other = c.isEndpoint ? withUser.get(server(c)) : undefined;
      if (other !== undefined) {
        this.leave(c.name, `same server as "${other}", which has a user`);
      }
      return other === undefined;
    });
    return this;
  }
}

function tidy(name: string): string {
  return name.replace(new RegExp(CONTROL, 'g'), ' ').trim();
}

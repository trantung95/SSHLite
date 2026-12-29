import * as crypto from 'crypto';
import type { ConnectionType, IHostRoute } from '../types';
import { splitProxyPassword } from './proxyUrl';

/** Minimal shape needed to build a host id. */
export interface HostIdParts extends IHostRoute {
  host: string;
  port?: number;
  username?: string;
  connectionType?: ConnectionType;
}

/** Default port by protocol (ssh 22, ftp 21). */
export function defaultPort(connectionType?: ConnectionType): number {
  return connectionType === 'ftp' ? 21 : 22;
}

/** Text of a route field, or '' when it is absent or turned off ("none", as in an SSH config file). */
function routeText(value: string | undefined): string {
  const text = value?.trim() ?? '';
  return /^none$/i.test(text) ? '' : text;
}

/**
 * The route of a host as it should be stored: only the field in use. When several are set,
 * the jump host wins, then the proxy address, then the proxy command. A password in a proxy
 * address is left out: it must not get into settings, ids or logs.
 */
export function routeFields(h: IHostRoute): IHostRoute {
  const jump = routeText(h.proxyJump);
  // A text without any host (",") is kept: connecting must fail then, not go to the server directly
  const proxyJump = jump.split(',').map((hop) => hop.trim()).filter(Boolean).join(',') || jump;
  if (proxyJump) {
    return { proxyJump };
  }
  const proxyUrl = splitProxyPassword(routeText(h.proxyUrl)).url;
  if (proxyUrl) {
    return { proxyUrl };
  }
  const proxyCommand = routeText(h.proxyCommand);
  return proxyCommand ? { proxyCommand } : {};
}

/** How a host is reached, for a label ("via bastion"); '' for a direct connection. */
export function describeRoute(h: IHostRoute): string {
  const { proxyJump, proxyUrl, proxyCommand } = routeFields(h);
  if (proxyCommand) {
    return 'via a proxy command';
  }
  const text = proxyJump?.split(',').join(', ') ?? proxyUrl;
  return text ? `via ${text}` : '';
}

/**
 * The start of an id that says how the server is reached, '' for a direct connection.
 * The same private address behind two jump hosts is two servers: without this they would
 * share saved passwords, host keys and open files. A host name cannot hold a '/', and the
 * encoded route holds neither '/' nor ':', so the rest of the id parses as before.
 */
function routePrefix(h: HostIdParts): string {
  if (h.connectionType === 'ftp') {
    return '';
  }
  const { proxyJump, proxyUrl, proxyCommand } = routeFields(h);
  const route = proxyJump
    ? `jump ${proxyJump}`
    : proxyUrl
      ? `proxy ${proxyUrl}`
      : proxyCommand // only a hash: a command line can hold a password
        ? `command ${crypto.createHash('sha256').update(proxyCommand).digest('hex').slice(0, 16)}`
        : '';
  return route && `${ROUTE_MARK}${encodeURIComponent(route)}/`;
}

const ROUTE_MARK = 'via=';

/** Key of a server without its accounts: `host:port`, with the route in front if there is one. */
export function buildServerKey(h: HostIdParts): string {
  return `${routePrefix(h)}${h.host}:${h.port ?? defaultPort(h.connectionType)}`;
}

/**
 * Canonical connection/host id: `${host}:${port}:${username}`, and
 * `via=<route>/${host}:${port}:${username}` for a host behind a jump host or a proxy.
 *
 * Username is normalised to '' (never the literal string "undefined"), so an
 * endpoint record (no username) yields `host:port:` rather than
 * `host:port:undefined`. This is the ONLY place ids should be constructed —
 * see `parseHostId` for the matching right-anchored parse.
 */
export function buildHostId(h: HostIdParts): string {
  return `${buildServerKey(h)}:${h.username ?? ''}`;
}

export interface ParsedHostId {
  host: string;
  port: number;
  username: string;
}

/**
 * Parse a host id built by `buildHostId`. Splits from the RIGHT so the username
 * (last segment, may be empty) and port (second-from-last) are unambiguous even
 * when the host itself contains ':' (IPv6, e.g. '::1:22:alice' or '::1:22:').
 *
 * Returns `port: NaN` for a malformed id that lacks two colons.
 */
export function parseHostId(id: string): ParsedHostId {
  if (id.startsWith(ROUTE_MARK) && id.includes('/')) {
    id = id.slice(id.indexOf('/') + 1);
  }
  const lastColon = id.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: id, port: NaN, username: '' };
  }
  const username = id.slice(lastColon + 1);
  const secondColon = id.lastIndexOf(':', lastColon - 1);
  if (secondColon === -1) {
    return { host: id.slice(0, lastColon), port: NaN, username };
  }
  return {
    host: id.slice(0, secondColon),
    port: parseInt(id.slice(secondColon + 1, lastColon), 10),
    username,
  };
}

/** {@link describeRoute} for a server of which only the id is known. */
export function describeIdRoute(id: string): string {
  if (!id.startsWith(ROUTE_MARK) || !id.includes('/')) {
    return '';
  }
  const [, kind, value] = /^(\S+) (.*)$/s.exec(decodeURIComponent(id.slice(ROUTE_MARK.length, id.indexOf('/')))) ?? [];
  return describeRoute(kind === 'jump' ? { proxyJump: value } : kind === 'proxy' ? { proxyUrl: value } : { proxyCommand: value });
}

/** An id as the user reads it: "user@host:port via jump". */
export function describeHostId(id: string): string {
  const { host, port, username } = parseHostId(id);
  const address = Number.isNaN(port) ? id : `${host.includes(':') ? `[${host}]` : host}:${port}`;
  return [username && !Number.isNaN(port) ? `${username}@${address}` : address, describeIdRoute(id)].filter(Boolean).join(' ');
}

/** True when a host config represents an endpoint (a server with no account yet). */
export function isEndpointHost(h: { isEndpoint?: boolean; username?: string }): boolean {
  return h.isEndpoint === true;
}

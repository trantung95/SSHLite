/** PuTTY saved sessions: from the registry (or a .reg export) and from ~/.putty/sessions. */
import { cleanHost, Draft, Findings, jumpHost, proxyAddress, splitUserHost, unescapeName } from './common';
import { RegKey, SESSION_VALUES } from './regFile';

export interface PuttySession {
  name: string;
  values: ReadonlyMap<string, string | number>;
}

const SESSION_KEY = /\\software\\simontatham\\putty\\sessions\\([^\\]+)$/i;

export function puttySessionsFromRegistry(keys: readonly RegKey[]): PuttySession[] {
  return keys.flatMap((key) => {
    const found = SESSION_KEY.exec(key.path);
    return found ? [{ name: unescapeName(found[1]), values: key.values }] : [];
  });
}

/** One file of ~/.putty/sessions: `Name=value` lines, the file name is the session name. */
export function parseUnixSession(fileName: string, content: string): PuttySession {
  const values = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const equals = line.indexOf('=');
    const name = line.slice(0, Math.max(equals, 0));
    if (SESSION_VALUES.has(name)) {
      values.set(name, line.slice(equals + 1));
    }
  }
  return { name: unescapeName(fileName), values };
}

function text(session: PuttySession, name: string): string {
  const value = session.values.get(name);
  return typeof value === 'string' ? value : '';
}

function num(session: PuttySession, name: string): number | undefined {
  const value = session.values.get(name);
  return value === undefined || value === '' ? undefined : Number(value);
}

export function addPuttySessions(sessions: readonly PuttySession[], findings: Findings): void {
  const byName = new Map(sessions.map((s) => [s.name, s]));
  for (const session of sessions) {
    const host = text(session, 'HostName').trim();
    if (session.name === 'Default Settings' && !host) {
      continue;
    }
    const protocol = text(session, 'Protocol') || 'ssh';
    if (protocol !== 'ssh') {
      findings.leave(session.name, `not an SSH session (${protocol})`);
      continue;
    }
    const route = host ? puttyRoute(session, byName, findings) : {};
    if ('problem' in route) {
      findings.leave(session.name, route.problem);
      continue;
    }
    findings.add({
      name: session.name,
      host,
      port: num(session, 'PortNumber'),
      username: text(session, 'UserName'),
      privateKeyPath: text(session, 'PublicKeyFile') || undefined,
      ...route,
    });
  }
}

type Route = Pick<Draft, 'proxyJump' | 'proxyUrl' | 'proxyCommand'> | { problem: string };

/** Numbers of the current `ProxyMethod`; older PuTTY stored `ProxyType` and `ProxySOCKSVersion`. */
function proxyMethod(session: PuttySession): number {
  const method = num(session, 'ProxyMethod');
  if (method !== undefined) {
    return method;
  }
  const type = num(session, 'ProxyType') ?? 0;
  if (type === 1) {
    return 3;
  }
  if (type === 2) {
    return num(session, 'ProxySOCKSVersion') === 4 ? 1 : 2;
  }
  return type === 3 ? 4 : type;
}

/** The route of a session, from PuTTY's proxy settings (WinSCP uses the same ones). */
export function puttyRoute(session: PuttySession, byName: ReadonlyMap<string, PuttySession>, findings: Findings): Route {
  const method = proxyMethod(session);
  const proxyHost = text(session, 'ProxyHost').trim();
  const proxyUser = text(session, 'ProxyUsername');
  switch (method) {
    case 0:
      return {};
    case 2:
    case 3: {
      const host = cleanHost(proxyHost);
      const port = num(session, 'ProxyPort') ?? 80;
      return host
        ? { proxyUrl: proxyAddress(method === 2 ? 'socks5' : 'http', proxyUser, host, port) }
        : { problem: 'uses a proxy without a host name SSH Lite can use' };
    }
    case 5:
      return localCommand(session);
    case 6:
      return jumpRoute(session, byName, findings);
    case 1:
      return { problem: 'uses a SOCKS4 proxy, which SSH Lite does not support' };
    case 4:
      return { problem: 'uses a Telnet proxy, which SSH Lite does not support' };
    default:
      return { problem: 'runs a command on the proxy server, which SSH Lite does not support' };
  }
}

/** "SSH to proxy and use port forwarding". The proxy host may name another saved session. */
function jumpRoute(session: PuttySession, byName: ReadonlyMap<string, PuttySession>, findings: Findings): Route {
  const proxyHost = text(session, 'ProxyHost').trim();
  const proxyUser = text(session, 'ProxyUsername');
  const gate = byName.get(proxyHost);
  let jump: string | undefined;
  if (gate && text(gate, 'HostName').trim()) {
    if (proxyMethod(gate) !== 0) {
      return { problem: 'its jump host is a saved session that uses a proxy itself' };
    }
    const typed = splitUserHost(text(gate, 'HostName'));
    jump = jumpHost(proxyUser || typed.user || text(gate, 'UserName'), typed.host, num(gate, 'PortNumber') ?? 22);
    if (text(gate, 'PublicKeyFile')) {
      findings.warn(`"${session.name}": the key file of the jump host "${gate.name}" is not imported.`);
    }
  } else {
    const typed = splitUserHost(proxyHost);
    jump = jumpHost(proxyUser || typed.user, typed.host, num(session, 'ProxyPort') ?? 22);
  }
  return jump ? { proxyJump: jump } : { problem: 'uses a jump host name SSH Lite cannot use' };
}

const ESCAPES: Record<string, string> = { r: '\r', n: '\n', t: '\t', '%': '%%', '\\': '\\' };

/** PuTTY's local proxy command, rewritten with the %h %p %r of an SSH config file. */
function localCommand(session: PuttySession): Route {
  const template = text(session, 'ProxyTelnetCommand');
  const proxyHost = text(session, 'ProxyHost').trim();
  const proxyUser = text(session, 'ProxyUsername');
  const asIs = (value: string): string => value.replace(/%/g, '%%');
  let missingHost = false;
  let password = false;
  const command = template
    .replace(
      /\\x([0-9a-f]{2})|\\(.)|%(proxyhost|proxyport|host|port|user|pass|%)|%/gi,
      (match, hex: string | undefined, escaped: string | undefined, word: string | undefined) => {
        if (hex !== undefined) {
          return asIs(String.fromCharCode(parseInt(hex, 16)));
        }
        if (escaped !== undefined) {
          return ESCAPES[escaped] ?? match;
        }
        switch (word?.toLowerCase()) {
          case 'host':
            return '%h';
          case 'port':
            return '%p';
          case 'user':
            // PuTTY means the proxy user here; without one, the user of the server
            return proxyUser ? asIs(proxyUser) : '%r';
          case 'pass':
            password = true;
            return '';
          case 'proxyhost':
            missingHost = missingHost || !proxyHost;
            return asIs(proxyHost);
          case 'proxyport':
            return String(num(session, 'ProxyPort') ?? 80);
          default:
            return '%%';
        }
      }
    )
    .trimEnd();
  if (password) {
    return { problem: 'its proxy command takes a password, which is not imported' };
  }
  if (missingHost) {
    return { problem: 'its proxy command needs a proxy host, which is not set' };
  }
  if (/[\r\n]/.test(command)) {
    return { problem: 'its proxy command has several lines' };
  }
  return command ? { proxyCommand: command } : { problem: 'its proxy command is empty' };
}

/** PuTTY saved sessions: from the registry (or a .reg export) and from ~/.putty/sessions. */
import { cleanHost, Draft, Findings, jumpHost, proxyAddress, splitUserHost, unescapeName } from './common';
import { RegKey, SESSION_VALUES } from './regFile';

export interface PuttySession {
  name: string;
  values: ReadonlyMap<string, string | number>;
}

const SESSION_KEY = /\\software\\simontatham\\putty\\sessions\\([^\\]+)$/i;

export function puttySessionsFromRegistry(keys: readonly RegKey[], codePage?: string): PuttySession[] {
  return keys.flatMap((key) => {
    const found = SESSION_KEY.exec(key.path);
    return found ? [{ name: unescapeName(found[1], codePage), values: key.values }] : [];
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

/** Settings with an effect on the work with a server that have no place in SSH Lite's list. */
const NOT_IMPORTED: ReadonlyArray<[value: string, what: string]> = [
  ['PortForwardings', 'the port forwardings'],
  ['RemoteCommand', 'the command that runs after the login'],
  ['DetachedCertificate', 'the certificate file'],
  ['ProxyExcludeList', 'the list of hosts that need no proxy'],
  ['AgentFwd', 'the agent forwarding'],
  ['X11Forward', 'the X11 forwarding'],
  ['RemoteDirectory', 'the start folder'],
  ['PostLoginCommands', 'the commands that run after the login'],
  ['Shell', 'the shell'],
];

export function skipSettings(session: PuttySession, findings: Findings, name = session.name): void {
  for (const [value, what] of NOT_IMPORTED) {
    if (!['', '0'].includes(String(session.values.get(value) ?? ''))) {
      findings.skip(name, what);
    }
  }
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
    skipSettings(session, findings);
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
  // The old numbers of a Telnet proxy and a local command
  return type === 3 ? 4 : type === 4 ? 5 : type;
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

/** "SSH to proxy and use port forwarding". The proxy host may name another saved session, which may have a jump host too. */
function jumpRoute(session: PuttySession, byName: ReadonlyMap<string, PuttySession>, findings: Findings, seen: readonly string[] = []): Route {
  const proxyHost = text(session, 'ProxyHost').trim();
  const proxyUser = text(session, 'ProxyUsername');
  const gate = byName.get(proxyHost);
  let jump: string | undefined;
  if (gate && text(gate, 'HostName').trim()) {
    if (gate === session || seen.includes(gate.name)) {
      return { problem: 'its jump hosts lead back to each other' };
    }
    const method = proxyMethod(gate);
    if (method !== 0 && method !== 6) {
      return { problem: 'its jump host is a saved session that uses a proxy itself' };
    }
    const before = method === 6 ? jumpRoute(gate, byName, findings, [...seen, session.name]) : {};
    if ('problem' in before) {
      return before;
    }
    const typed = splitUserHost(text(gate, 'HostName'));
    const username = proxyUser || typed.user || text(gate, 'UserName');
    const port = num(gate, 'PortNumber') ?? 22;
    jump = jumpHost(username, typed.host, port);
    if (jump && text(gate, 'PublicKeyFile')) {
      findings.jumpKey(session.name, { ...before, host: typed.host, port, username, privateKeyPath: text(gate, 'PublicKeyFile') });
    }
    if (jump && before.proxyJump) {
      jump = `${before.proxyJump},${jump}`;
    }
  } else {
    const typed = splitUserHost(proxyHost);
    jump = jumpHost(proxyUser || typed.user, typed.host, num(session, 'ProxyPort') ?? 22);
  }
  return jump ? { proxyJump: jump } : { problem: 'uses a jump host or user name SSH Lite cannot use' };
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
    return { problem: 'its proxy command has several lines (\\n in it means a new line, a backslash is written \\\\)' };
  }
  return command ? { proxyCommand: command } : { problem: 'its proxy command is empty' };
}

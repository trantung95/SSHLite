/** WinSCP saved sites: WinSCP.ini or the registry. */
import { Findings, titleOf, unescapeName } from './common';
import { puttyRoute, PuttySession, skipSettings } from './putty';
import { RegKey, SESSION_VALUES } from './regFile';

/** A site; `name` still holds its folders, separated by '/'. */
export type WinscpSession = PuttySession;

/** WinSCP writes every text as %XX, in the registry too, except the proxy command. */
function plain(name: string, value: string, codePage?: string): string {
  return name === 'ProxyTelnetCommand' ? value : unescapeName(value, codePage);
}

export function winscpSessionsFromIni(content: string, codePage?: string): WinscpSession[] {
  const sessions: WinscpSession[] = [];
  let values: Map<string, string> | undefined;
  for (const line of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const section = /^\[(.*)\]\s*$/.exec(line);
    if (section) {
      const name = /^Sessions\\(.+)$/.exec(section[1])?.[1];
      values = name === undefined ? undefined : new Map();
      if (values) {
        sessions.push({ name: unescapeName(name as string, codePage), values });
      }
      continue;
    }
    const equals = line.indexOf('=');
    const key = line.slice(0, Math.max(equals, 0));
    if (values && SESSION_VALUES.has(key)) {
      values.set(key, plain(key, line.slice(equals + 1), codePage));
    }
  }
  if (sessions.length === 0) {
    throw new Error('This file holds no WinSCP sites.');
  }
  return sessions;
}

export function winscpSessionsFromRegistry(keys: readonly RegKey[], codePage?: string): WinscpSession[] {
  return keys.flatMap((key) => {
    const found = /\\martin prikryl\\winscp 2\\sessions\\([^\\]+)$/i.exec(key.path);
    if (!found) {
      return [];
    }
    const values = [...key.values].map(([name, value]) => [name, typeof value === 'string' ? plain(name, value, codePage) : value] as const);
    return [{ name: unescapeName(found[1], codePage), values: new Map(values) }];
  });
}

const PROTOCOLS: Record<number, string> = {
  0: 'ssh', // SCP
  1: 'ssh', // SFTP, SCP as the second choice
  2: 'ssh', // SFTP only
  5: 'ftp',
  6: 'WebDAV',
  7: 'Amazon S3',
};

export function addWinscpSessions(sessions: readonly WinscpSession[], findings: Findings): void {
  for (const session of sessions) {
    if (session.name === 'Default Settings') {
      continue;
    }
    const folders = session.name.split('/').filter((part) => part.trim());
    const name = folders.pop() ?? session.name;
    const group = folders.join('/') || undefined;
    const title = titleOf({ name, group });
    const text = (key: string): string => String(session.values.get(key) ?? '');
    const num = (key: string, fallback: number): number => (text(key) === '' ? fallback : Number(text(key)));

    if (num('IsWorkspace', 0) === 1) {
      findings.leave(title, 'a saved workspace, not a server');
      continue;
    }
    const protocol = PROTOCOLS[num('FSProtocol', 1)] ?? 'a protocol';
    if (protocol !== 'ssh' && protocol !== 'ftp') {
      findings.leave(title, `${protocol}, which SSH Lite does not support`);
      continue;
    }
    const ftp = protocol === 'ftp';
    const ftps = ftp ? num('Ftps', 0) : 0;
    if (ftps === 1) {
      findings.leave(title, 'uses implicit FTPS, which SSH Lite does not support');
      continue;
    }
    const tunnel = num('Tunnel', 0) === 1;
    const proxy = num('ProxyMethod', 0) !== 0;
    if (ftp && (tunnel || proxy)) {
      findings.leave(title, 'FTP through a proxy or tunnel, which SSH Lite does not support');
      continue;
    }
    // A WinSCP tunnel is a PuTTY "SSH to proxy" with its own value names
    const route = !text('HostName')
      ? {}
      : tunnel
        ? puttyRoute(tunnelSettings(session), new Map(), findings)
        : puttyRoute({ name, values: session.values }, new Map(), findings);
    if ('problem' in route) {
      findings.leave(title, route.problem);
      continue;
    }
    if (tunnel && text('TunnelPublicKeyFile')) {
      findings.jumpKey(title, {
        host: text('TunnelHostName'),
        port: num('TunnelPortNumber', 22),
        username: text('TunnelUserName'),
        privateKeyPath: text('TunnelPublicKeyFile'),
      });
    }
    if (tunnel && proxy) {
      findings.warn(`"${title}": it also has a proxy setting, which is not imported; only the tunnel is.`);
    }
    skipSettings(session, findings, title);
    const anonymous = ftp && text('UserName') === 'anonymous';
    findings.add({
      name,
      group,
      host: text('HostName'),
      port: num('PortNumber', ftp ? 21 : 22),
      username: text('UserName'),
      privateKeyPath: ftp ? undefined : text('PublicKeyFile') || undefined,
      ...(ftp ? { connectionType: 'ftp' as const, ...(ftps ? { secure: true } : {}), ...(anonymous ? { anonymous } : {}) } : {}),
      ...route,
    });
  }
}

function tunnelSettings(session: WinscpSession): PuttySession {
  const get = (key: string): string | number => session.values.get(key) ?? '';
  return {
    name: session.name,
    values: new Map<string, string | number>([
      ['ProxyMethod', 6],
      ['ProxyHost', get('TunnelHostName')],
      ['ProxyPort', get('TunnelPortNumber')],
      ['ProxyUsername', get('TunnelUserName')],
    ]),
  };
}

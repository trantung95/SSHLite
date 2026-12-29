/** Read a Windows registry export (.reg), keeping only the values the session readers use. */

export interface RegKey {
  path: string;
  values: Map<string, string | number>;
}

/** Everything else is dropped as it is read, so no password is ever kept. */
export const SESSION_VALUES: ReadonlySet<string> = new Set([
  'HostName', 'PortNumber', 'UserName', 'Protocol', 'PublicKeyFile', 'IsWorkspace', 'FSProtocol', 'Ftps',
  'ProxyMethod', 'ProxyType', 'ProxySOCKSVersion', 'ProxyHost', 'ProxyPort', 'ProxyUsername', 'ProxyTelnetCommand',
  'Tunnel', 'TunnelHostName', 'TunnelPortNumber', 'TunnelUserName', 'TunnelPublicKeyFile',
  // Not imported, but named in the message
  'PortForwardings', 'RemoteCommand', 'DetachedCertificate', 'ProxyExcludeList', 'AgentFwd', 'X11Forward',
  'RemoteDirectory', 'PostLoginCommands', 'Shell',
  'ACP', // the code page of this Windows, see registry.ts
]);

const HEADER = /^(Windows Registry Editor|REGEDIT4)/;

export const isRegFile = (content: string): boolean => HEADER.test(content);

export function parseRegFile(content: string): RegKey[] {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!isRegFile(lines[0] ?? '')) {
    throw new Error('This file is not a Windows registry export.');
  }
  const keys: RegKey[] = [];
  let current: RegKey | undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const key = /^\[(.*)\]\s*$/.exec(line);
    if (key) {
      current = { path: key[1], values: new Map() };
      keys.push(current);
      continue;
    }
    const value = /^"((?:[^"\\]|\\.)*)"=(.*)$/.exec(line);
    if (!value) {
      continue;
    }
    const name = unescape(value[1]);
    let data: string | number | undefined;
    if (value[2].startsWith('"')) {
      // A string can go over several lines; it ends at the first quote that is not escaped
      const parts = [value[2].slice(1)];
      let end = closingQuote(parts[0]);
      while (end < 0 && i + 1 < lines.length) {
        parts.push(lines[++i]);
        end = closingQuote(parts[parts.length - 1]);
      }
      if (end < 0) {
        throw new Error('This registry export is cut off or broken.');
      }
      parts[parts.length - 1] = parts[parts.length - 1].slice(0, end);
      data = unescape(parts.join('\n'));
    } else if (/^dword:[0-9a-f]{1,8}\s*$/i.test(value[2])) {
      data = parseInt(value[2].slice(6), 16);
    } else {
      // hex data goes on while a line ends with a backslash
      while (lines[i].endsWith('\\') && i + 1 < lines.length) {
        i++;
      }
    }
    if (current && data !== undefined && SESSION_VALUES.has(name)) {
      current.values.set(name, data);
    }
  }
  return keys;
}

function closingQuote(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
    } else if (text[i] === '"') {
      return i;
    }
  }
  return -1;
}

function unescape(text: string): string {
  return text.replace(/\\(["\\])/g, '$1');
}

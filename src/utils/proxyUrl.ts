/** A proxy server from an address such as `socks5://user@host:1080` or `http://host:3128`. */
export interface ProxyAddress {
  kind: 'socks5' | 'http';
  host: string;
  port: number;
  username?: string;
}

/** Splits at the last "@": a password may hold an "@" that nobody encoded. */
const LOGIN = /^([a-z][a-z0-9+.-]*:\/\/)?(.*)@/i;

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text; // a "%" that is not an escape
  }
}

/** The address without its password, and the password. For any text, also one that is not a valid address. */
export function splitProxyPassword(url: string): { url: string; password?: string } {
  const match = LOGIN.exec(url);
  const colon = match ? match[2].indexOf(':') : -1;
  if (!match || colon < 0) {
    return { url };
  }
  const password = decode(match[2].slice(colon + 1));
  return {
    url: `${match[1] ?? ''}${match[2].slice(0, colon)}@${url.slice(match[0].length)}`,
    ...(password ? { password } : {}),
  };
}

/** Throws an error that says what is wrong with the address, never showing a password. */
export function parseProxyUrl(text: string): ProxyAddress {
  const { url } = splitProxyPassword(text.trim());
  const match = /^(socks5h?|http):\/\/(?:(.*)@)?(?:\[([0-9a-f:.]+)\]|([^\s:/@[\]]+))(?::(\d{1,5}))?\/?$/i.exec(url);
  const port = Number(match?.[5] ?? (match?.[1].toLowerCase() === 'http' ? 80 : 1080));
  if (!match || port < 1 || port > 65535) {
    throw new Error(`"${url}" is not a proxy address SSH Lite can use. Write socks5://host:1080 or http://host:3128, with user@ in front of the host if it needs a login.`);
  }
  return {
    kind: match[1].toLowerCase() === 'http' ? 'http' : 'socks5',
    host: match[3] ?? match[4],
    port,
    ...(match[2] ? { username: decode(match[2]) } : {}),
  };
}

/** The proxy as text, also the name its password is saved under. */
export function proxyName({ kind, host, port, username }: ProxyAddress): string {
  const login = username ? `${encodeURIComponent(username)}@` : '';
  return `${kind}://${login}${host.includes(':') ? `[${host}]` : host}:${port}`;
}

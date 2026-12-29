/** The `%` tokens and `${VARIABLES}` that OpenSSH fills in when it reads an SSH config file. */
import * as crypto from 'crypto';
import * as net from 'net';
import * as os from 'os';

/** Undefined when the text holds something that has no value: `ssh` refuses such a line. */
function fill(text: string, tokens: Record<string, string>, variables: NodeJS.ProcessEnv): string | undefined {
  let known = true;
  const filled = text.replace(/\$\{([^}]*)\}|%(.?)/gs, (_all, variable: string | undefined, token: string) => {
    const value = variable !== undefined ? variables[variable] : token === '%' ? '%' : tokens[token];
    known &&= value !== undefined;
    return value ?? '';
  });
  return known ? filled : undefined;
}

/**
 * The address a `HostName` line stands for. Only `%h`, the name typed after `ssh`, and `%%` count
 * there. An IPv6 address with a zone (`fe80::1%eth0`) and a text with another token stay as written.
 */
export function fillHostName(hostName: string, name: string): string {
  return hostName.includes('%') && !net.isIP(hostName) ? fill(hostName, { h: name }, {}) ?? hostName : hostName;
}

/** What the tokens in the path of a key or known hosts file stand for. */
export interface TokenValues {
  /** The name typed after `ssh`. */
  name: string;
  host: string;
  port: number;
  username: string;
  hostKeyAlias?: string;
  /** As written in the file. */
  proxyJump?: string;
}

/** The path without its tokens; as written when `ssh` would refuse it. */
export function fillPath(path: string, o: TokenValues, variables: NodeJS.ProcessEnv): string {
  if (!/%|\$\{/.test(path)) {
    return path;
  }
  const { username: localUser, uid } = os.userInfo();
  const computer = os.hostname();
  // Only the last jump host, without its user and port
  const jump = o.proxyJump?.split(',').pop()?.trim()
    .replace(/^ssh:\/\//i, '').replace(/^.*@/, '').replace(/^\[([^\]]*)\].*|:\d*\/?$/, '$1') ?? '';
  const port = String(o.port);
  return fill(path, {
    C: crypto.createHash('sha1').update(computer + o.host + port + o.username + jump).digest('hex'),
    d: os.homedir(),
    h: o.host,
    i: String(uid),
    j: jump,
    k: o.hostKeyAlias || o.name,
    L: computer.split('.')[0],
    l: computer,
    n: o.name,
    p: port,
    r: o.username,
    u: localUser,
  }, variables) ?? path;
}

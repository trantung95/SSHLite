import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ConnectConfig } from 'ssh2';
import type { IKnownHostsFiles } from '../types';
import { infoLog } from '../utils/diagnosticLog';

/** One line of a known hosts file that is about the server asked for. */
interface KnownKey {
  marker?: string;
  type: string;
  blob: Buffer;
  file: string;
  line: number;
}

export type KnownHostsResult =
  /** The key is listed for this server. */
  | { kind: 'match' }
  /** The key must not be used any more. */
  | { kind: 'revoked'; file: string; line: number }
  /** Another key of the same type is listed. */
  | { kind: 'changed'; listed: Buffer }
  /**
   * No key of this type is listed: `others` has the keys of other types, `unreadable` the files that
   * could not be read, `authority` the file that trusts the server through a certificate authority,
   * `vouched` the file that lists this key but is not enough to trust it.
   */
  | {
    kind: 'unknown';
    others: { type: string; key: Buffer; file: string }[];
    unreadable: { file: string; message: string }[];
    authority?: string;
    vouched?: string;
  };

/** ssh2's default order. An RSA key signs with any of the last three. */
const HOST_KEY_ALGORITHMS = [
  'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
];

export function knownHostsPath(): string {
  return path.join(os.homedir(), '.ssh', 'known_hosts');
}

/**
 * The file for all users of this computer, where OpenSSH has it. On Windows any user can create the
 * folder when OpenSSH Server is not installed, and Node.js cannot tell who owns it. There, a key
 * in this file is only mentioned in the question; the other lines count as everywhere.
 */
export function systemKnownHostsPath(): string {
  return process.platform === 'win32'
    ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'ssh', 'ssh_known_hosts')
    : '/etc/ssh/ssh_known_hosts';
}

/** The type at the start of a public key ("ssh-ed25519"), '' for something that is not a key. */
export function keyType(blob: Buffer): string {
  const length = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  return length > 0 && length <= blob.length - 4 ? blob.toString('latin1', 4, 4 + length) : '';
}

function matchesPattern(pattern: string, name: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i').test(name);
}

/** True when the first field of a line stands for this name. */
function isFor(hosts: string, name: string): boolean {
  if (hosts.startsWith('|')) {
    const [, version, salt, hash] = hosts.split('|');
    return version === '1' && !!salt && !!hash
      && crypto.createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest().equals(Buffer.from(hash, 'base64'));
  }
  let found = false;
  for (const pattern of hosts.split(',').filter(Boolean)) {
    if (pattern.startsWith('!')) {
      if (matchesPattern(pattern.slice(1), name)) {
        return false;
      }
    } else {
      found ||= matchesPattern(pattern, name);
    }
  }
  return found;
}

/** The lines about a server in one file. The file is only read, never written. */
function keysIn(file: string, name: string): { keys: KnownKey[]; unreadable?: string } {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { keys: [] };
    }
    infoLog('known-hosts', 'read-failed', { file, message });
    return { keys: [], unreadable: message };
  }
  const keys: KnownKey[] = [];
  content.split(/\r?\n/).forEach((text, index) => {
    const fields = text.trim().split(/[ \t]+/);
    const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
    const [hosts, , key] = fields;
    if (!hosts || hosts.startsWith('#') || !key || !isFor(hosts, name)) {
      return;
    }
    const blob = Buffer.from(key, 'base64');
    const type = keyType(blob);
    if (type) {
      keys.push({ marker, type, blob, file, line: index + 1 });
    }
  });
  return { keys };
}

/** The lines about a server in all files that count for it. As in OpenSSH, they are one list. */
function keysFor(host: string, port: number, files: IKnownHostsFiles = {}): { keys: KnownKey[]; unreadable: { file: string; message: string }[] } {
  const { user = [knownHostsPath()], system = [systemKnownHostsPath()] } = files;
  const name = (files.alias ?? (port === 22 ? host : `[${host}]:${port}`)).toLowerCase();
  const keys: KnownKey[] = [];
  const unreadable: { file: string; message: string }[] = [];
  for (const file of new Set([...user, ...system])) {
    const found = keysIn(file, name);
    keys.push(...found.keys);
    if (found.unreadable) {
      unreadable.push({ file, message: found.unreadable });
    }
  }
  return { keys, unreadable };
}

/** What the known hosts files say about the key a server showed. */
export function checkKnownHosts(host: string, port: number, key: Buffer, files?: IKnownHostsFiles): KnownHostsResult {
  const { keys, unreadable } = keysFor(host, port, files);
  const revoked = keys.find((k) => k.marker === '@revoked' && k.blob.equals(key));
  if (revoked) {
    return { kind: 'revoked', file: revoked.file, line: revoked.line };
  }
  // The key of a certificate authority is not a key of the server: it signs host certificates, which ssh2 cannot check
  const listed = keys.filter((k) => !k.marker);
  const doubtful = process.platform === 'win32' && !files?.system ? systemKnownHostsPath() : undefined;
  const same = listed.filter((k) => k.blob.equals(key));
  if (same.some((k) => k.file !== doubtful)) {
    return { kind: 'match' };
  }
  const type = keyType(key);
  const other = listed.find((k) => k.type === type && !same.includes(k) && !(same.length && k.file === doubtful));
  if (other) {
    return { kind: 'changed', listed: other.blob };
  }
  return {
    kind: 'unknown',
    others: listed.filter((k) => !same.includes(k)).map((k) => ({ type: k.type, key: k.blob, file: k.file })),
    unreadable,
    authority: keys.find((k) => k.marker === '@cert-authority')?.file,
    vouched: same[0]?.file,
  };
}

/** {@link preferKeyTypes} for the keys that are listed for a server. */
export function preferListedKeys(host: string, port: number, files?: IKnownHostsFiles): ConnectConfig['algorithms'] {
  return preferKeyTypes(keysFor(host, port, files).keys.filter((k) => !k.marker).map((k) => k.type));
}

/**
 * ssh2's `algorithms` option, so that a server with several keys shows one of these types if it
 * has one. Undefined for the usual order. The names are patterns because ssh2 refuses a name
 * that the Node.js version in use does not support.
 */
export function preferKeyTypes(types: readonly string[]): ConnectConfig['algorithms'] {
  const isWanted = (algorithm: string): boolean => types.includes(algorithm.startsWith('rsa-') ? 'ssh-rsa' : algorithm);
  const others = HOST_KEY_ALGORITHMS.filter((a) => !isWanted(a));
  if (others.length === HOST_KEY_ALGORITHMS.length || others.length === 0) {
    return undefined;
  }
  const serverHostKey = { remove: others, append: others.map((a) => new RegExp(`^${a}$`)) };
  return { serverHostKey } as unknown as ConnectConfig['algorithms']; // its type wants every operation
}

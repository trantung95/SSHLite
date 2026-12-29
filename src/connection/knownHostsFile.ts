import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ConnectConfig } from 'ssh2';
import { infoLog } from '../utils/diagnosticLog';

/** One line of `~/.ssh/known_hosts` that is about the server asked for. */
interface KnownKey {
  revoked: boolean;
  type: string;
  blob: Buffer;
  line: number;
}

export type KnownHostsResult =
  /** The key is listed for this server. */
  | { kind: 'match' }
  /** The key must not be used any more. */
  | { kind: 'revoked'; line: number }
  /** Another key of the same type is listed. */
  | { kind: 'changed'; listed: Buffer }
  /** No key of this type is listed: `others` has the keys of other types, `unreadable` why the file could not be read. */
  | { kind: 'unknown'; others: { type: string; key: Buffer }[]; unreadable?: string };

/** ssh2's default order. An RSA key signs with any of the last three. */
const HOST_KEY_ALGORITHMS = [
  'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
];

export function knownHostsPath(): string {
  return path.join(os.homedir(), '.ssh', 'known_hosts');
}

/** The type at the start of a public key ("ssh-ed25519"), '' for something that is not a key. */
function keyType(blob: Buffer): string {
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

/** The keys listed for a server. The file is only read, never written. */
function keysFor(host: string, port: number): { keys: KnownKey[]; unreadable?: string } {
  let content: string;
  try {
    content = fs.readFileSync(knownHostsPath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { keys: [] };
    }
    const { message } = error as Error;
    infoLog('known-hosts', 'read-failed', { message });
    return { keys: [], unreadable: message };
  }
  const name = (port === 22 ? host : `[${host}]:${port}`).toLowerCase();
  const keys: KnownKey[] = [];
  content.split(/\r?\n/).forEach((text, index) => {
    const fields = text.trim().split(/[ \t]+/);
    const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
    const [hosts, , key] = fields;
    // A certificate authority signs host certificates, which ssh2 does not support
    if (!hosts || hosts.startsWith('#') || !key || (marker && marker !== '@revoked') || !isFor(hosts, name)) {
      return;
    }
    const blob = Buffer.from(key, 'base64');
    const type = keyType(blob);
    if (type) {
      keys.push({ revoked: !!marker, type, blob, line: index + 1 });
    }
  });
  return { keys };
}

/** What `~/.ssh/known_hosts` says about the key a server showed. */
export function checkKnownHosts(host: string, port: number, key: Buffer): KnownHostsResult {
  const { keys, unreadable } = keysFor(host, port);
  const revoked = keys.find((k) => k.revoked && k.blob.equals(key));
  if (revoked) {
    return { kind: 'revoked', line: revoked.line };
  }
  const listed = keys.filter((k) => !k.revoked);
  if (listed.some((k) => k.blob.equals(key))) {
    return { kind: 'match' };
  }
  const type = keyType(key);
  const other = listed.find((k) => k.type === type);
  if (other) {
    return { kind: 'changed', listed: other.blob };
  }
  const others = listed.map((k) => ({ type: k.type, key: k.blob }));
  return { kind: 'unknown', others, ...(unreadable ? { unreadable } : {}) };
}

/**
 * ssh2's `algorithms` option, so that a server with several keys shows one that is
 * listed. Undefined when nothing is listed for it. The names are patterns because ssh2 refuses
 * a name that the Node.js version in use does not support.
 */
export function preferListedKeys(host: string, port: number): ConnectConfig['algorithms'] {
  const types = new Set(keysFor(host, port).keys.filter((k) => !k.revoked).map((k) => k.type));
  const isListed = (algorithm: string): boolean => types.has(algorithm.startsWith('rsa-') ? 'ssh-rsa' : algorithm);
  const others = HOST_KEY_ALGORITHMS.filter((a) => !isListed(a));
  if (others.length === HOST_KEY_ALGORITHMS.length || others.length === 0) {
    return undefined;
  }
  const serverHostKey = { remove: others, append: others.map((a) => new RegExp(`^${a}$`)) };
  return { serverHostKey } as unknown as ConnectConfig['algorithms']; // its type wants every operation
}

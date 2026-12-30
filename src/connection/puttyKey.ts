/**
 * PuTTY key files (.ppk) of version 2 and 3, for ssh2, which itself reads only RSA and DSA keys of
 * version 2. The key is opened in memory; nothing is ever written to disk.
 */
import * as crypto from 'crypto';
import { argon2, Argon2Kind } from './argon2';

/** Work of Argon2 (KiB times passes) that takes about half a minute; PuTTYgen uses about 200,000. */
const MAX_WORK = 4 * 1024 * 1024;
const MAX_MEMORY = 1024 * 1024; // KiB

const CURVES: Record<string, string> = {
  'ecdsa-sha2-nistp256': 'nistp256',
  'ecdsa-sha2-nistp384': 'nistp384',
  'ecdsa-sha2-nistp521': 'nistp521',
};

interface PpkFile {
  version: 2 | 3;
  type: string;
  encrypted: boolean;
  /** As in the file, one character per byte: it is part of the check sum. */
  comment: string;
  publicBlob: Buffer;
  privateBlob: Buffer;
  mac: string;
  headers: Map<string, string>;
}

export function isPuttyKey(data: string | Buffer): boolean {
  return /^\s*PuTTY-User-Key-File-\d/.test(data.slice(0, 64).toString('latin1'));
}

/** A plain whole number, or NaN: Number() also takes -1, 1.5, 0x10, 1e9 and an empty text. */
const wholeNumber = (text: string | undefined): number => (/^\d+$/.test(text?.trim() ?? '') ? Number(text) : NaN);

function parse(data: string | Buffer): PpkFile | Error {
  const lines = Buffer.from(data).toString('latin1').trim().split(/\r\n|\r|\n/);
  const headers = new Map<string, string>();
  const blobs = new Map<string, Buffer>();
  for (let i = 0; i < lines.length; i++) {
    const [, name, value] = /^([A-Za-z0-9-]+): ?(.*)$/.exec(lines[i]) ?? [];
    if (name === undefined) { return new Error('The PuTTY key file is damaged or cut off'); }
    if (/^(Public|Private)-Lines$/.test(name)) {
      const count = wholeNumber(value);
      if (!(count <= lines.length - i - 1)) { return new Error('The PuTTY key file is damaged or cut off'); }
      blobs.set(name, Buffer.from(lines.slice(i + 1, i + 1 + count).join(''), 'base64'));
      i += count;
    } else {
      headers.set(name, value);
    }
  }
  const [, version] = /^PuTTY-User-Key-File-(\d+)/.exec(lines[0]) ?? [];
  if (version !== '2' && version !== '3') {
    return new Error(`SSH Lite cannot read PuTTY key files of version ${version}. Open it in PuTTYgen, save it again as version 2 or 3, and use the new file`);
  }
  const type = headers.get(`PuTTY-User-Key-File-${version}`) ?? '';
  const encryption = headers.get('Encryption');
  const publicBlob = blobs.get('Public-Lines');
  const privateBlob = blobs.get('Private-Lines');
  const mac = headers.get('Private-MAC')?.trim().toLowerCase();
  if (!publicBlob || !privateBlob || mac?.length !== (version === '2' ? 40 : 64) || (encryption !== 'none' && encryption !== 'aes256-cbc')) {
    return new Error('The PuTTY key file is damaged or cut off');
  }
  return {
    version: version === '2' ? 2 : 3, type, encrypted: encryption !== 'none',
    comment: headers.get('Comment') ?? '', publicBlob, privateBlob, mac, headers,
  };
}

/** Why this key cannot be used, whatever the passphrase, and what to do. Undefined when it can. */
function unusable(file: PpkFile): string | undefined {
  if (/-cert-v\d+@openssh\.com$/.test(file.type)) {
    return 'SSH Lite cannot log in with a certificate, and this PuTTY key file holds one. If the server also takes the key itself, ' +
      'open the file in PuTTYgen, choose Key > Remove certificate from key, save it, and use the new file';
  }
  if (!['ssh-rsa', 'ssh-dss', 'ssh-ed25519'].includes(file.type) && !CURVES[file.type]) {
    return `SSH Lite cannot use keys of the kind ${file.type || 'unknown'}. Make a new key in PuTTYgen, for example EdDSA with 255 bits, and add it to the server`;
  }
  if (file.version === 3 && file.encrypted) {
    const options = argonOptions(file);
    if (!options) { return 'The PuTTY key file is damaged or cut off'; }
    if (options.memory > MAX_MEMORY || options.memory * options.passes > MAX_WORK) {
      return 'Opening this PuTTY key would take SSH Lite too long. Open it in PuTTYgen, choose Conversions > Export OpenSSH key, and use the new file';
    }
  }
  return undefined;
}

function argonOptions(file: PpkFile): Parameters<typeof argon2>[1] | undefined {
  const kind = file.headers.get('Key-Derivation');
  const [memory, passes, parallelism] = ['Memory', 'Passes', 'Parallelism'].map((n) => wholeNumber(file.headers.get(`Argon2-${n}`)));
  const salt = Buffer.from(file.headers.get('Argon2-Salt') ?? '', 'hex');
  const inRange = (n: number, max: number): boolean => n >= 1 && n <= max; // false for NaN
  if (!/^Argon2(i|d|id)$/.test(kind ?? '') || !inRange(passes, 0xffffffff) || !inRange(parallelism, 0xffffff)
    || !inRange(memory, 0xffffffff) || memory < 8 * parallelism) {
    return undefined;
  }
  return { kind: kind as Argon2Kind, memory, passes, parallelism, salt, length: 80 };
}

/** Results of Argon2 of this session: each takes a second or more, and one login needs it several times. */
const derived = new Map<string, Buffer>();

function secrets(file: PpkFile, passphrase: Buffer): { key: Buffer; iv: Buffer; macKey: Buffer } {
  if (file.version === 2) {
    const sha1 = (...parts: Uint8Array[]): Buffer => crypto.createHash('sha1').update(Buffer.concat(parts)).digest();
    return {
      key: Buffer.concat([sha1(Buffer.from([0, 0, 0, 0]), passphrase), sha1(Buffer.from([0, 0, 0, 1]), passphrase)]).subarray(0, 32),
      iv: Buffer.alloc(16),
      macKey: sha1(Buffer.from('putty-private-key-file-mac-key'), file.encrypted ? passphrase : Buffer.alloc(0)),
    };
  }
  if (!file.encrypted) {
    return { key: Buffer.alloc(0), iv: Buffer.alloc(0), macKey: Buffer.alloc(0) };
  }
  const options = argonOptions(file) as Parameters<typeof argon2>[1];
  const id = crypto.createHash('sha256').update(JSON.stringify([options, passphrase.toString('hex')])).digest('hex');
  let bytes = derived.get(id);
  if (!bytes) {
    bytes = argon2(passphrase, options);
    if (derived.size >= 20) { derived.clear(); }
    derived.set(id, bytes);
  }
  return { key: bytes.subarray(0, 32), iv: bytes.subarray(32, 48), macKey: bytes.subarray(48, 80) };
}

const field = (data: Uint8Array | string): Buffer => {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'latin1') : Buffer.from(data);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

/** The fields of a key blob. Throws a RangeError when it is cut off. */
function fields(blob: Buffer, count: number): Buffer[] {
  const found: Buffer[] = [];
  for (let at = 0; found.length < count;) {
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) { throw new RangeError('cut off'); }
    found.push(blob.subarray(at + 4, end));
    at = end;
  }
  return found;
}

/** The private part as an OpenSSH key file holds it, from the two parts of a PuTTY one. */
function openSshFields(file: PpkFile, opened: Buffer): Buffer[] {
  if (file.type === 'ssh-rsa') {
    const [, e, n] = fields(file.publicBlob, 3);
    const [d, p, q, iqmp] = fields(opened, 4);
    return [n, e, d, iqmp, p, q];
  }
  if (file.type === 'ssh-dss') {
    return [...fields(file.publicBlob, 5).slice(1), fields(opened, 1)[0]];
  }
  if (file.type === 'ssh-ed25519') {
    const point = fields(file.publicBlob, 2)[1];
    const seed = Buffer.alloc(32);
    fields(opened, 1)[0].copy(seed); // little-endian: a shorter one ends in zeros
    return [point, Buffer.concat([seed, point])];
  }
  return [...fields(file.publicBlob, 3).slice(1), fields(opened, 1)[0]];
}

/**
 * The key as the text of an OpenSSH key file without passphrase, only for ssh2 in memory. The words
 * of the errors are those of ssh2, so that a missing or wrong passphrase is asked for again.
 */
export function openPuttyKey(data: string | Buffer, passphrase?: string): string | Error {
  const file = parse(data);
  if (file instanceof Error) { return file; }
  const problem = unusable(file);
  if (problem) { return new Error(problem); }
  if (file.encrypted && !passphrase) {
    return new Error('Encrypted PuTTY key detected, but no passphrase given');
  }
  const { key, iv, macKey } = secrets(file, Buffer.from(passphrase ?? ''));
  let opened = file.privateBlob;
  if (file.encrypted) {
    if (opened.length === 0 || opened.length % 16 !== 0) { return new Error('The PuTTY key file is damaged or cut off'); }
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv).setAutoPadding(false);
    opened = Buffer.concat([decipher.update(opened), decipher.final()]);
  }
  const mac = crypto.createHmac(file.version === 2 ? 'sha1' : 'sha256', macKey)
    .update(Buffer.concat([file.type, file.encrypted ? 'aes256-cbc' : 'none', file.comment, file.publicBlob, opened].map(field)))
    .digest('hex');
  if (mac !== file.mac) {
    return new Error(file.encrypted ? 'PuTTY key integrity check failed -- bad passphrase?' : 'The PuTTY key file is damaged or was changed');
  }

  let secret: Buffer;
  try {
    const check = Buffer.alloc(8);
    secret = Buffer.concat([check, field(file.type), ...openSshFields(file, opened).map(field), field(file.comment)]);
  } catch {
    return new Error('The PuTTY key file is damaged or cut off');
  }
  const padding = Buffer.from([1, 2, 3, 4, 5, 6, 7].slice(0, (8 - (secret.length % 8)) % 8));
  const one = Buffer.from([0, 0, 0, 1]);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'), field('none'), field('none'), field(''), one,
    field(file.publicBlob), field(Buffer.concat([secret, padding])),
  ]).toString('base64').replace(/.{70}/g, '$&\n');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

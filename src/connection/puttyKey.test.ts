/** Key files written by puttygen 0.83, see src/import/fixtures/README.md. */
import * as fs from 'fs';
import * as path from 'path';
import { utils } from 'ssh2';
import { isKeyPassphraseError, isPrivateKeyEncrypted, keyForSsh2, opensPrivateKey, parsePrivateKey } from './keyEncryption';

const folder = path.join(__dirname, '..', 'import', 'fixtures', 'keys');
const PASSPHRASE = 'fixture pass';
const read = (name: string) => fs.readFileSync(path.join(folder, name));
const files = fs.readdirSync(folder).filter((f) => f.endsWith('.ppk'));
const usable = files.filter((f) => !/ed448|certificate/.test(f));
const publicOf = (file: string) => {
  const key = utils.parseKey(read(`${file.split('-').slice(0, 2).join('-')}.pub`));
  return (Array.isArray(key) ? key[0] : key) as Exclude<typeof key, Error | unknown[]>;
};

it('has files of both versions, with and without a passphrase', () => {
  expect(usable.length).toBeGreaterThanOrEqual(23);
});

it.each(usable)('%s opens and signs for its public key', (file) => {
  const locked = !/plain|utf8/.test(file);
  expect(isPrivateKeyEncrypted(read(file))).toBe(locked);

  // What the login does: this must be enough for ssh2 alone
  const { key, passphrase } = keyForSsh2(read(file), locked ? PASSPHRASE : undefined);
  const parsed = utils.parseKey(key, passphrase);
  if (parsed instanceof Error) { throw parsed; }
  const wanted = publicOf(file);
  expect(parsed.getPublicSSH().equals(wanted.getPublicSSH())).toBe(true);
  const signature = parsed.sign(Buffer.from('data'));
  if (signature instanceof Error) { throw signature; }
  expect(wanted.verify(Buffer.from('data'), signature)).toBe(true);
}, 60000);

it.each(usable.filter((f) => /v2.*locked|v3-ed25519-(locked|argon)/.test(f)))('%s asks for the passphrase again when it is wrong or missing', (file) => {
  for (const passphrase of ['wrong', '', undefined]) {
    let message = '';
    try { keyForSsh2(read(file), passphrase); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/^Cannot parse privateKey: /);
    expect(isKeyPassphraseError(message)).toBe(true);
  }
  expect(opensPrivateKey(read(file), 'wrong')).toBe(false);
}, 60000);

it.each([
  ['v2-ed448-plain.ppk', 'ssh-ed448'], ['v3-ed448-locked.ppk', 'ssh-ed448'], ['v3-ed25519-certificate.ppk', 'certificate'],
])('%s: says at once why it cannot be used and what to do', (file, reason) => {
  expect(isPrivateKeyEncrypted(read(file))).toBe(false); // no useless question for a passphrase
  expect(() => keyForSsh2(read(file))).toThrow(new RegExp(`${reason}.*PuTTYgen`));
});

describe('damaged files', () => {
  const text = read('v3-ed25519-plain.ppk').toString();

  it('refuses a file of which one character was changed', () => {
    const changed = text.replace(/^Comment: made/m, 'Comment: Made');
    expect(String(parsePrivateKey(changed))).toContain('damaged or was changed');
  });

  it('never throws for a file cut off anywhere', () => {
    for (const file of ['v2-rsa-plain.ppk', 'v3-ed25519-locked.ppk', 'v3-ecdsa256-plain.ppk']) {
      const whole = read(file).toString();
      for (let length = 30; length < whole.trimEnd().length; length += 7) {
        const result = parsePrivateKey(whole.slice(0, length));
        expect(result).toBeInstanceOf(Error);
        expect(isKeyPassphraseError((result as Error).message)).toBe(false);
      }
    }
  });

  it('refuses at once a key whose passphrase would take hours or all memory', () => {
    const locked = read('v3-ed25519-locked.ppk').toString();
    const start = Date.now();
    for (const [from, to] of [[/Passes: \d+/, 'Passes: 4000000000'], [/Memory: \d+/, 'Memory: 4000000000'], [/Memory: \d+/, 'Memory: 1e9']] as const) {
      const result = parsePrivateKey(locked.replace(from, to), PASSPHRASE);
      expect(String(result)).toMatch(/too long|damaged/);
    }
    expect(Date.now() - start).toBeLessThan(1000);
  });

  // A count below zero once led the reader back to the same line, for ever
  const notNumbers = ['-1', '-5', '1.5', '', ' ', '0x10', '1e9', 'Infinity', 'NaN', '99999999999', '9'.repeat(400)];
  it.each(['Public-Lines', 'Private-Lines'].flatMap((name) => notNumbers.map((value) => [name, value])))('refuses "%s: %s"', (name, value) => {
    const changed = text.replace(new RegExp(`^${name}: .*`, 'm'), `${name}: ${value}`);
    expect(changed).not.toBe(text);
    expect(String(parsePrivateKey(changed))).toContain('damaged or cut off');
  });

  it.each(['Memory', 'Passes', 'Parallelism'].flatMap((name) => ['0', ...notNumbers].map((value) => [name, value])))('refuses "Argon2-%s: %s"', (name, value) => {
    const locked = read('v3-ed25519-locked.ppk').toString();
    const changed = locked.replace(new RegExp(`^Argon2-${name}: .*`, 'm'), `Argon2-${name}: ${value}`);
    expect(changed).not.toBe(locked);
    const start = Date.now();
    expect(String(parsePrivateKey(changed, PASSPHRASE))).toMatch(/damaged or cut off/);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('names version 1', () => {
    expect(String(parsePrivateKey('PuTTY-User-Key-File-1: ssh-rsa\r\nEncryption: none\r\n'))).toContain('version 1');
  });

  it('reads a file with line ends of any system', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      expect(parsePrivateKey(text.replace(/\r?\n/g, end))).not.toBeInstanceOf(Error);
    }
  });
});

it('hands any other key to ssh2 unchanged', () => {
  const key = Buffer.from(utils.generateKeyPairSync('ed25519').private);
  expect(keyForSsh2(key, 'x')).toEqual({ key, passphrase: 'x' });
});

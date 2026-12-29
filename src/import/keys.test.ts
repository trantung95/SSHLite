import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import { Findings } from './common';
import { checkKeys } from './keys';

const ppk = (name: string) => path.join(__dirname, 'fixtures', 'keys', name); // written by puttygen
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-'));
const write = (name: string, content: string | Buffer): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
};

async function check(...paths: string[]): Promise<Findings> {
  const findings = new Findings();
  paths.forEach((privateKeyPath, i) => findings.add({ name: `s${i}`, host: `h${i}`, username: 'u', privateKeyPath }));
  await checkKeys(findings);
  return findings;
}

describe('key files of imported connections', () => {
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps an OpenSSH key and a PuTTY key of any version, also with a passphrase, without a word', async () => {
    const plain = write('plain', utils.generateKeyPairSync('ed25519').private);
    const locked = write('locked', utils.generateKeyPairSync('ed25519', { passphrase: 'x', cipher: 'aes256-ctr', rounds: 4 }).private);
    const files = [plain, locked, ...['v2-rsa-plain', 'v2-ecdsa256-locked', 'v3-ed25519-plain', 'v3-rsa-locked'].map((name) => ppk(`${name}.ppk`))];
    const found = await check(...files);
    expect(found.connections.map((c) => c.privateKeyPath)).toEqual(files);
    expect(found.warnings).toEqual([]);
  });

  it('leaves out a key file SSH Lite cannot use and says what to do, once per file', async () => {
    const cut = write('cut.ppk', fs.readFileSync(ppk('v3-ed25519-plain.ppk')).subarray(0, 200));
    const found = await check(ppk('v3-ed448-locked.ppk'), ppk('v3-ed448-locked.ppk'), cut);
    expect(found.connections.map((c) => c.privateKeyPath)).toEqual([undefined, undefined, undefined]);
    expect(found.warnings).toEqual([
      expect.stringMatching(/^The key file .*v3-ed448-locked\.ppk is not set for "s0", "s1"\. .*ssh-ed448.*PuTTYgen.*[^.]\.$/),
      expect.stringMatching(/^The key file .*cut\.ppk is not set for "s2"\. .*damaged or cut off\.$/),
    ]);
  });

  it('treats a public key and a random file as unusable', async () => {
    const pub = write('id.pub', utils.generateKeyPairSync('ed25519').public);
    const junk = write('junk', 'not a key');
    const found = await check(pub, junk);
    expect(found.connections.map((c) => c.privateKeyPath)).toEqual([undefined, undefined]);
    expect(found.warnings).toHaveLength(2);
  });

  it('keeps the path of a file that is not here, or on a network share, and says so', async () => {
    const gone = path.join(dir, 'gone');
    const share = '\\\\server\\share\\key';
    const found = await check(gone, share);
    expect(found.connections.map((c) => c.privateKeyPath)).toEqual([gone, share]);
    expect(found.warnings).toEqual([
      `Key file not found on this computer: ${gone} (used by "s0").`,
      `Key file on a network share, not checked: ${share} (used by "s1"). ` +
        'Connecting opens it and sends your Windows login to that computer: import it only if you know the server.',
    ]);
  });
});

// Sync code cannot be interrupted by a test timeout, so the time itself is checked
describe('very many entries', () => {
  it('collects many different warnings fast', () => {
    const findings = new Findings();
    const start = Date.now();
    for (let i = 0; i < 100000; i++) {
      findings.warn(`warning ${i}`);
    }
    findings.warn('warning 0');
    expect(findings.warnings).toHaveLength(100000);
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it('checks a key file that very many connections use fast', async () => {
    const findings = new Findings();
    for (let i = 0; i < 100000; i++) {
      findings.connections.push({ name: 'n', host: 'h', port: 22, username: 'u', privateKeyPath: '/not/there' });
    }
    const start = Date.now();
    await checkKeys(findings);
    expect(findings.warnings).toHaveLength(1);
    expect(Date.now() - start).toBeLessThan(3000);
  }, 60000);
});

/**
 * SshKeyService tests
 * The command pushPublicKey sends runs against real servers in docker-hosts-tools.test.ts.
 */

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    existsSync: jest.fn(),
    readFileSync: jest.fn(),
  };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ParsedKey, utils } from 'ssh2';
import { SshKeyService } from './SshKeyService';

function reset(): SshKeyService {
  (SshKeyService as any)._instance = undefined;
  return SshKeyService.getInstance();
}

function mockConnection(result = { stdout: 'SSHLITE_KEY_ADDED\n', stderr: '', code: 0 }) {
  return {
    id: 'test',
    host: { name: 'h', host: 'h', port: 22, username: 'u' },
    state: 'connected',
    execWithExitCode: jest.fn().mockResolvedValue(result),
    writeFile: jest.fn().mockResolvedValue(undefined),
  } as any;
}

/** A public key line of the right form; the key itself is made up. */
function publicKey(type = 'ssh-ed25519', comment = 'me@laptop', keyBytes = 32): string {
  const field = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return `${type} ${Buffer.concat([field(Buffer.from(type)), field(Buffer.alloc(keyBytes, 7))]).toString('base64')} ${comment}`;
}

describe('SshKeyService.pushPublicKey', () => {
  let service: SshKeyService;

  beforeEach(() => {
    service = reset();
    (fs.existsSync as jest.Mock).mockReset().mockReturnValue(true);
    (fs.readFileSync as jest.Mock).mockReset();
  });

  it('errors when local file does not exist', async () => {
    (fs.existsSync as jest.Mock).mockReturnValue(false);
    const conn = mockConnection();
    await expect(service.pushPublicKey(conn, '/missing.pub')).rejects.toThrow('Public key not found');
  });

  it('errors when local file is empty', async () => {
    (fs.readFileSync as jest.Mock).mockReturnValue('');
    const conn = mockConnection();
    await expect(service.pushPublicKey(conn, '/empty.pub')).rejects.toThrow('empty');
  });

  it.each(['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'sk-ssh-ed25519@openssh.com'])('sends one %s line, without SFTP', async (type) => {
    const line = publicKey(type);
    (fs.readFileSync as jest.Mock).mockReturnValue('\uFEFF' + line + '\r\n');
    const conn = mockConnection();
    expect(await service.pushPublicKey(conn, '/key.pub')).toEqual({ added: true });
    expect(conn.execWithExitCode).toHaveBeenCalledTimes(1);
    expect(conn.execWithExitCode.mock.calls[0][0]).toContain(line);
    expect(conn.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nc2VjcmV0\n-----END OPENSSH PRIVATE KEY-----', /private key.*not sent/],
    ['PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nc2VjcmV0', /private key.*not sent/],
    ['just c2VjcmV0 text', /not an OpenSSH public key/],
    ['ssh-ed25519 c2VjcmV0 me@laptop', /not an OpenSSH public key/],
    [publicKey() + '\n' + publicKey('ssh-rsa'), /not an OpenSSH public key/],
    [publicKey('ssh-ed25519', 'me@laptop', 31), /not an OpenSSH public key/],
  ])('refuses anything but one public key line and does not repeat its text (%#)', async (text, message) => {
    (fs.readFileSync as jest.Mock).mockReturnValue(text);
    const conn = mockConnection();
    const err: Error = await service.pushPublicKey(conn, '/id_ed25519').then(() => { throw new Error('sent'); }, (e) => e);
    expect(err.message).toMatch(message);
    expect(err.message).not.toContain('c2VjcmV0');
    expect(conn.execWithExitCode).not.toHaveBeenCalled();
    expect(conn.writeFile).not.toHaveBeenCalled();
  });

  it('skips when the exact key line already exists', async () => {
    (fs.readFileSync as jest.Mock).mockReturnValue(publicKey());
    const result = await service.pushPublicKey(mockConnection({ stdout: 'SSHLITE_KEY_PRESENT\n', stderr: '', code: 0 }), '/key.pub');
    expect(result.added).toBe(false);
    expect(result.reason).toMatch(/already/i);
  });

  it.each([
    [{ stdout: '', stderr: "can't create authorized_keys: Permission denied", code: 1 }, /u@h.*Permission denied/],
    [{ stdout: '', stderr: '', code: 0 }, /could not be confirmed/],
  ])('never reports success without the confirmation of the server (%#)', async (result, message) => {
    (fs.readFileSync as jest.Mock).mockReturnValue(publicKey());
    await expect(service.pushPublicKey(mockConnection(result), '/key.pub')).rejects.toThrow(message);
  });

  it('falls back to /home/<user> when $HOME resolves empty', async () => {
    (fs.readFileSync as jest.Mock).mockReturnValue(publicKey());
    const conn = mockConnection();
    conn.host.username = 'bob';
    await service.pushPublicKey(conn, '/key.pub');
    expect(conn.execWithExitCode.mock.calls[0][0]).toContain('/home/bob');
  });
});

describe('SshKeyService.generateKey', () => {
  const real = jest.requireActual('fs') as typeof fs;
  let dir: string;
  let outFile: string;

  beforeEach(() => {
    (fs.existsSync as jest.Mock).mockReset().mockImplementation(real.existsSync);
    (fs.readFileSync as jest.Mock).mockReset().mockImplementation(real.readFileSync as any);
    dir = real.mkdtempSync(path.join(os.tmpdir(), 'sshlite-keygen-'));
    outFile = path.join(dir, 'id_test');
  });
  afterEach(() => real.rmSync(dir, { recursive: true, force: true }));

  const generate = (over: object = {}) =>
    reset().generateKey({ type: 'ed25519', comment: 'a b', passphrase: '', outFile, ...over });

  it.each(['ed25519', 'rsa'] as const)('writes a working %s pair protected by the passphrase', async (type) => {
    const result = await generate({ type, bits: 2048, passphrase: 'test-phrase' });
    const text = real.readFileSync(result.privateKeyPath, 'utf8');
    expect(utils.parseKey(text)).toBeInstanceOf(Error);
    const key = utils.parseKey(text, 'test-phrase') as ParsedKey;
    const pub = real.readFileSync(result.publicKeyPath, 'utf8').trim();
    expect(pub.split(' ')[1]).toBe(key.getPublicSSH().toString('base64'));
    expect(pub.endsWith(' a b')).toBe(true);
    expect(result.warning).toBeUndefined();
    expect(real.readdirSync(dir).sort()).toEqual(['id_test', 'id_test.pub']);
  }, 60000);

  it.each(['id_test', 'id_test.pub'])('does not touch an existing %s, and replaces it when told to', async (name) => {
    real.writeFileSync(path.join(dir, name), 'old');
    await expect(generate()).rejects.toThrow('already exists');
    expect(real.readFileSync(path.join(dir, name), 'utf8')).toBe('old');
    await generate({ overwrite: true });
    expect(real.readFileSync(path.join(dir, name), 'utf8')).not.toBe('old');
  });

  describe('when ssh2 makes a pair that no program accepts', () => {
    type Pair = { private: string; public: string };
    let broken: Pair;
    let spy: jest.SpyInstance;

    beforeAll(() => {
      // ssh2 drops the zero byte that about 1 in 256 ed25519 keys start with
      for (let i = 0; i < 50000 && !broken; i++) {
        const pair = utils.generateKeyPairSync('ed25519', { comment: 'a b' });
        if (utils.parseKey(pair.private) instanceof Error) { broken = pair; }
      }
      expect(broken).toBeDefined();
    }, 60000);
    afterEach(() => spy.mockRestore());

    /** The first `times` pairs are broken, the next ones are real. */
    function breakPairs(times: number): void {
      const generatePair = utils.generateKeyPair;
      spy = jest.spyOn(utils, 'generateKeyPair').mockImplementation(((type: any, options: any, done: any) =>
        spy.mock.calls.length <= times ? done(null, broken) : (generatePair as any)(type, options, done)) as any);
    }

    it('makes another one', async () => {
      breakPairs(2);
      const result = await generate();
      const key = utils.parseKey(real.readFileSync(result.privateKeyPath, 'utf8')) as ParsedKey;
      expect(key).not.toBeInstanceOf(Error);
      expect(real.readFileSync(result.publicKeyPath, 'utf8').split(' ')[1]).toBe(key.getPublicSSH().toString('base64'));
      expect(spy).toHaveBeenCalledTimes(3);
    });

    it('gives up after some attempts and leaves the key it should replace alone', async () => {
      breakPairs(Infinity);
      real.writeFileSync(outFile, 'old');
      real.writeFileSync(outFile + '.pub', 'old pub');
      await expect(generate({ overwrite: true })).rejects.toThrow(/No usable key.*Nothing was written.*try again/);
      expect(real.readFileSync(outFile, 'utf8')).toBe('old');
      expect(real.readFileSync(outFile + '.pub', 'utf8')).toBe('old pub');
      expect(real.readdirSync(dir).sort()).toEqual(['id_test', 'id_test.pub']);
    });
  });

  it('refuses a passphrase ssh-keygen would refuse', async () => {
    await expect(generate({ passphrase: 'abc' })).rejects.toThrow('five characters');
    expect(real.existsSync(outFile)).toBe(false);
  });
});

describe('SshKeyService.defaultKeyDir', () => {
  it('returns a path ending in .ssh', () => {
    const dir = SshKeyService.getInstance().defaultKeyDir();
    expect(dir).toMatch(/[\\/]\.ssh$/);
  });
});

/**
 * ~/.ssh/known_hosts in a home folder of its own, against SSH servers inside this test
 * that own one or two host keys.
 */
import { clearSshFolder } from '../__mocks__/testHome';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import { startTestServer, stopTestServers, useMemory } from '../__mocks__/testSshServer';
import { newKeyPair } from '../__mocks__/testHelpers';
import { window } from '../__mocks__/vscode';
import type { IKnownHostsFiles } from '../types';
import { setDiagOutputChannel } from '../utils/diagnosticLog';
import { checkKnownHosts, knownHostsPath, preferListedKeys, systemKnownHostsPath } from './knownHostsFile';
import { setGlobalState, SSHConnection } from './SSHConnection';

const ecdsaPair = () => (utils as any).generateKeyPairSync('ecdsa', { bits: 256 }) as { private: string; public: string };
const ed = newKeyPair();
const otherEd = newKeyPair();
const ecdsa = ecdsaPair();
const otherEcdsa = ecdsaPair();
const rsa = (utils as any).generateKeyPairSync('rsa', { bits: 2048 }) as { private: string; public: string };
const text = (pair: { public: string }): string => pair.public.trim().split(' ').slice(0, 2).join(' ');
const blob = (pair: { public: string }): Buffer => Buffer.from(pair.public.split(' ')[1], 'base64');
const fingerprint = (pair: { public: string }): string => crypto.createHash('sha256').update(blob(pair)).digest('base64');
const hashed = (name: string): string => {
  const salt = crypto.randomBytes(20);
  return `|1|${salt.toString('base64')}|${crypto.createHmac('sha1', salt).update(name).digest('base64')}`;
};

const writeLines = (file: string, lines: string[]): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
};
const given = (...lines: string[]): void => writeLines(knownHostsPath(), lines);

// The file for all users: only Windows lets a test put it elsewhere
const programData = fs.mkdtempSync(path.join(os.tmpdir(), 'program-data-'));
process.env.ProgramData = programData;
const systemFile = path.join(programData, 'ssh', 'ssh_known_hosts');
/** As the SSH config names it; without this, it is the default file only on Windows. */
const files = { system: [systemFile] };
const givenSystem = (...lines: string[]): void => writeLines(systemFile, lines);

afterEach(() => {
  clearSshFolder();
  fs.rmSync(path.dirname(systemFile), { recursive: true, force: true });
  stopTestServers();
});

describe('which lines are about a server', () => {
  it.each([
    ['plain name', 'web', 'web', 22, 'match'],
    ['any case', 'WEB', 'web', 22, 'match'],
    ['list', 'a,10.0.0.1,web', '10.0.0.1', 22, 'match'],
    ['port', '[web]:2222', 'web', 2222, 'match'],
    ['another port', '[web]:2222', 'web', 22, 'unknown'],
    ['no port in the file', 'web', 'web', 2222, 'unknown'],
    ['wildcards', 'w?b*.example.com', 'web1.example.com', 22, 'match'],
    ['a dot is not a wildcard', 'web.lan', 'webxlan', 22, 'unknown'],
    ['negation', '*.lan,!bad.lan', 'bad.lan', 22, 'unknown'],
    ['negation of another name', '!bad.lan,*.lan', 'good.lan', 22, 'match'],
    ['hashed', hashed('web'), 'web', 22, 'match'],
    ['hashed with port', hashed('[web]:2222'), 'WEB', 2222, 'match'],
    ['hashed, another name', hashed('other'), 'web', 22, 'unknown'],
    ['IPv6', '[::1]:2222', '::1', 2222, 'match'],
  ])('%s', (_name, hosts, host, port, kind) => {
    given('# comment', '', 'broken', 'web ssh-ed25519 !!!', `${hosts} ${text(ed)} me@laptop`);
    expect(checkKnownHosts(host as string, port as number, blob(ed)).kind).toBe(kind);
  });

  it.each([
    ['in any case, without the port', 'gate', 'GATE', 'match'],
    ['hashed', hashed('gate'), 'Gate', 'match'],
    ['wildcards', 'g*', 'gate', 'match'],
    ['listed with a port', '[gate]:2222', 'gate', 'unknown'],
    ['only the address is listed', '[web]:2222,web', 'gate', 'unknown'],
  ])('HostKeyAlias takes the place of address and port: %s', (_name, hosts, alias, kind) => {
    given(`${hosts} ${text(ed)}`);
    expect(checkKnownHosts('web', 2222, blob(ed), { alias }).kind).toBe(kind);
    expect(!!preferListedKeys('web', 2222, { alias })).toBe(kind === 'match');
  });

  it('with HostKeyAlias, another key of the address says nothing, another one or a revoked one of the alias does', () => {
    given(`web ${text(otherEd)}`, `gate ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed), { alias: 'gate' }).kind).toBe('match');
    expect(checkKnownHosts('web', 22, blob(otherEd), { alias: 'gate' })).toEqual({ kind: 'changed', listed: blob(ed) });
    given(`gate ${text(ed)}`, `@revoked gate ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed), { alias: 'gate' }).kind).toBe('revoked');
  });

  it('tells a changed key from a key of another type', () => {
    given(`web ${text(otherEd)}`);
    expect(checkKnownHosts('web', 22, blob(ed))).toEqual({ kind: 'changed', listed: blob(otherEd) });
    expect(checkKnownHosts('web', 22, blob(ecdsa)).kind).toBe('unknown');
    given(`web ${text(otherEd)}`, `web ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed)).kind).toBe('match');
  });

  it('refuses a revoked key', () => {
    given(`web ${text(ed)}`, `@revoked * ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed))).toEqual({ kind: 'revoked', file: knownHostsPath(), line: 2 });
  });

  it('never takes the key of a certificate authority for a key of the server', () => {
    given(`@cert-authority *.lan ${text(ed)}`);
    // Not trusted when the server shows the same key, not "changed" when it shows another one of that type
    for (const shown of [ed, otherEd]) {
      expect(checkKnownHosts('web.lan', 22, blob(shown))).toEqual({ kind: 'unknown', others: [], unreadable: [], authority: knownHostsPath(), vouched: undefined });
    }
    expect(checkKnownHosts('web', 22, blob(ed))).toMatchObject({ kind: 'unknown', authority: undefined });
    expect(preferListedKeys('web.lan', 22)).toBeUndefined();
    // A plain line beside it still counts
    given(`@cert-authority *.lan ${text(ed)}`, `web.lan ${text(otherEd)}`);
    expect(checkKnownHosts('web.lan', 22, blob(otherEd)).kind).toBe('match');
    expect(checkKnownHosts('web.lan', 22, blob(ed)).kind).toBe('changed');
  });

  it('is fine without a file', () => {
    expect(checkKnownHosts('web', 22, blob(ed)).kind).toBe('unknown');
  });
});

describe('the file for all users of the computer', () => {
  const kind = (host: string, port: number, pair: { public: string }) => checkKnownHosts(host, port, blob(pair), files).kind;

  it('is where OpenSSH has it', () => {
    const { platform } = process;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(systemKnownHostsPath()).toBe('/etc/ssh/ssh_known_hosts');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(systemKnownHostsPath()).toBe(systemFile);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('is read as the file of the user, with the same kinds of lines', () => {
    givenSystem(`${hashed('[web]:2222')} ${text(ed)}`, `*.lan,!bad.lan ${text(ed)}`, `@revoked * ${text(ecdsa)}`);
    expect(kind('web', 2222, ed)).toBe('match');
    expect(kind('web', 22, ed)).toBe('unknown');
    expect(kind('good.lan', 22, ed)).toBe('match');
    expect(kind('good.lan', 22, otherEd)).toBe('changed');
    expect(kind('bad.lan', 22, ed)).toBe('unknown');
    expect(checkKnownHosts('any', 22, blob(ecdsa), files)).toEqual({ kind: 'revoked', file: systemFile, line: 3 });
  });

  it('counts together with the file of the user', () => {
    given(`web ${text(otherEd)}`);
    givenSystem(`web ${text(ed)}`);
    expect(kind('web', 22, ed)).toBe('match');
    expect(kind('web', 22, otherEd)).toBe('match');
    givenSystem(`@revoked web ${text(otherEd)}`);
    expect(kind('web', 22, otherEd)).toBe('revoked');
    given(`@revoked web ${text(ed)}`);
    givenSystem(`web ${text(ed)}`);
    expect(kind('web', 22, ed)).toBe('revoked');
  });

  it('on Windows, where any user may be able to create it, does not give trust by itself', () => {
    const { platform } = process;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      givenSystem(`web ${text(otherEd)}`, `web ${text(ed)}`, `web ${text(ecdsa)}`, `@revoked bad ${text(ed)}`, `moved ${text(otherEd)}`);
      const ask = (host: string) => checkKnownHosts(host, 22, blob(ed));
      expect(ask('web')).toMatchObject({ kind: 'unknown', vouched: systemFile, others: [{ type: 'ssh-ed25519' }, { type: 'ecdsa-sha2-nistp256' }] });
      expect(ask('bad')).toMatchObject({ kind: 'revoked', file: systemFile });
      expect(ask('moved').kind).toBe('changed');
      // It cannot take back what the file of the user says
      given(`web ${text(otherEd)}`);
      expect(ask('web')).toEqual({ kind: 'changed', listed: blob(otherEd) });
      given(`web ${text(ed)}`);
      expect(ask('web').kind).toBe('match');
      // The user named the file in the SSH config
      given('');
      expect(checkKnownHosts('web', 22, blob(ed), files).kind).toBe('match');
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('may be unreadable, or have a file where its folder should be', () => {
    given(`web ${text(ed)}`);
    fs.mkdirSync(systemFile, { recursive: true });
    expect(kind('web', 22, ed)).toBe('match');
    expect(checkKnownHosts('other', 22, blob(ed), files)).toMatchObject({ kind: 'unknown', unreadable: [{ file: systemFile }] });
    fs.rmSync(path.dirname(systemFile), { recursive: true });
    fs.writeFileSync(path.dirname(systemFile), 'a file');
    expect(checkKnownHosts('other', 22, blob(ed), files)).toMatchObject({ kind: 'unknown', unreadable: [] });
  });

  it('is replaced by the files that the SSH config names, also by none', () => {
    const own = path.join(programData, 'own');
    writeLines(own, [`web ${text(ed)}`]);
    given(`web ${text(otherEd)}`);
    givenSystem(`web ${text(otherEd)}`);
    const all = { user: [path.join(programData, 'missing'), own], system: [] };
    expect(checkKnownHosts('web', 22, blob(ed), all).kind).toBe('match');
    expect(checkKnownHosts('web', 22, blob(otherEd), all).kind).toBe('changed');
    expect(checkKnownHosts('web', 22, blob(otherEd), { user: [], system: [] }).kind).toBe('unknown');
  });
});

describe('connecting', () => {
  let memory: ReturnType<typeof useMemory>;
  let connection: SSHConnection | undefined;
  beforeEach(() => { memory = useMemory(); });
  afterEach(() => connection?.disconnect());

  const connect = (port: number, knownHostsFiles: IKnownHostsFiles | undefined = files): Promise<void> => {
    connection = new SSHConnection(
      { id: '', name: 'srv', host: '127.0.0.1', port, username: 'u', source: 'saved', knownHostsFiles }, { id: 'pw', label: 'pw', type: 'password' });
    memory.creds.setSessionCredential(connection.id, 'pw', 'x');
    return connection.connect();
  };
  const stored = (port: number): string | undefined => memory.state.get('sshLite.knownHosts')?.[`127.0.0.1:${port}`];
  const questions = (): number => window.showInformationMessage.mock.calls.length + window.showWarningMessage.mock.calls.length;

  it('accepts a listed key without a question, stores it and leaves the file alone', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    given(`${hashed(`[127.0.0.1]:${port}`)} ${text(ed)}`);
    const before = fs.readFileSync(knownHostsPath(), 'utf-8');
    await connect(port);
    expect(questions()).toBe(0);
    expect(stored(port)).toBe(fingerprint(ed));
    expect(fs.readFileSync(knownHostsPath(), 'utf-8')).toBe(before);
  });

  it('finds the key by HostKeyAlias, and stores it for the address as always', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private, ecdsa.private] });
    given(`gate ${text(ecdsa)}`, `[127.0.0.1]:${port} ${text(otherEd)}`);
    await connect(port, { alias: 'gate' });
    expect(questions()).toBe(0);
    expect(memory.state.get('sshLite.knownHosts')).toEqual({ [`127.0.0.1:${port}`]: fingerprint(ecdsa) });
  });

  it('a key stored for the address still counts when HostKeyAlias finds another one; without it, that one warns', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    const before = { [`127.0.0.1:${port}`]: fingerprint(ed) };
    memory.state.set('sshLite.knownHosts', before);
    given(`gate ${text(otherEd)}`, `[127.0.0.1]:${port} ${text(ed)}`);
    await connect(port, { alias: 'gate' });
    expect(questions()).toBe(0);
    expect(memory.state.get('sshLite.knownHosts')).toEqual(before);
    memory.state.delete('sshLite.knownHosts');
    window.showWarningMessage.mockResolvedValue('Reject');
    await expect(connect(port, { alias: 'gate' })).rejects.toThrow('Host denied');
    expect(window.showWarningMessage.mock.calls[0][0]).toContain('HOST KEY CHANGED');
  });

  it('asks the server for the key type that is listed', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private, ecdsa.private] });
    given(`[127.0.0.1]:${port} ${text(ecdsa)}`);
    await connect(port);
    expect(questions()).toBe(0);
    expect(stored(port)).toBe(fingerprint(ecdsa));
  });

  it('does not take another key of the server for a changed one when one is stored', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private, ecdsa.private] });
    memory.state.set('sshLite.knownHosts', { [`127.0.0.1:${port}`]: fingerprint(ed) });
    given(`[127.0.0.1]:${port} ${text(ecdsa)}`);
    await connect(port);
    expect(questions()).toBe(0);
    expect(stored(port)).toBe(fingerprint(ed));
  });

  describe('to a server with keys of several types, again and again', () => {
    const all = [rsa.private, ecdsa.private, ed.private];
    const address = (port: number): string => `127.0.0.1:${port}`;
    const line = (port: number, pair: { public: string }): string => `[127.0.0.1]:${port} ${text(pair)}`;
    const again = async (port: number): Promise<void> => {
      await connection?.disconnect();
      await connect(port);
    };
    const warned = async (port: number): Promise<string> => {
      window.showWarningMessage.mockClear();
      window.showWarningMessage.mockResolvedValue('Reject');
      await connection?.disconnect();
      await expect(connect(port)).rejects.toThrow('Host denied');
      return window.showWarningMessage.mock.calls[0][0];
    };

    it.each([['ECDSA', ecdsa], ['RSA', rsa], ['Ed25519', ed]])('only the %s key is listed: no question, also after known_hosts is gone', async (_type, pair) => {
      const { port } = await startTestServer({ hostKeys: all });
      given(line(port, pair));
      await again(port);
      await again(port);
      clearSshFolder();
      await again(port);
      given(line(port, pair === ed ? ecdsa : ed));
      await again(port);
      expect(questions()).toBe(0);
      expect(memory.state.get('sshLite.knownHosts')).toEqual({ [address(port)]: fingerprint(pair) });
    });

    it('the listed key is outdated and the new one was accepted: no further question', async () => {
      const { port } = await startTestServer({ hostKeys: all });
      given(line(port, otherEcdsa));
      window.showWarningMessage.mockResolvedValue('Accept New Key');
      await again(port);
      expect(questions()).toBe(1);
      expect(stored(port)).toBe(fingerprint(ecdsa));
      await again(port);
      clearSshFolder();
      await again(port);
      expect(questions()).toBe(1);
    });

    it('a key accepted in the question stays the one that is asked for', async () => {
      const server = await startTestServer({ hostKeys: [ecdsa.private] });
      await again(server.port);
      expect(questions()).toBe(1);
      const { port } = await startTestServer({ hostKeys: all }); // the same server, with more keys now
      for (const key of ['sshLite.knownHosts', 'sshLite.knownHostKeyTypes']) {
        memory.state.set(key, { [address(port)]: memory.state.get(key)[address(server.port)] });
      }
      await again(port);
      expect(questions()).toBe(1);
    });

    it('a fingerprint of an older version has no type: the usual order, and the type is added', async () => {
      const { port } = await startTestServer({ hostKeys: all });
      memory.state.set('sshLite.knownHosts', { [address(port)]: fingerprint(ed) });
      given(line(port, ecdsa));
      await again(port);
      await again(port);
      expect(questions()).toBe(0);
      expect(memory.state.get('sshLite.knownHosts')).toEqual({ [address(port)]: fingerprint(ed) });
      expect(memory.state.get('sshLite.knownHostKeyTypes')).toEqual({ [address(port)]: `${fingerprint(ed)} ssh-ed25519` });
    });

    it('a type that cannot be written down stops no login', async () => {
      const { port } = await startTestServer({ hostKeys: all });
      const known = { [address(port)]: fingerprint(ed) };
      setGlobalState({ get: (key: string, fallback: unknown) => (key === 'sshLite.knownHosts' ? known : fallback), update: async () => { throw new Error('disk full'); } } as any);
      await again(port);
      expect(questions()).toBe(0);
    });

    it('a type of a fingerprint that an older version has replaced since does not count', async () => {
      const { port } = await startTestServer({ hostKeys: all });
      given(line(port, ecdsa));
      await again(port);
      memory.state.set('sshLite.knownHosts', { [address(port)]: fingerprint(ed) });
      await again(port);
      expect(questions()).toBe(0);
    });

    it.each([
      ['the server has no key of this type any more', [rsa.private, ed.private], ed],
      ['the key of this type is another one', [rsa.private, otherEcdsa.private, ed.private], otherEcdsa],
    ])('warns when %s, also when known_hosts lists the new key', async (_name, hostKeys, shown) => {
      const { port } = await startTestServer({ hostKeys });
      const before = { [address(port)]: fingerprint(ecdsa) };
      const type = { [address(port)]: `${fingerprint(ecdsa)} ecdsa-sha2-nistp256` };
      memory.state.set('sshLite.knownHosts', before);
      memory.state.set('sshLite.knownHostKeyTypes', type);
      for (const listed of [false, true]) {
        if (listed) { given(line(port, shown)); }
        const warning = await warned(port);
        expect(warning).toContain('HOST KEY CHANGED for 127.0.0.1!');
        expect(warning).toContain(`Old fingerprint: SHA256:${fingerprint(ecdsa).slice(0, 16)}`);
        expect(warning).toContain(`New fingerprint: SHA256:${fingerprint(shown).slice(0, 16)}`);
      }
      expect(memory.state.get('sshLite.knownHosts')).toEqual(before);
      expect(memory.state.get('sshLite.knownHostKeyTypes')).toEqual(type);
    });

    it('refuses the stored key once it is revoked, without falling back to another key', async () => {
      const { port } = await startTestServer({ hostKeys: all });
      given(line(port, ecdsa));
      await again(port);
      given(`@revoked ${line(port, ecdsa)}`, line(port, ed));
      await connection!.disconnect();
      await expect(connect(port)).rejects.toThrow('is marked as revoked');
      expect(questions()).toBe(0);
    });

    it.each([[5], ['x'], [null], [{ 'other:22': 'x y' }]])('a damaged list of types (%j) does not matter', async (types) => {
      const { port } = await startTestServer({ hostKeys: all });
      memory.state.set('sshLite.knownHosts', { [address(port)]: fingerprint(ed) });
      memory.state.set('sshLite.knownHostKeyTypes', typeof types === 'object' && types ? types : { [address(port)]: types });
      await again(port);
      expect(questions()).toBe(0);
    });
  });

  it('warns when another key of the same type is listed', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    given(`[127.0.0.1]:${port} ${text(otherEd)}`);
    window.showWarningMessage.mockResolvedValue('Reject');
    await expect(connect(port)).rejects.toThrow('Host denied');
    const shown = window.showWarningMessage.mock.calls[0][0];
    expect(shown).toContain('HOST KEY CHANGED for 127.0.0.1!');
    expect(shown).toContain(`Old fingerprint: SHA256:${fingerprint(otherEd).slice(0, 16)}`);
    expect(stored(port)).toBeUndefined();
    window.showWarningMessage.mockResolvedValue('Accept New Key');
    await connect(port);
    expect(stored(port)).toBe(fingerprint(ed));
  });

  it('warns when the file lists the key but another one is stored for this server', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    memory.state.set('sshLite.knownHosts', { [`127.0.0.1:${port}`]: fingerprint(otherEd) });
    given(`[127.0.0.1]:${port} ${text(ed)}`);
    window.showWarningMessage.mockResolvedValue('Reject');
    await expect(connect(port)).rejects.toThrow('Host denied');
    expect(window.showWarningMessage.mock.calls[0][0]).toContain('HOST KEY CHANGED');
    expect(stored(port)).toBe(fingerprint(otherEd));
  });

  it('asks as for a new server when only another key type is listed that the server does not have', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    given(`[127.0.0.1]:${port} ${text(ecdsa)}`);
    await connect(port);
    const question = window.showInformationMessage.mock.calls[0][0];
    expect(question).toContain("The authenticity of host '127.0.0.1' can't be established");
    expect(question).toContain(`Your known_hosts file knows this server by another key (ecdsa-sha2-nistp256 SHA256:${fingerprint(ecdsa)}).`);
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('says nothing about the file when the server is not in it', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    given(`other ${text(ecdsa)}`);
    await connect(port);
    expect(window.showInformationMessage.mock.calls[0][0]).not.toContain('known_hosts');
  });

  it('accepts a key from the file for all users, and leaves that file alone', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private, ecdsa.private] });
    givenSystem(`[127.0.0.1]:${port} ${text(ecdsa)}`);
    const before = fs.readFileSync(systemFile, 'utf-8');
    await connect(port);
    expect(questions()).toBe(0);
    expect(stored(port)).toBe(fingerprint(ecdsa));
    expect(fs.readFileSync(systemFile, 'utf-8')).toBe(before);
  });

  (process.platform === 'win32' ? it : it.skip)('asks once about a key that only the default file on Windows lists', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    givenSystem(`[127.0.0.1]:${port} ${text(ed)}`);
    await connect(port, {});
    expect(window.showInformationMessage.mock.calls[0][0]).toContain(`The file ${systemFile} lists this key for this server. Another user`);
    await connection!.disconnect();
    await connect(port, {});
    expect(questions()).toBe(1);
  });

  it('names the other files in the question and in the refusal', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    const folder = path.join(programData, 'folder');
    fs.mkdirSync(folder, { recursive: true });
    givenSystem(`[127.0.0.1]:${port} ${text(ecdsa)}`);
    window.showInformationMessage.mockResolvedValue('No');
    await expect(connect(port, { user: [folder], system: [systemFile] })).rejects.toThrow('Host denied');
    const question = window.showInformationMessage.mock.calls[0][0];
    expect(question).toContain(`The file ${systemFile} knows this server by another key (ecdsa-sha2-nistp256 SHA256:${fingerprint(ecdsa)}).`);
    expect(question).toContain(`The file ${folder} could not be read, so this server was not looked up in it (EISDIR`);
    givenSystem(`@revoked * ${text(ed)}`);
    await expect(connect(port)).rejects.toThrow(`marked as revoked in ${systemFile} (line 1)`);
  });

  it('says that it cannot check a certificate authority', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    given(`@cert-authority [127.0.0.1]:* ${text(ed)}`);
    await connect(port);
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(window.showInformationMessage.mock.calls[0][0]).toContain('Your known_hosts file trusts this server through a certificate authority. '
      + 'SSH Lite cannot check host certificates, so compare the fingerprint yourself.');
  });

  it('says in the question that the file could not be read', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    fs.mkdirSync(knownHostsPath(), { recursive: true });
    await connect(port);
    expect(window.showInformationMessage.mock.calls[0][0]).toMatch(/Your known_hosts file could not be read, so this server was not looked up in it \(EISDIR.*\)\./);
    expect(stored(port)).toBe(fingerprint(ed));
  });

  it('connects without a question when the file cannot be read but the key is stored', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    memory.state.set('sshLite.knownHosts', { [`127.0.0.1:${port}`]: fingerprint(ed) });
    fs.mkdirSync(knownHostsPath(), { recursive: true });
    const lines: string[] = [];
    setDiagOutputChannel({ appendLine: (line: string) => lines.push(line) } as any);
    await connect(port);
    expect(questions()).toBe(0);
    expect(lines.join('\n')).toMatch(/known-hosts.*read-failed.*EISDIR/);
  });

  it('refuses a revoked key without a question, also when it is stored', async () => {
    const { port } = await startTestServer({ hostKeys: [ed.private] });
    memory.state.set('sshLite.knownHosts', { [`127.0.0.1:${port}`]: fingerprint(ed) });
    given(`@revoked [127.0.0.1]:${port} ${text(ed)}`);
    await expect(connect(port)).rejects.toThrow('marked as revoked');
    expect(questions()).toBe(0);
  });
});

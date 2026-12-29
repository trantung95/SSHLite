/**
 * ~/.ssh/known_hosts in a home folder of its own, against SSH servers inside this test
 * that own one or two host keys.
 */
import { clearSshFolder } from '../__mocks__/testHome';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { utils } from 'ssh2';
import { startTestServer, stopTestServers, useMemory } from '../__mocks__/testSshServer';
import { newKeyPair } from '../__mocks__/testHelpers';
import { window } from '../__mocks__/vscode';
import { setDiagOutputChannel } from '../utils/diagnosticLog';
import { checkKnownHosts, knownHostsPath } from './knownHostsFile';
import { SSHConnection } from './SSHConnection';

const ecdsaPair = () => (utils as any).generateKeyPairSync('ecdsa', { bits: 256 }) as { private: string; public: string };
const ed = newKeyPair();
const otherEd = newKeyPair();
const ecdsa = ecdsaPair();
const text = (pair: { public: string }): string => pair.public.trim().split(' ').slice(0, 2).join(' ');
const blob = (pair: { public: string }): Buffer => Buffer.from(pair.public.split(' ')[1], 'base64');
const fingerprint = (pair: { public: string }): string => crypto.createHash('sha256').update(blob(pair)).digest('base64');
const hashed = (name: string): string => {
  const salt = crypto.randomBytes(20);
  return `|1|${salt.toString('base64')}|${crypto.createHmac('sha1', salt).update(name).digest('base64')}`;
};

function given(...lines: string[]): void {
  fs.mkdirSync(path.dirname(knownHostsPath()), { recursive: true });
  fs.writeFileSync(knownHostsPath(), lines.join('\n') + '\n');
}
afterEach(() => {
  clearSshFolder();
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

  it('tells a changed key from a key of another type', () => {
    given(`web ${text(otherEd)}`);
    expect(checkKnownHosts('web', 22, blob(ed))).toEqual({ kind: 'changed', listed: blob(otherEd) });
    expect(checkKnownHosts('web', 22, blob(ecdsa)).kind).toBe('unknown');
    given(`web ${text(otherEd)}`, `web ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed)).kind).toBe('match');
  });

  it('refuses a revoked key and ignores certificate authorities', () => {
    given(`@cert-authority * ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed)).kind).toBe('unknown');
    given(`web ${text(ed)}`, `@revoked * ${text(ed)}`);
    expect(checkKnownHosts('web', 22, blob(ed))).toEqual({ kind: 'revoked', line: 2 });
  });

  it('is fine without a file', () => {
    expect(checkKnownHosts('web', 22, blob(ed)).kind).toBe('unknown');
  });
});

describe('connecting', () => {
  let memory: ReturnType<typeof useMemory>;
  let connection: SSHConnection | undefined;
  beforeEach(() => { memory = useMemory(); });
  afterEach(() => connection?.disconnect());

  const connect = (port: number): Promise<void> => {
    connection = new SSHConnection(
      { id: '', name: 'srv', host: '127.0.0.1', port, username: 'u', source: 'saved' }, { id: 'pw', label: 'pw', type: 'password' });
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

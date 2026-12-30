/** A host with several key files, against an SSH server inside this test. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import { newKeyPair } from '../__mocks__/testHelpers';
import { startTestServer, stopTestServers, useMemory } from '../__mocks__/testSshServer';
import { window } from '../__mocks__/vscode';
import { SavedCredential } from '../services/CredentialService';
import { SSHConnection } from './SSHConnection';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-'));
const pairs = { one: newKeyPair(), two: newKeyPair(), three: newKeyPair(), locked: newKeyPair({ passphrase: 'open' }) };
const file = (name: string): string => path.join(folder, name);
for (const [name, pair] of Object.entries(pairs)) { fs.writeFileSync(file(name), pair.private); }
fs.writeFileSync(file('damaged'), 'not a key');
const publicOf = (name: keyof typeof pairs): Buffer => (utils.parseKey(pairs[name].public) as any).getPublicSSH();

let connection: SSHConnection | undefined;
let offered: string[];
let agent: string | undefined;

/** Logs in with these files to a server that takes only the key `accepts`. */
async function login(files: string[], accepts: keyof typeof pairs, credentialFor?: string): Promise<void> {
  const memory = useMemory();
  window.showInputBox.mockResolvedValue('open');
  offered = [];
  const { port } = await startTestServer({
    auth: (ctx) => {
      if (ctx.method !== 'publickey') { ctx.reject(['publickey']); return; }
      const name = (Object.keys(pairs) as Array<keyof typeof pairs>).find((n) => publicOf(n).equals(ctx.key.data))!;
      if (!offered.includes(name)) { offered.push(name); }
      if (name === accepts) { ctx.accept(); } else { ctx.reject(['publickey']); }
    },
  });
  const paths = files.map(file);
  const credential: SavedCredential | undefined = credentialFor
    ? await memory.creds.addCredential(`127.0.0.1:${port}:u`, 'SSH Key', 'privateKey', '', file(credentialFor))
    : undefined;
  connection = new SSHConnection({
    id: '', name: 'srv', host: '127.0.0.1', port, username: 'u', source: 'ssh-config', privateKeyPath: paths[0], privateKeyPaths: paths,
  }, credential);
  await connection.connect();
}

beforeEach(() => {
  agent = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
});
afterEach(async () => {
  if (agent !== undefined) { process.env.SSH_AUTH_SOCK = agent; }
  await connection?.disconnect();
  stopTestServers();
});
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

it('tries every key in order until one is accepted, without a question', async () => {
  await login(['one', 'two', 'three'], 'three');
  expect(offered).toEqual(['one', 'two', 'three']);
  expect(window.showInputBox).not.toHaveBeenCalled();
});

it('leaves out files that are missing or damaged', async () => {
  await login(['gone', 'damaged', 'two'], 'two');
  expect(offered).toEqual(['two']);
});

it('asks for the passphrase of a key only after the keys without one were refused', async () => {
  await login(['locked', 'one'], 'one');
  expect(window.showInputBox).not.toHaveBeenCalled();
  await connection?.disconnect();
  await login(['locked', 'one'], 'locked');
  expect(offered).toEqual(['one', 'locked']);
  expect(window.showInputBox).toHaveBeenCalledTimes(1);
});

it('an account saved for one of the keys goes on with the others', async () => {
  await login(['one', 'two', 'three'], 'three', 'two');
  expect(offered).toEqual(['two', 'one', 'three']);
});

it('an account whose key file is gone uses the others', async () => {
  await login(['gone', 'two'], 'two', 'gone');
  expect(offered).toEqual(['two']);
});

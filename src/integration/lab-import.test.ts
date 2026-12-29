/**
 * "Import from PuTTY, WinSCP or FileZilla..." against the container lab: a file of each program
 * (and keys made by the real reg.exe under a temporary key) is imported through the review, and
 * the imported entries then log in to the real servers.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { activate } from '../extension';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { CredentialService } from '../services/CredentialService';
import { HostService } from '../services/HostService';
import { HostGroupTreeItem, HostTreeProvider, ServerTreeItem } from '../providers/HostTreeProvider';
import { createMockExtensionContext } from '../__mocks__/vscode';
import { IHostConfig } from '../types';
import { connectLab, DISTRIBUTIONS, LAB } from './labServers';

jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

// The registry of this computer is never read: only keys under the temporary root of this test
jest.mock('../import/registry', () => {
  const actual = jest.requireActual('../import/registry');
  return {
    ...actual,
    queryRegistry: jest.fn(async (key: string) => {
      const root = process.env.SSHLITE_LAB_REGISTRY;
      if (!root || !key.startsWith('HKCU\\Software\\')) { return undefined; }
      const found = await actual.queryRegistry(key.replace('HKCU\\Software\\', `HKCU\\Software\\${root}\\`));
      // The readers know the sessions by their real path
      return found?.map((k: { path: string }) => ({ ...k, path: k.path.replace(`\\${root}\\`, '\\') }));
    }),
  };
});

const OFF_PORT = 23309; // nothing listens there
const tag = `rm-hosts-${Math.random().toString(36).slice(2, 8)}`;
/** A server and the kind of PuTTY key that logs in to it. */
const KEY_SERVERS = [['alpineBare', 'v3-ed25519'], ['ubuntu', 'v2-rsa'], ['arch', 'v3-ecdsa521']] as const;
const hostnameOf = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-import-'));
/** Keys written by puttygen, see src/import/fixtures/README.md. */
const KEYS = path.join(__dirname, '..', 'import', 'fixtures', 'keys');
const KEY_PASSPHRASE = 'fixture pass';
const publicKey = (kind: string): string =>
  `${fs.readFileSync(path.join(KEYS, `${kind}.pub`), 'utf8').split(' ').slice(0, 2).join(' ')} ${tag}`;
const file = (name: string, content: string | Buffer): string => {
  const target = path.join(root, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
};

const stored: Record<string, unknown> = {};
const picks: string[] = [];
const passwords: string[] = [];
const prompts: string[] = [];
let provider: HostTreeProvider;
let context: ReturnType<typeof createMockExtensionContext>;
const previousAppData = process.env.APPDATA;

const manager = () => ConnectionManager.getInstance();
const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(`sshLite.${command}`, ...args);
const saved = () => (stored['sshLite.hosts'] ?? []) as Array<Record<string, unknown>>;
const listed = (name: string) => HostService.getInstance().getAllHosts().find((h) => h.name === name) as IHostConfig;
const panels = () => (vscode.window.createWebviewPanel as jest.Mock).mock;
const errors = () => (vscode.window.showErrorMessage as jest.Mock).mock.calls.map((c) => String(c[0]));

async function disconnectAll(): Promise<void> {
  for (const connection of manager().getAllConnections()) {
    await manager().disconnect(connection.id);
  }
}

/** Start from an empty Hosts panel with no saved password. */
async function forgetEverything(): Promise<void> {
  await disconnectAll();
  for (const host of HostService.getInstance().getAllHosts()) {
    await CredentialService.getInstance().deleteAll(host.id);
  }
  CredentialService.getInstance().clearSession();
  for (const key of Object.keys(stored)) { delete stored[key]; }
  passwords.length = 0;
  prompts.length = 0;
}

/** Run the import; the whole review is accepted. Returns the page that was reviewed. */
async function importFrom(program: string, source: { file?: string; found?: string }): Promise<string> {
  picks.push(program, ...(source.found ? [source.found] : []));
  if (source.file) {
    (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(source.file)]);
  }
  const before = panels().calls.length;
  let done = false;
  const running = Promise.resolve(run('importFromProgram')).then(() => { done = true; });
  while (!done && panels().calls.length === before) {
    await new Promise((r) => setTimeout(r, 10));
  }
  let page = '';
  if (panels().calls.length > before) {
    const panel = panels().results.at(-1)!.value;
    page = panel.webview.html as string;
    const ids = [...page.matchAll(/data-side="file" data-id="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    panel._fireMessage({ type: 'import', selectedIds: ids });
  }
  await running;
  return page;
}

/** Click the imported entry; `password` is what the user types if asked. */
async function connect(name: string, password?: string): Promise<SSHConnection | undefined> {
  const host = listed(name);
  if (password !== undefined) { passwords.push(password); }
  await run('connect', new ServerTreeItem(`${host.host}:${host.port}`, [host], false));
  return manager().getConnection(host.id) as SSHConnection | undefined;
}

beforeAll(async () => {
  process.env.APPDATA = path.join(root, 'appdata');
  jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
    (section?: string) =>
      ({
        get: (key: string, fallback?: unknown) => stored[`${section}.${key}`] ?? fallback,
        inspect: (key: string) => ({ key, globalValue: stored[`${section}.${key}`] }),
        has: (key: string) => `${section}.${key}` in stored,
        update: async (key: string, value: unknown) => { stored[`${section}.${key}`] = value; },
      }) as unknown as vscode.WorkspaceConfiguration
  );
  (vscode.workspace.fs.stat as jest.Mock).mockImplementation(async (uri: vscode.Uri) => ({ size: fs.statSync(uri.fsPath).size }));
  (vscode.workspace.fs.readFile as jest.Mock).mockImplementation(async (uri: vscode.Uri) => fs.readFileSync(uri.fsPath));
  (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: unknown[]) => {
    if (typeof items[0] === 'string') { return items[1]; } // Save password? No
    const want = picks.shift() ?? '\u0000';
    return (items as Array<{ label: string }>).find((i) => i.label.includes(want));
  });
  (vscode.window.showInputBox as jest.Mock).mockImplementation(async (options: { prompt?: string }) => {
    prompts.push(options?.prompt ?? '');
    return passwords.shift();
  });
  // New host keys are accepted
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  context = createMockExtensionContext();
  const memory = new Map<string, unknown>();
  context.globalState.get.mockImplementation((key: string, fallback?: unknown) => memory.get(key) ?? fallback);
  context.globalState.update.mockImplementation(async (key: string, value: unknown) => { memory.set(key, value); });
  activate(context as unknown as vscode.ExtensionContext);
  provider = (vscode.window.createTreeView as jest.Mock).mock.calls.find((c) => c[0] === 'sshLite.hosts')![1].treeDataProvider;
});

afterAll(async () => {
  await disconnectAll();
  context.subscriptions.forEach((s) => s?.dispose?.());
  if (previousAppData === undefined) { delete process.env.APPDATA; } else { process.env.APPDATA = previousAppData; }
  fs.rmSync(root, { recursive: true, force: true });
});

/** Prepare or clean up as "admin", leaving no connection and no stored-password stand-in behind. */
async function asAdmin(name: keyof typeof LAB, command: string): Promise<void> {
  const connection = await connectLab(LAB[name], { username: 'admin' }, 'adminpass');
  try {
    await connection.exec(command);
  } finally {
    await manager().disconnect(connection.id);
    (CredentialService.getInstance().getCredentialSecret as jest.Mock).mockRestore();
  }
}

/** Let these keys log in as "admin", or take all keys of this test away again. */
const allowKeys = (name: keyof typeof LAB, kinds: readonly string[]) =>
  asAdmin(name, `printf '%s\\n' ${kinds.map((kind) => `'${publicKey(kind)}'`).join(' ')} >> "$HOME/.ssh/authorized_keys"`);
const removeKeys = (name: keyof typeof LAB) => asAdmin(name, `sed -i '/ ${tag}$/d' "$HOME/.ssh/authorized_keys"`);

const dword = (n: number) => `dword:${n.toString(16).padStart(8, '0')}`;
const regPath = (value: string) => value.replace(/\\/g, '\\\\');

describe('a PuTTY .reg export', () => {
  let page: string;

  const session = (name: string, values: Record<string, string | number>) => [
    `[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\${encodeURIComponent(name)}]`,
    ...Object.entries({ Protocol: 'ssh', HostName: '127.0.0.1', ...values }).map(([k, v]) =>
      typeof v === 'number' ? `"${k}"=${dword(v)}` : `"${k}"="${regPath(v)}"`),
    '',
  ].join('\r\n');

  beforeAll(async () => {
    await forgetEverything();
    for (const [name, kind] of KEY_SERVERS) {
      file(`keys/my ${kind}.ppk`, fs.readFileSync(path.join(KEYS, `${kind}-plain.ppk`)));
      await allowKeys(name, [kind]);
    }
    const content = [
      'Windows Registry Editor Version 5.00', '',
      ...DISTRIBUTIONS.map((name) => session(`${name} (PuTTY)`, { UserName: 'testuser', PortNumber: LAB[name] })),
      ...KEY_SERVERS.map(([name, kind]) =>
        session(`key ${name}`, { UserName: 'admin', PortNumber: LAB[name], PublicKeyFile: path.join(root, 'keys', `my ${kind}.ppk`) })),
      session('Máy chủ cũ', { UserName: 'admin', PortNumber: LAB.debian, PublicKeyFile: path.join(KEYS, 'v3-ed448-plain.ppk') }),
      session('serial line', { Protocol: 'serial' }),
      session('switched off', { UserName: 'testuser', PortNumber: OFF_PORT }),
    ].join('\r\n');
    page = await importFrom('PuTTY', { file: file('sessions.reg', Buffer.from(`\uFEFF${content}`, 'utf16le')) });
  });

  afterAll(async () => {
    await disconnectAll();
    for (const [name] of KEY_SERVERS) {
      await removeKeys(name);
    }
  });

  it('shows in the review what is left out and which key cannot be used', () => {
    expect(page).toContain('serial line');
    expect(page).toContain('PuTTYgen');
    expect(page).toContain('Máy chủ cũ');
    expect(saved()).toHaveLength(DISTRIBUTIONS.length + KEY_SERVERS.length + 2);
    expect(saved().find((h) => h.name === 'Máy chủ cũ')).not.toHaveProperty('privateKeyPath');
  });

  it.each(DISTRIBUTIONS)('connects with the imported entry on %s, asking for the password', async (name) => {
    const connection = await connect(`${name} (PuTTY)`, 'testpass');
    expect((await connection!.exec('cat /etc/hostname')).trim()).toBe(hostnameOf(name));
    expect(prompts.at(-1)).toContain('testuser@127.0.0.1');
  });

  it.each(KEY_SERVERS)('logs in with the imported .ppk key on %s (%s), without any question', async (name) => {
    const asked = prompts.length;
    const connection = await connect(`key ${name}`);
    expect((await connection!.exec('id -un')).trim()).toBe('admin');
    expect(prompts).toHaveLength(asked);
  });

  it('names the refused connection of an entry whose server is off', async () => {
    const before = errors().length;
    expect(await connect('switched off', 'testpass')).toBeUndefined();
    expect(errors().slice(before).join()).toMatch(/refused|ECONNREFUSED/i);
  });
});

describe('every kind of key PuTTYgen writes', () => {
  // DSA is not here: OpenSSH switched it off in 2015 and has removed it
  const files = fs.readdirSync(KEYS).filter((name) => name.endsWith('.ppk') && !/dsa-|ed448|certificate/.test(name.replace('ecdsa', '')));
  const kindOf = (name: string) => name.split('-').slice(0, 2).join('-');

  /** One entry whose key file is `name`. */
  async function connectWith(name: string, ...typed: string[]): Promise<SSHConnection | undefined> {
    await forgetEverything();
    await HostService.getInstance().saveHost({
      name: 'by key', host: '127.0.0.1', port: LAB.debian, username: 'admin', privateKeyPath: path.join(KEYS, name),
    });
    passwords.push(...typed);
    return connect('by key');
  }

  beforeAll(() => allowKeys('debian', [...new Set(files.map(kindOf))]));
  afterAll(async () => {
    await forgetEverything();
    await removeKeys('debian');
  });

  it.each(files)('logs in with %s, asking only for a passphrase', async (name) => {
    const locked = !/plain|utf8/.test(name);
    const connection = await connectWith(name, ...(locked ? [KEY_PASSPHRASE] : []));
    expect((await connection!.exec('id -un')).trim()).toBe('admin');
    expect(prompts).toEqual(locked ? [expect.stringMatching(/passphrase/i)] : []);
  });

  it('says that the passphrase is wrong, and logs in with the right one', async () => {
    const before = errors().length;
    expect(await connectWith('v3-ed25519-locked.ppk', 'wrong')).toBeUndefined();
    expect(errors().slice(before).join()).toContain('bad passphrase?');
    expect(await connect('by key', KEY_PASSPHRASE)).toBeDefined();
  });

  it('names PuTTYgen for a key that cannot be used', async () => {
    const before = errors().length;
    expect(await connectWith('v3-ed448-locked.ppk')).toBeUndefined();
    expect(errors().slice(before).join()).toMatch(/ssh-ed448.*PuTTYgen/);
  });
});

describe('a WinSCP.ini found in the usual place', () => {
  let page: string;

  beforeAll(async () => {
    await forgetEverything();
    const site = (name: string, lines: string[]) => [`[Sessions\\${name}]`, ...lines, ''].join('\r\n');
    file('appdata/WinSCP.ini', `\uFEFF${[
      ...DISTRIBUTIONS.map((name) => site(`Lab%20servers/${name}`, [
        'HostName=127.0.0.1', `PortNumber=${LAB[name]}`, 'UserName=testuser', 'Password=A35C7A53A3A3A3', 'FSProtocol=2',
      ])),
      site('T%E1%BB%87p/ftp', ['HostName=127.0.0.1', `PortNumber=${LAB.ftp}`, 'UserName=ftpuser', 'FSProtocol=5', 'Ftps=0']),
      site('web', ['HostName=127.0.0.1', 'UserName=x', 'FSProtocol=6']),
    ].join('\r\n')}`);
    page = await importFrom('WinSCP', { found: 'WinSCP.ini' });
  });

  it('keeps folders as groups, leaves WebDAV out and stores no password', () => {
    expect(page).toContain('WebDAV');
    expect(saved()).toHaveLength(DISTRIBUTIONS.length + 1);
    expect(JSON.stringify(stored)).not.toContain('A35C7A53');
    const groups = provider.getChildren().filter((i): i is HostGroupTreeItem => i instanceof HostGroupTreeItem);
    expect(groups.map((g) => [g.group, g.description])).toEqual([
      ['Lab servers', `0 of ${DISTRIBUTIONS.length} connected`],
      ['Tệp', '0 of 1 connected'],
    ]);
  });

  it.each(DISTRIBUTIONS)('connects with the imported entry on %s', async (name) => {
    const connection = await connect(name, 'testpass');
    expect((await connection!.exec('cat /etc/hostname')).trim()).toBe(hostnameOf(name));
  });

  it('connects the imported FTP site and lists its folder', async () => {
    const connection = await connect('ftp', 'ftppass');
    expect(errors().filter((e) => /ftp/i.test(e))).toEqual([]);
    await expect(connection!.listFiles('~')).resolves.toBeInstanceOf(Array);
  });
});

describe('a FileZilla sitemanager.xml', () => {
  beforeAll(async () => {
    await forgetEverything();
    const server = (name: string, port: number, user: string, protocol: number) =>
      `<Server><Host>127.0.0.1</Host><Port>${port}</Port><Protocol>${protocol}</Protocol><User>${user}</User>` +
      `<Pass encoding="base64">${Buffer.from('filezilla-secret').toString('base64')}</Pass><Logontype>1</Logontype><Name>${name}</Name></Server>`;
    await importFrom('FileZilla', {
      file: file('sitemanager.xml', `<?xml version="1.0" encoding="UTF-8"?><FileZilla3><Servers><Folder expanded="1">Lab &amp; more<Folder>all
        ${DISTRIBUTIONS.map((name) => server(name, LAB[name], 'testuser', 1)).join('')}
        </Folder></Folder>${server('plain ftp', LAB.ftp, 'ftpuser', 6)}</Servers></FileZilla3>`),
    });
  });

  it('stores groups from the folders and nothing of the passwords', () => {
    expect(saved()).toHaveLength(DISTRIBUTIONS.length + 1);
    expect(new Set(Object.values(stored['sshLite.hostGroups'] as object))).toEqual(new Set(['Lab & more/all']));
    const everything = JSON.stringify([stored, (context.secrets as unknown as Record<string, unknown>)], (_k, v) => (v instanceof Map ? [...v] : v));
    expect(everything).not.toContain('filezilla-secret');
    expect(everything).not.toContain(Buffer.from('filezilla-secret').toString('base64'));
  });

  it.each(DISTRIBUTIONS)('connects with the imported entry on %s', async (name) => {
    const connection = await connect(name, 'testpass');
    expect((await connection!.exec('cat /etc/hostname')).trim()).toBe(hostnameOf(name));
  });

  it('reports a wrong password typed for an imported entry, then connects with the right one', async () => {
    await forgetSession('ubuntu');
    const before = errors().length;
    expect(await connect('ubuntu', 'not-the-password')).toBeUndefined();
    expect(errors().slice(before).join()).toMatch(/authentication|password/i);
    passwords.length = 0;
    expect(await connect('ubuntu', 'testpass')).toBeDefined();
  });

  it('connects the imported plain FTP site', async () => {
    const connection = await connect('plain ftp', 'ftppass');
    await expect(connection!.listFiles('~')).resolves.toBeInstanceOf(Array);
  });

  it('changes nothing for a broken file', async () => {
    const before = JSON.stringify(stored);
    await importFrom('FileZilla', { file: file('broken.xml', '<FileZilla3><Servers><Server><Host>127') });
    expect(errors().at(-1)).toContain('broken');
    expect(JSON.stringify(stored)).toBe(before);
  });
});

async function forgetSession(name: string): Promise<void> {
  const host = listed(name);
  await manager().disconnect(host.id);
  await CredentialService.getInstance().deleteAll(host.id);
  CredentialService.getInstance().clearSession();
}

// Writes to the registry of this computer, under a key of its own that it deletes again: only when asked for
const mayWriteRegistry = process.platform === 'win32' && process.env.SSHLITE_TEST_REGISTRY === '1';
(mayWriteRegistry ? describe : describe.skip)('PuTTY sessions read by the real reg.exe', () => {
  const registryRoot = `SSHLiteTest-${Math.random().toString(36).slice(2, 10)}`;
  const temporary = `HKCU\\Software\\${registryRoot}`;
  const sessions = `${temporary}\\SimonTatham\\PuTTY\\Sessions`;
  const reg = (...args: string[]) => execFileSync('reg.exe', args, { stdio: 'pipe' });

  beforeAll(async () => {
    await forgetEverything();
    for (const name of DISTRIBUTIONS) {
      const at = `${sessions}\\reg%20${name}`;
      reg('add', at, '/v', 'HostName', '/d', '127.0.0.1', '/f');
      reg('add', at, '/v', 'UserName', '/d', 'testuser', '/f');
      reg('add', at, '/v', 'PortNumber', '/t', 'REG_DWORD', '/d', String(LAB[name]), '/f');
    }
    reg('add', `${sessions}\\M%C3%A1y%20%26%20co`, '/v', 'HostName', '/d', 'máy.example', '/f');
    reg('add', `${sessions}\\Default%20Settings`, '/v', 'HostName', '/d', '', '/f');
    process.env.SSHLITE_LAB_REGISTRY = registryRoot;
    await importFrom('PuTTY', { found: 'sessions of this computer' });
  });

  afterAll(() => {
    delete process.env.SSHLITE_LAB_REGISTRY;
    reg('delete', temporary, '/f');
    expect(() => reg('query', temporary)).toThrow();
  });

  it('imports every session, non-English names and hosts unchanged', () => {
    expect(saved().map((h) => h.name).sort()).toEqual([...DISTRIBUTIONS.map((n) => `reg ${n}`), 'Máy & co'].sort());
    expect(saved().find((h) => h.name === 'Máy & co')!.host).toBe('máy.example');
  });

  it.each(DISTRIBUTIONS)('connects with the imported entry on %s', async (name) => {
    const connection = await connect(`reg ${name}`, 'testpass');
    expect((await connection!.exec('cat /etc/hostname')).trim()).toBe(hostnameOf(name));
  });
});

/** "Import from PuTTY, WinSCP or FileZilla...": from the pick to the saved settings. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerProgramImportCommands, ProgramPlaces } from './programImportCommands';
import { PUTTY_KEY, WINSCP_KEY } from '../import/registry';
import { RegKey } from '../import/regFile';
import { HostService } from '../services/HostService';
import { CredentialService } from '../services/CredentialService';
import { ConnectionPortabilityService } from '../services/ConnectionPortabilityService';
import { createMockExtensionContext, resetWindowMocks } from '../__mocks__/vscode';

var stored: Record<string, unknown> = {};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'programs-'));
const write = (name: string, content: string): string => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

const filezilla = (...servers: string[]) => `<FileZilla3><Servers>${servers.join('')}</Servers></FileZilla3>`;
const site = (name: string, host: string, more = '<User>u</User>') =>
  `<Server><Host>${host}</Host><Protocol>1</Protocol>${more}<Name>${name}</Name></Server>`;

let places: ProgramPlaces;
let disposables: vscode.Disposable[] = [];
let picks: string[] = [];
const offered: string[][] = [];

const saved = () => (stored['sshLite.hosts'] ?? []) as Array<Record<string, unknown>>;
const panel = () => (vscode.window.createWebviewPanel as jest.Mock).mock.results.at(-1)?.value;
const page = () => panel().webview.html as string;
const messages = (kind: 'showInformationMessage' | 'showErrorMessage' | 'showWarningMessage') =>
  (vscode.window[kind] as jest.Mock).mock.calls.map((c) => String(c[0]));

/** Run the command; `choose` answers the review with the ids to import (undefined: cancel). */
async function importFrom(choose?: (ids: string[]) => string[] | undefined): Promise<void> {
  let done = false;
  const opened = () => (vscode.window.createWebviewPanel as jest.Mock).mock.calls.length;
  const before = opened();
  const running = Promise.resolve(vscode.commands.executeCommand('sshLite.importFromProgram')).then(() => { done = true; });
  for (let i = 0; i < 500 && !done && opened() === before; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if (opened() > before) {
    const ids = [...page().matchAll(/data-side="file" data-id="([^"]*)"/g)].map((m) => m[1]);
    const chosen = choose?.(ids);
    panel()._fireMessage(chosen ? { type: 'import', selectedIds: chosen } : { type: 'cancel' });
  }
  await running;
}

const all = (ids: string[]) => ids;

beforeEach(() => {
  resetWindowMocks();
  (vscode.window.createWebviewPanel as jest.Mock).mockClear();
  (vscode.window.showOpenDialog as jest.Mock).mockReset();
  stored = {};
  picks = [];
  for (const place of ['appdata', 'home']) {
    fs.rmSync(path.join(root, place), { recursive: true, force: true });
  }
  offered.length = 0;
  (vscode.commands as any)._clearRegistry();
  (HostService as any)._instance = undefined;
  (CredentialService as any)._instance = undefined;
  (ConnectionPortabilityService as any)._instance = undefined;
  CredentialService.getInstance().initialize(createMockExtensionContext() as any);
  jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
    (section?: string) =>
      ({
        get: (key: string, fallback?: unknown) => stored[`${section}.${key}`] ?? fallback,
        inspect: (key: string) => ({ key, globalValue: stored[`${section}.${key}`] }),
        update: async (key: string, value: unknown) => { stored[`${section}.${key}`] = value; },
      }) as unknown as vscode.WorkspaceConfiguration
  );
  (vscode.workspace.fs.stat as jest.Mock).mockImplementation(async (uri: vscode.Uri) => ({ size: fs.statSync(uri.fsPath).size }));
  (vscode.workspace.fs.readFile as jest.Mock).mockImplementation(async (uri: vscode.Uri) => fs.readFileSync(uri.fsPath));
  (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: Array<{ label: string }>) => {
    offered.push(items.map((i) => i.label));
    const want = picks.shift();
    return items.find((i) => i.label.includes(want ?? '\u0000'));
  });
  places = { platform: 'win32', home: path.join(root, 'home'), appData: path.join(root, 'appdata'), registry: jest.fn(async () => undefined) };
  disposables.forEach((d) => d.dispose());
  disposables = registerProgramImportCommands(places);
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const openFile = (file: string) => (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);

it('asks for the program first and looks nowhere before that', async () => {
  picks = [];
  await importFrom();
  expect(offered).toEqual([['PuTTY', 'WinSCP', 'FileZilla']]);
  expect(places.registry).not.toHaveBeenCalled();
  expect(vscode.window.showOpenDialog).not.toHaveBeenCalled();
});

it('imports sessions of the registry after review, without passwords', async () => {
  (places.registry as jest.Mock).mockImplementation(async (key: string) =>
    key === PUTTY_KEY
      ? [{ path: `${key}\\web`, values: new Map<string, string | number>([['HostName', 'web.example'], ['UserName', 'u']]) }]
      : undefined);
  picks = ['PuTTY', 'sessions of this computer'];
  await importFrom(all);

  expect(places.registry).toHaveBeenCalledWith(PUTTY_KEY);
  expect(page()).toContain('Passwords are not imported');
  expect(saved()).toEqual([{ name: 'web', host: 'web.example', port: 22, username: 'u' }]);
  expect(messages('showInformationMessage').at(-1)).toContain('imported 1 connection from PuTTY');
});

it('saves nothing when the review is cancelled', async () => {
  openFile(write('a.xml', filezilla(site('a', 'h1'))));
  picks = ['FileZilla'];
  await importFrom(() => undefined);
  expect(saved()).toEqual([]);
});

it('saves only the chosen rows, with group and FTP settings, and no password anywhere', async () => {
  openFile(write('b.xml', filezilla(
    `<Folder>Work${site('keep', 'h1', '<User>u</User><Pass encoding="base64">c2VjcmV0</Pass>')}${site('skip', 'h2')}</Folder>`,
    '<Server><Host>f</Host><Protocol>4</Protocol><User>me</User><Name>files</Name></Server>'
  )));
  picks = ['FileZilla'];
  await importFrom((ids) => ids.filter((id) => !id.startsWith('h2')));

  expect(saved()).toHaveLength(2);
  expect(saved()).toEqual(expect.arrayContaining([
    { name: 'files', host: 'f', port: 21, username: 'me', connectionType: 'ftp', secure: true },
    { name: 'keep', host: 'h1', port: 22, username: 'u' },
  ]));
  expect(stored['sshLite.hostGroups']).toEqual({ 'h1:22': 'Work' });
  expect(JSON.stringify(stored)).not.toMatch(/c2VjcmV0|secret/);
  expect(page()).toContain('FTP with TLS');
});

it('keeps an existing connection unless the file version is chosen, and then keeps what the file does not have', async () => {
  stored['sshLite.hosts'] = [{ name: 'mine', host: 'h1', port: 22, username: 'u', tabLabel: 'M', privateKeyPath: '/k/mine' }];
  stored['sshLite.hostGroups'] = { 'h1:22': 'Old' };
  const file = write('c.xml', filezilla(site('theirs', 'h1')));
  openFile(file);
  picks = ['FileZilla'];
  await importFrom((ids) => (/data-side="local" data-id="[^"]*" checked/.test(page()) ? [] : ids));
  expect(saved()[0].name).toBe('mine');

  openFile(file);
  picks = ['FileZilla'];
  await importFrom(all);
  expect(saved()).toEqual([{ name: 'theirs', host: 'h1', port: 22, username: 'u', tabLabel: 'M', privateKeyPath: '/k/mine' }]);
  expect(stored['sshLite.hostGroups']).toEqual({ 'h1:22': 'Old' });
});

describe('the key file of a server that is saved already', () => {
  const importKey = async (choose: (ids: string[]) => string[]): Promise<void> => {
    openFile(write('key.xml', filezilla(site('theirs', 'h1', '<User>u</User><Keyfile>/k/theirs</Keyfile>'))));
    picks = ['FileZilla'];
    await importFrom(choose);
  };
  const logins = () => CredentialService.getInstance().listCredentials('h1:22:u').map(({ type, privateKeyPath }) => ({ type, privateKeyPath }));

  it.each([
    ['another key', 'privateKey', '/k/mine'],
    ['a password', 'password', undefined],
  ] as const)('is used from then on instead of %s, when its version is chosen', async (_what, type, keyPath) => {
    stored['sshLite.hosts'] = [{ name: 'mine', host: 'h1', port: 22, username: 'u', ...(keyPath ? { privateKeyPath: keyPath } : {}) }];
    await CredentialService.getInstance().addCredential('h1:22:u', 'Default', type, 'x', keyPath);

    await importKey(() => []);
    expect(logins()).toEqual([{ type, privateKeyPath: keyPath }]);

    await importKey(all);
    expect(saved()[0].privateKeyPath).toBe('/k/theirs');
    expect(logins().filter((login) => login.privateKeyPath !== '/k/theirs')).toEqual([]);
  });

  it('leaves the saved login alone when the file names no key', async () => {
    stored['sshLite.hosts'] = [{ name: 'mine', host: 'h1', port: 22, username: 'u' }];
    await CredentialService.getInstance().addCredential('h1:22:u', 'Default', 'password', 'x');
    openFile(write('nokey.xml', filezilla(site('theirs', 'h1'))));
    picks = ['FileZilla'];
    await importFrom(all);
    expect(logins()).toEqual([{ type: 'password', privateKeyPath: undefined }]);
  });
});

it('says that proxy commands are imported with everything typed in them', async () => {
  openFile(write('cmd.reg', ['Windows Registry Editor Version 5.00', '', `[HKEY_CURRENT_USER\\${'Software\\SimonTatham\\PuTTY\\Sessions'}\\s]`,
    '"HostName"="h"', '"UserName"="u"', '"ProxyMethod"=dword:00000005', '"ProxyTelnetCommand"="plink -pw typed %host"'].join('\r\n')));
  picks = ['PuTTY', 'file'];
  await importFrom(() => []);
  expect(page()).toContain('Proxy commands are imported as they are, also with a password typed in them');
});

it('leaves out a server without user that is already listed, and names every left out entry', async () => {
  stored['sshLite.hosts'] = [{ name: 'mine', host: 'h1', port: 22, username: 'u' }];
  openFile(write('d.xml', filezilla(site('again', 'h1', ''), site('<b>bad</b>', 'two words'), site('new', 'h2'))));
  picks = ['FileZilla'];
  await importFrom(() => undefined);
  expect(page()).toContain('2 entries are left out');
  expect(page()).toContain('again: the server is already in the Hosts panel');
  expect(page()).toContain('the host name cannot be used');
});

it('offers the files found in the usual places, or another file', async () => {
  write('appdata/FileZilla/sitemanager.xml', filezilla(site('here', 'h9')));
  write('appdata/WinSCP.ini', '[Sessions\\w]\r\nHostName=w.example\r\nUserName=u\r\n');
  picks = ['FileZilla', 'sitemanager.xml'];
  await importFrom(all);
  expect(offered[1]).toEqual(['sitemanager.xml', 'Choose a file...']);
  expect(vscode.window.showOpenDialog).not.toHaveBeenCalled();
  expect(saved().map((s) => s.name)).toEqual(['here']);

  offered.length = 0;
  picks = ['WinSCP', 'WinSCP.ini'];
  await importFrom(all);
  expect(places.registry).toHaveBeenCalledWith(WINSCP_KEY);
  expect(saved().map((s) => s.name)).toEqual(['here', 'w']);
  fs.rmSync(path.join(root, 'appdata'), { recursive: true });
});

it('reads PuTTY session files on Linux, from the usual folder or chosen ones', async () => {
  places.platform = 'linux';
  write('home/.putty/sessions/one', 'HostName=o\nUserName=u\nProtocol=ssh\n');
  picks = ['PuTTY', 'sessions of this computer'];
  await importFrom(all);
  expect(places.registry).not.toHaveBeenCalled();

  fs.rmSync(path.join(root, 'home'), { recursive: true });
  openFile(write('two', 'HostName=t\nUserName=u\n'));
  picks = ['PuTTY'];
  await importFrom(all);
  expect(saved().map((s) => s.name)).toEqual(['one', 'two']);
});

/** Files the programs wrote themselves, see src/import/fixtures/README.md. */
const real = (name: string) => path.join(__dirname, '..', 'import', 'fixtures', name);

it('reads names in the code page of this Windows, from the registry and from a file', async () => {
  const sessions: RegKey[] = [{ path: `${PUTTY_KEY}\\%D1%E5%F0%E2%E5%F0`, values: new Map([['HostName', 'ru.example'], ['UserName', 'u']]) }];
  (places.registry as jest.Mock).mockImplementation(async (key: string) =>
    key.includes('CodePage') ? [{ path: key, values: new Map([['ACP', '1251']]) }] : key === PUTTY_KEY ? sessions : undefined);
  picks = ['PuTTY', 'sessions of this computer'];
  await importFrom(all);
  openFile(real('putty/putty-ru.reg'));
  picks = ['PuTTY', 'Choose a file'];
  await importFrom(all);
  expect(saved().map((s) => s.name)).toEqual(['Сервер', 'Сервер в Москве']);
});

it('imports a .reg export of WinSCP and says what is not taken over', async () => {
  openFile(real('winscp/winscp.reg'));
  picks = ['WinSCP'];
  await importFrom(all);
  expect(saved().map((s) => s.name)).toEqual(expect.arrayContaining(['Web 1', 'Tên Đà Nẵng 日本', 'Through tunnel']));
  expect(page()).toContain('Not imported: ');
  expect(page()).toContain('Percent signs: ');
});

it('goes on with a file when the registry cannot be read, and says why', async () => {
  (places.registry as jest.Mock).mockRejectedValue(new Error('The registry could not be read (denied).'));
  openFile(write('e.reg', 'Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\r]\r\n"HostName"="r"\r\n"UserName"="u"\r\n'));
  picks = ['PuTTY'];
  await importFrom(all);
  expect(messages('showWarningMessage')[0]).toContain('could not be read');
  expect(saved().map((s) => s.name)).toEqual(['r']);
});

it.each([
  ['FileZilla', 'broken.xml', '<FileZilla3><Servers><Server>', 'broken'],
  ['FileZilla', 'none.xml', filezilla(), 'no connection'],
  ['WinSCP', 'x.ini', 'nothing', 'no WinSCP sites'],
  ['PuTTY', 'x.reg', 'nothing', 'not a PuTTY'],
])('says what is wrong with a %s file it cannot use (%s)', async (program, name, content, reason) => {
  openFile(write(name, content));
  picks = [program];
  await importFrom(all);
  expect(messages('showErrorMessage').at(-1)).toContain(reason);
  expect(saved()).toEqual([]);
});

it('refuses a file that is far too large without reading it', async () => {
  openFile(write('big.xml', 'x'));
  (vscode.workspace.fs.stat as jest.Mock).mockResolvedValueOnce({ size: 200 * 1024 * 1024 });
  (vscode.workspace.fs.readFile as jest.Mock).mockClear();
  picks = ['FileZilla'];
  await importFrom(all);
  expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
  expect(messages('showErrorMessage').at(-1)).toContain('too large');
});

it('leaves a saved server in its group when the file brings a new user for it', async () => {
  stored = {
    'sshLite.hosts': [{ name: 'web', host: 'web.example', port: 22, username: 'root' }],
    'sshLite.hostGroups': { 'web.example:22': 'dev' },
  };
  openFile(write('g.xml', filezilla(
    `<Folder>prod${site('deploy', 'web.example', '<User>deploy</User>')}${site('new', 'db.example')}</Folder>`)));
  picks = ['FileZilla'];
  await importFrom(all);
  expect(saved()).toHaveLength(3);
  expect(stored['sshLite.hostGroups']).toEqual({ 'web.example:22': 'dev', 'db.example:22': 'prod' });
});

it('does not turn a name of the file into a link in the message about left out entries', async () => {
  openFile(write('l.xml', filezilla('<Server><Host>h</Host><Protocol>7</Protocol><Name>[Fix](command:x.y)</Name></Server>')));
  picks = ['FileZilla'];
  await importFrom(all);
  const [message] = messages('showErrorMessage');
  expect(message).toContain('[Fix] (command:x.y)');
  expect(message).not.toContain('](');
});

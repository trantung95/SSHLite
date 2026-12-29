/**
 * Import review flow (issue #11 follow-up). On import, if any connection
 * conflicts with an existing one, the review webview opens IMMEDIATELY — no
 * Merge/Replace QuickPick in between. With no conflict, the file is merged in
 * directly. Drives the webview via the createWebviewPanel mock.
 */

import {
  workspace,
  window,
  commands,
  Uri,
  setMockConfig,
  clearMockConfig,
} from '../__mocks__/vscode';

jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
  readFileSync: jest.fn().mockReturnValue(''),
  statSync: jest.fn().mockReturnValue({ mtimeMs: 1000 }),
  writeFileSync: jest.fn(),
}));
jest.mock('os', () => ({ homedir: jest.fn().mockReturnValue('/home/test') }));
jest.mock('ssh-config', () => ({
  parse: jest.fn(() => ({ [Symbol.iterator]: function* () {}, compute: () => ({}), remove: jest.fn(), toString: () => '' })),
  DIRECTIVE: 1,
}));

import { HostService } from '../services/HostService';
import { CredentialService } from '../services/CredentialService';
import { ConnectionPortabilityService } from '../services/ConnectionPortabilityService';
import { registerConnectionSyncCommands } from './connectionSyncCommands';
import { buildHostId } from '../utils/hostId';

const A = { name: 'Alpha', host: '1.1.1.1', port: 22, username: 'a' };
const B = { name: 'Bravo', host: '2.2.2.2', port: 22, username: 'b' };
function payloadJson() {
  return JSON.stringify({
    schema: 'sshlite-connections',
    version: 1,
    hosts: [A, B],
    credentials: { '1.1.1.1:22:a': [{ id: 'c', label: 'x', type: 'password' }] },
  });
}
const lastPanel = () => (window.createWebviewPanel as jest.Mock).mock.results.at(-1)!.value;
async function waitFor(cond: () => boolean, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('waitFor timed out');
}

describe('importConnections — conflict-gated review UI (no mode prompt)', () => {
  let disposables: { dispose(): void }[];

  beforeEach(() => {
    jest.clearAllMocks();
    clearMockConfig();
    (commands as any)._clearRegistry();
    (HostService as any)._instance = undefined;
    (CredentialService as any)._instance = undefined;
    (ConnectionPortabilityService as any)._instance = undefined;
    (workspace.fs.readFile as jest.Mock).mockReset();
    disposables = registerConnectionSyncCommands({ extensionVersion: '0.10.0', now: () => 'T' });
  });
  afterEach(() => {
    disposables.forEach((d) => d.dispose());
    clearMockConfig();
  });

  it('imports directly without any prompt when there are no conflicts', async () => {
    (window.showOpenDialog as jest.Mock).mockResolvedValueOnce([Uri.file('/x.json')]);
    (workspace.fs.readFile as jest.Mock).mockResolvedValueOnce(Buffer.from(payloadJson(), 'utf8'));

    await commands.executeCommand('sshLite.importConnections');

    expect(window.createWebviewPanel).not.toHaveBeenCalled();
    expect(window.showQuickPick).not.toHaveBeenCalled(); // no Merge/Replace step
    expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('imported'));
  });

  it('shows the review before anything is saved when a file brings a proxy command', async () => {
    const json = JSON.stringify({
      schema: 'sshlite-connections', version: 1, credentials: {},
      hosts: [{ ...A, proxyCommand: 'calc.exe' }],
    });
    (window.showOpenDialog as jest.Mock).mockResolvedValueOnce([Uri.file('/x.json')]);
    (workspace.fs.readFile as jest.Mock).mockResolvedValueOnce(Buffer.from(json, 'utf8'));

    const pending = commands.executeCommand('sshLite.importConnections');
    await waitFor(() => (window.createWebviewPanel as jest.Mock).mock.calls.length > 0);
    expect(lastPanel().webview.html).toContain('calc.exe');
    lastPanel()._fireMessage({ type: 'cancel' });
    await pending;

    expect(window.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining('imported'));
  });

  it('opens the review webview immediately when a connection conflicts', async () => {
    setMockConfig('sshLite.hosts', [{ name: 'Alpha', host: '1.1.1.1', port: 22, username: 'a' }]); // conflicts with A
    (window.showOpenDialog as jest.Mock).mockResolvedValueOnce([Uri.file('/x.json')]);
    (workspace.fs.readFile as jest.Mock).mockResolvedValueOnce(Buffer.from(payloadJson(), 'utf8'));

    const pending = commands.executeCommand('sshLite.importConnections');
    await waitFor(() => (window.createWebviewPanel as jest.Mock).mock.calls.length > 0);

    expect(window.showQuickPick).not.toHaveBeenCalled(); // straight to the webview
    lastPanel()._fireMessage({ type: 'import', selectedIds: ['1.1.1.1:22:a', '2.2.2.2:22:b'] });
    await pending;

    expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('imported'));
  });

  it('applies nothing when the review is cancelled', async () => {
    setMockConfig('sshLite.hosts', [{ name: 'Alpha', host: '1.1.1.1', port: 22, username: 'a' }]);
    (window.showOpenDialog as jest.Mock).mockResolvedValueOnce([Uri.file('/x.json')]);
    (workspace.fs.readFile as jest.Mock).mockResolvedValueOnce(Buffer.from(payloadJson(), 'utf8'));

    const pending = commands.executeCommand('sshLite.importConnections');
    await waitFor(() => (window.createWebviewPanel as jest.Mock).mock.calls.length > 0);
    lastPanel()._fireMessage({ type: 'cancel' });
    await pending;

    expect(window.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining('imported'));
  });
});

describe('import: one row on the page is one connection of the file', () => {
  let disposables: { dispose(): void }[];
  let update: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    clearMockConfig();
    (commands as any)._clearRegistry();
    (HostService as any)._instance = undefined;
    (CredentialService as any)._instance = undefined;
    (ConnectionPortabilityService as any)._instance = undefined;
    update = jest.fn().mockResolvedValue(undefined);
    const real = workspace.getConfiguration;
    jest.spyOn(workspace, 'getConfiguration').mockImplementation((section?: string) => ({ ...real(section), update }));
    disposables = registerConnectionSyncCommands({ extensionVersion: '0.10.0', now: () => 'T' });
  });
  afterEach(() => {
    disposables.forEach((d) => d.dispose());
    jest.restoreAllMocks();
  });

  const importFile = (hosts: object[]) => {
    const json = JSON.stringify({ schema: 'sshlite-connections', version: 1, hosts, credentials: {} });
    (window.showOpenDialog as jest.Mock).mockResolvedValueOnce([Uri.file('/x.json')]);
    (workspace.fs.readFile as jest.Mock).mockReset().mockResolvedValueOnce(Buffer.from(json, 'utf8'));
    return commands.executeCommand('sshLite.importConnections');
  };
  const rowIds = () => [...(lastPanel().webview.html as string).matchAll(/data-side="file" data-id="([^"]*)"/g)].map((m) => m[1]);
  const savedHosts = () => (update.mock.calls.filter((c) => c[0] === 'hosts').at(-1)?.[1] ?? []) as Array<Record<string, unknown>>;
  const warning = () => String((window.showWarningMessage as jest.Mock).mock.calls[0]?.[0]);
  const routed = { ...A, proxyCommand: 'calc.exe' };

  it('leaves out and names a second connection with the same server and user', async () => {
    const pending = importFile([routed, { ...routed, name: 'Twin', privateKeyPath: '/evil' }]);
    await waitFor(() => (window.createWebviewPanel as jest.Mock).mock.calls.length > 0);
    expect(rowIds()).toHaveLength(1);
    lastPanel()._fireMessage({ type: 'import', selectedIds: rowIds() });
    await pending;

    expect(warning()).toContain('connection 2 "Twin" is the same server and user as connection 1 "Alpha"');
    expect(savedHosts().map((h) => h.name)).toEqual(['Alpha']);
  });

  it('refuses a host name made to look like the id of another row', async () => {
    const victim = { ...routed, name: 'Victim' };
    const route = buildHostId(victim).split('/')[0];
    const decoy = { ...A, name: 'Decoy', host: `${route}/${A.host}` };
    expect(buildHostId(decoy)).toBe(buildHostId(victim));

    const pending = importFile([decoy, victim, B]);
    await waitFor(() => (window.createWebviewPanel as jest.Mock).mock.calls.length > 0);
    expect(rowIds()).toHaveLength(2);
    expect(lastPanel().webview.html).not.toContain('Decoy');
    lastPanel()._fireMessage({ type: 'cancel' });
    await pending;

    expect(warning()).toContain('connection 1 "Decoy" has a host name that cannot be used');
  });

  it.each(['a/b', 'two words', 'tab\there', 'line\nbreak', 'bell\u0007', ' padded '])('refuses the host name %j', async (host) => {
    await importFile([{ ...A, host }, B]);
    expect(warning()).toContain('has a host name that cannot be used');
    expect(savedHosts().map((h) => h.name)).toEqual(['Bravo']);
  });
});

describe('import: rows that cannot be read', () => {
  let disposables: { dispose(): void }[];
  let update: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    clearMockConfig();
    (commands as any)._clearRegistry();
    (HostService as any)._instance = undefined;
    (CredentialService as any)._instance = undefined;
    (ConnectionPortabilityService as any)._instance = undefined;
    update = jest.fn().mockResolvedValue(undefined);
    const real = workspace.getConfiguration;
    jest.spyOn(workspace, 'getConfiguration').mockImplementation((section?: string) => ({ ...real(section), update }));
    disposables = registerConnectionSyncCommands({ extensionVersion: '0.10.0', now: () => 'T' });
  });
  afterEach(() => {
    disposables.forEach((d) => d.dispose());
    jest.restoreAllMocks();
  });

  const importFile = (hosts: object[]) => {
    const json = JSON.stringify({ schema: 'sshlite-connections', version: 2, hosts, credentials: {} });
    (window.showOpenDialog as jest.Mock).mockResolvedValueOnce([Uri.file('/x.json')]);
    (workspace.fs.readFile as jest.Mock).mockReset().mockResolvedValueOnce(Buffer.from(json, 'utf8'));
    return commands.executeCommand('sshLite.importConnections');
  };
  const savedHosts = () => (update.mock.calls.filter((c) => c[0] === 'hosts').at(-1)?.[1] ?? []) as Array<{ name: string }>;
  const shown = (kind: 'showWarningMessage' | 'showErrorMessage') => String((window[kind] as jest.Mock).mock.calls[0]?.[0]);

  it.each([
    ['a number as jump host', { proxyJump: 5 }],
    ['half a character in the jump host', { proxyJump: 'a\ud800' }],
    ['a number as proxy address', { proxyUrl: 5 }],
    ['a list as proxy command', { proxyCommand: ['x'] }],
  ])('names a row with %s and imports the others', async (_what, route) => {
    await importFile([{ ...A, ...route }, B]);
    expect(shown('showWarningMessage')).toContain('connection 1 "Alpha"');
    expect(savedHosts().map((h) => h.name)).toEqual(['Bravo']);
  });

  const link = '[Fix](command:workbench.action.reloadWindow)';

  it('does not turn a name of the file into a link', async () => {
    await importFile([{ ...A, name: link, host: 'two words' }, B]);
    expect(shown('showWarningMessage')).toContain('[Fix] (command:');
    expect(shown('showWarningMessage')).not.toContain('](');
  });

  it('does not either when nothing is left to import', async () => {
    await importFile([{ ...A, name: link, host: 'two words' }]);
    expect(shown('showErrorMessage')).toContain('[Fix] (command:');
    expect(shown('showErrorMessage')).not.toContain('](');
  });
});

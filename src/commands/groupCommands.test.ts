/** Server groups: move, rename, remove, run a command on a group, search in a group. */
import * as vscode from 'vscode';
import { createMockHostConfig } from '../__mocks__/testHelpers';
import { resetWindowMocks } from '../__mocks__/vscode';
import { IHostConfig } from '../types';
import { buildHostId } from '../utils/hostId';

var stored: Record<string, unknown> = {};
var listed: IHostConfig[] = [];
var live = new Map<string, unknown>();
var failures = new Map<string, Error>();
var mockDisconnect = jest.fn();
var mockCredentials = jest.fn().mockReturnValue([]);
var panel = { scopes: new Map<string, string>(), kept: [] as string[] };

jest.mock('../services/HostService', () => ({
  HostService: {
    getInstance: () => ({
      getAllHosts: () => jest.requireActual('../services/hostGroups').withGroups(listed),
    }),
  },
}));
jest.mock('../services/CredentialService', () => ({
  CredentialService: { getInstance: () => ({ listCredentials: mockCredentials }) },
}));
jest.mock('../connection/ConnectionManager', () => ({
  ConnectionManager: {
    getInstance: () => {
      const open = async (host: IHostConfig) => {
        const failure = failures.get(host.id);
        if (failure) { throw failure; }
        const connection = { id: host.id, host, state: 'connected', capabilities: {} };
        live.set(host.id, connection);
        return connection;
      };
      return {
        getConnection: (id: string) => live.get(id),
        getAllConnections: () => [...live.values()],
        connect: open,
        connectWithCredential: open,
        disconnect: mockDisconnect,
      };
    },
  },
}));
jest.mock('../webviews/SearchPanel', () => ({
  SearchPanel: {
    getInstance: () => ({
      clearScopes: () => { panel.scopes.clear(); },
      keepConnection: (id: string) => { panel.kept.push(id); },
      addScope: (path: string, connection: { id: string }) => { panel.scopes.set(connection.id, path); },
    }),
  },
}));

import { registerGroupCommands } from './groupCommands';
import { HostGroupTreeItem, ServerTreeItem } from '../providers/HostTreeProvider';

function host(name: string, more: Partial<IHostConfig> = {}): IHostConfig {
  const h = createMockHostConfig({ name, host: name, port: 22, username: 'u', ...more });
  return { ...h, id: buildHostId(h) };
}
const row = (...hosts: IHostConfig[]) => new ServerTreeItem(`${hosts[0].host}:22`, hosts, false);
const run = (id: string, ...args: unknown[]) => vscode.commands.executeCommand(id, ...args);
const warn = () => vscode.window.showWarningMessage as jest.Mock;
const info = () => vscode.window.showInformationMessage as jest.Mock;
const errors = () => vscode.window.showErrorMessage as jest.Mock;
const pick = () => vscode.window.showQuickPick as jest.Mock;

describe('group commands', () => {
  let refresh: jest.Mock;
  let selection: unknown[];
  let batch: jest.Mock;
  let disposables: vscode.Disposable[];

  beforeEach(() => {
    resetWindowMocks();
    jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
      () =>
        ({
          get: (key: string, fallback?: unknown) => stored[key] ?? fallback,
          inspect: (key: string) => ({ key, globalValue: stored[key] }),
          update: async (key: string, value: unknown) => { stored[key] = value; },
        }) as unknown as vscode.WorkspaceConfiguration
    );
    mockCredentials.mockReturnValue([]);
    mockDisconnect.mockReset();
    stored = {};
    listed = [host('a'), host('b'), host('c'), host('ftp', { port: 21, connectionType: 'ftp' })];
    live = new Map();
    failures = new Map();
    panel.scopes = new Map([['old', '/x']]);
    refresh = jest.fn();
    selection = [];
    batch = jest.fn();
    disposables = [
      ...registerGroupCommands({ refresh, getSelection: () => selection, currentFolder: (id) => `/home/${id}` }),
      vscode.commands.registerCommand('sshLite.batchRun', batch),
      // Opening Search adds the folders of all connections when nothing is selected yet
      vscode.commands.registerCommand('sshLite.showSearch', () => { panel.scopes.set('default', '/'); }),
    ];
  });

  afterEach(() => {
    disposables.forEach((d) => d.dispose());
    jest.restoreAllMocks();
  });

  const group = () => stored.hostGroups;
  const all = () => { stored.hostGroups = { 'a:22': 'Web', 'b:22': 'Web', 'c:22': 'Web', 'ftp/ftp:21': 'Web' }; };
  const webRow = () => new HostGroupTreeItem('Web', 0, 4);
  const connected = (name: string) => live.set(host(name).id, { id: host(name).id, host: host(name), state: 'connected', capabilities: {} });

  describe('Move to Group', () => {
    it('moves a server to a new group', async () => {
      pick().mockImplementation(async (items: Array<{ label: string }>) => items.find((i) => i.label.includes('New group')));
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('  Web  ');
      await run('sshLite.moveToGroup', row(host('a')));
      expect(group()).toEqual({ 'a:22': 'Web' });
      expect(refresh).toHaveBeenCalled();
    });

    it('offers the existing groups and takes every selected server', async () => {
      stored.hostGroups = { 'c:22': 'Web' };
      pick().mockImplementation(async (items: Array<{ label: string }>) => items.find((i) => i.label === 'Web'));
      const [a, b] = [row(host('a')), row(host('b'))];
      await run('sshLite.moveToGroup', a, [a, b]);
      expect(group()).toEqual({ 'c:22': 'Web', 'a:22': 'Web', 'b:22': 'Web' });
    });

    it('takes a server out with "No group", offered only when it is in one', async () => {
      stored.hostGroups = { 'a:22': 'Web' };
      pick().mockImplementation(async (items: Array<{ label: string }>) => items.find((i) => i.label === 'No group'));
      await run('sshLite.moveToGroup', row(listed[0] && { ...host('a'), group: 'Web' }));
      expect(group()).toEqual({});
      await run('sshLite.moveToGroup', row(host('b')));
      expect((pick().mock.calls[1][0] as Array<{ label: string }>).map((i) => i.label)).not.toContain('No group');
    });

    it('uses the selected rows when started without a row', async () => {
      selection = [row(host('b'))];
      pick().mockImplementation(async (items: Array<{ label: string }>) => items.find((i) => i.label.includes('New group')));
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('DB');
      await run('sshLite.moveToGroup');
      expect(group()).toEqual({ 'b:22': 'DB' });
    });

    it('says what to do when no server is selected', async () => {
      await run('sshLite.moveToGroup');
      expect(info().mock.calls[0][0]).toMatch(/Select a server/);
    });

    it('changes nothing when cancelled', async () => {
      await run('sshLite.moveToGroup', row(host('a')));
      expect(group()).toBeUndefined();
    });
  });

  describe('Rename and Remove Group', () => {
    beforeEach(all);

    it('renames a group', async () => {
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('Live');
      await run('sshLite.renameGroup', webRow());
      expect(Object.values(group() as object)).toEqual(['Live', 'Live', 'Live', 'Live']);
    });

    it('asks before merging two groups', async () => {
      (stored.hostGroups as Record<string, string>)['a:22'] = 'Database';
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('Database');
      await run('sshLite.renameGroup', webRow());
      expect((group() as Record<string, string>)['b:22']).toBe('Web');
      warn().mockResolvedValue('Merge');
      await run('sshLite.renameGroup', webRow());
      expect((group() as Record<string, string>)['b:22']).toBe('Database');
    });

    it('removes a group only after asking', async () => {
      await run('sshLite.removeGroup', webRow());
      expect(Object.keys(group() as object)).toHaveLength(4);
      warn().mockResolvedValue('Remove Group');
      await run('sshLite.removeGroup', webRow());
      expect(group()).toEqual({});
      expect(warn().mock.calls[0][0]).toMatch(/servers stay/);
    });
  });

  describe('Run Command on Group', () => {
    beforeEach(all);

    it('runs on all connected servers without a question and names the FTP server', async () => {
      ['a', 'b', 'c'].forEach(connected);
      await run('sshLite.runCommandOnGroup', webRow());
      expect(warn()).not.toHaveBeenCalled();
      const [connections, notes] = batch.mock.calls[0];
      expect(connections.map((c: { host: IHostConfig }) => c.host.name)).toEqual(['a', 'b', 'c']);
      expect(notes.join()).toMatch(/ftp.*FTP servers cannot run commands or search/);
    });

    it('connects the others first when asked, and names those that fail', async () => {
      connected('a');
      failures.set(host('c').id, new Error('All configured authentication methods failed'));
      panel.kept = [];
      warn().mockImplementationOnce(async () => {
        expect(panel.kept).toEqual([host('a').id]); // before the question: a search can end while it is open
        return 'Connect Them First';
      });
      await run('sshLite.runCommandOnGroup', webRow());
      // A search that connected one of them must not disconnect it while the command runs
      expect(new Set(panel.kept)).toEqual(new Set(['a', 'b', 'c'].map((name) => host(name).id)));
      expect(warn().mock.calls[0][0]).toBe('2 of 3 servers in "Web" are not connected.');
      expect(batch.mock.calls[0][0].map((c: { host: IHostConfig }) => c.host.name)).toEqual(['a', 'b']);
      expect(batch.mock.calls[0][1].join()).toMatch(/c.*authentication methods failed/);
      expect(warn().mock.calls[1][0]).toMatch(/Could not connect.*c/);
    });

    it('does not turn a server name or a server answer into a link', async () => {
      const link = '[Fix](command:x.y)';
      const bad = host(link);
      listed.push(bad);
      (stored.hostGroups as Record<string, string>)[`${link}:22`] = 'Web';
      failures.set(bad.id, new Error(`refused, see ${link}`));
      warn().mockResolvedValueOnce('Connect Them First');
      await run('sshLite.runCommandOnGroup', webRow());
      const message = warn().mock.calls[1][0] as string;
      expect(message).toContain('[Fix] (command:x.y)');
      expect(message).not.toContain('](');
    });

    it('can run on the connected ones only', async () => {
      connected('b');
      warn().mockResolvedValueOnce('Only Connected Ones');
      await run('sshLite.runCommandOnGroup', webRow());
      expect(batch.mock.calls[0][0]).toHaveLength(1);
      expect(live.size).toBe(1);
    });

    it('does nothing when the question is cancelled', async () => {
      connected('a');
      await run('sshLite.runCommandOnGroup', webRow());
      expect(batch).not.toHaveBeenCalled();
      expect(live.size).toBe(1);
    });

    it('does not offer "only connected ones" when none is connected', async () => {
      await run('sshLite.runCommandOnGroup', webRow());
      expect(warn().mock.calls[0].slice(2)).toEqual(['Connect Them First']);
    });

    it('says so when no server could be connected', async () => {
      listed.forEach((h) => failures.set(h.id, new Error('connect ECONNREFUSED')));
      warn().mockResolvedValueOnce('Connect Them First');
      await run('sshLite.runCommandOnGroup', webRow());
      expect(batch).not.toHaveBeenCalled();
      expect(errors().mock.calls[0][0]).toMatch(/No server.*ECONNREFUSED/s);
    });

    it('stops everything when the connecting is cancelled', async () => {
      warn().mockResolvedValueOnce('Connect Them First');
      const source = new vscode.CancellationTokenSource();
      (vscode.window.withProgress as jest.Mock).mockImplementationOnce((_o, task) => {
        source.cancel();
        return task({ report: jest.fn() }, source.token);
      });
      await run('sshLite.runCommandOnGroup', webRow());
      expect(batch).not.toHaveBeenCalled();
      expect(live.size).toBe(0);
    });

    it('uses the account with a saved login when a server has several', async () => {
      listed = [host('a', { username: 'x' }), host('a', { username: 'saved' })];
      stored.hostGroups = { 'a:22': 'Web' };
      mockCredentials.mockImplementation((id: string) => (id.endsWith(':saved') ? [{ id: '1' }] : []));
      warn().mockResolvedValueOnce('Connect Them First');
      await run('sshLite.runCommandOnGroup', webRow());
      expect(batch.mock.calls[0][0].map((c: { id: string }) => c.id)).toEqual(['a:22:saved']);
    });

    it('explains a group of FTP servers only', async () => {
      stored.hostGroups = { 'ftp/ftp:21': 'Web' };
      await run('sshLite.runCommandOnGroup', webRow());
      expect(errors().mock.calls[0][0]).toMatch(/FTP servers cannot run commands or search/);
      expect(batch).not.toHaveBeenCalled();
    });

    it('asks which group when started without a row', async () => {
      ['a', 'b', 'c'].forEach(connected);
      pick().mockResolvedValue('Web');
      await run('sshLite.runCommandOnGroup');
      expect(batch).toHaveBeenCalled();
    });
  });

  describe('Search in Group', () => {
    beforeEach(all);

    it('opens Search with exactly the servers of the group ticked, at their current folder', async () => {
      stored.hostGroups = { 'a:22': 'Web', 'b:22': 'Web', 'ftp/ftp:21': 'Web' };
      ['a', 'b', 'c'].forEach(connected);
      await run('sshLite.searchInGroup', webRow());
      expect([...panel.scopes]).toEqual([host('a'), host('b')].map((h) => [h.id, `/home/${h.id}`]));
      expect(info().mock.calls[0][0]).toMatch(/FTP servers cannot run commands or search/);
    });

    it('leaves the search as it was when cancelled', async () => {
      await run('sshLite.searchInGroup', webRow());
      expect([...panel.scopes]).toEqual([['old', '/x']]);
    });
  });
});

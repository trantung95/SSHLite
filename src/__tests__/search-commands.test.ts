/**
 * The search commands of the extension: what a click on a result does to the editors, which
 * rows "Search Here" adds, and what the server list is built from.
 */
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));
jest.mock('vscode', () => {
  const mock = jest.requireActual('vscode');
  class Selection {
    start: unknown;
    end: unknown;
    constructor(...at: any[]) {
      [this.start, this.end] = at.length === 2 ? at : [new mock.Position(at[0], at[1]), new mock.Position(at[2], at[3])];
    }
  }
  return { ...mock, Selection, TextEditorRevealType: { InCenter: 2 } };
});

// What this computer has must not decide the result
var keysToTry = false;
jest.mock('../connection/SSHConnection', () => ({
  ...jest.requireActual('../connection/SSHConnection'),
  hasAgentOrDefaultKey: () => keysToTry,
}));

import * as vscode from 'vscode';
import { panel, run, setupPanel } from '../__mocks__/hostsPanel';
import { createMockRemoteFile } from '../__mocks__/testHelpers';
import { ConnectionManager } from '../connection/ConnectionManager';
import { ConnectionTreeItem, FileTreeItem } from '../providers/FileTreeProvider';
import { FileService } from '../services/FileService';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { MonitorPage } from '../webviews/monitorPage';
import { MonitorPanel } from '../webviews/MonitorPanel';
import { SearchPanel } from '../webviews/SearchPanel';
import { ConnectionState } from '../types';

const ID = 'box:22:root';
const FILE = '/srv/a.txt';
const window = vscode.window as any;
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function connection(id = ID, type = 'ssh'): any {
  const [host, port, username] = id.split(':');
  return {
    id, state: ConnectionState.Connected,
    host: { id, name: host, host, port: Number(port), username, source: 'saved' },
    capabilities: { type, supportsSearch: type === 'ssh', supportsExec: true },
    stat: jest.fn(async (p: string) => createMockRemoteFile(p.split('/').pop()!, { path: p, connectionId: id })),
  };
}

/** An editor that remembers its selection; `text` is the document. */
function editor(fsPath: string, text: string): any {
  const lines = text.split('\n');
  const at = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0));
  return {
    document: {
      uri: vscode.Uri.file(fsPath),
      lineCount: lines.length,
      lineAt: (n: number) => {
        if (n < 0 || n >= lines.length) throw new Error('Illegal value for `line`');
        return { text: lines[n] };
      },
    },
    selection: at,
    untouched: at,
    revealRange: jest.fn(),
  };
}
const selected = (e: any): number[] => [e.selection.start.line, e.selection.start.character, e.selection.end.line, e.selection.end.character];

let conn: any;
let search: any;

beforeEach(() => {
  jest.restoreAllMocks();
  (SearchPanel as any).instance = undefined;
  setupPanel({ hosts: [{ name: 'Box', host: 'box', port: 22, username: 'root' }] });
  conn = connection();
  const manager = ConnectionManager.getInstance();
  jest.spyOn(manager, 'getConnection').mockImplementation((id) => (id === ID ? conn : undefined));
  jest.spyOn(manager, 'getAllConnections').mockImplementation(() => [conn]);
  search = SearchPanel.getInstance();
  jest.spyOn(search, 'show').mockImplementation(() => undefined);
  window.activeTextEditor = undefined;
  window.visibleTextEditors = [];
  window.showTextDocument = jest.fn();
  (vscode.workspace as any).textDocuments = [];
});

afterAll(() => {
  window.activeTextEditor = undefined;
  window.visibleTextEditors = [];
});

describe.each(['showSearch', 'searchInScope'])('a click on a result (%s)', (command) => {
  let files: FileService;
  let local: string;
  let other: any;

  /** The local copy is loaded and shown, in front or beside another editor. */
  function loaded(text: string, active = true): any {
    const e = editor(local, text);
    (files as any).fileMappings.set(local, { connectionId: ID, remotePath: FILE });
    window.visibleTextEditors = [other, e];
    window.activeTextEditor = active ? e : other;
    return e;
  }
  const click = async (line?: number, query?: string, options?: object): Promise<void> => {
    await search.openFileCallback(ID, FILE, line, query, options);
    await tick(350);
  };

  beforeEach(async () => {
    files = FileService.getInstance();
    local = files.getLocalFilePath(ID, FILE);
    other = editor('/home/me/notes.txt', 'one\ntwo\nthree');
    window.visibleTextEditors = [other];
    window.activeTextEditor = other;
    await run(command);
  });

  it('never moves the cursor of another file when the file was not opened', async () => {
    jest.spyOn(files, 'openRemoteFile').mockResolvedValue(undefined);
    await click(3, 'three');
    expect(other.selection).toBe(other.untouched);
    expect(other.revealRange).not.toHaveBeenCalled();
    expect(panel.messages).toEqual([]);
  });

  it('moves the cursor in the result, also when another editor is in front', async () => {
    let e: any;
    jest.spyOn(files, 'openRemoteFile').mockImplementation(async () => { e = loaded('a\nx id=12345 y', false); });
    await click(2, 'id=\\d+', { regex: true });
    expect(selected(e)).toEqual([1, 2, 1, 10]);
    expect(other.selection).toBe(other.untouched);
  });

  it('selects what the search matched', async () => {
    let e: any;
    jest.spyOn(files, 'openRemoteFile').mockImplementation(async () => { e = loaded('İİİ UNIHIT z\nabc Token token TOKEN'); });
    await click(1, 'unihit');
    expect(selected(e)).toEqual([0, 4, 0, 10]);
    await click(2, 'TOKEN', { caseSensitive: true });
    expect(selected(e)).toEqual([1, 16, 1, 21]);
    await click(2, 'gone');
    expect(selected(e)).toEqual([1, 0, 1, 0]);
  });

  it('a line beyond the end: goes to the last line and says that the file changed', async () => {
    let e: any;
    jest.spyOn(files, 'openRemoteFile').mockImplementation(async () => { e = loaded('a\nb'); });
    await click(50, 'x');
    expect(selected(e)).toEqual([1, 0, 1, 0]);
    expect(panel.messages.join()).toMatch(/a\.txt.*changed since the search/);
  });

  it('downloads the file again when its document stayed open while the server was disconnected', async () => {
    (vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(local) }];
    let e: any;
    const open = jest.spyOn(files, 'openRemoteFile').mockImplementation(async () => { e = loaded('a\nb'); });
    await click(2, 'b');
    expect(open).toHaveBeenCalledTimes(1);
    expect(selected(e)).toEqual([1, 0, 1, 1]);
  });

  it('a second click while the file is still downloading decides where the cursor goes', async () => {
    let e: any;
    let finish!: () => void;
    jest.spyOn(files, 'openRemoteFile')
      .mockImplementationOnce(() => new Promise((r) => { finish = () => { e = loaded('a\nb\nc'); r(); }; }))
      .mockResolvedValueOnce(undefined);
    const first = click(2, 'b');
    await tick(5);
    await click(3, 'c');
    finish();
    await first;
    expect(selected(e)).toEqual([2, 0, 2, 1]);
  });
});

it.each(['uploadFile', 'uploadFolder'])('%s: a search that connected the server leaves it connected while the user chooses files', async (command) => {
  const kept = jest.spyOn(search, 'keepConnection');
  let keptBefore: unknown[] = [];
  window.showOpenDialog.mockImplementation(async () => {
    keptBefore = kept.mock.calls.flat();
    return undefined;
  });
  await run(command, new ConnectionTreeItem(conn, '/'));
  expect(keptBefore).toEqual([conn.id]);
});

it.each(['monitor', 'quickStatus', 'diagnoseSlowness'])('%s: a search that connected the server leaves it connected', async (command) => {
  const kept = jest.spyOn(search, 'keepConnection');
  conn.exec = jest.fn();
  const shown = jest.spyOn(MonitorPanel, 'show').mockImplementation(() => undefined);
  await run(command, new ConnectionTreeItem(conn, '/'));
  expect(kept).toHaveBeenCalledWith(ID);
  expect(shown).toHaveBeenCalledWith(conn);
});

it('Monitor All Connected Servers: a search leaves each server connected that is being measured', async () => {
  const kept = jest.spyOn(search, 'keepConnection');
  conn.exec = jest.fn();
  jest.spyOn(MonitorPage, 'open').mockReturnValue({ update: jest.fn(), close: jest.fn() } as any);
  await run('monitorAll');
  expect(kept.mock.calls).toEqual([[ID]]);
});

it.each([true, false])('Reveal in File Tree brings a tree to the front that was never shown (visible: %s)', async (visible) => {
  const { FileTreeProvider } = jest.requireActual('../providers/FileTreeProvider');
  const view = window.createTreeView.mock.results[0].value;
  const steps: string[] = [];
  view.visible = visible;
  view.reveal.mockImplementation(async () => { steps.push('reveal'); });
  vscode.commands.registerCommand('sshLite.fileExplorer.focus', () => { steps.push('show'); }); // VS Code makes this one
  jest.spyOn(FileTreeProvider.prototype, 'revealFile').mockImplementation(async () => {
    steps.push('load');
    return { file: { name: 'a.txt' } };
  });

  await run('revealSearchResultInTree', { path: FILE, connectionId: ID });

  // VS Code cannot find a row in a tree that it never loaded, and does not say so
  expect(steps).toEqual([...(visible ? [] : ['show']), 'load', 'reveal']);
});

describe('Search Here', () => {
  const row = (p: string, isDirectory: boolean, c = conn): FileTreeItem =>
    new FileTreeItem(createMockRemoteFile(p.split('/').pop()!, { path: p, isDirectory, connectionId: c.id }), c);
  const here = (item?: unknown, items?: unknown[]): Thenable<unknown> =>
    vscode.commands.executeCommand('sshLite.searchInScope', item, items);
  const paths = (): string[] => search.searchScopes.map((s: any) => `${s.path}${s.isFile ? ' (file)' : ''}`);

  it('adds every selected row', async () => {
    const rows = [row('/srv/one', true), row('/srv/two', true), row('/srv/c.txt', false)];
    await here(rows[0], rows);
    expect(paths()).toEqual(['/srv/one', '/srv/two', '/srv/c.txt (file)']);
  });

  it('adds one row, and a server row with its current folder', async () => {
    await here(row('/srv/one', true));
    await here(new ConnectionTreeItem(conn, '~'));
    expect(paths()).toEqual(['/srv/one', '~']);
  });

  it('skips the rows of an FTP server and says so once', async () => {
    const ftp = connection('files:21:joe', 'ftp');
    const rows = [row('/a', true, ftp), row('/srv/one', true), row('/b', true, ftp)];
    panel.messages = [];
    await here(rows[0], rows);
    expect(paths()).toEqual(['/srv/one']);
    expect(panel.messages).toEqual([expect.stringContaining('not available over FTP')]);
  });
});

describe('the server list', () => {
  const key = { name: 'Key', host: 'key', port: 22, username: 'joe', privateKeyPath: '~/.ssh/id_test' };
  const entry = (id: string): any => search.serverList.find((s: any) => s.id === id);

  it.each(['showSearch', 'searchInScope'])('%s: uses the saved number of workers the first time', async (command) => {
    panel.state.set('sshLite.serverSearchSettings', { [ID]: { maxSearchProcesses: 3 } });
    await run(command);
    expect(entry(ID).maxSearchProcesses).toBe(3);
  });

  it('a server with a key file needs no saved password; it is connected like a click in the Hosts panel', async () => {
    panel.user.hosts = [...(panel.user.hosts as unknown[]), key];
    conn = connection('other:22:x');
    const manager = ConnectionManager.getInstance();
    const connect = jest.spyOn(manager, 'connect').mockResolvedValue('connected' as any);
    await run('showSearch');

    expect(entry(ID)).toMatchObject({ disabled: true, credential: null });
    const server = entry('key:22:joe');
    expect(server.disabled).toBe(false);
    expect(await search.autoConnectCallback(server.hostConfig, server.credential)).toBe('connected');
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ id: 'key:22:joe', privateKeyPath: expect.stringContaining('id_test') }));
    // The panel decides again when a connection ends
    search.updateServerConnection('key:22:joe', false);
    expect(server.disabled).toBe(false);
  });

  it('a server without anything saved can be searched when there is a default key or an agent', async () => {
    conn = connection('other:22:x');
    const connect = jest.spyOn(ConnectionManager.getInstance(), 'connect').mockResolvedValue('connected' as any);
    keysToTry = true;
    try {
      await run('showSearch');
    } finally {
      keysToTry = false;
    }

    const server = entry(ID);
    expect(server.disabled).toBe(false);
    expect(await search.autoConnectCallback(server.hostConfig, server.credential)).toBe('connected');
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ id: ID }));
    search.updateServerConnection(ID, false);
    expect(server.disabled).toBe(false);
  });

  it.each(['showSearch', 'searchInScope'])('%s: the reason of a failed connection reaches the panel', async (command) => {
    jest.spyOn(ConnectionManager.getInstance(), 'connectWithCredential').mockRejectedValue(new Error('Wrong password'));
    await run(command);
    await expect(search.autoConnectCallback({ id: ID }, { id: 'c1', label: 'x', type: 'password' })).rejects.toThrow('Wrong password');
  });
});

describe('Index Folder', () => {
  it('says that the index is used when the index button is on', async () => {
    jest.spyOn(FilenameIndexService.getInstance(), 'buildIndex').mockResolvedValue({ count: 12, builtAt: 1, truncated: false } as any);
    await run('indexFolder', new ConnectionTreeItem(conn, '/srv'));
    expect(panel.messages.join()).toMatch(/Indexed 12 entries.*⚡/);
  });
});

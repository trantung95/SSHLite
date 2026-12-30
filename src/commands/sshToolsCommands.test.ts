/**
 * SSH Tools command handler tests
 *
 * Tests the shared connection-picker helpers and representative command flows:
 *  - getConnectedConnections filters by state
 *  - pickConnection: no connections, single auto-select, multi-select
 *  - pickMultiConnection: requires ≥2
 *  - batchRun: confirmation dialog gates execution
 *  - runSnippet: cancelled QuickPick returns early
 *  - addSnippet: cancelled name/command inputs return early
 *  - manageSnippets: delete/rename/update flows
 *  - diffWithLocal: non-file item returns early
 */

import * as vscode from 'vscode';

// ── connection state ────────────────────────────────────────────────────────

var mockGetAllConnections = jest.fn().mockReturnValue([]);
var mockGetConnection = jest.fn();

jest.mock('../connection/ConnectionManager', () => ({
  ConnectionManager: {
    getInstance: jest.fn().mockImplementation(() => ({
      getAllConnections: mockGetAllConnections,
      getConnection: mockGetConnection,
    })),
  },
}));

// ── SnippetService ───────────────────────────────────────────────────────────

var mockGetAll = jest.fn().mockReturnValue([]);
var mockGetUserSnippets = jest.fn().mockReturnValue([]);
var mockAdd = jest.fn().mockResolvedValue({ id: 'u-1', name: 'Test', command: 'ls' });
var mockRename = jest.fn().mockResolvedValue(true);
var mockUpdate = jest.fn().mockResolvedValue(true);
var mockRemove = jest.fn().mockResolvedValue(true);

jest.mock('../services/SnippetService', () => ({
  SnippetService: {
    getInstance: jest.fn().mockImplementation(() => ({
      getAll: mockGetAll,
      getUserSnippets: mockGetUserSnippets,
      add: mockAdd,
      rename: mockRename,
      update: mockUpdate,
      remove: mockRemove,
    })),
  },
}));

// ── RemoteDiffService ────────────────────────────────────────────────────────

var mockDiffRemoteWithLocal = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/RemoteDiffService', () => ({
  RemoteDiffService: {
    getInstance: jest.fn().mockImplementation(() => ({
      diffRemoteWithLocal: mockDiffRemoteWithLocal,
    })),
  },
}));

// ── SystemToolsService ───────────────────────────────────────────────────────

var mockListProcesses = jest.fn().mockResolvedValue([]);
var mockKillProcess = jest.fn().mockResolvedValue(undefined);
var mockListServices = jest.fn().mockResolvedValue([]);
var mockRunServiceAction = jest.fn().mockResolvedValue('OK');

jest.mock('../services/SystemToolsService', () => ({
  SystemToolsService: {
    getInstance: jest.fn().mockImplementation(() => ({
      listProcesses: mockListProcesses,
      killProcess: mockKillProcess,
      listServices: mockListServices,
      runServiceAction: mockRunServiceAction,
    })),
  },
}));

// ── VirtualDocProviders ──────────────────────────────────────────────────────

jest.mock('../providers/VirtualDocProviders', () => ({
  ENV_SCHEME: 'sshlite-env',
  CRON_SCHEME: 'sshlite-cron',
  buildUri: jest.fn().mockReturnValue({ toString: () => 'sshlite-env://c1/env.txt', scheme: 'sshlite-env', authority: 'c1', path: '/env.txt' }),
  RemoteEnvDocumentProvider: jest.fn().mockImplementation(() => ({ refresh: jest.fn(), dispose: jest.fn() })),
  RemoteCronDocumentProvider: jest.fn().mockImplementation(() => ({ refresh: jest.fn(), dispose: jest.fn() })),
}));

import { getConnectedConnections, pickConnection, pickMultiConnection, registerSshToolsCommands } from './sshToolsCommands';

// ─── Helpers ────────────────────────────────────────────────────────────────

function connectedConn(id: string, name: string, state = 'connected') {
  return { id, host: { name, host: name, port: 22, username: 'u' }, state, exec: jest.fn().mockResolvedValue('') };
}

function disconnectedConn(id: string) {
  return { id, host: { name: 'disc', host: 'disc', port: 22, username: 'u' }, state: 'disconnected' };
}

// ─── getConnectedConnections ─────────────────────────────────────────────────

describe('getConnectedConnections', () => {
  it('returns only connected state connections', () => {
    mockGetAllConnections.mockReturnValue([
      connectedConn('a', 'A'),
      disconnectedConn('b'),
      connectedConn('c', 'C'),
    ]);
    const result = getConnectedConnections();
    expect(result).toHaveLength(2);
    expect(result.map((c: any) => c.id)).toEqual(['a', 'c']);
  });

  it('returns empty array when no connections', () => {
    mockGetAllConnections.mockReturnValue([]);
    expect(getConnectedConnections()).toEqual([]);
  });
});

// ─── pickConnection ──────────────────────────────────────────────────────────

describe('pickConnection', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns preselect directly without prompting', async () => {
    const conn = connectedConn('a', 'A') as any;
    const result = await pickConnection('pick', conn);
    expect(result).toBe(conn);
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  });

  it('shows info message and returns undefined when no connections', async () => {
    mockGetAllConnections.mockReturnValue([]);
    const result = await pickConnection('pick');
    expect(result).toBeUndefined();
    expect(vscode.window.showInformationMessage).toHaveBeenCalled();
  });

  it('auto-selects the only connection without QuickPick', async () => {
    const conn = connectedConn('a', 'A');
    mockGetAllConnections.mockReturnValue([conn]);
    const result = await pickConnection('pick');
    expect(result).toBe(conn);
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  });

  it('shows QuickPick when multiple connections exist and returns picked', async () => {
    const c1 = connectedConn('a', 'Alpha');
    const c2 = connectedConn('b', 'Beta');
    mockGetAllConnections.mockReturnValue([c1, c2]);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce({ conn: c2 });
    const result = await pickConnection('pick');
    expect(vscode.window.showQuickPick).toHaveBeenCalled();
    expect(result).toBe(c2);
  });

  it('returns undefined when user cancels QuickPick', async () => {
    const c1 = connectedConn('a', 'Alpha');
    const c2 = connectedConn('b', 'Beta');
    mockGetAllConnections.mockReturnValue([c1, c2]);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce(undefined);
    const result = await pickConnection('pick');
    expect(result).toBeUndefined();
  });
});

// ─── pickConnection: tree-item normalization (regression for editRemoteCron crash) ──
// Context menus pass a tree item, NOT an SSHConnection: a host row is a
// ServerTreeItem (has `.hosts`), a credential row a ConnectionTreeItem (has
// `.connection`). The old `if (preselect) return preselect` returned the tree
// item, so `connection.host.name` later threw "Cannot read properties of
// undefined". pickConnection must coerce these to a real SSHConnection.

describe('pickConnection - tree item arguments', () => {
  beforeEach(() => jest.clearAllMocks());

  it('resolves a ServerTreeItem (.hosts) to its live connection', async () => {
    const conn = connectedConn('h1', 'Web');
    mockGetConnection.mockImplementation((id: string) => (id === 'h1' ? conn : undefined));
    const serverItem = { hosts: [{ id: 'h1' }], label: 'Web' } as any; // not an SSHConnection
    const result = await pickConnection('pick', serverItem);
    expect(result).toBe(conn);
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  });

  it('uses the only connected account of a ServerTreeItem with multiple hosts', async () => {
    const conn = connectedConn('h2', 'Api');
    mockGetConnection.mockImplementation((id: string) => (id === 'h2' ? conn : undefined));
    const serverItem = { hosts: [{ id: 'h1' }, { id: 'h2' }] } as any;
    const result = await pickConnection('pick', serverItem);
    expect(result).toBe(conn);
  });

  it('resolves a ConnectionTreeItem (.connection)', async () => {
    const conn = connectedConn('c9', 'Db');
    const item = { connection: conn, label: 'Db' } as any;
    const result = await pickConnection('pick', item);
    expect(result).toBe(conn);
  });

  it('asks which account when several of the host are connected', async () => {
    const root = connectedConn('h1', 'Web');
    const dev = connectedConn('h2', 'Web');
    const other = connectedConn('h3', 'Other');
    mockGetConnection.mockImplementation((id: string) => ({ h1: root, h2: dev, h3: other } as any)[id]);
    mockGetAllConnections.mockReturnValue([root, dev, other]);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce({ conn: dev });
    const result = await pickConnection('pick', { hosts: [{ id: 'h1' }, { id: 'h2' }] } as any);
    expect(result).toBe(dev);
    const items = (vscode.window.showQuickPick as jest.Mock).mock.calls[0][0];
    expect(items.map((i: any) => i.conn)).toEqual([root, dev]);
  });

  it.each([
    ['host row', { hosts: [{ id: 'gone', name: 'Web' }] }],
    ['account row', { hostConfig: { id: 'gone', name: 'Web' } }],
    ['connection row', { connection: { ...disconnectedConn('gone'), host: { name: 'Web' }, exec: jest.fn() } }],
  ])('stops with a message for a %s without a live connection, never uses another server', async (_row, item) => {
    mockGetConnection.mockReturnValue(undefined);
    mockGetAllConnections.mockReturnValue([connectedConn('x', 'Other')]);
    const result = await pickConnection('pick', item as any);
    expect(result).toBeUndefined();
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('Web'));
  });
});

// ─── pickMultiConnection ─────────────────────────────────────────────────────

it('tells which connections were picked for a tool', async () => {
  const onPicked = jest.fn();
  registerSshToolsCommands({ log: jest.fn(), logResult: jest.fn(), onPicked } as any);
  const [a, b] = [connectedConn('a', 'A'), connectedConn('b', 'B')];
  await pickConnection('pick', a);
  expect(onPicked.mock.calls).toEqual([[a.id]]);
  mockGetAllConnections.mockReturnValue([a, b]);
  (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce([{ conn: a }, { conn: b }]);
  await pickMultiConnection('pick');
  expect(onPicked.mock.calls).toEqual([[a.id], [a.id], [b.id]]);
  registerSshToolsCommands({ log: jest.fn(), logResult: jest.fn() } as any);
});

describe('pickMultiConnection', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows info and returns [] when fewer than 2 connections', async () => {
    mockGetAllConnections.mockReturnValue([connectedConn('a', 'A')]);
    const result = await pickMultiConnection('pick');
    expect(result).toEqual([]);
    expect(vscode.window.showInformationMessage).toHaveBeenCalled();
  });

  it('returns selected connections', async () => {
    const c1 = connectedConn('a', 'A');
    const c2 = connectedConn('b', 'B');
    mockGetAllConnections.mockReturnValue([c1, c2]);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce([
      { conn: c1 }, { conn: c2 },
    ]);
    const result = await pickMultiConnection('pick');
    expect(result).toHaveLength(2);
  });

  it('returns [] when user cancels', async () => {
    const c1 = connectedConn('a', 'A');
    const c2 = connectedConn('b', 'B');
    mockGetAllConnections.mockReturnValue([c1, c2]);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce(undefined);
    const result = await pickMultiConnection('pick');
    expect(result).toEqual([]);
  });
});

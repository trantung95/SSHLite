/**
 * One search over several servers and folders, from SearchPanel to the connection:
 * - one command per picked folder, with the patterns as they were typed
 * - searchBatch messages whose numbers add up
 * - a folder that fails does not hide the results of the others
 */

import { SearchPanel } from '../webviews/SearchPanel';
import {
  createMockHostConfig,
  createMockConnection,
} from '../__mocks__/testHelpers';

// --- Mock config management ---
const mockConfigValues: Record<string, unknown> = {};
function setMockConfig(key: string, value: unknown) {
  const [section, ...rest] = key.split('.');
  mockConfigValues[`${section}.${rest.join('.')}`] = value;
}
function clearMockConfig() {
  for (const k of Object.keys(mockConfigValues)) delete mockConfigValues[k];
}

// vscode is auto-mocked by moduleNameMapper → src/__mocks__/vscode.ts
// Override getConfiguration for per-test config values
const vscode = require('vscode');
const origGetConfig = vscode.workspace.getConfiguration;
vscode.workspace.getConfiguration = (section?: string) => {
  const base = origGetConfig(section);
  return {
    ...base,
    get: <T>(key: string, defaultValue?: T): T => {
      const fullKey = section ? `${section}.${key}` : key;
      if (fullKey in mockConfigValues) return mockConfigValues[fullKey] as T;
      return defaultValue as T;
    },
  };
};

// Mock services
jest.mock('../services/ActivityService', () => ({
  ActivityService: {
    getInstance: jest.fn().mockReturnValue({
      startActivity: jest.fn().mockReturnValue('act-1'),
      completeActivity: jest.fn(),
      failActivity: jest.fn(),
      cancelActivity: jest.fn(),
      onDidChangeActivities: jest.fn().mockReturnValue({ dispose: jest.fn() }),
      getActivitiesForConnection: jest.fn().mockReturnValue([]),
    }),
  },
}));

jest.mock('../services/AuditService', () => ({
  AuditService: {
    getInstance: jest.fn().mockReturnValue({ logAudit: jest.fn(), log: jest.fn() }),
  },
}));

// Helper types
interface ServerSearchEntry {
  id: string;
  hostConfig: ReturnType<typeof createMockHostConfig>;
  checked: boolean;
  connected: boolean;
  disabled: boolean;
  searchPaths: Array<{ path: string; isFile?: boolean }>;
  status?: 'connecting' | 'failed';
  error?: string;
  credential: null;
}

function createServerEntry(overrides: Partial<ServerSearchEntry> & { id: string; hostConfig: ReturnType<typeof createMockHostConfig> }): ServerSearchEntry {
  return {
    checked: true,
    connected: true,
    disabled: false,
    searchPaths: [],
    credential: null,
    ...overrides,
  };
}

describe('Integration: search over servers and folders', () => {
  let panel: SearchPanel;

  beforeEach(() => {
    (SearchPanel as any).instance = undefined;
    panel = SearchPanel.getInstance();
    clearMockConfig();
  });

  afterEach(() => {
    clearMockConfig();
  });

  function setupMockPanel(): jest.Mock {
    const postMessageSpy = jest.fn();
    (panel as any).panel = { webview: { postMessage: postMessageSpy } };
    return postMessageSpy;
  }

  async function performSearch(query: string, include = '', exclude = '', caseSensitive = false, regex = false, findFiles = false) {
    return (panel as any).performSearch(query, include, exclude, caseSensitive, regex, findFiles);
  }

  /** Connected servers with picked folders; `answer` stands for the server side */
  function setup(servers: Record<string, string[]>, answer: (folder: string, id: string) => Promise<any[]>) {
    const conns = Object.keys(servers).map((id) => {
      const conn = createMockConnection({ id, host: createMockHostConfig({ id, name: id }) });
      (conn.searchFiles as jest.Mock).mockImplementation((folder: string) => answer(folder, id));
      return conn;
    });
    panel.setServerList(conns.map((conn) => createServerEntry({
      id: conn.id, hostConfig: conn.host as any, searchPaths: servers[conn.id].map((path) => ({ path })),
    })));
    panel.setConnectionResolver((id) => conns.find((c) => c.id === id) as any);
    const spy = setupMockPanel();
    return {
      calls: conns.map((conn) => (conn.searchFiles as jest.Mock).mock.calls),
      batches: () => spy.mock.calls.map((c) => c[0]).filter((m) => m.type === 'searchBatch'),
    };
  }
  const hit = (path: string) => ({ path, line: 1, match: 'hit' });

  it.each([1, 2, 10])('runs one command per folder on every server (%s workers)', async (workers) => {
    setMockConfig('sshLite.searchParallelProcesses', workers);
    const s = setup({ svr1: ['/opt', '/srv'], svr2: ['/home'] }, async (folder) => [hit(`${folder}/a.ts`)]);
    await performSearch('hit');
    expect(s.calls.map((calls) => calls.map((c) => c[0]))).toEqual([['/opt', '/srv'], ['/home']]);
    expect(s.batches().flatMap((m) => m.results.map((r: any) => `${r.connectionId}:${r.path}`)).sort())
      .toEqual(['svr1:/opt/a.ts', 'svr1:/srv/a.ts', 'svr2:/home/a.ts']);
    expect(s.batches().pop()).toMatchObject({ done: true, totalResults: 3, completedCount: 3, totalCount: 3 });
  });

  it('counts the finished folders up to the total, and ends once', async () => {
    const s = setup({ svr1: ['/a', '/b', '/c', '/d'] }, async (folder) => (folder === '/c' ? [] : [hit(`${folder}/x`)]));
    await performSearch('hit');
    const batches = s.batches();
    expect(batches.map((m) => m.completedCount)).toEqual([1, 2, 3, 4]);
    expect(batches.map((m) => m.totalCount)).toEqual([4, 4, 4, 4]);
    expect(batches.map((m) => m.done)).toEqual([false, false, false, true]);
  });

  it('shows and counts a row once that two folders find', async () => {
    const s = setup({ svr1: ['/opt', '/opt/lib'] }, async () => [hit('/opt/lib/a.ts')]);
    await performSearch('hit');
    expect(s.batches().flatMap((m) => m.results)).toHaveLength(1);
    expect(s.batches().pop().totalResults).toBe(1);
  });

  it.each(['*.ts', '*.{ts,tsx}'])('hands the include pattern %s to the connection as typed', async (include) => {
    const s = setup({ svr1: ['/opt'] }, async () => []);
    await performSearch('hit', include);
    expect(s.calls[0][0][2].filePattern).toBe(include);
  });

  it('keeps the results of the other folders when one fails', async () => {
    const s = setup({ svr1: ['/bad', '/good'] }, async (folder) => {
      if (folder === '/bad') throw new Error('Permission denied');
      return [hit('/good/a.ts')];
    });
    await performSearch('hit');
    expect(s.batches().pop()).toMatchObject({ done: true, totalResults: 1, completedCount: 2, totalCount: 2 });
  });
});

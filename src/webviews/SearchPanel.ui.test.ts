/**
 * SearchPanel UI Tests — Progressive Message Flow
 *
 * Tests the webview message protocol during search with the file-level worker pool:
 * - searchBatch message structure and field accuracy
 * - totalCount grows dynamically as directories are explored
 * - completedCount monotonically increases
 * - done flag is true only on the final batch
 * - searchState messages for loading/idle transitions
 * - hitLimit flag when max results reached
 * - Activity service integration (start/complete/fail/cancel)
 *
 * These tests simulate realistic directory trees and verify the exact message
 * sequence sent to the webview, ensuring a smooth progressive UI experience.
 */

import { SearchPanel } from './SearchPanel';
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

// Mock services — factories are hoisted above const declarations, so define inline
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
  AuditService: { getInstance: jest.fn().mockReturnValue({ logAudit: jest.fn(), log: jest.fn() }) },
}));

// Retrieve the mock activity service for assertions
import { ActivityService } from '../services/ActivityService';
const mockActivityService = (ActivityService.getInstance as jest.Mock)();

// Helper types (matching SearchPanel's internal types)
interface ServerSearchEntry {
  id: string;
  hostConfig: ReturnType<typeof createMockHostConfig>;
  checked: boolean;
  connected: boolean;
  disabled: boolean;
  searchPaths: Array<{ path: string; isFile?: boolean; redundantOf?: string }>;
  status?: 'connecting' | 'failed';
  error?: string;
  credential: null;
}

function createServerEntry(overrides: Partial<ServerSearchEntry> & { id: string; hostConfig: ReturnType<typeof createMockHostConfig> }): ServerSearchEntry {
  return { checked: true, connected: true, disabled: false, searchPaths: [], credential: null, ...overrides };
}

interface SearchBatchMessage {
  type: 'searchBatch';
  results: Array<{ path: string; line?: number; match?: string; connectionId: string }>;
  totalResults: number;
  completedCount: number;
  totalCount: number;
  hitLimit: boolean;
  done: boolean;
  limit: number;
}

describe('SearchPanel UI: Progressive Message Flow', () => {
  let panel: SearchPanel;

  beforeEach(() => {
    (SearchPanel as any).instance = undefined;
    panel = SearchPanel.getInstance();
    jest.clearAllMocks();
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

  function getBatchMessages(spy: jest.Mock): SearchBatchMessage[] {
    return spy.mock.calls
      .filter((c: any[]) => c[0].type === 'searchBatch')
      .map((c: any[]) => c[0]);
  }

  describe('searchBatch message invariants', () => {
    it('completedCount should monotonically increase', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      // The second folder has more rows than fit in one message, while the first one is finished
      (conn.searchFiles as jest.Mock).mockImplementation(async (folder: string, _query: string, options: any) => {
        if (folder === '/srv') {
          await new Promise((resolve) => setTimeout(resolve, 150));
          options.onResults(Array.from({ length: 1200 }, (_, i) => ({ path: `/srv/${i}`, line: 1, match: 'test' })));
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return [];
      });

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }, { path: '/srv' }, { path: '/home' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('test');

      const batches = getBatchMessages(spy);
      expect(batches.length).toBeGreaterThanOrEqual(2);

      // completedCount should never decrease
      for (let i = 1; i < batches.length; i++) {
        expect(batches[i].completedCount).toBeGreaterThanOrEqual(batches[i - 1].completedCount);
      }
    });

    it('totalResults should never decrease', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 1);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      (conn.listEntries as jest.Mock)
        .mockResolvedValueOnce({ files: ['/opt/a.ts'], dirs: ['/opt/sub'] })
        .mockResolvedValueOnce({ files: ['/opt/sub/b.ts'], dirs: [] });
      (conn.searchFiles as jest.Mock)
        .mockResolvedValueOnce([{ path: '/opt/a.ts', line: 1, match: 'hit' }])
        .mockResolvedValueOnce([{ path: '/opt/sub/b.ts', line: 2, match: 'hit' }]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('hit');

      const batches = getBatchMessages(spy);
      for (let i = 1; i < batches.length; i++) {
        expect(batches[i].totalResults).toBeGreaterThanOrEqual(batches[i - 1].totalResults);
      }
    });

    it('done should only be true on the final batch', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }, { path: '/srv' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('test');

      const batches = getBatchMessages(spy);
      expect(batches.length).toBeGreaterThanOrEqual(2);

      // Only the last batch should have done=true
      for (let i = 0; i < batches.length - 1; i++) {
        expect(batches[i].done).toBe(false);
      }
      expect(batches[batches.length - 1].done).toBe(true);
    });

    it('completedCount should equal totalCount on the final batch', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 1);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      // Deep tree: 3 levels
      (conn.listEntries as jest.Mock)
        .mockResolvedValueOnce({ files: ['/a/f1.ts'], dirs: ['/a/b'] })
        .mockResolvedValueOnce({ files: ['/a/b/f2.ts'], dirs: ['/a/b/c'] })
        .mockResolvedValueOnce({ files: ['/a/b/c/f3.ts'], dirs: [] });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/a' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('test');

      const batches = getBatchMessages(spy);
      const lastBatch = batches[batches.length - 1];
      expect(lastBatch.completedCount).toBe(lastBatch.totalCount);
      expect(lastBatch.done).toBe(true);
    });
  });

  describe('totalCount accuracy', () => {
    it('totalCount should be the number of picked folders from the first batch on', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/a' }, { path: '/b' }, { path: '/c' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('test');

      const batches = getBatchMessages(spy);

      const totalCounts = batches.map(b => b.totalCount);
      expect(new Set(totalCounts)).toEqual(new Set([3]));

      // Final totalCount should match final completedCount
      expect(totalCounts[totalCounts.length - 1]).toBe(batches[batches.length - 1].completedCount);
    });
  });

  describe('activity service integration', () => {
    it('should start and complete activities for file batch searches', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      (conn.listEntries as jest.Mock).mockResolvedValue({
        files: ['/opt/a.ts', '/opt/b.ts'], dirs: [],
      });
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/opt/a.ts', line: 1, match: 'found' },
      ]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      setupMockPanel();
      await performSearch('found');

      // Should have started at least one activity for the file batch search
      expect(mockActivityService.startActivity).toHaveBeenCalled();
      // Should have completed at least one activity
      expect(mockActivityService.completeActivity).toHaveBeenCalled();
    });

    it('should fail activity when searchFiles throws', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      // listEntries fails → fallback grep also fails
      (conn.listEntries as jest.Mock).mockRejectedValue(new Error('no perms'));
      (conn.searchFiles as jest.Mock).mockRejectedValue(new Error('grep failed'));

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      setupMockPanel();
      await performSearch('test');

      // Should have failed the activity
      expect(mockActivityService.failActivity).toHaveBeenCalled();
    });
  });

  describe('hitLimit behavior', () => {
    it('should set hitLimit when results reach maxResults', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 1);
      setMockConfig('sshLite.searchMaxResults', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      (conn.listEntries as jest.Mock).mockResolvedValue({
        files: ['/opt/a.ts', '/opt/b.ts', '/opt/c.ts'], dirs: [],
      });
      // Return 3 results — should be limited by maxResults=2
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/opt/a.ts', line: 1, match: 'hit' },
        { path: '/opt/b.ts', line: 2, match: 'hit' },
        { path: '/opt/c.ts', line: 3, match: 'hit' },
      ]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('hit');

      const batches = getBatchMessages(spy);
      // At least one batch should indicate hitLimit
      const hitLimitBatches = batches.filter(b => b.hitLimit);
      expect(hitLimitBatches.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('search lifecycle messages', () => {
    it('should send searching message at start and results/done at end', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.listEntries as jest.Mock).mockResolvedValue({ files: ['/opt/a.ts'], dirs: [] });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/opt' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('test');

      const messageTypes = spy.mock.calls.map((c: any[]) => c[0].type);

      // Should start with 'searching' message
      expect(messageTypes).toContain('searching');
      expect(messageTypes.indexOf('searching')).toBeLessThan(messageTypes.indexOf('searchBatch'));

      // Should end with a done batch
      const batches = getBatchMessages(spy);
      expect(batches[batches.length - 1].done).toBe(true);
    });
  });

  describe('realistic directory tree scenario', () => {
    it('should handle a 3-level tree with mixed files and dirs', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 3);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });

      // One command searches the whole tree; its rows arrive while it runs, and all of them at its end
      const rows = [
        { path: '/project/package.json', line: 3, match: 'import' },
        { path: '/project/src/index.ts', line: 1, match: 'import' },
        { path: '/project/src/utils.ts', line: 5, match: 'import' },
        { path: '/project/src/components/Button.tsx', line: 2, match: 'import' },
      ];
      (conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, options: any) => {
        options.onResults(rows.slice(0, 1));
        await new Promise((resolve) => setTimeout(resolve, 150));
        options.onResults(rows.slice(1));
        return rows;
      });

      panel.setServerList([createServerEntry({
        id: 'svr1', hostConfig: host, connected: true,
        searchPaths: [{ path: '/project' }],
      })]);
      panel.setConnectionResolver(() => conn as any);

      const spy = setupMockPanel();
      await performSearch('import');

      const batches = getBatchMessages(spy);

      // Verify final state
      const lastBatch = batches[batches.length - 1];
      expect(lastBatch.done).toBe(true);
      expect(lastBatch.totalResults).toBe(4);
      expect(lastBatch.completedCount).toBe(lastBatch.totalCount);

      expect(batches.filter(b => b.done)).toHaveLength(1);
      expect(batches.length).toBeGreaterThan(1); // the first row did not wait for the end

      // Every row arrives, once
      expect(batches.flatMap(b => b.results.map((r: any) => r.path))).toEqual(rows.map(r => r.path));

      // All invariants should hold
      for (let i = 1; i < batches.length; i++) {
        expect(batches[i].completedCount).toBeGreaterThanOrEqual(batches[i - 1].completedCount);
        expect(batches[i].totalResults).toBeGreaterThanOrEqual(batches[i - 1].totalResults);
      }
    });
  });
});

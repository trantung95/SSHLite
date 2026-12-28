/**
 * SearchPanel tests
 *
 * Tests the search panel logic including:
 * - Scope management (add, deduplicate, remove, clear)
 * - Search execution (parallel, deduplication, hit limit)
 * - Cancellation via AbortController
 * - Activity tracking per scope
 * - Error handling (failed scopes continue)
 *
 * Since SearchPanel is a singleton tightly coupled to VS Code webview,
 * we test via the public API methods and behavioral verification.
 */

import { SearchPanel, SearchScope, ServerSearchEntry, SearchPath } from './SearchPanel';
import { buildContentSearchCommand, LEGACY_TOOLS } from '../connection/searchCommandBuilder';
import { shCommand } from '../utils/remoteShell';
import { window, setMockConfig, clearMockConfig, createMockExtensionContext } from '../__mocks__/vscode';
import { createMockConnection, createMockHostConfig, createMockCredential } from '../__mocks__/testHelpers';

// Mock ActivityService
jest.mock('../services/ActivityService', () => ({
  ActivityService: {
    getInstance: jest.fn().mockReturnValue({
      startActivity: jest.fn().mockReturnValue('activity-1'),
      completeActivity: jest.fn(),
      failActivity: jest.fn(),
      cancelActivity: jest.fn(),
      onDidChangeActivities: jest.fn().mockReturnValue({ dispose: jest.fn() }),
      getActivitiesForConnection: jest.fn().mockReturnValue([]),
    }),
  },
}));

function resetSearchPanel(): SearchPanel {
  (SearchPanel as any).instance = undefined;
  return SearchPanel.getInstance();
}

describe('SearchPanel', () => {
  let panel: SearchPanel;

  beforeEach(() => {
    jest.clearAllMocks();
    panel = resetSearchPanel();
  });

  describe('getInstance', () => {
    it('should return singleton instance', () => {
      const a = SearchPanel.getInstance();
      const b = SearchPanel.getInstance();
      expect(a).toBe(b);
    });
  });

  describe('scope management', () => {
    it('should add a scope', () => {
      const conn = createMockConnection();
      panel.addScope('/home/user', conn as any);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(1);
      expect(scopes[0].path).toBe('/home/user');
      expect(scopes[0].connection).toBe(conn);
    });

    it('should generate correct scope ID', () => {
      const conn = createMockConnection();
      panel.addScope('/var/log', conn as any);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes[0].id).toBe(`${conn.id}:/var/log`);
    });

    it('should generate correct displayName', () => {
      const conn = createMockConnection();
      panel.addScope('/var/log', conn as any);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes[0].displayName).toBe(`${conn.host.name}: /var/log`);
    });

    it('should deduplicate scopes with same connection and path', () => {
      const conn = createMockConnection();
      panel.addScope('/home/user', conn as any);
      panel.addScope('/home/user', conn as any); // Duplicate

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(1);
    });

    it('should allow same path from different connections', () => {
      const conn1 = createMockConnection({ id: 'conn1' });
      const conn2 = createMockConnection({ id: 'conn2' });
      panel.addScope('/home/user', conn1 as any);
      panel.addScope('/home/user', conn2 as any);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(2);
    });

    it('should allow different paths from same connection', () => {
      const conn = createMockConnection();
      panel.addScope('/home/user', conn as any);
      panel.addScope('/var/log', conn as any);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(2);
    });

    it('should support file scope', () => {
      const conn = createMockConnection();
      panel.addScope('/etc/nginx/nginx.conf', conn as any, true);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes[0].isFile).toBe(true);
    });

    it('should remove scope by index', () => {
      const conn = createMockConnection();
      panel.addScope('/path1', conn as any);
      panel.addScope('/path2', conn as any);
      panel.addScope('/path3', conn as any);

      panel.removeScope(1); // Remove /path2

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(2);
      expect(scopes[0].path).toBe('/path1');
      expect(scopes[1].path).toBe('/path3');
    });

    it('should not remove for out-of-bounds index', () => {
      const conn = createMockConnection();
      panel.addScope('/path1', conn as any);

      panel.removeScope(5);
      panel.removeScope(-1);

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(1);
    });

    it('should clear all scopes', () => {
      const conn = createMockConnection();
      panel.addScope('/path1', conn as any);
      panel.addScope('/path2', conn as any);

      panel.clearScopes();

      const scopes = (panel as any).searchScopes as SearchScope[];
      expect(scopes).toHaveLength(0);
    });
  });

  describe('cancelSearch', () => {
    it('should abort active search', () => {
      // Set up an active search via activeSearches map
      const controller = new AbortController();
      (panel as any).activeSearches.set(1, { abortController: controller, activityIds: [], kept: false });

      const abortSpy = jest.spyOn(controller, 'abort');

      panel.cancelSearch();

      expect(abortSpy).toHaveBeenCalled();
      expect((panel as any).isSearching).toBe(false);
    });

    it('should clear activeSearches after cancel', () => {
      (panel as any).activeSearches.set(1, { abortController: new AbortController(), activityIds: [], kept: false });

      panel.cancelSearch();

      expect((panel as any).activeSearches.size).toBe(0);
    });

    it('should show cancel status bar message', () => {
      (panel as any).activeSearches.set(1, { abortController: new AbortController(), activityIds: [], kept: false });

      panel.cancelSearch();

      expect(window.setStatusBarMessage).toHaveBeenCalledWith(
        expect.stringContaining('cancelled'),
        expect.any(Number)
      );
    });

    it('should do nothing if no search is active', () => {
      (panel as any).activeSearches.clear();

      // Should not throw
      panel.cancelSearch();
    });

    it('should cancel specific search by searchId', () => {
      const controller1 = new AbortController();
      const controller2 = new AbortController();
      (panel as any).activeSearches.set(1, { abortController: controller1, activityIds: [], kept: true });
      (panel as any).activeSearches.set(2, { abortController: controller2, activityIds: [], kept: false });

      const abortSpy1 = jest.spyOn(controller1, 'abort');
      const abortSpy2 = jest.spyOn(controller2, 'abort');

      panel.cancelSearch(1);

      expect(abortSpy1).toHaveBeenCalled();
      expect(abortSpy2).not.toHaveBeenCalled();
      expect((panel as any).activeSearches.size).toBe(1);
      expect((panel as any).activeSearches.has(2)).toBe(true);
    });
  });

  describe('performSearch (via private method)', () => {
    const performSearch = async (
      panelInst: SearchPanel,
      query: string,
      include = '',
      exclude = '',
      caseSensitive = false,
      regex = false
    ) => {
      return (panelInst as any).performSearch(query, include, exclude, caseSensitive, regex);
    };

    it('should return empty for empty query', async () => {
      const conn = createMockConnection();
      panel.addScope('/home', conn as any);

      await performSearch(panel, '');

      // No searchFiles call since query was empty
      expect(conn.searchFiles).not.toHaveBeenCalled();
    });

    it('should return empty for no scopes', async () => {
      // No scopes added
      await performSearch(panel, 'test');
      // Nothing to search
    });

    it('should search each scope in parallel', async () => {
      const conn1 = createMockConnection({ id: 'conn1' });
      const conn2 = createMockConnection({ id: 'conn2' });
      (conn1.searchFiles as jest.Mock).mockResolvedValue([]);
      (conn2.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.addScope('/path1', conn1 as any);
      panel.addScope('/path2', conn2 as any);

      await performSearch(panel, 'hello');

      expect(conn1.searchFiles).toHaveBeenCalled();
      expect(conn2.searchFiles).toHaveBeenCalled();
    });

    it('skips an FTP scope (no supportsSearch) without ever calling searchFiles', async () => {
      // Regression: the legacy performSearch path used to call connection.searchFiles
      // on every scope. An FTP connection has no searchFiles, so a stray FTP scope
      // (e.g. added via searchInScope) threw a runtime TypeError. The capability guard
      // must skip it while still searching the SSH scope.
      const ssh = createMockConnection({ id: 'ssh1' });
      const ftp = createMockConnection({ id: 'ftp1' });
      (ssh.searchFiles as jest.Mock).mockResolvedValue([]);
      (ftp.searchFiles as jest.Mock).mockResolvedValue([]);
      (ftp as any).capabilities = {
        type: 'ftp', supportsExec: false, supportsShell: false, supportsPortForward: false,
        supportsNativeWatch: false, supportsSearch: false, supportsServerBackup: false, supportsSudo: false,
      };

      panel.addScope('/srv', ssh as any);
      panel.addScope('/srv', ftp as any);

      await performSearch(panel, 'hello');

      expect(ssh.searchFiles).toHaveBeenCalled();
      expect(ftp.searchFiles).not.toHaveBeenCalled();
    });

    it('should pass search options to searchFiles', async () => {
      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.addScope('/home', conn as any);

      await performSearch(panel, 'pattern', '*.ts', '*.test.ts', true, true);

      expect(conn.searchFiles).toHaveBeenCalledWith(
        '/home',
        'pattern',
        expect.objectContaining({
          searchContent: true,
          caseSensitive: true,
          regex: true,
          filePattern: '*.ts',
          excludePattern: expect.stringContaining('*.test.ts'),
        })
      );
    });

    it('should cancel previous un-kept search when starting new one', async () => {
      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.addScope('/home', conn as any);

      // Start first search — get its searchId
      const search1 = performSearch(panel, 'first');
      const searchId1 = (panel as any).currentSearchId;
      const controller1 = (panel as any).activeSearches.get(searchId1)?.abortController;

      // Start second search (should abort the first since it's not kept)
      const search2 = performSearch(panel, 'second');

      await search1;
      await search2;

      // First controller should have been aborted
      expect(controller1?.signal.aborted).toBe(true);
    });

    it('should track activity per scope', async () => {
      const { ActivityService } = require('../services/ActivityService');
      const activityService = ActivityService.getInstance();

      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.addScope('/path1', conn as any);
      panel.addScope('/path2', conn as any);

      await performSearch(panel, 'test');

      // Two scopes = two activity starts
      // (Due to deduplication: same conn, but different paths → 2 scopes)
      expect(activityService.startActivity).toHaveBeenCalledTimes(2);
    });

    it('should complete activity on success', async () => {
      const { ActivityService } = require('../services/ActivityService');
      const activityService = ActivityService.getInstance();

      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/file.ts', line: 1, preview: 'test' },
      ]);

      panel.addScope('/home', conn as any);

      await performSearch(panel, 'test');

      expect(activityService.completeActivity).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('1 results')
      );
    });

    it('should fail activity on error', async () => {
      const { ActivityService } = require('../services/ActivityService');
      const activityService = ActivityService.getInstance();

      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockRejectedValue(new Error('Connection lost'));

      panel.addScope('/home', conn as any);

      await performSearch(panel, 'test');

      expect(activityService.failActivity).toHaveBeenCalledWith(
        expect.any(String),
        'Connection lost'
      );
    });

    it('should continue searching other scopes when one fails', async () => {
      const conn1 = createMockConnection({ id: 'conn1' });
      const conn2 = createMockConnection({ id: 'conn2' });
      (conn1.searchFiles as jest.Mock).mockRejectedValue(new Error('Timeout'));
      (conn2.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/found.ts', line: 1 },
      ]);

      panel.addScope('/path1', conn1 as any);
      panel.addScope('/path2', conn2 as any);

      await performSearch(panel, 'test');

      // conn2 should still have been called even though conn1 failed
      expect(conn2.searchFiles).toHaveBeenCalled();
    });

    it('should use connection resolver if set', async () => {
      const conn = createMockConnection({ id: 'conn1' });
      const freshConn = createMockConnection({ id: 'conn1' });
      (freshConn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setConnectionResolver((id) => {
        if (id === 'conn1') return freshConn as any;
        return undefined;
      });

      panel.addScope('/home', conn as any);

      await performSearch(panel, 'test');

      // Should use fresh connection, not the original
      expect(freshConn.searchFiles).toHaveBeenCalled();
      expect(conn.searchFiles).not.toHaveBeenCalled();
    });

    it('should pass signal to searchFiles', async () => {
      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.addScope('/home', conn as any);

      await performSearch(panel, 'test');

      expect(conn.searchFiles).toHaveBeenCalledWith(
        '/home',
        'test',
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        })
      );
    });
  });

  describe('setOpenFileCallback', () => {
    it('should store callback', () => {
      const callback = jest.fn();
      panel.setOpenFileCallback(callback);
      expect((panel as any).openFileCallback).toBe(callback);
    });
  });

  describe('setConnectionResolver', () => {
    it('should store resolver', () => {
      const resolver = jest.fn();
      panel.setConnectionResolver(resolver);
      expect((panel as any).connectionResolver).toBe(resolver);
    });
  });

  // ===== New cross-server search tests =====

  function createServerEntry(overrides: Partial<ServerSearchEntry> = {}): ServerSearchEntry {
    const hostConfig = createMockHostConfig(overrides.hostConfig);
    return {
      id: hostConfig.id,
      hostConfig,
      credential: createMockCredential(),
      connected: true,
      checked: false,
      disabled: false,
      searchPaths: [],
      ...overrides,
    };
  }

  describe('setServerList', () => {
    it('should populate server list', () => {
      const entries = [
        createServerEntry({ id: 'svr1', hostConfig: createMockHostConfig({ id: 'svr1', name: 'Server1' }) }),
        createServerEntry({ id: 'svr2', hostConfig: createMockHostConfig({ id: 'svr2', name: 'Server2' }) }),
      ];

      panel.setServerList(entries);

      expect((panel as any).serverList).toHaveLength(2);
    });

    it('should start with no paths', () => {
      const entries = [
        createServerEntry({ id: 'svr1' }),
      ];

      panel.setServerList(entries);

      expect((panel as any).serverList[0].searchPaths).toHaveLength(0);
    });
  });

  describe('addScope with serverList', () => {
    it('should add path to correct server via addScope', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);

      panel.addScope('/var/log', conn as any);

      const server = (panel as any).serverList[0] as ServerSearchEntry;
      expect(server.searchPaths).toHaveLength(1);
      expect(server.searchPaths[0].path).toBe('/var/log');
    });

    it('should auto-check server when addScope called', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, checked: false }),
      ]);

      panel.addScope('/var/log', conn as any);

      expect((panel as any).serverList[0].checked).toBe(true);
    });

    it('should deduplicate paths on same server', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);

      panel.addScope('/var/log', conn as any);
      panel.addScope('/var/log', conn as any); // duplicate

      expect((panel as any).serverList[0].searchPaths).toHaveLength(1);
    });

    it('should not uncheck other servers (additive)', () => {
      const host1 = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const host2 = createMockHostConfig({ id: 'svr2', name: 'Server2' });
      const conn1 = createMockConnection({ id: 'svr1', host: host1 });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1 }),
        createServerEntry({ id: 'svr2', hostConfig: host2 }),
      ]);

      panel.addScope('/opt', conn1 as any);
      panel.addScope('/home', conn2 as any);

      // Both should be checked
      expect((panel as any).serverList[0].checked).toBe(true);
      expect((panel as any).serverList[1].checked).toBe(true);
    });
  });

  describe('removeServerPath', () => {
    it('should remove specific path from server', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/path1', conn as any);
      panel.addScope('/path2', conn as any);

      panel.removeServerPath('svr1', 0);

      const paths = (panel as any).serverList[0].searchPaths as SearchPath[];
      expect(paths).toHaveLength(1);
      expect(paths[0].path).toBe('/path2');
    });

    it('should uncheck server when last path removed', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/only-path', conn as any);
      expect((panel as any).serverList[0].checked).toBe(true);

      panel.removeServerPath('svr1', 0);

      expect((panel as any).serverList[0].checked).toBe(false);
      expect((panel as any).serverList[0].searchPaths).toHaveLength(0);
    });
  });

  describe('clearScopes with serverList', () => {
    it('should clear all paths and uncheck all servers', () => {
      const host1 = createMockHostConfig({ id: 'svr1' });
      const host2 = createMockHostConfig({ id: 'svr2' });
      const conn1 = createMockConnection({ id: 'svr1', host: host1 });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1 }),
        createServerEntry({ id: 'svr2', hostConfig: host2 }),
      ]);
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/home', conn2 as any);

      panel.clearScopes();

      const sl = (panel as any).serverList as ServerSearchEntry[];
      expect(sl[0].checked).toBe(false);
      expect(sl[0].searchPaths).toHaveLength(0);
      expect(sl[1].checked).toBe(false);
      expect(sl[1].searchPaths).toHaveLength(0);
    });
  });

  describe('toggleServer', () => {
    it('should toggle server checked state', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      panel.toggleServer('svr1', true);
      expect((panel as any).serverList[0].checked).toBe(true);

      panel.toggleServer('svr1', false);
      expect((panel as any).serverList[0].checked).toBe(false);
    });

    it('should not toggle disabled server', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1', disabled: true }),
      ]);

      panel.toggleServer('svr1', true);
      expect((panel as any).serverList[0].checked).toBe(false);
    });
  });

  describe('redundancy detection', () => {
    it('should mark child path as redundant on same server', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/opt', conn as any);
      panel.addScope('/opt/inet/DB', conn as any);

      const paths = (panel as any).serverList[0].searchPaths as SearchPath[];
      expect(paths[0].redundantOf).toBeUndefined(); // /opt is parent
      expect(paths[1].redundantOf).toBe('/opt'); // /opt/inet/DB is child
    });

    it('should detect cross-user overlap (exact match)', () => {
      const host1 = createMockHostConfig({ id: 'svr:22:root', host: 'svr', username: 'root', name: 'svr' });
      const host2 = createMockHostConfig({ id: 'svr:22:tung', host: 'svr', username: 'tung', name: 'svr' });
      const conn1 = createMockConnection({ id: 'svr:22:root', host: host1 });
      const conn2 = createMockConnection({ id: 'svr:22:tung', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr:22:root', hostConfig: host1 }),
        createServerEntry({ id: 'svr:22:tung', hostConfig: host2 }),
      ]);
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/opt', conn2 as any);

      const paths2 = (panel as any).serverList[1].searchPaths as SearchPath[];
      expect(paths2[0].overlapWarning).toContain('root');
    });

    it('should detect cross-user overlap (parent/child)', () => {
      const host1 = createMockHostConfig({ id: 'svr:22:root', host: 'svr', username: 'root', name: 'svr' });
      const host2 = createMockHostConfig({ id: 'svr:22:tung', host: 'svr', username: 'tung', name: 'svr' });
      const conn1 = createMockConnection({ id: 'svr:22:root', host: host1 });
      const conn2 = createMockConnection({ id: 'svr:22:tung', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr:22:root', hostConfig: host1 }),
        createServerEntry({ id: 'svr:22:tung', hostConfig: host2 }),
      ]);
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/opt/docker', conn2 as any);

      const paths2 = (panel as any).serverList[1].searchPaths as SearchPath[];
      expect(paths2[0].overlapWarning).toContain('root');
    });

    it('should not warn for non-overlapping paths on different users', () => {
      const host1 = createMockHostConfig({ id: 'svr:22:root', host: 'svr', username: 'root', name: 'svr' });
      const host2 = createMockHostConfig({ id: 'svr:22:tung', host: 'svr', username: 'tung', name: 'svr' });
      const conn1 = createMockConnection({ id: 'svr:22:root', host: host1 });
      const conn2 = createMockConnection({ id: 'svr:22:tung', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr:22:root', hostConfig: host1 }),
        createServerEntry({ id: 'svr:22:tung', hostConfig: host2 }),
      ]);
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/var/log', conn2 as any);

      const paths2 = (panel as any).serverList[1].searchPaths as SearchPath[];
      expect(paths2[0].overlapWarning).toBeUndefined();
    });

    it('should mark child of root / as redundant', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/', conn as any);
      panel.addScope('/home/user', conn as any);

      const paths = (panel as any).serverList[0].searchPaths as SearchPath[];
      expect(paths[0].path).toBe('/');
      expect(paths[0].redundantOf).toBeUndefined(); // / is the parent
      expect(paths[1].path).toBe('/home/user');
      expect(paths[1].redundantOf).toBe('/'); // child of root
    });

    it('should mark deep child of root / as redundant', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/', conn as any);
      panel.addScope('/var/log/syslog/archive', conn as any);

      const paths = (panel as any).serverList[0].searchPaths as SearchPath[];
      expect(paths[1].redundantOf).toBe('/');
    });

    it('should detect cross-user overlap when one user has root /', () => {
      const host1 = createMockHostConfig({ id: 'svr:22:root', host: 'svr', username: 'root', name: 'svr' });
      const host2 = createMockHostConfig({ id: 'svr:22:tung', host: 'svr', username: 'tung', name: 'svr' });
      const conn1 = createMockConnection({ id: 'svr:22:root', host: host1 });
      const conn2 = createMockConnection({ id: 'svr:22:tung', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr:22:root', hostConfig: host1 }),
        createServerEntry({ id: 'svr:22:tung', hostConfig: host2 }),
      ]);
      panel.addScope('/', conn1 as any);
      panel.addScope('/var/log', conn2 as any);

      const paths2 = (panel as any).serverList[1].searchPaths as SearchPath[];
      expect(paths2[0].overlapWarning).toContain('root');
    });

    it('should auto-insert / when adding path to checked server with empty paths', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      // First check the server (no paths)
      panel.toggleServer('svr1', true);
      expect((panel as any).serverList[0].searchPaths).toHaveLength(0);

      // Now add a child path — should auto-insert /
      panel.addScope('/home/user', conn as any);

      const paths = (panel as any).serverList[0].searchPaths as SearchPath[];
      expect(paths).toHaveLength(2);
      expect(paths[0].path).toBe('/');
      expect(paths[1].path).toBe('/home/user');
      expect(paths[1].redundantOf).toBe('/');
    });

    it('should NOT auto-insert / when adding / explicitly to checked server', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.toggleServer('svr1', true);
      panel.addScope('/', conn as any);

      const paths = (panel as any).serverList[0].searchPaths as SearchPath[];
      expect(paths).toHaveLength(1);
      expect(paths[0].path).toBe('/');
    });
  });

  describe('sort order', () => {
    it('should default to checked sort order', () => {
      expect((panel as any).sortOrder).toBe('checked');
    });

    it('should sort checked servers first in checked mode', () => {
      const host1 = createMockHostConfig({ id: 'svr1', name: 'Bravo' });
      const host2 = createMockHostConfig({ id: 'svr2', name: 'Alpha' });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1 }),
        createServerEntry({ id: 'svr2', hostConfig: host2 }),
      ]);
      panel.addScope('/opt', conn2 as any); // Only svr2 has paths

      const sorted = (panel as any).getSortedServerList() as ServerSearchEntry[];
      expect(sorted[0].id).toBe('svr2'); // Alpha (checked with paths) first
      expect(sorted[1].id).toBe('svr1'); // Bravo (unchecked) second
    });

    it('should sort alphabetically in name mode', () => {
      const host1 = createMockHostConfig({ id: 'svr1', name: 'Bravo' });
      const host2 = createMockHostConfig({ id: 'svr2', name: 'Alpha' });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1 }),
        createServerEntry({ id: 'svr2', hostConfig: host2 }),
      ]);
      panel.addScope('/opt', conn2 as any);

      (panel as any).sortOrder = 'name';
      const sorted = (panel as any).getSortedServerList() as ServerSearchEntry[];
      expect(sorted[0].id).toBe('svr2'); // Alpha first
      expect(sorted[1].id).toBe('svr1'); // Bravo second
    });
  });

  describe('serverList-based performSearch', () => {
    const performSearchWithServerList = async (
      panelInst: SearchPanel,
      query: string,
      include = '',
      exclude = '',
      caseSensitive = false,
      regex = false,
      findFiles = false
    ) => {
      return (panelInst as any).performSearch(query, include, exclude, caseSensitive, regex, findFiles);
    };

    // Disable parallel search for basic server-list tests (tested separately in 'parallel search')
    beforeEach(() => {
      setMockConfig('sshLite.searchParallelProcesses', 1);
    });

    afterEach(() => {
      clearMockConfig();
    });

    it('should search checked servers with paths', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver((id) => id === 'svr1' ? conn as any : undefined);
      panel.addScope('/opt', conn as any);

      await performSearchWithServerList(panel, 'hello');

      expect(conn.searchFiles).toHaveBeenCalledWith('/opt', 'hello', expect.any(Object));
    });

    it('should skip redundant child paths', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver((id) => id === 'svr1' ? conn as any : undefined);
      panel.addScope('/opt', conn as any);
      panel.addScope('/opt/inet/DB', conn as any);

      await performSearchWithServerList(panel, 'test');

      // Only /opt should be searched (not /opt/inet/DB which is redundant)
      expect(conn.searchFiles).toHaveBeenCalledTimes(1);
      expect(conn.searchFiles).toHaveBeenCalledWith('/opt', 'test', expect.any(Object));
    });

    it('should pass findFiles mode to searchFiles', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver((id) => id === 'svr1' ? conn as any : undefined);
      panel.addScope('/opt', conn as any);

      await performSearchWithServerList(panel, 'test.ts', '', '', false, false, true);

      expect(conn.searchFiles).toHaveBeenCalledWith(
        '/opt',
        'test.ts',
        expect.objectContaining({ searchContent: false })
      );
    });

    it('should auto-connect and search disconnected servers', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const cred = createMockCredential();
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/found.ts', line: 1, match: 'hello' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: false, credential: cred }),
      ]);

      // Add path and check server
      panel.addScope('/opt', conn as any);

      // Set auto-connect callback
      panel.setAutoConnectCallback(async () => conn as any);

      // Set connection resolver to return connection after auto-connect
      panel.setConnectionResolver((id) => id === 'svr1' ? conn as any : undefined);

      await performSearchWithServerList(panel, 'hello');

      expect(conn.searchFiles).toHaveBeenCalled();
    });

    it('should auto-disconnect servers with no results', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const cred = createMockCredential();
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]); // zero results

      const disconnectCallback = jest.fn().mockResolvedValue(undefined);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: false, credential: cred }),
      ]);
      panel.addScope('/opt', conn as any);
      panel.setAutoConnectCallback(async () => conn as any);
      panel.setAutoDisconnectCallback(disconnectCallback);
      // Connection resolver returns undefined (server not connected yet)
      // This forces the auto-connect path
      panel.setConnectionResolver(() => undefined);

      await performSearchWithServerList(panel, 'noresults');

      // Should have auto-disconnected since zero results
      expect(disconnectCallback).toHaveBeenCalledWith('svr1');
    });

    it('should NOT auto-disconnect servers with results', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const cred = createMockCredential();
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/found.ts', line: 1, match: 'test' },
      ]);

      const disconnectCallback = jest.fn().mockResolvedValue(undefined);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: false, credential: cred }),
      ]);
      panel.addScope('/opt', conn as any);
      panel.setAutoConnectCallback(async () => conn as any);
      panel.setAutoDisconnectCallback(disconnectCallback);
      // Connection resolver returns undefined (forces auto-connect path)
      panel.setConnectionResolver(() => undefined);

      await performSearchWithServerList(panel, 'test');

      // Should NOT disconnect because server had results
      expect(disconnectCallback).not.toHaveBeenCalled();
    });
  });

  describe('hasScopes with serverList', () => {
    it('should return true when server is checked with paths', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/opt', conn as any);

      expect(panel.hasScopes()).toBe(true);
    });

    it('should return true when server is checked without explicit paths (defaults to /)', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1', checked: true }),
      ]);

      // Checked servers count as having scopes (default to / search)
      expect(panel.hasScopes()).toBe(true);
    });

    it('should return false when no servers are checked', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1', checked: false }),
      ]);

      expect(panel.hasScopes()).toBe(false);
    });
  });

  describe('updateServerConnection', () => {
    it('should update connection state', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1', connected: false }),
      ]);

      panel.updateServerConnection('svr1', true);

      expect((panel as any).serverList[0].connected).toBe(true);
    });

    it('should clear error state when connected', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1', connected: false, status: 'failed', error: 'Auth failed' }),
      ]);

      panel.updateServerConnection('svr1', true);

      expect((panel as any).serverList[0].status).toBeUndefined();
      expect((panel as any).serverList[0].error).toBeUndefined();
    });
  });

  describe('callback setters', () => {
    it('should store autoConnectCallback', () => {
      const cb = jest.fn();
      panel.setAutoConnectCallback(cb);
      expect((panel as any).autoConnectCallback).toBe(cb);
    });

    it('should store autoDisconnectCallback', () => {
      const cb = jest.fn();
      panel.setAutoDisconnectCallback(cb);
      expect((panel as any).autoDisconnectCallback).toBe(cb);
    });
  });

  describe('progressive search results (searchBatch)', () => {
    const performSearchWithServerList = async (
      panelInst: SearchPanel,
      query: string,
      include = '',
      exclude = '',
      caseSensitive = false,
      regex = false,
      findFiles = false
    ) => {
      return (panelInst as any).performSearch(query, include, exclude, caseSensitive, regex, findFiles);
    };

    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    beforeEach(() => {
      // Disable parallel search for progressive results tests (test separately)
      setMockConfig('sshLite.searchParallelProcesses', 1);
    });

    afterEach(() => {
      clearMockConfig();
    });

    it('should send searchBatch messages per server', async () => {
      const host1 = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const host2 = createMockHostConfig({ id: 'svr2', name: 'Server2' });
      const conn1 = createMockConnection({ id: 'svr1', host: host1 });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });
      (conn1.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/a.ts', line: 1, match: 'hello' },
      ]);
      (conn2.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/b.ts', line: 2, match: 'hello' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1, connected: true }),
        createServerEntry({ id: 'svr2', hostConfig: host2, connected: true }),
      ]);
      panel.setConnectionResolver((id) => {
        if (id === 'svr1') return conn1 as any;
        if (id === 'svr2') return conn2 as any;
        return undefined;
      });
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/var', conn2 as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'hello');

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');
      expect(batchMessages.length).toBe(2);
    });

    it('should set done: true only on the last batch', async () => {
      const host1 = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const host2 = createMockHostConfig({ id: 'svr2', name: 'Server2' });
      const conn1 = createMockConnection({ id: 'svr1', host: host1 });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });
      (conn1.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/a.ts', line: 1, match: 'test' },
      ]);
      (conn2.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/b.ts', line: 2, match: 'test' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1, connected: true }),
        createServerEntry({ id: 'svr2', hostConfig: host2, connected: true }),
      ]);
      panel.setConnectionResolver((id) => {
        if (id === 'svr1') return conn1 as any;
        if (id === 'svr2') return conn2 as any;
        return undefined;
      });
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/var', conn2 as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');

      // At least one batch should have done: false, and the last should have done: true
      const doneMessages = batchMessages.filter((call: any[]) => call[0].done === true);
      const notDoneMessages = batchMessages.filter((call: any[]) => call[0].done === false);
      expect(doneMessages.length).toBe(1);
      expect(notDoneMessages.length).toBe(1);
    });

    it('should deduplicate results across batches via globalSeen', async () => {
      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      // Same result returned by search — both paths produce duplicate
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/same.ts', line: 10, match: 'dup' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);
      panel.addScope('/var', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'dup');

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');

      // Both paths are on same server — should get 2 batch messages
      expect(batchMessages.length).toBe(2);

      // But total unique results should be 1 (deduplicated)
      const lastBatch = batchMessages[batchMessages.length - 1][0];
      expect(lastBatch.totalResults).toBe(1);
    });

    it('should send searching message with scopeServers', async () => {
      const host = createMockHostConfig({ id: 'svr1', name: 'Server1', username: 'root' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      const searchingMsg = postMessageSpy.mock.calls
        .find((call: any[]) => call[0].type === 'searching');
      expect(searchingMsg).toBeDefined();
      expect(searchingMsg![0].scopeServers).toBeDefined();
      expect(searchingMsg![0].scopeServers[0].id).toBe('svr1');
    });

    it('should include completedCount and totalCount in each batch', async () => {
      const host1 = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const host2 = createMockHostConfig({ id: 'svr2', name: 'Server2' });
      const conn1 = createMockConnection({ id: 'svr1', host: host1 });
      const conn2 = createMockConnection({ id: 'svr2', host: host2 });
      (conn1.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/a.ts', line: 1, match: 'x' },
      ]);
      (conn2.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/b.ts', line: 2, match: 'x' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host1, connected: true }),
        createServerEntry({ id: 'svr2', hostConfig: host2, connected: true }),
      ]);
      panel.setConnectionResolver((id) => {
        if (id === 'svr1') return conn1 as any;
        if (id === 'svr2') return conn2 as any;
        return undefined;
      });
      panel.addScope('/opt', conn1 as any);
      panel.addScope('/var', conn2 as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'x');

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');

      // All batches should have totalCount = 2
      for (const msg of batchMessages) {
        expect(msg[0].totalCount).toBe(2);
      }

      // Last batch: completedCount should equal totalCount
      const lastBatch = batchMessages[batchMessages.length - 1][0];
      expect(lastBatch.completedCount).toBe(lastBatch.totalCount);
    });

    it('should send searchBatch with empty results on failed search', async () => {
      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockRejectedValue(new Error('Connection lost'));

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');
      expect(batchMessages.length).toBe(1);
      expect(batchMessages[0][0].results).toEqual([]);
      expect(batchMessages[0][0].done).toBe(true);
    });
  });

  describe('parallel search', () => {
    const performSearchWithServerList = async (
      panelInst: SearchPanel,
      query: string,
      include = '',
      exclude = '',
      caseSensitive = false,
      regex = false,
      findFiles = false
    ) => {
      return (panelInst as any).performSearch(query, include, exclude, caseSensitive, regex, findFiles);
    };

    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    afterEach(() => {
      clearMockConfig();
    });

    it('should use listEntries worker pool when parallelProcesses > 1', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 4);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.listEntries as jest.Mock).mockResolvedValue({
        files: ['/opt/a.ts', '/opt/b.ts'],
        dirs: ['/opt/sub1'],
      });
      // First call for /opt files, second for /opt/sub1 (empty)
      (conn.listEntries as jest.Mock)
        .mockResolvedValueOnce({ files: ['/opt/a.ts', '/opt/b.ts'], dirs: ['/opt/sub1'] })
        .mockResolvedValueOnce({ files: [], dirs: [] });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      expect(conn.listEntries).toHaveBeenCalledWith('/opt', undefined);
    });

    it('should NOT use worker pool when parallelProcesses = 1', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 1);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      expect(conn.listEntries).not.toHaveBeenCalled();
    });

    it('should call searchFiles with file path arrays from listEntries', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.listEntries as jest.Mock).mockResolvedValue({
        files: ['/opt/f1.ts', '/opt/f2.ts', '/opt/f3.ts'],
        dirs: [],
      });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      // searchFiles should be called with array of file paths (not directory paths)
      expect(conn.searchFiles).toHaveBeenCalledWith(
        ['/opt/f1.ts', '/opt/f2.ts', '/opt/f3.ts'],
        'test',
        expect.any(Object)
      );
    });

    it('should traverse subdirectories discovered by listEntries', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.listEntries as jest.Mock)
        .mockResolvedValueOnce({ files: ['/opt/root.ts'], dirs: ['/opt/sub'] })
        .mockResolvedValueOnce({ files: ['/opt/sub/deep.ts'], dirs: [] });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      // Should have listed both /opt and /opt/sub
      expect(conn.listEntries).toHaveBeenCalledWith('/opt', undefined);
      expect(conn.listEntries).toHaveBeenCalledWith('/opt/sub', undefined);

      // Should have searched files from both levels
      expect(conn.searchFiles).toHaveBeenCalledTimes(2);
    });

    it('should fall through to single search when listEntries fails', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 4);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.listEntries as jest.Mock).mockRejectedValue(new Error('Permission denied'));
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await performSearchWithServerList(panel, 'test');

      // Should fall through to recursive grep on the dir (fallback)
      expect(conn.searchFiles).toHaveBeenCalledTimes(1);
      expect(conn.searchFiles).toHaveBeenCalledWith('/opt', 'test', expect.any(Object));
    });

    it('should send progressive searchBatch messages', async () => {
      setMockConfig('sshLite.searchParallelProcesses', 2);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.listEntries as jest.Mock).mockResolvedValue({
        files: ['/opt/a.ts', '/opt/b.ts'],
        dirs: [],
      });
      (conn.searchFiles as jest.Mock)
        .mockResolvedValueOnce([{ path: '/opt/a.ts', line: 1, match: 'x' }, { path: '/opt/b.ts', line: 2, match: 'x' }]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearchWithServerList(panel, 'x');

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');

      // Should have at least 2 batches: 1 for dir listing (progress), 1 for file search
      expect(batchMessages.length).toBeGreaterThanOrEqual(2);
      // Last one should be done
      expect(batchMessages[batchMessages.length - 1][0].done).toBe(true);
      // Total results should include search results
      expect(batchMessages[batchMessages.length - 1][0].totalResults).toBe(2);
    });
  });

  describe('backward compatibility (legacy searchScopes path)', () => {
    const performSearch = async (
      panelInst: SearchPanel,
      query: string,
      include = '',
      exclude = '',
      caseSensitive = false,
      regex = false,
      findFiles = false
    ) => {
      return (panelInst as any).performSearch(query, include, exclude, caseSensitive, regex, findFiles);
    };

    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    it('should use legacy path when no serverList is set', async () => {
      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/found.ts', line: 5, match: 'hello' },
      ]);

      // Only add scope, no setServerList — forces legacy path
      panel.addScope('/home', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearch(panel, 'hello');

      // Legacy path sends 'results' message (not searchBatch)
      const resultsMsg = postMessageSpy.mock.calls
        .find((call: any[]) => call[0].type === 'results');
      expect(resultsMsg).toBeDefined();
      expect(resultsMsg![0].results).toHaveLength(1);

      // Should NOT send searchBatch (that's the new serverList path)
      const batchMsg = postMessageSpy.mock.calls
        .find((call: any[]) => call[0].type === 'searchBatch');
      expect(batchMsg).toBeUndefined();
    });

    it('should use serverList path when servers are checked', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/found.ts', line: 5, match: 'hello' },
      ]);

      setMockConfig('sshLite.searchParallelProcesses', 1);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/home', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await performSearch(panel, 'hello');

      // ServerList path sends searchBatch messages (not legacy 'results')
      const batchMsg = postMessageSpy.mock.calls
        .find((call: any[]) => call[0].type === 'searchBatch');
      expect(batchMsg).toBeDefined();

      clearMockConfig();
    });

    it('should still call searchFiles with single string path in legacy mode', async () => {
      const conn = createMockConnection();
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.addScope('/var/log', conn as any);

      setupMockPanel(panel);

      await performSearch(panel, 'test');

      // Legacy path passes single string path (not array)
      expect(conn.searchFiles).toHaveBeenCalledWith(
        '/var/log',
        'test',
        expect.any(Object)
      );
    });
  });

  describe('isChildPath', () => {
    it('should return true for child of root /', () => {
      expect((SearchPanel as any).isChildPath('/home', '/')).toBe(true);
    });

    it('should return false for root compared to root', () => {
      expect((SearchPanel as any).isChildPath('/', '/')).toBe(false);
    });

    it('should return true for child of non-root path', () => {
      expect((SearchPanel as any).isChildPath('/opt/inet/DB', '/opt')).toBe(true);
    });

    it('should return false for non-child path', () => {
      expect((SearchPanel as any).isChildPath('/var/log', '/opt')).toBe(false);
    });

    it('should return false for partial name match', () => {
      // /opt-backup is NOT a child of /opt
      expect((SearchPanel as any).isChildPath('/opt-backup', '/opt')).toBe(false);
    });
  });

  // ===== Change 1: Per-Server Max Search Processes =====

  describe('setServerMaxProcesses', () => {
    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    it('should set per-server override clamped to min 1', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 0 });

      expect((panel as any).serverList[0].maxSearchProcesses).toBe(1);
    });

    it('should set per-server override clamped to max 50', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 100 });

      expect((panel as any).serverList[0].maxSearchProcesses).toBe(50);
    });

    it('should set per-server override within valid range', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 15 });

      expect((panel as any).serverList[0].maxSearchProcesses).toBe(15);
    });

    it('should clear per-server override when value is null', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      // First set it
      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 25 });
      expect((panel as any).serverList[0].maxSearchProcesses).toBe(25);

      // Then clear it
      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: null });
      expect((panel as any).serverList[0].maxSearchProcesses).toBeUndefined();
    });

    it('should persist override to globalState', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 30 });

      expect(mockCtx.globalState.update).toHaveBeenCalledWith(
        'sshLite.serverSearchSettings',
        expect.objectContaining({ svr1: { maxSearchProcesses: 30 } })
      );
    });

    it('should delete persisted override when value is null', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({ svr1: { maxSearchProcesses: 30 } });
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: null });

      // Settings object should not contain svr1 anymore
      const updateCall = (mockCtx.globalState.update as jest.Mock).mock.calls.find(
        (c: any[]) => c[0] === 'sshLite.serverSearchSettings'
      );
      expect(updateCall).toBeDefined();
      expect(updateCall![1]).not.toHaveProperty('svr1');
    });

    it('should call sendState() after setting override', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      const postMessageSpy = setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 10 });

      // sendState() posts a 'state' message to the webview
      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
    });
  });

  describe('sendState includes maxSearchProcesses', () => {
    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    afterEach(() => {
      clearMockConfig();
    });

    it('should include maxSearchProcesses per server in state', () => {
      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      // Set override directly
      (panel as any).serverList[0].maxSearchProcesses = 25;

      const postMessageSpy = setupMockPanel(panel);

      (panel as any).sendState();

      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
      expect(stateMsg![0].serverList[0].maxSearchProcesses).toBe(25);
    });

    it('should include globalMaxSearchProcesses in state', () => {
      setMockConfig('sshLite.searchParallelProcesses', 12);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      const postMessageSpy = setupMockPanel(panel);

      (panel as any).sendState();

      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
      expect(stateMsg![0].globalMaxSearchProcesses).toBe(12);
    });

    it('should default globalMaxSearchProcesses to 5 when not configured', () => {
      // No config set — should default to 5
      const postMessageSpy = setupMockPanel(panel);

      (panel as any).sendState();

      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
      expect(stateMsg![0].globalMaxSearchProcesses).toBe(5);
    });
  });

  describe('worker pool uses per-server override', () => {
    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    afterEach(() => {
      clearMockConfig();
    });

    it('should use per-server maxSearchProcesses instead of global setting', async () => {
      // Global setting is 4, but server override is 10
      setMockConfig('sshLite.searchParallelProcesses', 4);

      const host = createMockHostConfig({ id: 'svr1', name: 'Server1' });
      const conn = createMockConnection({ id: 'svr1', host });
      // Worker pool uses listEntries when parallelProcesses > 1
      (conn.listEntries as jest.Mock)
        .mockResolvedValueOnce({ files: ['/opt/a.ts'], dirs: [] });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      // Set per-server override to 10
      (panel as any).serverList[0].maxSearchProcesses = 10;

      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await (panel as any).performSearch('test', '', '', false, false, false);

      // The search should succeed (verifies the per-server override path is used).
      // We verify that listEntries was called (worker pool was activated because parallelProcesses > 1),
      // and the search completed.
      expect(conn.listEntries).toHaveBeenCalled();
      expect(conn.searchFiles).toHaveBeenCalled();
    });
  });

  // ===== Change 2: Cancel/Re-Search Bug Fix (searchId) =====

  describe('currentSearchId', () => {
    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    beforeEach(() => {
      setMockConfig('sshLite.searchParallelProcesses', 1);
    });

    afterEach(() => {
      clearMockConfig();
    });

    it('should increment currentSearchId on each performSearch', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      const id0 = (panel as any).currentSearchId;

      await (panel as any).performSearch('first', '', '', false, false, false);
      const id1 = (panel as any).currentSearchId;

      await (panel as any).performSearch('second', '', '', false, false, false);
      const id2 = (panel as any).currentSearchId;

      expect(id1).toBe(id0 + 1);
      expect(id2).toBe(id0 + 2);
    });

    it('should track activity IDs per search in activeSearches map', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      setupMockPanel(panel);

      await (panel as any).performSearch('test', '', '', false, false, false);

      // After search completes, the search entry is cleaned up from activeSearches
      // (search is done — entry removed in finally block)
      expect((panel as any).activeSearches.size).toBe(0);
    });

    it('should include searchId in searching message', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await (panel as any).performSearch('test', '', '', false, false, false);

      const searchingMsg = postMessageSpy.mock.calls.find(
        (call: any[]) => call[0].type === 'searching'
      );
      expect(searchingMsg).toBeDefined();
      expect(searchingMsg![0].searchId).toBeDefined();
      expect(typeof searchingMsg![0].searchId).toBe('number');
    });

    it('should include searchId in searchBatch messages', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/a.ts', line: 1, match: 'x' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      await (panel as any).performSearch('x', '', '', false, false, false);

      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');
      expect(batchMessages.length).toBeGreaterThan(0);

      for (const msg of batchMessages) {
        expect(msg[0].searchId).toBeDefined();
        expect(msg[0].searchId).toBe((panel as any).currentSearchId);
      }
    });
  });

  describe('stale searchBatch discarding (webview side)', () => {
    // This tests the pattern: stale messages are discarded when searchId doesn't match.
    // We verify that the backend sends searchId in every batch, so the webview can filter.
    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    beforeEach(() => {
      setMockConfig('sshLite.searchParallelProcesses', 1);
    });

    afterEach(() => {
      clearMockConfig();
    });

    it('should not post searchBatch when searchId is stale (search was superseded)', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      let resolveSearch: (value: any[]) => void;
      const searchPromise = new Promise<any[]>((resolve) => {
        resolveSearch = resolve;
      });
      (conn.searchFiles as jest.Mock).mockReturnValue(searchPromise);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      // Start first search (it will block on searchPromise)
      const search1 = (panel as any).performSearch('first', '', '', false, false, false);
      const firstSearchId = (panel as any).currentSearchId;

      // Start second search (this supersedes the first, incrementing currentSearchId)
      const freshConn = createMockConnection({ id: 'svr1', host });
      (freshConn.searchFiles as jest.Mock).mockResolvedValue([]);
      panel.setConnectionResolver(() => freshConn as any);

      const search2 = (panel as any).performSearch('second', '', '', false, false, false);

      // Resolve the first search's pending promise after second search started
      resolveSearch!([{ path: '/stale.ts', line: 1, match: 'first' }]);

      await search1;
      await search2;

      // The first search's results should NOT produce a searchBatch with the stale searchId
      // because currentSearchId has been incremented
      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');

      const staleMessages = batchMessages.filter(
        (call: any[]) => call[0].searchId === firstSearchId
      );
      // The stale search should not have posted any batches because
      // the searchId check (searchId !== this.currentSearchId) prevents it
      expect(staleMessages.length).toBe(0);
    });
  });

  describe('cancel then re-search integration', () => {
    function setupMockPanel(panelInst: SearchPanel): jest.Mock {
      const postMessageSpy = jest.fn();
      (panelInst as any).panel = {
        webview: { postMessage: postMessageSpy },
      };
      return postMessageSpy;
    }

    beforeEach(() => {
      setMockConfig('sshLite.searchParallelProcesses', 1);
    });

    afterEach(() => {
      clearMockConfig();
    });

    it('should cancel old search activities and new search works independently', async () => {
      const { ActivityService } = require('../services/ActivityService');
      const activityService = ActivityService.getInstance();
      activityService.cancelActivity.mockClear();
      activityService.startActivity.mockClear();

      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/result.ts', line: 1, match: 'test' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);

      const postMessageSpy = setupMockPanel(panel);

      // First search completes (awaited)
      await (panel as any).performSearch('first', '', '', false, false, false);

      // After completion, activeSearches is cleaned up
      expect((panel as any).activeSearches.size).toBe(0);

      // Second search — should work independently
      activityService.startActivity.mockClear();
      (conn.searchFiles as jest.Mock).mockResolvedValue([
        { path: '/new-result.ts', line: 5, match: 'second' },
      ]);

      await (panel as any).performSearch('second', '', '', false, false, false);

      // New search produced results
      const batchMessages = postMessageSpy.mock.calls
        .filter((call: any[]) => call[0].type === 'searchBatch');
      const lastBatch = batchMessages[batchMessages.length - 1];
      expect(lastBatch).toBeDefined();
      expect(lastBatch[0].done).toBe(true);
      expect(lastBatch[0].totalResults).toBeGreaterThan(0);
    });
  });


  describe('correct and complete searches', () => {
    const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

    /** A server with a folder tree; the fake answers like the real listEntries/searchFiles. */
    function setup(id: string, tree: Record<string, { files?: string[]; dirs?: string[]; missing?: string[]; unreadable?: string[] }> = {}, entry: Partial<ServerSearchEntry> = {}) {
      const host = createMockHostConfig({ id, name: id });
      const conn = createMockConnection({ id, host });
      (conn as any).listEntries = jest.fn(async (p: string) => ({ files: [], dirs: [], ...tree[p] }));
      (conn as any).resolveHomePath = jest.fn().mockResolvedValue('/home/me');
      (conn.searchFiles as jest.Mock).mockImplementation(async (paths: string | string[]) =>
        (Array.isArray(paths) ? paths : [paths]).map((path) => ({ path, line: 1, match: 'x' })));
      return { conn, entry: createServerEntry({ id, hostConfig: host, connected: true, checked: true, ...entry }) };
    }
    function mockPanel(): any[] {
      const messages: any[] = [];
      (panel as any).panel = { webview: { postMessage: (m: any) => { messages.push(m); } }, reveal: jest.fn() };
      return messages;
    }
    const run = (query = 'x', o: any = {}) => (panel as any).performSearch(
      query, o.include ?? '', o.exclude ?? '', false, !!o.regex, !!o.find, false, !!o.useIndex) as Promise<void>;
    const of = (messages: any[], type: string) => messages.filter((m) => m.type === type);
    const rows = (messages: any[]) => of(messages, 'searchBatch').flatMap((m) => m.results.map((r: any) => r.path)).sort();

    beforeEach(() => {
      setMockConfig('sshLite.searchParallelProcesses', 2);
      setMockConfig('sshLite.searchMaxResults', 2000);
    });
    afterEach(() => {
      panel.cancelSearch();
      clearMockConfig();
    });

    describe('starting workers ends when there is nothing left for them', () => {
      const tree = { '/w': { files: ['/w/a.ts'], dirs: ['/w/one', '/w/two', '/w/three'] } };

      it('after the regular expression was refused while folders were being listed', async () => {
        const a = setup('pool', { ...tree, '/w/one': { files: ['/w/one/b'], dirs: ['/w/one/x', '/w/one/y'] } }, { searchPaths: [{ path: '/w' }], maxSearchProcesses: 6 });
        const list = (a.conn as any).listEntries;
        (a.conn as any).listEntries = jest.fn(async (p: string) => { if (p !== '/w') await tick(30); return list(p); });
        (a.conn.searchFiles as jest.Mock).mockRejectedValue(new Error('This regular expression cannot be used: Unmatched ( or \\('));
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run('x(', { regex: true });
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ done: true });
      });

      it('after more workers were set during the last files', async () => {
        const a = setup('pool', { '/w': { files: ['/w/a.ts'] } }, { searchPaths: [{ path: '/w' }] });
        const finish: Array<() => void> = [];
        (a.conn.searchFiles as jest.Mock).mockImplementation(() => new Promise((r) => finish.push(() => r([{ path: '/w/a.ts', line: 1, match: 'x' }]))));
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        const search = run();
        while (finish.length === 0) await tick(5);
        (panel as any).extensionContext = undefined;
        await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'pool', value: 6 });
        finish.forEach((f) => f());
        await search;
        expect(rows(messages)).toEqual(['/w/a.ts']);
      });
    });

    describe('on a Windows server', () => {
      const windows = (searchPath: string) => {
        const a = setup('win', {}, { searchPaths: [{ path: searchPath }] });
        Object.assign(a.conn, { isWindowsServer: true, resolveHomePath: jest.fn().mockResolvedValue('/C:/Users/me'), searchIndexed: jest.fn().mockResolvedValue(null) });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        return { conn: a.conn, messages };
      };

      it.each([
        ['C:\\x', '/C:/x'], ['C:/x', '/C:/x'], ['/C:/x', '/C:/x'], ['C:\\x y\\', '/C:/x y'], ['D:', '/D:'], ['D:\\', '/D:'], ['/', '/'],
        ['~', '/C:/Users/me'], ['~\\src', '/C:/Users/me/src'], ['src\\lib', '/C:/Users/me/src/lib'],
      ])('searches %s with one command', async (typed, folder) => {
        const { conn, messages } = windows(typed);
        await run('x', { include: '*.ts' });
        expect((conn as any).listEntries).not.toHaveBeenCalled();
        expect((conn.searchFiles as jest.Mock).mock.calls).toEqual([[folder, 'x', expect.objectContaining({ filePattern: '*.ts', excludePattern: expect.not.stringContaining('/proc') })]]);
        expect(of(messages, 'searchBatch')).toEqual([expect.objectContaining({ done: true, completedCount: 1, totalCount: 1, totalResults: 1 })]);
        expect(of(messages, 'searchNotice')).toEqual([]);
      });

      it('leaves such a path alone on other servers', async () => {
        const { conn } = windows('C:\\x');
        Object.assign(conn, { isWindowsServer: false, resolveHomePath: jest.fn().mockResolvedValue('/home/me') });
        await run();
        expect((conn as any).listEntries).toHaveBeenCalledWith('/home/me/C:\\x', undefined);
      });

      it('searches live when an index is asked for and there is none', async () => {
        const { conn } = windows('C:\\x');
        await run('x', { find: true, useIndex: true });
        expect(conn.searchFiles).toHaveBeenCalledWith('/C:/x', 'x', expect.objectContaining({ searchContent: false }));
      });
    });

    it('"increase limit" accepts 0 for no limit, and nothing below it', async () => {
      (window.showInputBox as jest.Mock).mockResolvedValue(undefined);
      await (panel as any).increaseSearchLimit();
      const { validateInput, prompt } = (window.showInputBox as jest.Mock).mock.calls.pop()[0];
      expect(prompt).toContain('0 = no limit');
      expect(['0', '5000', '-1', 'x'].map((v) => !validateInput(v))).toEqual([true, true, false, false]);
    });

    describe('include and exclude with several workers', () => {
      const tree = {
        '/w': { files: ['/w/a.ts', '/w/b.log', '/w/c.js'], dirs: ['/w/src', '/w/dist', '/w/pkg'] },
        '/w/src': { files: ['/w/src/d.ts'], dirs: ['/w/src/gen'] },
        '/w/src/gen': { files: ['/w/src/gen/e.ts'] },
        '/w/dist': { files: ['/w/dist/f.ts'] },
        '/w/pkg': { files: ['/w/pkg/g.js'], dirs: ['/w/pkg/dist'] },
        '/w/pkg/dist': { files: ['/w/pkg/dist/h.ts'] },
      };
      it.each([
        ['', 'dist', ['/w/a.ts', '/w/b.log', '/w/c.js', '/w/pkg/g.js', '/w/src/d.ts', '/w/src/gen/e.ts']],
        ['', 'src/gen/**, **/dist', ['/w/a.ts', '/w/b.log', '/w/c.js', '/w/pkg/g.js', '/w/src/d.ts']],
        ['', '*.{ts,js}', ['/w/b.log']],
        ['src/**', '', ['/w/src/d.ts', '/w/src/gen/e.ts']],
        ['*.{js,log}', '', ['/w/b.log', '/w/c.js', '/w/pkg/g.js']],
        ['*.ts, *.log', 'pkg, dist', ['/w/a.ts', '/w/b.log', '/w/src/d.ts', '/w/src/gen/e.ts']],
      ])('include "%s" exclude "%s"', async (include, exclude, expected) => {
        const a = setup('pool', tree, { searchPaths: [{ path: '/w' }] });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run('x', { include, exclude });
        expect(rows(messages)).toEqual(expected);
      });

      it('tells the connection that a batch is a list of files', async () => {
        const a = setup('pool', tree, { searchPaths: [{ path: '/w' }] });
        mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run();
        const calls = (a.conn.searchFiles as jest.Mock).mock.calls;
        expect(calls.length).toBeGreaterThan(0);
        for (const [, , options] of calls) expect(options).toMatchObject({ fileList: true });
      });

      it('does not even list an excluded folder', async () => {
        const a = setup('pool', tree, { searchPaths: [{ path: '/w' }] });
        mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run('x', { exclude: 'dist' });
        expect((a.conn as any).listEntries.mock.calls.map((c: any[]) => c[0])).not.toContain('/w/dist');
      });
    });

    it('starts at / without /proc, /sys and /dev, and says so', async () => {
      const a = setup('root', { '/': { files: [], dirs: ['/etc', '/proc', '/sys', '/dev'] }, '/etc': { files: ['/etc/hosts'] } });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      expect((a.conn as any).listEntries.mock.calls.map((c: any[]) => c[0])).toEqual(['/', '/etc']);
      expect(of(messages, 'searchNotice')[0].notices.join('\n')).toMatch(/root.*\/proc, \/sys and \/dev/);

      setMockConfig('sshLite.searchParallelProcesses', 1);
      await run();
      expect((a.conn.searchFiles as jest.Mock).mock.calls.pop()![2].excludePattern).toMatch(/,\/proc,\/sys,\/dev$/);
    });

    it('searches /proc when the user picked it, also next to /', async () => {
      const a = setup('root', { '/proc': { files: ['/proc/version'] } }, { searchPaths: [{ path: '/' }, { path: '/proc' }] });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      expect(rows(messages)).toEqual(['/proc/version']);
    });

    it('expands ~ and ~/folder to the home folder', async () => {
      const a = setup('home', { '/home/me/app': { files: ['/home/me/app/a.ts'] } }, { searchPaths: [{ path: '~/app' }] });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      expect(rows(messages)).toEqual(['/home/me/app/a.ts']);
      setMockConfig('sshLite.searchParallelProcesses', 1);
      a.entry.searchPaths = [{ path: '~' }];
      await run();
      expect((a.conn.searchFiles as jest.Mock).mock.calls.pop()![0]).toBe('/home/me');
    });

    it('names missing and unreadable folders per server in one short line each', async () => {
      const a = setup('web', {
        '/ok': { files: ['/ok/a'], dirs: ['/ok/secret', '/ok/gone'] },
        '/ok/secret': { unreadable: ['/ok/secret'] }, '/ok/gone': { missing: ['/ok/gone'] }, '/nope': { missing: ['/nope'] },
      }, { searchPaths: [{ path: '/ok' }, { path: '/nope' }] });
      (a.conn.searchFiles as jest.Mock).mockImplementation(async (paths: string[], _q: string, o: any) => {
        o.onSkipped?.({ missing: [], unreadable: ['/ok/a'] });
        return [];
      });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      const notices = of(messages, 'searchNotice');
      expect(notices).toHaveLength(1);
      expect(notices[0].searchId).toBe((panel as any).currentSearchId);
      expect(notices[0].notices).toEqual([
        'web (testuser): folder not found: /nope',
        'web (testuser): no permission to read 2 files or folders, for example /ok/a',
      ]);
    });

    it('reports what a folder list could not read, but not what is excluded', async () => {
      const a = setup('web', { '/ok': { files: ['/ok/a'], unreadable: ['/ok/sub', '/ok/dist'] } }, { searchPaths: [{ path: '/ok' }] });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run('x', { exclude: 'dist' });
      expect(of(messages, 'searchNotice')[0].notices).toEqual(['web (testuser): no permission to read /ok/sub']);
    });

    it('searches a folder that cannot be listed as a whole, with the patterns of the start folder', async () => {
      const a = setup('fb', { '/': { files: [], dirs: ['/srv'] } });
      const list = (a.conn as any).listEntries;
      (a.conn as any).listEntries = jest.fn(async (p: string) => { if (p === '/srv') throw new Error('cut short'); return list(p); });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run('x', { include: 'srv/src/*.txt', exclude: './srv/aaa' });
      const [path, , options] = (a.conn.searchFiles as jest.Mock).mock.calls[0];
      expect(path).toBe('/srv');
      expect(options).toMatchObject({ patternRoot: '/', filePattern: 'srv/src/*.txt', excludePattern: expect.stringMatching(/\.\/srv\/aaa,\/proc,\/sys,\/dev$/) });
      expect(rows(messages)).toEqual(['/srv']); // the server applied the patterns, before the limit
    });

    it('measures a batch of files by the bytes of the command, quotes included', async () => {
      const files = Array.from({ length: 1500 }, (_, i) => `/q/'a'${i}\u00e9`);
      const a = setup('q', { '/q': { files } }, { searchPaths: [{ path: '/q' }] });
      mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      const batches = (a.conn.searchFiles as jest.Mock).mock.calls.map((c) => c[0] as string[]);
      expect(batches.flat().sort()).toEqual([...files].sort());
      for (const searchPaths of batches) {
        const { command } = buildContentSearchCommand({
          pattern: 'x', searchPaths, caseSensitive: false, regex: false, wholeWord: false, filePattern: '', excludePattern: '', maxResults: 0, fileList: true,
        }, LEGACY_TOOLS);
        expect(Buffer.byteLength(shCommand(command))).toBeLessThan(34_000);
      }
      expect(batches.length).toBeLessThan(6); // and not many small ones
    });

    it('says that results can be missing when a tool was stopped halfway', async () => {
      const a = setup('web', { '/ok': { files: ['/ok/a'], dirs: [] } }, { searchPaths: [{ path: '/ok' }] });
      (a.conn.searchFiles as jest.Mock).mockImplementation(async (_paths: string[], _q: string, o: any) => {
        o.onSkipped?.({ missing: [], unreadable: [], failed: 'grep: terminated by signal 9' });
        return [{ path: '/ok/a', line: 1, match: 'x' }];
      });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      expect(rows(messages)).toEqual(['/ok/a']);
      expect(of(messages, 'searchNotice')[0].notices).toEqual([
        'web (testuser): the search was cut short, so results can be missing: grep: terminated by signal 9',
      ]);
    });

    describe('a final status is always sent', () => {
      it('when the result limit stops the search', async () => {
        setMockConfig('sshLite.searchMaxResults', 2);
        const a = setup('lim', { '/': { files: ['/1', '/2', '/3'], dirs: ['/a', '/b'] } });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run();
        const batches = of(messages, 'searchBatch');
        expect(batches[batches.length - 1]).toMatchObject({ done: true, hitLimit: true });
        expect(batches.filter((b) => b.done)).toHaveLength(1);
      });

      it('when no server could be connected', async () => {
        const a = setup('down', {}, { connected: false, credential: createMockCredential() as any });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => undefined);
        panel.setAutoConnectCallback(async () => { throw new Error('refused'); });
        await run();
        expect(of(messages, 'searchBatch')).toEqual([expect.objectContaining({ done: true, totalResults: 0 })]);
      });
    });

    it('searchMaxResults 0 means no limit', async () => {
      setMockConfig('sshLite.searchMaxResults', 0);
      for (const workers of [1, 2]) {
        setMockConfig('sshLite.searchParallelProcesses', workers);
        const a = setup('all', { '/z': { files: ['/z/1', '/z/2'] } }, { searchPaths: [{ path: '/z' }] });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run();
        expect(rows(messages).length).toBeGreaterThan(0);
        expect(of(messages, 'searchBatch').some((b) => b.hitLimit)).toBe(false);
        expect((a.conn.searchFiles as jest.Mock).mock.calls[0][2].maxResults).toBe(0);
      }
    });

    it('uses the filename index whatever the number of workers, with the same filters', async () => {
      const a = setup('idx', {}, { searchPaths: [{ path: '/i' }] });
      (a.conn as any).searchIndexed = jest.fn().mockResolvedValue({ results: [{ path: '/i/hit.ts' }], tool: 'plocate', dbMTimeMs: Date.now() });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run('hit', { find: true, useIndex: true, include: '*.ts', exclude: 'old' });
      expect(rows(messages)).toEqual(['/i/hit.ts']);
      expect((a.conn as any).searchIndexed.mock.calls[0][2]).toMatchObject({ filePattern: '*.ts', excludePattern: expect.stringMatching(/node_modules.*,old$/) });
      expect(a.conn.searchFiles).not.toHaveBeenCalled();
    });

    it('stops a server at an invalid regular expression and shows the reason once', async () => {
      const files = Array.from({ length: 5 }, (_, i) => `/r/${i}`);
      const a = setup('rx', { '/r': { files, dirs: ['/r/a', '/r/b'] }, '/r/a': { files: ['/r/a/1'] }, '/r/b': { files: ['/r/b/1'] } }, { searchPaths: [{ path: '/r' }] });
      (a.conn.searchFiles as jest.Mock).mockRejectedValue(new Error('This regular expression cannot be used: Unmatched ( or \\('));
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run('(', { regex: true });
      const warnings = (window.showWarningMessage as jest.Mock).mock.calls.map((c) => c[0]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].match(/Unmatched/g)).toHaveLength(1);
      expect(of(messages, 'searchBatch').pop().done).toBe(true);
    });

    it('keeps the failure warning short', async () => {
      const dirs = Array.from({ length: 40 }, (_, i) => `/f/${i}`);
      const tree: any = { '/f': { dirs } };
      for (const d of dirs) tree[d] = { files: [`${d}/x`] };
      const a = setup('many', tree, { searchPaths: [{ path: '/f' }] });
      (a.conn.searchFiles as jest.Mock).mockImplementation(async (p: string[]) => { throw new Error(`failed at ${p[0]}`); });
      mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      const text = (window.showWarningMessage as jest.Mock).mock.calls[0][0];
      expect(text).toMatch(/and 37 more/);
      expect(text.length).toBeLessThan(400);
    });

    it('says that a connected server without a usable connection was not searched', async () => {
      const a = setup('recon');
      mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => undefined);
      await run();
      expect((window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/recon.*reconnect/i);
    });

    describe('servers that the search connected itself', () => {
      function autoServer() {
        const a = setup('auto', {}, { connected: false, credential: createMockCredential() as any });
        let open = false;
        const disconnect = jest.fn(async () => { open = false; });
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => (open ? a.conn as any : undefined));
        panel.setAutoConnectCallback(async () => { open = true; return a.conn as any; });
        panel.setAutoDisconnectCallback(disconnect);
        setMockConfig('sshLite.searchParallelProcesses', 1);
        return { ...a, disconnect, isOpen: () => open };
      }

      it('stay connected while a newer search uses them', async () => {
        const s = autoServer();
        const messages = mockPanel();
        const finish: Array<(rows: any[]) => void> = [];
        (s.conn.searchFiles as jest.Mock).mockImplementation(() => new Promise((r) => finish.push(r)));
        const first = run('one');
        await tick(5);
        const second = run('two');
        await tick(5);
        finish[0]([]);
        await first;
        expect(s.disconnect).not.toHaveBeenCalled();
        finish[1]([{ path: '/hit', line: 1, match: 'two' }]);
        await second;
        expect(rows(messages)).toEqual(['/hit']);
        expect(s.disconnect).not.toHaveBeenCalled();
      });

      it('are disconnected once the last search without a hit ends', async () => {
        const s = autoServer();
        mockPanel();
        const finish: Array<(rows: any[]) => void> = [];
        (s.conn.searchFiles as jest.Mock).mockImplementation(() => new Promise((r) => finish.push(r)));
        const first = run('one');
        await tick(5);
        const second = run('two');
        await tick(5);
        finish[0]([]); await first;
        finish[1]([]); await second;
        expect(s.disconnect).toHaveBeenCalledTimes(1);
      });

      it('are closed again when the search was cancelled while connecting', async () => {
        const s = autoServer();
        mockPanel();
        let connected: () => void = () => undefined;
        panel.setAutoConnectCallback(() => new Promise((r) => { connected = () => r(s.conn as any); }));
        const search = run();
        await tick();
        expect(s.entry.status).toBe('connecting');
        panel.cancelSearch();
        expect(s.entry.status).toBeUndefined();
        connected();
        await search;
        expect(s.disconnect).toHaveBeenCalledWith('auto');
        expect(s.entry.connected).toBe(false);
      });
    });

    describe('cancel', () => {
      it('ends the search even when a worker waits for a folder list that never comes', async () => {
        const a = setup('hang', {});
        (a.conn as any).listEntries = jest.fn()
          .mockResolvedValueOnce({ files: [], dirs: ['/a', '/b'] })
          .mockImplementationOnce(async () => ({ files: [], dirs: [] }))
          .mockImplementation(() => new Promise((r) => setTimeout(() => r({ files: [], dirs: [] }), 30)));
        mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        const search = run();
        await tick(10);
        panel.cancelSearch();
        await expect(Promise.race([search.then(() => 'ended'), tick(1000).then(() => 'still running')])).resolves.toBe('ended');
      });

      it('of one search tells the webview which one, and leaves a kept search alone', () => {
        const messages = mockPanel();
        const kept = new AbortController();
        const current = new AbortController();
        (panel as any).activeSearches.set(1, { abortController: kept, activityIds: [], kept: true, serverIds: new Set() });
        (panel as any).activeSearches.set(2, { abortController: current, activityIds: [], kept: false, serverIds: new Set() });
        panel.cancelSearch(2);
        expect(current.signal.aborted).toBe(true);
        expect(kept.signal.aborted).toBe(false);
        expect(of(messages, 'searchCancelled')).toEqual([{ type: 'searchCancelled', searchId: 2 }]);
        expect(of(messages, 'state').pop().isSearching).toBe(false);
      });

      it('from the activity list also ends the search in the panel', async () => {
        const { ActivityService } = require('../services/ActivityService');
        setMockConfig('sshLite.searchParallelProcesses', 1);
        const a = setup('act');
        let finish: (r: any[]) => void = () => undefined;
        (a.conn.searchFiles as jest.Mock).mockImplementation(() => new Promise((r) => { finish = r; }));
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        const start = ActivityService.getInstance().startActivity as jest.Mock;
        start.mockClear();
        const search = run();
        await tick(5);
        start.mock.calls[0][4].onCancel();
        expect(of(messages, 'searchCancelled')).toHaveLength(1);
        finish([]);
        await search;
      });

      it('happens when the panel is closed', () => {
        const createPanel = window.createWebviewPanel as jest.Mock;
        let dispose: () => void = () => undefined;
        createPanel.mockReturnValueOnce({
          webview: { html: '', postMessage: jest.fn(), onDidReceiveMessage: jest.fn(), asWebviewUri: (u: any) => u, cspSource: '' },
          onDidDispose: jest.fn((cb: () => void) => { dispose = cb; }),
          reveal: jest.fn(),
        });
        panel.loadSortOrder(createMockExtensionContext() as any);
        jest.spyOn(panel as any, 'getWebviewContent').mockReturnValue('');
        panel.show();
        const controller = new AbortController();
        (panel as any).activeSearches.set(1, { abortController: controller, activityIds: [], kept: true, serverIds: new Set() });
        dispose();
        expect(controller.signal.aborted).toBe(true);
        expect(panel.isSearchInProgress()).toBe(false);
      });
    });

    describe('panel state', () => {
      it('a removed folder is no longer searched', async () => {
        const a = setup('rm', { '/old': { files: ['/old/x'] } }, { checked: false });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        panel.addScope('/old', a.conn as any);
        panel.removeServerPath('rm', 0);
        expect(panel.hasScopes()).toBe(false);
        await run();
        expect(a.conn.searchFiles).not.toHaveBeenCalled();
        expect(of(messages, 'results')).toHaveLength(1);
      });

      it('a server without saved login becomes usable when it connects and unusable when it disconnects', () => {
        const a = setup('grey', {}, { connected: false, credential: null, disabled: true });
        panel.setServerList([a.entry]);
        panel.updateServerConnection('grey', true);
        expect(a.entry.disabled).toBe(false);
        panel.updateServerConnection('grey', false);
        expect(a.entry.disabled).toBe(true);
      });

      it('opens a result with the query of its own tab, not of the last search', async () => {
        const open = jest.fn().mockResolvedValue(undefined);
        panel.setOpenFileCallback(open);
        (panel as any).lastSearchQuery = 'newer';
        await (panel as any).handleMessage({ type: 'openResult', result: { path: '/a', connectionId: 'c' }, line: 3, query: 'kept' });
        expect(open).toHaveBeenCalledWith('c', '/a', 3, 'kept');
      });
    });
  });
});

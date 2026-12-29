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
import { ConnectionManager } from '../connection/ConnectionManager';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { TerminalService } from '../services/TerminalService';
import { window, setMockConfig, clearMockConfig, createMockExtensionContext } from '../__mocks__/vscode';
import { ConnectionState } from '../types';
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

    it('goes back to the whole server when the last path is removed', () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.addScope('/only-path', conn as any);
      expect((panel as any).serverList[0].checked).toBe(true);

      panel.removeServerPath('svr1', 0);

      expect((panel as any).serverList[0].checked).toBe(true);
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

  describe('overlapping paths of two users', () => {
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

    it.each(['page', 'Search Here'])('a folder added to a ticked server without folders is the only one (%s)', async (way) => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host }),
      ]);
      panel.toggleServer('svr1', true);

      if (way === 'page') await (panel as any).handleMessage({ type: 'addServerPath', serverId: 'svr1', path: '/home/user' });
      else panel.addScope('/home/user', conn as any);

      expect((panel as any).serverList[0].searchPaths.map((p: SearchPath) => p.path)).toEqual(['/home/user']);
    });

    it('keeps every folder and file when "Search Here" adds several rows', async () => {
      const host = createMockHostConfig({ id: 'svr1' });
      const conn = createMockConnection({ id: 'svr1', host });
      (conn.searchFiles as jest.Mock).mockResolvedValue([]);
      panel.setServerList([createServerEntry({ id: 'svr1', hostConfig: host, connected: true, checked: true })]);
      panel.setConnectionResolver(() => conn as any);
      setMockConfig('sshLite.searchParallelProcesses', 1);

      panel.addScope('/a', conn as any);
      panel.addScope('/b', conn as any);
      panel.addScope('/c.txt', conn as any, true);
      (panel as any).panel = { webview: { postMessage: jest.fn() } };
      await (panel as any).performSearch('x', '', '', false, false);

      expect((conn.searchFiles as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['/a', '/b', '/c.txt']);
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

    it('searches every picked path, also one inside another', async () => {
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

      expect((conn.searchFiles as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['/opt', '/opt/inet/DB']);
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
        { path: '/opt/app/same.ts', line: 10, match: 'dup' },
      ]);

      panel.setServerList([
        createServerEntry({ id: 'svr1', hostConfig: host, connected: true }),
      ]);
      panel.setConnectionResolver(() => conn as any);
      panel.addScope('/opt', conn as any);
      panel.addScope('/opt/app', conn as any);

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

    it('should set per-server override clamped to max 10', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 100 });

      expect((panel as any).serverList[0].maxSearchProcesses).toBe(10);
    });

    it('should set per-server override within valid range', async () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({});
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      setupMockPanel(panel);

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 7 });

      expect((panel as any).serverList[0].maxSearchProcesses).toBe(7);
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
      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 9 });
      expect((panel as any).serverList[0].maxSearchProcesses).toBe(9);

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

      await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'svr1', value: 8 });

      expect(mockCtx.globalState.update).toHaveBeenCalledWith(
        'sshLite.serverSearchSettings',
        expect.objectContaining({ svr1: { maxSearchProcesses: 8 } })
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

    it('reads a saved number above the maximum as the maximum', () => {
      const mockCtx = createMockExtensionContext();
      (mockCtx.globalState.get as jest.Mock).mockReturnValue({ svr1: { maxSearchProcesses: 50 } });
      panel.loadSortOrder(mockCtx as any);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      expect((panel as any).serverList[0].maxSearchProcesses).toBe(10);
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
      (panel as any).serverList[0].maxSearchProcesses = 7;

      const postMessageSpy = setupMockPanel(panel);

      (panel as any).sendState();

      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
      expect(stateMsg![0].serverList[0].maxSearchProcesses).toBe(7);
    });

    it('should include globalMaxSearchProcesses in state', () => {
      setMockConfig('sshLite.searchParallelProcesses', 6);

      panel.setServerList([
        createServerEntry({ id: 'svr1' }),
      ]);

      const postMessageSpy = setupMockPanel(panel);

      (panel as any).sendState();

      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
      expect(stateMsg![0].globalMaxSearchProcesses).toBe(6);
    });

    it('should default globalMaxSearchProcesses to the default of package.json', () => {
      const postMessageSpy = setupMockPanel(panel);

      (panel as any).sendState();

      const stateMsg = postMessageSpy.mock.calls.find((call: any[]) => call[0].type === 'state');
      expect(stateMsg).toBeDefined();
      const { properties } = require('../../package.json').contributes.configuration;
      expect(stateMsg![0].globalMaxSearchProcesses).toBe(properties['sshLite.searchParallelProcesses'].default);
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

    /** A server with these files; the fake answers like the real searchFiles. */
    function setup(id: string, files: string[] = [], entry: Partial<ServerSearchEntry> = {}) {
      const host = createMockHostConfig({ id, name: id });
      const conn = createMockConnection({ id, host });
      (conn as any).resolveHomePath = jest.fn().mockResolvedValue('/home/me');
      (conn as any).getActiveForwards = jest.fn().mockReturnValue([]);
      (conn.searchFiles as jest.Mock).mockImplementation(async (folder: string) =>
        files.filter((f) => f === folder || f.startsWith(folder === '/' ? '/' : folder + '/')).map((path) => ({ path, line: 1, match: 'x' })));
      return { conn, entry: createServerEntry({ id, hostConfig: host, connected: true, checked: true, ...entry }) };
    }
    /** Show these servers, all of them connected */
    function use(...servers: Array<{ conn: any; entry: ServerSearchEntry }>): any[] {
      const messages = mockPanel();
      panel.setServerList(servers.map((s) => s.entry));
      panel.setConnectionResolver((id) => servers.find((s) => s.entry.id === id)?.conn);
      return messages;
    }
    const folders = (...paths: string[]) => ({ searchPaths: paths.map((path) => ({ path })) });
    const calls = (conn: any): any[][] => (conn.searchFiles as jest.Mock).mock.calls;
    /** Commands that end when the test says so, or on cancel */
    function manual(conn: any) {
      const running = new Map<string, (rows?: any[]) => void>();
      let most = 0;
      (conn.searchFiles as jest.Mock).mockImplementation((folder: string, _query: string, o: any) => new Promise((resolve, reject) => {
        const end = () => running.delete(folder);
        running.set(folder, (rows = []) => { end(); resolve(rows); });
        o.signal.addEventListener('abort', () => { end(); reject(new Error('aborted')); });
        most = Math.max(most, running.size);
      }));
      return { running, most: () => most };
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

    describe('one command per picked path', () => {
      it.each([[1, 1, 1], [2, 2, 1], [4, 4, 1], [10, 5, 2]])('%s workers: %s commands at once with %s each', async (workers, atOnce, each) => {
        const paths = Array.from({ length: 14 }, (_, i) => `/f${i}`);
        const a = setup('many', [], { ...folders(...paths), maxSearchProcesses: workers });
        const { running, most } = manual(a.conn);
        const messages = use(a);
        const search = run();
        for (let left = 14; left > 0; left--) {
          await tick();
          const [folder, finish] = [...running][0];
          finish([{ path: `${folder}/hit`, line: 1, match: 'x' }]);
        }
        await search;
        expect(most()).toBe(atOnce);
        expect(calls(a.conn).map((c) => c[0])).toEqual(paths);
        expect(calls(a.conn)[0][2].workers).toBe(each);
        expect(calls(a.conn)[13][2].workers).toBe(Math.ceil(workers / Math.min(atOnce, atOnce)));
        expect(rows(messages)).toEqual(paths.map((p) => `${p}/hit`).sort());
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ done: true, completedCount: 14, totalCount: 14 });
      });

      it('a single folder gets all workers', async () => {
        const a = setup('one', ['/w/a'], { ...folders('/w'), maxSearchProcesses: 8 });
        use(a);
        await run();
        expect(calls(a.conn)).toEqual([['/w', 'x', expect.objectContaining({ workers: 8 })]]);
      });

      it('a search that ended before it was kept is reported as ended', async () => {
        const messages = use(setup('two', [], folders('/k1')));
        await (panel as any).handleMessage({ type: 'keepSearch', searchId: 77 });
        expect(messages).toContainEqual({ type: 'searchCancelled', searchId: 77 });
      });

      it('a kept search and a new one share five commands, and the new one starts at once', async () => {
        const a = setup('two', [], { ...folders('/k1', '/k2', '/k3', '/k4', '/k5', '/k6'), maxSearchProcesses: 10 });
        const { running } = manual(a.conn);
        const messages = use(a);
        const kept = run();
        await tick();
        expect(running.size).toBe(5);
        await (panel as any).handleMessage({ type: 'keepSearch', searchId: 1 });
        a.entry.searchPaths = [{ path: '/n1' }, { path: '/n2' }];
        const second = run('y');
        await tick();
        expect([...running.keys()]).toEqual(['/k1', '/k2', '/k3', '/k4', '/k5', '/n1']);
        for (const folder of ['/k1', '/k2']) running.get(folder)!([{ path: folder, line: 1, match: 'x' }]);
        await tick();
        expect([...running.keys()]).toEqual(['/k3', '/k4', '/k5', '/n1', '/n2']);

        panel.cancelSearch(2); // the kept one is not touched
        await second;
        while (running.size > 0) {
          const [folder, finish] = [...running][0];
          finish([{ path: folder, line: 1, match: 'x' }]);
          await tick();
        }
        await kept;
        const own = of(messages, 'searchBatch').filter((m) => m.searchId === 1);
        expect(own.flatMap((m) => m.results.map((r: any) => r.path)).sort()).toEqual(['/k1', '/k2', '/k3', '/k4', '/k5', '/k6']);
        expect(own.pop()).toMatchObject({ done: true });
      });

      describe('commands that the server still ends after a cancel', () => {
        /** Commands that run on for `ms` after a cancel, or for ever */
        function slowEnd(conn: any, ms?: number) {
          const state = { running: 0, most: 0 };
          (conn.searchFiles as jest.Mock).mockImplementation((_folder: string, _query: string, o: any) => new Promise((resolve) => {
            state.most = Math.max(state.most, ++state.running);
            o.signal.addEventListener('abort', () => {
              if (ms !== undefined) setTimeout(() => { state.running--; resolve([]); }, ms);
            });
          }));
          return state;
        }
        const many = { ...folders('/1', '/2', '/3', '/4', '/5', '/6', '/7', '/8'), maxSearchProcesses: 10 };

        it.each(['cancelled', 'kept'])('count for the server, so many %s searches in a row do not flood it', async (what) => {
          const a = setup('storm', [], many);
          const server = slowEnd(a.conn, 60);
          use(a);
          const searches = [];
          for (let i = 1; i <= 12; i++) {
            searches.push(run(`q${i}`));
            await tick(5);
            if (what === 'kept') await (panel as any).handleMessage({ type: 'keepSearch', searchId: i });
          }
          expect(server.most).toBeGreaterThanOrEqual(6);
          expect(server.most).toBeLessThanOrEqual(7); // five, and two that let a new search start at once
          panel.cancelSearch();
          await Promise.all(searches);
        });

        it('do not hold up the next search for ever when they never end', async () => {
          const a = setup('hung', [], many);
          slowEnd(a.conn);
          use(a);
          for (const query of ['a', 'b', 'c']) {
            void run(query);
            await tick();
          }
          const messages = use(setupAgain(a, ['/1/new']));
          await run('d');
          expect(rows(messages)).toEqual(['/1/new']);
        }, 10000);

        /** The same server; its commands answer again */
        function setupAgain(a: ReturnType<typeof setup>, files: string[]) {
          const next = setup(a.entry.id, files, many);
          a.conn.searchFiles = next.conn.searchFiles;
          return { conn: a.conn, entry: next.entry };
        }
      });

      it('a new number of workers counts for the folders that have not started', async () => {
        const a = setup('num', [], { ...folders('/1', '/2', '/3', '/4'), maxSearchProcesses: 1 });
        const { running } = manual(a.conn);
        use(a);
        const search = run();
        await tick();
        expect(running.size).toBe(1);
        await (panel as any).handleMessage({ type: 'setServerMaxProcesses', serverId: 'num', value: 3 });
        expect(running.size).toBe(3);
        while (running.size > 0) {
          for (const finish of [...running.values()]) finish();
          await tick();
        }
        await search;
        expect(calls(a.conn)).toHaveLength(4);
      });

      it.each([['src/**', 'dist, *.{ts,js}'], ['*.{js,log}', '']])('passes include "%s" and exclude "%s" on as they are', async (include, exclude) => {
        const a = setup('pat', [], folders('/w'));
        use(a);
        await run('x', { include, exclude });
        expect(calls(a.conn)[0][2]).toMatchObject({ filePattern: include, excludePattern: expect.stringMatching(/node_modules/) });
        expect(calls(a.conn)[0][2].excludePattern.endsWith(exclude)).toBe(true);
      });

      it('shows rows and progress while the command runs, each row once, in few messages', async () => {
        const a = setup('live', [], folders('/w', '/v'));
        const all = Array.from({ length: 1200 }, (_, i) => ({ path: '/w/a', line: i + 1, match: 'x' }));
        let finish: () => void = () => undefined;
        (a.conn.searchFiles as jest.Mock).mockImplementation(async (folder: string, _query: string, o: any) => {
          if (folder === '/v') { o.onProgress(5); return []; }
          for (const row of all) o.onResults([row]);
          o.onProgress(7);
          await new Promise<void>((r) => { finish = r; });
          return all;
        });
        const messages = use(a);
        const search = run();
        await tick(200);
        expect(rows(messages)).toHaveLength(1200);
        expect(of(messages, 'searchBatch').some((m) => m.done)).toBe(false);
        expect(of(messages, 'searchBatch').length).toBeLessThan(8);
        expect(of(messages, 'searchBatch').pop().filesRead).toBe(12);
        finish();
        await search;
        expect(rows(messages)).toHaveLength(1200);
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ done: true, totalResults: 1200, hitLimit: false });
      });
    });

    it('shows the finished folders when the server cannot count the files it read', async () => {
      const a = setup('busy', ['/1/a', '/2/a', '/3/a'], { ...folders('/1', '/2', '/3'), maxSearchProcesses: 1 });
      const messages = use(a);
      await run();
      const batches = of(messages, 'searchBatch');
      expect(batches.map((m) => [m.completedCount, m.totalCount, m.results.length, m.done])).toEqual([[1, 3, 1, false], [2, 3, 1, false], [3, 3, 1, true]]);
      expect(batches.map((m) => m.filesRead)).toEqual([undefined, undefined, undefined]);
    });

    describe('the limit', () => {
      const lines = (path: string, count: number) => Array.from({ length: count }, (_, i) => ({ path, line: i + 1, match: 'x' }));
      const reason = 'the limit of 4 results was reached first';
      beforeEach(() => setMockConfig('sshLite.searchMaxResults', 4));

      it('is not reached by exactly as many rows', async () => {
        const a = setup('lim', [], folders('/w'));
        (a.conn.searchFiles as jest.Mock).mockResolvedValue(lines('/w/a', 4));
        const messages = use(a);
        await run();
        expect(rows(messages)).toHaveLength(4);
        expect(of(messages, 'searchBatch').some((m) => m.hitLimit)).toBe(false);
        expect(of(messages, 'searchNotice')).toEqual([]);
      });

      it('is reached when the connection says that there is more, and names what was not searched', async () => {
        const a = setup('lim', [], { ...folders('/w', '/v'), maxSearchProcesses: 1 });
        (a.conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, o: any) => {
          o.onLimit(); // before the rows: none of them may be lost
          await tick();
          o.onResults(lines('/w/a', 4));
          return lines('/w/a', 4);
        });
        const messages = use(a);
        await run();
        expect(rows(messages)).toHaveLength(4);
        expect(calls(a.conn)).toHaveLength(1);
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ done: true, hitLimit: true });
        expect(of(messages, 'searchNotice')[0].notSearched).toEqual([{ connectionId: 'lim', name: 'lim (testuser)', reason: `/v: ${reason}` }]);
      });

      it('counts over all servers, exactly, and ends the others', async () => {
        const a = setup('a', [], folders('/w'));
        const b = setup('b', [], folders('/w'));
        const c = setup('c', [], folders('/w'));
        (a.conn.searchFiles as jest.Mock).mockResolvedValue(lines('/w/a', 3));
        (b.conn.searchFiles as jest.Mock).mockImplementation(async () => { await tick(5); return lines('/w/a', 3); });
        const { running } = manual(c.conn);
        const messages = use(a, b, c);
        await run();
        expect(rows(messages)).toHaveLength(4);
        expect(running.size).toBe(0);
        const { hitLimit, done, totalResults } = of(messages, 'searchBatch').pop();
        expect({ hitLimit, done, totalResults }).toEqual({ hitLimit: true, done: true, totalResults: 4 });
        expect(of(messages, 'searchNotice')[0].notSearched).toEqual([{ connectionId: 'c', name: 'c (testuser)', reason }]);
      });

      it('names a server whose rows all came after the limit', async () => {
        const a = setup('a', [], folders('/w'));
        const b = setup('b', [], folders('/w'));
        (a.conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, o: any) => {
          o.onResults(lines('/w/a', 4));
          o.onResults(lines('/w/more', 1));
          return [...lines('/w/a', 4), ...lines('/w/more', 1)];
        });
        (b.conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, o: any) => {
          o.onResults(lines('/w/b', 3));
          return lines('/w/b', 3);
        });
        const messages = use(a, b);
        await run();
        expect(rows(messages)).toHaveLength(4);
        expect(of(messages, 'searchNotice').pop()?.notSearched).toEqual([{ connectionId: 'b', name: 'b (testuser)', reason }]);
      });

      it('does not count a row twice that two picked paths find', async () => {
        const a = setup('dup', ['/w/1', '/w/s/2', '/w/s/3', '/w/s/4'], folders('/w', '/w/s', '/x/../w/', '/w//s'));
        const messages = use(a);
        await run();
        expect(calls(a.conn).map((c) => c[0])).toEqual(['/w', '/w/s']); // the same folder in other words is one folder
        expect(rows(messages)).toEqual(['/w/1', '/w/s/2', '/w/s/3', '/w/s/4']);
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ hitLimit: false, totalResults: 4, completedCount: 2, totalCount: 2 });
      });
    });

    describe('on a Windows server', () => {
      const windows = (searchPath: string) => {
        const a = setup('win', [], folders(searchPath));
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
        (conn.searchFiles as jest.Mock).mockResolvedValue([{ path: `${folder}/a`, line: 1, match: 'x' }]);
        await run('x', { include: '*.ts' });
        expect((conn.searchFiles as jest.Mock).mock.calls).toEqual([[folder, 'x', expect.objectContaining({ filePattern: '*.ts', excludePattern: expect.not.stringContaining('/proc') })]]);
        expect(of(messages, 'searchBatch')).toEqual([expect.objectContaining({ done: true, completedCount: 1, totalCount: 1, totalResults: 1 })]);
        expect(of(messages, 'searchNotice')).toEqual([]);
      });

      it('leaves such a path alone on other servers', async () => {
        const { conn } = windows('C:\\x');
        Object.assign(conn, { isWindowsServer: false, resolveHomePath: jest.fn().mockResolvedValue('/home/me') });
        await run();
        expect(conn.searchFiles).toHaveBeenCalledWith('/home/me/C:\\x', 'x', expect.any(Object));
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

    it('starts at / without /proc, /sys and /dev, and says so', async () => {
      const a = setup('root', ['/etc/hosts']);
      const messages = use(a);
      await run();
      expect(calls(a.conn)).toEqual([['/', 'x', expect.objectContaining({ excludePattern: expect.stringMatching(/,\/proc,\/sys,\/dev$/) })]]);
      expect(of(messages, 'searchNotice')[0].notices.join('\n')).toMatch(/root.*\/proc, \/sys and \/dev/);
    });

    it('searches /proc when the user picked it, also next to /', async () => {
      const a = setup('root', ['/proc/version'], folders('/', '/proc'));
      const messages = use(a);
      await run();
      expect(calls(a.conn)[1]).toEqual(['/proc', 'x', expect.objectContaining({ excludePattern: expect.not.stringContaining('/proc') })]);
      expect(rows(messages)).toEqual(['/proc/version']);
    });

    it('expands ~ and ~/folder to the home folder', async () => {
      const a = setup('home', ['/home/me/app/a.ts'], folders('~/app'));
      const messages = use(a);
      await run();
      expect(rows(messages)).toEqual(['/home/me/app/a.ts']);
      a.entry.searchPaths = [{ path: '~' }];
      await run();
      expect(calls(a.conn).pop()![0]).toBe('/home/me');
    });

    it('names missing and unreadable folders per server in one short line each', async () => {
      const a = setup('web', [], folders('/ok', '/nope'));
      (a.conn.searchFiles as jest.Mock).mockImplementation(async (folder: string, _q: string, o: any) => {
        o.onSkipped(folder === '/ok' ? { missing: [], unreadable: ['/ok/secret', '/ok/a'] } : { missing: ['/nope'], unreadable: [] });
        return [];
      });
      const messages = use(a);
      await run();
      const notices = of(messages, 'searchNotice');
      expect(notices).toHaveLength(1);
      expect(notices[0].searchId).toBe((panel as any).currentSearchId);
      expect(notices[0].notices).toEqual([
        'web (testuser): folder not found: /nope',
        'web (testuser): no permission to read 2 files or folders, for example /ok/a',
      ]);
    });

    it('says that results can be missing when a tool was stopped halfway', async () => {
      const a = setup('web', [], folders('/ok'));
      (a.conn.searchFiles as jest.Mock).mockImplementation(async (_paths: string[], _q: string, o: any) => {
        o.onSkipped?.({ missing: [], unreadable: [], failed: 'grep: terminated by signal 9' });
        return [{ path: '/ok/a', line: 1, match: 'x' }];
      });
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run();
      expect(rows(messages)).toEqual(['/ok/a']);
      expect(of(messages, 'searchNotice')[0]).toMatchObject({
        notices: ['web (testuser): the search was cut short, so results can be missing: grep: terminated by signal 9'],
        notSearched: [{ connectionId: 'web', name: 'web (testuser)', reason: 'the search was cut short: grep: terminated by signal 9' }],
      });
    });

    describe('a final status is always sent', () => {
      it('when the result limit stops the search', async () => {
        setMockConfig('sshLite.searchMaxResults', 2);
        const a = setup('lim', ['/1', '/2', '/3']);
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run();
        const batches = of(messages, 'searchBatch');
        expect(batches[batches.length - 1]).toMatchObject({ done: true, hitLimit: true });
        expect(batches.filter((b) => b.done)).toHaveLength(1);
      });

      it('when no server could be connected', async () => {
        const a = setup('down', [], { connected: false, credential: createMockCredential() as any });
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
        const a = setup('all', ['/z/1', '/z/2'], folders('/z'));
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        await run();
        expect(rows(messages).length).toBeGreaterThan(0);
        expect(of(messages, 'searchBatch').some((b) => b.hitLimit)).toBe(false);
        expect((a.conn.searchFiles as jest.Mock).mock.calls[0][2].maxResults).toBe(0);
      }
    });

    describe('a search that an index answers', () => {
      const options = { find: true, useIndex: true, include: '*.ts', exclude: 'old' };
      const day = 24 * 60 * 60 * 1000;
      afterEach(() => { jest.restoreAllMocks(); });

      it('uses the index of the server with the same filters, and says how old it is', async () => {
        const a = setup('idx', [], folders('/i'));
        (a.conn as any).searchIndexed = jest.fn().mockResolvedValue({ results: [{ path: '/i/hit.ts' }], tool: 'plocate', dbMTimeMs: Date.now() - 3 * day });
        const messages = use(a);
        await run('hit', options);
        expect(rows(messages)).toEqual(['/i/hit.ts']);
        expect((a.conn as any).searchIndexed.mock.calls[0][2]).toMatchObject({ filePattern: '*.ts', excludePattern: expect.stringMatching(/node_modules.*,old$/) });
        expect(a.conn.searchFiles).not.toHaveBeenCalled();
        expect(of(messages, 'searchNotice')[0].notices).toEqual([
          'idx (testuser): results from the plocate index of the server, made 3 days ago; newer files can be missing. Turn off \u26a1 for a live search.',
        ]);
      });

      it('uses the saved index, says how old it is and what it could not read', async () => {
        const a = setup('idx', [], folders('/i'));
        jest.spyOn(FilenameIndexService.getInstance(), 'search').mockResolvedValue(
          { results: [{ path: '/i/hit.ts' }], timestamp: Date.now() - day, count: 9, unreadable: ['/i/secret'] });
        const messages = use(a);
        await run('hit', options);
        expect(rows(messages)).toEqual(['/i/hit.ts']);
        expect(of(messages, 'searchNotice')[0].notices).toEqual([
          'idx (testuser): results from the saved index of /i, made 1 day ago; newer files can be missing. Turn off \u26a1 for a live search.',
          'idx (testuser): no permission to read /i/secret',
        ]);
      });

      it('knows whether there is more than the limit', async () => {
        setMockConfig('sshLite.searchMaxResults', 2);
        const a = setup('idx', [], folders('/i'));
        const all = ['/i/1', '/i/2', '/i/3'].map((path) => ({ path }));
        for (const [count, hitLimit] of [[2, false], [3, true]] as const) {
          jest.spyOn(FilenameIndexService.getInstance(), 'search').mockImplementation(async (_c, _b, _p, _s, max) => (
            { results: all.slice(0, count).slice(0, max), timestamp: Date.now(), count, unreadable: [] }));
          const messages = use(a);
          await run('hit', options);
          expect(rows(messages)).toEqual(['/i/1', '/i/2']);
          expect(of(messages, 'searchBatch').pop().hitLimit).toBe(hitLimit);
          expect(of(messages, 'searchNotice')[0].notSearched).toEqual([]);
        }
      });
    });

    it('stops a server at an invalid regular expression and shows the reason once', async () => {
      const a = setup('rx', [], folders('/1', '/2', '/3', '/4', '/5'));
      (a.conn.searchFiles as jest.Mock).mockRejectedValue(new Error('This regular expression cannot be used: Unmatched ( or \\('));
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => a.conn as any);
      await run('(', { regex: true });
      const warnings = (window.showWarningMessage as jest.Mock).mock.calls.map((c) => c[0]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].match(/Unmatched/g)).toHaveLength(1);
      expect(of(messages, 'searchNotice')[0].notSearched).toHaveLength(1);
      expect(calls(a.conn).length).toBeLessThan(5);
      expect(of(messages, 'searchBatch').pop().done).toBe(true);
    });

    it('keeps the failure warning short', async () => {
      const a = setup('many', [], folders(...Array.from({ length: 40 }, (_, i) => `/f/${i}`)));
      (a.conn.searchFiles as jest.Mock).mockImplementation(async (folder: string) => { throw new Error(`failed at ${folder}`); });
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
      const messages = mockPanel();
      panel.setServerList([a.entry]);
      panel.setConnectionResolver(() => undefined);
      await run();
      expect((window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/recon.*reconnect/i);
      expect(of(messages, 'searchNotice')[0].notSearched).toEqual([{ connectionId: 'recon', name: 'recon (testuser)', reason: expect.stringMatching(/reconnecting/) }]);
    });

    describe('servers that are not connected', () => {
      const saved = () => ({ connected: false, credential: createMockCredential() as any });
      const manager = () => ConnectionManager.getInstance();
      const change = () => (manager() as any)._onDidChangeConnections.fire();
      /** A connection that is being made, by the user or by the automatic reconnect */
      function pending(id: string, entry: Partial<ServerSearchEntry> = saved()) {
        const a = setup(id, ['/w/hit'], { ...folders('/w'), ...entry });
        const list = { connection: a.conn as any };
        a.conn.state = ConnectionState.Connecting;
        const login = jest.fn();
        const disconnect = jest.fn().mockResolvedValue(undefined);
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => list.connection);
        panel.setAutoConnectCallback(login);
        panel.setAutoDisconnectCallback(disconnect);
        return { ...a, list, login, disconnect, messages };
      }
      afterEach(() => { jest.restoreAllMocks(); });

      it.each([
        ['the reason of the login', saved(), async () => { throw new Error('refused'); }, 'refused'],
        ['no connection', saved(), async () => undefined, 'No connection'],
        ['no login data', { connected: false, credential: null }, undefined, 'No saved password or key'],
      ])('are named with %s, before the final message', async (_name, entry, connect, reason) => {
        const a = setup('down', [], entry as any);
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => undefined);
        if (connect) panel.setAutoConnectCallback(connect as any);
        await run();
        expect(messages.map((m) => m.type).filter((t) => t !== 'state')).toEqual(['searching', 'searchNotice', 'searchBatch']);
        expect(of(messages, 'searchNotice')[0].notSearched).toEqual([{ connectionId: 'down', name: 'down (testuser)', reason }]);
        expect(a.entry).toMatchObject({ status: 'failed', error: reason });
      });

      it('do not hold up the other servers', async () => {
        const slow = setup('slow', [], saved());
        const fast = setup('fast', ['/w/hit']);
        const messages = mockPanel();
        panel.setServerList([slow.entry, fast.entry]);
        panel.setConnectionResolver((id) => (id === 'fast' ? fast.conn as any : undefined));
        panel.setAutoConnectCallback(() => new Promise(() => undefined));
        const search = run();
        await tick(5);
        expect(rows(messages)).toEqual(['/w/hit']);
        panel.cancelSearch();
        await search;
      });

      it('one login serves two searches', async () => {
        const a = setup('two', ['/w/hit'], { ...folders('/w'), ...saved() });
        let connected: () => void = () => undefined;
        const login = jest.fn(() => new Promise<any>((r) => { connected = () => r(a.conn); }));
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        // The connection list holds the connection as soon as the login begins
        panel.setConnectionResolver(() => (login.mock.calls.length > 0 ? { ...a.conn, state: ConnectionState.Connecting } as any : undefined));
        panel.setAutoConnectCallback(login);
        const kept = run('one');
        await (panel as any).handleMessage({ type: 'keepSearch', searchId: 1 });
        const second = run('two');
        await tick();
        connected();
        await Promise.all([kept, second]);
        expect(login).toHaveBeenCalledTimes(1);
        expect(of(messages, 'searchBatch').flatMap((m) => m.results.map(() => m.searchId))).toEqual([1, 2]);
      });

      it('waits for the login that the user started, and leaves the server connected', async () => {
        const s = pending('user');
        (s.conn.searchFiles as jest.Mock).mockResolvedValue([]);
        const search = run();
        change();
        await tick(5);
        expect(s.conn.searchFiles).not.toHaveBeenCalled();
        s.conn.state = ConnectionState.Connected;
        change();
        await search;
        expect(s.conn.searchFiles).toHaveBeenCalledTimes(1);
        expect(s.login).not.toHaveBeenCalled();
        expect(s.disconnect).not.toHaveBeenCalled();
      });

      it('gives the reason when that login fails', async () => {
        const s = pending('user');
        jest.spyOn(manager(), 'getLastConnectionAttempt').mockReturnValue({ timestamp: 1, success: false, errorMessage: 'wrong password' });
        const search = run();
        await tick();
        s.list.connection = undefined;
        change();
        await search;
        expect(of(s.messages, 'searchNotice')[0].notSearched[0].reason).toBe('wrong password');
        expect(s.login).not.toHaveBeenCalled();
      });

      it.each([[true], [false]])('waits for the next attempt to bring back a lost connection (it works: %s)', async (works) => {
        const s = pending('lost');
        s.conn.state = ConnectionState.Disconnected;
        const reconnecting = jest.spyOn(manager(), 'isReconnecting').mockReturnValue(true);
        const search = run();
        await tick(5);
        s.list.connection = undefined; // between two attempts
        change();
        await tick(5);
        s.list.connection = s.conn;
        s.conn.state = ConnectionState.Connecting;
        change();
        await tick(5);
        expect(of(s.messages, 'searchBatch')).toEqual([]);
        if (works) {
          s.conn.state = ConnectionState.Connected;
          reconnecting.mockReturnValue(false);
        } else {
          s.list.connection = undefined;
        }
        change();
        await search;
        expect(rows(s.messages)).toEqual(works ? ['/w/hit'] : []);
        if (!works) expect(of(s.messages, 'searchNotice')[0].notSearched[0].reason).toMatch(/was lost and is reconnecting/);
        expect(s.login).not.toHaveBeenCalled(); // it would end the automatic reconnect
        expect(s.disconnect).not.toHaveBeenCalled();
      });

      it('keep status and error when the list is filled again during the search', async () => {
        const slow = setup('slow', [], saved());
        const bad = setup('bad', [], saved());
        mockPanel();
        panel.setServerList([slow.entry, bad.entry]);
        panel.setConnectionResolver(() => undefined);
        let connected: () => void = () => undefined;
        panel.setAutoConnectCallback((host) => (host.id === 'bad' ? Promise.reject(new Error('refused')) : new Promise((r) => { connected = () => r(slow.conn as any); })));
        const search = run();
        await tick(5);
        panel.setServerList([createServerEntry({ ...saved(), id: 'slow', hostConfig: slow.entry.hostConfig }), createServerEntry({ ...saved(), id: 'bad', hostConfig: bad.entry.hostConfig })]);
        const state = () => (panel as any).serverList.map((s: ServerSearchEntry) => [s.status, s.error]);
        expect(state()).toEqual([['connecting', undefined], ['failed', 'refused']]);
        connected();
        await search;
        expect(state()).toEqual([[undefined, undefined], ['failed', 'refused']]);
      });

      it('show that they are connecting while the connection list already holds them', async () => {
        const a = setup('slow', [], saved());
        mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => undefined);
        panel.setAutoConnectCallback(() => new Promise(() => undefined));
        const search = run();
        panel.updateServerConnection('slow', true);
        expect(a.entry).toMatchObject({ connected: false, status: 'connecting' });
        panel.cancelSearch();
        await search;
      });
    });

    describe('servers that the search connected itself', () => {
      function autoServer() {
        const a = setup('auto', [], { connected: false, credential: createMockCredential() as any });
        let open = false;
        const disconnect = jest.fn(async () => { open = false; });
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => (open ? a.conn as any : undefined));
        panel.setAutoConnectCallback(async () => { open = true; return a.conn as any; });
        panel.setAutoDisconnectCallback(disconnect);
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
        await search; // it does not wait for the login
        expect(s.disconnect).toHaveBeenCalledWith('auto');
        connected();
        await tick();
        expect(s.entry.connected).toBe(false);
        expect(s.entry.status).toBeUndefined();
      });

      describe('stay connected when the user needs them', () => {
        const activityService = () => require('../services/ActivityService').ActivityService.getInstance();
        /** What the activity list tells about the server now */
        const activities = (...list: Array<{ id: string; type: string; description?: string; startTime?: Date }>) => {
          activityService().getActivitiesForConnection.mockReturnValue(list.map((a) => ({ description: '', startTime: new Date(), ...a })));
          for (const [listener] of activityService().onDidChangeActivities.mock.calls) listener();
        };
        const login = { id: '1', type: 'connect' };
        const ownSearch = { id: '2', type: 'search', description: 'Search: "x"' };
        const firstListing = { id: '3', type: 'directory-load', description: 'List: Home' };
        afterEach(() => {
          jest.restoreAllMocks();
          activityService().getActivitiesForConnection.mockReturnValue([]);
        });

        it.each([['during the login', true], ['during the search', false]])('Connect was clicked %s', async (_name, early) => {
          const s = autoServer();
          mockPanel();
          const { running } = manual(s.conn);
          let connected: () => void = () => undefined;
          panel.setAutoConnectCallback(() => new Promise((r) => { connected = () => r(s.conn as any); }));
          const search = run();
          await tick();
          if (early) panel.keepConnection('auto');
          connected();
          await tick();
          if (!early) panel.keepConnection('auto');
          running.get('/')!();
          await search;
          expect(s.disconnect).not.toHaveBeenCalled();
        });

        it.each<[string, boolean, () => void]>([
          ['nothing but what starts by itself', false, () => { activities(login, ownSearch, firstListing); activities(ownSearch, firstListing); activities(ownSearch); }],
          ['what an earlier connection did is still in the list', false, () => { activities({ ...firstListing, id: '0', startTime: new Date(Date.now() - 2000) }, ownSearch, firstListing); }],
          ['a file was opened', true, () => { activities(ownSearch, { id: '4', type: 'download' }); activities(ownSearch); }],
          ['a folder was opened', true, () => { activities(ownSearch, firstListing); activities(ownSearch); activities(ownSearch, { id: '5', type: 'directory-load' }); activities(); }],
          ['the tree is filtered', true, () => { activities({ id: '6', type: 'search', description: 'Filter: "x"' }); activities(); }],
          ['a terminal is open', true, () => { jest.spyOn(TerminalService.getInstance(), 'getTerminalCount').mockReturnValue(1); }],
        ])('%s: %s', async (_name, stays, act) => {
          const s = autoServer();
          mockPanel();
          const { running } = manual(s.conn);
          const search = run();
          await tick();
          act();
          running.get('/')!();
          await search;
          expect(s.disconnect).toHaveBeenCalledTimes(stays ? 0 : 1);
        });

        it.each(['getActiveForwards', 'getActiveReverseForwards'])('a port is forwarded: %s', async (forwards) => {
          const s = autoServer();
          mockPanel();
          (s.conn as any)[forwards] = jest.fn().mockReturnValue([8080]);
          await run();
          expect(s.disconnect).not.toHaveBeenCalled();
        });
      });
    });

    describe('very many rows', () => {
      const COUNT = 60_000;
      let watch = { most: 0, stop: true };
      afterEach(() => { watch.stop = true; });

      /** Rows that know when they are read, and the most reads before anything else got its turn */
      function watchedRows() {
        let reads = 0;
        const own = watch = { most: 0, stop: false };
        const turn = () => {
          own.most = Math.max(own.most, reads);
          reads = 0;
          if (!own.stop) setImmediate(turn);
        };
        turn();
        const all = Array.from({ length: COUNT }, (_, i) => ({ get path() { reads++; return `/big/${i}`; } }));
        return all;
      }

      it('that came while the command ran are not handled again at its end', async () => {
        setMockConfig('sshLite.searchMaxResults', 0);
        const a = setup('live', [], folders('/big'));
        const all = watchedRows();
        (a.conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, o: any) => {
          for (let i = 0; i < COUNT; i += 1000) {
            o.onResults(all.slice(i, i + 1000));
            await new Promise((r) => setImmediate(r));
          }
          return all;
        });
        const messages = use(a);
        await run();
        expect(of(messages, 'searchBatch').reduce((n, m) => n + m.results.length, 0)).toBe(COUNT);
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ totalResults: COUNT, done: true });
        expect(watch.most).toBeLessThan(5000);
      });

      it('of many folders at the same moment leave the editor time to answer', async () => {
        setMockConfig('sshLite.searchMaxResults', 0);
        const servers = Array.from({ length: 5 }, (_, i) => setup(`s${i}`, [], { ...folders('/1', '/2', '/3', '/4', '/5'), maxSearchProcesses: 5 }));
        const all = watchedRows();
        let next = 0;
        for (const { conn } of servers) {
          (conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, o: any) => {
            const own = all.slice(next, next += 1900);
            o.onResults(own);
            return own;
          });
        }
        const messages = use(...servers);
        await run();
        expect(of(messages, 'searchBatch').pop()).toMatchObject({ totalResults: 25 * 1900, done: true });
        expect(watch.most).toBeLessThan(10_000);
      });

      it('from an index leave the editor time to answer, and come once from overlapping folders', async () => {
        setMockConfig('sshLite.searchMaxResults', 0);
        const a = setup('index', [], folders('/big', '/big/again'));
        const all = watchedRows();
        jest.spyOn(FilenameIndexService.getInstance(), 'search').mockImplementation(async () => (
          { results: all, timestamp: Date.now(), count: COUNT, unreadable: [] }));
        const messages = use(a);
        await run('big', { find: true, useIndex: true });
        const sent = of(messages, 'searchBatch').flatMap((m) => m.results.map((r: any) => r.path));
        expect(sent).toHaveLength(COUNT);
        expect(new Set(sent).size).toBe(COUNT);
        expect(watch.most).toBeLessThan(25_000);
      });

      it.each(['cancelled', 'closed and opened again'])('are not sent on when the search is %s', async (what) => {
        setMockConfig('sshLite.searchMaxResults', 0);
        const a = setup('stop', [], folders('/big'));
        (a.conn.searchFiles as jest.Mock).mockImplementation(async (_folder: string, _query: string, o: any) => {
          const all = Array.from({ length: 5000 }, (_, i) => ({ path: `/big/${i}` }));
          o.onResults(all);
          return all;
        });
        const messages = use(a);
        const search = run();
        while (of(messages, 'searchBatch').length < 2) await new Promise((r) => setImmediate(r));
        if (what === 'cancelled') panel.cancelSearch();
        else {
          (panel as any).panel = undefined; // as onDidDispose
          panel.cancelSearch();
        }
        const later = mockPanel();
        await search;
        expect(of(later, 'searchBatch')).toEqual([]);
      });
    });

    describe('cancel', () => {
      it('ends the search even when a command never comes back', async () => {
        const a = setup('hang');
        (a.conn.searchFiles as jest.Mock).mockImplementation(() => new Promise(() => undefined));
        use(a);
        const search = run();
        await tick(10);
        panel.cancelSearch();
        await expect(Promise.race([search.then(() => 'ended'), tick(1000).then(() => 'still running')])).resolves.toBe('ended');
      });

      it.each(['cancel', 'a new search'])('%s ends the commands and activities, and starts none of the waiting folders', async (way) => {
        const { ActivityService } = require('../services/ActivityService');
        const activityService = ActivityService.getInstance();
        activityService.startActivity.mockReturnValueOnce('old-1').mockReturnValueOnce('old-2');
        const a = setup('end', [], folders('/1', '/2', '/3', '/4'));
        const { running } = manual(a.conn);
        use(a);
        const search = run('old');
        await tick();
        expect(running.size).toBe(2);
        if (way === 'cancel') panel.cancelSearch();
        else a.entry.searchPaths = [{ path: '/new' }];
        const second = way === 'cancel' ? undefined : run('new');
        await search;
        await tick();
        expect(calls(a.conn).filter((c) => c[1] === 'old').map((c) => [c[0], c[2].signal.aborted])).toEqual([['/1', true], ['/2', true]]);
        expect([...running.keys()]).toEqual(second ? ['/new'] : []);
        expect(activityService.cancelActivity.mock.calls.map((c: any[]) => c[0])).toEqual(expect.arrayContaining(['old-1', 'old-2']));
        running.get('/new')?.();
        await second;
      });

      it('is told to the page before the end of the search', async () => {
        const a = setup('ord');
        manual(a.conn);
        const messages = use(a);
        const search = run();
        await tick();
        messages.length = 0;
        panel.cancelSearch();
        await search;
        expect(messages.map((m) => m.type)).toEqual(['searchCancelled', 'state', 'state']);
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
        const a = setup('act', []);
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
        const a = setup('rm', ['/old/x', '/new'], { checked: false });
        const messages = mockPanel();
        panel.setServerList([a.entry]);
        panel.setConnectionResolver(() => a.conn as any);
        panel.addScope('/old', a.conn as any);
        panel.removeServerPath('rm', 0);
        panel.addScope('/new', a.conn as any);
        await run();
        expect(calls(a.conn).map((c) => c[0])).toEqual(['/new']);
        expect(rows(messages)).toEqual(['/new']);
      });

      it('a server without saved login becomes usable when it connects and unusable when it disconnects', () => {
        const a = setup('grey', [], { connected: false, credential: null, disabled: true });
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
        await (panel as any).handleMessage({ type: 'openResult', result: { path: '/a', connectionId: 'c' }, line: 3, query: 'kept', caseSensitive: true, regex: false, wholeWord: true, findFiles: false });
        expect(open).toHaveBeenCalledWith('c', '/a', 3, 'kept', { caseSensitive: true, regex: false, wholeWord: true, findFiles: false });
      });

      it('ticks several servers with one answer, but none that cannot be used', async () => {
        const messages = mockPanel();
        panel.setServerList(['a', 'b', 'c', 'd'].map((id) => createServerEntry({ id, disabled: id === 'c' })));
        messages.length = 0;
        await (panel as any).handleMessage({ type: 'toggleServers', serverIds: ['a', 'b', 'c'], checked: true });
        expect((panel as any).serverList.map((s: ServerSearchEntry) => s.checked)).toEqual([true, true, false, false]);
        expect(messages.map((m) => m.type)).toEqual(['state']);
      });
    });
  });
});

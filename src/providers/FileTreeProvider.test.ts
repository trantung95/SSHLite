/**
 * FileTreeProvider tests
 *
 * Tests covering:
 * - matchesFilter logic (filename glob/substring filtering)
 * - matchesFilenameFilter logic (per-folder filename filter)
 * - isEmptyAfterFilter logic (folder graying when no matching descendants)
 * - Connection reorder algorithm (drag/drop)
 * - handleDrag filtering
 * - Show Tree From Root (setAutoExpandPaths, loadAncestorDirs, getChildren auto-expand)
 * - Smart Reveal (revealFile Case A & B, loadIntermediateDirs, navigateToRootWithExpand)
 */

import { IRemoteFile, ConnectionState } from '../types';
import * as vscode from 'vscode';
import * as path from 'path';
import { createMockConnection, createMockHostConfig, createMockRemoteFile } from '../__mocks__/testHelpers';

// --- Mock service instances (must be declared before jest.mock calls) ---

var mockGetConnection = jest.fn();
var mockGetAllConnections = jest.fn().mockReturnValue([]);
var mockGetAllConnectionsWithReconnecting = jest.fn().mockReturnValue({ active: [], reconnecting: [] });
var mockConnectionChangeEmitter = new (require('../__mocks__/vscode').EventEmitter)();
var mockReconnectingEmitter = new (require('../__mocks__/vscode').EventEmitter)();

var mockOnOpenFilesChanged = new (require('../__mocks__/vscode').EventEmitter)();
var mockOnFileLoadingChanged = new (require('../__mocks__/vscode').EventEmitter)();

var mockRecordVisit = jest.fn();
var mockGetFrequentFolders = jest.fn().mockReturnValue([]);
var mockGetPreloadTargets = jest.fn().mockReturnValue([]);

var mockEnqueue = jest.fn().mockResolvedValue(undefined);
var mockCancelAll = jest.fn();
var mockIsConnectionCancelled = jest.fn().mockReturnValue(false);
var mockIsPreloadingInProgress = jest.fn().mockReturnValue(false);
var mockResetConnection = jest.fn();
var mockGetStatus = jest.fn().mockReturnValue({ active: 0, queued: 0, completed: 0, total: 0, byPriority: {} });

var mockStartActivity = jest.fn().mockReturnValue('activity-1');
var mockCompleteActivity = jest.fn();
var mockFailActivity = jest.fn();
var mockCancelActivity = jest.fn();

// FileService move/transfer mocks (issue #18 — file drag-and-drop move)
var mockMoveRemoteSameHost = jest.fn().mockResolvedValue(undefined);
var mockCopyRemoteCrossHost = jest.fn().mockResolvedValue(undefined);
var mockDeleteRemotePath = jest.fn().mockResolvedValue(undefined);
var mockNextCopyName = jest.fn((name: string) => name);

// --- jest.mock calls ---

jest.mock('../connection/ConnectionManager', () => {
  const instance = {
    get getConnection() { return mockGetConnection; },
    get getAllConnections() { return mockGetAllConnections; },
    get getAllConnectionsWithReconnecting() { return mockGetAllConnectionsWithReconnecting; },
    get onDidChangeConnections() { return mockConnectionChangeEmitter.event; },
    get onReconnecting() { return mockReconnectingEmitter.event; },
    getLastConnectionAttempt: jest.fn().mockReturnValue(undefined),
  };
  return { ConnectionManager: { getInstance: jest.fn().mockReturnValue(instance) } };
});

jest.mock('../services/FileService', () => {
  const instance = {
    get onOpenFilesChanged() { return mockOnOpenFilesChanged.event; },
    get onFileLoadingChanged() { return mockOnFileLoadingChanged.event; },
    preloadFrequentFiles: jest.fn().mockResolvedValue(undefined),
    get moveRemoteSameHost() { return mockMoveRemoteSameHost; },
    get copyRemoteCrossHost() { return mockCopyRemoteCrossHost; },
    get deleteRemotePath() { return mockDeleteRemotePath; },
    whileMoving: (_id: string, _src: string, _conn: unknown, _dest: string, move: () => Promise<unknown>) => move(),
    get nextCopyName() { return mockNextCopyName; },
  };
  return { FileService: { getInstance: jest.fn().mockReturnValue(instance) } };
});

jest.mock('../services/FolderHistoryService', () => {
  const instance = {
    get recordVisit() { return mockRecordVisit; },
    get getFrequentFolders() { return mockGetFrequentFolders; },
    get getPreloadTargets() { return mockGetPreloadTargets; },
  };
  return { FolderHistoryService: { getInstance: jest.fn().mockReturnValue(instance) } };
});

jest.mock('../services/PriorityQueueService', () => {
  const instance = {
    get enqueue() { return mockEnqueue; },
    get cancelAll() { return mockCancelAll; },
    get isConnectionCancelled() { return mockIsConnectionCancelled; },
    get isPreloadingInProgress() { return mockIsPreloadingInProgress; },
    get resetConnection() { return mockResetConnection; },
    get getStatus() { return mockGetStatus; },
  };
  return {
    PriorityQueueService: { getInstance: jest.fn().mockReturnValue(instance) },
    PreloadPriority: { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, IDLE: 4 },
  };
});

jest.mock('../services/ActivityService', () => {
  const instance = {
    get startActivity() { return mockStartActivity; },
    get completeActivity() { return mockCompleteActivity; },
    get failActivity() { return mockFailActivity; },
    get cancelActivity() { return mockCancelActivity; },
  };
  return { ActivityService: { getInstance: jest.fn().mockReturnValue(instance) } };
});

jest.mock('../utils/helpers', () => ({
  formatFileSize: jest.fn().mockReturnValue('1 KB'),
  formatRelativeTime: jest.fn().mockReturnValue('just now'),
  formatDateTime: jest.fn().mockReturnValue('2026-01-01 00:00'),
}));

// --- Import after mocks ---

import {
  FileTreeProvider,
  FileTreeItem,
  ConnectionTreeItem,
  ReconnectingConnectionTreeItem,
  ParentFolderTreeItem,
  LoadingTreeItem,
  LoadErrorTreeItem,
} from './FileTreeProvider';

// ============================================================================
// Existing tests (matchesFilter, matchesFilenameFilter, isEmptyAfterFilter,
// drag/drop reorder, handleDrag filtering)
// ============================================================================

/**
 * Test implementation of matchesFilter logic
 * Extracted from FileTreeProvider for unit testing
 */
function matchesFilter(file: IRemoteFile, filterPattern: string): boolean {
  if (!filterPattern) {
    return true; // No filter, show all
  }

  const fileName = file.name.toLowerCase();
  const pattern = filterPattern.toLowerCase();

  // Always show directories when filtering (to allow navigation)
  if (file.isDirectory) {
    return true;
  }

  // Check if pattern contains glob wildcards
  const hasGlobWildcards = pattern.includes('*') || pattern.includes('?');

  if (!hasGlobWildcards) {
    // Plain text: case-insensitive substring match (like SQL ILIKE)
    return fileName.includes(pattern);
  }

  // Convert glob pattern to regex for wildcard patterns
  // * -> .* (any characters)
  // ? -> . (single character)
  // Escape other special regex characters
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special chars
    .replace(/\*/g, '.*') // * -> .*
    .replace(/\?/g, '.'); // ? -> .

  try {
    const regex = new RegExp(`^${regexPattern}$`, 'i');
    return regex.test(fileName);
  } catch {
    // If regex is invalid, fall back to simple includes
    return fileName.includes(pattern);
  }
}

// Helper to create mock remote file
function createMockFile(name: string, isDirectory = false): IRemoteFile {
  return {
    name,
    path: `/${name}`,
    isDirectory,
    size: 1024,
    modifiedTime: Date.now(),
    connectionId: 'test-connection',
  };
}

describe('FileTreeProvider - matchesFilter', () => {
  describe('no filter pattern', () => {
    it('should return true for any file when no filter', () => {
      expect(matchesFilter(createMockFile('test.ts'), '')).toBe(true);
      expect(matchesFilter(createMockFile('config.json'), '')).toBe(true);
      expect(matchesFilter(createMockFile('README.md'), '')).toBe(true);
    });
  });

  describe('directories', () => {
    it('should always show directories regardless of filter', () => {
      const dir = createMockFile('node_modules', true);
      expect(matchesFilter(dir, 'test')).toBe(true);
      expect(matchesFilter(dir, '*.ts')).toBe(true);
      expect(matchesFilter(dir, 'xyz')).toBe(true);
    });
  });

  describe('plain text filter (no wildcards)', () => {
    it('should match substring anywhere in filename', () => {
      const file = createMockFile('my-config.json');
      expect(matchesFilter(file, 'config')).toBe(true);
      expect(matchesFilter(file, 'my')).toBe(true);
      expect(matchesFilter(file, 'json')).toBe(true);
      expect(matchesFilter(file, 'my-config')).toBe(true);
    });

    it('should be case-insensitive', () => {
      const file = createMockFile('MyConfig.JSON');
      expect(matchesFilter(file, 'config')).toBe(true);
      expect(matchesFilter(file, 'CONFIG')).toBe(true);
      expect(matchesFilter(file, 'Config')).toBe(true);
      expect(matchesFilter(file, 'json')).toBe(true);
    });

    it('should not match if substring not found', () => {
      const file = createMockFile('package.json');
      expect(matchesFilter(file, 'test')).toBe(false);
      expect(matchesFilter(file, 'config')).toBe(false);
      expect(matchesFilter(file, 'xyz')).toBe(false);
    });

    it('should match exact filename', () => {
      const file = createMockFile('test');
      expect(matchesFilter(file, 'test')).toBe(true);
    });
  });

  describe('glob pattern with * wildcard', () => {
    it('should match files with specific extension', () => {
      expect(matchesFilter(createMockFile('app.ts'), '*.ts')).toBe(true);
      expect(matchesFilter(createMockFile('utils.ts'), '*.ts')).toBe(true);
      expect(matchesFilter(createMockFile('app.js'), '*.ts')).toBe(false);
      expect(matchesFilter(createMockFile('app.tsx'), '*.ts')).toBe(false);
    });

    it('should match files starting with pattern', () => {
      expect(matchesFilter(createMockFile('config.json'), 'config*')).toBe(true);
      expect(matchesFilter(createMockFile('config.yaml'), 'config*')).toBe(true);
      expect(matchesFilter(createMockFile('configuration.ts'), 'config*')).toBe(true);
      expect(matchesFilter(createMockFile('my-config.json'), 'config*')).toBe(false);
    });

    it('should match files ending with pattern', () => {
      expect(matchesFilter(createMockFile('app.test.ts'), '*test.ts')).toBe(true);
      expect(matchesFilter(createMockFile('utils.test.ts'), '*test.ts')).toBe(true);
      expect(matchesFilter(createMockFile('test.ts'), '*test.ts')).toBe(true);
      expect(matchesFilter(createMockFile('testing.ts'), '*test.ts')).toBe(false);
    });

    it('should match files with pattern in middle', () => {
      expect(matchesFilter(createMockFile('app.test.ts'), '*test*')).toBe(true);
      expect(matchesFilter(createMockFile('testing.js'), '*test*')).toBe(true);
      expect(matchesFilter(createMockFile('test'), '*test*')).toBe(true);
    });

    it('should match multiple extensions', () => {
      // Note: Our simple glob doesn't support {ts,js} syntax
      // but we can use *.ts* or similar
      expect(matchesFilter(createMockFile('app.tsx'), '*.ts*')).toBe(true);
      expect(matchesFilter(createMockFile('app.ts'), '*.ts*')).toBe(true);
    });
  });

  describe('glob pattern with ? wildcard', () => {
    it('should match single character', () => {
      expect(matchesFilter(createMockFile('file1.ts'), 'file?.ts')).toBe(true);
      expect(matchesFilter(createMockFile('file2.ts'), 'file?.ts')).toBe(true);
      expect(matchesFilter(createMockFile('fileA.ts'), 'file?.ts')).toBe(true);
      expect(matchesFilter(createMockFile('file12.ts'), 'file?.ts')).toBe(false);
      expect(matchesFilter(createMockFile('file.ts'), 'file?.ts')).toBe(false);
    });

    it('should work with multiple ? wildcards', () => {
      expect(matchesFilter(createMockFile('ab.ts'), '??.ts')).toBe(true);
      expect(matchesFilter(createMockFile('a.ts'), '??.ts')).toBe(false);
      expect(matchesFilter(createMockFile('abc.ts'), '??.ts')).toBe(false);
    });
  });

  describe('combined * and ? wildcards', () => {
    it('should match complex patterns', () => {
      expect(matchesFilter(createMockFile('file1.test.ts'), 'file?.test.*')).toBe(true);
      expect(matchesFilter(createMockFile('file2.test.js'), 'file?.test.*')).toBe(true);
      expect(matchesFilter(createMockFile('file12.test.ts'), 'file?.test.*')).toBe(false);
    });
  });

  describe('special characters in pattern', () => {
    it('should escape dots in pattern', () => {
      expect(matchesFilter(createMockFile('app.ts'), '*.ts')).toBe(true);
      expect(matchesFilter(createMockFile('appts'), '*.ts')).toBe(false); // dot is literal
    });

    it('should escape other regex special chars', () => {
      expect(matchesFilter(createMockFile('file[1].ts'), 'file[1].ts')).toBe(true);
      expect(matchesFilter(createMockFile('file(1).ts'), 'file(1).ts')).toBe(true);
      expect(matchesFilter(createMockFile('file+1.ts'), 'file+1.ts')).toBe(true);
    });
  });

  describe('edge cases', () => {
    it('should handle empty filename', () => {
      const file = createMockFile('');
      expect(matchesFilter(file, '')).toBe(true);
      expect(matchesFilter(file, 'test')).toBe(false);
    });

    it('should handle pattern that is just *', () => {
      expect(matchesFilter(createMockFile('anything.ts'), '*')).toBe(true);
      expect(matchesFilter(createMockFile(''), '*')).toBe(true);
    });

    it('should handle hidden files (starting with .)', () => {
      expect(matchesFilter(createMockFile('.gitignore'), '.*')).toBe(true);
      expect(matchesFilter(createMockFile('.eslintrc'), '.*')).toBe(true);
      expect(matchesFilter(createMockFile('.env'), '.env')).toBe(true);
      // Plain text match should also work
      expect(matchesFilter(createMockFile('.gitignore'), 'git')).toBe(true);
    });

    it('should handle files with multiple dots', () => {
      expect(matchesFilter(createMockFile('app.test.spec.ts'), '*.ts')).toBe(true);
      expect(matchesFilter(createMockFile('app.test.spec.ts'), '*.spec.ts')).toBe(true);
      expect(matchesFilter(createMockFile('app.test.spec.ts'), '*spec*')).toBe(true);
    });
  });
});

/**
 * Test implementation of matchesFilenameFilter logic
 * Mirrors the per-folder filename filter that hides non-matching files
 */
function matchesFilenameFilter(
  file: IRemoteFile,
  filterPattern: string,
  filterBasePath: string,
  filterConnectionId: string,
  highlightedPaths: Set<string>
): boolean {
  if (!filterPattern || filterConnectionId !== file.connectionId) {
    return true; // No filter active or different connection
  }
  if (!file.path.startsWith(filterBasePath)) {
    return true; // File not under filtered folder
  }
  if (file.isDirectory) {
    return true; // Always show directories for navigation
  }
  // Check if highlighted by server search
  if (highlightedPaths.has(file.path)) {
    return true;
  }
  // Local pattern match fallback (mirrors shouldHighlightByFilter)
  const fileName = file.name.toLowerCase();
  const pattern = filterPattern.toLowerCase();
  const hasGlobWildcards = pattern.includes('*') || pattern.includes('?');
  if (!hasGlobWildcards) {
    return fileName.includes(pattern);
  }
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  try {
    const regex = new RegExp(`^${regexPattern}$`, 'i');
    return regex.test(fileName);
  } catch {
    return fileName.includes(pattern);
  }
}

// Helper to create mock file with specific path and connection
function createFileInDir(name: string, dirPath: string, connectionId: string = 'conn1', isDirectory = false): IRemoteFile {
  return {
    name,
    path: `${dirPath}/${name}`,
    isDirectory,
    size: 1024,
    modifiedTime: Date.now(),
    connectionId,
  };
}

describe('FileTreeProvider - matchesFilenameFilter', () => {
  const connId = 'conn1';
  const basePath = '/opt/logs';

  it('should show all files when no filter is active', () => {
    const file = createFileInDir('app.log', basePath, connId);
    expect(matchesFilenameFilter(file, '', basePath, connId, new Set())).toBe(true);
  });

  it('should show all files for a different connection', () => {
    const file = createFileInDir('app.log', basePath, 'other-conn');
    expect(matchesFilenameFilter(file, '*uat*', basePath, connId, new Set())).toBe(true);
  });

  it('should show files outside the filtered base path', () => {
    const file = createFileInDir('app.log', '/opt/data', connId);
    expect(matchesFilenameFilter(file, '*uat*', basePath, connId, new Set())).toBe(true);
  });

  it('should always show directories for navigation', () => {
    const dir = createFileInDir('subdir', basePath, connId, true);
    expect(matchesFilenameFilter(dir, '*uat*', basePath, connId, new Set())).toBe(true);
  });

  it('should hide non-matching files with *uat* pattern', () => {
    const matching = createFileInDir('commsengine-uat-20260113.log', basePath, connId);
    const nonMatching = createFileInDir('auto-resolve-conv-dev20260112.log', basePath, connId);

    expect(matchesFilenameFilter(matching, '*uat*', basePath, connId, new Set())).toBe(true);
    expect(matchesFilenameFilter(nonMatching, '*uat*', basePath, connId, new Set())).toBe(false);
  });

  it('should show files that are in highlightedPaths even if pattern does not match locally', () => {
    const file = createFileInDir('special-file.log', basePath, connId);
    const highlighted = new Set([`${basePath}/special-file.log`]);
    expect(matchesFilenameFilter(file, '*uat*', basePath, connId, highlighted)).toBe(true);
  });

  it('should handle plain text filter (no globs)', () => {
    const matching = createFileInDir('uat-config.yaml', basePath, connId);
    const nonMatching = createFileInDir('prod-config.yaml', basePath, connId);

    expect(matchesFilenameFilter(matching, 'uat', basePath, connId, new Set())).toBe(true);
    expect(matchesFilenameFilter(nonMatching, 'uat', basePath, connId, new Set())).toBe(false);
  });

  it('should be case-insensitive', () => {
    const file = createFileInDir('UAT-config.yaml', basePath, connId);
    expect(matchesFilenameFilter(file, '*uat*', basePath, connId, new Set())).toBe(true);
  });
});

/**
 * Test implementation of isEmptyAfterFilter logic
 * Mirrors the per-folder check that grays out folders with no matching descendants
 */
function isEmptyAfterFilter(
  folderPath: string,
  connectionId: string,
  filterPattern: string,
  filterBasePath: string,
  filterConnectionId: string,
  highlightedPaths: Set<string>
): boolean {
  if (!filterPattern || filterConnectionId !== connectionId) {
    return false;
  }
  if (!folderPath.startsWith(filterBasePath)) {
    return false;
  }
  // Don't gray out the base path itself
  if (folderPath === filterBasePath) {
    return false;
  }
  return !highlightedPaths.has(folderPath);
}

describe('FileTreeProvider - isEmptyAfterFilter', () => {
  const connId = 'conn1';
  const basePath = '/opt/logs';

  it('should return false when no filter is active', () => {
    const result = isEmptyAfterFilter('/opt/logs/subdir', connId, '', basePath, connId, new Set());
    expect(result).toBe(false);
  });

  it('should return false for a different connection', () => {
    const highlighted = new Set([basePath]);
    const result = isEmptyAfterFilter('/opt/logs/subdir', 'other-conn', '*uat*', basePath, connId, highlighted);
    expect(result).toBe(false);
  });

  it('should return false for folders outside basePath', () => {
    const highlighted = new Set([basePath]);
    const result = isEmptyAfterFilter('/opt/data/subdir', connId, '*uat*', basePath, connId, highlighted);
    expect(result).toBe(false);
  });

  it('should return false for the basePath itself', () => {
    const highlighted = new Set([basePath]);
    const result = isEmptyAfterFilter(basePath, connId, '*uat*', basePath, connId, highlighted);
    expect(result).toBe(false);
  });

  it('should return true for folders under basePath not in highlightedPaths', () => {
    const highlighted = new Set([basePath, '/opt/logs/has-matches']);
    const result = isEmptyAfterFilter('/opt/logs/empty-folder', connId, '*uat*', basePath, connId, highlighted);
    expect(result).toBe(true);
  });

  it('should return false for folders in highlightedPaths (has matching descendants)', () => {
    const highlighted = new Set([basePath, '/opt/logs/archive']);
    const result = isEmptyAfterFilter('/opt/logs/archive', connId, '*uat*', basePath, connId, highlighted);
    expect(result).toBe(false);
  });

  it('should work at nested depths', () => {
    const highlighted = new Set([
      basePath,
      '/opt/logs/archive',
      '/opt/logs/archive/2024',
      '/opt/logs/archive/2024/uat-jan.log',
    ]);

    // Folder with matching descendants at nested depth
    expect(isEmptyAfterFilter('/opt/logs/archive/2024', connId, '*uat*', basePath, connId, highlighted)).toBe(false);

    // Empty nested folder (no matching descendants)
    expect(isEmptyAfterFilter('/opt/logs/archive/2023', connId, '*uat*', basePath, connId, highlighted)).toBe(true);

    // Empty top-level folder
    expect(isEmptyAfterFilter('/opt/logs/empty', connId, '*uat*', basePath, connId, highlighted)).toBe(true);
  });

  it('should gray multiple empty folders in the same tree', () => {
    const highlighted = new Set([basePath, '/opt/logs/active']);
    expect(isEmptyAfterFilter('/opt/logs/empty1', connId, '*uat*', basePath, connId, highlighted)).toBe(true);
    expect(isEmptyAfterFilter('/opt/logs/empty2', connId, '*uat*', basePath, connId, highlighted)).toBe(true);
    expect(isEmptyAfterFilter('/opt/logs/active', connId, '*uat*', basePath, connId, highlighted)).toBe(false);
  });
});

/**
 * Connection reorder algorithm -- extracted from FileTreeProvider.handleDrop
 * for unit testing the drag/drop reorder logic.
 */
function reorderConnections(
  currentOrder: string[],
  draggedIds: string[],
  targetIndex: number,
): string[] {
  // Remove dragged items from current order
  const newOrder = currentOrder.filter((id) => !draggedIds.includes(id));

  // Adjust target index if items were removed before it
  let adjustedIndex = targetIndex;
  for (const draggedId of draggedIds) {
    const originalIndex = currentOrder.indexOf(draggedId);
    if (originalIndex !== -1 && originalIndex < targetIndex) {
      adjustedIndex--;
    }
  }

  // Insert dragged items at new position
  newOrder.splice(Math.max(0, adjustedIndex), 0, ...draggedIds);
  return newOrder;
}

describe('FileTreeProvider - drag/drop connection reorder', () => {
  const order = ['conn-A', 'conn-B', 'conn-C', 'conn-D', 'conn-E'];

  describe('single item drag', () => {
    it('should move item forward (A -> position of D)', () => {
      const result = reorderConnections(order, ['conn-A'], 3);
      // A removed from index 0, target adjusted 3->2, insert at 2
      expect(result).toEqual(['conn-B', 'conn-C', 'conn-A', 'conn-D', 'conn-E']);
    });

    it('should move item backward (D -> position of B)', () => {
      const result = reorderConnections(order, ['conn-D'], 1);
      // D removed from index 3, target stays 1 (removal was after target)
      expect(result).toEqual(['conn-A', 'conn-D', 'conn-B', 'conn-C', 'conn-E']);
    });

    it('should move item to end (B -> end)', () => {
      const result = reorderConnections(order, ['conn-B'], 5);
      // B removed from index 1, target adjusted 5->4, insert at 4
      expect(result).toEqual(['conn-A', 'conn-C', 'conn-D', 'conn-E', 'conn-B']);
    });

    it('should move item to beginning (E -> position 0)', () => {
      const result = reorderConnections(order, ['conn-E'], 0);
      expect(result).toEqual(['conn-E', 'conn-A', 'conn-B', 'conn-C', 'conn-D']);
    });

    it('should keep order when dropped on same position', () => {
      // conn-C is at index 2, dropping it at index 2 should be no-op
      const result = reorderConnections(order, ['conn-C'], 2);
      expect(result).toEqual(['conn-A', 'conn-B', 'conn-C', 'conn-D', 'conn-E']);
    });
  });

  describe('multi-item drag', () => {
    it('should move two adjacent items forward', () => {
      const result = reorderConnections(order, ['conn-A', 'conn-B'], 4);
      // A(0), B(1) removed, target adjusted 4->2, insert at 2
      expect(result).toEqual(['conn-C', 'conn-D', 'conn-A', 'conn-B', 'conn-E']);
    });

    it('should move two non-adjacent items backward', () => {
      const result = reorderConnections(order, ['conn-C', 'conn-E'], 0);
      expect(result).toEqual(['conn-C', 'conn-E', 'conn-A', 'conn-B', 'conn-D']);
    });

    it('should move all items to end (no-op for all)', () => {
      const result = reorderConnections(order, ['conn-A', 'conn-B', 'conn-C', 'conn-D', 'conn-E'], 5);
      expect(result).toEqual(['conn-A', 'conn-B', 'conn-C', 'conn-D', 'conn-E']);
    });
  });

  describe('edge cases', () => {
    it('should handle empty drag list', () => {
      const result = reorderConnections(order, [], 2);
      expect(result).toEqual(order);
    });

    it('should handle single item list', () => {
      const result = reorderConnections(['conn-A'], ['conn-A'], 0);
      expect(result).toEqual(['conn-A']);
    });

    it('should handle dragging item not in list', () => {
      const result = reorderConnections(order, ['conn-X'], 2);
      // conn-X not in order, so it gets inserted at position 2
      expect(result).toEqual(['conn-A', 'conn-B', 'conn-X', 'conn-C', 'conn-D', 'conn-E']);
    });

    it('should clamp negative target index to 0', () => {
      const result = reorderConnections(order, ['conn-C'], -1);
      expect(result[0]).toBe('conn-C');
    });
  });
});

describe('FileTreeProvider - handleDrag filtering', () => {
  /**
   * handleDrag only allows ConnectionTreeItem instances.
   * Simulate the filtering logic.
   */
  function filterDraggableItems(items: Array<{ type: string; id: string }>): string[] {
    return items
      .filter(item => item.type === 'connection')
      .map(item => item.id);
  }

  it('should only allow connection items to be dragged', () => {
    const items = [
      { type: 'connection', id: 'conn-1' },
      { type: 'file', id: 'file-1' },
      { type: 'connection', id: 'conn-2' },
      { type: 'folder', id: 'folder-1' },
    ];
    expect(filterDraggableItems(items)).toEqual(['conn-1', 'conn-2']);
  });

  it('should return empty array when no connection items', () => {
    const items = [
      { type: 'file', id: 'file-1' },
      { type: 'folder', id: 'folder-1' },
    ];
    expect(filterDraggableItems(items)).toEqual([]);
  });

  it('should handle single connection item', () => {
    const items = [{ type: 'connection', id: 'conn-1' }];
    expect(filterDraggableItems(items)).toEqual(['conn-1']);
  });

  it('should handle empty item list', () => {
    expect(filterDraggableItems([])).toEqual([]);
  });
});


// ============================================================================
// Change 7: Show Tree From Root
// ============================================================================

describe('FileTreeProvider - Change 7: Show Tree From Root', () => {
  let provider: FileTreeProvider;

  beforeEach(() => {
    mockGetConnection.mockReset();
    mockGetAllConnections.mockReset().mockReturnValue([]);
    mockGetAllConnectionsWithReconnecting.mockReset().mockReturnValue({ active: [], reconnecting: [] });
    mockEnqueue.mockReset().mockResolvedValue(undefined);
    mockStartActivity.mockReset().mockReturnValue('activity-1');
    mockCompleteActivity.mockReset();
    mockFailActivity.mockReset();
    mockCancelActivity.mockReset();
    mockRecordVisit.mockReset();
    mockGetFrequentFolders.mockReset().mockReturnValue([]);
    mockGetPreloadTargets.mockReset().mockReturnValue([]);
    mockIsPreloadingInProgress.mockReset().mockReturnValue(false);
    mockIsConnectionCancelled.mockReset().mockReturnValue(false);
    mockGetStatus.mockReset().mockReturnValue({ active: 0, queued: 0, completed: 0, total: 0, byPriority: {} });
    provider = new FileTreeProvider();
  });

  afterEach(() => {
    provider.dispose();
  });

  describe('setAutoExpandPaths()', () => {
    it('should store expand paths for a connection', () => {
      const expandPaths = new Set(['/home', '/home/user']);
      provider.setAutoExpandPaths('conn-1', expandPaths);
      // Expand paths are used internally by getChildren for auto-expand
      // We verify via the auto-expand behavior in getChildren tests
    });

    it('should merge with existing pending paths', () => {
      provider.setAutoExpandPaths('conn-1', new Set(['/home']));
      provider.setAutoExpandPaths('conn-1', new Set(['/var', '/var/log']));
      // Both /home and /var paths should be pending — verified via getChildren behavior
    });

    it('should handle multiple connections independently', () => {
      provider.setAutoExpandPaths('conn-1', new Set(['/home']));
      provider.setAutoExpandPaths('conn-2', new Set(['/opt']));
      // Each connection has its own pending expand paths
    });
  });

  describe('loadAncestorDirs()', () => {
    it('should load root directory first', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.listFiles.mockResolvedValue([]);

      await provider.loadAncestorDirs(mockConn as any, '/home/user');

      // Should call listFiles for /, /home, /home/user
      expect(mockConn.listFiles).toHaveBeenCalledWith('/');
    });

    it('should load all ancestor directories along the path', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.listFiles.mockResolvedValue([]);

      await provider.loadAncestorDirs(mockConn as any, '/home/user/projects');

      // Should load: /, /home, /home/user, /home/user/projects
      expect(mockConn.listFiles).toHaveBeenCalledWith('/');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user/projects');
    });

    it('should skip directories already in cache', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.listFiles.mockResolvedValue([]);

      // Pre-populate cache by loading root first
      await provider.loadAncestorDirs(mockConn as any, '/home');
      mockConn.listFiles.mockClear();

      // Now load ancestors to a deeper path - root and /home should be cached
      await provider.loadAncestorDirs(mockConn as any, '/home/user/data');

      // Should only load /home/user and /home/user/data (root and /home cached)
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user/data');
      expect(mockConn.listFiles).not.toHaveBeenCalledWith('/');
      expect(mockConn.listFiles).not.toHaveBeenCalledWith('/home');
    });

    it('should stop loading if an ancestor fails (permission denied)', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.listFiles
        .mockResolvedValueOnce([]) // /
        .mockRejectedValueOnce(new Error('Permission denied')) // /root
        .mockResolvedValueOnce([]); // should not be called

      await provider.loadAncestorDirs(mockConn as any, '/root/secret/files');

      // Should stop after /root fails
      expect(mockConn.listFiles).toHaveBeenCalledWith('/');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/root');
      expect(mockConn.listFiles).not.toHaveBeenCalledWith('/root/secret');
    });
  });

  describe('buildDirectoryItems() - tree item placement', () => {
    it('should NOT show any special navigation item when at root /', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });
      mockConn.listFiles.mockResolvedValue([
        createMockRemoteFile('dir1', { path: '/dir1', isDirectory: true, connectionId: 'conn-1' }),
      ]);

      provider.setCurrentPath('conn-1', '/');

      const rootItems = await provider.getChildren();
      const connItem = rootItems[0] as ConnectionTreeItem;
      const children = await provider.getChildren(connItem);

      // At root, no ParentFolderTreeItem should be shown
      const parentItem = children.find(c => c instanceof ParentFolderTreeItem);
      expect(parentItem).toBeUndefined();
    });

    it('should show ParentFolderTreeItem with currentPath when NOT at root', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      const files: IRemoteFile[] = [
        createMockRemoteFile('file1.ts', { path: '/home/user/file1.ts', connectionId: 'conn-1' }),
      ];
      mockConn.listFiles.mockResolvedValue(files);

      // Navigate to a non-root path
      provider.setCurrentPath('conn-1', '/home/user');

      const rootItems = await provider.getChildren();
      const connItem = rootItems[0] as ConnectionTreeItem;
      const children = await provider.getChildren(connItem);

      // ParentFolderTreeItem should carry currentPath for inline "Show tree from root" button
      const parentItem = children.find(c => c instanceof ParentFolderTreeItem) as ParentFolderTreeItem;
      expect(parentItem).toBeDefined();
      expect(parentItem.currentPath).toBe('/home/user');
    });

    it('should NOT show ParentFolderTreeItem when at root /', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      mockConn.listFiles.mockResolvedValue([]);
      provider.setCurrentPath('conn-1', '/');

      const rootItems = await provider.getChildren();
      const connItem = rootItems[0] as ConnectionTreeItem;
      const children = await provider.getChildren(connItem);

      const parentItem = children.find(c => c instanceof ParentFolderTreeItem);
      expect(parentItem).toBeUndefined();
    });

    it('should show ParentFolderTreeItem with currentPath when at home ~', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      mockConn.listFiles.mockResolvedValue([]);
      provider.setCurrentPath('conn-1', '~');

      const rootItems = await provider.getChildren();
      const connItem = rootItems[0] as ConnectionTreeItem;
      const children = await provider.getChildren(connItem);

      const parentItem = children.find(c => c instanceof ParentFolderTreeItem) as ParentFolderTreeItem;
      expect(parentItem).toBeDefined();
      expect(parentItem.currentPath).toBe('~');
    });
  });

  describe('getChildren(FileTreeItem) - auto-expand logic', () => {
    it('returns no placeholder rows for an empty folder', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.listFiles.mockResolvedValue([]);
      await provider.loadAncestorDirs(mockConn as any, '/empty');

      const emptyFolder = new FileTreeItem(
        createMockRemoteFile('empty', {
          path: '/empty',
          isDirectory: true,
          connectionId: 'conn-1',
        }),
        mockConn as any
      );

      expect(await provider.getChildren(emptyFolder)).toEqual([]);
    });

    it('names the directory path while its listing loads', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.listFiles.mockReturnValue(new Promise(() => undefined));
      const folder = new FileTreeItem(
        createMockRemoteFile('log', {
          path: '/var/log',
          isDirectory: true,
          connectionId: 'conn-1',
        }),
        mockConn as any
      );

      const children = await provider.getChildren(folder);

      expect(children).toHaveLength(1);
      expect(children[0]).toBeInstanceOf(LoadingTreeItem);
      expect(children[0].label).toBe('Loading /var/log...');
    });

    it('should auto-expand folders on the expand path', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);

      // Set up auto-expand paths
      const expandPaths = new Set(['/home', '/home/user']);
      provider.setAutoExpandPaths('conn-1', expandPaths);

      // Create a directory listing for /home with /home/user in it
      const homeDir: IRemoteFile = {
        name: 'home',
        path: '/home',
        isDirectory: true,
        size: 0,
        modifiedTime: Date.now(),
        connectionId: 'conn-1',
      };

      const userDir: IRemoteFile = {
        name: 'user',
        path: '/home/user',
        isDirectory: true,
        size: 0,
        modifiedTime: Date.now(),
        connectionId: 'conn-1',
      };

      const otherDir: IRemoteFile = {
        name: 'other',
        path: '/home/other',
        isDirectory: true,
        size: 0,
        modifiedTime: Date.now(),
        connectionId: 'conn-1',
      };

      // Pre-cache the /home directory so getChildren returns real items (not LoadingTreeItem)
      mockConn.listFiles.mockResolvedValue([userDir, otherDir]);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({ active: [mockConn], reconnecting: [] });
      provider.setCurrentPath('conn-1', '/home');
      // Wait for the background loadDirectory to complete
      await new Promise(resolve => setTimeout(resolve, 50));

      // Create a FileTreeItem for /home
      const homeItem = new FileTreeItem(homeDir, mockConn as any, false, false, false, true);

      // Get children of /home
      const children = await provider.getChildren(homeItem);

      // Find the 'user' item - it should be auto-expanded (shouldBeExpanded = true)
      const userItem = children.find(c =>
        c instanceof FileTreeItem && (c as FileTreeItem).file.path === '/home/user'
      ) as FileTreeItem | undefined;
      expect(userItem).toBeDefined();
      expect(userItem!.collapsibleState).toBe(vscode.TreeItemCollapsibleState.Expanded);

      // 'other' should NOT be auto-expanded
      const otherItem = children.find(c =>
        c instanceof FileTreeItem && (c as FileTreeItem).file.path === '/home/other'
      ) as FileTreeItem | undefined;
      expect(otherItem).toBeDefined();
      expect(otherItem!.collapsibleState).toBe(vscode.TreeItemCollapsibleState.Collapsed);
    });
  });
});


// ============================================================================
// Change 8: Smart Reveal
// ============================================================================

describe('FileTreeProvider - Change 8: Smart Reveal', () => {
  let provider: FileTreeProvider;

  beforeEach(() => {
    mockGetConnection.mockReset();
    mockGetAllConnections.mockReset().mockReturnValue([]);
    mockGetAllConnectionsWithReconnecting.mockReset().mockReturnValue({ active: [], reconnecting: [] });
    mockEnqueue.mockReset().mockResolvedValue(undefined);
    mockStartActivity.mockReset().mockReturnValue('activity-1');
    mockCompleteActivity.mockReset();
    mockFailActivity.mockReset();
    mockCancelActivity.mockReset();
    mockRecordVisit.mockReset();
    mockGetFrequentFolders.mockReset().mockReturnValue([]);
    mockGetPreloadTargets.mockReset().mockReturnValue([]);
    mockIsPreloadingInProgress.mockReset().mockReturnValue(false);
    mockIsConnectionCancelled.mockReset().mockReturnValue(false);
    mockGetStatus.mockReset().mockReturnValue({ active: 0, queued: 0, completed: 0, total: 0, byPriority: {} });
    provider = new FileTreeProvider();
  });

  afterEach(() => {
    provider.dispose();
  });

  /** A server that has these files, and the folders they are in; "~" is its home folder. */
  function serve(mockConn: any, home: string, files: string[]): void {
    mockConn.listFiles.mockImplementation(async (folder: string) => {
      const real = folder === '~' ? home : folder;
      const names = new Set(files.filter((f) => f.startsWith(path.posix.join(real, '/')))
        .map((f) => path.posix.relative(real, f).split('/')[0]));
      if (names.size === 0) { throw new Error('No such file'); }
      return [...names].map((name) => {
        const p = path.posix.join(real, name);
        return createMockRemoteFile(name, { path: p, isDirectory: !files.includes(p), connectionId: 'conn-1' });
      });
    });
  }

  describe('revealFile() - Case A: file under currentPath', () => {
    it('should load intermediate dirs and return FileTreeItem without changing currentPath', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.resolveHomePath.mockResolvedValue('/home/user');
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      // Set current path to ~ which resolves to /home/user
      provider.setCurrentPath('conn-1', '~');

      serve(mockConn, '/home/user', ['/home/user/projects/app.ts']);

      const result = await provider.revealFile('conn-1', '/home/user/projects/app.ts');

      expect(result).toBeDefined();
      expect(result!.file.path).toBe('/home/user/projects/app.ts');
      // currentPath should still be ~ (not changed to the parent of the revealed file)
      expect(provider.getCurrentPath('conn-1')).toBe('~');
    });

    it('should use cached parent if file is already visible', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);

      provider.setCurrentPath('conn-1', '/home/user');

      // Pre-cache the parent directory
      mockConn.listFiles.mockResolvedValue([
        createMockRemoteFile('readme.md', { path: '/home/user/readme.md', connectionId: 'conn-1' }),
      ]);

      // Trigger a load to populate cache
      await provider.getChildren(new ConnectionTreeItem(mockConn as any, '/home/user'));

      const result = await provider.revealFile('conn-1', '/home/user/readme.md');
      expect(result).toBeDefined();
      expect(result!.file.path).toBe('/home/user/readme.md');
    });
  });

  describe('revealFile() - Case B: file outside currentPath', () => {
    it('should navigate to root with auto-expand when file is outside currentPath', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.resolveHomePath.mockResolvedValue('/home/user');
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      provider.setCurrentPath('conn-1', '~');

      // File is at /var/log/app.log - outside of /home/user
      serve(mockConn, '/home/user', ['/home/user/a.txt', '/var/log/app.log']);

      const result = await provider.revealFile('conn-1', '/var/log/app.log');

      expect(result).toBeDefined();
      expect(result!.file.path).toBe('/var/log/app.log');
      // currentPath should now be / (root) — navigated to root with auto-expand
      expect(provider.getCurrentPath('conn-1')).toBe('/');
    });

    it('should return undefined if connection not found', async () => {
      mockGetConnection.mockReturnValue(undefined);

      const result = await provider.revealFile('nonexistent', '/some/file.ts');
      expect(result).toBeUndefined();
    });
  });

  describe('revealFile() - a listing older than the file', () => {
    const HOME = '/home/user';
    let files: string[];
    let mockConn: any;
    const listed = (folder: string): number =>
      mockConn.listFiles.mock.calls.filter((c: string[]) => c[0] === folder).length;
    /** Show a folder as the tree does: its listing is read and kept. */
    const load = (folder: string): Promise<unknown> => (provider as any).loadDirectory(mockConn, folder);

    beforeEach(async () => {
      files = [`${HOME}/sub/old.txt`, '/srv/a.txt'];
      mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.resolveHomePath.mockResolvedValue(HOME);
      serve(mockConn, HOME, files);
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({ active: [mockConn], reconnecting: [] });
      provider.setCurrentPath('conn-1', '~');
      await load('~');
      await load(`${HOME}/sub`);
      mockConn.listFiles.mockClear();
    });

    it('reads the folder again, once, and finds the file', async () => {
      files.push(`${HOME}/sub/new.txt`);
      expect((await provider.revealFile('conn-1', `${HOME}/sub/new.txt`))?.file.path).toBe(`${HOME}/sub/new.txt`);
      expect(listed(`${HOME}/sub`)).toBe(1);
      expect((provider as any).getCached('conn-1', `${HOME}/sub`).map((f: IRemoteFile) => f.name)).toEqual(['old.txt', 'new.txt']);
    });

    it('also when a folder above the file is new', async () => {
      files.push(`${HOME}/fresh/a.txt`);
      expect(await provider.revealFile('conn-1', `${HOME}/fresh/a.txt`)).toBeDefined();
      expect((provider as any).getCached('conn-1', '~').map((f: IRemoteFile) => f.name)).toEqual(['sub', 'fresh']);
    });

    it('checks the listing on screen: "~" is not the same as the home folder by its full name', async () => {
      files.push(`${HOME}/new.txt`);
      await load(HOME);
      expect(await provider.revealFile('conn-1', `${HOME}/new.txt`)).toBeDefined();
      expect((provider as any).getCached('conn-1', '~').map((f: IRemoteFile) => f.name)).toEqual(['sub', 'new.txt']);
    });

    it.each([`${HOME}/sub/gone.txt`, `${HOME}/gone/a.txt`, '/srv/gone.txt'])(
      '%s does not exist: no row to reveal, and the tree stays where it is',
      async (file) => {
        expect(await provider.revealFile('conn-1', file)).toBeUndefined();
        expect(provider.getCurrentPath('conn-1')).toBe('~');
        expect(mockConn.listFiles.mock.calls.length).toBeLessThanOrEqual(2);
      }
    );
  });

  describe('loadIntermediateDirs()', () => {
    it('should cache all directories between fromPath and toPath', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);

      // We access loadIntermediateDirs indirectly through revealFile Case A
      // But we can verify the caching behavior by checking listFiles calls

      mockConn.resolveHomePath.mockResolvedValue('/home');
      serve(mockConn, '/home', ['/home/user/projects/src/app.ts']);

      provider.setCurrentPath('conn-1', '~');
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      await provider.revealFile('conn-1', '/home/user/projects/src/app.ts');

      // Should have loaded intermediate directories from /home to /home/user/projects/src
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user/projects');
      expect(mockConn.listFiles).toHaveBeenCalledWith('/home/user/projects/src');
    });

    it('should stop loading on permission error', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(mockConn);
      mockConn.exec.mockResolvedValue('/\n');

      // /restricted throws permission denied
      mockConn.listFiles.mockImplementation(async (remotePath: string) => {
        if (remotePath === '/') {
          return [
            createMockRemoteFile('restricted', { path: '/restricted', isDirectory: true, connectionId: 'conn-1' }),
          ];
        }
        if (remotePath === '/restricted') {
          throw new Error('Permission denied');
        }
        return [];
      });

      provider.setCurrentPath('conn-1', '/');
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      // This should not throw - it gracefully handles permission errors
      const result = await provider.revealFile('conn-1', '/restricted/secret/file.txt');
      expect(result).toBeUndefined(); // no row to reveal: the caller tells the user
    });
  });

  describe('navigateToRootWithExpand() (via revealFile Case B)', () => {
    it('should navigate to root with both original and target paths as auto-expand', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.resolveHomePath.mockResolvedValue('/home/user');
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      serve(mockConn, '/home/user', ['/home/user/a.txt', '/var/log/app.log']);

      provider.setCurrentPath('conn-1', '~');

      // Reveal a file at /var/log/app.log (outside current path /home/user)
      await provider.revealFile('conn-1', '/var/log/app.log');

      // Current path should be / (root view)
      expect(provider.getCurrentPath('conn-1')).toBe('/');

      // Should have loaded ancestor dirs for both paths
      // For /home/user: /, /home, /home/user
      // For /var/log: /, /var, /var/log
      expect(mockConn.listFiles).toHaveBeenCalledWith('/');
    });

    it('should load ancestor directories for both original and target paths', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.resolveHomePath.mockResolvedValue('/home/admin');
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      serve(mockConn, '/home/admin', ['/home/admin/a.txt', '/etc/nginx/nginx.conf']);

      provider.setCurrentPath('conn-1', '~');

      // Reveal file at /etc/nginx/nginx.conf (outside /home/admin)
      await provider.revealFile('conn-1', '/etc/nginx/nginx.conf');

      // Should have loaded ancestor dirs for:
      // Original path /home/admin: /, /home, /home/admin
      // Target parent /etc/nginx: /, /etc, /etc/nginx
      const listFilesCalls = mockConn.listFiles.mock.calls.map((c: unknown[]) => c[0]);
      expect(listFilesCalls).toContain('/');
      expect(listFilesCalls).toContain('/home');
      expect(listFilesCalls).toContain('/home/admin');
      expect(listFilesCalls).toContain('/etc');
      expect(listFilesCalls).toContain('/etc/nginx');
    });
  });

  describe('revealFile() - edge cases', () => {
    it('should handle file at root level', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.exec.mockResolvedValue('/\n');
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      mockConn.listFiles.mockResolvedValue([
        createMockRemoteFile('etc', { path: '/etc', isDirectory: true, connectionId: 'conn-1' }),
      ]);

      // Current path is / and we reveal /etc/hosts
      provider.setCurrentPath('conn-1', '/');

      mockConn.listFiles.mockImplementation(async (remotePath: string) => {
        if (remotePath === '/') {
          return [createMockRemoteFile('etc', { path: '/etc', isDirectory: true, connectionId: 'conn-1' })];
        }
        if (remotePath === '/etc') {
          return [createMockRemoteFile('hosts', { path: '/etc/hosts', connectionId: 'conn-1' })];
        }
        return [];
      });

      const result = await provider.revealFile('conn-1', '/etc/hosts');
      expect(result).toBeDefined();
      expect(result!.file.path).toBe('/etc/hosts');
      // When already at /, it stays at / (Case A applies since all paths are under /)
      expect(provider.getCurrentPath('conn-1')).toBe('/');
    });

    it('should handle the case when exec fails to resolve home directory', async () => {
      const mockConn = createMockConnection({ id: 'conn-1' });
      mockConn.exec.mockRejectedValue(new Error('Connection lost'));
      mockGetConnection.mockReturnValue(mockConn);
      mockGetAllConnections.mockReturnValue([mockConn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({
        active: [mockConn],
        reconnecting: [],
      });

      serve(mockConn, '/home/user', ['/home/user/a.txt', '/var/log/app.log']);
      provider.setCurrentPath('conn-1', '~');

      // When exec fails, resolvedCurrentPath stays as ~
      // Since /var/log/app.log doesn't start with "~/", it will go to Case B (navigate to root)
      const result = await provider.revealFile('conn-1', '/var/log/app.log');
      expect(result).toBeDefined();
      expect(provider.getCurrentPath('conn-1')).toBe('/');
    });
  });

  // ==========================================================================
  // Issue #16: Expand All
  describe('Expand All support (issue #16)', () => {
    const dir = (p: string): IRemoteFile =>
      createMockRemoteFile(p.split('/').pop()!, { path: p, isDirectory: true, connectionId: 'conn-1' });

    function setup(listings: Record<string, IRemoteFile[]>) {
      const conn = createMockConnection({ id: 'conn-1' });
      mockGetAllConnections.mockReturnValue([conn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({ active: [conn], reconnecting: [] });
      for (const [p, files] of Object.entries(listings)) {
        (provider as any).setCache('conn-1', p, files);
      }
      return conn;
    }

    it('lists only folders that are loaded and reachable, parents first', () => {
      setup({
        '~': [dir('/home/u/a'), dir('/home/u/b')],
        '/home/u/a': [dir('/home/u/a/x')],
        '/home/u/a/x': [],
        '/elsewhere': [dir('/elsewhere/y')],
      });
      expect(provider.getLoadedFolders().map((f) => (f as FileTreeItem).file.path)).toEqual(['/home/u/a', '/home/u/a/x']);
    });

    it('returns the same row object each time, so a refresh still reaches the row on screen', async () => {
      const conn = setup({ '~': [] });
      const [first] = await provider.getChildren();
      provider.setCurrentPath('conn-1', '/var');
      const [second] = await provider.getChildren();
      expect(second).toBe(first);
      expect(second.description).toContain('/var');

      // A new connection object (after a reconnect) must not keep the dead one.
      const again = { ...conn };
      mockGetAllConnections.mockReturnValue([again]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({ active: [again], reconnecting: [] });
      const [third] = await provider.getChildren();
      expect((third as ConnectionTreeItem).connection).toBe(again);
    });
  });

  // Issue #7: getParent() ancestor chain must match the rendered tree so VS
  // Code's TreeView.reveal() can actually SELECT the file. When the tree root
  // is the default '~' (home), SFTP returns ABSOLUTE child paths, but
  // currentPath stays the literal '~'. getParent() must resolve '~' before
  // comparing, otherwise it emits phantom /home, /home/user nodes that are not
  // rendered and reveal() fails to select the file.
  // ==========================================================================
  describe('getParent() - reveal ancestor chain at default ~ root (issue #7)', () => {
    // Walk getParent() from `element` up to the root, collecting node ids.
    async function parentChain(provider: FileTreeProvider, element: any): Promise<string[]> {
      const chain: string[] = [element.id];
      let node: any = element;
      for (let i = 0; i < 12; i++) {
        const parent = await provider.getParent(node);
        if (!parent) { break; }
        chain.push((parent as any).id);
        node = parent;
      }
      return chain;
    }

    async function setupHomeTree(provider: FileTreeProvider, conn: any) {
      mockGetConnection.mockReturnValue(conn);
      mockGetAllConnections.mockReturnValue([conn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({ active: [conn], reconnecting: [] });
      // SFTP resolves '~' -> /home/user, so the home listing carries ABSOLUTE paths.
      conn.listFiles.mockImplementation(async (p: string) => {
        if (p === '~') {
          return [createMockRemoteFile('projects', { path: '/home/user/projects', isDirectory: true, connectionId: 'conn-1' })];
        }
        return [];
      });
      // Populate the '~' cache exactly as the connection node would when rendered.
      await provider.getChildren(new ConnectionTreeItem(conn as any, '~'));
    }

    it('returns the connection as the immediate parent of a direct-child folder (no phantom dirs)', async () => {
      const conn = createMockConnection({ id: 'conn-1' });
      await setupHomeTree(provider, conn);
      expect(provider.getCurrentPath('conn-1')).toBe('~');

      const projects: IRemoteFile = { name: 'projects', path: '/home/user/projects', isDirectory: true, size: 0, modifiedTime: 0, connectionId: 'conn-1' };
      const projectsItem = new FileTreeItem(projects, conn as any, false, false, false, false);

      const parent = await provider.getParent(projectsItem);
      expect(parent).toBeInstanceOf(ConnectionTreeItem);
      expect((parent as any).id).toBe('connection:conn-1');
    });

    it('produces a chain free of phantom /home and /home/user nodes for a nested file', async () => {
      const conn = createMockConnection({ id: 'conn-1' });
      await setupHomeTree(provider, conn);

      const appFile: IRemoteFile = { name: 'app.ts', path: '/home/user/projects/app.ts', isDirectory: false, size: 0, modifiedTime: 0, connectionId: 'conn-1' };
      const appItem = new FileTreeItem(appFile, conn as any, false, false, false, false);

      const chain = await parentChain(provider, appItem);

      // Correct chain: app.ts -> /home/user/projects -> connection
      expect(chain).toEqual([
        'file:conn-1:/home/user/projects/app.ts',
        'file:conn-1:/home/user/projects',
        'connection:conn-1',
      ]);
      expect(chain).not.toContain('file:conn-1:/home/user');
      expect(chain).not.toContain('file:conn-1:/home');
    });

    it('still works when currentPath is an absolute path', async () => {
      const conn = createMockConnection({ id: 'conn-1' });
      mockGetConnection.mockReturnValue(conn);
      provider.setCurrentPath('conn-1', '/home/user');

      const appFile: IRemoteFile = { name: 'app.ts', path: '/home/user/projects/app.ts', isDirectory: false, size: 0, modifiedTime: 0, connectionId: 'conn-1' };
      const appItem = new FileTreeItem(appFile, conn as any, false, false, false, false);

      const chain = await parentChain(provider, appItem);
      expect(chain).toEqual([
        'file:conn-1:/home/user/projects/app.ts',
        'file:conn-1:/home/user/projects',
        'connection:conn-1',
      ]);
    });

    // Regression for the already-visible fast path: when the parent dir is cached
    // under its ABSOLUTE key (e.g. preloaded) but the '~' listing is NOT cached,
    // revealFile() must still resolve the absolute home (via `echo ~`) so the later
    // getParent() walk has no phantom nodes.
    it('resolves home on the already-visible fast path so getParent has no phantoms', async () => {
      const conn = createMockConnection({ id: 'conn-1' });
      conn.resolveHomePath.mockResolvedValue('/home/user');
      mockGetConnection.mockReturnValue(conn);
      mockGetAllConnections.mockReturnValue([conn]);
      mockGetAllConnectionsWithReconnecting.mockReturnValue({ active: [conn], reconnecting: [] });
      provider.setCurrentPath('conn-1', '~');

      // Parent cached under ABSOLUTE path only — '~' listing is NOT cached.
      conn.listFiles.mockImplementation(async (p: string) => {
        if (p === '/home/user/projects') {
          return [createMockRemoteFile('app.ts', { path: '/home/user/projects/app.ts', connectionId: 'conn-1' })];
        }
        return [];
      });
      await provider.getChildren(new FileTreeItem(
        { name: 'projects', path: '/home/user/projects', isDirectory: true, size: 0, modifiedTime: 0, connectionId: 'conn-1' } as IRemoteFile,
        conn as any, false, false, false, false,
      ));

      // Fast path: parent is cached, so revealFile returns immediately — but it must
      // have shelled out `echo ~` first to learn the absolute home.
      const item = await provider.revealFile('conn-1', '/home/user/projects/app.ts');
      expect(item).toBeDefined();
      expect(conn.resolveHomePath).toHaveBeenCalled();

      const chain = await parentChain(provider, item);
      expect(chain[chain.length - 1]).toBe('connection:conn-1');
      expect(chain).not.toContain('file:conn-1:/home/user');
      expect(chain).not.toContain('file:conn-1:/home');
    });
  });
});


// ============================================================================
// Tree item constructors
// ============================================================================

describe('ParentFolderTreeItem', () => {
  it('should have correct properties', () => {
    const mockConn = createMockConnection({ id: 'conn-1' });
    const item = new ParentFolderTreeItem(mockConn as any, '/home', '/home/user');

    expect(item.label).toBe('..');
    expect(item.description).toBe('Go to parent folder');
    expect(item.contextValue).toBe('parentFolder');
    expect(item.parentPath).toBe('/home');
    expect(item.currentPath).toBe('/home/user');
    expect(item.command?.command).toBe('sshLite.goToPath');
    expect(item.command?.arguments).toEqual([mockConn, '/home']);
  });

  it('should default currentPath to parentPath when not specified', () => {
    const mockConn = createMockConnection({ id: 'conn-1' });
    const item = new ParentFolderTreeItem(mockConn as any, '/home');

    expect(item.parentPath).toBe('/home');
    expect(item.currentPath).toBe('/home');
  });

  it('uses the default foreground for parent navigation', () => {
    const mockConn = createMockConnection({ id: 'conn-1' });
    const item = new ParentFolderTreeItem(mockConn as any, '/home', '/home/user');

    expect((item.iconPath as vscode.ThemeIcon).id).toBe('arrow-up');
    expect((item.iconPath as vscode.ThemeIcon).color).toBeUndefined();
  });
});

describe('FileTreeProvider - Remote Files presentation', () => {
  it('uses a remote icon and path description for a connected root', () => {
    const connection = createMockConnection({ id: 'conn-1' });
    const item = new ConnectionTreeItem(connection as any, '/var');

    expect((item.iconPath as vscode.ThemeIcon).id).toBe('remote');
    expect(item.description).toContain('/var');
  });

  it('keeps reconnecting state and current path visible', () => {
    const connection = createMockConnection({ id: 'conn-1' });
    const item = new ReconnectingConnectionTreeItem(
      connection.id,
      connection.host,
      '/var',
      2
    );

    expect(item.description).toContain('Reconnecting');
    expect(item.description).toContain('/var');
  });

  it('distinguishes open, loading, and failed rows without replacing the file type', () => {
    const connection = createMockConnection({ id: 'conn-1' });
    const file = createMockRemoteFile('app.log', {
      path: '/var/app.log',
      isDirectory: false,
      connectionId: connection.id,
    });
    const open = new FileTreeItem(file, connection as any, false, true);
    const loading = new FileTreeItem(file, connection as any, false, false, true);
    const failed = new LoadErrorTreeItem('Permission denied', 'conn-1:/var');

    expect((open.iconPath as vscode.ThemeIcon).id).toBe('file');
    expect(open.description).toContain('Open');
    expect((loading.iconPath as vscode.ThemeIcon).id).toBe('sync~spin');
    expect(loading.description).toContain('/var/app.log');
    expect(failed.contextValue).toBe('loadError');
    expect(failed.label).toContain('Permission denied');
  });
});

// ============================================================================
// File drag-and-drop MOVE (issue #18: "no move file")
//
// Before the fix, handleDrag only serialized ConnectionTreeItem (connection
// reorder) and handleDrop only read the connection mime — so dragging a file
// or folder wrote no transfer data and the drop was a silent no-op. These
// tests pin the drag-to-move behaviour, including the cross-server case the
// reporter demonstrated (e-clothes.ru -> diapic.ru).
// ============================================================================

const FILE_MIME = 'application/vnd.code.tree.sshlite.file';
const CONNECTION_MIME = 'application/vnd.code.tree.sshlite.connection';

function basename(p: string): string {
  return p.substring(p.lastIndexOf('/') + 1);
}

function makeDataTransfer(): any {
  return new (vscode as any).DataTransfer();
}

function setFileTransfer(dt: any, entries: unknown): void {
  dt.set(FILE_MIME, new (vscode as any).DataTransferItem(entries));
}

describe('FileTreeProvider - file drag-and-drop move (issue #18)', () => {
  let provider: FileTreeProvider;
  let connA: any;
  let connB: any;

  beforeEach(() => {
    mockGetConnection.mockReset();
    mockGetAllConnections.mockReset().mockReturnValue([]);
    mockGetAllConnectionsWithReconnecting.mockReset().mockReturnValue({ active: [], reconnecting: [] });
    mockEnqueue.mockReset().mockResolvedValue(undefined);
    mockMoveRemoteSameHost.mockReset().mockResolvedValue(undefined);
    mockCopyRemoteCrossHost.mockReset().mockResolvedValue(undefined);
    mockDeleteRemotePath.mockReset().mockResolvedValue(undefined);
    mockNextCopyName.mockReset().mockImplementation((name: string) => name);
    (vscode.window.showWarningMessage as jest.Mock).mockReset().mockResolvedValue(undefined);
    (vscode.window.showErrorMessage as jest.Mock).mockReset().mockResolvedValue(undefined);

    connA = createMockConnection({ id: 'conn-A' });
    connA.host.name = 'serverA';
    connA.listFiles.mockResolvedValue([]);
    connB = createMockConnection({ id: 'conn-B' });
    connB.host.name = 'serverB';
    connB.listFiles.mockResolvedValue([]);

    mockGetConnection.mockImplementation((id: string) =>
      id === 'conn-A' ? connA : id === 'conn-B' ? connB : undefined);
    mockGetAllConnections.mockReturnValue([connA, connB]);

    provider = new FileTreeProvider();
  });

  afterEach(() => provider.dispose());

  function fileItem(conn: any, p: string, isDir = false): FileTreeItem {
    return new FileTreeItem(
      createMockRemoteFile(basename(p), { path: p, isDirectory: isDir, connectionId: conn.id }),
      conn as any
    );
  }

  it('handleDrag serializes dragged files into the file mime (was a silent no-op)', () => {
    const dt = makeDataTransfer();
    provider.handleDrag([fileItem(connA, '/home/a.txt')], dt, {} as any);
    const item = dt.get(FILE_MIME);
    expect(item).toBeDefined();
    expect(item.value).toEqual([
      { connectionId: 'conn-A', remotePath: '/home/a.txt', isDirectory: false, name: 'a.txt' },
    ]);
  });

  it('handleDrag still serializes connection items for reordering (no regression)', () => {
    const dt = makeDataTransfer();
    provider.handleDrag([new ConnectionTreeItem(connA as any)], dt, {} as any);
    expect(dt.get(CONNECTION_MIME)?.value).toEqual(['conn-A']);
    expect(dt.get(FILE_MIME)).toBeUndefined();
  });

  it('handleDrop moves a file into a folder on the SAME host via rename', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/src/a.txt', isDirectory: false, name: 'a.txt' }]);
    await provider.handleDrop(fileItem(connA, '/dst', true), dt, {} as any);
    expect(mockMoveRemoteSameHost).toHaveBeenCalledWith(connA, '/src/a.txt', '/dst/a.txt');
    expect(mockCopyRemoteCrossHost).not.toHaveBeenCalled();
    expect(mockDeleteRemotePath).not.toHaveBeenCalled();
  });

  it('handleDrop moves a file ACROSS hosts via copy + delete (issue #18 repro)', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{
      connectionId: 'conn-A', remotePath: '/e/public_html/index-copy.html', isDirectory: false, name: 'index-copy.html',
    }]);
    await provider.handleDrop(fileItem(connB, '/d/public_html/test', true), dt, {} as any);
    expect(mockCopyRemoteCrossHost).toHaveBeenCalledWith(
      connA, '/e/public_html/index-copy.html', connB, '/d/public_html/test/index-copy.html', false, expect.anything()
    );
    expect(mockDeleteRemotePath).toHaveBeenCalledWith(connA, '/e/public_html/index-copy.html', false);
    expect(mockMoveRemoteSameHost).not.toHaveBeenCalled();
  });

  it('handleDrop onto a connection node moves into that connection current folder', async () => {
    provider.setCurrentPath('conn-B', '/var/www');
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/src/a.txt', isDirectory: false, name: 'a.txt' }]);
    await provider.handleDrop(new ConnectionTreeItem(connB as any, '/var/www'), dt, {} as any);
    expect(mockCopyRemoteCrossHost).toHaveBeenCalledWith(
      connA, '/src/a.txt', connB, '/var/www/a.txt', false, expect.anything()
    );
  });

  it('handleDrop onto a file moves into that file containing folder', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/src/a.txt', isDirectory: false, name: 'a.txt' }]);
    await provider.handleDrop(fileItem(connB, '/dst/readme.md', false), dt, {} as any);
    expect(mockCopyRemoteCrossHost).toHaveBeenCalledWith(
      connA, '/src/a.txt', connB, '/dst/a.txt', false, expect.anything()
    );
  });

  it('handleDrop is a no-op when dropping a file into the folder it already lives in', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/dst/a.txt', isDirectory: false, name: 'a.txt' }]);
    await provider.handleDrop(fileItem(connA, '/dst', true), dt, {} as any);
    expect(mockMoveRemoteSameHost).not.toHaveBeenCalled();
    expect(mockCopyRemoteCrossHost).not.toHaveBeenCalled();
  });

  it('handleDrop refuses to move a folder into its own descendant', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/a/b', isDirectory: true, name: 'b' }]);
    await provider.handleDrop(fileItem(connA, '/a/b/c', true), dt, {} as any);
    expect(mockMoveRemoteSameHost).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalled();
  });

  it('handleDrop with no destination does not move (and is not a connection reorder)', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/src/a.txt', isDirectory: false, name: 'a.txt' }]);
    await provider.handleDrop(undefined, dt, {} as any);
    expect(mockMoveRemoteSameHost).not.toHaveBeenCalled();
    expect(mockCopyRemoteCrossHost).not.toHaveBeenCalled();
  });

  it('handleDrop refreshes destination and source folders after a cross-host move', async () => {
    const refreshSpy = jest.spyOn(provider, 'refreshFolder');
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/src/a.txt', isDirectory: false, name: 'a.txt' }]);
    await provider.handleDrop(fileItem(connB, '/dst', true), dt, {} as any);
    expect(refreshSpy).toHaveBeenCalledWith('conn-B', '/dst');
    expect(refreshSpy).toHaveBeenCalledWith('conn-A', '/src');
  });

  it('handleDrop onto the ".." parent row moves into the parent path', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [{ connectionId: 'conn-A', remotePath: '/a/b/c.txt', isDirectory: false, name: 'c.txt' }]);
    await provider.handleDrop(new ParentFolderTreeItem(connA as any, '/a'), dt, {} as any);
    expect(mockMoveRemoteSameHost).toHaveBeenCalledWith(connA, '/a/b/c.txt', '/a/c.txt');
  });

  it('handleDrop moves items from multiple source connections in one drop', async () => {
    const dt = makeDataTransfer();
    setFileTransfer(dt, [
      { connectionId: 'conn-A', remotePath: '/x/a.txt', isDirectory: false, name: 'a.txt' },
      { connectionId: 'conn-B', remotePath: '/y/b.txt', isDirectory: false, name: 'b.txt' },
    ]);
    // Drop onto a folder on conn-B: the conn-A item is cross-host, the conn-B item is same-host.
    await provider.handleDrop(fileItem(connB, '/dst', true), dt, {} as any);
    expect(mockCopyRemoteCrossHost).toHaveBeenCalledWith(connA, '/x/a.txt', connB, '/dst/a.txt', false, expect.anything());
    expect(mockDeleteRemotePath).toHaveBeenCalledWith(connA, '/x/a.txt', false);
    expect(mockMoveRemoteSameHost).toHaveBeenCalledWith(connB, '/y/b.txt', '/dst/b.txt');
  });
});


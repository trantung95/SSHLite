/**
 * AuditService tests, on real files in a temporary home folder: where the log is, what an entry
 * and a diff hold, and that the file stays small and readable for several VS Code windows.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clearMockConfig, setMockConfig, Uri, workspace } from '../__mocks__/vscode';

var mockHome = '';
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome }));

import { AuditEntry, AuditService } from './AuditService';

const mutableWorkspace = workspace as unknown as {
  workspaceFolders: Array<{ uri: Uri; name: string; index: number }>;
};

/** Like another VS Code window: it shares the file, not the memory. */
function resetAuditService(): AuditService {
  (AuditService as any)._instance = undefined;
  return AuditService.getInstance();
}

describe('AuditService', () => {
  let service: AuditService;
  let logFile: string;

  const upload = (remotePath: string, more: Partial<AuditEntry> = {}): Omit<AuditEntry, 'timestamp'> =>
    ({ action: 'upload', connectionId: 'c', hostName: 'S', username: 'u', remotePath, success: true, ...more });
  const stored = (): AuditEntry[] => JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const names = (): string[] => stored().map((e) => e.remotePath);

  beforeEach(() => {
    mockHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-lite-audit-'));
    logFile = path.join(mockHome, '.ssh-lite', 'audit.json');
    clearMockConfig();
    mutableWorkspace.workspaceFolders = [];
    service = resetAuditService();
  });

  afterEach(() => {
    fs.rmSync(mockHome, { recursive: true, force: true });
  });

  describe('audit log storage', () => {
    it('uses local home storage for a Remote-SSH workspace instead of raw fs on its remote path', () => {
      const remoteProject = path.join(mockHome, 'path-on-the-server');
      mutableWorkspace.workspaceFolders = [{
        uri: Uri.parse(`vscode-remote://ssh-remote+example/${remoteProject.replace(/\\/g, '/')}`),
        name: 'project',
        index: 0,
      }];
      resetAuditService().log(upload('/home/remote/file.txt'));

      expect(names()).toEqual(['/home/remote/file.txt']);
      expect(fs.existsSync(remoteProject)).toBe(false);
    });

    it('keeps audit logs beside a local file workspace', () => {
      const project = path.join(mockHome, 'project');
      fs.mkdirSync(project);
      mutableWorkspace.workspaceFolders = [{ uri: Uri.file(project), name: 'project', index: 0 }];
      resetAuditService().log(upload('/a'));

      logFile = path.join(project, '.vscode', 'ssh-lite-audit.json');
      expect(names()).toEqual(['/a']);
    });

    it('keeps a custom audit log path as the highest-priority override', () => {
      logFile = path.join(mockHome, 'custom.json');
      setMockConfig('sshLite.auditLogPath', logFile);
      mutableWorkspace.workspaceFolders = [{ uri: Uri.parse('vscode-remote://ssh-remote+example/x'), name: 'project', index: 0 }];
      resetAuditService().log(upload('/a'));
      expect(names()).toEqual(['/a']);
    });
  });

  describe('the log file', () => {
    it('is the same list as before, and an entry is added without writing the others again', () => {
      const old = Array.from({ length: 1500 }, (_, i) => ({ ...upload(`/old${i}`), timestamp: 't' }));
      fs.writeFileSync(logFile, JSON.stringify(old, null, 2));
      const before = fs.readFileSync(logFile, 'utf8');

      service.log(upload('/tệp "mới"\n[x]', { diff: '}]' }));
      service.log(upload('/last'));

      const text = fs.readFileSync(logFile, 'utf8');
      expect(text.startsWith(before.slice(0, -2))).toBe(true);
      expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2));
      expect(names().slice(-3)).toEqual(['/old1499', '/tệp "mới"\n[x]', '/last']);
    });

    it.each([['an empty list', '[]'], ['a spaced list', '[ \n ]\n\n'], ['an empty file', ''], ['only blanks', ' \r\n']])('starts from %s', (_, text) => {
      fs.writeFileSync(logFile, text);
      service.log(upload('/a'));
      service.log(upload('/b'));
      expect(names()).toEqual(['/a', '/b']);
    });

    it('keeps the entries of every window', async () => {
      const other = resetAuditService();
      service.log(upload('/1'));
      other.log(upload('/2'));
      service.log(upload('/3'));
      expect(names()).toEqual(['/1', '/2', '/3']);

      const copy = await other.exportLogs(path.join(mockHome, 'export.json'));
      expect(JSON.parse(fs.readFileSync(copy, 'utf8'))).toEqual(stored());
    });

    it.each([['cut in the middle', '[\n  {\n    "remotePath": "/a'], ['filled with zeros', '\0'.repeat(900)], ['only blanks at the end', `[{"a":1${' '.repeat(600)}`]])(
      'that is damaged (%s) is kept beside a new one, until the log is cleared', (_, text) => {
        fs.writeFileSync(logFile, text);
        service.log(upload('/new'));
        expect(names()).toEqual(['/new']);
        expect(fs.readFileSync(`${logFile}.damaged`, 'utf8')).toBe(text);

        service.clearLogs();
        expect(stored()).toEqual([]);
        expect(fs.existsSync(`${logFile}.damaged`)).toBe(false);
      });

    it('every damaged one is kept', () => {
      const folder = path.dirname(logFile);
      for (const text of ['[ first', '[ second', '[ third']) {
        fs.writeFileSync(logFile, text);
        service.log(upload('/new'));
      }
      expect(['', '-2', '-3'].map((n) => fs.readFileSync(`${logFile}.damaged${n}`, 'utf8'))).toEqual(['[ first', '[ second', '[ third']);
      fs.writeFileSync(`${logFile}.damaged.txt`, 'of someone else');
      service.clearLogs();
      expect(fs.readdirSync(folder)).toEqual(['audit.json', 'audit.json.damaged.txt']);
    });

    it('says that it cannot be exported when it cannot be read', async () => {
      fs.writeFileSync(logFile, '{"a": 1}');
      await expect(service.exportLogs(path.join(mockHome, 'export.json'))).rejects.toThrow('is not an audit log');
      expect(fs.existsSync(path.join(mockHome, 'export.json'))).toBe(false);
    });

    it('stays under its limit: the changed lines of old edits go first, and every entry stays', () => {
      (service as any).maxBytes = 80_000;
      for (let i = 0; i < 60; i++) {
        service.logEdit('c', 'S', 'u', `/f${i}`, '/tmp/f', 'x', `${i} ${'é'.repeat(2000)}`, true);
        expect(fs.statSync(logFile).size).toBeLessThanOrEqual(80_000);
      }
      const entries = stored();
      expect(entries.map((e) => e.remotePath)).toEqual(Array.from({ length: 60 }, (_, i) => `/f${i}`));
      expect(entries[0].diff).toBe('--- Summary: +0 added, -0 removed, ~1 changed ---\n(the changed lines were removed to keep the log small)');
      expect(entries[59].diff).toContain('+1: 59 éé');
      expect(fs.readdirSync(path.dirname(logFile))).toEqual(['audit.json']);
    });

    it('drops the oldest entries only when nothing else is left to remove', () => {
      (service as any).maxBytes = 10_000;
      for (let i = 0; i < 300; i++) { service.log(upload(`/f${i}`)); }
      const kept = names();
      expect(kept.length).toBeGreaterThan(20);
      expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => `/f${300 - kept.length + i}`));
    });

    it('a log that cannot be written does not stop the work', () => {
      setMockConfig('sshLite.auditLogPath', path.join(mockHome, 'no-such-folder', 'a.json'));
      const other = resetAuditService();
      expect(() => other.log(upload('/a'))).not.toThrow();
      expect(() => other.clearLogs()).toThrow(); // the command then says that it failed
    });
  });

  describe('while another window has the log', () => {
    // A living process of this computer: the parent of the tests
    const hold = (): void => fs.writeFileSync(`${logFile}.lock`, `${os.hostname()} ${process.platform}\n${process.ppid}\nx`);
    const giveBack = (): void => fs.rmSync(`${logFile}.lock`);

    beforeEach(() => {
      service.log(upload('/1'));
      hold();
    });
    afterEach(() => { clearTimeout((service as any).retry); });

    it('entries wait in memory, no operation waits long, and the next one writes them all', () => {
      const start = Date.now();
      for (let i = 2; i <= 40; i++) { service.log(upload(`/${i}`)); }
      expect(Date.now() - start).toBeLessThan(1500);
      expect(names()).toEqual(['/1']);
      expect(service.getRecentEntries()).toHaveLength(40);

      giveBack();
      service.log(upload('/41'));
      expect(names()).toEqual(Array.from({ length: 41 }, (_, i) => `/${i + 1}`));
      expect(service.getRecentEntries()).toHaveLength(41);
      expect(fs.readdirSync(path.dirname(logFile))).toEqual(['audit.json']);
    });

    it('it is tried again without another operation', async () => {
      service.log(upload('/2'));
      giveBack();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(names()).toEqual(['/1', '/2']);
    });

    it('nothing is lost when VS Code ends, or in an export', async () => {
      service.log(upload('/2'));
      const copy = await service.exportLogs(path.join(mockHome, 'export.json'));
      expect(JSON.parse(fs.readFileSync(copy, 'utf8')).map((e: AuditEntry) => e.remotePath)).toEqual(['/1', '/2']);
      expect(names()).toEqual(['/1']);
      service.dispose();
      expect(names()).toEqual(['/1', '/2']);
    }, 20_000);

    it('it is not cleared, and that is said', () => {
      service.log(upload('/2'));
      expect(() => service.clearLogs()).toThrow('Another VS Code window is writing to it');
      expect(service.getRecentEntries()).toHaveLength(2);
      giveBack();
      service.clearLogs();
      expect(service.getRecentEntries()).toEqual([]);
    });
  });

  it('a log that cannot be written for a while gets its entries later', () => {
    fs.mkdirSync(logFile); // in the way, as a program that has the file open is
    service.log(upload('/1'));
    service.log(upload('/2'));
    fs.rmdirSync(logFile);
    service.log(upload('/3'));
    expect(names()).toEqual(['/1', '/2', '/3']);
  });

  describe('getInstance', () => {
    it('should return singleton instance', () => {
      const a = AuditService.getInstance();
      const b = AuditService.getInstance();
      expect(a).toBe(b);
    });
  });

  describe('log', () => {
    it('should add entry with timestamp', () => {
      service.log({
        action: 'upload',
        connectionId: 'conn1',
        hostName: 'Server1',
        username: 'admin',
        remotePath: '/home/admin/file.ts',
        success: true,
      });

      const entries = service.getRecentEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0].timestamp).toBeDefined();
      expect(entries[0].action).toBe('upload');
      expect(entries[0].connectionId).toBe('conn1');
    });

    it('should include optional fields', () => {
      service.log({
        action: 'edit',
        connectionId: 'conn1',
        hostName: 'Server1',
        username: 'admin',
        remotePath: '/file.ts',
        localPath: '/tmp/file.ts',
        fileSize: 1024,
        bytesChanged: 50,
        success: true,
      });

      const entries = service.getRecentEntries();
      expect(entries[0].localPath).toBe('/tmp/file.ts');
      expect(entries[0].fileSize).toBe(1024);
      expect(entries[0].bytesChanged).toBe(50);
    });

    it('should log error entries', () => {
      service.log({
        action: 'delete',
        connectionId: 'conn1',
        hostName: 'Server1',
        username: 'admin',
        remotePath: '/protected/file.ts',
        success: false,
        error: 'Permission denied',
      });

      const entries = service.getRecentEntries();
      expect(entries[0].success).toBe(false);
      expect(entries[0].error).toBe('Permission denied');
    });
  });

  describe('logEdit', () => {
    it('should generate diff and log edit', () => {
      service.logEdit(
        'conn1', 'Server1', 'admin',
        '/file.ts', '/tmp/file.ts',
        'line1\nline2\nline3',
        'line1\nmodified\nline3',
        true
      );

      const entries = service.getRecentEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0].action).toBe('edit');
      expect(entries[0].diff).toBeDefined();
      expect(entries[0].diff).toContain('changed');
    });
  });

  describe('generateDiff', () => {
    it('should detect added lines', () => {
      const diff = service.generateDiff('line1', 'line1\nline2');
      expect(diff).toContain('+');
      expect(diff).toContain('added');
    });

    it('should detect removed lines', () => {
      const diff = service.generateDiff('line1\nline2', 'line1');
      expect(diff).toContain('-');
      expect(diff).toContain('removed');
    });

    it('should detect changed lines', () => {
      const diff = service.generateDiff('old line', 'new line');
      expect(diff).toContain('changed');
    });

    it('shows only the lines that were put in or taken out, with their numbers', () => {
      const text = 'a\nb\nc\nd';
      expect(service.generateDiff(text, 'new\n' + text)).toBe('--- Summary: +1 added, -0 removed, ~0 changed ---\n+1: new');
      expect(service.generateDiff(text, 'a\nd')).toBe('--- Summary: +0 added, -2 removed, ~0 changed ---\n-2: b\n-3: c');
      expect(service.generateDiff('a\na', 'a\na\na')).toBe('--- Summary: +1 added, -0 removed, ~0 changed ---\n+3: a');
      expect(service.generateDiff(text, 'a\nB\nx\nc\nd')).toBe('--- Summary: +1 added, -0 removed, ~1 changed ---\n-2: b\n+2: B\n+3: x');
    });

    it('should handle identical content', () => {
      const diff = service.generateDiff('same', 'same');
      expect(diff).toContain('+0 added');
      expect(diff).toContain('-0 removed');
      expect(diff).toContain('~0 changed');
    });

    it('should handle empty strings', () => {
      const diff = service.generateDiff('', 'new content');
      expect(diff).toContain('changed');
    });
  });

  describe('getRecentEntries', () => {
    it('should return last N entries', () => {
      for (let i = 0; i < 10; i++) {
        service.log({
          action: 'upload',
          connectionId: 'conn1',
          hostName: 'Server1',
          username: 'admin',
          remotePath: `/file${i}.ts`,
          success: true,
        });
      }

      const entries = service.getRecentEntries(3);
      expect(entries).toHaveLength(3);
      expect(entries[2].remotePath).toBe('/file9.ts');
    });

    it('should default to 50 entries', () => {
      const entries = service.getRecentEntries();
      expect(entries.length).toBeLessThanOrEqual(50);
    });
  });

  describe('getEntriesForFile', () => {
    it('should filter by remote path', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/file1.ts', success: true,
      });
      service.log({
        action: 'download', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/file2.ts', success: true,
      });
      service.log({
        action: 'edit', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/file1.ts', success: true,
      });

      const entries = service.getEntriesForFile('/file1.ts');
      expect(entries).toHaveLength(2);
      expect(entries.every(e => e.remotePath === '/file1.ts')).toBe(true);
    });
  });

  describe('getEntriesForConnection', () => {
    it('should filter by connection ID', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/file.ts', success: true,
      });
      service.log({
        action: 'upload', connectionId: 'conn2', hostName: 'S2',
        username: 'u', remotePath: '/file.ts', success: true,
      });

      const entries = service.getEntriesForConnection('conn1');
      expect(entries).toHaveLength(1);
      expect(entries[0].connectionId).toBe('conn1');
    });
  });

  describe('clearLogs', () => {
    it('should clear all entries', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/file.ts', success: true,
      });

      expect(service.getRecentEntries()).toHaveLength(1);

      service.clearLogs();

      expect(service.getRecentEntries()).toHaveLength(0);
    });
  });

  describe('multi-connection scenarios', () => {
    it('should track entries from multiple connections independently', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'Production',
        username: 'admin', remotePath: '/app.ts', success: true,
      });
      service.log({
        action: 'download', connectionId: 'conn2', hostName: 'Staging',
        username: 'deploy', remotePath: '/config.json', success: true,
      });
      service.log({
        action: 'edit', connectionId: 'conn3', hostName: 'Dev',
        username: 'dev', remotePath: '/test.ts', success: true,
      });

      expect(service.getRecentEntries()).toHaveLength(3);
      expect(service.getEntriesForConnection('conn1')).toHaveLength(1);
      expect(service.getEntriesForConnection('conn2')).toHaveLength(1);
      expect(service.getEntriesForConnection('conn3')).toHaveLength(1);
    });

    it('should filter by connection even when same file is on multiple servers', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'Prod',
        username: 'admin', remotePath: '/app.ts', success: true,
      });
      service.log({
        action: 'upload', connectionId: 'conn2', hostName: 'Staging',
        username: 'deploy', remotePath: '/app.ts', success: true,
      });

      const conn1Entries = service.getEntriesForConnection('conn1');
      const conn2Entries = service.getEntriesForConnection('conn2');

      expect(conn1Entries).toHaveLength(1);
      expect(conn1Entries[0].hostName).toBe('Prod');
      expect(conn2Entries).toHaveLength(1);
      expect(conn2Entries[0].hostName).toBe('Staging');
    });

    it('should track same file path from different connections in file filter', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/shared.ts', success: true,
      });
      service.log({
        action: 'upload', connectionId: 'conn2', hostName: 'S2',
        username: 'u', remotePath: '/shared.ts', success: true,
      });

      // getEntriesForFile returns both since same remote path
      const entries = service.getEntriesForFile('/shared.ts');
      expect(entries).toHaveLength(2);
      expect(entries[0].connectionId).toBe('conn1');
      expect(entries[1].connectionId).toBe('conn2');
    });

    it('should handle concurrent edits on different connections', () => {
      service.logEdit(
        'conn1', 'Prod', 'admin', '/app.ts', '/tmp/app.ts',
        'original', 'modified by conn1', true
      );
      service.logEdit(
        'conn2', 'Staging', 'deploy', '/app.ts', '/tmp/app.ts',
        'original', 'modified by conn2', true
      );

      const allEntries = service.getRecentEntries();
      expect(allEntries).toHaveLength(2);
      expect(allEntries.every(e => e.action === 'edit')).toBe(true);
    });

    it('should clear all entries from all connections at once', () => {
      service.log({
        action: 'upload', connectionId: 'conn1', hostName: 'S1',
        username: 'u', remotePath: '/f1.ts', success: true,
      });
      service.log({
        action: 'upload', connectionId: 'conn2', hostName: 'S2',
        username: 'u', remotePath: '/f2.ts', success: true,
      });

      service.clearLogs();

      expect(service.getEntriesForConnection('conn1')).toHaveLength(0);
      expect(service.getEntriesForConnection('conn2')).toHaveLength(0);
    });
  });
});

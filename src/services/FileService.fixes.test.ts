/**
 * Regression tests for the FileService hardening fixes:
 *  1. listServerBackups: quoted glob, exact-name filter, index-owner filter
 *  2. nextCopyName: folders have no extension
 *  3. copyRemoteSameHost: folder-into-itself refused before any exec (SSH too)
 *  4. downloadFolder: symlink / broken-link entries skipped and reported
 *  5. shellPath users: restore, delete-backup, preview, directory backup tar
 */

jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(true),
  mkdirSync: jest.fn(),
  writeFileSync: jest.fn(),
  readFileSync: jest.fn().mockReturnValue('{}'),
  readdirSync: jest.fn().mockReturnValue([]),
  unlinkSync: jest.fn(),
  statSync: jest.fn().mockReturnValue({ mtimeMs: Date.now(), isDirectory: () => false }),
  rmdirSync: jest.fn(),
}));

jest.mock('os', () => ({
  tmpdir: jest.fn().mockReturnValue('/tmp'),
  homedir: jest.fn().mockReturnValue('/home/test'),
  platform: jest.fn().mockReturnValue('linux'),
}));

var mockExec = jest.fn().mockResolvedValue('');
var mockReadFile = jest.fn().mockResolvedValue(Buffer.from('x'));
var mockStat = jest.fn();
var mockListFiles = jest.fn().mockResolvedValue([]);

var mockConnection = {
  id: 'c1',
  host: { name: 'H', host: 'h', port: 22, username: 'u' },
  state: 'connected',
  sudoMode: false,
  capabilities: { type: 'ssh', supportsExec: true, supportsShell: true, supportsPortForward: true, supportsNativeWatch: true, supportsSearch: true, supportsServerBackup: true, supportsSudo: true },
  get exec() { return mockExec; },
  get readFile() { return mockReadFile; },
  get stat() { return mockStat; },
  get listFiles() { return mockListFiles; },
  resolveHomePath: jest.fn().mockResolvedValue('/home/u'),
  rename: jest.fn(),
  mkdir: jest.fn(),
  writeFile: jest.fn(),
  deleteFile: jest.fn(),
};

jest.mock('../connection/ConnectionManager', () => ({
  ConnectionManager: {
    getInstance: jest.fn().mockImplementation(() => ({
      getConnection: jest.fn().mockReturnValue(mockConnection),
      getAllConnections: jest.fn().mockReturnValue([mockConnection]),
      onDidChangeConnections: jest.fn().mockReturnValue({ dispose: jest.fn() }),
    })),
  },
}));
jest.mock('./AuditService', () => ({
  AuditService: { getInstance: jest.fn().mockReturnValue({ log: jest.fn(), logEdit: jest.fn() }) },
}));
jest.mock('./FolderHistoryService', () => ({
  FolderHistoryService: { getInstance: jest.fn().mockReturnValue({ recordVisit: jest.fn(), getFrequentPaths: jest.fn().mockReturnValue([]) }) },
}));
jest.mock('./ProgressiveDownloadManager', () => ({
  ProgressiveDownloadManager: { getInstance: jest.fn().mockReturnValue({ shouldUseProgressiveDownload: jest.fn().mockReturnValue(false), startProgressiveDownload: jest.fn(), isDownloading: jest.fn().mockReturnValue(false), getLocalPath: jest.fn().mockReturnValue(undefined) }) },
}));
jest.mock('./PriorityQueueService', () => ({
  PriorityQueueService: { getInstance: jest.fn().mockReturnValue({ enqueue: jest.fn(), getStatus: jest.fn().mockReturnValue({ active: 0, queued: 0, completed: 0, total: 0, byPriority: {} }), cancelAll: jest.fn(), isProcessing: jest.fn().mockReturnValue(false), cancelConnection: jest.fn(), resetConnection: jest.fn(), isConnectionCancelled: jest.fn().mockReturnValue(false), getConnectionStatus: jest.fn().mockReturnValue({ active: 0, queued: 0, completed: 0, total: 0 }) }) },
  PreloadPriority: { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 },
}));
jest.mock('./ActivityService', () => ({
  ActivityService: { getInstance: jest.fn().mockReturnValue({ startActivity: jest.fn().mockReturnValue('act-1'), updateProgress: jest.fn(), completeActivity: jest.fn(), failActivity: jest.fn() }) },
}));
jest.mock('./CommandGuard', () => ({
  CommandGuard: { getInstance: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(''), upload: jest.fn().mockResolvedValue(undefined), download: jest.fn().mockResolvedValue(Buffer.from('')) }) },
}));

import * as fs from 'fs';
import { createHash } from 'crypto';
import * as vscode from 'vscode';
import { FileService } from './FileService';

const TS = '2026-01-19T12-30-45-123Z';
const BK = '/tmp/.ssh-lite-backups';

function resetFileService(): FileService {
  try { FileService.getInstance().dispose(); } catch { /* ignore */ }
  (FileService as any)._instance = undefined;
  return FileService.getInstance();
}

describe('FileService fixes', () => {
  let service: FileService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockExec.mockReset().mockResolvedValue('');
    mockReadFile.mockReset().mockResolvedValue(Buffer.from('x'));
    mockStat.mockReset();
    mockListFiles.mockReset().mockResolvedValue([]);
    service = resetFileService();
  });

  afterEach(() => {
    try { service.dispose(); } catch { /* ignore */ }
  });

  describe('listServerBackups', () => {
    /** What the server prints for one backup folder: `ls -ln` lines, then the index. */
    const folder = (dir: string, names: string[], index: string[] = []) => [
      `SSHLITE_FOLDER ${dir}`,
      ...names.map((n) => `-rw------- 1 1000 1000 1536 Jan 19 12:30 ./${n}`),
      'SSHLITE_INDEX', ...index, '',
    ].join('\n');

    it('quotes the name pattern so spaces, $(x), quotes and pattern characters stay literal', async () => {
      await service.listServerBackups(mockConnection as any, "/d/my $(x) it's [1]*.js");
      const cmd = mockExec.mock.calls[0][0] as string;
      expect(cmd).toContain(" 'my $(x) it'\\''s '\\\\'[1'\\\\']'\\\\'*_????-??-??T??-??-??-???Z.js'");
    });

    it('drops lines that are not backups', async () => {
      mockExec.mockResolvedValue(folder(BK, [`app_${TS}.js`, 'app_x.js']) + 'total 8\n');
      const res = await service.listServerBackups(mockConnection as any, '/d/app.js');
      expect(res.map((r) => r.path)).toEqual([`${BK}/app_${TS}.js`]);
    });

    it('drops backups the index assigns to a different directory, keeps unindexed ones, newest first', async () => {
      const mine = `app_${TS}.js`;
      const other = 'app_2026-01-20T12-30-45-123Z.js';
      const unindexed = 'app_2026-01-21T12-30-45-123Z.js';
      mockExec.mockResolvedValue(folder(BK, [mine, other, unindexed], [`/d1/app.js|${BK}/${mine}`, `/d2/app.js|${BK}/${other}`]));
      const res = await service.listServerBackups(mockConnection as any, '/d1/app.js');
      expect(res.map((r) => r.name)).toEqual([unindexed, mine]);
    });

    it('reads the private folder and the shared one of earlier versions in one exec', async () => {
      const name = `a|b  c_${TS}.txt`;
      mockExec.mockResolvedValue(
        folder(`${BK}-1000`, [name], [`/d/a|b  c.txt|${BK}-1000/${name}|-rwxr-x---`]) +
        folder(BK, [`.env_${TS}`], [`/d/.env|${BK}/.env_${TS}`]));
      const res = await service.listAllServerBackups(mockConnection as any);
      expect(mockExec).toHaveBeenCalledTimes(1);
      expect(res).toEqual([
        expect.objectContaining({ path: `${BK}-1000/${name}`, size: 1536, originalPath: '/d/a|b  c.txt', mode: '750', isDirectory: false }),
        expect.objectContaining({ path: `${BK}/.env_${TS}`, originalPath: '/d/.env', mode: undefined }),
      ]);
    });

    it('understands ls lines of BusyBox and of file systems with extra permission marks', async () => {
      mockExec.mockResolvedValue([
        `SSHLITE_FOLDER ${BK}`,
        `-rw-------    1 1000     1000            12 Dec 23 05:07 ./x_${TS}.txt`,
        `-rw-------. 1 1000 1000 13 Dec 23  2025 ./y_${TS}.tar.gz`,
        'SSHLITE_INDEX', ''].join('\n'));
      const res = await service.listAllServerBackups(mockConnection as any);
      expect(res.map((r) => [r.name, r.size, r.isDirectory])).toEqual([[`x_${TS}.txt`, 12, false], [`y_${TS}.tar.gz`, 13, true]]);
    });
  });

  describe('clearServerBackups', () => {
    it.each([
      ['some are left', 'SSHLITE_CLEARED 3 2\n', '2 of 3 backup(s) could not be deleted'],
      ['the server does not answer', '', 'did not confirm'],
    ])('does not report success when %s', async (_what, reply, message) => {
      mockExec.mockResolvedValue(reply);
      await expect(service.clearServerBackups(mockConnection as any)).rejects.toThrow(message);
    });

    it('returns the number that is gone', async () => {
      mockExec.mockResolvedValue('SSHLITE_CLEARED 3 0\n');
      expect(await service.clearServerBackups(mockConnection as any)).toBe(3);
    });
  });

  describe('showRestoredFiles', () => {
    const readFileSync = (fs.readFileSync as jest.Mock).getMockImplementation();
    const local = '/tmp/ssh-lite/a.txt';
    const other = { uri: vscode.Uri.file('/w/other.txt'), isDirty: true };
    const setup = (isDirty: boolean) => {
      const document = { uri: vscode.Uri.file(local), isDirty };
      (vscode.workspace as any).textDocuments = [other, document];
      const mapping = { connectionId: 'c1', remotePath: '/d/a.txt', localPath: local, originalContent: 'old' };
      (service as any).fileMappings.set(local, mapping);
      mockReadFile.mockResolvedValue(Buffer.from('restored'));
      // The local copy, and the record that the server had the same text
      const record = { remotePath: '/d/a.txt', connectionId: 'c1', lastAccess: 1, synced: createHash('sha256').update('old').digest('hex') };
      (fs.readFileSync as jest.Mock).mockImplementation((p: string) =>
        String(p).endsWith('.sshLite-metadata.json') ? JSON.stringify({ 'a.txt': record }) : Buffer.from('old'));
      return { document, mapping };
    };
    afterEach(() => {
      (fs.readFileSync as jest.Mock).mockReset().mockImplementation(readFileSync);
      (vscode.workspace as any).textDocuments = [];
      (vscode.window as any).activeTextEditor = undefined;
    });

    it('reverts the editor only when it is the active one: the command acts on that', async () => {
      const { document, mapping } = setup(false);
      (vscode.window as any).activeTextEditor = { document: other };
      await (service as any).showRestoredFiles(mockConnection, '/d');
      expect(fs.writeFileSync).toHaveBeenCalledWith(local, Buffer.from('restored'));
      expect(mapping.originalContent).toBe('restored');
      expect(vscode.commands.executeCommand).not.toHaveBeenCalled();

      (vscode.window as any).activeTextEditor = { document };
      await (service as any).showRestoredFiles(mockConnection, '/d');
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.action.files.revert');
    });

    it('leaves an editor with unsaved changes alone and says so', async () => {
      const { document, mapping } = setup(true);
      (vscode.window as any).activeTextEditor = { document };
      await (service as any).showRestoredFiles(mockConnection, '/d/a.txt');
      expect(fs.writeFileSync).not.toHaveBeenCalledWith(local, expect.anything());
      expect(mapping.originalContent).toBe('old');
      expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringMatching(/a\.txt.*unsaved changes/));
    });

    it('keeps text typed while the restored file is being read', async () => {
      const { document, mapping } = setup(false);
      (vscode.window as any).activeTextEditor = { document };
      mockReadFile.mockImplementationOnce(async () => { document.isDirty = true; return Buffer.from('restored'); });
      await (service as any).showRestoredFiles(mockConnection, '/d/a.txt');
      expect(fs.writeFileSync).not.toHaveBeenCalledWith(local, expect.anything());
      expect(mapping.originalContent).toBe('old');
      expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringMatching(/a\.txt.*unsaved changes/));
    });
  });

  describe('nextCopyName', () => {
    it('does not split a directory name at the dot', () => {
      expect(service.nextCopyName('my.folder', new Set(['my.folder']), true)).toBe('my.folder (copy)');
      expect(service.nextCopyName('my.folder', new Set(['my.folder', 'my.folder (copy)']), true)).toBe('my.folder (copy) 2');
    });
    it('still splits a file extension', () => {
      expect(service.nextCopyName('a.txt', new Set(['a.txt']))).toBe('a (copy).txt');
      expect(service.nextCopyName('a.txt', new Set(['a.txt']), false)).toBe('a (copy).txt');
    });
  });

  describe('copyRemoteSameHost folder-into-itself', () => {
    it.each([
      ['/data', '/data'],
      ['/data', '/data/x'],
      ['/data/', '/data/x/y'],
    ])('refuses %s -> %s before any exec on SSH', async (src, dest) => {
      await expect(service.copyRemoteSameHost(mockConnection as any, src, dest, true))
        .rejects.toThrow('Cannot copy a folder into itself.');
      expect(mockExec).not.toHaveBeenCalled();
    });

    it('allows a sibling with a shared name prefix', async () => {
      await service.copyRemoteSameHost(mockConnection as any, '/data', '/data2', true);
      expect(mockExec).toHaveBeenCalledTimes(1);
    });
  });

  describe('downloadFolder skipping links', () => {
    const entry = (name: string) => ({ name, path: `/r/d/${name}`, isDirectory: false, size: 1, modifiedTime: 0, connectionId: 'c1' });
    const root = { name: 'd', path: '/r/d', isDirectory: true, size: 0, modifiedTime: 0, connectionId: 'c1' };

    beforeEach(() => {
      (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file('/dest')]);
    });

    it('skips folder links and broken links, downloads the rest, and warns with the list', async () => {
      mockListFiles.mockResolvedValue([entry('good.txt'), entry('dirlink'), entry('dangling'), entry('zero'), entry('after.txt')]);
      mockReadFile.mockImplementation(async (p: string) => {
        if (/dirlink|dangling|zero/.test(p)) { throw new Error('read failed'); }
        return Buffer.from('ok');
      });
      mockStat.mockImplementation(async (p: string) => {
        if (p.endsWith('dirlink')) { return { isDirectory: true }; }
        if (p.endsWith('zero')) { return { isDirectory: false, isSpecial: true }; }
        throw new Error('no such file');
      });

      await service.downloadFolder(mockConnection as any, root as any);

      const written = (vscode.workspace.fs.writeFile as jest.Mock).mock.calls.map((c) => c[0].path);
      expect(written).toEqual([expect.stringContaining('good.txt'), expect.stringContaining('after.txt')]);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
      expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0]).toEqual([
        'Downloaded folder d, but 3 link(s), devices, pipes or sockets were not downloaded: ' +
        '/r/d/dirlink (link to a folder, not followed), /r/d/dangling (broken link), /r/d/zero (link to a device, pipe or socket)',
      ]);
      expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('never reads a device, pipe or socket: names it and downloads the rest', async () => {
      mockListFiles.mockResolvedValue([{ ...entry('app.sock'), isSpecial: true }, entry('after.txt')]);
      mockReadFile.mockResolvedValue(Buffer.from('ok'));

      await service.downloadFolder(mockConnection as any, root as any);

      expect(mockReadFile.mock.calls.map((c) => c[0])).toEqual(['/r/d/after.txt']);
      const [msg] = (vscode.window.showWarningMessage as jest.Mock).mock.calls[0];
      expect(msg).toContain('1 link(s), devices, pipes or sockets were not downloaded: /r/d/app.sock (device, pipe or socket)');
    });

    it('lists all names on request when there are more than three', async () => {
      const names = ['a', 'b', 'c', '[d](command:x)'];
      mockListFiles.mockResolvedValue(names.map((n) => ({ ...entry(n), isSpecial: true })));
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Show All');

      await service.downloadFolder(mockConnection as any, root as any);
      await new Promise((r) => setImmediate(r));

      const [msg, button] = (vscode.window.showWarningMessage as jest.Mock).mock.calls[0];
      expect([msg.endsWith('/r/d/c (device, pipe or socket) and 1 more'), button]).toEqual([true, 'Show All']);
      expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith({ content: names.map((n) => `/r/d/${n} (device, pipe or socket)`).join('\n') });
    });

    it('says why a pipe cannot be opened or downloaded, and does not touch it', async () => {
      const pipe = { ...entry('[a](command:x)'), isSpecial: true };
      await service.openRemoteFile(mockConnection as any, pipe as any);
      await service.downloadFileTo(mockConnection as any, pipe as any);

      const said = (vscode.window.showWarningMessage as jest.Mock).mock.calls.map((c) => c[0]);
      expect(said).toEqual([
        '"[a] (command:x)" is a device, pipe or socket. It cannot be opened as a file.',
        '"[a] (command:x)" is a device, pipe or socket. It cannot be downloaded.',
      ]);
      expect(mockReadFile).not.toHaveBeenCalled();
    });

    it('stops a copy to another server at a device, pipe or socket', async () => {
      mockListFiles.mockResolvedValue([{ ...entry('app.sock'), isSpecial: true }]);
      const other = { ...mockConnection, id: 'other', mkdir: jest.fn(async () => undefined) };
      await expect((service as any).copyFolderCrossHost(mockConnection, '/r/d', other, '/x')).rejects.toThrow('/r/d/app.sock is a device, pipe or socket');
    });

    it('still aborts on a read error when stat says it is a regular file', async () => {
      mockListFiles.mockResolvedValue([entry('bad.txt'), entry('after.txt')]);
      mockReadFile.mockRejectedValue(new Error('permission denied'));
      mockStat.mockResolvedValue({ isDirectory: false });

      await service.downloadFolder(mockConnection as any, root as any);

      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
      expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    });
  });

  describe('shell-quoted paths', () => {
    const backupFile = { name: `a_${TS}.txt`, path: `${BK}/a_${TS}.txt`, timestamp: new Date(), isDirectory: false };
    const backupDir = { name: `a_${TS}.tar.gz`, path: `${BK}/a_${TS}.tar.gz`, timestamp: new Date(), isDirectory: true };

    async function restore(backup: any, target: string, existsReply = 'not_exists') {
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue(target);
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Restore');
      mockExec.mockResolvedValue(existsReply);
      await (service as any).restoreBackupWithConfirmation(mockConnection as any, backup);
      return mockExec.mock.calls.map((c) => c[0] as string);
    }

    it('restore keeps $(touch x), backticks, spaces and quotes literal', async () => {
      const cmds = await restore(backupFile, "/d/$(touch x) `id` it's here");
      const lit = "'/d/$(touch x) `id` it'\\''s here'";
      expect(cmds[0]).toBe(`test -e ${lit} && echo "exists" || echo "not_exists"`);
      expect(cmds[1]).toBe(`mkdir -p -- '/d' && cp -- '${backupFile.path}' ${lit}`);
    });

    it('an empty answer restores to the recorded original path, and to nothing when there is none', async () => {
      const cmds = await restore({ ...backupFile, originalPath: '/etc/app/a.txt', mode: '755' }, '');
      expect(cmds[1]).toBe(`mkdir -p -- '/etc/app' && cp -- '${backupFile.path}' '/etc/app/a.txt' && chmod 755 '/etc/app/a.txt'`);
      mockExec.mockClear();
      expect(await restore(backupFile, '')).toEqual([]);
    });

    it('restore to a ~/ target resolves home, so the pre-restore backup sees the real file', async () => {
      const cmds = await restore(backupFile, '~/dir/f $x.txt');
      expect(cmds[0]).toContain(`'/home/u/dir/f $x.txt'`);
      expect(cmds.join('\n')).not.toContain("'~/");
    });

    it('restore does not overwrite when the promised pre-restore backup fails and the user cancels', async () => {
      (vscode.window.showInputBox as jest.Mock).mockResolvedValue('/d/a.txt');
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Restore').mockResolvedValueOnce(undefined);
      const spy = jest.spyOn(service as any, 'createServerBackup').mockResolvedValue(undefined);
      mockExec.mockResolvedValue('exists');
      await (service as any).restoreBackupWithConfirmation(mockConnection as any, backupFile);
      const cmds = mockExec.mock.calls.map((c) => c[0] as string);
      expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(
        expect.stringContaining('Could not back up'), expect.objectContaining({ modal: true }), 'Overwrite Without Backup');
      expect(cmds.some((c) => c.includes('cp --'))).toBe(false);
      spy.mockRestore();
    });

    it('shellPath maps bare ~ and ~/ prefixes through "$HOME"', async () => {
      expect((service as any).shellPath('~')).toBe('"$HOME"');
      expect((service as any).shellPath('~/')).toBe(`"$HOME"/''`);
      expect((service as any).shellPath("/a b/'c")).toBe("'/a b/'\\''c'");
    });

    it('directory backup restore extracts with tar -xzf <backup> -C <parent>', async () => {
      const cmds = await restore(backupDir, '/d/a/');
      expect(cmds[1]).toBe(`mkdir -p -- '/d' && tar -xzf '${backupDir.path}' -C '/d'`);
    });

    it('delete-backup uses rm -f -- with a quoted path', async () => {
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Delete');
      await (service as any).deleteBackup(mockConnection as any, { name: 'n', path: `${BK}/we ird$(x)'.txt` });
      expect(mockExec).toHaveBeenCalledWith(`rm -f -- '${BK}/we ird$(x)'\\''.txt'`);
    });

    it('preview uses head -n 1000 -- with a quoted path', async () => {
      mockExec.mockResolvedValue('line');
      await (service as any).previewLargeFile(mockConnection as any, { name: 'f', path: '/d/$(x) y.log', size: 1, isDirectory: false, modifiedTime: 0, connectionId: 'c1' });
      expect(mockExec).toHaveBeenCalledWith(`head -n 1000 -- '/d/$(x) y.log'`);
    });

    it('a backup of a file reads only regular files, as reading a pipe never ends', async () => {
      mockExec.mockResolvedValue('');
      expect(await service.createServerBackup(mockConnection as any, '/d/pipe')).toBeUndefined();
      expect(mockExec.mock.calls[0][0]).toContain('[ -f "$1" ] && cp -- "$1" "$b" && chmod');
    });

    it('files and folders of one name that are backed up in the same millisecond get backups with different names', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      mockExec.mockResolvedValue('');
      await Promise.all([
        ...['/a', '/b', '/c'].map((folder) => service.createServerBackup(mockConnection as any, `${folder}/index`)),
        ...['/a', '/b'].map((folder) => (service as any).createDirectoryBackup(mockConnection as any, `${folder}/index`)),
      ]);
      jest.spyOn(Date, 'now').mockRestore();
      const names = mockExec.mock.calls.map(([command]) => /index_[\dTZ-]+/.exec(command as string)![0]);
      expect(names).toHaveLength(5);
      expect(new Set(names).size).toBe(5);
    });

    it('createDirectoryBackup tars ./<dirname> so a dir named -x is not an option', async () => {
      mockExec.mockResolvedValue('ok');
      await (service as any).createDirectoryBackup(mockConnection as any, "/p/-x'y");
      const tarCmd = mockExec.mock.calls[0][0] as string;
      expect(tarCmd).toContain('tar -czf "$b" "./$4"');
      expect(tarCmd).toMatch(/ '\/p' '-x'\\''y'$/);
    });
  });
});

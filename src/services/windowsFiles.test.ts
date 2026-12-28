/** What needs no Windows server; the scripts themselves run in windows-server-files.test.ts. */
import { FileService } from './FileService';
import {
  backUpOnWindows, clearWindowsBackups, copyOnWindows, deleteOnWindows, deleteWindowsBackup, isWindowsDrive,
  listWindowsBackups, moveOnWindows, restoreOnWindows, windowsProperties,
} from './windowsFiles';

function serverThatAnswers(output: string, stderr = '', code = 0): any {
  return {
    id: 'w', host: { name: 'win' }, isWindowsServer: true,
    execWithExitCode: jest.fn(async () => ({ stdout: `SSHLITE_OUTPUT_START\n${output}`, stderr, code })),
  };
}

describe('windowsFiles', () => {
  it.each(['/', '/C:', '/C:/', 'C:', 'd:/', ''])('knows that %j is no folder but a drive', (path) => {
    expect(isWindowsDrive(path)).toBe(true);
  });

  it.each(['/C:/x', '/x', '/CC:'])('knows that %j is no drive', (path) => {
    expect(isWindowsDrive(path)).toBe(false);
  });

  it.each(['/C:', '/', '', 'relative', '/etc', '/C:x', '/C:/a/..', '/C:/a/../b', '/C:/.', '~'])(
    'never runs a script that removes or writes for the path %j', async (path) => {
      const server = serverThatAnswers('DELETED');
      const good = '/C:/Users/me/x';
      for (const run of [
        () => deleteOnWindows(server, path),
        () => copyOnWindows(server, path, good), () => copyOnWindows(server, good, path),
        () => moveOnWindows(server, path, good), () => moveOnWindows(server, good, path),
        () => restoreOnWindows(server, good, path), () => backUpOnWindows(server, path, 'x'),
      ]) {
        await expect(run()).rejects.toThrow();
      }
      expect(server.execWithExitCode).not.toHaveBeenCalled();
    });

  it('refuses to copy or move a folder into itself, whatever the case, but not next to itself', async () => {
    const server = serverThatAnswers('COPIED');
    await expect(copyOnWindows(server, '/C:/a', '/C:/A/b')).rejects.toThrow('into itself');
    await expect(moveOnWindows(server, '/C:/a', '/c:/a/b')).rejects.toThrow('into itself');
    await expect(copyOnWindows(server, '/C:/a', '/C:/ab')).resolves.toBeUndefined();
  });

  it('never takes a missing confirmation for success', async () => {
    const server = serverThatAnswers('');
    const [a, b] = ['/C:/a', '/C:/b'];
    await expect(deleteOnWindows(server, a)).rejects.toThrow('did not confirm');
    await expect(copyOnWindows(server, a, b)).rejects.toThrow('did not confirm');
    await expect(moveOnWindows(server, a, b)).resolves.toBe('connection lost during the move');
    await expect(backUpOnWindows(server, a, 'a_1')).rejects.toThrow('did not confirm');
    await expect(restoreOnWindows(server, a, b)).rejects.toThrow('not completely restored');
    await expect(clearWindowsBackups(server)).rejects.toThrow('did not confirm');
  });

  it('tells a move whose source stayed from a finished one, in readable paths', async () => {
    await expect(moveOnWindows(serverThatAnswers('MOVED'), '/C:/a', '/D:/a')).resolves.toBeUndefined();
    await expect(moveOnWindows(serverThatAnswers("KEPT Access to '\\\\?\\C:\\a' is denied."), '/C:/a', '/D:/a'))
      .resolves.toBe("Access to 'C:\\a' is denied.");
    await expect(deleteOnWindows(serverThatAnswers('', "Access to '\\\\?\\C:\\a' is denied.", 1), '/C:/a'))
      .rejects.toThrow("Access to 'C:\\a' is denied.");
  });

  it('reads the list of backups, newest first, and skips what is none', async () => {
    const server = serverThatAnswers([
      'C:\\Users\\me\\AppData\\Local\\ssh-lite-backups',
      'F|12|a_2026-01-02T03-04-05-678Z.txt|C:\\data\\a.txt',
      'D|345|dir_2026-02-02T03-04-05-678Z|C:\\data\\dir',
      'F|1|b_2025-01-02T03-04-05-678Z|',
      'F|1|mine.txt|', '',
    ].join('\n'));
    const folder = '/C:/Users/me/AppData/Local/ssh-lite-backups';
    await expect(listWindowsBackups(server)).resolves.toEqual([
      { name: 'dir_2026-02-02T03-04-05-678Z', path: `${folder}/dir_2026-02-02T03-04-05-678Z`, size: 345, isDirectory: true, timestamp: new Date('2026-02-02T03:04:05.678Z'), originalPath: '/C:/data/dir' },
      { name: 'a_2026-01-02T03-04-05-678Z.txt', path: `${folder}/a_2026-01-02T03-04-05-678Z.txt`, size: 12, isDirectory: false, timestamp: new Date('2026-01-02T03:04:05.678Z'), originalPath: '/C:/data/a.txt' },
      { name: 'b_2025-01-02T03-04-05-678Z', path: `${folder}/b_2025-01-02T03-04-05-678Z`, size: 1, isDirectory: false, timestamp: new Date('2025-01-02T03:04:05.678Z') },
    ]);
  });

  it('takes the last time in the name: the file may be a copy of a backup itself', async () => {
    const name = 'a_2020-01-02T03-04-05-678Z_2026-01-02T03-04-05-678Z.txt';
    const [backup] = await listWindowsBackups(serverThatAnswers(`C:\\b\nF|1|${name}|`));
    expect(backup.timestamp).toEqual(new Date('2026-01-02T03:04:05.678Z'));
  });

  it('says how a file is named now when only its case could not be changed', async () => {
    const server = { ...serverThatAnswers('MOVED'), capabilities: { supportsExec: true }, rename: async () => { throw new Error('Failure. It is now named /C:/a.txt.1f'); } };
    await expect((FileService.prototype as any).renameOrMoveOnServer(server, '/C:/A.txt', '/C:/a.txt')).rejects.toThrow('It is now named');
    expect(server.execWithExitCode).not.toHaveBeenCalled();
  });

  it('deletes a backup by its name only', async () => {
    const server = serverThatAnswers('');
    for (const name of ['..\\x', 'a/b', 'C:\\x']) {
      await expect(deleteWindowsBackup(server, name)).rejects.toThrow('not the name of a backup');
    }
    expect(server.execWithExitCode).not.toHaveBeenCalled();
  });

  it('shows a link with its target, and no size for a folder', async () => {
    const link = await windowsProperties(serverThatAnswers('True||Directory, ReparsePoint|PC\\me|c|m|a|Junction|D:\\x'), '/C:/j', String);
    expect(link.split('\n')[0]).toBe('Type:        Junction to D:\\x');
    const folder = await windowsProperties(serverThatAnswers('True||Directory||c|m|a||'), '/C:/d', String);
    expect(folder).toMatch(/^Type: +directory\nAttributes: +Directory\nOwner: +unknown\n/);
  });
});

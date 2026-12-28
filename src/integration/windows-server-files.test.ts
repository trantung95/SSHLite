/** Files, folders and backups on a real Windows server. What the server did is checked on its disk. */
import { ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import { FileService } from '../services/FileService';
import { copyOnWindows, deleteOnWindows, moveOnWindows, restoreOnWindows } from '../services/windowsFiles';
import type { IRemoteFile } from '../types';
import { withDestinationNames } from '../utils/destinationNames';
import { withServerCase } from '../utils/windowsServer';
import { connectWindows, describeWindowsServer, newFolder, remote } from './windowsServerHelpers';

const ODD_NAMES = [
  "a & echo x '.txt", '$(1+1) `n %PATH% ^.txt', 'é 日本 😀.txt', '[x] {y}#;,=.txt', ' leading.txt', '-dash.txt', '‘quote’.txt', '.hidden',
];

const attrib = (...args: string[]): string => execFileSync('attrib', args, { encoding: 'utf8', windowsHide: true });
const attributesOf = (file: string): string => attrib(file).slice(0, 20).replace(/\s/g, '');
/** Without the limit of 260 characters. */
const long = (p: string): string => `\\\\?\\${p}`;

/** Everything below a folder, with the text of each file. */
function tree(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (at: string, name: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = `${at}\\${entry.name}`;
      const rel = name ? `${name}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { result[rel] = `link to ${path.basename(fs.readlinkSync(full).replace(/\\+$/, ''))}`; }
      else if (entry.isDirectory()) { result[rel] = 'folder'; walk(full, rel); }
      else { result[rel] = fs.readFileSync(full, 'utf8'); }
    }
  };
  walk(long(dir), '');
  return result;
}

describeWindowsServer('Windows server: files', () => {
  let c: SSHConnection;
  let service: any;
  let dir: string;
  const lockers: ChildProcess[] = [];
  const errors = (): string[] => (vscode.window.showErrorMessage as jest.Mock).mock.calls.map((call) => String(call[0]));
  const r = (...names: string[]): string => [remote(dir), ...names].join('/');
  const l = (...names: string[]): string => path.join(dir, ...names);
  const file = (remotePath: string, isDirectory = false): IRemoteFile => ({
    name: remotePath.slice(remotePath.lastIndexOf('/') + 1), path: remotePath, isDirectory, size: 1, modifiedTime: 0, connectionId: c.id,
  });

  /** Another program has the file open and lets nobody else in. */
  async function lock(localPath: string): Promise<void> {
    const script = `$f=[IO.File]::Open('${localPath}','Open','Read','None');'ready';Start-Sleep 60`;
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true });
    lockers.push(child);
    await new Promise((resolve) => child.stdout.once('data', resolve));
  }

  beforeAll(async () => {
    c = await connectWindows();
    service = FileService.getInstance();
  });
  beforeEach(() => {
    dir = newFolder('files');
    for (const fn of ['showErrorMessage', 'showWarningMessage', 'showInputBox'] as const) {
      (vscode.window[fn] as jest.Mock).mockReset().mockResolvedValue(undefined);
    }
  });
  afterEach(async () => {
    await Promise.all(lockers.splice(0).map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); })));
  });
  afterAll(async () => { await c?.disconnect(); });

  describe('writing and deleting', () => {
    it('writes over hidden and system files, also with a shorter text, and keeps the marks', async () => {
      for (const mark of ['H', 'S']) {
        const name = `${mark}.txt`;
        fs.writeFileSync(l(name), 'a long old text');
        attrib(`+${mark}`, l(name));
        await c.writeFile(r(name), Buffer.from('new'));
        expect(fs.readFileSync(l(name), 'utf8')).toBe('new');
        expect(attributesOf(l(name))).toContain(mark);
        await c.writeFile(r(name), Buffer.alloc(0));
        expect(fs.readFileSync(l(name), 'utf8')).toBe('');
      }
    });

    it('does not write to a read-only file, but can delete it', async () => {
      fs.writeFileSync(l('ro.txt'), 'old');
      attrib('+R', l('ro.txt'));
      await expect(c.writeFile(r('ro.txt'), Buffer.from('new'))).rejects.toThrow('Permission denied');
      expect(fs.readFileSync(l('ro.txt'), 'utf8')).toBe('old');
      await c.deleteFile(r('ro.txt'));
      expect(fs.existsSync(l('ro.txt'))).toBe(false);
    });

    it('refuses names that Windows would store under another name, or nowhere', async () => {
      fs.writeFileSync(l('from.txt'), 'x');
      for (const name of ['a1:b.txt', 'trail.', 'space ', 'NUL', 'con.txt', 'a?b', 'x"y']) {
        await expect(c.writeFile(r(name), Buffer.from('x'))).rejects.toThrow(/Windows/);
        await expect(c.mkdir(r(name))).rejects.toThrow(/Windows/);
        await expect(c.rename(r('from.txt'), r(name))).rejects.toThrow(/Windows/);
      }
      expect(tree(dir)).toEqual({ 'from.txt': 'x' });
    });

    it('says in the input box of a new file, a new folder and a rename why a name is not possible', async () => {
      const problems: unknown[] = [];
      (vscode.window.showInputBox as jest.Mock).mockImplementation(async (options) => {
        problems.push(options.validateInput('a:b'), options.validateInput('fine.txt'));
        return undefined;
      });
      await service.createFile(c, r());
      await service.createFolder(c, r());
      await service.renameRemote(c, file(r('old.txt')));
      expect(problems).toEqual(Array(3).fill(['Windows does not allow : in a name', null]).flat());
    });
  });

  describe('renaming', () => {
    it('changes only the case of a file and of a folder', async () => {
      fs.writeFileSync(l('File.txt'), 'x');
      fs.mkdirSync(l('Folder'));
      fs.writeFileSync(l('Folder', 'in.txt'), 'y');
      for (const [from, to, isDirectory] of [['File.txt', 'FILE.txt', false], ['Folder', 'folder', true]] as const) {
        (vscode.window.showInputBox as jest.Mock).mockResolvedValueOnce(to);
        await expect(service.renameRemote(c, file(r(from), isDirectory))).resolves.toBe(r(to));
      }
      expect(tree(dir)).toEqual({ 'FILE.txt': 'x', folder: 'folder', 'folder/in.txt': 'y' });
    });

    it('leaves both files alone when the name belongs to another file', async () => {
      fs.writeFileSync(l('a.txt'), 'a');
      fs.writeFileSync(l('B.txt'), 'b');
      await expect(c.rename(r('a.txt'), r('b.txt'))).rejects.toThrow(/Failed to rename/);
      expect(tree(dir)).toEqual({ 'a.txt': 'a', 'B.txt': 'b' });
    });
  });

  describe('reading lines', () => {
    const lines = Array.from({ length: 30000 }, (_, i) => `line ${i + 1} é 日本`);
    const cases: Array<[string, Buffer]> = [
      ['UTF-8', Buffer.from(lines.join('\n') + '\n')],
      ['Windows line ends, no last one', Buffer.from(lines.join('\r\n'))],
      ['UTF-16', Buffer.from('\ufeff' + lines.join('\r\n') + '\r\n', 'utf16le')],
      ['UTF-16 big endian', Buffer.from('\ufeff' + lines.join('\n') + '\n', 'utf16le').swap16()],
    ];
    it.each(cases)('gives the first, the last and the middle ones of a file: %s', async (_name, content) => {
      fs.writeFileSync(l('log.txt'), content);
      const split = (text: string): string[] => text.replace(/\r?\n$/, '').split(/\r?\n/);
      expect(split(await c.readFileFirstLines(r('log.txt'), 1000))).toEqual(lines.slice(0, 1000));
      expect(split(await c.readFileLastLines(r('log.txt'), 25000))).toEqual(lines.slice(-25000));
      expect(split(await c.readFileLastLines(r('log.txt'), 1))).toEqual(lines.slice(-1));
      expect(split(await c.readFileLastLines(r('log.txt'), 90000))).toEqual(lines);
      expect(split(await c.readFileLineRange(r('log.txt'), 20000, 20003))).toEqual(lines.slice(19999, 20003));
    });

    it('handles empty, short and missing files', async () => {
      fs.writeFileSync(l('empty'), '');
      fs.writeFileSync(l('one'), 'only');
      await expect(c.readFileLastLines(r('empty'), 5)).resolves.toBe('');
      await expect(c.readFileFirstLines(r('empty'), 5)).resolves.toBe('');
      await expect(c.readFileLastLines(r('one'), 5)).resolves.toBe('only');
      await expect(c.readFileLineRange(r('one'), 3, 9)).resolves.toBe('');
      await expect(c.readFileLastLines(r('none'), 5)).rejects.toThrow(/No such file/);
    });

    it('shows them for a large file', async () => {
      fs.writeFileSync(l('big & x.log'), lines.join('\r\n'));
      const shown: string[] = [];
      (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (p: string) => {
        shown.push(fs.readFileSync(p, 'utf8'));
        return {};
      });
      const pick = vscode.window.showQuickPick as jest.Mock;
      await service.previewLargeFile(c, file(r('big & x.log')));
      for (const label of ['tail -n 500', 'head -n 100', 'Custom range']) {
        pick.mockImplementationOnce(async (items: Array<{ label: string }>) => items.find((i) => i.label === label));
        (vscode.window.showInputBox as jest.Mock).mockResolvedValue('5,6');
        await service.viewLargeFileRemote(c, file(r('big & x.log')));
      }
      expect(errors()).toEqual([]);
      expect(shown[0]).toContain('line 1000 é');
      expect(shown[0]).not.toContain('line 1001 é');
      expect(shown[1].split('\r\n')).toEqual(lines.slice(-500));
      expect(shown[2].trimEnd().split('\r\n')).toEqual(lines.slice(0, 100));
      expect(shown[3].trimEnd().split('\r\n')).toEqual(lines.slice(4, 6));
    });
  });

  /** A folder with everything that makes copying and deleting hard, and a folder it links to. */
  function makeHardFolder(name: string): Record<string, string> {
    const at = l(name);
    fs.mkdirSync(path.join(at, 'sub', 'empty'), { recursive: true });
    ODD_NAMES.forEach((n) => fs.writeFileSync(path.join(at, n), `text of ${n}`));
    fs.writeFileSync(path.join(at, 'sub', 'ro.txt'), 'ro');
    attrib('+R', '+H', path.join(at, 'sub', 'ro.txt'));
    const deep = path.join(at, 'x'.repeat(100), 'y'.repeat(100), 'z'.repeat(100));
    fs.mkdirSync(long(deep), { recursive: true });
    fs.writeFileSync(long(path.join(deep, 'deep.txt')), 'deep');
    if (!fs.existsSync(l('outside'))) {
      fs.mkdirSync(l('outside'));
      fs.writeFileSync(l('outside', 'keep.txt'), 'keep');
    }
    fs.symlinkSync(l('outside'), path.join(at, 'junction'), 'junction');
    return tree(at);
  }

  describe('copying and deleting folders', () => {
    it('copies everything, links as links, and keeps the marks of a file', async () => {
      const content = makeHardFolder("it's & a [folder]");
      await service.copyRemoteSameHost(c, r("it's & a [folder]"), r('copy %OS% $x'), true);
      expect(tree(l('copy %OS% $x'))).toEqual(content);
      expect(content.junction).toBe('link to outside');
      expect(attributesOf(l('copy %OS% $x', 'sub', 'ro.txt'))).toMatch(/H.*R|R.*H/);
    });

    it.each(ODD_NAMES)('copies and deletes a file named %s', async (name) => {
      fs.writeFileSync(l(name), 'x');
      await service.copyRemoteSameHost(c, r(name), r(`copy of ${name}`), false);
      expect(fs.readFileSync(l(`copy of ${name}`), 'utf8')).toBe('x');
      await service.deleteRemotePath(c, r(name), false);
      expect(tree(dir)).toEqual({ [`copy of ${name}`]: 'x' });
    });

    it('never copies over something, into itself, or into a folder that is not there', async () => {
      fs.mkdirSync(l('src'));
      fs.writeFileSync(l('src', 'a.txt'), 'a');
      fs.writeFileSync(l('there.txt'), 'there');
      const before = tree(dir);
      await expect(service.copyRemoteSameHost(c, r('src', 'a.txt'), r('THERE.txt'), false)).rejects.toThrow('already exists');
      await expect(service.copyRemoteSameHost(c, r('src'), r('SRC', 'x'), true)).rejects.toThrow('into itself');
      await expect(service.copyRemoteSameHost(c, r('src'), r('none', 'x'), true)).rejects.toThrow('does not exist');
      await expect(service.copyRemoteSameHost(c, r('gone'), r('x'), true)).rejects.toThrow('No such file');
      expect(tree(dir)).toEqual(before);
    });

    it('leaves no half copy behind when a file cannot be read', async () => {
      fs.mkdirSync(l('src'));
      fs.writeFileSync(l('src', 'a.txt'), 'a');
      fs.writeFileSync(l('src', 'locked.txt'), 'b');
      await lock(l('src', 'locked.txt'));
      const failure = service.copyRemoteSameHost(c, r('src'), r('copy'), true);
      await expect(failure).rejects.toThrow(/being used by another process/);
      await expect(failure).rejects.not.toThrow(/\\\\\?\\/);
      expect(fs.readdirSync(dir)).toEqual(['src']);
    });

    it('deletes a folder with read-only files, long paths and links, but not what the links point to', async () => {
      for (const [name, remove] of [
        ['one', () => service.deleteRemotePath(c, r('one'), true)],
        ['two', () => service.deleteRemote(c, file(r('two'), true), { skipConfirm: true, createBackup: false })],
      ] as const) {
        makeHardFolder(name);
        await remove();
      }
      expect(errors()).toEqual([]);
      expect(tree(dir)).toEqual({ outside: 'folder', 'outside/keep.txt': 'keep' });
    });

    it('does not delete a drive', async () => {
      const run = jest.spyOn(c, 'execWithExitCode');
      for (const drive of ['/Q:', '/Q:/', '/']) {
        await expect(service.deleteRemotePath(c, drive, true)).rejects.toThrow('is a drive');
      }
      await expect(service.deleteRemote(c, file('/Q:', true), { skipConfirm: true })).resolves.toBe(false);
      expect(run).not.toHaveBeenCalled();
      run.mockRestore();
    });
  });

  // The repository and the temporary folder are on two drives on some computers only
  const otherDrive = path.parse(process.cwd()).root.toLowerCase() !== path.parse(process.env.SSHLITE_TEST_ROOT ?? '').root.toLowerCase();
  (otherDrive ? describe : describe.skip)('moving to another drive', () => {
    let far: string;
    beforeEach(() => { far = fs.mkdtempSync(path.join(process.cwd(), '.sshlite-win-test-')); });
    afterEach(async () => {
      await Promise.all(lockers.splice(0).map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); })));
      fs.rmSync(long(far), { recursive: true, force: true });
    });

    it('moves a file and a folder with everything in it', async () => {
      const content = makeHardFolder('src');
      fs.writeFileSync(l('é & x.txt'), 'one');
      await service.moveRemoteSameHost(c, r('src'), `${remote(far)}/moved [1]`);
      await service.moveRemoteSameHost(c, r('é & x.txt'), `${remote(far)}/é & y.txt`);
      expect(tree(path.join(far, 'moved [1]'))).toEqual(content);
      expect(fs.readFileSync(path.join(far, 'é & y.txt'), 'utf8')).toBe('one');
      expect(tree(dir)).toEqual({ outside: 'folder', 'outside/keep.txt': 'keep' });
    });

    it('does not move over an existing file, and says why', async () => {
      fs.writeFileSync(l('a.txt'), 'a');
      fs.writeFileSync(path.join(far, 'b.txt'), 'b');
      await expect(service.moveRemoteSameHost(c, r('a.txt'), `${remote(far)}/b.txt`)).rejects.toThrow('already exists');
      await expect(service.moveRemoteSameHost(c, r('a.txt'), `${remote(far)}/none/b.txt`)).rejects.toThrow('does not exist');
      expect([tree(dir), tree(far)]).toEqual([{ 'a.txt': 'a' }, { 'b.txt': 'b' }]);
    });

    it('keeps the source, and nothing else, when a file in it is locked', async () => {
      fs.mkdirSync(l('src'));
      fs.writeFileSync(l('src', 'a.txt'), 'a');
      fs.writeFileSync(l('src', 'locked.txt'), 'b');
      await lock(l('src', 'locked.txt'));
      await expect(service.moveRemoteSameHost(c, r('src'), `${remote(far)}/src`)).rejects.toThrow(/being used/);
      expect(fs.readdirSync(l('src'))).toEqual(['a.txt', 'locked.txt']);
      expect(fs.readdirSync(far)).toEqual([]);
    });
  });

  it('says why a file cannot be moved on the same drive', async () => {
    fs.writeFileSync(l('a.txt'), 'a');
    fs.writeFileSync(l('b.txt'), 'b');
    await expect(service.moveRemoteSameHost(c, r('a.txt'), r('b.txt'))).rejects.toThrow('already exists');
    await lock(l('a.txt'));
    await expect(service.moveRemoteSameHost(c, r('a.txt'), r('c.txt'))).rejects.toThrow(/being used|denied/);
  });

  it('gives a pasted file a new name when only the case differs', async () => {
    fs.writeFileSync(l('Report.txt'), 'x');
    await withDestinationNames(c, r(), async (names) => {
      expect(service.nextCopyName('report.txt', names)).toBe('report (copy).txt');
      names.add('New.txt');
      expect(service.nextCopyName('NEW.txt', names)).toBe('NEW (copy).txt');
      expect(service.nextCopyName('other.txt', names)).toBe('other.txt');
    });
  });

  it('refuses a folder from a Unix server in which two files would become one', async () => {
    const entry = (name: string): IRemoteFile => file(`/src/${name}`);
    const unix = { id: 'unix', host: { name: 'unix' }, listFiles: async () => [entry('A.txt'), entry('a.txt')], readFile: async () => Buffer.from('x') };
    await expect(service.copyRemoteCrossHost(unix, '/src', c, r('dest'), true)).rejects.toThrow('cannot keep both "A.txt" and "a.txt"');
    expect(tree(dir)).toEqual({ dest: 'folder' });
  });

  describe('links to folders', () => {
    beforeEach(() => {
      fs.mkdirSync(l('src', 'sub'), { recursive: true });
      fs.writeFileSync(l('src', 'sub', 'a.txt'), 'a');
      fs.symlinkSync(l('src'), l('src', 'loop'), 'junction');
    });

    it('are told apart from folders', async () => {
      const found = await Promise.all([r('src'), r('src', 'sub'), r('src', 'loop')].map((p) => c.isFolderLink(p)));
      expect(found).toEqual([false, false, true]);
      await expect(c.isFolderLink(r('none'))).rejects.toThrow('No such file');
    });

    it('are skipped and reported by a download, which would never end otherwise', async () => {
      const made: string[] = [];
      const skipped: Array<{ path: string; reason: string }> = [];
      const remember = async (uri: vscode.Uri): Promise<void> => { made.push(uri.fsPath.replace(/\\/g, '/').replace(/^.*\/target/, '')); };
      const fsMock = vscode.workspace.fs as unknown as Record<string, jest.Mock>;
      fsMock.createDirectory = jest.fn(remember);
      fsMock.writeFile = jest.fn(remember);
      await service.downloadFolderRecursive(c, r('src'), vscode.Uri.file(l('target')), { report: () => undefined }, { count: 0 }, skipped);
      expect(made).toEqual(['', '/sub', '/sub/a.txt']);
      expect(skipped).toEqual([{ path: r('src', 'loop'), reason: 'link to a folder, not followed' }]);
    });

    it('stop a copy to another server', async () => {
      const made: string[] = [];
      const other = { id: 'other', host: { name: 'other' }, mkdir: async (p: string) => { made.push(p); }, writeFile: async () => undefined };
      await expect(service.copyFolderCrossHost(c, r('src'), other, '/dest')).rejects.toThrow('src/loop is a link to a folder');
      expect(made.length).toBeLessThan(3);
    });
  });

  it('moves to a typed Windows path, and uses the names of the folders as the server has them', async () => {
    fs.mkdirSync(l('Target'));
    fs.writeFileSync(l('a.txt'), 'a');
    (vscode.window.showInputBox as jest.Mock).mockImplementationOnce(async (options) => {
      expect(options.validateInput(l('target', 'B.txt'))).toBeNull();
      expect(options.validateInput('B.txt')).toEqual(expect.any(String));
      return l('TARGET', 'B.txt').replace(/^C:/i, 'c:');
    });
    await expect(service.moveRemote(c, file(r('a.txt')))).resolves.toBe(r('Target', 'B.txt'));
    (vscode.window.showInputBox as jest.Mock).mockResolvedValueOnce(l('target', 'b.TXT'));
    await expect(service.moveRemote(c, file(r('Target', 'B.txt')))).resolves.toBe(r('Target', 'b.TXT'));
    expect(tree(dir)).toEqual({ Target: 'folder', 'Target/b.TXT': 'a' });
    expect(await withServerCase(c, `${r('target')}/None [1]/x`)).toMatch(/\/Target\/None \[1\]\/x$/);
    expect(await withServerCase(c, '/C:/windows/SYSTEM32')).toBe('/C:/Windows/System32');
  });

  it('shows the properties of a file, a folder, a link and a drive', async () => {
    fs.writeFileSync(l("é & '.txt"), 'x'.repeat(2048));
    attrib('+H', l("é & '.txt"));
    fs.mkdirSync(l('sub'));
    fs.symlinkSync(l('sub'), l('junction'), 'junction');
    const [one, folder, link, drive] = await Promise.all(
      [r("é & '.txt"), r('sub'), r('junction'), '/C:'].map((p) => service.getRemoteProperties(c, file(p))));
    expect(one).toMatch(/^Type: +regular file\nSize: +2048 bytes \(2.*KB\)\nAttributes: +Hidden.*\nOwner: +\S.*\nCreated: +20/);
    expect(one).toContain(`Name:        ${l("é & '.txt")}`);
    expect(folder).toMatch(/^Type: +directory\nAttributes: +Directory/);
    expect(link).toContain(`Junction to ${l('sub')}`);
    expect(drive).toMatch(/^Type: +directory[^]*Name: +C:\\$/);
    await expect(service.getRemoteProperties(c, file(r('none')))).rejects.toThrow(/does not exist/);
  });

  describe('names and links that lead somewhere else', () => {
    // Other programs can make such names. SFTP takes "end." for "end".
    const odd = (name: string, text: string): void => fs.writeFileSync(long(l(name)), text);

    it('deletes and renames the file with the odd name, never the one next to it', async () => {
      fs.writeFileSync(l('end'), 'neighbour');
      odd('end.', 'odd');
      await expect(c.readFile(r('end.'))).rejects.toThrow('end with a dot');
      await c.rename(r('end.'), r('fixed.txt'));
      expect(tree(dir)).toEqual({ end: 'neighbour', 'fixed.txt': 'odd' });
      odd('end.', 'odd');
      await c.deleteFile(r('end.'));
      expect(tree(dir)).toEqual({ end: 'neighbour', 'fixed.txt': 'odd' });
    });

    it('does not show or change the files of the folder next to one with an odd name', async () => {
      fs.mkdirSync(l('dir'));
      fs.writeFileSync(l('dir', 'a.txt'), 'neighbour');
      fs.mkdirSync(long(l('dir.')));
      await expect(c.listFiles(r('dir.'))).rejects.toThrow('end with a dot');
      await expect(c.writeFile(r('dir.', 'a.txt'), Buffer.from('x'))).rejects.toThrow('end with a dot');
      await expect(c.deleteFile(r('dir.', 'a.txt'))).rejects.toThrow();
      expect(tree(l('dir'))).toEqual({ 'a.txt': 'neighbour' });
    });

    it.each(['end.', 'NUL', 'a:b.txt', 'q?.txt'])('does not move, copy or restore to %s', async (name) => {
      fs.writeFileSync(l('a.txt'), 'a');
      await expect(service.renameOrMove(c, r('a.txt'), r(name))).rejects.toThrow(/^Windows /);
      await expect(moveOnWindows(c, r('a.txt'), r(name))).rejects.toThrow(/^Windows /);
      await expect(copyOnWindows(c, r('a.txt'), r(name))).rejects.toThrow(/^Windows /);
      await expect(restoreOnWindows(c, r('a.txt'), r(name))).rejects.toThrow(/^Windows /);
      expect(tree(dir)).toEqual({ 'a.txt': 'a' });
      const input = vscode.window.showInputBox as jest.Mock;
      await service.moveRemote(c, file(r('a.txt')));
      await service.restoreBackupWithConfirmation(c, { name: 'a_2026-01-01T00-00-00-000Z.txt', path: r('a.txt'), timestamp: new Date(), size: 1, isDirectory: false });
      expect(input.mock.calls.map(([options]) => options.validateInput(l(name)))).toEqual([expect.stringMatching(/^Windows /), expect.stringMatching(/^Windows /)]);
      expect(input.mock.calls.map(([options]) => options.validateInput(l('b.txt')))).toEqual([null, null]);
    });

    it('does not restore a folder through a link to another one', async () => {
      fs.mkdirSync(l('backup', 'sub'), { recursive: true });
      fs.writeFileSync(l('backup', 'sub', 'a.txt'), 'old');
      fs.mkdirSync(l('outside'));
      fs.writeFileSync(l('outside', 'a.txt'), 'keep');
      fs.mkdirSync(l('target'));
      fs.symlinkSync(l('outside'), l('target', 'sub'), 'junction');
      await expect(restoreOnWindows(c, r('backup'), r('target'))).rejects.toThrow('is a link');
      expect(tree(l('outside'))).toEqual({ 'a.txt': 'keep' });
      // The folder that was chosen may be a link itself
      await restoreOnWindows(c, r('backup', 'sub'), r('target', 'sub'));
      expect(tree(l('outside'))).toEqual({ 'a.txt': 'old' });
    });

    it('copies a link to a folder with brackets in its name', async () => {
      fs.mkdirSync(l('t1'));
      fs.mkdirSync(l('t[1]'));
      fs.mkdirSync(l('src'));
      fs.symlinkSync(l('t[1]'), l('src', 'link'), 'junction');
      await copyOnWindows(c, r('src'), r('copy'));
      expect(tree(l('copy'))).toEqual({ link: 'link to t[1]' });
    });

    it('does not empty the folder behind a link that it may not read', async () => {
      fs.mkdirSync(l('outside'));
      fs.writeFileSync(l('outside', 'keep.txt'), 'keep');
      fs.mkdirSync(l('src'));
      fs.symlinkSync(l('outside'), l('src', 'link'), 'junction');
      execFileSync('icacls', [l('src', 'link'), '/deny', `${process.env.USERDOMAIN}\\${process.env.USERNAME}:(REA)`, '/L'], { stdio: 'ignore', windowsHide: true });
      await deleteOnWindows(c, r('src'));
      expect(tree(dir)).toEqual({ outside: 'folder', 'outside/keep.txt': 'keep' });
    });

    it('copies a folder into itself by way of a link only once', async () => {
      // Not below AppData: started from an app of the Microsoft Store, the server gets a changed view of it
      const own = fs.mkdtempSync(path.join(process.cwd(), '.sshlite-win-test-'));
      try {
        fs.mkdirSync(path.join(own, 'src', 'sub'), { recursive: true });
        fs.writeFileSync(path.join(own, 'src', 'a.txt'), 'a');
        fs.symlinkSync(path.join(own, 'src'), path.join(own, 'link'), 'junction');
        await copyOnWindows(c, `${remote(own)}/src`, `${remote(own)}/link/new`);
        expect(tree(path.join(own, 'src'))).toEqual({ 'a.txt': 'a', sub: 'folder', new: 'folder', 'new/a.txt': 'a', 'new/sub': 'folder' });
      } finally {
        fs.rmSync(long(own), { recursive: true, force: true });
      }
    });
  });

  it('reads only the new end of a file that grew, whatever its name', async () => {
    const name = 'a’;(40+2);#.log';
    fs.writeFileSync(l(name), 'first é\r\nsecond\r\n');
    const old = l('local.log');
    fs.writeFileSync(old, 'first é\r\n');
    const size = fs.statSync(old).size;
    const plain = (read: () => Promise<Buffer>): Promise<Buffer> => read();
    expect((await service.readGrownFile(c, r(name), old, size, plain))?.toString()).toBe('first é\r\nsecond\r\n');
    fs.writeFileSync(old, 'other é\r\n');
    expect(await service.readGrownFile(c, r(name), old, size, plain)).toBeUndefined();
  });

  describe('backups', () => {
    const answer = (label: string): void => { (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce(label); };
    beforeEach(async () => { await service.clearServerBackups(c); });

    it('keeps one of a file, lists it for that file only, and restores it', async () => {
      const name = "é & x' [1].txt";
      fs.mkdirSync(l('other'));
      fs.writeFileSync(l(name), 'first');
      fs.writeFileSync(l('other', name), 'other');
      const [backup, other] = await Promise.all([service.createServerBackup(c, r(name)), service.createServerBackup(c, r('other', name))]);
      expect(backup).toMatch(/^\/[A-Z]:\/.*\/ssh-lite-backups\/é & x' \[1\]_\d{4}-.*Z\.txt$/i);
      expect((await c.readFile(other)).toString()).toBe('other');

      const listed = await service.listServerBackups(c, r(name));
      expect(listed).toMatchObject([{ path: backup, size: 5, isDirectory: false, originalPath: r(name) }]);
      expect(Math.abs(listed[0].timestamp.getTime() - Date.now())).toBeLessThan(60_000);

      fs.writeFileSync(l(name), 'changed');
      attrib('+R', l(name));
      await expect(service.restoreFromServerBackup(c, r(name), backup)).resolves.toBe(true);
      expect(fs.readFileSync(l(name), 'utf8')).toBe('first');
      expect(Date.now() - fs.statSync(l(name)).mtimeMs).toBeLessThan(60_000);
      expect(await service.listServerBackups(c, r(name))).toHaveLength(2); // the changed one too
    });

    it('keeps one of a deleted folder and brings the folder back, or puts it under another name', async () => {
      const content = makeHardFolder('src');
      await expect(service.deleteRemote(c, file(r('src'), true), { skipConfirm: true })).resolves.toBe(true);
      expect(fs.existsSync(l('src'))).toBe(false);
      const [backup] = await service.listAllServerBackups(c);
      expect(backup).toMatchObject({ isDirectory: true, originalPath: r('src') });
      expect(backup.size).toBeGreaterThan(20);

      for (const [typed, name] of [['', 'src'], [l('new', 'place') + '\\', 'new\\place']]) {
        (vscode.window.showInputBox as jest.Mock).mockResolvedValueOnce(typed);
        answer('Restore');
        await service.restoreBackupWithConfirmation(c, backup);
        expect(errors()).toEqual([]);
        expect(tree(l(name))).toEqual(content);
      }
      expect(fs.readFileSync(l('outside', 'keep.txt'), 'utf8')).toBe('keep');
    });

    it('restores a folder over the current one, which is backed up first; newer files stay', async () => {
      fs.mkdirSync(l('src'));
      fs.writeFileSync(l('src', 'a.txt'), 'old');
      await service.createDirectoryBackup(c, r('src'));
      const [backup] = await service.listAllServerBackups(c);
      fs.writeFileSync(l('src', 'a.txt'), 'new');
      fs.writeFileSync(l('src', 'b.txt'), 'b');
      (vscode.window.showInputBox as jest.Mock).mockResolvedValueOnce('');
      answer('Restore');
      await service.restoreBackupWithConfirmation(c, backup);
      expect(tree(l('src'))).toEqual({ 'a.txt': 'old', 'b.txt': 'b' });
      expect(await service.listAllServerBackups(c)).toHaveLength(2);
    });

    it('does not delete a folder that it could not back up without asking', async () => {
      fs.mkdirSync(l('src'));
      fs.writeFileSync(l('src', 'locked.txt'), 'x');
      await lock(l('src', 'locked.txt'));
      await expect(service.deleteRemote(c, file(r('src'), true), { skipConfirm: true })).resolves.toBe(false);
      expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toContain('%LOCALAPPDATA%\\ssh-lite-backups');
      expect(fs.existsSync(l('src', 'locked.txt'))).toBe(true);
      expect(await service.listAllServerBackups(c)).toEqual([]);
    });

    it('deletes one, the ones past their time, and all', async () => {
      for (const name of ['a.txt', 'b.txt', 'c.txt']) { fs.writeFileSync(l(name), name); }
      fs.utimesSync(l('b.txt'), new Date('2001-01-01'), new Date('2001-01-01')); // an old file is no old backup
      const [a, b] = [await service.createServerBackup(c, r('a.txt')), await service.createServerBackup(c, r('b.txt'))];
      const folder = path.dirname(a.slice(1));
      const old = path.join(folder, 'c_2020-01-01T00-00-00-000Z.txt');
      fs.copyFileSync(l('c.txt'), old);
      fs.writeFileSync(path.join(folder, 'mine.txt'), 'not a backup');

      await expect(service.cleanupServerBackups(c)).resolves.toBe(1);
      expect(fs.existsSync(old)).toBe(false);
      const all = await service.listAllServerBackups(c);
      expect(all.map((x: { path: string }) => x.path).sort()).toEqual([a, b].sort());

      answer('Delete');
      await service.deleteBackup(c, all.find((x: { path: string }) => x.path === a));
      expect((await service.listAllServerBackups(c)).map((x: { path: string }) => x.path)).toEqual([b]);
      await expect(service.clearServerBackups(c)).resolves.toBe(1);
      expect(tree(folder)).toEqual({ '.sources': 'folder', 'mine.txt': 'not a backup' });
    });
  });
});

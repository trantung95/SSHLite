/**
 * Docker integration test - issue #18 ("no move file") and issue #14 (paste), edge cases.
 *
 * docker-ssh-dnd-move / docker-ftp-dnd-move prove the plain move. This suite drives the
 * same real FileTreeProvider.handleDrag -> handleDrop path through the layouts where a
 * move still failed, or succeeded with the wrong result:
 *   - source and destination on different filesystems (SFTP rename answers "Failure")
 *   - a file that is open in an editor (a later save must not re-create the old path)
 *   - a clashing folder whose name contains a dot
 *   - a destination folder that cannot be listed (a clash cannot be ruled out)
 *   - a drop on a connection row whose home folder is empty or "/"
 *   - the real paste command: cut + paste in place, open files, unlistable folders
 *
 * In every container /tmp is on the overlay filesystem and /dev/shm is a separate tmpfs,
 * so a move between them is a genuine cross-filesystem move.
 *
 * Run: npm run test:docker
 */

import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { FTPConnection } from '../connection/FTPConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { activate } from '../extension';
import { FileTreeProvider, FileTreeItem, ConnectionTreeItem } from '../providers/FileTreeProvider';
import { FileService } from '../services/FileService';
import { SavedCredential, CredentialService } from '../services/CredentialService';
import { connectWithRetry } from './ftpTestHelpers';
import { setMockConfig } from '../__mocks__/vscode';

// activate() records the install; never write the real ~/.ssh-lite from a test.
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

type AnyConn = SSHConnection | FTPConnection;

const knownHosts: Record<string, unknown> = {};
const stamp = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const base = `/tmp/mv_${stamp}`;
const shm = `/dev/shm/mv_${stamp}`;

function fileItem(conn: AnyConn, p: string, isDirectory: boolean): FileTreeItem {
  return new FileTreeItem(
    { name: p.substring(p.lastIndexOf('/') + 1), path: p, isDirectory, size: 0, modifiedTime: Date.now(), connectionId: conn.id },
    conn as SSHConnection
  );
}

describe('issues #14 / #18 - move edge cases (e2e)', () => {
  let s1: SSHConnection;
  let s3: SSHConnection;
  let ftp: FTPConnection;
  let ftpBase: string;
  let ftpHome: string;
  let provider: FileTreeProvider;
  let fileService: FileService;
  const showWarning = vscode.window.showWarningMessage as jest.Mock;
  const showError = vscode.window.showErrorMessage as jest.Mock;

  async function drag(from: FileTreeItem[], onto: FileTreeItem): Promise<void> {
    const transfer = new vscode.DataTransfer();
    provider.handleDrag(from, transfer, {} as any);
    await provider.handleDrop(onto, transfer, {} as any);
  }

  /** Register an "open in editor" mapping, as openRemoteFile does. */
  function openMapping(conn: AnyConn, remotePath: string): string {
    const localPath = `/local/${conn.id}${remotePath}`;
    (fileService as any).fileMappings.set(localPath, {
      connectionId: conn.id, remotePath, localPath, lastSyncTime: Date.now(), connection: conn,
    });
    return localPath;
  }

  beforeAll(async () => {
    setGlobalState({
      get: <T>(key: string, def?: T) => (knownHosts[key] as T) ?? (def as T),
      update: async (k: string, v: unknown) => { knownHosts[k] = v; },
      keys: () => Object.keys(knownHosts),
    } as vscode.Memento);
    (CredentialService as any)._instance = {
      getCredentialSecret: jest.fn().mockImplementation((_id: string, cid: string) =>
        Promise.resolve(cid.includes('s3') ? 'adminpass' : 'testpass')),
      getOrPrompt: jest.fn().mockResolvedValue('testpass'),
      initialize: jest.fn(),
    };
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Accept New Key');
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue('No, use only for this session');

    const cred = (id: string): SavedCredential => ({ id, label: 'pw', type: 'password' });
    s1 = new SSHConnection({ id: 'mv-s1', name: 'web', host: '127.0.0.1', port: 2201, username: 'testuser', source: 'saved' }, cred('s1'));
    s3 = new SSHConnection({ id: 'mv-s3', name: 'db', host: '127.0.0.1', port: 2203, username: 'admin', source: 'saved' }, cred('s3'));
    ftp = new FTPConnection({ id: 'mv-ftp', name: 'ftp', host: '127.0.0.1', port: 2207, username: 'testuser', source: 'saved', connectionType: 'ftp' }, cred('ftp'));
    await s1.connect();
    await s3.connect();
    await connectWithRetry(ftp);

    const manager = ConnectionManager.getInstance() as any;
    for (const conn of [s1, s3, ftp]) {
      manager._connections.set(conn.id, conn);
    }
    provider = new FileTreeProvider();
    fileService = FileService.getInstance();

    await s1.exec(`mkdir -p ${base}/src ${base}/dst ${shm}`);
    await s3.exec(`mkdir -p ${base}/dst`);
    ftpHome = (await ftp.resolveHomePath()).replace(/\/$/, '');
    ftpBase = `${ftpHome}/mv_${stamp}`;
    await ftp.mkdir(`${ftpBase}/src`);
    await ftp.mkdir(`${ftpBase}/dst`);
  }, 200000);

  afterAll(async () => {
    provider?.dispose();
    await s1?.exec(`chmod -R u+rwx ${base}; rm -rf ${base} ${shm}`).catch(() => undefined);
    await s3?.exec(`rm -rf ${base}`).catch(() => undefined);
    const manager = ConnectionManager.getInstance() as any;
    for (const conn of [s1, s3, ftp]) {
      if (conn) {
        manager._connections.delete(conn.id);
        await conn.disconnect().catch(() => undefined);
      }
    }
  });

  beforeEach(() => {
    showError.mockClear();
  });

  it('precondition: /tmp and /dev/shm are different filesystems', async () => {
    const devices = (await s1.exec(`stat -c %d ${base} ${shm}`)).trim().split(/\s+/);
    expect(devices).toHaveLength(2);
    expect(devices[0]).not.toBe(devices[1]);
  });

  it('moves a file to another filesystem and keeps its permissions and time', async () => {
    const src = `${base}/src/it's $(run).sh`;
    await s1.writeFile(src, Buffer.from('#!/bin/sh\necho hi\n'));
    await s1.exec(`cd ${base}/src && chmod 755 ./it* && touch -d '2021-03-04 05:06:07' ./it*`);

    await drag([fileItem(s1, src, false)], fileItem(s1, shm, true));

    expect(showError).not.toHaveBeenCalled();
    expect(await s1.fileExists(src)).toBe(false);
    expect((await s1.readFile(`${shm}/it's $(run).sh`)).toString()).toBe('#!/bin/sh\necho hi\n');
    expect((await s1.exec(`cd ${shm} && stat -c '%a %y' ./it*`)).trim()).toMatch(/^755 2021-03-04 05:06:07/);
  }, 30000);

  it('moves a folder tree with a symbolic link to another filesystem', async () => {
    await s1.exec(`mkdir -p ${base}/src/tree/sub && echo deep > ${base}/src/tree/sub/f.txt && ln -s sub/f.txt ${base}/src/tree/link && ln -s nowhere ${base}/src/tree/broken`);

    await drag([fileItem(s1, `${base}/src/tree`, true)], fileItem(s1, shm, true));

    expect(showError).not.toHaveBeenCalled();
    expect(await s1.fileExists(`${base}/src/tree`)).toBe(false);
    expect((await s1.exec(`cat ${shm}/tree/sub/f.txt; readlink ${shm}/tree/link ${shm}/tree/broken`)).trim().split('\n'))
      .toEqual(['deep', 'sub/f.txt', 'nowhere']);
  }, 30000);

  it('a failed move for another reason still reports and keeps the source', async () => {
    await s1.exec(`echo keep > ${base}/src/keep.txt`);
    showWarning.mockResolvedValueOnce('Continue Anyway'); // the missing folder cannot be listed either
    await drag([fileItem(s1, `${base}/src/keep.txt`, false)], fileItem(s1, `${base}/no-such-folder`, true));
    expect(showError).toHaveBeenCalled();
    expect((await s1.readFile(`${base}/src/keep.txt`)).toString()).toBe('keep\n');
  }, 30000);

  it('an open file keeps saving to its new place after a same-server move', async () => {
    const src = `${base}/src/open.txt`;
    await s1.exec(`echo v1 > ${src}`);
    const local = openMapping(s1, src);
    await drag([fileItem(s1, src, false)], fileItem(s1, `${base}/dst`, true));
    expect(fileService.getMappingForLocalPath(local)).toEqual({ connectionId: s1.id, remotePath: `${base}/dst/open.txt` });
  }, 30000);

  it('files open from inside a moved folder follow it, also over FTP', async () => {
    await ftp.mkdir(`${ftpBase}/src/site`);
    await ftp.writeFile(`${ftpBase}/src/site/index.php`, Buffer.from('x'));
    const local = openMapping(ftp, `${ftpBase}/src/site/index.php`);
    await drag([fileItem(ftp, `${ftpBase}/src/site`, true)], fileItem(ftp, `${ftpBase}/dst`, true));
    expect(fileService.getMappingForLocalPath(local)).toEqual({ connectionId: ftp.id, remotePath: `${ftpBase}/dst/site/index.php` });
  }, 30000);

  it('an open file follows a move to another server', async () => {
    const src = `${base}/src/travel.txt`;
    await s1.exec(`echo v1 > ${src}`);
    const local = openMapping(s1, src);
    await drag([fileItem(s1, src, false)], fileItem(s3, `${base}/dst`, true));
    expect(await s1.fileExists(src)).toBe(false);
    expect(fileService.getMappingForLocalPath(local)).toEqual({ connectionId: s3.id, remotePath: `${base}/dst/travel.txt` });
  }, 30000);

  /** An editor on a real local copy, saved through the real save listener. */
  function openAndSave(conn: AnyConn, remotePath: string) {
    const localPath = fileService.getLocalFilePath(conn.id, remotePath);
    (fileService as any).fileMappings.set(localPath, {
      connectionId: conn.id, remotePath, localPath, lastSyncTime: Date.now(), connection: conn,
    });
    const save = (text: string) => (fileService as any).handleFileSave({ uri: { fsPath: localPath }, getText: () => text });
    return { localPath, save, uploaded: () => (fileService as any).flushPendingUpload(localPath) as Promise<void> };
  }

  it('an edit saved just before a move is uploaded first', async () => {
    const src = `${base}/src/before.txt`;
    await s1.exec(`echo v1 > ${src}`);
    const editor = openAndSave(s1, src);
    editor.save('v2');
    await drag([fileItem(s1, src, false)], fileItem(s1, shm, true));
    expect((await s1.readFile(`${shm}/before.txt`)).toString()).toBe('v2');
    expect(await s1.fileExists(src)).toBe(false);
  }, 30000);

  it('a move waits for every upload of the file, not only the latest', async () => {
    const src = `${base}/src/twice.txt`;
    await s1.exec(`echo v1 > ${src}`);
    const editor = openAndSave(s1, src);
    const write = s1.writeFile.bind(s1);
    let running = 0;
    let overlapped = false;
    const spy = jest.spyOn(s1, 'writeFile').mockImplementation(async (p, content) => {
      overlapped = overlapped || running > 0;
      running++;
      await new Promise((r) => setTimeout(r, content.toString() === 'slow' ? 1500 : 0));
      await write(p, content);
      running--;
    });
    try {
      editor.save('slow');
      await new Promise((r) => setTimeout(r, 700)); // its upload is now running
      editor.save('last');
      await new Promise((r) => setTimeout(r, 600));
      await drag([fileItem(s1, src, false)], fileItem(s1, shm, true));
    } finally {
      spy.mockRestore();
    }
    expect(overlapped).toBe(false);
    expect((await s1.readFile(`${shm}/twice.txt`)).toString()).toBe('last');
    expect(await s1.fileExists(src)).toBe(false);
  }, 30000);

  it.each(['another filesystem', 'another server'])('an edit saved during a move to %s is not lost', async (where) => {
    const name = `during_${where.replace(' ', '_')}`;
    const src = `${base}/src/${name}`;
    await s1.exec(`mkdir -p ${src} && echo v1 > ${src}/a.txt`);
    const editor = openAndSave(s1, `${src}/a.txt`);
    const [dest, folder] = where === 'another server' ? [s3, `${base}/dst`] as const : [s1, shm] as const;

    // Save after the server has already copied the file, before the source is removed.
    let saved = false;
    const saveNow = async () => {
      saved = true;
      for (const text of ['x'.repeat(3_000_000), 'edited']) { // a slow older save must not win
        editor.save(text);
        await new Promise((r) => setTimeout(r, 900)); // past the 500 ms upload delay
      }
    };
    const spy = where === 'another server'
      ? jest.spyOn(fileService, 'deleteRemotePath').mockImplementationOnce(async (conn, p) => {
          await saveNow();
          await conn.exec(`rm -rf '${p}'`);
        })
      : jest.spyOn(s1, 'execWithExitCode').mockImplementationOnce(async () => {
          await s1.exec(`cp -r ${src} ${shm}/`);
          await saveNow();
          await s1.exec(`rm -rf ${src}`);
          return { stdout: 'SSHLITE_MOVED', stderr: '', code: 0 };
        });
    try {
      await drag([fileItem(s1, src, true)], fileItem(dest, folder, true));
      await editor.uploaded();
    } finally {
      spy.mockRestore();
    }
    expect(saved).toBe(true);
    expect((await dest.readFile(`${folder}/${name}/a.txt`)).toString()).toBe('edited');
    expect(await s1.fileExists(`${src}/a.txt`)).toBe(false);
  }, 30000);

  describe('with "confirm before upload" on, as VS Code has it by default', () => {
    const showPick = vscode.window.showQuickPick as jest.Mock;
    let open: ((answer: unknown) => void) | undefined;
    let asked = 0;

    beforeEach(() => {
      setMockConfig('sshLite.confirmUpload', true);
      asked = 0;
      // Like VS Code: a new question closes the one that is still open.
      showPick.mockReset().mockImplementation(() => new Promise((resolve) => { open?.(undefined); asked++; open = resolve; }));
    });
    afterEach(() => {
      setMockConfig('sshLite.confirmUpload', false);
      open = undefined;
      showPick.mockReset().mockResolvedValue('No, use only for this session');
    });
    const answer = (value: string) => { open!({ value }); open = undefined; };

    it('saving several times leaves one question, for the latest text', async () => {
      const src = `${base}/src/asked.txt`;
      await s1.exec(`echo v1 > ${src}`);
      const editor = openAndSave(s1, src);
      for (const text of ['a', 'b', 'c']) {
        editor.save(text);
        await new Promise((r) => setTimeout(r, 650));
      }
      expect(asked).toBe(3);
      answer('upload');
      await editor.uploaded();
      expect(open).toBeUndefined();
      expect((await s1.readFile(src)).toString()).toBe('c');
    }, 30000);

    it.each(['upload', 'cancel'])('a move waits for the answer "%s"', async (value) => {
      const src = `${base}/src/answer_${value}.txt`;
      await s1.exec(`printf v1 > ${src}`);
      openAndSave(s1, src).save('v2');
      const moving = drag([fileItem(s1, src, false)], fileItem(s1, shm, true));
      await new Promise((r) => setTimeout(r, 1000));
      expect(await s1.fileExists(src)).toBe(true);
      answer(value);
      await moving;
      expect(await s1.fileExists(src)).toBe(false);
      expect((await s1.readFile(`${shm}/answer_${value}.txt`)).toString()).toBe(value === 'upload' ? 'v2' : 'v1');
    }, 30000);

    it('a move waits for a running upload even when a newer save was declined', async () => {
      const src = `${base}/src/declined.txt`;
      await s1.exec(`printf v1 > ${src}`);
      const editor = openAndSave(s1, src);
      const write = s1.writeFile.bind(s1);
      const spy = jest.spyOn(s1, 'writeFile').mockImplementationOnce(async (p, content) => {
        await new Promise((r) => setTimeout(r, 3000)); // a slow upload
        await write(p, content);
      });
      try {
        editor.save('v2');
        await new Promise((r) => setTimeout(r, 700));
        answer('upload');
        editor.save('v3');
        await new Promise((r) => setTimeout(r, 700));
        answer('cancel');
        await new Promise((r) => setTimeout(r, 50));
        await drag([fileItem(s1, src, false)], fileItem(s1, shm, true));
        await new Promise((r) => setTimeout(r, 2500));
      } finally {
        spy.mockRestore();
      }
      expect(await s1.fileExists(src)).toBe(false);
      expect((await s1.readFile(`${shm}/declined.txt`)).toString()).toBe('v2');
    }, 30000);

    it.each(['during', 'after'])('a save answered %s a move to another server reaches the new place', async (when) => {
      const src = `${base}/src/late_${when}.txt`;
      await s1.exec(`printf v1 > ${src}`);
      const editor = openAndSave(s1, src);
      const spy = jest.spyOn(fileService, 'deleteRemotePath').mockImplementationOnce(async (conn, p) => {
        editor.save('v2');
        await new Promise((r) => setTimeout(r, 800));
        if (when === 'during') { answer('upload'); }
        await new Promise((r) => setTimeout(r, 300));
        await conn.exec(`rm -f '${p}'`);
      });
      try {
        await drag([fileItem(s1, src, false)], fileItem(s3, `${base}/dst`, true));
      } finally {
        spy.mockRestore();
      }
      if (when === 'after') { answer('upload'); }
      await editor.uploaded();
      expect((await s3.readFile(`${base}/dst/late_${when}.txt`)).toString()).toBe('v2');
      expect(await s1.fileExists(src)).toBe(false);
    }, 30000);
  });

  it('a new file at the old path gets its own local copy, also after a restart', async () => {
    const src = `${base}/src/reuse.conf`;
    await s1.exec(`echo v1 > ${src}`);
    const { localPath } = openAndSave(s1, src);
    const docs = vscode.workspace.textDocuments as unknown as unknown[];
    docs.push({ uri: { fsPath: localPath } });
    try {
      await drag([fileItem(s1, src, false)], fileItem(s1, `${base}/dst`, true));
      expect(fileService.getRemotePathFromMetadata(localPath)?.remotePath).toBe(`${base}/dst/reuse.conf`);
      expect(fileService.getLocalFilePath(s1.id, src)).not.toBe(localPath);
      (fileService as any).fileMappings.delete(localPath); // restart: only the metadata is left
      expect(fileService.getLocalFilePath(s1.id, src)).not.toBe(localPath);
    } finally {
      docs.pop();
    }
  }, 30000);

  it('refuses a cross-filesystem move of a tree it could not remove, leaving it whole', async () => {
    const tree = `${base}/src/gomod`;
    await s1.exec(`mkdir -p ${tree}/pkg ${tree}/empty && echo a > ${tree}/pkg/a.go && chmod 555 ${tree}/pkg ${tree}/empty`);
    await drag([fileItem(s1, tree, true)], fileItem(s1, shm, true));
    expect(showError).toHaveBeenCalled();
    expect((await s1.exec(`cat ${tree}/pkg/a.go; [ -e ${shm}/gomod ] && echo copied || echo none`)).trim()).toBe('a\nnone');

    await s1.exec(`chmod 755 ${tree}/pkg`); // a read-only EMPTY folder is no obstacle
    showError.mockClear();
    await drag([fileItem(s1, tree, true)], fileItem(s1, shm, true));
    expect(showError).not.toHaveBeenCalled();
    expect((await s1.exec(`cat ${shm}/gomod/pkg/a.go; [ -e ${tree} ] && echo left || echo gone`)).trim()).toBe('a\ngone');
  }, 30000);

  describe.each(['SSH', 'FTP'])('rename over %s with an open file', (kind) => {
    const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const showInput = vscode.window.showInputBox as jest.Mock;
    let conn: AnyConn;
    let dir: string;
    beforeEach(async () => {
      conn = kind === 'SSH' ? s1 : ftp;
      dir = `${kind === 'SSH' ? base : ftpBase}/src/ren_${Date.now()}`;
      await conn.mkdir(dir);
      await conn.writeFile(`${dir}/a.txt`, Buffer.from('v1'));
    });
    const rename = (p: string, isDir: boolean, name: string) => {
      showInput.mockResolvedValueOnce(name);
      return fileService.renameRemote(conn as SSHConnection, fileItem(conn, p, isDir).file);
    };
    const names = async (p: string) => (await conn.listFiles(p)).map((f) => f.name).filter((n) => n !== '..').sort();

    it('waits for an upload that is already running', async () => {
      const editor = openAndSave(conn, `${dir}/a.txt`);
      const write = conn.writeFile.bind(conn);
      const spy = jest.spyOn(conn, 'writeFile').mockImplementationOnce(async (p: string, content: Buffer) => { await pause(1500); await write(p, content); });
      try {
        editor.save('v2');
        await pause(700);
        expect(await rename(`${dir}/a.txt`, false, 'b.txt')).toBe(`${dir}/b.txt`);
        await pause(1500);
      } finally {
        spy.mockRestore();
      }
      expect(await names(dir)).toEqual(['b.txt']);
      expect((await conn.readFile(`${dir}/b.txt`)).toString()).toBe('v2');
    }, 30000);

    it.each(['file', 'folder'])('holds a save made while the %s is being renamed', async (what) => {
      const editor = openAndSave(conn, `${dir}/a.txt`);
      const real = conn.rename.bind(conn);
      const spy = jest.spyOn(conn, 'rename').mockImplementationOnce(async (a: string, b: string) => { await real(a, b); await pause(1500); });
      try {
        const renaming = what === 'file' ? rename(`${dir}/a.txt`, false, 'b.txt') : rename(dir, true, `${dir.split('/').pop()}_new`);
        await pause(100);
        editor.save('v2');
        await renaming;
        await editor.uploaded();
      } finally {
        spy.mockRestore();
      }
      const now = what === 'file' ? `${dir}/b.txt` : `${dir}_new/a.txt`;
      expect((await conn.readFile(now)).toString()).toBe('v2');
      expect(await conn.fileExists(what === 'file' ? `${dir}/a.txt` : dir)).toBe(false);
    }, 30000);

    it('a refused rename leaves the edit in the old file', async () => {
      const editor = openAndSave(conn, `${dir}/a.txt`);
      const spy = jest.spyOn(conn, 'rename').mockImplementationOnce(async () => { await pause(1000); throw new Error('refused'); });
      try {
        const renaming = rename(`${dir}/a.txt`, false, 'b.txt');
        await pause(100);
        editor.save('v2');
        expect(await renaming).toBeUndefined();
        await editor.uploaded();
      } finally {
        spy.mockRestore();
      }
      expect(await names(dir)).toEqual(['a.txt']);
      expect((await conn.readFile(`${dir}/a.txt`)).toString()).toBe('v2');
    }, 30000);
  });

  it('a save waits for the folder too when the file has just been moved into a moving folder', async () => {
    const folder = `${base}/src/carrier`;
    await s1.exec(`mkdir -p ${folder} && printf v1 > ${base}/src/rider.txt`);
    const editor = openAndSave(s1, `${base}/src/rider.txt`);
    const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const [mv, rename] = [s1.execWithExitCode.bind(s1), s1.rename.bind(s1)];
    const slowRename = jest.spyOn(s1, 'rename').mockImplementationOnce(async (a, b) => { await rename(a, b); await pause(1200); });
    const slowMv = jest.spyOn(s1, 'execWithExitCode').mockImplementationOnce(async (cmd) => { await pause(3000); return mv(cmd); });
    try {
      const file = drag([fileItem(s1, `${base}/src/rider.txt`, false)], fileItem(s1, folder, true));
      await pause(300);
      const all = drag([fileItem(s1, folder, true)], fileItem(s1, shm, true));
      editor.save('v2');
      const write = jest.spyOn(s1, 'writeFile');
      await Promise.all([file, all]);
      await editor.uploaded();
      expect(write.mock.calls.map((c) => c[0])).toEqual([`${shm}/carrier/rider.txt`]);
      write.mockRestore();
    } finally {
      slowRename.mockRestore();
      slowMv.mockRestore();
    }
    expect((await s1.readFile(`${shm}/carrier/rider.txt`)).toString()).toBe('v2');
    expect(await s1.fileExists(folder)).toBe(false);
  }, 30000);

  it.each(['another filesystem', 'another server'])('two drags at once of the same name into %s keep both files', async (where) => {
    const [dest, folder] = where === 'another server' ? [s3, `${base}/dst`] as const : [s1, shm] as const;
    const name = `twin_${where.replace(' ', '_')}.txt`;
    await s1.exec(`mkdir -p ${base}/src/one ${base}/src/two && echo one > ${base}/src/one/${name} && echo two > ${base}/src/two/${name}`);
    await Promise.all(['one', 'two'].map((d) => drag([fileItem(s1, `${base}/src/${d}/${name}`, false)], fileItem(dest, folder, true))));
    expect(showError).not.toHaveBeenCalled();
    expect((await dest.exec(`cat ${folder}/twin_${where.replace(' ', '_')}* | sort`)).trim()).toBe('one\ntwo');
  }, 30000);

  it.each(['folder first', 'child first'])('a folder selected together with its children moves whole (%s)', async (order) => {
    const folder = `${base}/src/family_${order[0]}`;
    await s1.exec(`mkdir -p ${folder}/sub && echo a > ${folder}/a.txt && echo b > ${folder}/sub/b.txt`);
    const items = [fileItem(s1, folder, true), fileItem(s1, `${folder}/a.txt`, false), fileItem(s1, `${folder}/sub`, true), fileItem(s1, `${folder}/sub/b.txt`, false)];
    showWarning.mockClear();
    await drag(order === 'child first' ? items.reverse() : items, fileItem(s1, `${base}/dst`, true));
    expect(showError).not.toHaveBeenCalled();
    expect(showWarning).not.toHaveBeenCalled();
    expect((await s1.exec(`cd ${base}/dst/family_${order[0]} && find . -type f | sort`)).trim()).toBe('./a.txt\n./sub/b.txt');
  }, 30000);

  it('a source that is gone is reported as missing, without offering sudo', async () => {
    showWarning.mockClear();
    await drag([fileItem(s1, `${base}/gone/x.txt`, false)], fileItem(s1, `${base}/dst`, true));
    expect(showError.mock.calls[0][0]).toMatch(/No such file/);
    expect(showWarning).not.toHaveBeenCalled();
  }, 30000);

  it('moves names with backslashes and quotes to another filesystem literally', async () => {
    const name = "a\\\\b\\'c;d.txt";
    await s1.writeFile(`${base}/src/${name}`, Buffer.from('odd'));
    await drag([fileItem(s1, `${base}/src/${name}`, false)], fileItem(s1, shm, true));
    expect(showError).not.toHaveBeenCalled();
    expect((await s1.readFile(`${shm}/${name}`)).toString()).toBe('odd');
  }, 30000);

  it('a clashing folder with a dot in its name keeps the whole name', async () => {
    await s1.exec(`mkdir -p ${base}/src/release-1.0 ${base}/dst/release-1.0`);
    await drag([fileItem(s1, `${base}/src/release-1.0`, true)], fileItem(s1, `${base}/dst`, true));
    const names = (await s1.exec(`ls -1 ${base}/dst | grep release`)).trim().split('\n').sort();
    expect(names).toEqual(['release-1.0', 'release-1.0 (copy)']);
  }, 30000);

  it.each(['same server', 'another server'])('never overwrites in a folder it cannot list (%s)', async (kind) => {
    // Mode 0300: entries can be created and replaced, but not listed.
    const dir = `${base}/blind_${kind.replace(' ', '_')}`;
    showWarning.mockClear();
    await s1.exec(`mkdir -p ${dir} && echo precious > ${dir}/same.txt && chmod 300 ${dir}`);
    const from = kind === 'same server' ? s1 : s3;
    await from.exec(`mkdir -p ${base}/src && echo incoming > ${base}/src/same.txt`);

    await drag([fileItem(from, `${base}/src/same.txt`, false)], fileItem(s1, dir, true));

    expect((await s1.exec(`cat ${dir}/same.txt`)).trim()).toBe('precious');
    expect((await from.exec(`cat ${base}/src/same.txt`)).trim()).toBe('incoming');
    expect(showWarning.mock.calls[0][0]).toContain('Cannot list');
  }, 30000);

  it('goes ahead into an unlistable folder once the user accepts', async () => {
    const dir = `${base}/blind_accept`;
    await s1.exec(`mkdir -p ${dir} && chmod 300 ${dir} && echo go > ${base}/src/go.txt`);
    showWarning.mockResolvedValueOnce('Continue Anyway');
    await drag([fileItem(s1, `${base}/src/go.txt`, false)], fileItem(s1, dir, true));
    expect((await s1.exec(`cat ${dir}/go.txt`)).trim()).toBe('go');
  }, 30000);

  it('refuses a cross-filesystem move from a folder it may not change, without leaving a copy', async () => {
    await s1.exec(`mkdir -p ${base}/ro && echo stay > ${base}/ro/stay.txt && chmod 500 ${base}/ro`);
    await drag([fileItem(s1, `${base}/ro/stay.txt`, false)], fileItem(s1, shm, true));
    expect(showError).toHaveBeenCalled();
    expect((await s1.exec(`cat ${base}/ro/stay.txt; [ -e ${shm}/stay.txt ] && echo copied || echo none`)).trim()).toBe('stay\nnone');
  }, 30000);

  describe('drop on the connection row', () => {
    const row = (conn: AnyConn) => new ConnectionTreeItem(conn as SSHConnection, '~');

    it('is a no-op for a file already in the home folder (FTP)', async () => {
      const file = `${ftpHome}/home_${stamp}.txt`;
      await ftp.writeFile(file, Buffer.from('home'));
      try {
        await drag([fileItem(ftp, file, false)], row(ftp) as any);
        const names = (await ftp.listFiles(ftpHome || '/')).map((f) => f.name).filter((n) => n.startsWith(`home_${stamp}`));
        expect(names).toEqual([`home_${stamp}.txt`]);
      } finally {
        await ftp.deleteFile(file);
      }
    }, 30000);

    it('moves into the home folder when its listing was never loaded (SFTP)', async () => {
      const name = `up_${stamp}.txt`;
      await s1.exec(`echo up > ${base}/src/${name}`);
      const home = await s1.resolveHomePath();
      try {
        await drag([fileItem(s1, `${base}/src/${name}`, false)], row(s1) as any);
        expect(showError).not.toHaveBeenCalled();
        expect((await s1.exec(`cat ${home}/${name}`)).trim()).toBe('up');
      } finally {
        await s1.exec(`rm -f ${home}/${name}`);
      }
    }, 30000);
  });

  describe('the real paste command', () => {
    let context: vscode.ExtensionContext;
    let paste: (item: unknown) => Promise<void>;
    let cut: (item: unknown) => Promise<void>;
    let copy: (item: unknown) => Promise<void>;

    beforeAll(() => {
      const memento = { get: jest.fn((_k: string, d?: unknown) => d), update: jest.fn().mockResolvedValue(undefined), keys: () => [], setKeysForSync: jest.fn() };
      context = {
        subscriptions: [],
        extension: { packageJSON: { version: '0.0.0-test' }, extensionKind: vscode.ExtensionKind.UI },
        extensionPath: '/fake', extensionUri: vscode.Uri.file('/fake'), globalStorageUri: vscode.Uri.file('/fake/storage'),
        globalState: memento, workspaceState: memento,
        secrets: { get: jest.fn().mockResolvedValue(undefined), store: jest.fn(), delete: jest.fn(), onDidChange: jest.fn() },
      } as unknown as vscode.ExtensionContext;
      const register = vscode.commands.registerCommand as jest.Mock;
      register.mockClear();
      activate(context);
      const command = (id: string) => register.mock.calls.find((c) => c[0] === id)![1];
      paste = command('sshLite.pasteRemoteItem');
      cut = command('sshLite.cutRemoteItem');
      copy = command('sshLite.copyRemoteItem');
      fileService = FileService.getInstance();
    });

    it.each([['SFTP', () => s1, () => `${base}/dst`], ['FTP', () => ftp, () => `${ftpBase}/dst`]] as const)(
      'cut and paste into the same folder leaves the name alone (%s)', async (_kind, conn, dir) => {
        const file = `${dir()}/inplace.txt`;
        await conn().writeFile(file, Buffer.from('same'));
        await cut(fileItem(conn(), file, false));
        await paste(fileItem(conn(), dir(), true));
        const names = (await conn().listFiles(dir())).map((f) => f.name).filter((n) => n.startsWith('inplace'));
        expect(names).toEqual(['inplace.txt']);
      }, 30000);

    it.each([['SFTP', () => s1, () => `${base}/dst`], ['FTP', () => ftp, () => `${ftpBase}/dst`]] as const)(
      'copy and paste into the same folder makes one copy with the same bytes (%s, issue #14)', async (_kind, conn, dir) => {
        const bytes = Buffer.from([0, 255, 13, 10, 10, 128]);
        await conn().writeFile(`${dir()}/dup.bin`, bytes);
        await copy(fileItem(conn(), `${dir()}/dup.bin`, false));
        await paste(fileItem(conn(), dir(), true));
        expect(showError).not.toHaveBeenCalled();
        expect((await conn().readFile(`${dir()}/dup (copy).bin`)).equals(bytes)).toBe(true);
        expect((await conn().readFile(`${dir()}/dup.bin`)).equals(bytes)).toBe(true);
      }, 30000);

    it('cut and paste to another filesystem and to another server keep the open file attached', async () => {
      await s1.exec(`echo v1 > ${base}/src/cut.txt`);
      const local = openMapping(s1, `${base}/src/cut.txt`);
      await cut(fileItem(s1, `${base}/src/cut.txt`, false));
      await paste(fileItem(s1, shm, true));
      expect(fileService.getMappingForLocalPath(local)).toEqual({ connectionId: s1.id, remotePath: `${shm}/cut.txt` });

      await cut(fileItem(s1, `${shm}/cut.txt`, false));
      await paste(fileItem(s3, `${base}/dst`, true));
      expect(showError).not.toHaveBeenCalled();
      expect(fileService.getMappingForLocalPath(local)).toEqual({ connectionId: s3.id, remotePath: `${base}/dst/cut.txt` });
      expect((await s3.readFile(`${base}/dst/cut.txt`)).toString()).toBe('v1\n');
      expect(await s1.fileExists(`${shm}/cut.txt`)).toBe(false);
    }, 30000);

    it('cut of a folder together with its child moves the folder whole', async () => {
      await s1.exec(`mkdir -p ${base}/src/cutfam && echo a > ${base}/src/cutfam/a.txt`);
      const items = [fileItem(s1, `${base}/src/cutfam/a.txt`, false), fileItem(s1, `${base}/src/cutfam`, true)];
      await (cut as (item: unknown, all: unknown) => Promise<void>)(items[0], items);
      await paste(fileItem(s1, `${base}/dst`, true));
      expect(showError).not.toHaveBeenCalled();
      expect((await s1.exec(`cat ${base}/dst/cutfam/a.txt; ls ${base}/dst/a.txt 2>/dev/null; true`)).trim()).toBe('a');
    }, 30000);

    it('never overwrites in a folder it cannot list', async () => {
      const dir = `${base}/blind_paste`;
      await s1.exec(`mkdir -p ${dir} && echo precious > ${dir}/same.txt && chmod 300 ${dir}`);
      await s3.exec(`mkdir -p ${base}/src && echo incoming > ${base}/src/same.txt`);
      showWarning.mockClear();
      await copy(fileItem(s3, `${base}/src/same.txt`, false));
      await paste(fileItem(s1, dir, true));
      expect(showWarning.mock.calls[0][0]).toMatch(/Cannot list/);
      expect((await s1.exec(`cat ${dir}/same.txt`)).trim()).toBe('precious');
    }, 30000);
  });
});

/** The known bugs of the file tree and of delete, on real servers. */
import * as vscode from 'vscode';
import { FileTreeProvider } from '../providers/FileTreeProvider';
import { CredentialService } from '../services/CredentialService';
import { FileService } from '../services/FileService';
import { asRoot, connectLabFtp, shownFiles } from './labFiles';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

const window = vscode.window as any;

beforeAll(() => {
  useMemoryState();
  window.showInformationMessage.mockResolvedValue('Yes, Connect');
});

describe.each(DISTRIBUTIONS)('%s', (name) => {
  let connection: any;
  let provider: FileTreeProvider;
  const folder = 'files-tree-test';

  beforeAll(async () => {
    connection = await connectLab(LAB[name]);
    await connection.exec(`rm -rf ${folder} new-in-home.txt; mkdir ${folder}; cd ${folder} && touch app.js package.json UP.JS 'a b.js' x.jsx`);
    provider = new FileTreeProvider();
  });
  afterAll(async () => {
    await connection?.exec(`rm -rf ${folder} new-in-home.txt`);
    provider?.dispose();
    await connection?.disconnect();
  });

  it('the filter *.js shows only names that end in .js', async () => {
    const path = `/home/testuser/${folder}`;
    provider.setCurrentPath(connection.id, path);
    const result = await provider.setFilenameFilter('*.js', path, connection);
    expect((await shownFiles(provider, connection.id)).filter((n) => n !== '..').sort()).toEqual(['UP.JS', 'a b.js', 'app.js']);
    expect(result).toMatchObject({ count: 3, hitLimit: false });
    provider.clearFilenameFilter();
  });

  it('many other names do not use up the limit of the filter', async () => {
    const path = `/home/testuser/${folder}/many`;
    await connection.exec(`mkdir ${path} && cd ${path} && seq 1 1100 | sed 's,$,.json,' | xargs touch && mkdir z && touch z/app.js`);
    expect(await provider.setFilenameFilter('*.JS', path, connection)).toMatchObject({ count: 1, hitLimit: false });
    provider.clearFilenameFilter();
    provider.setCurrentPath(connection.id, path);
    provider.setFilter('*.js');
    expect(await provider.searchServerForFilter()).toMatchObject({ count: 1, hitLimit: false });
    provider.clearFilter();
  });

  it('the home view of a new connection is searched too', async () => {
    const fresh = new FileTreeProvider();
    for (const filter of ['app.js', 'app.j*']) {
      fresh.setFilter(filter);
      await fresh.searchServerForFilter();
      expect(fresh.getDeepFilterResults(connection.id).map((f) => f.path)).toContain(`/home/testuser/${folder}/app.js`);
      fresh.clearFilter();
    }
    fresh.dispose();
  });

  it('nor do the files below a folder whose name fits', async () => {
    const path = `/home/testuser/${folder}/below`;
    await connection.exec(`mkdir -p ${path}/tests ${path}/z && cd ${path}/tests && seq 1 1100 | sed 's,^,my_test,' | xargs touch && touch ../z/test-real.txt`);
    // The folder itself fits too where folders are shown
    expect(await provider.setFilenameFilter('test*', path, connection)).toMatchObject({ hitLimit: false });
    expect((await shownFiles(provider, connection.id)).some((n) => n.startsWith('my_test'))).toBe(false);
    provider.clearFilenameFilter();
    provider.setCurrentPath(connection.id, path);
    provider.setFilter('test*');
    expect(await provider.searchServerForFilter()).toMatchObject({ hitLimit: false });
    expect(provider.getDeepFilterResults(connection.id).map((f) => f.name)).toContain('test-real.txt');
    provider.clearFilter();
  });

  it.each(['*é*.txt', 'Tệp*', '*[1]*', '{a}?b*', '*,c.txt', 'app.js '])('the filter "%s" finds its file among many others', async (filter) => {
    const wanted: Record<string, string> = {
      '*é*.txt': 'Été-été.txt', 'Tệp*': 'tệp mới', '*[1]*': 'copy[1].txt', '{a}?b*': '{A}-b', '*,c.txt': 'b,C.txt', 'app.js ': 'app.js ',
    };
    const path = `/home/testuser/${folder}/letters`;
    await connection.exec(`mkdir -p ${path}/z && cd ${path} && seq 1 1100 | sed 's,$,.json,' | xargs touch; seq 1 1100 | sed 's,$,.txt,' | xargs touch`);
    for (const file of Object.values(wanted)) { await connection.writeFile(`${path}/z/${file}`, Buffer.from('')); }
    expect(await provider.setFilenameFilter(filter, path, connection)).toMatchObject({ count: 1, hitLimit: false });
    provider.clearFilenameFilter();
    provider.setCurrentPath(connection.id, path);
    provider.setFilter(filter);
    expect(await provider.searchServerForFilter()).toMatchObject({ count: 1, hitLimit: false });
    expect(provider.getDeepFilterResults(connection.id).map((f) => f.name)).toEqual([wanted[filter]]);
    provider.clearFilter();
  });

  it('a device, pipe and socket are no folders, and are never read', async () => {
    const path = `/home/testuser/${folder}/kinds`;
    await connection.exec(`mkdir -p ${path}/dir && cd ${path} && mkfifo pipe && ln -s dir link && ln -s /dev/zero endless && ln -s pipe waits && echo x > file`);
    await new Promise<void>((resolve, reject) => connection.client.openssh_forwardInStreamLocal(`${path}/socket`, (e?: Error) => (e ? reject(e) : resolve())));
    asRoot(name === 'alpineBare' ? 'alpine-bare' : name, `mknod ${path}/disk b 7 99 && mknod ${path}/zero c 1 5`);
    const files = await connection.listFiles(path);
    const kinds = files.map((f: any) => `${f.name}:${f.isDirectory ? 'folder' : f.isSpecial ? 'special' : 'file'}`);
    expect(kinds).toEqual([
      'dir:folder', 'disk:special', 'endless:file', 'file:file', 'link:file', 'pipe:special', 'socket:special', 'waits:file', 'zero:special',
    ]);

    const service = FileService.getInstance() as any;
    const at = (n: string) => files.find((f: any) => f.name === n);
    for (const n of ['pipe', 'socket', 'disk', 'zero']) { await service.openRemoteFile(connection, at(n)); }
    window.showOpenDialog.mockResolvedValueOnce([vscode.Uri.file(require('os').tmpdir())]);
    await service.downloadFolder(connection, { ...at('dir'), name: `kinds-${name}`, path });
    const [text, button] = window.showWarningMessage.mock.calls.at(-1);
    expect(text).toContain('7 link(s), devices, pipes or sockets were not downloaded');
    expect([text.endsWith(' and 4 more'), button]).toEqual([true, 'Show All']);

    // The same through a link, in every way to read a file. A pipe must not block the other file work either.
    for (const n of ['endless', 'waits', 'pipe']) {
      const reads = [
        connection.readFile(`${path}/${n}`), connection.readFileChunked(`${path}/${n}`, () => undefined),
        connection.readFileFirstLines(`${path}/${n}`, 3), connection.readFileLastLines(`${path}/${n}`, 3),
        service.copyFileCrossHost(connection, `${path}/${n}`, connection, `${path}/copy`),
      ];
      const refused = expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('is a device, pipe or socket') }) });
      expect(await Promise.allSettled(reads)).toEqual(reads.map(() => refused));
    }
    expect((await connection.readFile(`${path}/file`)).toString()).toBe('x\n');
    await connection.deleteFile(`${path}/socket`);
    expect((await connection.listFiles(path)).map((f: any) => f.name)).not.toContain('socket');
  });

  it('Delete with Backup of a pipe, socket or device asks, and never reads it', async () => {
    const path = `/home/testuser/${folder}/odd kinds`;
    await connection.exec(`mkdir "${path}" && cd "${path}" && mkfifo pipe && ln -s pipe to-pipe && ln -s /dev/zero to-zero && echo x > file && ln -s file to-file && mkdir dir && mkfifo dir/pipe && echo kept > dir/file`);
    for (const socket of ['socket', 'dir/socket']) {
      await new Promise<void>((resolve, reject) => connection.client.openssh_forwardInStreamLocal(`${path}/${socket}`, (e?: Error) => (e ? reject(e) : resolve())));
    }
    asRoot(name === 'alpineBare' ? 'alpine-bare' : name, `mknod "${path}/zero" c 1 5; chmod 666 "${path}/zero"`);
    const service = FileService.getInstance();
    const files = await connection.listFiles(path);
    const remove = async (file: string, answer?: string) => {
      window.showWarningMessage.mockReset().mockResolvedValueOnce('Delete with Backup').mockResolvedValue(answer);
      const deleted = await service.deleteRemote(connection, files.find((f: any) => f.name === file));
      return [file, deleted, window.showWarningMessage.mock.calls.length];
    };
    for (const file of ['pipe', 'to-pipe', 'to-zero', 'zero', 'socket']) {
      expect(await remove(file)).toEqual([file, false, 2]);
      expect(window.showWarningMessage.mock.calls[1][0]).toContain(`Could not back up "${file}"`);
    }
    for (const file of ['to-pipe', 'to-zero', 'pipe']) { expect(await remove(file, 'Delete Without Backup')).toEqual([file, true, 2]); }
    for (const file of ['to-file', 'file', 'dir']) { expect(await remove(file)).toEqual([file, true, 1]); }
    expect(await connection.exec(`cd "${path}"; ls -A`)).toBe('socket\nzero\n');

    const backups = (await service.listAllServerBackups(connection)).filter((b: any) => b.path.includes('/dir_'));
    expect(await connection.exec(`tar -tzf '${backups[0].path}' | sort`)).toMatch(/^\.\/dir\/\n\.\/dir\/file\n\.\/dir\/pipe\n$/);
  }, 60_000);

  it('a file pasted into the home folder shows at once', async () => {
    provider.setCurrentPath(connection.id, '~');
    expect(await shownFiles(provider, connection.id)).not.toContain('new-in-home.txt');
    const service = FileService.getInstance();
    const home = await service.resolveDefaultRemotePath(connection);
    await service.copyRemoteSameHost(connection, `${home}/${folder}/app.js`, `${home}/new-in-home.txt`, false);
    provider.refreshFolder(connection.id, home);
    expect(await shownFiles(provider, connection.id)).toContain('new-in-home.txt');
  });

  it('nothing spins while an unchanged open file is checked', async () => {
    const service = FileService.getInstance() as any;
    const spinners: string[] = [];
    window.setStatusBarMessage.mockImplementation((text: string) => {
      if (text.includes('~spin')) { spinners.push(text); }
      return { dispose: () => undefined };
    });
    await connection.exec(`echo one > ${folder}/open.txt`);
    const file = await connection.stat(`/home/testuser/${folder}/open.txt`);
    const local = service.getLocalFilePath(connection.id, file.path);
    await service.preloadFile(connection, file.path, local);
    const mapping = service.fileMappings.get(local);
    await service.refreshSingleFile(local, mapping, true); // may read once more
    spinners.length = 0;
    await service.refreshSingleFile(local, mapping, true);
    expect(spinners).toEqual([]);
    service.fileMappings.delete(local);
  });
});

describe('the FTP server', () => {
  it('Delete says that no backup is possible, and only "Delete Permanently" deletes', async () => {
    jest.spyOn(CredentialService.getInstance(), 'getCredentialSecret').mockResolvedValue('ftppass');
    const connection = await connectLabFtp();
    try {
      const home = (await connection.resolveHomePath()).replace(/\/$/, '');
      const path = `${home}/files-delete.txt`;
      await connection.writeFile(path, Buffer.from('only copy'));
      const file = await connection.stat(path);
      const service = FileService.getInstance();

      window.showWarningMessage.mockReset().mockResolvedValue(undefined);
      expect(await service.deleteRemote(connection, file)).toBe(false);
      const [message, options, ...buttons] = window.showWarningMessage.mock.calls[0];
      expect(buttons).toEqual(['Delete Permanently']);
      expect(`${message} ${options.detail}`).toMatch(/no backup is possible/i);
      expect(asRoot('ftp', 'cat /home/ftpuser/files-delete.txt')).toBe('only copy');

      window.showWarningMessage.mockResolvedValue('Delete Permanently');
      expect(await service.deleteRemote(connection, file)).toBe(true);
      expect(asRoot('ftp', 'ls /home/ftpuser')).not.toContain('files-delete.txt');
    } finally {
      await connection.disconnect();
    }
  });
});

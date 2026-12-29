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

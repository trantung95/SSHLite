/** Files dropped on the tree from this computer. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createMockConnection, createMockRemoteFile } from '../__mocks__/testHelpers';
import { localFolder, localUri, useRealFiles } from '../__mocks__/realFiles';
import { ConnectionManager } from '../connection/ConnectionManager';
import { UploadService } from '../services/UploadService';
import { SearchPanel } from '../webviews/SearchPanel';
import { ConnectionTreeItem, FileTreeItem, FileTreeProvider } from './FileTreeProvider';

const window = vscode.window as any;
const FILES = 'application/vnd.code.tree.sshlite.file';
let provider: FileTreeProvider;
let conn: any;
let local: string;
/** Remote path to content of everything that was uploaded. */
let uploaded: Record<string, string>;

beforeEach(() => {
  jest.clearAllMocks();
  useRealFiles();
  uploaded = {};
  conn = createMockConnection({ id: 'box:22:joe' });
  conn.resolveHomePath = jest.fn(async () => '/home/joe');
  conn.uploadFile = jest.fn(async (remotePath: string, source: () => AsyncIterable<Buffer>) => {
    const pieces: Buffer[] = [];
    for await (const piece of source()) { pieces.push(piece); }
    uploaded[remotePath] = Buffer.concat(pieces).toString();
  });
  jest.spyOn(ConnectionManager.getInstance(), 'getConnection').mockReturnValue(conn);
  provider = new FileTreeProvider();
  local = localFolder({ 'a b.txt': 'one', 'dir/c.txt': 'two' });
});
afterEach(() => {
  provider.dispose();
  jest.restoreAllMocks();
  fs.rmSync(local, { recursive: true, force: true });
});

const row = (name: string, isDirectory: boolean) =>
  new FileTreeItem(createMockRemoteFile(name, { path: `/srv/${name}`, isDirectory }), conn);
const address = (name: string): string => encodeURI(`file:///${localUri(path.join(local, name)).path.replace(/^\//, '')}`);

function transfer(uriList?: string, files: Array<{ name: string; uri?: vscode.Uri; content?: string }> = []): any {
  const data = new vscode.DataTransfer();
  if (uriList !== undefined) { data.set('text/uri-list', new vscode.DataTransferItem(uriList)); }
  files.forEach((file, i) => data.set(`type/${i}`, {
    value: '', asString: async () => '',
    asFile: () => ({ name: file.name, uri: file.uri, data: async () => Buffer.from(file.content ?? '') }),
  } as any));
  return data;
}

it('takes drops of files from outside', () => {
  expect(provider.dropMimeTypes).toEqual(expect.arrayContaining(['text/uri-list', 'files', FILES]));
});

it('uploads files and folders dropped on a folder', async () => {
  await provider.handleDrop(row('www', true), transfer(`${address('a b.txt')}\r\n${address('dir')}`), {} as any);
  expect(uploaded).toEqual({ '/srv/www/a b.txt': 'one', '/srv/www/dir/c.txt': 'two' });
  expect(conn.mkdir).toHaveBeenCalledWith('/srv/www/dir');
});

it('uploads into the home folder when dropped on a server that shows it', async () => {
  await provider.handleDrop(new ConnectionTreeItem(conn), transfer(address('a b.txt')), {} as any);
  expect(uploaded).toEqual({ '/home/joe/a b.txt': 'one' });
});

it('uploads a file once that comes as an address and as a file, and one that is only in memory', async () => {
  await provider.handleDrop(row('www', true), transfer(address('a b.txt'), [
    { name: 'a b.txt', uri: vscode.Uri.parse(address('a b.txt')) },
    { name: 'pasted.txt', content: 'memory' },
  ]), {} as any);
  expect(uploaded).toEqual({ '/srv/www/a b.txt': 'one', '/srv/www/pasted.txt': 'memory' });
});

it('refuses what is not on this computer, names it, and uploads the rest', async () => {
  await provider.handleDrop(row('www', true),
    transfer(`vscode-remote://ssh-remote+box/home/me/far.txt\nhttps://example.com/page\n${address('a b.txt')}`), {} as any);
  expect(uploaded).toEqual({ '/srv/www/a b.txt': 'one' });
  expect(window.showWarningMessage).toHaveBeenCalledWith('Only files and folders on this computer can be uploaded. Left out: far.txt, page');
});

it('a drag between rows of the tree still moves, also when VS Code adds the addresses of the rows', async () => {
  const data = transfer('ssh://box/srv/x.txt');
  data.set(FILES, new vscode.DataTransferItem([{ connectionId: conn.id, remotePath: '/srv/x.txt', isDirectory: false, name: 'x.txt' }]));
  conn.rename = jest.fn(async () => undefined);
  await provider.handleDrop(row('www', true), data, {} as any);
  expect(uploaded).toEqual({});
  expect(window.showWarningMessage).not.toHaveBeenCalled();
  expect(conn.rename).toHaveBeenCalledWith('/srv/x.txt', '/srv/www/x.txt');
});

it('says where to drop when the target is empty space', async () => {
  await provider.handleDrop(undefined, transfer(address('a b.txt')), {} as any);
  expect(uploaded).toEqual({});
  expect(window.showInformationMessage).toHaveBeenCalledWith('Drop onto a folder or a server to upload.');
});

it('a dropped name makes no link in the message', async () => {
  await provider.handleDrop(row('www', true), transfer('https://example.com/[Fix](command:x)'), {} as any);
  expect(window.showWarningMessage).toHaveBeenCalledWith('Only files and folders on this computer can be uploaded. Left out: [Fix] (command:x)');
});

it('a search that connected the server leaves it connected from the drop on, before any question', async () => {
  const kept = jest.spyOn(SearchPanel.getInstance(), 'keepConnection');
  let keptBefore: unknown[] = [];
  jest.spyOn(UploadService.getInstance(), 'upload').mockImplementation(async () => {
    keptBefore = kept.mock.calls.flat();
    return [];
  });
  await provider.handleDrop(row('www', true), transfer(address('a b.txt')), {} as any);
  expect(keptBefore).toEqual([conn.id]);
});

/**
 * Docker integration: what happens in the editor and the file tree after a click on a search
 * result, on a real server (container hybr8-prod-web-01, 127.0.0.1:2201):
 *  1. saving a file that is not UTF-8 never changes its bytes on the server unasked;
 *  2. "Reveal in File Tree" finds a file that is newer than the listing of its folder;
 *  3. "Index Folder" fails for a folder that is not there, and tells which folders it cannot read.
 *
 * Remote scratch dir: /home/testuser/audit-fix-ext/ only.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FileTreeProvider } from '../providers/FileTreeProvider';
import { CredentialService } from '../services/CredentialService';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { FileService } from '../services/FileService';
import { setMockConfig } from '../__mocks__/vscode';

const ROOT = '/home/testuser/audit-fix-ext';
const knownHosts: Record<string, unknown> = {};
const warning = vscode.window.showWarningMessage as jest.Mock;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

interface Doc { uri: vscode.Uri; text: string; getText(): string; positionAt(n: number): vscode.Position; save(): Promise<boolean> }
const documents = vscode.workspace.textDocuments as unknown as Doc[];

/** Like VS Code with "files.encoding": "utf8": a byte order mark is no text, and stays in the file. */
function documentOf(local: string): Doc {
  let doc = documents.find((d) => d.uri.fsPath === local);
  if (!doc) {
    const bytes = fs.existsSync(local) ? fs.readFileSync(local) : Buffer.alloc(0); // the preview of a large file has no local copy
    const mark = bytes.subarray(0, 3).equals(BOM) ? BOM : Buffer.alloc(0);
    doc = {
      uri: vscode.Uri.file(local),
      text: bytes.subarray(mark.length).toString('utf-8'),
      getText() { return this.text; },
      positionAt: (n) => new vscode.Position(0, n),
      async save() { fs.writeFileSync(local, Buffer.concat([mark, Buffer.from(this.text)])); return true; },
    };
    documents.push(doc);
  }
  return doc;
}

let conn: SSHConnection;

beforeAll(async () => {
  setGlobalState({
    get: <T>(key: string, def?: T) => (knownHosts[key] as T) ?? (def as T),
    update: async (key: string, value: unknown) => { knownHosts[key] = value; },
    keys: () => Object.keys(knownHosts),
  } as vscode.Memento);
  (CredentialService as any)._instance = {
    getCredentialSecret: async () => 'testpass', getOrPrompt: async () => 'testpass', initialize: () => undefined,
  };
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  warning.mockResolvedValue('Accept New Key');
  conn = new SSHConnection(
    { id: 'search-editor', name: 'web', host: '127.0.0.1', port: 2201, username: 'testuser', source: 'saved' },
    { id: 'pw', label: 'pw', type: 'password' }
  );
  await conn.connect();
  (ConnectionManager.getInstance() as any)._connections.set(conn.id, conn);
  await conn.exec(`rm -rf ${ROOT}; mkdir -p ${ROOT}`);
});

afterAll(async () => {
  await conn.exec(`chmod -R u+rwx ${ROOT}; rm -rf ${ROOT} /tmp/.ssh-lite-backups-$(id -u)/sleditor-*`).catch(() => undefined);
  (ConnectionManager.getInstance() as any)._connections.delete(conn.id);
  await conn.disconnect();
});

describe('saving a file, byte by byte on the server', () => {
  let service: any;

  beforeAll(() => {
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (p: any) => documentOf(p.fsPath ?? p));
    (vscode.workspace.applyEdit as jest.Mock).mockImplementation(async (edit: any) => {
      for (const { uri, text } of edit.edits) { documentOf(uri.fsPath).text = text; }
      return true;
    });
    setMockConfig('sshLite.uploadDebounceMs', 5);
    service = FileService.getInstance();
  });
  afterAll(() => service.dispose());
  beforeEach(() => warning.mockReset().mockResolvedValue(undefined));

  /** Open the file, replace "port=1" by "port=2" and press Ctrl+S; the bytes on the server after that. */
  async function editAndSave(name: string, content: Buffer): Promise<Buffer> {
    const remote = `${ROOT}/${name}`;
    await conn.writeFile(remote, content);
    await service.openRemoteFile(conn, {
      name, path: remote, isDirectory: false, size: content.length, modifiedTime: 1, connectionId: conn.id,
    });
    for (let i = 0; i < 400 && !service.findLocalPath(conn.id, remote); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const doc = documentOf(service.findLocalPath(conn.id, remote));
    doc.text = doc.text.replace('port=1', 'port=2');
    expect(doc.text).toContain('port=2');
    await doc.save();
    service.handleFileSave(doc);
    await service.flushPendingUpload(doc.uri.fsPath);
    return conn.readFile(remote);
  }
  const questions = (): string[] => warning.mock.calls.map((c) => String(c[0])).filter((m) => /is not UTF-8/.test(m));

  const latin1 = (repeat = 1): Buffer => Buffer.from('caf\u00e9 \u00fc\n'.repeat(repeat) + 'port=1\n', 'latin1');

  it.each<[string, Buffer]>([
    ['sleditor-latin1.txt', latin1()],
    ['sleditor-latin1-large.txt', latin1(200000)], // the download in parts
  ])('%s keeps every byte while the question is not answered with "Upload Anyway"', async (name, content) => {
    expect((await editAndSave(name, content)).equals(content)).toBe(true);
    expect(questions()).toHaveLength(1);
  });

  it('UTF-16 is not turned into UTF-8 unasked either', async () => {
    const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('caf\u00e9\n', 'utf16le')]);
    const remote = `${ROOT}/sleditor-utf16.txt`;
    await conn.writeFile(remote, content);
    const local = service.getLocalFilePath(conn.id, remote);
    await service.preloadFile(conn, remote, local);
    const doc = documentOf(local);
    doc.text = 'caf\u00e9 2\n'; // VS Code knows the encoding by the byte order mark
    service.handleFileSave(doc);
    await service.flushPendingUpload(local);
    expect((await conn.readFile(remote)).equals(content)).toBe(true);
    expect(questions()).toHaveLength(1);
  });

  it('"Upload Anyway" uploads it', async () => {
    warning.mockResolvedValue('Upload Anyway');
    expect((await editAndSave('sleditor-anyway.txt', latin1())).toString()).toContain('port=2');
  });

  it.each<[string, string]>([
    ['sleditor-utf8.txt', 'caf\u00e9 \u4f60\u597d\r\n'],
    ['sleditor-bom.txt', '\uFEFFcaf\u00e9\n'],
    ['sleditor-bom-large.txt', '\uFEFF' + 'caf\u00e9 0123456789\n'.repeat(100000)],
  ])('%s: only the edit is changed, and nothing is asked', async (name, text) => {
    const saved = await editAndSave(name, Buffer.from(`${text}port=1\n`));
    expect(saved.equals(Buffer.from(`${text}port=2\n`))).toBe(true);
    expect(questions()).toEqual([]);
  });
});

describe('Reveal in File Tree', () => {
  it('finds a file that was made after its folder was listed, and gives nothing for one that is gone', async () => {
    await conn.exec(`mkdir -p ${ROOT}/tree/sub && touch ${ROOT}/tree/sub/old.txt`);
    const provider = new FileTreeProvider();
    try {
      provider.setCurrentPath(conn.id, '~');
      expect((await provider.revealFile(conn.id, `${ROOT}/tree/sub/old.txt`))!.file.name).toBe('old.txt');
      await conn.exec(`mkdir ${ROOT}/tree/later && touch ${ROOT}/tree/sub/new.txt ${ROOT}/tree/later/deep.txt`);
      expect((await provider.revealFile(conn.id, `${ROOT}/tree/sub/new.txt`))!.file.name).toBe('new.txt');
      expect((await provider.revealFile(conn.id, `${ROOT}/tree/later/deep.txt`))!.file.name).toBe('deep.txt');
      await conn.exec(`rm ${ROOT}/tree/sub/new.txt; mkdir ${ROOT}/tree/again`);
      expect(await provider.revealFile(conn.id, `${ROOT}/tree/sub/never.txt`)).toBeUndefined();
    } finally {
      provider.dispose();
    }
  });
});

describe('Index Folder', () => {
  let store: string;
  let service: any;

  beforeAll(async () => {
    store = fs.mkdtempSync(path.join(os.tmpdir(), 'index-'));
    (FilenameIndexService as any)._instance = undefined;
    service = FilenameIndexService.getInstance();
    const values = new Map<string, unknown>();
    service.initialize({
      globalStorageUri: vscode.Uri.file(store),
      globalState: { get: (k: string, d?: unknown) => values.get(k) ?? d, update: async (k: string, v: unknown) => { values.set(k, v); } },
    });
    await conn.exec(`mkdir -p ${ROOT}/index/closed && cd ${ROOT}/index && touch a b c closed/d && chmod 000 closed`);
  });
  afterAll(() => fs.rmSync(store, { recursive: true, force: true }));

  it('fails for a folder that does not exist', async () => {
    await expect(service.buildIndex(conn, `${ROOT}/gone`)).rejects.toThrow(/gone does not exist/);
    expect(service.getSnapshotMeta(conn, `${ROOT}/gone`)).toBeNull();
  });

  it('allows exactly as many files as the limit, and names the folders it could not read', async () => {
    setMockConfig('sshLite.filenameIndexMaxEntries', 2);
    expect(await service.buildIndex(conn, `${ROOT}/index`)).toEqual({ refused: 'too-large', limit: 2 });
    setMockConfig('sshLite.filenameIndexMaxEntries', 3);
    expect(await service.buildIndex(conn, `${ROOT}/index`)).toMatchObject({ count: 3 });
    expect(await service.search(conn, `${ROOT}/index`, 'a', false)).toMatchObject({ count: 3, unreadable: [`${ROOT}/index/closed`] });
  });
});

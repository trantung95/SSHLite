/**
 * Server backups, temporary files and Sudo Mode file operations against real servers:
 *   2201 (users testuser and admin)            - two accounts on one server
 *   2204 (usernopasswd, pwfiles, plainuser) - sudo, and one account attacking another
 *
 * Needs only the base containers. Every remote fixture lives in FIX below a home folder
 * or carries the "hostsfiles" name, and is removed again.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { FileService } from '../services/FileService';
import { ServerTreeItem } from '../providers/HostTreeProvider';
import { activate } from '../extension';
import { normalizeLocalPath } from '../utils/helpers';
import { IHostConfig, IRemoteFile } from '../types';
import { setMockConfig } from '../__mocks__/vscode';

const HOST = '127.0.0.1';
const LEGACY = '/tmp/.ssh-lite-backups';
const FIX = 'sshlite-it-hosts-files';
const TS = /_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z/;

const knownHosts: Record<string, unknown> = {};
var saveListener: ((doc: unknown) => void) | undefined;

interface FakeDoc {
  uri: vscode.Uri; text: string; isDirty: boolean;
  getText(): string; positionAt(o: number): vscode.Position; save(): Promise<boolean>;
}
const openDocs = vscode.workspace.textDocuments as unknown as FakeDoc[];

/** An open editor tab for a local file. */
function openDoc(p: string): FakeDoc {
  const found = openDocs.find((d) => normalizeLocalPath(d.uri.fsPath) === normalizeLocalPath(p));
  if (found) { return found; }
  const doc: FakeDoc = {
    uri: vscode.Uri.file(p),
    text: fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '',
    isDirty: false,
    getText() { return this.text; },
    positionAt(o: number) { return new vscode.Position(0, o); },
    async save() { fs.writeFileSync(p, this.text); this.isDirty = false; return true; },
  };
  openDocs.push(doc);
  return doc;
}
function closeDoc(p: string): void {
  const at = openDocs.findIndex((d) => normalizeLocalPath(d.uri.fsPath) === normalizeLocalPath(p));
  if (at >= 0) { openDocs.splice(at, 1); }
}

const warn = vscode.window.showWarningMessage as jest.Mock;
const showError = vscode.window.showErrorMessage as jest.Mock;
const info = vscode.window.showInformationMessage as jest.Mock;
const input = vscode.window.showInputBox as jest.Mock;
const pick = vscode.window.showQuickPick as jest.Mock;
const bar = vscode.window.setStatusBarMessage as jest.Mock;
const texts = (m: jest.Mock): string => m.mock.calls.map((c) => String(c[0])).join('\n');

const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const live: SSHConnection[] = [];

async function connect(port: number, username: string, password: string): Promise<SSHConnection> {
  (CredentialService as any)._instance = {
    getCredentialSecret: jest.fn().mockResolvedValue(password),
    getOrPrompt: jest.fn().mockResolvedValue(password),
    listCredentials: jest.fn().mockReturnValue([]),
    initialize: jest.fn(),
  };
  info.mockResolvedValue('Yes, Connect');
  warn.mockResolvedValue('Accept New Key');
  const id = `${HOST}:${port}:${username}`;
  const host: IHostConfig = { id, name: `srv${port}`, host: HOST, port, username, source: 'saved' };
  const cred: SavedCredential = { id: `cred-${id}`, label: 'pw', type: 'password' };
  const conn = new SSHConnection(host, cred);
  await conn.connect();
  (ConnectionManager.getInstance() as any)._connections.set(conn.id, conn);
  live.push(conn);
  return conn;
}

function remoteFile(conn: SSHConnection, p: string, isDirectory = false, size = 1): IRemoteFile {
  return { name: p.split('/').pop()!, path: p, isDirectory, size, modifiedTime: 0, connectionId: conn.id };
}

async function waitFor(cond: () => boolean, ms = 10000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) { await new Promise((r) => setTimeout(r, 25)); }
  return cond();
}

let service: FileService;
let commands: (id: string) => (...args: unknown[]) => Promise<void>;
let testuser: SSHConnection;
let admin: SSHConnection;
let plain: SSHConnection;
let other: SSHConnection;
let sudoer: SSHConnection;
const home = (c: SSHConnection): string => `/home/${c.host.username}/${FIX}`;

/** Open a remote file in an editor, through the real open flow. */
async function openFile(conn: SSHConnection, p: string): Promise<string> {
  const size = (await conn.stat(p)).size;
  await service.openRemoteFile(conn, remoteFile(conn, p, false, size));
  const local = (): string | undefined => (service as any).findLocalPath(conn.id, p);
  expect(await waitFor(() => !!local())).toBe(true);
  return local()!;
}

/** Edit an open file and press Ctrl+S: the upload is now waiting for the debounce timer. */
function editAndSave(local: string, text: string): void {
  const doc = openDoc(local);
  doc.text = text;
  fs.writeFileSync(local, text);
  saveListener!(doc);
}

/** Answer "View All Backups": pick the backup of `name`, then `action`. */
async function viewAllBackups(conn: SSHConnection, name: string, action: 'view' | 'restore' | 'delete'): Promise<void> {
  pick.mockReset();
  pick.mockImplementationOnce(async (items: any[]) => {
    const item = items.find((i) => i.label.replace(/^\S+ /, '') === name);
    if (!item) { throw new Error(`no backup of ${name} in: ${items.map((i) => i.label).join(' | ')}`); }
    return item;
  });
  pick.mockImplementationOnce(async (items: any[]) => items.find((i) => i.value === action));
  await service.showAllBackups(conn);
}

beforeAll(async () => {
  setGlobalState({
    get: <T>(key: string, def?: T) => (knownHosts[key] as T) ?? (def as T),
    update: async (k: string, v: unknown) => { knownHosts[k] = v; },
    keys: () => Object.keys(knownHosts),
  } as vscode.Memento);
  (vscode.workspace as any).onDidSaveTextDocument = (cb: (d: unknown) => void) => {
    saveListener = cb;
    return { dispose: jest.fn() };
  };
  (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (p: string) => openDoc(p));
  (vscode.workspace.applyEdit as jest.Mock).mockImplementation(async (edit: { edits: Array<{ uri: vscode.Uri; text: string }> }) => {
    for (const e of edit.edits) {
      const d = openDocs.find((x) => x.uri.fsPath === e.uri.fsPath);
      if (d) { d.text = e.text; }
    }
    return true;
  });

  testuser = await connect(2201, 'testuser', 'testpass');
  admin = await connect(2201, 'admin', 'adminpass');
  plain = await connect(2204, 'plainuser', 'plainpw');
  other = await connect(2204, 'usernopasswd', 'nopw');
  sudoer = await connect(2204, 'pwfiles', 'pwsecret');

  // The real command handlers, with the real services behind them.
  (CredentialService as any)._instance = undefined;
  const memento = { get: jest.fn((_k: string, d?: unknown) => d), update: jest.fn().mockResolvedValue(undefined), keys: () => [], setKeysForSync: jest.fn() };
  const register = vscode.commands.registerCommand as jest.Mock;
  register.mockClear();
  activate({
    subscriptions: [],
    extension: { packageJSON: { version: '0.0.0-test' }, extensionKind: vscode.ExtensionKind.UI },
    extensionPath: '/fake', extensionUri: vscode.Uri.file('/fake'), globalStorageUri: vscode.Uri.file('/fake/storage'),
    globalState: memento, workspaceState: memento,
    secrets: { get: jest.fn().mockResolvedValue(undefined), store: jest.fn(), delete: jest.fn(), onDidChange: jest.fn() },
  } as unknown as vscode.ExtensionContext);
  commands = (id) => register.mock.calls.find((c) => c[0] === id)![1];
  service = FileService.getInstance();
}, 60000);

afterAll(async () => {
  for (const c of live) {
    try {
      await c.exec(`chmod -R u+rwx ${home(c)} 2>/dev/null; rm -rf ${home(c)} ~/hostsfiles-* /tmp/.ssh-lite-backups-$(id -u)/*hostsfiles* /tmp/.ssh-lite-backups-$(id -u)/.hostsfiles* ${LEGACY}/*hostsfiles* 2>/dev/null; true`);
    } catch { /* best effort */ }
    (ConnectionManager.getInstance() as any)._connections.delete(c.id);
    try { await c.disconnect(); } catch { /* ignore */ }
  }
  try { service.dispose(); } catch { /* ignore */ }
});

beforeEach(async () => {
  for (const m of [warn, showError, info, input, pick]) { m.mockReset().mockResolvedValue(undefined); }
  bar.mockClear();
  openDocs.length = 0;
  setMockConfig('sshLite.uploadDebounceMs', 10);
  setMockConfig('sshLite.fileRefreshInterval', 0);
  for (const c of live) {
    c.disableSudoMode();
    await c.exec(`chmod -R u+rwx ${home(c)} 2>/dev/null; rm -rf ${home(c)}; mkdir -p ${home(c)}`);
  }
}, 30000);

describe('server backups', () => {
  it('S4: another account on the server cannot read a backup', async () => {
    const secret = `${home(testuser)}/hostsfiles-key`;
    await testuser.exec(`printf TOPSECRET > ${secret}; chmod 600 ${secret}; mkdir ${home(testuser)}/hostsfiles-dir; cp ${secret} ${home(testuser)}/hostsfiles-dir/k`);

    const file = await service.createServerBackup(testuser, secret);
    const folder = await (service as any).createDirectoryBackup(testuser, `${home(testuser)}/hostsfiles-dir`);
    for (const backup of [file, folder]) {
      expect(backup).toBeDefined();
      expect((await testuser.readFile(backup!)).length).toBeGreaterThan(0);
      await expect(admin.readFile(backup!)).rejects.toThrow();
      expect((await admin.exec(`ls ${sq(path.posix.dirname(backup!))} 2>&1 || true`))).not.toContain('hostsfiles');
      expect((await testuser.exec(`ls -ld ${sq(path.posix.dirname(backup!))} ${sq(backup!)} | cut -c1-10`)).trim().split('\n'))
        .toEqual(['drwx------', '-rw-------']);
    }
    // The way back still gives the bytes.
    await testuser.exec(`printf changed > ${secret}`);
    expect(await service.restoreFromServerBackup(testuser, secret, file!)).toBe(true);
    expect((await testuser.readFile(secret)).toString()).toBe('TOPSECRET');
  }, 30000);

  it('S4: a deleted script comes back with its permissions', async () => {
    const script = `${home(testuser)}/hostsfiles-run.sh`;
    await testuser.exec(`printf 'echo hi\\n' > ${script}; chmod 755 ${script}`);
    warn.mockResolvedValue('Delete with Backup');
    expect(await service.deleteRemote(testuser, remoteFile(testuser, script))).toBe(true);
    expect(await testuser.fileExists(script)).toBe(false);

    warn.mockResolvedValue('Restore');
    input.mockResolvedValue('');
    await viewAllBackups(testuser, 'hostsfiles-run.sh', 'restore');
    expect(showError).not.toHaveBeenCalled();
    expect((await testuser.exec(`ls -l ${script} | cut -c1-10`)).trim()).toBe('-rwxr-xr-x');
  }, 30000);

  it.each([
    ['a folder of its own that everybody may write to', (d: string) => `mkdir -m 777 ${d}`],
    ['a link to a folder of its own', (d: string) => `mkdir -m 777 /home/usernopasswd/${FIX}/trap; chmod 755 /home/usernopasswd /home/usernopasswd/${FIX}; ln -s /home/usernopasswd/${FIX}/trap ${d}`],
    ['a link to a folder of the victim', (d: string) => `ln -s /home/plainuser/${FIX} ${d}`],
  ])('S4: no backup goes to a folder another account put there first (%s)', async (_what, plant) => {
    const uid = (await plain.exec('id -u')).trim();
    const dir = `/tmp/.ssh-lite-backups-${uid}`;
    const file = `${home(plain)}/hostsfiles-victim.txt`;
    await plain.exec(`rm -rf ${dir}; printf private > ${file}`);
    await other.exec(plant(dir));
    try {
      const before = await plain.exec(`ls -A ${home(plain)}`);
      expect(await service.createServerBackup(plain, file)).toBeUndefined();
      expect(await (service as any).createDirectoryBackup(plain, home(plain))).toBeUndefined();
      expect((await other.exec(`ls -A ${dir}/ 2>/dev/null || true`)).trim()).toBe(_what.includes('victim') ? before.trim() : '');
      expect(await plain.exec(`ls -A ${home(plain)}`)).toBe(before);

      // Deleting with a backup says that there is none, and keeps the file.
      warn.mockResolvedValueOnce('Delete with Backup').mockResolvedValueOnce(undefined);
      expect(await service.deleteRemote(plain, remoteFile(plain, file))).toBe(false);
      expect(texts(warn)).toContain('Could not back up');
      expect(await plain.fileExists(file)).toBe(true);
    } finally {
      await other.exec(`rm -rf ${dir}`);
    }
  }, 30000);

  it('a backup that is only partly made is not claimed', async () => {
    const dir = `${home(plain)}/hostsfiles-part`;
    await plain.exec(`mkdir ${dir}; echo a > ${dir}/a; echo b > ${dir}/b; chmod 000 ${dir}/b`);
    expect(await (service as any).createDirectoryBackup(plain, dir)).toBeUndefined();
    expect((await service.listAllServerBackups(plain)).map((b) => b.name).filter((n) => n.startsWith('hostsfiles-part'))).toEqual([]);
  }, 30000);

  it('S7: backups of files whose name starts with a dot are listed and cleared', async () => {
    const file = `${home(plain)}/.hostsfiles-env`;
    await plain.exec(`echo KEY=1 > ${file}`);
    const backup = await service.createServerBackup(plain, file);
    expect((await service.listAllServerBackups(plain)).map((b) => b.path)).toContain(backup);
    expect(await service.clearServerBackups(plain)).toBeGreaterThanOrEqual(1);
    expect((await plain.exec(`test -e ${sq(backup!)} && echo left || echo gone`)).trim()).toBe('gone');
  }, 30000);

  it('S8: each account has its own backups, and clearing one account leaves the other alone', async () => {
    const a = `${home(testuser)}/hostsfiles-two.txt`;
    const b = `${home(admin)}/hostsfiles-two.txt`;
    await testuser.exec(`echo A > ${a}`);
    await admin.exec(`echo B > ${b}`);
    const backupA = await service.createServerBackup(testuser, a);
    const backupB = await service.createServerBackup(admin, b);
    expect(backupA).toBeDefined();
    expect(backupB).toBeDefined();
    const listed = (await service.listAllServerBackups(admin)).map((x) => x.path);
    expect(listed).toContain(backupB);
    expect(listed).not.toContain(backupA);

    await service.clearServerBackups(admin);
    expect(await service.listAllServerBackups(admin)).toEqual([]);
    expect((await testuser.readFile(backupA!)).toString()).toBe('A\n');
  }, 30000);

  it('files of one name in many folders, saved at the same moment, all get a backup of their own', async () => {
    const folder = `${home(testuser)}/hostsfiles-same`;
    const files = Array.from({ length: 8 }, (_, i) => `${folder}/${i}/hostsfiles-index.js`);
    await testuser.exec(`for i in 0 1 2 3 4 5 6 7; do mkdir -p ${folder}/$i; echo "text $i" > ${folder}/$i/hostsfiles-index.js; done`);
    try {
      const backups = await Promise.all(files.map((file) => service.createServerBackup(testuser, file)));
      const texts = await Promise.all(backups.map(async (backup) => (await testuser.readFile(backup!)).toString()));
      expect(texts).toEqual(files.map((_, i) => `text ${i}\n`));
    } finally {
      // Not all backups of the account: other test files use it at the same moment
      await testuser.exec(`rm -rf ${folder} /tmp/.ssh-lite-backups-$(id -u)/hostsfiles-index_*`);
    }
  }, 30000);

  it('a backup that another window makes meanwhile is not one that could not be deleted', async () => {
    const file = `${home(plain)}/hostsfiles-busy.txt`;
    await plain.exec(`echo x > ${file}`);
    const folder = (await service.createServerBackup(plain, file))!.replace(/\/[^/]*$/, '');
    const busy = plain.exec(`i=100; while [ $i -lt 1000 ]; do : > ${folder}/hostsfiles-busy_2025-01-02T03-04-05-$i"Z".txt; sleep 0.002; i=$((i+1)); done`);
    let going = true;
    void busy.finally(() => { going = false; });
    let cleared = 0;
    for (let n = 0; n < 15 && going; n++) { cleared += await service.clearServerBackups(plain); }
    await busy;
    expect(cleared).toBeGreaterThan(1);

    await service.createServerBackup(plain, file);
    await plain.exec(`chmod 500 ${folder}`);
    try {
      await expect(service.clearServerBackups(plain)).rejects.toThrow(/^(\d+) of \1 backup\(s\) could not be deleted$/);
    } finally {
      await plain.exec(`chmod 700 ${folder}`);
    }
    expect(await service.clearServerBackups(plain)).toBeGreaterThan(0);
    expect(await service.listAllServerBackups(plain)).toEqual([]);
  }, 30000);

  it('S8: with two connected accounts the commands of the server row ask which one', async () => {
    const b = `${home(admin)}/hostsfiles-row.txt`;
    await admin.exec(`echo B > ${b}`);
    await service.createServerBackup(admin, b);
    const row = new ServerTreeItem(`${HOST}:2201`, [testuser.host, admin.host], true);
    const shown: string[] = [];
    pick.mockImplementationOnce(async (items: any[]) => items.find((i) => i.connection === admin));
    pick.mockImplementationOnce(async (items: any[]) => { shown.push(...items.map((i) => i.label)); return undefined; });
    await commands('sshLite.showAllBackups')(row);
    expect(shown).toContain('$(file) hostsfiles-row.txt');
  }, 30000);

  it('backups of earlier versions stay visible, restorable, deletable and clearable; those of another account are left alone', async () => {
    const name = 'hostsfiles-old_2025-01-02T03-04-05-678Z.txt';
    const target = `${home(plain)}/hostsfiles-old.txt`;
    await plain.exec(`mkdir -p ${LEGACY}; chmod 1777 ${LEGACY} 2>/dev/null; true`);
    await plain.exec(`echo old > ${LEGACY}/${name}; echo 'x' > ${LEGACY}/hostsfiles-del_2025-01-02T03-04-05-678Z.txt; touch ${LEGACY}/.ssh-lite-index; echo ${sq(`${target}|${LEGACY}/${name}`)} >> ${LEGACY}/.ssh-lite-index`);
    await other.exec(`echo theirs > ${LEGACY}/hostsfiles-theirs_2025-01-02T03-04-05-678Z.txt`);
    try {
      const all = await service.listAllServerBackups(plain);
      expect(all.map((b) => b.name)).toEqual(expect.arrayContaining([name]));
      expect(all.map((b) => b.name).filter((n) => n.includes('theirs'))).toEqual([]);
      expect(all.find((b) => b.name === name)!.timestamp.toISOString()).toBe('2025-01-02T03:04:05.678Z');
      expect((await service.listServerBackups(plain, target)).map((b) => b.path)).toEqual([`${LEGACY}/${name}`]);

      warn.mockResolvedValue('Restore');
      input.mockResolvedValue('');
      await viewAllBackups(plain, 'hostsfiles-old.txt', 'restore');
      expect((await plain.readFile(target)).toString()).toBe('old\n');

      warn.mockResolvedValue('Delete');
      await viewAllBackups(plain, 'hostsfiles-del.txt', 'delete');
      expect((await plain.exec(`ls ${LEGACY}`))).not.toContain('hostsfiles-del');

      const count = (await service.listAllServerBackups(plain)).length;
      expect(await service.clearServerBackups(plain)).toBe(count);
      expect(await plain.exec(`ls ${LEGACY}`)).not.toContain(name);
      expect(await other.exec(`cat ${LEGACY}/hostsfiles-theirs*`)).toBe('theirs\n');
    } finally {
      await other.exec(`rm -f ${LEGACY}/hostsfiles-*`);
      await plain.exec(`rm -f ${LEGACY}/hostsfiles-* ${LEGACY}/.ssh-lite-index`);
    }
  }, 40000);

  it('S9: "original location" is where the file came from; without a record the path is asked for', async () => {
    const file = `${home(testuser)}/hostsfiles-app.conf`;
    await testuser.exec(`echo good > ${file}`);
    const backup = await service.createServerBackup(testuser, file);
    await testuser.exec(`echo broken > ${file}`);

    warn.mockResolvedValue('Restore');
    input.mockResolvedValue('');
    await viewAllBackups(testuser, 'hostsfiles-app.conf', 'restore');
    expect(input.mock.calls[0][0].prompt).toContain(file);
    expect((await testuser.readFile(file)).toString()).toBe('good\n');
    expect(await testuser.fileExists('/home/testuser/hostsfiles-app.conf')).toBe(false);

    const unknown = path.posix.join(path.posix.dirname(backup!), 'hostsfiles-lost_2025-01-02T03-04-05-678Z.txt');
    await testuser.exec(`echo lost > ${sq(unknown)}`);
    input.mockClear();
    warn.mockClear();
    await viewAllBackups(testuser, 'hostsfiles-lost.txt', 'restore');
    expect(input.mock.calls[0][0].prompt).not.toMatch(/leave empty/i);
    expect(input.mock.calls[0][0].validateInput('')).toBeTruthy();
    expect(warn).not.toHaveBeenCalled();
    expect(await testuser.fileExists('/home/testuser/hostsfiles-lost.txt')).toBe(false);
  }, 30000);

  describe('S3: restoring a folder', () => {
    let site: string;
    beforeEach(async () => {
      site = `${home(testuser)}/hostsfiles-site`;
      await testuser.exec(`mkdir -p ${site}/.dot; echo old > ${site}/index.html; echo h > ${site}/.dot/h; ln -s index.html ${site}/link`);
      expect(await (service as any).createDirectoryBackup(testuser, site)).toBeDefined();
      await testuser.exec(`echo new > ${site}/index.html; echo later > ${site}/later.txt`);
      warn.mockResolvedValue('Restore');
    });

    it('under another name leaves the original alone', async () => {
      input.mockResolvedValue(`${site}-old/`);
      await viewAllBackups(testuser, 'hostsfiles-site', 'restore');
      expect(showError).not.toHaveBeenCalled();
      expect(await testuser.exec(`cat ${site}/index.html ${site}/later.txt`)).toBe('new\nlater\n');
      expect(await testuser.exec(`cat ${site}-old/index.html ${site}-old/.dot/h; readlink ${site}-old/link; ls ${site}-old/later.txt 2>/dev/null || true`)).toBe('old\nh\nindex.html\n');
      expect((await testuser.exec(`ls -A ${home(testuser)}`)).trim().split('\n').sort()).toEqual(['hostsfiles-site', 'hostsfiles-site-old']);
    }, 30000);

    it('over an existing folder of another name backs that one up and touches only that one', async () => {
      await testuser.exec(`mkdir ${site}-2; echo mine > ${site}-2/index.html; echo keep > ${site}-2/keep.txt`);
      input.mockResolvedValue(`${site}-2`);
      await viewAllBackups(testuser, 'hostsfiles-site', 'restore');
      expect(showError).not.toHaveBeenCalled();
      expect(await testuser.exec(`cat ${site}/index.html ${site}-2/index.html ${site}-2/keep.txt`)).toBe('new\nold\nkeep\n');
      expect((await testuser.exec(`ls -A ${home(testuser)}`)).trim().split('\n').sort()).toEqual(['hostsfiles-site', 'hostsfiles-site-2']);
      const saved = (await service.listAllServerBackups(testuser)).find((b) => b.name.startsWith('hostsfiles-site-2_'));
      expect(await testuser.exec(`tar -xzOf ${sq(saved!.path)} ./hostsfiles-site-2/index.html`)).toBe('mine\n');
    }, 30000);

    it('to its own place works as before', async () => {
      input.mockResolvedValue('');
      await viewAllBackups(testuser, 'hostsfiles-site', 'restore');
      expect(showError).not.toHaveBeenCalled();
      expect(await testuser.exec(`cat ${site}/index.html`)).toBe('old\n');
    }, 30000);
  });

  it('S10: odd names are listed, viewed and deleted under their real name', async () => {
    for (const name of ['hostsfiles two  spaces.txt', `hostsfiles q'uo"te.txt`, 'hostsfiles-ünï.txt', 'hostsfiles-$(id).txt', '-hostsfiles\\n.txt']) {
      const file = `${home(testuser)}/${name}`;
      await testuser.writeFile(file, Buffer.from('12345'));
      const backup = await service.createServerBackup(testuser, file);
      const listed = (await service.listAllServerBackups(testuser)).find((b) => b.path === backup);
      expect({ name, size: listed?.size }).toEqual({ name, size: 5 });
      expect((await service.listServerBackups(testuser, file)).map((b) => b.path)).toEqual([backup]);
      warn.mockResolvedValue('Delete');
      await viewAllBackups(testuser, name, 'delete');
      expect((await testuser.exec(`test -e ${sq(backup!)} && echo left || echo gone`)).trim()).toBe('gone');
    }
  }, 60000);

  describe('S15: a restored file that is open in an editor', () => {
    let file: string;
    let local: string;
    beforeEach(async () => {
      file = `${home(testuser)}/hostsfiles-open.txt`;
      await testuser.exec(`echo good > ${file}`);
      local = await openFile(testuser, file);
      expect(await waitFor(() => !!(service as any).fileMappings.get(local)?.serverBackupPath)).toBe(true);
      await testuser.exec(`echo bad > ${file}`);
      await service.refreshOpenFile(testuser, file);
      expect(fs.readFileSync(local, 'utf-8')).toBe('bad\n');
      (vscode.commands.executeCommand as jest.Mock).mockClear();
      openDoc(local).text = 'bad\n';
      warn.mockReset().mockResolvedValue('Restore');
      input.mockResolvedValue('');
    });

    it('shows the restored text when it has no unsaved changes', async () => {
      await viewAllBackups(testuser, 'hostsfiles-open.txt', 'restore');
      expect((await testuser.readFile(file)).toString()).toBe('good\n');
      expect(fs.readFileSync(local, 'utf-8')).toBe('good\n');
    }, 30000);

    it('keeps text typed while the restored file is read back', async () => {
      const read = testuser.readFile.bind(testuser);
      let restoredRead = false;
      const spy = jest.spyOn(testuser, 'readFile').mockImplementation(async (p: string) => {
        const content = await read(p);
        if (p === file && content.toString() === 'good\n') {
          restoredRead = true;
          openDoc(local).isDirty = true;
          openDoc(local).text = 'typed meanwhile';
        }
        return content;
      });
      try {
        await viewAllBackups(testuser, 'hostsfiles-open.txt', 'restore');
      } finally {
        spy.mockRestore();
      }
      expect(restoredRead).toBe(true);
      expect(fs.readFileSync(local, 'utf-8')).toBe('bad\n');
      expect(openDoc(local).text).toBe('typed meanwhile');
      expect(texts(warn)).toMatch(/hostsfiles-open\.txt.*unsaved changes/);
    }, 30000);

    it('keeps a saved edit whose upload failed, and says so', async () => {
      await testuser.exec(`chmod 444 ${file}`);
      editAndSave(local, 'only here\n');
      expect(await waitFor(() => (service as any).failedUploadFiles.has(local))).toBe(true);
      await testuser.exec(`chmod 644 ${file}`);
      warn.mockClear();
      await viewAllBackups(testuser, 'hostsfiles-open.txt', 'restore');
      expect((await testuser.readFile(file)).toString()).toBe('good\n');
      expect(fs.readFileSync(local, 'utf-8')).toBe('only here\n');
      expect(texts(warn)).toMatch(/hostsfiles-open\.txt.*unsaved changes/);
      expect((service as any).failedUploadFiles.has(local)).toBe(true);

      editAndSave(local, 'only here\n');
      await (service as any).flushPendingUpload(local);
      expect((await testuser.readFile(file)).toString()).toBe('only here\n');
      expect((service as any).failedUploadFiles.has(local)).toBe(false);
    }, 30000);

    it.each(['all', 'one'])('keeps unsaved changes and says so (%s)', async (from) => {
      openDoc(local).isDirty = true;
      openDoc(local).text = 'my unsaved work';
      if (from === 'all') {
        await viewAllBackups(testuser, 'hostsfiles-open.txt', 'restore');
      } else {
        const [backup] = await service.listServerBackups(testuser, file);
        expect(await service.restoreFromServerBackup(testuser, file, backup.path)).toBe(true);
      }
      expect((await testuser.readFile(file)).toString()).toBe('good\n');
      expect(fs.readFileSync(local, 'utf-8')).toBe('bad\n');
      expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('workbench.action.files.revert', expect.anything());
      expect(texts(warn)).toMatch(/hostsfiles-open\.txt.*unsaved changes/);
    }, 30000);
  });
});

describe('Clear Temp Files', () => {
  beforeEach(() => {
    (service as any).fileMappings.clear();
    fs.rmSync(service.getTempDir(), { recursive: true, force: true });
    (service as any).ensureTempDir();
  });

  it.each(['one server', 'every server', 'Clear Cache'])('S2: an edit that is still waiting to be uploaded reaches the server (%s)', async (scope) => {
    const file = `${home(testuser)}/hostsfiles-edit.txt`;
    await testuser.exec(`echo original > ${file}`);
    const local = await openFile(testuser, file);
    setMockConfig('sshLite.uploadDebounceMs', 400);
    editAndSave(local, 'edited\n');
    warn.mockResolvedValueOnce(scope === 'one server' ? 'Clear' : scope === 'every server' ? 'Clear All' : 'Clear Cache');
    if (scope === 'one server') {
      await commands('sshLite.clearTempFilesForConnection')(new ServerTreeItem(`${HOST}:2201`, [testuser.host], true));
    } else {
      await commands(scope === 'every server' ? 'sshLite.clearAllTempFiles' : 'sshLite.clearCache')();
    }
    await new Promise((r) => setTimeout(r, 700));
    expect((await testuser.readFile(file)).toString()).toBe('edited\n');

    // The tab is still open: it stays connected to the server, and the user is told.
    expect(texts(info)).toContain('hostsfiles-edit.txt');
    expect(fs.existsSync(local)).toBe(true);
    setMockConfig('sshLite.uploadDebounceMs', 10);
    editAndSave(local, 'edited again\n');
    await (service as any).flushPendingUpload(local);
    expect((await testuser.readFile(file)).toString()).toBe('edited again\n');

    // Closed: now it goes.
    closeDoc(local);
    expect(await service.clearTempFilesForConnection(testuser.id)).toEqual({ cleared: 1, kept: [] });
    expect(fs.existsSync(local)).toBe(false);
  }, 40000);

  it('S2: a closed file whose upload failed keeps the only copy of the edit', async () => {
    const file = `${home(testuser)}/hostsfiles-failed.txt`;
    await testuser.exec(`echo original > ${file}`);
    const local = await openFile(testuser, file);
    await testuser.exec(`chmod 444 ${file}`);
    editAndSave(local, 'only here\n');
    closeDoc(local);
    expect(await service.clearTempFilesForConnection(testuser.id)).toEqual({ cleared: 0, kept: ['hostsfiles-failed.txt'] });
    expect(await service.clearTempFilesForConnection()).toMatchObject({ cleared: 0 });
    expect(fs.readFileSync(local, 'utf-8')).toBe('only here\n');
  }, 30000);

  it('S2: another window keeps and lists an edit whose upload failed, until the server has it', async () => {
    const file = `${home(testuser)}/hostsfiles-window.txt`;
    const same = `${home(testuser)}/hostsfiles-same.txt`;
    await testuser.exec(`echo original > ${file}; echo same > ${same}`);
    const local = await openFile(testuser, file);
    const localSame = await openFile(testuser, same);
    await testuser.exec(`chmod 444 ${file}`);
    editAndSave(local, 'only here\n');
    expect(await waitFor(() => (service as any).failedUploadFiles.has(local))).toBe(true);
    closeDoc(local);
    closeDoc(localSame);

    // The other window shares the temp folder and knows nothing of the save above
    const listener = saveListener;
    const otherWindow: FileService = new (FileService as any)();
    saveListener = listener;
    try {
      expect(await otherWindow.clearTempFilesForConnection()).toEqual({ cleared: 1, kept: ['hostsfiles-window.txt'] });
      expect(fs.existsSync(localSame)).toBe(false);
      expect(fs.readFileSync(local, 'utf-8')).toBe('only here\n');

      await testuser.exec(`chmod 644 ${file}`);
      editAndSave(local, 'only here\n');
      await (service as any).flushPendingUpload(local);
      closeDoc(local);
      expect((await testuser.readFile(file)).toString()).toBe('only here\n');
      expect(await otherWindow.clearTempFilesForConnection()).toEqual({ cleared: 1, kept: [] });
    } finally {
      otherWindow.dispose();
    }
  }, 30000);

  it('an edit whose upload failed survives a disconnect, preloading and opening the file again', async () => {
    const file = `${home(testuser)}/hostsfiles-kept.txt`;
    await testuser.exec(`echo original > ${file}`);
    const local = await openFile(testuser, file);
    await testuser.exec(`chmod 444 ${file}`);
    editAndSave(local, 'only here\n');
    expect(await waitFor(() => (service as any).failedUploadFiles.has(local))).toBe(true);
    closeDoc(local);
    service.cleanupConnection(testuser.id);
    (service as any).failedUploadFiles.clear(); // a new session knows nothing of it

    await (service as any).preloadFile(testuser, file, local);
    expect(fs.readFileSync(local, 'utf-8')).toBe('only here\n');

    warn.mockClear();
    expect(await openFile(testuser, file)).toBe(local);
    expect(openDoc(local).text).toBe('only here\n');
    expect(texts(warn)).toMatch(/hostsfiles-kept\.txt.*may not be on srv2201/);

    // Saving that tab uploads the text
    await testuser.exec(`chmod 644 ${file}`);
    editAndSave(local, 'only here\n');
    await (service as any).flushPendingUpload(local);
    expect((await testuser.readFile(file)).toString()).toBe('only here\n');
    closeDoc(local);
    expect(await service.clearTempFilesForConnection(testuser.id)).toEqual({ cleared: 1, kept: [] });
  }, 30000);

  it('a file saved as root after a failed save is in sync', async () => {
    const file = `${home(other)}/hostsfiles-root.txt`;
    await other.exec(`echo original > ${file}`);
    const local = await openFile(other, file);
    await other.sudoExec(`sh -c 'chown root ${file}; chmod 644 ${file}'`, 'nopw');
    editAndSave(local, 'as root\n');
    expect(await waitFor(() => (service as any).failedUploadFiles.has(local))).toBe(true);
    const password = jest.spyOn(service as any, 'getSudoPassword').mockResolvedValue('nopw');
    try {
      await service.saveAsRootCommand(other, service.getFileMapping(local)!, 'as root, with more\n');
    } finally {
      password.mockRestore();
    }
    expect((await other.readFile(file)).toString()).toBe('as root, with more\n');
    expect(fs.readFileSync(local, 'utf-8')).toBe('as root, with more\n');
    closeDoc(local);
    expect(await service.clearTempFilesForConnection(other.id)).toEqual({ cleared: 1, kept: [] });
  }, 30000);

  it('an uploaded file that the editor saves in Windows-1252 holds no edit', async () => {
    const file = `${home(testuser)}/hostsfiles-encoding.txt`;
    await testuser.exec(`echo original > ${file}`);
    const local = await openFile(testuser, file);
    const doc = openDoc(local);
    doc.text = 'caf\u00e9\n';
    fs.writeFileSync(local, Buffer.from(doc.text, 'latin1'));
    saveListener!(doc);
    await (service as any).flushPendingUpload(local);
    expect((await testuser.readFile(file)).toString()).toBe('caf\u00e9\n');
    closeDoc(local);
    expect(await service.clearTempFilesForConnection(testuser.id)).toEqual({ cleared: 1, kept: [] });
  }, 30000);

  it('S2: a closed file that the editor wrote with other line endings holds no edit', async () => {
    const file = `${home(testuser)}/hostsfiles-lines.txt`;
    await testuser.exec(`printf 'one\\r\\ntwo\\n' > ${file}`);
    const local = await openFile(testuser, file);
    fs.writeFileSync(local, 'one\r\ntwo\r\n');
    closeDoc(local);
    expect(await service.clearTempFilesForConnection(testuser.id)).toEqual({ cleared: 1, kept: [] });
  }, 30000);

  it('S12: clears every connected account of the row, files of an earlier session and viewed backups, and nothing of another server', async () => {
    const locals: string[] = [];
    for (const c of [testuser, admin, plain]) {
      const file = `${home(c)}/hostsfiles-session.txt`;
      await c.exec(`echo x > ${file}`);
      locals.push(await openFile(c, file));
      expect(await waitFor(() => !!(service as any).fileMappings.get(locals[locals.length - 1])?.serverBackupPath)).toBe(true);
      await viewAllBackups(c, 'hostsfiles-session.txt', 'view');
    }
    const temp = service.getTempDir();
    const viewed = (): string[] => fs.readdirSync(temp).filter((f) => f.startsWith('backup-view-'));
    expect(viewed()).toHaveLength(3);
    openDocs.length = 0;
    (service as any).fileMappings.clear(); // what a restart of VS Code leaves behind

    warn.mockResolvedValueOnce('Clear');
    await commands('sshLite.clearTempFilesForConnection')(new ServerTreeItem(`${HOST}:2201`, [testuser.host, admin.host], true));
    expect(locals.map((l) => fs.existsSync(l))).toEqual([false, false, true]);
    expect(viewed()).toHaveLength(1);
    expect(texts(bar)).toContain('Cleared 4 temporary file(s)');
  }, 60000);
});

describe('a file that changes on the server', () => {
  const size = 600000; // over the limit from where only the end is read
  let watch: jest.SpyInstance;
  beforeEach(() => {
    watch = jest.spyOn(service as any, 'startFileWatch').mockResolvedValue(undefined); // the test decides when to refresh
    (service as any).fileMappings.clear();
    fs.rmSync(service.getTempDir(), { recursive: true, force: true });
    (service as any).ensureTempDir();
  });
  afterEach(() => watch.mockRestore());
  const refresh = (local: string): Promise<void> => (service as any).refreshSingleFile(local, service.getFileMapping(local), true);
  const onServer = async (file: string): Promise<string> => (await testuser.exec(`md5sum < ${file}`)).slice(0, 32);
  const here = (local: string): string => crypto.createHash('md5').update(fs.readFileSync(local)).digest('hex');

  it('a large file that was changed near the top and grew is shown as it is', async () => {
    const file = `${home(testuser)}/hostsfiles-top.sql`;
    await testuser.exec(`(echo HEAD-OLD; head -c ${size} /dev/zero | tr '\\0' x; echo; echo END) > ${file}`);
    const local = await openFile(testuser, file);
    await testuser.exec(`sed -i '1s/.*/HEAD-NEW, longer/' ${file}`);
    await refresh(local);
    expect(here(local)).toBe(await onServer(file));
  }, 30000);

  it('a log that grew after the folder was listed has every line once', async () => {
    const file = `${home(testuser)}/hostsfiles-listed.log`;
    await testuser.exec(`(head -c ${size} /dev/zero | tr '\\0' x; echo) > ${file}`);
    const listed = await testuser.stat(file);
    await testuser.exec(`echo line1 >> ${file}`);
    await service.openRemoteFile(testuser, listed);
    const local = (service as any).findLocalPath(testuser.id, file);
    await testuser.exec(`echo line2 >> ${file}`);
    await refresh(local);
    expect(fs.readFileSync(local, 'utf-8').slice(size + 1)).toBe('line1\nline2\n');
  }, 30000);

  it('a growing log is followed without reading it completely again', async () => {
    const file = `${home(testuser)}/hostsfiles growing's.log`; // a name that needs quoting
    await testuser.exec(`(head -c ${size} /dev/zero | tr '\\0' x; echo) > ${sq(file)}`);
    const local = await openFile(testuser, file);
    // Bytes that are no UTF-8, and one that arrives while the end is read
    const whole = jest.spyOn(testuser, 'readFile');
    const tail = testuser.readFileTail.bind(testuser);
    let received = 0;
    const end = jest.spyOn(testuser, 'readFileTail').mockImplementation(async (p, offset) => {
      await testuser.exec(`printf 'late\\n' >> ${sq(file)}`);
      const bytes = await tail(p, offset);
      received += bytes.length;
      return bytes;
    });
    try {
      for (let n = 0; n < 5; n++) {
        await testuser.exec(`printf 'line ${n} \\351\\n' >> ${sq(file)}`);
        await refresh(local);
        expect(here(local)).toBe(await onServer(sq(file)));
      }
      expect(whole).not.toHaveBeenCalled();
      expect(received).toBe(5 * ('line 0 x\n'.length + 'late\n'.length));
    } finally {
      whole.mockRestore();
      end.mockRestore();
    }
  }, 30000);

  it('a tab that stayed open while disconnected shows the version of the server, and saves to it', async () => {
    const file = `${home(testuser)}/hostsfiles-tab.txt`;
    await testuser.exec(`echo old > ${file}`);
    const local = await openFile(testuser, file);
    service.cleanupConnection(testuser.id);
    await testuser.exec(`echo 'new on the server' > ${file}`);
    warn.mockClear();
    expect(await openFile(testuser, file)).toBe(local);
    expect(fs.readFileSync(local, 'utf-8')).toBe('new on the server\n');
    expect(warn).not.toHaveBeenCalled();
    editAndSave(local, 'new on the server\nand mine\n');
    await (service as any).flushPendingUpload(local);
    expect((await testuser.readFile(file)).toString()).toBe('new on the server\nand mine\n');
  }, 30000);

  it('a text saved while disconnected is kept, and the user is told', async () => {
    const file = `${home(testuser)}/hostsfiles-offline.txt`;
    await testuser.exec(`echo old > ${file}`);
    const local = await openFile(testuser, file);
    service.cleanupConnection(testuser.id);
    editAndSave(local, 'written offline\n');
    warn.mockClear();
    await openFile(testuser, file);
    expect(texts(warn)).toMatch(/hostsfiles-offline\.txt.*may not be on srv2201/);
    expect(fs.readFileSync(local, 'utf-8')).toBe('written offline\n');
    editAndSave(local, 'written offline\n');
    await (service as any).flushPendingUpload(local);
    expect((await testuser.readFile(file)).toString()).toBe('written offline\n');
  }, 30000);
});

describe('saves refused by permission', () => {
  it('while the question is open, later saves go on, and the answer saves the latest text', async () => {
    const file = `${home(other)}/hostsfiles-denied.txt`;
    await other.exec(`echo original > ${file}`);
    const local = await openFile(other, file);
    await other.sudoExec(`sh -c 'chown root ${file}; chmod 644 ${file}'`, 'nopw');
    const failed = (): boolean => (service as any).failedUploadFiles.has(local);
    let answer!: (value: string) => void;
    showError.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const password = jest.spyOn(service as any, 'getSudoPassword').mockResolvedValue('nopw');
    try {
      editAndSave(local, 'one\n');
      expect(await waitFor(failed)).toBe(true);
      editAndSave(local, 'two\n');
      expect(await waitFor(failed)).toBe(true);
      expect(showError).toHaveBeenCalledTimes(1);
      answer('Sudo Once');
      expect(await waitFor(() => !failed())).toBe(true);
      expect((await other.readFile(file)).toString()).toBe('two\n');
      expect(service.getFileMapping(local)!.originalContent).toBe('two\n');
    } finally {
      password.mockRestore();
    }
  }, 30000);
});

describe('Sudo Mode', () => {
  const dir = '/opt/hostsfiles-root';
  const root = (cmd: string): Promise<string> => other.sudoExec(cmd, 'nopw');

  beforeEach(async () => {
    await root(`rm -rf ${dir}; mkdir -p ${dir}/sub; echo secret > ${dir}/secret.conf; chmod 600 ${dir}/secret.conf; echo s > ${dir}/sub/s; echo pub > ${dir}/pub.txt`);
  });
  afterAll(async () => { await root(`rm -rf ${dir}`); });

  /** Every file operation, each on a place only root may write to. */
  const operations: Array<[string, (c: SSHConnection) => Promise<unknown>, string]> = [
    ['delete a file', (c) => { warn.mockResolvedValue('Delete Permanently'); return service.deleteRemote(c, remoteFile(c, `${dir}/pub.txt`)); }, `test ! -e ${dir}/pub.txt`],
    ['delete a folder', (c) => { warn.mockResolvedValue('Delete Permanently'); return service.deleteRemote(c, remoteFile(c, `${dir}/sub`, true)); }, `test ! -e ${dir}/sub`],
    ['new folder', (c) => { input.mockResolvedValue('made'); return service.createFolder(c, dir); }, `test -d ${dir}/made`],
    ['new file', (c) => { input.mockResolvedValue('made.txt'); return service.createFile(c, dir); }, `test -f ${dir}/made.txt`],
    ['rename', (c) => { input.mockResolvedValue('renamed.txt'); return service.renameRemote(c, remoteFile(c, `${dir}/pub.txt`)); }, `test -f ${dir}/renamed.txt -a ! -e ${dir}/pub.txt`],
    ['move', (c) => { input.mockResolvedValue(`${dir}/sub/pub.txt`); return service.moveRemote(c, remoteFile(c, `${dir}/pub.txt`)); }, `test -f ${dir}/sub/pub.txt -a ! -e ${dir}/pub.txt`],
    ['cut and paste', (c) => service.moveRemoteSameHost(c, `${dir}/pub.txt`, `${dir}/sub/pub.txt`), `test -f ${dir}/sub/pub.txt -a ! -e ${dir}/pub.txt`],
    ['copy a file', (c) => service.copyRemoteSameHost(c, `${dir}/pub.txt`, `${dir}/pub (copy).txt`, false), `cmp ${dir}/pub.txt "${dir}/pub (copy).txt"`],
    ['copy a folder', (c) => service.copyRemoteSameHost(c, `${dir}/sub`, `${dir}/sub (copy)`, true), `cmp ${dir}/sub/s "${dir}/sub (copy)/s"`],
    ['remove after a move to another server', (c) => service.deleteRemotePath(c, `${dir}/sub`, true), `test ! -e ${dir}/sub`],
    ['copy from another server', (c) => service.copyRemoteCrossHost(plain, '/etc/hostname', c, `${dir}/hostname`, false), `cmp /etc/hostname ${dir}/hostname`],
  ];

  it.each(operations)('M5: %s works with the password already given, without a question', async (_name, run, check) => {
    sudoer.enableSudoMode('pwsecret');
    await run(sudoer);
    expect(showError).not.toHaveBeenCalled();
    expect((await root(`${check} && echo yes || echo no`)).trim()).toBe('yes');
    expect(sudoer.sudoMode).toBe(true);
  }, 30000);

  it.each(operations)('M5: %s does not use sudo when the mode is off and the question is declined', async (_name, run) => {
    const before = await root(`ls -lR ${dir}`);
    await run(sudoer).catch(() => undefined);
    expect(await root(`ls -lR ${dir}`)).toBe(before);
  }, 30000);

  it('M5: a folder copy that stopped at a root-only file is completed in place, not nested', async () => {
    const dest = `${home(sudoer)}/copied`;
    sudoer.enableSudoMode('pwsecret');
    await service.copyRemoteSameHost(sudoer, dir, dest, true);
    expect((await root(`cat ${dest}/secret.conf ${dest}/pub.txt ${dest}/sub/s; ls -A ${dest}`)).trim().split('\n'))
      .toEqual(['secret', 'pub', 's', 'pub.txt', 'secret.conf', 'sub']);
    await root(`rm -rf ${dest}`);
  }, 30000);

  it('M5: New File never empties a file that the account cannot see', async () => {
    await root(`mkdir ${dir}/hidden; echo precious > ${dir}/hidden/a.txt; chmod 700 ${dir}/hidden`);
    sudoer.enableSudoMode('pwsecret');
    input.mockResolvedValue('a.txt');
    expect(await service.createFile(sudoer, `${dir}/hidden`)).toBeUndefined();
    expect(texts(showError)).toContain('already exists');
    expect(await root(`cat ${dir}/hidden/a.txt`)).toBe('precious\n');
  }, 30000);

  it('M5: a root-only file opens and saves', async () => {
    sudoer.enableSudoMode('pwsecret');
    const local = await openFile(sudoer, `${dir}/secret.conf`);
    expect(openDoc(local).text).toBe('secret\n');
    editAndSave(local, 'changed\n');
    await (service as any).flushPendingUpload(local);
    expect(await root(`cat ${dir}/secret.conf`)).toBe('changed\n');
    expect((await root(`ls -l ${dir}/secret.conf | cut -c1-10`)).trim()).toBe('-rw-------');
  }, 30000);

  it.each([['a root-only file', ''], ['a file in a folder only root may enter', '/closed']])(
    '%s that changed on the server is refreshed, and a log is read from its old end on', async (_name, sub) => {
      const at = `${dir}${sub}`;
      const watch = jest.spyOn(service as any, 'startFileWatch').mockResolvedValue(undefined);
      await root(`mkdir -p ${at}; (head -c 600000 /dev/zero | tr '\\0' x; echo) > ${at}/big.log; echo old > ${at}/small.conf; chmod 600 ${at}/big.log ${at}/small.conf; [ -z "${sub}" ] || chmod 700 ${at}`);
      sudoer.enableSudoMode('pwsecret');
      const read = jest.spyOn(sudoer, 'sudoReadFile');
      try {
        for (const [name, size, change] of [['small.conf', 4, 'echo newer text >'], ['big.log', 600001, 'echo line >>']] as const) {
          const p = `${at}/${name}`;
          await service.openRemoteFile(sudoer, remoteFile(sudoer, p, false, size));
          const local = (service as any).findLocalPath(sudoer.id, p);
          await root(`${change} ${p}`);
          read.mockClear();
          await (service as any).refreshSingleFile(local, service.getFileMapping(local), true);
          expect(fs.readFileSync(local, 'utf-8')).toBe(await root(`cat ${p}`));
          expect(read.mock.calls.map((c) => c[3] ?? 0)).toEqual([name === 'big.log' ? 600001 : 0]);
        }
      } finally {
        read.mockRestore();
        watch.mockRestore();
      }
    }, 30000);

  it('M5: lists a folder only root may read, with the same details as a normal listing', async () => {
    await root(`cd ${dir}; ln -s /etc/hosts link; mkdir .hidden; touch "a  b -> c" "it's" "./-n" "tab\tname"; touch -d "2020-02-03 04:05:06" old; chmod 700 ${dir}`);
    await expect(sudoer.listFiles(dir)).rejects.toThrow(/Permission denied/i);

    sudoer.enableSudoMode('pwsecret');
    const bySudo = await sudoer.listFiles(dir);
    await root(`chmod 755 ${dir}`);
    const strip = (files: IRemoteFile[]) => files.map(({ accessTime: _a, ...f }) => f);
    expect(bySudo.length).toBe(10);
    expect(strip(bySudo)).toEqual(strip(await sudoer.listFiles(dir)));
    await expect(sudoer.listFiles(`${dir}/none`)).rejects.toThrow(/No such file/i);
  }, 30000);

  it('M5: a root-only file stays closed when the mode is off', async () => {
    const size = 7;
    await service.openRemoteFile(sudoer, remoteFile(sudoer, `${dir}/secret.conf`, false, size));
    expect(texts(showError)).toMatch(/Permission denied/i);
  }, 30000);
});

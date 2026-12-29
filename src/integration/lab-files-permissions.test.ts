/** "Change Permissions..." on real servers. */
import * as vscode from 'vscode';
import { CredentialService } from '../services/CredentialService';
import { changePermissions } from '../services/changePermissions';
import { asRoot, choose, connectLabFtp, removeThrowAway, throwAway, tick } from './labFiles';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

const window = vscode.window as any;
const EVERYTHING = 'everything in it';
/** Every message shown. */
let messages: string[] = [];
let cancelAfter: number | undefined;

const row = (connection: any, path: string, isDirectory = false) =>
  ({ connection, file: { name: path.split('/').pop()!, path, isDirectory, size: 0, modifiedTime: 0, connectionId: connection.id } });
const all = ['Owner: read', 'Owner: write', 'Owner: open', 'Group: read', 'Group: open', 'Others: read', 'Others: open'];

beforeAll(() => {
  useMemoryState();
  window.showInformationMessage.mockImplementation(async () => 'Yes, Connect');
  for (const name of ['showErrorMessage', 'showWarningMessage']) {
    window[name].mockImplementation(async (text: string) => { messages.push(text); return 'Remove Them'; });
  }
  window.withProgress.mockImplementation(async (_options: unknown, task: any) => {
    const source = new vscode.CancellationTokenSource();
    if (cancelAfter !== undefined && /^Changing/.test((_options as any).title)) { setTimeout(() => source.cancel(), cancelAfter); }
    return task({ report: () => undefined }, source.token);
  });
});
beforeEach(() => { messages = []; cancelAfter = undefined; });

describe.each(DISTRIBUTIONS)('%s', (name) => {
  const base = '/home/testuser/files-perm';
  let connection: any;
  const modes = async (...paths: string[]) => {
    const found: Record<string, string> = {};
    for (const p of paths) { found[p] = (await connection.getMode(`${base}/${p}`)).toString(8); }
    return found;
  };
  beforeAll(async () => { connection = await connectLab(LAB[name]); });
  beforeEach(async () => {
    await connection.exec(`chmod -R u+rwx ${base} 2>/dev/null; rm -rf ${base}; mkdir ${base}`);
  });
  afterAll(async () => {
    await connection?.exec(`chmod -R u+rwx ${base}; rm -rf ${base}`);
    await connection?.disconnect();
  });

  it('files: special bits and odd names; the row shows the new mode', async () => {
    const odd = ['with space', 'it\'s', '$(x)', '-rf', 'line\nbreak', 'Tệp'];
    for (const n of odd) { await connection.writeFile(`${base}/${n}`, Buffer.from('x')); await connection.setMode(`${base}/${n}`, 0o644); }
    tick((ticked) => [...ticked, 'Owner: run', 'Set user']);
    await changePermissions(odd.map((n) => row(connection, `${base}/${n}`)));
    expect(messages).toEqual([]);
    expect((await connection.listFiles(base)).map((f: any) => f.permissions)).toEqual(odd.map(() => 'rwsr--r--'));
  });

  it('a folder: sticky and set group can be set and taken away', async () => {
    await connection.mkdir(`${base}/d`);
    choose('This folder only');
    tick(() => ['Owner: read', 'Owner: write', 'Owner: open', 'Group: read', 'Group: open', 'Set group', 'Sticky'].map((l) => l.replace('Owner: write', 'Owner: create, rename and delete in it')));
    await changePermissions([row(connection, `${base}/d`, true)]);
    expect(await modes('d')).toEqual({ d: '3750' });
    tick((ticked) => ticked.filter((l) => l !== 'Set group' && l !== 'Sticky'));
    await changePermissions([row(connection, `${base}/d`, true)]);
    expect(await modes('d')).toEqual({ d: '750' });
    expect(messages).toEqual([]);
  });

  it('everything in a folder: no new programs, special bits of the content stay, links are not followed', async () => {
    await connection.exec(`cd ${base}; umask 077; mkdir -p "t [a]*/sub/deep" "t [a]*/shut"; cd "t [a]*"; echo 1 > text; echo 1 > run; chmod 700 run; echo 1 > suid; chmod 4711 suid; echo 1 > sub/deep/x; echo 1 > "-n
ew"; echo 1 > ../outside; ln -s ../outside link; chmod 1700 sub; echo 1 > shut/in; chmod 000 shut`);
    choose(EVERYTHING);
    tick(() => all.map((l) => l.replace('Owner: write', 'Owner: create, rename and delete in it')));
    await changePermissions([row(connection, `${base}/t [a]*`, true)]);
    expect(messages).toEqual([]);
    const t = 't [a]*';
    expect(await modes(t, `${t}/text`, `${t}/run`, `${t}/suid`, `${t}/sub`, `${t}/sub/deep`, `${t}/sub/deep/x`, `${t}/-n\new`, `${t}/shut`, `${t}/shut/in`, 'outside')).toEqual({
      [t]: '755', [`${t}/text`]: '644', [`${t}/run`]: '755', [`${t}/suid`]: '4755', [`${t}/sub`]: '1755', [`${t}/sub/deep`]: '755',
      [`${t}/sub/deep/x`]: '644', [`${t}/-n\new`]: '644', [`${t}/shut`]: '755', [`${t}/shut/in`]: '644', outside: '600',
    });
  });

  it('taking the way in away works for the whole tree, and set group reaches the folders in it', async () => {
    await connection.exec(`cd ${base}; mkdir -p a/b/c; echo 1 > a/b/c/f; chmod 640 a/b/c/f; chmod 755 a a/b a/b/c`);
    choose(EVERYTHING);
    tick(() => ['Owner: read', 'Set group']);
    await changePermissions([row(connection, `${base}/a`, true)]);
    expect(messages).toEqual([]);
    expect(await modes('a')).toEqual({ a: '2400' });
    await connection.exec(`chmod u+rwx ${base}/a ${base}/a/b ${base}/a/b/c`);
    expect(await modes('a/b', 'a/b/c', 'a/b/c/f')).toEqual({ 'a/b': '2700', 'a/b/c': '2700', 'a/b/c/f': '400' });
  });

  it('files of someone else are named', async () => {
    choose(EVERYTHING);
    tick((ticked) => ticked);
    await changePermissions([row(connection, '/etc/ssh', true)]);
    expect(messages[0]).toMatch(/^Could not change the permissions of \d+ files: \/etc\/ssh/);
    messages = [];
    tick((ticked) => ticked);
    await changePermissions([row(connection, '/etc/passwd')]);
    expect(messages).toEqual(['Could not change the permissions of passwd: Permission denied']);
  });
});

describe('a server of its own', () => {
  let container: string;
  let connection: any;
  beforeAll(async () => {
    container = await throwAway('perm', 'fedora', 23151);
    asRoot(container, 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/files; mkdir -p /srv/www/sub; echo 1 > /srv/www/sub/a; chmod 700 /srv/www /srv/www/sub; chmod 600 /srv/www/sub/a');
    connection = await connectLab(23151);
  });
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('perm');
  });

  it('sudo mode changes what belongs to the administrator', async () => {
    connection.enableSudoMode('testpass');
    choose(EVERYTHING);
    tick(() => all.map((l) => l.replace('Owner: write', 'Owner: create, rename and delete in it')));
    await changePermissions([row(connection, '/srv/www', true)]);
    tick((ticked) => [...ticked, 'Set user']);
    await changePermissions([row(connection, '/srv/www/sub/a')]);
    expect(messages).toEqual([]);
    expect(asRoot(container, 'cd /srv/www; stat -c "%a %U" . sub sub/a')).toBe('755 root\n755 root\n4644 root\n');
    connection.disableSudoMode();
  });

  it('a read with sudo refuses a device and a pipe behind a link, and still names a missing file', async () => {
    asRoot(container, 'cd /srv/www; ln -s /dev/zero zero; mkfifo pipe; ln -s pipe waits');
    for (const n of ['zero', 'pipe', 'waits']) {
      await expect(connection.sudoReadFile(`/srv/www/${n}`, 'testpass')).rejects.toThrow(`/srv/www/${n} is a device, pipe or socket`);
    }
    await expect(connection.sudoReadFile('/srv/www/none', 'testpass')).rejects.toThrow(/No such file/i);
    expect((await connection.sudoReadFile('/srv/www/sub/a', 'testpass')).toString()).toBe('1\n');
  });

  it('set group that the server drops without an error is reported', async () => {
    asRoot(container, 'echo 1 > /srv/g; chown testuser:admin /srv/g; chmod 755 /srv/g');
    tick((ticked) => [...ticked, 'Set group']);
    await changePermissions([row(connection, '/srv/g')]);
    expect(messages).toEqual(['Could not change the permissions of g: the server shows 755 (rwxr-xr-x), not 2755 (rwxr-sr-x)']);
  });

  it.each([false, true])('Cancel ends the command on the server (sudo: %s)', async (sudo) => {
    asRoot(container, `rm -rf /srv/many; mkdir /srv/many; cd /srv/many; i=0; while [ $i -lt 300 ]; do mkdir -p $i/a/b/c; i=$((i+1)); done; find /srv/many -type d -exec chmod 000 {} +; chown -R testuser /srv/many`);
    if (sudo) { connection.enableSudoMode('testpass'); }
    choose(EVERYTHING);
    tick(() => ['Owner: read']);
    cancelAfter = 400; // each of the 1,200 folders is opened by a chmod of its own first
    const start = Date.now();
    await changePermissions([row(connection, '/srv/many', true)]);
    expect(messages).toEqual(['Changing permissions was cancelled. Some files and folders may have the new permissions already.']);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(asRoot(container, 'pgrep -fa "find /srv/many|SSHLITE_JOB" | grep -v pgrep | grep -v "sh -c pgrep" || true')).toBe('');
    connection.disableSudoMode();
  });
});

describe('FTP', () => {
  let connection: any;
  let base: string;
  let container: string;
  const onServer = (script: string) => asRoot(container, `cd /home/ftpuser/files-perm; ${script}`);
  beforeAll(async () => {
    jest.spyOn(CredentialService.getInstance(), 'getCredentialSecret').mockResolvedValue('ftppass');
    container = await throwAway('perm-ftp', 'ftp', 23160);
    connection = await connectLabFtp(23160);
    base = `${(await connection.resolveHomePath()).replace(/\/$/, '')}/files-perm`;
    asRoot(container, 'mkdir -p "/home/ftpuser/files-perm/d/sub x"');
    onServer('echo 1 > "a b"; echo 1 > d/text; chmod 600 d/text; echo 1 > "d/sub x/run"; chmod 700 "d/sub x/run"; echo 1 > out; chmod 600 out; ln -s ../out d/link; echo 1 > theirs; chown -R ftpuser .; chown root theirs; chmod 4755 "a b"');
  });
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('perm-ftp');
  });

  it('one file', async () => {
    onServer('echo 1 > plain; chown ftpuser plain; chmod 644 plain');
    tick((ticked) => [...ticked, 'Owner: run', 'Group: write']);
    await changePermissions([row(connection, `${base}/plain`)]);
    expect(messages).toEqual([]);
    expect(onServer('stat -c %a plain')).toBe('764\n');
  });

  // vsftpd sets only the nine plain permissions and answers "SITE CHMOD command ok" all the same
  it('set user is shown, and the user is told when the server drops it', async () => {
    let ticked: string[] = [];
    tick((now) => { ticked = now; return now.filter((l) => l !== 'Others: run'); });
    await changePermissions([row(connection, `${base}/a b`)]);
    expect(ticked).toContain('Set user');
    expect(messages).toEqual(['Could not change the permissions of a b: the server shows 754 (rwxr-xr--), not 4754 (rwsr-xr--)']);
    expect(onServer('stat -c %a "a b"')).toBe('754\n');
  });

  it('everything in a folder, links left alone; a refusal is named', async () => {
    choose(EVERYTHING);
    tick(() => all.map((l) => l.replace('Owner: write', 'Owner: create, rename and delete in it')));
    await changePermissions([row(connection, `${base}/d`, true)]);
    expect(messages).toEqual([]);
    expect(onServer('stat -c %a d d/text "d/sub x" "d/sub x/run" out')).toBe('755\n644\n755\n755\n600\n');
    tick((ticked) => ticked);
    await changePermissions([row(connection, `${base}/theirs`)]);
    expect(messages).toEqual([expect.stringMatching(/^Could not change the permissions of theirs: /)]);
  });
});

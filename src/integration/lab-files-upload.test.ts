/** Uploads to real servers. */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { localFolder, localUri, useRealFiles } from '../__mocks__/realFiles';
import { sudoUpload } from '../connection/sftpUpload';
import { CredentialService } from '../services/CredentialService';
import { filesWithMoreThanAMode } from '../services/moreThanMode';
import { UploadService } from '../services/UploadService';
import { asRoot, connectLabFtp, removeThrowAway, throwAway } from './labFiles';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

const window = vscode.window as any;
const folders: string[] = [];
const make = (files: Record<string, string | Buffer>): string => {
  const folder = localFolder(files);
  folders.push(folder);
  return folder;
};
const uri = (...parts: string[]) => ({ uri: localUri(path.join(...parts)) });
const memory = (name: string, content = name) => ({ name, content: Buffer.from(content) });
const upload = (connection: any, folder: string, ...items: any[]) => UploadService.getInstance().upload(connection, folder, items);
const sha = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
/** The last sentence shown to the user. */
let ending = '';
/** Press Cancel once `when` says so; it gets the progress messages. */
let cancelWhen: (message: string) => boolean = () => false;

const ODD_NAMES = ['with space', 'it\'s', 'a"b', '$(x)', 'line\nbreak', '-rf', 'Tệp tiếng Việt.txt', '*', 'back\\slash', '.hidden', '`id`', ' lead'];

beforeAll(() => {
  useMemoryState();
  useRealFiles();
  window.showInformationMessage.mockImplementation(async (text: string) => { ending = text; return 'Yes, Connect'; });
  window.showErrorMessage.mockImplementation(async (text: string) => { ending = text; });
  window.setStatusBarMessage.mockImplementation((text: string) => { ending = text; return { dispose: () => undefined }; });
  window.withProgress.mockImplementation(async (_options: unknown, task: any) => {
    const source = new vscode.CancellationTokenSource();
    return task({
      report: ({ message }: { message?: string }) => { if (cancelWhen(message ?? '')) { source.cancel(); } },
    }, source.token);
  });
});
beforeEach(() => {
  ending = '';
  cancelWhen = () => false;
  window.showWarningMessage.mockReset().mockResolvedValue(undefined);
});
afterAll(() => folders.forEach((folder) => fs.rmSync(folder, { recursive: true, force: true })));

describe.each(DISTRIBUTIONS)('%s', (name) => {
  const base = '/home/testuser/files-upload';
  let connection: any;
  const names = async (folder = base): Promise<string[]> => (await connection.listFiles(folder)).map((f: any) => f.name).sort();

  beforeAll(async () => {
    connection = await connectLab(LAB[name]);
  });
  beforeEach(async () => {
    await connection.exec(`rm -rf ${base}; mkdir ${base}`);
  });
  afterAll(async () => {
    await connection?.exec(`rm -rf ${base}`);
    await connection?.disconnect();
  });

  it('odd names arrive as they are', async () => {
    await upload(connection, base, ...ODD_NAMES.map((n) => memory(n)));
    expect(ending).toBe(`${ODD_NAMES.length} files uploaded.`);
    expect(await names()).toEqual([...ODD_NAMES].sort());
    for (const n of ODD_NAMES) {
      expect((await connection.readFile(`${base}/${n}`)).toString()).toBe(n);
    }
  });

  it('a folder merges; Skip keeps, Overwrite replaces and keeps the mode', async () => {
    const local = make({ 'site/a.txt': 'new', 'site/run.sh': 'new', 'site/empty/': '', 'site/sub/deep/b.txt': 'new', 'site/.env': 'new' });
    await connection.exec(`cd ${base}; mkdir -p site/sub/deep; echo old > site/a.txt; echo longer old text > site/run.sh; chmod 4750 site/run.sh; echo own > site/own; ln -s ../site/a.txt site/sub/link`);

    window.showWarningMessage.mockResolvedValue('Skip Existing');
    await upload(connection, base, uri(local, 'site'));
    expect(ending).toBe('2 files uploaded, 2 skipped.');
    expect((await connection.exec(`cd ${base}/site; cat a.txt run.sh own sub/deep/b.txt .env; ls -d empty`)).trim())
      .toBe('old\nlonger old text\nown\nnewnewempty');

    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, base, uri(local, 'site'));
    expect(ending).toBe('4 files uploaded.');
    expect(await connection.exec(`cd ${base}/site; cat a.txt run.sh own; stat -c %a run.sh`)).toBe('newnewown\n4750\n');
    expect(await names(`${base}/site`)).toEqual(['.env', 'a.txt', 'empty', 'own', 'run.sh', 'sub']);
  });

  it('Overwrite keeps the other names of a file', async () => {
    await connection.exec(`cd ${base}; echo a longer old text > a; ln a "it's b"; echo old > c`);
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, base, memory('a', 'new'), memory('c', 'new'));
    expect(ending).toBe('2 files uploaded.');
    expect(await connection.exec(`cd ${base}; cat "it's b" c; stat -c ' %h' a; ls -A`)).toBe("newnew 2\na\nc\nit's b\n");
  });

  it('Overwrite through a link replaces the target', async () => {
    await connection.exec(`cd ${base}; echo old > real; ln -s real link`);
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, base, memory('link', 'new'));
    expect(await connection.exec(`cd ${base}; cat real; readlink link`)).toBe('newlink\n'.replace('link', 'real'));
  });

  it('a folder without permission fails by name, the rest arrives', async () => {
    const local = make({ 'd/closed/a': '1', 'd/b': '2' });
    await connection.exec(`mkdir -p ${base}/d/closed; chmod 555 ${base}/d/closed`);
    await upload(connection, base, uri(local, 'd'));
    expect(ending).toMatch(/^1 file uploaded, 1 failed\. Not uploaded: d\/closed\/a \(.*Permission denied.*\)$/i);
    expect(await names(`${base}/d`)).toEqual(['b', 'closed']);
  });
});

describe('ubuntu', () => {
  const base = '/home/testuser/files-upload-big';
  let connection: any;
  beforeAll(async () => {
    connection = await connectLab(LAB.ubuntu);
    await connection.exec(`rm -rf ${base}; mkdir ${base}`);
  });
  afterAll(async () => {
    await connection?.exec(`rm -rf ${base}`);
    await connection?.disconnect();
  });

  it('2,000 small files', async () => {
    const local = make(Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`many/${i % 20}/${i}.txt`, `file ${i}`])));
    const start = Date.now();
    await upload(connection, base, uri(local, 'many'));
    console.warn(`2,000 files in ${Date.now() - start} ms`);
    expect(ending).toBe('2000 files uploaded.');
    expect((await connection.exec(`cd ${base}/many; find . -type f | wc -l; cat 19/1999.txt; find . -name '.sshlite*' | wc -l`)).split(/\s+/))
      .toEqual(['2000', 'file', '19990', '']);
  }, 180000); // creating the files on a busy computer takes longer than the upload

  it('200 MB with the same checksum, and Cancel in the middle leaves the old file', async () => {
    const data = crypto.randomBytes(200 * 1024 * 1024);
    const local = make({ 'big.bin': data });
    const start = Date.now();
    await upload(connection, base, uri(local, 'big.bin'));
    console.warn(`200 MB in ${Date.now() - start} ms`);
    expect(ending).toContain('1 file uploaded.');
    expect((await connection.exec(`sha256sum ${base}/big.bin`)).split(' ')[0]).toBe(sha(data));

    window.showWarningMessage.mockResolvedValue('Overwrite All');
    let reports = 0;
    cancelWhen = () => ++reports > 40;
    await upload(connection, base, uri(make({ 'big.bin': Buffer.alloc(200 * 1024 * 1024) }), 'big.bin'));
    expect(ending).toBe('Upload cancelled. 0 files uploaded, 1 not uploaded.');
    expect((await connection.exec(`cd ${base}; sha256sum big.bin; ls -A`)).split(/\s+/)).toEqual([sha(data), 'big.bin', 'big.bin', 'many', '']);
  });
});

/** Cuts the file when half of it is on its way. */
const cutHalfway = (file: string): void => {
  let reports = 0;
  cancelWhen = () => {
    if (++reports === 10) { fs.truncateSync(file, 12 * 1024 * 1024); }
    return false;
  };
};

describe('a server with access control lists', () => {
  let container: string;
  let connection: any;
  beforeAll(async () => {
    container = await throwAway('lists', 'rocky', 23154);
    asRoot(container, 'dnf install -y -q sudo >/dev/null 2>&1; echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/files; mkdir /srv/www; echo a longer old text > /srv/www/root.txt; chmod 640 /srv/www/root.txt; setfacl -m u:admin:rw /srv/www/root.txt; ln /srv/www/root.txt /srv/www/other');
    connection = await connectLab(23154);
  }, 180000);
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('lists');
  });

  it('Overwrite keeps the list, and the group gets no more access', async () => {
    await connection.exec('mkdir acl; cd acl; echo a longer old text > a.txt; echo old > b.txt; chmod 640 a.txt b.txt; setfacl -m u:admin:rw a.txt');
    const before = await connection.exec('getfacl acl/a.txt');
    expect(before).toContain('user:admin:rw-');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, '/home/testuser/acl', memory('a.txt', 'new'), memory('b.txt', 'new'));
    expect(await connection.exec('getfacl acl/a.txt')).toBe(before);
    expect(await connection.exec('cat acl/*.txt; ls -A acl')).toBe('newnewa.txt\nb.txt\n');
  });

  it('in sudo mode too, and the other names', async () => {
    const before = asRoot(container, 'getfacl -p /srv/www/root.txt; ls -i /srv/www');
    connection.enableSudoMode('testpass');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, '/srv/www', memory('root.txt', 'new'));
    connection.disableSudoMode();
    expect(ending).toContain('1 file uploaded.');
    expect(asRoot(container, 'getfacl -p /srv/www/root.txt; ls -i /srv/www')).toBe(before);
    expect(asRoot(container, 'cat /srv/www/other')).toBe('new');
  });

  it('1,500 files are looked at in a few seconds', async () => {
    const names = Array.from({ length: 1500 }, (_, i) => `a rather long name of a file, number ${i}.txt`);
    await connection.exec('mkdir long; cd long; i=0; while [ $i -lt 1500 ]; do echo old > "a rather long name of a file, number $i.txt"; i=$((i+1)); done; ln "a rather long name of a file, number 1499.txt" second');
    const start = Date.now();
    const found = await filesWithMoreThanAMode(connection, names.map((n) => `/home/testuser/long/${n}`));
    console.warn(`1,500 files looked at in ${Date.now() - start} ms`);
    expect([...found]).toEqual([`/home/testuser/long/${names[1499]}`]);
  });
});

describe('a login shell that reads quotes in its own way (fish)', () => {
  let connection: any;
  beforeAll(async () => {
    const container = await throwAway('fish', 'fedora', 23155);
    asRoot(container, 'dnf install -y -q --setopt=install_weak_deps=False fish >/dev/null 2>&1; usermod -s "$(command -v fish)" testuser; echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/files');
    connection = await connectLab(23155);
  }, 180000);
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('fish');
  });

  it('sudo mode writes, lists and reads names with quotes and backslashes', async () => {
    const names = ["it's", 'back\\slash', "q\\'q", 'end\\', 'two\\\\', "x'\\y", '$(x)!'];
    for (const n of names) { await connection.sudoWriteFile(`/root/${n}`, Buffer.from(n), 'testpass'); }
    const listed = (await connection.sudoListFiles('/root', 'testpass')).map((f: any) => f.name).filter((n: string) => !n.startsWith('.'));
    expect(listed.sort()).toEqual([...names].sort());
    for (const n of names) { expect((await connection.sudoReadFile(`/root/${n}`, 'testpass')).toString()).toBe(n); }
  });
});

describe('a server of its own', () => {
  let container: string;
  let connection: any;
  beforeAll(async () => {
    container = await throwAway('upload', 'fedora', 23150, '--tmpfs', '/small:size=3m,mode=1777');
    asRoot(container, 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/files; mkdir /srv/www; echo old > /srv/www/index.html; chown admin:admin /srv/www/index.html; chmod 640 /srv/www/index.html');
    connection = await connectLab(23150);
  });
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('upload');
  });

  it('a full disk: the file is named, the old one stays, nothing half-made is left', async () => {
    await connection.exec('echo old > /small/big.bin');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, '/small', memory('big.bin', 'x'.repeat(5 * 1024 * 1024)), memory('small.txt', 'fits'));
    expect(ending).toMatch(/^1 file uploaded, 1 failed\. Not uploaded: big\.bin \(.*disk may be full\)$/);
    expect(await connection.exec('cat /small/big.bin; ls -A /small')).toBe('old\nbig.bin\nsmall.txt\n');
  });

  it('a local file that gets shorter meanwhile fails, and the old one stays', async () => {
    const local = make({ 'app.log': Buffer.alloc(30 * 1024 * 1024, 'x') });
    await connection.exec('mkdir cut; echo old > cut/app.log');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    cutHalfway(path.join(local, 'app.log'));
    await upload(connection, '/home/testuser/cut', uri(local, 'app.log'));
    expect(ending).toBe('0 files uploaded, 1 failed. Not uploaded: app.log (the file on this computer changed while it was read)');
    expect(await connection.exec('cat cut/app.log; ls -A cut')).toBe('old\napp.log\n');
  });

  it('a file of someone else that this account may write keeps its owner', async () => {
    asRoot(container, 'mkdir -p /srv/shared; echo a much longer old text > /srv/shared/a.txt; chown admin /srv/shared/a.txt; chmod 666 /srv/shared/a.txt; chmod 777 /srv/shared');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, '/srv/shared', memory('a.txt', 'new'));
    expect(asRoot(container, 'cat /srv/shared/a.txt; stat -c " %U %a" /srv/shared/a.txt; ls -A /srv/shared')).toBe('new admin 666\na.txt\n');
  });

  it('sudo mode: refused without it, owner and mode kept with it', async () => {
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    const items = [memory('index.html', 'new'), memory('bin $(x)', '\0binary'), uri(make({ 'dir/a.txt': 'deep' }), 'dir')];
    await upload(connection, '/srv/www', ...items);
    expect(ending).toMatch(/^0 files uploaded, 4 failed/);
    expect(asRoot(container, 'cat /srv/www/index.html')).toBe('old\n');

    connection.enableSudoMode('testpass');
    await upload(connection, '/srv/www', ...items);
    expect(ending).toBe('3 files uploaded.');
    expect(asRoot(container, 'cd /srv/www; cat index.html; stat -c " %U %a" index.html; ls -A; cat dir/a.txt; od -c "bin \\$(x)" | head -1'))
      .toMatch(/^new admin 640\nbin \$\(x\)\ndir\nindex\.html\ndeep0000000 +\\0 +b/);
    connection.disableSudoMode?.();
  });

  it('sudo mode: a name that ends in a line break is another file', async () => {
    asRoot(container, 'mkdir "/srv/line\n"; cd "/srv/line\n"; for f in foo "foo\n" "bar\n\n"; do printf old > "$f"; done; chown admin "foo\n"; chmod 640 "foo\n"; ln -s "bar\n\n" link'.replace(/\\n/g, '\n'));
    connection.enableSudoMode('testpass');
    for (const name of ['foo\n', 'link']) {
      await sudoUpload(connection, 'testpass', `/srv/line\n/${name}`, async function* () { yield Buffer.from('new'); }, { overwrite: true });
    }
    connection.disableSudoMode?.();
    const shown = asRoot(container, 'cd /srv/line*; for f in *; do printf "%s=%s %s|" "$f" "$(cat "$f")" "$(stat -c "%U %a %F" "$f")"; done; ls -A | wc -l');
    expect(shown).toBe('bar\n\n=new root 644 regular file|foo=old root 644 regular file|foo\n=new admin 640 regular file|link=new root 777 symbolic link|' + shown.split('|').pop());
    expect(asRoot(container, 'find /srv/line* -name ".sshlite*"; find /srv/line* -mindepth 1 | tr -dc / | wc -c')).toBe(`${4 * 3}\n`);
  });

  it.each([['an existing', 'old'], ['a new', undefined]])('sudo mode: a link planted under the temporary name of %s file is not followed', async (_what, old) => {
    asRoot(container, `rm -rf /srv/open; mkdir /srv/open; chmod 777 /srv/open; echo secret > /srv/victim; ${old ? 'echo old > /srv/open/a.txt; chmod 600 /srv/open/a.txt' : ''}`);
    let planted = 0;
    const attacked = {
      sudoWriteFile: connection.sudoWriteFile.bind(connection),
      sudoRename: connection.sudoRename.bind(connection),
      sudoExec: async (command: string, password: string) => {
        const name = /\.sshlite-upload-\w+/.exec(command)![0];
        if (planted++ === 0) { asRoot(container, `ln -s /srv/victim /srv/open/${name}`); }
        return connection.sudoExec(command, password);
      },
    };
    await expect(sudoUpload(attacked, 'testpass', '/srv/open/a.txt', async function* () { yield Buffer.from('new'); }, { overwrite: true })).rejects.toThrow();
    expect(planted).toBe(1);
    expect(asRoot(container, 'cat /srv/victim; cat /srv/open/a.txt 2>/dev/null || true')).toBe(old ? 'secret\nold\n' : 'secret\n');
  });

  it('the connection drops in the middle: it ends at once and says what is missing', async () => {
    const local = make(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`d/${i}`, Buffer.alloc(2 * 1024 * 1024, i)])));
    asRoot(container, 'mkdir -p /srv/lost; chmod 777 /srv/lost');
    let cut = false;
    cancelWhen = (message) => {
      if (!cut && message.startsWith('12 of')) { cut = true; asRoot(container, 'pkill -f "[s]shd.*testuser" || true'); }
      return false;
    };
    const start = Date.now();
    await upload(connection, '/srv/lost', uri(local, 'd'));
    expect(Date.now() - start).toBeLessThan(30000);
    expect(ending).toMatch(/^Connection lost during the upload\. \d+ files uploaded, \d+ failed, \d+ not uploaded\./);
    const wrong = asRoot(container, 'cd /srv/lost/d; for f in [0-9]*; do [ "$(stat -c %s "$f")" = 2097152 ] || echo "$f"; done');
    expect(wrong).toBe(''); // no half file under a final name
  });
});

describe('FTP', () => {
  let container: string;
  let connection: any;
  let base: string;
  beforeAll(async () => {
    jest.spyOn(CredentialService.getInstance(), 'getCredentialSecret').mockResolvedValue('ftppass');
    container = await throwAway('upload-ftp', 'ftp', 23170, '--tmpfs', '/home/ftpuser/small:size=3m,mode=1777');
    connection = await connectLabFtp(23170);
    base = `${(await connection.resolveHomePath()).replace(/\/$/, '')}/files-upload`;
    asRoot(container, 'mkdir /home/ftpuser/files-upload; chown ftpuser /home/ftpuser/files-upload');
  });
  afterAll(async () => {
    await connection?.disconnect();
    if (process.env.KEEP_FTP) { return; }
    removeThrowAway('upload-ftp');
  });
  const onServer = (script: string) => asRoot(container, `cd /home/ftpuser/files-upload; ${script}`);

  it('odd names; a line break is refused by name', async () => {
    await upload(connection, base, ...ODD_NAMES.map((n) => memory(n)));
    expect(ending).toBe(`${ODD_NAMES.length - 1} files uploaded, 1 failed. Not uploaded: line\nbreak (FTP cannot store a name with a line break)`);
    expect(onServer('ls -A').trimEnd().split('\n').sort()).toEqual(ODD_NAMES.filter((n) => !n.includes('\n')).sort());
    onServer('rm -rf ./* ./.[!.]*');
  });

  it('a private file stays private while it is replaced', async () => {
    onServer('echo old > key; chmod 600 key; chown ftpuser key');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    let during = '';
    cancelWhen = () => {
      if (!during) { during = onServer('for f in sshlite-upload-*; do [ -s "$f" ] && stat -c %a "$f"; done; true'); }
      return false;
    };
    await upload(connection, base, uri(make({ key: Buffer.alloc(30 * 1024 * 1024, 'k') }), 'key'));
    expect(during).toBe('600\n');
    expect(onServer('stat -c "%a %s" key; ls -A')).toBe(`600 ${30 * 1024 * 1024}\nkey\n`);
    onServer('rm key');
  });

  it('a file in a folder that takes no new files is written itself', async () => {
    onServer('mkdir ../fixed; echo a longer old text > ../fixed/a.txt; chown ftpuser ../fixed/a.txt; chmod 755 ../fixed');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, base.replace(/files-upload$/, 'fixed'), memory('a.txt', 'new'));
    expect(ending).toContain('1 file uploaded.');
    expect(onServer('cat ../fixed/a.txt; ls -A ../fixed')).toBe('newa.txt\n');
  });

  it('a local file that cannot be read: a link and a closed folder keep the old content', async () => {
    onServer('mkdir -p ../shut; for f in real ../shut/a.txt; do echo the old content > $f; chown ftpuser $f; done; ln -s real link; chmod 755 ../shut');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    const local = make({ link: 'new', 'a.txt': 'new', empty: '' });
    const gone = (name: string) => { cancelWhen = () => { fs.rmSync(path.join(local, name), { force: true }); return false; }; };
    gone('link');
    await upload(connection, base, uri(local, 'link'));
    expect(ending).toMatch(/^0 files uploaded, 1 failed\. Not uploaded: link \(.*ENOENT/);
    gone('a.txt');
    await upload(connection, base.replace(/files-upload$/, 'shut'), uri(local, 'a.txt'));
    expect(ending).toMatch(/^0 files uploaded, 1 failed\. Not uploaded: a\.txt \(.*ENOENT/);
    expect(onServer('cat real ../shut/a.txt; readlink link; ls -A . ../shut')).toBe('the old content\nthe old content\nreal\n.:\nlink\nreal\n\n../shut:\na.txt\n');

    cancelWhen = () => false;
    await upload(connection, base, memory('link', ''));
    expect(onServer('stat -c %s real; readlink link; rm real link')).toBe('0\nreal\n');
  });

  it('a file of another account or group keeps both, and nothing else stays', async () => {
    onServer('grep -q ^web: /etc/passwd || { addgroup -S web; adduser -S -G web web; } 2>/dev/null; grep -q ^web: /etc/passwd || { groupadd web; useradd -g web web; }; ' +
      'for f in both user group; do echo a much longer old text > $f; chmod 666 $f; done; chown web:web both; chown web:ftpuser user; chown ftpuser:web group');
    const before = onServer('stat -c "%n %U %G %a" *');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, base, memory('both', 'new'), memory('user', 'new'), memory('group', 'new'));
    expect(ending).toBe('3 files uploaded.');
    expect(onServer('stat -c "%n %U %G %a" $(ls -A); cat *')).toBe(`${before}newnewnew`);

    // Not writable for this account: refused, as writing it always was, and the new content is named
    onServer('echo old > both; chmod 644 both');
    await upload(connection, base, memory('both', 'new'));
    const temp = /The complete new file is on the server as "([^"]+)"/.exec(ending)?.[1];
    expect(onServer('cat both; ls -A')).toBe(`old\nboth\ngroup\n${path.posix.basename(temp!)}\nuser\n`);
    expect(onServer(`cat ${path.posix.basename(temp!)}; rm *`)).toBe('new');
  });

  it('a local file that gets shorter meanwhile, and a full disk: the old file stays', async () => {
    onServer('echo old > app.log; chown ftpuser app.log; echo old > ../small/big.bin; chown ftpuser ../small/big.bin');
    window.showWarningMessage.mockResolvedValue('Overwrite All');
    const local = make({ 'app.log': Buffer.alloc(30 * 1024 * 1024, 'x') });
    cutHalfway(path.join(local, 'app.log'));
    await upload(connection, base, uri(local, 'app.log'));
    expect(ending).toContain('app.log (the file on this computer changed while it was read)');
    expect(onServer('cat app.log; ls -A; rm app.log')).toBe('old\napp.log\n');

    cancelWhen = () => false;
    await upload(connection, base.replace(/files-upload$/, 'small'), memory('big.bin', 'x'.repeat(5 * 1024 * 1024)));
    expect(ending).toContain('0 files uploaded, 1 failed. Not uploaded: big.bin');
    expect(onServer('cat ../small/big.bin; ls -A ../small')).toBe('old\nbig.bin\n');
  });

  it('skip, overwrite with the mode kept, empty folders, cancel', async () => {
    const local = make({ 'site/a.txt': 'new', 'site/b.txt': 'new', 'site/empty/': '', 'site/sub/c.txt': 'new' });
    onServer('mkdir site; echo old > site/a.txt; chmod 600 site/a.txt; chown -R ftpuser .');
    window.showWarningMessage.mockResolvedValue('Skip Existing');
    await upload(connection, base, uri(local, 'site'));
    expect(ending).toBe('2 files uploaded, 1 skipped.');
    expect(onServer('cat site/a.txt; ls -d site/empty')).toBe('old\nsite/empty\n');

    window.showWarningMessage.mockResolvedValue('Overwrite All');
    await upload(connection, base, uri(local, 'site'));
    expect(onServer('cat site/a.txt; stat -c " %a" site/a.txt; ls -A site')).toBe('new 600\na.txt\nb.txt\nempty\nsub\n');

    let reports = 0;
    cancelWhen = () => ++reports > 10;
    await upload(connection, base, uri(make({ 'big.bin': Buffer.alloc(50 * 1024 * 1024) }), 'big.bin'));
    expect(ending).toBe('Upload cancelled. 0 files uploaded, 1 not uploaded.');
    expect(onServer('ls -A')).toBe('site\n');
    // The connection is still usable
    cancelWhen = () => false;
    const data = crypto.randomBytes(20 * 1024 * 1024);
    await upload(connection, base, uri(make({ 'big.bin': data }), 'big.bin'));
    expect(onServer('sha256sum big.bin').split(' ')[0]).toBe(sha(data));
  });
});

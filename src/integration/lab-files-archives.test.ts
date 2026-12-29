/** "Compress..." and "Extract Here" with the programs of real servers. */
import * as vscode from 'vscode';
import { compress, extractHere } from '../services/archives';
import { runServerJob } from '../services/serverJob';
import { tarGzOf, tarOf, zipOf } from './archiveFixtures';
import { asRoot, choose, removeThrowAway, throwAway } from './labFiles';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

const window = vscode.window as any;
let warnings: string[] = [];
let cancelAfter: number | undefined;
let newName: string | undefined;

const row = (connection: any, path: string, isDirectory = false) =>
  ({ connection, file: { name: path.split('/').pop()!, path, isDirectory, size: 0, modifiedTime: 0, connectionId: connection.id } });
/** Content, mode and target of links of everything below a folder. */
const state = (folder: string) => `cd '${folder}' && find . | LC_ALL=C sort | while IFS= read -r f; do ` +
  'if [ -L "$f" ]; then echo "$f -> $(readlink "$f")"; elif [ -d "$f" ]; then echo "$f/ $(stat -c %a "$f")"; else echo "$f $(stat -c %a "$f") $(cksum < "$f")"; fi; done';
const LEFTOVER = 'find . -name ".sshlite-*"';

beforeAll(() => {
  useMemoryState();
  window.showInformationMessage.mockImplementation(async () => 'Yes, Connect');
  window.showWarningMessage.mockImplementation(async (text: string) => { warnings.push(text); });
  window.showInputBox.mockImplementation(async (options: any) => newName ?? options.value);
  window.withProgress.mockImplementation(async (options: any, task: any) => {
    const source = new vscode.CancellationTokenSource();
    if (cancelAfter !== undefined && /^(Compressing|Extracting)/.test(options.title)) { setTimeout(() => source.cancel(), cancelAfter); }
    return task({ report: () => undefined }, source.token);
  });
});
beforeEach(() => { warnings = []; cancelAfter = undefined; newName = undefined; });

describe.each(DISTRIBUTIONS)('%s', (name) => {
  const base = '/home/testuser/files-archives';
  let connection: any;
  const sh = (script: string): Promise<string> => connection.exec(`cd ${base}; ${script}`);
  beforeAll(async () => { connection = await connectLab(LAB[name]); });
  beforeEach(async () => { await connection.exec(`chmod -R u+rwx ${base} 2>/dev/null; rm -rf ${base}; mkdir ${base}; chmod g-s ${base}`); });
  afterAll(async () => {
    await connection?.exec(`chmod -R u+rwx ${base}; rm -rf ${base}`);
    await connection?.disconnect();
  });

  it.each(['.tar.gz', '.zip'])('%s and back: names, links, empty folders, permissions', async (format) => {
    if (format === '.zip' && !(await sh('command -v zip || true'))) {
      await sh('echo 1 > a');
      await compress([row(connection, `${base}/a`)]);
      expect(window.showInputBox.mock.calls.pop()[0].prompt).toContain('needs the program "zip", which is not on this server');
      expect(await sh('ls')).toBe('a\na.tar.gz\n');
      return;
    }
    await sh('mkdir -p "src [1]*/empty" "src [1]*/.hidden/deep"; cd "src [1]*"; echo 1 > .hidden/deep/.f; echo run > run; chmod 750 run; ln -s run link; ln -s /nowhere dead');
    for (const odd of ['with space', `it's "q"`, '$(touch hit)', '-rf', '@list', 'back\\slash', 'Tệp tin', 'a\nb']) {
      await connection.writeFile(`${base}/src [1]*/${odd}`, Buffer.from(`content of ${odd}`));
    }
    await connection.writeFile(`${base}/-x`, Buffer.from('dash'));
    choose(format);
    newName = `out [1]${format}`;
    const items = [row(connection, `${base}/src [1]*`, true), row(connection, `${base}/-x`)];
    expect(await compress(items)).toBe(base);
    expect(warnings).toEqual([]);
    expect(await extractHere(row(connection, `${base}/out [1]${format}`))).toBe(base);
    expect(await extractHere(row(connection, `${base}/out [1]${format}`))).toBe(base);
    expect(warnings).toEqual([]);
    const before = await sh(state('src [1]*'));
    expect(before).toContain('Tệp tin');
    expect(await sh(state('out [1]/src [1]*'))).toBe(before);
    expect(await sh(state('out [1] (2)/src [1]*'))).toBe(before);
    expect(await sh('cat "out [1]/-x"')).toBe('dash');

    // The same name again: refused, the archive stays as it is
    const sum = await sh(`cksum "out [1]${format}"`);
    await expect(compress(items)).rejects.toThrow('a file or folder with this name exists already. It was not changed');
    expect(await sh(`cksum "out [1]${format}"`)).toBe(sum);
    expect(await sh(LEFTOVER)).toBe('');
  });

  it('archives of another distribution', async () => {
    const ubuntu = await connectLab(LAB.ubuntu);
    const make = async (command: string) => Buffer.from(await ubuntu.exec(`d=$(mktemp -d); cd "$d"; mkdir in; echo one > in/1; echo "Tệp" > "in/Tệp"; ${command} | base64; rm -rf "$d"`), 'base64');
    const archives: Record<string, Buffer> = {
      'a.tar': await make('tar -cf - in'), 'b.tgz': await make('tar -czf - in'), 'c.tar.bz2': await make('tar -cjf - in'), 'd.tar.xz': await make('tar -cJf - in'), 'e.zip': await make('zip -rq - in'),
    };
    for (const [file, content] of Object.entries(archives)) {
      await connection.writeFile(`${base}/${file}`, content);
      await extractHere(row(connection, `${base}/${file}`));
      expect([file, await sh(`cat ${file.split('.')[0]}/in/1 "${file.split('.')[0]}/in/Tệp"`)]).toEqual([file, 'one\nTệp\n']);
    }
    await connection.writeFile(`${base}/log.1.gz`, await make('gzip -c in/1'));
    await extractHere(row(connection, `${base}/log.1.gz`));
    if (ubuntu !== connection) { await ubuntu.disconnect(); }
    expect(await sh('cat log.1/log.1')).toBe('one\n');
    expect(warnings).toEqual([]);
    expect(await sh(LEFTOVER)).toBe('');
  });

  it('nothing is written outside the new folder', async () => {
    await sh('echo mine > secret; mkdir other; echo mine > other/f');
    const outside = '/tmp/files-archives-evil';
    await connection.exec(`rm -rf ${outside}; mkdir ${outside}; echo mine > ${outside}/f`);
    const evil: Record<string, Buffer> = {
      'dots.tar': tarOf([{ name: '../evil', content: 'x' }, { name: '../secret', content: 'x' }, { name: 'good', content: 'g' }]),
      'dots2.tar.gz': tarGzOf([{ name: 'a/../../../evil', content: 'x' }, { name: '../../secret', content: 'x' }]),
      'abs.tar': tarOf([{ name: `${outside}/f`, content: 'x' }, { name: 'good', content: 'g' }]),
      'link.tar': tarOf([{ name: 'l', symlink: outside }, { name: 'l/f', content: 'x' }, { name: 'l/evil', content: 'x' }]),
      'link2.tar': tarOf([{ name: 'l', symlink: '../..' }, { name: 'l/secret', content: 'x' }, { name: 'l/evil', content: 'x' }]),
      'linkfile.tar': tarOf([{ name: 'l', symlink: '../../secret' }, { name: 'l', content: 'x' }]),
      'hard.tar': tarOf([{ name: 'l', hardlink: '../../secret' }, { name: 'l', content: 'x' }]),
      'hard2.tar': tarOf([{ name: 'l', hardlink: `${outside}/f` }, { name: 'l', content: 'x' }]),
      'dots.zip': zipOf([{ name: '../evil', content: 'x' }, { name: '../../secret', content: 'x' }, { name: 'good', content: 'g' }]),
      'abs.zip': zipOf([{ name: `${outside}/f`, content: 'x' }, { name: 'good', content: 'g' }]),
      'link.zip': zipOf([{ name: 'l', content: '../..', mode: 0o120777 }, { name: 'l/secret', content: 'x' }, { name: 'l/evil', content: 'x' }]),
    };
    const report: string[] = [];
    for (const [file, content] of Object.entries(evil)) {
      await connection.writeFile(`${base}/${file}`, content);
      warnings = [];
      const said = await extractHere(row(connection, `${base}/${file}`)).then(() => warnings.join() || 'nothing', (error: Error) => `failed: ${error.message}`);
      report.push(`${file}: ${said}`);
      expect([file, await sh('cat secret other/f; ls -d evil ../evil /evil 2>/dev/null; true')]).toEqual([file, 'mine\nmine\n']);
      expect([file, await connection.exec(`cat ${outside}/f; ls ${outside}`)]).toEqual([file, 'mine\nf\n']);
      expect(await sh(LEFTOVER)).toBe('');
    }
    if (process.env.SHOW) { console.warn(`${name}\n${report.join('\n')}`); }
    await connection.exec(`rm -rf ${outside}`);
  });

  it('a broken archive, a file that cannot be read, a folder that is closed', async () => {
    await connection.writeFile(`${base}/broken.tar.gz`, tarGzOf([{ name: 'a', content: 'x'.repeat(100000) }]).subarray(0, 150));
    await connection.writeFile(`${base}/broken.zip`, zipOf([{ name: 'a', content: 'x' }]).subarray(0, 40));
    await connection.writeFile(`${base}/broken.gz`, Buffer.from('no gzip'));
    for (const file of ['broken.tar.gz', 'broken.zip', 'broken.gz']) {
      await expect(extractHere(row(connection, `${base}/${file}`))).rejects.toThrow(`${file}: `);
    }
    expect(await sh('ls -A')).toBe('broken.gz\nbroken.tar.gz\nbroken.zip\n');

    await sh('mkdir d; echo 1 > d/open; echo 1 > d/shut; chmod 000 d/shut');
    choose('.tar.gz');
    await expect(compress([row(connection, `${base}/d`, true)])).rejects.toThrow(/d\/shut.*Permission denied/);
    if (await sh('command -v zip || true')) {
      choose('.zip');
      await expect(compress([row(connection, `${base}/d`, true)])).rejects.toThrow(/d\/shut/);
    }
    expect(await sh('ls -A')).toBe('broken.gz\nbroken.tar.gz\nbroken.zip\nd\n');

    choose('.tar.gz');
    await expect(compress([row(connection, '/etc/passwd')])).rejects.toThrow('nothing can be created in /etc: Permission denied');
  });

  it('.zip: a folder that cannot be looked into is named, and there is no archive', async () => {
    if (!(await sh('command -v zip || true'))) { return; }
    choose('.zip');
    for (const mode of ['000', '444', '311']) {
      await sh(`chmod -R u+rwx .; rm -rf d; mkdir -p d/ok "d/it's shut"; echo 1 > d/ok/f; echo 1 > "d/it's shut/f"; chmod ${mode} "d/it's shut"`);
      await expect(compress([row(connection, `${base}/d`, true)])).rejects.toThrow(/d\/it's shut.*Permission denied/);
      expect([mode, await sh('ls -A')]).toEqual([mode, 'd\n']);
    }
  });

  it('.zip: pipes and sockets are named, everything else is in it', async () => {
    if (!(await sh('command -v zip || true'))) { return; }
    choose('.zip');
    await sh('mkdir -p "d d/(x)" "!"; mkfifo "d d/(x)/a pipe" ./-p; echo 1 > "d d/f"; ln -s "(x)/a pipe" "d d/link"; echo 1 > "!/f"');
    await compress([row(connection, `${base}/d d`, true), row(connection, `${base}/-p`), row(connection, `${base}/!`, true)]);
    expect(warnings).toEqual(['"files-archives.zip" was made. The server reported: left out "d d/(x)/a pipe": it is a device, pipe or socket; left out "-p": it is a device, pipe or socket']);
    expect((await sh('unzip -Z1 files-archives.zip')).trimEnd().split('\n').sort()).toEqual(['!/', '!/f', 'd d/', 'd d/(x)/', 'd d/f', 'd d/link']);
  });

  it('.zip: 1,500 items at once', async () => {
    if (!(await sh('command -v zip || true'))) { return; }
    choose('.zip');
    await sh('i=0; while [ $i -lt 1500 ]; do echo $i > "a rather long name of a file, number $i"; i=$((i+1)); done');
    const start = Date.now();
    await compress(Array.from({ length: 1500 }, (_, i) => row(connection, `${base}/a rather long name of a file, number ${i}`)));
    console.warn(`${name}: 1,500 items in ${Date.now() - start} ms`);
    expect(warnings).toEqual([]);
    expect((await sh('unzip -Z1 files-archives.zip | wc -l')).trim()).toBe('1500');
  });

  it('Cancel ends the programs and leaves nothing', async () => {
    await sh('head -c 150000000 /dev/urandom > big');
    choose('.tar.gz');
    cancelAfter = 700;
    expect(await compress([row(connection, `${base}/big`)])).toBeUndefined();
    expect(await sh('ls -A')).toBe('big\n');
    expect(await sh('ps -ef 2>/dev/null | grep -E "[t]ar -czf|[g]zip" || true')).toBe('');
    expect(window.setStatusBarMessage).toHaveBeenLastCalledWith('$(circle-slash) Compressing cancelled. No archive was made', 5000);

    await sh('gzip -1 < big > big.gz; rm big');
    cancelAfter = 200;
    expect(await extractHere(row(connection, `${base}/big.gz`))).toBeUndefined();
    expect(await sh('ls -A')).toBe('big.gz\n');
  });
});

// dash lost the signal that ends a process it had only just started, and the job never came back
it.each(['ubuntu', 'debian', 'alpineBare'] as const)('%s: jobs end when the server is busy', async (name) => {
  const connection = await connectLab(LAB[name]);
  try {
    const exec = jest.spyOn(connection as any, 'execWithExitCode');
    const token = new vscode.CancellationTokenSource().token;
    expect(await runServerJob(connection as any, 'run true', [], token)).toMatchObject({ done: true });
    const job = exec.mock.calls[0][0] as string;
    const ends = await connection.exec(
      'd=$(mktemp -d); mkfifo $d/in; sleep 50 > $d/in & hold=$!; r=0; while [ $r -lt 4 ]; do r=$((r+1)); i=0; ' +
      `while [ $i -lt 100 ]; do i=$((i+1)); { timeout 8 ${job} < $d/in > /dev/null 2>&1; echo $? >> $d/ends; } & done; ` +
      'while [ $(wc -l < $d/ends) -lt $((r*100)) ]; do sleep 0.2; done; done; kill $hold; sort $d/ends | uniq -c; rm -rf $d');
    expect(ends.trim()).toBe('400 0');
  } finally { await connection.disconnect(); }
}, 90_000);

describe('Alpine with the program zip', () => {
  const base = '/home/testuser/zipped';
  let container: string;
  let connection: any;
  beforeAll(async () => {
    container = await throwAway('zip-alpine', 'alpine-bare', 23156);
    asRoot(container, 'apk add -q zip');
    connection = await connectLab(23156);
  }, 120_000);
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('zip-alpine');
  });

  it('.zip: folders that cannot be read stop it, pipes and sockets are named', async () => {
    choose('.zip');
    for (const mode of ['000', '444', '311']) {
      await connection.exec(`mkdir -p ${base} && cd ${base} && chmod -R u+rwx . && rm -rf d && mkdir -p "d/it's shut" && echo 1 > "d/it's shut/f" && chmod ${mode} "d/it's shut"`);
      await expect(compress([row(connection, `${base}/d`, true)])).rejects.toThrow(/d\/it's shut.*Permission denied/);
      expect([mode, await connection.exec(`ls -A ${base}`)]).toEqual([mode, 'd\n']);
    }
    await connection.exec(`cd ${base}; chmod -R u+rwx d; mkfifo "d/a pipe" ./-p; mkdir "!"; echo 1 > "!/f"`);
    await compress([row(connection, `${base}/d`, true), row(connection, `${base}/-p`), row(connection, `${base}/!`, true)]);
    expect(warnings).toEqual(['"zipped.zip" was made. The server reported: left out "d/a pipe": it is a device, pipe or socket; left out "-p": it is a device, pipe or socket']);
    expect((await connection.exec(`cd ${base}; zip -sf zipped.zip | grep '^  ' | sort`))).toBe("  !/\n  !/f\n  d/\n  d/it's shut/\n  d/it's shut/f\n");
  });
});

describe('a server of its own', () => {
  let container: string;
  let connection: any;
  beforeAll(async () => {
    container = await throwAway('zip', 'fedora', 23153, '--tmpfs', '/small:size=6m,mode=1777');
    asRoot(container, 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/files');
    connection = await connectLab(23153);
  });
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('zip');
  });

  it('a full disk: a message, and nothing stays', async () => {
    await connection.exec('head -c 4000000 /dev/urandom > /small/data');
    for (const format of ['.tar.gz', '.zip']) {
      choose(format);
      await expect(compress([row(connection, '/small/data')])).rejects.toThrow(/space/i);
    }
    await connection.exec('gzip -c /small/data > /tmp/data.gz; rm /small/data; mv /tmp/data.gz /small/');
    await expect(extractHere(row(connection, '/small/data.gz'))).rejects.toThrow(/space/i);
    expect(await connection.exec('ls -A /small')).toBe('data.gz\n');
  });

  it('a log that is written to meanwhile is archived, and that is said', async () => {
    await connection.exec('mkdir ~/busy; cd ~/busy; head -c 60000000 /dev/urandom > app.log; (i=0; while [ $i -lt 300 ]; do echo more >> app.log; sleep 0.02; i=$((i+1)); done) >/dev/null 2>&1 &');
    choose('.tar.gz');
    await compress([row(connection, '/home/testuser/busy/app.log')]);
    expect(warnings).toEqual(['"app.log.tar.gz" was made. The server reported: tar: app.log: file changed as we read it']);
    expect(await connection.exec('tar -tzf ~/busy/app.log.tar.gz')).toBe('app.log\n');
  });

  it('sudo mode: as the administrator, but no program of the archive runs as one', async () => {
    connection.enableSudoMode('testpass');
    asRoot(container, 'mkdir -m 700 /srv/www; echo 1 > /srv/www/a');
    choose('.tar.gz');
    expect(await compress([row(connection, '/srv/www', true)])).toBe('/srv');
    await connection.sudoWriteFile('/srv/bad.tar', tarOf([{ name: 'su', content: 'x', mode: 0o6755 }, { name: 'd/', mode: 0o2755 }, { name: 'pipe', fifo: true }]), 'testpass');
    await extractHere(row(connection, '/srv/bad.tar'));
    expect(warnings).toEqual(['Extracted to "bad". The server reported: left out "pipe": it is a device, pipe or socket']);
    expect(asRoot(container, 'stat -c "%a %U" /srv/bad/su /srv/www.tar.gz; ls /srv/bad; tar -tf /srv/www.tar.gz; ls -A /srv')).toBe('755 root\n600 root\nd\nsu\nwww/\nwww/a\nbad\nbad.tar\nwww\nwww.tar.gz\n');
    connection.disableSudoMode();
  });

  it('Cancel in sudo mode ends the programs of the administrator', async () => {
    connection.enableSudoMode('testpass');
    asRoot(container, 'mkdir -m 700 /srv/big; head -c 300000000 /dev/urandom > /srv/big/data');
    choose('.tar.gz');
    cancelAfter = 1500;
    expect(await compress([row(connection, '/srv/big/data')])).toBeUndefined();
    expect(asRoot(container, 'ls -A /srv/big; ps -ef | grep "[t]ar -czf" || true')).toBe('data\n');
    connection.disableSudoMode();
  });

  it('2,000 small files and back, and a file of 200 MB by its checksum', async () => {
    await connection.exec('mkdir -p ~/many/src; cd ~/many/src; i=0; while [ $i -lt 2000 ]; do echo $i > "f $i"; i=$((i+1)); done; head -c 200000000 /dev/urandom > big');
    const sums = (folder: string) => connection.exec(`cd ${folder} && cat f* | cksum; ls | wc -l; cksum < big`);
    for (const format of ['.tar.gz', '.zip']) {
      choose(format);
      newName = `out${format}`;
      await compress([row(connection, '/home/testuser/many/src', true)]);
      await extractHere(row(connection, `/home/testuser/many/out${format}`));
    }
    expect(warnings).toEqual([]);
    const before = await sums('~/many/src');
    expect(before).toContain('\n2001\n');
    expect(await sums('~/many/out/src')).toBe(before);
    expect(await sums('"$HOME/many/out (2)/src"')).toBe(before);
  });

  it('a missing program is named', async () => {
    asRoot(container, 'rm -f "$(command -v xz)" "$(command -v unzip)"');
    await connection.writeFile('/home/testuser/a.tar.xz', Buffer.from('x'));
    await connection.writeFile('/home/testuser/a.zip', Buffer.from('x'));
    await expect(extractHere(row(connection, '/home/testuser/a.tar.xz'))).rejects.toThrow('this needs the program "xz", which is not on ');
    await expect(extractHere(row(connection, '/home/testuser/a.zip'))).rejects.toThrow('this needs the program "unzip", which is not on ');
  });

  it('a lost connection ends the work, and nothing stays', async () => {
    await connection.exec('mkdir ~/lost; head -c 400000000 /dev/urandom > ~/lost/big');
    choose('.tar.gz');
    const work = compress([row(connection, '/home/testuser/lost/big')]);
    setTimeout(() => asRoot(container, 'pkill -KILL -f "[s]shd.*testuser"'), 1500);
    await expect(work).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 2000));
    expect(asRoot(container, 'ls -A /home/testuser/lost; ps -ef | grep "[t]ar -czf" || true')).toBe('big\n');
  });
});

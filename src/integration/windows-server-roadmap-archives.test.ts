/** "Compress..." and "Extract Here" on a real Windows server, also with archives from and for Linux. */
import { ChildProcess, execFileSync, spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { gunzipSync, gzipSync } from 'zlib';
import type { SSHConnection } from '../connection/SSHConnection';
import { compress, extractHere } from '../services/archives';
import { tarGzOf, tarOf, zipOf } from './archiveFixtures';
import { LAB, connectLab } from './labServers';
import { connectWindows, describeWindowsServer, newFolder, remote, server } from './windowsServerHelpers';

const window = vscode.window as any;
const ODD_NAMES = [
  'with space.txt', "it's.txt", '$(1+1) `n %PATH% ^.txt', '[x] {y}#;,=.txt', '-dash', '@list', '.hidden', 'Tệp tin.txt', '日本語 😀.txt',
  `${'long name '.repeat(20)}é.txt`,
];
const long = (p: string): string => `\\\\?\\${p}`;
const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Everything below a folder: the text of each file, "folder", or where a link leads. */
function tree(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (at: string, name: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = `${at}\\${entry.name}`;
      const rel = name ? `${name}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { result[rel] = 'link'; }
      else if (entry.isDirectory()) { result[rel] = 'folder'; walk(full, rel); }
      else { result[rel] = fs.readFileSync(full, 'utf8'); }
    }
  };
  walk(long(dir), '');
  return result;
}

describeWindowsServer('Windows server: archives', () => {
  let c: SSHConnection;
  let dir: string;
  let warnings: string[];
  let newName: string | undefined;
  /** Runs when the work has made its temporary folder; gets what cancels the work. */
  let whileWorking: ((cancel: () => void, temp: string) => void) | undefined;
  const lockers: ChildProcess[] = [];
  const l = (...names: string[]): string => path.join(dir, ...names);
  const row = (name: string, connection = c): any => {
    const at = `${remote(dir)}/${name}`;
    return { connection, file: { name, path: at, isDirectory: fs.existsSync(l(name)) && fs.statSync(l(name)).isDirectory(), size: 0, modifiedTime: 0, connectionId: connection.id } };
  };
  const pack = (format: string, name: string, ...items: string[]): Promise<string | undefined> => {
    window.showQuickPick.mockImplementation(async (all: any[]) => all.find((item) => item.label === format));
    newName = name;
    return compress(items.map((item) => row(item)));
  };
  const extract = async (name: string, content?: Buffer): Promise<string> => {
    if (content) { fs.writeFileSync(l(name), content); }
    warnings = [];
    return extractHere(row(name)).then(() => warnings.join('\n'), (error: Error) => `failed: ${error.message}`);
  };

  beforeAll(async () => { c = await connectWindows(); });
  afterAll(async () => { await c?.disconnect(); });
  beforeEach(() => {
    dir = newFolder('archives');
    warnings = [];
    newName = undefined;
    whileWorking = undefined;
    window.setStatusBarMessage.mockClear();
    window.showWarningMessage.mockReset().mockImplementation(async (text: string) => { warnings.push(text); });
    window.showInputBox.mockReset().mockImplementation(async (options: any) => newName ?? options.value);
    window.withProgress.mockReset().mockImplementation(async (_options: any, task: any) => {
      const source = new vscode.CancellationTokenSource();
      const timer = whileWorking && setInterval(() => {
        const temp = fs.readdirSync(dir).find((name) => name.startsWith('.sshlite-'));
        if (temp) { clearInterval(timer); whileWorking!(() => source.cancel(), l(temp)); }
      }, 20);
      try { return await task({ report: () => undefined }, source.token); } finally { clearInterval(timer); }
    });
  });
  afterEach(async () => {
    await Promise.all(lockers.splice(0).map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); })));
    expect(Object.keys(tree(dir)).filter((name) => name.includes('.sshlite-'))).toEqual([]);
  });

  it.each(['.zip', '.tar.gz'])('%s and back: names, times, empty and hidden files, a path over 260 characters', async (format) => {
    fs.mkdirSync(l('src [1]', 'empty'), { recursive: true });
    fs.mkdirSync(l('src [1]', '.hidden dir', 'Thư mục'), { recursive: true });
    const deep = l('src [1]', 'a'.repeat(120), 'b'.repeat(120));
    fs.mkdirSync(long(deep), { recursive: true });
    fs.writeFileSync(long(path.join(deep, 'deep.txt')), 'deep');
    for (const name of ODD_NAMES) { fs.writeFileSync(l('src [1]', name), `content of ${name}`); }
    fs.writeFileSync(l('src [1]', '.hidden dir', 'Thư mục', 'nothing'), '');
    execFileSync('attrib', ['+H', '+R', l('src [1]', '.hidden')], { windowsHide: true });
    const time = new Date('2021-03-04T05:06:08Z');
    fs.utimesSync(l('src [1]', '@list'), time, time);
    fs.writeFileSync(l('-x'), 'dash');
    const before = tree(l('src [1]'));

    expect(await pack(format, `out Tệp [1]${format}`, 'src [1]', '-x')).toBe(remote(dir));
    expect(warnings).toEqual([]);
    const name = `out Tệp [1]${format}`;
    expect([await extract(name), await extract(name)]).toEqual(['', '']);
    for (const made of ['out Tệp [1]', 'out Tệp [1] (2)']) {
      expect(tree(l(made, 'src [1]'))).toEqual(before);
      expect(fs.readFileSync(l(made, '-x'), 'utf8')).toBe('dash');
      expect(fs.statSync(l(made, 'src [1]', '@list')).mtime).toEqual(time);
    }
    expect(tree(l('src [1]'))).toEqual(before);

    // The same name again: refused, also in other capital letters
    const sum = sha(fs.readFileSync(l(name)));
    await expect(pack(format, name.toUpperCase().replace(format.toUpperCase(), format), '-x')).rejects.toThrow('a file or folder with this name exists already. It was not changed');
    expect(sha(fs.readFileSync(l(name)))).toBe(sum);
  }, 120_000);

  it.each(['.zip', '.tar.gz'])('%s and back: names of characters that nobody sees', async (format) => {
    // PowerShell takes these for nothing when it compares text: "d/<mark>" then ends with "/", and ".<mark>" is "."
    const names = ['\u200f', '\u200d', '\u00ad', '\ufeff', '.\u200f', '\u200f.txt', 'a', 'a\u200f', '\u0301', '\u0301a'];
    fs.mkdirSync(l('d', '.\u200d', '\u200e'), { recursive: true });
    for (const name of names) {
      fs.writeFileSync(l('d', name), `file ${escape(name)}`);
      fs.writeFileSync(l('d', '.\u200d', '\u200e', name), `deep ${escape(name)}`);
    }
    const before = tree(l('d'));
    expect(Object.keys(before)).toHaveLength(2 * names.length + 2);
    await pack(format, `marks${format}`, 'd');
    expect(warnings).toEqual([]);
    expect(await extract(`marks${format}`)).toBe('');
    expect(tree(l('marks', 'd'))).toEqual(before);
  }, 120_000);

  it('links and junctions are left out, and what they lead to is not touched', async () => {
    fs.mkdirSync(l('outside'));
    fs.writeFileSync(l('outside', 'mine'), 'mine');
    fs.mkdirSync(l('d'));
    fs.writeFileSync(l('d', 'file'), '1');
    fs.symlinkSync(l('outside'), l('d', 'way'), 'junction');
    for (const format of ['.zip', '.tar.gz']) {
      await pack(format, `links${format}`, 'd');
      expect(warnings.pop()).toBe(`"links${format}" was made. The server reported: left out "d/way": it is a link`);
      expect(await extract(`links${format}`)).toBe('');
    }
    expect(tree(l('links'))).toEqual({ d: 'folder', 'd/file': '1' });
    expect(tree(l('links (2)'))).toEqual({ d: 'folder', 'd/file': '1' });
    fs.symlinkSync(l('outside'), l('only'), 'junction');
    await expect(pack('.zip', 'only.zip', 'only')).rejects.toThrow('left out "only": it is a link; there is nothing to put into the archive');
    expect(tree(l('outside'))).toEqual({ mine: 'mine' });
  }, 120_000);

  it('a file that is locked, a file that grows', async () => {
    fs.mkdirSync(l('d'));
    for (const name of ['a', 'b', 'open']) { fs.writeFileSync(l('d', name), 'x'); }
    const script = `$f=[IO.File]::Open('${l('d', 'a')}','Open','Read','None');$g=[IO.File]::Open('${l('d', 'b')}','Open','Read','None');'ready';Start-Sleep 100`;
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], { cwd: server!.dir, windowsHide: true });
    lockers.push(child);
    await new Promise((resolve) => child.stdout.once('data', resolve));
    for (const format of ['.zip', '.tar.gz']) {
      await expect(pack(format, `x${format}`, 'd')).rejects.toThrow(/^d\/a: .*another process.*; d\/b: .*another process/);
    }
    expect(fs.readdirSync(dir)).toEqual(['d']);

    fs.mkdirSync(l('logs'));
    fs.writeFileSync(l('logs', 'app.log'), 'line\n'.repeat(20_000_000));
    const log = fs.openSync(l('logs', 'app.log'), 'a');
    const timer = setInterval(() => fs.writeSync(log, 'more\n'), 20);
    try { await pack('.tar.gz', 'logs.tar.gz', 'logs'); } finally { clearInterval(timer); fs.closeSync(log); }
    expect(warnings).toEqual(['"logs.tar.gz" was made. The server reported: logs/app.log: file changed while it was read']);
    expect(await extract('logs.tar.gz')).toBe('');
    expect(fs.statSync(l('logs (2)', 'logs', 'app.log')).size).toBeGreaterThanOrEqual(100_000_000);
  }, 180_000);

  it('a folder that is closed for the account', async () => {
    fs.mkdirSync(l('shut'));
    fs.writeFileSync(l('shut', 'a.zip'), zipOf([{ name: 'a', content: 'x' }]));
    execFileSync('icacls', [l('shut'), '/deny', `${process.env.USERNAME}:(WD,AD)`], { windowsHide: true });
    try {
      const inside = (name: string): any => ({ connection: c, file: { ...row('shut').file, name, path: `${remote(dir)}/shut/${name}`, isDirectory: false } });
      await expect(extractHere(inside('a.zip'))).rejects.toThrow(/^a\.zip: nothing can be created in .*\/shut: .*denied/);
      newName = 'b.zip';
      window.showQuickPick.mockImplementation(async (all: any[]) => all[0]);
      await expect(compress([inside('a.zip')])).rejects.toThrow(/^nothing can be created in .*\/shut: .*denied/);
    } finally { execFileSync('icacls', [l('shut'), '/remove:d', process.env.USERNAME!], { windowsHide: true }); }
    expect(fs.readdirSync(l('shut'))).toEqual(['a.zip']);
  });

  it('nothing is written outside the new folder, and what Windows cannot store is named', async () => {
    fs.writeFileSync(l('secret'), 'mine');
    fs.mkdirSync(l('other'));
    fs.writeFileSync(l('other', 'f'), 'mine');
    const slashes = l('other', 'f').replace(/\\/g, '/');
    const paths = ['../evil', '../../secret', '../secret', 'a/../../../evil', '/evil', '//localhost/c$/evil', slashes, 'c:evil', 'good.txt:stream', 'NUL', 'com1.txt', 'end.', 'a?b'];
    const entries = [{ name: 'good.txt', content: 'g' }, ...paths.map((name) => ({ name, content: 'x' }))];
    const outside = /its path leads out of the folder/g;
    for (const [file, content] of [['e.tar', tarOf(entries)], ['e.tar.gz', tarGzOf(entries)], ['e.zip', zipOf(entries)]] as const) {
      const said = await extract(file, content);
      expect([file, said]).toEqual([file, expect.stringMatching(/^Extracted to "e.*left out "\.\.\/evil": its path leads out of the folder; .* and 10 more messages$/s)]);
      expect(said.match(outside)).toHaveLength(3);
    }
    for (const made of ['e', 'e (2)', 'e (3)']) { expect(tree(l(made))).toEqual({ 'good.txt': 'g' }); }

    // "\" is a separator only in archives from Windows
    const backslash = zipOf([{ name: '..\\secret', content: 'x' }, { name: 'sub\\f', content: 's' }]);
    expect(await extract('unix.zip', backslash)).toBe('failed: unix.zip: left out "..\\secret": its path leads out of the folder; left out "sub\\f": Windows cannot store this name; nothing in it can be stored here');
    const fromWindows = Buffer.from(backslash);
    for (let at = 0; (at = fromWindows.indexOf('PK\x01\x02', at, 'latin1')) >= 0; at += 4) { fromWindows[at + 5] = 0; }
    expect(await extract('win.zip', fromWindows)).toContain('left out "../secret": its path leads out of the folder');
    expect(tree(l('win'))).toEqual({ sub: 'folder', 'sub/f': 's' });

    // Links: never made, and nothing goes through them
    const links = tarOf([{ name: 'l', symlink: '..' }, { name: 'l/secret', content: 'x' }, { name: 'h', hardlink: '../secret' }, { name: 'a', content: 'one' }, { name: 'same', hardlink: 'a' }, { name: 'p', fifo: true }]);
    expect(await extract('l.tar', links)).toBe('Extracted to "l". The server reported: left out "l": it is a link to ..; left out "h": it is a link to ../secret; left out "p": it is a device, pipe or socket');
    expect(tree(l('l'))).toEqual({ l: 'folder', 'l/secret': 'x', a: 'one', same: 'one' });
    expect(await extract('l.zip', zipOf([{ name: 'l', content: '../secret', mode: 0o120777 }, { name: 'a', content: '1' }]))).toContain('left out "l": it is a link');

    // "A" and "a" are one file here
    const cases = [{ name: 'Read', content: '1' }, { name: 'READ', content: '2' }, { name: 'Dir/x', content: '3' }, { name: 'dir/y', content: '4' }, { name: 'x', content: 'old' }, { name: 'x', content: 'new' }];
    expect(await extract('c.tar', tarOf(cases))).toBe('Extracted to "c". The server reported: left out "READ": another entry has the same name on Windows');
    expect(tree(l('c'))).toEqual({ Read: '1', Dir: 'folder', 'Dir/x': '3', 'Dir/y': '4', x: 'new' });

    expect([fs.readFileSync(l('secret'), 'utf8'), tree(l('other')), fs.existsSync(l('evil')), fs.existsSync(path.join(dir, '..', 'evil'))]).toEqual(['mine', { f: 'mine' }, false, false]);
  }, 240_000);

  it('damaged and unusual archives', async () => {
    const good = tarOf([{ name: 'a', content: 'x'.repeat(3000) }, { name: 'b', content: 'y' }]);
    const zip = zipOf([{ name: 'a', content: 'text' }]);
    const wrong = Buffer.from(zip);
    wrong[wrong.indexOf('text')] = 0x54;
    const secret = Buffer.from(zip);
    secret.writeUInt16LE(0x801, 6);
    secret.writeUInt16LE(0x801, secret.indexOf('PK\x01\x02', 0, 'latin1') + 8);
    const failing: Record<string, [Buffer, string | RegExp]> = {
      'cut.tar.gz': [gzipSync(good).subarray(0, 60), 'the archive is damaged or incomplete'],
      'cut.gz': [gzipSync(randomBytes(50_000)).subarray(0, 40_000), 'the archive is damaged or incomplete'],
      'cut.tar': [good.subarray(0, 2000), 'the archive is damaged or incomplete'],
      'cut.zip': [zip.subarray(0, 40), 'this is not a zip archive, or it is incomplete'],
      'sum.zip': [wrong, 'a is damaged in the archive'],
      'locked.zip': [secret, 'it is protected with a password, and that cannot be opened here'],
      'text.gz': [Buffer.from('no gzip'), /./],
      'text.tar': [Buffer.from('n'.repeat(600)), 'this is not a tar archive, or it is damaged'],
      'text.tar.xz': [Buffer.from('n'.repeat(600)), /./],
      'text.tar.bz2': [Buffer.from('n'.repeat(600)), /./],
      'empty.gz': [Buffer.alloc(0), 'the archive is damaged or incomplete'],
    };
    for (const [file, [content, message]] of Object.entries(failing)) {
      const said = await extract(file, content);
      expect([file, said]).toEqual([file, typeof message === 'string' ? `failed: ${file}: ${message}` : expect.stringMatching(/^failed: .*: .{10}/)]);
    }
    expect(fs.readdirSync(dir).sort()).toEqual(Object.keys(failing).sort());

    // Several parts in one .gz, as pigz and "cat a.gz b.gz" make them; zeros at the end
    const parts = [randomBytes(70_000), Buffer.alloc(0), Buffer.from('end')];
    expect(await extract('many.gz', Buffer.concat([...parts.map((part) => gzipSync(part)), Buffer.alloc(700)]))).toBe('');
    expect(sha(fs.readFileSync(l('many', 'many')))).toBe(sha(Buffer.concat(parts)));
    const split = Buffer.concat([gzipSync(good.subarray(0, 700)), gzipSync(good.subarray(700))]);
    expect(await extract('split.tgz', split)).toBe('');
    expect(tree(l('split'))).toEqual({ a: 'x'.repeat(3000), b: 'y' });
    // No name before the ending, or one that a folder cannot have
    expect([await extract('.zip', zip), await extract('nul.x.tar.gz', gzipSync(good)), await extract('dots...tar', good)]).toEqual(['', '', '']);
    expect(fs.readdirSync(dir).filter((name) => fs.statSync(l(name)).isDirectory()).sort()).toEqual(['archive', 'archive (2)', 'dots', 'many', 'split']);
    expect(await extract('noend.tar', good.subarray(0, good.length - 1024))).toContain('the archive has no end mark. It may be incomplete');
  }, 300_000);

  it('random names, sizes and cuts, other ones in each run', async () => {
    const seed = Number(process.env.SSHLITE_TEST_SEED) || randomBytes(4).readUInt32LE(0);
    let state = seed;
    /** 0 to n-1 */
    const any = (n: number): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 2 ** 32) * n); };
    const letters = [...'abcXYZ019 ._-+=,;[]{}()!#$%&\'`~^@éßñđạộ日本語Жω😀\u0301\u200f'];
    const newNameOf = (): string => { let name = ''; do { name = Array.from({ length: 1 + any(30) }, () => letters[any(letters.length)]).join('').replace(/[. ]+$/, ''); } while (!name); return name; };
    const sizes = [0, 1, 511, 512, 513, 1023, 1024, 65_535, 65_536, 1_048_575, 1_048_576, 1_048_577, 3_000_001];
    try {
      const folders = ['r'];
      const used = new Set<string>();
      fs.mkdirSync(l('r'));
      const add = (): string | undefined => {
        const at = `${folders[any(folders.length)]}/${newNameOf()}`;
        const key = at.normalize('NFC').toLowerCase();
        return used.has(key) || fs.existsSync(long(l(...at.split('/')))) ? undefined : (used.add(key), at);
      };
      for (let i = 0; i < 12; i++) { const at = add(); if (at && at.split('/').length < 7) { fs.mkdirSync(long(l(...at.split('/')))); folders.push(at); } }
      for (let i = 0; i < 40; i++) {
        const at = add();
        const size = i < sizes.length ? sizes[i] : any(3000);
        if (at) { fs.writeFileSync(long(l(...at.split('/'))), any(2) ? randomBytes(size) : Buffer.alloc(size, 'ab\n')); }
      }
      const sums = (at: string): string[] => Object.entries(tree(at)).map(([name, text]) => `${name} ${sha(Buffer.from(text))}`).sort();
      // Two at the same time in one folder
      window.showInputBox.mockImplementationOnce(async () => 'out.zip').mockImplementationOnce(async () => 'out.tar.gz');
      const jobs = await Promise.all(['.zip', '.tar.gz'].map((format) => pack(format, `out${format}`, 'r')));
      expect(jobs).toEqual([remote(dir), remote(dir)]);
      const packed = gunzipSync(fs.readFileSync(l('out.tar.gz')));
      expect(await Promise.all([extractHere(row('out.zip')), extractHere(row('out.tar.gz'))])).toEqual([remote(dir), remote(dir)]);
      expect(warnings).toEqual([]);
      for (const made of ['out', 'out (2)']) { expect(sums(l(made, 'r'))).toEqual(sums(l('r'))); }

      const cuts = Array.from({ length: 3 }, () => any(packed.length)).sort((a, b) => a - b);
      const parts = [0, ...cuts].map((from, i) => gzipSync(packed.subarray(from, cuts[i] ?? packed.length), { level: any(10) }));
      const whole = Buffer.concat(parts);
      expect(await extract('parts.tar.gz', whole)).toBe('');
      expect(sums(l('parts', 'r'))).toEqual(sums(l('r')));
      const before = fs.readdirSync(dir).length;
      for (const at of [any(whole.length - 200), parts[0].length + any(20), whole.length - 1 - any(8)]) {
        const said = await extract('cut.tar.gz', whole.subarray(0, at));
        // Only exactly between two parts it looks like a complete file, of an archive without its end
        expect([at, said]).toEqual([at, expect.stringMatching(/^failed: |no end mark/)]);
        if (said.startsWith('failed')) { expect(fs.readdirSync(dir)).toHaveLength(before + 1); }
      }
    } catch (error) {
      throw new Error(`SSHLITE_TEST_SEED=${seed}: ${(error as Error).message}`, { cause: error });
    }
  }, 300_000);

  it('Linux and Windows can read the archives of each other', async () => {
    const linux = await connectLab(LAB.ubuntu);
    try {
      const make = async (command: string): Promise<Buffer> => Buffer.from(await linux.exec(
        `d=$(mktemp -d); cd "$d"; mkdir -p in/empty; echo one > in/1; echo "Tệp" > "in/Tệp 日本"; n=$(printf 'x%.0s' $(seq 150)); echo long > "in/$n"; head -c 3000000 /dev/zero > in/zero; ${command} | base64; rm -rf "$d"`), 'base64');
      const made = {
        'gnu.tar': 'tar -cf - in', 'gnu.tgz': 'tar -czf - in', 'pax.tar.gz': 'tar --format=pax -czf - in', 'gnu.tar.bz2': 'tar -cjf - in', 'gnu.tar.xz': 'tar -cJf - in',
        'pax.tar.xz': 'tar --format=pax -cJf - in', 'pax.tar.bz2': 'tar --format=pax -cjf - in', 'info.zip': 'zip -rq - in', 'log.1.gz': 'gzip -c in/1',
      };
      const expected = { in: 'folder', 'in/empty': 'folder', 'in/1': 'one\n', 'in/Tệp 日本': 'Tệp\n', [`in/${'x'.repeat(150)}`]: 'long\n', 'in/zero': '\0'.repeat(3_000_000) };
      for (const [file, command] of Object.entries(made)) {
        const sub = l(`of ${file}`);
        fs.mkdirSync(sub);
        fs.writeFileSync(path.join(sub, file), await make(command));
        warnings = [];
        await extractHere({ connection: c, file: { ...row(file).file, path: `${remote(sub)}/${file}`, isDirectory: false } });
        expect([file, warnings]).toEqual([file, []]);
        const result = tree(path.join(sub, file.replace(/\.(tar\.\w+|tar|tgz|zip|gz)$/, '')));
        expect(result['in/1'] ?? result['log.1']).toBe('one\n');
        if (file !== 'log.1.gz') { expect(sha(Buffer.from(JSON.stringify(Object.entries(result).sort())))).toBe(sha(Buffer.from(JSON.stringify(Object.entries(expected).sort())))); }
      }
      // A damaged block in the middle must not pass for the end of the archive
      for (const [file, command] of [['bad.tar.xz', 'head -c 900000 /dev/urandom > in/r; tar -cJf - in'], ['bad.tar.bz2', 'head -c 2900000 /dev/urandom > in/r; tar -cjf - in']]) {
        const bad = await make(command);
        const middle = Math.floor(bad.length / 2);
        bad.fill(0x55, middle, middle + 50);
        expect([file, await extract(file, bad)]).toEqual([file, expect.stringMatching(/^failed: /)]);
        expect([file, await extract(`cut ${file}`, (await make(command)).subarray(0, -200))]).toEqual([file, expect.stringMatching(/^failed: /)]);
      }

      fs.mkdirSync(l('w', 'leer'), { recursive: true });
      fs.writeFileSync(l('w', 'Tệp 日本'), 'Tệp');
      fs.writeFileSync(l('w', 'y'.repeat(160)), 'long');
      await pack('.zip', 'w.zip', 'w');
      await pack('.tar.gz', 'w.tar.gz', 'w');
      const at = (await linux.exec('mktemp -d')).trim();
      await linux.writeFile(`${at}/w.zip`, fs.readFileSync(l('w.zip')));
      await linux.writeFile(`${at}/w.tar.gz`, fs.readFileSync(l('w.tar.gz')));
      const seen = await linux.exec(`cd ${at}; mkdir z t; (cd z && unzip -q ../w.zip; cat "w/Tệp 日本" w/yyy*; ls -d w/leer); (cd t && tar -xzf ../w.tar.gz; cat "w/Tệp 日本" w/yyy*; ls -d w/leer); gzip -t w.tar.gz; unzip -tq w.zip; rm -rf ${at}`);
      expect(seen).toBe(`${'Tệplongw/leer\n'.repeat(2)}No errors detected in compressed data of w.zip.\n`);
    } finally { await linux.disconnect(); }
  }, 300_000);

  it('Cancel leaves nothing and does not follow a junction', async () => {
    fs.mkdirSync(l('outside', 'deep'), { recursive: true });
    fs.writeFileSync(l('outside', 'deep', 'mine'), 'mine');
    fs.writeFileSync(l('big'), randomBytes(200_000_000));
    whileWorking = (cancel, temp) => { fs.symlinkSync(l('outside'), path.join(temp, 'way'), 'junction'); cancel(); };
    for (const format of ['.zip', '.tar.gz']) {
      expect(await pack(format, `big${format}`, 'big')).toBeUndefined();
      expect(window.setStatusBarMessage).toHaveBeenLastCalledWith('$(circle-slash) Compressing cancelled. No archive was made', 5000);
      expect(fs.readdirSync(dir).sort()).toEqual(['big', 'outside']);
    }
    whileWorking = undefined;
    await pack('.zip', 'big.zip', 'big');
    fs.writeFileSync(l('big.gz'), gzipSync(fs.readFileSync(l('big')), { level: 1 }));
    whileWorking = (cancel, temp) => { fs.symlinkSync(l('outside'), path.join(temp, 'way'), 'junction'); cancel(); };
    for (const name of ['big.zip', 'big.gz']) {
      expect(await extractHere(row(name))).toBeUndefined();
      expect(fs.readdirSync(dir).sort()).toEqual(['big', 'big.gz', 'big.zip', 'outside']);
    }
    expect(tree(l('outside'))).toEqual({ deep: 'folder', 'deep/mine': 'mine' });
  }, 300_000);

  it('a lost connection ends the work, and nothing stays', async () => {
    fs.writeFileSync(l('big'), randomBytes(400_000_000));
    const own = await connectWindows('lost');
    whileWorking = () => (own as any)._client.destroy?.() ?? (own as any)._client.end();
    window.showQuickPick.mockImplementation(async (all: any[]) => all[1]);
    const work = compress([row('big', own)]);
    await expect(work).rejects.toThrow();
    const end = Date.now() + 30_000;
    while (fs.readdirSync(dir).length > 1 && Date.now() < end) { await new Promise((r) => setTimeout(r, 200)); }
    expect(fs.readdirSync(dir)).toEqual(['big']);
    await own.disconnect().catch(() => undefined);
  }, 180_000);

  it('2,000 small files and back, and a file of 300 MB by its checksum', async () => {
    for (let i = 0; i < 2000; i++) {
      if (i % 100 === 0) { fs.mkdirSync(l('many', `d${i / 100}`), { recursive: true }); }
      fs.writeFileSync(l('many', `d${Math.floor(i / 100)}`, `f${i}`), `file ${i}`);
    }
    const big = randomBytes(300_000_000);
    fs.writeFileSync(l('many', 'big'), big);
    const small = (at: string): Record<string, string> => { fs.rmSync(l(at, 'big')); return tree(l(at)); };
    for (const format of ['.zip', '.tar.gz']) {
      await pack(format, `out${format}`, 'many');
      expect(await extract(`out${format}`)).toBe('');
      const made = format === '.zip' ? 'out/many' : 'out (2)/many';
      expect(sha(fs.readFileSync(l(made, 'big')))).toBe(sha(big));
      expect(Object.keys(small(made))).toHaveLength(2020);
    }
    fs.rmSync(l('many', 'big'));
    expect(tree(l('out', 'many'))).toEqual(tree(l('many')));
    expect(tree(l('out (2)', 'many'))).toEqual(tree(l('many')));
    // What GNU tar would read is checked in the Linux test; here the plain bytes
    expect(gunzipSync(fs.readFileSync(l('out.tar.gz'))).length % 512).toBe(0);
  }, 400_000);
});

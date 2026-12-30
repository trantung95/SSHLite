/** Search on a real Windows server. What is expected comes from Node.js reading the same files, not from the script. */
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { SSHConnection } from '../connection/SSHConnection';
import { FilenameIndexService } from '../services/FilenameIndexService';
import { createMockCredential } from '../__mocks__/testHelpers';
import { clearMockConfig, createMockExtensionContext, setMockConfig } from '../__mocks__/vscode';
import { buildWindowsSearch } from '../connection/windowsSearch';
import { SearchPanel } from '../webviews/SearchPanel';
import { connectWindows, describeWindowsServer, newFolder, remote, server } from './windowsServerHelpers';

type Options = NonNullable<Parameters<SSHConnection['searchFiles']>[2]>;
type Skipped = Parameters<NonNullable<Options['onSkipped']>>[0];

/** All files below a folder without following links, by local path. */
function walk(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(folder, e.name);
    return e.isDirectory() ? walk(full) : e.isFile() ? [full] : [];
  });
}

/** "path:line:text" of every matching line, by plain JavaScript. */
function expectedLines(files: string[], test: RegExp, decode: (b: Buffer) => string = (b) => b.toString('utf8')): string[] {
  return files.flatMap((file) => {
    const lines = decode(fs.readFileSync(file)).replace(/^\ufeff/, '').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines.flatMap((l, i) => (test.test(l.replace(/\r$/, '')) ? [`${remote(file)}:${i + 1}:${l.trim()}`] : []));
  }).sort();
}

/** So many times "a" and then something else keep "(a+)+$" busy for some seconds per MB. */
const SLOW_LINE = 8;

describeWindowsServer('Windows server: search', () => {
  let c: SSHConnection;
  beforeAll(async () => { c = await connectWindows(); });
  afterAll(async () => { await c?.disconnect(); });

  const search = async (folder: string | string[], query: string, options: Options = {}) => {
    let skipped: Skipped | undefined;
    const rows = await c.searchFiles(Array.isArray(folder) ? folder.map(remote) : remote(folder), query,
      { nativeTools: 'auto', maxResults: 0, ...options, onSkipped: (s) => { skipped = s; } });
    return { rows, skipped, lines: rows.map((r) => `${r.path}:${r.line}:${r.match}`).sort(), paths: rows.map((r) => r.path).sort() };
  };
  const write = (folder: string, files: Record<string, string | Buffer>) => {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(folder, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    }
  };

  describe('contents', () => {
    let dir: string;
    const text = ['Needle one', 'no match', 'a needle, two', 'needles', 'x_needle', '', 'é Straße 日本 😀 end', 'a.b*c [x] $5', 'tab\there', 'aa bb', 'ab 12', '  indented needle  '];
    beforeAll(() => {
      dir = newFolder('contents');
      write(dir, {
        'crlf.txt': text.join('\r\n') + '\r\n', 'lf.txt': text.join('\n') + '\n', 'open end.txt': text.join('\r\n'),
        'sub/deep/a.ts': 'const needle = 1;\r\n', 'blank.txt': '\r\n\r\nneedle\r\n\r\n', 'empty.txt': '',
      });
    });

    it.each<[string, string, Options, RegExp]>([
      ['a literal in any case', 'needle', {}, /needle/i],
      ['a literal in its own case', 'Needle', { caseSensitive: true }, /Needle/],
      ['a whole word', 'needle', { wholeWord: true }, /(?<![\p{L}\p{N}_])needle(?![\p{L}\p{N}_])/iu],
      ['signs that mean something in an expression', 'a.b*c [x] $5', {}, /a\.b\*c \[x\] \$5/],
      ['letters outside ASCII in any case', 'É STRA', {}, /é stra/i],
      ['Japanese and emoji', '日本 😀', {}, /日本 😀/],
      ['an expression with both ends of the line', '^needles$', { regex: true }, /^needles$/i],
      ['an expression for empty lines', '^$', { regex: true }, /^$/],
      ['classes', '\\bab\\s\\d+$', { regex: true }, /\bab\s\d+$/i],
      ['a negated class', 'a[^z]*two', { regex: true }, /a[^z]*two/i],
      ['named classes', '^[[:alpha:]]+[[:space:]][[:digit:]]{2}$', { regex: true }, /^[a-z]+\s\d{2}$/i],
      ['a back-reference', '^(a)\\1 (.)\\2$', { regex: true }, /^(a)\1 (.)\2$/i],
      ['one character for an emoji', '本 . end', { regex: true }, /本 . end/iu],
      ['one sign for an emoji', '本 \\W end', { regex: true }, /本 \W end/iu],
      ['one character that is no space for an emoji', '本 \\S end', { regex: true }, /本 \S end/iu],
      ['an expression that starts with anything', '.*needle$', { regex: true }, /.*needle$/i],
      ['everything below the folder, written with stars', 'needle', { filePattern: '/**' }, /needle/i],
      ['alternatives as a whole word', 'one|two', { regex: true, wholeWord: true }, /\b(one|two)\b/i],
    ])('finds %s', async (_what, query, options, expected) => {
      const { lines, skipped } = await search(dir, query, options);
      const want = expectedLines(walk(dir), expected);
      expect(want.length).toBeGreaterThan(0);
      expect(lines).toEqual(want);
      expect(skipped).toBeUndefined();
    });

    it('never finds a match that goes over the end of a line', async () => {
      expect((await search(dir, 'one[^z]*match', { regex: true })).rows).toEqual([]);
    });

    it('returns details of the files and no carriage return', async () => {
      const { rows } = await search(dir, 'const needle');
      expect(rows).toEqual([{ path: remote(path.join(dir, 'sub', 'deep', 'a.ts')), line: 1, match: 'const needle = 1;', size: 19, modified: expect.any(Date), permissions: expect.any(String) }]);
    });

    it('stops at the limit', async () => {
      const { lines } = await search(dir, 'needle', { maxResults: 3 });
      expect(lines).toHaveLength(3);
      expect(expectedLines(walk(dir), /needle/i)).toEqual(expect.arrayContaining(lines));
    });

    it('searches a single file, and several start points in one search', async () => {
      const one = path.join(dir, 'crlf.txt');
      expect((await search(one, 'needles')).lines).toEqual(expectedLines([one], /needles/));
      const both = [one, path.join(dir, 'sub')];
      expect((await search(both, 'needle')).lines).toEqual(expectedLines([one, ...walk(both[1])], /needle/i));
    });

    it('searches a list of files that is longer than a command may be', async () => {
      const many = newFolder('many');
      write(many, Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`${(i * 7919 % 100003).toString(36)}-${(i * 104729 % 1000003).toString(36)}-${i}.txt`, `needle ${i}`])));
      expect((await search(walk(many), 'needle')).lines).toEqual(expectedLines(walk(many), /needle/));
    });

    // [Console]::In stopped after the first packets of a long input, more often than not
    it('searches long lists of files, several at the same time', async () => {
      const many = newFolder('list');
      write(many, Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`${(i * 104729 % 1000003).toString(36)}-${(i * 7919 % 100003).toString(36)}-${i}.txt`, `needle ${i}`])));
      const files = walk(many);
      const found = await Promise.all([1, 2, 3].map(() => search(files, 'needle')));
      for (const { lines, skipped } of found) {
        expect(lines).toEqual(expectedLines(files, /needle/));
        expect(skipped).toBeUndefined();
      }
    });

    it('says what is wrong with an expression', async () => {
      await expect(search(dir, '(a', { regex: true })).rejects.toThrow(/^This regular expression cannot be used: Unterminated group/);
      await expect(search(dir, 'a)(b', { regex: true, wholeWord: true })).rejects.toThrow(/^This regular expression cannot be used/);
      await expect(search(dir, 'a(?=b)', { regex: true })).rejects.toThrow(/^This regular expression cannot be used: \(\?=/);
    });

    it('gives up on an expression that would never end, and keeps what it found', async () => {
      const slow = newFolder('slow');
      write(slow, { 'bad.txt': 'a'.repeat(60) + '!\n' });
      await expect(search(slow, '(a+)+$', { regex: true })).rejects.toThrow(/This regular expression takes too long.*bad\.txt/);
      write(slow, { 'good.txt': 'aaa\n' });
      const { lines, skipped } = await search(slow, '(a+)+$', { regex: true });
      expect(lines).toEqual([`${remote(path.join(slow, 'good.txt'))}:1:aaa`]);
      expect(skipped?.failed).toMatch(/too slow.*bad\.txt/);
    });

    it('gives each file the same time, also after one with a very long line', async () => {
      const long = newFolder('long');
      // A part of 1 MB takes some seconds, the whole second file more than the limit of 10
      write(long, { '1.txt': 'x'.repeat(9 << 20), '2.txt': `${'a'.repeat(SLOW_LINE)}!\n`.repeat(Math.ceil((8 << 20) / (SLOW_LINE + 2))) + 'a\n' });
      const { rows, skipped } = await search(long, '(a+)+$', { regex: true });
      expect(rows).toMatchObject([{ path: remote(path.join(long, '2.txt')), match: 'a' }]);
      expect(skipped).toBeUndefined();
    }, 120000);

    it('knows the three forms of sigma as one letter, in contents and in names', async () => {
      const greek = newFolder('greek');
      write(greek, { 'λόγος.txt': 'λόγος\nΛΌΓΟΣ\nλόγοσ\nλόγο\n', 'ΟΔΟΣ.txt': '' });
      for (const [query, regex] of [['λόγος', false], ['ΛΌΓΟΣ', false], ['γο[α-σ]$', true], ['γο[^ς]', true]] as const) {
        expect([query, (await search(greek, query, { regex })).rows.map((r) => r.line)]).toEqual([query, query === 'γο[^ς]' ? [] : [1, 2, 3]]);
      }
      expect((await search(greek, 'λόγος', { caseSensitive: true })).rows.map((r) => r.line)).toEqual([1]);
      expect((await search(greek, 'οδος', { searchContent: false })).paths).toEqual([remote(path.join(greek, 'ΟΔΟΣ.txt'))]);
    });

    it('keeps a range that spans the line break within the line', async () => {
      const tabs = newFolder('tabs');
      write(tabs, { 'a.txt': 'a\nb\na b\na\tb\na-b\n' });
      expect((await search(tabs, 'a[\\t- ]b', { regex: true })).rows.map((r) => r.line)).toEqual([3, 4]);
      expect((await search(tabs, '^[\\t- a]+$', { regex: true })).rows.map((r) => r.line)).toEqual([1]);
    });
  });

  it.each(['.*foo', '[^"]*foo', '\\w+ foo'])('reads large logs with the ordinary expression %s', async (query) => {
    const dir = newFolder('logs');
    const log = `${'2026-01-02 abc def (id 17) '.repeat(37)}\n`.repeat(4200);
    write(dir, { 'a.log': log, 'b.log': log, 'c.log': log, 'd.txt': 'x foo\n', 'e/f.txt': 'x foo\n' });
    const { lines, skipped } = await search(dir, query, { regex: true });
    expect(lines).toEqual(expectedLines([path.join(dir, 'd.txt'), path.join(dir, 'e', 'f.txt')], /foo/));
    expect(skipped).toBeUndefined();
  }, 120000);

  /** Runs a search with a part of its script replaced, for what this computer does not have. */
  const searchWith = async (folder: string, query: string, part: string, other: string) => {
    const real = (c as any)._execChannel.bind(c);
    const spy = jest.spyOn(c as any, '_execChannel').mockImplementation(async (...args) => {
      const stream = await real(...args);
      const end = stream.end.bind(stream);
      stream.end = (input?: string) => {
        if (!input) return end(); // ssh2 itself, when the channel closes
        const script = Buffer.from(input, 'base64').toString('utf8');
        expect(script).toContain(part);
        end(`${Buffer.from(script.replace(part, () => other), 'utf8').toString('base64')}\n`);
      };
      return stream;
    });
    try { return await search(folder, query); } finally { spy.mockRestore(); }
  };

  it('keeps every line and its number when the code page of the server has characters of two bytes', async () => {
    const dir = newFolder('two bytes');
    // 0x83 begins a character in code page 932, where it would take the line break with it
    const japanese = Buffer.concat([Buffer.from('日本ム\nテスト\n'), Buffer.from([0x83, 0x65, 0x0a]), Buffer.from('ア\n'), Buffer.from([0x83, 0x65, 0x20]), Buffer.from('needle\n'), Buffer.from('ソ needle\n')]);
    write(dir, { 'a.txt': japanese });
    const file = remote(path.join(dir, 'a.txt'));
    expect((await searchWith(dir, 'needle', '[Text.Encoding]::Default', '[Text.Encoding]::GetEncoding(932)')).lines).toEqual([`${file}:5:テ needle`, `${file}:6:ソ needle`]);
  });

  it('keeps a line that has the replacement character itself', async () => {
    const dir = newFolder('replacement');
    write(dir, { 'utf8.txt': 'café needle \ufffd end\n', 'utf16.txt': Buffer.from('\ufeffcafé needle \ufffd end\n', 'utf16le') });
    expect((await search(dir, 'café needle')).rows.map((r) => r.match)).toEqual(Array(2).fill('café needle \ufffd end'));
  });

  it('says that it did not search a drive that is mounted in a folder', async () => {
    const dir = newFolder('mounted');
    write(dir, { 'a.txt': 'needle\n', 'target/b.txt': 'needle\n' });
    for (const name of ['drive', 'junction']) fs.symlinkSync(path.join(dir, 'target'), path.join(dir, name), 'junction');
    const { rows, skipped } = await searchWith(dir, 'needle', '& "$env:windir\\System32\\mountvol.exe"', `'   ${dir}\\drive\\'`);
    expect(rows).toHaveLength(2);
    expect(skipped?.unreadable).toEqual([`${remote(dir)}/drive`]);
  });

  it('reads UTF-8, UTF-16 and the code page of the server, and leaves out binary files', async () => {
    const dir = newFolder('encodings');
    const line = 'first\r\nsecond é needle\r\n';
    write(dir, {
      'utf8.txt': line, 'utf8-bom.txt': '\ufeff' + line,
      'utf16le.txt': Buffer.from('\ufeff' + line, 'utf16le'), 'utf16be.txt': Buffer.from('\ufeff' + line, 'utf16le').swap16(),
      'ansi.txt': Buffer.from(line, 'latin1'), 'mixed.txt': Buffer.concat([Buffer.from(line), Buffer.from(line, 'latin1')]),
      'binary.bin': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(line)]),
    });
    const names = ['ansi.txt', 'mixed.txt', 'utf16be.txt', 'utf16le.txt', 'utf8-bom.txt', 'utf8.txt'];
    const want = [...names.map((n) => `${n}:2`), 'mixed.txt:4'].sort();
    for (const query of ['needle', 'é needle']) {
      const { rows } = await search(dir, query);
      expect(rows.map((r) => `${path.posix.basename(r.path)}:${r.line}`).sort()).toEqual(want);
      expect(new Set(rows.map((r) => r.match))).toEqual(new Set(['second é needle']));
    }
    expect((await search(dir, '^first', { regex: true })).rows).toHaveLength(7);
  });

  it('reads files larger than one part, and very long lines', async () => {
    const dir = newFolder('large');
    const filler = 'x'.repeat(99);
    const lines = Array.from({ length: 200000 }, (_, i) => (i % 40000 === 39999 ? `needle ${i} é` : filler));
    write(dir, { 'big.log': lines.join('\r\n'), 'one line.json': 'y'.repeat(20_000_000) + 'needle\nneedle 2' });
    const { rows } = await search(dir, 'needle');
    expect(rows.map((r) => [path.posix.basename(r.path), r.line, r.match!.length])).toEqual([
      ...[39999, 79999, 119999, 159999, 199999].map((i) => ['big.log', i + 1, `needle ${i} é`.length]),
      ['one line.json', 1, 500], ['one line.json', 2, 8], // the text around the match
    ]);
    expect(rows[5].match).toContain('needle');
  });

  describe('files and folders', () => {
    let dir: string;
    const odd = ["it's", 'a & b', '100% %OS%', 'x^y', '[abc]', '$(1+1) $env', 'back`tick', 'c, d', 'é', '日本', '😀 smile', ' leading', 'semi;colon', '{a,b}'];
    beforeAll(() => {
      dir = newFolder('names');
      write(dir, Object.fromEntries(odd.flatMap((n) => [[`${n}.txt`, 'needle'], [`${n} folder/in ${n}.md`, 'needle']])));
      write(dir, {
        'src/a.ts': 'needle', 'src/b.js': 'needle', 'src/lib/c.ts': 'needle', 'lib/c.ts': 'needle', 'node_modules/m/index.ts': 'needle',
        'src/node_modules/n.ts': 'needle', '.git/config': 'needle', '.env': 'needle', 'hidden.txt': 'needle', 'system folder/s.txt': 'needle',
      });
      execFileSync('attrib', ['+h', '+s', path.join(dir, 'hidden.txt')], { windowsHide: true });
      execFileSync('attrib', ['+h', '+s', path.join(dir, 'system folder')], { windowsHide: true });
    });

    const local = (keep: (relative: string) => boolean) =>
      walk(dir).filter((f) => keep(path.relative(dir, f).replace(/\\/g, '/'))).map(remote).sort();

    it('searches every name, hidden and system files too', async () => {
      const { paths, skipped } = await search(dir, 'needle');
      expect(paths).toEqual(local(() => true));
      expect(skipped).toBeUndefined();
    });

    it.each<[string, string, string, (r: string) => boolean]>([
      ['*.ts', '', '', (r) => r.endsWith('.ts')],
      ['*.{ts,js}, *.md', 'node_modules', '', (r) => /\.(ts|js|md)$/.test(r) && !/node_modules/.test(r)],
      ['src/**', '**/node_modules', '', (r) => r.startsWith('src/') && !/node_modules/.test(r)],
      ['', '/lib, .git, *.txt', '', (r) => !/^lib\/|^\.git\/|\.txt$/.test(r)],
      ['?.ts', 'src/lib/', '', (r) => /(^|\/).\.ts$/.test(r) && !r.startsWith('src/lib/')],
      ['[abc].ts', 'node_modules', '', (r) => /(^|\/)[abc]\.ts$/.test(r) && !/node_modules/.test(r)],
      ['?.txt', '', '', (r) => /(^|\/).\.txt$/u.test(r)],
      ['*.ts', '', 'src', (r) => /^src\/.*\.ts$/.test(r)],
    ])('applies include "%s" and exclude "%s" below "%s"', async (filePattern, excludePattern, below, keep) => {
      const options = { filePattern, excludePattern };
      const want = local(keep);
      expect(want.length).toBeGreaterThan(0);
      expect((await search(path.join(dir, below), 'needle', options)).paths).toEqual(want);
      expect((await search(path.join(dir, below), '', { ...options, searchContent: false })).paths).toEqual(want);
    });

    it('searches a start folder whose own name is excluded, and patterns that start further up', async () => {
      const start = path.join(dir, 'src', 'node_modules');
      expect((await search(start, 'needle', { excludePattern: 'node_modules' })).paths).toEqual([remote(path.join(start, 'n.ts'))]);
      expect((await search(path.join(dir, 'src'), 'needle', { filePattern: '/src/*.ts', patternRoot: remote(dir) })).paths)
        .toEqual([remote(path.join(dir, 'src', 'a.ts'))]);
    });

    it.each(odd)('finds the name %s', async (name) => {
      const { paths } = await search(dir, name, { searchContent: false, caseSensitive: true });
      expect(paths).toEqual(local((r) => r.slice(r.lastIndexOf('/') + 1).includes(name)));
    });

    it('finds names in any case, with wildcards, and folders when asked', async () => {
      const names = async (query: string, options: Options = {}) => (await search(dir, query, { searchContent: false, ...options })).paths;
      expect(await names('É')).toEqual(local((r) => /é[^/]*$/i.test(r)));
      expect(await names('?.TS')).toEqual(local((r) => /.\.ts[^/]*$/i.test(r)));
      expect(await names('i*x')).toEqual(local((r) => /i[^/]*x[^/]*$/.test(r)));
      expect(await names('A.TS', { caseSensitive: true })).toEqual([]);
      expect(await names('a*', { wholeName: true })).toEqual(local((r) => /(^|\/)a[^/]*$/i.test(r)));
      expect(await names('?.TS', { wholeName: true })).toEqual(local((r) => /(^|\/)[^/]\.ts$/iu.test(r)));
      const libs = ['lib', 'src/lib'].map((f) => remote(path.join(dir, f))).sort();
      expect(await names('lib', { findType: 'd' })).toEqual(libs);
      expect(await names('lib', { findType: 'both' })).toEqual(libs);
      expect(await names('a', { maxResults: 2 })).toHaveLength(2);
    });

    it('indexes the names of a folder', async () => {
      const index = FilenameIndexService.getInstance();
      const context = createMockExtensionContext() as any;
      const state = new Map<string, unknown>();
      context.globalState = { get: (key: string, or: unknown) => state.get(key) ?? or, update: async (key: string, value: unknown) => { state.set(key, value); } };
      context.globalStorageUri = { fsPath: newFolder('storage') };
      index.initialize(context);
      const all = local(() => true);
      await expect(index.buildIndex(c, remote(dir))).resolves.toMatchObject({ count: all.length });
      expect((await index.search(c, remote(dir), 'C.TS', false, 0, 'src/**', ''))?.results.map((r) => r.path)).toEqual([remote(path.join(dir, 'src', 'lib', 'c.ts'))]);
      await expect(c.searchIndexed(remote(dir), 'x')).resolves.toBeNull();
    });
  });

  it('does not follow junctions, but starts in one', async () => {
    const dir = newFolder('links');
    write(dir, { 'real/a.txt': 'needle' });
    fs.symlinkSync(dir, path.join(dir, 'real', 'loop'), 'junction');
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'jump'), 'junction');
    expect((await search(dir, 'needle')).paths).toEqual([remote(path.join(dir, 'real', 'a.txt'))]);
    expect((await search(path.join(dir, 'jump'), 'needle')).paths).toEqual([remote(path.join(dir, 'jump', 'a.txt'))]);
    expect((await search(dir, 'loop', { searchContent: false, findType: 'd' })).paths).toEqual([remote(path.join(dir, 'real', 'loop'))]);
  });

  it('takes the name of a file that starts with an accent or an invisible character as it is', async () => {
    const dir = newFolder('marks');
    write(dir, { 'needle/\u0301abc': '', 'needle/\u200fabc': '', 'needle/\u200f': '', 'other/\u0301needle': '', '\u0301first': '' });
    const names = async (query: string, wholeName = false): Promise<string[]> => (await search(dir, query, { searchContent: false, findType: 'both', wholeName })).paths;
    const at = (...files: string[]): string[] => files.map((f) => remote(path.join(dir, f))).sort();
    expect(await names('needle')).toEqual(at('needle', 'other/\u0301needle'));
    expect(await names('abc')).toEqual(at('needle/\u0301abc', 'needle/\u200fabc'));
    expect(await names('?abc', true)).toEqual(at('needle/\u0301abc', 'needle/\u200fabc'));
    expect(await names('?first', true)).toEqual(at('\u0301first'));
  });

  it('searches paths longer than 260 characters', async () => {
    const dir = newFolder('long');
    const deep = path.join(dir, ...Array.from({ length: 6 }, (_, i) => `${i}`.repeat(60)));
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'far.txt'), 'needle');
    const want = [remote(path.join(deep, 'far.txt'))];
    expect(want[0].length).toBeGreaterThan(400);
    expect((await search(dir, 'needle')).paths).toEqual(want);
    expect((await search(deep, 'far', { searchContent: false })).paths).toEqual(want);
  });

  it('names what it could not read: a closed folder, a locked file, folders that do not exist', async () => {
    const dir = newFolder('closed');
    write(dir, { 'open.txt': 'needle', 'closed/in.txt': 'needle', 'locked.txt': 'needle', 'written.log': 'needle' });
    const closed = path.join(dir, 'closed');
    const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    execFileSync('icacls', [closed, '/deny', `${user}:(RD)`], { stdio: 'ignore', windowsHide: true });
    // One handle that nobody may share, and one of a program that is still writing
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
      `$a=[IO.File]::Open('${path.join(dir, 'locked.txt')}','Open','Read','None');$b=[IO.File]::Open('${path.join(dir, 'written.log')}','Open','Write','Read');'held';[void][Console]::In.ReadLine()`], { windowsHide: true });
    try {
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      const { paths, skipped } = await search([dir, path.join(dir, 'nope'), path.join(dir, 'no', 'pe')], 'needle');
      expect(paths).toEqual(['open.txt', 'written.log'].map((n) => remote(path.join(dir, n))));
      expect(skipped).toEqual({
        missing: [path.join(dir, 'nope'), path.join(dir, 'no', 'pe')].map(remote),
        unreadable: expect.arrayContaining([remote(closed), remote(path.join(dir, 'locked.txt'))]),
      });
      expect(skipped!.unreadable).toHaveLength(2);
      expect((await search(dir, 'needle', { excludePattern: 'closed, locked.*' })).skipped).toBeUndefined();
    } finally {
      const ended = new Promise((resolve) => holder.once('exit', resolve));
      holder.stdin.end('\n');
      await ended;
      execFileSync('icacls', [closed, '/remove:d', user], { stdio: 'ignore', windowsHide: true });
    }
    const onSkipped = jest.fn();
    await expect(c.searchFiles('/Windows', 'x', { onSkipped })).resolves.toEqual([]);
    expect(onSkipped.mock.calls).toEqual([[expect.objectContaining({ missing: ['/Windows'] })]]);
  });

  describe('leaves no process on the server', () => {
    let dir: string;
    let mine: SSHConnection;
    let run: jest.SpyInstance;
    beforeAll(() => {
      dir = newFolder('cancel');
      // Keeps the script busy for 10 seconds a file without a line of output
      write(dir, { 'a.txt': 'a'.repeat(60) + '!\n', 'b.txt': 'a'.repeat(60) + '!\n' });
    });
    beforeEach(async () => {
      mine = await connectWindows('Leaves no process');
      run = jest.spyOn(mine as any, '_execChannel');
    });
    afterEach(async () => { await mine.disconnect(); });

    /** Process numbers with the command line of a search. Another search at the same time has the same one. */
    const running = (command: string) => execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'"|?{$_.CommandLine -and $_.CommandLine.Contains('${command.slice(-1500)}') -and $_.ProcessId -ne $PID}|%{$_.ProcessId}`], { encoding: 'utf8', windowsHide: true }).split(/\s+/).filter(Boolean);
    const stillRunning = (command: string, before: string[]) => running(command).filter((id) => before.includes(id));
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const slowSearch = (signal?: AbortSignal) => mine.searchFiles(remote(dir), '(a+)+$', { regex: true, signal, maxResults: 0 });
    const command = () => run.mock.calls[0][0] as string;

    it('when the search is cancelled', async () => {
      const abort = new AbortController();
      const pending = slowSearch(abort.signal);
      await wait(3000);
      const before = running(command());
      expect(before).not.toEqual([]);
      const t0 = Date.now();
      abort.abort();
      expect(await pending).toEqual([]);
      expect(Date.now() - t0).toBeLessThan(500);
      await wait(1000);
      expect(stillRunning(command(), before)).toEqual([]);
    });

    it('when the connection drops in the middle', async () => {
      const pending = slowSearch().then(() => 'an answer', () => 'an error');
      await wait(3000);
      const before = running(command());
      expect(before).not.toEqual([]);
      (mine as any)._client._sock.destroy();
      expect(await pending).toBe('an error');
      await wait(1000);
      expect(stillRunning(command(), before)).toEqual([]);
    });

    it('when the script never arrives', async () => {
      const { command: searchCommand } = buildWindowsSearch(
        { searchPaths: [], pattern: 'x', searchContent: true, caseSensitive: false, regex: false, wholeWord: false, filePattern: '', excludePattern: '', maxResults: 0, findType: 'f' }, [remote(dir)], 'x', 6);
      const stream = await (mine as any)._execChannel(searchCommand);
      const closed = new Promise((resolve) => stream.on('close', () => resolve('closed')));
      stream.resume();
      stream.stderr.resume();
      await wait(3000);
      const before = running(searchCommand);
      expect(before).not.toEqual([]);
      expect(await Promise.race([closed, wait(40000)])).toBe('closed');
      expect(stillRunning(searchCommand, before)).toEqual([]);
    }, 90000);
  });

  it('searches all drives, and one drive', async () => {
    // Few results or cancelled early: this is a real computer. Names must not show up in a report.
    const all = await c.searchFiles('/', '', { searchContent: false, findType: 'd', maxResults: 5 });
    expect(all).toHaveLength(5);
    expect(all.every((r) => /^\/[A-Z]:/.test(r.path) && !r.path.includes('//'))).toBe(true);
    const windows = await c.searchFiles('/C:', 'Windows', { searchContent: false, caseSensitive: true, findType: 'd', maxResults: 1 });
    expect(/^\/C:\/[^/]*Windows/.test(windows[0].path)).toBe(true);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 2500);
    expect(await c.searchFiles('/', 'x', { signal: abort.signal, maxResults: 0 })).toEqual([]);
  });

  it('lists the folders of one level', async () => {
    const dir = newFolder('level');
    write(dir, { 'b/x': '', 'a b/c/y': '', 'f': '' });
    expect(await c.listDirectories(remote(dir))).toEqual(['a b', 'b'].map((n) => remote(path.join(dir, n))));
  });

  describe('from the search panel', () => {
    let dir: string;
    let panel: SearchPanel;
    let messages: any[];
    beforeAll(() => {
      dir = newFolder('panel');
      write(dir, { 'a.txt': 'needle\r\n', 'sub/b.txt': 'a\r\nneedle\r\n', 'node_modules/c.txt': 'needle' });
    });
    beforeEach(() => {
      setMockConfig('sshLite.searchParallelProcesses', 5);
      (SearchPanel as any).instance = undefined;
      panel = SearchPanel.getInstance();
      messages = [];
      (panel as any).panel = { webview: { postMessage: (m: any) => { messages.push(m); } }, reveal: jest.fn() };
    });
    afterEach(() => { panel.cancelSearch(); clearMockConfig(); });

    const run = async (searchPath: string, find = false, useIndex = false) => {
      panel.setServerList([{ id: c.id, hostConfig: c.host, credential: createMockCredential(), connected: true, checked: true, disabled: false, searchPaths: [{ path: searchPath }] } as any]);
      panel.setConnectionResolver(() => c as any);
      await (panel as any).performSearch(find ? 'B.TXT' : 'needle', '', '', false, false, find, false, useIndex);
      const batches = messages.filter((m) => m.type === 'searchBatch');
      expect(batches.pop()).toMatchObject({ done: true, completedCount: 1, totalCount: 1 });
      return messages.filter((m) => m.type === 'searchBatch').flatMap((m) => m.results.map((r: any) => `${r.path}:${r.line ?? ''}`)).sort();
    };

    it.each<[string, (p: string) => string]>([
      ['C:\\x', (p) => p], ['C:\\x\\', (p) => `${p}\\`], ['C:/x', (p) => p.replace(/\\/g, '/')], ['/C:/x', remote], ['"C:\\x"', (p) => `"${p}"`],
    ])('takes a folder written as %s', async (_form, write_) => {
      expect(await run(write_(dir))).toEqual([`${remote(path.join(dir, 'a.txt'))}:1`, `${remote(path.join(dir, 'sub', 'b.txt'))}:2`]);
      expect(messages.filter((m) => m.type === 'searchNotice')).toEqual([]);
    });

    it('finds files by name, also when an index is asked for', async () => {
      expect(await run(dir, true)).toEqual([`${remote(path.join(dir, 'sub', 'b.txt'))}:`]);
      messages.length = 0;
      expect(await run(dir, true, true)).toEqual([`${remote(path.join(dir, 'sub', 'b.txt'))}:`]);
    });

    it('says when the folder does not exist', async () => {
      expect(await run(`${dir}\\nope`)).toEqual([]);
      expect(messages.find((m) => m.type === 'searchNotice').notices[0]).toContain(`folder not found: ${remote(dir)}/nope`);
    });
  });

  it('leaves nothing in the folder for temporary files', async () => {
    await search(newFolder('temporary'), 'x');
    expect(fs.readdirSync(path.join(server!.dir, 'temp')).filter((n) => !/^__PSScriptPolicyTest/.test(n))).toEqual([]);
  });
});

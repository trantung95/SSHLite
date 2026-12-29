import { EventEmitter } from 'events';
import { createPathFilter } from './searchCommandBuilder';
import { buildWindowsSearch, roughPathRegex, searchWindowsServer, toDotNetRegex, type WindowsSearchOptions } from './windowsSearch';

const OPTIONS: WindowsSearchOptions = {
  searchPaths: ['/C:/x'], pattern: 'needle', searchContent: true, caseSensitive: false, regex: false, wholeWord: false,
  filePattern: '*', excludePattern: '', maxResults: 0, findType: 'f',
};

/** A channel that answers with the given output once the script was written to it. */
function server(output: string | Buffer[], close: [number?, string?] = [0], stderr = '') {
  const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), signal: jest.fn(), close: jest.fn(), end: jest.fn() });
  stream.end.mockImplementation(() => setImmediate(() => {
    // The script writes empty lines there while it runs
    stream.stderr.emit('data', Buffer.from(`\n\n${stderr}\n`));
    for (const part of Array.isArray(output) ? output : [Buffer.from(output)]) stream.emit('data', part);
    if (close.length > 0) stream.emit('close', ...close);
  }));
  const exec = jest.fn(async () => stream as any);
  return { stream, exec, run: (o: Partial<WindowsSearchOptions> = {}) => searchWindowsServer(exec, { ...OPTIONS, ...o }) };
}
const START = 'SSHLITE_OUTPUT_START\n';

describe('roughPathRegex', () => {
  const paths = ['a.ts', 'A.TS', 'src/a.ts', 'src/lib/a.ts', 'lib/src/x', 'src', 'x/src/a.ts', 'a,b', 'a(b).js', 'node_modules/a.ts', '😀.txt', 'é.txt',
    'x.y.log', 'xaylog', 'a b.md', '[a].ts', '{x}', 'src/{x}', '$x^', '.env', 'a/b/c/d.js', 'a/d.js', 'src1/x/file'];
  const patterns = ['*', '*.ts', '*.{ts,js}', '?.txt', '??.txt', 'src', 'src/', '/src', './src/a.ts', 'src/**', 'src/**/a.ts', '**/src', '**/src/*', 'a/**/d.js',
    '**', '/**', './**', '*.y.log', 'a(b).js', '$x^', '[a].ts', '[!a]*', 'a\\ b.md', '{x}', '{src,a}/**', '{a, b}*', 'a{b', '*.ts, src, *.md', ' , ', '', '{*,x}*/a.ts', 'src/a.ts/',
    './', '.', '/', './*', 'a/*', '**/*', 'src**', 'a**', '.**', '/w/app/', '/w/app/*', '/w/app/src/', '/w/app'];

  it.each(patterns)('never leaves out what "%s" includes, and never cuts off what it keeps', (pattern) => {
    const include = new RegExp(roughPathRegex(pattern, 'include', ['/w/app']));
    const rough = roughPathRegex(pattern, 'exclude', ['/w/app']);
    for (const p of paths) {
      if (createPathFilter(pattern, '', '/w/app').includes(p)) expect([p, include.test(`/${p}`)]).toEqual([p, true]);
      if (rough && !createPathFilter('', pattern, '/w/app').excludes(p)) expect([p, new RegExp(rough).test(`/${p}`)]).toEqual([p, false]);
    }
  });

  it('is exact for the usual patterns, so nothing is read in vain', () => {
    for (const pattern of ['*.ts', '*.{ts,js}', 'src', '/src', 'src/**', 'a/**/d.js', '**/src/*', '.git,node_modules,*.log']) {
      const regex = new RegExp(roughPathRegex(pattern, 'exclude'));
      expect(paths.filter((p) => regex.test(`/${p}`))).toEqual(paths.filter((p) => createPathFilter('', pattern).excludes(p)));
    }
  });
});

describe('toDotNetRegex', () => {
  it.each([
    ['a.b*c [x] $5', false, 'a\\.b\\*c \\[x\\] \\$5'],
    ['\\bfoo\\d+$', true, '\\bfoo[0-9]+$'],
    ['\\<a\\>', true, '\\b(?=\\w)a\\b(?<=\\w)'],
    ['a.*b', true, 'a.*b'],
    ['(a)\\11', true, '(a)(?:\\1)1'],
    ['[[:digit:]_]', true, '[0-9_]'],
    ['[a]b\\]', true, '[a]b\\]'],
    ['😀+', true, '(?:😀)+'],
    ['[😀x]', true, '(?:😀|[x])'],
  ])('writes %s as .NET reads it', (pattern, regex, expected) => {
    expect(toDotNetRegex(pattern, regex)).toBe(expected);
  });

  it('never matches a line break', () => {
    for (const p of ['[^a]', '\\W', '\\D', '\\s', '\\S', '.', '[[:space:]]', '[^😀a]', '[^[:alpha:]]']) {
      expect([p, new RegExp(toDotNetRegex(p, true), 'u').test('\n')]).toEqual([p, false]);
    }
    // .NET's way to take a character out of a range; JavaScript cannot run it
    expect(toDotNetRegex('x[\\t- ]+', true)).toMatch(/^x\[.*-\[\\n\]\]\+$/);
    expect(toDotNetRegex('[\\t- a]+', true)).toMatch(/a-\[\\n\]\]\+$/);
    expect(() => toDotNetRegex('[z-a]', true)).toThrow(/^Range out of order/);
    expect(toDotNetRegex('[a-z\\t]', true)).not.toContain('\\n');
  });

  it('finds the same lines when a search starts at the start of a run only', () => {
    const lines = ['', 'foo', 'x foo', 'a b foo', 'a"b foo', '"foo"', 'xfoo bar', '12 foo', 'a12 foo', '😀 foo', 'a😀b', 'a b', 'bar', 'fo', '  foo', 'x|foo'];
    for (const p of ['.*foo', '.+foo$', '[^"]*foo', '[^"]+ foo', '\\w+ foo', '\\d+ foo', '\\W+foo', '\\S+ foo', '\\s*foo', '.*?foo', '.*foo|bar', 'bar|[a-z]* foo', '(.*)foo', '.*',
      '[a|]*foo', '(a|b).*foo|\\w+$', 'a\\Wb', 'a\\Sb', 'a\\S+b', 'a[^z]b', '^.\\W+foo', '.*\\bfoo']) {
      for (const word of [false, true]) {
        // The rule of VS Code: only an end that is a letter, digit or _ must be at the edge of a word
        const edge = (c: string) => (word && /\w/.test(c) ? '\\b' : '');
        const plain = new RegExp(edge(p[0]) + p + edge(p[p.length - 1]), 'u');
        const ours = new RegExp(toDotNetRegex(p, true, word).replace(/\\p\{Z\}/g, ' ')); // JavaScript has no \\p without the flag "u"
        expect([p, word, lines.filter((l) => ours.test(l))]).toEqual([p, word, lines.filter((l) => plain.test(l))]);
      }
    }
    expect(toDotNetRegex('.*foo', true)).toBe('^.*foo');
    expect(toDotNetRegex('[^"]*foo', true)).toBe('(?<![^"\\n])[^"\\n]*foo');
  });

  it('refuses what is not whole, also when the whole word would make it so', () => {
    for (const p of ['(a', 'a)(b', '[a', '*a', 'a\\']) expect(() => toDotNetRegex(p, true, true)).toThrow();
    expect(() => toDotNetRegex('[😀-😂]', true)).toThrow(/range of emoji/);
  });
});

describe('searchWindowsServer', () => {
  it('sends names and patterns as data, however long they are, in a command that has none of them', () => {
    const starts = Array.from({ length: 2000 }, (_, i) => `/C:/it's $(x) ${i}`);
    const { command, input } = buildWindowsSearch(OPTIONS, starts, "a'b\u2019$x");
    expect(command.length).toBeLessThan(8000);
    const script = Buffer.from(input, 'base64').toString('utf8');
    expect(script).toContain("'/C:/it''s $(x) 1999'");
    expect(script).toContain("$find='a''b\u2019\u2019$x'");
    expect(input).toMatch(/^[\w+/=]+\n$/);
    // Stops in the middle of a long input
    expect(Buffer.from(command.split(' ').pop()!, 'base64').toString('utf16le')).not.toContain('[Console]::In.');
  });

  it.each([['config*', '/config.json', '/my-config.json'], ['?.ts', '/a.ts', '/ab.ts'], ['*.js', '/a.js', '/a.json']])('%s as a whole name', async (pattern, fits, other) => {
    const { run, stream } = server(`${START}E\n`);
    await run({ pattern, searchContent: false, wholeName: true });
    const script = Buffer.from(stream.end.mock.calls[0][0], 'base64').toString('utf8');
    const find = new RegExp(/\$find='(.*?)'/.exec(script)![1], 'i'); // the script compares it with "/" and the name
    expect([find.test(fits), find.test(other)]).toEqual([true, false]);
  });

  it('reads the rows, also when the output comes in pieces', async () => {
    const all = Buffer.from(`profile text ${START}S/C:/x\nP/C:/x/é.txt\nM3: a: é needle\r\nM12:needle\nE\n`);
    const { run } = server([...all].map((b) => Buffer.from([b])));
    expect(await run()).toEqual({
      rows: [{ path: '/C:/x/é.txt', line: 3, match: 'a: é needle' }, { path: '/C:/x/é.txt', line: 12, match: 'needle' }],
      missing: [], unreadable: [], failed: '', aborted: false,
    });
  });

  it('applies the patterns itself and leaves out what they exclude from the notes', async () => {
    const { run } = server(`${START}S/C:/x\nP/C:/x/[a]/b.ts\nM1:n\nP/C:/x/c.ts\nM1:n\nD/C:/x/[a]\nD/C:/x/d\nE\n`);
    expect(await run({ excludePattern: '\\[a\\]' })).toMatchObject({ rows: [{ path: '/C:/x/c.ts' }], unreadable: ['/C:/x/d'] });
  });

  it('tells of every row when it arrives', async () => {
    const { stream, run } = server(`${START}S/C:/x\nP/C:/x/a\nM1:n\n`, []);
    const onRow = jest.fn();
    const search = run({ onRow });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onRow.mock.calls).toEqual([[{ path: '/C:/x/a', line: 1, match: 'n' }]]);
    stream.emit('data', Buffer.from('E\n'));
    stream.emit('close', 0);
    expect((await search).rows).toHaveLength(1);
  });

  it('ends the script when the limit is reached', async () => {
    const { run, stream } = server(`${START}S/C:/x\nP/C:/x/a\nM1:n\nM2:n\nM3:n\n`, []);
    expect((await run({ maxResults: 2 })).rows).toHaveLength(2);
    expect(stream.signal).toHaveBeenCalledWith('TERM');
    expect(stream.close).toHaveBeenCalled();
  });

  it('ends the script when the search is cancelled, before and after it began', async () => {
    for (const early of [true, false]) {
      const { run, stream } = server(START, []);
      const abort = new AbortController();
      if (early) abort.abort();
      else setTimeout(() => abort.abort(), 20);
      expect(await run({ signal: abort.signal })).toMatchObject({ aborted: true, rows: [] });
      expect(stream.signal).toHaveBeenCalledWith('TERM');
      expect(stream.end).toHaveBeenCalledTimes(early ? 0 : 1);
    }
  });

  it('never passes a search that ended early for a whole one', async () => {
    const some = `${START}S/C:/x\nP/C:/x/a\nM1:n\n`;
    expect(await server(some, [1], 'Out of memory\r\n').run()).toMatchObject({ rows: [{ line: 1 }], failed: 'Out of memory' });
    expect(await server(some, [undefined, 'KILL']).run()).toMatchObject({ failed: expect.stringContaining('KILL') });
    await expect(server(START, [1], 'Out of memory').run()).rejects.toThrow('Search failed: Out of memory');
    await expect(server('', [1], "'powershell.exe' is not recognized").run()).rejects.toThrow(/Search failed: 'powershell.exe'/);
  });

  it('gives up after three files that an expression is too slow for', async () => {
    const { run, stream } = server(`${START}S/C:/x\nP/C:/x/a\nM1:n\nT/C:/x/1\nT/C:/x/2\nT/C:/x/3\n`, []);
    stream.close.mockImplementation(() => stream.emit('close'));
    expect(await run({ regex: true })).toMatchObject({ rows: [{ line: 1 }], failed: expect.stringMatching(/too slow.*\/C:\/x\/1/) });
    expect(stream.signal).toHaveBeenCalledWith('TERM');
  });

  it('does not blame the files when it gave up without a match', async () => {
    const { run, stream } = server(`${START}S/C:/x\nT/C:/x/1\nT/C:/x/2\nT/C:/x/3\n`, []);
    stream.close.mockImplementation(() => stream.emit('close'));
    await expect(run({ regex: true })).rejects.toThrow(/takes too long, for example in \/C:\/x\/1.*results can be missing/);
  });

  it('knows without asking that a path without a drive is not there', async () => {
    const { run, exec } = server('');
    expect(await run({ searchPaths: ['/etc', '//server/share'] })).toMatchObject({ rows: [], missing: ['/etc', '//server/share'] });
    expect(exec).not.toHaveBeenCalled();
  });
});

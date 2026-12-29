// Unit tests for the pure remote-search command builders. No ssh2/vscode — these
// are deterministic string transforms, so every flag combination, escaping rule,
// and the strategy-selection matrix can be asserted directly.

import {
  RemoteSearchTools,
  LEGACY_TOOLS,
  escapeForSingleQuotes,
  validateMaxResults,
  shouldUseCLocale,
  shouldFallbackToLegacy,
  buildContentSearchCommand,
  buildFilenameSearchCommand,
  buildLocateCommand,
  buildToolProbeCommand,
  parseToolProbeOutput,
  createPathFilter,
  createNameMatcher,
  translateRegex,
  withWordEdges,
  parseSearchStderr,
  toolsForRoot,
  describeStrategy,
  ContentSearchOpts,
  FilenameSearchOpts,
} from './searchCommandBuilder';

const baseContent: ContentSearchOpts = {
  pattern: 'foo',
  searchPaths: ['/home'],
  caseSensitive: false,
  regex: false,
  wholeWord: false,
  filePattern: '*',
  excludePattern: '',
  maxResults: 2000,
};

const baseFilename: FilenameSearchOpts = {
  pattern: 'foo',
  searchPaths: ['/home'],
  caseSensitive: false,
  excludePattern: '',
  maxResults: 2000,
  findType: 'f',
};

/** Without the choice of the locale, which asks for programs that may not exist. */
const afterPrelude = (command: string) => command.replace(/^.*?&& break; done; /, '');

function toolsWith(partial: Partial<RemoteSearchTools>): RemoteSearchTools {
  return { ...LEGACY_TOOLS, ...partial };
}

describe('escapeForSingleQuotes', () => {
  it('escapes embedded single quotes with the close/escape/reopen idiom', () => {
    expect(escapeForSingleQuotes("it's")).toBe("it'\\''s");
  });
  it('leaves quote-free strings unchanged', () => {
    expect(escapeForSingleQuotes('node_modules')).toBe('node_modules');
  });
});

describe('validateMaxResults', () => {
  it('keeps 0 as unlimited', () => expect(validateMaxResults(0)).toBe(0));
  it('clamps negatives to 1', () => expect(validateMaxResults(-5)).toBe(1));
  it('floors floats', () => expect(validateMaxResults(12.9)).toBe(12));
  it('defaults garbage to 2000', () => expect(validateMaxResults(NaN)).toBe(2000));
});

describe('shouldUseCLocale', () => {
  it('true for case-sensitive ASCII fixed-string', () => {
    expect(shouldUseCLocale('Error', true, false)).toBe(true);
  });
  it('false for regex (locale changes class semantics)', () => {
    expect(shouldUseCLocale('Error', true, true)).toBe(false);
  });
  it('false for non-ASCII query', () => {
    expect(shouldUseCLocale('café', true, false)).toBe(false);
  });
  it('false for case-insensitive with letters (Unicode case-fold loss)', () => {
    expect(shouldUseCLocale('error', false, false)).toBe(false);
  });
  it('true for case-insensitive with no letters', () => {
    expect(shouldUseCLocale('1234', false, false)).toBe(true);
    expect(shouldUseCLocale('===', false, false)).toBe(true);
  });
});

describe('buildContentSearchCommand — legacy grep', () => {
  it('lets find pick the files and grep only read them, with flags every grep knows', () => {
    const { command, tool, isNative } = buildContentSearchCommand(baseContent, LEGACY_TOOLS);
    expect(tool).toBe('grep');
    expect(isNative).toBe(false);
    expect(command).toContain("set -- '/home'; ");
    expect(command).toContain('find -H "$@" ');
    expect(command).toMatch(/else xargs -0 sh -c '.*\[ \$# = 0 \] \|\| grep -nHI -F -i -m 2000 -- '\\''foo'\\'' \/dev\/null "\$@"' sh \| head -2000; fi$/);
    expect(command).not.toMatch(/--include|--exclude|grep -r|-P /);
  });

  it('uses extended regular expressions in regex mode', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, regex: true, pattern: 'fo+|bar' }, LEGACY_TOOLS);
    expect(command).toContain("-E -i -m 2000 -- 'fo+|bar' /dev/null");
  });

  it('whole word: the edges are in the expression, because -w would also ask for an edge beside "("', () => {
    const word = (pattern: string) => buildContentSearchCommand({ ...baseContent, wholeWord: true, pattern }, LEGACY_TOOLS).command;
    expect(word('foo')).toContain("-E -i -m 2000 -- '\\bfoo\\b'");
    expect(word('foo(')).toContain("-E -i -m 2000 -- '\\bfoo\\('");
    expect(word('-(')).toContain("-F -i -m 2000 -- '-('");
    expect(word('foo')).not.toContain(' -w ');
  });

  it('prunes every exclude name, for files and folders', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, excludePattern: '*uat*, node_modules' }, LEGACY_TOOLS);
    expect(command).toContain("\\( -name '*uat*' -o -name 'node_modules' \\) -prune -o");
  });

  it('does not prune the start folder itself when its own name is excluded', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/srv/build'], excludePattern: 'build' }, LEGACY_TOOLS);
    expect(command).toContain("-name 'build' \\) ! -path '/srv/build' -prune -o");
  });

  it('searches linked files, but never walks into linked folders', () => {
    const { command } = buildContentSearchCommand(baseContent, LEGACY_TOOLS);
    expect(command).toContain('-type l -exec sh -c');
    expect(command).toContain('[ -f "$f" ]');
    expect(command).not.toMatch(/find -L|-follow/);
  });

  it('runs grep under LC_ALL=C only for case-sensitive ASCII fixed-string', () => {
    const sensitive = buildContentSearchCommand({ ...baseContent, caseSensitive: true, pattern: 'Error' }, LEGACY_TOOLS);
    expect(sensitive.command).toContain('LC_ALL=C; export LC_ALL; ');
    const insensitive = buildContentSearchCommand({ ...baseContent, pattern: 'error' }, LEGACY_TOOLS);
    expect(insensitive.command).not.toContain('LC_ALL=C; export');
    const word = buildContentSearchCommand({ ...baseContent, caseSensitive: true, wholeWord: true, pattern: 'Error' }, LEGACY_TOOLS);
    expect(word.command).not.toContain('LC_ALL=C; export');
  });

  it('escapes a shell-injection pattern as a literal grep argument', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, pattern: "'; cat /etc/shadow; echo '" }, LEGACY_TOOLS);
    expect(command).toContain("-- ''\\''; cat /etc/shadow; echo '\\''' /dev/null");
  });

  it('0 means no limit at all', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, maxResults: 0 }, LEGACY_TOOLS);
    expect(command).not.toMatch(/head| -m /);
  });
});

describe('buildContentSearchCommand — ripgrep', () => {
  const rgTools = toolsWith({ rg: '/usr/bin/rg' });

  it('uses --no-ignore --hidden for grep parity (the correctness keystone)', () => {
    const { command, tool, isNative } = buildContentSearchCommand(baseContent, rgTools);
    expect(tool).toBe('rg');
    expect(isNative).toBe(true);
    expect(command).toContain('--no-ignore');
    expect(command).toContain('--hidden');
    expect(command).toContain('--no-heading');
    // stderr is captured: for the fallback, and to report folders that could not be read.
    expect(afterPrelude(command)).not.toContain('2>/dev/null');
    // The file list comes from find on every server, so every tool reads the same files.
    expect(command).toContain("set -- '/home'; ");
    expect(command).toContain('find -H "$@" ');
  });

  it('applies include and exclude in find, as for grep', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, filePattern: '*.ts, *.js', excludePattern: 'node_modules' }, rgTools);
    expect(command).toContain("\\( -name '*.ts' -o -path '/home*/*.ts/*' -o -name '*.js' -o -path '/home*/*.js/*' \\)");
    expect(command).toContain("\\( -name 'node_modules' \\) -prune -o");
    expect(command).not.toContain(' -g ');
  });

  it('maps literal text, whole word and case', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, wholeWord: true }, rgTools);
    expect(command).toContain(" -i -m 2000 -- '\\bfoo\\b'");
    expect(command).not.toMatch(/ -[wF] /);
    expect(buildContentSearchCommand(baseContent, rgTools).command).toContain(" -F -i -m 2000 -- 'foo'");
  });

  it('forceLegacy bypasses rg even when present', () => {
    const { tool } = buildContentSearchCommand(baseContent, rgTools, true);
    expect(tool).toBe('grep');
  });

  it('skips rg when marked degraded (rg path cleared)', () => {
    const degraded = toolsWith({ rg: undefined, degraded: ['rg'] });
    const { tool } = buildContentSearchCommand(baseContent, degraded);
    expect(tool).not.toBe('rg');
  });
});

describe('a grep that cannot write a NUL byte after the name', () => {
  it('reads files with ":1" in their name one by one, so that the name and the line number are clear', () => {
    const { command } = buildContentSearchCommand(baseContent, toolsWith({ grepFlavor: 'other', xargsFlavor: 'other', os: 'linux' }));
    expect(command).toContain('in *:[0-9]*) grep -nI -F -i -m 2000 -- ');
    expect(command).toContain('while IFS= read -r l; do printf "%s\\0%s\\n" "$f" "$l"; done');
    const mac = buildContentSearchCommand(baseContent, toolsWith({ grepFlavor: 'other', xargsFlavor: 'other', os: 'darwin' })).command;
    expect(mac).toContain("xargs -0 grep -nHI --null -F -i -m 2000 -- 'foo' /dev/null");
  });
});

describe('buildContentSearchCommand — busybox and multi-core', () => {
  const busybox = toolsWith({ grepFlavor: 'other', xargsFlavor: 'other', nproc: 4 });
  const multi = toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 16 });

  it('busybox: same pipeline with or without filters, no GNU-only option, no variable assignment as program', () => {
    for (const forced of [false, true]) {
      const { command, tool } = buildContentSearchCommand(
        { ...baseContent, caseSensitive: true, filePattern: '*.ts', excludePattern: 'node_modules' }, busybox, forced);
      expect(tool).toBe('grep');
      expect(command).toContain("-name '*.ts'");
      expect(command).toContain("xargs -0 sh -c 'case");
      expect(command).not.toMatch(/xargs [^|]*LC_ALL|--include|--exclude|--null|-Z|-P /);
    }
  });

  it('multi-core GNU: greps in parallel only list files, a single grep prints the rows', () => {
    const { command, tool } = buildContentSearchCommand(baseContent, multi);
    expect(tool).toBe('xargs-grep');
    const stages = command.split(' | ');
    expect(stages.filter((x) => x.includes('-P 8'))).toHaveLength(1); // capped at 8
    // Without --line-buffered their blocks of names cut each other
    const lists = command.match(/grep -l\w* [^|]*/g)!;
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toContain('--line-buffered');
    expect(stages[stages.length - 2]).toMatch(/^xargs -0r -n (\d+) grep -nHaZ/);
    // BusyBox writes 1,024 bytes at a time: names of other processes can come into a longer filler
    const group = Number(/xargs -0r -n (\d+) grep -nHaZ/.exec(command)![1]);
    expect((group - 1) * '/dev/null0'.length).toBeLessThan(1024);
    expect(command).toContain(` ${group - 2}; echo`);
  });

  it('multi-core GNU: small batches, a big file has one of its own, and the rows of the last files do not wait', () => {
    const { command } = buildContentSearchCommand(baseContent, multi);
    expect(command).toContain('xargs -0 -P 8 -n 1000 sh -c ');
    expect(command).toContain('-size +32767'); // 16 MB: smaller ones are read faster than a process starts
    expect(command).toContain('printf "/dev/null\\0%.0s" 0 1 2');
    // Rows of small files are shown before the larger files of their batch are read
    expect(command.indexOf('printf "/dev/null\\0%.0s"')).toBeLessThan(command.indexOf('eval "large $b"'));
    // One process reads everything in turn: nothing to share out
    const single = buildContentSearchCommand(baseContent, { ...multi, nproc: 1 }).command;
    expect(single).not.toMatch(/-size|-n 1000|-P /);
  });

  it('multi-core GNU: names that can come out in parts are marked, and written at once', () => {
    const inParts = (command: string) => /-path '(\?+)\*' [^)]*\) -printf '\/\/%p/.exec(command)?.[1].length;
    const { command } = buildContentSearchCommand(baseContent, multi);
    expect(inParts(command)).toBe(1000); // Alpine writes 1,024 bytes at a time
    expect(inParts(buildContentSearchCommand({ ...baseContent, filePattern: '[!x]*' }, multi).command)).toBe(250); // letters of up to 4 bytes
    expect(command).toContain('dd ibs=1024 obs=4096');
    expect(buildContentSearchCommand(baseContent, { ...multi, nproc: 1 }).command).not.toMatch(/%p|dd ibs/);
  });

  it('GNU: a file in another encoding is text, only files with NUL bytes are skipped', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, regex: true }, multi);
    expect(command).toContain("LC_ALL=C grep -lIZ --line-buffered -- '\\'''\\'' /dev/null");
    expect(command.split(' | ').slice(-2)[0]).toContain('grep -nHa');
  });

  it.each([
    [{ pattern: 'mid50k' }, "-E -i -- '\\''m[iİı]d50[k\u212a]'\\''"],
    [{ pattern: 'a.S', wholeWord: true }, "-E -i -- '\\''a\\.[sſ]'\\''"],
    [{ pattern: 'foo(' }, "-F -i -- '\\''foo('\\''"],
    [{ pattern: 'is', caseSensitive: true, wholeWord: true }, "-F -- '\\''is'\\''"],
  ])('multi-core GNU: %j is read once, byte by byte, with the letters that -i takes for ASCII ones', (query, names) => {
    const { command } = buildContentSearchCommand({ ...baseContent, ...query }, multi);
    const alternatives = names.replace('[iİı]', '(i|İ|ı)').replace('[k\u212a]', '(k|\u212a)').replace('[sſ]', '(s|ſ)');
    expect(command).toContain(`small() { LC_ALL=C grep -lIZ --line-buffered ${alternatives} /dev/null "$@"; }`);
    // Of a larger file the first grep reads the start only
    expect(command).toContain(`large() { { LC_ALL=C grep -lIZ --line-buffered -- '\\'''\\'' /dev/null "$@"; `);
    expect(command).toContain(` | xargs -0r env LC_ALL=C grep -lZ --line-buffered ${alternatives} /dev/null; }`);
  });

  it.each([{ pattern: 'a.c', regex: true }, { pattern: 'é' }])('multi-core GNU: %j needs the locale to find its files', (query) => {
    const { command } = buildContentSearchCommand({ ...baseContent, ...query }, multi);
    expect(command).not.toContain('small()');
  });

  it('multi-core GNU: a very long text stays below the size limit of one argument', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, pattern: 'sik'.repeat(10000) }, multi);
    expect(command.length).toBeLessThan(100000);
  });

  it('unknown grep (native tools off): the server decides, so GNU grep gives the same rows as with auto', () => {
    const { command } = buildContentSearchCommand(baseContent, LEGACY_TOOLS);
    expect(command).toMatch(/if grep --version .*GNU grep.*; then .*grep -nHaZ .*; else .*grep -nHI .*; fi$/);
  });

  it('non-GNU grep: case-insensitive non-ASCII text goes through the regex engine', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, pattern: 'É.x' }, busybox);
    expect(command).toContain("-E -i -m 2000 -- '\\''É\\.x'\\'' /dev/null");
  });
});

describe('buildContentSearchCommand — workers: one command for a whole folder', () => {
  const gnu = toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 16 });

  it('GNU: that many parallel greps, but not more than the server has processors', () => {
    expect(buildContentSearchCommand({ ...baseContent, workers: 5 }, gnu).command).toContain('-P 5 ');
    expect(buildContentSearchCommand({ ...baseContent, workers: 5 }, { ...gnu, nproc: 2 }).command).toContain('-P 2 ');
    const one = buildContentSearchCommand({ ...baseContent, workers: 1 }, gnu);
    expect(one.command).not.toContain('-P ');
    expect(one.command).toContain('grep -nHaZ --line-buffered ');
  });

  it('ripgrep: that many threads, and rows leave the server when they are found', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, workers: 5 }, toolsWith({ rg: '/usr/bin/rg' }));
    expect(command).toContain(' -j 5 --line-buffered ');
    expect(command).not.toContain('head -'); // it would keep them until its buffer is full
    expect(command).toMatch(/--line-buffered -m 2000 -- [^|]*$/);
  });

  it('busybox and BSD: one process, without options that only GNU has', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, workers: 5 }, toolsWith({ grepFlavor: 'other', xargsFlavor: 'other', nproc: 4 }));
    expect(command).not.toMatch(/-P |--line-buffered|xargs -0r/);
    expect(command).toContain('SSHLITE_FILES_READ');
  });

  it('a batch that was ended by a signal ends xargs too, and only the signal is told', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, workers: 2 }, gnu);
    expect(command).toContain('exit 255');
    expect(parseSearchStderr('grep: terminated by signal 9\nxargs: sh: exited with status 255; aborting\n', []).toolError).toBe('terminated by signal 9');
    expect(parseSearchStderr('grep: terminated by signal 13\nxargs: sh: exited with status 255; aborting\n', []).toolError).toBe('');
  });
});

describe('buildFilenameSearchCommand — legacy find -prune', () => {
  it('uses plain find with explicit -iname when no excludes', () => {
    const { command, tool, isNative } = buildFilenameSearchCommand(baseFilename, LEGACY_TOOLS);
    expect(tool).toBe('find');
    expect(isNative).toBe(false);
    expect(command).toContain("set -- '/home'; ");
    expect(command).toContain('find -H "$@" -iname \'*foo*\' ');
    expect(command).toMatch(/ \| head -2000$/);
  });

  it('uses -prune with explicit -print when excludes present', () => {
    const { command } = buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'node_modules, .git' }, LEGACY_TOOLS);
    expect(command).toContain("\\( -name 'node_modules' -o -name '*.git' \\) -prune -o");
    expect(command).toContain('-print');
  });

  it('honors findType both/d', () => {
    expect(buildFilenameSearchCommand({ ...baseFilename, findType: 'd' }, LEGACY_TOOLS).command).toContain('-type d');
    expect(buildFilenameSearchCommand({ ...baseFilename, findType: 'both' }, LEGACY_TOOLS).command).toContain('\\( -type f -o -type d \\)');
  });

  it('uses -name (case-sensitive) when requested', () => {
    const { command } = buildFilenameSearchCommand({ ...baseFilename, caseSensitive: true }, LEGACY_TOOLS);
    expect(command).toContain("-name '*foo*'");
    expect(command).not.toContain('-iname');
  });
});

describe('buildFilenameSearchCommand — names and filters', () => {
  it('takes [ ] and \\ in the query literally; * and ? stay wildcards', () => {
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: 'a[1]\\b*c?' }, LEGACY_TOOLS).command)
      .toContain("-iname '*a\\[1\\]\\\\b*c?*'");
  });

  it('lists linked files, and links to folders when folders are asked for', () => {
    expect(buildFilenameSearchCommand(baseFilename, LEGACY_TOOLS).command).toContain('[ -f "$f" ]');
    expect(buildFilenameSearchCommand({ ...baseFilename, findType: 'd' }, LEGACY_TOOLS).command).toContain('[ -d "$f" ]');
  });

  it('applies the include box to filename search too', () => {
    expect(buildFilenameSearchCommand({ ...baseFilename, filePattern: '*.{ts,js}' }, LEGACY_TOOLS).command)
      .toContain("\\( -name '*.ts' -o -path '/home*/*.ts/*' -o -name '*.js' -o -path '/home*/*.js/*' \\)");
  });

  it('uses find when fd cannot express the filter the same way', () => {
    const fd = toolsWith({ fd: '/usr/bin/fd' });
    expect(buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'node_modules' }, fd).tool).toBe('fd');
    expect(buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'src/**' }, fd).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, filePattern: '*.ts' }, fd).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: 'É' }, fd).tool).toBe('find'); // fd ignores ASCII case only
  });
});

describe('createPathFilter', () => {
  const inc = (g: string, rel: string) => createPathFilter(g, '').includes(rel);
  const exc = (g: string, rel: string) => createPathFilter('', g).excludes(rel);

  it.each([
    ['*.ts', 'a/b.ts', true], ['*.ts', 'a/b.tsx', false],
    ['*.{ts,log}', 'x.log', true], ['*.{ts,log}', 'x.txt', false],
    ['*.ts, *.{js,jsx}', 'a/x.jsx', true], ['', 'anything', true], ['*', 'any/thing', true],
    ['src/**', 'src/a.ts', true], ['src/**', 'pkg/src/deep/a.ts', true], ['src/**', 'mysrc/a.ts', false],
    ['./src/**', 'src/a.ts', true], ['./src/**', 'pkg/src/a.ts', false],
    ['src/', 'src/deep/a.ts', true],
    ['**/x', 'x', true], ['**/x', 'a/b/x', true], ['**/x', 'a/yx', false],
    ['src/*.ts', 'src/a.ts', true], ['src/*.ts', 'src/deep/a.ts', false],
    ['src/**/*.ts', 'src/a.ts', true], ['src/**/*.ts', 'src/x/y/a.ts', true], ['src/**/*.ts', 'src/x/a.js', false],
    ['a+b(1).ts', 'a+b(1).ts', true], ['[ab].ts', 'b.ts', true], ['[!ab].ts', 'b.ts', false],
  ])('include %s against %s is %s', (g, rel, expected) => {
    expect(inc(g, rel)).toBe(expected);
  });

  it.each([
    ['node_modules', 'a/node_modules', true], ['node_modules', 'a/node_modules2', false],
    ['node_modules/', 'node_modules', true],
    ['dist/**', 'dist/x', true], ['dist/**', 'dist', false],
    ['**/dist', 'a/dist', true], ['**/dist/**', 'a/dist/x', true],
    ['/proc', 'proc', true], ['/proc', 'srv/proc', false], ['', 'x', false],
  ])('exclude %s against %s is %s', (g, rel, expected) => {
    expect(exc(g, rel)).toBe(expected);
  });

  it('accepts a file only when no folder above it is excluded', () => {
    const f = createPathFilter('*.ts', 'dist, src/gen/**');
    expect(f.accepts('a/b.ts')).toBe(true);
    expect(f.accepts('a/b.js')).toBe(false);
    expect(f.accepts('a/dist/x/b.ts')).toBe(false);
    expect(f.accepts('src/gen/x/b.ts')).toBe(false);
  });

  it('"?" and [...] stand for one character, whatever its size in UTF-16', () => {
    const names = ['a.txt', '\u00e9.txt', '\u{1f600}.txt', 'ab.txt'];
    const included = (pattern: string) => names.filter((n) => createPathFilter(pattern, '').includes(n));
    expect(included('?.txt')).toEqual(names.slice(0, 3));
    expect(included('./?.txt')).toEqual(names.slice(0, 3));
    expect(included('[!a].txt')).toEqual(names.slice(1, 3));
    expect(included('[\u{1f600}z].txt')).toEqual([names[2]]);
    expect(createNameMatcher('?.txt', false)('\u{1f600}.txt')).toBe(true);
  });

  it.each([['a]b', 'a]b'], ['[]a]', ']'], ['[a\\-z]', '-'], ['[\\q]', 'q'], ['a{b', 'a{b'], ['a}b', 'a}b'], ['x(1)+$^|.', 'x(1)+$^|.'], ['\\*', '*'], ['a\\\\b', 'a\\b'], ['[[]', '[']])(
    'takes %j as find does', (pattern, name) => {
      expect(createPathFilter(pattern, '').includes(name)).toBe(true);
      expect(createPathFilter(pattern, '').includes('other')).toBe(false);
    });

  it('named classes in [...] mean the same as for find', () => {
    const names = ['core.12', 'core.x', 'core.d', 'core.:', 'core.]'];
    const included = (pattern: string) => names.filter((n) => createPathFilter(pattern, '').includes(n));
    expect(included('core.[[:digit:]]*')).toEqual(['core.12']);
    expect(included('./core.[[:digit:]]*')).toEqual(['core.12']);
    expect(included('core.[![:digit:]x]')).toEqual(['core.d', 'core.:', 'core.]']);
    expect(included('core.[[:punct:]]')).toEqual(['core.:', 'core.]']);
    expect(included('core.[[:graph:]]')).toEqual(['core.x', 'core.d', 'core.:', 'core.]']);
    expect(createPathFilter('a[[:graph:]]b/x', '').includes('a/b/x')).toBe(false);
    expect(['a b', 'a\tb', 'a.b'].filter((n) => createPathFilter('a[[:space:]]b', '').includes(n))).toEqual(['a b', 'a\tb']);
    expect(included('core.[!]x]*')).toEqual(['core.12', 'core.d', 'core.:']);
    expect(names.filter((n) => createPathFilter('', 'core.[[:digit:]]*').excludes(n))).toEqual(['core.12']);
  });

  it.each(['[z-a]*', '[[:nothing:]]*'])('an impossible pattern %s matches nothing and does not end the search', (pattern) => {
    expect(createPathFilter(pattern, '').includes('b')).toBe(false);
    expect(createPathFilter('', pattern).excludes('b')).toBe(false);
  });

  it('a path pattern never looks at the folders above the start folder', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/w/src'], filePattern: 'src/gen/**' }, LEGACY_TOOLS);
    expect(command).toContain("-path '/w/src*/src/gen/*'");
  });

  it('patterns can belong to a folder above the one that is searched', () => {
    const opts = { searchPaths: ['/srv/a/b'], patternRoot: '/srv/', filePattern: 'a/*.ts', excludePattern: './dist,/proc' };
    for (const { command } of [buildContentSearchCommand({ ...baseContent, ...opts }, LEGACY_TOOLS), buildFilenameSearchCommand({ ...baseFilename, ...opts }, LEGACY_TOOLS)]) {
      expect(command).toContain("set -- '/srv/a/b'; ");
      expect(command).toContain("-regex '/srv.*/a/[^/]*[.]ts'");
      expect(command).toContain("-path '/srv/dist' -o -path '/srv/proc'");
    }
  });

  it.each([
    // include, what it finds of FILES
    ['src', ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts']],
    ['./src', ['src/a.ts', 'src/components/b.tsx']],
    ['/srv/app/src', ['src/a.ts', 'src/components/b.tsx']],
    ['components', ['src/components/b.tsx']],
    ['src/components', ['src/components/b.tsx']],
    ['src/*', ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts']],
    ['./src/', ['src/a.ts', 'src/components/b.tsx']],
    ['x.env/', ['x.env']], // the slash at the end says nothing, as in an exclude pattern
    ['*/', ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts', '.ts', '.env', 'x.env', 'x.d/e.txt']],
    ['./*', ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts', '.ts', '.env', 'x.env', 'x.d/e.txt']],
    ['./', ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts', '.ts', '.env', 'x.env', 'x.d/e.txt']],
    ['/srv/app/src/*.ts', ['src/a.ts']],
    ['/srv/app', ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts', '.ts', '.env', 'x.env', 'x.d/e.txt']],
    ['.ts', ['src/a.ts', 'lib/src/c.ts', '.ts']],
    ['**/.env', ['.env']],
    ['./.env', ['.env']],
    ['x.*', ['x.env', 'x.d/e.txt']],
  ])('include %s means the same as in VS Code', (include, expected) => {
    const files = ['src/a.ts', 'src/components/b.tsx', 'lib/src/c.ts', '.ts', '.env', 'x.env', 'x.d/e.txt'];
    expect(files.filter(createPathFilter(include, '', '/srv/app').accepts)).toEqual(expected);
  });

  it('exclude patterns: a whole path is taken from the search folder, .ts is *.ts, and the search folder itself stays', () => {
    const files = ['src/a.ts', 'lib/src/c.ts', 'x.git/a', '.git/b', '.gitignore'];
    const left = (exclude: string) => files.filter(createPathFilter('', exclude, '/srv/app').accepts);
    expect(left('/srv/app/src')).toEqual(['lib/src/c.ts', 'x.git/a', '.git/b', '.gitignore']);
    expect(left('.ts')).toEqual(['x.git/a', '.git/b', '.gitignore']);
    expect(left('**/.git')).toEqual(['src/a.ts', 'lib/src/c.ts', 'x.git/a', '.gitignore']);
    expect(left('/srv/app')).toEqual(files);
  });

  it('a whole path is for its own search folder only', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/srv/a', '/srv/b'], filePattern: '/srv/a/src, x' }, LEGACY_TOOLS);
    expect(command).toContain("\\( -path '/srv/a/src' -o -path '/srv/a/src/*' -o -name 'x' -o -path '/srv/a*/x/*' -o -path '/srv/b*/x/*' \\)");
  });

  it('what is only below a named folder does not fail on a find without -regex', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, filePattern: 'test_*.py' }, LEGACY_TOOLS);
    expect(command).toContain("{ r=$(find / -prune -regex '.*' 2>/dev/null); LC_ALL=C find ");
    expect(command).toContain("\\( -name 'test_*.py' ${r:+-o -regex '/home.*/test_[^/]*[.]py/.*'} \\) -type f");
  });

  it('gives find the same rule as a portable -regex under the start folder', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/srv/a.b/'], filePattern: 'src/**/*.ts' }, LEGACY_TOOLS);
    expect(command).toContain("set -- '/srv/a.b'; ");
    expect(command).toContain("-regex '/srv/a[.]b.*/src/[^/]*[.]ts'");
    expect(command).toContain("-regex '/srv/a[.]b.*/src/.*/[^/]*[.]ts'");
  });
});

describe('createNameMatcher', () => {
  it('matches like the live filename search', () => {
    expect(createNameMatcher('READ', false)('readme.md')).toBe(true);
    expect(createNameMatcher('READ', true)('readme.md')).toBe(false);
    expect(createNameMatcher('a*d', false)('xabcdx')).toBe(true);
    expect(createNameMatcher('b[1]', false)('ab[1].txt')).toBe(true);
    expect(createNameMatcher('b[1]', false)('b1')).toBe(false);
    expect(createNameMatcher('test*', false, true)('Test.js')).toBe(true);
    expect(createNameMatcher('test*', false, true)('my_test.js')).toBe(false);
  });
});

describe('names that are not UTF-8', () => {
  it('compares bytes, unless a pattern looks at single letters: then find lets all such names through', () => {
    const contents = (more: object) => buildContentSearchCommand({ ...baseContent, ...more }, LEGACY_TOOLS).command;
    expect(contents({ filePattern: '*.log' })).toContain('{ LC_ALL=C find -H "$@" ');
    for (const command of [contents({ filePattern: '?.log' }), buildFilenameSearchCommand({ ...baseFilename, filePattern: '?.log' }, LEGACY_TOOLS).command]) {
      expect(command).not.toContain('LC_ALL=C find');
      expect(command).toMatch(/\\\( -name '\?\.log' .*\$\{r:\+-o ! -regex '\.\*'\} \\\)/);
    }
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: 'a?c' }, LEGACY_TOOLS).command)
      .toContain("\\( -iname '*a?c*' ${r:+-o ! -regex '.*'} \\) -type f");
  });
});

describe('withWordEdges', () => {
  it.each([
    ['foo', '\\bfoo\\b'], ['foo\\(', '\\bfoo\\('], ['\\$x', '\\$x\\b'], ['-a-', '-a-'], ['a|b', '\\ba|b\\b'], ['é', 'é'], ['_', '\\b_\\b'],
  ])('%s becomes %s', (regex, expected) => expect(withWordEdges(regex)).toBe(expected));
});

describe('translateRegex', () => {
  it.each([
    ['foo|ba+r', 'foo|ba+r'],
    ['\\d+\\w', '[0-9]+[[:alnum:]_]'],
    ['[\\d.\\-]', '[0-9.-]'],
    ['(?:a|b)c', '(a|b)c'],
    ['a+?b', 'a+b'],
    ['a\\/b\\.c', 'a/b\\.c'],
    ['x{2,}y{z', 'x{2,}y\\{z'],
    ['\\bfoo\\b', '\\bfoo\\b'],
    // (?: ) becomes a group with a number, so the later numbers move up
    ['(?:a)(b)\\1', '(a)(b)\\2'],
    ['(a)(?:b(c))\\2\\1', '(a)(b(c))\\3\\1'],
  ])('%s for grep -E is %s', (input, expected) => {
    expect(translateRegex(input, 'ere')).toBe(expected);
  });

  it('a CR at the end of a line is matched by $ and by nothing else', () => {
    const matches = (pattern: string, line: string) => new RegExp(translateRegex(pattern, 'ere').replace(/\[:alnum:\]/g, 'a-zA-Z0-9')).test(line);
    for (const pattern of ['foo$', '^foo$', 'fo.$', '\\w$', '[^x]$', '^[^x]+$', 'o\\b$']) expect([pattern, matches(pattern, 'foo\r')]).toEqual([pattern, true]);
    for (const pattern of ['foo.', 'foo\\s', 'foo\\W', 'foo\\D', 'foo[^a]', 'foo[^\\w]', 'foo[\\s]', 'foo[[:space:]]', 'foo[[:cntrl:]]', 'foo[^[:cntrl:]]', '\\S\\S\\S\\S']) {
      expect([pattern, matches(pattern, 'foo\r')]).toEqual([pattern, false]);
    }
    expect(matches('^$', '\r')).toBe(true);
    expect(matches('a\\sb', 'a\u00a0b')).toBe(true); // \s knows every space
  });

  it('a byte order mark is not in the way of ^', () => {
    const matches = (pattern: string, line: string) => new RegExp(translateRegex(pattern, 'ere')).test(line);
    for (const pattern of ['^id', '^.d', '(^|x)id', '^[^a]d$']) expect([pattern, matches(pattern, '\ufeffid')]).toEqual([pattern, true]);
    for (const pattern of ['^.id', '^[^a-z]', '^\\W', '^\\S\\S\\S']) expect([pattern, matches(pattern, '\ufeffid')]).toEqual([pattern, false]);
  });

  it('refuses a reference to a group that is not there', () => {
    expect(() => translateRegex('(?:a)\\1', 'ere')).toThrow(/\\1 refers to a group/);
    expect(() => translateRegex('(a)\\2', 'rg')).toThrow(/\\2 refers to a group/);
  });

  it('grep -P reads a backslash inside [ ] as an escape, and has no \\<', () => {
    expect(translateRegex('[\\\\à-ỹ]\\<a\\>', 'pcre')).toBe('[\\\\à-ỹ]\\b(?=\\w)a\\b(?<=\\w)');
    expect(translateRegex('[\\\\a]', 'ere')).toBe('[\\a]');
  });

  it('leaves what ripgrep knows, but keeps \\d ASCII as on every other server', () => {
    expect(translateRegex('\\d+\\s\\w(?:a)b+?', 'rg')).toBe('[0-9]+\\s\\w(?:a)b+?');
    expect(translateRegex('[a[]', 'rg')).toBe('[a\\[]');
  });

  it('refuses look-around and unknown escapes instead of finding something else', () => {
    expect(() => translateRegex('foo(?=bar)', 'ere')).toThrow(/\(\?=/);
    expect(() => translateRegex('\\p{L}', 'rg')).toThrow(/\\p/);
  });
});

describe('parseSearchStderr', () => {
  it('separates missing start folders, unreadable folders and real tool errors', () => {
    const out = parseSearchStderr([
      "find: '/nope': No such file or directory",
      'find: ‘/srv/secret’: Permission denied',
      'find: /srv/bb: Permission denied',
      'grep: /srv/x.key: Permission denied',
      'rg: /srv/y.key: Permission denied (os error 13)',
      'grep: /srv/gone: No such file or directory',
      'grep: warning: stray \\ before -',
      'welcome to this server',
    ].join('\n'), ['/nope', '/srv']);
    expect(out.missing).toEqual(['/nope']);
    expect(out.unreadable).toEqual(['/srv/secret', '/srv/bb', '/srv/x.key', '/srv/y.key']);
    expect(out.toolError).toBe('');
  });

  it('reports a failing tool', () => {
    expect(parseSearchStderr("grep: Unmatched ( or \\(", ['/']).toolError).toContain('Unmatched (');
    expect(parseSearchStderr('sh: rg: not found', ['/']).toolError).toContain('not found');
    expect(parseSearchStderr("stdbuf: failed to run command 'find': No such file or directory", ['/']).toolError).toContain('find');
    expect(parseSearchStderr('stdbuf: failed to run command ‘find’: No such file or directory', ['/']).toolError).toContain('find');
    expect(parseSearchStderr('xargs: /usr/bin/rg: No such file or directory', ['/']).toolError).toContain('/usr/bin/rg');
    expect(parseSearchStderr('find: failed to restore initial working directory: Permission denied', ['/']).toolError).toBe('');
    expect(parseSearchStderr('rg: regex parse error:\n    (a\n    ^\nerror: unclosed group', ['/']).toolError).toContain('unclosed group');
  });
});

describe('buildFilenameSearchCommand — fd', () => {
  it('takes excludes that start with "-", and those with **/ in front', () => {
    const fd = (excludePattern: string) => buildFilenameSearchCommand({ ...baseFilename, excludePattern }, toolsWith({ fd: '/usr/bin/fd' }));
    expect(fd('-d,**/.git').command).toContain("--exclude='-d' --exclude='.git' ");
    expect(fd('a/b').tool).toBe('find');
  });

  const fdTools = toolsWith({ fd: '/usr/bin/fd', os: 'linux' });

  it('uses fd with --hidden --no-ignore and explicit case flag for single-path search', () => {
    const { command, tool, isNative } = buildFilenameSearchCommand(baseFilename, fdTools);
    expect(tool).toBe('fd');
    expect(isNative).toBe(true);
    expect(command).toContain('--hidden');
    expect(command).toContain('--no-ignore');
    expect(command).toContain('--ignore-case');
    expect(command).toContain('--type f');
  });

  it('falls back to find for multi-path search (fd takes one root)', () => {
    const { tool } = buildFilenameSearchCommand({ ...baseFilename, searchPaths: ['/a', '/b'] }, fdTools);
    expect(tool).toBe('find');
  });

  it('passes --case-sensitive when requested (never smart-case)', () => {
    const { command } = buildFilenameSearchCommand({ ...baseFilename, caseSensitive: true }, fdTools);
    expect(command).toContain('--case-sensitive');
  });
});

describe('buildFilenameSearchCommand — names as they are found', () => {
  const gnuTools = toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 8 });

  it('GNU: every program of the pipe writes each name at once, where there is a stdbuf', () => {
    const { command } = buildFilenameSearchCommand(baseFilename, gnuTools);
    expect(command).toContain('if stdbuf -oL true 2>/dev/null; then ');
    expect(command).toMatch(/LC_ALL=C \$each find .* \| \$line tr \S+ \S+ \| \$line head -2000$/);
  });

  it('not for a list of all files, which it makes slower, nor for tools that have no stdbuf', () => {
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: '' }, gnuTools).command).not.toMatch(/stdbuf|\$each|\$line/);
    expect(buildFilenameSearchCommand(baseFilename, LEGACY_TOOLS).command).not.toMatch(/stdbuf|\$each|\$line/);
  });
});

describe('buildFilenameSearchCommand — a whole name', () => {
  it.each(['find', 'fd'])('%s matches it without a "*" around it, and nothing below a folder of that name', (tool) => {
    const built = buildFilenameSearchCommand({ ...baseFilename, pattern: 'test*', wholeName: true }, tool === 'fd' ? toolsWith({ fd: '/usr/bin/fd' }) : LEGACY_TOOLS);
    expect(built.tool).toBe(tool);
    expect(built.command).toContain("'test*'");
    expect(built.command).not.toMatch(/\*test|-path/);
  });
});

describe('buildFilenameSearchCommand — macOS', () => {
  it('uses find: Spotlight does not know every file', () => {
    const mac = parseToolProbeOutput(['rg=none', 'fd=none', 'mdfind=/usr/bin/mdfind', 'grepv=', 'os=Darwin', 'nproc=10'].join('\n'));
    expect(mac.os).toBe('darwin');
    const { command, tool } = buildFilenameSearchCommand(baseFilename, mac);
    expect(tool).toBe('find');
    expect(command).not.toContain('mdfind');
  });
});

describe('buildLocateCommand', () => {
  it('returns null when no locate tool is present', () => {
    expect(buildLocateCommand('/home', 'foo', false, LEGACY_TOOLS)).toBeNull();
  });

  it('matches the file name, keeps only existing files under the folder, and never cuts before that', () => {
    const tools = toolsWith({ plocate: '/usr/bin/plocate' });
    const built = buildLocateCommand('/home/user', 'foo', false, tools)!;
    expect(built.tool).toBe('locate');
    expect(built.command).toContain("'/usr/bin/plocate' -i -b -0 -- '*foo*'");
    // Trailing slash so a sibling folder such as /home/user2 cannot match.
    expect(built.command).toContain("'/home/user/'");
    expect(built.command).toContain('[ -f "$f" ]');
    expect(built.command).not.toContain('head');
  });

  it('looks itself into the folders that updatedb leaves out, and refuses a start folder inside one', () => {
    const { command } = buildLocateCommand('/', 'foo', true, toolsWith({ plocate: '/usr/bin/plocate' }))!;
    expect(command).toContain('PRUNEPATHS');
    expect(command).toMatch(/find "\$d" -name '\\''\*foo\*'\\'' \\\( -type f -o -type l \\\) -print0/);
    expect(command).toContain('exit 1');
  });
});

describe('buildToolProbeCommand / parseToolProbeOutput', () => {
  it('probe command checks all tools, flavors, os, nproc', () => {
    const probe = buildToolProbeCommand();
    expect(probe).toContain('command -v');
    expect(probe).toContain('grep --version');
    expect(probe).toContain('uname -s');
    expect(probe).toContain('nproc');
  });

  it('parses a GNU multi-core profile with rg+fd', () => {
    const out = [
      'rg=/usr/bin/rg',
      'fd=none',
      'fdfind=/usr/bin/fdfind',
      'plocate=/usr/bin/plocate',
      'locate=/usr/bin/locate',
      'grepv=grep (GNU grep) 3.7',
      'xargsv=xargs (GNU findutils) 4.8.0',
      'os=Linux',
      'nproc=8',
    ].join('\n');
    const tools = parseToolProbeOutput(out);
    expect(tools.rg).toBe('/usr/bin/rg');
    expect(tools.fd).toBe('/usr/bin/fdfind'); // fdfind fallback name
    expect(tools.plocate).toBe('/usr/bin/plocate');
    expect(tools.grepFlavor).toBe('gnu');
    expect(tools.xargsFlavor).toBe('gnu');
    expect(tools.os).toBe('linux');
    expect(tools.nproc).toBe(8);
  });

  it('parses a busybox profile (non-GNU grep, no tools)', () => {
    const out = [
      'rg=none', 'fd=none', 'fdfind=none', 'plocate=none', 'locate=none',
      'grepv=', 'xargsv=', 'os=Linux', 'nproc=1',
    ].join('\n');
    const tools = parseToolProbeOutput(out);
    expect(tools.rg).toBeUndefined();
    expect(tools.grepFlavor).toBe('unknown');
    expect(tools.nproc).toBe(1);
  });

  it('never throws on garbage / partial output and defaults conservatively', () => {
    expect(() => parseToolProbeOutput('')).not.toThrow();
    const tools = parseToolProbeOutput('garbage\n\x00\nrandom=stuff');
    expect(tools.os).toBe('unknown');
    expect(tools.nproc).toBe(1);
    expect(tools.grepFlavor).toBe('unknown');
  });

  it('rejects non-absolute command -v output (shell builtins)', () => {
    const tools = parseToolProbeOutput('rg=rg\nfd=none');
    expect(tools.rg).toBeUndefined();
  });
});

describe('shouldFallbackToLegacy', () => {
  it('falls back on exec error', () => {
    expect(shouldFallbackToLegacy({ resultCount: 0, stderrText: '', aborted: false, execError: true })).toBe(true);
  });
  it('falls back on 0 results WITH stderr (silent exit-2 class)', () => {
    expect(shouldFallbackToLegacy({ resultCount: 0, stderrText: 'grep: unknown option', aborted: false, execError: false })).toBe(true);
  });
  it('does NOT fall back on 0 results with clean stderr (genuinely no matches)', () => {
    expect(shouldFallbackToLegacy({ resultCount: 0, stderrText: '', aborted: false, execError: false })).toBe(false);
  });
  it('does NOT fall back when aborted', () => {
    expect(shouldFallbackToLegacy({ resultCount: 0, stderrText: 'x', aborted: true, execError: true })).toBe(false);
  });
  it('does NOT fall back when there are results', () => {
    expect(shouldFallbackToLegacy({ resultCount: 5, stderrText: 'a warning', aborted: false, execError: false })).toBe(false);
  });
});

describe('describeStrategy', () => {
  it('distinguishes busybox vs multi-core xargs by grep flavor', () => {
    expect(describeStrategy('xargs-grep', toolsWith({ grepFlavor: 'gnu' }))).toBe('multi-core-xargs');
    expect(describeStrategy('xargs-grep', toolsWith({ grepFlavor: 'other' }))).toBe('busybox-pipeline');
  });
  it('labels each native tool', () => {
    expect(describeStrategy('rg', LEGACY_TOOLS)).toBe('rg-detected');
    expect(describeStrategy('fd', LEGACY_TOOLS)).toBe('fd-detected');
  });
});

describe('parseSearchStderr — start paths and names', () => {
  it('reports a start path that is no file and no folder, by its number', () => {
    expect(parseSearchStderr('SSHLITE_NOT_FOUND 1\n', ['/a', '/b/']).missing).toEqual(['/b']);
    expect(parseSearchStderr('SSHLITE_NOT_FOUND 7\n', ['/a']).missing).toEqual([]);
  });

  it('tells of a start path once, and not as missing when it may not be read', () => {
    expect(parseSearchStderr("SSHLITE_NOT_FOUND 0\nfind: '/a': No such file or directory\n", ['/a'])).toMatchObject({ missing: ['/a'], unreadable: [] });
    expect(parseSearchStderr("SSHLITE_NOT_FOUND 0\nfind: '/a': Permission denied\n", ['/a'])).toMatchObject({ missing: [], unreadable: ['/a'] });
    expect(parseSearchStderr("SSHLITE_NOT_FOUND 0\nfind: '/a': Too many levels of symbolic links\n", ['/a'])).toMatchObject({ missing: ['/a'], unreadable: [] });
  });

  it('reads the names that find writes in quotes', () => {
    expect(parseSearchStderr("find: '/a\\\\b\\303\\251 it\\'s\\n': Permission denied\n", ['/a']).unreadable).toEqual(["/a\\bé it's\n"]);
    expect(parseSearchStderr('find: /a\\303: Permission denied\n', ['/a']).unreadable).toEqual(['/a\\303']); // busybox writes it as it is
  });

  it('an unreadable file with a line break in its name is no failed search', () => {
    expect(parseSearchStderr('grep: /a/one\ntwo.txt: Permission denied\ngrep: /a/b: Permission denied\n', ['/a']))
      .toEqual({ missing: [], unreadable: ['/a/one\ntwo.txt', '/a/b'], toolError: '' });
    expect(parseSearchStderr('rg: /a/one\ntwo.txt: Permission denied (os error 13)\n', ['/a'])).toMatchObject({ unreadable: ['/a/one\ntwo.txt'], toolError: '' });
    // ripgrep 14.0 does not put its name in front
    expect(parseSearchStderr('/a/one\ntwo.txt: Permission denied (os error 13)\n/a/b: Permission denied (os error 13)\n', ['/a']))
      .toEqual({ missing: [], unreadable: ['/a/one\ntwo.txt', '/a/b'], toolError: '' });
    expect(parseSearchStderr('/etc/motd says hello\n/a/b: Permission denied (os error 13)\n', ['/a'])).toMatchObject({ unreadable: ['/a/b'], toolError: '' });
  });

  it('a file that cannot be read for any other reason is told too; one that is gone is not', () => {
    const { unreadable } = parseSearchStderr('grep: /a/1: Stale file handle\ngrep: /a/2: Input/output error\ngrep: /a/3: No such file or directory\n', ['/a']);
    expect(unreadable).toEqual(['/a/1', '/a/2']);
  });

  it('an expression that is too slow for grep -P ends the whole batch: rows of other files are missing too', () => {
    const { unreadable, toolError } = parseSearchStderr("grep: /a/long.txt: exceeded PCRE's backtracking limit\n", ['/a']);
    expect(unreadable).toEqual([]);
    expect(toolError).toBe("/a/long.txt: exceeded PCRE's backtracking limit");
  });
});

describe('review of the search commands', () => {
  const gnu = toolsWith({ os: 'linux', grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 8 });

  it('leaves binary files out before anything reads their lines (a zero run is one huge line)', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, regex: true }, gnu);
    const check = command.indexOf("grep -lIZ --line-buffered -- '\\'''\\'' /dev/null");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(command.indexOf("-- '\\''foo'"));
  });

  it('asks the server which UTF-8 locale it has, also when the account names one', () => {
    const { command } = buildContentSearchCommand(baseContent, gnu);
    expect(command).toContain('*[Uu][Tt][Ff]*) u;; *) false;; esac || { LC_ALL=C.UTF-8; export LC_ALL; u; } || { LC_ALL=en_US.UTF-8; u; } || for l in $(locale -a');
  });

  it('does not take the warning about a missing locale for a failure', () => {
    for (const line of ['sh: line 1: warning: setlocale: LC_ALL: cannot change locale (C.UTF-8): No such file or directory',
      'sh: warning: setlocale: LC_ALL: cannot change locale (C.UTF-8)']) {
      expect(parseSearchStderr(line + '\n', ['/srv']).toolError).toBe('');
    }
  });

  it('knows the messages of ripgrep 14.0, which have no "rg: " in front', () => {
    expect(parseSearchStderr('regex parse error:\n    (?:(a)\n    ^\nerror: unclosed group\n', ['/srv']).toolError).toBe('unclosed group');
    expect(parseSearchStderr('/srv/a b.txt: Permission denied (os error 13)\n', ['/srv']).unreadable).toEqual(['/srv/a b.txt']);
  });

  it('root starts no search tool from a folder that a user may be able to write to', () => {
    const tools = { ...LEGACY_TOOLS, rg: '/usr/local/bin/rg', fd: '/home/me/bin/fd', plocate: '/usr/bin/plocate', locate: '/bin/locate' };
    expect(toolsForRoot(tools)).toEqual({ ...LEGACY_TOOLS, rg: undefined, fd: undefined, plocate: '/usr/bin/plocate', locate: '/bin/locate' });
  });

  it('a tool that was killed is a failure, one that was stopped by the limit is not', () => {
    const error = (line: string) => parseSearchStderr(line + '\n', ['/srv']).toolError;
    expect(error('xargs: grep: terminated by signal 9')).toMatch(/signal 9/);
    expect(error("xargs: 'grep' terminated by signal 9")).toMatch(/signal 9/);
    expect(error('xargs: grep: terminated by signal 13')).toBe('');
    expect(error("xargs: 'grep' terminated by signal 13")).toBe('');
    expect(error('sh: terminated by signal SIGPIPE')).toBe('');
    expect(error('grep: write error: Broken pipe')).toBe('');
  });

  it('says that a tool was killed also where no xargs does', () => {
    const report = (tool: string) => `; c=$?; [ $c -lt 128 ] || echo "${tool}: terminated by signal $((c-128))" >&2; }`;
    expect(buildContentSearchCommand(baseContent, gnu).command).toContain(report('find'));
    expect(buildFilenameSearchCommand(baseFilename, LEGACY_TOOLS).command).toContain(report('find'));
    expect(buildFilenameSearchCommand(baseFilename, toolsWith({ fd: '/usr/bin/fd' })).command).toContain(report('fd'));
  });

  it.each([
    ['[[:alnum:]]', '[\\p{Alphabetic}\\p{N}]'],
    ['[[:alpha:]x]', '[\\p{Alphabetic}x]'],
    ['[[:upper:]]', '[\\p{Uppercase}]'],
    ['[[:lower:]]', '[\\p{Lowercase}]'],
    ['[[:punct:]]', '[\\p{P}\\p{S}]'],
    ['[[:graph:]]', '[[^\\p{C}\\p{Z}]]'],
    ['[[:print:]]', '[[^\\p{C}]]'],
    ['[\\w-]', '[\\w\\-]'],
    ['[^\\w ]', '[^\\w ]'],
    ['[[:digit:][:space:]]', '[[:digit:][:space:]]'],
  ])('ripgrep: %s covers accented letters, as grep in a UTF-8 locale does', (from, to) => {
    expect(translateRegex(from, 'rg')).toBe(to);
  });

  it('a grep that takes \\1 for the digit 1 refuses the expression', () => {
    const busybox = toolsWith({ grepFlavor: 'other' });
    const command = (pattern: string) => buildContentSearchCommand({ ...baseContent, regex: true, pattern }, busybox).command;
    const check = "echo aa | grep -E '(a)\\1' >/dev/null 2>&1";
    expect(command('(.)\\1')).toContain(check);
    expect(command('a\\\\1')).not.toContain(check); // a backslash and the digit 1
    expect(command('[\\\\1]')).not.toContain(check);
    expect(parseSearchStderr('grep: back-references are not supported by grep on this server\n', []).toolError).toMatch(/^back-references/);
  });

  it('locate: refuses a folder the index does not know, and looks itself into what the index leaves out', () => {
    const { command } = buildLocateCommand('/srv', 'x', false, toolsWith({ plocate: '/usr/bin/plocate' }))!;
    expect(command).toContain(`has() { [ -n "$('/usr/bin/plocate' -l 1 -- `);
    expect(command).toContain('has "$r" || {');
    for (const part of ['PRUNEPATHS', 'PRUNENAMES', '/proc/self/mountinfo']) expect(command).toContain(part);
  });

  it('separates names with NUL bytes, so a name may hold a line break', () => {
    for (const tools of [LEGACY_TOOLS, toolsWith({ fd: '/usr/bin/fd' })]) {
      const { command } = buildFilenameSearchCommand(baseFilename, tools);
      expect(command).toMatch(/ \| tr '\\n\\000' '\\000\\n' \| head -2000$/);
      expect(command).not.toMatch(/-print /);
    }
  });

  it('uses -path, which every find has, where it means the same as the pattern', () => {
    const command = (excludePattern: string) => buildContentSearchCommand({ ...baseContent, searchPaths: ['/w[1]'], excludePattern }, LEGACY_TOOLS).command;
    expect(command('src/**')).toContain("-path '/w\\[1\\]*/src/*'");
    expect(command('/src')).toContain("-path '/w\\[1\\]/src'");
    expect(command('**/a/**/b')).toMatch(/-path '\S+\*\/a\/b' -o -path '\S+\*\/a\/\*\/b'/);
    expect(command('src/*.ts')).toContain('-regex'); // * does not cross a folder
    expect(command('src/[ab]')).toContain('-regex');
    // OpenBSD has no -regex: that is a failure, not an empty result
    expect(parseSearchStderr('find: -regex: unknown option\n', ['/w']).toolError).toBe('-regex: unknown option');
  });

  it('ripgrep: a note about a binary file does not count for the limit', () => {
    const rg = toolsWith({ rg: '/usr/bin/rg' });
    const { command } = buildContentSearchCommand({ ...baseContent, maxResults: 20 }, rg);
    expect(command).toMatch(/ \| '\/usr\/bin\/rg' [^|]*-v [^|]*binary file matches[^|]* \| head -20$/);
    expect(buildContentSearchCommand({ ...baseContent, maxResults: 0 }, rg).command).not.toContain('binary file matches');
  });

  it('a file name never holds a "/": fd would take the pattern for a path', () => {
    const tools = toolsWith({ fd: '/usr/bin/fd' });
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: '*/' }, tools).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: '*/' }, { ...tools, fd: undefined }).tool).toBe('find');
  });

  it('a "?" in a file filter stands for any letter, also when the text could be searched byte by byte', () => {
    const command = (o: object) => buildContentSearchCommand({ ...baseContent, caseSensitive: true, ...o }, gnu).command;
    expect(command({})).toContain('LC_ALL=C; ');
    expect(command({ filePattern: '?.txt' })).toContain('LC_ALL=C.UTF-8');
    expect(command({ excludePattern: '[!a].txt' })).toContain('LC_ALL=C.UTF-8');
  });

  it('an include list with * includes every file', () => {
    expect(buildContentSearchCommand({ ...baseContent, filePattern: '*, *.ts' }, LEGACY_TOOLS).command).not.toContain("'*.ts'");
  });
});

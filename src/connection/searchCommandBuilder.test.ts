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
  buildListEntriesCommand,
  LIST_MARKER,
  createPathFilter,
  createNameMatcher,
  translateRegex,
  parseSearchStderr,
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
    expect(command).toContain("find -H '/home' ");
    expect(command).toContain("xargs -0 grep -nHI -F -i -m 2000 -- 'foo' /dev/null | head -2000");
    expect(command).not.toMatch(/--include|--exclude| -r|-P /);
  });

  it('uses extended regular expressions in regex mode', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, regex: true, pattern: 'fo+|bar' }, LEGACY_TOOLS);
    expect(command).toContain("grep -nHI -E -i -m 2000 -- 'fo+|bar'");
  });

  it('adds -w for whole word', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, wholeWord: true }, LEGACY_TOOLS);
    expect(command).toContain(' -w ');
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

describe('buildContentSearchCommand — a list of files that a listing found', () => {
  const opts = { ...baseContent, searchPaths: ['/a/it\'s.ts', '/a/b.ts'], fileList: true };
  const files = `'/a/it'\\''s.ts' '/a/b.ts'`;

  it('gives the files to the tool: no find, and one reader because a list always fits one', () => {
    const gnu = toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 8 });
    for (const tools of [gnu, LEGACY_TOOLS, toolsWith({ rg: '/usr/bin/rg' })]) {
      const { command } = buildContentSearchCommand(opts, tools);
      expect(command).toContain(`set -- ${files}; `);
      expect(command).toContain(` /dev/null "$@"`);
      expect(command).toContain(`-- 'foo' /dev/null`);
      expect(command).not.toMatch(/find |-P /);
    }
  });

  it('starts nothing more when no file has the text', () => {
    const { command } = buildContentSearchCommand(opts, toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 8 }));
    expect(command.match(/xargs/g)).toEqual(command.match(/xargs -0r /g)!.map(() => 'xargs'));
  });

  it('is a single grep when bytes can be compared', () => {
    const { command } = buildContentSearchCommand({ ...opts, caseSensitive: true }, toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 8 }));
    expect(command).toContain(`grep -nHIZ -F -m 2000 -- 'foo' /dev/null "$@"; c=$?;`);
    expect(command).toMatch(/ \| head -2000$/);
    expect(command).not.toContain('xargs');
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
    expect(command).not.toContain('2>/dev/null');
    // The file list comes from find on every server, so every tool reads the same files.
    expect(command).toContain("find -H '/home' ");
  });

  it('applies include and exclude in find, as for grep', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, filePattern: '*.ts, *.js', excludePattern: 'node_modules' }, rgTools);
    expect(command).toContain("\\( -name '*.ts' -o -name '*.js' \\)");
    expect(command).toContain("\\( -name 'node_modules' \\) -prune -o");
    expect(command).not.toContain(' -g ');
  });

  it('maps -F/-w/-i flags', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, wholeWord: true }, rgTools);
    expect(command).toContain('-F');
    expect(command).toContain('-w');
    expect(command).toContain('-i');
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

describe('buildContentSearchCommand — busybox and multi-core', () => {
  const busybox = toolsWith({ grepFlavor: 'other', xargsFlavor: 'other', nproc: 4 });
  const multi = toolsWith({ grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 16 });

  it('busybox: same pipeline with or without filters, no GNU-only option, no variable assignment as program', () => {
    for (const forced of [false, true]) {
      const { command, tool } = buildContentSearchCommand(
        { ...baseContent, caseSensitive: true, filePattern: '*.ts', excludePattern: 'node_modules' }, busybox, forced);
      expect(tool).toBe('grep');
      expect(command).toContain("-name '*.ts'");
      expect(command).toContain('xargs -0 grep ');
      expect(command).not.toMatch(/xargs [^|]*LC_ALL|--include|--exclude|--null|-Z|-P /);
    }
  });

  it('multi-core GNU: greps in parallel only list files, a single grep prints the rows', () => {
    const { command, tool } = buildContentSearchCommand(baseContent, multi);
    expect(tool).toBe('xargs-grep');
    const stages = command.split(' | ');
    const parallel = stages.filter((x) => x.includes('-P 8')); // capped at 8
    expect(parallel).toHaveLength(2);
    // Without --line-buffered their blocks of names cut each other
    for (const stage of parallel) expect(stage).toMatch(/grep -l\w* --line-buffered/);
    expect(stages[stages.length - 2]).toMatch(/^xargs -0r grep -nH/);
  });

  it('GNU: a file in another encoding is text, only files with NUL bytes are skipped', () => {
    const { command } = buildContentSearchCommand(baseContent, multi);
    expect(command).toContain("LC_ALL=C xargs -0 -P 8 grep -lIZ --line-buffered -- ''");
    expect(command.split(' | ').slice(-2)[0]).toContain('grep -nHa');
  });

  it('unknown grep (native tools off): the server decides, so GNU grep gives the same rows as with auto', () => {
    const { command } = buildContentSearchCommand(baseContent, LEGACY_TOOLS);
    expect(command).toMatch(/if grep --version .*GNU grep.*; then .*grep -nHaZ .*; else .*grep -nHI .*; fi$/);
  });

  it('non-GNU grep: case-insensitive non-ASCII text goes through the regex engine', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, pattern: 'É.x' }, busybox);
    expect(command).toContain("-E -i -m 2000 -- 'É\\.x'");
  });
});

describe('buildFilenameSearchCommand — legacy find -prune', () => {
  it('uses plain find with explicit -iname when no excludes', () => {
    const { command, tool, isNative } = buildFilenameSearchCommand(baseFilename, LEGACY_TOOLS);
    expect(tool).toBe('find');
    expect(isNative).toBe(false);
    expect(command).toContain("find -H '/home' -iname '*foo*' ");
    expect(command).toMatch(/ \| head -2000$/);
  });

  it('uses -prune with explicit -print when excludes present', () => {
    const { command } = buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'node_modules, .git' }, LEGACY_TOOLS);
    expect(command).toContain("\\( -name 'node_modules' -o -name '.git' \\) -prune -o");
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
      .toContain("\\( -name '*.ts' -o -name '*.js' \\)");
  });

  it('uses find when fd cannot express the filter the same way', () => {
    const fd = toolsWith({ fd: '/usr/bin/fd' });
    expect(buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'node_modules' }, fd).tool).toBe('fd');
    expect(buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'src/**' }, fd).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, filePattern: '*.ts' }, fd).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: 'É' }, fd).tool).toBe('find'); // fd ignores ASCII case only
  });

  it('uses find when Spotlight cannot apply the filters', () => {
    const mac = toolsWith({ os: 'darwin', mdfind: '/usr/bin/mdfind' });
    expect(buildFilenameSearchCommand({ ...baseFilename, excludePattern: 'node_modules' }, mac).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, caseSensitive: true }, mac).tool).toBe('find');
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
      expect(command).toContain("find -H '/srv/a/b' ");
      expect(command).toContain("-regex '/srv.*/a/[^/]*[.]ts'");
      expect(command).toContain("-path '/srv/dist' -o -path '/srv/proc'");
    }
  });

  it('gives find the same rule as a portable -regex under the start folder', () => {
    const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/srv/a.b/'], filePattern: 'src/**/*.ts' }, LEGACY_TOOLS);
    expect(command).toContain("find -H '/srv/a.b' ");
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
  });
});

describe('translateRegex', () => {
  it.each([
    ['foo|ba+r', 'foo|ba+r'],
    ['\\d+\\s\\w', '[0-9]+[[:space:]][[:alnum:]_]'],
    ['\\D\\S\\W', '[^0-9][^[:space:]][^[:alnum:]_]'],
    ['[\\d.\\-]', '[0-9.-]'],
    ['[^\\w\\]]', '[^][:alnum:]_]'],
    ['(?:a|b)c', '(a|b)c'],
    ['a+?b', 'a+b'],
    ['a\\/b\\.c', 'a/b\\.c'],
    ['x{2,}y{z', 'x{2,}y\\{z'],
    ['\\bfoo\\b', '\\bfoo\\b'],
  ])('%s for grep -E is %s', (input, expected) => {
    expect(translateRegex(input, 'ere')).toBe(expected);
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
    expect(parseSearchStderr('xargs: /usr/bin/rg: No such file or directory', ['/']).toolError).toContain('/usr/bin/rg');
    expect(parseSearchStderr('find: failed to restore initial working directory: Permission denied', ['/']).toolError).toBe('');
    expect(parseSearchStderr('rg: regex parse error:\n    (a\n    ^\nerror: unclosed group', ['/']).toolError).toContain('unclosed group');
  });
});

describe('buildListEntriesCommand', () => {
  it('lists linked files, does not offer linked folders, and says why a folder is empty', () => {
    const cmd = buildListEntriesCommand('/srv');
    expect(cmd).toContain("find -H '/srv' ");
    expect(cmd).toContain('[ -f "$f" ]');
    expect(cmd).not.toContain('find -L');
  });

  it('lets find say why something is missing, and ends with a marker that proves the list is whole', () => {
    const cmd = buildListEntriesCommand('/srv');
    expect(cmd).not.toContain('2>/dev/null');
    expect(cmd.match(/-print0/g)).toHaveLength(2);
    expect(cmd.match(/find: terminated by signal/g)).toHaveLength(2);
    expect(cmd.endsWith(`; echo '${LIST_MARKER}'`)).toBe(true);
  });

  it('reads names as UTF-8, so "?" is one letter of any language', () => {
    expect(buildListEntriesCommand('/srv', '?.txt')).toContain('LC_ALL=C.UTF-8');
  });
});

describe('buildFilenameSearchCommand — fd', () => {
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

describe('buildFilenameSearchCommand — mdfind (macOS)', () => {
  it('uses mdfind -onlyin scoped to the folder on Darwin', () => {
    const mac = toolsWith({ os: 'darwin', mdfind: '/usr/bin/mdfind' });
    const { command, tool } = buildFilenameSearchCommand(baseFilename, mac);
    expect(tool).toBe('mdfind');
    expect(command).toContain("-onlyin '/home'");
    expect(command).toContain("-name '*foo*'");
  });

  it('does not use mdfind off Darwin even if the binary is reported', () => {
    const linux = toolsWith({ os: 'linux', mdfind: '/usr/bin/mdfind' });
    const { tool } = buildFilenameSearchCommand(baseFilename, linux);
    expect(tool).toBe('find');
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
      'mdfind=none',
      'grepv=grep (GNU grep) 3.7',
      'xargsv=xargs (GNU findutils) 4.8.0',
      'os=Linux',
      'nproc=8',
    ].join('\n');
    const tools = parseToolProbeOutput(out);
    expect(tools.rg).toBe('/usr/bin/rg');
    expect(tools.fd).toBe('/usr/bin/fdfind'); // fdfind fallback name
    expect(tools.plocate).toBe('/usr/bin/plocate');
    expect(tools.mdfind).toBeUndefined();
    expect(tools.grepFlavor).toBe('gnu');
    expect(tools.xargsFlavor).toBe('gnu');
    expect(tools.os).toBe('linux');
    expect(tools.nproc).toBe(8);
  });

  it('parses a busybox profile (non-GNU grep, no tools)', () => {
    const out = [
      'rg=none', 'fd=none', 'fdfind=none', 'plocate=none', 'locate=none', 'mdfind=none',
      'grepv=', 'xargsv=', 'os=Linux', 'nproc=1',
    ].join('\n');
    const tools = parseToolProbeOutput(out);
    expect(tools.rg).toBeUndefined();
    expect(tools.grepFlavor).toBe('unknown');
    expect(tools.nproc).toBe(1);
  });

  it('parses a Darwin profile with mdfind', () => {
    const out = ['rg=none', 'fd=none', 'mdfind=/usr/bin/mdfind', 'grepv=', 'os=Darwin', 'nproc=10'].join('\n');
    const tools = parseToolProbeOutput(out);
    expect(tools.os).toBe('darwin');
    expect(tools.mdfind).toBe('/usr/bin/mdfind');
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
    expect(describeStrategy('mdfind', LEGACY_TOOLS)).toBe('darwin-mdfind');
  });
});

describe('review of the search commands', () => {
  const gnu = toolsWith({ os: 'linux', grepFlavor: 'gnu', xargsFlavor: 'gnu', nproc: 8 });

  it('leaves binary files out before anything reads their lines (a zero run is one huge line)', () => {
    for (const fileList of [false, true]) {
      const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/a/x'], fileList }, gnu);
      const check = command.indexOf("grep -lIZ --line-buffered -- '' /dev/null");
      const match = command.indexOf("-- 'foo'");
      expect(check).toBeGreaterThan(-1);
      expect(check).toBeLessThan(match);
    }
  });

  it('takes en_US.UTF-8 where bash finds no C.UTF-8', () => {
    expect(buildContentSearchCommand(baseContent, gnu).command)
      .toContain('LC_ALL=C.UTF-8; export LC_ALL; x=é; [ "${BASH_VERSION:+${#x}}" != 2 ] || LC_ALL=en_US.UTF-8;;');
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
    const list = { ...baseContent, searchPaths: ['/a/x'], fileList: true };
    expect(buildContentSearchCommand({ ...list, caseSensitive: true }, gnu).command).toContain(`"$@"${report('grep')}`);
    expect(buildContentSearchCommand(list, toolsWith({ rg: '/usr/bin/rg' })).command).toContain(`"$@"${report('rg')}`);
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
    const list = buildListEntriesCommand('/srv');
    expect(list.match(/-print0/g)).toHaveLength(2);
    expect(list).not.toMatch(/-print /);
    for (const tools of [LEGACY_TOOLS, toolsWith({ fd: '/usr/bin/fd' })]) {
      const { command } = buildFilenameSearchCommand(baseFilename, tools);
      expect(command).toMatch(/ \| tr '\\n\\000' '\\000\\n' \| head -2000$/);
      expect(command).not.toMatch(/-print /);
    }
  });

  it('never asks Spotlight for a list of files or for every file', () => {
    const mac = toolsWith({ os: 'darwin', mdfind: '/usr/bin/mdfind' });
    expect(buildFilenameSearchCommand({ ...baseFilename, searchPaths: ['/p/only.txt'], fileList: true }, mac).tool).toBe('find');
    expect(buildFilenameSearchCommand({ ...baseFilename, pattern: '' }, mac).tool).toBe('find');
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

  it('puts the list of files into the command once, whatever grep the server has', () => {
    for (const regex of [false, true]) {
      const { command } = buildContentSearchCommand({ ...baseContent, searchPaths: ['/a/x', '/a/y'], fileList: true, regex, pattern: regex ? '(.)\\1' : 'foo' }, LEGACY_TOOLS);
      expect(command.match(/'\/a\/x' '\/a\/y'/g)).toHaveLength(1);
    }
  });

  it('ripgrep: a note about a binary file does not count for the limit', () => {
    const rg = toolsWith({ rg: '/usr/bin/rg' });
    const { command } = buildContentSearchCommand({ ...baseContent, maxResults: 20 }, rg);
    expect(command).toMatch(/ \| '\/usr\/bin\/rg' [^|]*-v [^|]*binary file matches[^|]* \| head -20$/);
    expect(buildContentSearchCommand({ ...baseContent, maxResults: 0 }, rg).command).not.toContain('binary file matches');
  });

  it('a file name never holds a "/": fd would take the pattern for a path', () => {
    const tools = toolsWith({ fd: '/usr/bin/fd', os: 'darwin', mdfind: '/usr/bin/mdfind' });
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
    expect(buildListEntriesCommand('/srv', '*.ts, *')).not.toContain("'*.ts'");
  });
});

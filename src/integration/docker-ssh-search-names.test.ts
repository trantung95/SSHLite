/**
 * What a search finds, on real servers: ripgrep and fd (port 2207), busybox (2208), GNU tools of
 * Debian (2217). The expected results are the ones of the search view of VS Code.
 *
 * Run: npm run test:docker:search-tools
 */
import { SSHConnection } from '../connection/SSHConnection';
import { buildContentSearchCommand, parseSearchStderr } from '../connection/searchCommandBuilder';
import { shCommand } from '../utils/remoteShell';
import { OSServerConfig, createTestConnection, safeDisconnect, setupCredentialServiceMock, setupVscodeMocks } from './multios-helpers';

const server = (os: string): Omit<OSServerConfig, 'port'> => ({ os, host: '127.0.0.1', username: 'testuser', password: 'testpass', hostname: os, shell: 'ash' });
const SERVERS: Array<[string, OSServerConfig]> = [
  ['ripgrep', { ...server('search-tools'), port: 2207 }],
  ['busybox', { ...server('search-busybox'), port: 2208 }],
  ['GNU grep', { ...server('search-gnu'), port: 2217 }],
];
const DIR = '/home/testuser/searchnames';

beforeAll(() => {
  setupCredentialServiceMock();
  setupVscodeMocks();
});

describe.each(SERVERS)('%s', (_name, config) => {
  let conn: SSHConnection;
  beforeAll(async () => {
    conn = await createTestConnection(config);
    await conn.exec(shCommand([
      `chmod -R u+rwx ${DIR} 2>/dev/null; rm -rf ${DIR}; mkdir -p ${DIR} && cd ${DIR}`,
      'mkdir -p names/-d text start app/src/components app/lib/src app/project.git app/.git',
      'printf "x\\nneedle\\n" > names/a:12:b.txt; echo needle > names/a; echo needle > names/-d/in.txt',
      'echo needle > "names/$(printf "br\\351.txt")"; echo needle > "names/$(printf "\\351.log")"',
      'for f in src/index.ts src/components/Button.tsx lib/src/x.ts project.git/f.ts .git/c.ts .ts; do echo needle > app/$f; done',
      'printf "\\357\\273\\277start=1\\r\\nfoo\\r\\n\\r\\nend]\\r\\nfoo.bar x-foo\\r\\nfoobar -rf\\r\\n" > text/crlf.txt',
      '{ head -c 300000 /dev/zero | tr "\\000" a; printf needle; head -c 300000 /dev/zero | tr "\\000" b; echo; } > text/long.js',
      'ln -s nowhere start/dead; ln -s loop start/loop; mkfifo start/pipe; echo needle > start/ok.txt',
      'mkdir start/closed; f=$(printf "start/closed/one\\ntwo.txt"); echo needle > "$f"; chmod 000 "$f"',
      'mkdir zero; printf "needle\\000needle\\n" > "$(printf "zero/one\\ntwo.bin")"; echo needle > "$(printf "zero/one\\ntwo.txt")"',
    ].join('; ')));
  });
  afterAll(async () => {
    if (!conn) return;
    await conn.exec(shCommand(`chmod -R u+rwx ${DIR}; rm -rf ${DIR}`));
    await safeDisconnect(conn);
  });

  const find = async (where: string | string[], query: string, options: Parameters<SSHConnection['searchFiles']>[2] = {}) => {
    let skipped: { missing: string[]; unreadable: string[] } = { missing: [], unreadable: [] };
    const paths = [where].flat().map((p) => `${DIR}/${p}`.replace(/\/$/, ''));
    const rows = await conn.searchFiles(paths, query, { nativeTools: 'auto', maxResults: 0, workers: 2, ...options, onSkipped: (s) => { skipped = s; } });
    const short = (p: string) => p.slice(DIR.length + 1);
    return {
      rows,
      places: rows.map((r) => short(r.path) + (r.line ? `:${r.line}` : '')).sort(),
      missing: skipped.missing.map(short).sort(),
      unreadable: skipped.unreadable.map(short).sort(),
    };
  };

  it('gives the right file and line when a file name looks like "name:12:"', async () => {
    for (const nativeTools of ['auto', 'off'] as const) {
      const { rows, places } = await find('names', 'needle', { nativeTools });
      expect(places).toEqual(['names/-d/in.txt:1', 'names/a:1', 'names/a:12:b.txt:2', 'names/br\ufffd.txt:1', 'names/\ufffd.log:1']);
      expect(rows.every((r) => r.match === 'needle')).toBe(true);
    }
  });

  it.each([
    ['foo$', [2, 5]],
    ['^$', [3]],
    ['\\]$', [4]],
    ['^start=\\w+$', [1]],
    ['foo.$', []],
    ['1\\s$', []],
    ['1[^x]$', []],
  ])('Windows line ends and a byte order mark are no part of the line: %s', async (query, lines) => {
    for (const nativeTools of ['auto', 'off'] as const) {
      const { rows } = await find('text/crlf.txt', query, { regex: true, nativeTools });
      expect(rows.map((r) => r.line)).toEqual(lines);
      expect(rows.some((r) => r.match!.includes('\r'))).toBe(false);
    }
  });

  it.each([['foo', [2, 5]], ['-rf', [6]], ['foo.', [5]], ['o.b', []]])('whole word: %s', async (query, lines) => {
    for (const nativeTools of ['auto', 'off'] as const) {
      expect((await find('text/crlf.txt', query, { wholeWord: true, nativeTools })).rows.map((r) => r.line)).toEqual(lines);
    }
  });

  // A log after a crash. ripgrep leaves such files out, as the search of VS Code does.
  it('a file whose zero bytes come late is text, one that starts with them is not', async () => {
    if (_name === 'busybox') return;
    const lines = (n: number) => `yes ${'x'.repeat(99)} | head -n ${n}`;
    const zeros = 'head -c 50 /dev/zero; echo';
    await conn.exec(shCommand(`mkdir -p ${DIR}/zeros && cd ${DIR}/zeros && `
      + `{ ${lines(1000)}; echo Needle before; ${zeros}; echo Needle after; } > late; ln -s ../zeros/late link; `
      + `{ ${lines(2000)}; ${zeros}; ${lines(2000)}; echo Needle; } > between; { ${lines(20000)}; ${zeros}; echo Needle; } > big; `
      + `{ ${lines(1000)}; echo Needle; } > plain; echo Needle > small; `
      + `{ ${zeros}; ${lines(1000)}; echo Needle; } > binary; { echo Needle; ${zeros}; } > smallbinary; { ${zeros}; ${lines(20000)}; echo Needle; } > bigbinary`));
    const nativeTools = _name === 'ripgrep' ? 'off' as const : 'auto' as const;
    const places = ['between:4002', 'big:20002', 'late:1001', 'late:1003', 'link:1001', 'link:1003', 'plain:1001', 'small:1'].map((p) => `zeros/${p}`);
    for (const options of [{}, { caseSensitive: true }, { wholeWord: true }, { regex: true }]) {
      for (const workers of [1, 3, undefined]) {
        const found = await find('zeros', 'Needle', { ...options, nativeTools, workers });
        expect([options, workers, found.places]).toEqual([options, workers, places]);
      }
    }
  }, 60000);

  it('several processes lose no file', async () => {
    await conn.exec(shCommand(`mkdir -p ${DIR}/many && cd ${DIR}/many && i=0; while [ $i -lt 150 ]; do mkdir d$i; `
      + 'j=0; while [ $j -lt 100 ]; do if [ $((j % 20)) = 7 ]; then echo needle; else echo hay; fi > d$i/some-file-$j.txt; j=$((j+1)); done; i=$((i+1)); done'));
    // Without ripgrep also Alpine runs several greps, in its BusyBox shell
    const probed = await conn.getRemoteSearchTools();
    const tools = jest.spyOn(conn, 'getRemoteSearchTools').mockResolvedValue({ ...probed, rg: undefined });
    for (let round = 0; round < 6; round++) {
      const { places } = await find('many', 'needle', { workers: 2 + (round % 2) * 2 });
      expect(new Set(places).size).toBe(750);
      expect(places).toHaveLength(750);
    }
    tools.mockRestore();
  }, 120000);

  it('several processes lose no file with a very long path or a line break in its name', async () => {
    // Programs on Alpine write 1,024 bytes at a time, so longer names come out in several parts
    await conn.exec(shCommand(`part=$(printf "%0240d" 0); long=$part/$part/$part/$part; mkdir -p ${DIR}/long && cd ${DIR}/long && `
      + 'i=0; while [ $i -lt 60 ]; do mkdir -p d$i/$long; j=0; while [ $j -lt 20 ]; do echo needle > d$i/short-$j; echo needle > "d$i/line\nbreak-$j"; '
      + 'if [ $j = 7 ]; then { yes hay | head -c 100000; echo needle; } > d$i/$long/$part-$j; else echo needle > d$i/$long/$part-$j; fi; j=$((j+1)); done; '
      + 'ln -s $PWD/d$i/short-1 d$i/$long/$part-link; echo hay > d$i/$long/$part-other; i=$((i+1)); done').replace(/\\n/g, '\n'));
    const probed = await conn.getRemoteSearchTools();
    const tools = jest.spyOn(conn, 'getRemoteSearchTools').mockResolvedValue({ ...probed, rg: undefined });
    for (const options of [{}, { filePattern: '[!x]*' }, { regex: true }]) {
      for (const workers of [4, 8]) {
        const { places } = await find('long', 'needle', { ...options, workers });
        expect([new Set(places).size, places.length]).toEqual([60 * 61, 60 * 61]);
        expect(places.filter((p) => !/^long\/d\d+\/(short-|line\nbreak-|(0{240}\/){4}0{240}-)(\d+|link):\d+$/.test(p))).toEqual([]);
      }
    }
    tools.mockRestore();
  }, 120000);

  it('a name with a line break is found with a pattern for a path', async () => {
    await conn.exec(shCommand(`d=${DIR}/breaks/$(printf '\\303\\251'); mkdir -p "$d" && echo needle > "$d/plain" && echo needle > "$d/$(printf 'a\\nb')"`));
    const { places } = await find('breaks', 'needle', { filePattern: '/\u00e9*' });
    expect(places).toEqual(['breaks/\u00e9/a\nb:1', 'breaks/\u00e9/plain:1']);
  });

  it('gives a very long line as the text around the match', async () => {
    const { rows } = await find('text/long.js', 'needle');
    expect(rows).toMatchObject([{ line: 1, cutStart: true, cutEnd: true }]);
    expect(rows[0].match).toMatch(/^a+needleb+$/);
    expect(rows[0].match!.length).toBeLessThanOrEqual(500);
  });

  it.each([true, false])('tells of start paths that cannot be searched (contents: %s)', async (searchContent) => {
    const odd = "no\\such 'folder' \u00e9";
    const { missing, places } = await find(['start/dead', 'start/loop', 'start/pipe', odd, 'start/ok.txt'], searchContent ? 'needle' : 'ok', { searchContent });
    expect(missing).toEqual([odd, 'start/dead', 'start/loop', 'start/pipe'].sort());
    expect(places).toEqual([searchContent ? 'start/ok.txt:1' : 'start/ok.txt']);
  });

  it('an unreadable file with a line break in its name does not fail the search', async () => {
    const { unreadable, places } = await find('start', 'needle');
    expect(unreadable).toEqual(['start/closed/one\ntwo.txt']);
    expect(places).toEqual(['start/ok.txt:1']);
  });

  it('skips a binary file with a line break in its name, as it does others', async () => {
    if (_name === 'busybox') return; // its grep searches every binary file
    expect((await find('zero', 'needle')).places).toEqual(['zero/one\ntwo.txt:1']);
  });

  it('takes an exclude pattern that starts with "-"', async () => {
    const { places } = await find('names', 'n', { searchContent: false, excludePattern: '-d' });
    expect(places).toEqual([]);
    expect((await find('names', 'a', { searchContent: false, excludePattern: '-d' })).places).toEqual(['names/a', 'names/a:12:b.txt']);
  });

  it.each([
    ['src', ['lib/src/x.ts', 'src/components/Button.tsx', 'src/index.ts']],
    ['./src', ['src/components/Button.tsx', 'src/index.ts']],
    [`${DIR}/app/src`, ['src/components/Button.tsx', 'src/index.ts']],
    ['components', ['src/components/Button.tsx']],
    ['src/components', ['src/components/Button.tsx']],
    ['src/*', ['lib/src/x.ts', 'src/components/Button.tsx', 'src/index.ts']],
    ['.ts', ['.ts', 'lib/src/x.ts', 'project.git/f.ts', 'src/index.ts']],
    ['x.ts/, ./src/', ['lib/src/x.ts', 'src/components/Button.tsx', 'src/index.ts']],
    ['./*', ['.ts', 'lib/src/x.ts', 'project.git/f.ts', 'src/components/Button.tsx', 'src/index.ts']],
    ['./', ['.ts', 'lib/src/x.ts', 'project.git/f.ts', 'src/components/Button.tsx', 'src/index.ts']],
  ])('include %s', async (filePattern, expected) => {
    for (const searchContent of [true, false]) {
      for (const nativeTools of ['auto', 'off'] as const) {
        const { places } = await find('app', searchContent ? 'needle' : '.', { searchContent, nativeTools, filePattern, excludePattern: '**/.git' });
        expect(places).toEqual(expected.map((p) => `app/${p}${searchContent ? ':1' : ''}`));
      }
    }
  });

  it.each([
    ['a name with a line break', 'printf "%s\\nneedle\\n" x > "$(printf "killed/killme\\nx")"'],
    ['a large file', '{ yes line | head -n 50000; echo needle; } > killed/killme'],
  ])('tells that a grep was killed on the server: %s', async (_file, create) => {
    if (_name !== 'GNU grep') return;
    // As the kernel does when memory runs out: this grep ends when it is given that file
    const fake = 'case "$*" in *killme*) kill -9 $$;; esac; exec "$REAL" "$@"';
    const { command } = buildContentSearchCommand({
      pattern: 'needle', searchPaths: [`${DIR}/killed`], caseSensitive: false, regex: false, wholeWord: false,
      filePattern: '', excludePattern: '', maxResults: 0, workers: 2,
    }, { ...(await conn.getRemoteSearchTools()), rg: undefined });
    await conn.exec(shCommand(`cd ${DIR} && rm -rf killed fake && mkdir killed fake && ${create} && echo needle > killed/ok`));
    await conn.writeFile(`${DIR}/fake/grep`, Buffer.from(`#!/bin/sh\n${fake}\n`));
    const said = await conn.exec(shCommand(`chmod 755 ${DIR}/fake/grep; REAL=$(command -v grep); export REAL; PATH=${DIR}/fake:$PATH; { ${command}; } 2>&1 >/dev/null; true`));
    expect(parseSearchStderr(said, [`${DIR}/killed`]).toolError).toBe('terminated by signal 9');
  });

  it('file names that are not UTF-8 stay with patterns that look at single letters', async () => {
    expect((await find('names', 'needle', { filePattern: '?.log, br?.txt' })).places).toEqual(['names/br\ufffd.txt:1', 'names/\ufffd.log:1']);
    expect((await find('names', '?.', { searchContent: false, excludePattern: 'a?[0-9]*' })).places)
      .toEqual(['names/-d/in.txt', 'names/br\ufffd.txt', 'names/\ufffd.log']);
  });
});

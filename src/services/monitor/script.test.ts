import { spawnSync } from 'child_process';
import { shCommand } from '../../utils/remoteShell';
import { linesOf, makeNonce, readSections, withSections } from './script';
import { checkScript, slowScript } from './unixCollector';

const N = 'abc';
const read = (output: string) => Object.fromEntries(readSections(output, N));

describe('makeNonce', () => {
  it('is another word each time, long enough not to be guessed', () => {
    const words = Array.from({ length: 1000 }, makeNonce);
    expect(new Set(words).size).toBe(1000);
    expect(Math.min(...words.map((w) => w.length))).toBeGreaterThanOrEqual(16);
  });

  it('means nothing to a shell or to a regular expression', () => {
    for (let i = 0; i < 100; i++) { expect(makeNonce()).toMatch(/^[0-9a-z]+$/); }
  });
});

describe('withSections', () => {
  it('joins everything to one line', () => {
    const script = withSections(N, '\n  E ONE; echo a;\r\n\n\t\tif true; then\n   echo b; fi;\n');
    expect(script).not.toMatch(/[\r\n\t]/);
    expect(script).toMatch(/ E ONE; echo a; if true; then echo b; fi;$/);
  });

  it.each([['check', checkScript], ['slow', slowScript]])('the %s script stays one line in quotes that csh can read', (_name, script) => {
    expect(shCommand(script(N))).not.toMatch(/[\r\n]|[^\\]!/);
  });

  // Not every Windows computer has a POSIX shell in its path
  const hasShell = spawnSync('sh', ['-c', 'exit 0']).status === 0;
  (hasShell ? it : it.skip)('writes what readSections reads, in a real shell', () => {
    const script = withSections(N, 'E ONE; echo "$LC_ALL";\nE EMPTY;\nE TWO2; echo "$L"; echo "===ONE:other===";\nE END;');
    const { stdout } = spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'POSIX' } });
    expect(read(stdout)).toEqual({ ONE: 'C', EMPTY: '', TWO2: 'POSIX\n===ONE:other===', END: '' });
  });
});

describe('readSections', () => {
  it.each<[string, string, Record<string, string>]>([
    ['several lines', '===A:abc===\n1\n2\n===B:abc===\n3\n===END:abc===\n', { A: '1\n2', B: '3', END: '' }],
    ['empty sections next to each other', '===A:abc===\n===B:abc===\n===C:abc===\nx\n', { A: '', B: '', C: 'x\n' }],
    ['a blank line is not lost', '===A:abc===\n\n===B:abc===\n', { A: '', B: '' }],
    ['numbered names', '===UP1:abc===\n1\n===UP2:abc===\n2', { UP1: '1', UP2: '2' }],
    ['text before the first one', 'Welcome to web\n\n===A:abc===\n1', { A: '1' }],
    ['no line break at the end', '===A:abc===\n1\n===END:abc===', { A: '1', END: '' }],
    ['nothing', '', {}],
    ['only a login banner', 'This account is not available.\n', {}],
  ])('%s', (_name, output, expected) => { expect(read(output)).toEqual(expected); });

  it.each([
    ['the word of another check', '===B:abd==='],
    ['no word', '===B==='],
    ['a longer word', '===B:abcd==='],
    ['inside a line', 'php ===B:abc==='],
    ['with text after it', '===B:abc=== php'],
    ['a name that no script uses', '===b c:abc==='],
  ])('text of the server that looks like a mark: %s', (_name, line) => {
    expect(read(`===A:abc===\n1\n${line}\n2\n===END:abc===\n`)).toEqual({ A: `1\n${line}\n2`, END: '' });
  });

  it('keeps what had arrived when the output is cut off anywhere', () => {
    const whole = '===A:abc===\nfirst\n===B:abc===\nsecond\n===END:abc===\n';
    for (let length = 0; length < whole.length; length++) {
      const sections = readSections(whole.slice(0, length), N);
      // Once the next mark is there, a section is complete; END is only there at the very end
      if (sections.has('B')) { expect(sections.get('A')).toBe('first'); }
      if (sections.has('END')) { expect(sections.get('B')).toBe('second'); }
      expect(sections.has('END')).toBe(length >= whole.length - 1);
      expect('second\n===END:abc===').toContain(sections.get('B') ?? '');
    }
  });

  it('finds the marks in output with carriage returns', () => {
    const sections = readSections('===A:abc===\r\none\r\n===B:abc===\r\n===C:abc===\r\ntwo\r\n===END:abc===\r\n', N);
    expect([...sections].map(([name, text]) => [name, text.trim()])).toEqual([['A', 'one'], ['B', ''], ['C', 'two'], ['END', '']]);
  });
});

it('linesOf leaves out blank lines and knows no missing section', () => {
  const sections = readSections('===A:abc===\n\n one\n  \ntwo \n===END:abc===', N);
  expect(linesOf(sections, 'A')).toEqual([' one', 'two ']);
  expect(linesOf(sections, 'END')).toEqual([]);
  expect(linesOf(sections, 'NOPE')).toEqual([]);
});

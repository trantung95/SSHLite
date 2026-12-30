import { findSearchMatch, SearchMatchOptions, withinTime } from './searchMatch';

const found = (line: string, query: string, options?: SearchMatchOptions): string | undefined => {
  const match = findSearchMatch(line, query, options);
  return match && `${match.start}:${line.slice(match.start, match.end)}`;
};

describe('findSearchMatch', () => {
  it.each<[string, string, SearchMatchOptions | undefined, string]>([
    ['value id=12345 end', 'id=\\d+', { regex: true }, '6:id=12345'],
    ['catalog concat cat dog', 'cat', { wholeWord: true }, '15:cat'],
    ['abc Token token TOKEN', 'TOKEN', { caseSensitive: true }, '16:TOKEN'],
    ['İİİ UNIHIT z', 'UNIHIT', undefined, '4:UNIHIT'],
    ['İİİ unihit z', 'UNIHIT', {}, '4:unihit'],
    ['a.b axb', 'x', undefined, '5:x'],
    ['axb a.b (c)', 'a.b (c)', undefined, '4:a.b (c)'],
    // A word is made of letters of any language, digits and _
    ['càphê cà', 'cà', { wholeWord: true }, '6:cà'],
    ['my_cat cat', 'cat', { wholeWord: true }, '7:cat'],
    ['concat xcat1 cat1', 'cat\\d', { wholeWord: true, regex: true }, '13:cat1'],
    // A word ends where the query has a word character at its end, as in VS Code
    ['int foo(int a);', 'foo(', { wholeWord: true }, '4:foo('],
    ['xfoo(1) foo(2)', 'foo(', { wholeWord: true }, '8:foo('],
    ['x->y', '->', { wholeWord: true }, '1:->'],
    ['x->yy x->y', '->y', { wholeWord: true }, '7:->y'],
    ['a$é a$b', '$b', { wholeWord: true }, '5:$b'],
    ['int foo(int a);', 'foo\\(', { wholeWord: true, regex: true }, '4:foo('],
    ['a12 12', '\\d+', { wholeWord: true, regex: true }, '4:12'],
  ])('%s: %s %j', (line, query, options, expected) => {
    expect(found(line, query, options)).toBe(expected);
  });

  it.each([
    ['concat cat', '\\<cat\\>', '7:cat'],
    ['ab 123', '[[:digit:]]+', '3:123'],
    ['ab x_1', '[_x[:digit:]]+', '3:x_1'],
    ['a-b {c} d]', '\\{c}', '4:{c}'],
    ['a {c', '{c', '2:{c'],
    ['a-b', '\\-b', '1:-b'],
    ['é1 x', '\\w+', '0:é1'],
    ['a]b', '[]]', '1:]'],
  ])('grep syntax: %s: %s', (line, query, expected) => {
    expect(found(line, query, { regex: true })).toBe(expected);
  });

  it.each(['(\\w+\\s?)+;', '^(\\w+ ?)*;$'])('an expression that never comes to an end gives up: %s', (query) => {
    const started = Date.now();
    expect(withinTime(50, () => findSearchMatch('word '.repeat(900) + 'end;.', query + '!', { regex: true }))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(withinTime(50, () => findSearchMatch('ab;', '(\\w+\\s?)+;', { regex: true }))).toEqual({ start: 0, end: 3 });
  });

  it.each([['(', { regex: true }], ['[a', { regex: true }], ['a**\\', { regex: true }], ['zzz', {}], ['', {}]])(
    'nothing to select for %s',
    (query, options) => {
      expect(findSearchMatch('a (b) [a', query, options)).toBeUndefined();
    }
  );
});

import { parseRegQuery } from './registry';

const KEY = 'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions';

describe('reg query output', () => {
  it('reads keys, text and numbers, also values over several lines, and drops passwords', () => {
    const output = [
      '',
      `${KEY}\\web%201`,
      '    HostName    REG_SZ    web.example',
      '    PortNumber    REG_DWORD    0x8ae',
      '    UserName    REG_SZ    ',
      '    ProxyTelnetCommand    REG_SZ    first',
      'second',
      '    ProxyPassword    REG_SZ    sup3r',
      'still the password',
      '    Colour0    REG_SZ    1,2,3',
      '',
      `${KEY}\\two`,
      '    HostName    REG_SZ    a    b',
      '',
    ].join('\r\n');
    const keys = parseRegQuery(output);
    expect(keys.map((k) => [k.path, [...k.values]])).toEqual([
      [`${KEY}\\web%201`, [['HostName', 'web.example'], ['PortNumber', 2222], ['UserName', ''], ['ProxyTelnetCommand', 'first\nsecond']]],
      [`${KEY}\\two`, [['HostName', 'a    b']]],
    ]);
  });
});

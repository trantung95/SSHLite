import { parseRegQuery, windowsCodePage } from './registry';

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

describe('the code page of this Windows', () => {
  const answer = (acp?: string) =>
    windowsCodePage(async () => [{ path: 'HKEY_LOCAL_MACHINE\\...\\CodePage', values: new Map(acp ? [['ACP', acp]] : []) }]);

  it('is given by a name TextDecoder knows', async () => {
    for (const acp of ['874', '932', '936', '949', '950', '1250', '1252', '1258', '65001']) {
      const name = await answer(acp);
      expect(name).toBeDefined();
      expect(() => new TextDecoder(name)).not.toThrow();
    }
  });

  it('is unknown when the registry does not say or cannot be read', async () => {
    expect(await answer()).toBeUndefined();
    expect(await answer('437')).toBeUndefined();
    expect(await windowsCodePage(async () => undefined)).toBeUndefined();
    expect(await windowsCodePage(async () => { throw new Error('denied'); })).toBeUndefined();
  });
});

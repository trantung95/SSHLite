import { Findings } from './common';
import { addFilezillaSites } from './filezilla';

const file = (servers: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<FileZilla3 version="3.66.5" platform="windows">\n  <Servers>\n${servers}\n  </Servers>\n</FileZilla3>\n`;

function server(fields: Record<string, string | number>): string {
  const inner = Object.entries(fields).map(([tag, value]) => `<${tag}>${value}</${tag}>`).join('\n');
  return `<Server>\n${inner}\n</Server>`;
}

function read(xml: string): Findings {
  const findings = new Findings();
  addFilezillaSites(xml, findings);
  return findings;
}

describe('FileZilla sites', () => {
  it('reads SFTP sites, nested folders become the group, entities are decoded', () => {
    const found = read(file(`<Folder expanded="1">Kh&#xE1;ch h&#224;ng
      <Folder>A &amp; B
        ${server({ Host: 'sftp.example', Port: 2222, Protocol: 1, User: 'deploy', Logontype: 1, Name: 'M&#225;y &lt;1&gt;' })}
      </Folder>
    </Folder>
    ${server({ Host: 'key.example', Port: 22, Protocol: 1, User: 'u', Logontype: 5, Keyfile: 'C:\\k\\id', Name: 'keyed' })}`));
    expect(found.connections).toEqual([
      { name: 'Máy <1>', group: 'Khách hàng/A & B', host: 'sftp.example', port: 2222, username: 'deploy' },
      { name: 'keyed', host: 'key.example', port: 22, username: 'u', privateKeyPath: 'C:\\k\\id' },
    ]);
  });

  it('maps the FTP kinds to plain FTP or FTP with TLS', () => {
    const site = (Protocol: number, Name: string) => server({ Host: `${Name}.example`, Port: 21, Protocol, User: 'u', Name });
    const found = read(file([site(0, 'normal'), site(4, 'explicit'), site(6, 'insecure'), site(3, 'implicit'), site(7, 's3')].join('')));
    expect(found.connections.map((c) => [c.name, c.connectionType, c.secure ?? false])).toEqual([
      ['normal', 'ftp', true], ['explicit', 'ftp', true], ['insecure', 'ftp', false],
    ]);
    expect(found.leftOut).toEqual([
      { name: 'implicit', reason: 'uses implicit FTPS, which SSH Lite does not support' },
      { name: 's3', reason: 'uses a protocol SSH Lite does not support' },
    ]);
    expect(found.warnings.join()).toContain('"normal": FileZilla used TLS only if the server offered it');
  });

  it('reads anonymous sites and sites with names in the old place', () => {
    const found = read(file(`${server({ Host: 'pub.example', Port: 21, Protocol: 0, Logontype: 0 })}
      <Server><Host>old.example</Host><User>u</User><Protocol>1</Protocol> Old style </Server>`));
    expect(found.connections).toEqual([
      { name: 'pub.example', connectionType: 'ftp', secure: true, anonymous: true, host: 'pub.example', port: 21, username: 'anonymous' },
      { name: 'Old style', host: 'old.example', port: 22, username: 'u' },
    ]);
  });

  it('keeps IPv6, user@host and a site without user', () => {
    const found = read(file([
      server({ Host: '2001:db8::2', Protocol: 1, User: 'u', Name: 'six' }),
      server({ Host: 'root@typed.example', Protocol: 1, User: '', Name: 'typed' }),
      server({ Host: 'nouser.example', Protocol: 1, Logontype: 2, Name: 'ask' }),
    ].join('')));
    expect(found.connections).toEqual([
      { name: 'six', host: '2001:db8::2', port: 22, username: 'u' },
      { name: 'typed', host: 'typed.example', port: 22, username: 'root' },
      { name: 'ask', host: 'nouser.example', port: 22, username: '', isEndpoint: true },
    ]);
  });

  it('never keeps a password', () => {
    const found = read(file(server({ Host: 'h', Protocol: 1, User: 'u', Pass: 'sup3r', Name: 'a' }).replace('<Pass>', '<Pass encoding="base64">')));
    expect(found.connections).toHaveLength(1);
    expect(JSON.stringify(found)).not.toContain('sup3r');
  });

  it.each([
    ['<!DOCTYPE x [<!ENTITY a "aaaa">]><FileZilla3><Servers/></FileZilla3>', 'DOCTYPE'],
    ['<FileZilla3><Servers><!ENTITY a "b"></Servers></FileZilla3>', 'DOCTYPE'],
    ['<FileZilla3><Servers><Server><Host>h</Host>', 'broken'],
    ['<FileZilla3><Servers></Server></Servers></FileZilla3>', 'broken'],
    ['{"json": true}', 'not a FileZilla'],
    ['<html></html>', 'not a FileZilla'],
  ])('refuses %j', (xml, reason) => {
    expect(() => read(xml)).toThrow(reason);
  });

  it('reads a very large file and a very deep folder tree', () => {
    const many = Array.from({ length: 20000 }, (_, i) => server({ Host: `h${i}`, Protocol: 1, User: 'u', Name: `s${i}` })).join('');
    expect(read(file(many)).connections).toHaveLength(20000);
  });

  it('keeps the connections of a very deep folder tree, with a shortened group name, and says so', () => {
    const deep = '<Folder>f'.repeat(20000) + server({ Host: 'h', Protocol: 1, User: 'u' }) + '</Folder>'.repeat(20000);
    const found = read(file(deep));
    expect(found.connections).toHaveLength(1);
    expect(found.connections[0].group).toBe(Array(50).fill('f').join('/'));
    expect(found.warnings).toEqual(['Folders are nested more than 50 deep: the deeper folder names are not part of the group name.']);
  });

  it('keeps entity names it does not know as they are written', () => {
    const found = read(file(server({ Host: 'h', Protocol: 1, User: 'u', Name: 'a &constructor; &toString; &amp; b' })));
    expect(found.connections[0].name).toBe('a &constructor; &toString; & b');
  });
});

// Sync code cannot be interrupted by a test timeout, so the time itself is checked
it.each([
  ['comments', '<!--'.repeat(60000)],
  ['processing instructions', '<?'.repeat(60000)],
  ['password tags', '<Pass>'.repeat(60000)],
  ['half password tags', '<Pass'.repeat(60000)],
  ['one endless tag name', `<${'a'.repeat(100000)}`],
])('gives up fast on a file of unclosed %s', (_what, tail) => {
  const hostile = `<FileZilla3><Servers>${tail}`;
  const start = Date.now();
  expect(() => addFilezillaSites(hostile, new Findings())).toThrow('broken or cut off');
  expect(Date.now() - start).toBeLessThan(1000);
});

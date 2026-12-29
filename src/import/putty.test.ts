import { Findings } from './common';
import { addPuttySessions, puttySessionsFromRegistry, parseUnixSession } from './putty';
import { parseRegFile } from './regFile';

const KEY = 'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions';

/** A .reg file as regedit writes it. */
function reg(sessions: Array<[string, string[]]>): string {
  return ['Windows Registry Editor Version 5.00', '', `[${KEY}]`, '',
    ...sessions.flatMap(([name, lines]) => [`[${KEY}\\${name}]`, ...lines, ''])].join('\r\n');
}

const dword = (name: string, n: number) => `"${name}"=dword:${n.toString(16).padStart(8, '0')}`;
const text = (name: string, v: string) => `"${name}"="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function read(content: string): Findings {
  const findings = new Findings();
  addPuttySessions(puttySessionsFromRegistry(parseRegFile(content)), findings);
  return findings;
}

describe('PuTTY sessions', () => {
  it('reads name, host, port, user and key file', () => {
    const found = read(reg([['web%201', [text('HostName', 'web.example'), dword('PortNumber', 2222), text('UserName', 'deploy'),
      text('Protocol', 'ssh'), text('PublicKeyFile', 'C:\\keys\\a "b".ppk')]]]));
    expect(found.connections).toEqual([
      { name: 'web 1', host: 'web.example', port: 2222, username: 'deploy', privateKeyPath: 'C:\\keys\\a "b".ppk' },
    ]);
    expect(found.leftOut).toEqual([]);
  });

  it('decodes names that are UTF-8 or Windows code page bytes', () => {
    const found = read(reg([
      ['M%C3%A1y%20ch%E1%BB%A7', [text('HostName', 'a'), text('UserName', 'u')]],
      ['caf%E9', [text('HostName', 'b'), text('UserName', 'u')]],
    ]));
    expect(found.connections.map((c) => c.name)).toEqual(['Máy chủ', 'café']);
  });

  it('takes port 22 when none is set, IPv6 addresses, and user@host from the host field', () => {
    const found = read(reg([
      ['v6', [text('HostName', '[2001:db8::1]'), text('UserName', 'u')]],
      ['typed', [text('HostName', 'root@box.example'), text('UserName', 'ignored')]],
    ]));
    expect(found.connections).toEqual([
      { name: 'v6', host: '2001:db8::1', port: 22, username: 'u' },
      { name: 'typed', host: 'box.example', port: 22, username: 'root' },
    ]);
  });

  it('keeps a session without user as a server without accounts', () => {
    const found = read(reg([['bare', [text('HostName', 'h'), text('UserName', '')]]]));
    expect(found.connections).toEqual([{ name: 'bare', host: 'h', port: 22, username: '', isEndpoint: true }]);
  });

  it('names what it leaves out and why, and skips the empty default session silently', () => {
    const found = read(reg([
      ['Default%20Settings', [text('HostName', '')]],
      ['serial', [text('Protocol', 'serial'), text('HostName', 'x')]],
      ['empty', [text('HostName', '')]],
      ['spaces', [text('HostName', 'two words'), text('UserName', 'u')]],
      ['option', [text('HostName', '-oProxyCommand=x'), text('UserName', 'u')]],
      ['port', [text('HostName', 'h'), dword('PortNumber', 70000), text('UserName', 'u')]],
      ['one', [text('HostName', 'same'), text('UserName', 'u')]],
      ['two', [text('HostName', 'same'), text('UserName', 'u')]],
    ]));
    expect(found.connections.map((c) => c.name)).toEqual(['one']);
    expect(found.leftOut).toEqual([
      { name: 'serial', reason: 'not an SSH session (serial)' },
      { name: 'empty', reason: 'no host name' },
      { name: 'spaces', reason: 'the host name cannot be used' },
      { name: 'option', reason: 'the host name cannot be used' },
      { name: 'port', reason: 'wrong port' },
      { name: 'two', reason: 'same server and user as "one"' },
    ]);
  });

  it('never keeps a password', () => {
    const content = reg([['s', [text('HostName', 'h'), text('UserName', 'u'), text('Password', 'sup3r'),
      dword('ProxyMethod', 3), text('ProxyHost', 'p'), text('ProxyPassword', 'sup3r')]]]);
    const parsed = parseRegFile(content);
    expect(JSON.stringify(parsed.map((k) => [...k.values]))).not.toContain('sup3r');
  });

  it('keeps values that go over several lines apart from the next value', () => {
    const found = read(reg([['s', [text('HostName', 'h'), '"ProxyTelnetCommand"="line one', 'line two"', text('UserName', 'u')]]]));
    expect(found.connections).toHaveLength(1);
    expect(found.connections[0].username).toBe('u');
  });

  it('says so when the file is cut off inside a value', () => {
    const cut = reg([['s', [text('HostName', 'h')]]]) + '\r\n"ProxyTelnetCommand"="never closed';
    expect(() => parseRegFile(cut)).toThrow('cut off or broken');
  });

  it('refuses a file that is not a registry export', () => {
    expect(() => parseRegFile('<xml/>')).toThrow('not a Windows registry export');
    expect(() => parseRegFile('')).toThrow('not a Windows registry export');
  });

  it('reads many sessions', () => {
    const many = Array.from({ length: 5000 }, (_, i): [string, string[]] => [`s${i}`, [text('HostName', `h${i}`), text('UserName', 'u')]]);
    expect(read(reg(many)).connections).toHaveLength(5000);
  });

  it('reads the session files of PuTTY on Linux', () => {
    const findings = new Findings();
    addPuttySessions([parseUnixSession('lab%20one', 'HostName=10.0.0.1\nPortNumber=2200\nUserName=me\nProtocol=ssh\nPassword=no\nPublicKeyFile=/home/me/k.ppk\n')], findings);
    expect(findings.connections).toEqual([{ name: 'lab one', host: '10.0.0.1', port: 2200, username: 'me', privateKeyPath: '/home/me/k.ppk' }]);
  });

  describe('proxy settings', () => {
    const session = (...more: string[]): [string, string[]] => ['s', [text('HostName', 'inner'), text('UserName', 'u'), ...more]];
    const one = (...more: string[]) => read(reg([session(...more)]));
    const proxy = [text('ProxyHost', 'gw.example'), dword('ProxyPort', 1085), text('ProxyUsername', 'me @x')];

    it('turns SOCKS5 and HTTP proxies into a proxy address with the user but no password', () => {
      expect(one(dword('ProxyMethod', 2), ...proxy).connections[0].proxyUrl).toBe('socks5://me%20%40x@gw.example:1085');
      expect(one(dword('ProxyMethod', 3), text('ProxyHost', '::1'), dword('ProxyPort', 3128)).connections[0].proxyUrl).toBe('http://[::1]:3128');
    });

    it('reads the settings of older PuTTY versions', () => {
      expect(one(dword('ProxyType', 1), ...proxy).connections[0].proxyUrl).toContain('http://');
      expect(one(dword('ProxyType', 2), dword('ProxySOCKSVersion', 5), ...proxy).connections[0].proxyUrl).toContain('socks5://');
      expect(one(dword('ProxyType', 2), dword('ProxySOCKSVersion', 4), ...proxy).leftOut[0].reason).toContain('SOCKS4');
      expect(one(dword('ProxyType', 3), ...proxy).leftOut[0].reason).toContain('Telnet');
      expect(one(dword('ProxyType', 4), text('ProxyTelnetCommand', 'nc %host %port')).connections[0].proxyCommand).toBe('nc %h %p');
    });

    it('turns "SSH to proxy and use port forwarding" into a jump host', () => {
      expect(one(dword('ProxyMethod', 6), text('ProxyHost', 'bastion'), dword('ProxyPort', 22), text('ProxyUsername', 'jump')).connections[0].proxyJump).toBe('jump@bastion');
      expect(one(dword('ProxyMethod', 6), text('ProxyHost', 'bastion'), dword('ProxyPort', 2201)).connections[0].proxyJump).toBe('bastion:2201');
    });

    it('takes the jump host from another saved session of that name', () => {
      const found = read(reg([
        ['the%20gate', [text('HostName', 'gate.example'), dword('PortNumber', 2201), text('UserName', 'g'), text('PublicKeyFile', 'C:\\g.ppk')]],
        session(dword('ProxyMethod', 6), text('ProxyHost', 'the gate'), dword('ProxyPort', 22)),
      ]));
      expect(found.connections[1].proxyJump).toBe('g@gate.example:2201');
      // The gate is in the list with its key: nothing to say
      expect(found.finish().connections.map((c) => c.name)).toEqual(['the gate', 's']);
      expect(found.warnings).toEqual([]);
    });

    it('adds the jump host with its key when the list has no entry for that user', () => {
      const found = read(reg([
        ['gate', [text('HostName', 'gate.example'), text('UserName', 'g'), text('PublicKeyFile', 'C:\\g.ppk')]],
        session(dword('ProxyMethod', 6), text('ProxyHost', 'gate'), text('ProxyUsername', 'other')),
      ])).finish();
      expect(found.connections.slice(1)).toEqual([
        { name: 's', host: 'inner', port: 22, username: 'u', proxyJump: 'other@gate.example' },
        { name: 'Jump host gate.example', host: 'gate.example', port: 22, username: 'other', privateKeyPath: 'C:\\g.ppk' },
      ]);
      expect(found.warnings).toEqual(['"Jump host gate.example" is added to the list because "s" goes through it with a key file.']);
    });

    it('follows a jump host that has a jump host itself, but not in a circle', () => {
      const via = (name: string, gate: string): [string, string[]] =>
        [name, [text('HostName', `${name}.example`), text('UserName', name), dword('ProxyMethod', 6), text('ProxyHost', gate)]];
      const found = read(reg([via('c', 'b'), via('b', 'a'), ['a', [text('HostName', 'a.example'), text('UserName', 'a')]], via('x', 'y'), via('y', 'x')]));
      expect(found.connections.map((c) => [c.name, c.proxyJump])).toEqual([['c', 'a@a.example,b@b.example'], ['b', 'a@a.example'], ['a', undefined]]);
      expect(found.leftOut).toEqual(['x', 'y'].map((name) => ({ name, reason: 'its jump hosts lead back to each other' })));
    });

    it('turns a local proxy command into a proxy command with %h %p %r', () => {
      const command = 'C:\\\\tools\\\\nc.exe -X 5 -x %proxyhost:%proxyport --user=%user %HOST %port 100%% %x\\n';
      const found = one(dword('ProxyMethod', 5), text('ProxyTelnetCommand', command), text('ProxyHost', 'gw'));
      expect(found.connections[0].proxyCommand).toBe('C:\\tools\\nc.exe -X 5 -x gw:80 --user=%r %h %p 100%% %%x');
    });

    it('puts the proxy user in the command when one is set', () => {
      const found = one(dword('ProxyMethod', 5), text('ProxyTelnetCommand', 'relay %user@%host'), text('ProxyUsername', 'a%b'));
      expect(found.connections[0].proxyCommand).toBe('relay a%%b@%h');
    });

    it.each([
      [[dword('ProxyMethod', 1), ...proxy], 'SOCKS4'],
      [[dword('ProxyMethod', 4), ...proxy], 'Telnet'],
      [[dword('ProxyMethod', 7), ...proxy], 'command on the proxy'],
      [[dword('ProxyMethod', 2)], 'proxy without a host'],
      [[dword('ProxyMethod', 5), text('ProxyTelnetCommand', 'x --pw %pass')], 'password'],
      [[dword('ProxyMethod', 5), text('ProxyTelnetCommand', 'one\\ntwo %host')], 'several lines'],
      [[dword('ProxyMethod', 5), text('ProxyTelnetCommand', '')], 'proxy command'],
      [[dword('ProxyMethod', 6), text('ProxyHost', 'a,b')], 'jump host'],
    ])('leaves out a session whose proxy SSH Lite cannot use: %j', (lines, reason) => {
      const found = one(...lines);
      expect(found.connections).toEqual([]);
      expect(found.leftOut[0].reason).toContain(reason);
    });
  });
});

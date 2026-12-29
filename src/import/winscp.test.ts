import { decodeText, Findings } from './common';
import { addWinscpSessions, winscpSessionsFromIni, winscpSessionsFromRegistry } from './winscp';
import { parseRegFile } from './regFile';

function read(ini: string): Findings {
  const findings = new Findings();
  addWinscpSessions(winscpSessionsFromIni(ini), findings);
  return findings;
}

const session = (name: string, ...lines: string[]) => [`[Sessions\\${name}]`, ...lines, ''].join('\r\n');

describe('WinSCP sessions', () => {
  it('reads SFTP and SCP sites, folders become the group', () => {
    const found = read([
      '[Configuration]', 'Version=6',
      session('Default%20Settings', 'HostName='),
      session('Work/Web%20servers/web%201', 'HostName=web.example', 'PortNumber=2222', 'UserName=deploy', 'PublicKeyFile=C:%5Ckeys%5Cid.ppk', 'Password=A35C'),
      session('copy', 'HostName=old.example', 'UserName=root', 'FSProtocol=0'),
    ].join('\r\n'));
    expect(found.connections).toEqual([
      { name: 'web 1', group: 'Work/Web servers', host: 'web.example', port: 2222, username: 'deploy', privateKeyPath: 'C:\\keys\\id.ppk' },
      { name: 'copy', host: 'old.example', port: 22, username: 'root' },
    ]);
    expect(found.leftOut).toEqual([]);
    expect(JSON.stringify(found)).not.toContain('A35C');
  });

  it('decodes Vietnamese names saved as UTF-8 with a mark, also in a file saved with a mark', () => {
    const bytes = Buffer.from('\uFEFF' + session('%EF%BB%BFM%C3%A1y%20ch%E1%BB%A7/c%C6%A1%20s%E1%BB%9F', 'HostName=h', 'UserName=%EF%BB%BFT%C3%B9ng'), 'utf8');
    const [connection] = read(decodeText(bytes)).connections;
    expect(connection).toMatchObject({ group: 'Máy chủ', name: 'cơ sở', username: 'Tùng' });
  });

  it('reads FTP sites with and without encryption', () => {
    const found = read([
      session('plain', 'HostName=f1', 'UserName=me', 'FSProtocol=5'),
      session('tls', 'HostName=f2', 'PortNumber=2121', 'UserName=me', 'FSProtocol=5', 'Ftps=3'),
      session('anon', 'HostName=f3', 'UserName=anonymous', 'FSProtocol=5'),
      session('implicit', 'HostName=f4', 'UserName=me', 'FSProtocol=5', 'Ftps=1'),
    ].join(''));
    expect(found.connections).toEqual([
      { name: 'plain', connectionType: 'ftp', host: 'f1', port: 21, username: 'me' },
      { name: 'tls', connectionType: 'ftp', secure: true, host: 'f2', port: 2121, username: 'me' },
      { name: 'anon', connectionType: 'ftp', anonymous: true, host: 'f3', port: 21, username: 'anonymous' },
    ]);
    expect(found.leftOut).toEqual([{ name: 'implicit', reason: 'uses implicit FTPS, which SSH Lite does not support' }]);
  });

  it('names what it leaves out', () => {
    const found = read([
      session('dav', 'HostName=d', 'FSProtocol=6'),
      session('bucket', 'HostName=s3.example', 'FSProtocol=7'),
      session('ws/0001', 'HostName=w', 'IsWorkspace=1'),
      session('nohost', 'UserName=u'),
      session('ftp-proxy', 'HostName=f', 'UserName=u', 'FSProtocol=5', 'ProxyMethod=2', 'ProxyHost=p'),
      session('socks4', 'HostName=h', 'UserName=u', 'ProxyMethod=1', 'ProxyHost=p'),
    ].join(''));
    expect(found.connections).toEqual([]);
    expect(found.leftOut.map((l) => `${l.name}: ${l.reason}`)).toEqual([
      'dav: WebDAV, which SSH Lite does not support',
      'bucket: Amazon S3, which SSH Lite does not support',
      'ws/0001: a saved workspace, not a server',
      'nohost: no host name',
      'ftp-proxy: FTP through a proxy or tunnel, which SSH Lite does not support',
      'socks4: uses a SOCKS4 proxy, which SSH Lite does not support',
    ]);
  });

  it('turns a tunnel into a jump host and a proxy into a proxy address', () => {
    const found = read([
      session('tunnel', 'HostName=in', 'UserName=u', 'Tunnel=1', 'TunnelHostName=gate', 'TunnelPortNumber=2200', 'TunnelUserName=g', 'TunnelPublicKeyFile=C:%5Cg.ppk', 'ProxyMethod=2', 'ProxyHost=p'),
      session('socks', 'HostName=in2', 'UserName=u', 'ProxyMethod=2', 'ProxyHost=p', 'ProxyPort=1080', 'ProxyUsername=me', 'ProxyPassword=x'),
      session('local', 'HostName=in3', 'UserName=u', 'ProxyMethod=5', 'ProxyTelnetCommand=nc %host %port'),
    ].join(''));
    expect(found.connections.map((c) => c.proxyJump ?? c.proxyUrl ?? c.proxyCommand)).toEqual(['g@gate:2200', 'socks5://me@p:1080', 'nc %h %p']);
    expect(found.warnings).toEqual([
      '"tunnel": it also has a proxy setting, which is not imported; only the tunnel is.',
    ]);
    expect(found.finish().connections.at(-1)).toEqual({ name: 'Jump host gate', host: 'gate', port: 2200, username: 'g', privateKeyPath: 'C:\\g.ppk' });
  });

  it('names the folder in messages, because two folders can hold the same name', () => {
    const found = read([
      session('A/web', 'HostName=h1', 'UserName=u', 'RemoteDirectory=/srv'),
      session('B/web', 'HostName=h2', 'UserName=u'),
      session('C/web', 'HostName=h1', 'UserName=u'),
      session('D/web', 'HostName=h3', 'UserName=u', 'Tunnel=1', 'TunnelHostName=gate', 'TunnelUserName=g', 'TunnelPublicKeyFile=k.ppk'),
    ].join('')).finish();
    expect(found.leftOut).toEqual([{ name: 'C/web', reason: 'same server and user as "A/web"' }]);
    expect(found.warnings).toEqual([
      '"Jump host gate" is added to the list because "D/web" goes through it with a key file.',
      'Not imported: the start folder of "A/web".',
    ]);
    expect(found.connections.map((c) => c.name)).toEqual(['web', 'web', 'web', 'Jump host gate']);
  });

  it('reads the registry, where values are escaped as in the file', () => {
    const reg = ['Windows Registry Editor Version 5.00', '',
      '[HKEY_CURRENT_USER\\Software\\Martin Prikryl\\WinSCP 2\\Sessions\\Lab/box%201]',
      '"HostName"="h"', '"UserName"="100%2541"', '"PortNumber"=dword:00000016'].join('\r\n');
    const findings = new Findings();
    addWinscpSessions(winscpSessionsFromRegistry(parseRegFile(reg)), findings);
    expect(findings.connections).toEqual([{ name: 'box 1', group: 'Lab', host: 'h', port: 22, username: '100%41' }]);
  });

  it('refuses a file without any session section and reads a very large one', () => {
    expect(() => read('just some text')).toThrow('no WinSCP sites');
    expect(read(Array.from({ length: 5000 }, (_, i) => session(`s${i}`, `HostName=h${i}`, 'UserName=u')).join('')).connections).toHaveLength(5000);
  });
});

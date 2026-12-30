/** Files written by PuTTY, WinSCP and FileZilla themselves, see fixtures/README.md. */
import * as fs from 'fs';
import * as path from 'path';
import { decodeText, Findings, FoundConnection } from './common';
import { addFilezillaSites } from './filezilla';
import { addPuttySessions, parseUnixSession, puttySessionsFromRegistry } from './putty';
import { parseRegFile } from './regFile';
import { parseRegQuery } from './registry';
import { addWinscpSessions, winscpSessionsFromIni, winscpSessionsFromRegistry } from './winscp';

const folder = path.join(__dirname, 'fixtures');
const read = (file: string, codePage?: string) => decodeText(fs.readFileSync(path.join(folder, file)), codePage);

function find(add: (findings: Findings) => void) {
  const findings = new Findings();
  add(findings);
  findings.finish();
  expect(JSON.stringify(findings)).not.toMatch(/made-up|A35C/); // passwords, accounts and commands
  return {
    connections: new Map(findings.connections.map(({ name, ...rest }) => [name, rest as Omit<FoundConnection, 'name'>])),
    leftOut: Object.fromEntries(findings.leftOut.map((entry) => [entry.name, entry.reason])),
    warnings: findings.warnings,
  };
}

describe('PuTTY', () => {
  const windows = (file: string, codePage?: string) =>
    find((findings) => addPuttySessions(puttySessionsFromRegistry(parseRegFile(read(file)), codePage), findings));

  it('imports every session of a registry export or says why not', () => {
    const { connections, leftOut, warnings } = windows('putty/putty.reg');
    expect(Object.fromEntries(connections)).toEqual({
      'Web 1 (key)': { host: 'web.example', port: 2222, username: 'deploy', privateKeyPath: 'C:\\keys\\lab key.ppk' },
      'a/b\\c * 50% "q" [x]': { host: 'i.example', port: 22, username: '', isEndpoint: true },
      // PuTTY itself replaced the letters its code page does not have
      'Tên: Ðà N?ng ?? é': { host: '2001:db8::7', port: 22, username: 'me' },
      Gate: { host: 'gate.example', port: 22, username: 'jump' },
      'Jump by address': { host: 'inner.example', port: 22, username: 'app', proxyJump: 'hopper@jump.example:2200' },
      'Jump by session': { host: 'inner2.example', port: 22, username: 'app', proxyJump: 'jump@gate.example' },
      'Socks 5': { host: 'a.example', port: 22, username: 'app', proxyUrl: 'socks5://proxy%20user@socks.example:1080' },
      'HTTP proxy': { host: 'c.example', port: 22, username: 'app', proxyUrl: 'http://web-proxy.example:3128' },
      'Local command': { host: 'h.example', port: 22, username: 'root', proxyCommand: 'C:\\tools\\nc.exe -X connect proxy %h %p' },
      'Starts a command': { host: 'cmd.example', port: 22, username: 'app' },
    });
    expect(leftOut).toEqual({
      'Old telnet': 'not an SSH session (telnet)',
      'Socks 4': expect.stringContaining('SOCKS4'),
      'Telnet proxy': expect.stringContaining('Telnet proxy'),
      'Command on proxy': expect.stringContaining('runs a command on the proxy'),
      'Subsystem on proxy': expect.stringContaining('runs a command on the proxy'),
      'Single backslashes': expect.stringContaining('a backslash is written \\\\'),
    });
    expect(warnings).toEqual([
      'Not imported: the command that runs after the login of "Starts a command".',
      'Not imported: the agent forwarding of "Starts a command".',
      'Not imported: the X11 forwarding of "Starts a command".',
      'Not imported: the port forwardings of "Web 1 (key)".',
    ]);
  });

  it.each([
    ['putty/putty-ru.reg', 'windows-1251', 'Сервер в Москве'],
    ['putty/putty-ja.reg', 'shift_jis', '東京サーバー 表'], // letters whose second byte is a plain character
  ])('reads the names of %s with the code page of that Windows', (file, codePage, name) => {
    expect([...windows(file, codePage).connections.keys()]).toEqual([name]);
  });

  it('imports the session files of PuTTY on Linux', () => {
    const { connections, leftOut, warnings } = find((findings) =>
      addPuttySessions(fs.readdirSync(path.join(folder, 'putty/unix')).map((name) => parseUnixSession(name, read(`putty/unix/${name}`))), findings));
    expect(Object.fromEntries(connections)).toEqual({
      'Tên: Đà Nẵng 日本': { host: 'gate.example', port: 22, username: 'root' },
      'Web 1 (key)': { host: 'web.example', port: 2222, username: 'deploy', privateKeyPath: '/keys/lab.ppk' },
    });
    expect(leftOut).toEqual({});
    expect(warnings).toEqual(['Not imported: the port forwardings of "Web 1 (key)".']);
  });
});

describe('WinSCP', () => {
  it('imports every site of WinSCP.ini or says why not', () => {
    const { connections, leftOut, warnings } = find((findings) => addWinscpSessions(winscpSessionsFromIni(read('winscp/WinSCP.ini')), findings));
    expect(Object.fromEntries(connections)).toEqual({
      'Web 1': { group: 'Production', host: 'web.example', port: 2222, username: 'deploy', privateKeyPath: 'C:\\keys\\lab key.ppk' },
      'Tên Đà Nẵng 日本': { group: 'Production/Database', host: 'db.example', port: 22, username: 'root' },
      'Café #50% [x] = y': { host: 'cafe.example', port: 22, username: 'app', privateKeyPath: 'C:\\keys\\lab key.ppk' },
      'Key path': { host: 'letters.example', port: 22, username: 'tést', privateKeyPath: 'C:\\keys\\khóa ?.ppk' },
      'Public files': { connectionType: 'ftp', anonymous: true, host: 'ftp.example', port: 21, username: 'anonymous' },
      'FTP explicit TLS': { connectionType: 'ftp', secure: true, host: 'ftpes.example', port: 21, username: 'web' },
      'FTP TLS 2': { connectionType: 'ftp', secure: true, host: 'tls2.example', port: 21, username: 'web' },
      'Through tunnel': { host: 'inner.example', port: 22, username: 'app', proxyJump: 'hopper@gate.example:2200' },
      'Jump host gate.example': { host: 'gate.example', port: 2200, username: 'hopper', privateKeyPath: 'C:\\keys\\lab key.ppk' },
      'Tunnel and proxy': { host: 'both.example', port: 22, username: 'app', proxyJump: 'hopper@gate.example' },
      'Socks 5': { host: 'a.example', port: 22, username: 'app', proxyUrl: 'socks5://me@socks.example:1080' },
      'HTTP proxy': { host: 'b.example', port: 22, username: 'app', proxyUrl: 'http://web-proxy.example:3128' },
      'Local command': { host: 'd.example', port: 22, username: 'app', proxyCommand: 'nc -X connect %h %p' },
      'IPv6 and password': { host: '2001:db8::7', port: 2222, username: 'me' },
      'With saved password': { host: 'pw.example', port: 22, username: 'me' },
      'nouser.example': { host: 'nouser.example', port: 22, username: '', isEndpoint: true },
      'More settings': { host: 'more.example', port: 22, username: 'app' },
    });
    expect(leftOut).toEqual({
      'FTP implicit TLS': expect.stringContaining('implicit FTPS'),
      'Web folder': expect.stringContaining('WebDAV'),
      Bucket: expect.stringContaining('Amazon S3'),
      'Socks 4': expect.stringContaining('SOCKS4'),
      'FTP through proxy': expect.stringContaining('FTP through a proxy'),
      'Percent signs': expect.stringContaining('several lines'), // C:\nc.exe: WinSCP reads \n as a new line too
      'Tunnel percent': expect.stringContaining('user name SSH Lite cannot use'), // a space in the user name
    });
    expect(warnings).toEqual([
      expect.stringMatching(/^"Tunnel and proxy".*only the tunnel/),
      expect.stringMatching(/^"Jump host gate.example" is added/),
      'Not imported: the start folder of "Production/Web 1", "Public files".',
      'Not imported: the shell of "More settings".',
    ]);
  });

  // In the registry WinSCP writes the key path as C:%5Ckeys%5C..., too
  it.each([
    ['a registry export', () => parseRegFile(read('winscp/winscp.reg'))],
    ['reg query', () => parseRegQuery(read('winscp/reg-query.txt'))],
  ])('imports the sites in the registry, by %s', (_, keys) => {
    const { connections, leftOut } = find((findings) => addWinscpSessions(winscpSessionsFromRegistry(keys()), findings));
    expect(Object.fromEntries(connections)).toEqual({
      'Web 1': { group: 'Production', host: 'web.example', port: 2222, username: 'deploy', privateKeyPath: 'C:\\keys\\khóa ?.ppk' },
      'Tên Đà Nẵng 日本': { group: 'Production/Database', host: 'db.example', port: 22, username: 'root' },
      'FTP explicit TLS': { connectionType: 'ftp', secure: true, host: 'ftpes.example', port: 21, username: 'web' },
      'Through tunnel': { host: 'inner.example', port: 22, username: 'app', proxyJump: 'hopper@gate.example:2200' },
      'Jump host gate.example': { host: 'gate.example', port: 2200, username: 'hopper', privateKeyPath: 'C:\\keys\\lab key.ppk' },
      'More settings': { host: 'more.example', port: 22, username: 'app' },
    });
    expect(Object.keys(leftOut)).toEqual(['Percent signs', 'Tunnel percent']);
  });

  it('takes percent signs in names and commands as they were typed', () => {
    const site = winscpSessionsFromIni(read('winscp/WinSCP.ini')).find((s) => s.name === 'Percent signs')!;
    expect(site.values.get('UserName')).toBe('a%41 b');
    expect(site.values.get('ProxyTelnetCommand')).toBe('C:\\nc.exe %41 %host é');
  });
});

describe('FileZilla', () => {
  const same = {
    'Plain default': { connectionType: 'ftp', secure: true, host: 'ftp1.example', port: 21, username: 'web' },
    'Explicit TLS': { connectionType: 'ftp', secure: true, host: 'ftp2.example', port: 21, username: 'web' },
    'Plain FTP only': { connectionType: 'ftp', host: 'ftp5.example', port: 2121, username: 'web' },
    'Account logon': { connectionType: 'ftp', secure: true, host: 'ftp6.example', port: 21, username: 'web' },
    Anonymous: { connectionType: 'ftp', secure: true, anonymous: true, host: 'ftp7.example', port: 21, username: 'anonymous' },
    'SFTP with comment': { host: 'sftp3.example', port: 22, username: 'deploy' },
    'Tên: Đà Nẵng 日本 <a & "b"> \'c\'': { host: 'sftp1.example', port: 2222, username: 'deploy' },
  };
  const notImported = [
    'Not imported: the FTP account name of "Account logon".',
    'Not imported: the start folder of "SFTP with comment".',
    'Not imported: the comment of "SFTP with comment".',
  ];

  it('imports every site of sitemanager.xml or says why not', () => {
    const { connections, leftOut, warnings } = find((findings) => addFilezillaSites(read('filezilla/sitemanager.xml'), findings));
    expect(Object.fromEntries(connections)).toEqual({
      ...same,
      'Key file 2': { group: 'Production/R&D / Đà Nẵng', host: '2001:db8::7', port: 22, username: 'deploy', privateKeyPath: '/keys/lab key.ppk' },
    });
    expect(leftOut).toEqual({ 'Implicit TLS': expect.stringContaining('implicit FTPS') });
    expect(warnings.filter((w) => w.includes('will require TLS'))).toHaveLength(3);
    expect(warnings.slice(3)).toEqual(notImported);
  });

  it('imports the export of its File menu, which also holds settings and a site without name and host', () => {
    const { connections, leftOut, warnings } = find((findings) => addFilezillaSites(read('filezilla/FileZilla-export.xml'), findings));
    expect(Object.fromEntries(connections)).toEqual(same);
    expect(leftOut).toEqual({ 'Implicit TLS': expect.stringContaining('implicit FTPS'), 'Production/R&D / Đà Nẵng/A site without a name': 'no host name' });
    expect(warnings).toEqual(expect.arrayContaining(notImported));
  });
});

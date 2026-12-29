jest.mock('../CommandGuard', () => ({ CommandGuard: { getInstance: () => guard } }));

import * as zlib from 'zlib';
import type { SSHConnection } from '../../connection/SSHConnection';
import { AbortedError } from '../../types';
import { forwardTarget, groupPorts, isServiceName, listPorts, parseDu, parseListeners, parseProcNet, scanFolder, serviceLog, type Listener } from './details';
import { readSections } from './script';

var guard = { execWithDeadline: jest.fn() };

const unix = { id: 'u', host: { name: 'web' } } as unknown as SSHConnection;
const windows = { id: 'w', host: { name: 'win' }, isWindowsServer: true } as unknown as SSHConnection;
const answer = (over: object) => guard.execWithDeadline.mockResolvedValue({ stdout: '', stderr: '', code: 0, finished: true, ...over });
/** What the server sends back for a scan: the disks it has, and what du wrote */
const scanned = (sizes: string, { mounts = '', section = 'MOUNTS', before = '', cutOff = false, stderr = '' } = {}) =>
  guard.execWithDeadline.mockImplementation(async (_connection: unknown, command: string) => {
    const mark = (name: string) => `\n===${name}:${/M=:([0-9a-f]{24})/.exec(command)![1]}===\n`;
    return {
      stdout: `${before}${mark(section)}${mounts}${mark('SIZES')}${sizes}${cutOff ? '' : mark('END')}`,
      stderr, code: cutOff ? null : 0, finished: !cutOff,
    };
  });
const sentCommand = (): string => guard.execWithDeadline.mock.calls[0][1];

/** The words a POSIX shell makes of a command. Fails when anything outside quotes could mean something to it. */
function words(command: string): string[] {
  const word = /(?:'[^']*'|\\[^]|[\w-])+/g;
  expect(command.replace(word, '').trim()).toBe('');
  return command.match(word)!.map((w) => w.replace(/'([^']*)'|\\([^])/g, (_all, quoted, escaped) => quoted ?? escaped));
}

/** The script inside a command line, as PowerShell unpacks it */
function powerShellScript(command: string): string {
  const loader = Buffer.from(command.split(' ').pop()!, 'base64').toString('utf16le');
  const packed = /FromBase64String\('([^']+)'\)/.exec(loader);
  return packed ? zlib.gunzipSync(Buffer.from(packed[1], 'base64')).toString('utf8') : loader;
}
const fromPowerShell = (value: unknown) => answer({ stdout: `SSHLITE_OUTPUT_START\n${JSON.stringify(value)}` });

beforeEach(() => guard.execWithDeadline.mockReset());

describe('parseDu', () => {
  const END = '===SCANNED===\n';
  const du = (stdout: string, stderr = '', folder = '/srv') =>
    parseDu(folder, stdout.replace(new RegExp(`${END}$`), '').replace(/\n$/, ''), stderr, stdout.endsWith(END));

  it('sorts by size and tells the folder itself from what is in it', () => {
    expect(du(`4\t/srv/small\n3000\t/srv/large\n20\t/srv/middle\n3100\t/srv\n${END}`)).toEqual({
      total: 3100 * 1024, files: 76 * 1024, denied: 0, partial: false,
      children: [
        { path: '/srv/large', name: 'large', size: 3000 * 1024 },
        { path: '/srv/middle', name: 'middle', size: 20 * 1024 },
        { path: '/srv/small', name: 'small', size: 4 * 1024 },
      ],
    });
  });

  it.each([
    ['spaces', ' my  files '], ['a tab', 'a\tb'], ['a number and a tab', '5\t6'], ['what looks like another entry', 'x\n9\tsrv\n7\t'], ['a line break', 'two\nlines'], ['several line breaks', 'a\n\nb\n'],
    ['quotes', `it's "a" $(id) \`id\``], ['the end mark', 'x\n===SCANNED===\ny'], ['other letters', 'Ünï 文件'],
  ])('a name with %s', (_what, name) => {
    const sizes = du(`8\t/srv/${name}\n4\t/srv/other\n12\t/srv\n${END}`);
    expect(sizes.children.map((c) => [c.path, c.name, c.size])).toEqual([[`/srv/${name}`, name, 8192], ['/srv/other', 'other', 4096]]);
    expect(sizes).toMatchObject({ total: 12288, files: 0, partial: false });
  });

  it('the root folder, and a folder with a line break in its own name', () => {
    expect(du(`8\t/usr\n4\t/etc\n20\t/\n${END}`, '', '/')).toMatchObject({ total: 20480, files: 8192, children: [{ path: '/usr', name: 'usr' }, { path: '/etc', name: 'etc' }] });
    expect(du(`8\t/a\nb/c\n9\t/a\nb\n${END}`, '', '/a\nb')).toMatchObject({ total: 9216, children: [{ path: '/a\nb/c', name: 'c' }] });
  });

  it('an empty folder', () => {
    expect(du(`4\t/srv\n${END}`)).toEqual({ total: 4096, files: 4096, children: [], denied: 0, partial: false });
  });

  it('files are never less than nothing', () => {
    // A file that grows while du is counting
    expect(du(`9\t/srv/a\n8\t/srv\n${END}`).files).toBe(0);
  });

  it('counts the folders it may not read, and nothing else', () => {
    const stderr = "du: cannot read directory '/srv/a': Permission denied\ndu: cannot access '/srv/b': No such file or directory\ndu: /srv/c: Operation not permitted\n";
    expect(du(`4\t/srv\n${END}`, stderr)).toMatchObject({ denied: 2, partial: false });
  });

  it.each([
    ['the server stopped it', `8\t/srv/a\n${END}`],
    ['the end never arrived', '8\t/srv/a\n'],
  ])('cut off: %s', (_name, stdout) => {
    expect(du(stdout)).toEqual({ total: null, files: null, denied: 0, partial: true, children: [{ path: '/srv/a', name: 'a', size: 8192 }] });
  });

  it('no end mark is partial even with a total, and no output is not a size of zero', () => {
    expect(du('8\t/srv\n')).toMatchObject({ total: 8192, partial: true });
    expect(du('')).toEqual({ total: null, files: null, denied: 0, partial: true, children: [] });
  });
});

describe('parseListeners', () => {
  const parse = (name: string, text: string) => parseListeners(readSections(`===${name}:abc===\n${text}\n===END:abc===\n`, 'abc')).map((l) => [l.protocol, l.address, l.port, l.process]);

  it('ss', () => {
    expect(parse('SS', [
      'Netid State  Recv-Q Send-Q      Local Address:Port  Peer Address:Port Process',
      'udp   UNCONN 0      0           127.0.0.53%lo:53         0.0.0.0:*     users:(("systemd-resolve",pid=1,fd=12))',
      'udp   UNCONN 0      0      [fe80::1%eth0]:546               [::]:*',
      'tcp   LISTEN 0      4096              0.0.0.0:22         0.0.0.0:*     users:(("sshd",pid=7,fd=3),("systemd",pid=1,fd=9))',
      'tcp   LISTEN 0      511                     *:80               *:*     users:(("my app",pid=8,fd=4))',
      'tcp   LISTEN 0      128                  [::]:22            [::]:*',
      'tcp   LISTEN 0      128                 [::1]:631           [::]:*',
      'tcp   LISTEN 0      128    [::ffff:127.0.0.1]:9200              *:*',
    ].join('\n'))).toEqual([
      ['udp', '127.0.0.53%lo', 53, 'systemd-resolve'], ['udp', 'fe80::1%eth0', 546, null], ['tcp', '0.0.0.0', 22, 'sshd'], ['tcp', '*', 80, 'my app'],
      ['tcp', '::', 22, null], ['tcp', '::1', 631, null], ['tcp', '::ffff:127.0.0.1', 9200, null],
    ]);
  });

  it('netstat on Linux', () => {
    expect(parse('NETSTAT', [
      'Active Internet connections (only servers)',
      'Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name',
      'tcp        0      0 127.0.0.1:5432          0.0.0.0:*               LISTEN      812/postgres        ',
      'tcp        0      0 0.0.0.0:80              0.0.0.0:*               LISTEN      -                   ',
      'tcp6       0      0 :::22                   :::*                    LISTEN      7/sshd:             ',
      'tcp6       0      0 ::1:631                 :::*                    LISTEN      -',
      'udp        0      0 0.0.0.0:68              0.0.0.0:*                           500/dhclient        ',
      'udp6       0      0 fe80::1:546             :::*                                -                   ',
    ].join('\n'))).toEqual([
      ['tcp', '127.0.0.1', 5432, 'postgres'], ['tcp', '0.0.0.0', 80, null], ['tcp', '::', 22, 'sshd'], ['tcp', '::1', 631, null],
      ['udp', '0.0.0.0', 68, 'dhclient'], ['udp', 'fe80::1', 546, null],
    ]);
  });

  it('netstat on Linux without the names of programs, and with long ones', () => {
    expect(parse('NETSTAT', [
      'tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN',
      'tcp        0      0 0.0.0.0:23              0.0.0.0:*               LISTEN      7/sshd: /usr/sbin',
      'udp        0      0 0.0.0.0:68              0.0.0.0:*',
      'tcp        0      0 10.0.0.5:22             1.2.3.4:5000            ESTABLISHED',
    ].join('\n'))).toEqual([['tcp', '0.0.0.0', 22, null], ['tcp', '0.0.0.0', 23, 'sshd'], ['udp', '0.0.0.0', 68, null]]);
  });

  it('netstat on macOS and FreeBSD: only what listens', () => {
    expect(parse('BSD', [
      'Active Internet connections (including servers)',
      'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
      'tcp4       0      0  10.0.0.5.50000         1.2.3.4.443            ESTABLISHED',
      'tcp4       0      0  127.0.0.1.631          *.*                    LISTEN',
      'tcp46      0      0  *.8080                 *.*                    LISTEN',
      'tcp6       0      0  fe80::1%lo0.5000       *.*                    LISTEN',
      'tcp4       0      0  *.9999                 *.*                    CLOSED',
      'udp4       0      0  *.5353                 *.*                    ',
      'udp4       0      0  *.*                    *.*                    ',
    ].join('\n'))).toEqual([['tcp', '127.0.0.1', 631, null], ['tcp', '*', 8080, null], ['tcp', 'fe80::1%lo0', 5000, null], ['udp', '*', 5353, null]]);
  });

  it('lsof', () => {
    expect(parse('LSOF', [
      'COMMAND    PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
      'nginx      100 root    6u  IPv4 0x1234567890abcdef      0t0  TCP *:80 (LISTEN)',
      'My\\x20App  200 me      7u  IPv6 0x1234567890abcdef      0t0  TCP [::1]:3000 (LISTEN)',
      'mDNSRespo  300 _mdns   8u  IPv4 0x1234567890abcdef      0t0  UDP *:5353',
      'Browser    400 me      9u  IPv4 0x1234567890abcdef      0t0  UDP 10.0.0.5:50000->1.2.3.4:443',
      'other      500 me      9u  IPv4 0x1234567890abcdef      0t0  UDP *:*',
    ].join('\n'))).toEqual([['tcp', '*', 80, 'nginx'], ['tcp', '::1', 3000, 'My App'], ['udp', '*', 5353, 'mDNSRespo']]);
  });

  it.each(['0', '65536', '*', '', 'http'])('"%s" is not a port', (port) => {
    expect(parse('SS', `tcp LISTEN 0 1 0.0.0.0:${port} 0.0.0.0:*`)).toEqual([]);
  });
});

describe('parseProcNet', () => {
  const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const row = (address: string, port: string, state: string) => `   0: ${address}:${port} ${'0'.repeat(address.length)}:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 1 1 0000 100 0 0 10 0`;
  const parse = (file: string, ...rows: string[]) => parseProcNet(`===PROC:abc===\n${file}\n${HEAD}\n${rows.join('\n')}\n===END:abc===\n`, 'abc');

  it.each([
    ['0100007F', '127.0.0.1'], ['00000000', '0.0.0.0'], ['0501A8C0', '192.168.1.5'],
    ['00000000000000000000000000000000', '::'], ['00000000000000000000000001000000', '::1'],
    ['0000000000000000FFFF00000100007F', '127.0.0.1'], ['B80D0120000000000000000001000000', '2001:db8:0:0:0:0:0:1'], ['000080FE00000000FF9B1E02FE3A4CD6', 'fe80:0:0:0:21e:9bff:d64c:3afe'],
  ])('the address %s is %s', (hex, address) => {
    expect(parse(hex.length > 8 ? 'tcp6' : 'tcp', row(hex, '1F90', '0A'))).toEqual([{ protocol: 'tcp', address, port: 8080, process: null }]);
  });

  it('only listeners: state 0A for TCP, 07 for UDP', () => {
    const rows = ['01', '06', '07', '0A'].map((state, i) => row('00000000', `000${i + 1}`, state));
    expect(parse('tcp', ...rows).map((l) => l.port)).toEqual([4]);
    expect(parse('udp6', ...rows).map((l) => [l.protocol, l.port])).toEqual([['udp', 3]]);
  });

  it('reads every file, and nothing without the word of this check', () => {
    const output = ['tcp', 'tcp6', 'udp'].map((f, i) => `===PROC:abc===\n${f}\n${HEAD}\n${row('00000000', `005${i}`, f === 'udp' ? '07' : '0A')}\n`).join('');
    expect(parseProcNet(output, 'abc').map((l) => [l.protocol, l.port])).toEqual([['tcp', 80], ['tcp', 81], ['udp', 82]]);
    expect(parseProcNet(output, 'other')).toEqual([]);
  });
});

describe('groupPorts', () => {
  const on = (address: string, port = 80, process: string | null = null, protocol: 'tcp' | 'udp' = 'tcp'): Listener => ({ protocol, address, port, process });

  it('one line for a port on IPv4 and IPv6, with the owner when any of them tells it', () => {
    expect(groupPorts([on('0.0.0.0'), on('::', 80, 'nginx'), on('::', 80, 'other')])).toEqual([
      { port: 80, protocol: 'tcp', process: 'nginx', addresses: ['0.0.0.0', '::'], reach: 'everywhere' },
    ]);
  });

  it('the same number in TCP and UDP is two ports; sorted by number', () => {
    expect(groupPorts([on('*', 443), on('*', 53, null, 'udp'), on('*', 53), on('*', 8)]).map((p) => `${p.protocol} ${p.port}`)).toEqual(['tcp 8', 'tcp 53', 'tcp 443', 'udp 53']);
  });

  it('a hidden owner is null', () => { expect(groupPorts([on('*')])[0].process).toBeNull(); });

  it.each<[string[], string, string]>([
    [['0.0.0.0'], 'everywhere', 'localhost'],
    [['::'], 'everywhere', 'localhost'],
    [['*'], 'everywhere', 'localhost'],
    [['127.0.0.1', '0.0.0.0'], 'everywhere', 'localhost'],
    [['127.0.0.1'], 'server', 'localhost'],
    [['::1', '127.0.0.1'], 'server', 'localhost'],
    [['::1'], 'server', '::1'],
    [['127.0.0.53%lo'], 'server', '127.0.0.53'],
    [['::ffff:127.0.0.1'], 'server', '::ffff:127.0.0.1'],
    [['192.168.1.5'], 'address', '192.168.1.5'],
    [['192.168.1.5', '127.0.0.1'], 'address', 'localhost'],
    [['2001:db8::5'], 'address', '2001:db8::5'],
    [['::1234'], 'address', '::1234'],
    [['1270::1'], 'address', '1270::1'],
  ])('%j reaches %s, forwarded to %s', (addresses, reach, target) => {
    const [port] = groupPorts(addresses.map((a) => on(a)));
    expect(port).toMatchObject({ addresses, reach });
    expect(forwardTarget(port)).toBe(target);
  });
});

describe('listPorts', () => {
  const answerWith = (print: (nonce: string) => string, over: object = {}) => guard.execWithDeadline.mockImplementation(async (_c, command: string) => (
    { stdout: print(/M=:([0-9a-f]+);/.exec(command)![1]), stderr: '', code: 0, finished: true, ...over }));

  it('reads what the server has', async () => {
    const signal = new AbortController().signal;
    answerWith((n) => `Welcome\n===SS:${n}===\ntcp LISTEN 0 1 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\ntcp LISTEN 0 1 [::]:22 [::]:*\n===END:${n}===\n`);
    expect(await listPorts(unix, signal)).toEqual([{ port: 22, protocol: 'tcp', process: 'sshd', addresses: ['0.0.0.0', '::'], reach: 'everywhere' }]);
    expect(guard.execWithDeadline.mock.calls[0][3]).toBe(signal);
    expect(words(sentCommand())).toHaveLength(3);
  });

  it('a server with /proc only', async () => {
    answerWith((n) => `===PROC:${n}===\ntcp\n   0: 0100007F:0016 00000000:0000 0A 0\n===PROC:${n}===\ntcp6\n   0: 00000000000000000000000001000000:0016 ${'0'.repeat(32)}:0000 0A 0\n===END:${n}===\n`);
    expect(await listPorts(unix)).toEqual([{ port: 22, protocol: 'tcp', process: null, addresses: ['127.0.0.1', '::1'], reach: 'server' }]);
  });

  it('no open port is an answer; a cut off or missing list is an error', async () => {
    answerWith((n) => `===SS:${n}===\n===END:${n}===\n`);
    expect(await listPorts(unix)).toEqual([]);
    answerWith((n) => `===SS:${n}===\ntcp LISTEN 0 1 0.0.0.0:22 0.0.0.0:*\n`);
    await expect(listPorts(unix)).rejects.toThrow('did not list its ports');
    answerWith((n) => `===SS:${n}===\n`, { finished: false, code: null });
    await expect(listPorts(unix)).rejects.toThrow('No answer in 20 seconds');
  });

  it('Windows', async () => {
    fromPowerShell([
      { protocol: 'tcp', address: '::', port: 135, process: 'svchost' }, { protocol: 'tcp', address: '0.0.0.0', port: 135, process: 'svchost' },
      { protocol: 'udp', address: '127.0.0.1', port: 1900, process: null },
    ]);
    expect(await listPorts(windows)).toEqual([
      { port: 135, protocol: 'tcp', process: 'svchost', addresses: ['::', '0.0.0.0'], reach: 'everywhere' },
      { port: 1900, protocol: 'udp', process: null, addresses: ['127.0.0.1'], reach: 'server' },
    ]);
    answer({ finished: false, code: null });
    await expect(listPorts(windows)).rejects.toThrow('No answer in 45 seconds');
  });
});

const STRANGE = [`it's`, 'a "b"', '$(id) `id` $HOME', 'back\\slash\\', '-rf', '--help', 'wow!', 'a;b|c&d', '* ?', 'two\nlines', ''];

describe('scanFolder', () => {
  it.each(STRANGE)('passes on the folder /srv/%s as one word', async (name) => {
    const folder = `/srv/${name}`;
    scanned(`4\t${folder}\n`);
    expect(await scanFolder(unix, folder)).toMatchObject({ total: 4096, partial: false });
    const sent = words(sentCommand());
    expect(sent).toEqual(['sh', '-c', expect.any(String), 'sh', folder]);
    // $1 in quotes and behind --, so a leading dash is no option
    expect(sent[2]).toContain(' -- "$1" ');
    expect(sent[2]).not.toContain('\n');
  });

  it('a folder that starts with a dash', async () => {
    scanned('4\t-rf\n');
    await scanFolder(unix, '-rf');
    expect(words(sentCommand()).pop()).toBe('-rf');
  });

  it('shows what was measured until the deadline', async () => {
    scanned('9\t/srv/a\n30\t/srv/b\n', { stderr: "du: cannot read directory '/srv/c': Permission denied\n", cutOff: true });
    expect(await scanFolder(unix, '/srv')).toEqual({
      total: null, files: null, denied: 1, partial: true, otherDisks: [], subvolumes: false, children: [{ path: '/srv/b', name: 'b', size: 30720 }, { path: '/srv/a', name: 'a', size: 9216 }],
    });
  });

  it.each([
    ['disks of their own, the outer one only', '/', '/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /home xfs rw 0 0\nnas:/a /home/me/nas nfs4 rw 0 0\nnas:/b /mnt/my\\040files nfs4 rw 0 0', ['/home', '/mnt/my files'], false],
    ['only what is inside the folder', '/home', '/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /home xfs rw 0 0\n/dev/sdc1 /home2 xfs rw 0 0\n/dev/sdd1 /home/a xfs rw 0 0', ['/home/a'], false],
    ['not the same disk in a second place', '/', '/dev/sda1 / ext4 rw 0 0\n/dev/sda1 /var/bind ext4 rw 0 0', [], false],
    ['not memory, parts of the system and layers of containers', '/', '/dev/sda1 / ext4 rw 0 0\nproc /proc proc rw 0 0\ntmpfs /run tmpfs rw 0 0\noverlay /var/lib/docker/overlay2/x/merged overlay rw 0 0\n/dev/loop1 /snap/a squashfs ro 0 0', [], false],
    ['subvolumes of btrfs', '/', '/dev/sda2 / btrfs rw,subvolid=256,subvol=/@ 0 0\n/dev/sda2 /home btrfs rw,subvolid=257,subvol=/@home 0 0\n/dev/sda2 /bind btrfs rw,subvolid=256,subvol=/@/x 0 0', ['/home'], true],
    ['parts of a ZFS pool', '/tank', 'rpool/ROOT / zfs rw 0 0\ntank /tank zfs rw 0 0\ntank/a /tank/a zfs rw 0 0', ['/tank/a'], false],
  ])('names what is not counted: %s', async (_name, folder, mounts, otherDisks, subvolumes) => {
    scanned(`8\t${folder}\n`, { mounts: `${mounts}\n` });
    expect(await scanFolder(unix, folder)).toMatchObject({ total: 8192, partial: false, otherDisks, subvolumes });
  });

  it('names the disks inside a folder of macOS', async () => {
    scanned('8\t/\n', { section: 'MOUNTED', mounts: '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\ndevfs on /dev (devfs, local, nobrowse)\n/dev/disk3s6 on /System/Volumes/VM (apfs, local)\n/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled)\n' });
    expect(await scanFolder(unix, '/')).toMatchObject({ total: 8192, otherDisks: ['/System/Volumes/Data'], subvolumes: false });
  });

  it('a login banner hides nothing', async () => {
    scanned('8\t/srv\n', { before: 'Welcome to web\n===SIZES===\n9\t/srv/no\n', mounts: '/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /srv/disk xfs rw 0 0\n' });
    expect(await scanFolder(unix, '/srv')).toMatchObject({ total: 8192, partial: false, children: [], otherDisks: ['/srv/disk'] });
  });

  it('the name of a folder cannot end the scan or start another part of it', async () => {
    const name = 'a\n===SCANNED===\n===END:0123456789abcdef01234567===\n===SIZES===\n9\tb';
    scanned(`4\t/srv/${name}\n8\t/srv\n`);
    expect(await scanFolder(unix, '/srv')).toMatchObject({ total: 8192, partial: false, children: [{ path: `/srv/${name}`, size: 4096 }] });
    const [, command, , , lastLine] = guard.execWithDeadline.mock.calls[0];
    const end = /^===END:([0-9a-f]{24})===$/.exec(lastLine)![1];
    expect(command).toContain(`M=:${end};`);
    await scanFolder(unix, '/srv');
    expect(guard.execWithDeadline.mock.calls[1][4]).not.toBe(lastLine);
  });

  it('a folder whose earlier scans still wait for a disk is an error with that reason', async () => {
    scanned('', { section: 'STUCK' });
    await expect(scanFolder(unix, '/mnt')).rejects.toThrow('two earlier scans of this folder still wait for a disk that does not answer');
  });

  it('thousands of disks inside a folder take no time', async () => {
    const datasets = Array.from({ length: 20_000 }, (_, i) => `tank/d${i} /tank/d${i} zfs rw 0 0\ntank/d${i}/x /tank/d${i}/x zfs rw 0 0`);
    scanned('8\t/tank\n', { mounts: `tank /tank zfs rw 0 0\n${datasets.join('\n')}\n` });
    const start = Date.now();
    expect((await scanFolder(unix, '/tank')).otherDisks).toHaveLength(20_000);
    expect(Date.now() - start).toBeLessThan(1500);
  });

  it('can be stopped', async () => {
    const { signal } = new AbortController();
    guard.execWithDeadline.mockRejectedValue(new AbortedError());
    await expect(scanFolder(unix, '/srv', signal)).rejects.toThrow(AbortedError);
    await expect(scanFolder(windows, '/C:/', signal)).rejects.toThrow(AbortedError);
    expect(guard.execWithDeadline.mock.calls.map((c) => c[3])).toEqual([signal, signal]);
  });

  it('a folder that is not there is an error, one that may not be read is a result', async () => {
    scanned('', { stderr: "du: cannot access '/nope': No such file or directory\n" });
    await expect(scanFolder(unix, '/nope')).rejects.toThrow("du: cannot access '/nope': No such file or directory");
    scanned('', { stderr: "du: cannot read directory '/root': Permission denied\n" });
    expect(await scanFolder(unix, '/root')).toMatchObject({ denied: 1, total: null, partial: true });
  });

  it('Windows', async () => {
    fromPowerShell({ files: 100, children: [{ path: 'C:\\Data\\a b', size: 5 }, { path: 'C:\\Data\\big', size: 50 }], denied: 2, late: false, disks: ['C:\\Data\\z disk', 'C:\\Data\\disk'] });
    expect(await scanFolder(windows, '/C:/Data')).toEqual({
      total: 155, files: 100, denied: 2, partial: false, otherDisks: ['/C:/Data/disk', '/C:/Data/z disk'], subvolumes: false,
      children: [{ path: '/C:/Data/big', name: 'big', size: 50 }, { path: '/C:/Data/a b', name: 'a b', size: 5 }],
    });
  });

  it.each([['/C:', 'C:\\'], ["/C:/it's $(x)", "C:\\it''s $(x)"], ['/D:/a\u2019b', 'D:\\a\u2019\u2019b']])('Windows gets %s as a literal', async (folder, literal) => {
    fromPowerShell({ files: 0, children: [], denied: 0, late: false, disks: [] });
    await scanFolder(windows, folder);
    expect(powerShellScript(sentCommand())).toContain(`$path='${literal}'\n`);
  });

  it('Windows: the time was up, no answer at all, a refusal', async () => {
    fromPowerShell({ files: 7, children: [{ path: 'C:\\a', size: 5 }], denied: 0, late: true, disks: [] });
    expect(await scanFolder(windows, '/C:')).toMatchObject({ total: null, files: 7, partial: true, children: [{ path: '/C:/a', name: 'a', size: 5 }] });
    answer({ finished: false, code: null });
    await expect(scanFolder(windows, '/C:')).rejects.toThrow('No answer in 105 seconds');
    answer({ stdout: 'SSHLITE_OUTPUT_START\n', stderr: 'Could not find a part of the path.\n', code: 1 });
    await expect(scanFolder(windows, '/C:/nope')).rejects.toThrow('Could not find a part of the path.');
  });
});

describe('service names', () => {
  it.each(['nginx', 'nginx.service', 'getty@tty1.service', 'systemd-fsck@dev-disk-by\\x2duuid.service', 'a:b', 'my_app-2.service'])('%s', (name) => {
    expect(isServiceName(name)).toBe(true);
  });

  it.each(['', '-u', '--help', '--file=/etc/shadow', 'a b', 'a;id', '$(id)', '`id`', "a'b", 'a"b', 'a\n', 'a\nb', '*', 'a|b', 'a/b', 'a&', 'a'.repeat(256)])('not %j', async (name) => {
    expect(isServiceName(name)).toBe(false);
    await expect(serviceLog(unix, name)).rejects.toThrow('is not the name of a service');
    expect(guard.execWithDeadline).not.toHaveBeenCalled();
  });
});

describe('serviceLog', () => {
  it('asks for one service, given as one word', async () => {
    const { signal } = new AbortController();
    answer({ stdout: 'line 1\nline 2\n\n' });
    expect(await serviceLog(unix, 'a\\x2db.service', signal)).toBe('line 1\nline 2');
    expect(words(sentCommand())).toEqual(['sh', '-c', expect.stringMatching(/^journalctl .*-u "\$1"$/), 'sh', 'a\\x2db.service']);
    expect(guard.execWithDeadline.mock.calls[0][3]).toBe(signal);
  });

  it('shows the hint of journalctl above the log', async () => {
    answer({ stdout: '-- No entries --\n', stderr: 'Hint: You are currently not seeing messages from other users.\n' });
    expect(await serviceLog(unix, 'x')).toBe('Hint: You are currently not seeing messages from other users.\n\n-- No entries --');
  });

  it('nothing in time is an error, a part of it is not', async () => {
    answer({ finished: false, code: null });
    await expect(serviceLog(unix, 'x')).rejects.toThrow('No answer in 20 seconds');
    answer({ stdout: 'line 1\n', finished: false, code: null });
    expect(await serviceLog(unix, 'x')).toBe('line 1\n\n[Incomplete: the server did not finish in 20 seconds.]');
    answer({ stdout: 'x\n'.repeat(200) });
    expect(await serviceLog(unix, 'x')).toMatch(/^\[The last 200 lines\]\n\nx\n/);
    answer({});
    expect(await serviceLog(unix, 'x')).toBe('The log is empty.');
  });

  it('can be stopped', async () => {
    guard.execWithDeadline.mockRejectedValue(new AbortedError());
    await expect(serviceLog(unix, 'x')).rejects.toThrow(AbortedError);
  });
});

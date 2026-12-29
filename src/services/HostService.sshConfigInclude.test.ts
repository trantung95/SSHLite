/**
 * HostService with an SSH config that includes other files, uses several keys, a jump host or
 * a proxy command. Uses a home folder of its own.
 */
import { clearSshFolder, home, sshFolder as ssh } from '../__mocks__/testHome';
import childProcess = require('child_process');
import * as fs from 'fs';
import * as path from 'path';
import { clearMockConfig, window } from '../__mocks__/vscode';
import { HostService } from './HostService';

let service: HostService;
let clock = Date.now();

function write(name: string, content: string): string {
  const file = path.resolve(ssh, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  // Writes in the same millisecond would look unchanged
  clock += 2000;
  fs.utimesSync(file, new Date(clock), new Date(clock));
  return file;
}
const list = (): string[] => service.getAllHosts().map((h) => `${h.name}=${h.username}@${h.host}`);
const host = (name: string) => service.getAllHosts().find((h) => h.name === name)!;
const warnings = (): string[] => window.showWarningMessage.mock.calls.map((c: any[]) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  clearMockConfig();
  clearSshFolder();
  (HostService as any)._instance = undefined;
  service = HostService.getInstance();
});
afterAll(clearSshFolder);

describe('Include', () => {
  it('lists the hosts of included files: relative, ~, absolute, quoted, several on a line, patterns', () => {
    const elsewhere = write(path.join(home, 'else where', 'abs'), 'Host abs\n  User a\n');
    write('rel', 'Host rel\n  User a\n');
    write('home', 'Host home\n  User a\n');
    write('conf.d/2.conf', 'Host two\n  User a\n');
    write('conf.d/1.conf', 'Host one\n  User a\n');
    write('conf.d/.hidden.conf', 'Host hidden\n  User a\n');
    write('conf.d/note.txt', 'Host note\n  User a\n');
    write('a1/x', 'Host a1\n  User a\n');
    write('a2/x', 'Host a2\n  User a\n');
    write('a3/x', 'Host a3\n  User a\n');
    write('config', `include rel ~/.ssh/home "${elsewhere}" missing\nInclude=conf.d/*.conf\nInclude a[1-2]/?\nHost main\n  User a\n`);
    expect(list().map((l) => l.split('=')[0])).toEqual(['a1', 'a2', 'abs', 'home', 'main', 'one', 'rel', 'two']);
    expect(warnings()).toEqual([]);
  });

  it('gives an included host the settings of the including file, first value wins', () => {
    write('more', 'Host web\n  User web\n  HostName 10.0.0.9\n');
    write('config', 'Include more\nHost *\n  User other\n  Port 2222\n');
    expect(host('web')).toMatchObject({ id: '10.0.0.9:2222:web' });
  });

  it('inside a Host block counts only for the servers of that block, and the block goes on after it', () => {
    write('lan', 'User lanuser\nHost a.lan\n  Port 23\nHost outside\n  User never\n');
    write('config', 'Host b.lan a.lan\n  HostName 10.0.0.1\n  Include lan\n  IdentityFile /k\n  User late\nHost c\n  User c\n');
    expect(list()).toEqual(['a.lan=lanuser@10.0.0.1', 'b.lan=lanuser@10.0.0.1', 'c=c@c']);
    expect(host('a.lan')).toMatchObject({ port: 23, privateKeyPath: expect.stringContaining('k') });
    expect(host('b.lan')).toMatchObject({ port: 22, privateKeyPath: expect.stringContaining('k') });
  });

  it('finds hosts behind a block with a pattern only', () => {
    write('lan', 'Host a.lan\n  User u\n');
    write('config', 'Host *.lan\n  Include lan\n');
    expect(list()).toEqual(['a.lan=u@a.lan']);
  });

  it('inside a Match block counts only when it matches', () => {
    write('m', 'User fromMatch\nPort 24\n');
    write('config', 'Host one\n  HostName 10.0.0.1\nHost two\n  HostName 10.0.0.2\nMatch host 10.0.0.1\n  HostName ignored\n  Include m\n  IdentityFile /k\nHost *\n  User rest\n');
    expect(host('one')).toMatchObject({ id: '10.0.0.1:24:fromMatch', privateKeyPath: expect.stringContaining('k') });
    expect(host('two')).toMatchObject({ id: '10.0.0.2:22:rest', privateKeyPath: undefined });
  });

  it('survives files that include each other and stops at 16 levels', () => {
    write('config', 'Include loop\nInclude deep1\nHost main\n  User a\n');
    write('loop', 'Include config loop\nHost looped\n  User a\n');
    for (let i = 1; i <= 20; i++) {
      write(`deep${i}`, `Host level${i}\n  User a\nMatch all\n  Include deep${i + 1}\n`);
    }
    const names = list().map((l) => l.split('=')[0]);
    expect(names).toEqual(expect.arrayContaining(['main', 'looped', 'level1', 'level16']));
    expect(names).not.toContain('level17');
  });

  it('sees a change in an included file, a new file in a searched folder and a file that appears', () => {
    write('conf.d/1.conf', 'Host one\n  User a\n');
    write('config', 'Include conf.d/*\nInclude later\n');
    expect(list()).toEqual(['one=a@one']);
    write('conf.d/1.conf', 'Host one\n  User b\n');
    expect(list()).toEqual(['one=b@one']);
    write('conf.d/2.conf', 'Host two\n  User a\n');
    fs.utimesSync(path.join(ssh, 'conf.d'), new Date(clock), new Date(clock));
    expect(list()).toEqual(['one=b@one', 'two=a@two']);
    write('later', 'Host later\n  User a\n');
    expect(list()).toEqual(['later=a@later', 'one=b@one', 'two=a@two']);
  });

  it('does not read the files again when nothing changed', () => {
    write('more', 'Host one\n  User a\n');
    write('config', 'Include more\n');
    list();
    expect((service as any).loadSSHConfigHosts()).toBe((service as any).loadSSHConfigHosts());
  });

  it('names the file with a part that cannot be read, once, and lists the rest', () => {
    const bad = write('bad', 'Host good\n  User a\nHost broken\n  User "a\nHost good2\n  User a\n');
    write('config', 'Include bad\nHost main\n  User a\n');
    expect(list()).toEqual(['good=a@good', 'good2=a@good2', 'main=a@main']);
    list();
    expect(warnings()).toEqual([expect.stringContaining(`could not read part of ${bad}: Host broken`)]);
  });
});

describe('Match exec', () => {
  it('runs its command once per host and load, however many files are included', () => {
    const run = jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stderr: Buffer.from('') } as any);
    try {
      write('m', 'Port 24\nInclude n\n');
      write('n', 'IdentityFile /k\n');
      write('x', 'User never\n');
      write('config', [
        'Match exec "check"', '  User fromExec', '  Include x', '  ProxyJump j',
        'Host one two', '  Include m', 'Include n',
        'Match host one', '  Include m', 'Match host two', '  Include n m',
      ].join('\n'));
      expect(service.getAllHosts()).toEqual([
        expect.objectContaining({ name: 'one', username: 'fromExec', proxyJump: 'j', port: 24 }),
        expect.objectContaining({ name: 'two', username: 'fromExec', proxyJump: 'j', port: 24 }),
      ]);
      expect(run).toHaveBeenCalledTimes(2);
      list();
      service.isInSSHConfig('x');
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      run.mockRestore();
    }
  });
});

describe('keys and route', () => {
  it('keeps every IdentityFile in order', () => {
    write('config', 'Host k\n  User a\n  IdentityFile ~/one\n  IdentityFile "~/t w o"\nHost single\n  User a\n  IdentityFile ~/one\nHost *\n  IdentityFile ~/last\nMatch host single\n');
    const at = (name: string) => `${home}/${name}`;
    expect(host('k')).toMatchObject({ privateKeyPath: at('one'), privateKeyPaths: [at('one'), at('t w o'), at('last')] });
    write('config', 'Host single\n  User a\n  IdentityFile ~/one\n');
    expect(host('single')).toMatchObject({ privateKeyPath: at('one') });
    expect(host('single').privateKeyPaths).toBeUndefined();
  });

  it.each([
    ['ProxyJump a,joe@b:23', { proxyJump: 'a,joe@b:23' }],
    ['proxycommand = ssh -W "%h:%p" \'x  y\' # z', { proxyCommand: 'ssh -W "%h:%p" \'x  y\' # z' }],
    ['ProxyCommand "C:\\Program Files\\nc.exe" %h %p', { proxyCommand: '"C:\\Program Files\\nc.exe" %h %p' }],
    ['ProxyCommand nc %h %p\n  ProxyJump a', { proxyCommand: 'nc %h %p' }],
    ['ProxyJump a\n  ProxyCommand nc %h %p', { proxyJump: 'a' }],
    ['ProxyJump none\n  ProxyCommand nc %h %p', {}],
    ['ProxyCommand none\n  ProxyJump a', {}],
  ])('reads the route: %s', (lines, route) => {
    write('config', `Host h\n  User u\n  ${lines}\nHost *\n  ProxyJump other\n`);
    const { proxyJump, proxyCommand } = host('h');
    expect(JSON.parse(JSON.stringify({ proxyJump, proxyCommand }))).toEqual(route);
  });

  it('changes the id only of hosts with a route', () => {
    write('config', 'Host direct\n  User u\n  ProxyJump none\nHost behind\n  User u\n  ProxyJump a\n');
    expect(host('direct').id).toBe('direct:22:u');
    expect(host('behind').id).toBe('via=jump%20a/behind:22:u');
  });
});

describe('Remove from SSH config', () => {
  it('edits the file the host is in and leaves the others alone', async () => {
    const main = write('config', 'Include more\nHost main\n  User a\n');
    const more = write('more', 'Host one\n  User a\nHost two\n  User a\n');
    expect(service.getSSHConfigFileOf('one')).toBe(more);
    await service.removeHostFromSSHConfig('one');
    expect(fs.readFileSync(more, 'utf-8')).toBe('Host two\n  User a\n');
    await service.removeHostFromSSHConfig('main');
    expect(fs.readFileSync(main, 'utf-8')).toBe('Include more\n');
    expect(list()).toEqual(['two=a@two']);
  });
});

/**
 * The `%` tokens of an SSH config file. The expected values are what `ssh -G` and `ssh -v` of
 * OpenSSH 10.6 say; lab-connection.test.ts compares with the real program.
 */
import { clearSshFolder, home, sshFolder } from '../__mocks__/testHome';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clearMockConfig, setMockConfig, workspace } from '../__mocks__/vscode';
import { expandProxyCommand } from '../connection/proxyCommand';
import { resolveJumpHost } from '../connection/jumpHosts';
import { HostService } from './HostService';

function given(...lines: string[]): void {
  fs.mkdirSync(sshFolder, { recursive: true });
  fs.writeFileSync(path.join(sshFolder, 'config'), lines.join('\n') + '\n');
  (HostService as any)._instance = undefined;
}
const host = (name: string) => HostService.getInstance().getAllHosts().find((h) => h.name === name)!;

beforeEach(() => {
  jest.clearAllMocks();
  clearMockConfig();
});
afterEach(() => {
  clearSshFolder();
  delete process.env.SSHLITE_TOKEN_TEST;
});

describe('HostName', () => {
  it.each([
    ['%h.example.com', 'web.example.com'],
    ['%h-%h.lan', 'web-web.lan'],
    ['a%%b', 'a%b'],
    ['%%h', '%h'],
    // ssh refuses these three: they stay as written, and connecting says that there is no such server
    ['%p.example.com', '%p.example.com'],
    ['%h.%n', '%h.%n'],
    ['web%', 'web%'],
    // Works with SSH Lite as it is, so it keeps its id
    ['fe80::1%eth0', 'fe80::1%eth0'],
    ['10.0.0.5', '10.0.0.5'],
  ])('%s', (written, address) => {
    given('Host web', `  HostName ${written}`, '  User joe');
    expect(host('web')).toMatchObject({ host: address, id: `${address}:22:joe` });
  });

  it('is filled in for each name of a block, for a name that only a pattern covers, and from an included file', () => {
    given('Include more', 'Host a b', '  User joe', 'Host *.lan', '  HostName gw-%h', 'Host *', '  HostName %h.example.com');
    fs.writeFileSync(path.join(sshFolder, 'more'), 'Host c\n  HostName inc-%h\n  User joe\n');
    expect(['a', 'b', 'c'].map((n) => host(n).host)).toEqual(['a.example.com', 'b.example.com', 'inc-c']);
    expect(HostService.getInstance().getSSHConfigHost('x.lan', 'joe').host).toBe('gw-x.lan');
  });

  it.each([['no Include', ''], ['an Include', 'Include none\n']])('Match host sees the finished address, with %s', (_name, first) => {
    given(`${first}Host web`, '  HostName %h.example.com', 'Match host web.example.com', '  User matched', '  Include more');
    fs.writeFileSync(path.join(sshFolder, 'more'), 'Port 2200\n');
    expect(host('web')).toMatchObject({ username: 'matched', port: 2200 });
  });
});

describe('IdentityFile', () => {
  const key = (written: string, ...more: string[]): string | undefined => {
    given('Host web', '  HostName %h.example.com', '  Port 2200', '  User joe', `  IdentityFile ${written}`, ...more);
    return host('web').privateKeyPath;
  };

  it('has every token ssh knows', () => {
    const { username, uid } = os.userInfo();
    expect(key('~/k_%h_%n_%p_%r_%u_%i_%l_%L_%%_%k')).toBe(
      `${home}/k_web.example.com_web_2200_joe_${username}_${uid}_${os.hostname()}_${os.hostname().split('.')[0]}_%_web`);
    expect(key('%d/.ssh/id')).toBe(`${home}/.ssh/id`);
    expect(key('/k_%k_%j_', '  HostKeyAlias alias')).toBe('/k_alias__');
    expect(key('/k_%j', '  ProxyJump one,admin@gw-%n:22')).toBe('/k_gw-%n');
    expect(key('/k_%C', '  ProxyJump admin@gw:22')).toBe(
      `/k_${crypto.createHash('sha1').update(`${os.hostname()}web.example.com2200joegw`).digest('hex')}`);
  });

  it('has environment variables, and a value is not looked at again', () => {
    process.env.SSHLITE_TOKEN_TEST = '/keys/%h';
    expect(key('${SSHLITE_TOKEN_TEST}/%n')).toBe('/keys/%h/web');
  });

  it('stays as written when ssh would refuse it', () => {
    expect(key('/k_%z_%h')).toBe('/k_%z_%h');
    expect(key('/${SSHLITE_TOKEN_TEST}/%h')).toBe('/${SSHLITE_TOKEN_TEST}/%h');
  });

  it('is listed once when two lines mean the same file', () => {
    given('Host web', '  IdentityFile /k_%h', '  IdentityFile /k_web', '  IdentityFile /other');
    expect(host('web').privateKeyPaths).toEqual(['/k_web', '/other']);
  });
});

describe('UserKnownHostsFile and GlobalKnownHostsFile', () => {
  it('are lists of files with the same tokens, spelled in any case', () => {
    given('Host web', '  HostName %h.example.com', '  userknownhostsfile ~/.ssh/kh_%k "/a b/%h" /c', 'Host *', '  GlobalKnownHostsFile=/etc/kh', '  UserKnownHostsFile /later');
    expect(host('web').knownHostsFiles).toEqual({ user: [`${home}/.ssh/kh_web`, '/a b/web.example.com', '/c'], system: ['/etc/kh'] });
  });

  it('none is an empty list, no line leaves the usual files', () => {
    given('Host web', '  UserKnownHostsFile none', 'Host plain', '  User joe');
    expect(host('web').knownHostsFiles).toEqual({ user: [], system: undefined });
    expect(host('plain')).not.toHaveProperty('knownHostsFiles');
  });

  it('HostKeyAlias is kept as written: ssh knows no tokens there', () => {
    given('Host web', '  hostkeyalias Gate-%h');
    expect(host('web').knownHostsFiles).toEqual({ alias: 'Gate-%h' });
  });

  it('stay with a saved host that takes the place of the entry', () => {
    given('Host web', '  HostName 10.0.0.5', '  User joe', '  UserKnownHostsFile /own', '  HostKeyAlias gate');
    setMockConfig('sshLite.hosts', [{ name: 'saved', host: '10.0.0.5', port: 22, username: 'joe' }, { name: 'other', host: '10.0.0.6', port: 22, username: 'joe' }]);
    expect(host('web')).toBeUndefined();
    expect(host('saved')).toMatchObject({ source: 'saved', knownHostsFiles: { user: ['/own'], alias: 'gate' } });
    expect(host('other')).not.toHaveProperty('knownHostsFiles');
  });

  describe('when an opened folder names the SSH config file', () => {
    const real = workspace.getConfiguration;
    afterEach(() => { workspace.getConfiguration = real; });
    const setIn = (setting: { globalValue?: string; workspaceValue?: string; workspaceFolderValue?: string }): void => {
      workspace.getConfiguration = ((section?: string) => ({ ...real(section), inspect: () => setting })) as unknown as typeof real;
    };
    const own = path.join(sshFolder, 'config');

    it.each([
      ['the workspace', { workspaceValue: own }],
      ['a folder of it', { workspaceFolderValue: own, globalValue: '/mine' }],
    ])('they are ignored: set for %s', (_name, setting) => {
      process.env.SSHLITE_TOKEN_TEST = 'secret';
      setMockConfig('sshLite.sshConfigPath', own);
      setIn(setting);
      given('Host web', '  HostName %h.example.com', '  UserKnownHostsFile /theirs', '  GlobalKnownHostsFile none', '  HostKeyAlias theirs',
        '  IdentityFile //server/${SSHLITE_TOKEN_TEST}', '  IdentityFile /k_%n', 'Host gw-*', '  HostKeyAlias theirs');
      expect(host('web')).not.toHaveProperty('knownHostsFiles');
      expect(HostService.getInstance().getSSHConfigHost('gw-1', 'joe')).not.toHaveProperty('knownHostsFiles');
      // The rest of the file still works
      expect(host('web')).toMatchObject({ host: 'web.example.com', privateKeyPaths: ['//server/${SSHLITE_TOKEN_TEST}', '/k_web'] });
    });

    it.each([
      ['the user settings', { globalValue: own }],
      ['both, with the same file', { globalValue: own, workspaceValue: own }],
    ])('they count: set in %s', (_name, setting) => {
      setMockConfig('sshLite.sshConfigPath', own);
      setIn(setting);
      given('Host web', '  UserKnownHostsFile /mine');
      expect(host('web').knownHostsFiles).toEqual({ user: ['/mine'], system: undefined });
    });
  });

  describe('when the setting for the SSH config file changes', () => {
    const real = workspace.getConfiguration;
    const listen = workspace.onDidChangeConfiguration;
    afterEach(() => {
      workspace.getConfiguration = real;
      workspace.onDidChangeConfiguration = listen;
    });
    const file = (name: string, text: string): string => {
      const full = path.join(sshFolder, name);
      fs.writeFileSync(full, text);
      return full;
    };
    const set = (setting: { globalValue?: string; workspaceValue?: string }): void => {
      setMockConfig('sshLite.sshConfigPath', setting.workspaceValue ?? setting.globalValue);
      workspace.getConfiguration = ((section?: string) => ({ ...real(section), inspect: () => setting })) as unknown as typeof real;
    };
    const names = (): string[] => HostService.getInstance().getAllHosts().map((h) => h.name);

    it('lists the hosts of the other file at once, and tells the panel', () => {
      let changed: (event: { affectsConfiguration(key: string): boolean }) => void = () => undefined;
      workspace.onDidChangeConfiguration = ((listener: typeof changed) => { changed = listener; return { dispose: () => undefined }; }) as any;
      given('Host first', '  User joe', 'Host gw-*', '  User one');
      const second = file('second', 'Host second\n  User joe\n');
      expect(names()).toEqual(['first']);
      let told = 0;
      HostService.getInstance().onDidChangeHosts(() => { told++; });
      set({ globalValue: second });
      changed({ affectsConfiguration: (key) => key === 'sshLite.sshConfigPath' });
      expect(told).toBe(1);
      expect(HostService.getInstance().getSSHConfigFileOf('first')).toBe(second);
      expect(names()).toEqual(['second']);
      expect(HostService.getInstance().getSSHConfigHost('gw-1', 'me').username).toBe('me');
    });

    it('decides again about known hosts files when only its origin changed', () => {
      given('Host web', '  UserKnownHostsFile /own', 'Host gw-*', '  UserKnownHostsFile /own');
      const own = path.join(sshFolder, 'config');
      const trusted = (): boolean[] => [host('web'), HostService.getInstance().getSSHConfigHost('gw-1', 'joe')].map((h) => !!h.knownHostsFiles);
      set({ workspaceValue: own });
      expect(trusted()).toEqual([false, false]);
      set({ globalValue: own });
      expect(trusted()).toEqual([true, true]);
      set({ workspaceValue: own });
      expect(trusted()).toEqual([false, false]);
    });

    it('does not show the hosts of the old file when the new one cannot be read', () => {
      given('Host first', '  User joe', 'Host gw-*', '  User one');
      expect(names()).toEqual(['first']);
      set({ globalValue: sshFolder }); // a folder
      expect(names()).toEqual([]);
      expect(HostService.getInstance().getSSHConfigHost('gw-1', 'me').username).toBe('me');
    });
  });

  it('count for a jump host from the same file', () => {
    given('Host gw', '  UserKnownHostsFile /kh_%n', '  HostKeyAlias gate', 'Host web', '  ProxyJump admin@gw:2222');
    expect(resolveJumpHost(host('web')).knownHostsFiles).toEqual({ user: ['/kh_gw'], alias: 'gate' });
  });
});

describe('ProxyJump and ProxyCommand', () => {
  it('have the finished address in %h and the typed name in %n', () => {
    given('Host web', '  HostName %h.example.com', '  Port 2200', '  User joe', '  ProxyJump %r@gw-%n-%h-%p:22',
      'Host cmd', '  HostName %h.example.com', '  Port 2200', '  User joe', '  ProxyCommand nc %h %p %r %n %%');
    expect(host('web').proxyJump).toBe('joe@gw-web-web.example.com-2200:22');
    expect(expandProxyCommand(host('cmd').proxyCommand!, host('cmd'))).toBe('nc cmd.example.com 2200 joe cmd %');
  });

  it('a jump host written with a user and port still has its own name in %n', () => {
    given('Host gw', '  HostName %h.example.com', '  ProxyCommand nc %h %p %n', 'Host web', '  ProxyJump admin@gw:2222');
    const jump = resolveJumpHost(host('web'));
    expect(jump).toMatchObject({ host: 'gw.example.com', port: 2222, username: 'admin', name: 'admin@gw:2222' });
    expect(expandProxyCommand(jump.proxyCommand!, jump)).toBe('nc gw.example.com 2222 gw');
  });
});

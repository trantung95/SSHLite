/**
 * HostService against a real SSH config file and the real parser: what is listed, and what
 * is left in the file after a host is removed.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clearMockConfig, setMockConfig, window } from '../__mocks__/vscode';
import { HostService } from './HostService';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-config-'));
const file = path.join(folder, 'config');
let service: HostService;
const list = () => service.getAllHosts().map((h) => `${h.name}=${h.id}`);

function given(content: string): void {
  fs.writeFileSync(file, content);
  service = HostService.getInstance();
}

beforeEach(() => {
  jest.clearAllMocks();
  clearMockConfig();
  setMockConfig('sshLite.sshConfigPath', file);
  (HostService as any)._instance = undefined;
});
afterAll(() => {
  clearMockConfig();
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('reading the SSH config', () => {
  it('lists every name of a Host line as its own host (C1)', () => {
    given('Host web1 web2 *.lan !web9\n  User root\nHost db\n  HostName 10.0.0.5\n  User root\n');
    expect(list()).toEqual(['db=10.0.0.5:22:root', 'web1=web1:22:root', 'web2=web2:22:root']);
  });

  it('understands keywords in any case (C22)', () => {
    given('host one\n  hostname 10.0.0.1\n  PORT 2222\n  user joe\n  identityfile /keys/one\n');
    expect(service.getAllHosts()).toEqual([
      expect.objectContaining({ name: 'one', id: '10.0.0.1:2222:joe', privateKeyPath: '/keys/one' }),
    ]);
  });

  it('lists the other hosts when one block has an unclosed quote, and names that block (C17)', () => {
    given('Host one\n  User a\n\nHost broken\n  IdentityFile "/keys/x\n\nHost two\n  User b\n');
    expect(list()).toEqual(['one=one:22:a', 'two=two:22:b']);
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect((window.showWarningMessage as jest.Mock).mock.calls[0][0]).toContain('Host broken');
    list();
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
  });

  it('tries again after the file could not be read (C21)', () => {
    const sameTime = new Date(2026, 0, 1);
    fs.rmSync(file, { force: true });
    fs.mkdirSync(file); // reading a folder fails
    fs.utimesSync(file, sameTime, sameTime);
    service = HostService.getInstance();
    expect(list()).toEqual([]);

    fs.rmdirSync(file);
    fs.writeFileSync(file, 'Host one\n  User a\n');
    fs.utimesSync(file, sameTime, sameTime);
    expect(list()).toEqual(['one=one:22:a']);
  });
});

describe('removing a host from the SSH config (C10)', () => {
  const removed = async (content: string, name: string): Promise<string> => {
    given(content);
    await service.removeHostFromSSHConfig(name);
    return fs.readFileSync(file, 'utf-8');
  };

  it('removes only its block and keeps the rest as typed', async () => {
    const text = await removed(
      '# mine\nHost one\n\tUser a\n\n# the database\nHost  db\n  hostname=10.0.0.5\n\nMatch host x\n  User z\n',
      'one'
    );
    expect(text).toBe('# mine\n# the database\nHost  db\n  hostname=10.0.0.5\n\nMatch host x\n  User z\n');
  });

  it('removes one name of a shared block and keeps the others', async () => {
    const text = await removed('Host web1 web2 web22\n  User root\n', 'web2');
    expect(text).toBe('Host web1 web22\n  User root\n');
    expect(list()).toEqual(['web1=web1:22:root', 'web22=web22:22:root']);
  });

  it('keeps Windows line endings', async () => {
    expect(await removed('Host one\r\n  User a\r\nHost two\r\n  User b\r\n', 'one')).toBe('Host two\r\n  User b\r\n');
  });

  it('changes nothing and says so when the name is not in the file', async () => {
    given('Host one\n  User a\n');
    await expect(service.removeHostFromSSHConfig('gone')).rejects.toThrow('"gone" was not found');
    expect(fs.readFileSync(file, 'utf-8')).toBe('Host one\n  User a\n');
  });
});

it('exports a key in the home folder as ~/ with forward slashes (S13)', () => {
  given(`Host k\n  User u\n  IdentityFile ${path.join(os.homedir(), '.ssh', 'id')}\n`);
  expect(service.getAllHostsForExport()[0].privateKeyPath).toBe('~/.ssh/id');
});

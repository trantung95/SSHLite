/**
 * The SSH config file and the known hosts files, compared with the real `ssh` of the container
 * lab. Throw-away servers are named sshlite-roadmap-conn-* and use the ports 23160-23169.
 */
import { clearSshFolder, sshFolder } from '../__mocks__/testHome';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { useMemory } from '../__mocks__/testSshServer';
import { clearMockConfig, setMockConfig, window } from '../__mocks__/vscode';
import { resolveJumpHost } from '../connection/jumpHosts';
import { expandProxyCommand } from '../connection/proxyCommand';
import { SSHConnection } from '../connection/SSHConnection';
import { HostService } from '../services/HostService';
import type { IHostConfig } from '../types';
import { LAB, labHost } from './labServers';

jest.setTimeout(120000);

const run = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf-8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
const inside = (container: string, script: string): string => run('exec', container, 'sh', '-c', script).trim();
const lab = (name: string): string => `sshlite-roadmap-${name}-1`;

const started: string[] = [];
/** A server of its own that a test may change, in the network of the lab. */
async function throwAway(name: string, image: string, port: number, network = 'front'): Promise<string> {
  const container = `sshlite-roadmap-conn-${name}`;
  remove(container);
  started.push(container);
  run('run', '-d', '--name', container, '--network', `sshlite-roadmap_${network}`, '-p', `127.0.0.1:${port}:22`, `sshlite-roadmap-${image}`);
  for (let i = 0; i < 100; i++) {
    const greeting = await new Promise<string>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.setTimeout(1000, () => socket.destroy());
      socket.once('data', (data) => { resolve(data.toString()); socket.destroy(); });
      socket.on('error', () => resolve('')).once('close', () => resolve(''));
    });
    if (greeting.startsWith('SSH-')) { return container; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${container} did not start`);
}
function remove(container: string): void {
  try {
    run('rm', '-f', container);
  } catch { /* it was not there */ }
}
afterAll(() => started.forEach(remove));

// The file for all users: only Windows lets a test put it elsewhere, so the SSH config names it
const programData = fs.mkdtempSync(path.join(os.tmpdir(), 'program-data-'));
const realProgramData = process.env.ProgramData;
const systemFile = path.join(programData, 'ssh', 'ssh_known_hosts');
const globalLine = `  GlobalKnownHostsFile ${systemFile}`;

let memory: ReturnType<typeof useMemory>;
const open: SSHConnection[] = [];
beforeEach(() => {
  memory = useMemory();
  clearMockConfig();
  setMockConfig('sshLite.connectionTimeout', 20000);
  window.showInputBox.mockResolvedValue('testpass');
  process.env.ProgramData = programData;
  fs.mkdirSync(path.dirname(systemFile), { recursive: true });
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.disconnect()));
  process.env.ProgramData = realProgramData;
  fs.rmSync(path.dirname(systemFile), { recursive: true, force: true });
  clearSshFolder();
});

/** The hosts of this SSH config file. */
function given(config: string): (name: string) => IHostConfig {
  fs.mkdirSync(sshFolder, { recursive: true });
  fs.writeFileSync(path.join(sshFolder, 'config'), config);
  (HostService as any)._instance = undefined;
  return (name) => HostService.getInstance().getAllHosts().find((h) => h.name === name)!;
}
async function login(host: IHostConfig): Promise<SSHConnection> {
  const connection = new SSHConnection(host);
  open.push(connection);
  await connection.connect();
  return connection;
}
const questions = (): string[] => window.showInformationMessage.mock.calls.map((c: any[]) => String(c[0]));
const warnings = (): string[] => window.showWarningMessage.mock.calls.map((c: any[]) => String(c[0]));

describe('tokens of the SSH config file', () => {
  const CONFIG = `
Host web1 web2
  HostName %h.example.com
Host percent
  HostName a%%b
Host twice
  HostName %h-%h.lan
Host plain
  HostName 10.0.0.5
Match host web1.example.com
  User matched
Host jump
  HostName %h.example.com
  Port 2200
  User joe
  ProxyJump admin@gw-%n-%h-%p-%r:22
  IdentityFile /k_%h_%n_%p_%r_%k_%%
Host cmd
  HostName %h.example.com
  Port 2200
  User joe
  ProxyCommand echo %h %p %r %n %%
Host *
  User testuser
`;

  it.each(['debian', 'arch'])('mean the same as for the ssh of %s', (name) => {
    const file = `/tmp/sshlite-conn-${process.pid}`;
    const host = given(CONFIG);
    execFileSync('docker', ['exec', '-i', lab(name), 'sh', '-c', `cat > ${file}`], { input: CONFIG });
    try {
      for (const server of ['web1', 'web2', 'percent', 'twice', 'plain', 'jump', 'cmd']) {
        const real = Object.fromEntries(inside(lab(name), `ssh -F ${file} -G ${server}`).split('\n').map((l) => l.split(/ (.*)/s)));
        expect({ server, host: host(server).host, port: String(host(server).port), user: host(server).username })
          .toEqual({ server, host: real.hostname, port: real.port, user: real.user });
      }
      const talk = (server: string): string => inside(lab(name), `ssh -v -F ${file} -o BatchMode=yes ${server} 2>&1 || true`);
      const jump = talk('jump');
      expect(/identity file (\S+) type/.exec(jump)![1]).toBe(host('jump').privateKeyPath);
      const [, user, port, address] = /Executing proxy command: exec ssh -l (\S+) -p (\d+) .* (\S+)\r?\n/.exec(jump + '\n')!;
      expect(host('jump').proxyJump).toBe(`${user}@${address}:${port}`);
      expect(/Executing proxy command: exec (.*)/.exec(talk('cmd'))![1].trim()).toBe(expandProxyCommand(host('cmd').proxyCommand!, host('cmd')));
    } finally {
      inside(lab(name), `rm -f ${file}`);
    }
  });

  it('lead to the server, also as a jump host', async () => {
    const host = given(`Host 127.0.0\n  HostName %h.1\n  Port ${LAB.bastionA}\nHost inn\n  HostName %her\n  ProxyJump 127.0.0\nHost *\n  User testuser\n`);
    expect((await (await login(host('127.0.0'))).exec('cat ~/whoami.txt')).trim()).toBe('bastion-a');
    expect(resolveJumpHost(host('inn'))).toMatchObject({ host: '127.0.0.1', port: LAB.bastionA });
    expect((await (await login(host('inn'))).exec('cat ~/whoami.txt')).trim()).toBe('inner-a');
  });
});

describe('known hosts files of OpenSSH', () => {
  /** Lines for these names with every host key of the server, as `ssh-keyscan` writes them. */
  const keysOf = (container: string, names: string, prefix = ''): string =>
    inside(container, 'cat /etc/ssh/ssh_host_*_key.pub').split('\n').map((l) => `${prefix}${names} ${l.split(' ').slice(0, 2).join(' ')}\n`).join('');
  const address = `[127.0.0.1]:${LAB.debian}`;
  const debian = (more = ''): IHostConfig =>
    given(`Host debian\n  HostName 127.0.0.1\n  Port ${LAB.debian}\n  User testuser\n${globalLine}\n${more}\n`)('debian');

  it.each([
    ['hashed by ssh-keygen', () => {
      const file = `/tmp/sshlite-conn-kh-${process.pid}`;
      execFileSync('docker', ['exec', '-i', lab('debian'), 'sh', '-c', `cat > ${file}`], { input: keysOf(lab('debian'), address) });
      return inside(lab('debian'), `ssh-keygen -q -H -f ${file} >/dev/null 2>&1; cat ${file}; rm -f ${file} ${file}.old`) + '\n';
    }],
    ['with a port', () => keysOf(lab('debian'), address)],
    ['with wildcards and an exception', () => keysOf(lab('debian'), `[127.0.0.*]:${LAB.debian},![127.0.0.9]:*`)],
  ])('the file for all users is read: names %s', async (_name, lines) => {
    fs.writeFileSync(systemFile, lines());
    const before = fs.readFileSync(systemFile, 'utf-8');
    const c = await login(debian());
    expect((await c.exec('cat ~/whoami.txt')).trim()).toBe('debian');
    expect([...questions(), ...warnings()]).toEqual([]);
    expect(fs.readFileSync(systemFile, 'utf-8')).toBe(before);
  });

  (process.platform === 'win32' ? it : it.skip)('the default file of Windows is read, but asks once', async () => {
    const host = given(`Host debian\n  HostName 127.0.0.1\n  Port ${LAB.debian}\n  User testuser\n`)('debian');
    fs.writeFileSync(systemFile, keysOf(lab('debian'), address));
    await login(host);
    await login(host);
    expect(questions()).toEqual([expect.stringContaining(`The file ${systemFile} lists this key for this server.`)]);
    expect(warnings()).toEqual([]);
  });

  it('a revoked, another and an excepted key there have their usual answers', async () => {
    fs.writeFileSync(systemFile, keysOf(lab('debian'), '*', '@revoked '));
    await expect(login(debian())).rejects.toThrow(`marked as revoked in ${systemFile}`);
    expect(questions()).toEqual([]);

    fs.writeFileSync(systemFile, keysOf(lab('rocky'), address));
    window.showWarningMessage.mockResolvedValue('Reject');
    await expect(login(debian())).rejects.toThrow('Host denied');
    expect(warnings().join()).toContain('HOST KEY CHANGED');

    fs.writeFileSync(systemFile, keysOf(lab('rocky'), `*,!${address}`));
    await login(debian());
    expect(questions().join()).toContain("can't be established");
  });

  it('UserKnownHostsFile and GlobalKnownHostsFile name other files', async () => {
    const own = path.join(programData, 'own hosts');
    fs.writeFileSync(own, keysOf(lab('debian'), address));
    // These would lead to a warning, but do not count now
    fs.writeFileSync(systemFile, keysOf(lab('rocky'), address));
    const host = given(`Host debian\n  HostName 127.0.0.1\n  Port ${LAB.debian}\n  User testuser\n  UserKnownHostsFile /missing "${own}"\n  GlobalKnownHostsFile none\n`)('debian');
    fs.writeFileSync(path.join(sshFolder, 'known_hosts'), keysOf(lab('rocky'), address));
    await login(host);
    expect([...questions(), ...warnings()]).toEqual([]);
  });

  it('an unreadable file does not stop a login', async () => {
    fs.mkdirSync(systemFile, { recursive: true });
    await login(debian());
    expect(questions().join()).toContain(`The file ${systemFile} could not be read`);
  });

  describe('a server with a host certificate', () => {
    let container: string;
    let authority: string;
    beforeAll(async () => {
      container = await throwAway('cert', 'debian', 23160);
      inside(container, 'cd /opt/lab && ssh-keygen -q -t ed25519 -N "" -f ca && for k in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -q -s ca -I lab -h -n "certified,127.0.0.1" "$k"; '
        + 'echo "HostCertificate ${k%.pub}-cert.pub" >> sshd_config; done; kill -HUP 1');
      await new Promise((r) => setTimeout(r, 1500));
      authority = inside(container, 'cut -d" " -f1,2 /opt/lab/ca.pub');
    });
    const certified = (): IHostConfig => given(`Host cert\n  HostName 127.0.0.1\n  Port 23160\n  User testuser\n${globalLine}\n`)('cert');

    it('is trusted by ssh through the authority, and SSH Lite asks', async () => {
      const real = inside(lab('debian'), `echo '@cert-authority * ${authority}' > /tmp/ca-${process.pid}; `
        + `ssh -v -o HostKeyAlias=certified -o UserKnownHostsFile=/tmp/ca-${process.pid} -o BatchMode=yes testuser@sshlite-roadmap-conn-cert true 2>&1 || true; rm -f /tmp/ca-${process.pid}`);
      expect(real).toMatch(/Server host certificate: ssh-\S+-cert-v01@openssh.com/);
      expect(real).toContain("Host 'certified' is known and matches the");
      expect(real).toContain('Permission denied'); // only the login fails, the host key was accepted

      fs.writeFileSync(systemFile, `@cert-authority * ${authority}\n`);
      window.showInformationMessage.mockResolvedValueOnce('No');
      await expect(login(certified())).rejects.toThrow('Host denied');
      const c = await login(certified());
      expect(await c.exec('echo ok')).toBe('ok\n');
      expect(warnings()).toEqual([]);
      expect(questions()).toHaveLength(2);
      expect(questions()[1]).toContain(`The file ${systemFile} trusts this server through a certificate authority. SSH Lite cannot check host certificates`);
      const shown = /SHA256:(\S+)/.exec(questions()[1])![1];
      expect(inside(container, 'for k in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $k; done')).toContain(shown.replace(/=+$/, ''));
      await login(certified());
      expect(questions()).toHaveLength(2);
    });

    it('is accepted by its plain key, without a word about the certificate', async () => {
      fs.writeFileSync(systemFile, `@cert-authority * ${authority}\n${keysOf(container, '[127.0.0.1]:23160')}`);
      await login(certified());
      expect([...questions(), ...warnings()]).toEqual([]);
    });

    it('that offers nothing but the certificate is refused with a reason', async () => {
      inside(container, 'echo "HostKeyAlgorithms ssh-ed25519-cert-v01@openssh.com" >> /opt/lab/sshd_config; kill -HUP 1');
      await new Promise((r) => setTimeout(r, 1500));
      const error = await login(certified()).then(() => undefined, (e: Error) => e);
      expect(error?.message).toMatch(/host key/i);
      expect(memory.state.get('sshLite.knownHosts')).toBeUndefined();
    });
  });
});

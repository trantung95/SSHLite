/**
 * The SSH config file and the known hosts files, compared with the real `ssh` of the container
 * lab, and servers that stop answering without a word. Throw-away servers are named sshlite-roadmap-conn-* and use the ports 23160-23170.
 */
import { clearSshFolder, sshFolder } from '../__mocks__/testHome';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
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

  describe('HostKeyAlias', () => {
    const every = `rocky,[rocky]:22,[127.0.0.1]:${LAB.rocky}`;
    it.each([
      ['the alias is listed', () => keysOf(lab('rocky'), 'gate'), 'accepted'],
      ['in capitals, with a wildcard', () => keysOf(lab('rocky'), 'GA*'), 'accepted'],
      ['the address has other keys', () => keysOf(lab('debian'), every) + keysOf(lab('rocky'), 'gate'), 'accepted'],
      ['only the address is listed', () => keysOf(lab('rocky'), every), 'unknown'],
      ['the alias is listed with a port', () => keysOf(lab('rocky'), `[gate]:22,[gate]:${LAB.rocky}`), 'unknown'],
      ['the alias has other keys', () => keysOf(lab('rocky'), every) + keysOf(lab('debian'), 'gate'), 'changed'],
      ['the alias has a revoked key', () => keysOf(lab('rocky'), 'gate') + keysOf(lab('rocky'), 'gate', '@revoked '), 'revoked'],
    ])('means the same as for the real ssh: %s', async (_name, lines, answer) => {
      const file = `/tmp/sshlite-conn-alias-${process.pid}`;
      execFileSync('docker', ['exec', '-i', lab('debian'), 'sh', '-c', `cat > ${file}`], { input: lines() });
      const real = inside(lab('debian'), `ssh -o HostKeyAlias=Gate -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=${file} -o StrictHostKeyChecking=yes `
        + `-o BatchMode=yes testuser@rocky true 2>&1 || true; rm -f ${file}`);
      const says = (text: string): string => (/revoked/.test(text) ? 'revoked' : /CHANGED/.test(text) ? 'changed'
        : /host key is known for|can't be established/.test(text) ? 'unknown' : 'accepted');
      expect(says(real)).toBe(answer);
      if (answer === 'accepted') { expect(real).toContain('Permission denied'); } // only the login fails

      fs.writeFileSync(systemFile, lines());
      window.showInformationMessage.mockResolvedValue('No');
      window.showWarningMessage.mockResolvedValue('Reject');
      const host = given(`Host rocky\n  HostName 127.0.0.1\n  Port ${LAB.rocky}\n  User testuser\n  HostKeyAlias Gate\n${globalLine}\n`)('rocky');
      const error = await login(host).then(() => '', (e: Error) => e.message);
      expect(error === '').toBe(answer === 'accepted');
      expect(says([error, ...questions(), ...warnings()].join('\n'))).toBe(answer);
    });

    it('counts for a jump host and for the server behind it, each with its own', async () => {
      fs.writeFileSync(systemFile, keysOf(lab('bastion-a'), 'gate') + keysOf(lab('inner-a'), 'one') + keysOf(lab('rocky'), `inner,[127.0.0.1]:${LAB.bastionA}`));
      const host = given(`Host gw\n  HostName 127.0.0.1\n  Port ${LAB.bastionA}\n  HostKeyAlias gate\nHost inn\n  HostName inner\n  ProxyJump gw\n`
        + `  HostKeyAlias one\nHost *\n  User testuser\n${globalLine}\n`)('inn');
      expect((await (await login(host)).exec('cat ~/whoami.txt')).trim()).toBe('inner-a');
      expect([...questions(), ...warnings()]).toEqual([]);
    });
  });

  describe('a server with RSA, ECDSA and Ed25519 keys, login after login', () => {
    const PORT = 23170;
    const at = `[127.0.0.1]:${PORT}`;
    const KEYS = 'sshLite.knownHosts';
    let server: string;
    let file: string;
    beforeAll(async () => { server = await throwAway('keys', 'debian', PORT); });
    beforeEach(() => {
      fs.mkdirSync(sshFolder, { recursive: true });
      file = path.join(sshFolder, 'known_hosts');
      window.showInformationMessage.mockResolvedValue('Yes, Connect');
    });
    afterAll(() => remove(server));

    const only = (type: string, container: string, names: string): string =>
      keysOf(container, names).split('\n').filter((l) => l.includes(` ${type}`)).join('\n') + '\n';
    const fingerprint = (type: string, container = server): string =>
      createHash('sha256').update(Buffer.from(only(type, container, 'x').split(' ')[2], 'base64')).digest('base64');
    const again = async (host = labHost(PORT)): Promise<void> => (await login(host)).disconnect();
    const asked = (): number => questions().length + warnings().length;
    /** Runs a script that changes the host keys and lets sshd read them. */
    const change = async (script: string): Promise<void> => {
      inside(server, `cd /etc/ssh; ${script}; kill -HUP 1`);
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (await new Promise((resolve) => {
          const socket = net.connect(PORT, '127.0.0.1');
          socket.once('data', () => { resolve(true); socket.destroy(); });
          socket.on('error', () => resolve(false)).once('close', () => resolve(false));
        })) { return; }
      }
      throw new Error('sshd did not come back');
    };

    it.each(['ecdsa', 'ssh-rsa', 'ssh-ed25519'])('only its %s key is listed: no question, also once known_hosts is gone', async (type) => {
      expect(keysOf(server, 'x').trim().split('\n')).toHaveLength(3);
      fs.writeFileSync(file, only(type, server, at));
      await again();
      await again();
      fs.rmSync(file);
      await again();
      expect(asked()).toBe(0);
      expect(memory.state.get(KEYS)).toEqual({ [`127.0.0.1:${PORT}`]: fingerprint(type) });
    });

    it('the same for a jump host and for the server behind it', async () => {
      const host = labHost(22, { host: server, proxyJump: `127.0.0.1:${LAB.bastionA}` });
      fs.writeFileSync(file, only('ecdsa', server, server) + only('ecdsa', lab('bastion-a'), `[127.0.0.1]:${LAB.bastionA}`));
      await again(host);
      await again(host);
      fs.rmSync(file);
      await again(host);
      expect(asked()).toBe(0);
      expect(Object.values(memory.state.get(KEYS)).sort()).toEqual([fingerprint('ecdsa'), fingerprint('ecdsa', lab('bastion-a'))].sort());
    });

    it('the listed key is outdated and the new one was accepted: no further question', async () => {
      fs.writeFileSync(file, only('ecdsa', lab('rocky'), at)); // a key of another server
      window.showWarningMessage.mockResolvedValue('Accept New Key');
      await again();
      expect(warnings()).toEqual([expect.stringContaining('HOST KEY CHANGED')]);
      expect(memory.state.get(KEYS)).toEqual({ [`127.0.0.1:${PORT}`]: fingerprint('ecdsa') });
      await again();
      fs.rmSync(file);
      await again();
      expect(asked()).toBe(1);
    });

    it('a fingerprint of an older version, which stored no type, with another type in known_hosts: no question', async () => {
      memory.state.set(KEYS, { [`127.0.0.1:${PORT}`]: fingerprint('ssh-ed25519') });
      fs.writeFileSync(file, only('ecdsa', server, at));
      await again();
      await again();
      expect(asked()).toBe(0);
    });

    it.each([
      ['has lost the stored key', 'mkdir gone; mv ssh_host_ecdsa_key* gone', 'mv gone/* .; rmdir gone', 'ssh-ed25519'],
      ['has another key of that type', 'mkdir gone; mv ssh_host_ecdsa_key* gone; ssh-keygen -q -t ecdsa -N "" -f ssh_host_ecdsa_key', 'mv -f gone/* .; rmdir gone', 'ecdsa'],
    ])('warns when the server %s', async (_name, script, undo, shown) => {
      fs.writeFileSync(file, only('ecdsa', server, at));
      await again();
      const old = fingerprint('ecdsa');
      await change(script);
      try {
        window.showWarningMessage.mockResolvedValue('Reject');
        await expect(again()).rejects.toThrow('Host denied');
        fs.writeFileSync(file, keysOf(server, at)); // known_hosts has the new keys: still a warning
        await expect(again()).rejects.toThrow('Host denied');
        expect(warnings()).toHaveLength(2);
        for (const warning of warnings()) {
          expect(warning).toContain(`Old fingerprint: SHA256:${old.slice(0, 16)}`);
          expect(warning).toContain(`New fingerprint: SHA256:${fingerprint(shown).slice(0, 16)}`);
        }
        expect(memory.state.get(KEYS)).toEqual({ [`127.0.0.1:${PORT}`]: old });
      } finally {
        await change(undo);
      }
    });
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

describe('a server that dies without a word', () => {
  const MB = 1 << 20;
  const pieces = (bytes: number) => async function* () { for (let i = 0; i < bytes; i += MB) { yield Buffer.alloc(MB, 'n'); } };
  const folder = `/tmp/sshlite-conn-${process.pid}`;
  afterAll(() => {
    clean(lab('inner-a'));
  });
  const clean = (container: string): string => inside(container, `rm -rf ${folder}`);

  /** Text of the failure and the seconds from now until then. */
  const failing = (work: Promise<unknown>): Promise<{ seconds: number; message: string }> => {
    const start = Date.now();
    return work.then(() => { throw new Error('it worked'); }, (e: Error) => ({ seconds: (Date.now() - start) / 1000, message: e.message }));
  };

  /** Its files are in `files`; pausing `container` makes every packet disappear, and no connection is closed. */
  const servers: Array<[string, string, number, () => Promise<{ container: string; files: string; host: IHostConfig }>]> = [
    ['the jump host', 'jump', 23161, async () => {
      const container = await throwAway('jump', 'bastion-a', 23161);
      run('network', 'connect', 'sshlite-roadmap_inner-a', container);
      return { container, files: lab('inner-a'), host: labHost(22, { host: 'inner', proxyJump: '127.0.0.1:23161' }) };
    }],
    ['the server itself', 'direct', 23162, async () => {
      const container = await throwAway('direct', 'debian', 23162);
      return { container, files: container, host: labHost(23162) };
    }],
  ];

  it.each(servers)('%s: an upload and a save fail after 60 seconds, the rest with the keepalive', async (_name, _id, _port, start) => {
    const { container, files, host } = await start();
    const c = await login(host);
    await c.exec(`mkdir -p ${folder} && cd ${folder} && echo old > up && echo old > save && head -c 300000000 /dev/zero > big`);
    await c.listFiles(folder);
    const work = [
      c.uploadFile(`${folder}/up`, pieces(800 * MB), { overwrite: true }),
      c.writeFile(`${folder}/save`, Buffer.alloc(400 * MB, 'n')),
      c.readFile(`${folder}/big`),
      c.exec('sleep 300'),
    ].map(failing);
    await new Promise((r) => setTimeout(r, 700));
    run('pause', container);
    try {
      const [upload, save] = await Promise.all(work.slice(0, 2));
      expect(upload.message).toMatch(/^The server did not answer for 60 seconds\. An unfinished file may be left on the server: \S+$/);
      expect(save.message).toBe(`Failed to write file: The server did not answer for 60 seconds. "${folder}/save" on the server may be incomplete: save it again`);
      for (const { seconds } of [upload, save]) {
        expect(seconds).toBeGreaterThan(58);
        expect(seconds).toBeLessThan(66);
      }
      // It comes back before the connection is given up: the unfinished file goes, the old one was never touched
      run('unpause', container);
      await new Promise((r) => setTimeout(r, 5000));
      expect(inside(files, `cd ${folder}; ls -A; cat up`).split('\n')).toEqual(['big', 'save', 'up', 'old']);
      await c.disconnect();
      await Promise.all(work);
    } finally {
      try { run('unpause', container); } catch { /* it runs already */ }
      clean(files);
    }
  }, 180000);

  it('with a shorter keepalive everything ends after about four of its intervals, with a clear text', async () => {
    const { container, host } = await servers[0][3]();
    setMockConfig('sshLite.keepaliveInterval', 5000);
    const c = await login(host);
    await c.exec(`mkdir -p ${folder} && head -c 300000000 /dev/zero > ${folder}/big`);
    await c.listFiles(folder);
    const work = [
      c.uploadFile(`${folder}/up`, pieces(800 * MB), { overwrite: true }), c.writeFile(`${folder}/save`, Buffer.alloc(400 * MB)),
      c.readFile(`${folder}/big`), c.exec('sleep 300'),
    ].map(failing);
    await new Promise((r) => setTimeout(r, 700));
    run('pause', container);
    const results = await Promise.all([...work, failing(c.listFiles(folder)), failing(c.mkdir(`${folder}/new`))]);
    for (const { seconds, message } of results) {
      expect(message).toMatch(/connection to the server was lost|Connection lost to/i);
      expect(seconds).toBeGreaterThan(14);
      expect(seconds).toBeLessThan(26);
    }
  });

  it('is told from a slow line: a save that takes more than a minute is finished', async () => {
    const rate = 64 * 1024;
    const line = net.createServer((near) => {
      const far = net.connect(LAB.debian, '127.0.0.1');
      for (const [from, to] of [[near, far], [far, near]]) {
        from.on('data', (data) => { from.pause(); setTimeout(() => { to.write(data); from.resume(); }, data.length / rate * 1000); });
        from.on('error', () => undefined).on('close', () => to.destroy());
      }
    });
    await new Promise<void>((r) => line.listen(23163, '127.0.0.1', () => r()));
    try {
      const c = await login(labHost(23163));
      const content = Buffer.alloc(4.5 * MB, 'slow ');
      const start = Date.now();
      await c.exec(`mkdir -p ${folder}`);
      await Promise.all([c.writeFile(`${folder}/slow`, content), c.uploadFile(`${folder}/other`, pieces(MB), { overwrite: false })]);
      expect(Date.now() - start).toBeGreaterThan(62000);
      expect(inside(lab('debian'), `sha256sum < ${folder}/slow`)).toContain(createHash('sha256').update(content).digest('hex'));
    } finally {
      clean(lab('debian'));
      line.close();
    }
  }, 180000);
});

/** Jump hosts, proxies, the SSH config file and known_hosts against the container lab. */
import { clearSshFolder, sshFolder } from '../__mocks__/testHome';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { useMemory } from '../__mocks__/testSshServer';
import { setMockConfig, window } from '../__mocks__/vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { isRouteError } from '../connection/routeErrors';
import { setProxyCommandApprovals } from '../connection/route';
import { SSHConnection } from '../connection/SSHConnection';
import { buildUri, CRON_SCHEME, ENV_SCHEME, RemoteCronDocumentProvider, RemoteEnvDocumentProvider } from '../providers/VirtualDocProviders';
import { FileService } from '../services/FileService';
import { HostService } from '../services/HostService';
import { ConnectionState, type IHostConfig, type IRemoteFile } from '../types';
import { buildHostId } from '../utils/hostId';
import { LAB, labHost } from './labServers';

jest.setTimeout(120000);

const A = `127.0.0.1:${LAB.bastionA}`;
const B = `127.0.0.1:${LAB.bastionB}`;
const container = (name: string): string => `sshlite-roadmap-${name}-1`;
const docker = (name: string, command: string): string =>
  execFileSync('docker', ['exec', container(name), 'sh', '-c', command], { encoding: 'utf-8', timeout: 30000 }).trim();
const folder = `sshlite-routes-${process.pid}`;

let memory: ReturnType<typeof useMemory>;
let asked: string[];
const open: SSHConnection[] = [];

/** Answers every password question; `more` maps a part of the question to another answer. */
function answer(more: Record<string, string | undefined> = {}): void {
  window.showInputBox.mockImplementation(async (o: any) => {
    const text = `${o.title ?? ''} ${o.prompt}`;
    asked.push(text);
    // Without the way to the server, which can name another account
    const key = Object.keys(more).find((k) => text.replace(/ via .*?(?= \(jump host\)|$)/, '').includes(k));
    return key ? more[key] : 'testpass';
  });
}

beforeEach(() => {
  memory = useMemory();
  asked = [];
  answer();
  setMockConfig('sshLite.connectionTimeout', 20000);
  (HostService as any)._instance = undefined;
  setProxyCommandApprovals({
    get: (key: string, fallback: unknown) => memory.state.get(key) ?? fallback,
    update: async (key: string, value: unknown) => void memory.state.set(key, value),
  } as any);
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.disconnect()));
  clearSshFolder();
});

const inner = (route: Partial<IHostConfig>): IHostConfig => labHost(22, { name: 'inner', host: 'inner', ...route });
const connection = (h: IHostConfig): SSHConnection => {
  const c = new SSHConnection(h);
  open.push(c);
  return c;
};
const login = async (h: IHostConfig): Promise<SSHConnection> => {
  const c = connection(h);
  await c.connect();
  return c;
};
const whoami = async (c: SSHConnection): Promise<string> => (await c.exec('cat ~/whoami.txt')).trim();
const failure = (h: IHostConfig): Promise<Error> => connection(h).connect().then(() => { throw new Error('connected'); }, (e) => e);
const settle = async (check: () => boolean, seconds = 15): Promise<void> => {
  const end = Date.now() + seconds * 1000;
  while (!check() && Date.now() < end) { await new Promise((r) => setTimeout(r, 100)); }
  expect(check()).toBe(true);
};
/** SSH logins open on a server right now that came from outside it. */
const sessions = (name: string): number => Number(docker(name, "grep -cE '^ *[0-9]+: [0-9A-F]+:0016 [0-9A-F]+:[0-9A-F]+ 01' /proc/net/tcp || true"));

describe('round 1: reaching every server', () => {
  it.each([
    ['one jump host', 'inner-a', inner({ proxyJump: A })],
    ['the other network', 'inner-b', inner({ proxyJump: B })],
    ['two jump hosts', 'deep', labHost(22, { host: 'deep', proxyJump: `${A},inner` })],
    ['three jump hosts', 'deep', labHost(22, { host: '127.0.0.1', proxyJump: `ssh://testuser@${A},admin@inner:22,deep` })],
    ['SOCKS5', 'inner-a', inner({ proxyUrl: `socks5h://127.0.0.1:${LAB.socks}` })],
    ['SOCKS5 with login', 'inner-a', inner({ proxyUrl: `socks5://proxyuser@127.0.0.1:${LAB.socksWithLogin}` })],
    ['HTTP', 'inner-a', inner({ proxyUrl: `http://127.0.0.1:${LAB.httpProxy}` })],
    ['HTTP with login', 'inner-a', inner({ proxyUrl: `http://proxyuser@127.0.0.1:${LAB.httpProxyWithLogin}` })],
    ['a proxy command', 'inner-a', inner({ proxyCommand: `docker exec -i ${container('bastion-a')} nc %h %p` })],
  ])('%s', async (_way, name, h) => {
    answer({ 'admin@': 'adminpass', proxyuser: 'proxypass' });
    window.showWarningMessage.mockResolvedValue('Run');
    const c = await login(h);
    expect(await whoami(c)).toBe(name);
    await c.disconnect();
  });

  it('a jump host behind a proxy, and one named in the SSH config file with its own way', async () => {
    fs.mkdirSync(sshFolder, { recursive: true });
    fs.writeFileSync(path.join(sshFolder, 'config'), 'Include hosts\nHost *\n  User testuser\n');
    fs.writeFileSync(path.join(sshFolder, 'hosts'),
      `Host gate\n  HostName 127.0.0.1\n  Port ${LAB.bastionA}\nHost middle\n  HostName inner\n  ProxyJump gate\nHost end\n  HostName deep\n  ProxyJump middle\n`);
    const end = HostService.getInstance().getAllHosts().find((h) => h.name === 'end')!;
    expect(await whoami(await login(end))).toBe('deep');
    expect(asked).toHaveLength(3);
    setMockConfig('sshLite.hosts', [{ name: 'via proxy', host: 'inner', port: 22, username: 'testuser', proxyUrl: `socks5://127.0.0.1:${LAB.socks}` }]);
    expect(await whoami(await login(labHost(22, { host: 'deep', proxyJump: 'via proxy' })))).toBe('deep');
  });

  it('logs in to jump hosts without a user as the user of the target, whatever the others in the list are', async () => {
    answer({ 'admin@': 'adminpass' });
    const users = (name: string): string => docker(name, "ps -o args | sed -n 's/^sshd[^:]*: \\(testuser\\|admin\\)$/\\1/p' | sort -u");
    const before = users('bastion-a');
    const c = await login(labHost(22, { host: 'deep', proxyJump: `${A},admin@inner` }));
    expect(await whoami(c)).toBe('deep');
    expect(asked.map((text) => /\S+@\S+/.exec(text)![0])).toEqual(['testuser@127.0.0.1', 'admin@inner', 'testuser@deep']);
    if (!before) { expect(users('bastion-a')).toBe('testuser'); }
  });

  it('for the SSH config file that is the user of this computer, as for the real ssh', async () => {
    const real = docker('debian', 'ssh -v -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -J bastion-a,admin@inner testuser@deep true 2>&1 || true');
    expect(real).toContain("Authenticating to bastion-a:22 as 'root'"); // `docker exec` is root there

    fs.mkdirSync(sshFolder, { recursive: true });
    fs.writeFileSync(path.join(sshFolder, 'config'), `Host end\n  HostName deep\n  User testuser\n  ProxyJump ${A},admin@inner\n`);
    answer({ '(jump host)': undefined });
    await failure(HostService.getInstance().getAllHosts().find((h) => h.name === 'end')!);
    expect(asked).toEqual([expect.stringContaining(`${os.userInfo().username}@127.0.0.1`)]);
  });

  it('ssh -W with a key as the proxy command, and it leaves no process behind', async () => {
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'key-'));
    const key = path.join(files, 'id');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', folder, '-f', key]);
    const line = fs.readFileSync(`${key}.pub`, 'utf-8').trim();
    docker('bastion-a', `echo '${line}' >> ~testuser/.ssh/authorized_keys; chown testuser ~testuser/.ssh/authorized_keys; chmod 600 ~testuser/.ssh/authorized_keys`);
    try {
      window.showWarningMessage.mockResolvedValue('Run');
      const before = sessions('bastion-a');
      const options = '-o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null';
      const c = await login(inner({ proxyCommand: `ssh -i "${key}" ${options} -W %h:%p -p ${LAB.bastionA} testuser@127.0.0.1` }));
      expect(await whoami(c)).toBe('inner-a');
      expect(sessions('bastion-a')).toBe(before + 1);
      await c.disconnect();
      await settle(() => sessions('bastion-a') === before);
      const error = await failure(inner({ proxyCommand: `ssh ${options} -W %h:%p -p ${LAB.bastionA} testuser@127.0.0.1` }));
      expect(error.message).toMatch(/The proxy command of inner failed: it ended with code 255\. .*Permission denied/);
    } finally {
      docker('bastion-a', `sed -i '/${folder}/d' ~testuser/.ssh/authorized_keys`);
    }
  });

  it('runs no command on a jump host', async () => {
    const h = labHost(LAB.bastionA);
    const hop = new SSHConnection(h, undefined, { isJumpHost: true });
    const exec = jest.spyOn(hop, 'exec');
    open.push(hop);
    await hop.connect();
    await new Promise((r) => setTimeout(r, 500));
    expect(exec).not.toHaveBeenCalled();
    expect(hop.serverCapabilities).toBeNull();
  });
});

describe('round 2: two servers with the same address, and work through a jump host', () => {
  const docs = new Map<string, any>();
  let saveListener: (doc: unknown) => void;
  let service: FileService;

  beforeEach(() => {
    docs.clear();
    (vscode.workspace as any).onDidSaveTextDocument = (cb: any) => { saveListener = cb; return { dispose: () => undefined }; };
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(async (p: string) => {
      const doc = docs.get(p) ?? {
        uri: vscode.Uri.file(p), text: fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '',
        getText() { return this.text; }, positionAt: (o: number) => new vscode.Position(0, o), async save() { fs.writeFileSync(p, this.text); return true; },
      };
      if (!docs.has(p)) { (vscode.workspace.textDocuments as any[]).push(doc); }
      docs.set(p, doc);
      return doc;
    });
    (vscode.workspace.applyEdit as jest.Mock).mockImplementation(async (edit: any) => {
      for (const e of edit.edits) {
        const doc = docs.get(e.uri.fsPath);
        if (doc) { doc.text = e.text; }
      }
      return true;
    });
    setMockConfig('sshLite.uploadDebounceMs', 10);
    (FileService as any)._instance = undefined;
    service = FileService.getInstance();
  });
  afterEach(() => {
    const s = service as any;
    ['stopFocusedFilePollTimer', 'stopWatchHeartbeat', 'stopAutoCleanupTimer', 'stopGlobalRefreshTimer'].forEach((stop) => s[stop]?.());
  });

  it('keeps files, backups, passwords, host keys and history apart', async () => {
    const [a, b] = await Promise.all([login(inner({ proxyJump: A })), login(inner({ proxyJump: B }))]);
    const connections = (ConnectionManager.getInstance() as any)._connections;
    [a, b].forEach((c) => connections.set(c.id, c));
    try {
      const file = `/home/testuser/${folder}.txt`;
      const local: Record<string, string> = {};
      for (const c of [a, b]) {
        await c.writeFile(file, Buffer.from(`from ${await whoami(c)}`));
        const { size } = await c.stat(file);
        const remote: IRemoteFile = { name: path.posix.basename(file), path: file, isDirectory: false, size, modifiedTime: 0, connectionId: c.id };
        await service.openRemoteFile(c, remote);
        await settle(() => !!(service as any).findLocalPath(c.id, file));
        local[c.id] = (service as any).findLocalPath(c.id, file);
        await settle(() => !!(service as any).fileMappings.get(local[c.id])?.serverBackupPath && !fs.readFileSync(local[c.id], 'utf-8').startsWith('// Loading'));
      }
      expect(local[a.id]).not.toBe(local[b.id]);
      expect([a, b].map((c) => fs.readFileSync(local[c.id], 'utf-8'))).toEqual(['from inner-a', 'from inner-b']);

      const doc = docs.get(local[a.id]) ?? await vscode.workspace.openTextDocument(local[a.id]);
      doc.text = 'edited on a';
      fs.writeFileSync(local[a.id], doc.text);
      saveListener(doc);
      await (service as any).flushPendingUpload(local[a.id]);
      expect((await a.readFile(file)).toString()).toBe('edited on a');
      expect((await b.readFile(file)).toString()).toBe('from inner-b');

      const [backup] = await service.listServerBackups(a, file);
      expect((await a.readFile(backup.path)).toString()).toBe('from inner-a');
      // Both servers have the same key in this lab, so a changed one of b must not matter for a
      const knownHosts = { ...memory.state.get('sshLite.knownHosts') as Record<string, string> };
      expect(Object.keys(knownHosts)).toHaveLength(4);
      memory.state.set('sshLite.knownHosts', { ...knownHosts, [b.id.replace(/:testuser$/, '')]: 'another key' });
      await login(a.host);
      expect(window.showWarningMessage).not.toHaveBeenCalled();
      expect((await failure(b.host)).message).toContain('Host denied');
      expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
      expect(new Set([...memory.secrets.keys()].map((k) => k.replace(/^sshLite:/, '').replace(/:[^:]+$/, ''))).size).toBe(4);
    } finally {
      for (const c of [a, b]) {
        await c.exec(`rm -f ~/${folder}*; rm -f /tmp/.ssh-lite-backups-$(id -u)/${folder}*`);
        connections.delete(c.id);
      }
    }
  });

  it('opens 20 servers at once through one jump host login', async () => {
    const before = sessions('bastion-a');
    const user = (i: number): Partial<IHostConfig> => ({ name: `inner ${i}`, tabLabel: String(i) });
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => login(inner({ proxyJump: A, ...user(i) }))));
    expect(sessions('bastion-a')).toBe(before + 1);
    expect(asked.filter((q) => q.includes('(jump host)'))).toHaveLength(1);
    expect(new Set(await Promise.all(all.map(whoami)))).toEqual(new Set(['inner-a']));
    await Promise.all(all.slice(1).map((c) => c.disconnect()));
    expect(await whoami(all[0])).toBe('inner-a');
    expect(sessions('bastion-a')).toBe(before + 1);
    await all[0].disconnect();
    await settle(() => sessions('bastion-a') === before);
  });

  it('moves 50 MB up and down through two jump hosts unchanged', async () => {
    const c = await login(labHost(22, { host: 'deep', proxyJump: `${A},inner` }));
    const content = crypto.randomBytes(50 * 1024 * 1024);
    const sum = crypto.createHash('sha256').update(content).digest('hex');
    const file = `/tmp/${folder}.bin`;
    try {
      await c.writeFile(file, content);
      expect((await c.exec(`sha256sum ${file}`)).split(' ')[0]).toBe(sum);
      expect(crypto.createHash('sha256').update(await c.readFile(file)).digest('hex')).toBe(sum);
    } finally {
      await c.exec(`rm -f ${file}`);
    }
  });

  it('shows the environment, and opens and saves the crontab, of a server behind a jump host', async () => {
    const name = 'sshlite-roadmap-conn-cron';
    const run = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf-8', timeout: 60000, stdio: 'pipe' }).trim();
    const remove = (): void => { try { run('rm', '-f', name); } catch { /* it was not there */ } };
    remove();
    // Its own server: crontab of BusyBox works for users only with the setuid bit
    run('run', '-d', '--name', name, '--network', 'sshlite-roadmap_inner-a', 'sshlite-roadmap-inner-a');
    try {
      run('exec', name, 'chmod', 'u+s', '/bin/busybox');
      await settle(() => run('exec', name, 'sh', '-c', "grep -c ':0016 ' /proc/net/tcp || true") !== '0');
      const c = await login(labHost(22, { host: name, proxyJump: A }));
      const find = jest.spyOn(ConnectionManager.getInstance(), 'getConnection').mockImplementation((id) => (id === c.id ? c : undefined));
      const env = new RemoteEnvDocumentProvider();
      const cron = new RemoteCronDocumentProvider();
      try {
        expect(await env.provideTextDocumentContent(buildUri(ENV_SCHEME, c.id, 'env.txt'))).toContain('HOME=/home/testuser');
        const uri = buildUri(CRON_SCHEME, c.id, 'crontab.cron');
        await cron.load(uri);
        cron.willSave({ document: { uri }, reason: 1 } as any);
        await cron.writeFile(uri, Buffer.from('5 4 * * * echo routed\n'));
        expect(run('exec', name, 'crontab', '-l', '-u', 'testuser')).toBe('5 4 * * * echo routed');
        expect(await cron.load(uri)).toBe('5 4 * * * echo routed\n');
      } finally {
        find.mockRestore();
        env.dispose();
      }
    } finally {
      remove();
    }
  });

  it('has a terminal, a search and a port forward', async () => {
    const c = await login(inner({ proxyJump: B }));
    const shell = await c.shell();
    let output = '';
    shell.on('data', (d: Buffer) => { output += d; });
    shell.write('echo "I am $(hostname)"\n');
    await settle(() => output.includes('I am inner-b'));
    shell.end('exit\n');
    const rows = await c.searchFiles('/home/testuser', 'inner-b', { searchContent: true });
    expect(rows.map((r) => r.path)).toContain('/home/testuser/whoami.txt');
    await c.forwardPort(23140, '127.0.0.1', 22);
    expect(await whoami(await login(labHost(23140)))).toBe('inner-b');
    await c.stopForward(23140);
  });

  it('a search that still sends rows goes on when the answer to "are you there" waits behind them', async () => {
    const c = await login(inner({ proxyJump: B })) as any;
    await c.exec('true');
    c._answersPings = true;
    c._client._protocol.ping = () => {}; // its answer never comes
    const work = () => c.exec('i=0; while [ $i -lt 40 ]; do echo row; sleep 1; i=$((i+1)); done; echo end');
    expect(await c._whileAnswering(undefined, work)).toMatch(/end\s*$/);
    await expect(c._whileAnswering(undefined, () => c.exec('sleep 60'))).rejects.toThrow(/has not answered for 30 seconds/);
  }, 150000);
});

describe('round 3: what goes wrong', () => {
  it('names the jump host with the wrong password and keeps the others', async () => {
    answer({ 'testuser@inner': 'wrong' });
    const h = labHost(22, { host: 'deep', proxyJump: `${A},inner` });
    const error = await failure(h);
    expect(error.message).toMatch(/^Jump host inner: Authentication failed/);
    answer({ '(jump host)': 'testpass', 'testuser@deep': 'wrong' });
    const own = await failure(h);
    expect(own.message).toMatch(/^Authentication failed/);
    expect(isRouteError(own)).toBe(false);
    asked.length = 0;
    answer();
    expect(await whoami(await login(h))).toBe('deep');
    expect(asked).toEqual([expect.stringContaining('testuser@deep')]); // the jump hosts are known now
  });

  it('says that a jump host does not allow it, and what it cannot find', async () => {
    expect((await failure(inner({ proxyJump: `127.0.0.1:${LAB.bastionClosed}` }))).message)
      .toBe(`Jump host 127.0.0.1:${LAB.bastionClosed}: it does not allow connections to other servers (administratively prohibited)`);
    expect((await failure(labHost(22, { host: 'no-such-server', proxyJump: A }))).message)
      .toMatch(/^Jump host 127\.0\.0\.1:23001: no-such-server:22 cannot be reached from there/);
    expect((await failure(labHost(2, { host: 'inner', proxyJump: A }))).message).toContain('inner:2 cannot be reached from there');
    expect((await failure(inner({ proxyJump: 'no-such-host.invalid' }))).message).toMatch(/^Jump host no-such-host\.invalid: .*(ENOTFOUND|getaddrinfo|EAI_AGAIN|outside)/);
  });

  it('warns about a changed key of the jump host and of the server', async () => {
    const h = inner({ proxyJump: A });
    memory.state.set('sshLite.knownHosts', { [A]: 'another key' });
    window.showWarningMessage.mockResolvedValue('Reject');
    expect((await failure(h)).message).toMatch(/^Jump host 127\.0\.0\.1:23001: .*Host denied/);
    memory.state.set('sshLite.knownHosts', { [h.id.replace(/:testuser$/, '')]: 'another key' });
    const error = await failure(h);
    expect(error.message).toContain('Host denied');
    expect(isRouteError(error)).toBe(false);
    expect(window.showWarningMessage.mock.calls.map(([text]) => text.split('\n')[0])).toEqual([
      '⚠️ WARNING: HOST KEY CHANGED for 127.0.0.1!', `⚠️ WARNING: HOST KEY CHANGED for inner via ${A}!`]);
  });

  it('uses the keys in known_hosts for a jump host and for a server behind it', async () => {
    const key = (name: string): string => docker(name, 'cat /etc/ssh/ssh_host_ed25519_key.pub').split(' ').slice(0, 2).join(' ');
    fs.mkdirSync(sshFolder, { recursive: true });
    const file = path.join(sshFolder, 'known_hosts');
    fs.writeFileSync(file, `[127.0.0.1]:${LAB.bastionA} ${key('bastion-a')}\ninner ${key('inner-a')}\n`);
    expect(await whoami(await login(inner({ proxyJump: A })))).toBe('inner-a');
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    // A server behind a jump host is looked up by its own name
    fs.writeFileSync(file, `inner ${key('bastion-b')}\n`);
    window.showWarningMessage.mockResolvedValue('Reject');
    await failure(inner({ proxyJump: B }));
    expect(window.showWarningMessage.mock.calls[0][0]).toContain('HOST KEY CHANGED for inner');
    fs.appendFileSync(file, `@revoked * ${key('bastion-a')}\n`);
    memory.state.clear();
    expect((await failure(labHost(LAB.bastionA))).message).toContain('is marked as revoked');
  });

  it.each([
    ['SOCKS5', `socks5://127.0.0.1:${LAB.socks}`, `socks5://127.0.0.1:${LAB.socksWithLogin}`],
    ['HTTP', `http://127.0.0.1:${LAB.httpProxy}`, `http://127.0.0.1:${LAB.httpProxyWithLogin}`],
  ])('explains what a %s proxy refuses', async (_kind, plain, withLogin) => {
    expect((await failure(labHost(22, { host: 'no-such-server', proxyUrl: plain }))).message).toMatch(/^Proxy \S+: the /);
    expect((await failure(inner({ proxyUrl: withLogin }))).message).toContain('the proxy needs a login');
    answer({ proxyuser: 'wrong' });
    expect((await failure(inner({ proxyUrl: withLogin.replace('//', '//proxyuser@') }))).message).toContain('was not accepted');
    answer({ proxyuser: undefined });
    expect(await failure(inner({ proxyUrl: withLogin.replace('//', '//proxyuser@') }))).toMatchObject({ code: 'CANCELLED' });
  });

  it('stops at every question that is closed, and leaves nothing open', async () => {
    const before = sessions('bastion-a');
    const h = labHost(22, { host: 'deep', proxyJump: `${A},inner` });
    for (const closed of ['testuser@127.0.0.1', 'testuser@inner']) {
      answer({ [closed]: undefined });
      expect(await failure(h)).toMatchObject({ code: 'CANCELLED' });
      memory.secrets.clear();
      (memory.creds as any).sessionCredentials.clear();
    }
    answer({ 'testuser@deep': undefined });
    await failure(h);
    answer();
    // The question about the key of each of the three servers
    for (let accepted = 0; accepted < 3; accepted++) {
      memory.state.clear();
      window.showInformationMessage.mockReset();
      for (let i = 0; i < accepted; i++) { window.showInformationMessage.mockResolvedValueOnce('Yes, Connect'); }
      window.showInformationMessage.mockResolvedValue('No');
      expect((await failure(h)).message).toContain('Host denied');
      expect(window.showInformationMessage).toHaveBeenCalledTimes(accepted + 1);
    }
    await settle(() => sessions('bastion-a') === before);
  });

  it('reconnects by itself after the jump host connection is killed in the middle of a transfer', async () => {
    const manager = ConnectionManager.getInstance();
    (manager as any).RECONNECT_INTERVAL_MS = 500;
    const h = labHost(22, { host: 'inner', proxyJump: `admin@${A}` });
    answer({ 'admin@': 'adminpass' });
    const logins = (): string[] => docker('bastion-a', "pgrep -f '[s]shd.*: admin' || true").split('\n');
    const others = logins();
    const first = await manager.connect(h);
    const file = `/tmp/${folder}.cut`;
    try {
      const writing = first.writeFile(file, crypto.randomBytes(40 * 1024 * 1024)).then(() => 'written', () => 'failed');
      await new Promise((r) => setTimeout(r, 200));
      docker('bastion-a', `kill ${logins().filter((pid) => !others.includes(pid)).join(' ')}`);
      await settle(() => first.state === ConnectionState.Disconnected);
      let limit: NodeJS.Timeout | undefined;
      const tooLong = new Promise((r) => { limit = setTimeout(() => r('open'), 70000); });
      expect(await Promise.race([writing, tooLong])).toBe('failed');
      clearTimeout(limit);
      await settle(() => {
        const now = manager.getConnection(h.id);
        return !!now && now !== first && now.state === ConnectionState.Connected;
      }, 30);
      expect(await whoami(manager.getConnection(h.id) as SSHConnection)).toBe('inner-a');
      expect(asked).toHaveLength(2); // nothing asked again
    } finally {
      await manager.disconnect(h.id);
      docker('inner-a', `rm -f ${file}`);
    }
  });

  it.each([
    ['a jump host', { proxyJump: A }],
    ['a proxy', { proxyUrl: `socks5://127.0.0.1:${LAB.socks}` }],
  ])('notices behind %s that the server ended the connection without a goodbye', async (_way, route) => {
    window.showWarningMessage.mockResolvedValue('Run');
    const before = sessions('bastion-a');
    const c = await login(inner(route));
    await new Promise((r) => setTimeout(r, 2000)); // nothing on the way any more that would fail and show it
    await c.exec('(sleep 2; kill -9 $PPID) >/dev/null 2>&1 &');
    await settle(() => c.state === ConnectionState.Disconnected);
    await settle(() => sessions('bastion-a') === before);
  });

  it('never uses the direct way when the route cannot be used', async () => {
    const reachable = (route: Partial<IHostConfig>): IHostConfig => labHost(LAB.bastionA, route);
    window.showWarningMessage.mockResolvedValue(undefined);
    for (const route of [{ proxyJump: 'a b' }, { proxyJump: ',' }, { proxyUrl: 'ftp://x' }, { proxyCommand: 'nc %z' }, { proxyCommand: 'nc %h %p' }]) {
      const c = connection(reachable(route));
      await expect(c.connect()).rejects.toThrow();
      expect(c.state).not.toBe(ConnectionState.Connected);
    }
    expect(asked).toEqual([]);
    expect(buildHostId(reachable({ proxyJump: ',' }))).not.toBe(buildHostId(reachable({})));
  });
});

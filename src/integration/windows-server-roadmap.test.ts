/** Uploads, Follow Log, port forwards and jump hosts with a real Windows server. */
import { sshFolder } from '../__mocks__/testHome';
import { ChildProcess, execFileSync, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { localFolder, localUri, useRealFiles } from '../__mocks__/realFiles';
import { SSHConnection } from '../connection/SSHConnection';
import { compress } from '../services/archives';
import { changePermissions } from '../services/changePermissions';
import { followLog } from '../services/followLog';
import { HostService } from '../services/HostService';
import { UploadService } from '../services/UploadService';
import { LAB } from './labServers';
import { connectWindows, describeWindowsServer, newFolder, remote, server } from './windowsServerHelpers';

const window = vscode.window as any;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (done: () => boolean | Promise<boolean>, what: () => string, ms = 30_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) { throw new Error(`Timed out: ${what()}`); }
    await wait(50);
  }
};
const sha = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
const attrib = (...args: string[]): string => execFileSync('attrib', args, { encoding: 'utf8', windowsHide: true });
const icacls = (...args: string[]): string => execFileSync('icacls', args, { encoding: 'utf8', windowsHide: true });

const lockers: ChildProcess[] = [];
/** Another program has the file open and lets nobody else in. */
async function lock(localPath: string): Promise<void> {
  const child = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${localPath}','Open','Read','None');'ready';Start-Sleep 60`], { cwd: server!.dir, windowsHide: true });
  lockers.push(child);
  await new Promise((resolve) => child.stdout.once('data', resolve));
}
const unlock = (): Promise<unknown> => Promise.all(lockers.splice(0).map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); })));

describeWindowsServer('Windows server: roadmap features', () => {
  let c: SSHConnection;
  let dir: string;
  const l = (...names: string[]): string => path.join(dir, ...names);
  const text = (...names: string[]): string => fs.readFileSync(l(...names), 'utf8');

  beforeAll(async () => {
    useRealFiles();
    c = await connectWindows();
  });
  afterAll(async () => { await c?.disconnect(); });
  beforeEach(() => {
    dir = newFolder('roadmap');
    window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  });
  afterEach(unlock);

  describe('upload', () => {
    const locals: string[] = [];
    let ending = '';
    let cancelWhen: (message: string) => boolean = () => false;
    const make = (files: Record<string, string | Buffer>): string => {
      const folder = localFolder(files);
      locals.push(folder);
      return folder;
    };
    const uri = (...parts: string[]): any => ({ uri: localUri(path.join(...parts)) });
    const memory = (name: string, content: string | Buffer = name): any => ({ name, content: Buffer.from(content) });
    const upload = (...items: any[]): Promise<string[]> => UploadService.getInstance().upload(c, remote(dir), items);
    /** Unfinished or old files of an upload, wherever they are. */
    const leftovers = (): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).filter((name) => name.includes('.sshlite-'));

    beforeAll(() => {
      window.showInformationMessage.mockImplementation(async (message: string) => { ending = message; return 'Yes, Connect'; });
      window.showErrorMessage.mockImplementation(async (message: string) => { ending = message; });
      window.setStatusBarMessage.mockImplementation((message: string) => { ending = message; return { dispose: () => undefined }; });
      window.withProgress.mockImplementation(async (_options: unknown, task: any) => {
        const source = new vscode.CancellationTokenSource();
        return task({ report: ({ message }: { message?: string }) => { if (cancelWhen(message ?? '')) { source.cancel(); } } }, source.token);
      });
    });
    beforeEach(() => { ending = ''; cancelWhen = () => false; });
    afterEach(() => { expect(leftovers()).toEqual([]); });
    afterAll(() => locals.forEach((folder) => fs.rmSync(folder, { recursive: true, force: true })));

    it('nested and empty folders, and every name that Windows takes', async () => {
      const odd = ['with space', "it's", '$(x) %PATH% `a', '[1] {2}#;,=', '-rf', '.hidden', 'Tệp tiếng Việt.txt', '日本 😀', ' lead', `${'long '.repeat(40)}x`];
      const local = make({ 'site/a.txt': 'a', 'site/empty/': '', 'site/sub/Thư mục/deep/b.txt': 'b', 'site/zero': '' });
      await upload(uri(local, 'site'), ...odd.map((name) => memory(name)));
      expect(ending).toBe(`${odd.length + 3} files uploaded.`);
      expect(fs.readdirSync(dir).sort()).toEqual([...odd, 'site'].sort());
      for (const name of odd) { expect(text(name)).toBe(name); }
      expect([text('site', 'a.txt'), text('site', 'sub', 'Thư mục', 'deep', 'b.txt'), text('site', 'zero'), fs.readdirSync(l('site', 'empty'))]).toEqual(['a', 'b', '', []]);
    });

    it('names that Windows refuses, and names that differ only in capital letters, are told', async () => {
      await upload(...['a:b', 'NUL', 'end.', 'end ', 'a?b', 'com1.txt', 'good', 'Same', 'sAME'].map((name) => memory(name)));
      expect(ending).toContain('2 files uploaded, 7 failed');
      for (const name of ['a:b', 'NUL', 'end.', 'end ', 'a?b']) { expect(ending).toContain(name); }
      expect(fs.readdirSync(dir).sort()).toEqual(['Same', 'good']);
      expect(text('Same')).toBe('Same');
      for (const [name, reason] of [['a:b', 'Windows does not allow : in a name'], ['NUL', 'Windows reserves the name NUL']]) {
        await upload(memory(name));
        expect(ending).toBe(`0 files uploaded, 1 failed. Not uploaded: ${name} (${reason})`);
      }
    });

    it('Skip Existing keeps, Overwrite All replaces, whatever the case of the name', async () => {
      fs.mkdirSync(l('Site', 'sub'), { recursive: true });
      fs.writeFileSync(l('Site', 'A.txt'), 'a longer old text');
      fs.writeFileSync(l('Site', 'own'), 'own');
      const local = make({ 'site/a.txt': 'new', 'site/sub/b': 'new', 'site/c': 'new' });
      window.showWarningMessage.mockResolvedValue('Skip Existing');
      await upload(uri(local, 'site'));
      expect([ending, text('Site', 'A.txt'), text('Site', 'c')]).toEqual(['2 files uploaded, 1 skipped.', 'a longer old text', 'new']);
      window.showWarningMessage.mockResolvedValue('Overwrite All');
      await upload(uri(local, 'site'));
      expect([ending, text('Site', 'A.txt'), text('Site', 'own')]).toEqual(['3 files uploaded.', 'new', 'own']);
      expect([fs.readdirSync(dir), fs.readdirSync(l('Site')).sort()]).toEqual([['Site'], ['A.txt', 'c', 'own', 'sub']]);
    });

    it('a file and a folder of the same name do not replace each other', async () => {
      fs.mkdirSync(l('one'));
      fs.writeFileSync(l('two'), 'mine');
      const local = make({ one: 'x', 'two/x': 'x' });
      await upload(uri(local, 'one'));
      expect(ending).toContain('one (a folder with this name exists on the server)');
      await upload(uri(local, 'two'));
      expect(ending).toMatch(/2 failed\. Not uploaded: two, two\/x$/);
      expect([fs.readdirSync(l('one')), text('two')]).toEqual([[], 'mine']);
    });

    it('Overwrite keeps the marks, the access list and hard links of a file, and leaves a read-only one alone', async () => {
      for (const name of ['hidden', 'system', 'readonly', 'secret', 'linked', 'plain']) { fs.writeFileSync(l(name), 'a longer old text'); }
      attrib('+H', l('hidden'));
      attrib('+S', l('system'));
      attrib('+R', l('readonly'));
      icacls(l('secret'), '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`);
      const access = icacls(l('secret'));
      fs.linkSync(l('linked'), l('other name'));
      window.showWarningMessage.mockResolvedValue('Overwrite All');
      await upload(...['hidden', 'system', 'readonly', 'secret', 'linked', 'plain'].map((name) => memory(name, 'new')));
      expect(ending).toMatch(/^5 files uploaded, 1 failed\. Not uploaded: readonly \(.*[Pp]ermission denied.*\)$/);
      expect(text('readonly')).toBe('a longer old text');
      for (const name of ['hidden', 'system', 'secret', 'linked', 'other name', 'plain']) { expect([name, text(name)]).toEqual([name, 'new']); }
      expect([attrib(l('hidden')).slice(0, 12), attrib(l('system')).slice(0, 12), attrib(l('readonly')).slice(0, 12)].map((marks) => marks.replace(/[\sA]/g, ''))).toEqual(['H', 'S', 'R']);
      expect(icacls(l('secret'))).toBe(access);
      attrib('-R', l('readonly'));
    });

    it('a locked file and a closed folder fail by name, and the rest arrives', async () => {
      fs.writeFileSync(l('locked'), 'old');
      fs.mkdirSync(l('d', 'closed'), { recursive: true });
      icacls(l('d', 'closed'), '/deny', `${process.env.USERNAME}:(WD,AD)`);
      await lock(l('locked'));
      const local = make({ 'd/closed/a': '1', 'd/closed/sub/b': '2', 'd/c': '3' });
      window.showWarningMessage.mockResolvedValue('Overwrite All');
      try {
        await upload(uri(local, 'd'), memory('locked', 'new'), memory('last', 'last'));
      } finally { icacls(l('d', 'closed'), '/remove:d', process.env.USERNAME!); }
      await unlock();
      expect(ending).toBe('2 files uploaded, 4 failed. Not uploaded: d/closed/sub, d/closed/sub/b, d/closed/a, locked');
      expect([text('locked'), text('d', 'c'), text('last'), fs.readdirSync(l('d', 'closed'))]).toEqual(['old', '3', 'last', []]);
    });

    it('200 MB by its checksum, and Cancel in the middle keeps the old file', async () => {
      const big = crypto.randomBytes(200_000_000);
      const local = make({ big });
      await upload(uri(local, 'big'));
      expect(ending).toContain('1 file uploaded.');
      expect(sha(fs.readFileSync(l('big')))).toBe(sha(big));
      fs.writeFileSync(l('big'), 'old');
      window.showWarningMessage.mockResolvedValue('Overwrite All');
      const send = c.uploadFile.bind(c);
      let cancel = (): void => undefined;
      window.withProgress.mockImplementationOnce(async (_o: unknown, task: any) => task({ report: () => undefined }, new vscode.CancellationTokenSource().token))
        .mockImplementationOnce(async (_o: unknown, task: any) => {
          const source = new vscode.CancellationTokenSource();
          cancel = () => source.cancel();
          return task({ report: () => undefined }, source.token);
        });
      const spy = jest.spyOn(c, 'uploadFile').mockImplementation((at, source, options) => {
        let sent = 0;
        return send(at, source, { ...options, onProgress: (bytes) => { sent += bytes; if (sent > 50_000_000) { cancel(); } options.onProgress?.(bytes); } });
      });
      try { await upload(uri(local, 'big')); } finally { spy.mockRestore(); }
      expect(ending).toMatch(/cancelled/i);
      expect(text('big')).toBe('old');
    }, 180_000);

    it('a file that changes while it is read leaves the old one', async () => {
      const local = make({ log: Buffer.alloc(60_000_000, 'x') });
      fs.writeFileSync(l('log'), 'old');
      window.showWarningMessage.mockResolvedValue('Overwrite All');
      const timer = setInterval(() => fs.appendFileSync(path.join(local, 'log'), 'more'), 20);
      try { await upload(uri(local, 'log')); } finally { clearInterval(timer); }
      expect(ending).toContain('the file on this computer changed while it was read');
      expect(text('log')).toBe('old');
    });

    it('1,000 small files', async () => {
      const local = make(Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`many/${i % 10}/${i}.txt`, `file ${i}`])));
      await upload(uri(local, 'many'));
      expect(ending).toBe('1000 files uploaded.');
      expect((fs.readdirSync(l('many'), { recursive: true }) as string[]).length).toBe(1010);
      window.showWarningMessage.mockResolvedValue('Overwrite All');
      await upload(uri(local, 'many'));
      expect(ending).toBe('1000 files uploaded.');
      expect(text('many', '9', '999.txt')).toBe('file 999');
    }, 240_000);
  });

  describe('Follow Log', () => {
    let screen = '';
    let pty: any;
    const see = (what: string): Promise<void> => until(() => screen.includes(what), () => `the terminal does not show ${what}, but ${JSON.stringify(screen.slice(-1500))}`, 60_000);
    const type = (keys: string): void => pty.handleInput(keys);
    beforeEach(() => {
      window.withProgress.mockImplementation(async (_o: unknown, task: any) => task({ report: () => undefined }, new vscode.CancellationTokenSource().token));
      window.createTerminal.mockImplementation((options: any) => {
        pty = options.pty;
        screen = '';
        pty.onDidWrite((out: string) => { screen += out; });
        pty.open({ columns: 200, rows: 50 });
        return { show: () => undefined, dispose: () => pty.close(), sendText: (line: string) => pty.handleInput(`${line}\r`) };
      });
    });
    afterEach(() => { pty?.close(); });

    it.each(["it's a [log] $(1).txt", 'nhật ký 日本.log'])('%s: the last lines, new ones, a log that is emptied, and one that is rotated', async (name) => {
      fs.writeFileSync(l(name), Array.from({ length: 300 }, (_, i) => `line-${i + 1}.\r\n`).join(''));
      await followLog(c, `${remote(dir)}/${name}`);
      await see('line-300.');
      expect(screen).toContain('line-101.');
      expect(screen).not.toContain('line-100.');
      fs.appendFileSync(l(name), 'added Tệp 日本\r\n');
      await see('added Tệp 日本');
      // Emptied and written again (copytruncate)
      fs.truncateSync(l(name));
      await wait(1500);
      fs.appendFileSync(l(name), 'emptied-1\r\n');
      await see('emptied-1');
      // Renamed, and a new file under the name
      fs.renameSync(l(name), l(`${name}.1`));
      await wait(1500);
      fs.writeFileSync(l(name), 'rotated-1\r\n');
      await see('rotated-1');
      fs.appendFileSync(l(name), 'rotated-2\r\n');
      await see('rotated-2');
      type('\x03');
      await wait(1500);
      type('echo still-%OS%$env:OS\r');
      await until(() => /still-(Windows_NT|%OS%Windows_NT)/.test(screen), () => screen.slice(-800));
    }, 180_000);

    it.each(['utf16le', 'utf16be', 'utf8'] as const)('%s: exactly the last 200 lines of a large log, and letters that arrive in halves', async (encoding) => {
      const encode = (what: string): Buffer => (encoding === 'utf8' ? Buffer.from(what) : encoding === 'utf16le' ? Buffer.from(what, 'utf16le') : Buffer.from(what, 'utf16le').swap16());
      // \u0a0a and \u0d0a hold the bytes of a line break, which are none
      const lines = Array.from({ length: 5000 }, (_, i) => `nr-${i + 1}. Tệp \u0a0a\u010a 日本 ${'x'.repeat(crypto.randomInt(900))}\r\n`);
      fs.writeFileSync(l('big.log'), encode((encoding === 'utf8' ? '' : '\ufeff') + lines.join('')));
      await followLog(c, `${remote(dir)}/big.log`);
      await see('nr-5000.');
      expect(screen).toContain('nr-4801.');
      expect(screen).not.toContain('nr-4800.');
      const added = encode('half ệ日😀 end-of-line\r\n');
      for (const byte of added) { fs.appendFileSync(l('big.log'), Buffer.from([byte])); await wait(20); }
      await see('end-of-line');
      expect(screen).toContain('half ệ日');
      expect(screen).not.toContain('\ufffd');
    }, 120_000);

    it('a UTF-16 log, and a file that is not there', async () => {
      fs.writeFileSync(l('wide.log'), Buffer.from('\ufeffwide Tệp\r\n', 'utf16le'));
      await followLog(c, `${remote(dir)}/wide.log`);
      await see('wide Tệp');
      pty.close();
      await followLog(c, `${remote(dir)}/missing.log`);
      await see('missing.log');
      fs.writeFileSync(l('missing.log'), 'it came\r\n');
      await see('it came');
    }, 120_000);
  });

  describe('forwards', () => {
    const closers: Array<() => void> = [];
    afterAll(() => closers.forEach((close) => close()));
    async function web(body: string): Promise<number> {
      const site = http.createServer((_q, answer) => answer.end(body));
      await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
      closers.push(() => { site.closeAllConnections(); site.close(); });
      return (site.address() as net.AddressInfo).port;
    }
    async function freePort(): Promise<number> {
      const probe = net.createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const { port } = probe.address() as net.AddressInfo;
      await new Promise((resolve) => probe.close(resolve));
      return port;
    }
    const curl = (...args: string[]): string => execFileSync('curl.exe', ['-sS', '--max-time', '20', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const curlAsync = (...args: string[]): Promise<string> => new Promise((resolve, reject) => {
      const child = spawn('curl.exe', ['-sS', '--max-time', '20', ...args], { windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => (code ? reject(new Error(err)) : resolve(out)));
    });

    it('local, reverse and SOCKS carry data until they are stopped', async () => {
      const body = 'x'.repeat(3_000_000) + 'end';
      const target = await web(body);
      const [local, reverse, socks] = [await freePort(), await freePort(), await freePort()];
      await c.forwardPort(local, 'localhost', target);
      await c.forwardReverse(reverse, 'localhost', target);
      await c.forwardSocks(socks);
      const ways = [[`http://127.0.0.1:${local}/`], [`http://127.0.0.1:${reverse}/`], ['--socks5-hostname', `127.0.0.1:${socks}`, `http://localhost:${target}/`], ['--socks4a', `127.0.0.1:${socks}`, `http://localhost:${target}/`]];
      for (const [i, way] of ways.entries()) {
        const got = await curlAsync(...way).catch((error: Error) => `${error.message} ${JSON.stringify(window.showWarningMessage.mock.calls)}`);
        expect([i, got.length, got.slice(-400)]).toEqual([i, body.length, body.slice(-400)]);
      }
      expect(await Promise.all(Array.from({ length: 12 }, (_, i) => curlAsync(...ways[i % ways.length]).then((got) => got === body)))).toEqual(Array(12).fill(true));
      // Only this computer, not the network, reaches the port on the server
      const listening = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true }).split('\n').filter((line) => /LISTENING/.test(line) && line.includes(`:${reverse} `));
      expect(listening.map((line) => line.trim().split(/\s+/)[1])).toEqual([`127.0.0.1:${reverse}`]);

      // "localhost" leads to a program on ::1 as well as to one on 127.0.0.1
      const six = http.createServer((_q, answer) => answer.end('six'));
      await new Promise<void>((resolve) => six.listen(0, '::1', resolve));
      closers.push(() => { six.closeAllConnections(); six.close(); });
      const toSix = await freePort();
      await c.forwardPort(toSix, 'localhost', (six.address() as net.AddressInfo).port);
      expect(await curlAsync(`http://127.0.0.1:${toSix}/`)).toBe('six');
      await c.stopForward(toSix);
      // Nobody there: said once by a forward, and to the program by the proxy
      const [dead, nobody] = [await freePort(), await freePort()];
      window.showWarningMessage.mockClear();
      await c.forwardPort(dead, 'localhost', nobody);
      for (let i = 0; i < 2; i++) { await expect(curlAsync(`http://127.0.0.1:${dead}/`)).rejects.toThrow('Empty reply'); }
      expect(window.showWarningMessage.mock.calls.map((call: any[]) => call[0])).toEqual([expect.stringContaining(`localhost:${nobody} on ${c.host.name} failed: Connection refused`)]);
      await expect(curlAsync('--socks5-hostname', `127.0.0.1:${socks}`, `http://localhost:${nobody}/`)).rejects.toThrow(/curl: \(97\)/);
      await c.stopForward(dead);

      // A port that another program uses stays with it
      const own = await web('own');
      await expect(c.forwardReverse(own, '127.0.0.1', target)).rejects.toThrow(`The server refused to open port ${own}. Another program uses it there.`);
      await expect(c.forwardReverse(reverse, '127.0.0.1', target)).rejects.toThrow('is already forwarded');
      expect(await curlAsync(`http://127.0.0.1:${own}/`)).toBe('own');
      await c.stopForward(local);
      await c.stopForward(reverse, 'remote');
      await c.stopForward(socks, 'dynamic');
      await wait(500);
      for (const way of ways) { expect(() => curl(...way)).toThrow(); }
    }, 120_000);
  });

  describe('jump hosts', () => {
    const opened: SSHConnection[] = [];
    const key = (): string => path.join(server!.dir, 'user_key');
    const asWindows = (name: string, more = ''): string => `Host ${name}\n  HostName 127.0.0.1\n  Port ${server!.port}\n  User ${server!.username}\n  IdentityFile "${key()}"\n${more}`;
    const login = async (name: string): Promise<SSHConnection> => {
      (HostService as any)._instance = undefined;
      const connection = new SSHConnection(HostService.getInstance().getAllHosts().find((h) => h.name === name)!);
      opened.push(connection);
      await connection.connect();
      return connection;
    };
    beforeAll(() => {
      window.showInputBox.mockReset().mockResolvedValue('testpass');
      window.showInformationMessage.mockResolvedValue('Yes, Connect');
      fs.mkdirSync(sshFolder, { recursive: true });
      fs.writeFileSync(path.join(sshFolder, 'config'), [
        asWindows('win'),
        asWindows('win2', '  ProxyJump win\n').replace('HostName 127.0.0.1', 'HostName localhost'),
        `Host linux\n  HostName 127.0.0.1\n  Port ${LAB.ubuntu}\n  User testuser\n  ProxyJump win\n`,
        `Host bastion\n  HostName 127.0.0.1\n  Port ${LAB.bastionA}\n  User testuser\n`,
        asWindows('behind', '  ProxyJump bastion\n').replace('HostName 127.0.0.1', 'HostName host.docker.internal'),
        `Host linux3\n  HostName 127.0.0.1\n  Port ${LAB.debian}\n  User testuser\n  ProxyJump win2\n`,
      ].join('\n'));
    });
    afterEach(async () => { for (const connection of opened.splice(0).reverse()) { await connection.disconnect(); } });
    const works = async (connection: SSHConnection): Promise<void> => {
      const data = crypto.randomBytes(5_000_000);
      await connection.writeFile(`${remote(dir)}/through`, data);
      expect(sha(await connection.readFile(`${remote(dir)}/through`))).toBe(sha(data));
      expect(sha(fs.readFileSync(l('through')))).toBe(sha(data));
    };

    it('the Windows server leads to a Linux server, and to a Windows server', async () => {
      const linux = await login('linux');
      expect((await linux.exec('cat /etc/hostname')).trim()).toBe('ubuntu');
      const windows = await login('win2');
      expect((windows as any).isWindowsServer).toBe(true);
      await works(windows);
      expect((await (await login('linux3')).exec('cat /etc/hostname')).trim()).toBe('debian');
    }, 120_000);

    it('the Windows server behind a Linux jump host', async () => {
      const windows = await login('behind');
      expect((windows as any).isWindowsServer).toBe(true);
      await works(windows);
      window.showQuickPick.mockImplementation(async (all: any[]) => all[0]);
      window.showInputBox.mockImplementation(async (options: any) => options.value);
      await compress([{ connection: windows, file: { name: 'through', path: `${remote(dir)}/through`, isDirectory: false } as any }]);
      expect(fs.readdirSync(dir).sort()).toEqual(['through', 'through.zip']);
    }, 120_000);
  });

  it('Change Permissions says that Windows has none, and changes nothing', async () => {
    fs.writeFileSync(l('f'), 'x');
    const before = icacls(l('f'));
    await changePermissions([{ connection: c, file: { name: 'f', path: `${remote(dir)}/f`, isDirectory: false } as any }]);
    expect(window.showWarningMessage).toHaveBeenCalledWith('Changing permissions is not available on a Windows server.');
    expect(icacls(l('f'))).toBe(before);
  });
});

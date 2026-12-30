/**
 * System tools on a real Windows server. The results are compared with what Node, tasklist and
 * sc report about this computer. Names and values of the real account are only compared, never
 * printed: a failing test must not show them, hence the toBe(true).
 */
import { ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import type { SSHConnection } from '../connection/SSHConnection';
import { registerBatchAndScriptCommands } from '../commands/batchAndScriptCommands';
import { registerEnvAndCronCommands } from '../commands/envAndCronCommands';
import { askSudoPassword } from '../commands/hostAccounts';
import { registerSnippetCommands } from '../commands/snippetCommands';
import { CRON_SCHEME, ENV_SCHEME, RemoteCronDocumentProvider, RemoteEnvDocumentProvider, buildUri } from '../providers/VirtualDocProviders';
import { CredentialService } from '../services/CredentialService';
import { ServerMonitorService, ServerStatus } from '../services/ServerMonitorService';
import { SnippetService } from '../services/SnippetService';
import { SshKeyService } from '../services/SshKeyService';
import { SystemToolsService } from '../services/SystemToolsService';
import { cdCommand } from '../services/TerminalService';
import { EXPLAIN_REFUSED, WINDOWS_LIVE_MONITOR, readWindowsProcesses, readWindowsStatus } from '../services/windowsSystem';
import { powerShellCommand, runPowerShell } from '../utils/windowsServer';
import { connectWindows, describeWindowsServer, newFolder, remote, server } from './windowsServerHelpers';

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
/** Git for Windows is installed for everyone or for one user. */
const GIT_BASH = [process.env.ProgramFiles, path.join(process.env.LOCALAPPDATA ?? '', 'Programs')]
  .map((folder) => path.join(folder ?? '', 'Git', 'bin', 'bash.exe')).find((file) => fs.existsSync(file)) ?? '';
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const tasklist = (pid: number): string =>
  execFileSync(path.join(SYSTEM32, 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'latin1' });

async function until(what: () => boolean, ms = 20000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) { if (what()) { return true; } }
  return what();
}

describeWindowsServer('Windows server: system tools', () => {
  let c: SSHConnection;
  const started: ChildProcess[] = [];
  const output: string[] = [];
  const disposables: vscode.Disposable[] = [];
  const tools = SystemToolsService.getInstance();

  /** A process of this test: one that keeps a processor busy, or one that waits. */
  function start(busy: boolean): ChildProcess {
    const child = spawn(process.execPath, ['-e', busy ? 'for(;;);' : 'setInterval(()=>{},1e6)', 'sshlite-tools-test'], { stdio: 'ignore' });
    started.push(child);
    return child;
  }

  beforeAll(async () => {
    c = await connectWindows();
    (ConnectionManager.getInstance() as any)._connections.set(c.id, c);
    const ctx = {
      log: () => undefined, logResult: (_c: string, ok: boolean, d?: string) => { output.push(`RESULT ${ok} ${d}`); },
      envProvider: { refresh: jest.fn() } as any, cronProvider: new RemoteCronDocumentProvider(),
      outputChannel: { appendLine: (l: string) => { output.push(l); }, show: () => undefined } as any,
    };
    disposables.push(...registerBatchAndScriptCommands(ctx), ...registerSnippetCommands(ctx), ...registerEnvAndCronCommands(ctx));
  });
  beforeEach(() => {
    output.length = 0;
    for (const show of [vscode.window.showErrorMessage, vscode.window.showWarningMessage]) { (show as jest.Mock).mockClear(); }
  });
  afterAll(async () => {
    disposables.forEach((d) => d.dispose());
    started.forEach((p) => p.kill());
    await c?.disconnect();
  });

  describe('processes', () => {
    it('lists them with a measured CPU use, and ends one', async () => {
      const busy = start(true);
      const idle = start(false);
      await wait(500);
      const list = await tools.listProcesses(c, 5000);
      const mine = list.find((p) => p.pid === busy.pid)!;
      expect(mine).toMatchObject({ command: 'node', cpuKnown: true });
      expect(mine.cpu).toBeGreaterThan(75); // was 36 to 70: the slow first reading counted as measured time
      expect(mine.cpu).toBeLessThan(140);
      const other = list.find((p) => p.pid === idle.pid)!;
      expect(other.cpu).toBeLessThan(20);
      expect(other.mem).toBeGreaterThan(0);
      expect(list.some((p) => p.pid === 0)).toBe(false);
      expect(list.length).toBeGreaterThan(20);

      expect(tasklist(idle.pid!)).toContain(`"${idle.pid}"`);
      const ended = new Promise((resolve) => idle.once('exit', resolve));
      await tools.killProcess(c, idle.pid!, false);
      await ended;
      expect(tasklist(idle.pid!)).not.toContain(`"${idle.pid}"`);
      await expect(tools.killProcess(c, idle.pid!, false)).rejects.toThrow(new RegExp(`${idle.pid}.* not found`));
      expect(busy.exitCode).toBeNull();
    });

    it('also answers an account that may not use WMI, without wrong numbers', async () => {
      const busy = start(true);
      await wait(300);
      const { processes, memoryTotal } = await readWindowsProcesses(c, false);
      expect(processes.find((p) => p.pid === busy.pid)!.cpu).toBeGreaterThan(75);
      expect(memoryTotal).toBe(os.totalmem());
      expect(processes.some((p) => p.cpu === null)).toBe(true); // other accounts' processes
      busy.kill();
      const status = await readWindowsStatus(c, 400, false);
      expect(status).toMatchObject({ pageFileTotal: null, cpu: null, hostname: os.hostname() });
    });
  });

  describe('services', () => {
    /** Name and state number of every service, as sc prints them in every language. */
    function services(): Map<string, string> {
      const text = execFileSync(path.join(SYSTEM32, 'sc.exe'), ['query', 'type=', 'service', 'state=', 'all', 'bufsize=', '260000'], { encoding: 'latin1' });
      return new Map([...text.matchAll(/^\S*?SERVICE_NAME: (.*?)\r?\n[\s\S]*?STATE\s+: (\d)/gm)].map((m) => [m[1], m[2]]));
    }

    it('lists all of them with their state', async () => {
      const [list, truth] = [await tools.listServices(c), services()];
      expect(truth.size).toBeGreaterThan(50);
      expect([...truth.keys()].filter((n) => !list.some((s) => s.name === n)).length).toBe(0);
      const wrong = list.filter((s) => truth.has(s.name) && (s.active === 'active') !== (truth.get(s.name) !== '1'));
      expect(wrong.length).toBeLessThanOrEqual(2); // one may start or stop between the two lists
      expect(list.find((s) => s.name === 'EventLog')).toMatchObject({ load: 'loaded', active: 'active', sub: 'running' });
    });

    it('shows the status of one', async () => {
      const text = await tools.runServiceAction(c, 'EventLog', 'status', false);
      expect(text).toMatch(/^EventLog - .+\n +State: +Running\n/);
      expect(/Process ID: +\d+/.test(text)).toBe(true);
    });

    it.each(['no such service $x', "it's * [a-z]", 'a & b'])('does not start, stop or restart anything for the unknown name %s', async (name) => {
      await Promise.all((['status', 'start', 'stop', 'restart'] as const).map((action) =>
        expect(tools.runServiceAction(c, name, action, true)).rejects.toThrow(`There is no service named ${name}`)));
    });

    it('says who may do it when Windows refuses', async () => {
      await expect(runPowerShell(c, EXPLAIN_REFUSED('throw (New-Object ComponentModel.Win32Exception 5)'))).rejects.toThrow(/^Access is denied\. .*Administrators/);
      await expect(runPowerShell(c, EXPLAIN_REFUSED("throw 'other'"))).rejects.toThrow(/^other$/);
    });
  });

  describe('server monitor', () => {
    const monitor = ServerMonitorService.getInstance();
    const lines: string[] = [];
    beforeAll(() => { (monitor as any).outputChannel = { show: jest.fn(), appendLine: (l: string) => lines.push(l), dispose: jest.fn() }; });
    const run = async (action: () => Promise<void>): Promise<string> => {
      lines.length = 0;
      await action();
      return lines.join('\n');
    };

    it('fills the panel with the values of this computer', async () => {
      const busy = start(true);
      await wait(300);
      const status: ServerStatus = await (monitor as any).fetchServerStatus(c, 'cpu', 10);
      expect(status.hostname).toBe(os.hostname());
      expect(status.memoryTotal).toBe(os.totalmem());
      expect(Math.abs(status.memoryUsed - (os.totalmem() - os.freemem()))).toBeLessThan(os.totalmem() * 0.05);
      expect(status.loadAverage).toBe('');
      expect(status.cpuUsage).toBeGreaterThan(0);
      expect(status.networkConnections).toBeGreaterThan(5);
      expect(status.swapTotal).toBeGreaterThan(0);
      const disk = status.diskUsage.find((d) => d.mountPoint === 'C:\\')!;
      const truth = fs.statfsSync('C:\\');
      expect(Math.abs(disk.percent - (1 - truth.bfree / truth.blocks) * 100)).toBeLessThan(2);
      expect(status.topProcesses).toHaveLength(10);
      const mine = status.topProcesses.find((p) => p.pid === busy.pid)!;
      expect(mine.command).toContain('sshlite-tools-test');
      expect(mine.cpu).toBeGreaterThan(75);
      expect(mine.time).toMatch(/^\d+:\d\d:\d\d$/);
      busy.kill();

      const byMemory: ServerStatus = await (monitor as any).fetchServerStatus(c, 'mem', 5);
      const rss = byMemory.topProcesses.map((p) => p.rss!);
      expect(rss).toEqual([...rss].sort((a, b) => b - a));
      expect(rss[0]).toBeGreaterThan(50 * 1024);
    });

    it('measures the CPU use of the whole computer', async () => {
      const busyTime = (): number[] => os.cpus().reduce((sum, { times: t }) => [sum[0] + t.idle, sum[1] + t.idle + t.user + t.sys + t.irq], [0, 0]);
      const before = busyTime();
      const status = await readWindowsStatus(c, 4000);
      const after = busyTime();
      const truth = 100 - ((after[0] - before[0]) / (after[1] - before[1])) * 100;
      expect(Math.abs(status.cpu! - truth)).toBeLessThan(15);
      expect(Math.abs(status.uptimeSeconds - os.uptime())).toBeLessThan(60);
    });

    it('writes a quick status, a diagnosis and a watch without Unix commands', async () => {
      const quick = await run(() => monitor.quickStatus(c));
      expect(/Error/.test(quick)).toBe(false);
      for (const part of [/up \d+/i, /Memory/, /C:\\/, /% CPU - /, /% MEM - /, /Network Connections: \d+/]) { expect(part.test(quick)).toBe(true); }
      const diagnosis = await run(() => monitor.diagnoseSlowness(c));
      expect(/Error/.test(diagnosis)).toBe(false);
      for (const part of [/CPU use: \d/, /RAM: \d+MB \/ \d+MB/, /DIAGNOSIS SUMMARY/, /not be checked on this server: .*I\/O wait/]) { expect(part.test(diagnosis)).toBe(true); }
      expect(/Load: /.test(diagnosis)).toBe(false);
      const watch = await run(() => monitor.watchStatus(c, 2));
      expect(/\d+(\.\d+)?% CPU/.test(watch)).toBe(true);
    });

    it('lists running services, checks one, and shows logs and the network', async () => {
      const services = await run(() => monitor.listServices(c));
      expect(/^\s*EventLog /m.test(services)).toBe(true);
      expect(/State: +Running/.test(await run(() => monitor.checkService(c, 'EventLog')))).toBe(true);
      expect(await run(() => monitor.checkService(c, 'no such'))).toContain('There is no service named no such');
      const logs = await run(() => monitor.recentLogs(c));
      expect(logs.split('\n').filter((l) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /.test(l)).length).toBe(50);
      const network = await run(() => monitor.networkDiagnostics(c));
      expect(/Error/.test(network)).toBe(false);
      expect(new RegExp(`TCP.*:${server!.port}\\b`).test(network)).toBe(true);
      expect(network.includes('127.0.0.1')).toBe(true);
      for (const part of ['INTERFACES', 'LISTENING PORTS', 'ROUTING TABLE', 'DNS']) { expect(network).toContain(`=== ${part} ===`); }
    });
  });

  describe('environment and crontab', () => {
    it('shows every variable, with line breaks and names in any language', async () => {
      const text = await new RemoteEnvDocumentProvider().provideTextDocumentContent(buildUri(ENV_SCHEME, c.id, 'env'));
      const truth = JSON.parse((await c.exec('node -e "process.stdout.write(JSON.stringify(process.env))"')).toString()) as Record<string, string>;
      // PowerShell adds something of its own to these two
      const missing = Object.entries(truth).filter(([k, v]) => !['PSModulePath', 'PATHEXT'].includes(k) && !text.includes(`\n${k}=${v}\n`));
      expect(missing.length).toBe(0);
      expect(Object.keys(truth).length).toBeGreaterThan(10);
      expect(text.includes('SSHLITE_OUTPUT_START')).toBe(false);
    });

    it('keeps a value with line breaks and é 日本', async () => {
      const exec = c.execWithExitCode.bind(c);
      const spy = jest.spyOn(c, 'execWithExitCode').mockImplementation((command) =>
        exec(powerShellCommand('$env:SSHLT_A="é 日本`nB=2";$out.Flush();[Console]::Out.Flush();$i=New-Object Diagnostics.ProcessStartInfo cmd.exe,"/d /s /c `"$c`"";$i.UseShellExecute=$false;$p=[Diagnostics.Process]::Start($i);$p.WaitForExit()', { c: command })));
      try {
        const text = await new RemoteEnvDocumentProvider().provideTextDocumentContent(buildUri(ENV_SCHEME, c.id, 'env'));
        expect(text.includes('\nSSHLT_A=é 日本\nB=2\n')).toBe(true);
      } finally { spy.mockRestore(); }
    });

    it('says that Windows has no crontab, and runs nothing', async () => {
      const exec = jest.spyOn(c, 'execWithExitCode');
      await vscode.commands.executeCommand('sshLite.editRemoteCron', c);
      expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toMatch(/not available on a Windows server.*Task Scheduler/);
      await expect(new RemoteCronDocumentProvider().load(buildUri(CRON_SCHEME, c.id, 'x.cron'))).rejects.toThrow('Task Scheduler');
      expect(exec).not.toHaveBeenCalled();
      exec.mockRestore();
    });
  });

  describe('local scripts', () => {
    async function runScript(name: string, contents: string | Buffer): Promise<string> {
      output.length = 0;
      const file = path.join(newFolder('script'), name);
      fs.writeFileSync(file, contents);
      (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);
      await vscode.commands.executeCommand('sshLite.runLocalScriptRemote', c);
      const errors = (vscode.window.showErrorMessage as jest.Mock).mock.calls.map((m) => m[0]);
      (vscode.window.showErrorMessage as jest.Mock).mockClear();
      return [...output, ...errors].join('\n').replace(/\r/g, '');
    }
    afterEach(() => {
      expect(fs.readdirSync(path.join(server!.dir, 'temp')).filter((n) => n.startsWith('sshlite-'))).toEqual([]);
    });

    it('.ps1: UTF-8 without a byte order mark, errors and the exit code', async () => {
      const out = await runScript('é x.ps1', "Write-Output 'é 日本 ✓'\n[Console]::Error.WriteLine('bad é')\nexit 7\n");
      expect(out).toContain('é 日本 ✓\n');
      expect(out).toMatch(/\[stderr\]\nbad é/);
      expect(out).toContain('exit code 7');
      expect(await runScript('t.ps1', "'before'\nthrow 'oh no'")).toMatch(/before[\s\S]*oh no[\s\S]*exit code 1/);
      const clean = await runScript('ok.ps1', "'fine'\r\n$PSScriptRoot -like '*sshlite-run-*'\r\n");
      expect(clean).toContain('fine\nTrue\n');
      expect(clean).toContain('RESULT true ok.ps1');
      expect(clean).not.toContain('[stderr]');
    });

    it('.bat and .cmd: labels, UTF-8 and the exit code', async () => {
      const out = await runScript('a.bat', '\ufeff@echo off\r\ngoto end\r\necho skipped\r\n:end\r\necho é 日本 %~x0\r\necho bad 1>&2\r\nexit /b 3\r\n');
      expect(out).toContain('é 日本 .bat\n');
      expect(out).not.toContain('skipped');
      expect(out).toMatch(/\[stderr\]\nbad/);
      expect(out).toContain('exit code 3');
      expect(await runScript('b.CMD', '@echo hello\r\n')).toContain('hello\n');
    });

    it('.exe, .py, .pl and .sh with the program that is installed', async () => {
      expect(await runScript('who.exe', fs.readFileSync(path.join(SYSTEM32, 'HOSTNAME.EXE')))).toMatch(new RegExp(os.hostname(), 'i'));
      const py = await runScript('p.py', "import sys\nprint('é 日本')\nsys.exit(4)\n");
      expect(py).toMatch(/é 日本\n[\s\S]*exit code 4|does not have/);
      expect(await runScript('p.rb', 'puts 1')).toMatch(/does not have ruby|\n1\n/);
      const sh = await runScript('s.sh', '#!/bin/sh\r\necho "é $((1+2))"\r\nexit 5\r\n');
      expect(sh).toMatch(GIT_BASH ? /é 3\n[\s\S]*exit code 5/ : /does not have bash/);
    });

    it('says which program is missing', async () => {
      expect(await runScript('x.sh', '#!/usr/bin/env nosuchprogram\necho 1\n')).toMatch(/does not have .*nosuchprogram.*x\.sh needs/);
    });

    it('offers Windows scripts in the dialog', async () => {
      (vscode.window.showOpenDialog as jest.Mock).mockClear().mockResolvedValueOnce(undefined);
      await vscode.commands.executeCommand('sshLite.runLocalScriptRemote', c);
      expect((vscode.window.showOpenDialog as jest.Mock).mock.calls[0][0].filters.Scripts).toEqual(expect.arrayContaining(['ps1', 'bat', 'cmd', 'py']));
    });
  });

  describe('snippets', () => {
    const run = async (id: string): Promise<string> => {
      output.length = 0;
      (vscode.window.showQuickPick as jest.Mock).mockImplementationOnce(async (items: any[]) => items.find((i) => i.snip.id === id));
      await vscode.commands.executeCommand('sshLite.runSnippet', c);
      return output.join('\n').replace(/\r/g, '');
    };

    it.each([
      ['builtin-disk-usage', /C:\\ +\S+ +[\d.,]+/],
      ['builtin-top-cpu', /(\n *\d+ .*){10}/],
      ['builtin-top-mem', /(\n *\d+ .*){10}/],
      ['builtin-listening-ports', /TCP +\S+:\d+/],
      ['builtin-kernel', /Windows/],
      ['builtin-uptime', /\d+ days/],
    ])('%s', async (id, expected) => {
      const text = await run(id);
      expect(text.includes('RESULT true')).toBe(true);
      expect(text.includes('[stderr]')).toBe(false);
      const shown = text.indexOf('\n\n', 5);
      expect(expected.test(text.slice(shown))).toBe(true);
      if (id === 'builtin-listening-ports') { expect(new RegExp(`:${server!.port} `).test(text)).toBe(true); }
    });

    it("runs the user's own in the login shell, and explains output that is not UTF-8", async () => {
      const own = await SnippetService.getInstance().add('own', 'echo %OS%');
      expect(await run(own.id)).toContain('Windows_NT');
      const folder = newFolder('own');
      fs.writeFileSync(path.join(folder, 'é.txt'), '');
      const dir = `dir /b "${folder}"`;
      const raw = await SnippetService.getInstance().add('raw', dir);
      expect(await run(raw.id)).toMatch(/not UTF-8[\s\S]*chcp 65001/);
      const utf8 = await SnippetService.getInstance().add('utf8', `chcp 65001 >nul & cmd /c ${dir}`);
      const text = await run(utf8.id);
      expect(text).toContain('é.txt');
      expect(text).not.toContain('not UTF-8');
    });
  });

  describe('terminal', () => {
    const NAMES = [
      'short', 'plain', 'a b (1)', "a & mkdir pwned & '", 'x %OS% ^& mkdir pwned ^', '$(mkdir pwned) `mkdir pwned`', 'é 日本 [1]', 'wow! ok!!',
      '“mkdir pwned” ‘q’', '-dash', '#x;y,z=1 {2} @~',
    ];
    const SHELLS: [string, string | undefined][] = [
      ['cmd.exe', undefined],
      // Without a history: it would be kept in the real profile
      ['PowerShell', 'powershell.exe -NoLogo -NoProfile -NoExit -Command "Set-PSReadLineOption -HistorySaveStyle SaveNothing"'],
      ['Git bash', `"${GIT_BASH}" --noprofile --norc -i`],
    ];

    it.each(SHELLS)('goes to a folder of any name in %s, and runs no part of the name', async (_name, startShell) => {
      if (startShell?.includes('--norc') && !GIT_BASH) { return; }
      const base = newFolder('terminal');
      const reached = await Promise.all(NAMES.map(async (name, i) => {
        await wait(i * 200);
        const start = path.join(base, `start${i}`);
        fs.mkdirSync(start);
        // The temporary folder can be a short name ("SOMEUS~1"): once as it is, then in full
        const made = path.join(base, 'names', name);
        fs.mkdirSync(made, { recursive: true });
        const folder = i === 0 ? made : fs.realpathSync.native(made);
        const own = await connectWindows();
        try {
          const shell = await own.shell({ term: 'xterm-256color' });
          let screen = '';
          shell.on('data', (d: Buffer) => { screen += d.toString(); });
          await until(() => screen.includes('>'));
          shell.write(`cd /d "${start}" & set "HISTFILE=${path.join(start, 'history')}" & set "PS1=ready$ "\r`);
          if (startShell) {
            await wait(300);
            shell.write(`${startShell}\r`);
            await until(() => /PS C:\\[^\r\n]*> ?|ready\$ /.test(screen.slice(-400)) && !/PS1=ready\$ [^\n]*$/.test(screen));
            await wait(1500);
          }
          let line = cdCommand(remote(folder), true);
          const nested = /-EncodedCommand (\S+)/.exec(line);
          if (nested) {
            // The new shell reads the real profile and writes a history: do the same without one
            const script = Buffer.from(nested[1], 'base64').toString('utf16le') + ";New-Item proof.txt -ItemType File";
            line = line.replace('-NoExit', '-NoProfile').replace(nested[1], Buffer.from(script, 'utf16le').toString('base64'));
          }
          shell.write(`${line}\r`);
          if (!nested) { shell.write('echo 1 > proof.txt\r'); }
          const ok = await until(() => fs.existsSync(path.join(folder, 'proof.txt')));
          shell.end();
          shell.close();
          return ok ? name : `not reached: ${name}: ${JSON.stringify(screen.slice(-1500))}`;
        } finally { await own.disconnect(); }
      }));
      expect(reached).toEqual(NAMES);
      const everything = fs.readdirSync(base, { recursive: true }).map(String);
      expect(everything.filter((f) => /(^|\\)pwned/.test(f))).toEqual([]);
    }, 120000);

    it('goes to another drive', async () => {
      const drive = 'DEFGHIJ'.split('').find((d) => { try { return fs.statSync(`${d}:\\`).isDirectory(); } catch { return false; } });
      if (!drive) { return; }
      const shell = await c.shell({ term: 'xterm-256color' });
      let screen = '';
      shell.on('data', (d: Buffer) => { screen += d.toString(); });
      await until(() => screen.includes('>'));
      shell.write(`${cdCommand(`/${drive}:`, true)}\r`);
      expect(await until(() => screen.includes(`${drive}:\\>`))).toBe(true);
      shell.end(); shell.close();
    });

    it('live monitor: refreshes until it is stopped', async () => {
      const shell = await c.shell({ term: 'xterm-256color' }) as any;
      let screen = '';
      shell.on('data', (d: Buffer) => { screen += d.toString(); });
      await until(() => screen.includes('>'));
      await ServerMonitorService.getInstance().typeLiveMonitor(c, (line: string) => shell.write(`${line}\r`));
      expect(await until(() => (screen.match(/=== Server Monitor/g) ?? []).length > 1, 40000)).toBe(true);
      expect(/CPU [\d.,]+% of \d+ processors/.test(screen)).toBe(true);
      shell.write('\x03');
      shell.end(); shell.close();
    }, 90000);

    it('live monitor: ends on the server when its terminal is closed, or the connection is lost', async () => {
      const running = (): number => Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'"|?{$_.CommandLine -and $_.CommandLine.Contains($env:LOOK_FOR)}).Count`,
      ], { encoding: 'utf8', env: { ...process.env, LOOK_FOR: powerShellCommand(WINDOWS_LIVE_MONITOR).split(' ').pop()! } }));
      for (const cut of ['terminal', 'connection']) {
        const own = await connectWindows();
        const shell = await own.shell({ term: 'xterm-256color' }) as any;
        let screen = '';
        shell.on('data', (d: Buffer) => { screen += d.toString(); });
        shell.on('error', () => undefined);
        await until(() => screen.includes('>'));
        ServerMonitorService.getInstance().typeLiveMonitor(own, (line: string) => shell.write(`${line}\r`));
        expect(await until(() => screen.includes('=== Server Monitor'), 40000)).toBe(true);
        expect(running()).toBe(1);
        if (cut === 'terminal') { shell.close(); } else { (own as any)._client._sock.destroy(); }
        await until(() => running() === 0, 15000);
        expect([cut, running()]).toEqual([cut, 0]);
        await own.disconnect();
      }
    }, 120000);
  });

  describe('SSH keys', () => {
    const service = SshKeyService.getInstance();
    const newKey = async (): Promise<string> => (await service.generateKey({
      type: 'ed25519', comment: 'é test', passphrase: '', outFile: path.join(newFolder('pub'), 'k'),
    })).publicKeyPath;

    it('adds a key once, on a line of its own', async () => {
      const home = newFolder('home');
      const target = { home, programData: path.join(home, 'none'), administrator: false };
      const [first, second] = [await newKey(), await newKey()];
      const file = path.join(home, '.ssh', 'authorized_keys');
      expect(await service.pushPublicKey(c, first, target)).toEqual({ added: true });
      const line = fs.readFileSync(first, 'utf8').trim();
      expect(fs.readFileSync(file, 'utf8')).toBe(line + '\n');
      expect(await service.pushPublicKey(c, first, target)).toMatchObject({ added: false });
      fs.writeFileSync(file, `# old\r\n  ${line}`); // no final line break
      expect(await service.pushPublicKey(c, first, target)).toMatchObject({ added: false });
      expect(await service.pushPublicKey(c, second, target)).toEqual({ added: true });
      expect(fs.readFileSync(file, 'utf8')).toBe(`# old\r\n  ${line}\n${fs.readFileSync(second, 'utf8').trim()}\n`);
      fs.writeFileSync(file, Buffer.from('\ufeffssh-rsa x', 'utf16le'));
      await expect(service.pushPublicKey(c, first, target)).rejects.toThrow('UTF-16');
    });

    it('uses the file for administrators, which only they and the system may open', async () => {
      const home = newFolder('home');
      const programData = path.join(home, 'data');
      fs.mkdirSync(path.join(programData, 'ssh'), { recursive: true });
      const file = path.join(programData, 'ssh', 'administrators_authorized_keys');
      const key = await newKey();
      const target = { home, programData, administrator: true };
      expect(await service.pushPublicKey(c, key, target)).toEqual({ added: true, allAdministrators: true });
      const icacls = path.join(SYSTEM32, 'icacls.exe');
      const saved = path.join(home, 'acl.txt');
      execFileSync(icacls, [file, '/save', saved]);
      const acl = fs.readFileSync(saved, 'utf16le');
      expect([...acl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).sort()).toEqual(['A;;FA;;;BA', 'A;;FA;;;SY']);
      expect(acl).toContain('D:P');
      execFileSync(icacls, [file, '/reset']);
      expect(fs.readFileSync(file, 'utf8')).toBe(fs.readFileSync(key, 'utf8').trim() + '\n');
      expect(fs.existsSync(path.join(home, '.ssh'))).toBe(false);

      // An administrator whose server was set up to read the usual file
      fs.writeFileSync(path.join(programData, 'ssh', 'sshd_config'), '#Match Group administrators\r\n# AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys\r\n');
      const other = await newKey();
      expect(await service.pushPublicKey(c, other, target)).toEqual({ added: true });
      expect(fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8')).toBe(fs.readFileSync(other, 'utf8').trim() + '\n');
    });
  });

  it('does not ask for a sudo password, which Windows does not have', async () => {
    const ask = jest.spyOn(CredentialService.getInstance(), 'promptSudoPassword').mockResolvedValue('never typed');
    const exec = jest.spyOn(c, 'exec');
    try {
      await expect(askSudoPassword(c)).resolves.toBeUndefined();
      expect(ask).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith('Sudo Mode is not available on a Windows server.');
    } finally { ask.mockRestore(); exec.mockRestore(); }
  });

  it('forwards a port through the server', async () => {
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const free = net.createServer();
    await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve));
    const local = (free.address() as net.AddressInfo).port;
    await new Promise((resolve) => free.close(resolve));
    await c.forwardPort(local, '127.0.0.1', (echo.address() as net.AddressInfo).port);
    try {
      const data = Buffer.alloc(300000, 'é1');
      const back = await new Promise<Buffer>((resolve, reject) => {
        let got = Buffer.alloc(0);
        const socket = net.connect(local, '127.0.0.1', () => socket.write(data));
        socket.on('data', (d) => {
          got = Buffer.concat([got, d]);
          if (got.length >= data.length) { socket.destroy(); resolve(got); }
        }).on('error', reject);
      });
      expect(back.equals(data)).toBe(true);
    } finally {
      await c.stopForward(local);
      await new Promise((resolve) => echo.close(resolve));
    }
  });
});

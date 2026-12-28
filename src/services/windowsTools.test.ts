/**
 * The system tools on a Windows server: which command goes out, and how answers and refusals
 * reach the user. That the scripts work is tested in src/integration/windows-server-tools.test.ts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as zlib from 'zlib';
import { resetWindowMocks } from '../__mocks__/vscode';

var mockConnections: any[] = [];
jest.mock('../connection/ConnectionManager', () => ({
  ConnectionManager: {
    getInstance: () => ({
      getAllConnections: () => mockConnections,
      getConnection: (id: string) => mockConnections.find((c) => c.id === id),
      onDidChangeConnections: jest.fn(() => ({ dispose: jest.fn() })),
    }),
  },
}));

import { registerBatchAndScriptCommands } from '../commands/batchAndScriptCommands';
import { registerEnvAndCronCommands } from '../commands/envAndCronCommands';
import { registerProcessAndServiceCommands } from '../commands/processAndServiceCommands';
import { registerSnippetCommands } from '../commands/snippetCommands';
import { ServerMonitorService } from './ServerMonitorService';
import { SnippetService } from './SnippetService';
import { SshKeyService } from './SshKeyService';
import { SystemToolsService } from './SystemToolsService';
import { cdCommand } from './TerminalService';

const MARKER = 'SSHLITE_OUTPUT_START\n';

/** The script inside a command line, as PowerShell unpacks it. */
function scriptOf(command: string): string {
  const loader = Buffer.from(command.split(' ').pop()!, 'base64').toString('utf16le');
  const packed = /FromBase64String\('([^']+)'\)/.exec(loader);
  return packed ? zlib.gunzipSync(Buffer.from(packed[1], 'base64')).toString('utf8') : loader;
}

/** A Windows server that gives these answers in turn; an Error is what PowerShell refuses with. */
function windowsServer(...answers: (string | Error | { stdout: string; stderr: string; code: number })[]): any {
  const connection = {
    id: 'w', state: 'connected', isWindowsServer: true,
    capabilities: { supportsExec: true, supportsShell: true, supportsSudo: false },
    host: { id: 'w', name: 'win', host: 'win', port: 22, username: 'u' },
    commands: [] as string[],
    exec: jest.fn(),
    writeFile: jest.fn(async () => undefined),
    execWithExitCode: jest.fn(async (command: string) => {
      connection.commands.push(command);
      const answer = answers.shift() ?? '';
      if (answer instanceof Error) { return { stdout: MARKER, stderr: answer.message + '\n', code: 1 }; }
      return typeof answer === 'string' ? { stdout: MARKER + answer, stderr: '', code: 0 } : answer;
    }),
  };
  mockConnections = [connection];
  return connection;
}

const PROCESS = { pid: 5000000, name: 'app', user: null, cpu: 12.5, rss: 1024 ** 3, vsz: 2 * 1024 ** 3, seconds: 3725, commandLine: 'app.exe --x' };
const STATUS = {
  hostname: 'WIN', uptimeSeconds: 90061, processors: 4, cpu: 95.5, memoryTotal: 8 * 1024 ** 3, memoryFree: 1024 ** 3,
  pageFileTotal: null, pageFileUsed: null, disks: [{ name: 'C:\\', label: 'System', size: 1000 * 1024 ** 3, free: 50 * 1024 ** 3 }],
  listeners: 7, processes: [PROCESS, { ...PROCESS, pid: 4, name: 'System', cpu: null, seconds: null, commandLine: null, rss: 1024 }],
};

let output: string[];
let folder: string;
let disposables: vscode.Disposable[];

beforeEach(() => {
  resetWindowMocks();
  output = [];
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sshlite-tools-unit-'));
  const ctx: any = {
    log: jest.fn(), logResult: jest.fn(), envProvider: { refresh: jest.fn() }, cronProvider: {},
    outputChannel: { appendLine: (s: string) => output.push(s), show: jest.fn() },
  };
  disposables = [registerBatchAndScriptCommands, registerEnvAndCronCommands, registerProcessAndServiceCommands, registerSnippetCommands]
    .flatMap((register) => register(ctx));
});
afterEach(() => {
  disposables.forEach((d) => d.dispose());
  fs.rmSync(folder, { recursive: true, force: true });
});

const errors = (): string => (vscode.window.showErrorMessage as jest.Mock).mock.calls.flat().join('\n');

describe('processes and services', () => {
  const tools = SystemToolsService.getInstance();

  it('says when the CPU use of a process is not known, and keeps large ids', async () => {
    const list = await tools.listProcesses(windowsServer(JSON.stringify({ memoryTotal: STATUS.memoryTotal, processes: STATUS.processes })));
    expect(list.find((p) => p.pid === 5000000)).toMatchObject({ cpu: 12.5, mem: 12.5, cpuKnown: true });
    expect(list.find((p) => p.pid === 4)).toMatchObject({ cpuKnown: false });
  });

  it('ends a process with an id above the limit of Linux, and refuses what is no id', async () => {
    const c = windowsServer();
    await tools.killProcess(c, 5000000, false);
    expect(scriptOf(c.commands[0])).toContain('taskkill.exe');
    await expect(tools.killProcess(c, 2 ** 32, false)).rejects.toThrow();
    await expect(tools.killProcess(c, -1, false)).rejects.toThrow();
    expect(c.commands).toHaveLength(1);
  });

  it('passes "Access is denied" on, for a process and a service, without asking for a sudo password', async () => {
    const c = windowsServer(new Error('Access is denied.'), new Error('Access is denied. On Windows ...'));
    await expect(tools.killProcess(c, 8, false)).rejects.toThrow('Access is denied');
    await expect(tools.runServiceAction(c, 'My $vc', 'restart', false)).rejects.toThrow('Access is denied');
    expect(vscode.window.showInputBox).not.toHaveBeenCalled();
  });

  it('gives services the states the list filters by', async () => {
    const list = await tools.listServices(windowsServer(JSON.stringify([
      { name: 'My $vc', state: 'Running', title: 'Mine' }, { name: 'off', state: 'Stopped', title: 'Off' },
    ])));
    expect(list.map((s) => [s.name, s.active, s.description])).toEqual([['My $vc', 'active', 'Mine'], ['off', 'inactive', 'Off']]);
  });

  it('sends a service name encoded, and as a quoted value of the script', async () => {
    const c = windowsServer();
    await tools.runServiceAction(c, "x'; calc & $(calc)", 'status', false);
    expect(c.commands[0]).toMatch(/^powershell(\.exe)? [\w -]+ [\w+/=]+$/);
    expect(scriptOf(c.commands[0])).toContain("$name='x''; calc & $(calc)'");
  });

  it('offers no sudo when ending a process', async () => {
    const c = windowsServer(JSON.stringify({ memoryTotal: 1, processes: [PROCESS] }));
    (vscode.window.showQuickPick as jest.Mock).mockImplementationOnce(async (items: any[]) => items[0]);
    await vscode.commands.executeCommand('sshLite.showRemoteProcesses', c);
    const [text, , ...buttons] = (vscode.window.showWarningMessage as jest.Mock).mock.calls[0];
    expect(text).toContain('End PID 5000000');
    expect(buttons).toEqual(['Kill']);
  });
});

describe('server monitor', () => {
  const monitor = ServerMonitorService.getInstance();
  const report = async (run: () => Promise<void>): Promise<string> => {
    const lines: string[] = [];
    (monitor as any).outputChannel = { show: jest.fn(), appendLine: (s: string) => lines.push(s), dispose: jest.fn() };
    await run();
    return lines.join('\n');
  };

  it('fills the panel, and says that there is no load average', async () => {
    const status = await (monitor as any).fetchServerStatus(windowsServer(JSON.stringify(STATUS)));
    expect(status).toMatchObject({
      hostname: 'WIN', uptime: 'up 1 days, 1:01:01', loadAverage: '', loadNote: 'Windows has none. CPU in use: 95.5%',
      cpuUsage: 95.5, memoryPercent: 88, networkConnections: 7,
    });
    expect(status.diskUsage[0]).toMatchObject({ mountPoint: 'C:\\', percent: 95 });
    expect(status.topProcesses[0]).toMatchObject({ pid: 5000000, command: 'app.exe --x', time: '1:02:05', mem: 12.5 });
  });

  it('diagnoses, and names what could not be checked', async () => {
    const text = await report(() => monitor.diagnoseSlowness(windowsServer(JSON.stringify(STATUS))));
    expect(text).toContain('HIGH CPU USE: 95.5%');
    expect(text).toContain('DISK FULL: C:\\ at 95%');
    expect(text).toContain('Could not be checked on this server: I/O wait, page file.');
  });

  it('shows why nothing could be read', async () => {
    expect(await report(() => monitor.quickStatus(windowsServer(new Error('Access is denied'))))).toContain('Error: Access is denied');
  });
});

describe('environment and crontab', () => {
  it('says that there is no crontab, without running anything', async () => {
    const c = windowsServer();
    await vscode.commands.executeCommand('sshLite.editRemoteCron', c);
    expect((vscode.window.showWarningMessage as jest.Mock).mock.calls[0][0]).toContain('Task Scheduler');
    expect(c.commands).toEqual([]);
  });
});

describe('snippets and Batch Run', () => {
  const pick = (id: string): void => {
    (vscode.window.showQuickPick as jest.Mock).mockImplementationOnce(async (items: any[]) => items.find((i) => i.snip.id === id));
  };

  it('has a Windows version of every built-in snippet and leaves those for Linux alone', () => {
    (SnippetService as any)._instance = undefined;
    const service = SnippetService.getInstance();
    const windows = service.getAll(true).filter((s) => s.builtin);
    const linux = service.getAll().filter((s) => s.builtin);
    expect(windows.map((s) => s.id)).toEqual(linux.map((s) => s.id));
    windows.forEach((s, i) => expect(s.command).not.toBe(linux[i].command));
    expect(linux.find((s) => s.id === 'builtin-uptime')!.command).toBe('uptime');
  });

  it('shows what is run, and runs exactly that', async () => {
    const c = windowsServer('C:\\ 10');
    pick('builtin-disk-usage');
    await vscode.commands.executeCommand('sshLite.runSnippet', c);
    const command = SnippetService.getInstance().getAll(true).find((s) => s.id === 'builtin-disk-usage')!.command;
    expect(output).toContain(command);
    expect(scriptOf(c.commands[0])).toContain(command);
    expect(output.join('\n')).toContain('C:\\ 10');
  });
});

describe('Run Local Script', () => {
  const run = async (name: string, contents: string | Buffer, result: { stdout: string; stderr: string; code: number }): Promise<any> => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, contents);
    const c = windowsServer('C:\\T\\sshlite-run-1', result);
    (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);
    await vscode.commands.executeCommand('sshLite.runLocalScriptRemote', c);
    return c;
  };
  const ok = { stdout: MARKER + 'done\n', stderr: '', code: 0 };

  it.each([
    ['a.ps1', "'é'\r\n", "\ufeff'é'\r\n"],
    ['b.ps1', "'e'\r\n", "'e'\r\n"],
    ['a.bat', '\ufeffecho é\r\n', 'echo é\r\n'],
    ['a.py', 'print(1)\r\n', 'print(1)\n'],
  ])('sends %s as its program reads it', async (name, local, sent) => {
    const c = await run(name, local, ok);
    expect(c.writeFile).toHaveBeenCalledWith('/C:/T/sshlite-run-1/sshlite-run-script' + path.extname(name), Buffer.from(sent));
    expect(output.join('')).toContain('done');
    expect((vscode.window.showOpenDialog as jest.Mock).mock.calls[0][0].filters.Scripts).toEqual(expect.arrayContaining(['ps1', 'bat', 'cmd']));
  });

  it('keeps the exit code and what the script wrote to stderr', async () => {
    await run('a.bat', 'exit /b 3', { stdout: MARKER, stderr: 'bad\r\n', code: 3 });
    expect(output.join('\n')).toContain('bad');
    expect(errors() + output.join('\n')).toMatch(/exit code 3/);
  });

  it('names the program that is missing', async () => {
    await run('a.sh', '#!/bin/sh\necho 1', { stdout: MARKER, stderr: 'SSHLITE_NO_INTERPRETER\r\n', code: 127 });
    expect(errors()).toContain('win does not have bash, which a.sh needs');
  });

  it('removes the folder when the upload fails', async () => {
    const file = path.join(folder, 'a.bat');
    fs.writeFileSync(file, 'x');
    const c = windowsServer('C:\\T\\sshlite-run-1');
    c.writeFile.mockRejectedValueOnce(new Error('disk full'));
    (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);
    await vscode.commands.executeCommand('sshLite.runLocalScriptRemote', c);
    expect(errors()).toContain('disk full');
    expect(scriptOf(c.commands[1])).toContain('[IO.Directory]::Delete');
  });
});

it('orders processes by their memory also when the rounded percentages are equal', () => {
  const proc = (pid: number, rss: number): any => ({ pid, command: `p${pid}`, cpu: 0, mem: 1.8, rss, vsz: 0 });
  const top = (ServerMonitorService.prototype as any).topProcesses([proc(1, 589200), proc(2, 609220)], 'mem', 5, 'nonce');
  expect(top.map((p: any) => p.pid)).toEqual([2, 1]);
});

describe('Run Local Script that does not start', () => {
  it.each([
    ['the connection is lost', () => Promise.reject(new Error('Not connected'))],
    ['PowerShell does not run', () => Promise.resolve({ stdout: '', stderr: 'too long', code: 1 })],
  ])('removes the folder when %s', async (_name, answer) => {
    const file = path.join(folder, 'a.bat');
    fs.writeFileSync(file, 'x');
    const c = windowsServer('C:\\T\\sshlite-run-1');
    const real = c.execWithExitCode;
    const scripts: string[] = [];
    c.execWithExitCode = async (command: string) => {
      scripts.push(scriptOf(command));
      return scripts.length === 2 ? answer() : real(command);
    };
    (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);
    await vscode.commands.executeCommand('sshLite.runLocalScriptRemote', c);
    expect(errors()).toMatch(/Not connected|too long/);
    expect(scripts[2]).toContain('[IO.Directory]::Delete($dir,$true)');
  });
});

describe('cdCommand', () => {
  const encoded = (line: string): string => Buffer.from(/^powershell\.exe -NoLogo -NoExit -EncodedCommand ([\w+/=]+)$/.exec(line)![1], 'base64').toString('utf16le');

  it.each([
    ['/C:/Program Files/a & b', 'pushd "C:/Program Files/a & b"'],
    ["/D:/it's ^ é", 'pushd "D:/it\'s ^ é"'],
    ['/D:', 'pushd "D:/"'],
    ['/', ''],
    ['~', ''],
  ])('%s: %s', (folderName, line) => expect(cdCommand(folderName, true)).toBe(line));

  it.each(['$(calc)', '`calc`', '%OS%', 'wow!', '[1]', '\u201ccalc\u201d', 'line\nbreak', 'PROGRA~1'])('encodes the folder name %j', (name) => {
    expect(encoded(cdCommand(`/C:/${name}`, true))).toBe(`Set-Location -LiteralPath ([IO.Path]::GetFullPath('C:\\${name}'))`);
  });

  it('doubles a quote in an encoded name', () => {
    expect(encoded(cdCommand("/C:/$a'b", true))).toContain("'C:\\$a''b'");
  });
});

describe('push public key', () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ1bQ0nXqBv0q0wq8m0m8m8m8m8m8m8m8m8m8m8m8m8m me';
  it.each([['ADDED', { added: true }], ['ADDED FOR ADMINISTRATORS', { added: true, allAdministrators: true }], ['PRESENT', { added: false }]])('%s', async (answer, expected) => {
    const file = path.join(folder, 'k.pub');
    fs.writeFileSync(file, key + '\n');
    const c = windowsServer(answer);
    expect(await SshKeyService.getInstance().pushPublicKey(c, file)).toMatchObject(expected);
    expect(c.exec).not.toHaveBeenCalled();
    expect(scriptOf(c.commands[0])).toContain(`$key='${key}'`);
  });
});

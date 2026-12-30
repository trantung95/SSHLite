/**
 * What the monitor reads from the computer that runs the tests, without an SSH server in between.
 * On GitHub this is the only check on a real macOS and on a Linux that is not a container.
 */
import { fork, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { SSHConnection } from '../../connection/SSHConnection';
import { fromWindowsPath } from '../../utils/windowsServer';
import { collect } from './collect';
import { listPorts, scanFolder } from './details';
import type { Snapshot } from './types';

jest.setTimeout(90000);
const windows = process.platform === 'win32';

/** The shell that sshd gives a command to: the login shell, on Windows cmd.exe */
function run(command: string, ms: number) {
  const cwd = os.tmpdir(); // PowerShell leaves a cache in its folder when the home folder is not a real one
  const child = windows
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd, windowsVerbatimArguments: true })
    : spawn(process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh', ['-c', command], { cwd });
  child.stdin.end();
  return new Promise<{ stdout: string; stderr: string; code: number | null; finished: boolean }>((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let finished = true;
    // Three times the limit: all processors may be busy with other tests
    const timer = setTimeout(() => { finished = false; child.kill('SIGKILL'); }, 3 * ms);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), code, finished });
    });
  });
}
const computer = {
  id: 'this-computer', host: { name: 'this computer' }, capabilities: { type: 'ssh', supportsExec: true },
  isWindowsServer: windows, execWithDeadline: run,
} as unknown as SSHConnection;

let seen: Snapshot;
beforeAll(async () => { seen = await collect(computer); });

it('tells the processors, the memory, the time since the start and the main disk', () => {
  expect(seen.cpu!.busy).toBeGreaterThanOrEqual(0);
  expect(seen.cpu!.busy).toBeLessThanOrEqual(100);
  // The processors and the memory of a container are less than what Node.js sees
  expect(seen.processors).toBeGreaterThan(0);
  expect(seen.memory!.total).toBeGreaterThan(2 ** 28);
  expect(seen.memory!.total).toBeLessThanOrEqual(os.totalmem() * 1.01);
  expect(seen.memory!.available).toBeGreaterThan(0);
  expect(seen.memory!.available).toBeLessThan(seen.memory!.total);
  expect(Math.abs(seen.uptimeSeconds! - os.uptime())).toBeLessThan(300);
  const main = seen.disks!.find((d) => d.mount === (windows ? process.env.SystemDrive : '/'))!;
  expect(main.size).toBeGreaterThan(2 ** 30);
  expect(main.usedPercent).toBeGreaterThanOrEqual(0);
  expect(main.usedPercent).toBeLessThanOrEqual(100);
});

it('lists the process that runs this test', () => {
  const own = seen.processes!.find((p) => p.pid === process.pid)!;
  expect(own.name).toMatch(/node/i);
  expect(own.memory).toBeGreaterThan(2 ** 20);
});

it('measures a folder', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-scan-'));
  fs.mkdirSync(path.join(folder, 'large one'));
  fs.writeFileSync(path.join(folder, 'large one', 'file'), Buffer.alloc(3 * 2 ** 20, 1));
  const { children } = await scanFolder(computer, windows ? fromWindowsPath(folder) : folder);
  const large = children.find((f) => f.path.endsWith('large one'))!;
  expect(large.size).toBeGreaterThanOrEqual(3 * 2 ** 20);
  expect(large.size).toBeLessThan(4 * 2 ** 20);
});

it('finds a port that a program of this user has open', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as net.AddressInfo;
    expect((await listPorts(computer)).find((p) => p.port === port)).toMatchObject({ protocol: 'tcp' });
  } finally { server.close(); }
});

it('shows how much a busy process really uses at this moment', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-busy-'));
  const script = path.join(folder, 'busy.js');
  // One whole processor, and a message with the processor time it got, so a busy computer does not matter
  fs.writeFileSync(script, `const s=process.cpuUsage(),t=process.hrtime.bigint();
    const spin=()=>{const e=Date.now()+100;while(Date.now()<e);const u=process.cpuUsage(s);
    process.send((u.user+u.system)/Number(process.hrtime.bigint()-t)*1e5);setImmediate(spin)};spin();`);
  const busy = fork(script, { stdio: 'ignore' });
  let real = 0;
  busy.on('message', (percent) => { real = percent as number; });
  try {
    await new Promise((r) => setTimeout(r, 2000));
    const { cpu } = (await collect(computer)).processes!.find((p) => p.pid === busy.pid)!;
    expect(real).toBeGreaterThan(10);
    // macOS tells an average that only grows to the real value
    expect(cpu).toBeGreaterThan(real * (process.platform === 'darwin' ? 0.3 : 0.75));
    expect(cpu).toBeLessThan(140);
  } finally {
    busy.kill('SIGKILL');
    await new Promise((r) => busy.once('close', r));
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

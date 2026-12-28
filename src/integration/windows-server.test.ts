/** Connection basics and the PowerShell runner on a real Windows server. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { SSHConnection } from '../connection/SSHConnection';
import { powerShellCommand, runPowerShell, withoutProgress } from '../utils/windowsServer';
import { connectWindows, describeWindowsServer, newFolder, remote, server } from './windowsServerHelpers';

describeWindowsServer('Windows server: connection', () => {
  let c: SSHConnection;
  beforeAll(async () => { c = await connectWindows(); });
  afterAll(async () => { await c?.disconnect(); });

  it('is recognised as Windows right after the login, without sudo or a file watcher', () => {
    expect(c.isWindowsServer).toBe(true);
    expect(c.capabilities).toMatchObject({ supportsExec: true, supportsSearch: true, supportsSudo: false, supportsNativeWatch: false });
    expect(c.serverCapabilities).toMatchObject({ os: 'windows', watchMethod: 'poll' });
  });

  it('finds the home folder as a path that can be listed', async () => {
    const home = await c.resolveHomePath();
    expect(home).toMatch(/^\/[A-Z]:\/.+[^/]$/i);
    await expect(c.stat(home)).resolves.toMatchObject({ isDirectory: true });
  });

  it('lists the drives under "/", and a drive with paths that have no double slash', async () => {
    const drives = await c.listFiles('/');
    expect(drives.map((d) => d.path)).toContain('/C:');
    for (const root of ['/C:', '/C:/']) {
      const paths = (await c.listFiles(root)).map((f) => f.path);
      expect(paths).toContain('/C:/Windows');
      expect(paths.filter((p) => /\/\//.test(p))).toEqual([]);
    }
  });

  it('runs a script with values that no shell may interpret, and returns UTF-8', async () => {
    const values = ['a b', "it's", 'q"uote', '%PATH% & echo x', '$(1+1) `n $env:TEMP', '‘curly’', 'é 日本 😀', 'line\nbreak', '^|<>;!'];
    const out = await runPowerShell(c, 'foreach($x in $list){$out.Write($x+[char]0)}', { list: values });
    expect(out.split('\0').slice(0, -1)).toEqual(values);
  });

  it('gives the error of a failed script as plain text', async () => {
    await expect(runPowerShell(c, "[void](Get-Item -LiteralPath 'C:\\no such file é')")).rejects.toThrow(/^Cannot find path 'C:\\no such file é'/);
    await expect(runPowerShell(c, "[void][IO.File]::ReadAllText('C:\\nope.txt')")).rejects.toThrow(/^Could not find file/);
  });

  it('refuses a script that cmd.exe would cut off', () => {
    const noise = Array.from({ length: 9000 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % 20000))).join('');
    expect(() => powerShellCommand('$x', { x: noise })).toThrow('too long');
  });

  // The default shell of OpenSSH for Windows is a registry setting; sshd runs "<shell> -c <command>".
  const git = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true }).stdout.split(/\r?\n/)[0];
  // git.exe is in cmd or in mingw64/bin of its folder
  const gitBash = ['../..', '../../..'].map((up) => path.resolve(git, up, 'bin', 'bash.exe')).find((file) => fs.existsSync(file));
  it.each([
    ['PowerShell', 'powershell.exe', '-c'],
    ...(git && gitBash ? [['Git bash', gitBash, '-c']] : []),
  ])('works when the login shell is %s', (_name, shell, flag) => {
    const run = spawnSync(shell, [flag, powerShellCommand('$out.WriteLine($v)', { v: "é $x '%OS%'" })], { encoding: 'utf8', windowsHide: true });
    expect(run.stdout).toBe("SSHLITE_OUTPUT_START\né $x '%OS%'\n");
    expect(withoutProgress(run.stderr)).toBe('');
  });

  it('keeps application data and temporary files of these tests out of the real profile', async () => {
    const out = await runPowerShell(c, '$out.WriteLine($env:LOCALAPPDATA);$out.WriteLine($env:TEMP)');
    for (const folder of out.trim().split('\n')) { expect(folder.startsWith(server!.dir)).toBe(true); }
  });

  it('writes and reads a file', async () => {
    const file = remote(path.join(newFolder('basic'), 'é b.txt'));
    await c.writeFile(file, Buffer.from('hi ✓\r\n'));
    expect((await c.readFile(file)).toString()).toBe('hi ✓\r\n');
  });
});

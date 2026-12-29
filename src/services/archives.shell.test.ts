/**
 * The scripts of archives.ts in a real shell of this computer, with programs of our own in front of the
 * path: that way the script believes it runs as root, and the archive program does what the test needs.
 */
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createMockConnection, createMockRemoteFile } from '../__mocks__/testHelpers';
import { compress, extractHere } from './archives';

const window = vscode.window as any;
// About 10 seconds for each test in Git Bash, so on Windows only when asked for: SHELL_TESTS=1
const hasShell = (process.platform !== 'win32' || !!process.env.SHELL_TESTS) && (() => { try { execFileSync('sh', ['-c', 'mkfifo --version || true'], { stdio: 'ignore' }); return true; } catch { return false; } })();
jest.setTimeout(60000);

let dir: string;
let shellDir: string;
let server: any;

const program = (name: string, body: string): void => fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const inShell = (script: string): string => execFileSync('sh', [], { input: script, cwd: dir }).toString();

beforeEach(() => {
  jest.clearAllMocks();
  window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  window.showInputBox.mockReset().mockImplementation(async (o: any) => o.value);
  if (!hasShell) { return; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshlite-archives-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.mkdirSync(path.join(dir, 'work'));
  shellDir = inShell('pwd').trim();
  // Git Bash on Windows cannot write into a folder made with -m 700
  program('mkdir', '[ "$1" = -m ] && shift 2; PATH=/usr/bin:/bin exec mkdir "$@"');
  server = Object.assign(createMockConnection(), {
    sudoMode: false,
    exec: async () => 'has-tar\n',
    execWithExitCode: (command: string, stop: AbortSignal) => new Promise((resolve) => {
      const shell = path.join(dir, 'command.sh');
      fs.writeFileSync(shell, `PATH="${shellDir}/bin:$PATH"; export PATH\n${command}\n`);
      const child = spawn('sh', [shell], { cwd: dir });
      stop.addEventListener('abort', () => child.stdin.end());
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (code) => resolve({ stdout, stderr, code }));
    }),
  });
});
afterEach(() => { if (hasShell) { fs.rmSync(dir, { recursive: true, force: true }); } });

const row = (name: string) => ({ connection: server, file: createMockRemoteFile(name, { path: `${shellDir}/work/${name}` }) });
const work = (): string[] => fs.readdirSync(path.join(dir, 'work')).sort();
const root = (uid = 0): void => program('id', `echo ${uid}`);
/** Compress to .zip with a program that writes an archive and reports nothing, as zip does for a folder that it cannot read. */
const zipping = async (...names: string[]): Promise<void> => {
  root(1000);
  program('zip', 'while [ "$1" != -lf ]; do shift; done; echo x > "$3"; : > "$2.log"');
  server.exec = async () => 'has-zip\n';
  await compress(names.map(row));
};
/** A tar that makes these things in the folder it is given: -xof ARCHIVE -C FOLDER. */
const tarMaking = (script: string): void => program('tar', `[ "$1" = --version ] && exit 0\ncd "$4" || exit 1\n${script}`);

(hasShell ? describe : describe.skip)('in a real shell', () => {
  it.each([[0, '0077'], [1000, '0022']])('user %i: the archive is made with umask %s', async (uid, expected) => {
    root(uid);
    program('tar', '[ "$1" = --version ] && exit 0\numask > "$2"');
    fs.writeFileSync(path.join(dir, 'work', 'a'), '');
    const run = server.execWithExitCode;
    server.execWithExitCode = (command: string, stop: AbortSignal) => run(`umask 022; ${command}`, stop);
    await compress([row('a')]);
    expect(work()).toEqual(['a', 'a.tar.gz']);
    expect(fs.readFileSync(path.join(dir, 'work', 'a.tar.gz'), 'utf8').trim()).toBe(expected);
  });

  it('nothing stays behind that waits for the end of the input', async () => {
    root(1000);
    program('tar', '[ "$1" = --version ] && exit 0\necho x > "$2"');
    fs.writeFileSync(path.join(dir, 'work', 'a'), '');
    const run = server.execWithExitCode;
    let left = '';
    server.execWithExitCode = async (command: string, stop: AbortSignal) => {
      const result = await run(`${command}; grep -l 'SSHLITE_JOB_DON[E]' /proc/[0-9]*/cmdline 2>/dev/null; echo END`, stop);
      left = result.stdout;
      return { ...result, code: 0 };
    };
    await compress([row('a')]);
    expect(left).toMatch(/^SSHLITE_JOB_DONE\s+END\s*$/);
  });

  it('as root, pipes and devices of an archive are left out, and that is said', async () => {
    root();
    tarMaking('echo 1 > file; mkdir sub; mkfifo "sub/a pipe"');
    await extractHere(row('a.tar'));
    expect(inShell('cd work/a; find . | sort')).toBe('.\n./file\n./sub\n');
    expect(window.showWarningMessage).toHaveBeenCalledWith('Extracted to "a". The server reported: left out "sub/a pipe": it is a device, pipe or socket');
    expect(work()).toEqual(['a']);
  });

  it('other users get them as before', async () => {
    root(1000);
    tarMaking('mkfifo pipe');
    await extractHere(row('a.tar'));
    expect(inShell('[ -p work/a/pipe ] && echo yes')).toBe('yes\n');
    expect(window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('.zip: pipes and devices are left out, and that is said', async () => {
    inShell('cd work; mkdir "a folder"; mkfifo "a folder/a pipe" ./-p; echo 1 > "("; echo 1 > "!"');
    await zipping('a folder', '-p', '(', '!');
    expect(work()).toContain('work.zip');
    expect(window.showWarningMessage).toHaveBeenCalledWith('"work.zip" was made. The server reported: left out "a folder/a pipe": it is a device, pipe or socket; left out "-p": it is a device, pipe or socket');
  });

  it('.zip: nothing is reported for files, folders and links, also dead ones', async () => {
    inShell('cd work; mkdir -p "it\'s/deep"; echo 1 > "it\'s/deep/f"; ln -s /nowhere "it\'s/dead" || true');
    await zipping("it's");
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(work()).toEqual(["it's", "it's.zip"]);
  });

  it('.zip: a file that is deleted while the folder is looked through is no error', async () => {
    program('find', 'echo "find: ./a/gone: No such file or directory" >&2; exit 1');
    inShell('mkdir work/a');
    await zipping('a');
    expect(work()).toEqual(['a', 'a.zip']);
  });

  it('.zip: a folder that cannot be read stops the job and is named', async () => {
    program('find', 'echo "find: ./a/shut: Permission denied" >&2; exit 1');
    inShell('mkdir work/a');
    await expect(zipping('a')).rejects.toThrow('find: ./a/shut: Permission denied');
    expect(work()).toEqual(['a']);
  });

  it.each([
    ['a pipe that cannot be deleted', 'rm', 'case "$*" in *pipe*) exit 1;; esac; PATH=/usr/bin:/bin exec rm "$@"', 'mkfifo pipe'],
    ['a search that fails', 'find', 'case "$*" in *"-type f"*) exit 1;; esac; PATH=/usr/bin:/bin exec find "$@"', 'echo 1 > file'],
  ])('as root, %s is an error, and nothing gets its name', async (_what, name, body, content) => {
    root();
    program(name, body);
    tarMaking(content);
    await expect(extractHere(row('a.tar'))).rejects.toThrow('the extracted files could not be checked, so they were deleted');
    expect(fs.existsSync(path.join(dir, 'work', 'a'))).toBe(false);
  });
});

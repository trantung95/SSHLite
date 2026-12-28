import * as zlib from 'zlib';
import type { IConnection } from '../types';
import {
  fromWindowsPath, normalizeTypedPath, powerShellCommand, quoteForPowerShell, runPowerShell, toWindowsPath,
  windowsNameProblem, windowsPathProblem, withoutProgress, withServerCase,
} from './windowsServer';

const windows = { id: 'w', host: { name: 'win' }, isWindowsServer: true } as unknown as IConnection;
const unix = { id: 'u', host: { name: 'unix' } } as unknown as IConnection;

/** The script inside a command line, as PowerShell unpacks it. */
function scriptOf(command: string): string {
  const loader = Buffer.from(command.split(' ').pop()!, 'base64').toString('utf16le');
  const packed = /FromBase64String\('([^']+)'\)/.exec(loader);
  return packed ? zlib.gunzipSync(Buffer.from(packed[1], 'base64')).toString('utf8') : loader;
}

describe('windowsServer', () => {
  it.each([
    ['/C:/Users/me', 'C:\\Users\\me'],
    ['/C:', 'C:\\'],
    ['//server/share/x', '\\\\server\\share\\x'],
  ])('converts %s to %s and back', (remote, local) => {
    expect(toWindowsPath(remote)).toBe(local);
    expect(fromWindowsPath(local)).toBe(remote);
  });

  it.each([
    ['C:\\Users\\me', '/C:/Users/me'],
    ['c:/Users//me/', '/C:/Users/me'],
    ['"C:\\Program Files\\x"', '/C:/Program Files/x'],
    [' /d:/data ', '/D:/data'],
    ['C:\\', '/C:'],
    ['/', '/'],
    ['~', '~'],
    ['\\\\server\\share', '//server/share'],
  ])('takes the typed path %s as %s, and leaves it alone for a Unix server', (typed, expected) => {
    expect(normalizeTypedPath(windows, typed)).toBe(expected);
    expect(normalizeTypedPath(unix, typed)).toBe(typed);
  });

  it('asks a Windows server only, and only for a full path, how the names of a typed path are written', async () => {
    const execWithExitCode = jest.fn(async () => ({ stdout: 'SSHLITE_OUTPUT_START\nC:\\Users\\Me', stderr: '', code: 0 }));
    const server = { ...windows, execWithExitCode } as any;
    await expect(withServerCase(server, '/C:/users/me')).resolves.toBe('/C:/Users/Me');
    execWithExitCode.mockClear();
    for (const path of ['/', '/C:', '~', '/C:/a*']) { await expect(withServerCase(server, path)).resolves.toBe(path); }
    await expect(withServerCase({ ...unix, execWithExitCode } as any, '/C:/users')).resolves.toBe('/C:/users');
    expect(execWithExitCode).not.toHaveBeenCalled();
    execWithExitCode.mockRejectedValue(new Error('no more channels') as never);
    await expect(withServerCase(server, '/C:/users/me')).resolves.toBe('/C:/users/me');
  });

  it.each(['a:b', 'a?', 'x\ty', 'a\\b', 'end.', 'end ', 'NUL', 'com1.txt', 'LPT³', 'con'])('knows that Windows cannot store %j', (name) => {
    expect(windowsNameProblem(name)).toMatch(/^Windows /);
  });

  it.each(['a.txt', '.hidden', "it's & $x %y% ^`.txt", 'console', 'com10', 'é 日本', ' lead'])('lets %j pass', (name) => {
    expect(windowsNameProblem(name)).toBeUndefined();
  });

  it('puts values into a script as literals, and nothing readable into the command line', () => {
    const command = powerShellCommand('$out.Write($name)', { name: "it's ’ $(x)", on: true, count: 3, list: ["a'b", 'c'] });
    expect(command).toMatch(/^powershell\.exe [-\w ]+ -EncodedCommand [\w+/=]+$/);
    const script = scriptOf(command);
    expect(script).toContain("$name='it''s ’’ $(x)'\n$on=$true\n$count=3\n$list=@('a''b','c')\n");
    expect(quoteForPowerShell('')).toBe("''");
  });

  it('packs a script only when it is too long for a command otherwise', () => {
    const inside = (script: string) => Buffer.from(powerShellCommand(script).split(' ').pop()!, 'base64').toString('utf16le');
    expect(inside('$out.Write(1)')).toContain('$out.Write(1)');
    const long = '$out.Write(1);'.repeat(500);
    expect(inside(long)).toContain('GZipStream');
    expect(scriptOf(powerShellCommand(long))).toContain(long);
  });

  it('removes the progress messages of PowerShell from error output only', () => {
    expect(withoutProgress('#< CLIXML\r\n<Objs Version="1.1"><Obj>x</Obj></Objs>\r\nreal error')).toBe('real error');
    expect(withoutProgress('<Objs are fine')).toBe('<Objs are fine');
  });

  it('tells an empty result, a failed script and a server without PowerShell apart', async () => {
    const answer = (stdout: string, stderr: string, code: number): any => ({ ...windows, execWithExitCode: async () => ({ stdout, stderr, code }) });
    await expect(runPowerShell(answer('SSHLITE_OUTPUT_START\n', '', 0), 'x')).resolves.toBe('');
    await expect(runPowerShell(answer('banner\r\nSSHLITE_OUTPUT_START\nresult', '', 0), 'x')).resolves.toBe('result');
    await expect(runPowerShell(answer('SSHLITE_OUTPUT_START\npart', 'Access denied\r\n', 1), 'x')).rejects.toThrow('Access denied');
    await expect(runPowerShell(answer('SSHLITE_OUTPUT_START\n', '', 5), 'x')).rejects.toThrow('exit code 5');
    await expect(runPowerShell(answer('', 'not recognized', 1), 'x')).rejects.toThrow('win did not run the PowerShell command. not recognized');
  });
});

describe('windowsPathProblem', () => {
  it.each(['/', '/C:', '/C:/', '/C:/Users/me/a.txt', '//server/share/a', '~', '.', '/C:/a/..'])('allows %s', (p) => {
    expect(windowsPathProblem(p)).toBeUndefined();
  });
  it.each(['/C:/a/end.', '/C:/end./a', '/C:/a:b/c', '/C:/x/NUL', '/C:/a ', '/D:/q?'])('names the part that is not possible in %s', (p) => {
    expect(windowsPathProblem(p)).toMatch(/^Windows .* \(.+\)$/);
  });
});

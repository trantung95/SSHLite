import { filesWithMoreThanAMode } from './moreThanMode';

/** The script and its values go over the input of a short command. */
function windows(answer: { stdout?: string; stderr?: string; code?: number } | Error) {
  const execWithExitCode = jest.fn(async (_command: string, _stop?: AbortSignal, _input?: string) => {
    if (answer instanceof Error) { throw answer; }
    return { stdout: '', stderr: '', code: 0, ...answer };
  });
  const connection = { id: 'w', host: { name: 'W' }, isWindowsServer: true, exec: jest.fn(), execWithExitCode };
  return { connection: connection as any, execWithExitCode };
}
const files = ['/C:/a', "/C:/it's", '/C:/c'];

describe('files on a Windows server that a new file must not replace', () => {
  it('asks with one PowerShell command, however many names there are', async () => {
    const { connection, execWithExitCode } = windows({ stdout: 'SSHLITE_OUTPUT_START\n1\n2\nend\n' });
    const many = [...files, ...Array.from({ length: 5000 }, (_, i) => `/C:/some folder/${i}`)];
    expect([...await filesWithMoreThanAMode(connection, many)]).toEqual(["/C:/it's", '/C:/c']);
    expect(execWithExitCode).toHaveBeenCalledTimes(1);
    const [command, , input] = execWithExitCode.mock.calls[0];
    expect(command).toMatch(/^powershell\.exe [-\w ]+ -EncodedCommand [\w+/=]{1,8000}$/);
    expect(input).toMatch(/^[\w+/=]+\n$/);
    expect(Buffer.from(input!, 'base64').toString()).toMatch(/^\$files=@\('C:\\a','C:\\it''s','C:\\c','C:\\some folder\\0',/);
    expect(connection.exec).not.toHaveBeenCalled();
  });

  it.each([
    ['an answer that ends too early', { stdout: 'SSHLITE_OUTPUT_START\n1\n' }],
    ['no PowerShell', { stderr: "'powershell.exe' is not recognized", code: 1 }],
    ['a lost connection', new Error('Connection lost')],
  ])('%s: none are named, and the upload goes on', async (_what, answer) => {
    expect((await filesWithMoreThanAMode(windows(answer).connection, files)).size).toBe(0);
  });
});

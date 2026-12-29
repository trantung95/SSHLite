/**
 * VirtualDocProviders tests
 *
 * Covers:
 *  - buildUri constructs correct scheme/authority/path
 *  - RemoteEnvDocumentProvider: returns env output, handles missing connection, handles exec error
 *  - RemoteCronDocumentProvider: reads and saves the crontab, never on top of a failed read,
 *    asks before overwriting a newer one, keeps the text when the server refuses it
 *  - refresh() fires onDidChange
 *  - dispose() cleans up
 */

var mockGetConnection = jest.fn();

jest.mock('../connection/ConnectionManager', () => ({
  ConnectionManager: {
    getInstance: jest.fn().mockImplementation(() => ({
      getConnection: mockGetConnection,
    })),
  },
}));

import * as vscode from 'vscode';
import {
  buildUri,
  RemoteEnvDocumentProvider,
  RemoteCronDocumentProvider,
  ENV_SCHEME,
  CRON_SCHEME,
} from './VirtualDocProviders';
import { buildHostId } from '../utils/hostId';

/** Ids of servers: reached directly, by an IPv6 address, and by each kind of route. */
const IDS = [
  { host: '10.0.0.5', port: 22, username: 'user' },
  { host: 'fe80::1%eth0', port: 2222, username: 'me@corp' },
  { host: '10.0.0.5', port: 22, username: 'Joe', proxyJump: 'my bastion,me@[::1]:23' },
  { host: '10.0.0.5', port: 22, username: 'user', proxyUrl: 'socks5://me@127.0.0.1:1080' },
  { host: '::1', port: 22, username: '100%', proxyCommand: 'nc %h %p' },
].map(buildHostId);

function makeConn(exec: jest.Mock) {
  return { host: { name: 'dev-box' }, exec };
}

describe('buildUri', () => {
  it('uses the supplied scheme and encodes connId in authority', () => {
    const uri = buildUri(ENV_SCHEME, 'my conn:22:user', '/env.txt');
    expect(uri.scheme).toBe(ENV_SCHEME);
    expect(decodeURIComponent(uri.authority)).toBe('my conn:22:user');
  });

  it.each(IDS)('leads back to the server %s, for the environment and the crontab', async (id) => {
    const exec = jest.fn().mockResolvedValue('A=1\n');
    mockGetConnection.mockReset().mockImplementation((asked: string) => (asked === id ? makeConn(exec) : undefined));
    const env = new RemoteEnvDocumentProvider();
    const cron = new RemoteCronDocumentProvider();
    expect(await env.provideTextDocumentContent(buildUri(ENV_SCHEME, id, 'env.txt'))).toContain('A=1');
    await cron.load(buildUri(CRON_SCHEME, id, 'crontab.cron')).catch((e: Error) => expect(e.message).not.toMatch(/not active/i));
    expect(mockGetConnection.mock.calls.map(([asked]) => asked)).toEqual([id, id]);
    env.dispose();
    cron.dispose();
  });

  it('prepends / when path does not start with /', () => {
    const uri = buildUri(ENV_SCHEME, 'c1', 'env.txt');
    expect(uri.path).toBe('/env.txt');
  });

  it('does not double-slash when path already starts with /', () => {
    const uri = buildUri(CRON_SCHEME, 'c1', '/crontab.cron');
    expect(uri.path).toBe('/crontab.cron');
  });
});

describe('RemoteEnvDocumentProvider', () => {
  let provider: RemoteEnvDocumentProvider;

  beforeEach(() => {
    mockGetConnection.mockReset();
    provider = new RemoteEnvDocumentProvider();
  });

  afterEach(() => {
    provider.dispose();
  });

  it('returns sorted env output with header when connection is active', async () => {
    const exec = jest.fn().mockResolvedValue('HOME=/home/u\nPATH=/usr/bin\n');
    mockGetConnection.mockReturnValue(makeConn(exec));
    const uri = buildUri(ENV_SCHEME, 'c1', '/env.txt');

    const content = await provider.provideTextDocumentContent(uri);

    expect(content).toContain('dev-box');
    expect(content).toContain('HOME=/home/u');
  });

  it('keeps a value with line breaks with its variable when sorting', async () => {
    const uri = buildUri(ENV_SCHEME, 'c1', '/env.txt');
    for (const raw of ['Z=1\nFN=() {\n echo hi\n}\nA=2\n', 'Z=1\0FN=() {\n echo hi\n}\0A=2\0']) {
      mockGetConnection.mockReturnValue(makeConn(jest.fn().mockResolvedValue('Welcome!\nSSHLITE_OUTPUT_START\n' + raw)));
      const content = await provider.provideTextDocumentContent(uri);
      expect(content.endsWith('\n\nA=2\nFN=() {\n echo hi\n}\nZ=1\n')).toBe(true);
    }
  });

  it('returns fallback message when connection is not found', async () => {
    mockGetConnection.mockReturnValue(undefined);
    const uri = buildUri(ENV_SCHEME, 'missing', '/env.txt');

    const content = await provider.provideTextDocumentContent(uri);

    expect(content).toContain('Connection not active');
  });

  it('returns error message when exec throws', async () => {
    const exec = jest.fn().mockRejectedValue(new Error('Permission denied'));
    mockGetConnection.mockReturnValue(makeConn(exec));
    const uri = buildUri(ENV_SCHEME, 'c1', '/env.txt');

    const content = await provider.provideTextDocumentContent(uri);

    expect(content).toContain('Permission denied');
  });

  it('fires onDidChange when refresh() is called', () => {
    const listener = jest.fn();
    provider.onDidChange(listener);
    const uri = buildUri(ENV_SCHEME, 'c1', '/env.txt');

    provider.refresh(uri);

    expect(listener).toHaveBeenCalledWith(uri);
  });
});

describe('RemoteCronDocumentProvider', () => {
  const uri = buildUri(CRON_SCHEME, 'c1', '/crontab.cron');
  let provider: RemoteCronDocumentProvider;
  let server: { crontab: string | undefined; readError?: string; install: { stdout?: string; stderr: string; code: number } | undefined };
  let uploads: { path: string; text: string }[];
  let installs: string[];

  beforeEach(() => {
    jest.clearAllMocks();
    provider = new RemoteCronDocumentProvider();
    server = { crontab: '0 1 * * * /old\n', install: undefined };
    uploads = [];
    installs = [];
    mockGetConnection.mockReset().mockReturnValue({
      id: 'c1',
      host: { name: 'dev-box', username: 'u' },
      exec: jest.fn(async (cmd: string) => (cmd.includes('mktemp') ? 'SSHLITE_TEMP:/tmp/sshlite-cron-abc\n' : '')),
      writeFile: jest.fn(async (p: string, b: Buffer) => { uploads.push({ path: p, text: b.toString('utf8') }); }),
      execWithExitCode: jest.fn(async (cmd: string) => {
        if (cmd.includes('crontab -l')) {
          const start = 'Welcome!\nSSHLITE_OUTPUT_START\n';
          if (server.readError) { return { stdout: start, stderr: server.readError, code: 1 }; }
          return server.crontab === undefined
            ? { stdout: start, stderr: 'no crontab for u\n', code: 1 }
            : { stdout: start + server.crontab, stderr: '', code: 0 };
        }
        installs.push(cmd);
        if (server.install) { return { stdout: '', ...server.install }; }
        server.crontab = uploads[uploads.length - 1].text;
        return { stdout: 'SSHLITE_CRONTAB_INSTALLED\n', stderr: '', code: 0 };
      }),
    });
  });

  afterEach(() => provider.dispose());

  const open = async (): Promise<string> => {
    await provider.load(uri);
    return Buffer.from(await provider.readFile(uri)).toString('utf8');
  };
  const MANUAL = 1; // vscode.TextDocumentSaveReason; 2 is AfterDelay, 3 is FocusOut
  /** VS Code announces a save with its reason, then writes the file. */
  const save = (text: string, reason = MANUAL): Promise<void> => {
    provider.willSave({ document: { uri }, reason } as vscode.TextDocumentWillSaveEvent);
    return provider.writeFile(uri, Buffer.from(text, 'utf8'));
  };

  it('opens the crontab without what a noisy login prints', async () => {
    expect(await open()).toBe('0 1 * * * /old\n');
  });

  it.each([
    'no crontab for u',
    "crontab: can't open 'u': No such file or directory",
  ])('opens an empty tab for an account without a crontab (%s)', async (message) => {
    server.readError = message;
    expect(await open()).toBe('');
  });

  it.each([
    'You (u) are not allowed to use this program (crontab)',
    'sh: crontab: not found',
    'crontab: must be suid to work properly',
    '',
  ])('refuses to open when reading fails (%s)', async (message) => {
    server.readError = message || ' ';
    await expect(provider.load(uri)).rejects.toThrow(/Could not read the crontab of u@dev-box/);
  });

  it('refuses to open a crontab that is not UTF-8, saving would change its bytes', async () => {
    server.crontab = '# caf\uFFFD\n';
    await expect(provider.load(uri)).rejects.toThrow(/not UTF-8/);
  });

  it('saves the text with Windows line endings converted', async () => {
    await open();
    await save('0 2 * * * /new\r\n');
    expect(server.crontab).toBe('0 2 * * * /new\n');
    expect(uploads[0].path).toBe('/tmp/sshlite-cron-abc/crontab');
    expect(installs[0]).toContain('rm -rf /tmp/sshlite-cron-abc');
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['after a delay', 2],
    ['when the tab loses focus', 3],
  ])('Auto Save %s sends nothing to the server and keeps the tab unsaved', async (_name, reason) => {
    await open();
    const connection = mockGetConnection();
    connection.execWithExitCode.mockClear();
    await expect(save('* * * * * rm -rf /srv/app', reason)).rejects.toThrow(/crontab of u@dev-box was not changed.*Auto Save.*Save the file yourself/);
    expect(connection.execWithExitCode).not.toHaveBeenCalled();
    expect(uploads).toHaveLength(0);
    // Saved by hand, the same text is installed
    await save('* * * * * rm -rf /srv/app/cache\n');
    expect(server.crontab).toBe('* * * * * rm -rf /srv/app/cache\n');
  });

  it('one save by hand does not allow a later write that was not announced', async () => {
    await open();
    provider.willSave({ document: { uri: buildUri(CRON_SCHEME, 'c2', '/crontab.cron') }, reason: MANUAL } as vscode.TextDocumentWillSaveEvent);
    await expect(provider.writeFile(uri, Buffer.from('other tab\n'))).rejects.toThrow(/was not changed/);
    await save('a\n');
    await expect(provider.writeFile(uri, Buffer.from('b\n'))).rejects.toThrow(/was not changed/);
    expect(server.crontab).toBe('a\n');
  });

  it('can be saved twice in a row, and the time moves forward', async () => {
    await open();
    const before = await provider.stat(uri);
    await save('a\n');
    await save('b\n');
    expect(server.crontab).toBe('b\n');
    expect((await provider.stat(uri)).mtime).toBeGreaterThan(before.mtime);
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('asks before overwriting a crontab changed on the server, cancel keeps the server version', async () => {
    await open();
    server.crontab = '0 3 * * * /colleague\n';
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce(undefined);
    await expect(save('mine\n')).rejects.toThrow(/was not changed/);
    expect(server.crontab).toBe('0 3 * * * /colleague\n');

    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Overwrite');
    await save('mine\n');
    expect(server.crontab).toBe('mine\n');
  });

  it('asks before overwriting when the tab was restored and never read in this session', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce(undefined);
    await expect(save('mine\n')).rejects.toThrow(/was not changed/);
    expect(server.crontab).toBe('0 1 * * * /old\n');
  });

  it('does not save when the current crontab cannot be read', async () => {
    await open();
    server.readError = 'not allowed';
    await expect(save('mine\n')).rejects.toThrow(/not allowed/);
    expect(installs).toHaveLength(0);
  });

  it('shows the message of cron, without the temporary name, when it rejects the text', async () => {
    await open();
    server.install = { stdout: 'SSHLITE_CRONTAB_REFUSED\n', stderr: '"/tmp/sshlite-cron-abc/crontab":1: bad minute\nerrors in crontab file, can\'t install.\n', code: 0 };
    await expect(save('xx\n')).rejects.toThrow(/"crontab":1: bad minute/);
    expect(server.crontab).toBe('0 1 * * * /old\n');
  });

  it.each([[255, ''], [255, 'Connection lost to dev-box'], [0, '']])('reports a connection lost while saving as not saved (exit code %s "%s")', async (code, stderr) => {
    await open();
    server.install = { stderr, code };
    await expect(save('mine\n')).rejects.toThrow(/was not saved.*save again/);
  });

  it('reloads an open tab when the server has a newer crontab', async () => {
    await open();
    const changed = jest.fn();
    provider.onDidChangeFile(changed);
    await provider.load(uri);
    expect(changed).not.toHaveBeenCalled();
    server.crontab = 'newer\n';
    expect(await open()).toBe('newer\n');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('fails when the connection is not active', async () => {
    mockGetConnection.mockReturnValue(undefined);
    await expect(provider.load(uri)).rejects.toThrow(/not active/);
    await expect(save('x\n')).rejects.toThrow(/not active/);
  });
});

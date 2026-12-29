/**
 * SSHConnection tests - tests the ACTUAL SSHConnection class
 *
 * Tests real class methods via instance creation with mocked ssh2/vscode:
 * - Connection ID generation (constructor)
 * - formatPermissions (private, accessed via (instance as any))
 * - parseOwnerGroup (private, accessed via (instance as any))
 * - mapFileList (private, accessed via (instance as any))
 * - writeFile timeout pattern (actual method with mocked SFTP)
 * - Command injection prevention (readFileLastLines, readFileFirstLines, searchFiles)
 * - Connection state management
 */

import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { ConnectionState, SFTPError, ConnectionError } from '../types';
import { createMockHostConfig } from '../__mocks__/testHelpers';

// Mock ssh2 Client to prevent real SSH connections
jest.mock('ssh2', () => ({
  Client: jest.fn().mockImplementation(() => ({
    on: jest.fn().mockReturnThis(),
    connect: jest.fn(),
    end: jest.fn(),
    destroy: jest.fn(),
  })),
}));

// Mock CredentialService
jest.mock('../services/CredentialService', () => ({
  CredentialService: {
    getInstance: jest.fn().mockReturnValue({
      getCredentialPassword: jest.fn().mockResolvedValue(undefined),
      listCredentials: jest.fn().mockReturnValue([]),
    }),
  },
}));

import { SSHConnection } from './SSHConnection';

/** The sh script inside the `sh -c '...'` that search commands are sent as (see shCommand). */
function scriptOf(cmd: string): string {
  const m = /^sh -c '([\s\S]*)'$/.exec(cmd);
  return m ? m[1].replace(/'\\(['\\])'/g, '$1') : cmd;
}

/** What the server sends for a command that prints a marker line before its own output. */
function markedOutput(script: string, output: string): string {
  return (script.startsWith('echo SSHLITE_OUTPUT_START; ') ? 'SSHLITE_OUTPUT_START\n' : '') + output;
}

describe('SSHConnection - Actual Class', () => {
  let connection: SSHConnection;

  beforeEach(() => {
    const host = createMockHostConfig({
      host: '10.0.0.1',
      port: 22,
      username: 'testuser',
    });
    connection = new SSHConnection(host);
  });

  afterEach(() => {
    // Reset _client to null before dispose to avoid calling .end() on mock objects
    (connection as any)._client = null;
    connection.dispose();
  });

  describe('shell (interactive PTY)', () => {
    it('calls ssh2 client.shell() bare (no pty/options) when invoked with no args — backward-compat', async () => {
      const stream = { id: 'stream' };
      const shellSpy = jest.fn((...args: any[]) => {
        const cb = args[args.length - 1];
        cb(null, stream);
      });
      (connection as any)._client = { shell: shellSpy, end: jest.fn(), destroy: jest.fn() };
      (connection as any).state = ConnectionState.Connected;

      const result = await connection.shell();

      expect(result).toBe(stream);
      // Bare form preserves ssh2's default PTY (term=vt100): only a callback is passed.
      expect(shellSpy).toHaveBeenCalledTimes(1);
      expect(shellSpy.mock.calls[0]).toHaveLength(1);
      expect(typeof shellSpy.mock.calls[0][0]).toBe('function');
    });

    it('forwards pty options (term) and shell options (env) to ssh2 client.shell()', async () => {
      const stream = { id: 'stream' };
      const shellSpy = jest.fn((...args: any[]) => {
        const cb = args[args.length - 1];
        cb(null, stream);
      });
      (connection as any)._client = { shell: shellSpy, end: jest.fn(), destroy: jest.fn() };
      (connection as any).state = ConnectionState.Connected;

      const pty = { term: 'xterm-256color' };
      const opts = { env: { LANG: 'en_US.UTF-8' } };
      const result = await connection.shell(pty, opts);

      expect(result).toBe(stream);
      expect(shellSpy.mock.calls[0][0]).toEqual(pty);
      expect(shellSpy.mock.calls[0][1]).toEqual(opts);
      expect(typeof shellSpy.mock.calls[0][2]).toBe('function');
    });

    it('rejects when not connected', async () => {
      (connection as any)._client = { shell: jest.fn() };
      (connection as any).state = ConnectionState.Disconnected;
      await expect(connection.shell()).rejects.toThrow('Not connected');
    });
  });

  describe('constructor & connection ID', () => {
    it('should generate ID as host:port:username', () => {
      expect(connection.id).toBe('10.0.0.1:22:testuser');
    });

    it('should use custom port in ID', () => {
      const host = createMockHostConfig({ host: 'example.com', port: 2222, username: 'deploy' });
      const conn = new SSHConnection(host);
      expect(conn.id).toBe('example.com:2222:deploy');
      conn.dispose();
    });

    it('should differentiate connections by username on same host', () => {
      const h1 = createMockHostConfig({ host: '10.0.0.1', port: 22, username: 'root' });
      const h2 = createMockHostConfig({ host: '10.0.0.1', port: 22, username: 'deploy' });
      const c1 = new SSHConnection(h1);
      const c2 = new SSHConnection(h2);

      expect(c1.id).not.toBe(c2.id);
      c1.dispose();
      c2.dispose();
    });

    it('should start in Disconnected state', () => {
      expect(connection.state).toBe(ConnectionState.Disconnected);
    });

    it('should store host config', () => {
      expect(connection.host.host).toBe('10.0.0.1');
      expect(connection.host.port).toBe(22);
      expect(connection.host.username).toBe('testuser');
    });
  });

  describe('formatPermissions (private method)', () => {
    const formatPermissions = (mode: number): string => {
      return (connection as any).formatPermissions(mode);
    };

    it('should format full permissions (777)', () => {
      expect(formatPermissions(0o100777)).toBe('rwxrwxrwx');
    });

    it('should format typical file permissions (644)', () => {
      expect(formatPermissions(0o100644)).toBe('rw-r--r--');
    });

    it('should format executable permissions (755)', () => {
      expect(formatPermissions(0o100755)).toBe('rwxr-xr-x');
    });

    it('should format directory permissions (755 with dir bit)', () => {
      expect(formatPermissions(0o040755)).toBe('rwxr-xr-x');
    });

    it('should format no permissions (000)', () => {
      expect(formatPermissions(0o100000)).toBe('---------');
    });

    it('should format read-only (444)', () => {
      expect(formatPermissions(0o100444)).toBe('r--r--r--');
    });

    it('should format write-only (222)', () => {
      expect(formatPermissions(0o100222)).toBe('-w--w--w-');
    });

    it('should format owner-only execute (700)', () => {
      expect(formatPermissions(0o100700)).toBe('rwx------');
    });
  });

  describe('parseOwnerGroup (private method)', () => {
    const parseOwnerGroup = (longname: string): { owner: string; group: string } => {
      return (connection as any).parseOwnerGroup(longname);
    };

    it('should parse standard ls -l output', () => {
      const result = parseOwnerGroup('-rw-r--r--  1 user group  1234 Jan 20 10:30 filename');
      expect(result.owner).toBe('user');
      expect(result.group).toBe('group');
    });

    it('should parse root-owned files', () => {
      const result = parseOwnerGroup('-rwxr-xr-x  1 root root  4096 Dec 25 00:00 bin');
      expect(result.owner).toBe('root');
      expect(result.group).toBe('root');
    });

    it('should handle multiple spaces in longname', () => {
      const result = parseOwnerGroup('-rw-r--r--    1   deploy   www-data   2048 Feb 14 12:00 index.html');
      expect(result.owner).toBe('deploy');
      expect(result.group).toBe('www-data');
    });

    it('should return unknown for malformed longname', () => {
      const result = parseOwnerGroup('short');
      expect(result.owner).toBe('unknown');
      expect(result.group).toBe('unknown');
    });

    it('should return unknown for empty string', () => {
      const result = parseOwnerGroup('');
      expect(result.owner).toBe('unknown');
      expect(result.group).toBe('unknown');
    });
  });

  describe('mapFileList (private method)', () => {
    const mapFileList = (
      list: Array<{ filename: string; longname: string; attrs: { size: number; mtime: number; atime: number; mode: number } }>,
      basePath: string
    ) => {
      return (connection as any).mapFileList(list, basePath);
    };

    const makeEntry = (filename: string, isDir = false, size = 1024) => ({
      filename,
      longname: `-rw-r--r-- 1 user group ${size} Jan 01 00:00 ${filename}`,
      attrs: {
        size,
        mtime: 1700000000,
        atime: 1700000000,
        mode: isDir ? 0o40755 : 0o100644,
      },
    });

    it('should filter out . and .. entries', () => {
      const list = [makeEntry('.'), makeEntry('..'), makeEntry('file.ts')];
      const result = mapFileList(list, '/home');
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('file.ts');
    });

    it('should build correct paths with standard basePath', () => {
      const list = [makeEntry('app.ts')];
      const result = mapFileList(list, '/home/user');
      expect(result[0].path).toBe('/home/user/app.ts');
    });

    it('should build correct paths with root basePath', () => {
      const list = [makeEntry('etc')];
      const result = mapFileList(list, '/');
      expect(result[0].path).toBe('/etc');
    });

    it('should build correct paths with dot basePath (home)', () => {
      const list = [makeEntry('Documents')];
      const result = mapFileList(list, '.');
      expect(result[0].path).toBe('Documents');
    });

    it('should detect directories from mode bits', () => {
      const list = [makeEntry('folder', true), makeEntry('file.txt', false)];
      const result = mapFileList(list, '/home');
      expect(result[0].isDirectory).toBe(true);
      expect(result[0].name).toBe('folder');
      expect(result[1].isDirectory).toBe(false);
    });

    it('should sort directories before files', () => {
      const list = [
        makeEntry('zebra.txt', false),
        makeEntry('alpha', true),
        makeEntry('beta.txt', false),
      ];
      const result = mapFileList(list, '/home');
      expect(result[0].name).toBe('alpha');
      expect(result[1].name).toBe('beta.txt');
      expect(result[2].name).toBe('zebra.txt');
    });

    it('should sort alphabetically within same type', () => {
      const list = [makeEntry('c.txt'), makeEntry('a.txt'), makeEntry('b.txt')];
      const result = mapFileList(list, '/home');
      expect(result.map((f: any) => f.name)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    });

    it('should convert mtime seconds to milliseconds', () => {
      const list = [makeEntry('file.ts')];
      const result = mapFileList(list, '/home');
      expect(result[0].modifiedTime).toBe(1700000000 * 1000);
    });

    it('should include connectionId from the instance', () => {
      const list = [makeEntry('file.ts')];
      const result = mapFileList(list, '/home');
      expect(result[0].connectionId).toBe(connection.id);
    });

    it('should parse owner and group from longname', () => {
      const list = [{
        filename: 'file.ts',
        longname: '-rw-r--r-- 1 deploy www-data 1024 Jan 01 00:00 file.ts',
        attrs: { size: 1024, mtime: 1700000000, atime: 1700000000, mode: 0o100644 },
      }];
      const result = mapFileList(list, '/home');
      expect(result[0].owner).toBe('deploy');
      expect(result[0].group).toBe('www-data');
    });

    it('should include permissions string in result', () => {
      const list = [makeEntry('file.ts')];
      const result = mapFileList(list, '/home');
      expect(result[0].permissions).toBe('rw-r--r--');
    });
  });

  describe('mapFileList: what kind of entry it is', () => {
    const kinds: Array<[string, number, boolean, boolean | undefined]> = [
      ['folder', 0o040755, true, undefined], ['sticky folder', 0o041777, true, undefined],
      ['file', 0o100644, false, undefined], ['link', 0o120777, false, undefined],
      ['socket', 0o140777, false, true], ['block device', 0o060660, false, true],
      ['character device', 0o020666, false, true], ['pipe', 0o010644, false, true],
    ];
    it.each(kinds)('%s', (name, mode, isDirectory, isSpecial) => {
      const [entry] = (connection as any).mapFileList([{ filename: name, longname: '', attrs: { size: 0, mtime: 1, atime: 1, mode } }], '/x');
      expect([entry.isDirectory, entry.isSpecial]).toEqual([isDirectory, isSpecial]);
    });
  });

  describe('a device, pipe or socket is refused before it is opened', () => {
    const stats = (mode: number) => ({ mode, size: 0, mtime: 1, atime: 1, isDirectory: () => false });
    const sftp = { stat: jest.fn(), createReadStream: jest.fn() };
    let exec: jest.SpyInstance;
    beforeEach(() => {
      sftp.createReadStream.mockReset();
      (connection as any).getSFTP = async () => sftp;
      (connection as any)._client = {};
      connection.state = ConnectionState.Connected;
      exec = jest.spyOn(connection, 'exec').mockResolvedValue('text');
    });

    const reads: Array<[string, () => Promise<unknown>]> = [
      ['readFile', () => connection.readFile('/x/zero')],
      ['readFileChunked', () => connection.readFileChunked('/x/zero', () => undefined)],
      ['readFileFirstLines', () => connection.readFileFirstLines('/x/zero', 5)],
      ['readFileLastLines', () => connection.readFileLastLines('/x/zero', 5)],
    ];
    it.each(reads)('%s', async (_name, read) => {
      sftp.stat.mockImplementation((_path: string, done: any) => done(undefined, stats(0o020666)));
      await expect(read()).rejects.toThrow('/x/zero is a device, pipe or socket');
      expect(sftp.createReadStream).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    });

    it('a file that cannot be described is still read, so that the read names the problem', async () => {
      sftp.stat.mockImplementation((_path: string, done: any) => done(new Error('Permission denied')));
      await expect(connection.readFileFirstLines('/x/file', 5)).resolves.toBe('text');
    });
  });

  describe('chaos readFile counters (backgroundIdle invariant)', () => {
    it('counts readFile / readFileChunked / readFileTail per connection AND globally', async () => {
      const other = new SSHConnection(createMockHostConfig({ host: '10.0.0.2', port: 2299, username: 'testuser' }));
      const globalBefore = SSHConnection.chaosReadFileCount;
      // Disconnected: every call rejects, but the counters bump on entry.
      await connection.readFile('/a').catch(() => undefined);
      await connection.readFileChunked('/a', () => undefined).catch(() => undefined);
      await connection.readFileTail('/a', 0).catch(() => undefined);

      expect(connection.chaosReadFileCount).toBe(3);
      expect(other.chaosReadFileCount).toBe(0);
      expect(SSHConnection.chaosReadFileCount - globalBefore).toBe(3);
      other.dispose();
    });
  });

  describe('deleteFile uses lstat (symlinks are unlinked, never rmdir-ed)', () => {
    let mockSftp: any;
    beforeEach(() => {
      mockSftp = {
        stat: jest.fn((_p: string, cb: any) => cb(null, { isDirectory: () => true })), // link -> dir
        lstat: jest.fn(),
        unlink: jest.fn((_p: string, cb: any) => cb(null)),
        rmdir: jest.fn((_p: string, cb: any) => cb(null)),
      };
      (connection as any)._sftp = mockSftp;
      (connection as any).state = ConnectionState.Connected;
      (connection as any)._client = {};
    });

    it('unlinks a symlink that points to a directory', async () => {
      mockSftp.lstat.mockImplementation((_p: string, cb: any) => cb(null, { isDirectory: () => false }));
      await connection.deleteFile('/w/link-to-dir');
      expect(mockSftp.unlink).toHaveBeenCalledWith('/w/link-to-dir', expect.any(Function));
      expect(mockSftp.rmdir).not.toHaveBeenCalled();
    });

    it('unlinks a dangling symlink (stat would fail on it)', async () => {
      mockSftp.stat.mockImplementation((_p: string, cb: any) => cb(new Error('No such file')));
      mockSftp.lstat.mockImplementation((_p: string, cb: any) => cb(null, { isDirectory: () => false }));
      await expect(connection.deleteFile('/w/dangling')).resolves.toBeUndefined();
      expect(mockSftp.unlink).toHaveBeenCalled();
    });

    it('still rmdirs a real directory', async () => {
      mockSftp.lstat.mockImplementation((_p: string, cb: any) => cb(null, { isDirectory: () => true }));
      await connection.deleteFile('/w/dir');
      expect(mockSftp.rmdir).toHaveBeenCalledWith('/w/dir', expect.any(Function));
    });
  });

  describe('writeFile (actual method with mocked SFTP)', () => {
    let mockSftp: any;
    let written: Buffer | undefined;

    beforeEach(() => {
      jest.useFakeTimers();
      written = undefined;
      mockSftp = Object.assign(new EventEmitter(), {
        open: jest.fn((_path: string, _flags: string, _mode: number, cb: any) => cb(undefined, Buffer.from('h'))),
        write: jest.fn((_h: Buffer, data: Buffer, _off: number, _length: number, _at: number, cb: any) => { written = data; cb(); }),
        close: jest.fn((_h: Buffer, cb: any) => cb()),
      });
      // Inject mocked SFTP into the connection
      (connection as any)._sftp = mockSftp;
      (connection as any).state = ConnectionState.Connected;
      (connection as any)._client = {}; // Non-null client
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should resolve when SFTP write succeeds', async () => {
      const promise = connection.writeFile('/test.ts', Buffer.from('data'));
      await expect(promise).resolves.toBeUndefined();
    });

    it('should reject when SFTP write fails', async () => {
      mockSftp.open.mockImplementation((...args: any[]) => args[3](new Error('Permission denied')));

      await expect(
        connection.writeFile('/test.ts', Buffer.from('data'))
      ).rejects.toThrow('Failed to write file: Permission denied');
    });

    it('should reject with timeout when write takes too long', async () => {
      mockSftp.write.mockImplementation(() => undefined); // Never calls callback

      const promise = connection.writeFile('/test.ts', Buffer.from('data'));
      const failed = expect(promise).rejects.toThrow('Failed to write file: The server did not answer for 60 seconds');
      await jest.advanceTimersByTimeAsync(60_001);
      await failed;
    });

    it('should not double-settle when timeout fires after callback', async () => {
      const result = await connection.writeFile('/test.ts', Buffer.from('data'));
      expect(result).toBeUndefined();

      // Advance past timeout - should not cause issues
      jest.advanceTimersByTime(70_000);
    });

    it('should pass correct path and content to SFTP', async () => {
      const content = Buffer.from('hello world');
      await connection.writeFile('/home/user/file.ts', content);

      expect(mockSftp.open).toHaveBeenCalledWith('/home/user/file.ts', 'w', 0o666, expect.any(Function));
      expect(written).toEqual(content);
      expect(mockSftp.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('on a Windows server', () => {
    let sftp: any;
    const answer = (...errors: Array<string | undefined>) => {
      const fn = jest.fn();
      for (const message of errors) {
        fn.mockImplementationOnce((...args: any[]) => args[args.length - 1](message ? new Error(message) : undefined));
      }
      return fn;
    };
    const opens = (...errors: Array<string | undefined>) => {
      const fn = jest.fn();
      for (const message of errors) {
        fn.mockImplementationOnce((...args: any[]) => args[3](message ? new Error(message) : undefined, Buffer.from('h')));
      }
      return fn;
    };
    beforeEach(() => {
      sftp = new EventEmitter();
      Object.assign(connection as any, { _sftp: sftp, state: ConnectionState.Connected, _client: {}, _isWindowsServer: true });
    });

    it('runs a few searches at the same time and lets the others wait', async () => {
      let open = 0;
      let most = 0;
      jest.spyOn(connection as any, '_execChannel').mockImplementation(async () => {
        most = Math.max(most, ++open);
        const stream: any = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), signal: jest.fn(), close: jest.fn() });
        stream.end = () => setTimeout(() => { open--; stream.emit('data', Buffer.from('SSHLITE_OUTPUT_START\nS/C:/x\nE\n')); stream.emit('close', 0); }, 5);
        return stream;
      });
      const stopped = new AbortController();
      const all = Array.from({ length: 12 }, (_, i) => connection.searchFiles('/C:/x', 'a', i === 11 ? { signal: stopped.signal } : {}));
      stopped.abort();
      expect(await Promise.all(all)).toEqual(Array(12).fill([]));
      expect(most).toBe(4);
      expect((connection as any)._execChannel).toHaveBeenCalledTimes(11);
    });

    it('changes the case of a name through a third name', async () => {
      sftp.rename = answer(undefined, undefined);
      await connection.rename('/C:/A.txt', '/C:/a.txt');
      const [[from, between], [again, to]] = sftp.rename.mock.calls;
      expect([from, to]).toEqual(['/C:/A.txt', '/C:/a.txt']);
      expect(between).toMatch(/^\/C:\/a\.txt\.[0-9a-f]{8}$/);
      expect(again).toBe(between);
    });

    it('goes back to the old name when that fails, and names the file when even this fails', async () => {
      sftp.rename = answer(undefined, 'Failure', undefined);
      await expect(connection.rename('/C:/A.txt', '/C:/a.txt')).rejects.toThrow(/Failure$/);
      expect(sftp.rename.mock.calls[2].slice(0, 2)).toEqual([sftp.rename.mock.calls[0][1], '/C:/A.txt']);
      sftp.rename = answer(undefined, 'Failure', 'Failure');
      await expect(connection.rename('/C:/A.txt', '/C:/a.txt')).rejects.toThrow(/It is now named \/C:\/a\.txt\.[0-9a-f]{8}$/);
    });

    it('renames once when more than the case changes, and on a Unix server always', async () => {
      sftp.rename = answer(undefined);
      await connection.rename('/C:/A.txt', '/C:/b.txt');
      expect(sftp.rename).toHaveBeenCalledTimes(1);
      (connection as any)._isWindowsServer = false;
      sftp.rename = answer(undefined);
      await connection.rename('/A.txt', '/a.txt');
      expect(sftp.rename).toHaveBeenCalledTimes(1);
    });

    it('refuses names that Windows cannot store before anything is sent; a Unix server takes them', async () => {
      await expect(connection.writeFile('/C:/a:b', Buffer.from('x'))).rejects.toThrow('Windows does not allow : in a name (a:b)');
      await expect(connection.mkdir('/C:/NUL')).rejects.toThrow('Windows reserves the name NUL');
      await expect(connection.rename('/C:/a', '/C:/b.')).rejects.toThrow('end with a dot');
      (connection as any)._isWindowsServer = false;
      sftp.open = opens(undefined);
      sftp.write = sftp.close = answer(undefined, undefined);
      await expect(connection.writeFile('/tmp/a:b', Buffer.from('x'))).resolves.toBeUndefined();
    });

    it('writes a hidden file in place and cuts off the rest of the old text', async () => {
      sftp.open = opens('Permission denied', undefined);
      sftp.write = answer(undefined);
      sftp.fsetstat = answer(undefined);
      sftp.close = answer(undefined);
      await connection.writeFile('/C:/h.txt', Buffer.from('new'));
      expect(sftp.open.mock.calls.map((c: any[]) => c.slice(0, 2))).toEqual([['/C:/h.txt', 'w'], ['/C:/h.txt', 'r+']]);
      expect(sftp.write.mock.calls[0][1]).toEqual(Buffer.from('new'));
      expect(sftp.fsetstat.mock.calls[0][1]).toEqual({ size: 3 });
    });

    it('reports the first error when that is refused too, or when the rest cannot be cut off', async () => {
      sftp.open = opens('Permission denied', 'No such file');
      await expect(connection.writeFile('/C:/h.txt', Buffer.from('new'))).rejects.toThrow('Permission denied');
      sftp.open = opens('Permission denied', undefined);
      sftp.write = answer(undefined);
      sftp.close = answer(undefined);
      sftp.fsetstat = answer('Failure');
      await expect(connection.writeFile('/C:/h.txt', Buffer.from('new'))).rejects.toThrow('Failure');
      (connection as any)._isWindowsServer = false;
      sftp.open = opens('Permission denied');
      await expect(connection.writeFile('/h.txt', Buffer.from('new'))).rejects.toThrow('Permission denied');
      expect(sftp.open).toHaveBeenCalledTimes(1);
    });
  });

  describe('rename (actual method with mocked SFTP)', () => {
    let mockSftp: any;

    beforeEach(() => {
      mockSftp = {
        rename: jest.fn(),
      };
      (connection as any)._sftp = mockSftp;
      (connection as any).state = ConnectionState.Connected;
      (connection as any)._client = {};
    });

    it('should rename file successfully', async () => {
      mockSftp.rename.mockImplementation(
        (_oldPath: string, _newPath: string, cb: (err?: Error) => void) => cb()
      );

      await expect(connection.rename('/tmp/old.txt', '/tmp/new.txt')).resolves.toBeUndefined();
    });

    it('should reject when SFTP rename fails', async () => {
      mockSftp.rename.mockImplementation(
        (_oldPath: string, _newPath: string, cb: (err?: Error) => void) =>
          cb(new Error('No such file'))
      );

      await expect(
        connection.rename('/tmp/old.txt', '/tmp/new.txt')
      ).rejects.toThrow('No such file');
    });

    it('should pass correct old and new paths to SFTP', async () => {
      mockSftp.rename.mockImplementation(
        (_oldPath: string, _newPath: string, cb: (err?: Error) => void) => cb()
      );

      await connection.rename('/home/user/old-name.ts', '/home/user/new-name.ts');

      expect(mockSftp.rename).toHaveBeenCalledWith(
        '/home/user/old-name.ts',
        '/home/user/new-name.ts',
        expect.any(Function)
      );
    });

    it('should support move (different directory paths)', async () => {
      mockSftp.rename.mockImplementation(
        (_oldPath: string, _newPath: string, cb: (err?: Error) => void) => cb()
      );

      await connection.rename('/home/user/file.ts', '/home/user/subdir/file.ts');

      expect(mockSftp.rename).toHaveBeenCalledWith(
        '/home/user/file.ts',
        '/home/user/subdir/file.ts',
        expect.any(Function)
      );
    });

    it('should reject with SFTPError on permission denied', async () => {
      mockSftp.rename.mockImplementation(
        (_oldPath: string, _newPath: string, cb: (err?: Error) => void) =>
          cb(new Error('Permission denied'))
      );

      await expect(
        connection.rename('/root/secret.txt', '/tmp/secret.txt')
      ).rejects.toThrow('Permission denied');
    });
  });

  describe('command injection prevention', () => {
    let execSpy: jest.SpyInstance;

    beforeEach(() => {
      // Mock exec to capture the command string without running it
      (connection as any)._client = {}; // Non-null client
      (connection as any).state = ConnectionState.Connected;
      execSpy = jest.spyOn(connection, 'exec').mockResolvedValue('');
    });

    describe('readFileLastLines', () => {
      it('should escape single quotes in file path', async () => {
        await connection.readFileLastLines("/home/user/it's a file.log", 100);
        const cmd = execSpy.mock.calls[0][0];
        // The path should be wrapped in single quotes with escaped quotes
        expect(cmd).toContain("'\\''");
        expect(cmd).toContain('tail -n 100');
      });

      it('should prevent shell command injection via path', async () => {
        await connection.readFileLastLines("/tmp/file'; rm -rf /; echo '", 100);
        const cmd = execSpy.mock.calls[0][0];
        // The single-quote escaping wraps the path so bash treats the entire
        // argument as a literal string. Each ' becomes '\'' (end quote, escaped
        // literal quote, start new quote). The raw characters appear in the
        // command string but are safely inside single quotes.
        expect(cmd).toContain("'\\''");
        expect(cmd).toMatch(/^tail -n 100 '/);
      });

      it('should validate lineCount to prevent injection', async () => {
        // NaN should be sanitized
        await connection.readFileLastLines('/tmp/file.log', NaN);
        const cmd = execSpy.mock.calls[0][0];
        expect(cmd).toContain('tail -n 1'); // NaN -> default 1
      });

      it('should clamp lineCount to valid range', async () => {
        await connection.readFileLastLines('/tmp/file.log', -5);
        const cmd1 = execSpy.mock.calls[0][0];
        expect(cmd1).toContain('tail -n 1'); // Clamped to min 1

        execSpy.mockClear();

        await connection.readFileLastLines('/tmp/file.log', 999999);
        const cmd2 = execSpy.mock.calls[0][0];
        expect(cmd2).toContain('tail -n 100000'); // Clamped to max 100000
      });

      it('should throw ConnectionError when not connected', async () => {
        (connection as any).state = ConnectionState.Disconnected;
        (connection as any)._client = null;
        execSpy.mockRestore(); // Remove spy so real method runs

        await expect(
          connection.readFileLastLines('/tmp/file.log', 100)
        ).rejects.toThrow('Not connected');
      });
    });

    describe('readFileFirstLines', () => {
      it('should escape single quotes in file path', async () => {
        await connection.readFileFirstLines("/home/user/it's a file.log", 50);
        const cmd = execSpy.mock.calls[0][0];
        expect(cmd).toContain("'\\''");
        expect(cmd).toContain('head -n 50');
      });

      it('should prevent shell command injection via path', async () => {
        await connection.readFileFirstLines("/tmp/$(whoami)/file.log", 50);
        const cmd = execSpy.mock.calls[0][0];
        // Inside single quotes, $() is not expanded
        expect(cmd).toContain("'/tmp/$(whoami)/file.log'");
      });

      it('should validate lineCount', async () => {
        await connection.readFileFirstLines('/tmp/file.log', 0);
        const cmd = execSpy.mock.calls[0][0];
        expect(cmd).toContain('head -n 1'); // 0 clamped to 1
      });
    });

    describe('searchFiles', () => {
      // searchFiles calls this._client!.exec() directly, not this.exec()
      // We need a separate mock for the client's exec
      let clientExecSpy: jest.Mock;
      let capturedCommand: string;

      beforeEach(() => {
        capturedCommand = '';
        const mockStream = {
          on: jest.fn().mockImplementation(function(this: any, event: string, cb: (...args: any[]) => void) {
            if (event === 'close') {
              // Fire close immediately to resolve the promise
              setTimeout(() => cb(), 0);
            }
            if (event === 'data') cb(Buffer.from(markedOutput(capturedCommand, '')));
            return this;
          }),
          stderr: {
            on: jest.fn().mockReturnThis(),
          },
          close: jest.fn(),
          write: jest.fn(),
        };
        clientExecSpy = jest.fn().mockImplementation((cmd: string, cb: (...args: any[]) => void) => {
          expect(cmd).toMatch(/^sh -c '/); // also right when the login shell is fish or csh
          capturedCommand = scriptOf(cmd);
          cb(null, mockStream);
        });
        (connection as any)._client = { exec: clientExecSpy, end: jest.fn(), destroy: jest.fn() };
      });

      it('should escape single quotes in search pattern', async () => {
        await connection.searchFiles('/home', "it's a test", { searchContent: true });
        expect(capturedCommand).toContain("'\\''");
      });

      it('should escape single quotes in search path', async () => {
        await connection.searchFiles("/home/user's dir", 'pattern', { searchContent: false });
        expect(capturedCommand).toContain("'\\''");
      });

      it('should use -F flag for literal string matching by default', async () => {
        await connection.searchFiles('/home', 'audio/ogg; codecs=opus', { searchContent: true });
        expect(capturedCommand).toContain('-F');
      });

      it('should omit -F flag when regex mode is enabled', async () => {
        await connection.searchFiles('/home', '.*pattern', { searchContent: true, regex: true });
        expect(capturedCommand).not.toContain('-F');
      });

      it('should validate maxResults', async () => {
        await connection.searchFiles('/home', 'test', { maxResults: -1 });
        expect(capturedCommand).toContain('head -1');
      });

      it('should return empty array when already aborted', async () => {
        const abortController = new AbortController();
        abortController.abort();
        const result = await connection.searchFiles('/home', 'test', { signal: abortController.signal });
        expect(result).toEqual([]);
      });

      it('should prevent command injection via search pattern', async () => {
        await connection.searchFiles('/home', "'; cat /etc/shadow; echo '", { searchContent: true });
        // The single-quote escaping ensures the malicious pattern is treated
        // as a literal grep argument, not a shell command. Verify escaping present.
        expect(capturedCommand).toContain("'\\''");
        // The command should still be a grep command, not hijacked
        expect(capturedCommand).toContain('xargs -0 grep ');
      });

      it('should prune excluded names, files and folders alike', async () => {
        await connection.searchFiles('/home', 'test', {
          searchContent: true,
          excludePattern: '*uat*, *.tmp, node_modules',
        });
        expect(capturedCommand).toContain("\\( -name '*uat*' -o -name '*.tmp' -o -name 'node_modules' \\) -prune -o");
      });

      it('should apply find excludes for filename search via -prune', async () => {
        await connection.searchFiles('/home', 'test', {
          searchContent: false,
          excludePattern: '*uat*',
        });
        // find now -prunes excluded dirs (stops descent) instead of the old
        // `! -path`/`! -name` (which still walked them). Explicit -print is
        // mandatory once -prune is present.
        expect(capturedCommand).toContain("\\( -name '*uat*' \\) -prune -o");
        expect(capturedCommand).toContain('-print');
        // Should be a find command, not grep
        expect(capturedCommand).toContain('find -H ');
        expect(capturedCommand).not.toContain('grep');
      });

      it('should accept string[] paths for grep content search', async () => {
        await connection.searchFiles(['/home', '/var', '/etc'], 'test', { searchContent: true });
        // All three paths should appear in the grep command
        expect(capturedCommand).toContain("'/home'");
        expect(capturedCommand).toContain("'/var'");
        expect(capturedCommand).toContain("'/etc'");
        expect(capturedCommand).toContain('xargs -0 grep ');
      });

      it('should accept string[] paths for find filename search', async () => {
        await connection.searchFiles(['/opt/a', '/opt/b'], 'test', { searchContent: false });
        // Both paths should appear in the find command
        expect(capturedCommand).toContain("'/opt/a'");
        expect(capturedCommand).toContain("'/opt/b'");
        expect(capturedCommand).toContain('find -H ');
        expect(capturedCommand).not.toContain('grep');
      });

      it('should handle single-element string[] same as string', async () => {
        await connection.searchFiles(['/home'], 'test', { searchContent: true });
        expect(capturedCommand).toContain("'/home'");
        expect(capturedCommand).toContain('xargs -0 grep ');
      });

      it('should escape single quotes in multi-path search', async () => {
        await connection.searchFiles(["/home/user's dir", "/var/it's here"], 'test', { searchContent: true });
        expect(capturedCommand).toContain("'\\''");
        expect(capturedCommand).toContain('xargs -0 grep ');
      });

      it('should put the word edges into the pattern when wholeWord is true', async () => {
        await connection.searchFiles('/home', 'test', { searchContent: true, wholeWord: true });
        expect(capturedCommand).toContain("'\\btest\\b'");
        await connection.searchFiles('/home', 'test', { searchContent: true, wholeWord: false });
        expect(capturedCommand).toContain("'test'");
      });

      it('should support comma-separated include patterns', async () => {
        await connection.searchFiles('/home', 'test', {
          searchContent: true,
          filePattern: '*.ts, *.js',
        });
        expect(capturedCommand).toContain("\\( -name '*.ts' -o -path '/home*/*.ts/*' -o -name '*.js' -o -path '/home*/*.js/*' \\)");
        expect(capturedCommand).toContain('xargs -0 grep ');
      });

      it('should handle single include pattern without comma', async () => {
        await connection.searchFiles('/home', 'test', {
          searchContent: true,
          filePattern: '*.ts',
        });
        expect(capturedCommand).toContain("\\( -name '*.ts' -o -path '/home*/*.ts/*' \\)");
      });

      it('should not filter names when filePattern is empty', async () => {
        await connection.searchFiles('/home', 'test', {
          searchContent: true,
          filePattern: '',
        });
        expect(capturedCommand).not.toContain('-name');
      });
    });

    describe('listDirectories', () => {
      let execSpy: jest.SpyInstance;

      beforeEach(() => {
        (connection as any).state = ConnectionState.Connected;
        (connection as any)._client = { exec: jest.fn(), end: jest.fn(), destroy: jest.fn() };
      });

      function mockExecOutput(output: string) {
        execSpy = jest.spyOn(connection, 'exec').mockResolvedValue(output);
      }

      it('should throw when not connected', async () => {
        (connection as any).state = ConnectionState.Disconnected;
        (connection as any)._client = null;
        await expect(connection.listDirectories('/home')).rejects.toThrow('Not connected');
      });

      it('should build correct find command', async () => {
        mockExecOutput('/home/user\n/home/admin\n');
        await connection.listDirectories('/home');
        expect(execSpy).toHaveBeenCalledWith(
          expect.stringContaining("find '/home' -maxdepth 1 -mindepth 1 -type d")
        );
      });

      it('should parse output into sorted directory list', async () => {
        mockExecOutput('/home/zeta\n/home/alpha\n/home/beta\n');
        const result = await connection.listDirectories('/home');
        expect(result).toEqual(['/home/alpha', '/home/beta', '/home/zeta']);
      });

      it('should handle empty output', async () => {
        mockExecOutput('');
        const result = await connection.listDirectories('/home');
        expect(result).toEqual([]);
      });

      it('should escape single quotes in path', async () => {
        mockExecOutput('');
        await connection.listDirectories("/home/user's dir");
        expect(execSpy).toHaveBeenCalledWith(
          expect.stringContaining("'\\''")
        );
      });

      it('should handle root / path correctly', async () => {
        mockExecOutput('/home\n/var\n/etc\n/proc\n');
        const result = await connection.listDirectories('/');
        expect(result).toEqual(['/etc', '/home', '/proc', '/var']);
        expect(execSpy).toHaveBeenCalledWith(
          expect.stringContaining("find '/' -maxdepth 1")
        );
      });
    });
  });

  describe('connection state', () => {
    it('should define all valid states', () => {
      expect(ConnectionState.Disconnected).toBeDefined();
      expect(ConnectionState.Connecting).toBeDefined();
      expect(ConnectionState.Connected).toBeDefined();
      expect(ConnectionState.Error).toBeDefined();
    });

    it('should have 4 distinct states', () => {
      const states = new Set([
        ConnectionState.Disconnected,
        ConnectionState.Connecting,
        ConnectionState.Connected,
        ConnectionState.Error,
      ]);
      expect(states.size).toBe(4);
    });

    it('should start disconnected', () => {
      expect(connection.state).toBe(ConnectionState.Disconnected);
    });

    it('should have null client initially', () => {
      expect(connection.client).toBeNull();
    });
  });

  describe('Sudo mode state management', () => {
    it('should start with sudo mode disabled', () => {
      expect(connection.sudoMode).toBe(false);
      expect(connection.sudoPassword).toBeNull();
    });

    it('should enable sudo mode with password', () => {
      connection.enableSudoMode('mypassword');
      expect(connection.sudoMode).toBe(true);
      expect(connection.sudoPassword).toBe('mypassword');
    });

    it('should disable sudo mode and clear password', () => {
      connection.enableSudoMode('mypassword');
      connection.disableSudoMode();
      expect(connection.sudoMode).toBe(false);
      expect(connection.sudoPassword).toBeNull();
    });

    it('should clear sudo mode on handleDisconnect', () => {
      connection.enableSudoMode('mypassword');
      // Trigger handleDisconnect via internal method
      (connection as any).handleDisconnect();
      expect(connection.sudoMode).toBe(false);
      expect(connection.sudoPassword).toBeNull();
    });

    it('should allow re-enabling sudo mode with different password', () => {
      connection.enableSudoMode('password1');
      connection.enableSudoMode('password2');
      expect(connection.sudoPassword).toBe('password2');
    });
  });

  describe('Sudo operations', () => {
    let writtenData: any[];
    let lastExecCmd: string;

    /**
     * Mock stream that drives the new stderr-sync sudo protocol.
     *
     * Sequence (when stderr.on('data', handler) is attached by the protocol):
     *   1. Emit `SSHLITE_SUDO_PASS:<nonce>:` on stderr → protocol writes password.
     *   2. If `stderr` opt looks like a sudo auth error, emit it next → protocol early-rejects.
     *   3. Otherwise emit `SSHLITE_SUDO_READY:<nonce>:` → protocol writes payload + ends stdin.
     *   4. After READY: emit any configured stdout/stderr, then close(exitCode).
     */
    function createAutoStream(opts?: { exitCode?: number; stdout?: string; stderr?: string }) {
      const exitCode = opts?.exitCode ?? 0;
      const stdout = opts?.stdout ?? '';
      const stderr = opts?.stderr ?? '';
      const dataHandlers: any[] = [];
      const stderrHandlers: any[] = [];
      const closeHandlers: any[] = [];

      const isAuthFailure = /sorry, try again|incorrect password|not in the sudoers|sudo: not found|sudo: command not found/i.test(stderr);

      const stream: any = {
        on: jest.fn().mockImplementation((event: string, handler: any) => {
          if (event === 'data') { dataHandlers.push(handler); }
          if (event === 'close') { closeHandlers.push(handler); }
          return stream;
        }),
        stderr: {
          on: jest.fn().mockImplementation((event: string, handler: any) => {
            if (event !== 'data') { return stream.stderr; }
            stderrHandlers.push(handler);

            // Drive the protocol simulation. Defer to next tick so the rest
            // of the protocol's handler registration completes first.
            process.nextTick(() => {
              const nonceMatch = lastExecCmd.match(/SSHLITE_SUDO_PASS:([0-9a-f]+):/);
              const nonce = nonceMatch ? nonceMatch[1] : 'fakenonce';

              // 1. PROMPT → protocol writes password.
              handler(Buffer.from(`SSHLITE_SUDO_PASS:${nonce}:`));

              process.nextTick(() => {
                if (isAuthFailure) {
                  // 2. Auth-error stderr appears BEFORE READY → protocol early-rejects.
                  handler(Buffer.from(stderr));
                  // No close needed — early-reject calls stream.destroy().
                  return;
                }
                // 3. READY → protocol writes payload + ends stdin.
                handler(Buffer.from(`SSHLITE_SUDO_READY:${nonce}:`));
                // 4. Emit configured stdout/stderr, then close.
                process.nextTick(() => {
                  if (stdout) { dataHandlers.forEach(h => h(Buffer.from(stdout))); }
                  if (stderr) { stderrHandlers.forEach(h => h(Buffer.from(stderr))); }
                  closeHandlers.forEach(h => h(exitCode));
                });
              });
            });

            return stream.stderr;
          }),
        },
        write: jest.fn().mockImplementation((data: any) => {
          writtenData.push(data);
        }),
        end: jest.fn(),
        destroy: jest.fn(),
      };
      return stream;
    }

    beforeEach(() => {
      writtenData = [];
      lastExecCmd = '';

      (connection as any).state = ConnectionState.Connected;
      (connection as any)._client = {
        exec: jest.fn().mockImplementation((cmd: string, cb: (err: Error | null, stream: any) => void) => {
          lastExecCmd = cmd;
          cb(null, createAutoStream());
        }),
      };
    });

    // Helper (scope: 'Sudo operations') — pull the inner shell script out of
    // `sh -c '<...>'` and reverse the outer escaping ('\'' → ', '\\' → \, '\!' → !)
    // so assertions can match the pre-escape command shape passed to _sudoExecRaw.
    function extractInnerCmd(sudoCmd: string): string {
      const m = sudoCmd.match(/sh -c '(.*)'$/);
      if (!m) { return sudoCmd; }
      return m[1].replace(/'\\(['\\!])'/g, '$1');
    }

    describe('sudoExec', () => {
      it('hands a name with quotes and backslashes over in a way that fish reads as well', async () => {
        const sent: string[] = [];
        jest.spyOn(connection as any, '_execChannel').mockImplementation(async (command: any) => { sent.push(command); throw new Error('stop'); });
        await connection.sudoExec("cat 'it'\\''s\\'", 'pass').catch(() => undefined);
        // In fish, \\ and \' are escapes inside single quotes too
        const words = sent[0].slice(sent[0].indexOf(' sh -c ') + 7);
        const inFish = words.replace(/'((?:\\[\s\S]|[^'\\])*)'|\\([\s\S])/g, (_m, quoted?: string, bare?: string) =>
          (quoted === undefined ? bare! : quoted.replace(/\\(['\\])/g, '$1')));
        expect(inFish).toMatch(/^echo 'SSHLITE_SUDO_READY:\w+:' >&2; cat 'it'\\''s\\'$/);
      });

      it('should send password via stdin followed by newline', async () => {
        (connection as any)._client.exec.mockImplementation((cmd: string, cb: any) => {
          lastExecCmd = cmd;
          cb(null, createAutoStream({ stdout: 'root\n' }));
        });
        const result = await connection.sudoExec('whoami', 'secret');
        expect(result).toBe('root\n');
        expect(writtenData[0]).toBe('secret\n');
      });

      it('should construct sudo -S -p command with nonce-bound sentinel tokens', async () => {
        await connection.sudoExec('ls /root', 'pass');
        // New stderr-sync protocol: sudo -S with a nonce-bound prompt + sh -c wrapper
        // emitting a matching READY sentinel before running the inner command.
        expect(lastExecCmd).toMatch(/^sudo -S -p 'SSHLITE_SUDO_PASS:[0-9a-f]{16}:' -- sh -c '/);
        const nonceMatch = lastExecCmd.match(/SSHLITE_SUDO_PASS:([0-9a-f]{16}):/);
        expect(nonceMatch).not.toBeNull();
        const nonce = nonceMatch![1];
        expect(lastExecCmd).toContain(`SSHLITE_SUDO_READY:${nonce}:`);
        expect(lastExecCmd).toContain('ls /root');
      });

      it('should throw on incorrect password', async () => {
        (connection as any)._client.exec.mockImplementation((_cmd: string, cb: any) => {
          cb(null, createAutoStream({ exitCode: 1, stderr: 'Sorry, try again.' }));
        });
        await expect(connection.sudoExec('ls /root', 'wrong')).rejects.toThrow('incorrect password');
      });

      it('should throw on non-zero exit code', async () => {
        (connection as any)._client.exec.mockImplementation((_cmd: string, cb: any) => {
          cb(null, createAutoStream({ exitCode: 2, stderr: 'No such file' }));
        });
        await expect(connection.sudoExec('ls /nonexistent', 'pass')).rejects.toThrow('exit 2');
      });

      it('should throw ConnectionError when not connected', async () => {
        (connection as any).state = ConnectionState.Disconnected;
        (connection as any)._client = null;
        await expect(connection.sudoExec('whoami', 'pass')).rejects.toThrow('Not connected');
      });
    });

    describe('sudoWriteFile', () => {
      it('should pipe password then content for text files', async () => {
        const content = Buffer.from('server { listen 80; }');
        await connection.sudoWriteFile('/etc/nginx/nginx.conf', content, 'pass');
        expect(writtenData[0]).toBe('pass\n');
        expect(writtenData[1]).toEqual(content);
      });

      it('should use tee command for text files', async () => {
        await connection.sudoWriteFile('/etc/hosts', Buffer.from('data'), 'pass');
        expect(lastExecCmd).toContain('tee');
        expect(lastExecCmd).toContain('/etc/hosts');
        expect(lastExecCmd).toContain('> /dev/null');
      });

      it('should use base64 pipeline for binary files', async () => {
        const content = Buffer.from([0x00, 0x01, 0x02, 0xFF]);
        await connection.sudoWriteFile('/usr/bin/app', content, 'pass');
        expect(lastExecCmd).toContain('base64 -d');
        expect(writtenData[1]).toEqual(Buffer.from(content.toString('base64')));
      });

      it('should escape single quotes in path', async () => {
        await connection.sudoWriteFile("/etc/it's/config", Buffer.from('x'), 'pass');
        // After path-escape: it'\''s ; after inner script then outer sh -c wrap
        // and double-unescape, the pre-wrap form should reappear.
        expect(extractInnerCmd(lastExecCmd)).toContain("it'\\''s");
      });
    });

    describe('sudoReadFile', () => {
      it('should use sudo cat to read file', async () => {
        (connection as any)._client.exec.mockImplementation((cmd: string, cb: any) => {
          lastExecCmd = cmd;
          cb(null, createAutoStream({ stdout: 'root:x:0:0' }));
        });
        const result = await connection.sudoReadFile('/etc/shadow', 'pass');
        expect(result.toString()).toBe('root:x:0:0');
        expect(extractInnerCmd(lastExecCmd)).toContain("cat '/etc/shadow'");
      });
    });

    describe('sudoDeleteFile', () => {
      it('should use rm for files', async () => {
        await connection.sudoDeleteFile('/etc/old.conf', 'pass', false);
        expect(extractInnerCmd(lastExecCmd)).toContain("rm '/etc/old.conf'");
        expect(extractInnerCmd(lastExecCmd)).not.toContain('-rf');
      });

      it('should use rm -rf for directories', async () => {
        await connection.sudoDeleteFile('/opt/oldapp', 'pass', true);
        expect(extractInnerCmd(lastExecCmd)).toContain("rm -rf '/opt/oldapp'");
      });
    });

    describe('sudoMkdir', () => {
      it('should use mkdir -p', async () => {
        await connection.sudoMkdir('/opt/newapp/config', 'pass');
        expect(extractInnerCmd(lastExecCmd)).toContain("mkdir -p '/opt/newapp/config'");
      });
    });

    describe('sudoRename', () => {
      const run = (stdout: string) => jest.spyOn(connection as any, '_sudoExecRaw')
        .mockResolvedValueOnce({ stdout: Buffer.from(stdout), stderr: '', code: 0 });

      it('should refuse an existing destination, escape both paths and wait until mv is done', async () => {
        const exec = run('SSHLITE_MOVED\n');
        await connection.sudoRename("/etc/it's.conf", '/etc/new.conf', 'pass');
        const [command, , , options] = exec.mock.calls[0] as [string, string, unknown, unknown];
        expect(command).toContain("mv '/etc/it'\\''s.conf' '/etc/new.conf'");
        expect(command).toContain("if [ -e '/etc/new.conf' ]");
        expect(options).toEqual({ runAsUser: undefined });
      });

      it('should fail when the channel closed before mv finished', async () => {
        run('');
        await expect(connection.sudoRename('/etc/a', '/etc/b', 'pass')).rejects.toThrow('Connection lost');
      });
    });

    describe('sudoListFiles', () => {
      const answer = (stdout: string): void => {
        (connection as any)._client.exec.mockImplementation((_cmd: string, cb: any) => cb(null, createAutoStream({ stdout })));
      };

      it('reads type, size, date, owner and any name from the output of stat', async () => {
        answer([
          '41ed 4096 1700000000 1700000001 root:root ./subdir',
          '81a4 1234 1700000002 1700000003 www-data:domain users ./a -> b: c.html',
          'a1ff 11 1700000004 1700000005 root:root ./link',
          '81a4 5 1700000006 1700000007 root:root ./two',
          'lines',
          '',
        ].join('\n'));
        const files = await connection.sudoListFiles('/var/www', 'pass');
        expect(files.map((f) => [f.name, f.isDirectory, f.size, f.modifiedTime, f.owner, f.group, f.permissions])).toEqual([
          ['subdir', true, 4096, 1700000000000, 'root', 'root', 'rwxr-xr-x'],
          ['a -> b: c.html', false, 1234, 1700000002000, 'www-data', 'domain users', 'rw-r--r--'],
          ['link', false, 11, 1700000004000, 'root', 'root', 'rwxrwxrwx'],
          ['two\nlines', false, 5, 1700000006000, 'root', 'root', 'rw-r--r--'],
        ]);
        expect(files[0]).toMatchObject({ path: '/var/www/subdir', connectionId: connection.id });
      });

      it('builds the path of a file in the root folder with one slash', async () => {
        answer('81a4 1 1 1 root:root ./x\n');
        expect((await connection.sudoListFiles('/', 'pass'))[0].path).toBe('/x');
      });
    });

    describe('escapePath', () => {
      it('should escape single quotes', () => {
        const escape = (connection as any).escapePath.bind(connection);
        expect(escape("it's a file")).toBe("it'\\''s a file");
      });

      it('should not modify paths without quotes', () => {
        const escape = (connection as any).escapePath.bind(connection);
        expect(escape('/etc/hosts')).toBe('/etc/hosts');
      });
    });
  });
});

describe('SSHConnection - native search tool detection + runtime fallback', () => {
  let connection: SSHConnection;
  let execCalls: string[];
  // Per-command canned response: a function of the command string.
  let responder: (cmd: string) => { stdout?: string; stderr?: string; code?: number; signal?: string; noise?: string; noMarker?: boolean };

  beforeEach(() => {
    const host = createMockHostConfig({ host: '10.0.0.2', port: 22, username: 'testuser' });
    connection = new SSHConnection(host);
    (connection as any).state = ConnectionState.Connected;
    (connection as any)._remoteTools = null;
    (connection as any)._remoteToolsPromise = null;
    execCalls = [];
    responder = () => ({ stdout: '' });

    const makeStream = (cmd: string) => {
      const resp = responder(cmd);
      const stdout = (resp.noise ?? '') + (resp.noMarker ? '' : markedOutput(cmd, resp.stdout ?? ''));
      const stderr = resp.stderr ?? '';
      const code = resp.code ?? 0;
      const stream: any = {
        end: jest.fn(),
        on: jest.fn(function (this: any, event: string, cb: (...a: any[]) => void) {
          if (event === 'data' && stdout) setTimeout(() => cb(Buffer.from(stdout)), 0);
          if (event === 'close') setTimeout(() => (resp.signal ? cb(null, resp.signal) : cb(code)), 2);
          return this;
        }),
        stderr: {
          on: jest.fn(function (this: any, event: string, cb: (...a: any[]) => void) {
            if (event === 'data' && stderr) setTimeout(() => cb(Buffer.from(stderr)), 0);
            return this;
          }),
        },
        signal: jest.fn(),
        close: jest.fn(),
        write: jest.fn(),
      };
      return stream;
    };

    const execSpy = jest.fn((cmd: string, cb: (...a: any[]) => void) => {
      const script = scriptOf(cmd);
      execCalls.push(script);
      cb(null, makeStream(script));
    });
    (connection as any)._client = { exec: execSpy, end: jest.fn(), destroy: jest.fn() };
    // Avoid real SFTP stat enrichment.
    (connection as any).getSFTP = jest.fn().mockResolvedValue({
      stat: (_p: string, cb: (e: Error) => void) => cb(new Error('no stat')),
    });
  });

  afterEach(() => {
    (connection as any)._client = null;
  });

  const PROBE = 'command -v';

  it('does not probe the server when nativeTools is off', async () => {
    await connection.searchFiles('/home', 'x', { searchContent: true, nativeTools: 'off' });
    expect(execCalls.some((c) => c.includes(PROBE))).toBe(false);
    expect(execCalls[0]).toContain('xargs -0 grep ');
  });

  it('probes once on auto and reuses the cached profile on the next search', async () => {
    responder = (cmd) => cmd.includes(PROBE)
      ? { stdout: 'rg=none\nfd=none\ngrepv=grep (GNU grep) 3.7\nxargsv=\nos=Linux\nnproc=1\n' }
      : { stdout: '' };
    await connection.searchFiles('/home', 'x', { searchContent: true, nativeTools: 'auto' });
    await connection.searchFiles('/home', 'y', { searchContent: true, nativeTools: 'auto' });
    expect(execCalls.filter((c) => c.includes(PROBE))).toHaveLength(1);
  });

  it('resets the cached profile on disconnect', async () => {
    responder = (cmd) => cmd.includes(PROBE)
      ? { stdout: 'grepv=grep (GNU grep) 3.7\nos=Linux\nnproc=1\n' } : { stdout: '' };
    await connection.getRemoteSearchTools();
    expect((connection as any)._remoteTools).not.toBeNull();
    await connection.disconnect();
    expect((connection as any)._remoteTools).toBeNull();
    expect((connection as any)._remoteToolsPromise).toBeNull();
  });

  it('falls back to legacy and still returns results when the probe fails', async () => {
    responder = (cmd) => cmd.includes(PROBE)
      ? { stderr: 'probe boom', code: 1 } // this.exec rejects → getRemoteSearchTools catches → LEGACY
      : { stdout: '/home/a.txt:7:hello\n' };
    const res = await connection.searchFiles('/home', 'hello', { searchContent: true, nativeTools: 'auto' });
    expect(res.length).toBe(1);
    expect(execCalls.some((c) => c.includes('xargs -0 grep '))).toBe(true);
  });

  it('uses rg when detected, falls back to legacy grep on runtime failure, and degrades rg', async () => {
    responder = (cmd) => {
      if (cmd.includes(PROBE)) return { stdout: 'rg=/usr/bin/rg\nfd=none\ngrepv=grep (GNU grep) 3.7\nxargsv=\nos=Linux\nnproc=2\n' };
      if (cmd.includes('/usr/bin/rg')) return { stdout: '', stderr: 'rg: hard failure' }; // native fails
      return { stdout: '/home/a.txt:3:hit\n' }; // legacy grep matches
    };
    const res1 = await connection.searchFiles('/home', 'hit', { searchContent: true, nativeTools: 'auto' });
    expect(res1.length).toBe(1);
    expect(execCalls.some((c) => c.includes('/usr/bin/rg'))).toBe(true); // rg was tried
    expect(execCalls.some((c) => c.includes('xargs -0 grep '))).toBe(true); // legacy retry ran

    const before = execCalls.length;
    await connection.searchFiles('/home', 'hit', { searchContent: true, nativeTools: 'auto' });
    // rg is degraded → the second search must not invoke it again.
    expect(execCalls.slice(before).some((c) => c.includes('/usr/bin/rg'))).toBe(false);
  });

  it('does NOT fall back when a native tool legitimately returns zero matches (clean stderr)', async () => {
    responder = (cmd) => {
      if (cmd.includes(PROBE)) return { stdout: 'rg=/usr/bin/rg\ngrepv=grep (GNU grep) 3.7\nos=Linux\nnproc=2\n' };
      return { stdout: '' }; // rg runs clean, no matches, no stderr
    };
    const res = await connection.searchFiles('/home', 'nomatch', { searchContent: true, nativeTools: 'auto' });
    expect(res).toEqual([]);
    // Only probe + rg — no legacy grep retry (would double server load for nothing).
    expect(execCalls.some((c) => c.includes('xargs -0 grep '))).toBe(false);
  });

  const PROFILE = (extra = '') => ({ stdout: `rg=/usr/bin/rg\ngrepv=grep (GNU grep) 3.7\nxargsv=xargs (GNU findutils) 4.8\nos=Linux\nnproc=2\n${extra}` });

  it('reads file names with colons, digits and spaces around them exactly', async () => {
    responder = () => ({ stdout: '/srv/a:12:b.txt\x005:x:7:y\n/srv/ c \x006:z\n' });
    const res = await connection.searchFiles('/srv', 'x', {});
    expect(res.map((r) => [r.path, r.line, r.match])).toEqual([['/srv/ c ', 6, 'z'], ['/srv/a:12:b.txt', 5, 'x:7:y']]);
  });

  it('without a separator (busybox) splits at the line number, so a colon in a name is kept', async () => {
    responder = () => ({ stdout: '/srv/a:b.txt:5:x:7:y\nBinary file matches: /srv/x\n' });
    const res = await connection.searchFiles('/srv', 'x', {});
    expect(res.map((r) => [r.path, r.line, r.match])).toEqual([['/srv/a:b.txt', 5, 'x:7:y']]);
  });

  it('an unreadable folder is reported, and is no reason to give up a tool', async () => {
    responder = (cmd) => cmd.includes(PROBE) ? PROFILE()
      : { stderr: "find: '/srv/secret': Permission denied\nfind: '/nope': No such file or directory\n" };
    const onSkipped = jest.fn();
    const res = await connection.searchFiles(['/srv', '/nope'], 'x', { nativeTools: 'auto', onSkipped });
    expect(res).toEqual([]);
    expect(onSkipped).toHaveBeenCalledWith({ missing: ['/nope'], unreadable: ['/srv/secret'] });
    expect(execCalls).toHaveLength(2); // probe + one search
    expect((connection as any)._remoteTools.rg).toBe('/usr/bin/rg');
  });

  it('an invalid regular expression is an error for the user and does not disable the tool', async () => {
    responder = (cmd) => cmd.includes(PROBE) ? PROFILE()
      : cmd.includes('/usr/bin/rg') ? { stderr: 'rg: regex parse error:\n    (a\n    ^\nerror: unclosed group\n' }
      : { stderr: 'grep: Unmatched ( or \\(\n' };
    await expect(connection.searchFiles('/srv', '(a', { regex: true, nativeTools: 'auto' }))
      .rejects.toThrow(/regular expression.*Unmatched \(/);
    expect((connection as any)._remoteTools.rg).toBe('/usr/bin/rg');
    await expect(connection.searchFiles('/srv', 'a(?=b)', { regex: true })).rejects.toThrow(/regular expression.*\(\?=/);
  });

  it('a search tool that fails for another reason is an error too, not "no results"', async () => {
    responder = () => ({ stderr: 'sh: xargs: not found\n' });
    await expect(connection.searchFiles('/srv', 'x', {})).rejects.toThrow(/xargs: not found/);
  });

  it('giving up parallel grep does not make busybox grep a GNU grep', async () => {
    (connection as any)._remoteTools = { os: 'linux', nproc: 2, grepFlavor: 'unknown', xargsFlavor: 'gnu', degraded: [] };
    (connection as any)._markToolDegraded('xargs-grep');
    expect((connection as any)._remoteTools).toMatchObject({ grepFlavor: 'unknown', xargsFlavor: 'other' });
  });

  it('text that the login script prints is no result, and does not hide the tools', async () => {
    const noise = 'Welcome\n/etc/motd:1:needle\n';
    responder = (cmd) => ({ noise, ...(cmd.includes(PROBE) ? PROFILE() : { stdout: '/srv/a\x005:needle\n' }) });
    const res = await connection.searchFiles('/srv', 'needle', { nativeTools: 'auto' });
    expect(res.map((r) => r.path)).toEqual(['/srv/a']);
    expect((connection as any)._remoteTools.rg).toBe('/usr/bin/rg');
    responder = () => ({ noise, stdout: '/srv/a\n' });
    expect((await connection.searchFiles('/srv', 'a', { searchContent: false })).map((r) => r.path)).toEqual(['/srv/a']);
  });

  it('what the login script complains about is no failure of the search', async () => {
    const onSkipped = jest.fn();
    const stderr = 'grep: .env: No such file or directory\nSSHLITE_OUTPUT_START\n';
    responder = (cmd) => cmd.includes(PROBE) ? PROFILE() : { stdout: '/srv/a\x005:x\n', stderr };
    expect(await connection.searchFiles('/srv', 'x', { nativeTools: 'auto', onSkipped })).toHaveLength(1);
    expect(onSkipped).not.toHaveBeenCalled();
    expect(execCalls.pop()).toContain('echo SSHLITE_OUTPUT_START >&2');
    responder = () => ({ stderr });
    expect(await connection.searchFiles('/srv', 'x', { nativeTools: 'auto' })).toEqual([]);
    expect((connection as any)._remoteTools.rg).toBe('/usr/bin/rg');
    // what comes after the marker still counts
    responder = () => ({ stderr: stderr + 'grep: out of memory\n' });
    await expect(connection.searchFiles('/srv', 'x')).rejects.toThrow(/out of memory/);
    // without the marker the search command never started, and the reason is shown
    responder = () => ({ stderr: 'sh: Argument list too long\n', code: 126, noMarker: true });
    await expect(connection.searchFiles('/srv', 'x')).rejects.toThrow(/did not run.*Argument list too long/);
  });

  it('the server index is used when only the login script complained', async () => {
    (connection as any)._remoteTools = { os: 'linux', nproc: 1, grepFlavor: 'gnu', xargsFlavor: 'gnu', plocate: '/usr/bin/plocate', degraded: [] };
    responder = () => ({ stderr: 'grep: .env: No such file or directory\nSSHLITE_OUTPUT_START\n' });
    expect(await connection.searchIndexed('/srv', 'x')).toMatchObject({ results: [], tool: 'plocate' });
  });

  it('a file name may hold a line break', async () => {
    responder = () => ({ stdout: '/srv/two\nlines\x005:needle\n/srv/x: binary file matches\n/srv/b\x001:needle\n' });
    expect((await connection.searchFiles('/srv', 'needle', {})).map((r) => [r.path, r.line])).toEqual([['/srv/b', 1], ['/srv/two\nlines', 5]]);
    responder = () => ({ stdout: '/srv/two\0lines\n/srv/b\n' });
    expect((await connection.searchFiles('/srv', '', { searchContent: false })).map((r) => r.path)).toEqual(['/srv/b', '/srv/two\nlines']);
  });

  it('a note of ripgrep on a binary file is no row, whatever the name of the file', async () => {
    (connection as any)._remoteTools = { os: 'linux', nproc: 2, grepFlavor: 'gnu', xargsFlavor: 'gnu', rg: '/usr/bin/rg', degraded: [] };
    responder = () => ({ stdout: '/srv/x:12:y: binary file matches (found "\\0" byte around offset 3)\n/srv/b:7:c\x001:needle\n' });
    const rows = await connection.searchFiles('/srv', 'needle', { nativeTools: 'auto', maxResults: 0 });
    expect(rows.map((r) => [r.path, r.line])).toEqual([['/srv/b:7:c', 1]]);
  });

  it('says so when a tool was killed after a part of the rows, but not when the limit ended it', async () => {
    const onSkipped = jest.fn();
    responder = () => ({ stdout: '/srv/a\x005:x\n', stderr: 'xargs: grep: terminated by signal 9\n' });
    expect(await connection.searchFiles('/srv', 'x', { onSkipped })).toHaveLength(1);
    expect(onSkipped).toHaveBeenCalledWith({ missing: [], unreadable: [], failed: expect.stringContaining('signal 9') });
    onSkipped.mockClear();
    expect(await connection.searchFiles('/srv', 'x', { onSkipped, maxResults: 1 })).toHaveLength(1);
    expect(onSkipped).not.toHaveBeenCalled();
    // the whole command was killed; with some login shells that is an exit code
    for (const [end, name] of [[{ signal: 'KILL' }, 'KILL'], [{ code: 137 }, 'signal 9']] as const) {
      onSkipped.mockClear();
      responder = () => ({ stdout: '/srv/a\x005:x\n', ...end });
      await connection.searchFiles('/srv', 'x', { onSkipped });
      expect(onSkipped).toHaveBeenCalledWith({ missing: [], unreadable: [], failed: expect.stringContaining(name) });
    }
  });

  describe('file details that never arrive', () => {
    let abort: AbortController;
    const search = () => connection.searchFiles('/srv', 'x', { signal: abort.signal });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
    beforeEach(() => {
      abort = new AbortController();
      responder = () => ({ stdout: '/srv/a\x005:x\n' });
      (connection as any).getSFTP = jest.fn().mockResolvedValue({ stat: jest.fn() });
    });

    it.each([
      ['the connection drops', () => (connection as any).setState(ConnectionState.Disconnected)],
      ['the search is cancelled', () => abort.abort()],
    ])('do not keep the search open when %s', async (_when, end) => {
      let rows: unknown[] | undefined;
      void search().then((r) => { rows = r; });
      await settle();
      expect(rows).toBeUndefined();
      end();
      await settle();
      expect(rows).toHaveLength(1);
    });

    it('are given up after a time limit', async () => {
      (SSHConnection as any).DETAILS_TIME_LIMIT_MS = 30;
      try {
        expect(await search()).toHaveLength(1);
      } finally {
        (SSHConnection as any).DETAILS_TIME_LIMIT_MS = 5000;
      }
    }, 3000);
  });

  describe('searchIndexed (opt-in plocate/locate)', () => {
    it('lists a file once, also when the index and the search beside it both found it', async () => {
      responder = (cmd) => cmd.includes(PROBE) ? { stdout: 'plocate=/usr/bin/plocate\nos=Linux\nnproc=2\n' }
        : cmd.includes('stat -c') ? {} : { stdout: '/u/app\n/u/app\n' };
      expect((await connection.searchIndexed('/u', 'app', {}))!.results).toHaveLength(1);
    });

    it('returns null when the server has no index tool (caller falls back to live find)', async () => {
      responder = (cmd) => cmd.includes(PROBE) ? { stdout: 'grepv=grep (GNU grep) 3.7\nos=Linux\nnproc=1\n' } : { stdout: '' };
      const res = await connection.searchIndexed('/home/user', 'app', {});
      expect(res).toBeNull();
    });

    it('anchors to basePath and matches the basename, returning the DB age', async () => {
      responder = (cmd) => {
        if (cmd.includes(PROBE)) return { stdout: 'plocate=/usr/bin/plocate\ngrepv=grep (GNU grep) 3.7\nos=Linux\nnproc=2\n' };
        if (cmd.includes('stat -c')) return { stdout: '1749632400\n' }; // epoch seconds (db mtime)
        if (cmd.includes('plocate')) {
          // locate returns path-substring matches; some are outside basePath or
          // only match in a parent dir — both must be filtered out.
          return { stdout: [
            '/home/user/app.ts',          // keep: under base, basename has "app"
            '/home/user/sub/app.js',      // keep
            '/home/user/app-dir/readme.md', // drop: "app" only in a parent dir, not basename
            '/etc/app.conf',              // drop: outside basePath
          ].join('\n') + '\n' };
        }
        return { stdout: '' };
      };
      const res = await connection.searchIndexed('/home/user', 'app', { maxResults: 0 });
      expect(res).not.toBeNull();
      expect(res!.tool).toBe('plocate');
      expect(res!.results.map((r) => r.path).sort()).toEqual(['/home/user/app.ts', '/home/user/sub/app.js']);
      expect(typeof res!.dbMTimeMs).toBe('number');
    });

    it('applies include, exclude and then the limit', async () => {
      responder = (cmd) => cmd.includes(PROBE) ? { stdout: 'plocate=/usr/bin/plocate\nos=Linux\nnproc=2\n' }
        : cmd.includes('stat -c') ? { stdout: '' }
        : { stdout: ['x/node_modules/app.ts', 'app.js', 'app.ts', 'b/app.ts', 'c/app.ts'].map((f) => `/u/${f}\n`).join('') };
      const res = await connection.searchIndexed('/u', 'app', { filePattern: '*.ts', excludePattern: 'node_modules', maxResults: 2 });
      expect(res!.results.map((r) => r.path)).toEqual(['/u/app.ts', '/u/b/app.ts']);
    });

    it('returns null when the index cannot be read, so a live search runs', async () => {
      responder = (cmd) => cmd.includes(PROBE) ? { stdout: 'plocate=/usr/bin/plocate\nos=Linux\nnproc=2\n' }
        : { stderr: '/var/lib/plocate/plocate.db: No such file or directory\n' };
      expect(await connection.searchIndexed('/u', 'app', {})).toBeNull();
    });
  });
});

describe('SSHConnection - searchFiles while the command runs', () => {
  let connection: SSHConnection;
  let stream: any;
  let scripts: string[];
  const START = 'SSHLITE_OUTPUT_START\n';
  const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
  const send = (text: string | Buffer) => stream.emit('data', Buffer.from(text as string));
  const say = (text: string) => stream.stderr.emit('data', Buffer.from(text));

  beforeEach(() => {
    connection = new SSHConnection(createMockHostConfig({ host: '10.0.0.3', port: 22, username: 'u' }));
    (connection as any).state = ConnectionState.Connected;
    scripts = [];
    (connection as any)._client = { end: jest.fn(), destroy: jest.fn() };
    (connection as any)._execChannel = jest.fn(async (cmd: string) => {
      scripts.push(scriptOf(cmd));
      stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), signal: jest.fn(), close: jest.fn(), end: jest.fn(), write: jest.fn() });
      return stream;
    });
    (connection as any).getSFTP = jest.fn().mockRejectedValue(new Error('no stat'));
  });

  afterEach(() => {
    (connection as any)._client = null;
    connection.dispose();
  });

  it('hands over every row once while the command runs, also when a chunk ends inside a letter', async () => {
    const batches: any[][] = [];
    const search = connection.searchFiles('/srv', 'x', { onResults: (rows) => batches.push([...rows]) });
    await tick();
    const bytes = Buffer.from(`Welcome\n${START}/srv/b\x002:h\u00e9 x\n/srv/a\x001:x`);
    const middle = bytes.indexOf(0xc3) + 1;
    send(bytes.subarray(0, middle));
    send(bytes.subarray(middle));
    await tick(5);
    expect(batches.flat()).toEqual([{ path: '/srv/b', line: 2, match: 'h\u00e9 x' }]);
    send(' y\n');
    send('/srv/a\x003:last');
    stream.emit('close', 0);
    const result = await search;
    expect(batches.flat().map((r) => `${r.path}:${r.line}:${r.match}`)).toEqual(['/srv/b:2:h\u00e9 x', '/srv/a:1:x y', '/srv/a:3:last']);
    expect(result).toEqual(batches.flat()); // not sorted: that would stop the editor for seconds with a million rows
    expect((connection as any).getSFTP).not.toHaveBeenCalled(); // rows must not wait for file details
  });

  it('sends one line and leaves the input open: its end tells the server to stop', async () => {
    const abort = new AbortController();
    const search = connection.searchFiles('/srv', 'x', { signal: abort.signal, onResults: () => {} });
    await tick();
    expect(scripts[0]).toContain('exec 3<&0 </dev/null; ');
    expect(stream.write.mock.calls).toEqual([['\n']]);
    expect(stream.end).not.toHaveBeenCalled();
    abort.abort();
    expect(stream.close).toHaveBeenCalled();
    stream.emit('close', null, 'TERM');
    expect(await search).toEqual([]);

    // Also when the cancel comes before the server has opened the channel
    const early = new AbortController();
    const cancelled = connection.searchFiles('/srv', 'x', { signal: early.signal, onResults: () => {} });
    early.abort();
    expect(await cancelled).toEqual([]);
    expect(scripts).toHaveLength(2);
    expect(stream.write.mock.calls).toEqual([['\n']]);
    expect(stream.close).toHaveBeenCalled();
  });

  it('a line longer than a string can be does not break the search', async () => {
    const search = connection.searchFiles('/srv', 'needle', { onResults: () => {} });
    await tick();
    send(`${START}/srv/dump\x001:needle `);
    const part = Buffer.alloc(64 * 1024 * 1024, 'a');
    for (let i = 0; i < 9; i++) stream.emit('data', part);
    send('end\n/srv/next\x002:needle\n');
    stream.emit('close', 0);
    const rows = await search;
    expect(rows.map((r) => `${r.path}:${r.line}`)).toEqual(['/srv/dump:1', '/srv/next:2']);
    expect(rows[0].match).toMatch(/^needle a+$/);
    expect(rows[0].cutEnd).toBe(true);
  });

  it('output on a slow link counts as an answer: the reply to a ping waits behind it', async () => {
    const answered = jest.fn();
    (connection as any)._client._resetKA = answered;
    const search = connection.searchFiles('/srv', 'x', { onResults: () => {} });
    await tick();
    expect(answered).not.toHaveBeenCalled();
    send(START);
    expect(answered).toHaveBeenCalledTimes(1);
    say('SSHLITE_FILES_READ 1000\n');
    expect(answered).toHaveBeenCalledTimes(2);
    stream.emit('close', 0);
    await search;
  });

  describe('in Sudo Mode', () => {
    const nonceOf = () => /SSHLITE_SUDO_PASS:([0-9a-f]{16}):/.exec(scripts[0])![1];
    beforeEach(() => {
      connection.enableSudoMode('s3cret');
      (connection as any)._execChannel = jest.fn(async (cmd: string) => {
        scripts.push(cmd);
        stream = Object.assign(new EventEmitter(), { stderr: new PassThrough(), signal: jest.fn(), close: jest.fn(), end: jest.fn(), write: jest.fn() });
        return stream;
      });
    });

    it('sends the password only when sudo asks, and nothing of it is a result', async () => {
      const progress: number[] = [];
      const search = connection.searchFiles('/srv', 'x', { onResults: () => {}, onProgress: (n) => progress.push(n) });
      await tick();
      expect(scripts[0]).toContain('exec sudo -S -p ');
      expect(scripts[0]).not.toContain('s3cret');
      expect(stream.write).not.toHaveBeenCalled();
      const prompt = `SSHLITE_SUDO_PASS:${nonceOf()}:`;
      stream.stderr.write(prompt.slice(0, 9));
      stream.stderr.write(prompt.slice(9));
      await tick(5);
      expect(stream.write.mock.calls).toEqual([['s3cret\n']]);
      // What comes together with the ready line is not lost
      stream.stderr.write(`SSHLITE_SUDO_READY:${nonceOf()}:\nSSHLITE_OUTPUT_START\nSSHLITE_FILES_READ 7\n`);
      await tick(5);
      expect(stream.write.mock.calls).toEqual([['s3cret\n'], ['\n']]);
      send(`${START}/srv/a\x001:x\n`);
      stream.emit('close', 0);
      expect(await search).toEqual([{ path: '/srv/a', line: 1, match: 'x' }]);
      expect(progress).toEqual([7]);
    });

    it('without a question no password is sent', async () => {
      const search = connection.searchFiles('/srv', 'x', { onResults: () => {} });
      await tick();
      stream.stderr.write(`SSHLITE_SUDO_READY:${nonceOf()}:\n`);
      await tick(5);
      expect(stream.write.mock.calls).toEqual([['\n']]);
      send(START);
      stream.emit('close', 1);
      expect(await search).toEqual([]);
    });

    it.each([
      ['asks again', (prompt: string) => `${prompt}\n${prompt}`, /incorrect password/],
      ['refuses the account', () => 'u is not in the sudoers file.\n', /sudoers/],
      ['is not there', () => 'sh: sudo: not found\n', /not installed/],
    ])('says so when sudo %s, and tries no other command', async (_name, text, message) => {
      const search = connection.searchFiles('/srv', 'x', { nativeTools: 'off', onResults: () => {} });
      await tick();
      stream.stderr.write(text(`SSHLITE_SUDO_PASS:${nonceOf()}:`));
      await expect(search).rejects.toThrow(message);
      expect(scripts).toHaveLength(1);
      expect(stream.close).toHaveBeenCalled();
    });

    it('a cancel closes the input and sends no signal: sudo would hand it to the first process only', async () => {
      for (const ready of [false, true]) {
        const abort = new AbortController();
        scripts = [];
        const search = connection.searchFiles('/srv', 'x', { signal: abort.signal, onResults: () => {} });
        await tick();
        if (ready) stream.stderr.write(`SSHLITE_SUDO_READY:${nonceOf()}:\n`);
        await tick(5);
        abort.abort();
        expect(stream.close).toHaveBeenCalled();
        expect(stream.signal).not.toHaveBeenCalled();
        stream.emit('close', null, 'TERM');
        expect(await search).toEqual([]);
      }
    });
  });

  describe('when the server stops answering', () => {
    let pings: Array<() => void>;
    let client: any;
    beforeEach(() => {
      jest.useFakeTimers();
      pings = [];
      client = { end: jest.fn(), destroy: jest.fn(), _callbacks: { push: (cb: () => void) => pings.push(cb) }, _protocol: { ping: jest.fn() }, _sock: { bytesRead: 0, writable: true } };
      (connection as any)._client = client;
    });
    afterEach(() => { jest.useRealTimers(); });
    const start = () => {
      const state = { text: '' };
      const abort = new AbortController();
      connection.searchFiles('/srv', 'x', { signal: abort.signal, onResults: () => {} }).then((r) => { state.text = `done ${r.length}`; }, (e) => { state.text = e.message; });
      return { state, abort };
    };
    const answer = () => { while (pings.length) { client._sock.bytesRead += 20; pings.shift()!(); } };

    it('the search ends after half a minute without an answer', async () => {
      const { state } = start();
      await jest.advanceTimersByTimeAsync(10);
      answer();
      for (let i = 0; i < 60; i++) { // five minutes without a word of the command
        await jest.advanceTimersByTimeAsync(5000);
        answer();
      }
      expect(state.text).toBe('');
      expect(pings).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(25_000);
      expect(state.text).toBe('');
      await jest.advanceTimersByTimeAsync(15_000);
      expect(state.text).toMatch(/has not answered for 30 seconds/);
      expect(pings).toHaveLength(1); // one question, not one more every time
      expect(stream.close).toHaveBeenCalled();
    });

    it('output counts as an answer behind a jump host or a proxy command, whose stream has no bytesRead', async () => {
      client._sock = Object.assign(new EventEmitter(), { writable: true });
      const { state } = start();
      await jest.advanceTimersByTimeAsync(10);
      while (pings.length) pings.shift()!();
      for (let i = 0; i < 30; i++) { // the answer of the next question waits behind the rows
        client._sock.emit('data', Buffer.alloc(1000));
        await jest.advanceTimersByTimeAsync(5000);
      }
      expect(state.text).toBe('');
      await jest.advanceTimersByTimeAsync(40_000);
      expect(state.text).toMatch(/has not answered for 30 seconds/);
      expect(client._sock.listenerCount('data')).toBe(0);
    });

    it('output counts as an answer, and a server that never answered such a question is not judged by it', async () => {
      const { state, abort } = start();
      await jest.advanceTimersByTimeAsync(10);
      await jest.advanceTimersByTimeAsync(120_000);
      expect(state.text).toBe('');
      abort.abort();
      stream.emit('close', null, 'TERM');
      await jest.advanceTimersByTimeAsync(10);
      expect(state.text).toBe('done 0');

      answer();
      const second = start();
      for (let i = 0; i < 30; i++) {
        await jest.advanceTimersByTimeAsync(5000);
        client._sock.bytesRead += 1000;
      }
      expect(second.state.text).toBe('');
      send(START);
      stream.emit('close', 0);
      await jest.advanceTimersByTimeAsync(10);
      expect(second.state.text).toBe('done 0');
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it.each([
    ['needle', {}, 'needle', 700_100],
    ['NEEDLE', {}, 'needle', 700_100],
    ['n[aeiou]{2}dle', { regex: true }, 'needle', 700_100],
    ['edle', { wholeWord: true }, '-edle-', 1_400_207], // not the one inside "needle"
    ['b$', { regex: true }, 'b', 2_100_212],
    ['.*needle', { regex: true }, 'a', 0],
  ])('gives the text around the match of a very long line: %s', async (query, options, expected, at) => {
    const line = `${'a'.repeat(700_100)}needle${'a'.repeat(700_100)} -edle- ${'b'.repeat(700_000)}`;
    expect(line.length).toBe(2_100_214);
    const rows: any[] = [];
    const search = connection.searchFiles('/srv', query, { ...options, onResults: (r) => rows.push(...r) });
    await tick();
    send(`${START}/srv/a.min.js\x001:${line}\r\n`);
    stream.emit('close', 0);
    const [row] = await search;
    expect(row.match!.length).toBeLessThanOrEqual(500);
    expect(row.match).toContain(expected);
    expect([row.cutStart, row.cutEnd]).toEqual([at > 0 ? true : undefined, at < 2_000_000 ? true : undefined]);
    expect(rows).toEqual([row]); // the page gets no more than that either
  });

  it('an expression that JavaScript cannot finish does not stop the editor, however many rows there are', async () => {
    const search = connection.searchFiles('/srv', '(\\w+\\s?)+;!', { regex: true });
    await tick();
    const started = Date.now();
    const line = 'word '.repeat(900) + 'end;';
    send(START + Array.from({ length: 200 }, (_, i) => `/srv/a\x00${i + 1}:${line}\n`).join(''));
    expect(Date.now() - started).toBeLessThan(4000);
    stream.emit('close', 0);
    const result = await search;
    expect(result).toHaveLength(200);
    expect(result[199]).toMatchObject({ line: 200, cutEnd: true });
    expect(line.startsWith(result[199].match!)).toBe(true);
  });

  it('leaves a line of normal length as it is', async () => {
    const search = connection.searchFiles('/srv', 'x', {});
    await tick();
    send(`${START}/srv/a\x001:${'x'.repeat(1000)}\n`);
    stream.emit('close', 0);
    expect(await search).toEqual([{ path: '/srv/a', line: 1, match: 'x'.repeat(1000) }]);
  });

  it('checks the names that are not UTF-8 itself, because find lets them all through', async () => {
    const search = connection.searchFiles('/srv', 'x', { filePattern: '?.log, br?.txt', excludePattern: '**/[!a-z]' });
    await tick();
    send(START);
    for (const name of ['\xe9.log', 'br\xe9.txt', 'caf\xe9.txt', '\xe9/a.log', 'ok.txt']) send(Buffer.from(`/srv/${name}\x001:x\n`, 'latin1'));
    stream.emit('close', 0);
    expect((await search).map((r) => r.path).sort()).toEqual(['/srv/br\ufffd.txt', '/srv/ok.txt', '/srv/\ufffd.log'].sort());
  });

  it('checks the names with a line break too: "." of find does not match one', async () => {
    const search = connection.searchFiles('/srv', 'x', { filePattern: '?.log' });
    await tick();
    send(`${START}/srv/two\nlines.txt\x001:x\n/srv/\n.log\x001:x\n`);
    stream.emit('close', 0);
    expect((await search).map((r) => r.path)).toEqual(['/srv/\n.log']);
  });

  it('finds the rows of a picked file that has a line break in its name', async () => {
    const search = connection.searchFiles('/srv/two\nlines.txt', 'x', {});
    await tick();
    send(`${START}/srv/two\nlines.txt\x001:x\n`);
    stream.emit('close', 0);
    expect((await search).map((r) => r.path)).toEqual(['/srv/two\nlines.txt']);
  });

  it('says that a tool was killed also when it had found exactly as many rows as wanted', async () => {
    const onSkipped = jest.fn();
    const search = connection.searchFiles('/srv', 'x', { maxResults: 1, onLimit: jest.fn(), onSkipped });
    await tick();
    send(`${START}/srv/a\x001:x\n`);
    say(`${START}xargs: grep: terminated by signal 9\n`);
    stream.emit('close', 0);
    expect(await search).toHaveLength(1);
    expect(onSkipped).toHaveBeenCalledWith({ missing: [], unreadable: [], failed: expect.stringContaining('signal 9') });
  });

  it('a tool that was killed is no bad expression', async () => {
    const search = connection.searchFiles('/srv', 'x+', { regex: true });
    await tick();
    send(START);
    say(`${START}xargs: grep: terminated by signal 9\n`);
    stream.emit('close', 0);
    await expect(search).rejects.toThrow('Search failed: grep: terminated by signal 9');
  });

  it('finds the home folder although the login script prints text', async () => {
    const exec = jest.spyOn(connection, 'exec').mockImplementation(async (cmd) => `Welcome!\n${markedOutput(scriptOf(cmd), '/home/u\n')}`);
    expect(await connection.resolveHomePath()).toBe('/home/u');
    exec.mockResolvedValue('');
    expect(await connection.resolveHomePath()).toBe('/home/u');
    exec.mockRestore();
  });

  it('puts many small pieces of output together', async () => {
    const onResults = jest.fn();
    const search = connection.searchFiles('/srv', 'x', { onResults });
    await tick();
    send(START);
    for (let i = 1; i <= 200; i++) send(`/srv/a\x00${i}:x\n`);
    await tick(5);
    expect(onResults.mock.calls.length).toBeLessThan(5);
    stream.emit('close', 0);
    expect(await search).toHaveLength(200);
    expect(onResults.mock.calls.flatMap(([rows]) => rows)).toHaveLength(200);
  });

  it.each([[3, false], [4, true]])('limit 3, the server has %i rows: onLimit called is %s', async (count, called) => {
    const onLimit = jest.fn();
    const onSkipped = jest.fn();
    const rows: any[] = [];
    let settled = false;
    const search = connection.searchFiles('/srv', 'x', { maxResults: 3, onLimit, onSkipped, onResults: (r) => rows.push(...r) });
    void search.then(() => { settled = true; });
    await tick();
    expect(scripts[0]).toContain('4'); // one more row than wanted tells whether there are more
    expect(scripts[0]).toMatch(/head -4|-m 4/);
    send(START + Array.from({ length: count }, (_, i) => `/srv/a\x00${i + 1}:x\n`).join(''));
    await tick(5);
    expect(settled).toBe(called); // no need to wait for the end of the command
    if (called) expect(stream.signal).toHaveBeenCalledWith('TERM');
    say('xargs: grep: terminated by signal 13\n');
    stream.emit('close', 0);
    expect((await search).map((r) => r.line)).toEqual([1, 2, 3]);
    expect(rows.map((r) => r.line)).toEqual([1, 2, 3]);
    expect(onLimit).toHaveBeenCalledTimes(called ? 1 : 0);
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it('counts the files that were read, and does not take the counts for a complaint of a tool', async () => {
    const seen: number[] = [];
    const onSkipped = jest.fn();
    const search = connection.searchFiles('/srv', 'x', { workers: 3, onProgress: (n) => seen.push(n), onSkipped });
    await tick();
    expect(scripts[0]).toContain('SSHLITE_FILES_READ');
    send(START);
    say(`${START}SSHLITE_FILES_READ 100\nSSHLITE_FILES`);
    say(`_READ 20\ngrep: SSHLITE_FILES_READ 5\n/srv/k: Permission denied\n`);
    stream.emit('close', 0);
    await search;
    expect(seen).toEqual([100, 125]);
    expect(onSkipped).toHaveBeenCalledWith({ missing: [], unreadable: ['/srv/k'] });
  });

  it('does not search again after a failure when rows were handed over', async () => {
    (connection as any)._remoteTools = { os: 'linux', nproc: 2, grepFlavor: 'gnu', xargsFlavor: 'gnu', rg: '/usr/bin/rg', degraded: [] };
    const rows: any[] = [];
    const search = connection.searchFiles('/srv', 'x', { nativeTools: 'auto', onResults: (r) => rows.push(...r) });
    const failure = expect(search).rejects.toThrow(/channel broke/);
    await tick();
    send(`${START}/srv/a\x001:x\n`);
    stream.emit('error', new Error('channel broke'));
    await failure;
    expect(rows).toHaveLength(1);
    expect(scripts).toHaveLength(1);
  });

  it('gives no more rows after a cancel, and ends the command', async () => {
    const abort = new AbortController();
    const rows: any[] = [];
    const search = connection.searchFiles('/srv', 'x', { signal: abort.signal, onResults: (r) => rows.push(...r) });
    await tick();
    send(`${START}/srv/a\x001:x\n`);
    send('/srv/a\x002:x\n');
    abort.abort();
    send('/srv/a\x003:x\n');
    expect(stream.signal).toHaveBeenCalledWith('TERM');
    stream.emit('close', null, 'TERM');
    expect(await search).toEqual([]);
    const before = rows.length;
    await tick(150);
    expect(rows).toHaveLength(before);
    expect(rows.every((r) => r.line < 3)).toBe(true);
  });

  it('keeps the number of processes between 1 and 10', async () => {
    (connection as any)._remoteTools = { os: 'linux', nproc: 64, grepFlavor: 'gnu', xargsFlavor: 'gnu', rg: '/usr/bin/rg', degraded: [] };
    for (const [workers, expected] of [[20, 10], [0, 1], [NaN, 1], [2.7, 2]]) {
      const search = connection.searchFiles('/srv', 'x', { nativeTools: 'auto', workers });
      await tick();
      expect(scripts.pop()).toContain(` -j ${expected} `);
      send(START);
      stream.emit('close', 0);
      await search;
    }
  });
});

describe('SSHConnection - execWithExitCode', () => {
  let connection: SSHConnection;
  let stream: any;

  beforeEach(() => {
    connection = new SSHConnection(createMockHostConfig({ host: '10.0.0.1', port: 22, username: 'u' }));
    const { EventEmitter } = require('events');
    stream = new EventEmitter();
    stream.stderr = new EventEmitter();
    stream.end = jest.fn();
    stream.write = jest.fn();
    (connection as any).state = ConnectionState.Connected;
    (connection as any)._client = {};
    (connection as any)._execChannel = jest.fn().mockResolvedValue(stream);
  });

  afterEach(() => {
    (connection as any)._client = null;
    connection.dispose();
  });

  it('returns a non-zero exit code with EMPTY stderr instead of resolving as success', async () => {
    const p = connection.execWithExitCode('exit 3');
    await new Promise((r) => setImmediate(r));
    stream.emit('data', Buffer.from('partial\n'));
    stream.emit('close', 3);
    await expect(p).resolves.toEqual({ stdout: 'partial\n', stderr: '', code: 3 });
  });

  it('returns stderr even when the exit code is 0', async () => {
    const p = connection.execWithExitCode('x');
    await new Promise((r) => setImmediate(r));
    stream.stderr.emit('data', Buffer.from('warn'));
    stream.emit('close', 0);
    await expect(p).resolves.toEqual({ stdout: '', stderr: 'warn', code: 0 });
  });

  it('treats a signal kill (null exit code) as a failure', async () => {
    const p = connection.execWithExitCode('x');
    await new Promise((r) => setImmediate(r));
    stream.emit('close', null, 'KILL');
    expect((await p).code).toBe(255);
  });

  it('T3: a channel closed without exit code and without signal is a failure, not success', async () => {
    (connection as any)._reportsResults = true; // an earlier command came with an exit code
    const p = connection.execWithExitCode('rm -r /data');
    await new Promise((r) => setImmediate(r));
    stream.emit('data', Buffer.from('half'));
    stream.emit('close', undefined);
    const result = await p;
    expect(result.code).toBe(255);
    expect(result.stdout).toBe('half');
    expect(result.stderr).toMatch(/closed the command without reporting a result/);
  });

  it('T3: exec() rejects when the connection is lost before the command finished', async () => {
    const p = connection.exec('ls');
    await new Promise((r) => setImmediate(r));
    stream.emit('data', Buffer.from('half'));
    (connection as any).state = ConnectionState.Disconnected;
    stream.emit('close', null);
    await expect(p).rejects.toThrow(/Connection lost to .* before the command finished/);
  });

  it('T6: closes the input of the command, so a command that reads it ends', async () => {
    const first = connection.exec('cat');
    await new Promise((r) => setImmediate(r));
    expect(stream.end).toHaveBeenCalledTimes(1);
    stream.emit('close', 0);
    await first;
    stream.removeAllListeners();
    const second = connection.execWithExitCode('cat');
    await new Promise((r) => setImmediate(r));
    expect(stream.end).toHaveBeenCalledTimes(2);
    stream.emit('close', 0);
    await second;
  });

  it('exec() keeps tolerating non-zero exit with empty stderr (unchanged semantics)', async () => {
    const p = connection.exec('grep nomatch f');
    await new Promise((r) => setImmediate(r));
    stream.emit('close', 1);
    await expect(p).resolves.toBe('');
  });
});

describe('SSHConnection - port forward tunnel lifecycle', () => {
  const net = require('net');
  const { PassThrough } = require('stream');
  let connection: SSHConnection;
  let forwardOut: jest.Mock;
  let remoteSide: any[];
  const warn = () => (require('../__mocks__/vscode').window.showWarningMessage as jest.Mock);

  const freePort = (): Promise<number> => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const dial = (port: number): Promise<any> => new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  const waitFor = async (cond: () => boolean, ms = 2000): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) { return true; } await new Promise((r) => setTimeout(r, 20)); }
    return cond();
  };

  beforeEach(() => {
    warn().mockClear();
    remoteSide = [];
    connection = new SSHConnection(createMockHostConfig({ host: '10.0.0.1', port: 22, username: 'u', name: 'srv' }));
    forwardOut = jest.fn((_a: string, _b: number, _h: string, _p: number, cb: any) => {
      const s = new PassThrough();
      remoteSide.push(s);
      cb(undefined, s);
    });
    (connection as any).state = ConnectionState.Connected;
    (connection as any)._client = { forwardOut, end: jest.fn(), destroy: jest.fn() };
  });

  afterEach(async () => {
    for (const p of connection.getActiveForwards()) { await connection.stopForward(p); }
    (connection as any)._client = null;
    connection.dispose();
  });

  it('stopForward destroys already-established tunnel sockets', async () => {
    const lp = await freePort();
    await connection.forwardPort(lp, '127.0.0.1', 80);
    const s = await dial(lp);
    s.on('error', () => undefined);
    let closed = false;
    s.on('close', () => { closed = true; });
    await waitFor(() => forwardOut.mock.calls.length === 1);
    await connection.stopForward(lp);
    expect(await waitFor(() => closed)).toBe(true);
    expect(await waitFor(() => remoteSide[0].destroyed)).toBe(true);
  });

  it('disconnect destroys established tunnel sockets', async () => {
    const lp = await freePort();
    await connection.forwardPort(lp, '127.0.0.1', 80);
    const s = await dial(lp);
    s.on('error', () => undefined);
    let closed = false;
    s.on('close', () => { closed = true; });
    await waitFor(() => forwardOut.mock.calls.length === 1);
    await connection.disconnect();
    expect(await waitFor(() => closed)).toBe(true);
  });

  it('warns once per forward (not per connection attempt) when the server refuses the tunnel', async () => {
    forwardOut.mockImplementation((_a: string, _b: number, _h: string, _p: number, cb: any) => {
      cb(new Error('Administratively prohibited'));
    });
    const lp = await freePort();
    await connection.forwardPort(lp, '127.0.0.1', 80);
    for (let i = 0; i < 3; i++) {
      const s = await dial(lp);
      s.on('error', () => undefined);
      await new Promise<void>((r) => s.once('close', () => r()));
    }
    expect(forwardOut).toHaveBeenCalledTimes(3);
    expect(warn()).toHaveBeenCalledTimes(1);
    expect(String(warn().mock.calls[0][0])).toContain('Administratively prohibited');
  });
});

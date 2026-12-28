import { FTPConnection, describeFtpFailure } from './FTPConnection';
import { ConnectionState, AuthenticationError, FTPError, IHostConfig } from '../types';
import { window } from '../__mocks__/vscode';

// --- basic-ftp mock (var-hoisted per @swc/jest rules) ---
var mockAccess = jest.fn();
var mockPwd = jest.fn();
var mockList = jest.fn();
var mockDownloadTo = jest.fn();
var mockUploadFrom = jest.fn();
var mockRemove = jest.fn();
var mockRemoveDir = jest.fn();
var mockEnsureDir = jest.fn();
var mockRename = jest.fn();
var mockCd = jest.fn();
var mockClose = jest.fn();
var mockSocketOnce = jest.fn();
// `closed` reflects basic-ftp marking the client dead after a timeout/connection
// error. A getter (not a plain prop) so the factory reads the live `var` per
// @swc/jest mock-hoisting rules.
var mockClosed = false;

jest.mock('basic-ftp', () => ({
  Client: jest.fn().mockImplementation(() => ({
    ftp: { verbose: false, send: jest.fn(), get socket() { return { once: mockSocketOnce }; } },
    get closed() { return mockClosed; },
    access: mockAccess,
    pwd: mockPwd,
    list: mockList,
    downloadTo: mockDownloadTo,
    uploadFrom: mockUploadFrom,
    remove: mockRemove,
    removeDir: mockRemoveDir,
    ensureDir: mockEnsureDir,
    rename: mockRename,
    cd: mockCd,
    close: mockClose,
  })),
}));

var mockGetSecret = jest.fn();
var mockForgetRejected = jest.fn();
var mockListCredentials = jest.fn().mockReturnValue([]);
var mockDeleteAll = jest.fn();
jest.mock('../services/CredentialService', () => ({
  CredentialService: {
    getInstance: jest.fn().mockReturnValue({
      getCredentialSecret: (...a: unknown[]) => mockGetSecret(...a),
      listCredentials: (...a: unknown[]) => mockListCredentials(...a),
      updateCredentialPassword: jest.fn(),
      setSessionCredential: jest.fn(),
      deleteAll: (...a: unknown[]) => mockDeleteAll(...a),
      forgetRejectedPassword: (...a: unknown[]) => mockForgetRejected(...a),
    }),
  },
}));

function host(overrides: Partial<IHostConfig> = {}): IHostConfig {
  return { id: 'h:21:u', name: 'h', host: 'h', port: 21, username: 'u', source: 'saved', connectionType: 'ftp', ...overrides };
}

const file = (name: string, isDirectory: boolean, extra: Record<string, unknown> = {}) => ({
  name, isDirectory, size: 10, modifiedAt: new Date(0), ...extra,
});

async function connected(h: IHostConfig = host({ anonymous: true })): Promise<FTPConnection> {
  const conn = new FTPConnection(h);
  await conn.connect();
  return conn;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockClosed = false;
  mockAccess.mockResolvedValue(undefined);
  mockPwd.mockResolvedValue('/home/u');
  mockList.mockResolvedValue([]);
  mockUploadFrom.mockResolvedValue(undefined);
  mockRemove.mockResolvedValue(undefined);
  mockRemoveDir.mockResolvedValue(undefined);
  mockEnsureDir.mockResolvedValue(undefined);
  mockRename.mockResolvedValue(undefined);
  mockCd.mockResolvedValue(undefined);
  mockDownloadTo.mockImplementation(async (sink: NodeJS.WritableStream) => {
    sink.write(Buffer.from('hello'));
    (sink as { end: () => void }).end();
  });
  mockGetSecret.mockResolvedValue('secret');
});

describe('FTPConnection', () => {
  it('reports all-false shell capabilities', () => {
    const c = new FTPConnection(host());
    expect(c.capabilities).toEqual({
      type: 'ftp', supportsExec: false, supportsShell: false, supportsPortForward: false,
      supportsNativeWatch: false, supportsSearch: false, supportsServerBackup: false, supportsSudo: false,
    });
  });

  describe('connect', () => {
    it('connects anonymously with empty password and caches the login dir', async () => {
      const conn = await connected(host({ anonymous: true }));
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ host: 'h', port: 21, user: 'anonymous', password: '' }));
      expect(conn.state).toBe(ConnectionState.Connected);
      expect(await conn.resolveHomePath()).toBe('/home/u');
    });

    it('uses explicit FTPS when secure is set', async () => {
      await connected(host({ anonymous: true, secure: true }));
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ secure: true }));
    });

    it('uses plain FTP (secure:false) by default', async () => {
      await connected(host({ anonymous: true }));
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ secure: false }));
    });

    it('maps a 530 login failure to AuthenticationError and sets Error state', async () => {
      mockAccess.mockRejectedValueOnce(Object.assign(new Error('530 Login incorrect'), { code: 530 }));
      const conn = new FTPConnection(host({ anonymous: true }));
      await expect(conn.connect()).rejects.toBeInstanceOf(AuthenticationError);
      expect(conn.state).toBe(ConnectionState.Error);
    });

    /** The server refuses the login in answer to this command. */
    const refuse530 = (command = 'PASS wrong', code = 530, text = 'Login incorrect'): void => {
      mockAccess.mockImplementationOnce(async () => {
        const { Client } = jest.requireMock('basic-ftp');
        const client = Client.mock.results.at(-1).value;
        client.ftp.send(command);
        mockClose.mockImplementationOnce(() => client.ftp.send('QUIT')); // as basic-ftp does
        throw Object.assign(new Error(`${code} ${text}`), { code });
      });
    };

    describe('C4: a failed login never removes the account', () => {
      const credential = { id: 'c1', label: 'Default', type: 'password' as const };
      beforeEach(() => {
        mockForgetRejected.mockReset().mockResolvedValue(true);
        mockDeleteAll.mockReset();
        mockGetSecret.mockResolvedValue('wrong');
      });

      it('drops only the rejected password of the credential that was used', async () => {
        refuse530();
        await expect(new FTPConnection(host(), credential).connect()).rejects.toThrow(/saved password for u@h was removed/);
        expect(mockForgetRejected.mock.calls).toEqual([['h:21:u', 'wrong', 'c1']]);
        expect(mockDeleteAll).not.toHaveBeenCalled();
      });

      it('keeps the password when the server refused the user name before seeing it', async () => {
        refuse530('USER u');
        const error = await new FTPConnection(host(), credential).connect().catch((e) => e);
        expect(error).toBeInstanceOf(AuthenticationError);
        expect(error.message).not.toContain('was removed');
        expect(mockForgetRejected).not.toHaveBeenCalled();
      });

      it('keeps it in a background reconnect', async () => {
        refuse530();
        const conn = new FTPConnection(host(), credential);
        conn.keepSavedPassword = true;
        await expect(conn.connect()).rejects.toBeInstanceOf(AuthenticationError);
        expect(mockForgetRejected).not.toHaveBeenCalled();
        expect(mockDeleteAll).not.toHaveBeenCalled();
      });

      it.each([[430, 'Invalid username or password'], [535, 'Login authentication failed'], [421, 'Login incorrect.']])(
        'takes the answer %i "%s" to the password for a rejected login', async (code, text) => {
          refuse530('PASS wrong', code, text);
          await expect(new FTPConnection(host(), credential).connect()).rejects.toBeInstanceOf(AuthenticationError);
          expect(mockForgetRejected.mock.calls).toEqual([['h:21:u', 'wrong', 'c1']]);
        });

      it('does not take a 421 before the password for a rejected login', async () => {
        refuse530('USER u', 421, 'Login incorrect.');
        const error = await new FTPConnection(host(), credential).connect().catch((e) => e);
        expect(error).not.toBeInstanceOf(AuthenticationError);
        expect(mockForgetRejected).not.toHaveBeenCalled();
      });

      it('does not take another error for a rejected login because of a word in its text', async () => {
        mockAccess.mockRejectedValueOnce(Object.assign(new Error('421 authentication server busy, password not checked'), { code: 421 }));
        const error = await new FTPConnection(host(), credential).connect().catch((e) => e);
        expect(error).not.toBeInstanceOf(AuthenticationError);
        expect(mockForgetRejected).not.toHaveBeenCalled();
        expect(mockDeleteAll).not.toHaveBeenCalled();
      });

      it('N5: Disconnect during the login cancels it and leaves the state Disconnected', async () => {
        let refuse: (e: Error) => void = () => undefined;
        mockAccess.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
        const conn = new FTPConnection(host(), credential);
        const attempt = conn.connect().catch((e) => e);
        await new Promise((r) => setImmediate(r));
        await conn.disconnect();
        refuse(new Error('User closed client during task'));
        expect(await attempt).toMatchObject({ code: 'CANCELLED' });
        expect(conn.state).toBe(ConnectionState.Disconnected);
      });
    });
  });

  describe('file operations', () => {
    it('listFiles maps FileInfo to IRemoteFile, directories first', async () => {
      mockList.mockResolvedValueOnce([
        file('b.txt', false, { user: 'u', group: 'g' }),
        file('adir', true),
      ]);
      const conn = await connected();
      const out = await conn.listFiles('/data');
      expect(out.map((f) => f.name)).toEqual(['adir', 'b.txt']);
      expect(out[0]).toMatchObject({ path: '/data/adir', isDirectory: true, connectionId: 'h:21:u' });
      expect(out[1]).toMatchObject({ path: '/data/b.txt', isDirectory: false, owner: 'u', group: 'g' });
    });

    it('parses rawModifiedAt for LIST-mode servers instead of 1970 (issue #15)', async () => {
      // basic-ftp leaves modifiedAt undefined for LIST servers and exposes only
      // rawModifiedAt. The old code collapsed that to 0 = "56 years ago".
      mockList.mockResolvedValueOnce([
        { name: 'recent.txt', isDirectory: false, size: 5, modifiedAt: undefined, rawModifiedAt: 'Jun 11 14:35' },
        { name: 'old.txt', isDirectory: false, size: 5, modifiedAt: undefined, rawModifiedAt: 'Mar 3 2021' },
        { name: 'nodate.txt', isDirectory: false, size: 5, modifiedAt: undefined, rawModifiedAt: undefined },
      ]);
      const conn = await connected();
      const out = await conn.listFiles('/data');
      const byName = Object.fromEntries(out.map((f) => [f.name, f.modifiedTime]));
      expect(byName['recent.txt']).toBeGreaterThan(0);
      expect(new Date(byName['old.txt']).getFullYear()).toBe(2021);
      expect(byName['nodate.txt']).toBe(0); // genuinely unknown stays 0 (rendered blank)
    });

    it("listFiles resolves '~' to the cached login dir", async () => {
      const conn = await connected();
      await conn.listFiles('~');
      expect(mockList).toHaveBeenLastCalledWith('/home/u');
    });

    it('readFile downloads into a buffer', async () => {
      const conn = await connected();
      const buf = await conn.readFile('/data/x.txt');
      expect(buf.toString()).toBe('hello');
      expect(mockDownloadTo).toHaveBeenCalled();
    });

    it('writeFile uploads the content', async () => {
      const conn = await connected();
      await conn.writeFile('/data/x.txt', Buffer.from('hi'));
      expect(mockUploadFrom).toHaveBeenCalledWith(expect.anything(), '/data/x.txt');
    });

    it('deleteFile uses remove for files and removeDir for directories', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([file('x.txt', false)]); // statRaw of /data/x.txt parent
      await conn.deleteFile('/data/x.txt');
      expect(mockRemove).toHaveBeenCalledWith('/data/x.txt');

      mockList.mockResolvedValueOnce([file('sub', true)]); // statRaw of /data/sub parent
      await conn.deleteFile('/data/sub');
      expect(mockRemoveDir).toHaveBeenCalledWith('/data/sub');
    });

    // issue #17: a 550 reply ("Delete operation failed." / "Failed to open file."
    // / "Remove directory operation failed.") is the server REFUSING the op, almost
    // always a permission/ownership issue on shared hosting. The opaque raw reply
    // must be turned into an actionable message, and a retry is pointless (no sudo
    // over FTP), while the original server text stays visible (true data).
    it('deleteFile wraps a 550 with a permission-aware, actionable message (issue #17)', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([file('test2222.php', false)]); // statRaw says it's a file -> DELE
      mockRemove.mockRejectedValueOnce(Object.assign(new Error('550 Delete operation failed.'), { code: 550 }));

      const err = await conn.deleteFile('/data/test2222.php').then(
        () => { throw new Error('expected rejection'); },
        (e) => e as Error
      );
      expect(err).toBeInstanceOf(FTPError);
      expect(err.message).toContain('550 Delete operation failed.'); // raw server text preserved
      expect(err.message).toMatch(/permission/i);                    // actionable explanation
      expect(err.message).toMatch(/shared hosting/i);
    });

    it('mkdir ensures the dir then restores the working directory', async () => {
      const conn = await connected();
      await conn.mkdir('/data/new');
      expect(mockEnsureDir).toHaveBeenCalledWith('/data/new');
      expect(mockCd).toHaveBeenLastCalledWith('/home/u');
    });

    it('rename maps to the FTP rename command', async () => {
      const conn = await connected();
      await conn.rename('/a', '/b');
      expect(mockRename).toHaveBeenCalledWith('/a', '/b');
    });

    it('stat resolves via the parent listing', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([file('x.txt', false)]);
      const s = await conn.stat('/data/x.txt');
      expect(s).toMatchObject({ name: 'x.txt', path: '/data/x.txt', isDirectory: false });
    });

    it('fileExists is false when the basename is absent from the parent listing', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([file('other', false)]);
      expect(await conn.fileExists('/data/missing')).toBe(false);
    });

    it('throws when listing a missing directory (empty LIST confirmed absent in parent)', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([]); // list('/data/ghost') — server swallows the 550
      mockList.mockResolvedValueOnce([file('other', true)]); // statRaw parent '/data' lacks 'ghost'
      await expect(conn.listFiles('/data/ghost')).rejects.toThrow(/No such directory/);
    });

    it('returns [] for a real empty directory (present in parent listing)', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([]); // list('/data/empty')
      mockList.mockResolvedValueOnce([file('empty', true)]); // statRaw parent '/data' finds it
      expect(await conn.listFiles('/data/empty')).toEqual([]);
    });

    it('returns [] (not an error) when the dir lists empty but its parent is unreadable', async () => {
      const conn = await connected();
      mockList.mockResolvedValueOnce([]); // list('/data/empty') succeeds, empty
      mockList.mockRejectedValueOnce(Object.assign(new Error('550 Permission denied'))); // statRaw parent fails
      // The dir's own LIST succeeded, so trust it; do not surface the parent error.
      expect(await conn.listFiles('/data/empty')).toEqual([]);
    });

    it('returns [] for an empty home dir without a parent round-trip', async () => {
      const conn = await connected(); // home is /home/u
      mockList.mockResolvedValueOnce([]); // list('/home/u')
      expect(await conn.listFiles('/home/u')).toEqual([]);
      expect(mockList).toHaveBeenCalledTimes(1); // statRaw short-circuits home, no parent LIST
    });
  });

  describe('serialization queue', () => {
    it('runs operations one at a time (never concurrently)', async () => {
      const conn = await connected();
      let active = 0;
      let maxActive = 0;
      mockList.mockImplementation(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
        return [file('placeholder', false)]; // non-empty so the missing-dir guard stays out of the way
      });
      await Promise.all([conn.listFiles('/a'), conn.listFiles('/b'), conn.listFiles('/c')]);
      expect(maxActive).toBe(1);
    });
  });

  describe('disconnect', () => {
    it('closes the client and sets Disconnected', async () => {
      const conn = await connected();
      await conn.disconnect();
      expect(mockClose).toHaveBeenCalled();
      expect(conn.state).toBe(ConnectionState.Disconnected);
    });
  });

  describe('stored credential password', () => {
    const cred = () => ({ id: 'c1', type: 'password', label: 'Default' }) as any;

    it('uses a legitimately EMPTY stored password without re-prompting', async () => {
      // Regression: `if (!password)` treated a saved empty password ('') as missing
      // and re-prompted on every connect. Only `undefined` means "no secret stored".
      mockGetSecret.mockResolvedValueOnce('');
      const conn = new FTPConnection(host(), cred());
      await conn.connect();
      expect(window.showInputBox).not.toHaveBeenCalled();
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ user: 'u', password: '' }));
      expect(conn.state).toBe(ConnectionState.Connected);
    });

    it('uses the saved password when connecting from the server row, which passes no credential', async () => {
      mockListCredentials.mockReturnValueOnce([{ id: 'k', type: 'privateKey', label: 'Key' }, cred()]);
      mockGetSecret.mockResolvedValueOnce('saved-pw');
      await new FTPConnection(host()).connect();
      expect(mockGetSecret).toHaveBeenCalledWith('h:21:u', 'c1');
      expect(window.showInputBox).not.toHaveBeenCalled();
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ password: 'saved-pw' }));
    });

    it('prompts only when NO secret is stored (undefined)', async () => {
      mockGetSecret.mockResolvedValueOnce(undefined);
      (window.showInputBox as jest.Mock).mockResolvedValueOnce('typed-pw');
      const conn = new FTPConnection(host(), cred());
      await conn.connect();
      expect(window.showInputBox).toHaveBeenCalled();
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed-pw' }));
    });

    it.each([['saved account', true], ['no account', false]])('Disconnect closes the open question, so the next login can ask (%s)', async (_n, saved) => {
      mockGetSecret.mockResolvedValue(undefined);
      (window.showInputBox as jest.Mock).mockImplementationOnce((_o, token) => new Promise((resolve) => {
        token?.onCancellationRequested(() => resolve(undefined)); // else it stays open for ever
      }));
      const first = new FTPConnection(host(), saved ? cred() : undefined);
      const ended = first.connect().catch((e) => e);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.showInputBox).toHaveBeenCalledTimes(1);
      await first.disconnect();

      (window.showInputBox as jest.Mock).mockResolvedValueOnce('typed-pw');
      await new FTPConnection(host()).connect();
      expect(mockAccess).toHaveBeenCalledTimes(1);
      expect(mockAccess).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed-pw' }));
      expect(await ended).toMatchObject({ code: 'CANCELLED' });
    });
  });

  describe('drop detection on a failed op', () => {
    it('flips to Disconnected when an op fails and the client is closed', async () => {
      // basic-ftp marks the client `closed` after a connection error; the cached-socket
      // close handler can miss a swapped socket (TLS upgrade / reconnect), so the op
      // failure path must reconcile state for ConnectionManager's reconnect logic.
      const conn = await connected();
      const seen: ConnectionState[] = [];
      conn.onStateChange((s) => seen.push(s));
      mockClosed = true;
      mockList.mockRejectedValueOnce(new Error('Server sent FIN packet unexpectedly'));
      await expect(conn.listFiles('/x')).rejects.toThrow(/FTP list failed/);
      expect(conn.state).toBe(ConnectionState.Disconnected);
      expect(seen).toContain(ConnectionState.Disconnected);
    });

    it('stays Connected when an op fails but the client is still open (transient error)', async () => {
      const conn = await connected();
      mockClosed = false;
      mockList.mockRejectedValueOnce(new Error('550 transient failure'));
      await expect(conn.listFiles('/x')).rejects.toThrow();
      expect(conn.state).toBe(ConnectionState.Connected);
    });
  });
});

// issue #17 — the pure error-classifier behind every wrapped FTP op error.
describe('describeFtpFailure', () => {
  it('keeps the label + raw reply and appends a permission hint for code 550', () => {
    const msg = describeFtpFailure('delete', Object.assign(new Error('550 Delete operation failed.'), { code: 550 }));
    expect(msg).toContain('FTP delete failed: 550 Delete operation failed.');
    expect(msg).toMatch(/permission/i);
    expect(msg).toMatch(/shared hosting/i);
    expect(msg).toMatch(/no way to elevate/i);
  });

  it('applies to every op label that can surface a 550 (read, removeDir, write)', () => {
    for (const [label, raw] of [
      ['read', '550 Failed to open file.'],
      ['delete', '550 Remove directory operation failed.'],
      ['write', '550 Could not create file.'],
    ] as const) {
      const msg = describeFtpFailure(label, Object.assign(new Error(raw), { code: 550 }));
      expect(msg).toContain(`FTP ${label} failed: ${raw}`);
      expect(msg).toMatch(/permission/i);
    }
  });

  it('does NOT add the hint for non-550 errors (transient / connection drops)', () => {
    const fin = describeFtpFailure('list', new Error('Server sent FIN packet unexpectedly'));
    expect(fin).toBe('FTP list failed: Server sent FIN packet unexpectedly');
    expect(fin).not.toMatch(/permission/i);

    // 553 (filename not allowed) is a different class — no permission hint.
    const c553 = describeFtpFailure('rename', Object.assign(new Error('553 Could not create file.'), { code: 553 }));
    expect(c553).toBe('FTP rename failed: 553 Could not create file.');
    expect(c553).not.toMatch(/permission/i);
  });

  it('falls back to String(error) when there is no message', () => {
    expect(describeFtpFailure('stat', 'boom')).toBe('FTP stat failed: boom');
  });
});

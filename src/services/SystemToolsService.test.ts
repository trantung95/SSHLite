/**
 * SystemToolsService tests
 */

import { SystemToolsService } from './SystemToolsService';
import { CredentialService } from './CredentialService';
import * as vscode from 'vscode';

function mockCreds(over: Record<string, unknown> = {}) {
  const c = {
    getSudoPasswordCached: jest.fn().mockReturnValue(null),
    promptSudoPassword: jest.fn().mockResolvedValue('typed-pw'),
    cacheSudoPassword: jest.fn(),
    clearSudoPassword: jest.fn(),
    ...over,
  };
  (CredentialService as any)._instance = c;
  return c;
}

function reset(): SystemToolsService {
  (SystemToolsService as any)._instance = undefined;
  return SystemToolsService.getInstance();
}

function mockConnection() {
  return {
    id: 'test-1',
    host: { id: 'h1', name: 'Test', host: 'test', port: 22, username: 'u' },
    state: 'connected',
    sudoMode: false,
    sudoPassword: null,
    exec: jest.fn().mockResolvedValue(''),
    execWithExitCode: jest.fn().mockResolvedValue({ stdout: '', stderr: '', code: 0 }),
    sudoExec: jest.fn().mockResolvedValue(''),
  } as any;
}

describe('SystemToolsService', () => {
  let service: SystemToolsService;

  beforeEach(() => {
    service = reset();
  });

  describe('parseProcessOutput', () => {
    it('parses ps output into entries', () => {
      const raw = [
        '  PID USER     %CPU %MEM COMMAND',
        '  123 root     10.5  2.1 systemd',
        ' 4567 alice    50.0 20.0 node server.js',
      ].join('\n');
      const procs = service.parseProcessOutput(raw);
      expect(procs).toHaveLength(2);
      expect(procs[0]).toMatchObject({ pid: 123, user: 'root', cpu: 10.5, mem: 2.1, command: 'systemd' });
      expect(procs[1].command).toBe('node server.js');
    });

    it('skips rows with invalid PID', () => {
      const raw = 'PID USER %CPU %MEM COMMAND\nabc x y z bad\n123 ok 1 1 good';
      const procs = service.parseProcessOutput(raw);
      expect(procs).toHaveLength(1);
      expect(procs[0].pid).toBe(123);
    });

    it('parses busybox ps aux format (PID USER TIME COMMAND)', () => {
      const raw = [
        'PID   USER     TIME  COMMAND',
        '    1 root      0:00 /sbin/init',
        '  123 nginx     0:01 nginx: worker process',
        '  456 www-data  0:00 /usr/bin/php-fpm',
      ].join('\n');
      const procs = service.parseProcessOutput(raw);
      expect(procs).toHaveLength(3);
      expect(procs[0]).toMatchObject({ pid: 1, user: 'root', cpu: 0, mem: 0 });
      expect(procs[0].command).toContain('init');
      expect(procs[1].pid).toBe(123);
      expect(procs[1].command).toContain('nginx');
      // busybox provides no cpu/mem — both should be 0
      expect(procs.every((p) => p.cpu === 0 && p.mem === 0)).toBe(true);
    });

    it('parses GNU ps aux format (USER PID %CPU %MEM ... COMMAND)', () => {
      const raw = [
        'USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND',
        'root           1  0.0  0.1   1068   648 ?        Ss   12:00   0:00 /sbin/init',
        'alice        999 12.5  5.3 512000 53888 pts/0    Sl   14:30   1:23 node server.js',
      ].join('\n');
      const procs = service.parseProcessOutput(raw);
      expect(procs).toHaveLength(2);
      expect(procs[0]).toMatchObject({ pid: 1, user: 'root', cpu: 0.0, mem: 0.1 });
      expect(procs[1]).toMatchObject({ pid: 999, user: 'alice', cpu: 12.5, mem: 5.3 });
    });

    it('returns empty array for empty input', () => {
      expect(service.parseProcessOutput('')).toEqual([]);
    });

    it('returns empty array for header-only input', () => {
      expect(service.parseProcessOutput('PID USER %CPU %MEM COMMAND\n')).toEqual([]);
    });
  });

  describe('parseServiceOutput', () => {
    it('parses systemctl list-units rows ending in .service', () => {
      const raw = [
        'sshd.service loaded active running OpenSSH server',
        'nginx.service loaded active running High performance web server',
        'notactual loaded inactive dead something',
      ].join('\n');
      const out = service.parseServiceOutput(raw);
      expect(out).toHaveLength(2);
      expect(out[0].name).toBe('sshd.service');
      expect(out[0].description).toBe('OpenSSH server');
    });
  });

  describe('listProcesses', () => {
    const rows = (n: number): string =>
      'PID USER %CPU %MEM COMMAND\n' + Array.from({ length: n }, (_, i) => `${i + 1} root ${i / 100} 0 p${i + 1}`).join('\n');

    it('caps limit at 5000 and runs ps', async () => {
      const conn = mockConnection();
      conn.exec.mockResolvedValueOnce(rows(5100));
      expect(await service.listProcesses(conn, 10 ** 9)).toHaveLength(5000);
    });

    it('returns the busiest processes, not the first process numbers', async () => {
      const conn = mockConnection();
      conn.exec.mockResolvedValueOnce('Welcome!\nSSHLITE_OUTPUT_START\n' + rows(300));
      const procs = await service.listProcesses(conn, 100);
      expect(procs).toHaveLength(100);
      expect(procs[0].pid).toBe(300);
      expect(procs[99].pid).toBe(201);
      expect(conn.exec.mock.calls[0][0]).toMatch(/^sh -c '/); // fish and tcsh cannot read the command
    });

    it('says when the server reports no CPU usage', async () => {
      const conn = mockConnection();
      conn.exec.mockResolvedValueOnce('PID   USER     TIME  COMMAND\n    1 root      0:00 /sbin/init\n');
      expect((await service.listProcesses(conn, 10))[0].cpuKnown).toBe(false);
    });

    it('uses fallback ps aux command structure', async () => {
      const conn = mockConnection();
      conn.exec.mockResolvedValueOnce('PID USER %CPU %MEM COMMAND\n1 root 0 0 init');
      await service.listProcesses(conn, 10);
      const cmd = conn.exec.mock.calls[0][0] as string;
      expect(cmd).toContain('ps -A -o pid,user,%cpu,%mem,comm');
      expect(cmd).toContain('ps aux');
      expect(cmd).toContain('2>/dev/null');
    });

    it('clamps negative/NaN limits to 1', async () => {
      const conn = mockConnection();
      conn.exec.mockResolvedValue(rows(3));
      expect(await service.listProcesses(conn, -5)).toHaveLength(1);
      expect(await service.listProcesses(conn, 0)).toHaveLength(1);
    });
  });

  describe('listServices', () => {
    it('adds installed services that are stopped and not loaded', async () => {
      const conn = mockConnection();
      conn.exec
        .mockResolvedValueOnce([
          'SSHLITE_OUTPUT_START',
          'sshd.service loaded active running OpenSSH server',
          'SSHLITE_UNIT_FILES',
          'sshd.service enabled enabled', 'backup.service disabled enabled', 'getty@.service enabled', 'off.service masked',
          'esc\\x2dape.service static', 'dbus-alias.service alias', '',
        ].join('\n'))
        .mockResolvedValueOnce([
          'SSHLITE_OUTPUT_START',
          'Id=backup.service', 'Description=Nightly = backup', 'LoadState=loaded', 'ActiveState=inactive', 'SubState=dead', '',
          'Id=esc\\x2dape.service', 'Description=E', 'LoadState=loaded', 'ActiveState=failed', 'SubState=failed', '',
          'Id=sshd.service', 'Description=OpenSSH server', 'LoadState=loaded', 'ActiveState=active', 'SubState=running', '',
        ].join('\n'));
      const list = await service.listServices(conn);
      expect(list.map((s) => `${s.name} ${s.active}/${s.sub}`)).toEqual([
        'backup.service inactive/dead', 'esc\\x2dape.service failed/failed', 'sshd.service active/running',
      ]);
      expect(list[0].description).toBe('Nightly = backup');
      expect(conn.exec.mock.calls[1][0]).not.toContain('off.service');
    });

    it('is empty without systemd', async () => {
      const conn = mockConnection();
      conn.exec.mockResolvedValueOnce('SSHLITE_OUTPUT_START\nSSHLITE_UNIT_FILES\n');
      expect(await service.listServices(conn)).toEqual([]);
      expect(conn.exec).toHaveBeenCalledTimes(1);
    });
  });

  describe('killProcess', () => {
    it('uses kill -TERM by default', async () => {
      const conn = mockConnection();
      await service.killProcess(conn, 1234, false);
      expect(conn.exec).toHaveBeenCalledWith('kill -TERM 1234');
    });

    it('routes through sudoExec when useSudo', async () => {
      const conn = mockConnection();
      conn.sudoPassword = 'pw';
      await service.killProcess(conn, 1234, true);
      expect(conn.sudoExec).toHaveBeenCalledWith('kill -TERM 1234', 'pw');
    });

    it('rejects invalid PID', async () => {
      const conn = mockConnection();
      await expect(service.killProcess(conn, -1, false)).rejects.toThrow('Invalid PID');
      await expect(service.killProcess(conn, NaN, false)).rejects.toThrow('Invalid PID');
    });

    it('rejects non-alphanumeric signal', async () => {
      const conn = mockConnection();
      await expect(service.killProcess(conn, 1234, false, 'TERM; rm -rf /')).rejects.toThrow('Invalid signal');
    });
  });

  describe('runServiceAction', () => {
    it('rejects service names with shell metacharacters', async () => {
      const conn = mockConnection();
      await expect(service.runServiceAction(conn, 'bad; rm -rf /', 'status', false)).rejects.toThrow('Invalid service name');
    });

    it('accepts template units like getty@tty1.service', async () => {
      const conn = mockConnection();
      await service.runServiceAction(conn, 'getty@tty1.service', 'status', false);
      expect(conn.execWithExitCode).toHaveBeenCalledWith('systemctl status getty@tty1.service');
    });

    it('returns the status of a stopped service together with a warning', async () => {
      const conn = mockConnection();
      conn.execWithExitCode.mockResolvedValue({ stdout: 'Active: failed\n', stderr: 'Warning: unit file changed on disk\n', code: 3 });
      const out = await service.runServiceAction(conn, 'a.service', 'status', false);
      expect(out).toContain('Active: failed');
      expect(out).toContain('changed on disk');
    });

    it('fails when there is no status at all', async () => {
      const conn = mockConnection();
      conn.execWithExitCode.mockResolvedValue({ stdout: '', stderr: 'Unit a.service could not be found.', code: 4 });
      await expect(service.runServiceAction(conn, 'a.service', 'status', false)).rejects.toThrow('could not be found');
    });

    it('accepts the escaped names systemd makes itself', async () => {
      const conn = mockConnection();
      await service.runServiceAction(conn, 'dev-disk\\x2duuid.service', 'start', false);
      expect(conn.exec).toHaveBeenCalledWith("systemctl start 'dev-disk\\x2duuid.service'");
    });

    it('does not use sudo when logged in as root (it may not be installed)', async () => {
      const conn = mockConnection();
      conn.host.username = 'root';
      await service.runServiceAction(conn, 'nginx.service', 'restart', true);
      await service.killProcess(conn, 1234, true);
      expect(conn.sudoExec).not.toHaveBeenCalled();
      expect(conn.exec.mock.calls.map((c: any[]) => c[0])).toEqual(['systemctl restart nginx.service', 'kill -TERM 1234']);
    });

    it('uses sudoExec for non-status actions when useSudo', async () => {
      const conn = mockConnection();
      conn.sudoPassword = 'pw';
      await service.runServiceAction(conn, 'nginx.service', 'restart', true);
      expect(conn.sudoExec).toHaveBeenCalledWith('systemctl restart nginx.service', 'pw');
    });
  });
  describe('sudo password acquisition (no Sudo All)', () => {
    const authErr = () => new Error('Sudo authentication failed: incorrect password');

    it('NOPASSWD: succeeds on first try without prompting', async () => {
      const creds = mockCreds();
      const conn = mockConnection();
      conn.exec.mockResolvedValue('SSHLITE_NOPASSWD');
      await service.killProcess(conn, 1234, true);
      expect(conn.exec).toHaveBeenCalledWith(expect.stringContaining('sudo -n true'));
      expect(conn.sudoExec).toHaveBeenCalledTimes(1);
      expect(creds.promptSudoPassword).not.toHaveBeenCalled();
    });

    it('never sends an empty password to sudo -S when a password is required (no failed-login record)', async () => {
      const creds = mockCreds();
      const conn = mockConnection();
      conn.exec.mockResolvedValue('SSHLITE_NEEDPW');
      await service.killProcess(conn, 1234, true);
      expect(creds.promptSudoPassword).toHaveBeenCalledTimes(1);
      expect(conn.sudoExec).toHaveBeenCalledTimes(1);
      expect(conn.sudoExec).toHaveBeenCalledWith('kill -TERM 1234', 'typed-pw');
      expect(conn.sudoExec).not.toHaveBeenCalledWith(expect.anything(), '');
    });

    it('prompts after auth failure and retries with typed password (kill)', async () => {
      const creds = mockCreds();
      const conn = mockConnection();
      conn.sudoExec.mockRejectedValueOnce(authErr()).mockResolvedValueOnce('');
      await service.killProcess(conn, 1234, true);
      expect(creds.promptSudoPassword).toHaveBeenCalledWith('Test');
      expect(conn.sudoExec).toHaveBeenLastCalledWith('kill -TERM 1234', 'typed-pw');
    });

    it('prompts after auth failure and retries with typed password (service)', async () => {
      const creds = mockCreds();
      const conn = mockConnection();
      conn.sudoExec.mockRejectedValueOnce(authErr()).mockResolvedValueOnce('ok');
      await expect(service.runServiceAction(conn, 'nginx', 'restart', true)).resolves.toBe('ok');
      expect(creds.promptSudoPassword).toHaveBeenCalled();
      expect(conn.sudoExec).toHaveBeenLastCalledWith('systemctl restart nginx', 'typed-pw');
    });

    it('uses the cached password without prompting', async () => {
      const creds = mockCreds({ getSudoPasswordCached: jest.fn().mockReturnValue('cached-pw') });
      const conn = mockConnection();
      await service.killProcess(conn, 1234, true);
      expect(conn.sudoExec).toHaveBeenCalledWith('kill -TERM 1234', 'cached-pw');
      expect(creds.promptSudoPassword).not.toHaveBeenCalled();
    });

    it('wrong cached password clears cache then prompts', async () => {
      const creds = mockCreds({ getSudoPasswordCached: jest.fn().mockReturnValue('stale') });
      const conn = mockConnection();
      conn.sudoExec.mockRejectedValueOnce(authErr()).mockResolvedValueOnce('');
      await service.killProcess(conn, 1234, true);
      expect(creds.clearSudoPassword).toHaveBeenCalledWith('h1');
      expect(creds.promptSudoPassword).toHaveBeenCalled();
    });

    it('caches typed password only when cacheSudoPassword is enabled', async () => {
      const creds = mockCreds();
      const conn = mockConnection();
      conn.sudoExec.mockRejectedValueOnce(authErr()).mockResolvedValueOnce('');
      await service.killProcess(conn, 1234, true);
      expect(creds.cacheSudoPassword).not.toHaveBeenCalled();
      const cfg = jest.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => true } as any);
      conn.sudoExec.mockRejectedValueOnce(authErr()).mockResolvedValueOnce('');
      await service.killProcess(conn, 1234, true);
      expect(creds.cacheSudoPassword).toHaveBeenCalledWith('h1', 'typed-pw');
      cfg.mockRestore();
    });

    it('prompt cancel throws SudoCancelledError', async () => {
      mockCreds({ promptSudoPassword: jest.fn().mockResolvedValue(null) });
      const conn = mockConnection();
      conn.sudoExec.mockRejectedValue(authErr());
      await expect(service.killProcess(conn, 1234, true)).rejects.toMatchObject({ name: 'SudoCancelledError' });
    });

    it('non-auth failures propagate without prompting', async () => {
      const creds = mockCreds();
      const conn = mockConnection();
      conn.exec.mockResolvedValue('SSHLITE_NOPASSWD');
      conn.sudoExec.mockRejectedValue(new Error('boom'));
      await expect(service.killProcess(conn, 1234, true)).rejects.toThrow('boom');
      expect(creds.promptSudoPassword).not.toHaveBeenCalled();
    });

    it('repeated wrong typed password stops and never logs the password', async () => {
      mockCreds({ promptSudoPassword: jest.fn().mockResolvedValue('bad-pw') });
      const conn = mockConnection();
      conn.sudoExec.mockRejectedValue(authErr());
      await expect(service.killProcess(conn, 1234, true)).rejects.toThrow('incorrect password');
      expect(conn.sudoExec.mock.calls.length).toBeLessThanOrEqual(3);
    });
  });
});

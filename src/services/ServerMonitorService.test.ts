/**
 * ServerMonitorService tests
 *
 * Tests the parsing logic for server status output.
 * Since ServerMonitorService is a singleton that uses SSH connections,
 * we test the parse methods by exposing them through the service's
 * fetchServerStatus behavior using mocked exec results.
 */

import * as vscode from 'vscode';
import { ServerMonitorService, ServerStatus } from './ServerMonitorService';
import { ConnectionManager } from '../connection/ConnectionManager';

// Access private methods for testing parse logic
function getServiceInstance(): ServerMonitorService {
  // Reset singleton
  (ServerMonitorService as any)._instance = undefined;
  return ServerMonitorService.getInstance();
}

/** Add the per-call random part to the section markers, as the server's output has it. */
function withNonce(output: string, nonce: string): string {
  return output.replace(/^===(\w+)===$/gm, `===$1:${nonce}===`);
}

/**
 * Helper: Call the private parseServerStatus method
 */
function parseServerStatus(output: string): ServerStatus {
  const service = getServiceInstance();
  return (service as any).parseServerStatus(withNonce(output, 'testnonce'), 'testnonce');
}

/** Lines written to the Output channel while running a monitor action. */
async function outputOf(run: (service: ServerMonitorService) => Promise<void>): Promise<string> {
  const service = getServiceInstance();
  const lines: string[] = [];
  (service as any).outputChannel = { show: jest.fn(), appendLine: (s: string) => lines.push(s), dispose: jest.fn() };
  await run(service);
  return lines.join('\n');
}

/** A connection whose exec answers by looking at the command (undefined = empty output). */
function fakeConnection(answer: (command: string, nonce: string) => string | undefined): any {
  return {
    id: '10.0.0.1:22:admin',
    host: { name: 'TestServer' },
    exec: jest.fn(async (command: string) => answer(command, command.match(/M=:(\w+)/)?.[1] ?? '') ?? ''),
  };
}

/**
 * Helper: Call the private parseMemoryInfo method
 */
function parseMemoryInfo(content: string): { memoryTotal: number; memoryUsed: number; memoryPercent: number; swapTotal: number; swapUsed: number } {
  const service = getServiceInstance();
  const status: any = {
    memoryTotal: 0,
    memoryUsed: 0,
    memoryPercent: 0,
    swapTotal: 0,
    swapUsed: 0,
  };
  (service as any).parseMemoryInfo(content, status);
  return status;
}

/**
 * Helper: Call the private parseDiskUsage method
 */
function parseDiskUsage(content: string): Array<{
  filesystem: string; size: string; used: string; available: string; percent: number; mountPoint: string;
}> {
  const service = getServiceInstance();
  return (service as any).parseDiskUsage(content);
}

/**
 * Helper: Call the private parseProcessList method
 */
function parseProcessList(content: string): Array<{
  pid: number; user: string; cpu: number; mem: number; vsz: number; rss: number; stat: string; time: string; command: string;
}> {
  const service = getServiceInstance();
  return (service as any).parseProcessList(content);
}

describe('ServerMonitorService', () => {
  describe('getInstance', () => {
    it('should return singleton instance', () => {
      const instance1 = ServerMonitorService.getInstance();
      const instance2 = ServerMonitorService.getInstance();
      expect(instance1).toBe(instance2);
    });
  });

  describe('parseServerStatus', () => {
    it('should parse hostname', () => {
      const output = '===HOSTNAME===\nmy-server\n===UPTIME===\n';
      const status = parseServerStatus(output);
      expect(status.hostname).toBe('my-server');
    });

    it('should parse uptime output', () => {
      const output = '===UPTIME===\n 14:32:01 up 45 days, 3:21, 2 users, load average: 0.15, 0.10, 0.05\n';
      const status = parseServerStatus(output);
      expect(status.uptime).toContain('up 45 days');
    });

    it('should extract load average from uptime', () => {
      const output = '===UPTIME===\n 14:32:01 up 45 days, load average: 1.25, 0.80, 0.45\n';
      const status = parseServerStatus(output);
      expect(status.loadAverage).toBe('1.25');
    });

    it('should parse loadavg from /proc/loadavg', () => {
      const output = '===LOADAVG===\n0.52 0.48 0.45 1/234 5678\n';
      const status = parseServerStatus(output);
      expect(status.loadAverage).toBe('0.52 0.48 0.45');
    });

    it('should parse memory section', () => {
      const output = '===MEMORY===\n              total        used        free      shared  buff/cache   available\nMem:     8388608     4194304     2097152      524288     2097152     3670016\nSwap:    2097152      524288     1572864\n';
      const status = parseServerStatus(output);
      expect(status.memoryTotal).toBe(8388608);
      expect(status.memoryUsed).toBe(4194304);
      expect(status.memoryPercent).toBe(50);
      expect(status.swapTotal).toBe(2097152);
      expect(status.swapUsed).toBe(524288);
    });

    it('should parse disk section', () => {
      const output = '===DISK===\n/dev/sda1       50G   25G   25G  50% /\n/dev/sdb1      100G   80G   20G  80% /data\n';
      const status = parseServerStatus(output);
      expect(status.diskUsage).toHaveLength(2);
      expect(status.diskUsage[0].mountPoint).toBe('/');
      expect(status.diskUsage[0].percent).toBe(50);
      expect(status.diskUsage[1].mountPoint).toBe('/data');
      expect(status.diskUsage[1].percent).toBe(80);
    });

    it('should parse processes section', () => {
      const output = '===TOP_PROCS===\nUSER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND\nroot         1  0.0  0.1 169936 11768 ?        Ss   Jan01   5:23 /sbin/init\nmysql     1234 15.2  8.5 1234567 890123 ?      Sl   Jan02  100:23 /usr/bin/mysqld\n';
      const status = parseServerStatus(output);
      expect(status.topProcesses).toHaveLength(2);
      expect(status.topProcesses[0].pid).toBe(1);
      expect(status.topProcesses[0].user).toBe('root');
      expect(status.topProcesses[0].command).toBe('/sbin/init');
      expect(status.topProcesses[1].pid).toBe(1234);
      expect(status.topProcesses[1].cpu).toBe(15.2);
      expect(status.topProcesses[1].mem).toBe(8.5);
    });

    it('should parse network connections count', () => {
      const output = '===CONNECTIONS===\n42\n';
      const status = parseServerStatus(output);
      expect(status.networkConnections).toBe(42);
    });

    it('should derive zombie count from zombie list', () => {
      const output = [
        '===ZOMBIE_LIST===',
        '12345 100 www-data Z+ defunct',
        '12346 100 root Zs other',
      ].join('\n');
      const status = parseServerStatus(output);
      expect(status.zombieProcesses).toBe(2);
      expect(status.zombieProcessList).toHaveLength(2);
    });

    it('should have zero zombies when list is empty', () => {
      const output = '===ZOMBIE_LIST===\n\n';
      const status = parseServerStatus(output);
      expect(status.zombieProcesses).toBe(0);
      expect(status.zombieProcessList).toEqual([]);
    });

    it('should parse complete server output', () => {
      const output = [
        '===HOSTNAME===', 'hybr8-prod-web-01',
        '===UPTIME===', ' 10:00:00 up 30 days, load average: 2.50, 2.00, 1.50',
        '===LOADAVG===', '2.50 2.00 1.50 5/300 12345',
        '===MEMORY===', '              total        used        free\nMem:     16000000     12000000      4000000\nSwap:     4000000      1000000      3000000',
        '===DISK===', '/dev/sda1       100G   85G   15G  85% /',
        '===TOP_PROCS===', 'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\nroot 1 0.1 0.2 100 200 ? Ss Jan01 1:00 /sbin/init',
        '===CONNECTIONS===', '15',
        '===ZOMBIE_LIST===', '',
      ].join('\n');

      const status = parseServerStatus(output);
      expect(status.hostname).toBe('hybr8-prod-web-01');
      expect(status.memoryTotal).toBe(16000000);
      expect(status.memoryUsed).toBe(12000000);
      expect(status.memoryPercent).toBe(75);
      expect(status.diskUsage).toHaveLength(1);
      expect(status.topProcesses).toHaveLength(1);
      expect(status.networkConnections).toBe(15);
      expect(status.zombieProcesses).toBe(0);
    });

    it('should handle empty output gracefully', () => {
      const status = parseServerStatus('');
      expect(status.hostname).toBe('');
      expect(status.memoryTotal).toBe(0);
      expect(status.diskUsage).toEqual([]);
      expect(status.topProcesses).toEqual([]);
    });
  });

  describe('parseMemoryInfo', () => {
    it('should parse Mem line', () => {
      const content = 'Mem:     8000000     5000000     3000000';
      const result = parseMemoryInfo(content);
      expect(result.memoryTotal).toBe(8000000);
      expect(result.memoryUsed).toBe(5000000);
    });

    it('should calculate memory percentage', () => {
      const content = 'Mem:     10000     7500     2500';
      const result = parseMemoryInfo(content);
      expect(result.memoryPercent).toBe(75);
    });

    it('should parse Swap line', () => {
      const content = 'Swap:    4000000     1000000     3000000';
      const result = parseMemoryInfo(content);
      expect(result.swapTotal).toBe(4000000);
      expect(result.swapUsed).toBe(1000000);
    });

    it('should parse both Mem and Swap', () => {
      const content = [
        '              total        used        free',
        'Mem:     16000000    12000000     4000000',
        'Swap:     8000000     2000000     6000000',
      ].join('\n');
      const result = parseMemoryInfo(content);
      expect(result.memoryTotal).toBe(16000000);
      expect(result.memoryUsed).toBe(12000000);
      expect(result.swapTotal).toBe(8000000);
      expect(result.swapUsed).toBe(2000000);
    });

    it('should handle zero total memory', () => {
      const content = 'Mem:     0     0     0';
      const result = parseMemoryInfo(content);
      expect(result.memoryPercent).toBe(0); // Should not divide by zero
    });

    it('should handle header line without crashing', () => {
      const content = '              total        used        free\nMem:     8000     4000     4000';
      const result = parseMemoryInfo(content);
      expect(result.memoryTotal).toBe(8000);
    });
  });

  describe('parseDiskUsage', () => {
    it('should parse single disk line', () => {
      const content = '/dev/sda1       50G   25G   25G  50% /';
      const disks = parseDiskUsage(content);
      expect(disks).toHaveLength(1);
      expect(disks[0]).toEqual({
        filesystem: '/dev/sda1',
        size: '50G',
        used: '25G',
        available: '25G',
        percent: 50,
        mountPoint: '/',
      });
    });

    it('should parse multiple disk lines', () => {
      const content = [
        '/dev/sda1       50G   25G   25G  50% /',
        '/dev/sdb1      100G   80G   20G  80% /data',
        '/dev/sdc1      500G  100G  400G  20% /backup',
      ].join('\n');
      const disks = parseDiskUsage(content);
      expect(disks).toHaveLength(3);
      expect(disks[0].mountPoint).toBe('/');
      expect(disks[1].mountPoint).toBe('/data');
      expect(disks[2].mountPoint).toBe('/backup');
    });

    it('should skip non-/dev lines', () => {
      const content = [
        'Filesystem      Size  Used Avail Use% Mounted on',
        '/dev/sda1       50G   25G   25G  50% /',
        'tmpfs           4.0G     0  4.0G   0% /dev/shm',
      ].join('\n');
      const disks = parseDiskUsage(content);
      expect(disks).toHaveLength(1);
    });

    it('should handle empty content', () => {
      const disks = parseDiskUsage('');
      expect(disks).toEqual([]);
    });

    it('should parse high usage disks', () => {
      const content = '/dev/sda1       50G   48G    2G  96% /';
      const disks = parseDiskUsage(content);
      expect(disks[0].percent).toBe(96);
    });
  });

  describe('parseProcessList', () => {
    it('should skip the header line', () => {
      const content = [
        'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND',
        'root         1  0.0  0.1 169936 11768 ?        Ss   Jan01   5:23 /sbin/init',
      ].join('\n');
      const procs = parseProcessList(content);
      expect(procs).toHaveLength(1);
    });

    it('should parse process columns correctly', () => {
      const content = [
        'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND',
        'mysql     1234 15.2  8.5 1234567 890123 ?      Sl   Jan02  100:23 /usr/bin/mysqld --user=mysql',
      ].join('\n');
      const procs = parseProcessList(content);
      expect(procs[0]).toEqual({
        pid: 1234,
        user: 'mysql',
        cpu: 15.2,
        mem: 8.5,
        vsz: 1234567,
        rss: 890123,
        stat: 'Sl',
        time: '100:23',
        command: '/usr/bin/mysqld --user=mysql',
      });
    });

    it('should handle commands with spaces', () => {
      const content = [
        'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND',
        'www  5678  2.5  3.0 500000 100000 ? Sl Jan01 10:00 /usr/bin/node /app/server.js --port 3000',
      ].join('\n');
      const procs = parseProcessList(content);
      expect(procs[0].command).toBe('/usr/bin/node /app/server.js --port 3000');
    });

    it('should handle multiple processes', () => {
      const content = [
        'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND',
        'root 1 0.0 0.1 100 200 ? Ss Jan01 1:00 /sbin/init',
        'mysql 100 5.0 10.0 500 1000 ? Sl Jan01 50:00 mysqld',
        'nginx 200 2.0 1.0 300 500 ? Sl Jan01 20:00 nginx: master',
      ].join('\n');
      const procs = parseProcessList(content);
      expect(procs).toHaveLength(3);
      expect(procs[0].pid).toBe(1);
      expect(procs[1].pid).toBe(100);
      expect(procs[2].pid).toBe(200);
    });

    it('should handle empty content', () => {
      const procs = parseProcessList('');
      expect(procs).toEqual([]);
    });

    it('should skip lines with too few columns', () => {
      const content = [
        'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND',
        'short line',
        'root 1 0.0 0.1 100 200 ? Ss Jan01 1:00 /sbin/init',
      ].join('\n');
      const procs = parseProcessList(content);
      expect(procs).toHaveLength(1);
    });
  });

  describe('quickStatus', () => {
    it('should call exec with combined diagnostic command', async () => {
      const service = getServiceInstance();
      const mockConnection = {
        host: { name: 'TestServer' },
        exec: jest.fn().mockResolvedValue(
          '===UPTIME===\nup 10 days\n===MEMORY===\nMem: 8000 4000 4000\n'
        ),
      } as any;

      await service.quickStatus(mockConnection);

      expect(mockConnection.exec).toHaveBeenCalledTimes(1);
      const command = mockConnection.exec.mock.calls[0][0];
      expect(command).toContain('uptime');
      expect(command).toContain('free -h');
      expect(command).toContain('df -kP');
    });

    it('should handle exec error', async () => {
      const service = getServiceInstance();
      const mockConnection = {
        host: { name: 'TestServer' },
        exec: jest.fn().mockRejectedValue(new Error('Connection lost')),
      } as any;

      // Should not throw
      await service.quickStatus(mockConnection);
    });
  });

  describe('diagnoseSlowness', () => {
    it('should detect high load', async () => {
      const service = getServiceInstance();
      // Build mock that responds to multiple exec calls
      const execMock = jest.fn()
        .mockResolvedValueOnce('8.50 7.00 5.00\n2') // load + nproc
        .mockResolvedValueOnce('Mem:  8000  7500  500  100  0  500\nSwap: 2000  100  1900')
        .mockResolvedValueOnce('5') // I/O wait
        .mockResolvedValueOnce('50% /\n20% /data')
        .mockResolvedValueOnce('root 1 1.0 0.1 100 200 ? Ss Jan01 1:00 /sbin/init')
        .mockResolvedValueOnce('root 1 0.1 1.0 100 200 ? Ss Jan01 1:00 /sbin/init')
        .mockResolvedValueOnce('TCP: 100');

      const mockConnection = {
        host: { name: 'SlowServer' },
        exec: execMock,
      } as any;

      await service.diagnoseSlowness(mockConnection);

      // Should have called exec multiple times for diagnostics
      expect(execMock).toHaveBeenCalled();
    });

    it('should handle diagnosis error', async () => {
      const service = getServiceInstance();
      const mockConnection = {
        host: { name: 'TestServer' },
        exec: jest.fn().mockRejectedValue(new Error('Timeout')),
      } as any;

      // Should not throw
      await service.diagnoseSlowness(mockConnection);
    });
  });

  describe('zombie list parsing', () => {
    it('should parse zombie process list', () => {
      const output = [
        '===ZOMBIE_LIST===',
        '12345 100 www-data Z+ <defunct>',
        '12346 100 www-data Z+ apache2',
      ].join('\n');
      const status = parseServerStatus(output);
      expect(status.zombieProcessList).toHaveLength(2);
      expect(status.zombieProcessList[0].pid).toBe(12345);
      expect(status.zombieProcessList[0].ppid).toBe(100);
      expect(status.zombieProcessList[0].user).toBe('www-data');
    });

    it('should handle empty zombie list', () => {
      const output = '===ZOMBIE_LIST===\n\n';
      const status = parseServerStatus(output);
      expect(status.zombieProcessList).toEqual([]);
    });
  });

  describe('section markers', () => {
    it('ignores markers in the monitor command itself when it shows up in the process list', () => {
      const output = [
        '===HOSTNAME===', 'web-01',
        '===TOP_PROCS===',
        'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND',
        'bob 9 0.0 0.0 1 1 ? S 10:00 0:00 sh -c echo "===HOSTNAME==="; hostname; echo "===LOADAVG:other==="',
        '===CONNECTIONS===', '3',
      ].join('\n');
      const status = parseServerStatus(output);
      expect(status.hostname).toBe('web-01');
      expect(status.loadAverage).toBe('');
      expect(status.topProcesses).toHaveLength(1);
      expect(status.networkConnections).toBe(3);
    });

    it('uses a new random marker for every call and hides its own processes', async () => {
      const service = getServiceInstance();
      const nonces: string[] = [];
      const connection = fakeConnection((command, nonce) => {
        nonces.push(nonce);
        return withNonce([
          '===TOP_PROCS===',
          'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND',
          'bob 9 99.0 0.0 1 1 ? S 10:00 0:00 ps aux --sort=-%cpu',
          `bob 8 98.0 0.0 1 1 ? S 10:00 0:00 sh -c LC_ALL=C; M=:${nonce}; echo`,
          'bob 7 1.0 0.0 1 1 ? S 10:00 0:00 node app.js',
        ].join('\n'), nonce);
      });
      const status = await (service as any).fetchServerStatus(connection, 'cpu', 10);
      await (service as any).fetchServerStatus(connection, 'cpu', 10);
      expect(status.topProcesses.map((p: any) => p.command)).toEqual(['node app.js']);
      expect(nonces[0]).toMatch(/^[0-9a-f]{16,}$/);
      expect(nonces[1]).not.toBe(nonces[0]);
      expect(connection.exec).toHaveBeenCalledTimes(2); // one round trip per refresh
    });
  });

  describe('commands', () => {
    it('run in sh with untranslated output, on one line', async () => {
      const connection = fakeConnection(() => '');
      await outputOf(async (s) => {
        await s.quickStatus(connection);
        await s.diagnoseSlowness(connection);
        await s.watchStatus(connection, 2);
        await s.checkService(connection, 'nginx');
        await s.listServices(connection);
        await s.recentLogs(connection);
        await s.networkDiagnostics(connection);
        await (s as any).fetchServerStatus(connection);
      });
      expect(connection.exec.mock.calls.length).toBeGreaterThanOrEqual(8);
      for (const [command] of connection.exec.mock.calls) {
        expect(command).toMatch(/^sh -c 'L=\$LC_ALL; LC_ALL=C; export LC_ALL; /);
        expect(command).not.toContain('\n');
        expect(command).not.toContain('&>');
      }
    });

    it.each(['nginx; touch /tmp/x', '$(id)', '-H evil@host', 'a b', '../x', ''])('checkService refuses %j', async (name) => {
      const connection = fakeConnection(() => '');
      const out = await outputOf((s) => s.checkService(connection, name));
      expect(connection.exec).not.toHaveBeenCalled();
      expect(out).toContain('is not a service name');
    });

    it.each(['nginx', 'getty@tty1.service', 'php*', ' ssh '])('checkService accepts %j', async (name) => {
      const connection = fakeConnection(() => 'active');
      await outputOf((s) => s.checkService(connection, name));
      expect(connection.exec.mock.calls[0][0]).toMatch(new RegExp(` 'sh' '${name.trim().replace('*', '\\*')}'$`));
    });
  });

  describe('servers without GNU tools', () => {
    const BUSYBOX = [
      'PID   PPID  USER     VSZ  RSS  TIME  STAT COMMAND',
      '    1     0 root     1628  880  0:00 S    /sbin/init',
      '   20     1 app      1.5g 512m  9:59 R    node my app.js',
      '   21     1 root     1628    4  0:00 S <  nice thing',
    ].join('\n');

    it('reads a busybox process list, with CPU as not measured', () => {
      const procs = parseProcessList(BUSYBOX);
      expect(procs).toHaveLength(3);
      expect(procs[1]).toEqual({
        pid: 20, user: 'app', cpu: null, mem: null, vsz: 1572864, rss: 524288, stat: 'R', time: '9:59', command: 'node my app.js',
      });
      expect(procs[2]).toMatchObject({ stat: 'S <', command: 'nice thing' });
    });

    it('reads the plain busybox list (PID USER TIME COMMAND)', () => {
      expect(parseProcessList('PID   USER     TIME  COMMAND\n    1 root      0:01 init')[0])
        .toMatchObject({ pid: 1, user: 'root', cpu: null, rss: null, command: 'init' });
    });

    it('fills in the memory share and orders by memory when CPU is unknown', async () => {
      const service = getServiceInstance();
      const status: ServerStatus = await (service as any).fetchServerStatus(fakeConnection((_c, nonce) => withNonce(
        `===MEMORY===\nMem: 1073741824 1 1\n===TOP_PROCS===\n${BUSYBOX}\n===CONNECTIONS===\n`, nonce)), 'cpu', 2);
      expect(status.topProcesses.map(p => [p.pid, p.cpu, p.mem])).toEqual([[20, null, 50], [1, null, 0.1]]);
      expect(status.networkConnections).toBeNull();
    });

    it('sorts a BSD/macOS list, whose ps cannot sort', async () => {
      const service = getServiceInstance();
      const status: ServerStatus = await (service as any).fetchServerStatus(fakeConnection((_c, nonce) => withNonce([
        '===TOP_PROCS===',
        'USER               PID  %CPU %MEM      VSZ    RSS   TT  STAT STARTED      TIME COMMAND',
        'root                 1   0.0  0.1 34000000   9000   ??  Ss   Tue09AM   1:00.00 /sbin/launchd',
        'me                 700  80.5  2.0 35000000 300000   ??  R    10:23AM   0:10.00 /Applications/My App.app/x',
      ].join('\n'), nonce)), 'cpu', 1);
      expect(status.topProcesses).toHaveLength(1);
      expect(status.topProcesses[0]).toMatchObject({ pid: 700, cpu: 80.5, command: '/Applications/My App.app/x' });
    });

    it('diagnosis says what it could not measure instead of "healthy"', async () => {
      const out = await outputOf((s) => s.diagnoseSlowness(fakeConnection((c) => {
        if (c.includes('/proc/loadavg')) return '0.10 0.20 0.30 1/50 99\n4\n';
        if (c.includes('free -m')) return '              total        used        free      shared  buff/cache   available\nMem:          10000        5000        1000           0        4000        5000\nSwap:             0           0           0\n';
        if (c.includes('ps -o')) return BUSYBOX;
        return '';
      })));
      expect(out).not.toMatch(/NaN|undefined|healthy/);
      expect(out).toContain('I/O Wait: not available');
      expect(out).toContain('No issues found by the checks that could run.');
      expect(out).toContain('Could not be checked on this server: I/O wait, disk space, CPU use per process.');
      expect(out).toContain('5.1% - node my app.js');
    });
  });

  describe('diagnoseSlowness on a measurable server', () => {
    const answers = (io: string) => (c: string): string | undefined => {
      if (c.includes('/proc/loadavg')) return '0.10 0.20 0.30 1/50 99\n4\n';
      if (c.includes('free -m')) return 'total used free shared buff/cache available\nMem: 1000 500 100 0 400 500\nSwap: 0 0 0\n';
      if (c.includes('/proc/stat')) return io;
      if (c.includes('df -kP')) return '/dev/sda1 104857600 99614720 5242880 95% /mnt/My Backup\n';
      if (c.includes('ps aux')) return 'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\nroot 1 0.0 0.1 1 1 ? S 1 1 init\n';
      return undefined;
    };

    it('measures I/O wait from /proc/stat and names mount points with spaces in full', async () => {
      const out = await outputOf((s) => s.diagnoseSlowness(fakeConnection(answers('cpu 100 0 100 1000 50 0 0 0 0 0\ncpu 110 0 110 1050 80 0 0 0 0 0\n'))));
      expect(out).toContain('I/O Wait: 30%');
      expect(out).toContain('HIGH I/O WAIT: 30%');
      expect(out).toContain('DISK FULL: /mnt/My Backup at 95%');
      expect(out).not.toContain('Could not be checked');
    });
  });

  describe('parseDiskUsage with df -kP', () => {
    it('keeps spaces in the mount point and shows readable sizes', () => {
      expect(parseDiskUsage('/dev/sdb1    104857600 99614720   5242880      95% /mnt/My Backup')).toEqual([
        { filesystem: '/dev/sdb1', size: '100G', used: '95G', available: '5.0G', percent: 95, mountPoint: '/mnt/My Backup' },
      ]);
    });
  });

  describe('quickStatus output', () => {
    it('counts zombies as reported, without subtracting one', async () => {
      const out = await outputOf((s) => s.quickStatus(fakeConnection((_c, nonce) =>
        withNonce('===CONNECTIONS===\n\n===ZOMBIES===\n1\n', nonce))));
      expect(out).toContain('Zombie Processes: 1');
      expect(out).toContain('Network Connections: not available');
    });
  });

  describe('live monitor panel', () => {
    async function openPanel(connection: any): Promise<any> {
      const service = getServiceInstance();
      await service.openLiveMonitorPanel(connection);
      return (vscode.window.createWebviewPanel as jest.Mock).mock.results.slice(-1)[0].value;
    }

    afterEach(() => jest.restoreAllMocks());

    it('has a content security policy and no inline event handlers', async () => {
      const connection = fakeConnection(() => '');
      connection.host.name = '<img src=x onerror=alert(1)>';
      const panel = await openPanel(connection);
      const html: string = panel.webview.html;
      const nonce = html.match(/script-src 'nonce-(\w+)'/)![1];
      expect(html).toContain("default-src 'none'");
      expect(html.match(/<script[^>]*>/g)).toEqual([`<script nonce="${nonce}">`]);
      expect(html).not.toMatch(/\son\w+="/);
      expect(html).not.toContain('<img');
      panel._fireDispose();
    });

    it.each([
      { command: 'setProcessCount', count: '1; touch /tmp/x; echo ' },
      { command: 'setProcessCount', count: 1e9 },
      { command: 'setProcessCount', count: 2.5 },
      { command: 'setSortBy', sortBy: 'cpu; touch /tmp/x' },
    ])('ignores %j', async (message) => {
      const connection = fakeConnection(() => '');
      const panel = await openPanel(connection);
      connection.exec.mockClear();
      panel._fireMessage(message);
      await new Promise((r) => setImmediate(r));
      expect(connection.exec).not.toHaveBeenCalled();
      panel._fireMessage({ command: 'setProcessCount', count: 20 });
      await new Promise((r) => setImmediate(r));
      expect(connection.exec).toHaveBeenCalledTimes(1);
      expect(connection.exec.mock.calls[0][0]).not.toContain('/tmp/x');
      panel._fireDispose();
    });

    it('uses the new connection of the same id after a reconnect', async () => {
      const old = fakeConnection(() => '');
      const panel = await openPanel(old);
      old.exec.mockClear();
      const fresh = fakeConnection(() => '');
      jest.spyOn(ConnectionManager.getInstance(), 'getConnection').mockImplementation((id) => (id === old.id ? fresh : undefined));
      panel._fireMessage({ command: 'refresh' });
      await new Promise((r) => setImmediate(r));
      expect(fresh.exec).toHaveBeenCalledTimes(1);
      expect(old.exec).not.toHaveBeenCalled();
      panel._fireDispose();
    });
  });
});

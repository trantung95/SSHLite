import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { assertCapability } from '../utils/capabilityGuard';
import { CredentialService } from './CredentialService';
import { infoLog } from '../utils/diagnosticLog';
import { outputAfterMarker, shCommandWithMarker } from '../utils/remoteShell';
import { isWindowsServer } from '../utils/windowsServer';
import { killWindowsProcess, readWindowsProcesses, readWindowsServices, runWindowsServiceAction } from './windowsSystem';

/** Thrown when the user dismisses the sudo password prompt. Callers should treat it as a silent cancel. */
export class SudoCancelledError extends Error {
  constructor() {
    super('Sudo cancelled: no password provided');
    this.name = 'SudoCancelledError';
  }
}

function isSudoAuthFailure(err: unknown): boolean {
  return /incorrect password/i.test((err as Error)?.message ?? '');
}

/** Unit names, including systemd's own escapes such as "\x2d". */
const SERVICE_NAME = /^(?:[a-zA-Z0-9@._\-:]|\\x[0-9a-fA-F]{2})+$/;

/** root needs no sudo, and minimal servers do not even have it installed. */
function isRoot(connection: SSHConnection): boolean {
  return connection.host.username === 'root';
}

export interface ProcessEntry {
  pid: number;
  user: string;
  cpu: number;
  mem: number;
  command: string;
  /**
   * False when the server's ps has no CPU column (busybox): cpu and mem are then 0. On Windows
   * false for a process whose CPU use this account may not read: cpu is then 0.
   */
  cpuKnown: boolean;
}

/** The states of Windows services in the words systemd uses. */
const WINDOWS_STATES: Record<string, [active: string, sub: string]> = {
  Running: ['active', 'running'],
  Stopped: ['inactive', 'stopped'],
  Paused: ['active', 'paused'],
  StartPending: ['activating', 'start-pending'],
  StopPending: ['deactivating', 'stop-pending'],
  PausePending: ['active', 'pause-pending'],
  ContinuePending: ['active', 'continue-pending'],
};

export interface ServiceEntry {
  name: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

/**
 * System-level actions layered on top of `ServerMonitorService`'s read-only
 * displays: interactive process kill and systemctl start/stop/restart.
 */
export class SystemToolsService {
  private static _instance: SystemToolsService;

  private constructor() {}

  static getInstance(): SystemToolsService {
    if (!SystemToolsService._instance) {
      SystemToolsService._instance = new SystemToolsService();
    }
    return SystemToolsService._instance;
  }

  parseProcessOutput(output: string): ProcessEntry[] {
    const rawLines = output.trim().split('\n');
    if (rawLines.length < 2) { return []; }
    const headerLine = rawLines[0].trim().toLowerCase();
    const dataLines = rawLines.slice(1);
    const entries: ProcessEntry[] = [];

    // Detect format by checking header:
    // GNU ps -eo:       "  PID USER %CPU %MEM COMMAND"  → pid first, 5+ cols with cpu/mem
    // GNU ps aux Linux: "USER         PID %CPU ..."     → user first, cpu at col 2
    // busybox ps aux:   "PID   USER     TIME  COMMAND"  → pid first, no cpu/mem (TIME at col 2)
    const userFirst = headerLine.startsWith('user');
    const isBusybox = !userFirst && (headerLine.includes('time') && !headerLine.includes('%cpu') && !headerLine.includes('pcpu'));

    for (const line of dataLines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) { continue; }

      let pid: number;
      let user: string;
      let cpu = 0;
      let mem = 0;
      let command: string;

      if (userFirst) {
        // GNU ps aux: USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND
        user = parts[0];
        pid = Number(parts[1]);
        cpu = parseFloat(parts[2]) || 0;
        mem = parseFloat(parts[3]) || 0;
        command = parts.slice(10).join(' ') || parts[parts.length - 1];
      } else if (isBusybox) {
        // busybox ps aux: PID USER TIME COMMAND (no cpu/mem)
        pid = Number(parts[0]);
        user = parts[1];
        // skip TIME at parts[2], command starts at parts[3]
        command = parts.slice(3).join(' ') || parts[2];
      } else {
        // GNU ps -eo: PID USER %CPU %MEM COMMAND
        pid = Number(parts[0]);
        user = parts[1];
        cpu = parseFloat(parts[2]) || 0;
        mem = parseFloat(parts[3]) || 0;
        command = parts.slice(4).join(' ');
      }

      if (!Number.isFinite(pid) || pid <= 0) { continue; }
      entries.push({ pid, user, cpu, mem, command, cpuKnown: !isBusybox });
    }
    return entries;
  }

  parseServiceOutput(output: string): ServiceEntry[] {
    const entries: ServiceEntry[] = [];
    for (const raw of output.split('\n')) {
      const parts = raw.trim().split(/\s+/);
      if (parts.length < 4) { continue; }
      if (!parts[0].endsWith('.service')) { continue; }
      entries.push({
        name: parts[0],
        load: parts[1],
        active: parts[2],
        sub: parts[3],
        description: parts.slice(4).join(' '),
      });
    }
    return entries;
  }

  async listProcesses(connection: SSHConnection, limit = 100): Promise<ProcessEntry[]> {
    assertCapability(connection, 'supportsExec');
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 5000));
    if (isWindowsServer(connection)) {
      const { memoryTotal, processes } = await readWindowsProcesses(connection);
      return processes
        .sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1) || b.rss - a.rss)
        .slice(0, safeLimit)
        .map((p) => ({
          pid: p.pid, user: p.user ?? '', cpu: p.cpu ?? 0, cpuKnown: p.cpu !== null,
          mem: Math.round((p.rss / memoryTotal) * 1000) / 10, command: p.name,
        }));
    }
    // Busybox ps does not support %cpu/%mem columns, so we fall back to ps aux.
    const out = await connection.exec(shCommandWithMarker('ps -A -o pid,user,%cpu,%mem,comm 2>/dev/null || ps aux 2>/dev/null'));
    // Sort before cutting: ps lists by process number, so the busiest one may come last.
    return this.parseProcessOutput(outputAfterMarker(out) ?? out)
      .sort((a, b) => b.cpu - a.cpu)
      .slice(0, safeLimit);
  }

  async listServices(connection: SSHConnection): Promise<ServiceEntry[]> {
    assertCapability(connection, 'supportsExec');
    if (isWindowsServer(connection)) {
      return (await readWindowsServices(connection))
        .map(({ name, state, title }) => {
          const [active, sub] = WINDOWS_STATES[state] ?? [state, state];
          return { name, load: 'loaded', active, sub, description: title };
        })
        .sort((a, b) => (a.name < b.name ? -1 : 1));
    }
    const FILES = 'SSHLITE_UNIT_FILES';
    const out = await connection.exec(shCommandWithMarker(
      'systemctl list-units --type=service --no-pager --plain --state=loaded 2>/dev/null; ' +
      `echo ${FILES}; systemctl list-unit-files --type=service --no-pager --no-legend 2>/dev/null; true`
    ));
    const [units, files = ''] = (outputAfterMarker(out) ?? out).split(FILES + '\n');
    const services = this.parseServiceOutput(units);

    // systemd forgets a stopped service nothing refers to: list-units no longer has it.
    const known = new Set(services.map((s) => s.name));
    const stopped = files.split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([name, state]) => SERVICE_NAME.test(name) && name.endsWith('.service') && !name.includes('@.') &&
        !known.has(name) && !/^masked/.test(state ?? ''))
      .map(([name]) => `'${name}'`);
    if (stopped.length === 0) { return services; }
    const shown = await connection.exec(shCommandWithMarker(
      `systemctl show --no-pager -p Id -p LoadState -p ActiveState -p SubState -p Description ${stopped.join(' ')} 2>/dev/null; true`
    ));
    for (const block of (outputAfterMarker(shown) ?? shown).split(/\n\s*\n/)) {
      const value = (key: string): string => new RegExp(`^${key}=(.*)$`, 'm').exec(block)?.[1].trim() ?? '';
      const name = value('Id'); // the real name when the file is an alias
      if (value('LoadState') !== 'loaded' || known.has(name)) { continue; }
      known.add(name);
      services.push({
        name, load: 'loaded', active: value('ActiveState'), sub: value('SubState'), description: value('Description'),
      });
    }
    return services.sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async killProcess(connection: SSHConnection, pid: number, useSudo: boolean, signal: string = 'TERM'): Promise<void> {
    assertCapability(connection, 'supportsExec');
    const windows = isWindowsServer(connection);
    if (!Number.isFinite(pid) || pid <= 0 || pid > (windows ? 2 ** 32 - 1 : 2 ** 22)) {
      throw new Error(`Invalid PID: ${pid}`);
    }
    if (!/^[A-Z0-9]+$/.test(signal)) {
      throw new Error(`Invalid signal: ${signal}`);
    }
    if (windows) {
      // Windows has no signals: every one of them ends the process.
      infoLog('system-tools', 'windows-kill', { host: connection.host.name, pid });
      return killWindowsProcess(connection, pid);
    }
    const cmd = `kill -${signal} ${pid}`;
    if (useSudo && !isRoot(connection)) {
      await this.sudoWithPassword(connection, (pw) => connection.sudoExec(cmd, pw));
    } else {
      await connection.exec(cmd);
    }
  }

  async runServiceAction(
    connection: SSHConnection,
    serviceName: string,
    action: 'status' | 'start' | 'stop' | 'restart',
    useSudo: boolean
  ): Promise<string> {
    assertCapability(connection, 'supportsExec');
    if (isWindowsServer(connection)) {
      infoLog('system-tools', 'windows-service', { host: connection.host.name, serviceName, action });
      return runWindowsServiceAction(connection, serviceName, action);
    }
    if (!SERVICE_NAME.test(serviceName)) {
      throw new Error(`Invalid service name: ${serviceName}`);
    }
    const cmd = `systemctl ${action} ${serviceName.includes('\\') ? `'${serviceName}'` : serviceName}`;
    if (useSudo && !isRoot(connection)) {
      return this.sudoWithPassword(connection, (pw) => connection.sudoExec(cmd, pw));
    }
    if (action !== 'status') {
      return connection.exec(cmd);
    }
    // status exits with 3 for a stopped or failed service: that is the answer, not an error.
    const res = await connection.execWithExitCode(cmd);
    if (res.code !== 0 && !res.stdout.trim()) {
      throw new Error(`Command failed (exit code ${res.code}): ${res.stderr.trim()}`);
    }
    return [res.stdout, res.stderr].filter((t) => t.trim()).join('\n');
  }

  /**
   * Run a sudo operation, obtaining the password the same way file saves do:
   * "Sudo All" password, then the per-host cache, else try without a password
   * first (NOPASSWD / cached sudo timestamp need no prompt), and only prompt
   * when sudo reports an authentication failure. A wrong password clears the
   * cache and is re-prompted once. The password is never logged.
   */
  private async sudoWithPassword<T>(connection: SSHConnection, op: (password: string) => Promise<T>): Promise<T> {
    const credService = CredentialService.getInstance();
    const hostId = connection.host.id;
    const host = connection.host.name;

    let known: string | null = connection.sudoPassword || credService.getSudoPasswordCached(hostId) || null;
    let prompted = false;
    if (!known) {
      // Probe with `sudo -n` (never reads a password) instead of sending an
      // empty one: sudo counts an empty password as a failed attempt in
      // auth.log and pam_faillock, so probing that way could lock the account.
      const probe = await connection.exec('sudo -n true 2>/dev/null && echo SSHLITE_NOPASSWD || echo SSHLITE_NEEDPW').catch(() => '');
      if (!probe.includes('SSHLITE_NOPASSWD')) {
        infoLog('system-tools', 'sudo/auth-needed', { host, hadPassword: false, reason: 'probe' });
        const entered = await credService.promptSudoPassword(host);
        if (!entered) { throw new SudoCancelledError(); }
        prompted = true;
        known = entered;
        if (vscode.workspace.getConfiguration('sshLite').get<boolean>('cacheSudoPassword', false)) {
          credService.cacheSudoPassword(hostId, entered);
        }
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await op(known ?? '');
        infoLog('system-tools', 'sudo/ok', { host, prompted });
        return result;
      } catch (err) {
        if (!isSudoAuthFailure(err)) { throw err; }
        if (known) { credService.clearSudoPassword(hostId); }
        if (prompted && attempt >= 2) { throw err; }
        infoLog('system-tools', 'sudo/auth-needed', { host, hadPassword: !!known });
        const entered = await credService.promptSudoPassword(host);
        if (!entered) { throw new SudoCancelledError(); }
        prompted = true;
        known = entered;
        if (vscode.workspace.getConfiguration('sshLite').get<boolean>('cacheSudoPassword', false)) {
          credService.cacheSudoPassword(hostId, entered);
        }
      }
    }
    throw new Error('Sudo authentication failed: incorrect password');
  }
}

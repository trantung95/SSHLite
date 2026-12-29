import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { TerminalService } from './TerminalService';
import { quoteForAnyShell } from '../utils/remoteShell';
import { infoLog } from '../utils/diagnosticLog';
import { assertCapability } from '../utils/capabilityGuard';
import { isWindowsServer, powerShellCommand, runPowerShell } from '../utils/windowsServer';
import { WINDOWS_LIVE_MONITOR, WindowsStatus, readWindowsServices, readWindowsStatus, runWindowsServiceAction } from './windowsSystem';
import { unlinked } from '../utils/notificationText';

/**
 * Zombie process info
 */
interface ZombieProcessInfo {
  pid: number;
  ppid: number;
  user: string;
  command: string;
  state: string;
}

/**
 * Server status snapshot
 */
export interface ServerStatus {
  timestamp: string;
  hostname: string;
  uptime: string;
  loadAverage: string;
  /** Shown instead of a load average, which Windows does not have */
  loadNote?: string;
  cpuUsage: number;
  memoryUsed: number;
  memoryTotal: number;
  memoryPercent: number;
  swapUsed: number;
  swapTotal: number;
  diskUsage: DiskUsage[];
  topProcesses: ProcessInfo[];
  networkConnections: number | null; // null = could not be measured
  zombieProcesses: number;
  zombieProcessList: ZombieProcessInfo[];
}

interface DiskUsage {
  filesystem: string;
  size: string;
  used: string;
  available: string;
  percent: number;
  mountPoint: string;
}

/** null = the server's ps does not report this value (busybox has no CPU column) */
interface ProcessInfo {
  pid: number;
  user: string;
  cpu: number | null;
  mem: number | null;
  vsz: number | null;  // Virtual memory size in KB
  rss: number | null;  // Resident set size in KB
  stat: string; // Process state
  time: string; // CPU time
  command: string;
}

const NOT_AVAILABLE = 'not available';

const SORT_FLAGS = new Map([
  ['cpu', '-%cpu'],
  ['mem', '-%mem'],
  ['vsz', '-vsz'],
  ['rss', '-rss'],
]);
type SortKey = 'cpu' | 'mem' | 'vsz' | 'rss';

const MAX_PROCESS_COUNT = 100;

/** Rows the monitor's own shell, ps and head can take in the process list. */
const OWN_PROCESS_ROWS = 6;
const BUSYBOX_PS = 'ps -o pid,ppid,user,vsz,rss,time,stat,args';
const OWN_COMMAND = /^(ps aux( --sort=\S+)?|ps -o pid,ppid,user,vsz,rss,time,stat,args|head -n \d+)$/;

/** Only /dev filesystems; -P keeps one line per filesystem and -k one unit everywhere. */
const DISK_SCRIPT = 'df -kP 2>/dev/null | grep "^/dev";';

const LISTENERS_SCRIPT = `
  N=$(ss -tuln 2>/dev/null || netstat -tuln 2>/dev/null);
  if [ -n "$N" ]; then printf "%s\\n" "$N" | grep -cE "^(tcp|udp)"; fi;`;

/** PID PPID USER STAT COMMAND of every zombie. The second form is for busybox. */
const ZOMBIE_SCRIPT = `
  { ps -eo pid,ppid,user,stat,comm 2>/dev/null || ps -o pid,ppid,user,stat,comm 2>/dev/null; } | awk '$4 ~ /Z/'`;

/**
 * Print a ps table with a header line, the most useful one this server has: sorted and
 * cut (GNU), complete with CPU and memory (BSD/macOS), or without them (busybox).
 * ps keeps the login's own locale ($L): in the C locale it prints non-English names as "???".
 */
function processListScript(sortBy: string, count: number): string {
  return `
    P=$(LC_ALL=$L ps aux --sort=${SORT_FLAGS.get(sortBy)} 2>/dev/null | head -n ${count + 1 + OWN_PROCESS_ROWS});
    [ -n "$P" ] || P=$(LC_ALL=$L ps aux 2>/dev/null);
    case "$P" in USER*%CPU*) ;; *) P=$(${BUSYBOX_PS} 2>/dev/null) || P=$(ps 2>/dev/null) ;; esac;
    printf "%s\\n" "$P";`;
}

/**
 * Command line that runs a script in sh whatever the login shell is (fish, csh...), with
 * untranslated output. Script lines are joined with a space, so end statements with ";".
 */
function shCommand(script: string, ...args: string[]): string {
  const line = `L=$LC_ALL; LC_ALL=C; export LC_ALL; ${script.trim().replace(/\s*\n\s*/g, ' ')}`;
  return ['sh -c', ...[line, 'sh', ...args].map(quoteForAnyShell)].join(' ');
}

/**
 * Same, for a script that starts its sections with: echo "===NAME$M===". The random
 * part keeps the script's own text, visible in the process list, from being read as output.
 */
function sectionsCommand(script: string, nonce: string): string {
  return shCommand(`M=:${nonce}; ${script}`);
}

function makeNonce(): string {
  return crypto.randomBytes(12).toString('hex');
}

/** 1536 -> "1.5M" */
function formatKb(kb: number): string {
  const units = ['K', 'M', 'G', 'T', 'P'];
  let i = 0;
  while (kb >= 1024 && i < units.length - 1) {
    kb /= 1024;
    i++;
  }
  return `${kb < 10 && i > 0 ? kb.toFixed(1) : Math.round(kb)}${units[i]}`;
}

/** Share of CPU time spent waiting for disks between two "cpu ..." lines of /proc/stat. */
function parseIoWait(output: string): number | null {
  const samples = output.trim().split('\n').map(line => line.trim().split(/\s+/).slice(1, 9).map(Number));
  if (samples.length < 2 || samples.some(v => v.length < 5 || v.some(isNaN))) {
    return null;
  }
  const delta = samples[1].map((v, i) => v - samples[0][i]);
  const total = delta.reduce((sum, v) => sum + v, 0);
  return total > 0 ? Math.round((delta[4] / total) * 100) : null;
}

/** 3725 -> "1:02:05" */
function formatSeconds(seconds: number): string {
  const s = Math.floor(seconds);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n, i) => (i ? String(n).padStart(2, '0') : n)).join(':');
}

const WINDOWS_LOGS = `
$events=Get-WinEvent -LogName System,Application -MaxEvents 50|Sort-Object TimeCreated
foreach($e in $events){$out.WriteLine(('{0:yyyy-MM-dd HH:mm:ss} {1} {2}: {3}' -f $e.TimeCreated,$e.LevelDisplayName,$e.ProviderName,("$($e.Message)".Trim() -split '\\r?\\n')[0]))}`;

/** The word netstat prints for "listening" is translated; the other end ":0" is not. */
const WINDOWS_NETWORK = `
$out.WriteLine('=== INTERFACES ===')
$dns=@()
foreach($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){
$out.WriteLine("$($n.Name): $($n.OperationalStatus) ($($n.Description))")
$i=$n.GetIPProperties()
foreach($a in $i.UnicastAddresses){$out.WriteLine("    $($a.Address)/$($a.PrefixLength)")}
if("$($n.OperationalStatus)" -eq 'Up'){$dns+=$i.DnsAddresses|ForEach-Object{"$_"}}}
$out.WriteLine("\`n=== LISTENING PORTS ===")
netstat -ano|Where-Object{$_ -match '^\\s+(TCP\\s+\\S+\\s+\\S+:0|UDP)\\s'}|ForEach-Object{$out.WriteLine($_)}
$out.WriteLine("\`n=== ROUTING TABLE ===")
route print|ForEach-Object{$out.WriteLine($_)}
$out.WriteLine("\`n=== DNS ===")
$dns|Select-Object -Unique|ForEach-Object{$out.WriteLine($_)}`;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Service for quick server monitoring and diagnostics
 */
export class ServerMonitorService {
  private static _instance: ServerMonitorService;
  private outputChannel: vscode.OutputChannel;

  private constructor() {
    this.outputChannel = vscode.window.createOutputChannel('SSH Lite Monitor');
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): ServerMonitorService {
    if (!ServerMonitorService._instance) {
      ServerMonitorService._instance = new ServerMonitorService();
    }
    return ServerMonitorService._instance;
  }

  /**
   * Quick status check - single command for overview
   */
  async quickStatus(connection: SSHConnection): Promise<void> {
    // Backstop: monitoring runs shell commands (exec). FTP has none — throw a clear
    // capability error here so a future direct caller can't hit a TypeError.
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Quick Status: ${connection.host.name} @ ${new Date().toLocaleString()}`);
    this.outputChannel.appendLine('='.repeat(60));

    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, async () => this.windowsQuickStatus(await readWindowsStatus(connection)));
    }

    try {
      // Run all diagnostics in one command for speed
      const nonce = makeNonce();
      const result = await connection.exec(sectionsCommand(`
        echo "===UPTIME$M===";
        uptime;
        echo "===MEMORY$M===";
        free -h;
        echo "===DISK$M===";
        ${DISK_SCRIPT}
        echo "===TOP_CPU$M===";
        ${processListScript('cpu', 5)}
        echo "===TOP_MEM$M===";
        ${processListScript('mem', 5)}
        echo "===CONNECTIONS$M===";
        ${LISTENERS_SCRIPT}
        echo "===ZOMBIES$M===";
        ${ZOMBIE_SCRIPT} | wc -l
      `, nonce));

      this.parseAndDisplayQuickStatus(result, nonce);
    } catch (error) {
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  /**
   * Split the output of sectionsCommand(). Only a whole line with this call's nonce
   * starts a section.
   */
  private splitSections(output: string, nonce: string): Array<{ name: string; content: string }> {
    const sections: Array<{ name: string; lines: string[] }> = [];
    for (const line of output.split('\n')) {
      const marker = line.match(/^===(\w+):(\w+)===$/);
      if (marker && marker[2] === nonce) {
        sections.push({ name: marker[1], lines: [] });
      } else {
        sections[sections.length - 1]?.lines.push(line);
      }
    }
    return sections.map(({ name, lines }) => ({ name, content: lines.join('\n').trim() }));
  }

  /**
   * Parse and display quick status results
   */
  private parseAndDisplayQuickStatus(output: string, nonce: string): void {
    const indent = (text: string) => (text || NOT_AVAILABLE).split('\n').map(l => `  ${l}`).join('\n');

    for (const { name, content } of this.splitSections(output, nonce)) {
      switch (name) {
        case 'UPTIME':
          this.outputChannel.appendLine(`\nUptime & Load:`);
          this.outputChannel.appendLine(indent(content));
          break;
        case 'MEMORY':
          this.outputChannel.appendLine(`\nMemory Usage:\n${indent(content)}`);
          break;
        case 'DISK': {
          const disks = this.parseDiskUsage(content)
            .map(d => `${d.filesystem} ${d.size} ${d.used} ${d.available} ${d.percent}% ${d.mountPoint}`);
          this.outputChannel.appendLine(`\nDisk Usage:\n${indent(disks.join('\n'))}`);
          break;
        }
        case 'TOP_CPU': {
          const cpuLines = this.topProcesses(this.parseProcessList(content), 'cpu', 5, nonce)
            .filter(p => p.cpu !== null)
            .map(p => `${p.pid} ${p.cpu}% CPU - ${p.command.substring(0, 50)}`);
          this.outputChannel.appendLine(`\nTop CPU Processes:\n${indent(cpuLines.join('\n'))}`);
          break;
        }
        case 'TOP_MEM': {
          const memLines = this.topProcesses(this.parseProcessList(content), 'mem', 5, nonce).map(p => {
            const kb = p.rss ?? p.vsz;
            const mem = p.mem !== null ? `${p.mem}%` : kb !== null ? formatKb(kb) : NOT_AVAILABLE;
            return `${p.pid} ${mem} MEM - ${p.command.substring(0, 50)}`;
          });
          this.outputChannel.appendLine(`\nTop Memory Processes:\n${indent(memLines.join('\n'))}`);
          break;
        }
        case 'CONNECTIONS':
          this.outputChannel.appendLine(`\nNetwork Connections: ${content || NOT_AVAILABLE}`);
          break;
        case 'ZOMBIES':
          if (parseInt(content, 10) > 0) {
            this.outputChannel.appendLine(`\nZombie Processes: ${content}`);
          }
          break;
      }
    }
  }

  /**
   * Diagnose why server is slow
   */
  async diagnoseSlowness(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Slowness Diagnosis: ${connection.host.name}`);
    this.outputChannel.appendLine('='.repeat(60));

    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, async () => this.windowsDiagnosis(await readWindowsStatus(connection, 1500)));
    }

    const issues: string[] = [];
    const notChecked: string[] = [];

    try {
      // Check load average
      this.outputChannel.appendLine('\nChecking load average...');
      const loadResult = await connection.exec(shCommand(`
        cat /proc/loadavg 2>/dev/null || uptime 2>/dev/null;
        nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null
      `));
      const lines = loadResult.trim().split('\n');
      const loadParts = (lines[0].match(/load averages?:\s*(.*)/i)?.[1] ?? lines[0]).split(/[\s,]+/);
      const cpuCount = parseInt(lines[1], 10);
      const load1 = parseFloat(loadParts[0]);
      const load5 = parseFloat(loadParts[1]);

      if (isNaN(load1) || isNaN(load5) || isNaN(cpuCount)) {
        notChecked.push('load average');
        this.outputChannel.appendLine(isNaN(load1) || isNaN(load5)
          ? `  Load: ${NOT_AVAILABLE}`
          : `  Load: ${load1.toFixed(2)} / ${load5.toFixed(2)} (number of CPUs ${NOT_AVAILABLE})`);
      } else {
        if (load1 > cpuCount * 2) {
          issues.push(`HIGH LOAD: ${load1.toFixed(2)} (${cpuCount} CPUs) - System overloaded`);
        } else if (load1 > cpuCount) {
          issues.push(`MODERATE LOAD: ${load1.toFixed(2)} (${cpuCount} CPUs) - System busy`);
        }
        this.outputChannel.appendLine(`  Load: ${load1.toFixed(2)} / ${load5.toFixed(2)} (${cpuCount} CPUs)`);
      }

      // Check memory
      this.outputChannel.appendLine('\nChecking memory...');
      const memResult = await connection.exec(shCommand('free -m 2>/dev/null'));
      const memLines = memResult.trim().split('\n');
      const availableColumn = memLines[0].trim().split(/\s+/).indexOf('available') + 1;
      let memTotalKb = 0;
      let memAvailable = NaN;

      for (const line of memLines) {
        const parts = line.split(/\s+/);
        if (parts[0] === 'Mem:') {
          const total = parseInt(parts[1], 10);
          const used = parseInt(parts[2], 10);
          memTotalKb = total * 1024;
          memAvailable = availableColumn > 0 ? parseInt(parts[availableColumn], 10) : NaN;
          const usedPercent = ((used / total) * 100).toFixed(1);
          const availPercent = ((memAvailable / total) * 100).toFixed(1);

          this.outputChannel.appendLine(
            `  RAM: ${used}MB / ${total}MB (${usedPercent}% used, ${isNaN(memAvailable) ? `free share ${NOT_AVAILABLE}` : `${availPercent}% available`})`
          );

          if (memAvailable < total * 0.1) {
            issues.push(`LOW MEMORY: Only ${memAvailable}MB available (${availPercent}%)`);
          }
        } else if (parts[0] === 'Swap:') {
          const swapTotal = parseInt(parts[1], 10);
          const swapUsed = parseInt(parts[2], 10);

          if (swapTotal > 0 && swapUsed > swapTotal * 0.5) {
            issues.push(`HIGH SWAP USAGE: ${swapUsed}MB / ${swapTotal}MB - Memory pressure`);
          }
          this.outputChannel.appendLine(`  Swap: ${swapUsed}MB / ${swapTotal}MB`);
        }
      }

      if (isNaN(memAvailable)) {
        notChecked.push('available memory');
        if (memTotalKb === 0) {
          this.outputChannel.appendLine(`  RAM: ${NOT_AVAILABLE}`);
        }
      }

      // Check disk I/O wait
      this.outputChannel.appendLine('\nChecking I/O wait...');
      const ioResult = await connection.exec(shCommand(
        'if [ -r /proc/stat ]; then head -n 1 /proc/stat; sleep 1; head -n 1 /proc/stat; fi'
      ));
      const ioWait = parseIoWait(ioResult);
      this.outputChannel.appendLine(`  I/O Wait: ${ioWait === null ? NOT_AVAILABLE : `${ioWait}%`}`);

      if (ioWait === null) {
        notChecked.push('I/O wait');
      } else if (ioWait > 20) {
        issues.push(`HIGH I/O WAIT: ${ioWait}% - Disk bottleneck`);
      }

      // Check disk space
      this.outputChannel.appendLine('\nChecking disk space...');
      const disks = this.parseDiskUsage(await connection.exec(shCommand(DISK_SCRIPT)));
      if (disks.length === 0) {
        notChecked.push('disk space');
        this.outputChannel.appendLine(`  ${NOT_AVAILABLE}`);
      }

      for (const disk of disks) {
        this.outputChannel.appendLine(`  ${disk.mountPoint}: ${disk.percent}%`);

        if (disk.percent > 90) {
          issues.push(`DISK FULL: ${disk.mountPoint} at ${disk.percent}%`);
        }
      }

      // Check for CPU-hungry processes
      this.outputChannel.appendLine('\nChecking CPU-hungry processes...');
      const nonce = makeNonce();
      const cpuProcs = await connection.exec(sectionsCommand(processListScript('cpu', 3), nonce));
      const cpuOutputLines: string[] = [];
      for (const proc of this.topProcesses(this.parseProcessList(cpuProcs), 'cpu', 3, nonce)) {
        if (proc.cpu !== null) {
          if (proc.cpu > 50) {
            issues.push(`HIGH CPU PROCESS: ${proc.command.substring(0, 40)} (${proc.cpu}%)`);
          }
          cpuOutputLines.push(`  ${proc.cpu}% - ${proc.command.substring(0, 50)}`);
        }
      }
      if (cpuOutputLines.length === 0) {
        notChecked.push('CPU use per process');
        cpuOutputLines.push(`  ${NOT_AVAILABLE}`);
      }
      this.outputChannel.appendLine(cpuOutputLines.join('\n'));

      // Check for memory-hungry processes
      this.outputChannel.appendLine('\nChecking memory-hungry processes...');
      const memProcs = await connection.exec(sectionsCommand(processListScript('mem', 3), nonce));
      const memOutputLines: string[] = [];
      const memList = this.parseProcessList(memProcs);
      this.fillMemoryPercent(memList, memTotalKb);
      for (const proc of this.topProcesses(memList, 'mem', 3, nonce)) {
        if (proc.mem !== null) {
          if (proc.mem > 30) {
            issues.push(`HIGH MEM PROCESS: ${proc.command.substring(0, 40)} (${proc.mem}%)`);
          }
          memOutputLines.push(`  ${proc.mem}% - ${proc.command.substring(0, 50)}`);
        }
      }
      if (memOutputLines.length === 0) {
        notChecked.push('memory use per process');
        memOutputLines.push(`  ${NOT_AVAILABLE}`);
      }
      this.outputChannel.appendLine(memOutputLines.join('\n'));

      // Check network
      this.outputChannel.appendLine('\nChecking network connections...');
      const netResult = await connection.exec(shCommand('ss -s 2>/dev/null || netstat -s 2>/dev/null | head -5'));
      this.outputChannel.appendLine(`  ${netResult.split('\n')[0] || NOT_AVAILABLE}`);

      // Summary
      this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
      this.outputChannel.appendLine('DIAGNOSIS SUMMARY:');
      this.outputChannel.appendLine('='.repeat(60));

      if (issues.length === 0) {
        this.outputChannel.appendLine(notChecked.length === 0
          ? '  No obvious issues found. Server appears healthy.'
          : '  No issues found by the checks that could run.');
      } else {
        issues.forEach((issue, i) => {
          this.outputChannel.appendLine(`  ${i + 1}. ${issue}`);
        });
      }
      if (notChecked.length > 0) {
        this.outputChannel.appendLine(`  Could not be checked on this server: ${notChecked.join(', ')}.`);
      }
    } catch (error) {
      this.outputChannel.appendLine(`Error during diagnosis: ${(error as Error).message}`);
    }
  }

  /**
   * Watch server status in real-time (runs top for a few seconds)
   */
  async watchStatus(connection: SSHConnection, seconds: number = 5): Promise<void> {
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Watching: ${connection.host.name} for ${seconds}s`);
    this.outputChannel.appendLine('='.repeat(60));

    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, async () => {
        const status = await readWindowsStatus(connection, seconds * 1000);
        return `CPU: ${this.percentOrNot(status.cpu)} of ${status.processors} processors\n\nAverage over ${seconds}s:\n` +
          this.windowsTop(status, 'cpu', 20).join('\n');
      });
    }

    try {
      const result = await connection.exec(shCommand(`top -b -n ${seconds} -d 1 | head -50`));
      this.outputChannel.appendLine(result);
    } catch (error) {
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  /**
   * Check specific service status
   */
  async checkService(connection: SSHConnection, serviceName: string): Promise<void> {
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Service Check: ${serviceName} on ${connection.host.name}`);
    this.outputChannel.appendLine('='.repeat(60));

    const name = serviceName.trim();
    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, () => runWindowsServiceAction(connection, name, 'status'));
    }
    if (!/^[\w@.:\\*?[\]][\w@.:\\*?[\]-]*$/.test(name)) {
      this.outputChannel.appendLine(`"${serviceName}" is not a service name. Enter one name such as nginx or ssh.`);
      return;
    }

    try {
      // Try systemctl first, then fall back to service command
      const result = await connection.exec(shCommand(`
        if command -v systemctl >/dev/null 2>&1; then
          systemctl status "$1" 2>&1 | head -20;
        elif command -v service >/dev/null 2>&1; then
          service "$1" status 2>&1;
        else
          echo "Cannot determine service manager";
        fi
      `, name));
      this.outputChannel.appendLine(result);
    } catch (error) {
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  /**
   * List all running services
   */
  async listServices(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Running Services: ${connection.host.name}`);
    this.outputChannel.appendLine('='.repeat(60));

    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, async () => (await readWindowsServices(connection))
        .filter((s) => s.state === 'Running')
        .map((s) => `  ${s.name}  ${s.title}`)
        .sort()
        .join('\n'));
    }

    try {
      const result = await connection.exec(shCommand(`
        if command -v systemctl >/dev/null 2>&1; then
          systemctl list-units --type=service --state=running --no-pager | head -30;
        else
          service --status-all 2>/dev/null | grep '+' | head -30;
        fi
      `));
      this.outputChannel.appendLine(result);
    } catch (error) {
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  /**
   * Check recent logs (last 50 lines of syslog)
   */
  async recentLogs(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Recent Logs: ${connection.host.name}`);
    this.outputChannel.appendLine('='.repeat(60));

    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, () => runPowerShell(connection, WINDOWS_LOGS));
    }

    try {
      const result = await connection.exec(shCommand(`
        if command -v journalctl >/dev/null 2>&1; then
          journalctl -n 50 --no-pager 2>/dev/null;
        elif [ -f /var/log/syslog ]; then
          tail -50 /var/log/syslog;
        elif [ -f /var/log/messages ]; then
          tail -50 /var/log/messages;
        else
          echo "No standard log file found";
        fi
      `));
      this.outputChannel.appendLine(result);
    } catch (error) {
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  /**
   * Network diagnostics
   */
  async networkDiagnostics(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsExec');
    this.outputChannel.show();
    this.outputChannel.appendLine(`\n${'='.repeat(60)}`);
    this.outputChannel.appendLine(`Network Diagnostics: ${connection.host.name}`);
    this.outputChannel.appendLine('='.repeat(60));

    if (isWindowsServer(connection)) {
      return this.reportWindows(connection, () => runPowerShell(connection, WINDOWS_NETWORK));
    }

    try {
      const result = await connection.exec(shCommand(`
        echo "=== INTERFACES ===";
        ip addr 2>/dev/null || ifconfig;
        echo "";
        echo "=== LISTENING PORTS ===";
        ss -tuln 2>/dev/null || netstat -tuln;
        echo "";
        echo "=== ROUTING TABLE ===";
        ip route 2>/dev/null || route -n;
        echo "";
        echo "=== DNS ===";
        cat /etc/resolv.conf | grep -v '^#'
      `));
      this.outputChannel.appendLine(result);
    } catch (error) {
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  /** Write what a Windows server answered to the Output channel, or why it did not. */
  private async reportWindows(connection: SSHConnection, read: () => Promise<string>): Promise<void> {
    try {
      this.outputChannel.appendLine(await read());
    } catch (error) {
      infoLog('server-monitor', 'windows-failed', { host: connection.host.name, error: (error as Error).message });
      this.outputChannel.appendLine(`Error: ${(error as Error).message}`);
    }
  }

  private percentOrNot(value: number | null): string {
    return value === null ? NOT_AVAILABLE : `${value}%`;
  }

  private windowsTop(status: WindowsStatus, sortBy: 'cpu' | 'mem', count: number): string[] {
    return this.toServerStatus(status, sortBy, count).topProcesses
      .filter((p) => p[sortBy] !== null)
      .map((p) => `  ${p.pid} ${p[sortBy]}% ${sortBy === 'cpu' ? 'CPU' : 'MEM'} - ${p.command.substring(0, 50)}`);
  }

  private windowsQuickStatus(raw: WindowsStatus): string {
    const status = this.toServerStatus(raw, 'cpu', 5);
    return [
      `\nUptime:\n  ${status.uptime}`,
      `\nCPU use: ${this.percentOrNot(raw.cpu)} of ${raw.processors} processors`,
      `\nMemory Usage:\n  ${formatKb(status.memoryUsed / 1024)} / ${formatKb(status.memoryTotal / 1024)} (${status.memoryPercent}%)`,
      '\nDisk Usage:',
      ...status.diskUsage.map((d) => `  ${d.mountPoint} ${d.size} ${d.used} ${d.available} ${d.percent}%`),
      '\nTop CPU Processes:', ...this.windowsTop(raw, 'cpu', 5),
      '\nTop Memory Processes:', ...this.windowsTop(raw, 'mem', 5),
      `\nNetwork Connections: ${raw.listeners}`,
    ].join('\n');
  }

  /** The checks of diagnoseSlowness(). Windows has no load average; its CPU use says the same. */
  private windowsDiagnosis(raw: WindowsStatus): string {
    const issues: string[] = [];
    const notChecked = ['I/O wait'];
    const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
    const status = this.toServerStatus(raw, 'cpu', 3);

    if (raw.cpu === null) {
      notChecked.push('CPU use');
    } else if (raw.cpu > 90) {
      issues.push(`HIGH CPU USE: ${raw.cpu}% of ${raw.processors} processors - System overloaded`);
    }
    const freePercent = Math.round((raw.memoryFree / raw.memoryTotal) * 1000) / 10;
    if (freePercent < 10) {
      issues.push(`LOW MEMORY: Only ${mb(raw.memoryFree)}MB available (${freePercent}%)`);
    }
    if (raw.pageFileTotal === null || raw.pageFileUsed === null) {
      notChecked.push('page file');
    } else if (raw.pageFileTotal > 0 && raw.pageFileUsed > raw.pageFileTotal * 0.5) {
      issues.push(`HIGH PAGE FILE USAGE: ${mb(raw.pageFileUsed)}MB / ${mb(raw.pageFileTotal)}MB - Memory pressure`);
    }
    for (const disk of status.diskUsage.filter((d) => d.percent > 90)) {
      issues.push(`DISK FULL: ${disk.mountPoint} at ${disk.percent}%`);
    }
    for (const p of status.topProcesses.filter((x) => (x.cpu ?? 0) > 50)) {
      issues.push(`HIGH CPU PROCESS: ${p.command.substring(0, 40)} (${p.cpu}% of one processor)`);
    }
    for (const p of this.toServerStatus(raw, 'mem', 3).topProcesses.filter((x) => (x.mem ?? 0) > 30)) {
      issues.push(`HIGH MEM PROCESS: ${p.command.substring(0, 40)} (${p.mem}%)`);
    }

    const line = '='.repeat(60);
    return [
      `\nCPU use: ${this.percentOrNot(raw.cpu)} of ${raw.processors} processors`,
      `\nMemory:\n  RAM: ${mb(raw.memoryTotal - raw.memoryFree)}MB / ${mb(raw.memoryTotal)}MB (${freePercent}% available)`,
      raw.pageFileTotal === null || raw.pageFileUsed === null
        ? `  Page file: ${NOT_AVAILABLE}` : `  Page file: ${mb(raw.pageFileUsed)}MB / ${mb(raw.pageFileTotal)}MB`,
      '\nDisk space:', ...status.diskUsage.map((d) => `  ${d.mountPoint} ${d.percent}%`),
      '\nCPU-hungry processes (100% is one processor):', ...this.windowsTop(raw, 'cpu', 3),
      '\nMemory-hungry processes:', ...this.windowsTop(raw, 'mem', 3),
      `\nNetwork connections: ${raw.listeners}`,
      `\n${line}\nDIAGNOSIS SUMMARY:\n${line}`,
      ...(issues.length ? issues.map((issue, i) => `  ${i + 1}. ${issue}`) : ['  No issues found by the checks that could run.']),
      `  Could not be checked on this server: ${notChecked.join(', ')}.`,
    ].join('\n');
  }

  /** The panel's data from what a Windows server reports. */
  private toServerStatus(raw: WindowsStatus, sortBy: SortKey, count: number): ServerStatus {
    const memoryUsed = raw.memoryTotal - raw.memoryFree;
    const kb = (bytes: number): number => Math.round(bytes / 1024);
    const procs = raw.processes.map((p) => ({
      pid: p.pid, user: p.user ?? '', cpu: p.cpu,
      mem: Math.round((p.rss / raw.memoryTotal) * 1000) / 10,
      vsz: kb(p.vsz), rss: kb(p.rss), stat: '',
      time: p.seconds === null ? '' : formatSeconds(p.seconds),
      command: p.commandLine || p.name,
    }));
    const days = Math.floor(raw.uptimeSeconds / 86400);
    return {
      timestamp: new Date().toLocaleString(),
      hostname: raw.hostname,
      uptime: `up ${days} days, ${formatSeconds(raw.uptimeSeconds % 86400)}`,
      loadAverage: '',
      loadNote: `Windows has none. CPU in use: ${this.percentOrNot(raw.cpu)}`,
      cpuUsage: raw.cpu ?? 0,
      memoryUsed,
      memoryTotal: raw.memoryTotal,
      memoryPercent: Math.round((memoryUsed / raw.memoryTotal) * 100),
      swapUsed: raw.pageFileUsed ?? 0,
      swapTotal: raw.pageFileTotal ?? 0,
      diskUsage: raw.disks.map((d) => ({
        filesystem: d.label || d.name, size: formatKb(d.size / 1024), used: formatKb((d.size - d.free) / 1024),
        available: formatKb(d.free / 1024), percent: d.size > 0 ? Math.round((1 - d.free / d.size) * 100) : 0, mountPoint: d.name,
      })),
      topProcesses: this.topProcesses(procs, sortBy, count, makeNonce()),
      networkConnections: raw.listeners,
      zombieProcesses: 0,
      zombieProcessList: [],
    };
  }

  /** Type the command of the live monitor into a terminal of a Windows server. */
  typeLiveMonitor(connection: SSHConnection, type: (line: string) => void): void {
    infoLog('server-monitor', 'windows-live', { host: connection.host.name });
    type(powerShellCommand(WINDOWS_LIVE_MONITOR));
  }

  /**
   * Open a live monitoring terminal with htop or top
   * LITE compliant: User triggers, user controls, user closes
   * Fallback chain: htop -> top -> watch-based script
   */
  async watchLiveTerminal(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsShell');
    const terminalService = TerminalService.getInstance();

    try {
      // Create a terminal that will run htop or top
      const terminal = await terminalService.createTerminal(connection);

      // Fallback chain: htop -> top -> watch-based monitoring script
      // The script is formatted as a single line with proper semicolons.
      // It is typed into the login shell, which can be fish or csh, so sh runs it.
      const fallbackScript =
        'if command -v htop >/dev/null 2>&1; then htop; ' +
        'elif command -v top >/dev/null 2>&1; then top; ' +
        'else echo "Neither htop nor top found. Using basic monitoring..."; echo "Press Ctrl+C to exit"; ' +
        'while true; do clear; echo "=== Server Monitor ($(date)) ==="; echo ""; ' +
        'echo "=== UPTIME ==="; uptime 2>/dev/null || echo "N/A"; echo ""; ' +
        'echo "=== MEMORY ==="; free -h 2>/dev/null || cat /proc/meminfo 2>/dev/null | head -5; echo ""; ' +
        'echo "=== DISK ==="; df -h 2>/dev/null | grep -E "^/dev|Filesystem"; echo ""; ' +
        'echo "=== TOP PROCESSES (CPU) ==="; { ps aux --sort=-%cpu 2>/dev/null || ps aux; } | head -6; echo ""; ' +
        'echo "[Refreshing in 2s... Press Ctrl+C to exit]"; sleep 2; done; fi';

      // Small delay to ensure shell is ready
      setTimeout(() => {
        if (isWindowsServer(connection)) {
          this.typeLiveMonitor(connection, (line) => terminal.sendText(line));
          return;
        }
        terminal.sendText(`sh -c ${quoteForAnyShell(fallbackScript)}`);
      }, 500);

      vscode.window.setStatusBarMessage(
        `$(pulse) Live monitor opened for ${connection.host.name} - close terminal to stop`,
        5000
      );
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to open live monitor: ${(error as Error).message}`));
    }
  }

  /**
   * Open a live monitoring webview panel with auto-refresh countdown
   */
  async openLiveMonitorPanel(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsExec');
    const panel = vscode.window.createWebviewPanel(
      'sshLiteMonitor',
      `Monitor: ${connection.host.name}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    // A reconnect replaces the connection object: always use the current one of this id.
    const currentConnection = () => ConnectionManager.getInstance().getConnection(connection.id) ?? connection;

    // Track if panel is disposed
    let isDisposed = false;
    let currentSortBy = 'cpu';
    let autoRefreshInterval = 60; // seconds
    let autoRefreshEnabled = true;
    let autoRefreshTimer: NodeJS.Timeout | undefined;
    let processCount = 10; // number of top processes to show

    panel.onDidDispose(() => {
      isDisposed = true;
      if (autoRefreshTimer) {
        clearTimeout(autoRefreshTimer);
      }
    });

    // Function to fetch and display status
    const refreshStatus = async (showLoading: boolean = false) => {
      if (isDisposed) return;

      try {
        // Send loading state to webview
        if (showLoading) {
          panel.webview.postMessage({ command: 'refreshing', isRefreshing: true });
        }

        const status = await this.fetchServerStatus(currentConnection(), currentSortBy, processCount);

        if (!isDisposed) {
          panel.webview.postMessage({
            command: 'updateStatus',
            status,
            sortBy: currentSortBy,
            autoRefreshInterval,
            autoRefreshEnabled,
            hostName: connection.host.name
          });
        }
      } catch (error) {
        if (!isDisposed) {
          panel.webview.postMessage({
            command: 'error',
            message: (error as Error).message,
            hostName: connection.host.name
          });
        }
      }
    };

    // Schedule next auto-refresh
    const scheduleAutoRefresh = () => {
      if (autoRefreshTimer) {
        clearTimeout(autoRefreshTimer);
      }
      if (autoRefreshEnabled && !isDisposed) {
        autoRefreshTimer = setTimeout(async () => {
          await refreshStatus(true);
          scheduleAutoRefresh();
        }, autoRefreshInterval * 1000);
      }
    };

    // Handle messages from webview
    panel.webview.onDidReceiveMessage(async (message) => {
      if (message.command === 'refresh') {
        await refreshStatus(true);
        // Reset countdown after manual refresh
        scheduleAutoRefresh();
      } else if (message.command === 'openTerminal') {
        await this.watchLiveTerminal(currentConnection());
      } else if (message.command === 'setSortBy' && SORT_FLAGS.has(message.sortBy)) {
        currentSortBy = message.sortBy;
        await refreshStatus(true);
        scheduleAutoRefresh();
      } else if (message.command === 'setAutoRefresh') {
        autoRefreshEnabled = message.enabled === true;
        if (Number.isInteger(message.interval) && message.interval >= 5 && message.interval <= 3600) {
          autoRefreshInterval = message.interval;
        }
        if (autoRefreshEnabled) {
          scheduleAutoRefresh();
        } else if (autoRefreshTimer) {
          clearTimeout(autoRefreshTimer);
        }
      } else if (
        message.command === 'setProcessCount' &&
        Number.isInteger(message.count) && message.count >= 1 && message.count <= MAX_PROCESS_COUNT
      ) {
        processCount = message.count;
        await refreshStatus(true);
        scheduleAutoRefresh();
      }
    });

    // Initial load with full HTML
    panel.webview.html = this.getMonitorWebviewContent(null, connection.host.name, currentSortBy, autoRefreshInterval, autoRefreshEnabled);
    await refreshStatus(false);
    scheduleAutoRefresh();
  }

  /**
   * Fetch server status data
   * @param sortBy - Sort processes by: cpu, mem, vsz, rss (default: cpu)
   */
  private async fetchServerStatus(connection: SSHConnection, sortBy: string = 'cpu', processCount: number = 10): Promise<ServerStatus> {
    assertCapability(connection, 'supportsExec');
    if (isWindowsServer(connection)) {
      return this.toServerStatus(await readWindowsStatus(connection), sortBy as SortKey, processCount);
    }
    const nonce = makeNonce();
    const result = await connection.exec(sectionsCommand(`
      echo "===HOSTNAME$M===";
      hostname;
      echo "===UPTIME$M===";
      uptime;
      echo "===LOADAVG$M===";
      cat /proc/loadavg;
      echo "===MEMORY$M===";
      free -b 2>/dev/null || vm_stat 2>/dev/null;
      echo "===DISK$M===";
      ${DISK_SCRIPT}
      echo "===TOP_PROCS$M===";
      ${processListScript(sortBy, processCount)}
      echo "===CONNECTIONS$M===";
      ${LISTENERS_SCRIPT}
      echo "===ZOMBIE_LIST$M===";
      ${ZOMBIE_SCRIPT} | head -10
    `, nonce));

    const status = this.parseServerStatus(result, nonce);
    status.topProcesses = this.topProcesses(status.topProcesses, sortBy as SortKey, processCount, nonce);
    return status;
  }

  /**
   * The first processes by CPU or memory, without the ones the monitor started itself.
   * Without the wanted column (no CPU use on busybox) they are ordered by memory.
   */
  private topProcesses(procs: ProcessInfo[], sortBy: SortKey, count: number, nonce: string): ProcessInfo[] {
    const keys: SortKey[] = [sortBy, 'rss', 'vsz'];
    const key = keys.find(k => procs.some(p => p[k] !== null)) ?? sortBy;
    return procs
      .filter(p => !p.command.includes(nonce) && !OWN_COMMAND.test(p.command))
      .sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0) || (key === 'mem' ? (b.rss ?? 0) - (a.rss ?? 0) : 0)) // mem is rounded
      .slice(0, count);
  }

  /** busybox ps reports the memory size of a process, but not its share of the total. */
  private fillMemoryPercent(procs: ProcessInfo[], totalKb: number): void {
    for (const proc of procs) {
      if (proc.mem === null && proc.rss !== null && totalKb > 0) {
        proc.mem = Math.round((proc.rss / totalKb) * 1000) / 10;
      }
    }
  }

  /**
   * Parse server status from command output
   */
  private parseServerStatus(output: string, nonce: string): ServerStatus {
    const status: ServerStatus = {
      timestamp: new Date().toLocaleString(),
      hostname: '',
      uptime: '',
      loadAverage: '',
      cpuUsage: 0,
      memoryUsed: 0,
      memoryTotal: 0,
      memoryPercent: 0,
      swapUsed: 0,
      swapTotal: 0,
      diskUsage: [],
      topProcesses: [],
      networkConnections: null,
      zombieProcesses: 0,
      zombieProcessList: [],
    };

    for (const { name, content } of this.splitSections(output, nonce)) {
      switch (name) {
        case 'HOSTNAME':
          status.hostname = content;
          break;
        case 'UPTIME':
          status.uptime = content;
          // Extract load average from uptime output
          const loadMatch = content.match(/load average[s]?:\s*([\d.]+)/i);
          if (loadMatch) {
            status.loadAverage = loadMatch[1];
          }
          break;
        case 'LOADAVG':
          const loadParts = content.split(' ');
          if (loadParts.length >= 3) {
            status.loadAverage = `${loadParts[0]} ${loadParts[1]} ${loadParts[2]}`;
          }
          break;
        case 'MEMORY':
          this.parseMemoryInfo(content, status);
          break;
        case 'DISK':
          status.diskUsage = this.parseDiskUsage(content);
          break;
        case 'TOP_PROCS':
        case 'TOP_CPU':
        case 'TOP_MEM':
          const procs = this.parseProcessList(content);
          // Merge without duplicates
          for (const proc of procs) {
            if (!status.topProcesses.find(p => p.pid === proc.pid)) {
              status.topProcesses.push(proc);
            }
          }
          break;
        case 'CONNECTIONS':
          status.networkConnections = content ? parseInt(content, 10) : null;
          break;
        case 'ZOMBIE_LIST':
          status.zombieProcessList = this.parseZombieList(content);
          status.zombieProcesses = status.zombieProcessList.length;
          break;
      }
    }
    this.fillMemoryPercent(status.topProcesses, status.memoryTotal / 1024);

    return status;
  }

  /**
   * Parse zombie process list
   */
  private parseZombieList(content: string): ZombieProcessInfo[] {
    const zombies: ZombieProcessInfo[] = [];
    const lines = content.split('\n');

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      // Format: PID PPID USER STAT COMMAND
      if (parts.length >= 5 && parts[3].includes('Z')) {
        zombies.push({
          pid: parseInt(parts[0], 10) || 0,
          ppid: parseInt(parts[1], 10) || 0,
          user: parts[2],
          state: parts[3],
          command: parts.slice(4).join(' '),
        });
      }
    }

    return zombies;
  }

  /**
   * Parse memory info from free command
   */
  private parseMemoryInfo(content: string, status: ServerStatus): void {
    const lines = content.split('\n');
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'Mem:' && parts.length >= 3) {
        status.memoryTotal = parseInt(parts[1], 10) || 0;
        status.memoryUsed = parseInt(parts[2], 10) || 0;
        if (status.memoryTotal > 0) {
          status.memoryPercent = Math.round((status.memoryUsed / status.memoryTotal) * 100);
        }
      } else if (parts[0] === 'Swap:' && parts.length >= 3) {
        status.swapTotal = parseInt(parts[1], 10) || 0;
        status.swapUsed = parseInt(parts[2], 10) || 0;
      }
    }
  }

  /**
   * Parse disk usage from df -kP output. The mount point is the rest of the line and can contain spaces.
   */
  private parseDiskUsage(content: string): DiskUsage[] {
    const disks: DiskUsage[] = [];
    const size = (value: string) => (/^\d+$/.test(value) ? formatKb(parseInt(value, 10)) : value);

    for (const line of content.split('\n')) {
      const m = line.match(/^(\/dev\S*)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%\s+(\/.*)$/);
      if (m) {
        disks.push({
          filesystem: m[1],
          size: size(m[2]),
          used: size(m[3]),
          available: size(m[4]),
          percent: parseInt(m[5], 10),
          mountPoint: m[6],
        });
      }
    }

    return disks;
  }

  /**
   * Parse a ps table by its header line, for example
   * USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND, or on busybox
   * PID PPID USER VSZ RSS TIME STAT COMMAND. The command is always last.
   */
  private parseProcessList(content: string): ProcessInfo[] {
    const procs: ProcessInfo[] = [];
    const lines = content.split('\n');
    const columns = lines[0].trim().split(/\s+/);
    const number = (value: string | undefined) => {
      const n = parseFloat((value ?? '').replace(',', '.'));
      return isNaN(n) ? null : n;
    };
    // busybox shortens sizes: 12m, 1.5g
    const kb = (value: string | undefined) => {
      const m = value?.match(/^([\d.]+)([mgt]?)$/i);
      return m ? Math.round(parseFloat(m[1]) * 1024 ** ' mgt'.indexOf(m[2].toLowerCase() || ' ')) : null;
    };

    for (const line of lines.slice(1)) {
      const row = new Map<string, string>();
      let rest = line.trim();
      for (const column of columns.slice(0, -1)) {
        // busybox prints some states with a space inside: "S <", "S N"
        const value = rest.match(column === 'STAT' ? /^(\S+(?: [<N](?=\s))?)\s+/ : /^(\S+)\s+/);
        if (!value) {
          rest = '';
          break;
        }
        row.set(column, value[1]);
        rest = rest.slice(value[0].length);
      }
      const pid = parseInt(row.get('PID') ?? '', 10);
      if (rest && !isNaN(pid)) {
        procs.push({
          pid,
          user: row.get('USER') ?? '',
          cpu: number(row.get('%CPU')),
          mem: number(row.get('%MEM')),
          vsz: kb(row.get('VSZ')),
          rss: kb(row.get('RSS')),
          stat: row.get('STAT') ?? '',
          time: row.get('TIME') ?? '',
          command: rest,
        });
      }
    }

    return procs;
  }

  /**
   * Generate webview HTML for monitor panel with auto-refresh countdown
   */
  private getMonitorWebviewContent(
    status: ServerStatus | null,
    hostName: string,
    sortBy: string = 'cpu',
    autoRefreshInterval: number = 60,
    autoRefreshEnabled: boolean = true
  ): string {
    const nonce = makeNonce();
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <style>
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 16px;
      margin: 0;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .header h1 {
      margin: 0;
      font-size: 1.4em;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .header-actions {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      padding: 6px 14px;
      cursor: pointer;
      border-radius: 2px;
      font-size: 13px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
    .timestamp {
      color: var(--vscode-descriptionForeground);
      font-size: 0.9em;
    }
    .countdown {
      color: var(--vscode-descriptionForeground);
      font-size: 0.85em;
      min-width: 100px;
      text-align: right;
    }
    .spinner {
      display: inline-block;
      animation: spin 1s linear infinite;
    }
    @keyframes spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 16px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--vscode-editor-inactiveSelectionBackground);
      border-radius: 4px;
      padding: 12px;
    }
    .card h3 {
      margin: 0 0 8px 0;
      font-size: 0.9em;
      color: var(--vscode-descriptionForeground);
      text-transform: uppercase;
    }
    .card .value {
      font-size: 1.8em;
      font-weight: bold;
    }
    .card .sub {
      color: var(--vscode-descriptionForeground);
      font-size: 0.85em;
    }
    .progress-bar {
      height: 8px;
      background: var(--vscode-progressBar-background);
      border-radius: 4px;
      overflow: hidden;
      display: inline-block;
      width: 100px;
      vertical-align: middle;
      margin-right: 8px;
    }
    .progress-fill {
      height: 100%;
      transition: width 0.3s;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9em;
    }
    th, td {
      text-align: left;
      padding: 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    th {
      color: var(--vscode-descriptionForeground);
      font-weight: normal;
      text-transform: uppercase;
      font-size: 0.85em;
    }
    th.sortable {
      cursor: pointer;
      user-select: none;
    }
    th.sortable:hover {
      color: var(--vscode-foreground);
    }
    th.sorted {
      color: var(--vscode-textLink-foreground);
    }
    .cmd {
      font-family: var(--vscode-editor-font-family);
      font-size: 0.9em;
      max-width: 400px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .section {
      margin-bottom: 24px;
    }
    .section h2 {
      margin: 0 0 12px 0;
      font-size: 1.1em;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .warning {
      color: #ff9800;
    }
    .danger {
      color: #f44336;
    }
    .zombie-details {
      background: var(--vscode-inputValidation-warningBackground);
      border: 1px solid var(--vscode-inputValidation-warningBorder);
      border-radius: 4px;
      padding: 12px;
      margin-top: 8px;
    }
    .zombie-details table {
      margin-top: 8px;
    }
    .refreshing-indicator {
      display: none;
      color: var(--vscode-descriptionForeground);
      font-size: 0.85em;
      align-items: center;
      gap: 4px;
    }
    .refreshing-indicator.visible {
      display: inline-flex;
    }
    select {
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border);
      padding: 4px 8px;
      border-radius: 2px;
      font-size: 13px;
    }
    .sort-label {
      color: var(--vscode-descriptionForeground);
      font-size: 0.85em;
      margin-right: 4px;
    }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>📊 <span id="hostName">${escapeHtml(hostName)}</span></h1>
      <div class="timestamp">Last updated: <span id="timestamp">Loading...</span> <span class="refreshing-indicator" id="refreshingIndicator"><span class="spinner">⟳</span> Updating...</span></div>
    </div>
    <div class="header-actions">
      <span class="countdown" id="countdown"></span>
      <button id="pauseBtn" class="secondary">${autoRefreshEnabled ? '⏸ Pause' : '▶ Resume'}</button>
      <button id="refreshBtn">↻ Refresh</button>
      <button class="secondary" id="terminalBtn">▶ Live Terminal (htop)</button>
    </div>
  </div>

  <div class="grid" id="statsGrid">
    <div class="card">
      <h3>Load Average</h3>
      <div class="value" id="loadValue">-</div>
      <div class="sub" id="loadSub">-</div>
    </div>
    <div class="card">
      <h3>Memory</h3>
      <div class="value" id="memValue">-</div>
      <div class="sub" id="memSub">-</div>
    </div>
    <div class="card">
      <h3>Swap</h3>
      <div class="value" id="swapValue">-</div>
      <div class="sub" id="swapSub">-</div>
    </div>
    <div class="card">
      <h3>Connections</h3>
      <div class="value" id="connValue">-</div>
      <div class="sub">Network listeners</div>
    </div>
  </div>

  <div class="section hidden" id="zombieSection">
    <div class="danger" id="zombieWarning"></div>
    <div class="zombie-details" id="zombieDetails">
      <strong>Zombie Process Details:</strong>
      <table>
        <thead>
          <tr><th>PID</th><th>Parent PID</th><th>User</th><th>State</th><th>Command</th></tr>
        </thead>
        <tbody id="zombieTableBody"></tbody>
      </table>
      <div style="margin-top: 8px; font-size: 0.85em; color: var(--vscode-descriptionForeground);">
        💡 Zombie processes are terminated processes waiting to be cleaned up by their parent.
        Kill the parent process (PPID) to remove them.
      </div>
    </div>
  </div>

  <div class="section">
    <h2>💾 Disk Usage</h2>
    <table>
      <thead>
        <tr><th>Mount</th><th>Size</th><th>Used / Free</th><th>Usage</th></tr>
      </thead>
      <tbody id="diskTableBody"></tbody>
    </table>
  </div>

  <div class="section">
    <h2>
      ⚡ Top Processes
      <span style="margin-left: auto; display: flex; align-items: center; gap: 8px;">
        <span class="sort-label">Show:</span>
        <select id="processCountSelect">
          <option value="5">5</option>
          <option value="10" selected>10</option>
          <option value="15">15</option>
          <option value="20">20</option>
          <option value="50">50</option>
        </select>
        <span class="sort-label">Sort by:</span>
        <select id="sortSelect">
          <option value="cpu" ${sortBy === 'cpu' ? 'selected' : ''}>CPU %</option>
          <option value="mem" ${sortBy === 'mem' ? 'selected' : ''}>Memory %</option>
          <option value="vsz" ${sortBy === 'vsz' ? 'selected' : ''}>Virtual Size</option>
          <option value="rss" ${sortBy === 'rss' ? 'selected' : ''}>Resident Size</option>
        </select>
      </span>
    </h2>
    <table>
      <thead>
        <tr>
          <th>PID</th>
          <th>User</th>
          <th class="sortable" data-sort="cpu">CPU</th>
          <th class="sortable" data-sort="mem">MEM</th>
          <th class="sortable" data-sort="vsz">VSZ</th>
          <th class="sortable" data-sort="rss">RSS</th>
          <th>State</th>
          <th>Time</th>
          <th>Command</th>
        </tr>
      </thead>
      <tbody id="processTableBody"></tbody>
    </table>
  </div>

  <div class="section" style="color: var(--vscode-descriptionForeground); font-size: 0.85em;">
    <p>💡 <strong>LITE Mode:</strong> Click "Refresh" to update. For continuous monitoring, use "Live Terminal" to open htop.</p>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let autoRefreshInterval = ${autoRefreshInterval};
    let countdownValue = autoRefreshInterval;
    let autoRefreshEnabled = ${autoRefreshEnabled};
    let countdownInterval = null;
    let currentSortBy = '${sortBy}';
    let processCount = 10;

    // Everything the server reports is text, never HTML
    function esc(value) {
      return String(value).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
    }

    function percentText(value) {
      return value === null ? 'N/A' : value.toFixed(1) + '%';
    }

    function formatBytes(bytes) {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
    }

    function formatKB(kb) {
      if (kb === null) return 'N/A';
      if (kb < 1024) return kb + ' KB';
      if (kb < 1024 * 1024) return (kb / 1024).toFixed(1) + ' MB';
      return (kb / (1024 * 1024)).toFixed(1) + ' GB';
    }

    function getStatusColor(percent) {
      if (percent >= 90) return '#f44336';
      if (percent >= 70) return '#ff9800';
      return '#4caf50';
    }

    function startCountdown() {
      if (countdownInterval) clearInterval(countdownInterval);
      countdownValue = autoRefreshInterval;
      updateCountdownDisplay();

      if (autoRefreshEnabled) {
        countdownInterval = setInterval(() => {
          countdownValue--;
          updateCountdownDisplay();
          if (countdownValue <= 0) {
            countdownValue = autoRefreshInterval;
          }
        }, 1000);
      }
    }

    function updateCountdownDisplay() {
      const el = document.getElementById('countdown');
      if (autoRefreshEnabled) {
        el.textContent = 'Next refresh: ' + countdownValue + 's';
      } else {
        el.textContent = 'Paused';
      }
    }

    function refresh() {
      vscode.postMessage({ command: 'refresh' });
    }

    function openTerminal() {
      vscode.postMessage({ command: 'openTerminal' });
    }

    function changeSortBy(sortBy) {
      currentSortBy = sortBy;
      document.getElementById('sortSelect').value = sortBy;
      vscode.postMessage({ command: 'setSortBy', sortBy: sortBy });
    }

    function changeProcessCount(count) {
      processCount = parseInt(count, 10);
      vscode.postMessage({ command: 'setProcessCount', count: processCount });
    }

    function toggleAutoRefresh() {
      autoRefreshEnabled = !autoRefreshEnabled;
      const btn = document.getElementById('pauseBtn');
      btn.textContent = autoRefreshEnabled ? '⏸ Pause' : '▶ Resume';
      vscode.postMessage({
        command: 'setAutoRefresh',
        enabled: autoRefreshEnabled,
        interval: autoRefreshInterval
      });
      if (!autoRefreshEnabled) {
        if (countdownInterval) clearInterval(countdownInterval);
        updateCountdownDisplay();
      } else {
        startCountdown();
      }
    }

    function updateStatus(status) {
      document.getElementById('timestamp').textContent = status.timestamp;

      // Load average
      const loadParts = (status.loadAverage || '').split(' ');
      document.getElementById('loadValue').textContent = loadParts[0] || 'N/A';
      document.getElementById('loadSub').textContent = status.loadAverage || status.loadNote || '-';

      // Memory
      const memKnown = status.memoryTotal > 0;
      document.getElementById('memValue').textContent = memKnown ? status.memoryPercent + '%' : 'N/A';
      document.getElementById('memValue').style.color = memKnown ? getStatusColor(status.memoryPercent) : '';
      document.getElementById('memSub').textContent = memKnown ? formatBytes(status.memoryUsed) + ' / ' + formatBytes(status.memoryTotal) : '-';

      // Swap
      const swapPercent = status.swapTotal > 0 ? Math.round((status.swapUsed / status.swapTotal) * 100) : 0;
      document.getElementById('swapValue').textContent = status.swapTotal > 0 ? swapPercent + '%' : 'N/A';
      document.getElementById('swapValue').style.color = getStatusColor(swapPercent);
      document.getElementById('swapSub').textContent = formatBytes(status.swapUsed) + ' / ' + formatBytes(status.swapTotal);

      // Connections
      document.getElementById('connValue').textContent = status.networkConnections === null ? 'N/A' : status.networkConnections;

      // Zombie processes
      const zombieSection = document.getElementById('zombieSection');
      if (status.zombieProcesses > 0) {
        zombieSection.classList.remove('hidden');
        document.getElementById('zombieWarning').textContent =
          '⚠️ ' + status.zombieProcesses + ' zombie process' + (status.zombieProcesses > 1 ? 'es' : '') + ' detected';

        const zombieBody = document.getElementById('zombieTableBody');
        zombieBody.innerHTML = (status.zombieProcessList || []).map(z =>
          '<tr><td>' + esc(z.pid) + '</td><td>' + esc(z.ppid) + '</td><td>' + esc(z.user) + '</td><td>' + esc(z.state) + '</td><td>' + esc(z.command) + '</td></tr>'
        ).join('');
      } else {
        zombieSection.classList.add('hidden');
      }

      // Disk usage
      const diskBody = document.getElementById('diskTableBody');
      diskBody.innerHTML = (status.diskUsage || []).map(d =>
        '<tr>' +
        '<td>' + esc(d.mountPoint) + '</td>' +
        '<td>' + esc(d.size) + '</td>' +
        '<td>' + esc(d.used) + ' / ' + esc(d.available) + '</td>' +
        '<td><div class="progress-bar"><div class="progress-fill" style="width: ' + esc(d.percent) + '%; background: ' + getStatusColor(d.percent) + '"></div></div><span>' + esc(d.percent) + '%</span></td>' +
        '</tr>'
      ).join('') || '<tr><td colspan="4">Not available</td></tr>';

      // Processes
      const procBody = document.getElementById('processTableBody');
      procBody.innerHTML = (status.topProcesses || []).map(p =>
        '<tr>' +
        '<td>' + esc(p.pid) + '</td>' +
        '<td>' + esc(p.user || '-') + '</td>' +
        '<td>' + percentText(p.cpu) + '</td>' +
        '<td>' + percentText(p.mem) + '</td>' +
        '<td>' + formatKB(p.vsz) + '</td>' +
        '<td>' + formatKB(p.rss) + '</td>' +
        '<td>' + esc(p.stat || '-') + '</td>' +
        '<td>' + esc(p.time || '-') + '</td>' +
        '<td class="cmd">' + esc(p.command) + '</td>' +
        '</tr>'
      ).join('') || '<tr><td colspan="9">Not available</td></tr>';

      // Reset countdown
      startCountdown();
    }

    function showLoading(show) {
      const indicator = document.getElementById('refreshingIndicator');
      const btn = document.getElementById('refreshBtn');
      if (show) {
        indicator.classList.add('visible');
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner">⟳</span> Refreshing...';
      } else {
        indicator.classList.remove('visible');
        btn.disabled = false;
        btn.innerHTML = '↻ Refresh';
      }
    }

    document.getElementById('pauseBtn').addEventListener('click', toggleAutoRefresh);
    document.getElementById('refreshBtn').addEventListener('click', refresh);
    document.getElementById('terminalBtn').addEventListener('click', openTerminal);
    document.getElementById('processCountSelect').addEventListener('change', e => changeProcessCount(e.target.value));
    document.getElementById('sortSelect').addEventListener('change', e => changeSortBy(e.target.value));
    document.querySelectorAll('th[data-sort]').forEach(th => th.addEventListener('click', () => changeSortBy(th.dataset.sort)));

    // Handle messages from extension
    window.addEventListener('message', event => {
      const message = event.data;
      switch (message.command) {
        case 'updateStatus':
          showLoading(false);
          updateStatus(message.status);
          break;
        case 'refreshing':
          showLoading(message.isRefreshing);
          break;
        case 'error':
          showLoading(false);
          document.getElementById('timestamp').textContent = 'Error: ' + message.message;
          break;
      }
    });

    // Start countdown on load
    startCountdown();
  </script>
</body>
</html>`;
  }

  /**
   * Generate loading content for monitor panel
   */
  private getMonitorLoadingContent(hostName: string): string {
    return `<!DOCTYPE html>
<html>
<head>
  <style>
    body {
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      display: flex;
      justify-content: center;
      align-items: center;
      height: 100vh;
      margin: 0;
    }
    .loading {
      text-align: center;
    }
    .spinner {
      font-size: 2em;
      animation: spin 1s linear infinite;
      display: inline-block;
    }
    @keyframes spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
  </style>
</head>
<body>
  <div class="loading">
    <div class="spinner">⟳</div>
    <p>Loading status for ${hostName}...</p>
  </div>
</body>
</html>`;
  }

  /**
   * Generate error content for monitor panel
   */
  private getMonitorErrorContent(errorMessage: string, hostName: string): string {
    return `<!DOCTYPE html>
<html>
<head>
  <style>
    body {
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 20px;
    }
    .error {
      background: var(--vscode-inputValidation-errorBackground);
      border: 1px solid var(--vscode-inputValidation-errorBorder);
      padding: 16px;
      border-radius: 4px;
      margin-bottom: 16px;
    }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      padding: 8px 16px;
      cursor: pointer;
      border-radius: 2px;
    }
  </style>
</head>
<body>
  <h2>❌ Error loading status for ${hostName}</h2>
  <div class="error">${errorMessage}</div>
  <button onclick="vscode.postMessage({ command: 'refresh' })">Try Again</button>
  <script>const vscode = acquireVsCodeApi();</script>
</body>
</html>`;
  }

  /**
   * Show output channel
   */
  show(): void {
    this.outputChannel.show();
  }

  /**
   * Dispose of resources
   */
  dispose(): void {
    this.outputChannel.dispose();
  }
}

/**
 * Quick pick options for monitor commands
 */
export async function showMonitorQuickPick(connection: SSHConnection): Promise<void> {
  const monitor = ServerMonitorService.getInstance();

  const options = [
    { label: '$(dashboard) Live Monitor Panel', description: 'Dashboard with manual refresh (Recommended)', action: 'panel' },
    { label: '$(terminal) Live Terminal (htop)', description: 'Real-time htop/top in terminal', action: 'live-terminal' },
    { label: '$(pulse) Quick Status', description: 'One-time snapshot to Output', action: 'quick' },
    { label: '$(bug) Diagnose Slowness', description: 'Find why server is slow', action: 'diagnose' },
    { label: '$(eye) Watch (5s)', description: 'Run top for 5 seconds', action: 'watch' },
    { label: '$(server) List Services', description: 'Show running services', action: 'services' },
    { label: '$(output) Recent Logs', description: 'Last 50 log entries', action: 'logs' },
    { label: '$(globe) Network Info', description: 'Network interfaces and ports', action: 'network' },
    { label: '$(search) Check Service...', description: 'Check specific service status', action: 'check-service' },
  ];

  const selected = await vscode.window.showQuickPick(options, {
    placeHolder: `Monitor: ${connection.host.name}`,
    ignoreFocusOut: true,
  });

  if (!selected) {
    return;
  }

  switch (selected.action) {
    case 'panel':
      await monitor.openLiveMonitorPanel(connection);
      break;
    case 'live-terminal':
      await monitor.watchLiveTerminal(connection);
      break;
    case 'quick':
      await monitor.quickStatus(connection);
      break;
    case 'diagnose':
      await monitor.diagnoseSlowness(connection);
      break;
    case 'watch':
      await monitor.watchStatus(connection, 5);
      break;
    case 'services':
      await monitor.listServices(connection);
      break;
    case 'logs':
      await monitor.recentLogs(connection);
      break;
    case 'network':
      await monitor.networkDiagnostics(connection);
      break;
    case 'check-service':
      const serviceName = await vscode.window.showInputBox({
        prompt: 'Enter service name to check',
        placeHolder: 'nginx, mysql, docker, etc.',
      });
      if (serviceName) {
        await monitor.checkService(connection, serviceName);
      }
      break;
  }
}

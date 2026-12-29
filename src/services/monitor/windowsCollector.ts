import type { SSHConnection } from '../../connection/SSHConnection';
import { infoLog } from '../../utils/diagnosticLog';
import type { ScriptRunner } from '../../utils/windowsServer';
import { CommandGuard } from '../CommandGuard';
import { readWindowsServices, readWindowsStatus, type WindowsService, type WindowsStatus } from '../windowsSystem';
import type { Snapshot } from './types';

/** Virus scanners can make every start of PowerShell take more than ten seconds, before it does anything. */
export const WINDOWS_DEADLINE_MS = 45_000;
const MEASURE_MS = 1000;

/** The connection for one script that has to be ready in time and that can be cancelled. */
export function withDeadline(connection: SSHConnection, ms: number, signal?: AbortSignal): ScriptRunner {
  return {
    host: connection.host,
    async execWithExitCode(command) {
      const { stdout, stderr, code, finished } = await CommandGuard.getInstance().execWithDeadline(connection, command, ms, signal);
      if (!finished) { throw new Error(`No answer in ${ms / 1000} seconds`); }
      return { stdout, stderr, code: code ?? 1 };
    },
  };
}

export function fromWindows(status: WindowsStatus, services: WindowsService[] | null, at: number, tookMs: number, noServices = 'this account may not read them'): Snapshot {
  const percent = (part: number, all: number) => (all > 0 ? part * 100 / all : 0);
  return {
    at, tookMs, system: 'windows', host: status.hostname || null, os: status.system.replace(/^Microsoft /, '') || null,
    processors: status.processors, uptimeSeconds: status.uptimeSeconds, limits: null,
    cpu: status.cpu === null ? null : {
      busy: status.cpu, user: null, system: null, waiting: null, stolen: null, runnable: null, load: null, pressure: null, throttled: null,
    },
    memory: {
      total: status.memoryTotal, available: status.memoryFree, cache: null, swapTotal: status.pageFileTotal, swapUsed: status.pageFileUsed ?? null,
      swapIn: null, pressure: null, killed: null,
    },
    disks: status.disks.map((d) => ({
      mount: d.name.replace(/\\$/, ''), size: d.size, free: d.free, usedPercent: percent(d.size - d.free, d.size), inodesUsedPercent: null, network: false,
    })),
    diskActivity: null, diskPressure: null,
    // A virtual switch passes on what the network card next to it has already counted, and so does a team of cards.
    network: status.network.map((n) => ({
      name: n.name, receive: n.receive, send: n.send, counted: !/^vEthernet|VirtualBox|VMware|Multiplexor|TAP-|WireGuard|Wintun|Tailscale/i.test(`${n.name} ${n.description}`),
    })),
    services: services && { running: services.filter((s) => s.state === 'Running').length, failed: null },
    processes: status.processes.map((p) => ({
      pid: p.pid, user: p.user, name: p.name, command: p.commandLine || p.name, cpu: p.cpu, memory: p.rss, seconds: null, zombie: false,
    })),
    missing: [
      ...(status.cpu === null ? ['processor use (this account may not read it)'] : []),
      'disk speed',
      services ? 'failed services' : `services (${noServices})`,
    ],
  };
}

export async function collectWindows(connection: SSHConnection, signal?: AbortSignal): Promise<Snapshot> {
  const start = Date.now();
  const runner = withDeadline(connection, WINDOWS_DEADLINE_MS, signal);
  let noServices: string | undefined;
  const [status, services] = await Promise.all([
    readWindowsStatus(runner, MEASURE_MS),
    readWindowsServices(runner).catch((error: Error) => {
      infoLog('monitor-collect', 'windows-services/failed', { connectionId: connection.id, error: error.message });
      if (error.message.startsWith('No answer')) { noServices = 'no answer'; }
      return null;
    }),
  ]);
  return fromWindows(status, services, Date.now(), Date.now() - start, noServices);
}

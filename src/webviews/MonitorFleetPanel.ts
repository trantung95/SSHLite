import type * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import type { SSHConnection } from '../connection/SSHConnection';
import { ActivityService } from '../services/ActivityService';
import { collect } from '../services/monitor/collect';
import type { FleetRow, FleetView, FromPage } from '../services/monitor/types';
import { judge } from '../services/monitor/verdict';
import { ConnectionState } from '../types';
import { hasCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { addressOf, MonitorPanel, percentUsed } from './MonitorPanel';
import { MonitorPage, type PageOwner } from './monitorPage';

const AT_ONCE = 4;

/** Servers with a problem first, then those without an answer, then the calm ones, then those still being checked. */
function rank(row: FleetRow): number {
  if (row.status === 'checking') { return 4; }
  if (row.status === 'failed') { return 1; }
  return row.level === 'bad' ? 0 : row.level === 'warn' ? 2 : 3;
}

/** One line for each connected server. Each is measured once, when the table is opened and on a click. */
export class MonitorFleetPanel implements PageOwner {
  private static current: MonitorFleetPanel | undefined;
  private static context: vscode.ExtensionContext;
  private static onUse: ((connectionId: string) => void) | undefined;

  /** `onUse` hears of each server that is about to be measured: a search must not disconnect it then. */
  static initialize(context: vscode.ExtensionContext, onUse?: (connectionId: string) => void): void {
    MonitorFleetPanel.context = context;
    MonitorFleetPanel.onUse = onUse;
    context.subscriptions.push({ dispose: () => MonitorFleetPanel.current?.page.close() });
  }

  static servers(): SSHConnection[] {
    return ConnectionManager.getInstance().getAllConnections()
      .filter((c) => c.state === ConnectionState.Connected && hasCapability(c, 'supportsExec'));
  }

  static show(): void {
    if (MonitorFleetPanel.current) {
      MonitorFleetPanel.current.page.reveal();
      void MonitorFleetPanel.current.check();
    } else {
      MonitorFleetPanel.current = new MonitorFleetPanel();
    }
  }

  private readonly page: MonitorPage;
  private rows: FleetRow[] = [];
  private at: number | null = null;
  private checking: AbortController | undefined;

  private constructor() {
    this.page = MonitorPage.open(MonitorFleetPanel.context, 'Monitor: Connected Servers', this);
    void this.check();
  }

  view(): FleetView {
    return { kind: 'fleet', checking: !!this.checking, at: this.at, rows: this.rows };
  }

  closed(): void {
    MonitorFleetPanel.current = undefined;
    this.checking?.abort();
    this.checking = undefined;
  }

  shown(): void { this.page.update(); }

  async receive(message: FromPage): Promise<void> {
    if (message.type === 'check') { return this.check(); }
    if (message.type === 'open' && this.rows.some((r) => r.id === message.id)) {
      const connection = MonitorFleetPanel.servers().find((c) => c.id === message.id);
      if (!connection) { throw new Error('This server is no longer connected.'); }
      MonitorPanel.show(connection);
    }
  }

  private async check(): Promise<void> {
    if (this.checking) { return; }
    const run = this.checking = new AbortController();
    const waiting = MonitorFleetPanel.servers().sort((a, b) => a.host.name.localeCompare(b.host.name));
    infoLog('monitor-fleet', 'check/begin', { servers: waiting.length });
    for (const connection of waiting) { MonitorFleetPanel.onUse?.(connection.id); }
    this.rows = waiting.map((c) => ({
      id: c.id, name: c.host.name, address: addressOf(c.host), status: 'checking', level: null, text: '', cpu: null, memory: null, disk: null,
    }));
    this.page.update();
    const activities = ActivityService.getInstance();
    const activity = activities.startActivity('monitor', 'all', 'All servers', `Check ${waiting.length} connected servers`, { cancellable: true, onCancel: () => run.abort() });
    const worker = async () => {
      for (let connection = waiting.shift(); connection && !run.signal.aborted; connection = waiting.shift()) {
        const result = await this.measure(connection, run.signal);
        if (this.checking !== run) { return; }
        this.rows = this.rows.map((r) => (r.id === connection!.id ? { ...r, ...result } : r)).sort((a, b) => rank(a) - rank(b));
        this.page.update();
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    if (run.signal.aborted) { activities.cancelActivity(activity); } else { activities.completeActivity(activity); }
    if (this.checking !== run) { return; }
    this.rows = this.rows.map((r) => (r.status === 'checking' ? { ...r, status: 'failed', text: 'The check was cancelled.' } : r));
    this.checking = undefined;
    this.at = !run.signal.aborted || this.rows.some((r) => r.status === 'ready') ? Date.now() : null;
    infoLog('monitor-fleet', 'check/end', { failed: this.rows.filter((r) => r.status === 'failed').length, cancelled: run.signal.aborted });
    this.page.update();
  }

  private async measure(connection: SSHConnection, signal: AbortSignal): Promise<Partial<FleetRow>> {
    try {
      const snapshot = await collect(connection, signal);
      const worst = judge(snapshot).find((f) => f.level !== 'note');
      const full = (snapshot.disks ?? []).flatMap((d) => d.usedPercent ?? []);
      return {
        status: 'ready', level: worst?.level ?? null, text: worst?.title ?? 'Nothing abnormal in what was checked',
        cpu: snapshot.cpu?.busy ?? null, memory: snapshot.memory && percentUsed(snapshot.memory), disk: full.length ? Math.max(...full) : null,
      };
    } catch (error) {
      infoLog('monitor-fleet', 'server/failed', { connectionId: connection.id, error: (error as Error).message });
      return { status: 'failed', text: signal.aborted ? 'The check was cancelled.' : (error as Error).message };
    }
  }
}

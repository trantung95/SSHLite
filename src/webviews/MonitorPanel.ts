import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import type { SSHConnection } from '../connection/SSHConnection';
import { buildUri } from '../providers/VirtualDocProviders';
import { ActivityService } from '../services/ActivityService';
import { collect } from '../services/monitor/collect';
import { forwardTarget, listPorts, scanFolder, serviceLog } from '../services/monitor/details';
import { judge } from '../services/monitor/verdict';
import {
  WATCH_CHOICES, type Finding, type FolderScan, type FromPage, type PortList, type ProcessUse, type ServerView, type Snapshot, type WatchSeconds,
} from '../services/monitor/types';
import { HostService } from '../services/HostService';
import { PortForwardService } from '../services/PortForwardService';
import { ServerMonitorService } from '../services/ServerMonitorService';
import { SystemToolsService } from '../services/SystemToolsService';
import { ConnectionState, type IHostConfig } from '../types';
import { assertCapability } from '../utils/capabilityGuard';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { describeRoute } from '../utils/hostId';
import { unlinked } from '../utils/notificationText';
import { fromWindowsPath, isWindowsServer } from '../utils/windowsServer';
import { MonitorPage, type PageOwner } from './monitorPage';

const HISTORY = 60;
const FAILURES_BEFORE_STOP = 3;
/** Before something is stopped or restarted, older numbers are measured again. */
const FRESH_MS = 15_000;
/** The start of a process is calculated from two clocks, and the answer needs time to arrive. */
const START_TOLERANCE_MS = 5_000;
export const SERVICE_LOG_SCHEME = 'sshlite-service-log';

/** With the route: two servers behind different jump hosts can have the same address. */
export const addressOf = (host: IHostConfig): string =>
  [`${host.username}@${host.host}${host.port === 22 ? '' : `:${host.port}`}`, describeRoute(host)].filter(Boolean).join(' ');

/** The logs that were asked for. VS Code takes the text of a read-only document from here. */
class ServiceLogs implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.toString()) ?? 'Open this log again with "View log" in the Server Monitor.';
  }

  async show(connection: SSHConnection, service: string, text: string): Promise<void> {
    // The account too: VS Code ignores upper and lower case in the id, so accounts Web and web would share a tab
    const { username, name } = connection.host;
    const uri = buildUri(SERVICE_LOG_SCHEME, connection.id, `/${encodeURIComponent(`${service} on ${username}@${name}`)}.log`);
    this.texts.set(uri.toString(), text);
    this.changed.fire(uri);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    const end = document.lineAt(document.lineCount - 1).range.end;
    editor.revealRange(new vscode.Range(end, end));
  }
}

/** The monitor of one server. It measures when it is opened, on a click, and on a timer only while Watch is on. */
export class MonitorPanel implements PageOwner {
  private static readonly panels = new Map<string, MonitorPanel>();
  private static context: vscode.ExtensionContext;
  private static readonly logs = new ServiceLogs();
  private static onUse: ((connectionId: string) => void) | undefined;

  /** `onUse` hears of each check: a search must not disconnect a server that is being watched. */
  static initialize(context: vscode.ExtensionContext, onUse?: (connectionId: string) => void): void {
    MonitorPanel.context = context;
    MonitorPanel.onUse = onUse;
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(SERVICE_LOG_SCHEME, MonitorPanel.logs),
      { dispose: () => MonitorPanel.disposeAll() },
    );
  }

  static show(connection: SSHConnection): void {
    assertCapability(connection, 'supportsExec');
    const open = MonitorPanel.panels.get(connection.id);
    if (open) {
      open.page.reveal();
      void open.check();
      return;
    }
    MonitorPanel.panels.set(connection.id, new MonitorPanel(connection));
  }

  static disposeAll(): void {
    for (const panel of [...MonitorPanel.panels.values()]) { panel.page.close(); }
  }

  private readonly id: string;
  private host: IHostConfig;
  private readonly windows: boolean;
  private readonly page: MonitorPage;
  private readonly subscriptions: vscode.Disposable[];

  private status: ServerView['status'] = 'checking';
  private error: string | null = null;
  private snapshot: Snapshot | null = null;
  private measuredOn: SSHConnection | undefined;
  private old = false;
  private findings: Finding[] = [];
  private isClosed = false;
  private checking: AbortController | undefined;
  private checkingForWatch = false;
  private checkDone = Promise.resolve();
  private checkAgain = false;
  private lastCheckEnded = 0;

  private watch: WatchSeconds = 0;
  private watchNote: string | null = null;
  private watchActivity: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private failures = 0;
  private history: ServerView['history'] = { cpu: [], memory: [] };

  private scan: FolderScan | null = null;
  private scanning: AbortController | undefined;
  private ports: PortList | null = null;
  private listing: AbortController | undefined;
  private readingLog: AbortController | undefined;
  private wantsConnection = false;

  private constructor(connection: SSHConnection) {
    this.id = connection.id;
    this.host = connection.host;
    this.windows = isWindowsServer(connection);
    this.page = MonitorPage.open(MonitorPanel.context, `Monitor: ${connection.host.name}`, this);
    const manager = ConnectionManager.getInstance();
    this.subscriptions = [
      manager.onDidChangeConnections(() => this.followConnection()),
      manager.onReconnecting(({ connectionId }) => { if (connectionId === this.id) { this.followConnection(); } }),
    ];
    void this.check();
  }

  view(): ServerView {
    return {
      kind: 'server', name: this.host.name, address: addressOf(this.host), windows: this.windows,
      status: this.status, reconnecting: this.status === 'lost' && ConnectionManager.getInstance().isReconnecting(this.id),
      error: this.error, snapshot: this.snapshot, old: this.old, findings: this.findings,
      watch: this.watch, watchNote: this.watchNote, history: this.history, scan: this.scan, ports: this.ports,
    };
  }

  closed(): void {
    this.isClosed = true;
    MonitorPanel.panels.delete(this.id);
    this.subscriptions.forEach((s) => s.dispose());
    this.setWatch(0);
    this.abortAll();
  }

  /** Watch rests while nobody can see it. */
  shown(visible: boolean): void {
    if (!visible) {
      clearTimeout(this.timer);
      return;
    }
    if (this.watch && this.status !== 'lost') {
      // A gap in the lines, when a check was missed in the meantime
      if (Date.now() > this.lastCheckEnded + this.watch * 1000) { this.remember(null, null); }
      this.schedule();
    }
    this.page.update();
  }

  async receive(message: FromPage): Promise<void> {
    if (message.type === 'reconnect') { return this.reconnect(); }
    if (message.type === 'watch') {
      const seconds = WATCH_CHOICES.find((choice) => choice === message.seconds);
      if (seconds !== undefined) { this.setWatch(seconds); }
      return;
    }
    if (message.type === 'stopScan') {
      this.scanning?.abort();
      return;
    }
    const connection = this.connection();
    if (!connection) { return this.followConnection(); }
    switch (message.type) {
      case 'check': return this.check();
      case 'stop': return this.stopProcess(message.pid);
      case 'scan': return this.measureFolder(connection, message.path);
      case 'showFolder':
        if (this.knownFolders().includes(message.path)) {
          await vscode.commands.executeCommand('sshLite.goToPath', connection, this.windows ? fromWindowsPath(message.path) : message.path);
          await vscode.commands.executeCommand('sshLite.fileExplorer.focus');
        }
        return;
      case 'ports': return this.findPorts(connection);
      case 'forward': return this.forward(message.port);
      case 'serviceLog':
        if (this.isFailedService(message.name)) { await this.showLog(connection, message.name); }
        return;
      case 'restartService': return this.restart(message.name);
      case 'services':
        await vscode.commands.executeCommand('sshLite.manageRemoteService', connection);
        return;
      case 'terminal': return ServerMonitorService.getInstance().watchLiveTerminal(connection);
    }
  }

  /** A reconnect replaces the connection object, so it is looked up every time. */
  private connection(): SSHConnection | undefined {
    const connection = ConnectionManager.getInstance().getConnection(this.id);
    return connection?.state === ConnectionState.Connected ? connection : undefined;
  }

  /** The question to the user can stay open for long. */
  private stillConnected(): SSHConnection {
    const connection = this.connection();
    if (!connection) { throw new Error(`The connection to ${this.host.name} was lost.`); }
    return connection;
  }

  private followConnection(): void {
    if (!this.connection()) {
      if (this.status !== 'lost') {
        infoLog('monitor-panel', 'connection-lost', { connectionId: this.id });
        clearTimeout(this.timer);
        this.abortAll();
        this.status = 'lost';
        this.old = !!this.snapshot;
      }
    } else if (this.status === 'lost') {
      infoLog('monitor-panel', 'connection-back', { connectionId: this.id, wantsConnection: this.wantsConnection, watch: this.watch });
      this.status = this.snapshot ? 'ready' : 'checking';
      this.error = null;
      const visibleWatch = this.watch > 0 && this.page.visible;
      if (this.wantsConnection || visibleWatch || !this.snapshot) { void this.check(); }
      this.wantsConnection = false;
    } else {
      return;
    }
    this.page.update();
  }

  private async reconnect(): Promise<void> {
    if (this.connection()) { return this.followConnection(); }
    // Another address, user or route is another id. The old one must not be used behind the user's back.
    const host = HostService.getInstance().getAllHosts().find((h) => h.id === this.id);
    if (!host) { throw new Error(`${this.host.name} was changed or removed in the Hosts panel. Open the monitor from its row there.`); }
    this.host = host;
    this.wantsConnection = true;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: unlinked(`Connecting to ${this.host.name}...`) },
        () => ConnectionManager.getInstance().connect(this.host),
      );
      this.followConnection();
    } catch (error) {
      this.wantsConnection = false;
      if ((error as { code?: string }).code === 'CANCELLED') { return; }
      throw new Error(`Connection to ${this.host.name} failed: ${(error as Error).message}`);
    }
  }

  private abortAll(): void {
    for (const running of [this.checking, this.scanning, this.listing, this.readingLog]) { running?.abort(); }
    this.checking = this.scanning = this.listing = this.readingLog = undefined;
    this.checkAgain = false;
    if (this.scan?.status === 'running') { this.scan = null; }
    if (this.ports?.status === 'running') { this.ports = null; }
  }

  /** One at a time: a second request waits for the answer of the first. */
  private check(byWatch = false): Promise<void> {
    if (this.isClosed) { return Promise.resolve(); }
    if (this.checking) {
      this.checkingForWatch &&= byWatch;
      return this.checkDone;
    }
    const connection = this.connection();
    if (!connection) {
      this.followConnection();
      return Promise.resolve();
    }
    return this.checkDone = this.measure(connection, byWatch);
  }

  private async measure(connection: SSHConnection, byWatch: boolean): Promise<void> {
    clearTimeout(this.timer);
    MonitorPanel.onUse?.(this.id);
    const run = this.checking = new AbortController();
    this.checkingForWatch = byWatch;
    this.status = 'checking';
    this.page.update();
    const activities = ActivityService.getInstance();
    const activity = byWatch ? ''
      : activities.startActivity('monitor', this.id, this.host.name, `Check ${this.host.name}`, { cancellable: true, onCancel: () => run.abort() });
    const log = byWatch ? diagLog : infoLog;
    log('monitor-panel', 'check/begin', { connectionId: this.id, byWatch });
    let snapshot: Snapshot | undefined;
    let error: string | null = null;
    try {
      snapshot = await collect(connection, run.signal);
    } catch (e) {
      error = (e as Error).message;
    }
    const cancelled = run.signal.aborted;
    (error === null ? log : infoLog)('monitor-panel', 'check/end', { connectionId: this.id, tookMs: snapshot?.tookMs, missing: snapshot?.missing, cancelled, error });
    if (cancelled) { activities.cancelActivity(activity); } else if (error !== null) { activities.failActivity(activity, error); }
    // The panel was closed or the connection was lost in the meantime
    if (this.checking !== run) { return; }
    this.checking = undefined;
    this.lastCheckEnded = Date.now();
    if (cancelled) {
      this.status = this.snapshot ? 'ready' : 'failed';
      this.error = this.snapshot ? null : 'The check was cancelled.';
    } else if (snapshot) {
      this.findings = judge(snapshot, this.snapshot ?? undefined);
      this.snapshot = snapshot;
      this.measuredOn = connection;
      this.old = false;
      this.status = 'ready';
      this.error = null;
      this.failures = 0;
      this.remember(snapshot.cpu?.busy ?? null, snapshot.memory && percentUsed(snapshot.memory));
      activities.completeActivity(activity, this.findings.find((f) => f.level !== 'note')?.title ?? 'Nothing abnormal in what was checked');
    } else if (!this.connection()) {
      return this.followConnection();
    } else {
      this.status = 'failed';
      this.error = error;
      this.old = !!this.snapshot;
      this.remember(null, null);
      this.failures++;
      if (this.watch && this.failures >= FAILURES_BEFORE_STOP) {
        this.setWatch(0);
        this.watchNote = `Watch was turned off: ${FAILURES_BEFORE_STOP} checks in a row failed.`;
      }
    }
    this.schedule();
    this.page.update();
    if (this.checkAgain) {
      this.checkAgain = false;
      await this.check();
    }
  }

  /** After something was changed on the server: a check that is already running may not have seen it. */
  private checkAfterChange(): void {
    if (this.checking) { this.checkAgain = true; } else { void this.check(); }
  }

  private remember(cpu: number | null, memory: number | null): void {
    if (!this.watch) { return; }
    this.history = { cpu: [...this.history.cpu, cpu].slice(-HISTORY), memory: [...this.history.memory, memory].slice(-HISTORY) };
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.watch || !this.page.visible || this.status === 'lost' || this.checking) { return; }
    const wait = Math.max(0, this.lastCheckEnded + this.watch * 1000 - Date.now());
    this.timer = setTimeout(() => void this.check(true), wait);
  }

  private setWatch(seconds: WatchSeconds): void {
    if (seconds === this.watch) { return; }
    infoLog('monitor-panel', 'watch', { connectionId: this.id, seconds });
    const activities = ActivityService.getInstance();
    if (this.watchActivity) {
      const ended = this.watchActivity;
      this.watchActivity = undefined;
      activities.completeActivity(ended);
    }
    if (!this.watch) { this.history = { cpu: [], memory: [] }; }
    this.watch = seconds;
    this.watchNote = null;
    this.failures = 0;
    clearTimeout(this.timer);
    if (!seconds && this.checkingForWatch) { this.checking?.abort(); }
    if (seconds) {
      this.watchActivity = activities.startActivity('monitor', this.id, this.host.name, `Watch ${this.host.name}`, {
        detail: `every ${seconds} seconds while its tab is visible`, cancellable: true, onCancel: () => {
          this.watchActivity = undefined;
          this.setWatch(0);
          this.page.update();
        },
      });
      if (this.connection()) { void this.check(true); }
    }
    this.page.update();
  }

  /** The numbers can be old, and another connection can lead to a server that was restarted. */
  private async measureUnlessFresh(what: string): Promise<void> {
    const fresh = () => !!this.snapshot && !this.old && this.measuredOn === this.connection() && Date.now() - this.snapshot.at <= FRESH_MS;
    if (fresh()) { return; }
    this.stillConnected();
    await this.check();
    if (!fresh()) { throw new Error(`Could not check whether ${what}, so nothing was changed.`); }
  }

  /** A number is given to a new process later, and a program can change its command line. */
  private async stillRuns(wanted: ProcessUse, startedAt: number | null): Promise<boolean> {
    await this.measureUnlessFresh(`${wanted.name} (PID ${wanted.pid}) is still running`);
    const now = this.snapshot!.processes?.find((p) => p.pid === wanted.pid);
    const start = startOf(now, this.snapshot!);
    const same = !!now && now.name === wanted.name
      && (startedAt === null || start === null ? now.command === wanted.command : Math.abs(start - startedAt) <= START_TOLERANCE_MS);
    if (!same) { void vscode.window.showInformationMessage(unlinked(`${wanted.name} (PID ${wanted.pid}) is no longer running on ${this.host.name}.`)); }
    return same;
  }

  private async stopProcess(pid: number): Promise<void> {
    const wanted = this.snapshot?.processes?.find((p) => p.pid === pid);
    if (!wanted || pid === 1) { return; }
    const startedAt = startOf(wanted, this.snapshot!);
    if (!await this.stillRuns(wanted, startedAt)) { return; }
    const { command } = this.snapshot!.processes!.find((p) => p.pid === pid)!;
    const action = this.windows
      ? await vscode.window.showWarningMessage(`End PID ${pid} (${command}) on ${this.host.name}?`,
        { modal: true, detail: 'Windows ends it at once: the program cannot save anything first.' }, 'Kill')
      : await vscode.window.showWarningMessage(`Send SIGTERM to PID ${pid} (${command}) on ${this.host.name}?`,
        { modal: true }, 'Kill', 'Kill (sudo)');
    // The question can have been open for hours
    if (!action || !await this.stillRuns(wanted, startedAt)) { return; }
    await SystemToolsService.getInstance().killProcess(this.stillConnected(), pid, action === 'Kill (sudo)');
    vscode.window.setStatusBarMessage(`$(check) ${this.windows ? 'Ended' : 'Sent SIGTERM to'} PID ${pid}`, 3000);
    this.checkAfterChange();
  }

  private isFailedService(name: string): boolean {
    return this.snapshot?.services?.failed?.some((s) => s.name === name) ?? false;
  }

  /** Somebody may have repaired it already: a restart would interrupt it. */
  private async stillFailed(name: string): Promise<boolean> {
    await this.measureUnlessFresh(`${name} is still failed`);
    if (!this.snapshot!.services?.failed) { throw new Error(`Could not check whether ${name} is still failed, so nothing was changed.`); }
    const failed = this.isFailedService(name);
    if (!failed) { void vscode.window.showInformationMessage(unlinked(`${name} on ${this.host.name} is no longer failed, so it was not restarted.`)); }
    return failed;
  }

  private async restart(name: string): Promise<void> {
    if (!this.isFailedService(name) || !await this.stillFailed(name)) { return; }
    const action = await vscode.window.showWarningMessage(`Restart ${name} on ${this.host.name}?`, { modal: true }, 'Restart');
    if (action !== 'Restart' || !await this.stillFailed(name)) { return; }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: unlinked(`Restarting ${name} on ${this.host.name}...`) },
      () => SystemToolsService.getInstance().runServiceAction(this.stillConnected(), name, 'restart', true),
    );
    vscode.window.setStatusBarMessage(`$(check) Restarted ${name}`, 3000);
    this.checkAfterChange();
  }

  /** Runs `work` as an activity that can be cancelled there. */
  private async tracked<T>(description: string, run: AbortController, work: () => Promise<T>): Promise<T> {
    const activities = ActivityService.getInstance();
    const activity = activities.startActivity('monitor', this.id, this.host.name, description, { cancellable: true, onCancel: () => run.abort() });
    try {
      const result = await work();
      activities.completeActivity(activity);
      return result;
    } catch (error) {
      if (run.signal.aborted) { activities.cancelActivity(activity); } else { activities.failActivity(activity, (error as Error).message); }
      throw error;
    }
  }

  private async showLog(connection: SSHConnection, name: string): Promise<void> {
    this.readingLog?.abort();
    const run = this.readingLog = new AbortController();
    try {
      const text = await this.tracked(`Log of ${name}`, run, async () => vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: unlinked(`Reading the log of ${name} on ${this.host.name}...`), cancellable: true },
        (_progress, token) => {
          token.onCancellationRequested(() => run.abort());
          return serviceLog(connection, name, run.signal);
        }));
      if (this.readingLog === run) { await MonitorPanel.logs.show(connection, name, text); }
    } finally {
      if (this.readingLog === run) { this.readingLog = undefined; }
    }
  }

  private knownFolders(): string[] {
    return [
      ...(this.snapshot?.disks ?? []).map((d) => d.mount),
      ...this.findings.flatMap((f) => f.folder ?? []),
      ...(this.scan ? [...this.scan.trail, ...this.scan.children.map((c) => c.path), ...this.scan.otherDisks] : []),
    ];
  }

  private async measureFolder(connection: SSHConnection, path: string): Promise<void> {
    if (!this.knownFolders().includes(path)) { return; }
    this.scanning?.abort();
    const run = this.scanning = new AbortController();
    const before = this.scan?.status === 'running' ? null : this.scan;
    const at = before ? before.trail.indexOf(path) : -1;
    const trail = !before ? [path] : at >= 0 ? before.trail.slice(0, at + 1)
      : before.children.some((c) => c.path === path) ? [...before.trail, path] : [path];
    const start = Date.now();
    const show = (change: Partial<FolderScan>) => {
      this.scan = {
        path, trail, status: 'done', error: null, seconds: Math.round((Date.now() - start) / 1000),
        total: null, children: [], files: null, denied: 0, partial: false, otherDisks: [], subvolumes: false, ...change,
      };
      this.page.update();
    };
    show({ status: 'running' });
    try {
      const sizes = await this.tracked(`Measure ${path}`, run, () => scanFolder(connection, path, run.signal));
      if (this.scanning === run) { show(sizes); }
    } catch (error) {
      if (this.scanning !== run) { return; }
      if (run.signal.aborted) {
        this.scan = before;
        this.page.update();
      } else {
        show({ status: 'failed', error: (error as Error).message });
      }
    } finally {
      if (this.scanning === run) { this.scanning = undefined; }
    }
  }

  private async findPorts(connection: SSHConnection): Promise<void> {
    if (this.listing) { return; }
    const run = this.listing = new AbortController();
    const before = this.ports;
    this.ports = { status: 'running', error: null, ports: this.ports?.ports ?? [] };
    this.page.update();
    let result: PortList | null;
    try {
      result = { status: 'done', error: null, ports: await this.tracked('List open ports', run, () => listPorts(connection, run.signal)) };
    } catch (error) {
      result = run.signal.aborted ? before : { status: 'failed', error: (error as Error).message, ports: [] };
    }
    if (this.listing !== run) { return; }
    this.listing = undefined;
    this.ports = result;
    this.page.update();
  }

  private async forward(port: number): Promise<void> {
    const open = this.ports?.ports.find((p) => p.port === port && p.protocol === 'tcp');
    if (!open) { return; }
    const typed = await vscode.window.showInputBox({
      title: `Forward port ${port} of ${this.host.name}`,
      prompt: 'Port on this computer',
      // Ports below 1024 often need administrator rights on this computer.
      value: String(port < 1024 ? port + 8000 : port),
      validateInput: (text) => (/^\d{1,5}$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= 65535 ? undefined : 'Enter a port from 1 to 65535'),
    });
    if (!typed) { return; }
    // It shows its own message when the port cannot be opened.
    await PortForwardService.getInstance().forwardPort(this.stillConnected(), Number(typed), forwardTarget(open), port,
      { interactiveCreate: true, retry: () => this.forward(port) });
  }
}

const startOf = (process: ProcessUse | undefined, { at }: Snapshot): number | null =>
  (process?.seconds == null ? null : at - process.seconds * 1000);

export const percentUsed = (memory: { total: number; available: number }): number | null =>
  (memory.total > 0 ? (memory.total - memory.available) * 100 / memory.total : null);

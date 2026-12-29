import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { hasCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import {
  RemoteEnvDocumentProvider, RemoteCronDocumentProvider,
} from '../providers/VirtualDocProviders';
import { registerProcessAndServiceCommands } from './processAndServiceCommands';
import { registerEnvAndCronCommands } from './envAndCronCommands';
import { registerSnippetCommands } from './snippetCommands';
import { registerBatchAndScriptCommands } from './batchAndScriptCommands';
import { registerKeyCommands } from './keyCommands';
import { registerDiffCommand } from './diffCommand';
import { unlinked } from '../utils/notificationText';

export type Logger = (event: string, detail?: string) => void;

export interface ToolsContext {
  log: Logger;
  logResult: (event: string, success: boolean, detail?: string) => void;
  envProvider: RemoteEnvDocumentProvider;
  cronProvider: RemoteCronDocumentProvider;
  outputChannel: vscode.OutputChannel;
  /** Told which connections the user picked for a tool. */
  onPicked?: (connectionId: string) => void;
}

let onPicked: ToolsContext['onPicked'];

export function getConnectedConnections(): SSHConnection[] {
  // Every SSH Tool runs a remote command (exec). Exclude FTP connections so the
  // pickers never offer one (FTP has no exec and would crash). resolvePreselect
  // already rejects FTP tree items because it duck-types on `.exec`.
  return ConnectionManager.getInstance()
    .getAllConnections()
    .filter((c) => c.state === 'connected' && hasCapability(c, 'supportsExec'));
}

function isUsable(c: SSHConnection | undefined): c is SSHConnection {
  return !!c && c.state === 'connected' && typeof c.exec === 'function' && hasCapability(c, 'supportsExec');
}

/**
 * Coerce a command argument into live SSHConnections. VS Code passes whatever
 * the invocation context provides: an SSHConnection (rare), or - when the
 * command runs from a context menu - a tree item. A host row is a
 * `ServerTreeItem` (has `.hosts`: host configs with `.id`); an account row has
 * `.hostConfig`; a connection row is a `ConnectionTreeItem` (has `.connection`).
 * Duck-typed so this module does not depend on the tree-provider classes (avoids
 * an import cycle). undefined = no server was clicked; [] = the clicked server has
 * no usable connection.
 */
function resolvePreselect(arg: unknown): SSHConnection[] | undefined {
  if (!arg || typeof arg !== 'object') { return undefined; }
  const a = arg as Record<string, unknown>;

  // Already an SSHConnection (has exec() + a host config).
  if (typeof a.exec === 'function' && a.host) { return [arg as unknown as SSHConnection]; }

  // ConnectionTreeItem: carries the live connection directly.
  if (a.connection) {
    const conn = a.connection as SSHConnection;
    return isUsable(conn) ? [conn] : [];
  }

  // ServerTreeItem / account row: every connected account of this host.
  const hosts = Array.isArray(a.hosts) ? a.hosts : a.hostConfig ? [a.hostConfig] : undefined;
  if (!hosts) { return undefined; }
  const mgr = ConnectionManager.getInstance();
  const found = new Set<SSHConnection>();
  for (const h of hosts) {
    const id = (h as Record<string, unknown> | null)?.id;
    const c = typeof id === 'string' ? mgr.getConnection(id) : undefined;
    if (isUsable(c)) { found.add(c); }
  }
  return [...found];
}

function rowName(arg: unknown): string {
  const a = arg as { label?: unknown; hosts?: { name?: string }[]; hostConfig?: { name?: string }; connection?: SSHConnection };
  return a.hosts?.[0]?.name ?? a.hostConfig?.name ?? a.connection?.host?.name ?? (typeof a.label === 'string' ? a.label : 'this server');
}

export async function pickConnection(prompt: string, preselect?: unknown): Promise<SSHConnection | undefined> {
  const connection = await askForConnection(prompt, preselect);
  if (connection) onPicked?.(connection.id);
  return connection;
}

async function askForConnection(prompt: string, preselect?: unknown): Promise<SSHConnection | undefined> {
  const resolved = resolvePreselect(preselect);
  if (resolved && resolved.length === 0) {
    // Never fall back to another server: the user clicked this one.
    const name = rowName(preselect);
    infoLog('ssh-tools', 'row-not-connected', { name });
    vscode.window.showInformationMessage(unlinked(`There is no active SSH connection to ${name}. Connect to it first, then try again.`));
    return undefined;
  }
  const conns = resolved ?? getConnectedConnections();
  if (conns.length === 0) {
    vscode.window.showInformationMessage('No active SSH connections.');
    return undefined;
  }
  if (conns.length === 1) { return conns[0]; }
  const pick = await vscode.window.showQuickPick(
    conns.map((c) => ({ label: c.host.name, description: `${c.host.username}@${c.host.host}`, conn: c })),
    { placeHolder: prompt, ignoreFocusOut: true }
  );
  return pick?.conn;
}

export async function pickMultiConnection(prompt: string): Promise<SSHConnection[]> {
  const conns = getConnectedConnections();
  if (conns.length < 2) {
    vscode.window.showInformationMessage('Batch runner requires at least 2 active connections.');
    return [];
  }
  const picks = await vscode.window.showQuickPick(
    conns.map((c) => ({ label: c.host.name, description: `${c.host.username}@${c.host.host}`, conn: c, picked: true })),
    { placeHolder: prompt, canPickMany: true, ignoreFocusOut: true }
  );
  const connections: SSHConnection[] = picks ? picks.map((p: any) => p.conn) : [];
  for (const connection of connections) onPicked?.(connection.id);
  return connections;
}

export function registerSshToolsCommands(ctx: ToolsContext): vscode.Disposable[] {
  onPicked = ctx.onPicked;
  const disposables: vscode.Disposable[] = [];
  disposables.push(...registerProcessAndServiceCommands(ctx));
  disposables.push(...registerEnvAndCronCommands(ctx));
  disposables.push(...registerSnippetCommands(ctx));
  disposables.push(...registerBatchAndScriptCommands(ctx));
  disposables.push(...registerKeyCommands(ctx));
  disposables.push(...registerDiffCommand(ctx));
  return disposables;
}

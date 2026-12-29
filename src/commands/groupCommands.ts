/** Server groups in the Hosts panel: move, rename, remove, and act on a whole group. */
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';
import { HostGroupTreeItem, ServerTreeItem } from '../providers/HostTreeProvider';
import { CredentialService } from '../services/CredentialService';
import { HostService } from '../services/HostService';
import { groupKey, removeHostGroup, renameHostGroup, setHostGroup } from '../services/hostGroups';
import { SearchPanel } from '../webviews/SearchPanel';
import { ConnectionState, IHostConfig, SSHError } from '../types';
import { hasCapability } from '../utils/capabilityGuard';
import { isEndpointHost } from '../utils/hostId';
import { resolveTreeSelection } from '../utils/treeSelection';
import { infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';

export interface GroupCommandContext {
  /** Redraw the Hosts panel. */
  refresh(): void;
  /** The rows selected in the Hosts panel. */
  getSelection(): readonly unknown[];
  /** The folder the Files panel shows for a connection. */
  currentFolder(connectionId: string): string;
}

const FTP_LEFT_OUT = 'FTP servers cannot run commands or search';

const listedHosts = (): IHostConfig[] => HostService.getInstance().getAllHosts();

function groupNames(): string[] {
  const names = new Set(listedHosts().map((h) => h.group).filter((g): g is string => !!g));
  return [...names].sort((a, b) => a.localeCompare(b));
}

async function chooseGroup(item: unknown, placeHolder: string): Promise<string | undefined> {
  if (item instanceof HostGroupTreeItem) {
    return item.group;
  }
  const names = groupNames();
  if (names.length === 0) {
    vscode.window.showInformationMessage('There are no server groups yet. Right-click a server and choose "Move to Group...".');
    return undefined;
  }
  return vscode.window.showQuickPick(names, { placeHolder });
}

async function askGroupName(value: string, prompt: string): Promise<string | undefined> {
  const name = await vscode.window.showInputBox({
    prompt,
    value,
    ignoreFocusOut: true,
    validateInput: (text) => (text.trim() ? null : 'A group needs a name'),
  });
  return name?.trim() || undefined;
}

type GroupChoice = vscode.QuickPickItem & { action: 'set' | 'new' | 'none' };

async function moveToGroup(context: GroupCommandContext, item: unknown, items: unknown[] | undefined): Promise<void> {
  const servers = resolveTreeSelection(item, items, context.getSelection()).filter(
    (row): row is ServerTreeItem => row instanceof ServerTreeItem
  );
  if (servers.length === 0) {
    vscode.window.showInformationMessage('Select a server in the Hosts panel first.');
    return;
  }
  const hosts = servers.flatMap((s) => s.hosts);
  const keys = new Set(hosts.map(groupKey));
  const current = new Set(listedHosts().filter((h) => keys.has(groupKey(h))).map((h) => h.group));

  const choices: GroupChoice[] = groupNames().map((name) => ({
    label: name,
    description: current.size === 1 && current.has(name) ? 'current' : undefined,
    action: 'set',
  }));
  choices.push({ label: '$(add) New group...', action: 'new' });
  if ([...current].some(Boolean)) {
    choices.push({ label: 'No group', action: 'none' });
  }
  const what = servers.length === 1 ? `"${servers[0].hosts[0].name}"` : `${servers.length} servers`;
  const choice = await vscode.window.showQuickPick(choices, { placeHolder: `Move ${what} to which group?` });
  if (!choice) {
    return;
  }
  let group: string | undefined;
  if (choice.action === 'new') {
    group = await askGroupName('', 'Name of the new group');
    if (!group) {
      return;
    }
  } else if (choice.action === 'set') {
    group = choice.label;
  }
  await setHostGroup(hosts, group);
  context.refresh();
}

async function renameGroup(context: GroupCommandContext, item: unknown): Promise<void> {
  const group = await chooseGroup(item, 'Rename which group?');
  if (!group) {
    return;
  }
  const name = await askGroupName(group, `New name for the group "${group}"`);
  if (!name || name === group) {
    return;
  }
  if (groupNames().includes(name)) {
    const merge = await vscode.window.showWarningMessage(
      `A group "${name}" already exists. Move the servers of "${group}" into it?`,
      { modal: true },
      'Merge'
    );
    if (merge !== 'Merge') {
      return;
    }
  }
  await renameHostGroup(group, name);
  context.refresh();
}

async function removeGroup(context: GroupCommandContext, item: unknown): Promise<void> {
  const group = await chooseGroup(item, 'Remove which group?');
  if (!group) {
    return;
  }
  const confirm = await vscode.window.showWarningMessage(
    `Remove the group "${group}"? Its servers stay in the Hosts panel.`,
    { modal: true },
    'Remove Group'
  );
  if (confirm !== 'Remove Group') {
    return;
  }
  await removeHostGroup(group);
  context.refresh();
}

/** The account to log in with when none of a server's accounts is connected. */
function accountToConnect(accounts: IHostConfig[]): IHostConfig | undefined {
  const users = accounts.filter((a) => !isEndpointHost(a) && a.username);
  const credentials = CredentialService.getInstance();
  return users.find((a) => credentials.listCredentials(a.id).length > 0) ?? users[0];
}

function failureReason(error: unknown): string {
  if (error instanceof SSHError && error.code === 'CANCELLED') {
    return 'login cancelled';
  }
  return (error as Error).message;
}

interface GroupConnections {
  connections: SSHConnection[];
  /** Servers of the group that take no part, with the reason. */
  leftOut: string[];
}

/**
 * The connections of a group's SSH servers, one for each server. When some are not connected
 * the user decides: connect them first, go on without them, or stop (undefined).
 */
async function connectGroup(group: string, capability: 'supportsExec' | 'supportsSearch'): Promise<GroupConnections | undefined> {
  const manager = ConnectionManager.getInstance();
  const servers = new Map<string, IHostConfig[]>();
  for (const host of listedHosts().filter((h) => h.group === group)) {
    const key = groupKey(host);
    servers.set(key, [...(servers.get(key) ?? []), host]);
  }

  const connections: SSHConnection[] = [];
  const waiting: IHostConfig[][] = [];
  const ftp: string[] = [];
  const unable: string[] = [];
  const add = (connection: SSHConnection): void => {
    if (hasCapability(connection, capability)) {
      connections.push(connection);
    } else {
      unable.push(`${connection.host.name} (this server cannot do that)`);
    }
  };
  for (const accounts of servers.values()) {
    if (accounts[0].connectionType === 'ftp') {
      ftp.push(accounts[0].name);
      continue;
    }
    const live = accounts
      .map((a) => manager.getConnection(a.id))
      .find((c) => c?.state === ConnectionState.Connected);
    if (live) {
      // A search that ends while the others log in must not close it
      SearchPanel.getInstance().keepConnection(live.id);
      add(live);
    } else {
      waiting.push(accounts);
    }
  }
  const ftpNote = ftp.length > 0 ? [`${ftp.join(', ')} (${FTP_LEFT_OUT})`] : [];
  const sshServers = servers.size - ftp.length;
  if (sshServers === 0) {
    vscode.window.showErrorMessage(unlinked(`The group "${group}" has no SSH server. ${FTP_LEFT_OUT}.`));
    return undefined;
  }

  const failed: string[] = [];
  if (waiting.length > 0) {
    const buttons = ['Connect Them First', ...(connections.length > 0 ? ['Only Connected Ones'] : [])];
    const choice = await vscode.window.showWarningMessage(
      `${waiting.length} of ${sshServers} server${sshServers === 1 ? '' : 's'} in "${group}" ${waiting.length === 1 ? 'is' : 'are'} not connected.`,
      { modal: true, detail: waiting.map((a) => a[0].name).join(', ') },
      ...buttons
    );
    if (!choice) {
      return undefined;
    }
    if (choice === 'Only Connected Ones') {
      failed.push(...waiting.map((a) => `${a[0].name} (not connected)`));
    } else {
      const finished = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: unlinked(`Connecting the servers of "${group}"`), cancellable: true },
        async (progress, token) => {
          // One after the other: each login may ask for a password
          for (const [index, accounts] of waiting.entries()) {
            if (token.isCancellationRequested) {
              return false;
            }
            const account = accountToConnect(accounts);
            if (!account) {
              failed.push(`${accounts[0].name} (no user added)`);
              continue;
            }
            progress.report({ message: unlinked(`${index + 1} of ${waiting.length}: ${account.name}`) });
            const cancel = token.onCancellationRequested(() => void manager.disconnect(account.id));
            try {
              SearchPanel.getInstance().keepConnection(account.id);
              const credential = CredentialService.getInstance().listCredentials(account.id)[0];
              add(await (credential ? manager.connectWithCredential(account, credential) : manager.connect(account)));
            } catch (error) {
              infoLog('host-groups', 'connect-failed', { hostId: account.id, error: (error as Error).message });
              failed.push(`${account.name} (${failureReason(error)})`);
            } finally {
              cancel.dispose();
            }
          }
          return !token.isCancellationRequested;
        }
      );
      if (!finished) {
        return undefined;
      }
      if (failed.length > 0 && connections.length > 0) {
        void vscode.window.showWarningMessage(unlinked(`Could not connect: ${failed.join('; ')}. The other servers go on.`));
      }
    }
  }

  const leftOut = [...ftpNote, ...unable, ...failed];
  if (connections.length === 0) {
    vscode.window.showErrorMessage(unlinked(`No server in "${group}" is connected: ${leftOut.join('; ')}`));
    return undefined;
  }
  return { connections, leftOut };
}

async function runCommandOnGroup(item: unknown): Promise<void> {
  const group = await chooseGroup(item, 'Run a command on which group?');
  if (!group) {
    return;
  }
  const found = await connectGroup(group, 'supportsExec');
  if (found) {
    await vscode.commands.executeCommand('sshLite.batchRun', found.connections, found.leftOut);
  }
}

async function searchInGroup(context: GroupCommandContext, item: unknown): Promise<void> {
  const group = await chooseGroup(item, 'Search in which group?');
  if (!group) {
    return;
  }
  const found = await connectGroup(group, 'supportsSearch');
  if (!found) {
    return;
  }
  // Opening the panel fills its server list; then exactly the group's servers are ticked,
  // each at the folder the Files panel shows (what Search starts with)
  await vscode.commands.executeCommand('sshLite.showSearch');
  const panel = SearchPanel.getInstance();
  panel.clearScopes();
  for (const connection of found.connections) {
    panel.addScope(context.currentFolder(connection.id), connection);
  }
  if (found.leftOut.length > 0) {
    void vscode.window.showInformationMessage(unlinked(`Not searched: ${found.leftOut.join('; ')}`));
  }
}

export function registerGroupCommands(context: GroupCommandContext): vscode.Disposable[] {
  const register = (id: string, run: (item?: unknown, items?: unknown[]) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async (item?: unknown, items?: unknown[]) => {
      try {
        await run(item, items);
      } catch (error) {
        infoLog('host-groups', 'command-failed', { command: id, error: (error as Error).message });
        vscode.window.showErrorMessage(unlinked(`SSH Lite: ${(error as Error).message}`));
      }
    });
  return [
    register('sshLite.moveToGroup', (item, items) => moveToGroup(context, item, items)),
    register('sshLite.renameGroup', (item) => renameGroup(context, item)),
    register('sshLite.removeGroup', (item) => removeGroup(context, item)),
    register('sshLite.runCommandOnGroup', (item) => runCommandOnGroup(item)),
    register('sshLite.searchInGroup', (item) => searchInGroup(context, item)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('sshLite.hostGroups')) {
        context.refresh();
      }
    }),
  ];
}

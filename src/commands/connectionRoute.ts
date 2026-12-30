/** Asks how a server is reached, for Add Host and for "Set Connection Route...". */
import * as vscode from 'vscode';
import { checkJumpHosts, resolveJumpHost, serversJumpingThrough } from '../connection/jumpHosts';
import { expandProxyCommand } from '../connection/proxyCommand';
import { saveProxyPassword } from '../connection/route';
import type { ServerTreeItem } from '../providers/HostTreeProvider';
import { HostService } from '../services/HostService';
import { getConnectionType, type IHostConfig, type IHostRoute } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { buildHostId, buildServerKey, describeRoute, isEndpointHost, routeFields } from '../utils/hostId';
import { parseProxyUrl, splitProxyPassword } from '../utils/proxyUrl';
import { applyHostEdit, disconnectAccounts, liveAccounts } from './hostAccounts';
import { unlinked } from '../utils/notificationText';

/** Says which servers go through these accounts of one server by its name; '' when none does. */
function throughByName(accounts: readonly IHostConfig[]): string {
  const through = serversJumpingThrough(new Set(accounts.map((h) => h.id)));
  if (through.length === 0) {
    return '';
  }
  const names = through.slice(0, 10).map((n) => `"${n}"`).join(', ') + (through.length > 10 ? ` and ${through.length - 10} more` : '');
  return `${names} ${through.length === 1 ? 'goes' : 'go'} through "${accounts[0].name}" by that name. `;
}

/** Asks before a change after which others cannot go through a server by its name any more. True when it may be made. */
export async function mayChange(accounts: readonly IHostConfig[], to: Pick<IHostConfig, 'name' | 'connectionType'>): Promise<boolean> {
  const renamed = accounts.some((h) => h.name !== to.name);
  const through = renamed || to.connectionType === 'ftp' ? throughByName(accounts) : '';
  if (!through) {
    return true;
  }
  const [change, button] = renamed ? ['rename it', 'Rename'] : ['change it to FTP', 'Change'];
  return button === await vscode.window.showWarningMessage(
    `${through}If you ${change}, their route must be set again. ${button} it?`,
    { modal: true },
    button
  );
}

/** The part of the questions of Remove Host and Remove User about servers that go through this one. */
export function lostRoutes(accounts: readonly IHostConfig[]): string {
  const service = HostService.getInstance();
  const leaving = new Set(accounts.map((h) => h.id));
  // Another account, or an entry of the SSH config file with the same name, takes its place
  const nameStays = service.getAllHosts().some((h) => h.name === accounts[0]?.name && getConnectionType(h) === 'ssh' && !leaving.has(h.id))
    || accounts.some((h) => h.source === 'saved' && service.isInSSHConfig(h.id) && !service.isInSSHConfig(h.id, h.name));
  const through = nameStays ? '' : throughByName(accounts);
  return through && ` ${through}If you remove it, they cannot connect until their route is set again.`;
}

/** The answer of {@link askRoute}. `keepPassword` saves a password that was typed in a proxy address. */
export interface RouteAnswer {
  route: IHostRoute;
  keepPassword?: () => Promise<void>;
}

type Server = Pick<IHostConfig, 'name' | 'host' | 'port' | 'username'> & IHostRoute;

/** The message of what `check` throws, for an input box. */
function problem(check: () => unknown): string | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

function direct(server: Server, route: IHostRoute = {}): IHostConfig {
  const { name, host, port, username } = server;
  // A server without an account yet gets its users later: any name will do for the checks
  const target = { name, host, port, username: username || 'user', source: 'saved' as const, ...route };
  return { ...target, id: buildHostId(target) };
}

/** Undefined when the user cancels. "Directly" is the answer without any route field. */
export async function askRoute(server: Server): Promise<RouteAnswer | undefined> {
  const current = routeFields(server);
  const kinds: Array<{ label: string; detail: string; field?: keyof IHostRoute }> = [
    { label: 'Directly', detail: 'This computer can reach the server itself' },
    { label: 'Through a jump host', detail: 'Log in to another SSH server first and go on from there', field: 'proxyJump' },
    { label: 'Through a proxy', detail: 'A SOCKS5 or HTTP proxy server', field: 'proxyUrl' },
    { label: 'Through a proxy command', detail: 'A program on this computer that makes the connection', field: 'proxyCommand' },
  ];
  const [currentField] = Object.keys(current);
  const kind = await vscode.window.showQuickPick(
    kinds.map((k) => ({ ...k, description: k.field === currentField ? 'Current' : undefined })),
    { title: 'Connection route', placeHolder: `How does this computer reach ${server.host}?`, ignoreFocusOut: true }
  );
  switch (kind && (kind.field ?? 'direct')) {
    case 'direct':
      return { route: {} };
    case 'proxyJump':
      return askJumpHost(server, current.proxyJump);
    case 'proxyUrl':
      return askProxy(current.proxyUrl);
    case 'proxyCommand':
      return askProxyCommand(server, current.proxyCommand);
    default:
      return undefined;
  }
}

/** The shortest text that leads to exactly this host: its name, or its user and address. */
function jumpHostText(host: IHostConfig, all: readonly IHostConfig[]): string | undefined {
  const { name, username, port } = host;
  const address = `${host.host.includes(':') ? `[${host.host}]` : host.host}:${port}`;
  const user = username ? `${username}@` : '';
  const accounts = all.filter((h) => h.name === name && !isEndpointHost(h));
  const texts = [...(accounts.length < 2 ? [name] : []), `${user}${name}`, `${user}${address}`];
  return texts.find((text) => {
    try {
      const found = resolveJumpHost(direct({ name: '', host: '', port: 22, username: '' }, { proxyJump: text }));
      return buildServerKey(found) === buildServerKey(host) && (!username || found.username === username);
    } catch {
      return false;
    }
  });
}

async function askJumpHost(server: Server, current: string | undefined): Promise<RouteAnswer | undefined> {
  const all = HostService.getInstance().getAllHosts().filter((h) => getConnectionType(h) === 'ssh');
  const known = all.filter((h) =>
    !(h.host === server.host && h.port === server.port && buildServerKey(h) === buildServerKey(server)) &&
    // A server without accounts is offered itself, otherwise its accounts are
    !(isEndpointHost(h) && all.some((other) => !isEndpointHost(other) && buildServerKey(other) === buildServerKey(h))));
  const typeAddress = { label: '$(edit) Type an address...', description: current ?? '', host: undefined };
  const picked = await vscode.window.showQuickPick(
    [
      ...known.map((host) => ({
        label: host.name,
        description: [`${host.username ? `${host.username}@` : ''}${host.host}:${host.port}`, describeRoute(host)].filter(Boolean).join(' '),
        host,
      })),
      typeAddress,
    ],
    { title: 'Jump host', placeHolder: 'Which server is the way in?', matchOnDescription: true, ignoreFocusOut: true }
  );
  if (!picked) {
    return undefined;
  }

  const check = (text: string): string | undefined => problem(() => {
    if (!text.trim()) {
      throw new Error('Enter an address');
    }
    checkJumpHosts(direct(server, { proxyJump: text }));
  });
  if (picked.host) {
    const text = jumpHostText(picked.host, all);
    const wrong = text ? check(text) : 'its name holds a comma, or another host has the same name. Rename it first.';
    if (!text || wrong) {
      void vscode.window.showErrorMessage(unlinked(`"${picked.host.name}" cannot be the jump host: ${wrong}`));
      return undefined;
    }
    return { route: routeFields({ proxyJump: text }) };
  }
  const typed = await vscode.window.showInputBox({
    title: 'Jump host',
    prompt: 'Address of the jump host. For several, separate them with commas, nearest first',
    placeHolder: 'user@bastion.example.com:22',
    value: current,
    ignoreFocusOut: true,
    validateInput: check,
  });
  return typed === undefined || check(typed) ? undefined : { route: routeFields({ proxyJump: typed }) };
}

async function askProxy(current: string | undefined): Promise<RouteAnswer | undefined> {
  const check = (text: string): string | undefined => problem(() => parseProxyUrl(text));
  const typed = (await vscode.window.showInputBox({
    title: 'Proxy',
    prompt: 'Address of the proxy. If it needs a login, add the user name; SSH Lite asks for the password when it connects',
    placeHolder: 'socks5://proxy.example.com:1080 or http://user@proxy.example.com:3128',
    value: current,
    ignoreFocusOut: true,
    validateInput: check,
  }))?.trim();
  if (!typed || check(typed)) {
    return undefined;
  }
  const { url, password } = splitProxyPassword(typed);
  return { route: routeFields({ proxyUrl: url }), ...(password ? { keepPassword: () => saveProxyPassword(url, password) } : {}) };
}

async function askProxyCommand(server: Server, current: string | undefined): Promise<RouteAnswer | undefined> {
  const check = (text: string): string | undefined =>
    (text.trim() ? problem(() => expandProxyCommand(text.trim(), direct(server))) : 'Enter a command');
  const typed = await vscode.window.showInputBox({
    title: 'Proxy command',
    prompt: 'Command that makes the connection: %h is the address of the server, %p its port, %r the user. It is saved as typed, so leave passwords out',
    placeHolder: 'cloudflared access ssh --hostname %h',
    value: current,
    ignoreFocusOut: true,
    validateInput: check,
  });
  return typed === undefined || check(typed) ? undefined : { route: routeFields({ proxyCommand: typed }) };
}

/** Changes the route of a server in the Hosts panel. True when it was changed. */
export async function setConnectionRoute(item: ServerTreeItem): Promise<boolean> {
  const hosts = HostService.getInstance();
  const { name } = item.primaryHost;
  if (getConnectionType(item.primaryHost) === 'ftp') {
    void vscode.window.showInformationMessage(unlinked(`"${name}" is an FTP server. SSH Lite always connects to those directly.`));
    return false;
  }
  const saved = item.hosts.filter((h) => h.source === 'saved');
  if (saved.length === 0) {
    const open = await vscode.window.showInformationMessage(
      unlinked(`"${name}" comes from your SSH config file. Change its ProxyJump or ProxyCommand line there, then click Refresh Hosts.`), 'Open File');
    if (open) {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(hosts.getSSHConfigFileOf(name)));
    }
    return false;
  }

  const [first] = saved;
  const answer = await askRoute(first);
  if (!answer) {
    return false;
  }
  const changes = saved.map((from) => {
    const to = { ...from, proxyJump: undefined, proxyUrl: undefined, proxyCommand: undefined, ...answer.route };
    return { from, to: { ...to, id: buildHostId(to) } };
  });
  const moved = changes.filter(({ from, to }) => from.id !== to.id).map(({ from }) => from);
  if (moved.length === 0) {
    await answer.keepPassword?.();
    return false;
  }
  const others = hosts.getAllHosts().filter((h) => !isEndpointHost(h) && !saved.some((s) => s.id === h.id));
  const taken = changes.find(({ to }) => others.some((h) => h.id === to.id));
  if (taken) {
    void vscode.window.showErrorMessage(unlinked(
      `"${name}" was not changed: ${taken.to.username}@${taken.to.host}:${taken.to.port} with this route is already in the Hosts panel.`));
    return false;
  }
  if (liveAccounts(moved).length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `"${name}" is connected. Changing its route closes the connection.`, { modal: true }, 'Disconnect and Change');
    if (choice !== 'Disconnect and Change') {
      return false;
    }
  }

  await disconnectAccounts(moved);
  await applyHostEdit({ changes, host: changes[0].to });
  await answer.keepPassword?.();
  infoLog('host-route', 'changed', { from: first.id, to: changes[0].to.id, accounts: changes.length });
  vscode.window.setStatusBarMessage(`$(check) ${name} is now reached ${describeRoute(answer.route) || 'directly'}`, 3000);
  return true;
}

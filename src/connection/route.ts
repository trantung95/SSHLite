import type { Duplex } from 'stream';
import * as vscode from 'vscode';
import { CredentialService } from '../services/CredentialService';
import type { IHostConfig } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { routeFields } from '../utils/hostId';
import { askInTurn, askLoginInput } from '../utils/loginQuestions';
import { parseProxyUrl, proxyName, type ProxyAddress } from '../utils/proxyUrl';
import { checkJumpHosts, resolveJumpHost, useJumpHost, type NewJumpHost } from './jumpHosts';
import { expandProxyCommand, proxyCommandHash, runProxyCommand } from './proxyCommand';
import { connectThroughProxy, ProxyLoginNeeded } from './proxyHandshake';
import { cancelledError, routeError } from './routeErrors';

/** The way to a server that is not reached directly, ready to be used. */
export interface Route {
  /** A new stream to the server, for one login. */
  open(): Promise<Duplex>;
  /** Why the way does not work any more, undefined when nothing is known. */
  problem?(): Error | undefined;
  /** Call once, when the connection has ended. */
  release(): void;
}

export interface RouteOptions {
  /** Cancelled when the login ends. */
  token: vscode.CancellationToken;
  /** A reconnect nobody is watching. */
  background: boolean;
  timeoutMs: number;
  newJumpHost: NewJumpHost;
}

const APPROVED_COMMANDS_KEY = 'sshLite.approvedProxyCommands';
/** The place of a proxy password in CredentialService, under the name of the proxy. */
const PROXY_PASSWORD = 'proxy';
const PASSWORD_TRIES = 3;

let approvals: vscode.Memento | undefined;

/** Where the approved proxy commands are kept. Called on activation. */
export function setProxyCommandApprovals(state: vscode.Memento): void {
  approvals = state;
}

/** Keeps the password of a proxy address that was typed with one. */
export function saveProxyPassword(url: string, password: string): Promise<void> {
  return CredentialService.getInstance().updateCredentialPassword(proxyName(parseProxyUrl(url)), PROXY_PASSWORD, password);
}

/** Delete the saved password of these servers' proxies. Returns those that keep it, because `others` use them too. */
export async function forgetProxyPasswords(hosts: readonly IHostConfig[], others: readonly IHostConfig[]): Promise<string[]> {
  const proxies = (list: readonly IHostConfig[]): Set<string> => new Set(list.flatMap((h) => {
    try {
      return h.proxyUrl ? [proxyName(parseProxyUrl(h.proxyUrl))] : [];
    } catch {
      return []; // not a proxy address: connecting says so
    }
  }));
  const creds = CredentialService.getInstance();
  const used = proxies(others);
  const kept: string[] = [];
  for (const name of proxies(hosts)) {
    if (!used.has(name)) {
      await creds.deleteCredential(name, PROXY_PASSWORD);
    } else if (await creds.getCredentialSecret(name, PROXY_PASSWORD)) {
      kept.push(name);
    }
  }
  return kept;
}

/**
 * Gets the way to a server ready: logs in to its jump host, or asks about its proxy command.
 * Undefined for a server that is reached directly. A way that cannot be used always throws.
 */
export async function prepareRoute(host: IHostConfig, o: RouteOptions): Promise<Route | undefined> {
  const { proxyJump, proxyUrl, proxyCommand } = routeFields(host);
  if (proxyJump) {
    checkJumpHosts(host);
    const tunnel = await useJumpHost(resolveJumpHost(host), o);
    return { ...tunnel, open: () => tunnel.open(host, o.timeoutMs) };
  }
  if (proxyUrl) {
    const proxy = readProxyUrl(proxyUrl);
    return { open: () => openProxy(proxy, host, o), release: () => undefined };
  }
  if (proxyCommand) {
    const command = expandProxyCommand(proxyCommand, host);
    await approveCommand(proxyCommand, command, host, o.token);
    let stream: Duplex | undefined;
    return {
      open: async () => (stream = runProxyCommand(command, host)),
      release: () => { stream?.end(); },
    };
  }
  return undefined;
}

function readProxyUrl(url: string): ProxyAddress {
  try {
    return parseProxyUrl(url);
  } catch (error) {
    throw routeError((error as Error).message, { permanent: true });
  }
}

async function approveCommand(template: string, command: string, host: IHostConfig, token: vscode.CancellationToken): Promise<void> {
  const hash = proxyCommandHash(template);
  const approved = approvals?.get<string[]>(APPROVED_COMMANDS_KEY, []) ?? [];
  if (approved.includes(hash)) {
    return;
  }
  const choice = await askInTurn(() => vscode.window.showWarningMessage(
    `To connect to ${host.name}, SSH Lite has to run this program on your computer:\n\n${command}\n\n` +
    `The proxy command as typed:\n\n${template}\n\n` +
    'Run it only if you know where it comes from. This allows it for all servers with this proxy command, and SSH Lite will not ask about it again.',
    { modal: true },
    'Run'
  ), token);
  infoLog('proxy-command', 'asked', { server: host.id, command: hash, allowed: choice === 'Run' });
  if (choice !== 'Run' || token.isCancellationRequested) {
    throw cancelledError(`Connection to ${host.name} cancelled: its proxy command was not allowed to run`);
  }
  await approvals?.update(APPROVED_COMMANDS_KEY, [...new Set([...approvals.get<string[]>(APPROVED_COMMANDS_KEY, []), hash])]);
}

async function openProxy(proxy: ProxyAddress, to: IHostConfig, o: RouteOptions): Promise<Duplex> {
  const creds = CredentialService.getInstance();
  const name = proxyName(proxy);
  let password = await creds.getCredentialSecret(name, PROXY_PASSWORD);
  for (let asked = 0; ; asked++) {
    try {
      const socket = await connectThroughProxy(proxy, to, { password, timeoutMs: o.timeoutMs, token: o.token });
      if (asked > 0) {
        await creds.updateCredentialPassword(name, PROXY_PASSWORD, password!);
      }
      infoLog('proxy', 'connected', { proxy: name, to: `${to.host}:${to.port}` });
      return socket;
    } catch (error) {
      if (!(error instanceof ProxyLoginNeeded)) {
        throw error;
      }
      const refused = password !== undefined;
      infoLog('proxy', 'login-needed', { proxy: name, refused, asked });
      if ((refused && o.background) || asked >= PASSWORD_TRIES) {
        throw routeError(`Proxy ${name}: the user name or password was not accepted`, { login: true });
      }
      if (refused && asked === 0) {
        await creds.deleteCredential(name, PROXY_PASSWORD);
      }
      password = await askLoginInput({
        title: `Log in to the proxy ${name}`,
        prompt: `${refused ? 'The password was not accepted. ' : ''}Password for ${proxy.username}`,
        password: true,
        ignoreFocusOut: true,
      }, o.token);
      if (!password) {
        throw cancelledError(`Connection to ${to.name} cancelled`);
      }
    }
  }
}

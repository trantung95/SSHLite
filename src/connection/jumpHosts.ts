import * as os from 'os';
import type { ClientChannel } from 'ssh2';
import type * as vscode from 'vscode';
import { CredentialService, type SavedCredential } from '../services/CredentialService';
import { HostService } from '../services/HostService';
import { ConnectionState, getConnectionType, type IHostConfig } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { buildHostId, isEndpointHost, routeFields } from '../utils/hostId';
import { isWindowsServer } from '../utils/windowsServer';
import { cancelledError, jumpHostError, routeError } from './routeErrors';
import type { SSHConnection } from './SSHConnection';
import { openOnWindows } from './windowsChannel';

/** More jump hosts than this in a row can only be a mistake. */
const MAX_JUMP_HOSTS = 10;

/** Splits `[user@]host[:port]`, also with `ssh://` in front and an IPv6 address in brackets. */
export function parseJumpHost(text: string): { username?: string; host: string; port?: number } {
  const plain = text.trim().replace(/^ssh:\/\//i, '').replace(/\/$/, '');
  const at = plain.lastIndexOf('@');
  const address = plain.slice(at + 1);
  const match = /^\[([^\]\s]+)\](?::(\d{1,5}))?$/.exec(address)
    ?? /^([^\s:/[\]]+)(?::(\d{1,5}))?$/.exec(address)
    ?? /^([0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.%a-z]*)$/i.exec(address); // IPv6 without brackets, no port
  const port = match?.[2] === undefined ? undefined : Number(match[2]);
  if (!match || at === 0 || port === 0 || (port ?? 0) > 65535) {
    throw routeError(`"${text}" is not a jump host SSH Lite can use. Write user@host:port, or the name of a host in the list.`, { permanent: true });
  }
  return { ...(at > 0 ? { username: plain.slice(0, at) } : {}), host: match[1], ...(port ? { port } : {}) };
}

/** The host in the list, or in the SSH config file, that has this name. */
function hostNamed(
  name: string,
  wanted: { username?: string; targetUser: string },
  all = HostService.getInstance().getAllHosts()
): IHostConfig | undefined {
  const listed = all.filter((h) => h.name === name && getConnectionType(h) === 'ssh');
  const accounts = listed.filter((h) => !isEndpointHost(h));
  const account = accounts.find((h) => h.username === (wanted.username ?? wanted.targetUser)) ?? accounts[0];
  if (account || !listed[0]) {
    return account;
  }
  return { ...listed[0], isEndpoint: undefined, username: wanted.username ?? wanted.targetUser };
}

/** Names of the other servers that reach one of these accounts as a jump host by its name. */
export function serversJumpingThrough(accounts: ReadonlySet<string>): string[] {
  const all = HostService.getInstance().getAllHosts();
  const named = (hop: string, targetUser: string): IHostConfig | undefined => {
    const whole = hostNamed(hop, { targetUser }, all);
    if (whole) {
      return whole;
    }
    try {
      const { host, username } = parseJumpHost(hop);
      return hostNamed(host, { username, targetUser }, all);
    } catch {
      return undefined; // not a jump host at all: connecting says so
    }
  };
  const through = all.filter((h) => !accounts.has(h.id) && getConnectionType(h) === 'ssh' &&
    (routeFields(h).proxyJump ?? '').split(',').some((hop) => accounts.has(named(hop.trim(), h.username)?.id ?? '')));
  return [...new Set(through.map((h) => h.name))];
}

function resolveOne(text: string, before: string, target: IHostConfig): IHostConfig {
  const service = HostService.getInstance();
  // OpenSSH logs in to a jump host without a user as the user of this computer. For a saved server it is
  // the user of that server, on every jump host of its list
  const targetUser = target.jumpUser ?? (target.source === 'ssh-config' ? os.userInfo().username : target.username);
  let known = hostNamed(text, { targetUser });
  let typed: { username?: string; port?: number } = {};
  if (!known) {
    const parsed = parseJumpHost(text);
    typed = parsed;
    // A saved host with the same address as an SSH config host hides it in the list, not here
    known = hostNamed(parsed.host, { username: parsed.username, targetUser })
      ?? service.getSSHConfigHost(parsed.host, targetUser);
  }
  const own = {
    ...known,
    username: typed.username ?? known.username,
    port: typed.port ?? known.port,
  };
  own.id = buildHostId(own);
  // Typed as an address: the host in the list with that address, reached the same way or directly, brings its key
  const ids = [...(before ? [buildHostId({ ...own, proxyJump: before })] : []), own.id];
  const all = service.getAllHosts().filter((h) => getConnectionType(h) === 'ssh');
  const listed = ids.map((id) => all.find((h) => h.id === id)).find(Boolean);
  const host: IHostConfig = {
    ...own,
    ...(listed && !own.privateKeyPath ? { privateKeyPath: listed.privateKeyPath, privateKeyPaths: listed.privateKeyPaths } : {}),
    name: text,
    ...(known.source === 'ssh-config' ? { sshName: known.name } : {}),
    ...(before ? { source: target.source, jumpUser: targetUser, proxyJump: before, proxyUrl: undefined, proxyCommand: undefined } : {}),
  };
  // Behind another jump host the same address can be another server: its id, and so its passwords, are its own
  return { ...host, id: buildHostId(host) };
}

/** The last jump host before `target`. The ones before it are the route of that jump host. */
export function resolveJumpHost(target: IHostConfig): IHostConfig {
  const hops = (routeFields(target).proxyJump ?? '').split(',').map((hop) => hop.trim()).filter(Boolean);
  const last = hops.pop();
  if (!last) {
    throw routeError(`"${target.proxyJump}" names no jump host.`, { permanent: true });
  }
  return resolveOne(last, hops.join(','), target);
}

/** Follows the whole way before anything connects, so that a loop asks for no password. */
export function checkJumpHosts(target: IHostConfig): void {
  const seen = new Set([buildHostId(target)]);
  const names: string[] = [];
  let at = target;
  while (routeFields(at).proxyJump) {
    at = resolveJumpHost(at);
    names.unshift(at.name);
    if (seen.has(at.id)) {
      throw routeError(`The jump hosts of ${target.name} lead back to ${at.name}: ${names.join(', ')}.`, { permanent: true });
    }
    if (names.length > MAX_JUMP_HOSTS) {
      throw routeError(`${target.name} has more than ${MAX_JUMP_HOSTS} jump hosts in a row: ${names.join(', ')}.`, { permanent: true });
    }
    seen.add(at.id);
  }
}

interface Shared {
  connection: SSHConnection;
  ready: Promise<void>;
  users: number;
}

/** Makes the connection to a jump host. Passed in, because SSHConnection itself uses this file. */
export type NewJumpHost = (host: IHostConfig, credential?: SavedCredential) => SSHConnection;

/** Open jump hosts by id. Servers behind the same one share it, and it closes with the last of them. */
const shared = new Map<string, Shared>();

export interface Tunnel {
  /** A new connection from the jump host to a server. */
  open(to: { host: string; port: number }, timeoutMs: number): Promise<ClientChannel>;
  /** Why the jump host cannot be used any more, undefined while it can. */
  problem(): Error | undefined;
  /** Call once, when the server behind the jump host is not used any more. */
  release(): void;
}

/** Log in to a jump host, or join the login of another server that needs the same one. */
export async function useJumpHost(
  host: IHostConfig,
  o: { token: vscode.CancellationToken; background: boolean; newJumpHost: NewJumpHost }
): Promise<Tunnel> {
  const existing = shared.get(host.id);
  const entry = existing ?? start(host, o.newJumpHost);
  entry.users++;
  // A reconnect in the background must not cost a saved password; a login the user started may
  entry.connection.keepSavedPassword = o.background && (!existing || entry.connection.keepSavedPassword);
  infoLog('jump-host', 'use', { jumpHost: host.id, users: entry.users, joined: !!existing });

  let released = false;
  const release = (): void => {
    if (released) { return; }
    released = true;
    entry.users--;
    infoLog('jump-host', 'release', { jumpHost: host.id, users: entry.users });
    if (entry.users === 0) {
      forget(host.id, entry);
      void entry.connection.disconnect();
    }
  };

  let stopWaiting: vscode.Disposable | undefined;
  try {
    await Promise.race([
      entry.ready,
      new Promise<never>((_resolve, reject) => {
        const cancel = (): void => reject(cancelledError(`Connection through ${host.name} cancelled`));
        if (o.token.isCancellationRequested) { cancel(); }
        stopWaiting = o.token.onCancellationRequested(cancel);
      }),
    ]);
  } catch (error) {
    release();
    throw jumpHostError(host.name, error as Error);
  } finally {
    stopWaiting?.dispose();
  }

  const problem = (): Error | undefined => (entry.connection.state === ConnectionState.Connected
    ? undefined
    : routeError(`Jump host ${host.name}: the connection was lost`));
  return { release, problem, open: (to, timeoutMs) => openChannel(host.name, entry.connection, to, timeoutMs, problem) };
}

function forget(id: string, entry: Shared): void {
  if (shared.get(id) === entry) {
    shared.delete(id);
  }
}

function start(host: IHostConfig, newJumpHost: NewJumpHost): Shared {
  const credential = CredentialService.getInstance().listCredentials(host.id)[0];
  const connection = newJumpHost(host, credential);
  const entry: Shared = { connection, users: 0, ready: connection.connect() };
  shared.set(host.id, entry);
  entry.ready.catch(() => forget(host.id, entry));
  connection.onStateChange((state) => {
    if (state === ConnectionState.Disconnected) {
      infoLog('jump-host', 'closed', { jumpHost: host.id, users: entry.users });
      forget(host.id, entry); // the next login opens a new one
    }
  });
  return entry;
}

function openChannel(
  name: string, connection: SSHConnection, to: { host: string; port: number }, timeoutMs: number, problem: () => Error | undefined
): Promise<ClientChannel> {
  const address = `${to.host}:${to.port}`;
  return new Promise((resolve, reject) => {
    const lost = problem();
    if (lost) {
      reject(lost);
      return;
    }
    let done = false;
    const dial = (host: string, answer: (error: Error | undefined, channel?: ClientChannel) => void): void => {
      connection.client!.forwardOut('127.0.0.1', 0, host, to.port, answer);
    };
    const opened = (error: Error | undefined, channel?: ClientChannel): void => {
      clearTimeout(timer);
      if (done) {
        channel?.close(); // too late, nobody uses it
        return;
      }
      if (channel) {
        resolve(channel);
        return;
      }
      const { reason, message } = error as Error & { reason?: number };
      infoLog('jump-host', 'open-failed', { jumpHost: name, to: address, reason, message });
      const detail = message.replace(/^\(SSH\) Channel open failure: ?/, '');
      reject(problem() ?? (reason === 1
        ? routeError(`Jump host ${name}: it does not allow connections to other servers (administratively prohibited)`, { permanent: true })
        : routeError(`Jump host ${name}: ${address} cannot be reached from there${detail ? ` (${detail})` : ''}`)));
    };
    const timer = setTimeout(() => {
      done = true;
      reject(routeError(`Jump host ${name}: no answer from ${address} within ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);
    if (isWindowsServer(connection)) { openOnWindows(dial, to.host, opened); } else { dial(to.host, opened); }
  });
}

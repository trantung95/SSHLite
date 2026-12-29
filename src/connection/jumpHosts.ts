import type { ClientChannel } from 'ssh2';
import type * as vscode from 'vscode';
import { CredentialService } from '../services/CredentialService';
import { HostService } from '../services/HostService';
import { ConnectionState, getConnectionType, type IHostConfig } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { buildHostId, isEndpointHost, routeFields } from '../utils/hostId';
import { cancelledError, jumpHostError, routeError } from './routeErrors';
import { SSHConnection } from './SSHConnection';

/** More jump hosts than this in a row can only be a mistake. */
const MAX_JUMP_HOSTS = 10;

/** A jump host as SSH Lite logs in to it. */
export interface JumpHost {
  host: IHostConfig;
  /** Whose saved passwords are used: its own id, or the id of the same server in the Hosts panel. */
  accountId: string;
}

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
function hostNamed(name: string, wanted: { username?: string; targetUser: string }): IHostConfig | undefined {
  const listed = HostService.getInstance().getAllHosts().filter((h) => h.name === name && getConnectionType(h) === 'ssh');
  const accounts = listed.filter((h) => !isEndpointHost(h));
  const account = accounts.find((h) => h.username === (wanted.username ?? wanted.targetUser)) ?? accounts[0];
  if (account || !listed[0]) {
    return account;
  }
  return { ...listed[0], isEndpoint: undefined, username: wanted.username ?? wanted.targetUser };
}

function resolveOne(text: string, before: string, target: IHostConfig): JumpHost {
  const service = HostService.getInstance();
  let known = hostNamed(text, { targetUser: target.username });
  let typed: { username?: string; port?: number } = {};
  if (!known) {
    const parsed = parseJumpHost(text);
    typed = parsed;
    // A saved host with the same address as an SSH config host hides it in the list, not here
    known = hostNamed(parsed.host, { username: parsed.username, targetUser: target.username })
      ?? service.getSSHConfigHost(parsed.host, target.username);
  }
  const own = {
    ...known,
    username: typed.username ?? known.username,
    port: typed.port ?? known.port,
  };
  own.id = buildHostId(own);
  // Typed as an address: the host in the list with that address brings its key
  const listed = service.getAllHosts().find((h) => h.id === own.id && getConnectionType(h) === 'ssh');
  const host: IHostConfig = {
    ...own,
    ...(listed && !own.privateKeyPath ? { privateKeyPath: listed.privateKeyPath, privateKeyPaths: listed.privateKeyPaths } : {}),
    name: text,
    ...(before ? { proxyJump: before, proxyUrl: undefined, proxyCommand: undefined } : {}),
  };
  host.id = buildHostId(host);
  // A host with a way of its own, reached another way here, can be another server with the same address
  const isSameServer = Object.keys(routeFields(own)).length === 0;
  return { host, accountId: isSameServer ? own.id : host.id };
}

/** The last jump host before `target`. The ones before it are the route of that jump host. */
export function resolveJumpHost(target: IHostConfig): JumpHost {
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
    at = resolveJumpHost(at).host;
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

/** Open jump hosts. Servers behind the same one share it, and it closes with the last of them. */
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
  { host, accountId }: JumpHost,
  o: { token: vscode.CancellationToken; background: boolean }
): Promise<Tunnel> {
  const key = JSON.stringify([host.id, accountId]);
  const existing = shared.get(key);
  const entry = existing ?? start(key, host, accountId);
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
      forget(key, entry);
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

function forget(key: string, entry: Shared): void {
  if (shared.get(key) === entry) {
    shared.delete(key);
  }
}

function start(key: string, host: IHostConfig, accountId: string): Shared {
  const credential = CredentialService.getInstance().listCredentials(accountId)[0];
  const connection = new SSHConnection(host, credential, { jumpHostAccount: accountId });
  const entry: Shared = { connection, users: 0, ready: connection.connect() };
  shared.set(key, entry);
  entry.ready.catch(() => forget(key, entry));
  connection.onStateChange((state) => {
    if (state === ConnectionState.Disconnected) {
      infoLog('jump-host', 'closed', { jumpHost: host.id, users: entry.users });
      forget(key, entry); // the next login opens a new one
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
    connection.client!.forwardOut('127.0.0.1', 0, to.host, to.port, (error, channel) => {
      clearTimeout(timer);
      if (done) {
        channel?.close(); // too late, nobody uses it
        return;
      }
      if (!error) {
        resolve(channel);
        return;
      }
      const { reason, message } = error as Error & { reason?: number };
      infoLog('jump-host', 'open-failed', { jumpHost: name, to: address, reason, message });
      const detail = message.replace(/^\(SSH\) Channel open failure: ?/, '');
      reject(problem() ?? (reason === 1
        ? routeError(`Jump host ${name}: it does not allow connections to other servers (administratively prohibited)`, { permanent: true })
        : routeError(`Jump host ${name}: ${address} cannot be reached from there${detail ? ` (${detail})` : ''}`)));
    });
    const timer = setTimeout(() => {
      done = true;
      reject(routeError(`Jump host ${name}: no answer from ${address} within ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);
  });
}

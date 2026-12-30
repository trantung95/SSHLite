/**
 * The `ssh -R` side of one SSH login: ports on the server that lead to targets reached from
 * this computer.
 */
import * as net from 'net';
import * as vscode from 'vscode';
import type { Client, ClientChannel, TcpConnectionDetails } from 'ssh2';
import { ConnectionError, SFTPError } from '../types';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';
import { pipeTunnel } from './tunnelPipe';

/** Asked for, so that only the server's own programs reach the port; `GatewayPorts yes` overrides it. */
const BIND_ADDRESS = '127.0.0.1';
const UNFORWARD_TIMEOUT_MS = 5000;
const FORWARD_TIMEOUT_MS = 10000;

interface Entry {
  targetHost: string;
  targetPort: number;
  sockets: Set<net.Socket>;
  warned: boolean;
}

export class ReverseForwards {
  private readonly entries = new Map<number, Entry>();
  private closed = false;

  constructor(
    private readonly client: Client,
    private readonly connectionId: string,
    private readonly hostName: string
  ) {
    // One listener for all reverse forwards of this login; the port tells them apart
    client.on('tcp connection', (details, accept, reject) => this.onConnection(details, accept, reject));
  }

  ports(): number[] {
    return Array.from(this.entries.keys());
  }

  /** Open `serverPort` on the server and lead it to targetHost:targetPort. */
  start(serverPort: number, targetHost: string, targetPort: number): Promise<void> {
    if (this.entries.has(serverPort)) {
      return Promise.reject(new SFTPError(`Port ${serverPort} is already forwarded`));
    }
    const entry: Entry = { targetHost: targetHost.replace(/^\[(.*)\]$/, '$1'), targetPort, sockets: new Set(), warned: false };
    this.entries.set(serverPort, entry);
    return new Promise((resolve, reject) => {
      let gaveUp = false;
      const fail = (error: Error): void => {
        clearTimeout(timer);
        this.entries.delete(serverPort);
        reject(error);
      };
      const timer = setTimeout(() => {
        gaveUp = true;
        infoLog('port-forward', 'reverse/no-answer', { connectionId: this.connectionId, serverPort });
        fail(new SFTPError(`The server did not answer the request to open port ${serverPort}`));
      }, FORWARD_TIMEOUT_MS);
      const done = (error: Error | undefined): void => {
        if (gaveUp) {
          // Too late: nobody shows this port any more, so it must not stay open. A newer attempt keeps it.
          if (!error && !this.closed && !this.entries.has(serverPort)) {
            try { this.client.unforwardIn(BIND_ADDRESS, serverPort); } catch { /* connection lost */ }
          }
        } else if (this.closed) {
          fail(new ConnectionError('Disconnected while the port was being opened'));
        } else if (error) {
          infoLog('port-forward', 'reverse/refused', { connectionId: this.connectionId, serverPort, errorMessage: error.message });
          fail(new SFTPError(refusal(serverPort), error));
        } else {
          clearTimeout(timer);
          infoLog('port-forward', 'reverse/listening', { connectionId: this.connectionId, serverPort, targetPort });
          resolve();
        }
      };
      try {
        this.client.forwardIn(BIND_ADDRESS, serverPort, done);
      } catch (error) {
        fail(new ConnectionError((error as Error).message, error as Error));
      }
    });
  }

  /** Close the port on the server and every connection through it. */
  async stop(serverPort: number): Promise<void> {
    const entry = this.entries.get(serverPort);
    if (!entry) return;
    this.entries.delete(serverPort);
    destroyAll(entry);
    if (this.closed) return;
    const confirmed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), UNFORWARD_TIMEOUT_MS);
      const done = (error?: Error | null): void => {
        clearTimeout(timer);
        resolve(!error);
      };
      try {
        this.client.unforwardIn(BIND_ADDRESS, serverPort, done);
      } catch (error) {
        done(error as Error);
      }
    });
    infoLog('port-forward', 'reverse/stopped', { connectionId: this.connectionId, serverPort, confirmed });
    // A lost connection closes the port as well, so there is nothing to report then
    if (!confirmed && !this.closed) {
      void Promise.resolve(vscode.window.showWarningMessage(unlinked(
        `${this.hostName} did not confirm that port ${serverPort} is closed. It may stay open there until you disconnect.`
      ))).catch(() => undefined);
    }
  }

  /** The login has ended: the server has closed its ports by itself. */
  close(): void {
    this.closed = true;
    for (const entry of this.entries.values()) destroyAll(entry);
    this.entries.clear();
  }

  private onConnection(details: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void): void {
    const entry = this.entries.get(details.destPort);
    // ssh2 throws when the connection is gone; then there is nothing left to answer
    const refuse = (): void => {
      try { reject(); } catch { /* connection lost */ }
    };
    if (!entry || this.closed) {
      refuse();
      return;
    }
    diagLog('port-forward', 'reverse/incoming', { connectionId: this.connectionId, serverPort: details.destPort });
    const socket = net.connect({ host: entry.targetHost, port: entry.targetPort, allowHalfOpen: true });
    entry.sockets.add(socket);
    socket.once('close', () => entry.sockets.delete(socket));

    // Accept only once the target answers, so a dead target looks closed on the server too
    const unanswered = (): void => refuse();
    socket.once('close', unanswered);
    let connected = false;
    socket.once('error', (error) => {
      if (!connected) this.reportDeadTarget(details.destPort, entry, error);
    });
    socket.once('connect', () => {
      connected = true;
      socket.removeListener('close', unanswered);
      try {
        pipeTunnel(socket, accept());
      } catch {
        socket.destroy();
      }
    });
  }

  private reportDeadTarget(serverPort: number, entry: Entry, error: Error): void {
    infoLog('port-forward', 'reverse/target-error', {
      connectionId: this.connectionId,
      serverPort,
      targetPort: entry.targetPort,
      errorMessage: error.message,
    });
    if (entry.warned) return; // once per forward, not once per connection
    entry.warned = true;
    void Promise.resolve(vscode.window.showWarningMessage(unlinked(
      `Reverse port forward ${this.hostName}:${serverPort}: nothing answers at ${entry.targetHost}:${entry.targetPort} ` +
        // several addresses that all fail come as one error without a message
        `on this computer (${error.message || (error as NodeJS.ErrnoException).code}).`
    ))).catch(() => undefined);
  }
}

function destroyAll(entry: Entry): void {
  for (const socket of entry.sockets) socket.destroy();
  entry.sockets.clear();
}

function refusal(port: number): string {
  const privileged = port < 1024 ? ' Ports below 1024 can only be opened by root, except on Windows.' : '';
  return `The server refused to open port ${port}.${privileged} The port may be in use there, ` +
    'or the server does not allow forwarding (AllowTcpForwarding).';
}

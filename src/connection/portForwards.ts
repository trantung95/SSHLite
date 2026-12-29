/**
 * The port forwards of one SSH login: listeners on this computer for `ssh -L` and `ssh -D`,
 * and the ports on the server for `ssh -R`.
 */
import * as net from 'net';
import * as vscode from 'vscode';
import type { Client, ClientChannel } from 'ssh2';
import { ConnectionError, PortForwardDirection, SFTPError } from '../types';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';
import { ReverseForwards } from './reverseForwards';
import { serveSocksClient, SocksConnect } from './socksServer';
import { pipeTunnel } from './tunnelPipe';
import { openOnWindows } from './windowsChannel';

/** Reason code of RFC 4254: the server does not allow this channel. */
const ADMINISTRATIVELY_PROHIBITED = 1;

interface Listener {
  server: net.Server;
  /** Destroyed on stop and disconnect. */
  sockets: Set<net.Socket>;
}

export class PortForwards {
  private readonly listeners = new Map<number, Listener>();
  private reverses: ReverseForwards | undefined;
  private closed = false;

  constructor(
    private readonly client: Client,
    private readonly connectionId: string,
    private readonly hostName: string,
    private readonly onWindows = false
  ) {}

  get size(): number {
    return this.listeners.size + this.reversePorts().length;
  }

  /** Ports listened on here: local forwards and SOCKS proxies. */
  localPorts(): number[] {
    return Array.from(this.listeners.keys());
  }

  /** Ports listened on by the server. */
  reversePorts(): number[] {
    return this.reverses?.ports() ?? [];
  }

  local(localPort: number, remoteHost: string, remotePort: number): Promise<void> {
    let warned = false;
    return this.listen(localPort, (socket) => {
      this.openChannel(remoteHost, remotePort, socket.remoteAddress, socket.remotePort, (error, channel) => {
        if (error || !channel) {
          infoLog('ssh-connect', 'forwardPort/forwardOut-error', {
            connectionId: this.connectionId,
            localPort,
            remoteHost,
            remotePort,
            errorMessage: error?.message,
          });
          if (!warned) {
            // One warning per forward (not per connection attempt) so a refused tunnel never spams.
            warned = true;
            this.warn(
              `Port forward localhost:${localPort} → ${remoteHost}:${remotePort} on ${this.hostName} failed: ${error?.message}. ` +
              'The server may have AllowTcpForwarding disabled or the destination is unreachable.'
            );
          }
          socket.end();
          socket.resume();
          return;
        }
        pipeTunnel(socket, channel);
      });
    });
  }

  socks(localPort: number): Promise<void> {
    let warned = false;
    const connect: SocksConnect = (host, port, from, done) => {
      this.openChannel(host, port, from.address, from.port, (error, channel) => {
        if (error) {
          // A target that does not answer is normal for a proxy and only the client hears of it
          diagLog('port-forward', 'socks/channel-error', { connectionId: this.connectionId, localPort, errorMessage: error.message });
          if ((error as { reason?: number }).reason === ADMINISTRATIVELY_PROHIBITED && !warned) {
            warned = true;
            this.warn(
              `SOCKS proxy localhost:${localPort}: ${this.hostName} does not allow forwarding (AllowTcpForwarding).`
            );
          }
        }
        done(error, channel);
      });
    };
    return this.listen(localPort, (socket) => serveSocksClient(socket, { connect }));
  }

  reverse(serverPort: number, targetHost: string, targetPort: number): Promise<void> {
    this.reverses ??= new ReverseForwards(this.client, this.connectionId, this.hostName);
    return this.reverses.start(serverPort, targetHost, targetPort);
  }

  /** `port` is the listened one: on the server for 'remote', else on this computer. */
  async stop(port: number, direction: PortForwardDirection): Promise<void> {
    diagLog('ssh-connect', 'stopForward', { connectionId: this.connectionId, port, direction });
    if (direction === 'remote') {
      await this.reverses?.stop(port);
      return;
    }
    const listener = this.listeners.get(port);
    if (listener) {
      this.listeners.delete(port);
      this.closeListener(port, listener);
    }
  }

  /** The login has ended. */
  close(): void {
    this.closed = true;
    for (const [port, listener] of this.listeners) this.closeListener(port, listener);
    this.listeners.clear();
    this.reverses?.close();
  }

  private listen(localPort: number, onClient: (socket: net.Socket) => void): Promise<void> {
    if (this.listeners.has(localPort)) {
      infoLog('ssh-connect', 'forwardPort/duplicate', { connectionId: this.connectionId, localPort });
      return Promise.reject(new SFTPError(`Port ${localPort} is already forwarded`));
    }
    return new Promise((resolve, reject) => {
      const sockets = new Set<net.Socket>();
      // Half-open: a client that has sent everything still gets the whole answer
      const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        diagLog('ssh-connect', 'forwardPort/incoming-connection', {
          connectionId: this.connectionId,
          localPort,
          from: socket.remoteAddress + ':' + socket.remotePort,
        });
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        onClient(socket);
      });
      server.on('error', (err) => {
        infoLog('ssh-connect', 'forwardPort/server-error', {
          connectionId: this.connectionId,
          localPort,
          errorMessage: err.message,
        });
        reject(new SFTPError(`Failed to start port forward: ${err.message}`, err));
      });
      server.listen(localPort, '127.0.0.1', () => {
        if (this.closed) {
          server.close();
          reject(new ConnectionError('Disconnected while the port was being opened'));
          return;
        }
        infoLog('ssh-connect', 'forwardPort/listening', { connectionId: this.connectionId, localPort });
        this.listeners.set(localPort, { server, sockets });
        resolve();
      });
    });
  }

  private openChannel(
    host: string,
    port: number,
    sourceAddress: string | undefined,
    sourcePort: number | undefined,
    done: (error: Error | undefined, channel?: ClientChannel) => void
  ): void {
    if (this.closed) {
      done(new ConnectionError('Not connected'));
      return;
    }
    const dial = (address: string, answer: typeof done): void => {
      try {
        this.client.forwardOut(sourceAddress || '127.0.0.1', sourcePort || 0, address, port, answer);
      } catch (error) {
        answer(error as Error); // ssh2 throws when the connection is just ending
      }
    };
    if (this.onWindows) { openOnWindows(dial, host, done); } else { dial(host, done); }
  }

  /** Stop listening and destroy every established tunnel socket. */
  private closeListener(localPort: number, { server, sockets }: Listener): void {
    const socketCount = sockets.size;
    try {
      server.close();
    } catch (err) {
      diagLog('ssh-connect', 'forward-close-error', { connectionId: this.connectionId, localPort, errorMessage: (err as Error).message });
    }
    for (const socket of Array.from(sockets)) {
      try { socket.destroy(); } catch { /* ignore cleanup errors */ }
    }
    sockets.clear();
    if (socketCount > 0) {
      infoLog('ssh-connect', 'forward-sockets-destroyed', { connectionId: this.connectionId, localPort, socketCount });
    }
  }

  private warn(message: string): void {
    void Promise.resolve(vscode.window.showWarningMessage(unlinked(message))).catch(() => undefined);
  }
}

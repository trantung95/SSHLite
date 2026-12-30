import * as net from 'net';
import type * as vscode from 'vscode';
import { proxyName, type ProxyAddress } from '../utils/proxyUrl';
import { cancelledError, routeError } from './routeErrors';

export interface ProxyTarget {
  host: string;
  port: number;
}

/** The proxy wants a password, or refused the one it was given. */
export class ProxyLoginNeeded extends Error {}

/** Longest answer of an HTTP proxy before the connection starts. */
const MAX_HEADER = 64 * 1024;

const SOCKS_ANSWERS = [
  '', 'the proxy failed', 'the proxy does not allow this connection', 'the network cannot be reached', 'the server cannot be reached',
  'the server refused the connection', 'the server did not answer in time', 'the proxy does not support this', 'the proxy does not support this kind of address',
];

/** Reads what is asked for and leaves everything after it in the socket, for the SSH login. */
class Reader {
  private wake: (() => void) | undefined;
  private failure: Error | undefined;
  private readonly onReadable = (): void => this.wake?.();
  private readonly onEnd = (): void => this.fail(new Error('the proxy closed the connection'));

  constructor(private readonly socket: net.Socket) {
    socket.on('readable', this.onReadable);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
  }

  fail(error: Error): void {
    this.failure ??= error;
    this.wake?.();
  }

  async bytes(count: number): Promise<Buffer> {
    for (;;) {
      const data = this.socket.readableLength >= count ? this.socket.read(count) as Buffer | null : null;
      if (data) {
        return data;
      }
      if (this.failure) {
        throw this.failure;
      }
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }

  stop(): void {
    this.socket.off('readable', this.onReadable);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
  }
}

function ipv6Bytes(address: string): Buffer {
  const text = new URL(`http://[${address.replace(/%.*$/, '')}]`).hostname.slice(1, -1); // hexadecimal groups only
  const [start, end] = text.split('::').map((part) => (part ? part.split(':') : []));
  const groups = end ? [...start, ...Array(8 - start.length - end.length).fill('0'), ...end] : start;
  return Buffer.from(groups.map((g) => g.padStart(4, '0')).join(''), 'hex');
}

function socksAddress({ host, port }: ProxyTarget): Buffer {
  const end = Buffer.from([port >> 8, port & 255]);
  switch (net.isIP(host)) {
    case 4:
      return Buffer.concat([Buffer.from([1, ...host.split('.').map(Number)]), end]);
    case 6:
      return Buffer.concat([Buffer.from([4]), ipv6Bytes(host), end]);
    default: {
      const name = Buffer.from(host);
      if (name.length > 255) {
        throw new Error('the server name is too long for a SOCKS proxy');
      }
      return Buffer.concat([Buffer.from([3, name.length]), name, end]);
    }
  }
}

async function socks5(socket: net.Socket, reader: Reader, proxy: ProxyAddress, target: ProxyTarget, password?: string): Promise<void> {
  const address = socksAddress(target);
  socket.write(Buffer.from(proxy.username ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await reader.bytes(2);
  if (version !== 5) {
    throw new Error('it does not answer as a SOCKS5 proxy');
  }
  if (method === 2 && proxy.username) {
    if (password === undefined) {
      throw new ProxyLoginNeeded();
    }
    const [user, secret] = [Buffer.from(proxy.username), Buffer.from(password)];
    if (user.length > 255 || secret.length > 255) {
      throw new Error('the user name or password is too long for a SOCKS proxy');
    }
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([secret.length]), secret]));
    if ((await reader.bytes(2))[1] !== 0) {
      throw new ProxyLoginNeeded();
    }
  } else if (method !== 0) {
    throw loginNotPossible(proxy);
  }

  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address]));
  const [, answer, , kind] = await reader.bytes(4);
  if (answer !== 0) {
    throw new Error(SOCKS_ANSWERS[answer] ?? `the proxy answered with error ${answer}`);
  }
  const length = kind === 1 ? 4 : kind === 4 ? 16 : kind === 3 ? (await reader.bytes(1))[0] : undefined;
  if (length === undefined) {
    throw new Error('it does not answer as a SOCKS5 proxy');
  }
  await reader.bytes(length + 2);
}

function loginNotPossible(proxy: ProxyAddress): Error {
  return new Error(proxy.username
    ? 'the proxy does not take a user name and password'
    : 'the proxy needs a login. Add the user name to its address, as in user@host');
}

async function httpConnect(socket: net.Socket, reader: Reader, proxy: ProxyAddress, target: ProxyTarget, password?: string): Promise<void> {
  const name = `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`;
  const login = password !== undefined && proxy.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${password}`).toString('base64')}\r\n`
    : '';
  socket.write(`CONNECT ${name} HTTP/1.1\r\nHost: ${name}\r\n${login}\r\n`);
  const header: number[] = [];
  while (!(header[header.length - 1] === 10 && /\r?\n\r?\n$/.test(String.fromCharCode(...header.slice(-4))))) {
    if (header.length > MAX_HEADER || (header.length === 5 && String.fromCharCode(...header) !== 'HTTP/')) {
      throw new Error('it does not answer as an HTTP proxy');
    }
    header.push((await reader.bytes(1))[0]);
  }
  const [first] = Buffer.from(header).toString('latin1').split(/\r?\n/);
  const status = /^HTTP\/\d\.\d (\d{3})/.exec(first)?.[1] ?? '';
  if (status === '407' || (status === '401' && login)) { // some proxies refuse a wrong password with 401
    throw proxy.username ? new ProxyLoginNeeded() : loginNotPossible(proxy);
  }
  if (!status.startsWith('2')) {
    throw new Error(`the proxy answered "${first.slice(0, 200)}"`);
  }
}

/**
 * A connection to `target` through a proxy. The proxy looks up the host name. Bytes the server
 * sends right after the proxy's answer stay in the socket.
 */
export async function connectThroughProxy(
  proxy: ProxyAddress,
  target: ProxyTarget,
  o: { password?: string; timeoutMs: number; token?: vscode.CancellationToken }
): Promise<net.Socket> {
  const name = proxyName(proxy);
  if (/[\s\x00-\x1f\x7f]/.test(target.host)) {
    throw routeError(`Proxy ${name}: "${target.host}" is not a server name`, { permanent: true });
  }
  const socket = new net.Socket();
  socket.setNoDelay(true);
  const reader = new Reader(socket);
  socket.on('error', (error) => reader.fail(error));
  const onCancel = o.token?.onCancellationRequested(() => reader.fail(cancelledError(`Connection through ${name} cancelled`)));
  const timer = setTimeout(
    () => reader.fail(new Error(`the proxy did not answer within ${Math.round(o.timeoutMs / 1000)} seconds`)), o.timeoutMs);
  try {
    socket.connect(proxy.port, proxy.host);
    await (proxy.kind === 'http' ? httpConnect : socks5)(socket, reader, proxy, target, o.password);
    return socket;
  } catch (error) {
    socket.destroy();
    if (error instanceof ProxyLoginNeeded || o.token?.isCancellationRequested) {
      throw error;
    }
    const { message } = error as Error;
    throw routeError(`Proxy ${name}: ${message}`, { permanent: /getaddrinfo|needs a login|does not take/.test(message), cause: error as Error });
  } finally {
    clearTimeout(timer);
    onCancel?.dispose();
    reader.stop(); // the error listener stays: an error can come before the SSH login listens
  }
}

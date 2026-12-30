/**
 * The SOCKS side of `ssh -D`: SOCKS5 without login, SOCKS4 and SOCKS4a, CONNECT only.
 * Names are passed on as they are, so the server looks them up.
 */
import type * as net from 'net';
import type { Duplex } from 'stream';
import { pipeTunnel } from './tunnelPipe';

/** Why the server did not open a channel; `reason` is the number of RFC 4254, section 5.1. */
export type ChannelError = Error & { reason?: number };

export type SocksConnect = (
  host: string,
  port: number,
  from: { address: string; port: number },
  done: (error: ChannelError | undefined, channel?: Duplex) => void
) => void;

export interface SocksOptions {
  connect: SocksConnect;
  /** A client that has not sent its whole request by then is dropped. */
  handshakeTimeoutMs?: number;
}

const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Far more than any request needs; SOCKS4 user and host names have no length of their own. */
const MAX_REQUEST_BYTES = 1024;
/** How long a refused client gets to read the answer before its socket is destroyed. */
const LINGER_MS = 2000;

const SOCKS5_GENERAL_FAILURE = 1;
const SOCKS5_COMMAND_NOT_SUPPORTED = 7;
const SOCKS5_ADDRESS_NOT_SUPPORTED = 8;

/** `used` bytes of the input belong to this step; `null` means that more bytes are needed. */
type Step =
  | null
  | { kind: 'greeting'; used: number; accepted: boolean }
  | { kind: 'connect'; used: number; version: 4 | 5; host: string; port: number }
  | { kind: 'refuse'; reply: number[] };

const reply5 = (code: number): number[] => [5, code, 0, 1, 0, 0, 0, 0, 0, 0];
const reply4 = (granted: boolean): number[] => [0, granted ? 0x5a : 0x5b, 0, 0, 0, 0, 0, 0];

function readGreeting(data: Buffer): Step {
  if (data.length < 2 || data.length < 2 + data[1]) return null;
  return { kind: 'greeting', used: 2 + data[1], accepted: data.subarray(2, 2 + data[1]).includes(0) };
}

function readRequest5(data: Buffer): Step {
  if (data.length < 4) return null;
  if (data[0] !== 5) return { kind: 'refuse', reply: [] };
  if (data[1] !== 1) return { kind: 'refuse', reply: reply5(SOCKS5_COMMAND_NOT_SUPPORTED) };
  const type = data[3];
  if (type !== 1 && type !== 3 && type !== 4) return { kind: 'refuse', reply: reply5(SOCKS5_ADDRESS_NOT_SUPPORTED) };
  if (data.length < 5) return null;
  const start = type === 3 ? 5 : 4;
  const length = type === 1 ? 4 : type === 4 ? 16 : data[4];
  const used = start + length + 2;
  if (data.length < used) return null;
  const raw = data.subarray(start, start + length);
  const host = type === 1
    ? raw.join('.')
    : type === 4
      ? Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(i * 2).toString(16)).join(':')
      : raw.toString('utf8');
  if (!host) return { kind: 'refuse', reply: reply5(SOCKS5_GENERAL_FAILURE) };
  return { kind: 'connect', used, version: 5, host, port: data.readUInt16BE(start + length) };
}

function readRequest4(data: Buffer): Step {
  if (data.length < 9) return null;
  const userEnd = data.indexOf(0, 8);
  if (userEnd < 0) return null;
  if (data[1] !== 1) return { kind: 'refuse', reply: reply4(false) };
  const port = data.readUInt16BE(2);
  // SOCKS4a: the address 0.0.0.x (x not 0) says that a name follows
  if (data[4] !== 0 || data[5] !== 0 || data[6] !== 0 || data[7] === 0) {
    return { kind: 'connect', used: userEnd + 1, version: 4, host: data.subarray(4, 8).join('.'), port };
  }
  const nameEnd = data.indexOf(0, userEnd + 1);
  if (nameEnd < 0) return null;
  const host = data.toString('utf8', userEnd + 1, nameEnd);
  if (!host) return { kind: 'refuse', reply: reply4(false) };
  return { kind: 'connect', used: nameEnd + 1, version: 4, host, port };
}

/** The reply code for a channel that the server did not open. */
function failureCode(error: ChannelError): number {
  if (error.reason === 1) return 2; // forwarding is not allowed
  if (error.reason !== 2) return SOCKS5_GENERAL_FAILURE;
  if (/refused/i.test(error.message)) return 5;
  if (/network is unreachable/i.test(error.message)) return 3;
  if (/not known|resolv|no address|unreachable|no route|timed out/i.test(error.message)) return 4;
  return SOCKS5_GENERAL_FAILURE;
}

/** Speak SOCKS with one client and then carry its data. The socket must allow half-open. */
export function serveSocksClient(socket: net.Socket, options: SocksOptions): void {
  let received = Buffer.alloc(0);
  let greeted = false;
  const timer = setTimeout(() => socket.destroy(), options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => clearTimeout(timer));

  /** Answer and close. What the client still sends is read and thrown away, so the answer arrives. */
  const refuse = (reply: number[]): void => {
    clearTimeout(timer);
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    socket.resume();
    socket.end(Buffer.from(reply));
    const linger = setTimeout(() => socket.destroy(), LINGER_MS);
    socket.once('close', () => clearTimeout(linger));
  };

  const open = (version: 4 | 5, host: string, port: number, early: Buffer): void => {
    clearTimeout(timer);
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    socket.pause(); // what comes next waits in the socket until the channel is there
    const from = { address: socket.remoteAddress ?? '127.0.0.1', port: socket.remotePort ?? 0 };
    options.connect(host, port, from, (error, channel) => {
      if (error || !channel) {
        refuse(version === 4 ? reply4(false) : reply5(failureCode(error ?? new Error('No channel'))));
        return;
      }
      if (!socket.destroyed) {
        socket.write(Buffer.from(version === 4 ? reply4(true) : reply5(0)));
        if (early.length > 0) channel.write(early);
      }
      pipeTunnel(socket, channel);
    });
  };

  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);
    while (received.length > 0) {
      const step = greeted
        ? readRequest5(received)
        : received[0] === 5
          ? readGreeting(received)
          : received[0] === 4
            ? readRequest4(received)
            : ({ kind: 'refuse', reply: [] } as Step);
      if (!step) {
        if (received.length > MAX_REQUEST_BYTES) socket.destroy();
        return;
      }
      if (step.kind === 'refuse') {
        refuse(step.reply);
        return;
      }
      received = received.subarray(step.used);
      if (step.kind === 'connect') {
        open(step.version, step.host, step.port, received);
        return;
      }
      if (!step.accepted) {
        refuse([5, 0xff]);
        return;
      }
      greeted = true;
      socket.write(Buffer.from([5, 0]));
    }
  };
  // Left before the request was complete
  const onEnd = (): void => {
    socket.destroy();
  };
  socket.on('data', onData);
  socket.on('end', onEnd);
}

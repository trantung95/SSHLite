import type * as net from 'net';
import type { Duplex } from 'stream';

/**
 * Carry data both ways between a socket on this computer and an SSH channel, at the speed of
 * the slower side. The socket must allow half-open: the end of one direction is passed on
 * and the other direction goes on.
 */
export function pipeTunnel(socket: net.Socket, channel: Duplex): void {
  // The socket is gone before both directions ended: nothing more can be delivered
  const abort = (): void => {
    channel.destroy();
    channel.resume(); // an ssh2 channel reports its close only after it was read to the end
  };
  socket.on('error', () => socket.destroy());
  channel.on('error', () => socket.destroy());
  socket.once('close', () => {
    if (!socket.readableEnded || !socket.writableFinished) abort();
  });
  // The server closed the channel. ssh2 never finishes a write that was waiting then.
  channel.once('close', () => {
    if (socket.destroyed) return;
    if (socket.writableFinished) {
      socket.destroy();
    } else {
      socket.once('finish', () => socket.destroy());
      socket.end();
    }
  });
  if (socket.destroyed) {
    abort(); // stopped, or the client left, while the channel was opening
    return;
  }
  socket.pipe(channel);
  channel.pipe(socket);
}

/**
 * Port forwards of a Windows server: what its OpenSSH does otherwise than on Unix.
 *
 * The OpenSSH of Windows opens a channel also when nobody answers at the address, after about two seconds, and
 * closes it at once. And for "localhost" it only tries ::1, so programs on 127.0.0.1 were not found.
 *
 * It also opens a port for a reverse forward that another program listens on, and takes its connections.
 */
import type { ClientChannel } from 'ssh2';
import { infoLog } from '../utils/diagnosticLog';
import { runPowerShell } from '../utils/windowsServer';

type Done = (error: Error | undefined, channel?: ClientChannel) => void;

/** A connection that is refused takes Windows two seconds, one that is accepted on its own computer far less. */
const SUSPICIOUS_MS = 1000;
/** The end of a refused one comes together with its opening. */
const END_WAIT_MS = 500;
/** For the second address of "localhost". */
const NEXT_ADDRESS_MS = 300;

const drop = (channel: ClientChannel): void => {
  channel.on('error', () => undefined);
  channel.destroy();
  channel.resume(); // reports its close only after it was read to the end
};

/** `dial` opens one channel. */
function openOne(dial: (done: Done) => void, done: Done): void {
  const started = Date.now();
  const answered: Done = (error, channel) => {
    if (error || !channel || Date.now() - started < SUSPICIOUS_MS) {
      done(error, channel);
      return;
    }
    const decide = (): void => {
      clearTimeout(timer);
      channel.removeListener('readable', onReadable);
    };
    const onReadable = (): void => {
      decide();
      if (channel.readableLength > 0) {
        done(undefined, channel);
        return;
      }
      drop(channel);
      done(Object.assign(new Error('Connection refused'), { reason: 2 }));
    };
    const timer = setTimeout(() => {
      decide();
      done(undefined, channel);
    }, END_WAIT_MS);
    channel.on('readable', onReadable); // data, or the end
  };
  try {
    dial(answered);
  } catch (error) {
    done(error as Error); // ssh2 throws when the connection is just ending
  }
}

/** `dial` opens a channel to the given address, as ssh2 does it. */
export function openOnWindows(dial: (host: string, done: Done) => void, host: string, done: Done): void {
  if (host.toLowerCase() !== 'localhost') {
    openOne((answer) => dial(host, answer), done);
    return;
  }
  const addresses = ['127.0.0.1', '::1'];
  let left = addresses.length;
  let finished = false;
  let failure: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  const next = (): void => {
    clearTimeout(timer);
    const address = addresses.shift();
    if (finished || !address) { return; }
    if (addresses.length > 0) { timer = setTimeout(next, NEXT_ADDRESS_MS); }
    openOne((answer) => dial(address, answer), (error, channel) => {
      left--;
      if (finished) {
        if (channel) { drop(channel); }
        return;
      }
      failure ??= error;
      if (error && left > 0) {
        next();
        return;
      }
      finished = true;
      clearTimeout(timer);
      done(error && failure, channel);
    });
  };
  next();
}

const IN_USE = `$used=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()|
Where-Object{$_.Port -eq $port -and [string]$_.Address -in '127.0.0.1','0.0.0.0','::'}
$out.WriteLine($(if($used){'used'}else{'free'}))`;

/** Whether a program on the server listens on this port for connections to 127.0.0.1. False when that cannot be found out. */
export async function isPortInUse(connection: Parameters<typeof runPowerShell>[0], port: number): Promise<boolean> {
  try {
    return (await runPowerShell(connection, IN_USE, { port })).trim() === 'used';
  } catch (error) {
    infoLog('port-forward', 'port-check-failed', { port, errorMessage: (error as Error).message });
    return false;
  }
}

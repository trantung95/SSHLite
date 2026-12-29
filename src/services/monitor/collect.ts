import type { SSHConnection } from '../../connection/SSHConnection';
import { isWindowsServer } from '../../utils/windowsServer';
import type { Snapshot } from './types';
import { collectUnix } from './unixCollector';
import { collectWindows } from './windowsCollector';

/** One look at a server. Rejects when nothing at all could be read; parts that are not known are null. */
export function collect(connection: SSHConnection, signal?: AbortSignal): Promise<Snapshot> {
  return isWindowsServer(connection) ? collectWindows(connection, signal) : collectUnix(connection, signal);
}

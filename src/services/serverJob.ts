/** Runs a script on the server that can be cancelled, and that ends when the connection does. */
import type * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import { infoLog } from '../utils/diagnosticLog';
import { quoteForAnyShell } from '../utils/remoteShell';

const DONE = 'SSHLITE_JOB_DONE';
const STOP_WAIT_MS = 15_000;

/**
 * The script waits for the end of its input next to its work: that comes when the user cancels and when
 * the connection is lost. It then ends the running command, calls cleanup and stops.
 *
 * A script starts its commands with `run`, one program each, defines `cleanup` for what must not stay
 * behind, and ends with `finish 1` when it fails.
 *
 * KILL and not TERM for its own processes: dash loses a TERM that reaches a process it has only just
 * started, and the "wait" after it then never ends. Seen on a busy Ubuntu server.
 */
const FRAME = [
  'exec 3<&0',
  'busy=',
  'cleanup() { :; }',
  'stop() { trap "" TERM HUP; if [ -n "$busy" ]; then kill -KILL "$!"; wait "$!"; fi 2>/dev/null; cleanup; exit 143; }',
  'finish() { trap "" TERM HUP; { kill -KILL "$k"; wait "$k"; } 2>/dev/null; [ "$1" = 0 ] || cleanup; exit "$1"; }',
  'run() { busy=1; "$@" </dev/null 3<&- & wait "$!"; code=$?; busy=; return "$code"; }',
  'trap stop TERM HUP',
  '(read -r line <&3; kill -TERM "$$") >/dev/null 2>&1 & k=$!',
].join('; ');

export interface JobResult {
  /** The script reached its end. */
  done: boolean;
  cancelled: boolean;
  stdout: string;
  stderr: string;
}

/** `asRoot`: through sudo, with the password of Sudo Mode. */
export async function runServerJob(
  connection: SSHConnection,
  script: string,
  args: readonly string[],
  token: vscode.CancellationToken,
  asRoot = false
): Promise<JobResult> {
  // English messages, and names in them as they are
  const full = `LC_ALL=C.UTF-8; export LC_ALL; ${FRAME}; ${script}; echo ${DONE}; finish 0`;
  const command = ['sh -c', ...[full, 'sh', ...args].map(quoteForAnyShell)].join(' ');
  const stop = new AbortController();
  let giveUp: NodeJS.Timeout | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    stop.signal.addEventListener('abort', () => {
      giveUp = setTimeout(() => reject(new Error(`${connection.host.name} did not confirm that it stopped. It may still be working`)), STOP_WAIT_MS);
    }, { once: true });
  });
  if (token.isCancellationRequested) { return { done: false, cancelled: true, stdout: '', stderr: '' }; }
  const listener = token.onCancellationRequested(() => stop.abort());
  try {
    const result = await Promise.race([
      asRoot && connection.sudoPassword
        ? connection.sudoExecWithExitCode(command, connection.sudoPassword, stop.signal)
        : connection.execWithExitCode(command, stop.signal),
      stalled,
    ]);
    const done = result.code === 0 && result.stdout.includes(DONE);
    infoLog('server-job', 'end', { connectionId: connection.id, asRoot, code: result.code, done, cancelled: stop.signal.aborted });
    return { done, cancelled: !done && stop.signal.aborted, stdout: result.stdout.replace(`${DONE}\n`, ''), stderr: result.stderr.trim() };
  } finally {
    clearTimeout(giveUp);
    listener.dispose();
  }
}

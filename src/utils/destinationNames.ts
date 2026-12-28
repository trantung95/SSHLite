import * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import { infoLog } from './diagnosticLog';
import { isWindowsServer } from './windowsServer';

const CONTINUE = 'Continue Anyway';

/** Names of a Windows folder: "Report.txt" and "report.txt" are the same file there. */
class WindowsNames extends Set<string> {
  has(name: string): boolean { return super.has(name.toLowerCase()); }
  add(name: string): this { return super.add(name.toLowerCase()); }
}

/**
 * Names already present in a move/paste destination, so a clash can be renamed
 * instead of overwritten (issues #14, #18).
 *
 * When the folder cannot be listed, treating it as empty would silently overwrite
 * files the user cannot see. Ask instead: pasting into a folder that only sudo can
 * read stays possible. Returns undefined when the user does not want to continue.
 */
async function listDestinationNames(
  connection: SSHConnection,
  folder: string
): Promise<Set<string> | undefined> {
  try {
    const entries = await connection.listFiles(folder);
    return new Set(entries.map((entry) => entry.name));
  } catch (error) {
    const reason = (error as Error).message;
    infoLog('file-service', 'destination/list-failed', { connectionId: connection.id, folder, error: reason });
    const choice = await vscode.window.showWarningMessage(
      `Cannot list "${folder}" on ${connection.host.name}.`,
      { modal: true, detail: `${reason}\n\nFiles there with the same name could be overwritten.` },
      CONTINUE
    );
    return choice === CONTINUE ? new Set() : undefined;
  }
}

/** Names in every folder that something is being moved or pasted into right now. */
const inUse = new Map<string, { names: Set<string>; users: number }>();

/**
 * Run a move/paste into `folder` with the names already taken there. `run` picks a free
 * name and adds it to the set. Two operations into the same folder at the same time share
 * one set: a listing alone does not show a file that is still on its way, and the second
 * file of that name would replace the first (issue #18).
 */
export async function withDestinationNames(
  connection: SSHConnection,
  folder: string,
  run: (names: Set<string>) => Thenable<void>
): Promise<void> {
  const windows = isWindowsServer(connection);
  const key = JSON.stringify([connection.id, (windows ? folder.toLowerCase() : folder).replace(/\/+$/, '') || '/']);
  const entry = inUse.get(key) ?? { names: windows ? new WindowsNames() : new Set<string>(), users: 0 };
  inUse.set(key, entry);
  entry.users++;
  try {
    const listed = await listDestinationNames(connection, folder);
    if (listed) {
      listed.forEach((name) => entry.names.add(name));
      await run(entry.names);
    }
  } finally {
    if (--entry.users === 0) {
      inUse.delete(key);
    }
  }
}

/**
 * Leave out items inside a folder that is in the list too: they move along with it.
 * Selecting an expanded folder with Shift+click selects its children as well (issue #18).
 */
export function withoutNested<T extends { connectionId: string; remotePath: string; isDirectory: boolean }>(items: T[]): T[] {
  return items.filter((item) => !items.some((other) =>
    other.isDirectory && other.connectionId === item.connectionId && item.remotePath.startsWith(other.remotePath + '/')
  ));
}

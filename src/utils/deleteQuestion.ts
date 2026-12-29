import type { SSHConnection } from '../connection/SSHConnection';
import type { IRemoteFile } from '../types';
import { hasCapability } from './capabilityGuard';

export interface DeleteQuestion {
  message: string;
  detail: string;
  /** The one button that starts the deletion. */
  button: string;
}

const SHOWN_NAMES = 5;

/** "a.txt, b.txt, +3 more" */
export function shortNameList(names: string[]): string {
  const more = names.length - SHOWN_NAMES;
  return names.slice(0, SHOWN_NAMES).join(', ') + (more > 0 ? `, +${more} more` : '');
}

/** The question before several items are deleted. A server without backups must not be promised one. */
export function bulkDeleteQuestion(targets: Array<{ connection: SSHConnection; file: IRemoteFile }>): DeleteQuestion {
  const message = `Delete ${targets.length} items? (${shortNameList(targets.map((t) => t.file.name))})`;
  const lost = targets.filter((t) => !hasCapability(t.connection, 'supportsServerBackup'));
  if (lost.length === 0) {
    return {
      message,
      detail: 'Each item will be backed up before deletion. Use single-item delete if you want to choose "Delete Permanently" per item.',
      button: 'Delete with Backup',
    };
  }
  if (lost.length === targets.length) {
    return {
      message,
      detail: 'No backup is possible on this kind of server. The items are deleted permanently.',
      button: 'Delete Permanently',
    };
  }
  return {
    message,
    detail: `No backup is possible for ${lost.length} of them, they are deleted permanently: ` +
      `${shortNameList(lost.map((t) => `${t.file.name} (${t.connection.host.name})`))}.\n\nThe others are backed up before deletion.`,
    button: `Delete All ${targets.length} Items`,
  };
}

/** Shared set-up for the move suites that run against real servers (issue #18). */
import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { FTPConnection } from '../connection/FTPConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FileTreeProvider, FileTreeItem } from '../providers/FileTreeProvider';
import { FileService } from '../services/FileService';
import { CredentialService } from '../services/CredentialService';

export type AnyConn = SSHConnection | FTPConnection;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Accept host keys and answer every password prompt from the credential id ("pw:<password>"). */
export function setUpRealConnections(): void {
  const store: Record<string, unknown> = {};
  setGlobalState({
    get: (key: string, def?: unknown) => store[key] ?? def,
    update: async (key: string, value: unknown) => { store[key] = value; },
    keys: () => Object.keys(store),
  } as unknown as vscode.Memento);
  (CredentialService as any)._instance = {
    getCredentialSecret: async (_host: string, id: string) => id.replace(/^pw:/, ''),
    getOrPrompt: async () => 'testpass',
    initialize: () => undefined,
  };
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
}

export function makeSsh(id: string, port: number, username: string, password: string): SSHConnection {
  return new SSHConnection(
    { id, name: id, host: '127.0.0.1', port, username, source: 'saved' },
    { id: `pw:${password}`, label: 'pw', type: 'password' }
  );
}

export function register(conn: AnyConn): void {
  (ConnectionManager.getInstance() as any)._connections.set(conn.id, conn);
}

export async function unregister(conn: AnyConn | undefined): Promise<void> {
  if (conn) {
    (ConnectionManager.getInstance() as any)._connections.delete(conn.id);
    await conn.disconnect().catch(() => undefined);
  }
}

export function fileItem(conn: AnyConn, p: string, isDirectory: boolean): FileTreeItem {
  return new FileTreeItem(
    { name: p.substring(p.lastIndexOf('/') + 1), path: p, isDirectory, size: 0, modifiedTime: Date.now(), connectionId: conn.id },
    conn as SSHConnection
  );
}

/** Drag and drop through the real tree provider. */
export async function drag(provider: FileTreeProvider, from: FileTreeItem[], onto: FileTreeItem): Promise<void> {
  const transfer = new vscode.DataTransfer();
  provider.handleDrag(from, transfer, {} as any);
  await provider.handleDrop(onto, transfer, {} as any);
}

/** A file open in an editor, saved through the real save listener. */
export function openEditor(conn: AnyConn, remotePath: string) {
  const service = FileService.getInstance() as any;
  const localPath: string = service.getLocalFilePath(conn.id, remotePath);
  const mapping = { connectionId: conn.id, remotePath, localPath, lastSyncTime: Date.now(), connection: conn };
  service.fileMappings.set(localPath, mapping);
  return {
    /** Where the editor currently saves to. */
    place: mapping as { connectionId: string; remotePath: string },
    save: (text: string) => service.handleFileSave({ uri: { fsPath: localPath }, getText: () => text }),
    uploaded: () => service.flushPendingUpload(localPath) as Promise<void>,
    close: () => service.fileMappings.delete(localPath),
  };
}

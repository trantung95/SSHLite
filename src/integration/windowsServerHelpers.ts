/** Shared by windows-server*.test.ts. See jest.windows-server.config.js. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import type { SavedCredential } from '../services/CredentialService';
import type { IHostConfig } from '../types';
import { setMockConfig } from '../__mocks__/vscode';

interface WindowsServer { port: number; dir: string; username: string }

export const server: WindowsServer | undefined =
  process.env.SSHLITE_WINDOWS_SERVER ? JSON.parse(process.env.SSHLITE_WINDOWS_SERVER) : undefined;

/** describe() on a computer that can run the server, else describe.skip(). */
export const describeWindowsServer = server ? describe : describe.skip;

/** "C:\x\y" as SFTP writes it: "/C:/x/y". */
export const remote = (localPath: string): string => '/' + localPath.replace(/\\/g, '/');

/** A new empty folder on the server, by its local path. All files of a test belong in one. */
export function newFolder(name: string): string {
  return fs.mkdtempSync(path.join(server!.dir, 'files', `${name}-`));
}

export async function connectWindows(name = 'Windows server'): Promise<SSHConnection> {
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  setGlobalState({ get: () => ({}), update: async () => undefined, keys: () => [] } as unknown as vscode.Memento);
  const privateKeyPath = path.join(server!.dir, 'user_key');
  const host: IHostConfig = {
    id: `127.0.0.1:${server!.port}:${server!.username}`, name, host: '127.0.0.1', port: server!.port,
    username: server!.username, source: 'saved', privateKeyPath,
  };
  const credential = { id: 'key', label: 'key', type: 'privateKey', privateKeyPath } as SavedCredential;
  const connection = new SSHConnection(host, credential);
  // After minutes of commands, the server can take more than 10 seconds to start the program for a
  // new connection. A plain TCP client waits as long for its first line.
  setMockConfig('sshLite.connectionTimeout', 40000);
  await connection.connect();
  return connection;
}

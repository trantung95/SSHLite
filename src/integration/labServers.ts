/** Servers of test-docker/docker-compose.roadmap.yml, and helpers shared by the lab-*.test.ts files. */
import type * as vscode from 'vscode';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService } from '../services/CredentialService';
import { IHostConfig } from '../types';
import { buildHostId } from '../utils/hostId';

/** Published SSH ports. "inner" (port 22) is reached only through bastionA or bastionB, "deep" only through inner-a. */
export const LAB = {
  bastionA: 23001,
  bastionB: 23002,
  bastionClosed: 23003,
  alpineBare: 23010,
  debian: 23011,
  ubuntu: 23012,
  rocky: 23013,
  fedora: 23014,
  opensuse: 23015,
  arch: 23016,
  amazon: 23017,
  socks: 23020,
  socksWithLogin: 23021,
  httpProxy: 23022,
  httpProxyWithLogin: 23023,
  ftp: 23030,
} as const;

/** Every distribution, for tests that must hold on all of them. */
export const DISTRIBUTIONS = ['alpineBare', 'debian', 'ubuntu', 'rocky', 'fedora', 'opensuse', 'arch', 'amazon'] as const;

export function labHost(port: number, more: Partial<IHostConfig> = {}): IHostConfig {
  const host = { name: `lab-${port}`, host: '127.0.0.1', port, username: 'testuser', source: 'saved' as const, ...more };
  return { ...host, id: buildHostId(host) };
}

/** Memory in place of the VS Code storage; `store` shows what was saved. */
export function useMemoryState(): Map<string, unknown> {
  const store = new Map<string, unknown>();
  setGlobalState({
    get: (key: string, fallback?: unknown) => store.get(key) ?? fallback,
    update: async (key: string, value: unknown) => { store.set(key, value); },
    keys: () => [...store.keys()],
  } as unknown as vscode.Memento);
  return store;
}

/** Log in with the test password, without questions, and register the connection with the manager. */
export async function connectLab(port: number, more: Partial<IHostConfig> = {}, password = 'testpass'): Promise<SSHConnection> {
  const service = CredentialService.getInstance();
  jest.spyOn(service, 'getCredentialSecret').mockResolvedValue(password);
  const connection = new SSHConnection(labHost(port, more), { id: 'pw', label: 'pw', type: 'password' });
  await connection.connect();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ConnectionManager.getInstance() as any)._connections.set(connection.id, connection);
  return connection;
}

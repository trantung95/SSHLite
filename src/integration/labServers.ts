/** Servers of test-docker/docker-compose.roadmap.yml, and helpers shared by the lab-*.test.ts files. */
import { execFileSync } from 'child_process';
import * as net from 'net';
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

/** What a server says first on a port of this computer; empty without an answer. */
function greeting(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(1000, () => socket.destroy());
    socket.once('data', (data) => { resolve(data.toString()); socket.destroy(); });
    socket.on('error', () => resolve('')).once('close', () => resolve(''));
  });
}

/**
 * `docker run -d` for a server of a test, until it greets on the port.
 * Docker Desktop opened no port for 4 of 538 containers whose server ran, also not a minute
 * later. A new container gets one.
 */
export async function startServer(container: string, port: number, ...options: string[]): Promise<void> {
  let problem = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    } catch { /* it was not there */ }
    try {
      execFileSync('docker', ['run', '-d', '--name', container, ...options], { timeout: 60000, stdio: ['ignore', 'ignore', 'pipe'] });
      for (const end = Date.now() + 15000; Date.now() < end;) {
        if (/^(SSH-|220)/.test(await greeting(port))) { return; }
        await new Promise((r) => setTimeout(r, 200));
      }
      problem = 'no greeting';
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  throw new Error(`${container} did not start: ${problem}`);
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

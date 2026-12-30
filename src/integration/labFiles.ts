/** Helpers of the lab-files-*.test.ts files: the FTP server, commands as root, and the file tree on a real connection. */
import { execFileSync } from 'child_process';
import * as net from 'net';
import * as vscode from 'vscode';
import { createMockQuickPick } from '../__mocks__/vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { FTPConnection } from '../connection/FTPConnection';
import { FileTreeProvider } from '../providers/FileTreeProvider';
import { SavedCredential } from '../services/CredentialService';
import { connectWithRetry } from './ftpTestHelpers';
import { LAB, labHost } from './labServers';

/** The connection is registered with the manager, as SSHConnection because the extension does so too. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function connectLabFtp(port: number = LAB.ftp): Promise<any> {
  const host = labHost(port, { username: 'ftpuser', connectionType: 'ftp', secure: false });
  const credential = { id: 'pw', label: 'pw', type: 'password' } as SavedCredential;
  const connection = new FTPConnection(host, credential);
  await connectWithRetry(connection, 20000);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ConnectionManager.getInstance() as any)._connections.set(connection.id, connection);
  return connection;
}

/** Run a script as root in a container of the lab ("ubuntu", "alpine-bare", "ftp") or in a throw-away one (full name). */
export function asRoot(container: string, script: string, ...args: string[]): string {
  const name = container.startsWith('sshlite-roadmap-') ? container : `sshlite-roadmap-${container}-1`;
  return execFileSync('docker', ['exec', name, 'sh', '-c', script, 'sh', ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Names of the rows under the server row once the listing is loaded. */
export async function shownFiles(provider: FileTreeProvider, connectionId: string): Promise<string[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const server = (await provider.getChildren()).find((row: any) => row.connection?.id === connectionId)!;
  for (let i = 0; i < 100; i++) {
    const rows = await provider.getChildren(server);
    if (!rows.some((row) => row.contextValue === 'loading')) {
      return rows.map((row) => String(row.label));
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('The folder did not load');
}

/**
 * A container of its own for tests that fill the disk, change accounts or cut the connection.
 * Returns its name for asRoot(). Ports 23150-23199 are free for this, each for one
 * container only: the suites can run at the same time.
 */
export async function throwAway(name: string, service: string, port: number, ...options: string[]): Promise<string> {
  const container = `sshlite-roadmap-files-${name}`;
  const accepts = (p: number): Promise<boolean> => new Promise((resolve) => {
    const socket = net.connect(p, '127.0.0.1');
    socket.once('connect', () => { resolve(true); socket.destroy(); });
    socket.once('error', () => resolve(false));
  });
  const dataPorts = service === 'ftp' ? Array.from({ length: 9 }, (_, i) => port + 1 + i) : [];
  // On a busy computer, Docker Desktop opens some ports later than others, and at times one never
  for (let attempt = 0; attempt < 3; attempt++) {
    await start(name, service, port, options);
    for (let i = 0; i < 25; i++) {
      if ((await Promise.all(dataPorts.map(accepts))).every(Boolean)) { return container; }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`${container}: Docker did not open all of its ports`);
}

async function start(name: string, service: string, port: number, options: string[]): Promise<void> {
  const container = `sshlite-roadmap-files-${name}`;
  removeThrowAway(name);
  // FTP also needs ports for the data, with the same numbers on both sides
  const ftp = service === 'ftp';
  const ports = ftp ? ['-p', `127.0.0.1:${port}:21`, '-p', `127.0.0.1:${port + 1}-${port + 9}:${port + 1}-${port + 9}`] : ['-p', `127.0.0.1:${port}:22`];
  const command = ftp ? ['vsftpd', '/etc/vsftpd.lab.conf', `-opasv_min_port=${port + 1}`, `-opasv_max_port=${port + 9}`] : [];
  execFileSync('docker', ['run', '-d', '--name', container, ...ports, ...options, `sshlite-roadmap-${service}:latest`, ...command], { stdio: ['ignore', 'ignore', 'pipe'] });
  for (let i = 0; i < 100; i++) {
    const greeting = await new Promise<string>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.setTimeout(1000, () => socket.destroy());
      socket.once('data', (data) => { resolve(data.toString()); socket.destroy(); });
      socket.once('error', () => resolve(''));
      socket.once('close', () => resolve(''));
    });
    if (/^(SSH-|220)/.test(greeting)) { return; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${container} did not start`);
}

export function removeThrowAway(name: string): void {
  try {
    execFileSync('docker', ['rm', '-f', `sshlite-roadmap-files-${name}`], { stdio: 'ignore' });
  } catch { /* it was not there */ }
}

/** Answer the permission list: `change` gets the ticked labels and returns those to accept. */
export function tick(change: (ticked: string[]) => string[]): void {
  (vscode.window.createQuickPick as jest.Mock).mockImplementationOnce(() => {
    const pick = createMockQuickPick();
    pick.show = () => {
      const labels = change(pick.selectedItems.map((i: { label: string }) => i.label));
      pick.selectedItems = pick.items.filter((i: { label: string }) => labels.includes(i.label));
      pick._accept();
    };
    return pick;
  });
}

/** Answer every plain list with the entry that has this text. */
export function choose(text: string): void {
  (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: Array<{ label: string }>) =>
    (await items).find((i) => i.label.includes(text)));
}

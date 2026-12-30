/** The warnings of local and SOCKS forwards, on a real login to a server in this process that refuses them. */
import * as net from 'net';
import { startTestServer, stopTestServers, useMemory } from '../__mocks__/testSshServer';
import { window } from '../__mocks__/vscode';
import type { IHostConfig } from '../types';
import { SSHConnection } from './SSHConnection';

const LINK = '[Click](command:workbench.action.quit)';
let connection: SSHConnection;

/** A port of this computer that is free now. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}
/** Send this to a port and wait until the other side has closed. */
const visit = (port: number, ...packets: number[][]): Promise<void> => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => packets[0] && socket.write(Buffer.from(packets.shift()!)));
  socket.on('data', () => { const next = packets.shift(); if (next) { socket.write(Buffer.from(next)); } });
  socket.on('error', reject).on('close', () => resolve());
});
const warnings = (): string[] => window.showWarningMessage.mock.calls.map((c: any[]) => c[0]);

beforeEach(async () => {
  const memory = useMemory();
  const { port } = await startTestServer();
  const host: IHostConfig = { id: 'srv', name: `web ${LINK}`, host: '127.0.0.1', port, username: 'u', source: 'saved' };
  connection = new SSHConnection(host, { id: 'pw', label: 'pw', type: 'password' });
  memory.creds.setSessionCredential(connection.id, 'pw', 'x');
  await connection.connect();
});
afterEach(async () => {
  await connection.disconnect();
  stopTestServers();
});

it('a name from an imported file or a target makes no link in the warning of a local forward', async () => {
  const port = await freePort();
  await connection.forwardPort(port, `db ${LINK}`, 5432);
  await visit(port);
  await visit(port);
  expect(warnings()).toEqual([
    `Port forward localhost:${port} → db [Click] (command:workbench.action.quit):5432 on web [Click] (command:workbench.action.quit) failed: `
      + '(SSH) Channel open failure: open failed. The server may have AllowTcpForwarding disabled or the destination is unreachable.',
  ]);
});

it('nor in the warning of a SOCKS proxy', async () => {
  const port = await freePort();
  await connection.forwardSocks(port);
  // Greeting without a login, then "connect to 10.0.0.1:80"
  const ask = [[5, 1, 0], [5, 1, 0, 1, 10, 0, 0, 1, 0, 80]];
  await visit(port, ...ask);
  await visit(port, ...ask);
  expect(warnings()).toEqual([
    `SOCKS proxy localhost:${port}: web [Click] (command:workbench.action.quit) does not allow forwarding (AllowTcpForwarding).`,
  ]);
});

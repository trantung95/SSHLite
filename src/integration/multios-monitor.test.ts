/**
 * The server monitor on five Linux distributions: every part is measured, and agrees with what
 * the server says in another way.
 */
import { SSHConnection } from '../connection/SSHConnection';
import { collect } from '../services/monitor/collect';
import { listPorts, scanFolder } from '../services/monitor/details';
import { judge } from '../services/monitor/verdict';
import type { Snapshot } from '../services/monitor/types';
import { CI_SERVERS, OSServerConfig, createTestConnection, safeDisconnect, setupCredentialServiceMock, setupVscodeMocks } from './multios-helpers';

beforeAll(() => {
  setupCredentialServiceMock();
  setupVscodeMocks();
});

describe.each(CI_SERVERS)('server monitor on $os', (server: OSServerConfig) => {
  let conn: SSHConnection;
  let now: Snapshot;

  beforeAll(async () => {
    conn = await createTestConnection(server);
    now = await collect(conn);
  });
  afterAll(() => safeDisconnect(conn));

  it('measures everything in about a second', () => {
    expect(now).toMatchObject({ system: 'linux', host: server.hostname });
    for (const part of ['os', 'processors', 'uptimeSeconds', 'cpu', 'memory', 'disks', 'network', 'processes'] as const) { expect(now[part]).not.toBeNull(); }
    expect(now.cpu!.busy).toBeGreaterThanOrEqual(0);
    expect(now.cpu!.busy).toBeLessThanOrEqual(100);
    expect(now.tookMs).toBeLessThan(6000);
    expect(JSON.stringify([now, judge(now)])).not.toMatch(/NaN|Infinity|undefined/);
  });

  it('agrees with df and with the list of processes', async () => {
    const percent = Number(/(\d+)%/.exec(await conn.exec('df -P /'))![1]);
    expect(Math.abs(now.disks!.find((d) => d.mount === '/')!.usedPercent! - percent)).toBeLessThanOrEqual(1);
    expect(now.processes!.some((p) => /sshd/.test(p.command))).toBe(true);
    expect(now.processes!.filter((p) => /===|awk|^sleep [13]$/.test(p.command))).toEqual([]);
  });

  it('finds its own port 22 and measures a folder', async () => {
    expect((await listPorts(conn)).find((p) => p.port === 22)).toMatchObject({ protocol: 'tcp', reach: 'everywhere' });
    const etc = await scanFolder(conn, '/etc');
    expect(etc.partial).toBe(false);
    expect(etc.total).toBeGreaterThan(0);
    expect(etc.children.length).toBeGreaterThan(3);
  });
});

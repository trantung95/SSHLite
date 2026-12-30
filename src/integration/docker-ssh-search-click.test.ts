/**
 * A click on a result while searches still run: the file opens whole, the searches lose nothing,
 * and the editor stays responsive. Real SSHConnection on the docker server at port 2201.
 *
 * Run: npm run test:docker
 */
import { monitorEventLoopDelay } from 'perf_hooks';
import { SSHConnection } from '../connection/SSHConnection';
import { shCommand } from '../utils/remoteShell';
import { createTestConnection, safeDisconnect, setupCredentialServiceMock, setupVscodeMocks } from './multios-helpers';

const DIR = '/home/testuser/clicksearch';
const SIZE = 10_000_000;

describe('a click on a result while the search runs', () => {
  let conn: SSHConnection;

  beforeAll(async () => {
    setupCredentialServiceMock();
    setupVscodeMocks();
    conn = await createTestConnection({ os: 'web', host: '127.0.0.1', port: 2201, username: 'testuser', password: 'testpass', hostname: 'web', shell: 'ash' });
    await conn.exec(shCommand(`rm -rf ${DIR}; mkdir -p ${DIR} && cd ${DIR} && yes "a line of the log" | head -c ${SIZE} > huge.log; i=1; while [ $i -le 300 ]; do echo "a $i" > $i.txt; i=$((i+1)); done`));
  });
  afterAll(async () => {
    if (!conn) return;
    await conn.exec(`rm -rf ${DIR}`);
    await safeDisconnect(conn);
  });

  // 6 is more than the five commands one server gets from the panel
  it.each([1, 6])('%i searches at once', async (count) => {
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    const searches = Array.from({ length: count }, () => conn.searchFiles(DIR, 'a', { maxResults: 2000, workers: 2, onResults: () => undefined }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const file = await conn.readFile(`${DIR}/huge.log`);
    const found = await Promise.all(searches);
    lag.disable();
    expect(file).toHaveLength(SIZE);
    expect(found.map((rows) => rows.length)).toEqual(Array(count).fill(2000));
    expect(lag.max / 1e6).toBeLessThan(1000);
  });
});

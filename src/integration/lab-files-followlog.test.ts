/** "Follow Log" in a real terminal of real servers. */
import * as vscode from 'vscode';
import { followLog } from '../services/followLog';
import { asRoot, removeThrowAway, throwAway } from './labFiles';
import { DISTRIBUTIONS, LAB, connectLab, useMemoryState } from './labServers';

const window = vscode.window as any;
let pty: any;
let screen = '';

/** Wait until the terminal shows `text`, or fail with what it shows. */
async function see(text: string | RegExp): Promise<void> {
  const end = Date.now() + 15000;
  while (!(typeof text === 'string' ? screen.includes(text) : text.test(screen))) {
    if (Date.now() > end) { throw new Error(`The terminal does not show ${text}, but:\n${screen.slice(-2000)}`); }
    await new Promise((r) => setTimeout(r, 50));
  }
}
const type = (keys: string): void => pty.handleInput(keys);

beforeAll(() => {
  useMemoryState();
  window.showInformationMessage.mockImplementation(async () => 'Yes, Connect');
  window.withProgress.mockImplementation(async (_o: unknown, task: any) =>
    task({ report: () => undefined }, new vscode.CancellationTokenSource().token));
  window.createTerminal.mockImplementation((options: any) => {
    pty = options.pty;
    screen = '';
    pty.onDidWrite((text: string) => { screen += text; });
    pty.open({ columns: 200, rows: 50 });
    return { show: () => undefined, dispose: () => pty.close(), sendText: (line: string) => pty.handleInput(`${line}\r`) };
  });
});

describe.each(DISTRIBUTIONS)('%s', (name) => {
  const base = '/home/testuser/files-log';
  let connection: any;
  const sh = (script: string) => connection.exec(`cd ${base}; ${script}`);
  beforeAll(async () => {
    connection = await connectLab(LAB[name]);
    await connection.exec(`rm -rf ${base}; mkdir ${base}`);
  });
  afterAll(async () => {
    await connection?.exec(`rm -rf ${base}`);
    await connection?.disconnect();
  });

  it('the last 200 lines, new lines, a rotated log, Ctrl+C', async () => {
    await sh('i=1; while [ $i -le 300 ]; do echo "line-$i."; i=$((i+1)); done > app.log');
    await followLog(connection, `${base}/app.log`);
    await see('line-300.');
    expect(screen).toContain('line-101.');
    expect(screen).not.toContain('line-100.');
    await sh('echo added-1 >> app.log');
    await see('added-1');
    await sh('mv app.log app.log.1; sleep 1; echo rotated-1 > app.log');
    await see('rotated-1');
    await sh('echo rotated-2 >> app.log');
    await see('rotated-2');
    type('\x03');
    type('echo back-$((40+2))\r');
    await see('back-42');
    expect(await sh('ps -ef 2>/dev/null | grep "[t]ail -n 200" || true')).toBe('');
    type('exit\r');
  });

  it('a name that would act on the shell', async () => {
    const odd = `it's $(touch hit) \`touch hit\` "q" !! \\ Tệp\nrm -rf x.log`;
    await connection.writeFile(`${base}/${odd}`, Buffer.from('odd-name-content\n'));
    await followLog(connection, `${base}/${odd}`);
    await see('odd-name-content');
    type('\x03');
    type('exit\r');
    expect(await sh('ls hit 2>/dev/null; ls ~/hit 2>/dev/null; true')).toBe('');
  });
});

describe('a server of its own', () => {
  let container: string;
  let connection: any;
  beforeAll(async () => {
    container = await throwAway('log', 'fedora', 23152);
    asRoot(container, 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/files; echo secret-line > /var/log/closed.log; chmod 600 /var/log/closed.log');
    connection = await connectLab(23152);
  });
  afterAll(async () => {
    await connection?.disconnect();
    removeThrowAway('log');
  });

  it('a log of the administrator: refused without, shown with sudo mode', async () => {
    await followLog(connection, '/var/log/closed.log');
    await see('Permission denied');
    type('\x03');
    connection.enableSudoMode('testpass');
    await followLog(connection, '/var/log/closed.log');
    await see(/password.*:/i);
    expect(screen).not.toContain('testpass');
    type('testpass\r');
    await see('secret-line');
    type('\x03');
    connection.disableSudoMode();
  });
});

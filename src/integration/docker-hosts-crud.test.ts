/**
 * Docker integration test: Hosts panel commands against real servers, from the saved settings
 * to the open connection. Uses the sudo server (2204), the SSH server (2201) and vsftpd (2207).
 * Nothing is written on the servers.
 * Run: npx jest --config <docker config> --no-coverage docker-hosts-crud
 */
jest.mock('../services/InstallRegistry', () => ({ recordInstall: jest.fn(() => ({ reinstalled: false })) }));

import { accounts, panel, run, servers, setupPanel } from '../__mocks__/hostsPanel';
import { ConnectionManager } from '../connection/ConnectionManager';
import { SSHConnection } from '../connection/SSHConnection';

const HOST = '127.0.0.1';
const account = (port: number, username: string) => ({ name: 'Box', host: HOST, port, username });
const saved = (id: string, secret: string) => ({
  credentials: { [id]: [{ id: 'c1', label: 'Default', type: 'password' }] },
  secrets: { [`sshLite:${id}:c1`]: secret },
});
const open = (id: string) => ConnectionManager.getInstance().getConnection(id) as SSHConnection | undefined;
const text = () => panel.messages.join('\n');

afterEach(async () => {
  for (const connection of ConnectionManager.getInstance().getAllConnections()) {
    await ConnectionManager.getInstance().disconnect(connection.id);
  }
});

describe('Sudo Mode with a password that is checked first (M9, R5)', () => {
  const id = `${HOST}:2204:pwcrud`;
  beforeEach(async () => {
    setupPanel({
      hosts: [{ ...account(2204, ''), isEndpoint: true }, account(2204, 'pwcrud')],
      ...saved(id, 'pwsecret'),
    });
    await run('connect', servers()[0], 'pwcrud');
    expect(open(id)).toBeDefined();
  });

  it('turns on with the right password, and commands run as root', async () => {
    await run('enableSudoMode', servers()[0], 'pwsecret');
    expect(open(id)!.sudoMode).toBe(true);
    expect((await open(id)!.sudoExec('id -u', 'pwsecret')).trim()).toBe('0');
    expect(panel.asked).toHaveLength(1);

    await run('disableSudoMode', servers()[0]);
    expect(open(id)!.sudoMode).toBe(false);
  });

  it('turns on when the second try is right', async () => {
    await run('enableSudoMode', servers()[0], 'wrong', 'pwsecret');
    expect(text()).toContain('Wrong sudo password');
    expect(open(id)!.sudoMode).toBe(true);
  });

  it('stays off after two wrong passwords; the connection stays open', async () => {
    await run('enableSudoMode', servers()[0], 'wrong', 'wrong again', 'pwsecret');
    expect(open(id)!.sudoMode).toBe(false);
    expect(panel.asked).toHaveLength(2);
    expect(text()).toContain('Sudo Mode is still off');
    expect((await open(id)!.exec('echo alive')).trim()).toBe('alive');
  });
});

it('connects without asking for the password after the port is corrected (C8)', async () => {
  setupPanel({ hosts: [account(1, 'testuser')], ...saved(`${HOST}:1:testuser`, 'testpass') });
  await run('editHost', servers()[0], 'SSH', '<enter>', '<enter>', '2201', '<enter>', undefined);
  await run('connect', servers()[0]);

  expect(panel.asked).toEqual([]);
  expect((await open(`${HOST}:2201:testuser`)!.exec('whoami')).trim()).toBe('testuser');
});

it('removing a connected account closes the connection and forgets the password (C6, C13)', async () => {
  const id = `${HOST}:2201:testuser`;
  setupPanel({ hosts: [account(2201, 'testuser')], ...saved(id, 'testpass') });
  await run('connect', servers()[0]);
  expect(open(id)).toBeDefined();

  await run('removeHost', servers()[0], 'Remove');
  expect(open(id)).toBeUndefined();
  expect(panel.secrets.size).toBe(0);
  expect(panel.user.hosts).toEqual([]);
});

it('adds an FTP account to an FTP server and lists files with it (C2)', async () => {
  setupPanel();
  await run('addHost', undefined, 'FTP / FTPS', 'Files', HOST, '2207', 'Plain FTP');
  await run('addCredential', servers()[0], 'testuser', 'testpass');
  const id = `${HOST}:2207:testuser`;
  await run('connectWithCredential', accounts()[0]);

  expect(panel.asked).toEqual([]); // the saved password is used
  const connection = open(id)!;
  expect(connection.capabilities.type).toBe('ftp');
  expect(Array.isArray(await connection.listFiles('/'))).toBe(true);
});

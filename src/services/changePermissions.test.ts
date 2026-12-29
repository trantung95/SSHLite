import * as vscode from 'vscode';
import { createMockQuickPick } from '../__mocks__/vscode';
import { modeText } from '../utils/fileMode';
import { changePermissions, problemsOf } from './changePermissions';

const window = vscode.window as any;
let modes: Map<string, number>;
let server: any;
/** Labels ticked when the list opened, and its title and hint. */
let shown: { ticked: string[]; title: string; hint: string; described: Record<string, string | undefined> };

beforeEach(() => {
  jest.clearAllMocks();
  window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  window.showErrorMessage.mockReset().mockResolvedValue(undefined);
  window.showQuickPick.mockReset().mockResolvedValue(undefined);
  modes = new Map();
  server = {
    id: 'box', host: { name: 'Box' }, capabilities: { type: 'ssh', supportsExec: true }, sudoMode: false,
    getMode: async (p: string) => modes.get(p),
    setMode: async (p: string, mode: number) => { modes.set(p, mode); },
    execWithExitCode: jest.fn(async () => ({ code: 0, stdout: 'SSHLITE_JOB_DONE\n', stderr: '' })),
  };
});

const target = (path: string, mode: number, isDirectory = false) => {
  modes.set(path, mode);
  return { connection: server, file: { name: path.split('/').pop()!, path, isDirectory, size: 0, modifiedTime: 0, connectionId: 'box', owner: 'joe' } };
};

/** Answer the list: get the ticked labels, return those to accept, or undefined for Escape. */
function answer(change: (ticked: string[]) => string[] | undefined): void {
  window.createQuickPick.mockImplementationOnce(() => {
    const pick = createMockQuickPick();
    pick.show = () => {
      const ticked = pick.selectedItems.map((i: any) => i.label);
      shown = {
        ticked, title: pick.title, hint: pick.placeholder,
        described: Object.fromEntries(pick.items.map((i: any) => [i.label, i.description])),
      };
      const labels = change(ticked);
      if (!labels) { pick._hide(); return; }
      pick.selectedItems = pick.items.filter((i: any) => labels.includes(i.label));
      pick._accept();
    };
    return pick;
  });
}

it('shows the present permissions ticked, with the number, and sets the new ones', async () => {
  const file = target('/srv/run.sh', 0o4644);
  answer((ticked) => [...ticked, 'Owner: run']);
  expect(await changePermissions([file])).toEqual({ folders: ['/srv'], inside: [] });
  expect(shown.ticked).toEqual(['Owner: read', 'Owner: write', 'Group: read', 'Others: read', 'Set user']);
  expect(shown.title).toBe('Permissions of "run.sh": 4644 (rwSr--r--)');
  expect(modeText(modes.get('/srv/run.sh')!)).toBe('rwsr--r--');
  expect(window.setStatusBarMessage).toHaveBeenCalledWith('$(check) Permissions of "run.sh": 4744 (rwsr--r--)', 5000);
});

it('Escape changes nothing', async () => {
  const folder = target('/srv/www', 0o755, true);
  answer(() => undefined);
  await changePermissions([folder]);
  answer(() => []);
  await changePermissions([folder]); // Escape at "this folder only"
  expect(modes.get('/srv/www')).toBe(0o755);
});

it('says when the selection has different permissions, and asks before special ones get lost', async () => {
  const rows = [target('/srv/a', 0o644), target('/srv/b', 0o4755)];
  answer((ticked) => ticked);
  await changePermissions(rows);
  expect(shown.hint).toBe('They have different permissions now: 644, 4755. All of them get what is ticked');
  expect(shown.described['Set user']).toContain('now on 1 of 2');
  expect(window.showWarningMessage).toHaveBeenCalledWith('1 item will lose set user, set group or sticky.',
    expect.objectContaining({ modal: true, detail: 'b: 4755 (rwsr-xr-x)' }), 'Remove Them');
  expect([...modes.values()]).toEqual([0o644, 0o4755]);

  window.showWarningMessage.mockResolvedValue('Remove Them');
  answer((ticked) => ticked);
  await changePermissions(rows);
  expect([...modes.values()]).toEqual([0o644, 0o644]);
});

it('names each item that could not be changed, and changes the others', async () => {
  const rows = [target('/srv/a', 0o600), target('/srv/theirs', 0o600), target('/srv/c', 0o600)];
  const set = server.setMode;
  server.setMode = async (p: string, mode: number) => { if (p.endsWith('theirs')) { throw new Error('Permission denied'); } await set(p, mode); };
  answer((ticked) => [...ticked, 'Group: read']);
  await changePermissions(rows);
  expect([...modes.values()]).toEqual([0o640, 0o600, 0o640]);
  expect(window.showErrorMessage).toHaveBeenCalledWith('Could not change the permissions of theirs: Permission denied');
});

it('says when the server dropped set group without an error', async () => {
  const file = target('/srv/a', 0o755);
  server.setMode = async (p: string, mode: number) => { modes.set(p, mode & ~0o2000); };
  answer((ticked) => [...ticked, 'Set group']);
  await changePermissions([file]);
  expect(window.showErrorMessage).toHaveBeenCalledWith(
    'Could not change the permissions of a: the server shows 755 (rwxr-xr-x), not 2755 (rwxr-sr-x)');
});

it('says that an FTP server may hide set group, unless it shows one', async () => {
  server.capabilities = { type: 'ftp', supportsExec: false };
  const hint = '. The server may not show "Set group": it is removed unless you tick it';
  answer((ticked) => ticked);
  await changePermissions([target('/srv/a', 0o755)]);
  expect(shown.hint).toBe(`Now 755 (rwxr-xr-x)${hint}`);
  answer((ticked) => ticked);
  await changePermissions([target('/srv/b', 0o2755)]);
  expect(shown.hint).toBe('Now 2755 (rwxr-sr-x)');
});

it('changes everything in a folder only when asked to', async () => {
  const folder = target('/srv/www', 0o700, true);
  const pick = (label: RegExp) => window.showQuickPick.mockImplementation(async (items: any[]) => items.find((i) => label.test(i.label)));
  pick(/only/);
  answer((ticked) => [...ticked, 'Group: read', 'Group: open']);
  expect((await changePermissions([folder])).inside).toEqual([]);
  expect(modes.get('/srv/www')).toBe(0o750);
  expect(server.execWithExitCode).not.toHaveBeenCalled();

  pick(/everything/);
  answer((ticked) => ticked);
  expect((await changePermissions([folder])).inside).toEqual(['/srv/www']);
  expect(server.execWithExitCode).toHaveBeenCalledTimes(1);
});

it('is refused on a Windows server and for files of two servers', async () => {
  const file = target('/srv/a', 0o644);
  await changePermissions([file, { ...file, connection: { ...server, id: 'other' } }]);
  expect(window.showWarningMessage).toHaveBeenLastCalledWith('Select files and folders of one server to change their permissions.');
  server.isWindowsServer = true;
  await changePermissions([file]);
  expect(window.showWarningMessage).toHaveBeenLastCalledWith('Changing permissions is not available on a Windows server.');
  expect(window.createQuickPick).not.toHaveBeenCalled();
});

it('reads the names from the messages of chmod and find, once each', () => {
  expect(problemsOf([
    "chmod: changing permissions of '/srv/a: b': Operation not permitted",
    'find: ‘/srv/closed’: Permission denied',
    "chmod: changing permissions of '/srv/closed': Operation not permitted",
    'chmod: /srv/line', 'break: Operation not permitted',
  ].join('\n'))).toEqual([
    { name: '/srv/a: b', reason: 'Operation not permitted' },
    { name: '/srv/closed', reason: 'Permission denied' },
    { name: '/srv/line\nbreak', reason: 'Operation not permitted' },
  ]);
  expect(problemsOf('')).toEqual([]);
});

it('names and reasons of the server make no links', async () => {
  const file = target('/srv/[Fix](command:x)', 0o600);
  server.setMode = async () => { throw new Error('[Why](command:y)'); };
  answer((ticked) => [...ticked, 'Group: read']);
  await changePermissions([file]);
  expect(window.showErrorMessage).toHaveBeenCalledWith('Could not change the permissions of [Fix] (command:x): [Why] (command:y)');
  expect(window.withProgress.mock.calls.map(([o]: any[]) => o.title).join()).toContain('[Fix] (command:x)');
  expect(window.withProgress.mock.calls.map(([o]: any[]) => o.title).join()).not.toContain('](');
});

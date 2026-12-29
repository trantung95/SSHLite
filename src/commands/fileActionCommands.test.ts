import * as vscode from 'vscode';
import { createMockConnection, createMockRemoteFile } from '../__mocks__/testHelpers';
import { SearchPanel } from '../webviews/SearchPanel';
import { registerFileActionCommands } from './fileActionCommands';

const window = vscode.window as any;
const commands = new Map<string, (...args: any[]) => Promise<void>>();
let refreshed: string[];
let selected: unknown[];
let server: any;
const row = (path: string, isDirectory = false) =>
  ({ connection: server, file: createMockRemoteFile(path.split('/').pop()!, { path, isDirectory }) });

beforeEach(() => {
  jest.clearAllMocks();
  refreshed = [];
  selected = [];
  window.showErrorMessage.mockReset().mockResolvedValue(undefined);
  window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  window.showInputBox.mockReset().mockImplementation(async (o: any) => o.value);
  server = Object.assign(createMockConnection(), {
    sudoMode: false, exec: async () => 'has-tar\n',
    execWithExitCode: async () => ({ code: 0, stdout: 'SSHLITE_NUMBER 1\nSSHLITE_JOB_DONE\n', stderr: '' }),
  });
  (vscode.commands.registerCommand as jest.Mock).mockImplementation((id, run) => { commands.set(id, run); return { dispose: () => undefined }; });
  registerFileActionCommands({
    tree: { refreshFolder: (_id: string, folder: string) => { refreshed.push(folder); }, refreshBelow: () => undefined } as any,
    selection: () => selected, log: () => undefined,
  });
});

it('from the menu, with several selected, and from the command palette; the folder is read again', async () => {
  await commands.get('sshLite.compress')!(row('/srv/a'), [row('/srv/a'), row('/srv/b')]);
  expect(window.showInputBox.mock.calls[0][0].title).toBe('Compress 2 items');
  selected = [row('/etc/a.tar.gz')];
  await commands.get('sshLite.extractHere')!();
  expect(refreshed).toEqual(['/srv', '/etc']);
});

it.each(['changePermissions', 'followLog', 'compress', 'extractHere'])('%s: a search that connected the server leaves it connected', async (command) => {
  const kept = jest.spyOn(SearchPanel.getInstance(), 'keepConnection');
  await commands.get(`sshLite.${command}`)!(row('/srv/a.tar'));
  expect(kept).toHaveBeenCalledWith(server.id);
});

it('without a file it says what to do', async () => {
  await commands.get('sshLite.changePermissions')!();
  await commands.get('sshLite.changePermissions')!({ connection: server }); // a server row
  expect(window.setStatusBarMessage.mock.calls).toEqual(Array(2).fill(
    ['$(info) Select a file or folder in the SSH Lite explorer to change permissions', 3000]));
  await commands.get('sshLite.followLog')!(row('/var/log', true));
  expect(window.showWarningMessage).toHaveBeenCalledWith('Select a file to follow it, not a folder.');
});

it('a failure is shown, and the next archive is still extracted', async () => {
  const run = server.execWithExitCode;
  server.execWithExitCode = jest.fn().mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'tar: broken' }).mockImplementation(run);
  const rows = [row('/srv/a.tar'), row('/etc/b.tar')];
  await commands.get('sshLite.extractHere')!(rows[0], rows);
  expect(window.showErrorMessage).toHaveBeenCalledWith('Could not extract: a.tar: tar: broken');
  expect(refreshed).toEqual(['/etc']);
});

it('text of the server makes no link in the message', async () => {
  server.execWithExitCode = async () => ({ code: 1, stdout: '', stderr: 'tar: [Fix](command:x)' });
  await commands.get('sshLite.extractHere')!(row('/srv/a.tar'));
  expect(window.showErrorMessage).toHaveBeenCalledWith('Could not extract: a.tar: tar: [Fix] (command:x)');
});

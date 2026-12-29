import * as vscode from 'vscode';
import { createMockConnection, createMockRemoteFile } from '../__mocks__/testHelpers';
import { compress, extractHere, notesOf } from './archives';

const window = vscode.window as any;
let server: any;
let result: { code: number; stdout: string; stderr: string };
const row = (path: string, connection = server) => ({ connection, file: createMockRemoteFile(path.split('/').pop()!, { path }) });

beforeEach(() => {
  jest.clearAllMocks();
  window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  window.showQuickPick.mockReset().mockImplementation(async (items: any[]) => items[0]);
  window.showInputBox.mockReset().mockImplementation(async (o: any) => o.value);
  result = { code: 0, stdout: 'SSHLITE_JOB_DONE\n', stderr: '' };
  server = Object.assign(createMockConnection(), {
    sudoMode: false,
    exec: jest.fn(async () => 'has-tar\nhas-zip\n'),
    execWithExitCode: jest.fn(async () => result),
  });
});

it('asks for the format and the name, and starts nothing after Escape', async () => {
  window.showQuickPick.mockResolvedValueOnce(undefined);
  expect(await compress([row('/srv/www')])).toBeUndefined();
  window.showInputBox.mockResolvedValueOnce(undefined);
  expect(await compress([row('/srv/a'), row('/srv/b')])).toBeUndefined();
  expect(window.showInputBox.mock.calls[0][0]).toMatchObject({ title: 'Compress 2 items', value: 'srv.tar.gz', valueSelection: [0, 3] });
  expect(server.execWithExitCode).not.toHaveBeenCalled();

  expect(await compress([row('/srv/www')])).toBe('/srv');
  expect(window.setStatusBarMessage).toHaveBeenCalledWith('$(check) Compressed to "www.tar.gz"', 5000);
});

it('says why .zip is not in the list', async () => {
  server.exec.mockResolvedValue('has-tar\n');
  await compress([row('/srv/www')]);
  expect(window.showQuickPick).not.toHaveBeenCalled();
  expect(window.showInputBox.mock.calls[0][0].prompt).toBe('Name of the new archive in /srv (.zip needs the program "zip", which is not on this server)');
  server.exec.mockResolvedValue('');
  await expect(compress([row('/srv/www')])).rejects.toThrow('this needs the program "tar" or "zip"');
});

it('checks the typed name and adds the ending', async () => {
  await compress([row('/srv/www')]);
  const { validateInput } = window.showInputBox.mock.calls[0][0];
  expect(['', ' ', '.tar.gz', 'a/b', 'é'.repeat(130), 'ok', 'ok.tar.gz'].map((v) => validateInput(v))).toEqual(
    ['Enter a name', 'Enter a name', 'Enter a name', 'A name cannot contain /', 'The name is too long', undefined, undefined]);
  window.showInputBox.mockResolvedValue('backup');
  await compress([row('/srv/www')]);
  expect(window.setStatusBarMessage).toHaveBeenLastCalledWith('$(check) Compressed to "backup.tar.gz"', 5000);
});

it('refuses items of different folders, Windows servers and files that are no archives', async () => {
  await compress([row('/srv/a'), row('/etc/b')]);
  expect(window.showWarningMessage).toHaveBeenLastCalledWith('Select files and folders of one folder to compress them together.');
  await extractHere(row('/srv/a.txt'));
  expect(window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringMatching(/^"a.txt" is not an archive/));
  server.isWindowsServer = true;
  await extractHere(row('/srv/a.zip'));
  expect(window.showWarningMessage).toHaveBeenLastCalledWith('Extracting is not available on a Windows server.');
  await compress([row('/srv/a')]);
  expect(window.showWarningMessage).toHaveBeenLastCalledWith('Compressing is not available on a Windows server.');
  expect(server.execWithExitCode).not.toHaveBeenCalled();
});

it.each([
  ['SSHLITE_MISSING xz\n', 'a.tar.xz: this needs the program "xz", which is not on '],
  ["mkdir: cannot create directory '/srv/.sshlite-12': Permission denied\n", 'a.tar.xz: nothing can be created in /srv: Permission denied'],
  ['tar: 1\ntar: 2\ntar: 3\ntar: 4\ntar: Exiting with failure status due to previous errors\n', 'a.tar.xz: tar: 1; tar: 2; tar: 3 and 1 more messages'],
  ['', 'a.tar.xz: the command did not finish'],
])('a failure is told: %j', async (stderr, message) => {
  result = { code: 1, stdout: '', stderr };
  await expect(extractHere(row('/srv/a.tar.xz'))).rejects.toThrow(message);
});

it('names the new folder, and what the server reported', async () => {
  result = { code: 0, stdout: 'SSHLITE_NUMBER 3\nSSHLITE_JOB_DONE\n', stderr: "tar: Removing leading `/' from member names\n" };
  expect(await extractHere(row('/srv/a.tar'))).toBe('/srv');
  expect(window.showWarningMessage).toHaveBeenCalledWith("Extracted to \"a (3)\". The server reported: tar: Removing leading `/' from member names");
});

it('leaves out messages that say nothing about the files', () => {
  expect(notesOf([
    "tar: Ignoring unknown extended header keyword 'LIBARCHIVE.xattr.com.apple.quarantine'",
    "tar: a: time stamp 2030-01-01 00:00:00 is 99999.5 s in the future",
    'tar: a: Cannot open: Permission denied', 'tar: a: Cannot open: Permission denied', '',
  ].join('\n'))).toEqual(['tar: a: Cannot open: Permission denied']);
});

it('names what was left out', () => {
  expect(notesOf('SSHLITE_LEFT_OUT x/a pipe\nSSHLITE_LEFT_OUT ./-p\n')).toEqual(
    ['left out "a pipe": it is a device, pipe or socket', 'left out "-p": it is a device, pipe or socket']);
});

it('names and messages of the server make no links', async () => {
  const name = '[Fix](command:x)';
  result = { code: 0, stdout: 'SSHLITE_JOB_DONE\n', stderr: `tar: ${name}\n` };
  await extractHere(row(`/srv/${name}.tar`));
  await extractHere(row(`/srv/${name}`));
  await compress([row(`/srv/${name}`)]);
  const shown = [...window.showWarningMessage.mock.calls.map(([text]: [string]) => text), ...window.withProgress.mock.calls.map(([o]: any[]) => o.title)];
  expect(shown.filter((text) => text.includes('[Fix] (command:x)'))).toHaveLength(5);
  expect(shown.join('\n')).not.toContain('](');
});

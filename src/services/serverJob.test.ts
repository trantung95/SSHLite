import * as vscode from 'vscode';
import { createMockConnection } from '../__mocks__/testHelpers';
import { runServerJob } from './serverJob';

let server: any;
let source: vscode.CancellationTokenSource;

beforeEach(() => {
  source = new vscode.CancellationTokenSource();
  server = Object.assign(createMockConnection(), { execWithExitCode: jest.fn(async () => ({ code: 0, stdout: 'x\nSSHLITE_JOB_DONE\n', stderr: ' note\n' })) });
});
afterEach(() => jest.useRealTimers());

it('is done only when the script says so', async () => {
  expect(await runServerJob(server, ':', [], source.token)).toEqual({ done: true, cancelled: false, stdout: 'x\n', stderr: 'note' });
  server.execWithExitCode.mockResolvedValue({ code: 0, stdout: '', stderr: '' }); // the login shell ended early
  expect((await runServerJob(server, ':', [], source.token)).done).toBe(false);
});

it('starts nothing when it was cancelled before', async () => {
  source.cancel();
  expect(await runServerJob(server, ':', [], source.token)).toMatchObject({ done: false, cancelled: true });
  expect(server.execWithExitCode).not.toHaveBeenCalled();
});

it('Cancel waits until the server has stopped; work that was finished already counts as done', async () => {
  const until = (answer: object) => (_command: string, stop: AbortSignal) =>
    new Promise((resolve) => stop.addEventListener('abort', () => resolve(answer)));
  server.execWithExitCode.mockImplementationOnce(until({ code: 143, stdout: '', stderr: '' }));
  const stopped = runServerJob(server, ':', [], source.token);
  source.cancel();
  expect(await stopped).toMatchObject({ done: false, cancelled: true });

  source = new vscode.CancellationTokenSource();
  server.execWithExitCode.mockImplementationOnce(until({ code: 0, stdout: 'SSHLITE_JOB_DONE\n', stderr: '' }));
  const finished = runServerJob(server, ':', [], source.token);
  source.cancel();
  expect(await finished).toMatchObject({ done: true, cancelled: false });
});

it('says when the server does not confirm the end', async () => {
  jest.useFakeTimers();
  server.execWithExitCode.mockReturnValue(new Promise(() => undefined));
  const job = runServerJob(server, ':', [], source.token);
  source.cancel();
  const failed = expect(job).rejects.toThrow('did not confirm that it stopped. It may still be working');
  await jest.advanceTimersByTimeAsync(15_000);
  await failed;
});

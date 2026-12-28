import * as vscode from 'vscode';

/** Ends when the question before it was answered or closed. */
let previous: Promise<unknown> = Promise.resolve();

/**
 * Ask login questions one after the other. VS Code shows one input box at a time: opening a
 * second one closes the first, which looks exactly like the user pressing Escape. A question
 * whose token was cancelled while it waited is never shown.
 */
export function askInTurn<T>(ask: () => Thenable<T>, token?: vscode.CancellationToken): Promise<T | undefined> {
  const answer = previous.then(() => (token?.isCancellationRequested ? undefined : ask()));
  previous = answer.catch(() => undefined);
  return answer;
}

/** An input box for a login. Cancelling the token closes it. */
export function askLoginInput(options: vscode.InputBoxOptions, token?: vscode.CancellationToken): Promise<string | undefined> {
  return askInTurn(() => (token ? vscode.window.showInputBox(options, token) : vscode.window.showInputBox(options)), token);
}

import * as vscode from 'vscode';

/**
 * Address of a file or folder row in the tree. Marks for rows are looked up by its text, and
 * VS Code encodes that text, so always compare `remoteItemUri(...).toString()`.
 */
export function remoteItemUri(connectionId: string, remotePath: string): vscode.Uri {
  return vscode.Uri.parse(`ssh://${connectionId}${remotePath}`);
}

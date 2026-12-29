/** Files and folders dropped on the tree from outside of it. */
import * as vscode from 'vscode';
import type { UploadItem } from './localUpload';

const URI_LIST = 'text/uri-list';

/** `files` stands for any file, whatever its own type is. */
export const UPLOAD_MIME_TYPES = [URI_LIST, 'files'];

const nameOf = (uri: vscode.Uri): string => uri.path.replace(/\/+$/, '').split('/').pop() || uri.toString();

function parseUriList(text: string): vscode.Uri[] {
  return text.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#')).map((line) => vscode.Uri.parse(line.trim()));
}

/** What can be uploaded, and the names of what is not on this computer. */
export async function readDroppedItems(
  dataTransfer: vscode.DataTransfer
): Promise<{ items: UploadItem[]; refused: string[] }> {
  const uris = new Map<string, vscode.Uri>();
  const inMemory: UploadItem[] = [];
  const list = dataTransfer.get(URI_LIST);
  for (const uri of list ? parseUriList(await list.asString()) : []) {
    uris.set(uri.toString(), uri);
  }
  const files: vscode.DataTransferFile[] = [];
  dataTransfer.forEach((item) => {
    const file = item.asFile();
    if (file) { files.push(file); }
  });
  for (const file of files) {
    if (file.uri) {
      uris.set(file.uri.toString(), file.uri);
    } else {
      inMemory.push({ name: file.name, content: Buffer.from(await file.data()) });
    }
  }
  const all = [...uris.values()];
  return {
    items: [...all.filter((uri) => uri.scheme === 'file').map((uri) => ({ uri })), ...inMemory],
    refused: all.filter((uri) => uri.scheme !== 'file').map(nameOf),
  };
}

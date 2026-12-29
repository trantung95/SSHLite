/** What the user picked or dropped, read from this computer: every file and folder with its place in the upload. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { UploadSource } from '../connection/sftpUpload';

/** One picked or dropped item: a file or folder on disk, or a file that exists only in memory. */
export type UploadItem = { uri: vscode.Uri } | { name: string; content: Buffer };

export interface LocalEntry {
  /** Path below the destination folder, with "/". */
  relativePath: string;
  isDirectory: boolean;
  size: number;
  /** For the audit log. */
  localPath: string;
  read: UploadSource;
}

/** Something that is not uploaded, and why. */
export interface UploadProblem {
  name: string;
  reason: string;
}

/** Larger files are read from disk in pieces instead of as a whole. */
const READ_WHOLE_BELOW = 8 * 1024 * 1024;
const PIECE = 1024 * 1024;
const BROKEN_LINK = 'it is a link to something that is missing';

const nothing: UploadSource = async function* () { /* a folder has no content */ };

function readFrom(uri: vscode.Uri, size: number): UploadSource {
  const pieces: UploadSource = async function* () {
    // Only a "file:" address is a path this computer's own file system knows
    if (uri.scheme === 'file' && size >= READ_WHOLE_BELOW) {
      yield* fs.createReadStream(uri.fsPath, { highWaterMark: PIECE });
    } else {
      yield Buffer.from(await vscode.workspace.fs.readFile(uri));
    }
  };
  return async function* () {
    const before = await vscode.workspace.fs.stat(uri);
    let read = 0;
    for await (const piece of pieces()) {
      read += piece.length;
      yield piece;
    }
    const after = await Promise.resolve(vscode.workspace.fs.stat(uri)).catch(() => undefined);
    if (read !== before.size || after?.size !== before.size || after.mtime !== before.mtime) {
      throw new Error('the file on this computer changed while it was read');
    }
  };
}

export async function readLocalItems(
  items: readonly UploadItem[],
  isCancelled: () => boolean = () => false
): Promise<{ entries: LocalEntry[]; problems: UploadProblem[] }> {
  const entries: LocalEntry[] = [];
  const problems: UploadProblem[] = [];
  const type = vscode.FileType;

  /** `above`: the real paths of the folders this one is in, to notice a link that leads back into them. */
  const add = async (uri: vscode.Uri, relativePath: string, known: vscode.FileType | undefined, above: string[]): Promise<void> => {
    if (isCancelled()) { return; }
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      const isLink = ((stat.type ?? 0) | (known ?? 0)) & type.SymbolicLink;
      const kind = (stat.type ?? known ?? type.File) & ~type.SymbolicLink; // both follow links
      if (kind === type.Directory) {
        let real = uri.toString();
        if (uri.scheme === 'file') {
          real = await fs.promises.realpath(uri.fsPath);
        } else if (isLink) {
          problems.push({ name: relativePath, reason: 'it is a link to a folder' });
          return;
        }
        if (above.includes(real)) {
          problems.push({ name: relativePath, reason: 'it is a link to a folder it is in' });
          return;
        }
        const children = await vscode.workspace.fs.readDirectory(uri);
        entries.push({ relativePath, isDirectory: true, size: 0, localPath: uri.fsPath, read: nothing });
        for (const [name, childType] of children) {
          await add(vscode.Uri.joinPath(uri, name), `${relativePath}/${name}`, childType, [...above, real]);
        }
      } else if (kind === type.File) {
        entries.push({ relativePath, isDirectory: false, size: stat.size, localPath: uri.fsPath, read: readFrom(uri, stat.size) });
      } else {
        problems.push({ name: relativePath, reason: isLink ? BROKEN_LINK : 'it is not a file or folder' });
      }
    } catch (error) {
      const missingTarget = (known ?? 0) & type.SymbolicLink && /ENOENT|not ?found/i.test((error as Error).message);
      problems.push({ name: relativePath, reason: missingTarget ? BROKEN_LINK : (error as Error).message });
    }
  };

  for (const item of items) {
    if ('uri' in item) {
      // `path` is always decoded and separated by "/"; fsPath mangles other schemes
      await add(item.uri, path.posix.basename(item.uri.path.replace(/\/+$/, '')), undefined, []);
    } else {
      const content = item.content;
      entries.push({
        relativePath: item.name, isDirectory: false, size: content.length, localPath: item.name,
        read: async function* () { yield content; },
      });
    }
  }
  return { entries, problems };
}

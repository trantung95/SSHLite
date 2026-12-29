/** Lets the mocked vscode.workspace.fs read this computer's files, as the real one does for "file:" addresses. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const { FileType } = vscode;

const typeOf = (stat: fs.Stats): vscode.FileType =>
  stat.isDirectory() ? FileType.Directory : stat.isFile() ? FileType.File : FileType.Unknown;

async function typeAt(file: string): Promise<{ type: vscode.FileType; size: number; mtime: number }> {
  const own = await fs.promises.lstat(file);
  if (!own.isSymbolicLink()) { return { type: typeOf(own), size: own.size, mtime: own.mtimeMs }; }
  const target = await fs.promises.stat(file).catch(() => undefined);
  return { type: FileType.SymbolicLink | (target ? typeOf(target) : FileType.Unknown), size: (target ?? own).size, mtime: (target ?? own).mtimeMs };
}

export function useRealFiles(): void {
  const access = vscode.workspace.fs as unknown as Record<string, jest.Mock>;
  access.stat.mockImplementation(async (uri: vscode.Uri) => typeAt(uri.fsPath));
  access.readFile.mockImplementation(async (uri: vscode.Uri) => fs.promises.readFile(uri.fsPath));
  access.readDirectory.mockImplementation(async (uri: vscode.Uri) => Promise.all(
    (await fs.promises.readdir(uri.fsPath)).map(async (name) => [name, (await typeAt(path.join(uri.fsPath, name))).type])));
}

/** The mocked Uri.file() does not turn the "\\" of a Windows path into "/", as the real one does. */
export const localUri = (file: string): vscode.Uri => vscode.Uri.file(file.split(path.sep).join('/'));

/** A new folder with these files; a name that ends in "/" is an empty folder. Returns its path. */
export function localFolder(files: Record<string, string | Buffer> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sshlite-upload-'));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(name.endsWith('/') ? file : path.dirname(file), { recursive: true });
    if (!name.endsWith('/')) { fs.writeFileSync(file, content); }
  }
  return root;
}

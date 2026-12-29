/** The FTP counterpart of sftpUpload.ts: a temporary file first, the real name when it is complete. */
import * as path from 'path';
import { Readable } from 'stream';
import type { Client, FileInfo } from 'basic-ftp';
import { FTPError } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { NAME_TAKEN, UploadCancelledError, uploadTempName, type UploadOptions, type UploadSource } from './sftpUpload';

/** Runs one step on the control connection, between the steps of others. */
type Step = <T>(label: string, run: (client: Client) => Promise<T>) => Promise<T>;

type Permissions = NonNullable<FileInfo['permissions']>;
const mode = (p: Permissions): string => `${p.user}${p.group}${p.world}`;
const allowsMore = (a: Permissions, b: Permissions): boolean => ((a.user & ~b.user) | (a.group & ~b.group) | (a.world & ~b.world)) !== 0;
/** Without the leading dot: whether a listing shows this file tells whether it can be trusted. */
const tempName = (): string => uploadTempName().slice(1);

/**
 * An error in the stream would close the FTP connection, so the stream just ends early when the
 * upload is cancelled or the local file cannot be read. The caller then removes what arrived.
 */
async function store(step: Step, target: string, source: UploadSource, options: UploadOptions): Promise<void> {
  let stopped: Error | undefined;
  async function* pieces(): AsyncGenerator<Buffer> {
    try {
      for await (const chunk of source()) {
        if (options.isCancelled?.()) {
          stopped = new UploadCancelledError();
          return;
        }
        yield chunk;
        options.onProgress?.(chunk.length);
      }
    } catch (error) {
      stopped = error as Error;
    }
  }
  await step('upload', (client) => client.uploadFrom(Readable.from(pieces(), { objectMode: false }), target));
  if (stopped) { throw stopped; }
  if (options.isCancelled?.()) { throw new UploadCancelledError(); }
}

/** The same content with its first piece read already, so that a file that cannot be read fails here. */
async function firstPieceRead(source: UploadSource): Promise<{ content: UploadSource; close: () => Promise<unknown> }> {
  const pieces = source()[Symbol.asyncIterator]();
  const first = await pieces.next();
  return {
    content: async function* () {
      for (let piece = first; !piece.done; piece = await pieces.next()) { yield piece.value; }
    },
    close: async () => pieces.return?.(),
  };
}

export async function ftpUpload(step: Step, target: string, source: UploadSource, options: UploadOptions): Promise<void> {
  const folder = path.posix.dirname(target);
  const name = path.posix.basename(target);
  const old = options.overwrite
    ? await step('stat', async (client) => (await client.list(folder)).find((f) => f.name === name))
    : undefined;
  if (old?.isDirectory) { throw new FTPError('A folder with this name exists on the server'); }

  const inPlace = async (onProgress = options.onProgress): Promise<void> => {
    const { content, close } = await firstPieceRead(source); // the server empties the file before it takes content
    try {
      await store(step, target, content, { ...options, onProgress, isCancelled: undefined }); // always finished: no half file
    } catch (error) {
      throw new FTPError(`${(error as Error).message}. "${target}" on the server may be incomplete: upload it again`, error as Error);
    } finally {
      await close();
    }
  };
  if (old?.isSymbolicLink) { return inPlace(); } // a rename would replace the link

  const temp = path.posix.join(folder, tempName());
  let modeKept = true;
  /** Whether the server can have refused the name. Once content was sent, it may have refused that: a full disk. */
  let nameRefused = true;
  let otherOwner = false;
  const content: UploadSource = async function* () {
    for await (const chunk of source()) {
      nameRefused = false;
      yield chunk;
    }
  };
  try {
    // The old mode comes first: the content of a private file must not be readable meanwhile
    if (old?.permissions) { modeKept = await createWithMode(step, temp, old.permissions); }
    await store(step, temp, content, options);
    nameRefused = true;
    if (old) {
      otherOwner = await hasOtherOwner(step, temp, old);
      if (!otherOwner) {
        await replace(step, temp, target, options);
        if (!modeKept && old.permissions) { options.onModeNotKept?.(mode(old.permissions)); }
      }
    } else {
      // Many servers replace a file on rename without a word
      if (await exists(step, target, temp)) { throw new FTPError(NAME_TAKEN); }
      await step('rename', (client) => client.rename(temp, target));
    }
  } catch (error) {
    const left = await step('delete', async (client) => {
      try {
        await client.remove(temp);
        return false;
      } catch {
        return (await client.list(folder)).some((f) => f.name === path.posix.basename(temp));
      }
    }).catch(() => true);
    // The folder takes no new files, but the file itself may be writable
    if (old && !left && nameRefused && refusedNewFile(error)) { return inPlace(); }
    if (left) {
      infoLog('ftp-upload', 'temp-left-behind', { temp, error: (error as Error).message });
      throw new FTPError(`${(error as Error).message}. An unfinished file may be left on the server: ${temp}`, error as Error);
    }
    throw error;
  }
  if (!otherOwner) { return; }
  // A rename would take the file away from its owner. The temporary file stays until the content is safe
  await inPlace(() => undefined).catch((error) => {
    throw new FTPError(`${(error as Error).message}. The complete new file is on the server as "${temp}"`, error as Error);
  });
  await step('delete', (client) => client.remove(temp)).catch((error) => {
    infoLog('ftp-upload', 'temp-left-behind', { temp, error: (error as Error).message });
    options.onOldFileLeft?.(temp);
  });
}

/** Whether the listing shows another user or group for the new file. Not every server tells them. */
async function hasOtherOwner(step: Step, temp: string, old: FileInfo): Promise<boolean> {
  if (!old.user && !old.group) { return false; }
  const made = await step('list', async (client) =>
    (await client.list(path.posix.dirname(temp))).find((f) => f.name === path.posix.basename(temp)));
  const other = !!made && (made.user !== old.user || made.group !== old.group);
  if (other) { infoLog('ftp-upload', 'owner-kept', { temp, old: `${old.user} ${old.group}`, made: `${made.user} ${made.group}` }); }
  return other;
}

const refusedNewFile = (error: unknown): boolean => {
  const code = ((error as FTPError).cause as { code?: number } | undefined)?.code;
  return code === 550 || code === 553;
};

/** An empty file with this mode. False when the server cannot set it and the file allows more than that. */
async function createWithMode(step: Step, temp: string, permissions: Permissions): Promise<boolean> {
  await step('create', (client) => client.uploadFrom(Readable.from([]), temp));
  try {
    await step('chmod', (client) => client.send(`SITE CHMOD ${mode(permissions)} ${temp}`));
    return true;
  } catch (error) {
    infoLog('ftp-upload', 'mode-not-kept', { temp, permissions: mode(permissions), error: (error as Error).message });
  }
  const made = await step('list', async (client) =>
    (await client.list(path.posix.dirname(temp))).find((f) => f.name === path.posix.basename(temp)));
  return !!made?.permissions && !allowsMore(made.permissions, permissions);
}

/**
 * SIZE says so when a file is there. It fails for many other reasons than a missing file, so then the
 * listing decides, and only one that shows the temporary file is believed.
 */
async function exists(step: Step, target: string, temp: string): Promise<boolean> {
  const code = await step('size', (client) => client.size(target).then(() => 0, (error) => (error as { code?: number }).code ?? -1));
  if (code === 0) { return true; }
  const folder = path.posix.dirname(target);
  const name = path.posix.basename(target);
  const names = new Set((await step('list', (client) => client.list(folder))).map((f) => f.name));
  if (names.has(name)) { return true; }
  const mayBeHidden = name.startsWith('.') && code !== 550;
  if (mayBeHidden || !names.has(path.posix.basename(temp))) {
    throw new FTPError(`The server does not tell whether "${name}" exists already, so it was not uploaded`);
  }
  return false;
}

async function replace(step: Step, temp: string, target: string, options: UploadOptions): Promise<void> {
  try {
    await step('rename', (client) => client.rename(temp, target));
    return;
  } catch (error) {
    infoLog('ftp-upload', 'replace-in-two-steps', { target, error: (error as Error).message });
  }
  // A server that does not rename onto an existing file
  const old = path.posix.join(path.posix.dirname(target), tempName());
  await step('rename', (client) => client.rename(target, old));
  try {
    await step('rename', (client) => client.rename(temp, target));
  } catch (error) {
    await step('rename', (client) => client.rename(old, target)).catch(() => {
      throw new FTPError(`${(error as Error).message}. The old file is now named "${old}"`, error as Error);
    });
    throw error;
  }
  await step('delete', (client) => client.remove(old)).catch((error) => {
    infoLog('ftp-upload', 'old-file-left', { old, error: (error as Error).message });
    options.onOldFileLeft?.(old);
  });
}

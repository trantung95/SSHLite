/** The FTP counterpart of sftpUpload.ts: a temporary file first, the real name when it is complete. */
import * as path from 'path';
import { Readable } from 'stream';
import type { Client, FileInfo } from 'basic-ftp';
import { FTPError } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { NAME_TAKEN, UploadCancelledError, uploadTempName, type UploadOptions, type UploadSource } from './sftpUpload';

/** Runs one step on the control connection, between the steps of others. */
type Step = <T>(label: string, run: (client: Client) => Promise<T>) => Promise<T>;

const mode = (p: NonNullable<FileInfo['permissions']>): string => `${p.user}${p.group}${p.world}`;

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

export async function ftpUpload(step: Step, target: string, source: UploadSource, options: UploadOptions): Promise<void> {
  const folder = path.posix.dirname(target);
  const name = path.posix.basename(target);
  const old = options.overwrite
    ? await step('stat', async (client) => (await client.list(folder)).find((f) => f.name === name))
    : undefined;
  if (old?.isDirectory) { throw new FTPError('A folder with this name exists on the server'); }

  const inPlace = async (): Promise<void> => {
    try {
      await store(step, target, source, { ...options, isCancelled: undefined }); // always finished: no half file
    } catch (error) {
      throw new FTPError(`${(error as Error).message}. "${target}" on the server may be incomplete: upload it again`, error as Error);
    }
  };
  if (old?.isSymbolicLink) { return inPlace(); } // a rename would replace the link

  const temp = path.posix.join(folder, uploadTempName());
  try {
    await store(step, temp, source, options);
    if (old?.permissions) {
      const permissions = mode(old.permissions);
      await step('chmod', (client) => client.send(`SITE CHMOD ${permissions} ${temp}`)).catch((error) =>
        infoLog('ftp-upload', 'mode-not-kept', { target, permissions, error: (error as Error).message }));
    }
    if (old) {
      await replace(step, temp, target);
    } else {
      // Many servers replace a file on rename without a word
      if (await exists(step, target)) { throw new FTPError(NAME_TAKEN); }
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
    if (old && !left && refusedNewFile(error)) { return inPlace(); }
    if (left) {
      infoLog('ftp-upload', 'temp-left-behind', { temp, error: (error as Error).message });
      throw new FTPError(`${(error as Error).message}. An unfinished file may be left on the server: ${temp}`, error as Error);
    }
    throw error;
  }
}

const refusedNewFile = (error: unknown): boolean => {
  const code = ((error as FTPError).cause as { code?: number } | undefined)?.code;
  return code === 550 || code === 553;
};

/** SIZE answers for files only and in one round trip, but not every server knows it. */
const exists = (step: Step, target: string): Promise<boolean> =>
  step('size', (client) => client.size(target).then(() => true, () => false));

async function replace(step: Step, temp: string, target: string): Promise<void> {
  try {
    await step('rename', (client) => client.rename(temp, target));
    return;
  } catch (error) {
    infoLog('ftp-upload', 'replace-in-two-steps', { target, error: (error as Error).message });
  }
  // A server that does not rename onto an existing file
  const old = path.posix.join(path.posix.dirname(target), uploadTempName());
  await step('rename', (client) => client.rename(target, old));
  try {
    await step('rename', (client) => client.rename(temp, target));
  } catch (error) {
    await step('rename', (client) => client.rename(old, target)).catch(() => {
      throw new FTPError(`${(error as Error).message}. The old file is now named "${old}"`, error as Error);
    });
    throw error;
  }
  await step('delete', (client) => client.remove(old));
}

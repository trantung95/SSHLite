/**
 * sftpUpload() puts one file on a server over SFTP. The content goes to a temporary file next to the real one
 * and gets the real name when it is complete, so a cancelled or failed upload leaves nothing under
 * that name and an existing file is replaced in one step or not at all. sftpSave() writes a file itself.
 */
import * as crypto from 'crypto';
import * as path from 'path';
import type { SFTPWrapper, Stats } from 'ssh2';
import { SFTPError } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { quoteForAnyShell } from '../utils/remoteShell';

/** The content of a local file, in pieces. Called again when a second attempt is needed. */
export type UploadSource = () => AsyncIterable<Buffer>;

export interface UploadOptions {
  /** The user agreed to replace a file of this name. Without it, an existing file is an error. */
  overwrite: boolean;
  isCancelled?: () => boolean;
  /** Bytes sent since the last call. */
  onProgress?: (bytes: number) => void;
  /** The file was replaced, but the server could not give it the old mode (octal) and it allows more now. */
  onModeNotKept?: (oldMode: string) => void;
  /** Write over an existing file itself: a new one would lose its access control list or its hard links. */
  inPlace?: boolean;
  /** The file was replaced, but its old version, or a second copy of the new one, could not be deleted and is still there under this name. */
  onOldFileLeft?: (remotePath: string) => void;
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled');
    this.name = 'UploadCancelledError';
  }
}

export const uploadTempName = (): string => `.sshlite-upload-${crypto.randomBytes(6).toString('hex')}`;
export const NAME_TAKEN = 'A file or folder with this name already exists on the server';

const STALLED_MS = 60_000;
/** One request each, so that STALLED_MS is not for more. OpenSSH takes no more than this at once. */
const SLICE = 255 * 1024;
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const SFTP_FAILURE = 4;

/** Nothing more comes from this server: it makes no sense to wait for it to clean up. */
class NoAnswerError extends SFTPError {}
const lost = (): Error => new NoAnswerError('The connection to the server was lost');
const isGone = (error: unknown): boolean => error instanceof NoAnswerError || (error as SFTPError).cause instanceof NoAnswerError;

interface Session {
  closed: boolean;
  /** When the server last answered anything. */
  answered: number;
  /** What to tell the requests under way when the session closes: ssh2 leaves later ones without an answer. */
  waiting: Set<(error: Error) => void>;
}
const sessions = new WeakMap<SFTPWrapper, Session>();

function sessionOf(sftp: SFTPWrapper): Session {
  let session = sessions.get(sftp);
  if (!session) {
    const created: Session = { closed: false, answered: 0, waiting: new Set() };
    session = created;
    sessions.set(sftp, created);
    sftp.once('close', () => {
      created.closed = true;
      created.waiting.forEach((fail) => fail(lost()));
    });
  }
  return session;
}

/**
 * One SFTP request as a promise; a server that stops answering does not hold the upload forever. On a slow
 * line a request may take longer, as long as the server answers the ones before it (of other files too).
 */
function request<T = void>(
  sftp: SFTPWrapper,
  run: (callback: (error?: Error | null, value?: T) => void) => unknown
): Promise<T> {
  const session = sessionOf(sftp);
  if (session.closed) { return Promise.reject(lost()); }
  return new Promise<T>((resolve, reject) => {
    const started = Date.now();
    let timer: NodeJS.Timeout;
    const settle = (action: () => void): void => {
      clearTimeout(timer);
      session.waiting.delete(fail);
      action();
    };
    const fail = (error: Error): void => settle(() => reject(error));
    const wait = (ms: number): void => {
      timer = setTimeout(() => {
        const left = Math.max(started, session.answered) + STALLED_MS - Date.now();
        if (left > 0) { return wait(left); }
        fail(new NoAnswerError('The server did not answer for 60 seconds'));
      }, ms);
    };
    wait(STALLED_MS);
    session.waiting.add(fail);
    try {
      run((error, value) => {
        // How ssh2 ends the requests under way when the session closes
        if (error?.message === 'No response from server') { return fail(lost()); }
        session.answered = Date.now();
        if (error) { fail(error); } else { settle(() => resolve(value as T)); }
      });
    } catch (error) {
      fail(error as Error);
    }
  });
}

const failedWith = (error: unknown, code: number): boolean => (error as { code?: number }).code === code;

function withoutMissing<T>(promise: Promise<T>): Promise<T | undefined> {
  return promise.catch((error) => {
    if (failedWith(error, SFTP_NO_SUCH_FILE)) { return undefined; }
    throw error;
  });
}

async function send(sftp: SFTPWrapper, handle: Buffer, source: UploadSource, options: UploadOptions): Promise<number> {
  let position = 0;
  for await (const piece of source()) {
    for (let from = 0; from < piece.length; from += SLICE) {
      if (options.isCancelled?.()) { throw new UploadCancelledError(); }
      const chunk = piece.subarray(from, from + SLICE);
      await request(sftp, (done) => sftp.write(handle, chunk, 0, chunk.length, position, done)).catch((error) => {
        // The answer to a full disk is only "Failure"
        throw failedWith(error, SFTP_FAILURE) ? new SFTPError('The server could not write the file. Its disk may be full', error) : error;
      });
      position += chunk.length;
      options.onProgress?.(chunk.length);
    }
  }
  if (options.isCancelled?.()) { throw new UploadCancelledError(); }
  return position;
}

const incomplete = (error: unknown, target: string): SFTPError =>
  new SFTPError(`${(error as Error).message}. "${target}" on the server may be incomplete: upload it again`, error as Error);

/** Close or delete after a failure. Only asked for, not waited for, when the server does not answer any more. */
async function cleanUp(error: unknown, action: Promise<unknown>): Promise<void> {
  if (isGone(error)) {
    action.catch(() => undefined);
  } else {
    await action;
  }
}

/**
 * Write over the file itself, for a file of another owner or in a folder that takes no new files.
 * Stopping halfway would leave half a file, so this one is always finished.
 */
async function writeInPlace(sftp: SFTPWrapper, target: string, source: UploadSource, options: UploadOptions): Promise<void> {
  const handle = await request<Buffer>(sftp, (done) => sftp.open(target, 'r+', done));
  const close = (): Promise<void> => request(sftp, (done) => sftp.close(handle, done));
  try {
    const size = await send(sftp, handle, source, { ...options, isCancelled: undefined });
    await request(sftp, (done) => sftp.fsetstat(handle, { size }, done));
  } catch (error) {
    await cleanUp(error, close()).catch(() => undefined);
    throw incomplete(error, target);
  }
  await close();
}

/**
 * Save a file by writing over it, so that it stays the same file for links, for its access list and for a
 * container that has it mounted. The price: a save that is cut leaves half a file, which the error says.
 */
export async function sftpSave(sftp: SFTPWrapper, remotePath: string, content: Buffer, windows = false): Promise<void> {
  const write = async (flags: 'w' | 'r+'): Promise<void> => {
    const handle = await request<Buffer>(sftp, (done) => sftp.open(remotePath, flags, 0o666, done));
    const close = (): Promise<void> => request(sftp, (done) => sftp.close(handle, done));
    let closing = false;
    try {
      await send(sftp, handle, async function* () { yield content; }, { overwrite: true });
      if (flags === 'r+') { // the rest of a longer old version
        await request(sftp, (done) => sftp.fsetstat(handle, { size: content.length }, done));
      }
      closing = true;
      await close();
    } catch (error) {
      if (!closing) { await cleanUp(error, close()).catch(() => undefined); }
      throw new SFTPError(`${(error as Error).message}. "${remotePath}" on the server may be incomplete: save it again`, error as Error);
    }
  };
  try {
    await write('w');
  } catch (error) {
    if (!windows || !/permission denied/i.test((error as Error).message)) { throw error; }
    // Windows refuses to create a file over a hidden or system file, but lets it be written in place
    await write('r+').catch((inPlace) => { throw inPlace.cause ? inPlace : error; });
  }
}

/** Give the complete upload the name of the file it replaces. */
async function replace(sftp: SFTPWrapper, temp: string, target: string, options: UploadOptions): Promise<void> {
  try {
    await request(sftp, (done) => sftp.ext_openssh_rename(temp, target, done));
    return;
  } catch (error) {
    if (isGone(error)) { throw error; }
    infoLog('sftp-upload', 'replace-in-two-steps', { target, error: (error as Error).message });
  }
  // Not an OpenSSH server: the old file keeps another name until the new one is in place
  const old = path.posix.join(path.posix.dirname(target), uploadTempName());
  await request(sftp, (done) => sftp.rename(target, old, done));
  try {
    await request(sftp, (done) => sftp.rename(temp, target, done));
  } catch (error) {
    const renamed = (verb: string): Error => new SFTPError(`${(error as Error).message}. The old file ${verb} "${old}"`, error as Error);
    await cleanUp(error, request(sftp, (done) => sftp.rename(old, target, done))).catch(() => { throw renamed('is now named'); });
    throw isGone(error) ? renamed('may now be named') : error;
  }
  await request(sftp, (done) => sftp.unlink(old, done)).catch((error) => {
    infoLog('sftp-upload', 'old-file-left', { old, error: (error as Error).message });
    options.onOldFileLeft?.(old);
  });
}

export async function sftpUpload(
  sftp: SFTPWrapper,
  remotePath: string,
  source: UploadSource,
  options: UploadOptions,
  /** A Windows server has no owners and modes to keep, and refuses to set them. */
  windows = false
): Promise<void> {
  const old = await withoutMissing(request<Stats>(sftp, (done) => sftp.stat(remotePath, done)));
  if (old && (!options.overwrite || !old.isFile())) {
    throw new SFTPError(old.isDirectory() ? 'A folder with this name exists on the server' : NAME_TAKEN);
  }
  // Through a link, the file it points to is replaced and the link stays
  const target = old ? await request<string>(sftp, (done) => sftp.realpath(remotePath, done)) : remotePath;
  if (old && options.inPlace) { return writeInPlace(sftp, target, source, options); }
  const temp = path.posix.join(path.posix.dirname(target), uploadTempName());

  let handle: Buffer | undefined;
  try {
    handle = await request<Buffer>(sftp, (done) => sftp.open(temp, 'wx', done));
  } catch (error) {
    if (old && failedWith(error, SFTP_PERMISSION_DENIED)) {
      return writeInPlace(sftp, target, source, options);
    }
    throw error;
  }
  const open = handle;
  const removeTemp = async (): Promise<void> => {
    if (handle) {
      await request(sftp, (done) => sftp.close(open, done)).catch(() => undefined);
      handle = undefined;
    }
    await request(sftp, (done) => sftp.unlink(temp, done));
  };

  const failed = async (error: unknown): Promise<never> => {
    // "No such file": it has the name of the real one already
    const left = await cleanUp(error, removeTemp()).then(() => isGone(error), (e) => !failedWith(e, SFTP_NO_SUCH_FILE));
    if (left) {
      infoLog('sftp-upload', 'temp-left-behind', { temp, error: (error as Error).message });
      throw new SFTPError(`${(error as Error).message}. An unfinished file may be left on the server: ${temp}`, error as Error);
    }
    throw error;
  };

  const keep = old && !windows ? old : undefined;
  if (keep) {
    const mine = await takeOver(sftp, open, keep).catch((error) => failed(error));
    if (!mine) {
      await removeTemp().catch((error) => failed(error));
      return writeInPlace(sftp, target, source, options);
    }
  }
  try {
    await send(sftp, open, source, options);
    if (keep) {
      await request(sftp, (done) => sftp.fchmod(open, keep.mode & 0o7777, done)); // writing clears set user / set group
    }
    await request(sftp, (done) => sftp.close(open, done));
    handle = undefined;
    if (old) {
      await replace(sftp, temp, target, options);
    } else {
      await request(sftp, (done) => sftp.rename(temp, target, done)).catch(async (error) => {
        if (isGone(error)) { throw error; }
        const taken = await request<Stats>(sftp, (done) => sftp.lstat(target, done)).then(() => true, () => false);
        throw taken ? new SFTPError(NAME_TAKEN) : error;
      });
    }
  } catch (error) {
    await failed(error);
  }
}

/** Give the new file the owner and mode of the old one, before there is content in it. False: not allowed. */
async function takeOver(sftp: SFTPWrapper, handle: Buffer, old: Stats): Promise<boolean> {
  const mine = await request<Stats>(sftp, (done) => sftp.fstat(handle, done));
  try {
    if (mine.uid !== old.uid || mine.gid !== old.gid) {
      await request(sftp, (done) => sftp.fchown(handle, old.uid, old.gid, done));
    }
    await request(sftp, (done) => sftp.fchmod(handle, old.mode & 0o777, done));
    return true;
  } catch (error) {
    if (isGone(error)) { throw error; }
    infoLog('sftp-upload', 'not-the-owner', { error: (error as Error).message });
    return false;
  }
}

type SudoRunner = {
  sudoExec(command: string, password: string): Promise<string>;
  sudoWriteFile(remotePath: string, content: Buffer, password: string): Promise<void>;
  sudoRename(oldPath: string, newPath: string, password: string): Promise<void>;
};

/** The same as sftpUpload() with the rights of the administrator. The whole content is sent in one piece. */
export async function sudoUpload(
  connection: SudoRunner,
  password: string,
  remotePath: string,
  source: UploadSource,
  options: UploadOptions
): Promise<void> {
  const pieces: Buffer[] = [];
  for await (const chunk of source()) {
    if (options.isCancelled?.()) { throw new UploadCancelledError(); }
    pieces.push(chunk);
  }
  const content = Buffer.concat(pieces);
  if (options.overwrite && options.inPlace) {
    await connection.sudoWriteFile(remotePath, content, password).catch((error) => { throw incomplete(error, remotePath); });
    options.onProgress?.(content.length);
    return;
  }
  const name = uploadTempName();
  // "$(...)" drops line breaks at the end, which can belong to the name. So mark the end, and cut the mark
  const resolved = (file: string): string => `t=$(readlink -f ${file} && echo .) && t=\${t%??}`;
  // For an existing file: a copy with its owner and mode takes the new content. Prints the folder it is in.
  // "set -C" creates the file only if there is nothing with that name, so no planted link is followed.
  const created = path.posix.join(path.posix.dirname(remotePath), name);
  const folder = await connection.sudoExec(
    `f=${quoteForAnyShell(remotePath)}; if [ -d "$f" ]; then echo 'A folder with this name exists on the server' >&2; exit 1; fi; ` +
    `if [ -f "$f" ]; then ${options.overwrite ? '' : `echo '${NAME_TAKEN}' >&2; exit 1; `}` +
    `${resolved('"$f"')} && n="\${t%/*}/${name}" && (umask 077; set -C; : > "$n") || exit 1; ` +
    'cp -p "$t" "$n" || { rm -f "$n"; exit 1; }; printf %s "${t%/*}/"; ' +
    `else (set -C; : > ${quoteForAnyShell(created)}); fi`, password);
  const temp = folder ? `${folder}${name}` : created;
  try {
    await connection.sudoWriteFile(temp, content, password);
    if (options.isCancelled?.()) { throw new UploadCancelledError(); }
    if (folder) {
      await connection.sudoExec(
        `${resolved(quoteForAnyShell(remotePath))} && mv -f ${quoteForAnyShell(temp)} "$t"`, password);
    } else {
      await connection.sudoRename(temp, remotePath, password);
    }
    options.onProgress?.(content.length);
  } catch (error) {
    await connection.sudoExec(`rm -f ${quoteForAnyShell(temp)}`, password).catch(() => {
      throw new SFTPError(`${(error as Error).message}. An unfinished file may be left on the server: ${temp}`, error as Error);
    });
    throw error;
  }
}

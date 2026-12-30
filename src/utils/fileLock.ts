import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { infoLog } from './diagnosticLog';

/** A lock is held for some milliseconds. One that does not change for this long belongs to nobody any more. */
const STALE_AFTER_MS = 30_000;
/** How long the text of a lock counts as known: reading a file is slow with a virus scanner. */
const READ_AGAIN_MS = 25;
// Windows and its Linux subsystem share a name, but not their process numbers
const COMPUTER = `${os.hostname()} ${process.platform}`;

const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * A lock between processes, for a few synchronous file operations: a file that only one of them can create,
 * with the process in it. When that process is gone, the next one takes the lock over.
 */
export class FileLock {
  /** The lock of another process that was found last, and since when it is the same. */
  private seen = { id: '', since: 0, text: '', readAt: -Infinity };
  private takeOver?: FileLock;

  constructor(private readonly file: string) {}

  /**
   * Returns the function that gives the lock back, or undefined when another process still has it after waitMs.
   * Where no files can be created there is no lock: then every process gets it.
   */
  acquire(waitMs: number = 0): (() => void) | undefined {
    const end = performance.now() + waitMs;
    for (;;) {
      const text = `${COMPUTER}\n${process.pid}\n${randomUUID()}`;
      const result = this.create(text);
      if (result === 'mine') {
        const since = Date.now(); // also counts while the computer sleeps
        return () => this.release(text, since);
      }
      if (result === 'impossible') { return () => undefined; }
      if (!this.removeStale()) {
        if (performance.now() >= end) { return undefined; }
        sleep(5);
      }
    }
  }

  private create(text: string): 'mine' | 'taken' | 'impossible' {
    let fd: number;
    try {
      fd = fs.openSync(this.file, 'wx');
    } catch (error) {
      // Windows also refuses the name for a moment after the file was deleted
      return codeOf(error) === 'EEXIST' || this.canCreateFiles() ? 'taken' : 'impossible';
    }
    try {
      fs.writeSync(fd, text);
    } catch (error) {
      fs.closeSync(fd);
      fs.rmSync(this.file, { force: true });
      throw error;
    }
    fs.closeSync(fd);
    return 'mine';
  }

  private canCreateFiles(): boolean {
    const probe = `${this.file}.${randomUUID()}`;
    try {
      fs.closeSync(fs.openSync(probe, 'wx'));
      fs.rmSync(probe, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  private release(text: string, since: number): void {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        // Reading a new file is slow with a virus scanner. Nobody can have taken the lock over this early
        const isMine = Math.abs(Date.now() - since) < STALE_AFTER_MS / 2 || fs.readFileSync(this.file, 'utf8') === text;
        if (isMine) { fs.unlinkSync(this.file); }
        return;
      } catch (error) {
        if (codeOf(error) === 'ENOENT') { return; }
        sleep(10); // a virus scanner has it open
      }
    }
    infoLog('file-lock', 'release-failed', { file: this.file });
  }

  /** Another one for each lock on Windows, also before its text is written. Linux gives a new file the number and the time of a deleted one. */
  private idOf(): string {
    const { ino, mtimeNs } = fs.statSync(this.file, { bigint: true });
    return `${ino} ${mtimeNs}`;
  }

  private isStale(id: string): boolean {
    const now = performance.now();
    if (this.seen.id !== id) { this.seen = { id, since: now, text: '', readAt: -Infinity }; }
    if (!this.seen.text || now - this.seen.readAt >= READ_AGAIN_MS) {
      const text = fs.readFileSync(this.file, 'utf8');
      if (text !== this.seen.text) { this.seen = { id, since: this.seen.text ? now : this.seen.since, text, readAt: now }; }
      this.seen.readAt = now;
    }
    if (now - this.seen.since >= STALE_AFTER_MS) { return true; }
    const [computer, pid] = this.seen.text.split('\n');
    if (computer !== COMPUTER || !Number(pid)) { return false; }
    if (Number(pid) === process.pid) { return true; } // not given back, or of an earlier process with this number
    try {
      process.kill(Number(pid), 0); // only asks whether it is there
      return false;
    } catch (error) {
      return codeOf(error) === 'ESRCH';
    }
  }

  /** Only one process at a time may do this, or the second one would delete the new lock of the first. */
  private removeStale(): boolean {
    try {
      const id = this.idOf();
      if (!this.isStale(id)) { return false; }
      this.takeOver ??= new FileLock(`${this.file}.stale`);
      const done = this.takeOver.acquire();
      if (!done) { return false; }
      try {
        if (this.idOf() !== id || fs.readFileSync(this.file, 'utf8') !== this.seen.text) { return false; }
        fs.unlinkSync(this.file);
      } finally {
        done();
      }
      infoLog('file-lock', 'stale-lock-removed', { file: this.file, text: this.seen.text });
      return true;
    } catch {
      return false; // given back meanwhile, or open in another program: tried again
    }
  }
}

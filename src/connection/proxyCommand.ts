import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import { Duplex } from 'stream';
import type { IHostConfig } from '../types';
import { infoLog } from '../utils/diagnosticLog';
import { routeError } from './routeErrors';

/** How long the program may take to end by itself after the connection was closed. */
const END_GRACE_MS = 1000;
const MAX_ERROR_TEXT = 4096;

/** Only what host names, addresses and user names are made of: nothing a shell gives a meaning to. */
const SAFE_VALUE = /^[\p{L}\p{N}._:@+=,][\p{L}\p{N}._:@+=,-]*$/u;

/** True when a value is part of the name of a program: at the start, after `|`, `;`, `&&` and the like, or after `exec`. */
function choosesProgram(template: string): boolean {
  let word = '';
  let atProgram = true;
  const ends = (): boolean => atProgram && /%[^%]/.test(word.replace(/%%/g, '')) && !/^\w+=/.test(word);
  for (const [part] of template.matchAll(/"[^"]*"|'[^']*'|\s+|[|&;()`]+|[^\s"'|&;()`]+|["']/g)) {
    const separator = /^[|&;()`]/.test(part) || /^\s*[\r\n]\s*$/.test(part);
    if (!separator && part.trim()) {
      word += part;
      continue;
    }
    if (ends()) {
      return true;
    }
    if (word && word !== 'exec' && !/^\w+=/.test(word)) {
      atProgram = false;
    }
    atProgram = atProgram || separator;
    word = '';
  }
  return ends();
}

/** The command with %h, %p, %r, %n and %% filled in for a server. */
export function expandProxyCommand(template: string, server: IHostConfig): string {
  if (choosesProgram(template)) {
    throw routeError(`The proxy command of ${server.name} was not run: a value such as %h in the place of the program would choose which program runs.`, { permanent: true });
  }
  const values: Record<string, string> = {
    h: server.host,
    p: String(server.port),
    r: server.username,
    n: server.sshName ?? (server.source === 'ssh-config' ? server.name : server.host),
  };
  return template.replace(/%(.?)/gs, (text, letter: string) => {
    if (letter === '%') {
      return '%';
    }
    const value = values[letter];
    if (value === undefined) {
      throw routeError(`The proxy command of ${server.name} holds "${text}". SSH Lite knows %h, %p, %r, %n and %%.`, { permanent: true });
    }
    if (!SAFE_VALUE.test(value)) {
      throw routeError(`The proxy command of ${server.name} was not run: "${value}" in place of ${text} could be read as part of the command.`, { permanent: true });
    }
    return value;
  });
}

/** Names a command in logs and in the list of allowed commands: the text itself can hold a password. */
export function proxyCommandHash(template: string): string {
  return crypto.createHash('sha256').update(template).digest('hex');
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL'); // the whole group, see "detached"
  } catch {
    child.kill('SIGKILL');
  }
}

/** The input and output of a running proxy command as one stream. Destroying it ends all its processes. */
class ProxyCommandStream extends Duplex {
  private errorText = '';
  private received = false;
  private ended = false;
  private endTimer: NodeJS.Timeout | undefined;

  constructor(private readonly child: ChildProcess, private readonly server: string) {
    super();
    this.on('error', () => undefined); // it can come before the SSH login listens
    child.stdout!.on('data', (data: Buffer) => {
      this.received = true;
      if (!this.push(data)) {
        child.stdout!.pause();
      }
    });
    child.stderr!.on('data', (data: Buffer) => {
      this.errorText = (this.errorText + data.toString()).slice(-MAX_ERROR_TEXT);
    });
    child.stdin!.on('error', () => undefined); // the program has ended: "close" below says how
    child.on('error', (error) => this.destroy(this.failure(error.message)));
    child.on('close', (code, signal) => {
      this.ended = true;
      clearTimeout(this.endTimer);
      infoLog('proxy-command', 'ended', { server, code, signal });
      if (this.destroyed) {
        return;
      }
      if (code !== 0 || !this.received) {
        this.destroy(this.failure(signal ? `it was stopped (${signal})` : `it ended with code ${code}`));
      } else {
        this.push(null);
      }
    });
  }

  private failure(what: string): Error {
    const lines = this.errorText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-5);
    return routeError(`The proxy command of ${this.server} failed: ${what}${lines.length > 0 ? `. ${lines.join(' ')}` : ''}`);
  }

  _read(): void {
    this.child.stdout!.resume();
  }

  _write(chunk: Buffer, _encoding: string, done: (error?: Error | null) => void): void {
    if (this.child.stdin!.write(chunk)) {
      done();
    } else {
      this.child.stdin!.once('drain', done);
    }
  }

  _final(done: () => void): void {
    this.child.stdin!.end();
    this.endTimer = setTimeout(() => this.destroy(), END_GRACE_MS);
    done();
  }

  _destroy(error: Error | null, done: (error: Error | null) => void): void {
    clearTimeout(this.endTimer);
    if (!this.ended) {
      killTree(this.child);
    }
    done(error);
  }
}

/** Runs the command with the user's shell, as OpenSSH does. */
export function runProxyCommand(command: string, server: IHostConfig): Duplex {
  const windows = process.platform === 'win32';
  infoLog('proxy-command', 'start', { server: server.id });
  const child = windows
    ? spawn(command, { shell: true, windowsHide: true })
    : spawn(process.env.SHELL || '/bin/sh', ['-c', command], { detached: true });
  return new ProxyCommandStream(child, server.name);
}

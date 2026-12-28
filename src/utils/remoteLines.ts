/**
 * The first, last or middle lines of a remote file without head, tail and sed: reads only the
 * parts that are needed. Understands UTF-16 with a byte order mark, common on Windows.
 */

import { TextDecoder } from 'util';

export interface ByteReader {
  size(): Promise<number>;
  /** Up to `length` bytes from `start`; fewer at the end of the file. */
  read(start: number, length: number): Promise<Buffer>;
}

const CHUNK = 256 * 1024;

function encodingOf(start: Buffer): 'utf-16le' | 'utf-16be' | 'utf-8' {
  if (start[0] === 0xff && start[1] === 0xfe) { return 'utf-16le'; }
  if (start[0] === 0xfe && start[1] === 0xff) { return 'utf-16be'; }
  return 'utf-8';
}

/** Lines `first` to `last`, counted from 1. */
export async function readLineRange(file: ByteReader, first: number, last: number): Promise<string> {
  if (last < Math.max(first, 1)) { return ''; }
  const size = await file.size();
  let decoder: TextDecoder | undefined;
  let line = 1;
  const result: string[] = [];
  for (let at = 0; at < size && line <= last;) {
    const chunk = await file.read(at, Math.min(CHUNK, size - at));
    if (chunk.length === 0) { break; } // became shorter meanwhile
    decoder ??= new TextDecoder(encodingOf(chunk));
    at += chunk.length;
    const text = decoder.decode(chunk, { stream: true });
    let from = 0;
    while (from < text.length && line <= last) {
      const end = text.indexOf('\n', from) + 1 || text.length;
      if (line >= first) { result.push(text.slice(from, end)); }
      if (text[end - 1] === '\n') { line++; }
      from = end;
    }
  }
  return result.join('');
}

/** The last `count` lines. */
export async function readLastLines(file: ByteReader, count: number): Promise<string> {
  const size = await file.size();
  if (size === 0) { return ''; }
  const encoding = encodingOf(await file.read(0, 2));
  const unit = encoding === 'utf-8' ? 1 : 2;
  const low = encoding === 'utf-16be' ? 1 : 0;
  const isNewline = (bytes: Buffer, at: number): boolean =>
    bytes[at + low] === 0x0a && (unit === 1 || bytes[at + 1 - low] === 0);

  const chunks: Buffer[] = [];
  let newlines = 0;
  for (let end = size - (size % unit); end > 0;) {
    const start = Math.max(0, end - CHUNK);
    const chunk = await file.read(start, end - start);
    if (chunk.length < end - start) { throw new Error('The file became shorter while it was read'); }
    for (let at = chunk.length - unit; at >= 0; at -= unit) {
      // The newline that ends the last line does not start another one
      if (!isNewline(chunk, at) || start + at + unit === size) { continue; }
      if (++newlines === count) {
        chunks.unshift(chunk.subarray(at + unit));
        return new TextDecoder(encoding).decode(Buffer.concat(chunks));
      }
    }
    chunks.unshift(chunk);
    end = start;
  }
  return new TextDecoder(encoding).decode(Buffer.concat(chunks));
}

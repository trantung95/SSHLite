/** Archives with names no tar or zip program would write: "../x", "/x", and links that point outside. */
import { gzipSync } from 'zlib';

export interface TarEntry {
  name: string;
  content?: string;
  /** Default 0644. */
  mode?: number;
  symlink?: string;
  hardlink?: string;
  fifo?: boolean;
}

export function tarOf(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.content ?? '');
    const header = Buffer.alloc(512);
    const octal = (value: number, at: number, length: number) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', at, 'latin1');
    header.write(entry.name, 0, 100, 'utf8');
    octal(entry.mode ?? 0o644, 100, 8);
    octal(4321, 108, 8);
    octal(4321, 116, 8);
    octal(body.length, 124, 12);
    octal(1_700_000_000, 136, 12);
    header.write(entry.fifo ? '6' : entry.symlink ? '2' : entry.hardlink ? '1' : entry.name.endsWith('/') ? '5' : '0', 156, 'latin1');
    header.write(entry.symlink ?? entry.hardlink ?? '', 157, 100, 'utf8');
    header.write('ustar\u000000', 257, 'latin1');
    header.fill(' ', 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

export const tarGzOf = (entries: TarEntry[]): Buffer => gzipSync(tarOf(entries));

function crc32(data: Buffer): number {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) { crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  }
  return ~crc >>> 0;
}

/** Without compression. `mode` holds the type too, for example 0o120777 for a link. */
export function zipOf(entries: Array<{ name: string; content: string; mode?: number }>): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, content, mode = 0o100644 } of entries) {
    const nameBytes = Buffer.from(name);
    const body = Buffer.from(content);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2); // UTF-8 names
    common.writeUInt16LE(0x5a21, 8);
    common.writeUInt32LE(crc32(body), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(body.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, nameBytes, body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((mode << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, tail, nameBytes]));
    files.push(local);
    offset += local.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, list, end]);
}

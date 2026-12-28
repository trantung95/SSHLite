import { ByteReader, readLastLines, readLineRange } from './remoteLines';

/** A file that hands out at most `step` bytes at a time. */
function fileOf(content: Buffer, step = Infinity): ByteReader & { bytesRead: number } {
  return {
    bytesRead: 0,
    size: async () => content.length,
    async read(start, length) {
      const part = content.subarray(start, start + Math.min(length, step));
      this.bytesRead += part.length;
      return part;
    },
  };
}

describe('remoteLines', () => {
  const text = 'one\ntwo é\r\n\n日本 😀\nlast';

  it.each([
    [1, 2, 'one\ntwo é\r\n'],
    [2, 4, 'two é\r\n\n日本 😀\n'],
    [5, 9, 'last'],
    [6, 9, ''],
    [0, 1, 'one\n'],
    [3, 2, ''],
  ])('reads lines %i to %i, also when characters are split between two reads', async (first, last, expected) => {
    for (const step of [1, 3, Infinity]) {
      await expect(readLineRange(fileOf(Buffer.from(text), step), first, last)).resolves.toBe(expected);
    }
  });

  it.each([
    [1, 'last'],
    [2, '日本 😀\nlast'],
    [3, '\n日本 😀\nlast'],
    [99, text],
  ])('reads the last %i lines', async (count, expected) => {
    await expect(readLastLines(fileOf(Buffer.from(text)), count)).resolves.toBe(expected);
    await expect(readLastLines(fileOf(Buffer.from(text + '\n')), count)).resolves.toBe(expected + '\n');
  });

  it.each(['utf-16le', 'utf-16be'])('understands %s, where the byte of a newline is also part of other characters', async (encoding) => {
    const lines = ['\u0a0a\u0a00x', '\u000a'.replace('\n', 'ਊ'), 'end'];
    const bytes = Buffer.from('\ufeff' + lines.join('\n'), 'utf16le');
    if (encoding === 'utf-16be') { bytes.swap16(); }
    await expect(readLastLines(fileOf(bytes), 2)).resolves.toBe(lines.slice(1).join('\n'));
    await expect(readLineRange(fileOf(bytes, 3), 1, 1)).resolves.toBe(lines[0] + '\n');
  });

  it('finds lines across the borders of the parts it reads, and reads no more than it needs', async () => {
    const lines = Array.from({ length: 200_000 }, (_, i) => `line ${i}`);
    const file = fileOf(Buffer.from(lines.join('\n') + '\n'));
    await expect(readLastLines(file, 100)).resolves.toBe(lines.slice(-100).join('\n') + '\n');
    await expect(readLineRange(file, 1, 100)).resolves.toBe(lines.slice(0, 100).join('\n') + '\n');
    expect(file.bytesRead).toBeLessThan(600 * 1024);
    await expect(readLastLines(file, 150_000)).resolves.toBe(lines.slice(-150_000).join('\n') + '\n');
  });

  it('handles an empty file, and one that became shorter', async () => {
    await expect(readLastLines(fileOf(Buffer.alloc(0)), 3)).resolves.toBe('');
    await expect(readLineRange(fileOf(Buffer.alloc(0)), 1, 3)).resolves.toBe('');
    const shrunk = { ...fileOf(Buffer.from('a\nb')), size: async () => 100 };
    await expect(readLineRange(shrunk, 1, 3)).resolves.toBe('a\nb');
    await expect(readLastLines(shrunk, 3)).rejects.toThrow('became shorter');
  });
});

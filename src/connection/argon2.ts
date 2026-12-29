/**
 * Argon2 (RFC 9106), only as far as PuTTY key files of version 3 need it: version 0x13, no secret,
 * no associated data. Neither Node.js 20-22 nor the runtime of VS Code has it, nor BLAKE2b.
 */

export type Argon2Kind = 'Argon2d' | 'Argon2i' | 'Argon2id';

export interface Argon2Options {
  kind: Argon2Kind;
  /** KiB */
  memory: number;
  passes: number;
  parallelism: number;
  salt: Uint8Array;
  length: number;
}

const MASK = 0xffffffffffffffffn;
const IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

/** BLAKE2b without a key (RFC 7693). Called a few times per key, so plain 64-bit numbers are fast enough. */
export function blake2b(data: Uint8Array, length: number): Buffer {
  const h = [...IV];
  h[0] ^= 0x01010000n ^ BigInt(length);
  const rotate = (x: bigint, n: bigint): bigint => ((x >> n) | (x << (64n - n))) & MASK;
  const blocks = Math.max(1, Math.ceil(data.length / 128));
  const block = Buffer.alloc(128);
  for (let i = 0; i < blocks; i++) {
    const last = i === blocks - 1;
    block.fill(0);
    block.set(data.subarray(i * 128, (i + 1) * 128));
    const m = Array.from({ length: 16 }, (_, w) => block.readBigUInt64LE(w * 8));
    const v = [...h, ...IV];
    v[12] ^= BigInt(last ? data.length : (i + 1) * 128);
    if (last) { v[14] ^= MASK; }
    const mix = (a: number, b: number, c: number, d: number, x: bigint, y: bigint): void => {
      v[a] = (v[a] + v[b] + x) & MASK;
      v[d] = rotate(v[d] ^ v[a], 32n);
      v[c] = (v[c] + v[d]) & MASK;
      v[b] = rotate(v[b] ^ v[c], 24n);
      v[a] = (v[a] + v[b] + y) & MASK;
      v[d] = rotate(v[d] ^ v[a], 16n);
      v[c] = (v[c] + v[d]) & MASK;
      v[b] = rotate(v[b] ^ v[c], 63n);
    };
    for (let round = 0; round < 12; round++) {
      const s = SIGMA[round % 10];
      mix(0, 4, 8, 12, m[s[0]], m[s[1]]);
      mix(1, 5, 9, 13, m[s[2]], m[s[3]]);
      mix(2, 6, 10, 14, m[s[4]], m[s[5]]);
      mix(3, 7, 11, 15, m[s[6]], m[s[7]]);
      mix(0, 5, 10, 15, m[s[8]], m[s[9]]);
      mix(1, 6, 11, 12, m[s[10]], m[s[11]]);
      mix(2, 7, 8, 13, m[s[12]], m[s[13]]);
      mix(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let w = 0; w < 8; w++) { h[w] ^= v[w] ^ v[w + 8]; }
  }
  const out = Buffer.alloc(64);
  h.forEach((word, w) => out.writeBigUInt64LE(word, w * 8));
  return out.subarray(0, length);
}

const le32 = (n: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(n);
  return bytes;
};

/** The hash of any length, H' in the RFC. */
function longHash(data: Uint8Array, length: number): Buffer {
  const input = Buffer.concat([le32(length), data]);
  if (length <= 64) { return blake2b(input, length); }
  const parts: Buffer[] = [];
  let left = length;
  let v = blake2b(input, 64);
  while (left > 64) {
    parts.push(v.subarray(0, 32));
    left -= 32;
    v = blake2b(v, left > 64 ? 64 : left);
  }
  return Buffer.concat([...parts, v]);
}

/** Taken out once: Jest looks global names up far slower than Node.js does. */
const { imul } = Math;

/** A block of 1024 bytes as 32-bit words, the low half of each 64-bit word first. */
const WORDS = 256;

/** The mixing step on four 64-bit words of `v`, given as indexes of their low halves. */
function mix(v: Uint32Array, a: number, b: number, c: number, d: number): void {
  let al = v[a], ah = v[a + 1], bl = v[b], bh = v[b + 1], cl = v[c], ch = v[c + 1], dl = v[d], dh = v[d + 1];
  let x: number;
  for (let half = 0; half < 2; half++) {
    // a += b + 2 * low(a) * low(b)
    let p0 = al & 0xffff, p1 = al >>> 16, q0 = bl & 0xffff, q1 = bl >>> 16;
    let mid = p1 * q0;
    let cross = ((p0 * q0) >>> 16) + (mid & 0xffff) + p0 * q1;
    let hi = p1 * q1 + (mid >>> 16) + (cross >>> 16);
    let lo = imul(al, bl) >>> 0;
    let sum = al + bl + ((lo << 1) >>> 0);
    ah = (ah + bh + ((hi << 1) | (lo >>> 31)) + (sum > 0xffffffff ? (sum > 0x1ffffffff ? 2 : 1) : 0)) >>> 0;
    al = sum >>> 0;
    // d = (d ^ a) turned right by 32, then by 16
    if (half === 0) {
      x = dl ^ al;
      dl = (dh ^ ah) >>> 0;
      dh = x >>> 0;
    } else {
      dl ^= al;
      dh ^= ah;
      x = ((dl >>> 16) | (dh << 16)) >>> 0;
      dh = ((dh >>> 16) | (dl << 16)) >>> 0;
      dl = x;
    }
    // c += d + 2 * low(c) * low(d)
    p0 = cl & 0xffff; p1 = cl >>> 16; q0 = dl & 0xffff; q1 = dl >>> 16;
    mid = p1 * q0;
    cross = ((p0 * q0) >>> 16) + (mid & 0xffff) + p0 * q1;
    hi = p1 * q1 + (mid >>> 16) + (cross >>> 16);
    lo = imul(cl, dl) >>> 0;
    sum = cl + dl + ((lo << 1) >>> 0);
    ch = (ch + dh + ((hi << 1) | (lo >>> 31)) + (sum > 0xffffffff ? (sum > 0x1ffffffff ? 2 : 1) : 0)) >>> 0;
    cl = sum >>> 0;
    // b = (b ^ c) turned right by 24, then by 63
    bl ^= cl;
    bh ^= ch;
    if (half === 0) {
      x = ((bl >>> 24) | (bh << 8)) >>> 0;
      bh = ((bh >>> 24) | (bl << 8)) >>> 0;
    } else {
      x = ((bl << 1) | (bh >>> 31)) >>> 0;
      bh = ((bh << 1) | (bl >>> 31)) >>> 0;
    }
    bl = x;
  }
  v[a] = al; v[a + 1] = ah; v[b] = bl; v[b + 1] = bh; v[c] = cl; v[c + 1] = ch; v[d] = dl; v[d + 1] = dh;
}

/** One round over 16 words, `at` apart as given by their indexes. */
function round(v: Uint32Array, i: readonly number[]): void {
  mix(v, i[0], i[4], i[8], i[12]);
  mix(v, i[1], i[5], i[9], i[13]);
  mix(v, i[2], i[6], i[10], i[14]);
  mix(v, i[3], i[7], i[11], i[15]);
  mix(v, i[0], i[5], i[10], i[15]);
  mix(v, i[1], i[6], i[11], i[12]);
  mix(v, i[2], i[7], i[8], i[13]);
  mix(v, i[3], i[4], i[9], i[14]);
}

const ROWS = Array.from({ length: 8 }, (_, r) => Array.from({ length: 16 }, (_x, w) => (r * 16 + w) * 2));
const COLUMNS = Array.from({ length: 8 }, (_, c) =>
  Array.from({ length: 16 }, (_x, w) => ((w >> 1) * 16 + c * 2 + (w & 1)) * 2));

const mixed = new Uint32Array(WORDS);
const kept = new Uint32Array(WORDS);

/** The compression function: out = P(x ^ y) ^ x ^ y, also ^ out from the second pass on. */
function compress(m: Uint32Array, x: number, y: Uint32Array, yAt: number, out: Uint32Array, outAt: number, onTop: boolean): void {
  for (let i = 0; i < WORDS; i++) {
    const w = m[x + i] ^ y[yAt + i];
    mixed[i] = w;
    kept[i] = onTop ? w ^ out[outAt + i] : w;
  }
  for (const row of ROWS) { round(mixed, row); }
  for (const column of COLUMNS) { round(mixed, column); }
  for (let i = 0; i < WORDS; i++) { out[outAt + i] = mixed[i] ^ kept[i]; }
}

const ZERO = new Uint32Array(WORDS);

export function argon2(password: Uint8Array, o: Argon2Options): Buffer {
  const type = { Argon2d: 0, Argon2i: 1, Argon2id: 2 }[o.kind];
  const { passes, parallelism: lanes } = o;
  const segment = Math.max(2, Math.floor(o.memory / (4 * lanes))); // blocks
  const lane = segment * 4;
  const total = lane * lanes;
  const m = new Uint32Array(total * WORDS);

  const start = blake2b(Buffer.concat([
    le32(lanes), le32(o.length), le32(o.memory), le32(passes), le32(0x13), le32(type),
    le32(password.length), password, le32(o.salt.length), o.salt, le32(0), le32(0),
  ]), 64);
  for (let l = 0; l < lanes; l++) {
    for (let j = 0; j < 2; j++) {
      const block = longHash(Buffer.concat([start, le32(j), le32(l)]), 1024);
      for (let i = 0; i < WORDS; i++) { m[(l * lane + j) * WORDS + i] = block.readUInt32LE(i * 4); }
    }
  }

  const counter = new Uint32Array(WORDS);
  const addresses = new Uint32Array(WORDS);
  for (let pass = 0; pass < passes; pass++) {
    for (let slice = 0; slice < 4; slice++) {
      // Argon2id: the first half of the first pass does not depend on the password
      const independent = type === 1 || (type === 2 && pass === 0 && slice < 2);
      for (let l = 0; l < lanes; l++) {
        if (independent) {
          counter.fill(0);
          [pass, l, slice, total, passes, type].forEach((n, i) => { counter[i * 2] = n; });
        }
        const from = pass === 0 && slice === 0 ? 2 : 0;
        for (let i = from; i < segment; i++) {
          const at = slice * segment + i;
          const here = (l * lane + at) * WORDS;
          const previous = (l * lane + (at === 0 ? lane - 1 : at - 1)) * WORDS;
          let j1: number;
          let j2: number;
          if (independent) {
            if (i === from || i % 128 === 0) {
              counter[12]++;
              compress(ZERO, 0, counter, 0, addresses, 0, false);
              compress(ZERO, 0, addresses.slice(), 0, addresses, 0, false);
            }
            j1 = addresses[(i % 128) * 2];
            j2 = addresses[(i % 128) * 2 + 1];
          } else {
            j1 = m[previous];
            j2 = m[previous + 1];
          }
          const other = pass === 0 && slice === 0 ? l : j2 % lanes;
          // How many blocks can be used, and the first of them
          let area = pass === 0 ? slice * segment : lane - segment;
          area += other === l ? i - 1 : i === 0 ? -1 : 0;
          const first = pass === 0 || slice === 3 ? 0 : (slice + 1) * segment;
          const x = high(j1, j1);
          const back = area - 1 - high(area, x);
          const chosen = (other * lane + ((first + back) % lane)) * WORDS;
          compress(m, previous, m, chosen, m, here, pass > 0);
        }
      }
    }
  }

  const last = new Uint32Array(WORDS);
  for (let l = 0; l < lanes; l++) {
    const at = (l * lane + lane - 1) * WORDS;
    for (let i = 0; i < WORDS; i++) { last[i] ^= m[at + i]; }
  }
  const bytes = Buffer.alloc(1024);
  last.forEach((word, i) => bytes.writeUInt32LE(word, i * 4));
  return longHash(bytes, o.length);
}

/** The upper 32 bits of the product of two 32-bit numbers. */
function high(a: number, b: number): number {
  const mid = (a >>> 16) * (b & 0xffff);
  const cross = (((a & 0xffff) * (b & 0xffff)) >>> 16) + (mid & 0xffff) + (a & 0xffff) * (b >>> 16);
  return (a >>> 16) * (b >>> 16) + (mid >>> 16) + (cross >>> 16);
}

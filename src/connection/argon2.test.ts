import * as crypto from 'crypto';
import { argon2, blake2b } from './argon2';

const sized = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7) & 0xff));

it.each([0, 1, 127, 128, 129, 256, 1000])('BLAKE2b of %i bytes is what OpenSSL computes', (n) => {
  expect(blake2b(sized(n), 64).toString('hex')).toBe(crypto.createHash('blake2b512').update(sized(n)).digest('hex'));
});

// From the test program of the reference implementation (password "password", salt "somesalt", 2 passes).
// Several lanes, and Argon2d: the files of puttygen in puttyKey.test.ts.
it.each([
  ['Argon2id', 65536, '09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7'],
  ['Argon2i', 65536, 'c1628832147d9720c5bd1cfd61367078729f6dfb6f8fea9ff98158e0d7816ed0'],
] as const)('%s with %i KiB gives the known result', (kind, memory, expected) => {
  const hash = argon2(Buffer.from('password'), { kind, memory, passes: 2, parallelism: 1, salt: Buffer.from('somesalt'), length: 32 });
  expect(hash.toString('hex')).toBe(expected);
}, 60000);

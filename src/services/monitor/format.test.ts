import { formatBytes, formatCount, formatDuration, formatPercent, formatRate } from './format';

const KB = 1024;
const MB = KB ** 2;
const GB = KB ** 3;
const TB = KB ** 4;
const PB = KB ** 5;

describe('formatBytes', () => {
  it.each([
    [0, '0 KB'], [100, '<1 KB'], [511, '<1 KB'], [512, '1 KB'], [1000, '1 KB'], [KB, '1 KB'], [640 * KB, '640 KB'],
    [MB, '1 MB'], [1.4 * MB, '1.4 MB'], [9.96 * MB, '10 MB'], [12.4 * MB, '12 MB'], [640 * MB, '640 MB'], [GB, '1 GB'], [1.25 * GB, '1.3 GB'], [2 * TB, '2 TB'], [1.5 * PB, '1.5 PB'],
  ])('%d is %s', (bytes, text) => { expect(formatBytes(bytes)).toBe(text); });

  it.each([
    ['just below the change of the unit', 999.4 * KB, '999 KB'],
    ['what would be 1000', 999.5 * KB, '1 MB'],
    ['what would be 1024', 1023.99 * KB, '1 MB'],
    ['megabytes', 1023.99 * MB, '1 GB'],
    ['gigabytes', 1023.99 * GB, '1 TB'],
    ['terabytes', 1023.99 * TB, '1 PB'],
    ['a decimal below 100', 99.94 * GB, '99.9 GB'],
    ['no "100.0"', 99.96 * GB, '100 GB'],
    ['no decimal above 100', 123.4 * GB, '123 GB'],
    ['there is no larger unit', 5000 * PB, '5000 PB'],
  ])('rounding: %s', (_name, bytes, text) => { expect(formatBytes(bytes)).toBe(text); });

  it('never needs more than three digits below the largest unit', () => {
    for (let bytes = 1; bytes < 999 * PB; bytes *= 1.013) { expect(formatBytes(bytes)).toMatch(/^(<1|\d{1,3}|\d{1,2}\.[1-9]) [KMGTP]B$/); }
  });

  it('a rate', () => { expect(formatRate(2.5 * GB)).toBe('2.5 GB/s'); });
});

it.each([
  [0, '0 seconds'], [0.9, '0 seconds'], [1, '1 second'], [59.99, '59 seconds'],
  [60, '1 minute'], [119, '1 minute'], [120, '2 minutes'], [3599, '59 minutes'],
  [3600, '1 hour'], [86399, '23 hours'], [86400, '1 day'], [2 * 86400 - 1, '1 day'], [43 * 86400 + 5, '43 days'], [4000 * 86400, '4000 days'],
])('%d seconds are %s', (seconds, text) => { expect(formatDuration(seconds)).toBe(text); });

it.each([[4, '4'], [0, '0'], [1.5, '1.5'], [0.25, '0.25'], [0.333333, '0.33'], [1.999, '2'], [0.001, '0']])('the number %d is %s', (value, text) => {
  expect(formatCount(value)).toBe(text);
});

it.each([
  [0, '0%'], [0.0001, '<1%'], [0.99, '<1%'], [1, '1%'], [1.4, '1%'], [49.5, '50%'],
  [98.6, '99%'], [99, '99%'], [99.01, '99%'], [99.999, '99%'], [100, '100%'], [250.4, '250%'],
])('%d percent is %s', (value, text) => { expect(formatPercent(value)).toBe(text); });

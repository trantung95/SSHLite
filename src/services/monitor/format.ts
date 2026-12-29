/** Texts for numbers, shared by the verdict and the page. No VS Code or Node imports. */

const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];

/** 1.2 GB, 640 MB, 1.4 MB, <1 KB. Steps of 1024, as df -h and free -h count. */
export function formatBytes(bytes: number): string {
  if (bytes > 0 && bytes < 512) { return '<1 KB'; }
  let value = bytes / 1024;
  let unit = 0;
  // 999.5 and more would be shown as 1000 or 1024 of a unit
  while (Math.abs(value) >= 999.5 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = Math.abs(value) < (unit > 1 ? 99.95 : unit === 1 ? 9.95 : 0) ? 1 : 0;
  return `${value.toFixed(digits).replace(/\.0$/, '')} ${UNITS[unit]}`;
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 43 days, 6 hours, 4 minutes, 12 seconds: the largest unit only */
export function formatDuration(seconds: number): string {
  const steps: Array<[number, string]> = [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']];
  const [size, name] = steps.find(([s]) => seconds >= s) ?? steps[3];
  const count = Math.floor(seconds / size);
  return `${count} ${name}${count === 1 ? '' : 's'}`;
}

/** 4, 1.5, 0.25 */
export function formatCount(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** Never "100%" for a disk with room left, and never "0%" for something in use */
export function formatPercent(value: number): string {
  if (value > 99 && value < 100) { return '99%'; }
  if (value > 0 && value < 1) { return '<1%'; }
  return `${Math.round(value)}%`;
}

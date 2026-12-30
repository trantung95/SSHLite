/** The audit log with several real processes that write it at the same time, as VS Code windows do. */
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * node worker.js <name> <entries> <log> <start> [die]: "die" ends it in the middle of a write, while it has the lock.
 * Prints how many entries it logged before that (the last line counts), or the longest time in ms that one took and how often one had to wait in memory.
 */
const WORKER = `
const fs = require('fs');
const [name, count, log, start, die] = process.argv.slice(2);
const { AuditService } = require('./audit.js');
const service = AuditService.getInstance();
const kill = () => process.kill(process.pid, 'SIGKILL');
let longest = 0;
let waited = 0;
const entry = (i) => ({ action: 'upload', connectionId: name, hostName: 'h', username: 'u', remotePath: name + '/' + i + '/' + 'x'.repeat(i % 50), success: true });
const write = (i) => {
  const before = performance.now();
  service.log(entry(i));
  longest = Math.max(longest, performance.now() - before);
  if (service.pending.length) { waited++; }
};
const next = (i) => {
  if (i === (die ? 20 : 1) * count) { service.dispose(); console.log(Math.round(longest) + ' ' + waited); return; }
  if (die && i >= count / 2 && !service.pending.length) {
    // Again when the process lives on: a new file is written in another way, which does not end it
    fs.writeSync(1, i + '\\n');
    const real = fs.writeSync;
    if (die === 'before') { fs.writeSync = (fd, data, ...at) => typeof data === 'string' ? real(fd, data, ...at) : kill(); }
    if (die === 'half') { fs.writeSync = (fd, data, offset, length, at) => { if (typeof data === 'string') { return real(fd, data); } real(fd, data, 0, length >> 1, at); kill(); }; }
    if (die === 'after') { fs.ftruncateSync = kill; }
  }
  write(i);
  // Some at once, as an upload of many files does, some with a pause
  if (i % 7) { next(i + 1); } else { setTimeout(() => next(i + 1), i % 3); }
};
while (Date.now() < +start) { /* all at the same moment */ }
next(0);
`;
const VSCODE = `module.exports = {
  window: { createOutputChannel: () => ({ appendLine() {}, clear() {}, show() {}, dispose() {} }) },
  workspace: { getConfiguration: () => ({ get: () => process.argv[4] }) },
};`;

let folder: string;
let log: string;

beforeAll(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-lite-audit-windows-'));
  fs.writeFileSync(path.join(folder, 'worker.js'), WORKER);
  fs.writeFileSync(path.join(folder, 'vscode.js'), VSCODE);
  const options = {
    entryPoints: [path.join(__dirname, 'AuditService.ts')], outfile: path.join(folder, 'audit.js'),
    bundle: true, platform: 'node', format: 'cjs', alias: { vscode: path.join(folder, 'vscode.js') },
  };
  execFileSync(process.execPath, ['-e', `require('esbuild').buildSync(${JSON.stringify(options)})`], { cwd: path.join(__dirname, '../..') });
}, 60_000);
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));
beforeEach(() => { log = path.join(fs.mkdtempSync(path.join(folder, 'log-')), 'audit.json'); });

/** Runs the workers at the same time. Resolves to what each printed; empty for one that was killed. */
const run = (count: number, ways: Array<string | undefined>): Promise<string[]> => {
  const start = Date.now() + 1000;
  return Promise.all(ways.map((die, i) => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [path.join(folder, 'worker.js'), `w${i}`, String(count), log, String(start), ...(die ? [die] : [])]);
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('close', () => resolve(output.trim()));
  })));
};
const files = (): string[] => fs.readdirSync(path.dirname(log)).sort();
const idsIn = (text: string): string[] => [...text.matchAll(/"remotePath": "(w\d+\/\d+)\//g)].map((m) => m[1]);
const all = (worker: number, count: number): string[] => Array.from({ length: count }, (_, i) => `w${worker}/${i}`);

it.each([2, 3, 5])('%d windows, after one that was killed: every entry is there once, in the order of its window', async (windows) => {
  const count = 210;
  const killed = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(`${log}.lock`, `${os.hostname()} ${process.platform}\n${killed}\nx`);
  const printed = await run(count, Array(windows).fill(undefined));
  const ids = idsIn(fs.readFileSync(log, 'utf8'));
  expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toHaveLength(windows * count);
  for (let w = 0; w < windows; w++) { expect(ids.filter((id) => id.startsWith(`w${w}/`))).toEqual(all(w, count)); }
  expect(files()).toEqual(['audit.json']);
  console.warn(`${windows} windows, longest time in ms and entries that waited: ${printed.join(', ')}`);
  for (const line of printed) { expect(parseInt(line, 10)).toBeLessThan(2000); }
}, 60_000);

it.each(['before', 'half', 'after'])('a window that is killed %s writing: the others go on, and nothing older is lost', async (die) => {
  const count = 100;
  const printed = (await run(count, [undefined, die, undefined, die])).map((output) => Number(output.split('\n').pop()));
  // The one that is killed can be the last of all. The next window tidies up behind it, without a wait
  expect(Number((await run(1, [undefined]))[0].split(' ')[0])).toBeLessThan(1000);
  expect(JSON.parse(fs.readFileSync(log, 'utf8')).length).toBeGreaterThan(0);
  // What stops in the middle of an entry is set aside, each time under a new name
  const kept = files().filter((f) => /^audit\.json(\.damaged(-\d+)?)?$/.test(f));
  if (die !== 'half') { expect(kept).toEqual(['audit.json']); }
  if (die === 'half') { expect(kept.length).toBeGreaterThan(1); }
  expect(files()).toEqual(kept);
  const ids = new Set(kept.flatMap((f) => idsIn(fs.readFileSync(path.join(path.dirname(log), f), 'utf8'))));
  const wanted = [...all(0, count), ...all(2, count), ...all(1, printed[1]), ...all(3, printed[3])];
  expect(Math.min(printed[1], printed[3])).toBeGreaterThanOrEqual(count / 2);
  expect(wanted.filter((id) => !ids.has(id))).toEqual([]);
}, 60_000);

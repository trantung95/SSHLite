import { PassThrough } from 'stream';
import { isPortInUse, openOnWindows } from './windowsChannel';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What listens on the server. A refused connection is opened after two seconds and closed at once, as Windows does it. */
function windows(behaviour: Record<string, (answer: any) => void>) {
  const dialled: string[] = [];
  const channels: Record<string, PassThrough> = {};
  const channel = (address: string): PassThrough => (channels[address] = new PassThrough());
  const refused = (address: string) => (answer: any): void => { setTimeout(() => { const c = channel(address); answer(undefined, c); c.end(); }, 1500); };
  const accepted = (address: string, ms = 5) => (answer: any): void => { setTimeout(() => answer(undefined, channel(address)), ms); };
  const open = (host: string) => new Promise<{ error?: any; channel?: any; ms: number }>((resolve) => {
    const started = Date.now();
    openOnWindows((address, answer) => {
      dialled.push(address);
      (behaviour[address] ?? refused(address))(answer);
    }, host, (error, c) => resolve({ error, channel: c, ms: Date.now() - started }));
  });
  return { open, dialled, channels, accepted };
}

it('an address that answers is used at once, and only that one', async () => {
  const w = windows({});
  const s = windows({ '127.0.0.1': w.accepted('127.0.0.1') });
  const { channel, ms } = await s.open('localhost');
  expect(channel).toBe(w.channels['127.0.0.1']);
  expect(ms).toBeLessThan(250);
  await wait(400);
  expect(s.dialled).toEqual(['127.0.0.1']);
});

it('"localhost" also finds a program that listens on ::1 only, without waiting for the first address', async () => {
  const w = windows({});
  const s = windows({ '::1': w.accepted('::1') });
  const { channel, ms } = await s.open('LocalHost');
  expect(channel).toBe(w.channels['::1']);
  expect(ms).toBeLessThan(1200);
  // The first channel comes late and is closed, not left open
  await wait(1500);
  expect(s.channels['127.0.0.1'].destroyed).toBe(true);
  expect(channel.destroyed).toBe(false);
});

it('nobody answers: an error, not a channel that closes', async () => {
  const s = windows({});
  expect((await s.open('localhost')).error).toMatchObject({ message: 'Connection refused', reason: 2 });
  expect(s.dialled).toEqual(['127.0.0.1', '::1']);
  expect((await s.open('10.0.0.9')).error).toMatchObject({ reason: 2 });
  expect(s.dialled.slice(2)).toEqual(['10.0.0.9']);
}, 15_000);

it('an address that is slow but there keeps its data', async () => {
  const slow = new PassThrough();
  const s = windows({ far: (answer) => setTimeout(() => { answer(undefined, slow); slow.write('220 hello'); }, 1100), quiet: (answer) => setTimeout(() => answer(undefined, new PassThrough()), 1100) });
  const { channel } = await s.open('far');
  const seen: string[] = [];
  channel.on('data', (d: Buffer) => seen.push(String(d)));
  slow.write(' more');
  await wait(20);
  expect(seen.join('')).toBe('220 hello more');
  const quiet = (await s.open('quiet')).channel;
  expect(quiet.destroyed).toBe(false);
}, 15_000);

it('errors of the server are passed on as they are', async () => {
  const no = Object.assign(new Error('administratively prohibited'), { reason: 1 });
  const s = windows({ '127.0.0.1': (answer) => answer(no), '::1': (answer) => answer(new Error('second')) });
  expect((await s.open('localhost')).error).toBe(no);
  const ended = windows({ '127.0.0.1': () => { throw new Error('Not connected'); }, '::1': () => { throw new Error('Not connected'); } });
  expect((await ended.open('localhost')).error.message).toBe('Not connected');
});

it.each([
  ['used', true], ['free', false], ['', false],
])('a port of the server is in use only when it says so: "%s"', async (answer, expected) => {
  const connection = { host: { name: 'W' }, execWithExitCode: async () => ({ stdout: answer && `SSHLITE_OUTPUT_START\n${answer}\n`, stderr: '', code: answer ? 0 : 1 }) };
  expect(await isPortInUse(connection as any, 8080)).toBe(expected);
});

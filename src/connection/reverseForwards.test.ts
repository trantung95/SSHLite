import { EventEmitter } from 'events';
import * as net from 'net';
import { PassThrough } from 'stream';
import { window } from '../__mocks__/vscode';
import { ReverseForwards } from './reverseForwards';

/** The part of an ssh2 client that reverse forwarding uses. */
class FakeClient extends EventEmitter {
  refuse = false;
  answerUnforward = true;
  cancelled: number[] = [];
  forwardIn = jest.fn((_addr: string, port: number, cb: (err?: Error) => void) => {
    setImmediate(() => cb(this.refuse ? new Error(`Unable to bind to 127.0.0.1:${port}`) : undefined));
  });
  unforwardIn = jest.fn((_addr: string, port: number, cb: (err?: Error) => void) => {
    this.cancelled.push(port);
    if (this.answerUnforward) setImmediate(() => cb());
  });
  /** A program on the server connects to a forwarded port. */
  dial(destPort: number): { accepted: Promise<PassThrough>; rejected: Promise<void> } {
    let accept!: (channel: PassThrough) => void;
    let reject!: () => void;
    const accepted = new Promise<PassThrough>((r) => (accept = r));
    const rejected = new Promise<void>((r) => (reject = r));
    this.emit('tcp connection', { destIP: '127.0.0.1', destPort }, () => {
      const channel = new PassThrough();
      accept(channel);
      return channel;
    }, () => reject());
    return { accepted, rejected };
  }
}

async function echoNamed(name: string): Promise<{ port: number; server: net.Server }> {
  const server = net.createServer((s) => {
    s.on('error', () => undefined);
    s.end(name);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as net.AddressInfo).port };
}

const read = (channel: PassThrough): Promise<string> =>
  new Promise((resolve) => channel.once('data', (d: Buffer) => resolve(d.toString())));

describe('reverse forwards', () => {
  let client: FakeClient;
  let reverse: ReverseForwards;
  let servers: net.Server[] = [];
  beforeEach(() => {
    jest.clearAllMocks();
    client = new FakeClient();
    reverse = new ReverseForwards(client as never, 'conn', 'web');
  });
  afterEach(() => {
    reverse.close();
    servers.forEach((s) => s.close());
    servers = [];
  });

  it('asks the server to listen on its own loopback address only', async () => {
    await reverse.start(9000, 'localhost', 3000);
    expect(client.forwardIn).toHaveBeenCalledWith('127.0.0.1', 9000, expect.any(Function));
    expect(reverse.ports()).toEqual([9000]);
  });

  it('sends each port to its own target', async () => {
    const one = await echoNamed('one');
    const two = await echoNamed('two');
    servers.push(one.server, two.server);
    await reverse.start(9001, '127.0.0.1', one.port);
    await reverse.start(9002, '127.0.0.1', two.port);

    expect(await read(await client.dial(9002).accepted)).toBe('two');
    expect(await read(await client.dial(9001).accepted)).toBe('one');
  });

  it('closes only the connection whose target does not answer, and says so once', async () => {
    const free = await echoNamed('x');
    await new Promise((r) => free.server.close(r));
    await reverse.start(9000, '127.0.0.1', free.port);

    await client.dial(9000).rejected;
    await client.dial(9000).rejected;

    expect(reverse.ports()).toEqual([9000]);
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(String((window.showWarningMessage as jest.Mock).mock.calls[0][0])).toContain(`127.0.0.1:${free.port}`);
  });

  it('the name of a server makes no link in its warnings', async () => {
    client = new FakeClient();
    reverse = new ReverseForwards(client as never, 'conn', '[Fix](command:x)');
    const free = await echoNamed('x');
    await new Promise((r) => free.server.close(r));
    await reverse.start(9000, '127.0.0.1', free.port);
    await client.dial(9000).rejected;
    expect(String((window.showWarningMessage as jest.Mock).mock.calls[0][0])).toContain('[Fix] (command:x):9000');
  });

  it('names the reason when localhost does not answer on any of its addresses', async () => {
    const free = await echoNamed('x');
    await new Promise((r) => free.server.close(r));
    await reverse.start(9000, 'localhost', free.port);

    await client.dial(9000).rejected;

    expect(String((window.showWarningMessage as jest.Mock).mock.calls[0][0])).toContain('ECONNREFUSED');
  });

  it('refuses a connection for a port that is not forwarded', async () => {
    await reverse.start(9000, 'localhost', 3000);
    await client.dial(9999).rejected;
  });

  it('explains a refusal of the server and forgets the port', async () => {
    client.refuse = true;
    await expect(reverse.start(9000, 'localhost', 3000)).rejects.toThrow(
      'The server refused to open port 9000. The port may be in use there, or the server does not allow forwarding (AllowTcpForwarding).'
    );
    await expect(reverse.start(80, 'localhost', 3000)).rejects.toThrow('Ports below 1024 can only be opened by root, except on Windows. The port may be in use there');
    expect(reverse.ports()).toEqual([]);
  });

  it('does not open the same server port twice', async () => {
    const first = reverse.start(9000, 'localhost', 3000);
    await expect(reverse.start(9000, 'localhost', 4000)).rejects.toThrow('Port 9000 is already forwarded');
    await first;
  });

  it('stop asks the server to close the port and destroys the running connections', async () => {
    const one = await echoNamed('one');
    servers.push(one.server);
    await reverse.start(9000, '127.0.0.1', one.port);
    const channel = await client.dial(9000).accepted;

    await reverse.stop(9000);

    expect(client.cancelled).toEqual([9000]);
    expect(reverse.ports()).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(channel.destroyed || channel.writableEnded).toBe(true);
    await client.dial(9000).rejected;
  });

  it('stop does not wait for ever for a server that does not answer', async () => {
    jest.useFakeTimers();
    try {
      const started = reverse.start(9000, 'localhost', 3000);
      await jest.advanceTimersByTimeAsync(1);
      await started;
      client.answerUnforward = false;
      const stopped = reverse.stop(9000);
      await jest.advanceTimersByTimeAsync(10_000);
      await stopped;
      expect(window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('9000'));
    } finally {
      jest.useRealTimers();
    }
  });

  it('start does not wait for ever either, and closes a port that is opened too late', async () => {
    jest.useFakeTimers();
    try {
      let answer!: (err?: Error) => void;
      client.forwardIn.mockImplementationOnce((_addr, _port, cb) => { answer = cb; });
      const started = expect(reverse.start(9000, 'localhost', 3000)).rejects.toThrow('did not answer the request to open port 9000');
      await jest.advanceTimersByTimeAsync(10_000);
      await started;
      expect(reverse.ports()).toEqual([]);
      answer();
      expect(client.cancelled).toEqual([9000]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails a start that the disconnect overtakes', async () => {
    const started = reverse.start(9000, 'localhost', 3000);
    reverse.close();
    await expect(started).rejects.toThrow('Disconnected');
  });
});

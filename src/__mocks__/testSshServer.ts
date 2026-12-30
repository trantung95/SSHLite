/**
 * SSH servers inside the test process, for what a real server cannot be made to do at will.
 * One can lead to another: it forwards to the ports in `leadsTo`.
 */
import * as net from 'net';
import { AuthContext, Connection, Server } from 'ssh2';
import { CredentialService } from '../services/CredentialService';
import { setGlobalState } from '../connection/SSHConnection';
import { newKeyPair } from './testHelpers';
import { clearMockConfig, createMockExtensionContext, resetAllMocks, resetWindowMocks, setMockConfig, window } from './vscode';

export interface TestServerOptions {
  hostKeys?: string[];
  auth?: (ctx: AuthContext) => void;
  /** Where "name:port" leads; anything else is refused with reason 1 (administratively prohibited). */
  leadsTo?: Record<string, number | 'unreachable' | 'silent'>;
  onClient?: (client: Connection) => void;
}

export interface TestServer {
  port: number;
  /** Commands and sessions asked for, and forwards as "to name:port". */
  requests: string[];
  clients: Set<Connection>;
  /** Logins that were accepted. */
  logins: number;
  close(): void;
}

const hostKey = newKeyPair().private;
const running: TestServer[] = [];

export async function startTestServer(o: TestServerOptions = {}): Promise<TestServer> {
  const result: TestServer = { port: 0, requests: [], clients: new Set(), logins: 0, close: () => undefined };
  const server = new Server({ hostKeys: o.hostKeys ?? [hostKey] }, (client) => {
    result.clients.add(client);
    client.on('close', () => result.clients.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => (o.auth ? o.auth(ctx) : ctx.accept()));
    client.on('ready', () => { result.logins++; });
    client.on('session', (accept) => {
      const session = accept();
      result.requests.push('session');
      session.on('exec', (acceptExec, _reject, info) => {
        result.requests.push(info.command);
        const channel = acceptExec();
        channel.exit(0);
        channel.end();
      });
    });
    client.on('tcpip', (accept, reject, info) => {
      result.requests.push(`to ${info.destIP}:${info.destPort}`);
      const target = o.leadsTo?.[`${info.destIP}:${info.destPort}`];
      if (target === 'silent') { return; }
      if (typeof target !== 'number') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const protocol = (client as any)._protocol;
        const { channelOpenFail } = protocol; // ssh2's own reject() gives no text
        protocol.channelOpenFail = (channel: number) => {
          protocol.channelOpenFail = channelOpenFail;
          protocol.channelOpenFail(channel, ...(target ? [2, 'Connection refused'] : [1, 'open failed']));
        };
        reject();
        return;
      }
      const socket = net.connect(target, '127.0.0.1', () => {
        const channel = accept();
        channel.on('error', () => undefined);
        channel.on('close', () => socket.destroy());
        // As OpenSSH: says that no more data comes, and closes only once the client has said so too
        socket.on('close', () => channel.eof());
        channel.on('end', () => channel.close());
        socket.pipe(channel, { end: false }).pipe(socket);
      });
      socket.on('error', () => reject());
    });
    o.onClient?.(client);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  result.port = (server.address() as net.AddressInfo).port;
  result.close = () => {
    result.clients.forEach((c) => c.end());
    server.close();
  };
  running.push(result);
  return result;
}

export function stopTestServers(): void {
  running.splice(0).forEach((s) => s.close());
}

/** Accepts only this password, by the "password" method. */
export const passwordOnly = (password: string) => (ctx: AuthContext): void => {
  if (ctx.method === 'password' && ctx.password === password) {
    ctx.accept();
  } else {
    ctx.reject(['password']);
  }
};

/** Settings, secrets and SSH Lite's stored host keys in memory, all empty; host keys are accepted. */
export function useMemory(): { creds: CredentialService; state: Map<string, any>; secrets: Map<string, string> } {
  resetAllMocks();
  resetWindowMocks();
  clearMockConfig();
  setMockConfig('sshLite.credentialIndex', {});
  setMockConfig('sshLite.connectionTimeout', 5000);
  window.showInformationMessage.mockResolvedValue('Yes, Connect');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = new Map<string, any>();
  const secrets = new Map<string, string>();
  const globalState = {
    get: (key: string, fallback?: unknown) => (state.has(key) ? structuredClone(state.get(key)) : fallback),
    update: async (key: string, value: unknown) => void state.set(key, structuredClone(value)),
    keys: () => [...state.keys()],
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setGlobalState(globalState as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (CredentialService as any)._instance = undefined;
  const creds = CredentialService.getInstance();
  creds.initialize({
    ...createMockExtensionContext(),
    globalState,
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
      onDidChange: () => ({ dispose: () => undefined }),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // The settings mock does not keep what is written to it
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jest.spyOn(creds as any, 'saveCredentialIndex').mockImplementation(async (index: any) => {
    setMockConfig('sshLite.credentialIndex', JSON.parse(JSON.stringify(index)));
  });
  return { creds, state, secrets };
}

/**
 * Drives the real Hosts panel commands: activates the extension against in-memory settings,
 * secrets and a private SSH config file, answers its questions, and reads the tree back.
 * The test file must mock '../services/InstallRegistry' before importing this.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { activate } from '../extension';
import { CredentialService } from '../services/CredentialService';
import { FileService } from '../services/FileService';
import { FolderHistoryService } from '../services/FolderHistoryService';
import { HostService } from '../services/HostService';
import { PortForwardService } from '../services/PortForwardService';

type Settings = Record<string, any>;
const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
/** VS Code hands out read-only settings objects. */
const freeze = (value: any): any => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hosts-panel-'));
export const sshConfigFile = path.join(folder, 'config');

export const panel = {
  user: {} as Settings,
  workspace: {} as Settings,
  secrets: new Map<string, string>(),
  state: new Map<string, unknown>(),
  /** Every message shown, as "error: text", "warning: text", "info: text" or "status: text". */
  messages: [] as string[],
  /** Every question asked. */
  asked: [] as string[],
  answers: [] as Array<string | undefined>,
  failWrites: false,
  clipboard: '',
  provider: undefined as any,
};

export function setupPanel(o: {
  hosts?: unknown[];
  credentials?: Record<string, unknown[]>;
  secrets?: Record<string, string>;
  workspace?: Settings;
  sshConfig?: string;
  settings?: Settings;
} = {}): void {
  Object.assign(panel, {
    user: { hosts: o.hosts, credentialIndex: o.credentials, sshConfigPath: sshConfigFile, ...o.settings },
    workspace: o.workspace ?? {},
    secrets: new Map(Object.entries(o.secrets ?? {})),
    state: new Map(),
    messages: [],
    asked: [],
    answers: [],
    failWrites: false,
    clipboard: '',
  });
  if (o.sshConfig === undefined) {
    fs.rmSync(sshConfigFile, { force: true });
  } else {
    fs.writeFileSync(sshConfigFile, o.sshConfig);
  }
  for (const service of [CredentialService, HostService, ConnectionManager, PortForwardService, FileService, FolderHistoryService]) {
    (service as any)._instance = undefined;
  }

  const changed = new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
  const workspace = vscode.workspace as any;
  workspace.onDidChangeConfiguration = changed.event;
  workspace.getConfiguration = (section?: string) => ({
    get: (key: string, fallback?: unknown) => {
      const value = section === 'sshLite' ? panel.workspace[key] ?? panel.user[key] : undefined;
      return value === undefined ? fallback : freeze(clone(value));
    },
    inspect: (key: string) => ({
      key,
      globalValue: freeze(clone(panel.user[key])),
      workspaceValue: freeze(clone(panel.workspace[key])),
    }),
    has: () => false,
    update: async (key: string, value: unknown) => {
      if (panel.failWrites) {
        throw new Error('Unable to write into user settings');
      }
      panel.user[key] = clone(value);
      changed.fire({ affectsConfiguration: (s: string) => `sshLite.${key}`.startsWith(s) });
    },
  });

  const window = vscode.window as any;
  const next = (question: string): string | undefined => {
    panel.asked.push(question);
    return panel.answers.shift();
  };
  window.showQuickPick = async (items: any[], options?: any) => {
    const answer = next(options?.title ?? options?.placeHolder);
    return answer === undefined ? undefined : (await items).find((i: any) => (i.label ?? i).includes(answer));
  };
  window.showInputBox = async (options?: any) => {
    const answer = next(options?.prompt);
    return answer === '<enter>' ? options?.value ?? '' : answer;
  };
  for (const [name, kind] of [['showErrorMessage', 'error'], ['showWarningMessage', 'warning'], ['showInformationMessage', 'info']]) {
    window[name] = async (message: string, ...rest: unknown[]) => {
      panel.messages.push(`${kind}: ${message}`);
      const buttons = rest.filter((r) => typeof r === 'string');
      if (buttons.length === 0) {
        return undefined;
      }
      return /authenticity|host key|connect to this host/i.test(message) ? buttons[0] : next(message);
    };
  }
  window.setStatusBarMessage = (message: string) => {
    panel.messages.push(`status: ${message}`);
    return { dispose: () => undefined };
  };
  window.withProgress = (_options: unknown, task: any) =>
    task({ report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) });
  (vscode.env.clipboard as any).writeText = async (text: string) => {
    panel.clipboard = text;
  };

  // The start-up timers (the longest runs 2 minutes) must not keep the test process alive
  const { setTimeout: realTimeout, setInterval: realInterval } = globalThis;
  globalThis.setTimeout = ((...args: Parameters<typeof realTimeout>) => realTimeout(...args).unref()) as typeof realTimeout;
  globalThis.setInterval = ((...args: Parameters<typeof realInterval>) => realInterval(...args).unref()) as typeof realInterval;

  window.createTreeView.mockClear();
  activate({
    subscriptions: [],
    extension: { packageJSON: { version: 'test' }, extensionKind: 1 },
    extensionPath: folder,
    extensionUri: vscode.Uri.file(folder),
    globalStorageUri: vscode.Uri.file(path.join(folder, 'storage')),
    globalState: {
      get: (key: string, fallback?: unknown) => (panel.state.has(key) ? clone(panel.state.get(key)) : fallback),
      update: async (key: string, value: unknown) => void panel.state.set(key, clone(value)),
      keys: () => [...panel.state.keys()],
      setKeysForSync: () => undefined,
    },
    workspaceState: { get: (_key: string, fallback?: unknown) => fallback, update: async () => undefined, keys: () => [] },
    secrets: {
      get: async (key: string) => panel.secrets.get(key),
      store: async (key: string, value: string) => void panel.secrets.set(key, value),
      delete: async (key: string) => void panel.secrets.delete(key),
      onDidChange: () => ({ dispose: () => undefined }),
    },
  } as unknown as vscode.ExtensionContext);
  Object.assign(globalThis, { setTimeout: realTimeout, setInterval: realInterval });
  panel.provider = window.createTreeView.mock.calls.find((c: unknown[]) => c[0] === 'sshLite.hosts')[1].treeDataProvider;
}

/** Run a Hosts panel command; `answers` are given to its questions in order, '<enter>' accepts the proposed value. */
export async function run(command: string, item?: unknown, ...answers: Array<string | undefined>): Promise<void> {
  panel.answers = answers;
  panel.asked = [];
  panel.messages = [];
  await vscode.commands.executeCommand(`sshLite.${command}`, item);
}

/** The server rows, with or without the SSH and FTP groups. */
export const servers = (): any[] =>
  panel.provider.getChildren().flatMap((row: any) => (row.protocol ? panel.provider.getChildren(row) : [row]));

/** The account rows of a server, without "Add User...". */
export const accounts = (server: unknown = servers()[0]): any[] => panel.provider.getChildren(server).slice(0, -1);

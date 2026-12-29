/** Groups across the services: the host list, export and import, host edits and removal. */
import * as vscode from 'vscode';
import { HostService } from './HostService';
import { CredentialService } from './CredentialService';
import { ConnectionPortabilityService } from './ConnectionPortabilityService';
import { applyHostEdit, forgetRemovedAccounts } from '../commands/hostAccounts';
import { IHostConfig } from '../types';
import { buildHostId } from '../utils/hostId';
import { SearchPanel } from '../webviews/SearchPanel';

var stored: Record<string, unknown> = {};

function install(): void {
  jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
    () =>
      ({
        get: (key: string, fallback?: unknown) => stored[key] ?? fallback,
        inspect: (key: string) => ({ key, globalValue: stored[key] }),
        update: jest.fn(async (key: string, value: unknown) => { stored[key] = value; }),
      }) as unknown as vscode.WorkspaceConfiguration
  );
}

const record = { name: 'web', host: 'h1', port: 22, username: 'u' };
const config = (more: Partial<IHostConfig> = {}): IHostConfig => {
  const h = { ...record, source: 'saved' as const, ...more };
  return { ...h, id: buildHostId(h) };
};

describe('server groups in the services', () => {
  beforeEach(() => {
    stored = {};
    install();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const service of [HostService, CredentialService, ConnectionPortabilityService] as any[]) {
      service._instance = undefined;
    }
    const memory = new Map<string, unknown>();
    CredentialService.getInstance().initialize({
      secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined },
      globalState: {
        get: (key: string, fallback?: unknown) => memory.get(key) ?? fallback,
        update: async (key: string, value: unknown) => { memory.set(key, value); },
      },
    } as unknown as vscode.ExtensionContext);
  });
  afterEach(() => jest.restoreAllMocks());

  it('fills the group of every account of a server in the host list', () => {
    stored.hosts = [record, { ...record, username: 'admin' }, { ...record, host: 'h2', name: 'db' }];
    stored.hostGroups = { 'h1:22': 'Prod' };
    expect(HostService.getInstance().getAllHosts().map((h) => [h.username, h.group])).toEqual([
      ['u', undefined],
      ['u', 'Prod'],
      ['admin', 'Prod'],
    ]);
  });

  it('a server keeps its number of search workers when its route changes', async () => {
    stored.hosts = [record];
    const from = config();
    const to = config({ proxyJump: 'bastion' });
    const saved = new Map<string, unknown>([['sshLite.serverSearchSettings', { [from.id]: { maxSearchProcesses: 3 } }]]);
    SearchPanel.getInstance().loadSortOrder({
      globalState: {
        get: (key: string, fallback?: unknown) => saved.get(key) ?? fallback,
        update: async (key: string, value: unknown) => { saved.set(key, value); },
      },
    } as unknown as vscode.ExtensionContext);
    await applyHostEdit({ host: to, changes: [{ from, to }] });
    expect(to.id).not.toBe(from.id);
    expect(saved.get('sshLite.serverSearchSettings')).toMatchObject({ [to.id]: { maxSearchProcesses: 3 } });
  });

  it('exports the group and brings it back on another computer', async () => {
    stored.hosts = [record, { ...record, host: 'h2', name: 'files', connectionType: 'ftp', port: 21 }];
    stored.hostGroups = { 'h1:22': 'Prod', 'ftp/h2:21': 'Files' };
    const portability = ConnectionPortabilityService.getInstance();
    const payload = portability.buildExportPayload({ extensionVersion: '1', exportedAt: 'now' });
    expect(payload.hosts.map((h) => h.group).sort()).toEqual(['Files', 'Prod']);

    stored = {};
    await portability.applyImport(portability.parseAndValidate(portability.serialize(payload)), 'merge');
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Prod', 'ftp/h2:21': 'Files' });
    expect((stored.hosts as object[]).every((h) => !('group' in h))).toBe(true);
  });

  it('exports no group field for a server without a group', () => {
    stored.hosts = [record];
    const payload = ConnectionPortabilityService.getInstance().buildExportPayload({ extensionVersion: '1', exportedAt: '' });
    expect('group' in payload.hosts[0]).toBe(false);
  });

  it('keeps the group when the address of a server is edited', async () => {
    stored.hosts = [record];
    stored.hostGroups = { 'h1:22': 'Prod' };
    const to = config({ host: 'new' });
    await applyHostEdit({ changes: [{ from: config(), to }], host: to });
    expect(stored.hostGroups).toEqual({ 'new:22': 'Prod' });
    expect(HostService.getInstance().getAllHosts()[0].group).toBe('Prod');
  });

  it('keeps the group when the route of a server changes', async () => {
    stored.hosts = [record];
    stored.hostGroups = { 'h1:22': 'Prod' };
    const to = config({ proxyJump: 'bastion' });
    // As the record is after the route was written; the edit carries the old and the new id
    stored.hosts = [{ ...record, proxyJump: 'bastion' }];
    await applyHostEdit({ changes: [{ from: config(), to }], host: to });
    expect(Object.keys(stored.hostGroups as object)).toEqual(['via=jump%20bastion/h1:22']);
  });

  it('drops the group entry with the last account of a server', async () => {
    stored.hosts = [record, { ...record, username: 'admin' }];
    stored.hostGroups = { 'h1:22': 'Prod' };
    const service = HostService.getInstance();

    await service.removeHost(config().id);
    await forgetRemovedAccounts([config()]);
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Prod' });

    await service.removeHost(config({ username: 'admin' }).id);
    await forgetRemovedAccounts([config({ username: 'admin' })]);
    expect(stored.hostGroups).toEqual({});
  });
});

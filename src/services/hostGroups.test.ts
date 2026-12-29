import * as vscode from 'vscode';
import {
  groupKey,
  readHostGroups,
  withGroups,
  setHostGroup,
  renameHostGroup,
  removeHostGroup,
  followHostGroups,
  forgetHostGroups,
  importHostGroups,
} from './hostGroups';
import { createMockHostConfig } from '../__mocks__/testHelpers';
import { IHostConfig } from '../types';
import { buildHostId } from '../utils/hostId';

var stored: Record<string, unknown> = {};

function host(more: Partial<IHostConfig> = {}): IHostConfig {
  const h = createMockHostConfig({ host: 'h1', port: 22, username: 'u', ...more });
  return { ...h, id: buildHostId(h) };
}

describe('hostGroups', () => {
  beforeEach(() => {
    stored = {};
    jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
      () =>
        ({
          get: (key: string, fallback?: unknown) => stored[key] ?? fallback,
          inspect: (key: string) => ({ key, globalValue: stored[key] }),
          update: jest.fn(async (key: string, value: unknown) => { stored[key] = value; }),
        }) as unknown as vscode.WorkspaceConfiguration
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('keys a server by address, with SSH, FTP and routed servers apart', () => {
    expect(groupKey(host())).toBe('h1:22');
    expect(groupKey(host({ connectionType: 'ftp' }))).toBe('ftp/h1:22');
    expect(groupKey(host({ proxyJump: 'b' }))).not.toBe(groupKey(host()));
    expect(groupKey({ host: 'h1' })).toBe('h1:22');
    expect(groupKey({ host: 'h1', connectionType: 'ftp' })).toBe('ftp/h1:21');
  });

  it('puts all accounts of a server in the group and nothing else', async () => {
    const a = host({ username: 'a' });
    const b = host({ username: 'b' });
    const other = host({ host: 'h2' });
    await setHostGroup([a], 'Prod');
    expect(withGroups([a, b, other]).map((h) => h.group)).toEqual(['Prod', 'Prod', undefined]);
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Prod' });
  });

  it('takes a server out of its group', async () => {
    await setHostGroup([host(), host({ host: 'h2' })], 'Prod');
    await setHostGroup([host()], undefined);
    expect(stored.hostGroups).toEqual({ 'h2:22': 'Prod' });
  });

  it('ignores values that are not group names', () => {
    stored.hostGroups = { 'h1:22': 5, 'h2:22': '  ', 'h3:22': ' Web ' };
    expect([...readHostGroups()]).toEqual([['h3:22', 'Web']]);
    stored.hostGroups = 'nonsense';
    expect([...readHostGroups()]).toEqual([]);
  });

  it('takes no groups from a workspace when the user has none, and never copies them', async () => {
    const workspace = { 'h1:22': 'From the workspace' };
    jest.spyOn(vscode.workspace, 'getConfiguration').mockImplementation(
      () =>
        ({
          // What VS Code merges: the workspace value shows where the user has none
          get: (key: string, fallback?: unknown) => stored[key] ?? (key === 'hostGroups' ? workspace : fallback),
          inspect: (key: string) => ({ key, globalValue: stored[key], workspaceValue: workspace }),
          update: jest.fn(async (key: string, value: unknown) => { stored[key] = value; }),
        }) as unknown as vscode.WorkspaceConfiguration
    );
    expect([...readHostGroups()]).toEqual([]);
    expect(withGroups([host()])[0].group).toBeUndefined();

    await setHostGroup([host({ host: 'h2' })], 'Mine');
    expect(stored.hostGroups).toEqual({ 'h2:22': 'Mine' });
  });

  it('does not change host objects that have no group', () => {
    const a = host();
    expect(withGroups([a])[0]).toBe(a);
  });

  it('renames and removes a group, keeping other groups', async () => {
    await setHostGroup([host(), host({ host: 'h2' })], 'Prod');
    await setHostGroup([host({ host: 'h3' })], 'Lab');
    await renameHostGroup('Prod', 'Live');
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Live', 'h2:22': 'Live', 'h3:22': 'Lab' });
    await removeHostGroup('Live');
    expect(stored.hostGroups).toEqual({ 'h3:22': 'Lab' });
  });

  it('moves the group with a server whose address changed', async () => {
    await setHostGroup([host()], 'Prod');
    const to = host({ host: 'new' });
    await followHostGroups([{ from: host(), to }], [to]);
    expect(stored.hostGroups).toEqual({ 'new:22': 'Prod' });
  });

  it('keeps the group at the old address while another account is still there', async () => {
    await setHostGroup([host()], 'Prod');
    const moved = host({ username: 'a', port: 2222 });
    await followHostGroups([{ from: host({ username: 'a' }), to: moved }], [moved, host({ username: 'b' })]);
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Prod', 'h1:2222': 'Prod' });
  });

  it('keeps the group the destination already has', async () => {
    await setHostGroup([host()], 'Prod');
    await setHostGroup([host({ host: 'h2' })], 'Lab');
    await followHostGroups([{ from: host(), to: host({ host: 'h2' }) }], [host({ host: 'h2' })]);
    expect(stored.hostGroups).toEqual({ 'h2:22': 'Lab' });
  });

  it('forgets a server only when its last account is gone', async () => {
    await setHostGroup([host()], 'Prod');
    await forgetHostGroups([host({ username: 'a' })], [host({ username: 'b' })]);
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Prod' });
    await forgetHostGroups([host({ username: 'b' })], []);
    expect(stored.hostGroups).toEqual({});
  });

  it('takes the groups of imported connections and keeps the others', async () => {
    await setHostGroup([host(), host({ host: 'h2' })], 'Prod');
    await importHostGroups([
      { host: 'h1', port: 22, group: 'Imported' },
      { host: 'h2', port: 22 },
      { host: 'h3', group: '  ' },
      { host: 'h4', connectionType: 'ftp', group: 'Files' },
    ], []);
    expect(stored.hostGroups).toEqual({ 'h1:22': 'Imported', 'h2:22': 'Prod', 'ftp/h4:21': 'Files' });
  });

  it('writes nothing when nothing changes', async () => {
    await forgetHostGroups([host()], []);
    await importHostGroups([{ host: 'h1' }], []);
    expect(stored.hostGroups).toBeUndefined();
  });

  it('keeps both changes when two are started at once', async () => {
    await Promise.all([setHostGroup([host()], 'A'), setHostGroup([host({ host: 'h2' })], 'B')]);
    expect(stored.hostGroups).toEqual({ 'h1:22': 'A', 'h2:22': 'B' });
  });
});

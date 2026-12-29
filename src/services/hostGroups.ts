/**
 * Server groups. The setting `sshLite.hostGroups` maps a server (all its accounts) to a group
 * name, so it also works for hosts from ~/.ssh/config, which SSH Lite does not store itself.
 */
import * as vscode from 'vscode';
import { IHostConfig } from '../types';
import { buildHostId, buildServerKey, HostIdParts } from '../utils/hostId';
import { infoLog } from '../utils/diagnosticLog';

/** An SSH and an FTP server can share one address. A host name cannot hold a '/'. */
export function groupKey(server: HostIdParts): string {
  const key = buildServerKey({ ...server, port: server.port || undefined });
  return server.connectionType === 'ftp' ? `ftp/${key}` : key;
}

export function readHostGroups(): Map<string, string> {
  const config = vscode.workspace.getConfiguration('sshLite');
  // User settings only: a workspace must not decide which servers a group command runs on
  const setting = config.inspect?.('hostGroups');
  const value: unknown = setting ? setting.globalValue : config.get('hostGroups');
  const groups = new Map<string, string>();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, name] of Object.entries(value)) {
      if (typeof name === 'string' && name.trim()) {
        groups.set(key, name.trim());
      }
    }
  }
  return groups;
}

export function withGroups(hosts: IHostConfig[]): IHostConfig[] {
  const groups = readHostGroups();
  if (groups.size === 0) {
    return hosts;
  }
  return hosts.map((host) => {
    const group = groups.get(groupKey(host));
    return group ? { ...host, group } : host;
  });
}

/** One write at a time: two quick changes must not overwrite each other. */
let queue: Promise<unknown> = Promise.resolve();

function change(reason: string, edit: (groups: Map<string, string>) => void): Promise<void> {
  const done = queue.then(async () => {
    const groups = readHostGroups();
    const before = JSON.stringify([...groups]);
    edit(groups);
    if (JSON.stringify([...groups]) === before) {
      return;
    }
    await vscode.workspace
      .getConfiguration('sshLite')
      .update('hostGroups', Object.fromEntries(groups), vscode.ConfigurationTarget.Global);
    infoLog('host-groups', reason, { servers: groups.size });
  });
  queue = done.catch(() => undefined);
  return done;
}

/** `group` undefined takes the servers out of their group. */
export function setHostGroup(servers: readonly HostIdParts[], group: string | undefined): Promise<void> {
  return change('set', (groups) => {
    for (const key of servers.map(groupKey)) {
      if (group?.trim()) {
        groups.set(key, group.trim());
      } else {
        groups.delete(key);
      }
    }
  });
}

export function renameHostGroup(from: string, to: string): Promise<void> {
  return change('rename', (groups) => {
    for (const [key, name] of groups) {
      if (name === from) {
        groups.set(key, to.trim());
      }
    }
  });
}

export function removeHostGroup(group: string): Promise<void> {
  return change('remove', (groups) => {
    for (const [key, name] of groups) {
      if (name === group) {
        groups.delete(key);
      }
    }
  });
}

/** After a host edit: the group goes with the server. `listed` are the hosts after the edit. */
export function followHostGroups(
  changes: ReadonlyArray<{ from: HostIdParts; to: HostIdParts }>,
  listed: readonly HostIdParts[]
): Promise<void> {
  return change('follow', (groups) => {
    const moved = changes
      .map(({ from, to }) => ({ from: groupKey(from), to: groupKey(to) }))
      .filter(({ from, to }) => from !== to && groups.has(from));
    for (const { from, to } of moved) {
      if (!groups.has(to)) {
        groups.set(to, groups.get(from) as string);
      }
    }
    const used = new Set(listed.map(groupKey));
    for (const { from } of moved) {
      if (!used.has(from)) {
        groups.delete(from);
      }
    }
  });
}

/** Drop the entries of removed servers that no listed account uses any more. */
export function forgetHostGroups(removed: readonly HostIdParts[], listed: readonly HostIdParts[]): Promise<void> {
  return change('forget', (groups) => {
    const used = new Set(listed.map(groupKey));
    for (const key of removed.map(groupKey)) {
      if (!used.has(key)) {
        groups.delete(key);
      }
    }
  });
}

/**
 * Imported connections that name a group get it. A server that was listed before the import keeps
 * what it has, also no group, unless a listed account of it is in `hosts`: the review lets a saved
 * account in only when the user chose the version of the file.
 */
export function importHostGroups(
  hosts: ReadonlyArray<HostIdParts & { group?: string }>,
  listedBefore: readonly HostIdParts[]
): Promise<void> {
  const accounts = new Set(listedBefore.map(buildHostId));
  const servers = new Set(listedBefore.map(groupKey));
  return change('import', (groups) => {
    for (const host of hosts) {
      const mayMove = !servers.has(groupKey(host)) || accounts.has(buildHostId(host));
      if (mayMove && typeof host.group === 'string' && host.group.trim()) {
        groups.set(groupKey(host), host.group.trim());
      }
    }
  });
}

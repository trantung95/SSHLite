/**
 * What belongs to a saved account besides its host record: credentials, secrets, pinned
 * folders, port forward rules, the tab label and the live connection. Used by the Hosts
 * panel commands in extension.ts.
 */
import * as vscode from 'vscode';
import { ConnectionManager } from '../connection/ConnectionManager';
import { forgetProxyPasswords } from '../connection/route';
import { SSHConnection } from '../connection/SSHConnection';
import { ServerTreeItem } from '../providers/HostTreeProvider';
import { CredentialService, CredentialType, SavedCredential } from '../services/CredentialService';
import { followHostGroups, forgetHostGroups } from '../services/hostGroups';
import { HostService, IHostEdit } from '../services/HostService';
import { PortForwardService } from '../services/PortForwardService';
import { IHostConfig } from '../types';
import { ensureCapability } from '../utils/capabilityGuard';
import { registerTabLabel } from '../utils/connectionPrefix';
import { isEndpointHost } from '../utils/hostId';
import { infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';
import { SearchPanel } from '../webviews/SearchPanel';

/** Accounts with a connection that is open or being restored. */
export function liveAccounts(hosts: readonly IHostConfig[]): IHostConfig[] {
  const manager = ConnectionManager.getInstance();
  return hosts.filter((h) => manager.getConnection(h.id) !== undefined || manager.isReconnecting(h.id));
}

/** Disconnect with the same cleanup (editors, terminals, forwards) as the Disconnect command. */
export async function disconnectAccounts(hosts: IHostConfig[]): Promise<void> {
  const live = liveAccounts(hosts);
  if (live.length > 0) {
    await vscode.commands.executeCommand('sshLite.disconnect', new ServerTreeItem('', live, true));
  }
}

/** The part of a removal question that says what else goes, for example the pinned folders. */
export function removalConsequences(hosts: readonly IHostConfig[]): string {
  if (hosts.every(isEndpointHost)) {
    return ''; // no account, nothing saved for it
  }
  const credentialService = CredentialService.getInstance();
  const pinned = hosts
    .flatMap((h) => credentialService.listCredentials(h.id))
    .reduce((count, c) => count + (c.pinnedFolders?.length ?? 0), 0);
  const folders = pinned === 0 ? '' : ` and ${pinned} pinned folder${pinned === 1 ? '' : 's'}`;
  const live = liveAccounts(hosts).length > 0 ? ' The open connection will be closed.' : '';
  return ` This also deletes the saved passwords and key passphrases${folders}.${live}`;
}

/**
 * Delete the credentials of removed accounts. An account that is still listed keeps its own,
 * a server keeps its group while it has an account, and a proxy its password while a server uses it.
 */
export async function forgetRemovedAccounts(hosts: readonly IHostConfig[]): Promise<void> {
  const credentialService = CredentialService.getInstance();
  const listedHosts = HostService.getInstance().getAllHosts();
  await forgetHostGroups(hosts, listedHosts);
  const listed = new Set(listedHosts.map((h) => h.id));
  const gone = hosts.filter((h) => !listed.has(h.id));
  for (const { id } of gone) {
    await credentialService.deleteAll(id);
    infoLog('host-accounts', 'credentials-removed', { hostId: id });
  }
  await forgetProxyPasswords(gone, listedHosts);
}

/** Delete passwords and passphrases, but keep accounts, key paths and pinned folders. */
async function clearSavedSecrets(hostId: string): Promise<void> {
  const credentialService = CredentialService.getInstance();
  const kept = credentialService
    .listCredentials(hostId)
    .filter((c) => c.type === 'privateKey' || c.pinnedFolders?.length);
  try {
    await credentialService.deleteAll(hostId);
  } finally {
    if (kept.length > 0) {
      await credentialService.importCredentialMetadata(hostId, kept, 'merge');
    }
  }
}

/** Clear the passwords of all accounts of a server and of its proxy. Returns the proxies that keep theirs for other servers. */
export async function clearServerSecrets(hosts: readonly IHostConfig[]): Promise<string[]> {
  for (const { id } of hosts) {
    await clearSavedSecrets(id);
  }
  const cleared = new Set(hosts.map((h) => h.id));
  return forgetProxyPasswords(hosts, HostService.getInstance().getAllHosts().filter((h) => !cleared.has(h.id)));
}

/**
 * Save the credential of a new account. Credentials left under the same id by an account
 * that was removed in an older version are replaced; only their pinned folders stay.
 */
export async function saveNewCredential(
  hostId: string,
  label: string,
  type: CredentialType,
  secret: string,
  privateKeyPath?: string
): Promise<SavedCredential> {
  const credentialService = CredentialService.getInstance();
  const leftovers = credentialService.listCredentials(hostId);
  const credential = await credentialService.addCredential(hostId, label, type, secret, privateKeyPath);
  const pinnedFolders = leftovers.flatMap((c) => c.pinnedFolders ?? []);
  if (pinnedFolders.length > 0) {
    await credentialService.importCredentialMetadata(hostId, [{ ...credential, pinnedFolders }], 'merge');
  }
  for (const leftover of leftovers) {
    await credentialService.deleteCredential(hostId, leftover.id);
  }
  return credential;
}

/**
 * Write a host edit. Credentials and port forwards are first copied to the new ids, then the
 * records change, and only then the old copies go: a step that fails loses nothing.
 */
export async function applyHostEdit(edit: IHostEdit): Promise<void> {
  const credentialService = CredentialService.getInstance();
  const portForwardService = PortForwardService.getInstance();
  const moved = edit.changes.filter(({ from, to }) => from.id !== to.id);

  for (const { from, to } of moved) {
    await credentialService.copyCredentials(from.id, to.id);
    await SearchPanel.getInstance().copyWorkers(from.id, to.id);
    for (const rule of portForwardService.getSavedRules(from.id)) {
      await portForwardService.saveRule(to.id, rule.localPort, rule.remoteHost, rule.remotePort, rule.direction);
    }
  }

  await HostService.getInstance().applyHostEdit(edit);
  if (edit.privateKeyPath !== undefined) {
    await useKey(edit.host.id, edit.privateKeyPath);
  }

  // The old address may still be listed, for example in ~/.ssh/config: then it keeps what it has
  const listedHosts = HostService.getInstance().getAllHosts();
  await followHostGroups(edit.changes, listedHosts);
  const listed = new Set(listedHosts.map((h) => h.id));
  for (const { from, to } of moved) {
    for (const rule of listed.has(from.id) ? [] : portForwardService.getSavedRules(from.id)) {
      await portForwardService.deleteSavedRule(from.id, rule.id);
    }
    registerTabLabel(to.id, to.tabLabel);
  }
  await forgetRemovedAccounts(moved.map(({ from }) => from));
}

/**
 * Make the saved credential follow a key chosen in Edit Host or in an import, because connecting uses the
 * credential and not the host record. '' means no key: the next connect asks for a password.
 */
export async function useKey(hostId: string, privateKeyPath: string): Promise<void> {
  const credentialService = CredentialService.getInstance();
  const [current, ...others] = credentialService.listCredentials(hostId);
  if (!current) {
    return;
  }
  const next: SavedCredential = privateKeyPath
    ? { ...current, type: 'privateKey', privateKeyPath, label: current.type === 'privateKey' ? current.label : 'SSH Key' }
    : { ...current, type: 'password', privateKeyPath: undefined, label: 'Default' };
  if (next.type !== current.type) {
    // The saved secret is the password or passphrase of the other login method.
    await credentialService.deleteCredential(hostId, current.id);
    if (!next.pinnedFolders?.length) {
      return;
    }
  }
  await credentialService.importCredentialMetadata(hostId, [next, ...others], 'replace');
}

/** Use a new or cleared tab label from the next opened file on, also for open connections. */
export function applyTabLabel(hosts: readonly IHostConfig[], tabLabel: string | undefined): void {
  for (const { id } of hosts) {
    registerTabLabel(id, tabLabel);
    const connection = ConnectionManager.getInstance().getConnection(id);
    if (connection) {
      connection.host.tabLabel = tabLabel;
    }
  }
}

/** The connected account of a server to change Sudo Mode for; asks when there are several. */
export async function pickSudoConnection(
  hosts: readonly IHostConfig[],
  sudoMode: boolean
): Promise<SSHConnection | undefined> {
  const connections = hosts
    .map((h) => ConnectionManager.getInstance().getConnection(h.id))
    .filter((c): c is SSHConnection => c !== undefined && c.sudoMode === sudoMode);
  if (connections.length < 2) {
    return connections[0];
  }
  const picked = await vscode.window.showQuickPick(
    connections.map((connection) => ({ label: connection.host.username, connection })),
    { placeHolder: sudoMode ? 'Turn Sudo Mode off for which user?' : 'Turn Sudo Mode on for which user?' }
  );
  return picked?.connection;
}

/**
 * Ask for the sudo password and check it once on the server, with one more try after a wrong
 * one. Returns undefined when Sudo Mode must stay off; the user was told why.
 */
export async function askSudoPassword(connection: SSHConnection): Promise<string | undefined> {
  if (!ensureCapability(connection, 'supportsSudo', 'Sudo Mode')) {
    return undefined;
  }
  const account = `${connection.host.username}@${connection.host.name}`;
  for (let triesLeft = 1; triesLeft >= 0; triesLeft--) {
    const password = await CredentialService.getInstance().promptSudoPassword(account);
    if (!password) {
      return undefined;
    }
    try {
      // Without this a login that sudo still remembers would let any password pass
      await connection.exec('sudo -k').catch(() => undefined);
      await connection.sudoExec('true', password);
      return password;
    } catch (error) {
      const message = (error as Error).message;
      const wrongPassword = /incorrect password/i.test(message);
      infoLog('host-accounts', 'sudo-check-failed', { hostId: connection.id, wrongPassword });
      if (wrongPassword && triesLeft > 0) {
        void vscode.window.showWarningMessage(unlinked(`Wrong sudo password for ${account}. Enter it again to turn on Sudo Mode.`));
        continue;
      }
      void vscode.window.showErrorMessage(
        unlinked(wrongPassword
          ? `Sudo Mode is still off: the sudo password for ${account} was wrong again.`
          : `Sudo Mode is still off for ${account}: ${message}`)
      );
      return undefined;
    }
  }
  return undefined;
}

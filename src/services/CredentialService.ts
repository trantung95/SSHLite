import * as vscode from 'vscode';
import { askLoginInput } from '../utils/loginQuestions';

/**
 * Credential types
 */
export type CredentialType = 'password' | 'privateKey';

/**
 * Pinned folder info
 */
export interface PinnedFolder {
  id: string;
  name: string;
  remotePath: string;
}

/**
 * Saved credential info
 */
export interface SavedCredential {
  id: string;
  label: string;
  type: CredentialType;
  // For privateKey type, this stores the path
  privateKeyPath?: string;
  // Pinned folders for this credential
  pinnedFolders?: PinnedFolder[];
}

/**
 * Credential index stored in settings (list of saved credentials per host)
 */
interface CredentialIndex {
  [hostId: string]: SavedCredential[];
}

/**
 * Credential service - manages multiple credentials per host
 * Supports password and private key authentication
 */
export class CredentialService {
  private static _instance: CredentialService;
  private secretStorage: vscode.SecretStorage | null = null;
  private sessionCredentials: Map<string, string> = new Map();

  private constructor() {}

  static getInstance(): CredentialService {
    if (!CredentialService._instance) {
      CredentialService._instance = new CredentialService();
    }
    return CredentialService._instance;
  }

  /**
   * Initialize with VS Code extension context
   */
  initialize(context: vscode.ExtensionContext): void {
    this.secretStorage = context.secrets;
  }

  /**
   * Get storage key for secret value
   */
  private getSecretKey(hostId: string, credentialId: string): string {
    return `sshLite:${hostId}:${credentialId}`;
  }

  /**
   * Get credential index from settings (deep cloned to avoid proxy issues)
   */
  private getCredentialIndex(): CredentialIndex {
    const config = vscode.workspace.getConfiguration('sshLite');
    const index = config.get<CredentialIndex>('credentialIndex', {});
    // Deep clone to avoid VS Code's proxy trap issues when modifying
    return JSON.parse(JSON.stringify(index));
  }

  /**
   * Save credential index to settings
   */
  private async saveCredentialIndex(index: CredentialIndex): Promise<void> {
    const config = vscode.workspace.getConfiguration('sshLite');
    await config.update('credentialIndex', index, vscode.ConfigurationTarget.Global);
  }

  /**
   * List all credentials for a host (synchronous - reads from local config)
   */
  listCredentials(hostId: string): SavedCredential[] {
    const index = this.getCredentialIndex();
    const credentials = index[hostId] || [];
    return credentials;
  }

  /**
   * Add a new credential for a host
   *
   * `value` is the password (for `password` type) or the passphrase
   * (for `privateKey` type). Pass an empty string for a passwordless
   * private key — no secret is stored in that case.
   */
  async addCredential(
    hostId: string,
    label: string,
    type: CredentialType,
    value: string,
    privateKeyPath?: string
  ): Promise<SavedCredential> {
    const index = this.getCredentialIndex();
    if (!index[hostId]) {
      index[hostId] = [];
    }

    // Generate unique ID
    const id = `cred_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const credential: SavedCredential = {
      id,
      label,
      type,
      privateKeyPath,
    };

    // Store the secret value (password or passphrase). Skip when empty so a
    // passwordless private key doesn't leave a blank entry in secret storage.
    if (value) {
      const secretKey = this.getSecretKey(hostId, id);
      if (this.secretStorage) {
        await this.secretStorage.store(secretKey, value);
      }
      this.sessionCredentials.set(secretKey, value);
    }

    // Add to index
    index[hostId].push(credential);
    await this.saveCredentialIndex(index);

    return credential;
  }

  /**
   * Get secret value for a credential
   */
  async getCredentialSecret(hostId: string, credentialId: string): Promise<string | undefined> {
    const secretKey = this.getSecretKey(hostId, credentialId);

    // Check session first
    const session = this.sessionCredentials.get(secretKey);
    if (session) return session;

    // Check persistent storage
    if (this.secretStorage) {
      return await this.secretStorage.get(secretKey);
    }

    return undefined;
  }

  /** True when the account has a password that a connect would use without asking. */
  async hasPassword(hostId: string): Promise<boolean> {
    return !!(await this.get(hostId, 'password'));
  }

  /**
   * Store credential in session only (not persisted)
   */
  setSessionCredential(hostId: string, credentialId: string, secret: string): void {
    const secretKey = this.getSecretKey(hostId, credentialId);
    this.sessionCredentials.set(secretKey, secret);
  }

  /**
   * Delete a specific credential
   */
  async deleteCredential(hostId: string, credentialId: string): Promise<void> {
    const index = this.getCredentialIndex();
    if (index[hostId]) {
      index[hostId] = index[hostId].filter((c) => c.id !== credentialId);
      if (index[hostId].length === 0) {
        delete index[hostId];
      }
      await this.saveCredentialIndex(index);
    }

    // Delete secret
    const secretKey = this.getSecretKey(hostId, credentialId);
    this.sessionCredentials.delete(secretKey);
    if (this.secretStorage) {
      await this.secretStorage.delete(secretKey);
    }
  }

  /**
   * Update the password for an existing credential
   */
  async updateCredentialPassword(hostId: string, credentialId: string, newPassword: string): Promise<void> {
    const secretKey = this.getSecretKey(hostId, credentialId);

    // Update in session cache
    this.sessionCredentials.set(secretKey, newPassword);

    // Update in secure storage
    if (this.secretStorage) {
      await this.secretStorage.store(secretKey, newPassword);
    }
  }

  /**
   * Delete all credentials for a host
   */
  async deleteAll(hostId: string): Promise<void> {
    const credentials = this.listCredentials(hostId);
    for (const cred of credentials) {
      await this.deleteCredential(hostId, cred.id);
    }
    await this.deleteSecret(hostId, CredentialService.PASSPHRASE_ID);
  }

  /** Remove a stored secret only: the account, its label and its pinned folders stay. */
  private async deleteSecret(hostId: string, credentialId: string): Promise<void> {
    const secretKey = this.getSecretKey(hostId, credentialId);
    this.sessionCredentials.delete(secretKey);
    if (this.secretStorage) {
      await this.secretStorage.delete(secretKey);
    }
  }

  /**
   * Forget a password the server rejected, so the next connect asks for it again.
   * Compared by value: a password saved in the meantime is not touched.
   * @param credentialId - the credential that was used; without it, the account's saved password
   * @returns true when a saved password was removed
   */
  async forgetRejectedPassword(hostId: string, password: string, credentialId?: string): Promise<boolean> {
    const candidates = this.listCredentials(hostId).filter((c) => c.type === 'password').map((c) => c.id);
    for (const id of credentialId ? [credentialId] : candidates) {
      if ((await this.getCredentialSecret(hostId, id)) === password) {
        await this.deleteSecret(hostId, id);
        return true;
      }
    }
    return false;
  }

  /** Forget the saved key passphrase of an account (it did not open the key). */
  async forgetPassphrase(hostId: string): Promise<void> {
    await this.deleteSecret(hostId, CredentialService.PASSPHRASE_ID);
  }

  /**
   * Return the full credential index as NON-SECRET metadata for export (issue #11).
   *
   * Deep-clones the index and whitelists fields per credential and pinned
   * folder so no stray data (and certainly no secret) can leak into an export.
   * Secret values live only in SecretStorage and are never part of the index.
   */
  exportMetadata(): { [hostId: string]: SavedCredential[] } {
    const index = this.getCredentialIndex();
    const out: { [hostId: string]: SavedCredential[] } = {};
    for (const hostId of Object.keys(index)) {
      const creds = (index[hostId] || [])
        .filter((c) => c && c.label && c.type)
        .map((c) => {
          const cred: SavedCredential = { id: c.id, label: c.label, type: c.type };
          if (c.privateKeyPath) {
            cred.privateKeyPath = c.privateKeyPath;
          }
          const pins = (c.pinnedFolders || [])
            .filter((p) => p && p.remotePath)
            .map((p) => ({ id: p.id, name: p.name, remotePath: p.remotePath }));
          if (pins.length) {
            cred.pinnedFolders = pins;
          }
          return cred;
        });
      if (creds.length) {
        out[hostId] = creds;
      }
    }
    return out;
  }

  /**
   * Bulk-import NON-SECRET credential metadata for a host (issue #11).
   *
   * Restores credential labels, type, private-key paths, and pinned folders
   * from an exported connections file. This NEVER writes to SecretStorage:
   * passwords/passphrases are not part of the export, so an imported
   * password credential simply prompts on the next connect.
   *
   * - `replace`: overwrite all credentials for this host with the imported set.
   * - `merge`: upsert each imported credential by `id`; for a match, update the
   *   label/type/key path and merge pinned folders by `remotePath` (no dupes).
   *
   * Credentials/pinned folders without an `id` get a fresh generated one.
   */
  async importCredentialMetadata(
    hostId: string,
    creds: SavedCredential[],
    mode: 'merge' | 'replace'
  ): Promise<void> {
    const genId = (prefix: string): string =>
      `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const sanitize = (c: SavedCredential): SavedCredential => {
      const cred: SavedCredential = {
        id: c.id || genId('cred'),
        label: c.label,
        type: c.type,
      };
      if (c.privateKeyPath) {
        cred.privateKeyPath = c.privateKeyPath;
      }
      const pins = (c.pinnedFolders || [])
        .filter((p) => p && p.remotePath)
        .map((p) => ({ id: p.id || genId('pin'), name: p.name, remotePath: p.remotePath }));
      if (pins.length) {
        cred.pinnedFolders = pins;
      }
      return cred;
    };

    const ALLOWED_TYPES: ReadonlySet<CredentialType> = new Set(['password', 'privateKey']);
    const incoming = (creds || [])
      .filter((c) => c && c.label && ALLOWED_TYPES.has(c.type))
      .map(sanitize);
    const index = this.getCredentialIndex();

    if (mode === 'replace') {
      if (incoming.length) {
        index[hostId] = incoming;
      } else {
        delete index[hostId];
      }
      await this.saveCredentialIndex(index);
      return;
    }

    // merge: upsert by credential id; merge pinned folders by remotePath.
    const existing = index[hostId] || [];
    const byId = new Map(existing.map((c) => [c.id, c]));
    for (const c of incoming) {
      const prior = byId.get(c.id);
      if (prior) {
        prior.label = c.label;
        prior.type = c.type;
        if (c.privateKeyPath) {
          prior.privateKeyPath = c.privateKeyPath;
        }
        const pins = prior.pinnedFolders || [];
        const seen = new Set(pins.map((p) => p.remotePath));
        for (const p of c.pinnedFolders || []) {
          if (!seen.has(p.remotePath)) {
            pins.push(p);
            seen.add(p.remotePath);
          }
        }
        if (pins.length) {
          prior.pinnedFolders = pins;
        }
      } else {
        existing.push(c);
        byId.set(c.id, c);
      }
    }
    index[hostId] = existing;
    await this.saveCredentialIndex(index);
  }

  /** Secret id for a key passphrase: kept apart from the passwords, which are sent to the server. */
  private static readonly PASSPHRASE_ID = 'passphrase';

  /**
   * Get saved credential (legacy - returns the first saved password)
   * For backward compatibility with existing auth flow
   */
  async get(hostId: string, type: 'password' | 'passphrase'): Promise<string | undefined> {
    if (type === 'passphrase') {
      return this.getCredentialSecret(hostId, CredentialService.PASSPHRASE_ID);
    }
    for (const cred of this.listCredentials(hostId)) {
      const password = cred.type === 'password' ? await this.getCredentialSecret(hostId, cred.id) : undefined;
      if (password) return password;
    }
    return undefined;
  }

  /**
   * Save credential (legacy - creates/updates default password credential)
   * For backward compatibility
   */
  async save(hostId: string, type: 'password' | 'passphrase', value: string): Promise<void> {
    if (type === 'passphrase') {
      await this.updateCredentialPassword(hostId, CredentialService.PASSPHRASE_ID, value);
      return;
    }
    const credentials = this.listCredentials(hostId);
    const existing = credentials.find((c) => c.type === 'password' && c.label === 'Default');

    if (existing) {
      // Update existing
      const secretKey = this.getSecretKey(hostId, existing.id);
      if (this.secretStorage) {
        await this.secretStorage.store(secretKey, value);
      }
      this.sessionCredentials.set(secretKey, value);
    } else {
      // Create new default credential
      await this.addCredential(hostId, 'Default', 'password', value);
    }
  }

  /**
   * Get credential - returns saved one or prompts user
   * Automatically saves for next time (legacy compatibility)
   */
  async getOrPrompt(
    hostId: string,
    type: 'password' | 'passphrase',
    prompt: string,
    token?: vscode.CancellationToken
  ): Promise<string | undefined> {
    // Try to get saved credential
    const saved = await this.get(hostId, type);
    if (saved) return saved;

    // Prompt user
    const value = await askLoginInput({
      prompt,
      password: true,
      ignoreFocusOut: true,
    }, token);

    if (value) {
      // Auto-save for next time
      await this.save(hostId, type, value);
    }

    return value;
  }

  /**
   * Add a pinned folder to a credential
   */
  async addPinnedFolder(
    hostId: string,
    credentialId: string,
    name: string,
    remotePath: string
  ): Promise<PinnedFolder> {
    const index = this.getCredentialIndex();
    const credentials = index[hostId];
    if (!credentials) {
      throw new Error('Host not found');
    }

    const credential = credentials.find((c) => c.id === credentialId);
    if (!credential) {
      throw new Error('Credential not found');
    }

    // Initialize pinned folders array if needed
    if (!credential.pinnedFolders) {
      credential.pinnedFolders = [];
    }

    // Generate unique ID
    const id = `pin_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const pinnedFolder: PinnedFolder = {
      id,
      name,
      remotePath,
    };

    credential.pinnedFolders.push(pinnedFolder);
    await this.saveCredentialIndex(index);

    return pinnedFolder;
  }

  /**
   * Delete a pinned folder from a credential
   */
  async deletePinnedFolder(hostId: string, credentialId: string, folderId: string): Promise<void> {
    const index = this.getCredentialIndex();
    const credentials = index[hostId];
    if (!credentials) return;

    const credential = credentials.find((c) => c.id === credentialId);
    if (!credential || !credential.pinnedFolders) return;

    credential.pinnedFolders = credential.pinnedFolders.filter((f) => f.id !== folderId);
    await this.saveCredentialIndex(index);
  }

  /**
   * Rename a pinned folder
   */
  async renamePinnedFolder(
    hostId: string,
    credentialId: string,
    folderId: string,
    newName: string
  ): Promise<void> {
    const index = this.getCredentialIndex();
    const credentials = index[hostId];
    if (!credentials) return;

    const credential = credentials.find((c) => c.id === credentialId);
    if (!credential || !credential.pinnedFolders) return;

    const folder = credential.pinnedFolders.find((f) => f.id === folderId);
    if (folder) {
      folder.name = newName;
      await this.saveCredentialIndex(index);
    }
  }

  /**
   * Get pinned folders for a credential
   */
  getPinnedFolders(hostId: string, credentialId: string): PinnedFolder[] {
    const credentials = this.listCredentials(hostId);
    const credential = credentials.find((c) => c.id === credentialId);
    return credential?.pinnedFolders || [];
  }

  /**
   * Clear session credentials
   */
  clearSession(): void {
    this.sessionCredentials.clear();
  }

  // ─── Sudo Password Management ────────────────────────────────────────
  // Sudo passwords are stored in-memory only (sessionCredentials map).
  // Never persisted to disk. Cleared on VS Code restart.

  private static sudoKey(hostId: string): string {
    return `sudo:${hostId}`;
  }

  /** Prompt user for sudo password via VS Code input box (masked) */
  async promptSudoPassword(hostName: string): Promise<string | null> {
    const password = await vscode.window.showInputBox({
      prompt: `Enter sudo password for ${hostName}`,
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'Sudo password',
    });
    return password ?? null;
  }

  /** Get cached sudo password for a connection (in-memory only) */
  getSudoPasswordCached(hostId: string): string | null {
    return this.sessionCredentials.get(CredentialService.sudoKey(hostId)) ?? null;
  }

  /** Cache sudo password in memory for this VS Code session */
  cacheSudoPassword(hostId: string, password: string): void {
    this.sessionCredentials.set(CredentialService.sudoKey(hostId), password);
  }

  /** Clear cached sudo password (e.g., on incorrect password) */
  clearSudoPassword(hostId: string): void {
    this.sessionCredentials.delete(CredentialService.sudoKey(hostId));
  }

  dispose(): void {
    this.sessionCredentials.clear();
  }

  /**
   * Copy everything saved for an account to another host id, for when its host, port or user
   * is edited. What already exists under the new id is kept, after the copied credentials.
   * The originals stay until the caller deletes them, so a failure loses nothing.
   */
  async copyCredentials(fromHostId: string, toHostId: string): Promise<void> {
    const index = this.getCredentialIndex();
    const existing = index[toHostId] || [];
    const copied = (index[fromHostId] || []).filter((c) => !existing.some((e) => e.id === c.id));

    for (const id of [...copied.map((c) => c.id), CredentialService.PASSPHRASE_ID]) {
      const from = this.getSecretKey(fromHostId, id);
      const to = this.getSecretKey(toHostId, id);
      const stored = await this.secretStorage?.get(from);
      if (stored !== undefined && (await this.secretStorage?.get(to)) === undefined) {
        await this.secretStorage?.store(to, stored);
      }
      // A password kept for this session only must not become a saved one
      const session = this.sessionCredentials.get(from);
      if (session !== undefined && !this.sessionCredentials.has(to)) {
        this.sessionCredentials.set(to, session);
      }
    }

    if (copied.length > 0) {
      index[toHostId] = [...copied, ...existing];
      await this.saveCredentialIndex(index);
    }
  }
}

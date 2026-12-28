import {
  workspace,
  window,
  createMockExtensionContext,
  setMockConfig,
  clearMockConfig,
  resetAllMocks,
  SecretStorage,
} from '../__mocks__/vscode';
import { CredentialService, SavedCredential, CredentialType } from './CredentialService';

// Reset singleton between tests
function resetCredentialService(): CredentialService {
  // Access private static field to reset singleton
  (CredentialService as unknown as { _instance: CredentialService | undefined })._instance = undefined;
  return CredentialService.getInstance();
}

describe('CredentialService', () => {
  let credentialService: CredentialService;
  let mockContext: ReturnType<typeof createMockExtensionContext>;

  beforeEach(() => {
    resetAllMocks();
    clearMockConfig();
    mockContext = createMockExtensionContext();
    credentialService = resetCredentialService();
    credentialService.initialize(mockContext as unknown as Parameters<typeof credentialService.initialize>[0]);
  });

  describe('getInstance', () => {
    it('should return singleton instance', () => {
      const instance1 = CredentialService.getInstance();
      const instance2 = CredentialService.getInstance();
      expect(instance1).toBe(instance2);
    });
  });

  describe('rejected secrets (C4) and key passphrases (N1)', () => {
    beforeEach(() => {
      setMockConfig('sshLite.credentialIndex', {});
      // The settings mock does not keep what is written to it; these tests read it back
      jest.spyOn(credentialService as any, 'saveCredentialIndex').mockImplementation(async (index: any) => {
        setMockConfig('sshLite.credentialIndex', JSON.parse(JSON.stringify(index)));
      });
    });

    it('C4: forgets only the rejected password; account, pins and other secrets stay', async () => {
      const used = await credentialService.addCredential('h1', 'Default', 'password', 'wrong');
      const other = await credentialService.addCredential('h1', 'Second', 'password', 'fine');
      await credentialService.addPinnedFolder('h1', used.id, 'Logs', '/var/log');

      expect(await credentialService.forgetRejectedPassword('h1', 'wrong', used.id)).toBe(true);

      expect(credentialService.listCredentials('h1').map((c) => c.label)).toEqual(['Default', 'Second']);
      expect(credentialService.listCredentials('h1')[0].pinnedFolders).toMatchObject([{ name: 'Logs', remotePath: '/var/log' }]);
      expect(await credentialService.getCredentialSecret('h1', used.id)).toBeUndefined();
      expect(await credentialService.getCredentialSecret('h1', other.id)).toBe('fine');
    });

    it('C4: keeps a password that was changed while the login ran', async () => {
      const used = await credentialService.addCredential('h1', 'Default', 'password', 'new');
      expect(await credentialService.forgetRejectedPassword('h1', 'old', used.id)).toBe(false);
      expect(await credentialService.getCredentialSecret('h1', used.id)).toBe('new');
    });

    it('N1: a passphrase is never returned as password and never replaces the saved password', async () => {
      await credentialService.save('h1', 'password', 'login-pw');
      await credentialService.save('h1', 'passphrase', 'key-secret');

      expect(await credentialService.get('h1', 'password')).toBe('login-pw');
      expect(await credentialService.get('h1', 'passphrase')).toBe('key-secret');
      expect(credentialService.listCredentials('h1')).toHaveLength(1);
    });

    it('N1: without a saved password there is none, even with a saved passphrase', async () => {
      await credentialService.save('h1', 'passphrase', 'key-secret');
      expect(await credentialService.get('h1', 'password')).toBeUndefined();
      expect(credentialService.listCredentials('h1')).toEqual([]);
      await credentialService.deleteAll('h1');
      expect(await credentialService.get('h1', 'passphrase')).toBeUndefined();
    });

    it('N1: a saved login password is not offered as passphrase', async () => {
      await credentialService.save('h1', 'password', 'login-pw');
      expect(await credentialService.get('h1', 'passphrase')).toBeUndefined();
    });
  });

  describe('listCredentials', () => {
    it('should return empty array for host with no credentials', () => {
      setMockConfig('sshLite.credentialIndex', {});
      const credentials = credentialService.listCredentials('host1');
      expect(credentials).toEqual([]);
    });

    it('should return credentials for a host', () => {
      const mockCredentials: SavedCredential[] = [
        { id: 'cred1', label: 'Default', type: 'password' },
        { id: 'cred2', label: 'SSH Key', type: 'privateKey', privateKeyPath: '~/.ssh/id_rsa' },
      ];
      setMockConfig('sshLite.credentialIndex', { host1: mockCredentials });

      const credentials = credentialService.listCredentials('host1');
      expect(credentials).toHaveLength(2);
      expect(credentials[0].label).toBe('Default');
      expect(credentials[1].type).toBe('privateKey');
    });
  });

  describe('addCredential', () => {
    it('should add a password credential', async () => {
      setMockConfig('sshLite.credentialIndex', {});

      const credential = await credentialService.addCredential(
        'host1',
        'My Password',
        'password',
        'secret123'
      );

      expect(credential).toBeDefined();
      expect(credential.label).toBe('My Password');
      expect(credential.type).toBe('password');
      expect(credential.id).toMatch(/^cred_\d+_[a-z0-9]+$/);
    });

    it('should add a private key credential', async () => {
      setMockConfig('sshLite.credentialIndex', {});

      const credential = await credentialService.addCredential(
        'host1',
        'My SSH Key',
        'privateKey',
        'passphrase123',
        '~/.ssh/id_rsa'
      );

      expect(credential).toBeDefined();
      expect(credential.label).toBe('My SSH Key');
      expect(credential.type).toBe('privateKey');
      expect(credential.privateKeyPath).toBe('~/.ssh/id_rsa');
    });

    it('should store secret in session credentials', async () => {
      setMockConfig('sshLite.credentialIndex', {});

      const credential = await credentialService.addCredential(
        'host1',
        'Test',
        'password',
        'mypassword'
      );

      const secret = await credentialService.getCredentialSecret('host1', credential.id);
      expect(secret).toBe('mypassword');
    });

    it('should add a passwordless private key credential without storing a secret', async () => {
      setMockConfig('sshLite.credentialIndex', {});

      const credential = await credentialService.addCredential(
        'host1',
        'My SSH Key',
        'privateKey',
        '',
        '~/.ssh/id_rsa'
      );

      expect(credential.type).toBe('privateKey');
      expect(credential.privateKeyPath).toBe('~/.ssh/id_rsa');

      // Passwordless key: nothing should be persisted as a secret, so
      // SSHConnection's `if (passphrase)` check skips passphrase auth.
      const secret = await credentialService.getCredentialSecret('host1', credential.id);
      expect(secret).toBeUndefined();
    });
  });

  describe('getCredentialSecret', () => {
    it('should return session credential if available', async () => {
      credentialService.setSessionCredential('host1', 'cred1', 'sessionPassword');

      const secret = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(secret).toBe('sessionPassword');
    });

    it('should return undefined if credential not found', async () => {
      const secret = await credentialService.getCredentialSecret('host1', 'nonexistent');
      expect(secret).toBeUndefined();
    });

    it('should check secret storage if session credential not found', async () => {
      // Store directly in secret storage
      await mockContext.secrets.store('sshLite:host1:cred1', 'storedPassword');

      const secret = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(secret).toBe('storedPassword');
    });
  });

  describe('setSessionCredential', () => {
    it('should store credential in session only', async () => {
      credentialService.setSessionCredential('host1', 'cred1', 'tempPassword');

      const secret = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(secret).toBe('tempPassword');
    });
  });

  describe('deleteCredential', () => {
    it('should delete credential from index', async () => {
      const mockCredentials: SavedCredential[] = [
        { id: 'cred1', label: 'Default', type: 'password' },
        { id: 'cred2', label: 'Backup', type: 'password' },
      ];
      setMockConfig('sshLite.credentialIndex', { host1: mockCredentials });

      // Add to session so we can verify deletion
      credentialService.setSessionCredential('host1', 'cred1', 'pass1');

      await credentialService.deleteCredential('host1', 'cred1');

      // Session credential should be cleared
      const secret = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(secret).toBeUndefined();
    });

    it('should clear session credential on delete', async () => {
      credentialService.setSessionCredential('host1', 'cred1', 'password');
      setMockConfig('sshLite.credentialIndex', {
        host1: [{ id: 'cred1', label: 'Default', type: 'password' }]
      });

      await credentialService.deleteCredential('host1', 'cred1');

      const secret = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(secret).toBeUndefined();
    });
  });

  describe('updateCredentialPassword', () => {
    it('should update password in session', async () => {
      credentialService.setSessionCredential('host1', 'cred1', 'oldPassword');

      await credentialService.updateCredentialPassword('host1', 'cred1', 'newPassword');

      const secret = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(secret).toBe('newPassword');
    });

    it('should update password in secret storage', async () => {
      await credentialService.updateCredentialPassword('host1', 'cred1', 'newPassword');

      const storedPassword = await mockContext.secrets.get('sshLite:host1:cred1');
      expect(storedPassword).toBe('newPassword');
    });
  });

  describe('deleteAll', () => {
    it('should delete all credentials for a host', async () => {
      const mockCredentials: SavedCredential[] = [
        { id: 'cred1', label: 'Default', type: 'password' },
        { id: 'cred2', label: 'Backup', type: 'password' },
      ];
      setMockConfig('sshLite.credentialIndex', { host1: mockCredentials });

      // Set session credentials
      credentialService.setSessionCredential('host1', 'cred1', 'pass1');
      credentialService.setSessionCredential('host1', 'cred2', 'pass2');

      await credentialService.deleteAll('host1');

      // Session credentials should be cleared
      expect(await credentialService.getCredentialSecret('host1', 'cred1')).toBeUndefined();
      expect(await credentialService.getCredentialSecret('host1', 'cred2')).toBeUndefined();
    });
  });

  describe('get (legacy)', () => {
    it('should return first password credential', async () => {
      const mockCredentials: SavedCredential[] = [
        { id: 'cred1', label: 'Default', type: 'password' },
      ];
      setMockConfig('sshLite.credentialIndex', { host1: mockCredentials });
      credentialService.setSessionCredential('host1', 'cred1', 'myPassword');

      const password = await credentialService.get('host1', 'password');
      expect(password).toBe('myPassword');
    });

    it('should return undefined if no password credential exists', async () => {
      setMockConfig('sshLite.credentialIndex', { host1: [] });

      const password = await credentialService.get('host1', 'password');
      expect(password).toBeUndefined();
    });
  });

  describe('save (legacy)', () => {
    it('should create new default credential if none exists', async () => {
      setMockConfig('sshLite.credentialIndex', {});

      // The save function should complete without error
      await expect(credentialService.save('host1', 'password', 'newPassword')).resolves.not.toThrow();
    });

    it('should update existing default credential', async () => {
      const mockCredentials: SavedCredential[] = [
        { id: 'cred1', label: 'Default', type: 'password' },
      ];
      setMockConfig('sshLite.credentialIndex', { host1: mockCredentials });

      await credentialService.save('host1', 'password', 'updatedPassword');

      const password = await credentialService.getCredentialSecret('host1', 'cred1');
      expect(password).toBe('updatedPassword');
    });
  });

  describe('getOrPrompt', () => {
    it('should return saved credential without prompting', async () => {
      const mockCredentials: SavedCredential[] = [
        { id: 'cred1', label: 'Default', type: 'password' },
      ];
      setMockConfig('sshLite.credentialIndex', { host1: mockCredentials });
      credentialService.setSessionCredential('host1', 'cred1', 'savedPassword');

      const password = await credentialService.getOrPrompt('host1', 'password', 'Enter password');

      expect(password).toBe('savedPassword');
      expect(window.showInputBox).not.toHaveBeenCalled();
    });

    it('should prompt user if no saved credential', async () => {
      setMockConfig('sshLite.credentialIndex', {});
      (window.showInputBox as jest.Mock).mockResolvedValue('userEnteredPassword');

      const password = await credentialService.getOrPrompt('host1', 'password', 'Enter password');

      expect(password).toBe('userEnteredPassword');
      expect(window.showInputBox).toHaveBeenCalledWith({
        prompt: 'Enter password',
        password: true,
        ignoreFocusOut: true,
      });
    });

    it('should return undefined if user cancels prompt', async () => {
      setMockConfig('sshLite.credentialIndex', {});
      (window.showInputBox as jest.Mock).mockResolvedValue(undefined);

      const password = await credentialService.getOrPrompt('host1', 'password', 'Enter password');

      expect(password).toBeUndefined();
    });
  });

  describe('Sudo password management', () => {
    it('should return null when no sudo password is cached', () => {
      expect(credentialService.getSudoPasswordCached('host1')).toBeNull();
    });

    it('should cache and retrieve sudo password', () => {
      credentialService.cacheSudoPassword('host1', 'sudopass');
      expect(credentialService.getSudoPasswordCached('host1')).toBe('sudopass');
    });

    it('should scope sudo password per host', () => {
      credentialService.cacheSudoPassword('host1', 'pass1');
      credentialService.cacheSudoPassword('host2', 'pass2');
      expect(credentialService.getSudoPasswordCached('host1')).toBe('pass1');
      expect(credentialService.getSudoPasswordCached('host2')).toBe('pass2');
    });

    it('should clear sudo password for specific host', () => {
      credentialService.cacheSudoPassword('host1', 'pass1');
      credentialService.cacheSudoPassword('host2', 'pass2');
      credentialService.clearSudoPassword('host1');
      expect(credentialService.getSudoPasswordCached('host1')).toBeNull();
      expect(credentialService.getSudoPasswordCached('host2')).toBe('pass2');
    });

    it('should clear all sudo passwords on clearSession', () => {
      credentialService.cacheSudoPassword('host1', 'pass1');
      credentialService.cacheSudoPassword('host2', 'pass2');
      credentialService.clearSession();
      expect(credentialService.getSudoPasswordCached('host1')).toBeNull();
      expect(credentialService.getSudoPasswordCached('host2')).toBeNull();
    });

    it('should clear all sudo passwords on dispose', () => {
      credentialService.cacheSudoPassword('host1', 'pass1');
      credentialService.dispose();
      expect(credentialService.getSudoPasswordCached('host1')).toBeNull();
    });

    it('should prompt for sudo password with masked input', async () => {
      (window.showInputBox as jest.Mock).mockResolvedValue('entered-pass');
      const result = await credentialService.promptSudoPassword('web-server');

      expect(window.showInputBox).toHaveBeenCalledWith(
        expect.objectContaining({
          password: true,
          prompt: expect.stringContaining('web-server'),
        })
      );
      expect(result).toBe('entered-pass');
    });

    it('should return null when user cancels sudo password prompt', async () => {
      (window.showInputBox as jest.Mock).mockResolvedValue(undefined);
      const result = await credentialService.promptSudoPassword('web-server');
      expect(result).toBeNull();
    });

    it('should overwrite existing cached sudo password', () => {
      credentialService.cacheSudoPassword('host1', 'old');
      credentialService.cacheSudoPassword('host1', 'new');
      expect(credentialService.getSudoPasswordCached('host1')).toBe('new');
    });
  });
});

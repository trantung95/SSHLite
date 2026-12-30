/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/docker-ssh.test.ts', '**/docker-ssh-tools.test.ts', '**/docker-ssh-sudo.test.ts', '**/docker-ssh-download.test.ts', '**/docker-ssh-collision.test.ts', '**/docker-ssh-reveal.test.ts', '**/docker-ssh-search-click.test.ts', '**/docker-ssh-search-editor.test.ts', '**/docker-ssh-search-panel.test.ts', '**/docker-ssh-search-sudo.test.ts', '**/docker-ssh-listing-failure.test.ts', '**/docker-ssh-image-open.test.ts', '**/docker-ssh-import.test.ts', '**/docker-ssh-dnd-move.test.ts', '**/docker-ssh-terminal-close.test.ts', '**/docker-ssh-save-backup.test.ts', '**/docker-ssh-copy-transfer.test.ts', '**/docker-ssh-root-cron-service.test.ts', '**/docker-ssh-script-portforward.test.ts', '**/docker-hosts-*.test.ts', '**/docker-ftp-dnd-move.test.ts', '**/docker-move-edge-cases.test.ts', '**/docker-move-network-cut.test.ts', '**/docker-move-random.test.ts', '**/docker-ftp-fileops.test.ts', '**/docker-ftp-servers.test.ts', '**/docker-ftp-fileservice.test.ts', '**/docker-ftp-stress.test.ts', '**/docker-ftp-permission.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // vscode mock required for SSH Tools service tests
  moduleNameMapper: {
    '^vscode$': '<rootDir>/src/__mocks__/vscode.ts',
  },
  // Global setup: start containers, wait for SSH
  globalSetup: '<rootDir>/test-docker/globalSetup.ts',
  // Global teardown: stop containers
  globalTeardown: '<rootDir>/test-docker/globalTeardown.ts',
  // Transform TypeScript files
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      tsconfig: 'tsconfig.json',
    }],
  },
  transformIgnorePatterns: [
    'node_modules/(?!.*)',
  ],
  // Longer timeout for Docker tests
  testTimeout: 60000,
};

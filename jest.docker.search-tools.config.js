/** @type {import('ts-jest').JestConfigWithTsJest} */
// Isolated config for the native-search-tools integration suite (ports 2207, 2208, 2217).
// Run with: npm run test:docker:search-tools  (requires Docker Desktop running)
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/docker-ssh-search-tools.test.ts', '**/docker-ssh-search-live.test.ts', '**/docker-ssh-search-names.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: {
    '^vscode$': '<rootDir>/src/__mocks__/vscode.ts',
  },
  globalSetup: '<rootDir>/test-docker/globalSetup.search-tools.ts',
  globalTeardown: '<rootDir>/test-docker/globalTeardown.search-tools.ts',
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
  },
  transformIgnorePatterns: ['node_modules/(?!.*)'],
  testTimeout: 60000,
};

/** @type {import('ts-jest').JestConfigWithTsJest} */
// The Server Monitor against its own servers (ports 2221-2223), one of them with systemd.
// Run with: npm run test:docker:monitor  (requires Docker Desktop running)
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/docker-monitor*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: {
    '^vscode$': '<rootDir>/src/__mocks__/vscode.ts',
  },
  globalSetup: '<rootDir>/test-docker/globalSetup.monitor.js',
  globalTeardown: '<rootDir>/test-docker/globalTeardown.monitor.js',
  transform: { '^.+\\.ts$': '@swc/jest' },
  testTimeout: 60000,
};

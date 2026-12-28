/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: [
    '**/integration/multios-connection.test.ts',
    '**/integration/multios-auth.test.ts',
    '**/integration/multios-fileops.test.ts',
    '**/integration/multios-monitor.test.ts',
    '**/integration/multios-commandguard.test.ts',
    '**/integration/multios-ssh-tools.test.ts',
    '**/integration/multios-sudo.test.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // Map vscode to mock since extension classes import vscode
  moduleNameMapper: {
    '^vscode$': '<rootDir>/src/__mocks__/vscode.ts',
  },
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      tsconfig: 'tsconfig.json',
    }],
  },
  transformIgnorePatterns: [
    'node_modules/(?!.*)',
  ],
  // Longer timeout: multi-OS + extension logic tests
  testTimeout: 120000,
};

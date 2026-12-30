// The search on a real macOS server: the sshd of the computer, on 127.0.0.1. Needs a Mac and
// SSHLITE_MACOS_SERVER, see .github/workflows/macos-search.yml
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/macos-server*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: { '^vscode$': '<rootDir>/src/__mocks__/vscode.ts' },
  transform: { '^.+\\.ts$': ['@swc/jest', { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } }] },
  testTimeout: 60000,
};

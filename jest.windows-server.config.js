// Tests against a real Windows server: OpenSSH for Windows, started on 127.0.0.1 for the run and
// stopped after it. Needs Windows and SSHLITE_WINDOWS_OPENSSH, the folder of an unpacked
// OpenSSH-Win64.zip (github.com/PowerShell/Win32-OpenSSH). Nothing is installed.
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/windows-server*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: { '^vscode$': '<rootDir>/src/__mocks__/vscode.ts' },
  globalSetup: '<rootDir>/scripts/windows-server-setup.js',
  globalTeardown: '<rootDir>/scripts/windows-server-teardown.js',
  transform: { '^.+\\.ts$': ['@swc/jest', { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } }] },
  testTimeout: 60000,
  // Server and tests share this computer: side by side, the files slow each other down until some fail
  maxWorkers: 1,
};

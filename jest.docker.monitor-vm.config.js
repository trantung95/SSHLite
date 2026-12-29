/** @type {import('ts-jest').JestConfigWithTsJest} */
// The Server Monitor against a virtual machine with ZFS, btrfs, Open vSwitch and control groups
// version 1 (ports 2241-2244).
// Run with: npm run test:docker:monitor-vm  (requires Docker Desktop with /dev/kvm)
module.exports = {
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  ...require('./jest.docker.monitor.config.js'),
  testMatch: ['**/docker-monitor-vm.test.ts'],
  globalSetup: '<rootDir>/test-docker/globalSetup.monitor-vm.js',
  globalTeardown: '<rootDir>/test-docker/globalTeardown.monitor-vm.js',
};

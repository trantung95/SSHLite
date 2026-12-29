/**
 * Tests against the container lab of test-docker/docker-compose.roadmap.yml: jump hosts,
 * proxies, port forwards, archives, permissions, uploads. Start the lab first:
 *   docker compose -f test-docker/docker-compose.roadmap.yml up -d --build --wait
 * @type {import('jest').Config}
 */
const unit = require('./jest.config.js');

module.exports = {
  ...unit,
  // Private home and temp folder, no connections outside this computer
  ...require('./scripts/test-isolation'),
  testMatch: ['**/lab-*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  testTimeout: 60000,
  maxWorkers: 4,
};

// Starts the servers of docker-compose.monitor.yml and waits until SSH answers.
// SSHLITE_KEEP_SERVERS=1 leaves them running for the next run.
const { execFileSync } = require('child_process');
const path = require('path');
const { Client } = require('ssh2');

const COMPOSE = path.join(__dirname, 'docker-compose.monitor.yml');

const tryConnect = (port) => new Promise((resolve) => {
  const client = new Client();
  const finish = (ok) => { client.destroy(); resolve(ok); };
  client.on('ready', () => finish(true)).on('error', () => finish(false))
    .connect({ host: '127.0.0.1', port, username: 'testuser', password: 'testpass', readyTimeout: 3000 });
});

module.exports = async () => {
  execFileSync('docker', ['compose', '-f', COMPOSE, 'up', '-d', '--build'], { stdio: 'pipe', timeout: 600000 });
  await Promise.all([2221, 2222, 2223].map(async (port) => {
    for (let i = 0; i < 40; i++) {
      if (await tryConnect(port)) { return; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`SSH does not answer on port ${port}`);
  }));
};

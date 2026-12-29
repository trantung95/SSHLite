// Starts the virtual machine of docker-compose.monitor-vm.yml and waits until it is ready.
// SSHLITE_KEEP_SERVERS=1 leaves it running for the next run.
const { execFileSync } = require('child_process');
const path = require('path');
const { Client } = require('ssh2');

const COMPOSE = path.join(__dirname, 'docker-compose.monitor-vm.yml');

const tryConnect = (port) => new Promise((resolve) => {
  const client = new Client();
  const finish = (ok) => { client.destroy(); resolve(ok); };
  client.on('ready', () => finish(true)).on('error', () => finish(false))
    .connect({ host: '127.0.0.1', port, username: 'testuser', password: 'testpass', readyTimeout: 3000 });
});

module.exports = async () => {
  execFileSync('docker', ['compose', '-f', COMPOSE, 'up', '-d', '--build'], {
    stdio: 'pipe', timeout: 900000,
    // Without the record of the build, the same files give the same image, and a machine that was left running stays.
    env: { ...process.env, BUILDX_NO_DEFAULT_ATTESTATIONS: '1' },
  });
  // Its own SSH server is the last thing that the machine starts.
  for (const end = Date.now() + 180000; Date.now() < end;) {
    if (await tryConnect(2241)) { return; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('The virtual machine did not start. See: docker logs sshlite-monitor-vm');
};

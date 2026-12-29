const { execFileSync } = require('child_process');
const path = require('path');

module.exports = async () => {
  if (process.env.SSHLITE_KEEP_SERVERS) { return; }
  execFileSync('docker', ['compose', '-f', path.join(__dirname, 'docker-compose.monitor-vm.yml'), 'down', '-t', '3'], { stdio: 'pipe' });
};

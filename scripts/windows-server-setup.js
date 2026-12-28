// @author hybr8
// Starts OpenSSH for Windows for jest.windows-server.config.js: this computer only, a free
// port, a key made for the run. Sessions run as the current user, so their folders for
// application data and temporary files are redirected into the folder of the run.
const { execFileSync, spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const answers = (port) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1');
  socket.once('data', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
  socket.setTimeout(2000, () => { socket.destroy(); resolve(false); });
});

module.exports = async () => {
  const bin = process.env.SSHLITE_WINDOWS_OPENSSH;
  if (process.platform !== 'win32' || !bin) {
    console.warn('\nNo Windows server to test: run on Windows with SSHLITE_WINDOWS_OPENSSH set to the folder of sshd.exe.');
    return;
  }
  const slashes = (p) => p.replace(/\\/g, '/');
  const dir = path.join(process.env.SSHLITE_TEST_ROOT, 'winssh');
  for (const name of ['files', 'local', 'temp']) { fs.mkdirSync(path.join(dir, name), { recursive: true }); }
  for (const key of ['host_key', 'user_key']) {
    execFileSync(path.join(bin, 'ssh-keygen.exe'), ['-q', '-t', 'ed25519', '-N', '', '-C', 'sshlite-test', '-f', path.join(dir, key)], { windowsHide: true });
  }
  fs.copyFileSync(path.join(dir, 'user_key.pub'), path.join(dir, 'authorized_keys'));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'sshd_config'), [
    `Port ${port}`, 'ListenAddress 127.0.0.1',
    `HostKey "${slashes(path.join(dir, 'host_key'))}"`,
    `AuthorizedKeysFile "${slashes(path.join(dir, 'authorized_keys'))}"`,
    `PidFile "${slashes(path.join(dir, 'sshd.pid'))}"`,
    'PubkeyAuthentication yes', 'PasswordAuthentication no', 'StrictModes no', 'MaxStartups 100', 'MaxSessions 10',
    `Subsystem sftp "${slashes(path.join(bin, 'sftp-server.exe'))}"`,
    `SetEnv LOCALAPPDATA="${path.join(dir, 'local')}" TEMP="${path.join(dir, 'temp')}" TMP="${path.join(dir, 'temp')}"`,
    '',
  ].join('\n'));
  const log = path.join(dir, 'sshd.log');
  fs.writeFileSync(log, '');
  const errors = fs.openSync(path.join(dir, 'start.log'), 'w');
  // Outside a service every command would open a terminal window on top of all others. With this
  // variable sshd.exe starts them with CREATE_NO_WINDOW; besides, it only reads /cygdrive paths.
  const sshd = spawn(path.join(bin, 'sshd.exe'), ['-D', '-E', log, '-f', slashes(path.join(dir, 'sshd_config'))],
    { stdio: ['ignore', errors, errors], windowsHide: true, env: { ...process.env, SSH_TEST_ENVIRONMENT: '1' } });
  globalThis.__SSHLITE_WINDOWS_SSHD__ = sshd;
  for (let i = 0; !(await answers(port)); i++) {
    if (i > 300 || sshd.exitCode !== null) {
      const reason = sshd.exitCode === null ? 'no answer in 30 seconds' : `exit code ${sshd.exitCode}`;
      spawnSync('taskkill', ['/PID', String(sshd.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const said = ['start.log', 'sshd.log'].map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
      throw new Error(`sshd.exe did not start (${reason}): ${said}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.env.SSHLITE_WINDOWS_SERVER = JSON.stringify({ port, dir, username: os.userInfo().username.toLowerCase() });
};

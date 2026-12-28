// @author hybr8
const { spawnSync } = require('child_process');

module.exports = async () => {
  const sshd = globalThis.__SSHLITE_WINDOWS_SSHD__;
  if (!sshd || sshd.exitCode !== null) { return; }
  const ended = new Promise((resolve) => sshd.once('exit', resolve));
  // With the sessions it started
  spawnSync('taskkill', ['/PID', String(sshd.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  await ended;
  await new Promise((resolve) => setTimeout(resolve, 300)); // Windows lets go of their files a moment later
};

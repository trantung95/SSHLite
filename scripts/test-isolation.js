// @author hybr8
// Loaded by every Jest config. Tests that activate the extension or save files would
// otherwise read the developer's real ~/.ssh/config (and dial the hosts in it), write to
// the real ~/.ssh-lite/audit.json, and sweep the real temp folder.
//
// It must run here, in the real Node.js process: Jest gives each test file a copy of
// process.env, so changing HOME inside a test does not change os.homedir().
const fs = require('fs');
const os = require('os');
const path = require('path');

if (!process.env.SSHLITE_TEST_ROOT) {
  const realTemp = os.tmpdir();
  // The Docker command line keeps its plugins and context under the real home folder.
  process.env.DOCKER_CONFIG = process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker');

  const root = fs.mkdtempSync(path.join(realTemp, 'sshlite-jest-'));
  const home = path.join(root, 'home');
  const temp = path.join(root, 'tmp');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.mkdirSync(temp, { recursive: true });

  process.env.SSHLITE_TEST_ROOT = root;
  process.env.SSHLITE_TEST_CACHE = path.join(realTemp, 'sshlite-jest-cache');
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
  delete process.env.SSH_AUTH_SOCK;

  process.on('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* a file still open on Windows: left for the system's temp cleanup */
    }
  });
}

module.exports = {
  // Outside the per-run folder, so compiled test files are still reused between runs.
  cacheDirectory: process.env.SSHLITE_TEST_CACHE,
  setupFiles: [path.join(__dirname, 'test-network-guard.js')],
};

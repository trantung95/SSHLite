/**
 * A home folder of its own for one test file: files that write to `~/.ssh` run at the same time
 * as others. Must be the first import of the test file.
 */
import fs = require('fs');
import os = require('os');
import path = require('path');

export const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
os.homedir = () => home;

/** Its `.ssh` folder, not created yet. */
export const sshFolder = path.join(home, '.ssh');

export function clearSshFolder(): void {
  fs.rmSync(sshFolder, { recursive: true, force: true });
}

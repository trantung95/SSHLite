// @author hybr8
// Jest setup file: refuse to run against the real home folder, and refuse every connection
// that leaves this computer. All test servers are containers published on localhost.
// Also gives each Jest worker its own temp folder: test files that clear or sweep it run at
// the same time as others that have files in it.
const fs = require('fs');
const net = require('net');
const path = require('path');

const root = process.env.SSHLITE_TEST_ROOT;
const isInside = (dir) => !!root && !path.relative(root, dir).startsWith('..') && !path.isAbsolute(path.relative(root, dir));
const os = jest.requireActual('os');
if (!isInside(os.homedir()) || !isInside(os.tmpdir())) {
  throw new Error('Tests must not use the real home or temp folder: load scripts/test-isolation.js in the Jest config.');
}

const GUARDED = Symbol.for('sshlite.testNetworkGuard');
if (!net.Socket.prototype[GUARDED]) {
  const workerTemp = path.join(os.tmpdir(), 'w' + (process.env.JEST_WORKER_ID || 1));
  fs.mkdirSync(workerTemp, { recursive: true });
  os.tmpdir = () => workerTemp;

  const connect = net.Socket.prototype.connect;
  const isLocal = (host) =>
    host === undefined || host === 'localhost' || host === '::1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(host);

  net.Socket.prototype.connect = function (...args) {
    // Same forms as net.connect: (options), (port, host), (path), or Node's normalized array.
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let target;
    if (first && typeof first === 'object') {
      target = first;
    } else if (typeof first === 'string' && !/^\d+$/.test(first)) {
      target = { path: first };
    } else {
      target = { host: typeof args[1] === 'string' ? args[1] : undefined };
    }
    const agent = target.path && /openssh-ssh-agent|pageant/i.test(target.path);
    if (agent || (!target.path && !isLocal(target.host))) {
      const error = new Error('Test tried to connect outside this computer: ' + (target.path || target.host));
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return connect.apply(this, args);
  };
  net.Socket.prototype[GUARDED] = true;
}

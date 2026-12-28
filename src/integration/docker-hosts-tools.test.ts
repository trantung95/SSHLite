/**
 * Docker integration test: Hosts panel tools (crontab, environment, processes, services,
 * snippets, local scripts, SSH keys) against the sudo server (container sshlite-test-tools,
 * port 2209, Alpine/busybox; not 2204, where the root cron suite edits the same crontab).
 *
 * Isolation: works as a user of its own (created and removed here) in /tmp/sshlite-it-tools;
 * the crontab of root is restored.
 * Run: npx jest --config <docker config> --no-coverage docker-hosts-tools
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { utils } from 'ssh2';
import { SSHConnection, setGlobalState } from '../connection/SSHConnection';
import { ConnectionManager } from '../connection/ConnectionManager';
import { CredentialService, SavedCredential } from '../services/CredentialService';
import { SnippetService } from '../services/SnippetService';
import { SshKeyService } from '../services/SshKeyService';
import { SystemToolsService } from '../services/SystemToolsService';
import { registerBatchAndScriptCommands } from '../commands/batchAndScriptCommands';
import { registerSnippetCommands } from '../commands/snippetCommands';
import { CRON_SCHEME, ENV_SCHEME, RemoteCronDocumentProvider, RemoteEnvDocumentProvider, buildUri } from '../providers/VirtualDocProviders';
import { IHostConfig } from '../types';

var DIR = '/tmp/sshlite-it-tools';
var USER = 'sshliteittools';
var PASSWORD = 'it-tools-pw';

var knownHosts: Record<string, unknown> = {};
var output: string[] = [];
var root: SSHConnection;
var user: SSHConnection;
var localDir: string;
var disposables: vscode.Disposable[] = [];
var originalCron: { stdout: string; code: number };

async function connect(username: string, password: string): Promise<SSHConnection> {
  const host: IHostConfig = { id: `it-tools-${username}`, name: 'sudo-server', host: '127.0.0.1', port: 2209, username, source: 'saved' };
  const cred: SavedCredential = { id: `${username}-pw`, label: 'pw', type: 'password' };
  (CredentialService.getInstance() as any).getCredentialSecret = jest.fn().mockResolvedValue(password);
  const c = new SSHConnection(host, cred);
  await c.connect();
  (ConnectionManager.getInstance() as any)._connections.set(c.id, c);
  return c;
}

async function temps(): Promise<string> {
  return (await root.execWithExitCode('ls -d /tmp/sshlite-cron-* /tmp/sshlite-run-* /tmp/sshlite-key-* 2>/dev/null')).stdout;
}

beforeAll(async () => {
  setGlobalState({
    get: (k: string, d?: unknown) => knownHosts[k] ?? d,
    update: async (k: string, v: unknown) => { knownHosts[k] = v; },
    keys: () => Object.keys(knownHosts),
  } as unknown as vscode.Memento);
  (CredentialService as any)._instance = {
    getCredentialSecret: jest.fn(), getOrPrompt: jest.fn(), initialize: jest.fn(),
    getSudoPasswordCached: jest.fn(() => null), promptSudoPassword: jest.fn(async () => null),
    cacheSudoPassword: jest.fn(), clearSudoPassword: jest.fn(),
  };
  (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue('Yes, Connect');
  localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshlite-it-tools-'));
  root = await connect('root', 'rootpw');
  originalCron = await root.execWithExitCode('crontab -l');
  await root.exec(
    `deluser ${USER} 2>/dev/null; rm -rf ${DIR}; mkdir -p ${DIR} && adduser -D -h ${DIR}/home ${USER} 2>&1 && echo '${USER}:${PASSWORD}' | chpasswd 2>&1; chmod 755 ${DIR}/home; chmod g-s ${DIR}/home`
  );
  user = await connect(USER, PASSWORD);
  const ctx = {
    log: () => undefined, logResult: (_c: string, ok: boolean, d?: string) => { output.push(`RESULT ${ok} ${d}`); },
    envProvider: {} as any, cronProvider: {} as any,
    outputChannel: { appendLine: (l: string) => { output.push(l); }, show: () => undefined } as any,
  };
  disposables = [...registerBatchAndScriptCommands(ctx), ...registerSnippetCommands(ctx)];
}, 60000);

afterAll(async () => {
  disposables.forEach((d) => d.dispose());
  if (originalCron?.code === 0) {
    await root.writeFile(`${DIR}/cron`, Buffer.from(originalCron.stdout));
    await root.exec(`crontab ${DIR}/cron`);
  } else {
    await root.execWithExitCode('crontab -r');
  }
  await user?.disconnect();
  await root.execWithExitCode(`deluser ${USER}; rm -rf ${DIR}`);
  await root.disconnect();
  fs.rmSync(localDir, { recursive: true, force: true });
}, 60000);

beforeEach(() => {
  output = [];
  (vscode.window.showErrorMessage as jest.Mock).mockClear();
  (vscode.window.showWarningMessage as jest.Mock).mockReset();
});

describe('crontab', () => {
  var provider = new RemoteCronDocumentProvider();
  const uri = (): vscode.Uri => buildUri(CRON_SCHEME, root.id, 'crontab.cron');
  const open = async (): Promise<string> => {
    await provider.load(uri());
    return Buffer.from(await provider.readFile(uri())).toString('utf8');
  };
  /** VS Code announces a save with its reason (1 is by hand, 2 is Auto Save), then writes the file. */
  const save = (text: string, reason = 1): Promise<void> => {
    provider.willSave({ document: { uri: uri() }, reason } as vscode.TextDocumentWillSaveEvent);
    return provider.writeFile(uri(), Buffer.from(text));
  };
  const onServer = async (): Promise<string> => (await root.execWithExitCode('crontab -l')).stdout;

  it('opens an empty tab without a crontab, then saves with line endings converted', async () => {
    await root.execWithExitCode('crontab -r');
    expect(await open()).toBe('');
    await save('0 1 * * * /it-tools # 100% "x"\r\n');
    expect(await onServer()).toBe('0 1 * * * /it-tools # 100% "x"\n');
    expect(await temps()).toBe('');
  });

  it('Auto Save does not install a half-typed line, saving by hand installs the finished one', async () => {
    await root.exec("echo '0 5 * * * /old' | crontab -");
    await open();
    await expect(save('* * * * * /it-tools --dele', 2)).rejects.toThrow(/crontab of root@.* was not changed/);
    expect(await onServer()).toBe('0 5 * * * /old\n');
    await save('0 6 * * * /it-tools --delete-old\n');
    expect(await onServer()).toBe('0 6 * * * /it-tools --delete-old\n');
  });

  it('uploads into a file no other account can read', async () => {
    await open();
    let modes = '';
    const write = root.writeFile.bind(root);
    const spy = jest.spyOn(root, 'writeFile').mockImplementation(async (p: string, b: Buffer) => {
      await write(p, b);
      modes = await root.exec(`stat -c %a ${path.posix.dirname(p)} ${p}`);
    });
    try { await save('0 2 * * * /it-tools\n'); } finally { spy.mockRestore(); }
    expect(modes.trim().split('\n')).toEqual(['700', '600']);
  });

  it('asks before overwriting a crontab changed in the meantime', async () => {
    await open();
    await root.exec("echo '0 3 * * * /colleague' | crontab -");
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce(undefined);
    await expect(save('0 4 * * * /mine\n')).rejects.toThrow(/was not changed/);
    expect(await onServer()).toBe('0 3 * * * /colleague\n');
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Overwrite');
    await save('0 4 * * * /mine\n');
    expect(await onServer()).toBe('0 4 * * * /mine\n');
  });

  it('opens nothing for an account that may not use crontab', async () => {
    await expect(provider.load(buildUri(CRON_SCHEME, user.id, 'crontab.cron'))).rejects.toThrow(/Could not read the crontab of .*suid/);
  });
});

describe('processes, services and environment', () => {
  it('lists processes and says that busybox reports no CPU usage', async () => {
    const procs = await SystemToolsService.getInstance().listProcesses(root, 100);
    expect(procs.length).toBeGreaterThan(1);
    expect(procs.every((p) => p.cpuKnown === false)).toBe(true);
  });

  it('kills as root without sudo', async () => {
    const pid = Number(await root.exec('sleep 3141 >/dev/null 2>&1 </dev/null & echo $!'));
    const sudo = jest.spyOn(root, 'sudoExec');
    try {
      await SystemToolsService.getInstance().killProcess(root, pid, true);
      expect(sudo).not.toHaveBeenCalled();
    } finally { sudo.mockRestore(); }
    expect((await root.execWithExitCode(`kill -0 ${pid}`)).code).not.toBe(0);
  });

  it('shows the environment', async () => {
    const text = await new RemoteEnvDocumentProvider().provideTextDocumentContent(buildUri(ENV_SCHEME, user.id, 'env.txt'));
    expect(text).toContain(`\nHOME=${DIR}/home\n`);
    expect(text).not.toContain('SSHLITE_OUTPUT_START');
  });
});

describe('snippets', () => {
  async function run(snip: { id: string; name: string; command: string; builtin?: boolean }): Promise<string> {
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValueOnce({ snip });
    await vscode.commands.executeCommand('sshLite.runSnippet', user);
    return output.join('\n');
  }

  it.each(['builtin-top-cpu', 'builtin-top-mem', 'builtin-listening-ports'])('%s prints something useful', async (id) => {
    const text = await run(SnippetService.getInstance().findById(id)!);
    expect(text).toContain('RESULT true');
    expect(text).toMatch(/PID|Local Address/);
    expect(text.split('\n').filter((l) => /\d/.test(l)).length).toBeGreaterThan(1);
  });

  it('reports a failing snippet with its exit code and error output', async () => {
    const text = await run({ id: 'u', name: 'Mine', command: 'echo part; echo oops >&2; exit 4' });
    expect(text).toContain('part');
    expect(text).toContain('oops');
    expect(text).toContain('[exit code 4]');
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('exit code 4'));
  });
});

describe('local scripts', () => {
  async function run(name: string, contents: string | Buffer): Promise<{ text: string; errors: string }> {
    const file = path.join(localDir, name);
    fs.writeFileSync(file, contents);
    (vscode.window.showOpenDialog as jest.Mock).mockResolvedValueOnce([vscode.Uri.file(file)]);
    await vscode.commands.executeCommand('sshLite.runLocalScriptRemote', user);
    expect(await temps()).toBe('');
    return { text: output.join('\n'), errors: JSON.stringify((vscode.window.showErrorMessage as jest.Mock).mock.calls) };
  }

  it('runs privately and is removed afterwards', async () => {
    const { text } = await run('a.sh', 'stat -c "mode %a" "$0" "$(dirname "$0")"\n');
    expect(text).toMatch(/mode 600\nmode 700/);
  });

  it('accepts a byte order mark and keeps Latin-1 bytes', async () => {
    const { text, errors } = await run('b.sh', Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('#!/bin/sh\r\nprintf "caf\xe9" | wc -c\r\n', 'latin1'),
    ]));
    expect(errors).toBe('[]');
    expect(text).toMatch(/^\s*4$/m);
  });

  it('uses the program from the first line, not the extension', async () => {
    const { text } = await run('c.py', '#!/usr/bin/env -S sh -e\necho from-sh\nfalse\necho not-reached\n');
    expect(text).toContain('from-sh');
    expect(text).not.toContain('not-reached');
  });

  it.each(['e.sh', 'e.bash', 'e'])('runs %s without a first line in bash', async (name) => {
    const { text, errors } = await run(name, 'list=(one two)\necho "second ${list[1]} in ${BASH_VERSION:+bash}"\n');
    expect(errors).toBe('[]');
    expect(text).toContain('second two in bash');
  });

  it.each(['f.sh', 'f.bash'])('runs %s in sh on a server without bash', async (name) => {
    // A PATH with nothing but the programs named here stands for that server
    await user.exec('mkdir -p ~/nobash; for p in sh rm; do ln -sf /bin/busybox ~/nobash/$p; done');
    const exec = user.execWithExitCode.bind(user);
    const spy = jest.spyOn(user, 'execWithExitCode').mockImplementation((command: string, ...rest: any[]) =>
      (exec as any)(command.includes('command -v') ? `PATH=${DIR}/home/nobash; export PATH; ${command}` : command, ...rest));
    try {
      const { text, errors } = await run(name, 'echo "bash: ${BASH_VERSION:-none}"\n');
      expect(errors).toBe('[]');
      expect(text).toContain('bash: none');
    } finally {
      spy.mockRestore();
    }
  });

  it('names a missing interpreter instead of running the file as a shell script', async () => {
    const { text, errors } = await run('d.rb', 'touch /tmp/sshlite-it-tools/home/ran-as-sh\n');
    expect(errors).toContain('sudo-server does not have ruby');
    expect(text).not.toContain('RESULT true');
    expect((await user.execWithExitCode('test -e ~/ran-as-sh')).code).toBe(1);
  });
});

describe('SSH keys', () => {
  var pub: string;
  var line: string;
  const push = () => SshKeyService.getInstance().pushPublicKey(user, pub);
  const setup = (script: string) => user.exec(`cd; rm -rf .ssh real_keys; ${script}`);
  const keys = () => user.exec('cat ~/.ssh/authorized_keys');
  const login = (key: string) => new Promise<void>((resolve, reject) => {
    const { Client } = jest.requireActual('ssh2');
    const client = new Client();
    client.on('ready', () => { client.end(); resolve(); }).on('error', reject)
      .connect({ host: '127.0.0.1', port: 2209, username: USER, privateKey: fs.readFileSync(path.join(localDir, key)) });
  });

  beforeAll(async () => {
    const made = await SshKeyService.getInstance().generateKey({
      type: 'ed25519', comment: "it's me", passphrase: '', outFile: path.join(localDir, 'id_it'),
    });
    pub = made.publicKeyPath;
    line = fs.readFileSync(pub, 'utf8').trim();
  });

  it('creates a missing ~/.ssh and authorized_keys, and the key is accepted for login', async () => {
    await setup('true');
    expect(await push()).toEqual({ added: true });
    expect(await keys()).toBe(line + '\n');
    expect((await user.exec('stat -c %a ~/.ssh ~/.ssh/authorized_keys')).trim().split('\n')).toEqual(['700', '600']);
    expect((await push()).added).toBe(false);
    expect(await keys()).toBe(line + '\n');

    await login('id_it');
  });

  it('replaces a key pair that ssh2 made without its first byte: no server accepts that one', async () => {
    let broken: { private: string; public: string } | undefined;
    for (let i = 0; i < 50000 && !broken; i++) {
      const pair = utils.generateKeyPairSync('ed25519', { comment: 'broken' });
      if (utils.parseKey(pair.private) instanceof Error) { broken = pair; }
    }
    fs.writeFileSync(path.join(localDir, 'id_broken.pub'), broken!.public + '\n');
    await setup('true');
    await user.writeFile(`${DIR}/home/broken.pub`, Buffer.from(broken!.public + '\n'));
    expect((await user.execWithExitCode('ssh-keygen -l -f ~/broken.pub')).code).not.toBe(0);
    await expect(SshKeyService.getInstance().pushPublicKey(user, path.join(localDir, 'id_broken.pub'))).rejects.toThrow(/not an OpenSSH public key/);

    const spy = jest.spyOn(utils, 'generateKeyPair').mockImplementationOnce(((_t: any, _o: any, done: any) => done(null, broken)) as any);
    try {
      const made = await SshKeyService.getInstance().generateKey({ type: 'ed25519', comment: 'again', passphrase: '', outFile: path.join(localDir, 'id_again') });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(await SshKeyService.getInstance().pushPublicKey(user, made.publicKeyPath)).toEqual({ added: true });
    } finally {
      spy.mockRestore();
    }
    await login('id_again');
  }, 60000);

  it('does not merge with a last line without a line break, and keeps the mode', async () => {
    await setup("mkdir -m 755 .ssh; printf 'ssh-rsa OLD one' > .ssh/authorized_keys; chmod 644 .ssh/authorized_keys");
    expect(await push()).toEqual({ added: true });
    expect(await keys()).toBe('ssh-rsa OLD one\n' + line + '\n');
    expect((await user.exec('stat -c %a ~/.ssh ~/.ssh/authorized_keys')).trim().split('\n')).toEqual(['755', '644']);
  });

  it('keeps a symlinked authorized_keys a symlink', async () => {
    await setup("mkdir -m 700 .ssh; echo 'ssh-rsa OLD one' > real_keys; ln -s ../real_keys .ssh/authorized_keys");
    expect(await push()).toEqual({ added: true });
    expect((await user.exec('readlink ~/.ssh/authorized_keys')).trim()).toBe('../real_keys');
    expect(await user.exec('cat ~/real_keys')).toBe('ssh-rsa OLD one\n' + line + '\n');
  });

  it('reports a file it may not read or write and changes nothing', async () => {
    await setup("mkdir -m 700 .ssh; echo 'ssh-rsa OLD one' > .ssh/authorized_keys");
    const file = `${DIR}/home/.ssh/authorized_keys`;
    for (const mode of ['600', '644']) {
      await root.exec(`chown root:root ${file} && chmod ${mode} ${file}`);
      await expect(push()).rejects.toThrow(new RegExp(`${USER}@sudo-server`));
      expect(await root.exec(`cat ${file}`)).toBe('ssh-rsa OLD one\n');
    }
    expect(await temps()).toBe('');
  });

  it('works when the login script prints text, and keeps every character of the comment', async () => {
    const special = path.join(localDir, 'id_special.pub');
    const wanted = `${line.split(' ').slice(0, 2).join(' ')} a'b "c" $HOME \`id\` \\ !x é`;
    fs.writeFileSync(special, wanted + '\n');
    await setup("echo 'echo Welcome to this server' > .bashrc");
    try {
      expect(await SshKeyService.getInstance().pushPublicKey(user, special)).toEqual({ added: true });
      expect((await SshKeyService.getInstance().pushPublicKey(user, special)).added).toBe(false);
      expect(await keys()).toContain(wanted + '\n');
    } finally {
      await user.exec('rm -f ~/.bashrc');
    }
  });

  it('refuses a private key', async () => {
    await setup('true');
    await expect(SshKeyService.getInstance().pushPublicKey(user, path.join(localDir, 'id_it'))).rejects.toThrow(/private key/);
    expect((await user.execWithExitCode('test -e ~/.ssh')).code).toBe(1);
  });
});

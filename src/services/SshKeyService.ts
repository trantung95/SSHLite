import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { utils } from 'ssh2';
import { SSHConnection } from '../connection/SSHConnection';
import { assertCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { quoteForAnyShell, shCommand } from '../utils/remoteShell';
import { isWindowsServer, runPowerShell } from '../utils/windowsServer';

export interface KeyGenOptions {
  type: 'ed25519' | 'rsa';
  bits?: number;
  comment: string;
  passphrase: string;
  outFile: string;
  /** Replace existing key files. Without it an existing file is an error. */
  overwrite?: boolean;
}

export interface KeyGenResult {
  privateKeyPath: string;
  publicKeyPath: string;
  /** Set when other users of this computer may be able to read the private key. */
  warning?: string;
}

const PUBLIC_KEY_LINE =
  /^(ssh-ed25519|ssh-rsa|ssh-dss|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t].*)?$/;

/** The key line of a .pub file. The errors never contain the file's text: it may be a private key. */
function parsePublicKeyFile(contents: string, filePath: string): string {
  const text = contents.replace(/^\uFEFF/, '').trim();
  const name = path.basename(filePath);
  if (!text) {
    throw new Error('Public key file is empty');
  }
  if (/PRIVATE KEY|^PuTTY-User-Key-File/m.test(text)) {
    throw new Error(`${name} is a private key. It was not sent. Select the public key instead, usually the file with the same name ending in .pub.`);
  }
  const match = PUBLIC_KEY_LINE.exec(text);
  if (match) {
    // The key data starts with its own type: 4 bytes length, then the name.
    const data = Buffer.from(match[2], 'base64');
    const type = Buffer.from(match[1]);
    // An ed25519 key is then 4 bytes length and exactly 32 bytes; no server accepts another size.
    const complete = match[1] !== 'ssh-ed25519' || (data.length === 4 + type.length + 4 + 32 && data.readUInt32BE(4 + type.length) === 32);
    if (complete && data.length > 4 + type.length && data.readUInt32BE(0) === type.length && data.subarray(4, 4 + type.length).equals(type)) {
      return text;
    }
  }
  throw new Error(`${name} is not an OpenSSH public key. Select a file with one line such as "ssh-ed25519 AAAA... name".`);
}

const MAX_KEY_ATTEMPTS = 10;

/** True when the private key can be read back and belongs to the public key. */
function isUsablePair(pair: { private: string; public: string }, passphrase: string): boolean {
  const key = utils.parseKey(pair.private, passphrase || undefined);
  return !(key instanceof Error) && key.getPublicSSH().equals(Buffer.from(pair.public.split(' ')[1] ?? '', 'base64'));
}

/** Folders of a Windows server, so that a test does not touch the real ones. */
export interface WindowsKeyTarget {
  home: string;
  programData: string;
  administrator: boolean;
}

/**
 * For members of Administrators the server reads one shared file, unless sshd_config was changed,
 * and ignores it when others may open it. The membership also counts when this session does not
 * have its rights ("deny only"), hence Claims and not IsInRole.
 */
const WINDOWS_PUSH_KEY = `
if(!$root){
$root=$env:USERPROFILE;$data=$env:ProgramData
$admin=@([Security.Principal.WindowsIdentity]::GetCurrent().Claims|Where-Object{$_.Value -eq 'S-1-5-32-544'}).Count -gt 0}
$dir=Join-Path $root '.ssh';$file=Join-Path $dir 'authorized_keys'
if($admin){
$config=Join-Path $data 'ssh\\sshd_config'
$shared=$true
try{if(Test-Path -LiteralPath $config){$shared=[IO.File]::ReadAllText($config) -match '(?mi)^\\s*AuthorizedKeysFile\\s.*administrators_authorized_keys'}}catch{}
if($shared){$dir=Join-Path $data 'ssh';$file=Join-Path $dir 'administrators_authorized_keys'}else{$admin=$false}}
try{
[void][IO.Directory]::CreateDirectory($dir)
$old=New-Object byte[] 0
if(Test-Path -LiteralPath $file){$old=[IO.File]::ReadAllBytes($file)}
if($old.Length -gt 1 -and ($old[0]+$old[1]) -eq 509){throw "$file is stored as UTF-16, which the SSH server cannot read. Save it as UTF-8 first."}
$utf8=New-Object Text.UTF8Encoding $false
$present=@($utf8.GetString($old).TrimStart([char]0xfeff) -split "\`n"|ForEach-Object{$_.Trim()}) -ccontains $key
if(!$present){
$text="$key\`n"
if($old.Length -and $old[-1] -ne 10){$text="\`n$text"}
$bytes=$utf8.GetBytes($text)
$s=New-Object IO.FileStream $file,'Append'
try{$s.Write($bytes,0,$bytes.Length)}finally{$s.Close()}}
if($admin){
$rights=New-Object Security.AccessControl.FileSecurity
$rights.SetAccessRuleProtection($true,$false)
foreach($sid in 'S-1-5-32-544','S-1-5-18'){$rights.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $sid),'FullControl','Allow')))}
[IO.File]::SetAccessControl($file,$rights)}
}catch [UnauthorizedAccessException],[Management.Automation.MethodInvocationException]{
if($_.Exception.GetBaseException() -isnot [UnauthorizedAccessException]){throw}
throw "Access to $file is denied.$(if($admin){' This account is an administrator, and only a session with administrator rights may change the keys of administrators.'})"}
$out.Write($(if($present){'PRESENT'}elseif($admin){'ADDED FOR ADMINISTRATORS'}else{'ADDED'}))`;

/**
 * Local SSH-key generation + remote public-key install.
 */
export class SshKeyService {
  private static _instance: SshKeyService;

  private constructor() {}

  static getInstance(): SshKeyService {
    if (!SshKeyService._instance) {
      SshKeyService._instance = new SshKeyService();
    }
    return SshKeyService._instance;
  }

  /**
   * Generate a new SSH keypair. Not with ssh-keygen: it only takes the passphrase as an
   * argument, which every user of this computer can see in the process list.
   */
  async generateKey(options: KeyGenOptions): Promise<KeyGenResult> {
    const privateKeyPath = options.outFile;
    const publicKeyPath = options.outFile + '.pub';
    if (options.passphrase && options.passphrase.length < 5) {
      throw new Error('The passphrase is too short (minimum five characters)');
    }
    if (!options.overwrite) {
      const existing = [privateKeyPath, publicKeyPath].find((p) => fs.existsSync(p));
      if (existing) {
        throw new Error(`${existing} already exists`);
      }
    }

    const keyOptions = {
      comment: options.comment || '',
      ...(options.passphrase ? { passphrase: options.passphrase, cipher: 'aes256-ctr', rounds: 16 } : {}),
    };
    const makePair = (): Promise<{ private: string; public: string }> => new Promise((resolve, reject) => {
      const done = (err: Error | null, keys: { private: string; public: string }): void => (err ? reject(err) : resolve(keys));
      if (options.type === 'rsa') {
        utils.generateKeyPair('rsa', { bits: options.bits ?? 3072, ...keyOptions }, done);
      } else {
        utils.generateKeyPair('ed25519', keyOptions, done);
      }
    });
    // ssh2 drops the zero byte that about 1 in 256 ed25519 public keys start with. No program
    // accepts such a pair, so it must not be written, least of all over a working key.
    let pair = await makePair();
    for (let attempt = 1; !isUsablePair(pair, options.passphrase); attempt++) {
      infoLog('ssh-key', 'unusable-pair', { type: options.type, attempt });
      if (attempt >= MAX_KEY_ATTEMPTS) {
        throw new Error(`No usable key could be generated in ${MAX_KEY_ATTEMPTS} attempts. Nothing was written. Please try again.`);
      }
      pair = await makePair();
    }

    // Written next to the target and renamed, so a failure cannot destroy the key being replaced.
    const temp = `${privateKeyPath}.${process.pid}.tmp`;
    let warning: string | undefined;
    try {
      fs.writeFileSync(temp, '', { mode: 0o600, flag: 'wx' });
      warning = await this.restrictToCurrentUser(temp);
      fs.writeFileSync(temp, pair.private.trimEnd() + '\n');
      fs.renameSync(temp, privateKeyPath);
    } catch (err) {
      fs.rmSync(temp, { force: true });
      throw err;
    }
    fs.writeFileSync(publicKeyPath, pair.public.trim() + '\n', { mode: 0o644 });
    infoLog('ssh-key', 'generated', { type: options.type, overwrite: !!options.overwrite, restricted: !warning });
    return { privateKeyPath, publicKeyPath, warning };
  }

  /** Windows ignores the file mode; ssh refuses a private key that other users can read. */
  private async restrictToCurrentUser(file: string): Promise<string | undefined> {
    if (process.platform !== 'win32') {
      return undefined;
    }
    try {
      const run = promisify(execFile);
      const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
      const whoami = await run(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
      const sid = /S-1-[\d-]+/.exec(whoami.stdout)?.[0];
      if (!sid) {
        throw new Error('current user not found');
      }
      // The user, SYSTEM and Administrators, as ssh-keygen sets it.
      await run(path.join(system32, 'icacls.exe'), [
        file, '/inheritance:r', '/grant:r', `*${sid}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F',
      ], { windowsHide: true });
      return undefined;
    } catch (err) {
      infoLog('ssh-key', 'restrict-failed', { error: (err as Error).message });
      return 'Other users of this computer may be able to read the private key: its access rights could not be limited to your account.';
    }
  }

  /**
   * Default directory for generated keys.
   */
  defaultKeyDir(): string {
    return path.join(os.homedir(), '.ssh');
  }

  /**
   * Append a public key file to the remote ~/.ssh/authorized_keys.
   * Creates ~/.ssh (mode 700) and authorized_keys (mode 600) when missing; an existing file is
   * only appended to, so its content, mode, owner and a symlink stay as they are.
   * Skips if the exact key line already exists.
   */
  async pushPublicKey(connection: SSHConnection, localPubKeyPath: string, windowsTarget?: WindowsKeyTarget): Promise<{ added: boolean; allAdministrators?: boolean; reason?: string }> {
    assertCapability(connection, 'supportsExec', 'Pushing a public key');
    if (!fs.existsSync(localPubKeyPath)) {
      throw new Error(`Public key not found: ${localPubKeyPath}`);
    }
    const keyLine = parsePublicKeyFile(fs.readFileSync(localPubKeyPath, 'utf8'), localPubKeyPath);
    if (isWindowsServer(connection)) {
      const answer = await runPowerShell(connection, WINDOWS_PUSH_KEY, {
        key: keyLine, root: windowsTarget?.home ?? '', data: windowsTarget?.programData ?? '', admin: windowsTarget?.administrator ?? false,
      });
      infoLog('ssh-key', 'push-windows', { host: connection.host.name, answer });
      if (answer === 'ADDED FOR ADMINISTRATORS') { return { added: true, allAdministrators: true }; }
      return answer === 'ADDED' ? { added: true } : { added: false, reason: 'Key already present in authorized_keys' };
    }
    const fallbackHome = quoteForAnyShell(`/home/${connection.host.username}`);

    // The key travels in the command, not over SFTP: a public key is no secret, and SFTP does not
    // work on servers whose login script prints text.
    const res = await connection.execWithExitCode(shCommand([
      `k=${quoteForAnyShell(keyLine)}`,
      `umask 077; h=$HOME; [ -n "$h" ] || h=${fallbackHome}; d=$h/.ssh; f=$d/authorized_keys`,
      `has_key() { sed 's/^[[:space:]]*//;s/[[:space:]]*$//' "$f" | grep -qxF -e "$k"; }`,
      '[ -d "$d" ] || mkdir -p "$d" || exit 1',
      'if [ -e "$f" ]; then ' +
        '[ -r "$f" ] || { echo "$f cannot be read" >&2; exit 1; }; ' +
        'if has_key; then echo SSHLITE_KEY_PRESENT; exit 0; fi; ' +
        // Without a final line break the new key would become part of the last one.
        'if [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f" || exit 1; fi; fi',
      `printf '%s\\n' "$k" >> "$f" || exit 1`,
      // The SSH server ignores the file when others can write to it.
      'chmod go-w "$d" "$f" 2>/dev/null',
      'has_key && echo SSHLITE_KEY_ADDED',
    ].join('; ')));

    const added = res.stdout.includes('SSHLITE_KEY_ADDED');
    const present = res.stdout.includes('SSHLITE_KEY_PRESENT');
    infoLog('ssh-key', 'push', { host: connection.host.name, added, present, code: res.code });
    if (present) {
      return { added: false, reason: 'Key already present in authorized_keys' };
    }
    if (!added) {
      throw new Error(
        `the key could not be confirmed in authorized_keys of ${connection.host.username}@${connection.host.name}: ` +
        (res.stderr.trim() || `the connection was lost or the command failed (exit code ${res.code})`)
      );
    }
    return { added: true };
  }
}

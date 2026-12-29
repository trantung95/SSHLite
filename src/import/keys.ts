/** Can SSH Lite use the key files an imported connection names? */
import * as fs from 'fs';
import * as os from 'os';
import { parsePrivateKey } from '../connection/keyEncryption';
import { isPuttyKey } from '../connection/puttyKey';
import { FoundConnection, Findings, titleOf } from './common';

const MAX_KEY_BYTES = 1024 * 1024;

/** `reason` is a sentence of its own that says what to do. */
type KeyState = 'usable' | 'missing' | 'share' | { unusable: string } | { reason: string };

async function judge(keyPath: string): Promise<KeyState> {
  // Opening a network path can hang, and sends the Windows login to that server
  if (/^[\\/]{2}/.test(keyPath)) {
    return 'share';
  }
  const file = keyPath.replace(/^~(?=$|[\\/])/, os.homedir());
  let content: Buffer;
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > MAX_KEY_BYTES) {
      return { unusable: 'not a key file' };
    }
    content = await fs.promises.readFile(file);
  } catch {
    return 'missing';
  }
  const key = parsePrivateKey(content);
  if (key instanceof Error) {
    // A passphrase is asked for when connecting
    if (/passphrase|encrypted/i.test(key.message)) {
      return 'usable';
    }
    return isPuttyKey(content) ? { reason: key.message } : { unusable: 'not a private key SSH Lite can read' };
  }
  return key.isPrivateKey() ? 'usable' : { unusable: 'a public key, not a private one' };
}

/** Warn about key files that are not here or cannot be used; the unusable ones are not set. */
export async function checkKeys(findings: Findings): Promise<void> {
  const users = new Map<string, FoundConnection[]>();
  for (const connection of findings.connections) {
    if (connection.privateKeyPath) {
      const same = users.get(connection.privateKeyPath);
      if (same) {
        same.push(connection);
      } else {
        users.set(connection.privateKeyPath, [connection]);
      }
    }
  }
  for (const [keyPath, connections] of users) {
    const state = await judge(keyPath);
    const names = connections.map((c) => `"${titleOf(c)}"`).join(', ');
    if (state === 'missing') {
      findings.warn(`Key file not found on this computer: ${keyPath} (used by ${names}).`);
    } else if (state === 'share') {
      findings.warn(
        `Key file on a network share, not checked: ${keyPath} (used by ${names}). ` +
          'Connecting opens it and sends your Windows login to that computer: import it only if you know the server.'
      );
    } else if (state !== 'usable') {
      connections.forEach((c) => delete c.privateKeyPath);
      if ('reason' in state) {
        findings.warn(`The key file ${keyPath} is not set for ${names}. ${state.reason}.`);
        continue;
      }
      findings.warn(
        `The key file ${keyPath} (${state.unusable}) cannot be used by SSH Lite and is not set for ${names}. ` +
          'Open it in PuTTYgen, choose Conversions > Export OpenSSH key, and set the new file with Edit Host.'
      );
    }
  }
}

import { ParsedKey, utils as ssh2Utils } from 'ssh2';
import { isPuttyKey, openPuttyKey } from './puttyKey';

/** The key, or why it cannot be read. Every key file goes through here: ssh2 alone reads few PuTTY keys. */
export function parsePrivateKey(keyData: string | Buffer, passphrase?: string): ParsedKey | Error {
  const opened = isPuttyKey(keyData) ? openPuttyKey(keyData, passphrase) : undefined;
  if (opened instanceof Error) { return opened; }
  const parsed = opened === undefined ? ssh2Utils.parseKey(keyData, passphrase) : ssh2Utils.parseKey(opened);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

/**
 * Key and passphrase as ssh2 takes them: a PuTTY key is opened here, any other one goes through
 * unchanged. Throws what ssh2 would throw for a key it cannot read.
 */
export function keyForSsh2(key: Buffer, passphrase?: string): { key: Buffer; passphrase?: string } {
  if (!isPuttyKey(key)) { return { key, passphrase }; }
  const opened = openPuttyKey(key, passphrase);
  if (opened instanceof Error) { throw new Error(`Cannot parse privateKey: ${opened.message}`); }
  return { key: Buffer.from(opened) };
}

/**
 * Decide whether a private key is passphrase-encrypted (i.e. a passphrase is
 * required to use it for SSH authentication).
 *
 * We delegate to `parsePrivateKey()` — what the connection itself uses — so our prompt decision is always consistent
 * with what the real connection will require. `parseKey` RETURNS (does not
 * throw) an `Error` for an encrypted key when no/invalid passphrase is given;
 * its message reads "Encrypted private OpenSSH key detected, but no passphrase
 * given". A successful parse (the result is not an `Error`) means the key is
 * usable as-is, i.e. unencrypted.
 *
 * This is more robust than the old `keyText.includes('ENCRYPTED')` heuristic,
 * which only matched legacy PEM headers (`Proc-Type: 4,ENCRYPTED`) and silently
 * missed encrypted keys in the modern OpenSSH format — there the cipher name
 * (e.g. `aes256-ctr`) lives inside the base64 body, not in a header line, so the
 * literal string "ENCRYPTED" never appears.
 *
 * If parsing fails for some OTHER reason (a genuinely malformed key), we return
 * `false`: we cannot honestly call it "encrypted", and the subsequent connection
 * attempt will surface the real parse error rather than a misleading passphrase
 * prompt.
 */
export function isPrivateKeyEncrypted(keyData: string | Buffer): boolean {
  const parsed = parsePrivateKey(keyData);
  if (parsed instanceof Error) {
    return /passphrase|encrypted/i.test(parsed.message);
  }
  return false;
}

/** True when this passphrase opens the private key. */
export function opensPrivateKey(keyData: string | Buffer, passphrase: string): boolean {
  return !(parsePrivateKey(keyData, passphrase) instanceof Error);
}

/**
 * True if a connection error means the private key could not be decrypted with
 * the supplied passphrase — i.e. the passphrase was wrong, empty, or missing.
 *
 * ssh2 surfaces these as CLIENT-SIDE "Cannot parse privateKey: ..." errors,
 * which do NOT contain the usual server-auth keywords ("authentication",
 * "Permission denied", ...). A caller that only sniffs for those keywords would
 * mistake a wrong passphrase for a generic failure and skip the "re-enter
 * passphrase" recovery. The three real ssh2 messages this matches:
 *   - "...OpenSSH key integrity check failed -- bad passphrase?"      (wrong)
 *   - "...Failed to generate information to decrypt key"               (empty)
 *   - "...Encrypted private OpenSSH key detected, but no passphrase given" (missing)
 *
 * The signals are passphrase-specific on purpose: a genuinely malformed
 * (non-encrypted) key fails with a different "Cannot parse privateKey" detail
 * that does NOT match, so it is not misreported as a passphrase problem.
 */
export function isKeyPassphraseError(message: string): boolean {
  return /bad passphrase|integrity check|decrypt key|no passphrase given/i.test(message);
}
